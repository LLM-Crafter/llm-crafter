'use strict';

/**
 * Connectors: CRUD, actions, test, health, inbound trigger secret, and the
 * public inbound trigger endpoint.
 */

const Connector = require('../../models/Connector');
const connectorService = require('../../services/connectors/connectorService');
const tokenProvider = require('../../services/connectors/tokenProvider');
const triggerService = require('../../services/connectors/triggerService');
const { applyAuthUpdate, decryptValue, MASK } = require('../../services/connectors/connectorSecrets');
const { assertUrlShape } = require('../../utils/urlSafety');
const { generateSecret, verifySignature, TIMESTAMP_HEADER, SIGNATURE_HEADER } = require('../../utils/webhookSigning');
const jsonPath = require('../../utils/jsonPath');
const { HttpError, handle, findScoped, requireFields, pagination } = require('./helpers');
const { scopedFilter } = require('../../middleware/tenantScope');

const FIELDS = ['name', 'description', 'base_url', 'default_headers', 'timeout_ms', 'retry', 'tls'];

function validateConnector(body, { partial = false } = {}) {
  const problems = [];
  if (!partial || body.base_url !== undefined) {
    try {
      assertUrlShape(body.base_url);
    } catch (e) {
      problems.push(`base_url: ${e.message}`);
    }
  }
  if (body.tls?.allow_insecure && !body.tls.reason) problems.push('tls.allow_insecure needs tls.reason (documented exception)');
  const auth = body.auth;
  if (auth) {
    if (auth.type === 'api_key' && !auth.key_name) problems.push('auth.key_name is required for api_key');
    if (auth.type === 'oauth2_client_credentials' && (!auth.token_url || !auth.client_id)) problems.push('auth.token_url and auth.client_id are required for oauth2_client_credentials');
    if (auth.type === 'jwt' && auth.jwt_exchange && !auth.token_url) problems.push('auth.token_url is required for jwt with jwt_exchange');
    if (auth.token_url) {
      try {
        assertUrlShape(auth.token_url);
      } catch (e) {
        problems.push(`auth.token_url: ${e.message}`);
      }
    }
  }
  for (const action of body.actions || []) problems.push(...validateAction(action).map(p => `actions.${action.name || '?'}: ${p}`));
  const names = (body.actions || []).map(a => a.name);
  if (new Set(names).size !== names.length) problems.push('action names must be unique');
  for (const [k, p] of Object.entries(body.inbound?.mapping || {})) {
    if (typeof p === 'string' && p.startsWith('$')) {
      try {
        jsonPath.assertValid(p);
      } catch (e) {
        problems.push(`inbound.mapping.${k}: ${e.message}`);
      }
    }
  }
  return problems;
}

function validateAction(action) {
  const problems = [];
  if (!action?.name || !/^[a-zA-Z0-9_.-]{1,64}$/.test(action.name)) problems.push('name must match [a-zA-Z0-9_.-]{1,64}');
  if (!action?.path) problems.push('path is required');
  if (action?.body_type === 'raw' && !action.file?.input) problems.push('raw body_type needs file.input');
  if (action?.file?.input && !['multipart', 'raw'].includes(action.body_type)) problems.push('file.input needs body_type multipart or raw');
  for (const [variable, path] of Object.entries(action?.response_mapping || {})) {
    try {
      jsonPath.assertValid(path);
    } catch (e) {
      problems.push(`response_mapping.${variable}: ${e.message}`);
    }
  }
  if (action?.ai_tool?.enabled && (action.file?.input || (action.inputs || []).some(i => i.type === 'media'))) {
    problems.push('actions that send a file cannot be AI tools');
  }
  return problems;
}

const serialize = c => (c?.toJSON ? c.toJSON() : c);

const create = handle(async (req, res) => {
  requireFields(req.body, ['name', 'base_url']);
  const problems = validateConnector(req.body);
  if (problems.length) throw new HttpError(400, 'INVALID_CONNECTOR', 'Invalid connector', problems);
  const body = req.body;
  const connector = new Connector({
    organization: req.tenant.organizationId,
    project: req.tenant.projectId,
    ...Object.fromEntries(FIELDS.filter(f => body[f] !== undefined).map(f => [f, body[f]])),
    auth: body.auth || { type: 'none' },
    actions: body.actions || [],
    inbound: body.inbound ? { ...body.inbound, secret: undefined } : undefined,
  });
  let inboundSecret = null;
  if (body.inbound?.enabled) {
    inboundSecret = body.inbound.secret && body.inbound.secret !== MASK ? body.inbound.secret : generateSecret();
    connector.inbound.secret = inboundSecret;
  }
  try {
    await connector.save();
  } catch (error) {
    if (error.code === 11000) throw new HttpError(409, 'CONNECTOR_EXISTS', `A connector named "${body.name}" already exists in this project`);
    throw error;
  }
  res.status(201).json({ success: true, data: serialize(connector), ...(inboundSecret ? { inbound_secret: inboundSecret } : {}) });
});

