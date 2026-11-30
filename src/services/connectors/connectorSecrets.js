'use strict';

/**
 * Secret handling for Connector documents: encrypt on save, mask on output,
 * decrypt at request time only.
 */

const encryption = require('../../utils/encryption');

const AUTH_SECRET_FIELDS = ['key_value', 'token', 'password', 'client_secret', 'secret', 'private_key'];
const MASK = '********';

const isPlain = v => typeof v === 'string' && v.length > 0 && v !== MASK && !encryption.isEncrypted(v);

/** Encrypts plaintext secrets on a Connector document in place. */
function encryptConnectorSecrets(doc) {
  if (doc.auth) {
    for (const field of AUTH_SECRET_FIELDS) {
      if (isPlain(doc.auth[field])) doc.auth[field] = encryption.encrypt(doc.auth[field]);
    }
  }
  if (doc.inbound && isPlain(doc.inbound.secret)) {
    doc.inbound.secret = encryption.encrypt(doc.inbound.secret);
  }
  if (doc.token_cache && isPlain(doc.token_cache.access_token)) {
    doc.token_cache.access_token = encryption.encrypt(doc.token_cache.access_token);
  }
}

function decryptValue(value) {
  if (!value) return value;
  return encryption.isEncrypted(value) ? encryption.decrypt(value) : value;
}

/** Plain auth config for making a request. */
function decryptedAuth(connector) {
  const auth = connector.auth?.toObject ? connector.auth.toObject() : { ...(connector.auth || {}) };
  for (const field of AUTH_SECRET_FIELDS) {
    if (auth[field]) auth[field] = decryptValue(auth[field]);
  }
  return auth;
}

/** API output: secrets replaced by a mask plus `has_<field>` flags. */
function maskConnectorSecrets(ret) {
  if (ret.auth) {
    for (const field of AUTH_SECRET_FIELDS) {
      if (ret.auth[field]) {
        ret.auth[field] = MASK;
        ret.auth[`has_${field}`] = true;
      }
    }
  }
  if (ret.inbound?.secret) {
    ret.inbound.secret = MASK;
    ret.inbound.has_secret = true;
  }
  delete ret.token_cache;
  ret.id = ret._id;
  delete ret.__v;
  return ret;
}

/**
 * Applies an update body to the auth sub-document. A masked value ("********")
 * or an omitted secret keeps the stored one; null clears it.
 */
function applyAuthUpdate(current = {}, update = {}) {
  const next = { ...current, ...update };
  for (const field of AUTH_SECRET_FIELDS) {
    if (update[field] === MASK || update[field] === undefined) next[field] = current[field];
  }
  return next;
}

module.exports = {
  AUTH_SECRET_FIELDS,
  MASK,
  encryptConnectorSecrets,
  decryptedAuth,
  decryptValue,
  maskConnectorSecrets,
  applyAuthUpdate,
};
