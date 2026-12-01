'use strict';

/**
 * Encryption of secrets stored in agent tool parameters (api_caller today).
 *
 * api_caller keeps its auth config in the free-form `agent.tools[].parameters`:
 *
 *   parameters.authentication            — tool-wide auth
 *   parameters.endpoints.<name>.authentication — per-endpoint auth
 *
 * Secret fields in those objects are stored encrypted with utils/encryption.js
 * (same scheme as the search/calendar tools and channel credentials) and only
 * decrypted at request time. Values that are already encrypted are left alone,
 * so re-saving an agent (or a client echoing the stored value back) is safe.
 */

const encryption = require('./encryption');

const SECRET_FIELDS = ['token', 'key_value', 'api_key', 'cookie', 'password', 'client_secret', 'secret', 'private_key'];

const isPlainSecret = value => typeof value === 'string' && value.length > 0 && !encryption.isEncrypted(value);

function encryptAuth(auth) {
  if (!auth || typeof auth !== 'object') return { auth, changed: false };
  let changed = false;
  const out = { ...auth };
  for (const field of SECRET_FIELDS) {
    if (isPlainSecret(out[field])) {
      out[field] = encryption.encrypt(out[field]);
      changed = true;
    }
  }
  return { auth: out, changed };
}

function decryptAuth(auth) {
  if (!auth || typeof auth !== 'object') return auth;
  const out = { ...auth };
  for (const field of SECRET_FIELDS) {
    if (typeof out[field] === 'string' && encryption.isEncrypted(out[field])) {
      out[field] = encryption.decrypt(out[field]);
    }
  }
  return out;
}

/**
 * Returns `{ parameters, changed }` with every secret in api_caller-style
 * parameters encrypted.
 */
function encryptToolParameters(parameters) {
  if (!parameters || typeof parameters !== 'object') return { parameters, changed: false };
  let changed = false;
  const out = { ...parameters };

  if (out.authentication) {
    const result = encryptAuth(out.authentication);
    out.authentication = result.auth;
    changed = changed || result.changed;
  }
  if (out.endpoints && typeof out.endpoints === 'object') {
    const endpoints = {};
    for (const [name, endpoint] of Object.entries(out.endpoints)) {
      if (endpoint && typeof endpoint === 'object' && endpoint.authentication) {
        const result = encryptAuth(endpoint.authentication);
        endpoints[name] = { ...endpoint, authentication: result.auth };
        changed = changed || result.changed;
      } else {
        endpoints[name] = endpoint;
      }
    }
    out.endpoints = endpoints;
  }
  return { parameters: out, changed };
}

/** Whether any secret in the parameters is still stored in plaintext. */
function hasPlaintextSecrets(parameters) {
  return encryptToolParametersDryRun(parameters);
}

function encryptToolParametersDryRun(parameters) {
  const check = auth => auth && SECRET_FIELDS.some(f => isPlainSecret(auth[f]));
  if (!parameters || typeof parameters !== 'object') return false;
  if (check(parameters.authentication)) return true;
  return Object.values(parameters.endpoints || {}).some(e => e && check(e.authentication));
}

/** Tools whose parameters carry api_caller-style auth. */
const TOOLS_WITH_AUTH = new Set(['api_caller']);

module.exports = {
  SECRET_FIELDS,
  TOOLS_WITH_AUTH,
  encryptAuth,
  decryptAuth,
  encryptToolParameters,
  hasPlaintextSecrets,
};