const list = handle(async (req, res) => {
  const { limit, offset } = pagination(req);
  const connectors = await Connector.find(scopedFilter(req)).sort({ created_at: -1 }).skip(offset).limit(limit);
  res.json({ success: true, data: connectors.map(serialize) });
});

const get = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  res.json({ success: true, data: serialize(connector) });
});

const update = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  const body = req.body || {};
  const problems = validateConnector({ ...body, base_url: body.base_url ?? connector.base_url }, { partial: true });
  if (problems.length) throw new HttpError(400, 'INVALID_CONNECTOR', 'Invalid connector', problems);
  for (const f of FIELDS) if (body[f] !== undefined) connector[f] = body[f];
  if (body.auth) {
    const current = connector.auth?.toObject ? connector.auth.toObject() : connector.auth || {};
    connector.auth = applyAuthUpdate(current, body.auth);
    await tokenProvider.invalidate(connector._id);
  }
  if (body.actions) connector.actions = body.actions;
  let inboundSecret = null;
  if (body.inbound) {
    const currentSecret = connector.inbound?.secret;
    connector.inbound = { ...(connector.inbound?.toObject?.() || {}), ...body.inbound, secret: currentSecret };
    // Enabling the trigger without a secret yet: generate one (returned once, like on create)
    if (connector.inbound.enabled && !currentSecret) {
      inboundSecret = generateSecret();
      connector.inbound.secret = inboundSecret;
    }
  }
  await connector.save();
  res.json({ success: true, data: serialize(connector), ...(inboundSecret ? { inbound_secret: inboundSecret } : {}) });
});

const remove = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  const Flow = require('../../models/Flow');
  const FlowVersion = require('../../models/FlowVersion');
  const flows = await Flow.find({ organization: connector.organization, project: connector.project, published_version: { $ne: null } }).lean();
  for (const flow of flows) {
    const v = await FlowVersion.findOne({ flow: flow._id, version: flow.published_version }).lean();
    const text = JSON.stringify(v?.definition || {});
    if (text.includes(`"${connector._id}"`) || text.includes(`"connector":"${connector.name}"`)) {
      throw new HttpError(409, 'CONNECTOR_IN_USE', `Flow "${flow.name}" (published v${flow.published_version}) uses this connector`);
    }
  }
  const OutboundSend = require('../../models/OutboundSend');
  const send = await OutboundSend.findOne({ 'jit.connector_id': String(connector._id), status: { $in: ['draft', 'scheduled', 'running', 'paused'] } }).select('name').lean();
  if (send) throw new HttpError(409, 'CONNECTOR_IN_USE', `Outbound send "${send.name}" fetches its variables through this connector`);
  await Connector.deleteOne({ _id: connector._id });
  res.json({ success: true });
});

const upsertAction = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  const action = { ...req.body, name: req.params.actionName };
  const problems = validateAction(action);
  if (problems.length) throw new HttpError(400, 'INVALID_ACTION', 'Invalid action', problems);
  const index = connector.actions.findIndex(a => a.name === action.name);
  if (index >= 0) connector.actions.set(index, action);
  else connector.actions.push(action);
  await connector.save();
  res.json({ success: true, data: serialize(connector).actions.find(a => a.name === action.name) });
});

const removeAction = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  const before = connector.actions.length;
  connector.actions = connector.actions.filter(a => a.name !== req.params.actionName);
  if (connector.actions.length === before) throw new HttpError(404, 'ACTION_NOT_FOUND', 'Action not found');
  await connector.save();
  res.json({ success: true });
});

/**
 * Test an action with sample inputs. Body: { inputs, send: true|false, sample_file?: { content_base64, mime_type, filename } }
 * send:false only builds the request (preview). Files come from sample_file, never from participants' media.
 */
