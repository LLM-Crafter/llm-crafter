'use strict';

/**
 * Machine credentials for connectors.
 *
 *   oauth2_client_credentials  POST token_url  grant_type=client_credentials
 *                              (client auth: HTTP Basic or client_id/client_secret in the body)
 *   jwt                        sign a JWT (HS256, RS256, ES256…) with iss/sub/aud/exp/jti (+claims)
 *                              - used directly as the bearer token, or
 *                              - jwt_exchange: POST token_url
 *                                grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>
 *
 * Tokens are cached in memory and in Mongo (Connector.token_cache, encrypted) so
 * restarts and other instances reuse them, and refreshed automatically
 * EXPIRY_SKEW_MS before they expire, or right away when the API answers 401
 * (see connectorService). Concurrent requests share one token fetch.
 */

const axios = require('axios');
const https = require('https');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const Connector = require('../../models/Connector');
const encryption = require('../../utils/encryption');
const { decryptedAuth } = require('./connectorSecrets');

const EXPIRY_SKEW_MS = 60 * 1000;
const DEFAULT_TOKEN_TTL_SEC = 3600;

const memoryCache = new Map(); // connectorId -> { token, tokenType, expiresAt }
const inFlight = new Map(); // connectorId -> Promise

class TokenError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.code = 'CONNECTOR_AUTH_FAILED';
    Object.assign(this, details);
  }
}

const usesMachineToken = connector =>
  connector?.auth?.type === 'oauth2_client_credentials' || connector?.auth?.type === 'jwt';

function isFresh(entry, now = Date.now()) {
  return entry && entry.token && entry.expiresAt && entry.expiresAt.getTime() - EXPIRY_SKEW_MS > now;
}

function signJwt(auth) {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = auth.ttl_seconds || 300;
  const payload = {
    ...(auth.claims || {}),
    iat: nowSec,
    exp: nowSec + ttl,
    jti: crypto.randomUUID(),
  };
  if (auth.issuer) payload.iss = auth.issuer;
  if (auth.subject) payload.sub = auth.subject;
  if (auth.jwt_audience) payload.aud = auth.jwt_audience;
  const algorithm = auth.jwt_algorithm || 'HS256';
  const key = algorithm.startsWith('HS') ? auth.secret : auth.private_key;
  if (!key) throw new TokenError(`JWT auth needs ${algorithm.startsWith('HS') ? 'secret' : 'private_key'}`);
  const options = { algorithm };
  if (auth.key_id) options.keyid = auth.key_id;
  return { token: jwt.sign(payload, key, options), expiresAt: new Date((nowSec + ttl) * 1000) };
}

async function requestToken(connector, auth, form) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) if (v !== undefined && v !== null && v !== '') body.append(k, String(v));
  for (const [k, v] of Object.entries(auth.extra_params || {})) body.append(k, String(v));

  if (auth.client_auth === 'basic' && auth.client_id) {
    headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(auth.client_id)}:${encodeURIComponent(auth.client_secret || '')}`).toString('base64')}`;
  } else if (auth.client_id) {
    body.append('client_id', auth.client_id);
    if (auth.client_secret) body.append('client_secret', auth.client_secret);
  }

  let response;
  try {
    response = await axios.post(auth.token_url, body.toString(), {
      headers,
      timeout: connector.timeout_ms || 10000,
      validateStatus: () => true,
      httpsAgent: new https.Agent({ rejectUnauthorized: !connector.tls?.allow_insecure }),
    });
  } catch (error) {
    throw new TokenError(`Token request failed: ${error.code || error.message}`, { type: 'network' });
  }
  if (response.status < 200 || response.status >= 300 || !response.data?.access_token) {
    const detail = response.data?.error_description || response.data?.error || `HTTP ${response.status}`;
    throw new TokenError(`Token endpoint refused the credentials: ${detail}`, { status: response.status, type: 'auth' });
  }
  const ttl = Number(response.data.expires_in) || DEFAULT_TOKEN_TTL_SEC;
  return {
    token: response.data.access_token,
    tokenType: response.data.token_type || 'Bearer',
    expiresAt: new Date(Date.now() + ttl * 1000),
  };
}

async function fetchToken(connector) {
  const auth = decryptedAuth(connector);
  if (auth.type === 'oauth2_client_credentials') {
    if (!auth.token_url || !auth.client_id) throw new TokenError('oauth2_client_credentials needs token_url and client_id');
    return requestToken(connector, auth, {
      grant_type: 'client_credentials',
      scope: auth.scope,
      audience: auth.audience,
    });
  }
  if (auth.type === 'jwt') {
    const signed = signJwt(auth);
    if (!auth.jwt_exchange) return { token: signed.token, tokenType: 'Bearer', expiresAt: signed.expiresAt };
    if (!auth.token_url) throw new TokenError('jwt_exchange needs token_url');
    return requestToken(connector, auth, {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signed.token,
      scope: auth.scope,
      audience: auth.audience,
    });
  }
  throw new TokenError(`Auth type ${auth.type} does not use machine tokens`);
}

async function loadPersisted(connectorId) {
  const doc = await Connector.findById(connectorId)
    .select('+token_cache.access_token +token_cache.token_type +token_cache.expires_at')
    .lean();
  const cache = doc?.token_cache;
  if (!cache?.access_token || !cache.expires_at) return null;
  try {
    return {
      token: encryption.isEncrypted(cache.access_token) ? encryption.decrypt(cache.access_token) : cache.access_token,
      tokenType: cache.token_type || 'Bearer',
      expiresAt: new Date(cache.expires_at),
    };
  } catch {
    return null;
  }
}

async function persist(connectorId, entry) {
  await Connector.updateOne(
    { _id: connectorId },
    {
      $set: {
        'token_cache.access_token': encryption.encrypt(entry.token),
        'token_cache.token_type': entry.tokenType,
        'token_cache.expires_at': entry.expiresAt,
        'token_cache.fetched_at': new Date(),
      },
    }
  );
}

/**
 * A valid token for the connector, fetching or refreshing it when needed.
 * @param {Object} connector
 * @param {Object} [opts]
 * @param {boolean} [opts.forceRefresh] - ignore caches (after a 401)
 * @returns {Promise<{ token: string, tokenType: string, expiresAt: Date, source: 'memory'|'store'|'fetched' }>}
 */
async function getToken(connector, { forceRefresh = false } = {}) {
  const key = String(connector._id);
  if (!forceRefresh) {
    const cached = memoryCache.get(key);
    if (isFresh(cached)) return { ...cached, source: 'memory' };
    const persisted = await loadPersisted(key);
    if (isFresh(persisted)) {
      memoryCache.set(key, persisted);
      return { ...persisted, source: 'store' };
    }
  }

  if (!inFlight.has(key)) {
    inFlight.set(
      key,
      (async () => {
        try {
          const entry = await fetchToken(connector);
          memoryCache.set(key, entry);
          await persist(key, entry).catch(err => console.error('[Connector] Token cache write failed:', err.message));
          return entry;
        } finally {
          inFlight.delete(key);
        }
      })()
    );
  }
  const entry = await inFlight.get(key);
  return { ...entry, source: 'fetched' };
}

async function invalidate(connectorId) {
  memoryCache.delete(String(connectorId));
  await Connector.updateOne({ _id: connectorId }, { $unset: { token_cache: '' } }).catch(() => {});
}

/** Test helper. */
function _clearMemory() {
  memoryCache.clear();
  inFlight.clear();
}

module.exports = { getToken, invalidate, usesMachineToken, signJwt, TokenError, EXPIRY_SKEW_MS, _clearMemory };
