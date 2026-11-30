'use strict';

/**
 * ConnectorService — runs connector actions against outside APIs.
 *
 * executeAction(connector, actionName, inputs, opts) →
 *   {
 *     ok: boolean,
 *     branch: 'success' | 'error' | 'timeout' | <error_mapping branch>,
 *     status: <HTTP status | null>,
 *     data: <parsed reply>,
 *     outputs: { variable: value } (response_mapping applied),
 *     latency_ms, attempts,
 *     error: { type: 'timeout'|'http'|'network'|'auth'|'validation'|'unsafe_url', message, status } | null,
 *     request: { method, url, headers (masked), body_type }  // for test/debug output
 *   }
 *
 * It never throws for outside-API problems — flows branch on the result.
 */

const axios = require('axios');
const https = require('https');
const http = require('http');
const jsonPath = require('../../utils/jsonPath');
const valueTemplate = require('../../utils/valueTemplate');
const { assertSafeUrl } = require('../../utils/urlSafety');
const { decryptedAuth } = require('./connectorSecrets');
const tokenProvider = require('./tokenProvider');
const Connector = require('../../models/Connector');

const DEFAULT_RETRY_ON = [429, 502, 503, 504, 'timeout', 'network'];
const SENSITIVE_HEADERS = /^(authorization|cookie|x-api-key|proxy-authorization)$/i;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function findAction(connector, name) {
  return (connector.actions || []).find(a => a.name === name) || null;
}

function maskHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers || {}).map(([k, v]) => [k, SENSITIVE_HEADERS.test(k) ? '********' : v])
  );
}

function joinUrl(base, path) {
  const b = String(base).replace(/\/+$/, '');
  const p = String(path || '').replace(/^\/+/, '');
  return p ? `${b}/${p}` : b;
}

function fillPath(path, inputs) {
  return String(path).replace(/\{([A-Za-z0-9_.-]+)\}/g, (_, key) => {
    const value = valueTemplate.lookup(inputs, key);
    if (value === undefined || value === null) {
      const err = new Error(`Missing path parameter "${key}"`);
      err.type = 'validation';
      throw err;
    }
    return encodeURIComponent(String(value));
  });
}

function validateInputs(action, inputs) {
  const missing = (action.inputs || [])
    .filter(i => i.required && (inputs[i.name] === undefined || inputs[i.name] === null || inputs[i.name] === ''))
    .map(i => i.name);
  if (missing.length > 0) {
    const err = new Error(`Missing required input(s): ${missing.join(', ')}`);
    err.type = 'validation';
    throw err;
  }
}

/** Auth headers / query params for one request. */
async function applyAuth(connector, headers, url, { forceRefresh = false } = {}) {
  const auth = decryptedAuth(connector);
  switch (auth.type) {
    case 'api_key':
      if (auth.key_location === 'query') url.searchParams.set(auth.key_name, auth.key_value || '');
      else headers[auth.key_name || 'X-API-Key'] = auth.key_value || '';
      break;
    case 'bearer':
      headers[auth.header_name || 'Authorization'] = `${auth.header_scheme || 'Bearer'} ${auth.token || ''}`.trim();
      break;
    case 'basic':
      headers.Authorization = `Basic ${Buffer.from(`${auth.username || ''}:${auth.password || ''}`).toString('base64')}`;
      break;
    case 'oauth2_client_credentials':
    case 'jwt': {
      const { token, tokenType } = await tokenProvider.getToken(connector, { forceRefresh });
      const scheme = auth.header_scheme || (tokenType && /^bearer$/i.test(tokenType) ? 'Bearer' : tokenType) || 'Bearer';
      headers[auth.header_name || 'Authorization'] = `${scheme} ${token}`.trim();
      break;
    }
    default:
      break;
  }
}

