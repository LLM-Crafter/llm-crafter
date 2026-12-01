'use strict';

/**
 * Flows: create, versions, validate, publish, roll back, simulate.
 */

const Flow = require('../../models/Flow');
const FlowVersion = require('../../models/FlowVersion');
const Agent = require('../../models/Agent');
const flowService = require('../../services/flow/flowService');
const { HttpError, handle, findScoped, requireFields, actor, pagination } = require('./helpers');
const { scopedFilter } = require('../../middleware/tenantScope');

const scope = req => ({ organization: req.tenant.organizationId, project: req.tenant.projectId });

const create = handle(async (req, res) => {
  requireFields(req.body, ['name']);
  const flow = await flowService.createFlow({ ...scope(req), name: req.body.name, description: req.body.description || '' });
  let version = null;
  if (req.body.definition) version = await flowService.createVersion(flow, req.body.definition, { notes: req.body.notes || '', createdBy: actor(req) });
  const fresh = await Flow.findById(flow._id);
  res.status(201).json({ success: true, data: { ...flowService.serializeFlow(fresh), version: version ? flowService.serializeVersion(version) : null } });
});

const list = handle(async (req, res) => {
  const { limit, offset } = pagination(req);
  const flows = await Flow.find(scopedFilter(req)).sort({ created_at: -1 }).skip(offset).limit(limit);
  res.json({ success: true, data: flows.map(flowService.serializeFlow) });
});

const get = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const agents = await Agent.find(scopedFilter(req, { 'flow_config.flow_id': flow._id })).select('_id name is_active').lean();
  res.json({ success: true, data: { ...flowService.serializeFlow(flow), agents: agents.map(a => ({ id: a._id, name: a.name, is_active: a.is_active })) } });
});

const update = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  if (req.body.name !== undefined) flow.name = req.body.name;
  if (req.body.description !== undefined) flow.description = req.body.description;
  if (req.body.archived !== undefined) flow.archived = Boolean(req.body.archived);
  await flow.save();
  res.json({ success: true, data: flowService.serializeFlow(flow) });
});

const createVersion = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  requireFields(req.body, ['definition']);
  const version = await flowService.createVersion(flow, req.body.definition, { notes: req.body.notes || '', createdBy: actor(req) });
  let published = null;
  if (req.body.publish === true) {
    if (!version.validation.valid) throw new HttpError(422, 'FLOW_INVALID', 'The version has validation errors and cannot be published', version.validation.errors);
    published = flowService.serializeFlow(await flowService.publish(flow, version.version, { publishedBy: actor(req) }));
  }
  res.status(201).json({ success: true, data: { ...flowService.serializeVersion(version), published } });
});

const listVersions = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const versions = await FlowVersion.find({ flow: flow._id }).sort({ version: -1 }).select('-definition');
  res.json({ success: true, data: versions.map(v => flowService.serializeVersion(v, { withDefinition: false })) });
});

const getVersion = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const version = await flowService.getVersion(flow, req.params.version);
  res.json({ success: true, data: flowService.serializeVersion(version) });
});

const validate = handle(async (req, res) => {
  requireFields(req.body, ['definition']);
  const result = await flowService.validateDefinition(req.body.definition, scope(req));
  res.json({ success: true, data: result });
});

const publish = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const updated = await flowService.publish(flow, req.params.version, { publishedBy: actor(req) });
  res.json({ success: true, data: flowService.serializeFlow(updated) });
});

const rollback = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const updated = await flowService.rollback(flow, { toVersion: req.body?.to_version || null, publishedBy: actor(req) });
  res.json({ success: true, data: flowService.serializeFlow(updated) });
});

/**
 * Body: { version? | definition?, inputs: [...], participant?, connector_mocks?,
 *         live_connectors?, ai_replies?, agent_id?, now? }
 */
const simulate = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const body = req.body || {};
  let definition = body.definition;
  if (!definition) {
    const number = body.version || flow.published_version || flow.latest_version;
    if (!number) throw new HttpError(400, 'NO_VERSION', 'The flow has no version; pass definition');
    definition = (await flowService.getVersion(flow, number)).definition;
  }
  if (!Array.isArray(body.inputs)) throw new HttpError(400, 'VALIDATION_ERROR', 'inputs must be an array');
  if (body.inputs.length > 200) throw new HttpError(400, 'VALIDATION_ERROR', 'At most 200 inputs per simulation');
  let agent = null;
  if (body.agent_id && !body.ai_replies) {
    agent = await Agent.findOne(scopedFilter(req, { _id: body.agent_id })).populate({ path: 'api_key', populate: { path: 'provider' } });
    if (!agent) throw new HttpError(404, 'AGENT_NOT_FOUND', 'agent_id not found');
  }
  const result = await flowService.simulate({
    definition,
    inputs: body.inputs,
    participant: body.participant || {},
    connectorMocks: body.connector_mocks || {},
    liveConnectors: body.live_connectors === true,
    aiReplies: body.ai_replies || null,
    agent,
    scope: scope(req),
    now: body.now ? new Date(body.now) : new Date(),
  });
  res.json({ success: true, data: result });
});

module.exports = { create, list, get, update, createVersion, listVersions, getVersion, validate, publish, rollback, simulate };
