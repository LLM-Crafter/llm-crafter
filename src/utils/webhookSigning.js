'use strict';

/**
 * Crafter webhook signatures (outbound event deliveries, and inbound connector
 * triggers signed the same way).
 *
 *   X-Crafter-Timestamp: <unix seconds>
 *   X-Crafter-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>
 *
 * Replay protection: the receiver rejects timestamps more than `toleranceSec`
 * (default 300 s) away from its clock, and the signed string includes the
 * timestamp, so an old signature can't be reused with a new timestamp. Each
 * delivery also carries a unique X-Crafter-Event-Id the receiver can use to
 * drop duplicates.
 */

const crypto = require('crypto');

const TIMESTAMP_HEADER = 'X-Crafter-Timestamp';
const SIGNATURE_HEADER = 'X-Crafter-Signature';
const DEFAULT_TOLERANCE_SEC = 300;

function computeSignature(secret, timestamp, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  return crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), body]))
    .digest('hex');
}

/**
 * @returns {{ [TIMESTAMP_HEADER]: string, [SIGNATURE_HEADER]: string }}
 */
function signPayload(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const ts = String(timestamp);
  return {
    [TIMESTAMP_HEADER]: ts,
    [SIGNATURE_HEADER]: `v1=${computeSignature(secret, ts, rawBody)}`,
  };
}

/**
 * Verify a signed request. Accepts several secrets (rotation).
 * @returns {{ ok: boolean, reason?: string }}
 */
function verifySignature({ secrets, timestamp, signature, rawBody, toleranceSec = DEFAULT_TOLERANCE_SEC, now = Date.now() }) {
  const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(Boolean);
  if (list.length === 0) return { ok: false, reason: 'no_secret' };
  if (!timestamp || !signature) return { ok: false, reason: 'missing_signature' };

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'invalid_timestamp' };
  if (Math.abs(now / 1000 - ts) > toleranceSec) return { ok: false, reason: 'timestamp_out_of_tolerance' };

  const provided = String(signature).replace(/^v1=/, '');
  if (!/^[0-9a-f]{64}$/i.test(provided)) return { ok: false, reason: 'invalid_signature' };
  const given = Buffer.from(provided, 'hex');

  const ok = list.some(secret => {
    const expected = Buffer.from(computeSignature(secret, String(timestamp), rawBody), 'hex');
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
  return ok ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}

function generateSecret() {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

module.exports = {
  TIMESTAMP_HEADER,
  SIGNATURE_HEADER,
  DEFAULT_TOLERANCE_SEC,
  computeSignature,
  signPayload,
  verifySignature,
  generateSecret,
};