const testAction = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  const action = connectorService.findAction(connector, req.params.actionName);
  if (!action) throw new HttpError(404, 'ACTION_NOT_FOUND', 'Action not found');
  const sample = req.body?.sample_file;
  const resolveMedia = async () => {
    if (!sample?.content_base64) throw new Error('This action sends a file: pass sample_file.content_base64');
    return { buffer: Buffer.from(sample.content_base64, 'base64'), mime_type: sample.mime_type || 'application/octet-stream', filename: sample.filename || 'sample.bin' };
  };
  const inputs = { ...(req.body?.inputs || {}) };
  if (action.file?.input && !inputs[action.file.input]) inputs[action.file.input] = 'sample_file';
  const started = Date.now();
  const auth = { type: connector.auth?.type || 'none' };
  if (tokenProvider.usesMachineToken(connector) && req.body?.send !== false) {
    try {
      const token = await tokenProvider.getToken(connector, { forceRefresh: req.body?.refresh_token === true });
      auth.token = { source: token.source, expires_at: token.expiresAt };
    } catch (error) {
      return res.json({ success: true, data: { ok: false, branch: 'error', error: { type: 'auth', message: error.message }, auth, latency_ms: Date.now() - started } });
    }
  }
  const result = await connectorService.executeAction(connector, action.name, inputs, {
    send: req.body?.send !== false,
    resolveMedia,
    recordHealth: true,
  });
  res.json({ success: true, data: { ...result, auth } });
});

const health = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  res.json({ success: true, data: { connector_id: connector._id, name: connector.name, ...(connector.health?.toObject?.() || connector.health) } });
});

const rotateInboundSecret = handle(async (req, res) => {
  const connector = await findScoped(Connector, req, req.params.connectorId, { what: 'connector' });
  const secret = generateSecret();
  connector.inbound = { ...(connector.inbound?.toObject?.() || {}), enabled: true, secret };
  await connector.save();
  res.json({ success: true, data: { inbound_secret: secret, trigger_url: `/api/v1/external/connectors/${connector._id}/trigger` } });
});

/**
 * Public inbound trigger: POST /api/v1/external/connectors/:connectorId/trigger
 * Auth: X-Crafter-Timestamp + X-Crafter-Signature (inbound secret), or an API key of
 * the connector's organization with scope connectors:write (when inbound.allow_api_key).
 */
const trigger = async (req, res) => {
  try {
    const connector = await Connector.findById(req.params.connectorId);
    if (!connector || !connector.inbound?.enabled) {
      return res.status(404).json({ error: 'Trigger endpoint not found', code: 'TRIGGER_NOT_FOUND' });
    }
    const signature = req.get(SIGNATURE_HEADER);
    if (signature) {
      const verdict = verifySignature({
        secrets: [decryptValue(connector.inbound.secret)],
        timestamp: req.get(TIMESTAMP_HEADER),
        signature,
        rawBody: req.rawBody || Buffer.from(''),
      });
      if (!verdict.ok) return res.status(401).json({ error: 'Invalid signature', code: 'INVALID_SIGNATURE', reason: verdict.reason });
    } else if (req.get('X-API-Key') || req.get('Authorization')) {
      if (!connector.inbound.allow_api_key) return res.status(401).json({ error: 'This trigger only accepts signed requests', code: 'SIGNATURE_REQUIRED' });
      const { apiKeyAuth } = require('../../middleware/apiKeyAuth');
      let passed = false;
      await apiKeyAuth(['connectors:write'])(req, res, () => {
        passed = true;
      });
      if (!passed) return undefined; // apiKeyAuth answered
      const keyOrg = String(req.apiKey.organization?._id || req.apiKey.organization);
      if (keyOrg !== String(connector.organization) || !req.apiKey.canAccessProject(connector.project)) {
        return res.status(404).json({ error: 'Trigger endpoint not found', code: 'TRIGGER_NOT_FOUND' });
      }
    } else {
      return res.status(401).json({ error: 'Signature or API key required', code: 'AUTH_REQUIRED' });
    }

    const result = await triggerService.accept(connector, req.body || {}, req.rawBody);
    return res.status(202).json({ success: true, ...result });
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error('[ConnectorTrigger] error:', error);
    return res.status(status).json({ error: status >= 500 ? 'Internal server error' : error.message, code: error.code || 'TRIGGER_FAILED' });
  }
};

module.exports = { create, list, get, update, remove, upsertAction, removeAction, testAction, health, rotateInboundSecret, trigger, validateConnector };
