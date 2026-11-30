'use strict';

/**
 * Meta webhook signature verification (WhatsApp Cloud API, Instagram, Messenger).
 *
 * Meta signs every webhook POST with the **app secret** of the app that the
 * webhook subscription belongs to:
 *
 *   X-Hub-Signature-256: sha256=<hex HMAC-SHA256(appSecret, rawBody)>
 *
 * The HMAC is computed over the exact bytes Meta sent, so it must be checked
 * against `req.rawBody` (captured in app.js), never against re-serialised JSON.
 *
 * Secrets, in order:
 *   1. a per-channel secret (ChannelConfig.whatsapp.credentials.app_secret, encrypted)
 *   2. META_APP_SECRET — one or more secrets, comma-separated, so a secret can be
 *      rotated (or several Meta apps can share the shared webhook) without downtime.
 *
 * When a secret is known, the signature must match one of them. When none is known
 * (e.g. numbers onboarded through a third-party Meta app whose secret this instance
 * doesn't have), the request is accepted unverified — unless
 * META_WEBHOOK_SIGNATURE_REQUIRED=true, which rejects it ("fail closed").
 * For local development only, META_WEBHOOK_SIGNATURE_DISABLED=true skips the check
 * entirely and logs a warning on every request.
 */

const crypto = require('crypto');
const encryption = require('./encryption');

const HEADER = 'x-hub-signature-256';

function safeDecrypt(value) {
  if (!value) return null;
  try {
    return encryption.isEncrypted(value) ? encryption.decrypt(value) : value;
  } catch {
    return null;
  }
}

/** Secrets from META_APP_SECRET (comma-separated). */
function envSecrets() {
  return String(process.env.META_APP_SECRET || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

/** META_WEBHOOK_SIGNATURE_REQUIRED=true: reject webhooks for which no secret is known. */
function signatureRequired() {
  return process.env.META_WEBHOOK_SIGNATURE_REQUIRED === 'true';
}

/**
 * Constant-time check of one `sha256=<hex>` signature against the raw body.
 * @param {Buffer|string} rawBody
 * @param {string} signatureHeader
 * @param {string} secret
 */
function matches(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader || !rawBody) return false;
  const [algo, provided] = String(signatureHeader).split('=');
  if (algo !== 'sha256' || !provided || !/^[0-9a-f]{64}$/i.test(provided)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(provided, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * @param {Object} req - Express request (needs headers and rawBody)
 * @param {Object} [opts]
 * @param {string[]} [opts.extraSecrets] - per-channel secrets (may be encrypted)
 * @returns {{ ok: boolean, reason?: string }}
 */
function verifyMetaRequest(req, opts = {}) {
  if (process.env.META_WEBHOOK_SIGNATURE_DISABLED === 'true') {
    console.warn('[MetaSignature] Signature check DISABLED (META_WEBHOOK_SIGNATURE_DISABLED=true) — never use this in production');
    return { ok: true, reason: 'disabled' };
  }

  const secrets = [
    ...(opts.extraSecrets || []).map(safeDecrypt).filter(Boolean),
    ...envSecrets(),
  ];
  if (secrets.length === 0) {
    return signatureRequired()
      ? { ok: false, reason: 'no_app_secret_configured' }
      : { ok: true, reason: 'unverified_no_app_secret' };
  }

  const header = req.headers?.[HEADER] || (typeof req.get === 'function' ? req.get(HEADER) : null);
  if (!header) return { ok: false, reason: 'missing_signature' };
  if (!req.rawBody) return { ok: false, reason: 'missing_raw_body' };

  const ok = secrets.some(secret => matches(req.rawBody, header, secret));
  return ok ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}

/** Sign a body the way Meta does (used by tests and the mock tooling). */
function signMetaBody(rawBody, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

module.exports = { verifyMetaRequest, signMetaBody, matches, signatureRequired };
