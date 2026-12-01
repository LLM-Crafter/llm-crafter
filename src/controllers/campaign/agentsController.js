'use strict';

/**
 * Flow agents: create, update, activate/deactivate, duplicate, attach WhatsApp.
 */

const Agent = require('../../models/Agent');
const ApiKey = require('../../models/ApiKey');
const Flow = require('../../models/Flow');
const FlowVersion = require('../../models/FlowVersion');
const ChannelConfig = require('../../models/ChannelConfig');
const encryption = require('../../utils/encryption');
const channelOrchestrator = require('../../services/channelOrchestrator');
const optOutService = require('../../services/optOutService');
const { HttpError, handle, findScoped, requireFields } = require('./helpers');
const { scopedFilter } = require('../../middleware/tenantScope');

const EDITABLE = ['name', 'description'];

function serialize(agent, channel = null) {
  const a = agent?.toObject ? agent.toObject() : agent;
  return {
    id: a._id,
    name: a.name,
    description: a.description,
    type: a.type,
    is_active: a.is_active,
    flow_id: a.flow_config?.flow_id || null,
    campaign_key: a.flow_config?.campaign_key || null,
    llm: { api_key_id: a.api_key?._id || a.api_key, model: a.llm_settings?.model },
    opt_out: { ...(a.opt_out || {}), enabled: optOutService.isEnabled(a) },
    gdpr: a.gdpr,
    whatsapp: channel
      ? {
        enabled: Boolean(channel.whatsapp?.enabled),
        provider: channel.whatsapp?.provider,
        phone_number: channel.whatsapp?.phone_number || null,
        phone_number_id: channel.whatsapp?.credentials?.phone_number_id || null,
        waba_id: channel.whatsapp?.credentials?.waba_id || null,
        disconnection: channel.whatsapp?.disconnection?.event ? channel.whatsapp.disconnection : null,
      }
      : undefined,
    created_at: a.createdAt,
    updated_at: a.updatedAt,
  };
}

async function resolveLlmKey(req, apiKeyId) {
  const filter = { project: req.tenant.projectId };
  if (apiKeyId) filter._id = apiKeyId;
  const key = await ApiKey.findOne(filter).select('_id').lean();
  if (!key) {
    throw new HttpError(400, 'LLM_API_KEY_REQUIRED', apiKeyId ? 'llm.api_key_id not found in this project' : 'The project has no LLM API key; create one or pass llm.api_key_id');
  }
  return key._id;
}

async function checkFlow(req, flowId) {
  if (!flowId) return null;
  const flow = await Flow.findOne(scopedFilter(req, { _id: flowId })).select('_id').lean();
  if (!flow) throw new HttpError(400, 'FLOW_NOT_FOUND', 'flow_id not found in this project');
  return flow._id;
}

function applyOptOut(agent, optOut) {
  try {
    optOutService.applySettings(agent, optOut);
  } catch (error) {
    throw new HttpError(400, error.code || 'INVALID_OPT_OUT', error.message);
  }
}

const create = handle(async (req, res) => {
  requireFields(req.body, ['name']);
  const body = req.body;
  const agent = new Agent({
    name: body.name,
    description: body.description || '',
    type: 'flow',
    organization: req.tenant.organizationId,
    project: req.tenant.projectId,
    system_prompt: body.system_prompt || 'Flow agent (conversations run by the flow engine).',
    api_key: await resolveLlmKey(req, body.llm?.api_key_id),
    llm_settings: { model: body.llm?.model || 'gpt-4.1-mini' },
    flow_config: { flow_id: await checkFlow(req, body.flow_id), campaign_key: body.campaign_key || null },
    is_active: body.is_active !== false,
    gdpr: body.gdpr || undefined,
  });
  applyOptOut(agent, body.opt_out);
  try {
    await agent.save();
  } catch (error) {
    if (error.code === 11000) throw new HttpError(409, 'AGENT_EXISTS', `An agent named "${body.name}" already exists in this project`);
    throw error;
  }
  res.status(201).json({ success: true, data: serialize(agent) });
});

const list = handle(async (req, res) => {
  const agents = await Agent.find(scopedFilter(req, { type: 'flow' })).sort({ createdAt: -1 });
  const configs = await ChannelConfig.find({ agent: { $in: agents.map(a => a._id) } }).lean();
  const byAgent = new Map(configs.map(c => [String(c.agent), c]));
  res.json({ success: true, data: agents.map(a => serialize(a, byAgent.get(String(a._id)) || null)) });
});

const get = handle(async (req, res) => {
  const agent = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
  const config = await ChannelConfig.findOne({ agent: agent._id }).lean();
  res.json({ success: true, data: serialize(agent, config) });
});

const update = handle(async (req, res) => {
  const agent = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
  const body = req.body || {};
  for (const key of EDITABLE) if (body[key] !== undefined) agent[key] = body[key];
  if (body.flow_id !== undefined) agent.flow_config.flow_id = await checkFlow(req, body.flow_id);
  if (body.campaign_key !== undefined) agent.flow_config.campaign_key = body.campaign_key || null;
  if (body.llm?.api_key_id) agent.api_key = await resolveLlmKey(req, body.llm.api_key_id);
  if (body.llm?.model) agent.llm_settings.model = body.llm.model;
  if (body.gdpr) agent.gdpr = { ...(agent.gdpr?.toObject?.() || agent.gdpr || {}), ...body.gdpr };
  applyOptOut(agent, body.opt_out);
  await agent.save();
  res.json({ success: true, data: serialize(agent) });
});