async function buildBody(action, inputs, view, resolveMedia) {
  const bodyType = action.body_type || 'json';
  const method = (action.method || 'GET').toUpperCase();
  if (bodyType === 'none' || method === 'GET' || method === 'DELETE') return { data: undefined, headers: {} };

  const fileInput = action.file?.input;
  const fields = action.body ? valueTemplate.render(action.body, view) : null;

  if (bodyType === 'json') {
    let data = fields;
    if (data === null || data === undefined) {
      data = { ...inputs };
      if (fileInput) delete data[fileInput];
    }
    return { data: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } };
  }
  if (bodyType === 'form') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(fields || inputs)) {
      if (v !== undefined && v !== null && k !== fileInput) params.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    return { data: params.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
  }

  // multipart / raw need the file
  let file = null;
  if (fileInput) {
    const ref = inputs[fileInput];
    if (!ref) {
      const err = new Error(`Missing file input "${fileInput}"`);
      err.type = 'validation';
      throw err;
    }
    if (!resolveMedia) {
      const err = new Error('This action sends a file but no media resolver was provided');
      err.type = 'validation';
      throw err;
    }
    file = await resolveMedia(ref);
  }

  if (bodyType === 'raw') {
    if (!file) return { data: typeof fields === 'string' ? fields : JSON.stringify(fields), headers: {} };
    return { data: file.buffer, headers: { 'Content-Type': file.mime_type || 'application/octet-stream' } };
  }

  // multipart
  const form = new FormData();
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue;
    form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  if (file) {
    const filename = action.file?.filename
      ? String(valueTemplate.render(action.file.filename, { ...view, file }))
      : file.filename || 'upload.bin';
    form.append(
      action.file?.field_name || 'file',
      new Blob([file.buffer], { type: file.mime_type || 'application/octet-stream' }),
      filename
    );
  }
  return { data: form, headers: {} };
}

