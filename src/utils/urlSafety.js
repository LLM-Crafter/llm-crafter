'use strict';

/**
 * Outbound URL safety for user-configured endpoints (connectors, webhook
 * subscriptions). API-key holders choose these URLs, so without a check they
 * could make Crafter call internal services (cloud metadata at 169.254.169.254,
 * the database, localhost admin ports).
 *
 * Rules: http(s) only; https required unless ALLOW_INSECURE_HTTP_ENDPOINTS=true;
 * the host must resolve only to public addresses unless
 * CONNECTOR_ALLOW_PRIVATE_NETWORKS=true (needed for on-prem integrations and tests).
 */

const dns = require('dns').promises;
const net = require('net');

class UnsafeUrlError extends Error {
  constructor(message) {
    super(message);
    this.code = 'UNSAFE_URL';
    this.status = 400;
  }
}

function isPrivateIPv4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIPv6(ip) {
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::') return true;
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // unique local
  if (v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')) return true; // link local
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1]);
  return false;
}

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateIPv6(ip);
  return true;
}

/** Synchronous shape check (scheme, parseable). */
function assertUrlShape(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError(`Invalid URL: ${raw}`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new UnsafeUrlError('Only http(s) URLs are allowed');
  if (url.protocol === 'http:' && process.env.ALLOW_INSECURE_HTTP_ENDPOINTS !== 'true') {
    throw new UnsafeUrlError('Plain http URLs are not allowed; use https (or set ALLOW_INSECURE_HTTP_ENDPOINTS=true)');
  }
  if (url.username || url.password) throw new UnsafeUrlError('Credentials in the URL are not allowed');
  return url;
}

/** Full check including DNS resolution. */
async function assertSafeUrl(raw) {
  const url = assertUrlShape(raw);
  if (process.env.CONNECTOR_ALLOW_PRIVATE_NETWORKS === 'true') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(a => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new UnsafeUrlError(`${url.hostname} resolves to a private or reserved address`);
  }
  return url;
}

module.exports = { UnsafeUrlError, assertUrlShape, assertSafeUrl, isPrivateAddress };