const setActive = active =>
  handle(async (req, res) => {
    const agent = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
    if (active && agent.type === 'flow' && agent.flow_config?.flow_id) {
      const flow = await Flow.findById(agent.flow_config.flow_id).select('published_version').lean();
      if (!flow?.published_version) throw new HttpError(409, 'FLOW_NOT_PUBLISHED', 'Publish a version of the flow before activating the agent');
    }
    agent.is_active = active;
    await agent.save();
    res.json({ success: true, data: serialize(agent) });
  });

/** Copy an agent (and by default its flow, as version 1 of a new flow) to reuse a campaign. */
const duplicate = handle(async (req, res) => {
  const source = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
  requireFields(req.body, ['name']);
  let flowId = source.flow_config?.flow_id || null;
  if (flowId && req.body.duplicate_flow !== false) {
    const flow = await Flow.findById(flowId);
    const versionNumber = flow.published_version || flow.latest_version;
    const version = versionNumber ? await FlowVersion.findOne({ flow: flow._id, version: versionNumber }).lean() : null;
    const flowService = require('../../services/flow/flowService');
    const copy = await flowService.createFlow({
      organization: req.tenant.organizationId,
      project: req.tenant.projectId,
      name: req.body.flow_name || `${flow.name} (copy ${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 6)})`,
      description: flow.description,
    });
    if (version) await flowService.createVersion(copy, version.definition, { notes: `Copied from flow ${flow._id} v${version.version}` });
    flowId = copy._id;
  }
  const doc = source.toObject();
  delete doc._id;
  delete doc.createdAt;
  delete doc.updatedAt;
  const agent = new Agent({
    ...doc,
    name: req.body.name,
    is_active: false,
    flow_config: { flow_id: flowId, campaign_key: req.body.campaign_key || null },
  });
  try {
    await agent.save();
  } catch (error) {
    if (error.code === 11000) throw new HttpError(409, 'AGENT_EXISTS', `An agent named "${req.body.name}" already exists in this project`);
    throw error;
  }
  res.status(201).json({ success: true, data: serialize(agent) });
});

/**
 * Attach a WhatsApp Cloud API number (credentials from Embedded Signup + token exchange).
 * Body: { phone_number_id, waba_id, access_token, phone_number?, app_secret?, verify_token?, enabled? }
 */
const attachWhatsApp = handle(async (req, res) => {
  const agent = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
  const body = req.body || {};
  requireFields(body, ['phone_number_id', 'waba_id', 'access_token']);

  // One number can only serve one agent at a time
  const clash = await ChannelConfig.findOne({
    agent: { $ne: agent._id },
    'whatsapp.credentials.phone_number_id': String(body.phone_number_id),
    'whatsapp.enabled': true,
  })
    .select('agent organization')
    .lean();
  if (clash) {
    throw new HttpError(409, 'PHONE_NUMBER_IN_USE', clash.organization === req.tenant.organizationId ? `This number is connected to agent ${clash.agent}` : 'This number is connected to another agent');
  }

  let config = await ChannelConfig.findOne({ agent: agent._id });
  if (!config) config = new ChannelConfig({ agent: agent._id, organization: agent.organization, project: agent.project });
  const enc = v => (encryption.isEncrypted(v) ? v : encryption.encrypt(v));
  config.whatsapp = config.whatsapp || {};
  config.whatsapp.provider = 'meta';
  config.whatsapp.credentials = config.whatsapp.credentials || {};
  config.whatsapp.credentials.phone_number_id = String(body.phone_number_id);
  config.whatsapp.credentials.waba_id = String(body.waba_id);
  config.whatsapp.credentials.access_token = enc(String(body.access_token));
  if (body.app_secret) config.whatsapp.credentials.app_secret = enc(String(body.app_secret));
  if (body.phone_number) config.whatsapp.phone_number = body.phone_number;
  if (body.verify_token) config.whatsapp.verify_token = body.verify_token;
  if (body.media_retention_days !== undefined) config.whatsapp.media_retention_days = body.media_retention_days || null;
  config.whatsapp.enabled = body.enabled !== false;
  if (config.whatsapp.enabled) config.whatsapp.disconnection = undefined;
  config.markModified('whatsapp');
  await config.save();
  channelOrchestrator.clearAgentCache(agent._id);
  res.json({ success: true, data: serialize(agent, config.toObject ? config.toObject() : config) });
});

const getWhatsApp = handle(async (req, res) => {
  const agent = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
  const config = await ChannelConfig.findOne({ agent: agent._id }).lean();
  res.json({ success: true, data: serialize(agent, config).whatsapp || { enabled: false } });
});

const detachWhatsApp = handle(async (req, res) => {
  const agent = await findScoped(Agent, req, req.params.agentId, { what: 'agent' });
  await ChannelConfig.updateOne({ agent: agent._id }, { $set: { 'whatsapp.enabled': false } });
  channelOrchestrator.clearAgentCache(agent._id);
  res.json({ success: true });
});

module.exports = { create, list, get, update, activate: setActive(true), deactivate: setActive(false), duplicate, attachWhatsApp, getWhatsApp, detachWhatsApp, serialize };
