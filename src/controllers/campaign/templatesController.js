'use strict';

/**
 * WhatsApp templates through the API key API, and single template sends to a phone.
 */

const crypto = require('crypto');
const Agent = require('../../models/Agent');
const Template = require('../../models/Template');
const OutboundRecipient = require('../../models/OutboundRecipient');
const templateService = require('../../services/templateService');
const outboundService = require('../../services/outbound/outboundService');
const participantService = require('../../services/participantService');
const { HttpError, handle, findScoped, requireFields } = require('./helpers');

async function agentOf(req) {
  return findScoped(Agent, req, req.params.agentId, { what: 'agent' });
}

async function templateOf(req, agent) {
  const template = await Template.findOne({ _id: req.params.templateId, agent: agent._id, organization: agent.organization });
  if (!template) throw new HttpError(404, 'TEMPLATE_NOT_FOUND', 'Template not found');
  return template;
}

const list = handle(async (req, res) => {
  const agent = await agentOf(req);
  const filter = { agent: agent._id, organization: agent.organization };
  for (const key of ['language', 'status', 'category']) if (req.query[key]) filter[key] = String(req.query[key]);
  const templates = await Template.find(filter).sort({ name: 1, language: 1 });
  res.json({ success: true, data: templates.map(templateService.serialize) });
});

const get = handle(async (req, res) => {
  const agent = await agentOf(req);
  res.json({ success: true, data: templateService.serialize(await templateOf(req, agent)) });
});

const create = handle(async (req, res) => {
  const agent = await agentOf(req);
  requireFields(req.body, ['name', 'language', 'components']);
  const template = await templateService.createTemplate(agent, req.body);
  res.status(201).json({ success: true, data: templateService.serialize(template) });
});

const remove = handle(async (req, res) => {
  const agent = await agentOf(req);
  const template = await templateOf(req, agent);
  const result = await templateService.deleteTemplate(agent, template);
  res.json({ success: true, data: result });
});

const sync = handle(async (req, res) => {
  const agent = await agentOf(req);
  res.json({ success: true, data: await templateService.syncTemplates(agent) });
});

/**
 * Set Crafter-side payloads of QUICK_REPLY buttons (sent with each message, matched on tap).
 * Body: { buttons: [{ index: 0, payload: "opt_out" }] }
 */
const setButtonPayloads = handle(async (req, res) => {
  const agent = await agentOf(req);
  const template = await templateOf(req, agent);
  const buttons = template.components.find(c => c.type === 'BUTTONS')?.buttons || [];
  for (const { index, payload } of req.body?.buttons || []) {
    const button = buttons[index];
    if (!button) throw new HttpError(400, 'VALIDATION_ERROR', `No button at index ${index}`);
    if (button.type !== 'QUICK_REPLY') throw new HttpError(400, 'VALIDATION_ERROR', `Button ${index} is not a QUICK_REPLY button`);
    if (payload && !/^[A-Za-z0-9_.:-]{1,128}$/.test(payload)) throw new HttpError(400, 'VALIDATION_ERROR', 'payload must match [A-Za-z0-9_.:-]{1,128}');
    button.payload = payload || undefined;
  }
  template.markModified('components');
  await template.save();
  res.json({ success: true, data: templateService.serialize(template) });
});

/**
 * Send a template to a phone number, whether or not a conversation exists.
 * Body: { phone, variables: { header, body, buttons }, idempotency_key?, send_at? }
 * Queued (202); the result follows on GET /outbound-messages/:id and outbound.* events.
 */
const send = handle(async (req, res) => {
  const agent = await agentOf(req);
  const template = await templateOf(req, agent);
  requireFields(req.body, ['phone']);
  if (template.status !== 'APPROVED') throw new HttpError(409, 'TEMPLATE_NOT_APPROVED', `Template is not approved (current status: ${template.status})`);
  const phone = participantService.normalizePhone(req.body.phone);
  const key = req.body.idempotency_key
    ? String(req.body.idempotency_key).slice(0, 200)
    : crypto.randomUUID();
  const dedupKey = `api:${agent._id}:${key}`;
  const existed = await OutboundRecipient.exists({ dedup_key: dedupKey });
  // Preview the variables now so a bad request fails here, not in the queue
  try {
    templateService.buildComponents(template, req.body.variables || {}, { phone });
  } catch (error) {
    throw new HttpError(400, error.code || 'MISSING_TEMPLATE_VARIABLES', error.message);
  }
  const recipient = await outboundService.queueTemplateMessage({
    agent,
    phone,
    templateRef: template,
    variablesSpec: req.body.variables || {},
    source: 'api',
    dedupKey,
    scheduledFor: req.body.send_at ? new Date(req.body.send_at) : null,
  });
  res.status(existed ? 200 : 202).json({ success: true, duplicate: Boolean(existed), data: outboundService.serializeRecipient(recipient) });
});

module.exports = { list, get, create, remove, sync, setButtonPayloads, send };