function parseBody(raw, contentType) {
  if (raw === undefined || raw === null) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (text === '') return null;
  if (/json/i.test(contentType || '') || /^[\s]*[{[]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function isSuccess(action, status) {
  if (action.success_statuses?.length) return action.success_statuses.includes(status);
  return status >= 200 && status < 300;
}

function matchErrorMapping(action, status, data) {
  for (const rule of action.error_mapping || []) {
    const when = rule.when || {};
    let match = true;
    if (when.status !== undefined) {
      const list = Array.isArray(when.status) ? when.status : [when.status];
      match = match && list.includes(status);
    }
    if (when.status_range) {
      const [lo, hi] = when.status_range;
      match = match && status >= lo && status <= hi;
    }
    if (when.path) {
      const value = jsonPath.query(data, when.path);
      if (when.equals !== undefined) match = match && value === when.equals;
      if (when.in !== undefined) match = match && Array.isArray(when.in) && when.in.includes(value);
      if (when.exists !== undefined) match = match && (value !== undefined) === Boolean(when.exists);
    }
    if (match && rule.branch) return rule;
  }
  return null;
}

function shouldRetry(retryOn, outcome) {
  if (outcome.errorType === 'timeout') return retryOn.includes('timeout');
  if (outcome.errorType === 'network') return retryOn.includes('network');
  if (outcome.status) return retryOn.includes(outcome.status);
  return false;
}

async function updateHealth(connector, { ok, status, latency, error, actionName }) {
  try {
    const prevStatus = connector.health?.status || 'unknown';
    const failures = ok ? 0 : (connector.health?.consecutive_failures || 0) + 1;
    const nextStatus = ok ? 'healthy' : failures >= 3 ? 'failing' : 'degraded';
    const $set = {
      'health.status': nextStatus,
      'health.last_latency_ms': latency,
      'health.last_status_code': status || null,
      'health.last_action': actionName,
      'health.consecutive_failures': failures,
      'health.checked_at': new Date(),
    };
    if (ok) $set['health.last_success_at'] = new Date();
    else {
      $set['health.last_error_at'] = new Date();
      $set['health.last_error'] = String(error || 'error').slice(0, 500);
    }
    await Connector.updateOne({ _id: connector._id }, { $set });
    if (connector.health) Object.assign(connector.health, { status: nextStatus, consecutive_failures: failures });
    if (prevStatus !== nextStatus && (nextStatus === 'failing' || prevStatus === 'failing' || prevStatus === 'unknown')) {
      require('../eventService').emitSafe('connector.health_changed', {
        organization: connector.organization,
        project: connector.project,
        data: { connector_id: connector._id, name: connector.name, from: prevStatus, to: nextStatus, last_error: ok ? null : error },
      });
    }
  } catch (err) {
    console.error('[Connector] Health update failed:', err.message);
  }
}

/**
 * @param {Object} connector - Connector document (auth secrets encrypted)
 * @param {string} actionName
 * @param {Object} inputs
 * @param {Object} [opts]
 * @param {(ref:string) => Promise<{buffer:Buffer,mime_type:string,filename:string}>} [opts.resolveMedia]
 * @param {boolean} [opts.send=true]   - false → build the request only (preview)
 * @param {boolean} [opts.recordHealth=true]
 * @param {number}  [opts.timeoutMs]
 */
async function executeAction(connector, actionName, inputs = {}, opts = {}) {
  const { resolveMedia = null, send = true, recordHealth = true } = opts;
  const started = Date.now();
  const action = findAction(connector, actionName);
  const base = { ok: false, branch: 'error', status: null, data: null, outputs: {}, latency_ms: 0, attempts: 0 };
  if (!action) {
    return { ...base, error: { type: 'validation', message: `Unknown action "${actionName}" on connector ${connector.name}` } };
  }

  const view = { ...inputs, inputs };
  let url;
  let headers;
  let body;
  try {
    validateInputs(action, inputs);
    url = new URL(joinUrl(connector.base_url, fillPath(action.path, inputs)));
    for (const [k, v] of Object.entries(valueTemplate.render(action.query || {}, view))) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    await assertSafeUrl(url.toString());
    headers = {
      Accept: 'application/json',
      ...valueTemplate.render(connector.default_headers || {}, view),
      ...valueTemplate.render(action.headers || {}, view),
      // e.g. Idempotency-Key from the flow runtime
      ...(opts.headers || {}),
    };
    body = await buildBody(action, inputs, view, resolveMedia);
    Object.assign(headers, body.headers);
  } catch (error) {
    return {
      ...base,
      error: { type: error.code === 'UNSAFE_URL' ? 'unsafe_url' : error.type || 'validation', message: error.message },
    };
  }

  const request = {
    method: (action.method || 'GET').toUpperCase(),
    url: url.toString(),
    headers: maskHeaders(headers),
    body_type: action.body_type || 'json',
  };
  if (!send) return { ...base, ok: true, branch: 'preview', request, error: null };

  const timeout = opts.timeoutMs || action.timeout_ms || connector.timeout_ms || 10000;
  const maxAttempts = action.retry?.max_attempts || connector.retry?.max_attempts || 1;
  const backoff = action.retry?.backoff_ms ?? connector.retry?.backoff_ms ?? 500;
  const retryOn = action.retry?.retry_on || DEFAULT_RETRY_ON;
  const agentOpts = { rejectUnauthorized: !connector.tls?.allow_insecure };

  let attempt = 0;
  let refreshedAuth = false;
  let outcome;
  while (attempt < maxAttempts) {
    attempt++;
    const reqHeaders = { ...headers };
    const reqUrl = new URL(url.toString());
    try {
      await applyAuth(connector, reqHeaders, reqUrl, { forceRefresh: refreshedAuth });
    } catch (error) {
      outcome = { errorType: 'auth', message: error.message, status: error.status || null };
      break;
    }

    try {
      const response = await axios.request({
        method: request.method,
        url: reqUrl.toString(),
        headers: reqHeaders,
        data: body.data,
        timeout,
        responseType: 'arraybuffer',
        maxContentLength: MAX_RESPONSE_BYTES,
        maxBodyLength: 50 * 1024 * 1024,
        maxRedirects: 0,
        validateStatus: () => true,
        httpsAgent: new https.Agent(agentOpts),
        httpAgent: new http.Agent(),
        transformRequest: [data => data],
      });
      const data = parseBody(response.data, response.headers?.['content-type']);
      outcome = { status: response.status, data, headers: response.headers };

      // An expired or revoked machine token: refresh once and retry right away
      if (response.status === 401 && tokenProvider.usesMachineToken(connector) && !refreshedAuth) {
        refreshedAuth = true;
        await tokenProvider.invalidate(connector._id);
        attempt--; // the refresh retry doesn't count
        continue;
      }
      if (isSuccess(action, response.status)) break;
      outcome.errorType = 'http';
      outcome.message = `HTTP ${response.status}`;
    } catch (error) {
      const timedOut = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message);
      outcome = { errorType: timedOut ? 'timeout' : 'network', message: error.code || error.message, status: null };
    }

    if (attempt < maxAttempts && shouldRetry(retryOn, outcome)) {
      const retryAfter = Number(outcome.headers?.['retry-after']);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 30000)
        : backoff * Math.pow(2, attempt - 1) + Math.floor(Math.random() * backoff);
      await sleep(delay);
      continue;
    }
    break;
  }

  const latency = Date.now() - started;
  const result = {
    ...base,
    status: outcome.status ?? null,
    data: outcome.data ?? null,
    latency_ms: latency,
    attempts: attempt,
    request,
  };

  const mapped = outcome.status ? matchErrorMapping(action, outcome.status, outcome.data) : null;
  if (!outcome.errorType && !mapped) {
    result.ok = true;
    result.branch = 'success';
    result.error = null;
    try {
      result.outputs = jsonPath.applyMapping(outcome.data, action.response_mapping || {});
    } catch (error) {
      result.ok = false;
      result.branch = 'error';
      result.error = { type: 'mapping', message: error.message };
    }
  } else {
    result.branch = mapped ? mapped.branch : outcome.errorType === 'timeout' ? 'timeout' : 'error';
    result.error = {
      type: mapped ? 'mapped' : outcome.errorType,
      message: mapped ? `Matched error mapping → ${mapped.branch}` : outcome.message,
      status: outcome.status ?? null,
    };
    // Error replies can still carry useful fields (e.g. a reason)
    if (outcome.data && typeof outcome.data === 'object') {
      try {
        result.outputs = jsonPath.applyMapping(outcome.data, mapped?.response_mapping || {});
      } catch {
        result.outputs = {};
      }
    }
  }

  if (recordHealth) {
    // A mapped business error (e.g. "duplicate document") means the API is up
    const apiUp = result.ok || Boolean(mapped) || (outcome.status && outcome.status < 500 && outcome.status !== 429);
    await updateHealth(connector, {
      ok: apiUp,
      status: outcome.status,
      latency,
      error: result.error?.message,
      actionName,
    });
  }
  return result;
}

/** Tool definition (name/description/JSON schema) for exposing an action to the LLM. */
function actionAsTool(connector, action, toolName) {
  const properties = {};
  const required = [];
  for (const input of action.inputs || []) {
    if (input.type === 'media') continue;
    properties[input.name] = {
      type: ['string', 'number', 'boolean', 'object'].includes(input.type) ? input.type : 'string',
      description: input.description || input.name,
    };
    if (input.required) required.push(input.name);
  }
  return {
    name: toolName,
    description: action.ai_tool?.description || action.description || `${connector.name}: ${action.name}`,
    parameters: { type: 'object', properties, required, additionalProperties: false },
  };
}

/** Whether an action may ever be given to the LLM (never when it sends a file). */
function actionAllowedForAi(action) {
  return Boolean(action?.ai_tool?.enabled) && !action.file?.input && !(action.inputs || []).some(i => i.type === 'media');
}

module.exports = {
  executeAction,
  findAction,
  actionAsTool,
  actionAllowedForAi,
  matchErrorMapping,
  maskHeaders,
};
