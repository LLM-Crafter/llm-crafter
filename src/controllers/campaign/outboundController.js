'use strict';

/**
 * Outbound sends (broadcasts): CRUD, preview count, schedule, pause/resume/cancel,
 * results, recipients; single message status.
 */

const Agent = require('../../models/Agent');
const OutboundSend = require('../../models/OutboundSend');
const OutboundRecipient = require('../../models/OutboundRecipient');
const outboundService = require('../../services/outbound/outboundService');
const audience = require('../../services/outbound/audience');
const templateService = require('../../services/templateService');
const { HttpError, handle, findScoped, requireFields, pagination, actor } = require('./helpers');
const { scopedFilter } = require('../../middleware/tenantScope');

const EDITABLE = ['name', 'variables', 'audience', 'jit', 'schedule', 'quiet_hours', 'throttle'];

async function agentFor(req, agentId) {
  return findScoped(Agent, req, agentId, { what: 'agent' });
}

const create = handle(async (req, res) => {
  requireFields(req.body, ['agent_id', 'name', 'template']);
  const agent = await agentFor(req, req.body.agent_id);
  const { problems, template } = await outboundService.validateSendConfig(agent, req.body);
  if (problems.length) throw new HttpError(400, 'INVALID_SEND', 'Invalid outbound send', problems);
  const send = await OutboundSend.create({
    organization: req.tenant.organizationId,
    project: req.tenant.projectId,
    agent: agent._id,
    name: req.body.name,
    template: { template_id: template._id, name: template.name, language: template.language, category: template.category },
    ...Object.fromEntries(EDITABLE.filter(k => k !== 'name' && req.body[k] !== undefined).map(k => [k, req.body[k]])),
    status: 'draft',
    created_by: actor(req),
  });
  const result = req.body.start === true ? await outboundService.scheduleSend(send) : send;
  res.status(201).json({ success: true, data: outboundService.serializeSend(result) });
});

const list = handle(async (req, res) => {
  const { limit, offset } = pagination(req);
  const filter = scopedFilter(req);
  if (req.query.agent_id) filter.agent = String(req.query.agent_id);
  if (req.query.status) filter.status = String(req.query.status);
  const sends = await OutboundSend.find(filter).sort({ created_at: -1 }).skip(offset).limit(limit);
  res.json({ success: true, data: sends.map(outboundService.serializeSend) });
});

const get = handle(async (req, res) => {
  const send = await findScoped(OutboundSend, req, req.params.sendId, { what: 'outbound send' });
  res.json({ success: true, data: outboundService.serializeSend(send) });
});

const update = handle(async (req, res) => {
  const send = await findScoped(OutboundSend, req, req.params.sendId, { what: 'outbound send' });
  if (!['draft', 'paused', 'scheduled'].includes(send.status)) throw new HttpError(409, 'INVALID_STATE', `A ${send.status} send can't be edited`);
  const agent = await agentFor(req, send.agent);
  const merged = { ...send.toObject(), ...req.body, template: req.body.template || { template_id: send.template.template_id } };
  const { problems, template } = await outboundService.validateSendConfig(agent, merged);
  if (problems.length) throw new HttpError(400, 'INVALID_SEND', 'Invalid outbound send', problems);
  for (const key of EDITABLE) if (req.body[key] !== undefined) send[key] = req.body[key];
  if (req.body.template) send.template = { template_id: template._id, name: template.name, language: template.language, category: template.category };
  await send.save();
  // A scheduled send with a new time gets a new run job
  const result = send.status === 'scheduled' && req.body.schedule ? await outboundService.scheduleSend(send) : send;
  res.json({ success: true, data: outboundService.serializeSend(result) });
});

/** Body: { agent_id, audience, template? } → how many participants would receive it now. */
const previewCount = handle(async (req, res) => {
  requireFields(req.body, ['agent_id']);
  const agent = await agentFor(req, req.body.agent_id);
  let category = null;
  if (req.body.template) category = (await templateService.resolveTemplate(agent, req.body.template))?.category || null;
  const count = await audience.count(agent, req.body.audience || {}, { category });
  res.json({ success: true, data: { count, marketing_consent_required: String(category).toUpperCase() === 'MARKETING' } });
});

const schedule = handle(async (req, res) => {
  const send = await findScoped(OutboundSend, req, req.params.sendId, { what: 'outbound send' });
  if (!['draft', 'scheduled'].includes(send.status)) throw new HttpError(409, 'INVALID_STATE', `A ${send.status} send can't be scheduled`);
  if (req.body?.schedule) {
    send.schedule = req.body.schedule;
    await send.save();
  }
  res.json({ success: true, data: outboundService.serializeSend(await outboundService.scheduleSend(send)) });
});

const transition = status =>
  handle(async (req, res) => {
    const send = await findScoped(OutboundSend, req, req.params.sendId, { what: 'outbound send' });
    res.json({ success: true, data: outboundService.serializeSend(await outboundService.setStatus(send, status)) });
  });

const results = handle(async (req, res) => {
  const send = await findScoped(OutboundSend, req, req.params.sendId, { what: 'outbound send' });
  res.json({ success: true, data: await outboundService.results(send, req.query.run_id || null) });
});

const recipients = handle(async (req, res) => {
  const send = await findScoped(OutboundSend, req, req.params.sendId, { what: 'outbound send' });
  const { limit, offset } = pagination(req, { max: 1000, def: 100 });
  const filter = { send: String(send._id) };
  if (req.query.run_id) filter.run_id = String(req.query.run_id);
  if (req.query.status) filter.status = String(req.query.status);
  const rows = await OutboundRecipient.find(filter).sort({ created_at: 1 }).skip(offset).limit(limit);
  res.json({ success: true, data: rows.map(outboundService.serializeRecipient) });
});

const getMessage = handle(async (req, res) => {
  const recipient = await findScoped(OutboundRecipient, req, req.params.recipientId, { what: 'outbound message' });
  res.json({ success: true, data: outboundService.serializeRecipient(recipient) });
});

module.exports = {
  create,
  list,
  get,
  update,
  previewCount,
  schedule,
  pause: transition('paused'),
  resume: transition('resume'),
  cancel: transition('cancelled'),
  results,
  recipients,
  getMessage,
};
