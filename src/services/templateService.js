'use strict';

/**
 * WhatsApp message templates: CRUD and sync with Meta, status/category
 * webhooks, and building the per-recipient `components` of a send.
 * Used by the dashboard (templateController) and the external API.
 */

const crypto = require('crypto');
const axios = require('axios');
const Template = require('../models/Template');
const ChannelConfig = require('../models/ChannelConfig');
const jobQueue = require('./jobQueueService');
const eventService = require('./eventService');
const encryption = require('../utils/encryption');
const valueTemplate = require('../utils/valueTemplate');

const META_GRAPH_VERSION = 'v25.0';
const EVENTS_QUEUE = 'template_events';

class TemplateError extends Error {
  constructor(message, status = 400, code = 'TEMPLATE_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const safeDecrypt = v => (v && encryption.isEncrypted(v) ? encryption.decrypt(v) : v);

async function getMetaCredentials(agentId) {
  const config = await ChannelConfig.findOne({ agent: agentId });
  if (!config?.whatsapp?.enabled || config.whatsapp.provider !== 'meta') return null;
  const creds = config.whatsapp.credentials;
  const wabaId = creds?.waba_id || creds?.business_account_id;
  if (!wabaId) return null;
  return { accessToken: safeDecrypt(creds.access_token), wabaId, phoneNumberId: creds.phone_number_id };
}

function metaError(err) {
  const e = err.response?.data?.error;
  return e ? { code: e.code, message: e.message, error_subcode: e.error_subcode } : { message: err.message };
}

const STATUS_MAP = {
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  PENDING: 'PENDING',
  PAUSED: 'PAUSED',
  DISABLED: 'DISABLED',
  IN_APPEAL: 'IN_APPEAL',
  PENDING_DELETION: 'PENDING_DELETION',
  DELETED: 'DELETED',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  ARCHIVED: 'ARCHIVED',
  REINSTATED: 'APPROVED',
};
const mapStatus = s => STATUS_MAP[String(s || '').toUpperCase()] || 'PENDING';

/** Meta component (from the Graph API) → our schema. */
function fromMetaComponents(components = []) {
  return components.map(c => ({
    type: c.type,
    format: c.format,
    text: c.text,
    example: c.example,
    buttons: (c.buttons || []).map(b => ({
      type: b.type,
      text: b.text,
      url: b.url,
      phone_number: b.phone_number,
      example: b.example,
    })),
  }));
}

/** Our component → what Meta's create endpoint accepts (Crafter-only fields removed). */
function toMetaComponents(components = []) {
  return components.map(c => {
    const out = { type: c.type };
    if (c.format) out.format = c.format;
    if (c.text) out.text = c.text;
    if (c.example) out.example = c.example;
    if (c.buttons?.length) {
      out.buttons = c.buttons.map(b => {
        const btn = { type: b.type, text: b.text };
        if (b.url) btn.url = b.url;
        if (b.phone_number) btn.phone_number = b.phone_number;
        if (b.example) btn.example = b.example;
        return btn;
      });
    }
    return out;
  });
}

function placeholderCount(text) {
  const nums = [...String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
}

/** Problems with a create request (before calling Meta). */
function validateDefinition(body) {
  const problems = [];
  if (!/^[a-z0-9_]{1,512}$/.test(body.name || '')) problems.push('name must be lowercase letters, digits and underscores');
  if (!body.language) problems.push('language is required');
  if (body.category && !['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(body.category)) problems.push('category must be UTILITY, MARKETING or AUTHENTICATION');
  const components = body.components || [];
  const bodyComp = components.find(c => c.type === 'BODY');
  if (!bodyComp?.text) problems.push('a BODY component with text is required');
  if (bodyComp?.text && bodyComp.text.length > 1024) problems.push('BODY text is limited to 1024 characters');
  for (const c of components) {
    const n = placeholderCount(c.text);
    if (n > 0 && c.type === 'BODY' && !(c.example?.body_text?.[0]?.length >= n)) problems.push(`BODY has ${n} variable(s); example.body_text needs ${n} sample value(s)`);
    if (n > 0 && c.type === 'HEADER' && !(c.example?.header_text?.length >= n)) problems.push('HEADER has a variable; example.header_text is required');
    if (c.type === 'HEADER' && c.text && c.text.length > 60) problems.push('HEADER text is limited to 60 characters');
    if (c.type === 'FOOTER' && c.text && c.text.length > 60) problems.push('FOOTER text is limited to 60 characters');
    for (const b of c.buttons || []) {
      if (b.text && b.text.length > 25) problems.push(`button "${b.text}" is longer than 25 characters`);
      if (b.type === 'URL' && /\{\{1\}\}/.test(b.url || '') && !b.example?.length) problems.push(`URL button "${b.text}" with a variable needs example`);
    }
  }
  return problems;
}

async function createTemplate(agent, body) {
  const problems = validateDefinition(body);
  if (problems.length) throw new TemplateError('Invalid template', 400, 'INVALID_TEMPLATE', problems);
  const meta = await getMetaCredentials(agent._id);
  if (!meta) throw new TemplateError('WhatsApp Meta provider not configured or waba_id missing for this agent', 400, 'WHATSAPP_NOT_CONFIGURED');

  let metaResponse;
  try {
    metaResponse = await axios.post(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${meta.wabaId}/message_templates`,
      { name: body.name, language: body.language, category: body.category || 'UTILITY', components: toMetaComponents(body.components) },
      { headers: { Authorization: `Bearer ${meta.accessToken}`, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    throw new TemplateError('Failed to register template with Meta', 400, 'META_ERROR', metaError(err));
  }
  try {
    return await Template.create({
      agent: agent._id,
      organization: agent.organization,
      name: body.name,
      language: body.language,
      category: metaResponse.data.category || body.category || 'UTILITY',
      components: body.components,
      channel: 'whatsapp',
      label: body.label,
      status: mapStatus(metaResponse.data.status),
      meta_template_id: metaResponse.data.id || null,
      waba_id: meta.wabaId,
      source: 'crafter',
      status_updated_at: new Date(),
    });
  } catch (error) {
    if (error.code === 11000) throw new TemplateError('A template with this name and language already exists for this agent', 409, 'TEMPLATE_EXISTS');
    throw error;
  }
}

async function deleteTemplate(agent, template) {
  const meta = await getMetaCredentials(agent._id);
  let metaResult = 'skipped';
  if (meta) {
    try {
      const params = { name: template.name };
      // With hsm_id only this language is deleted (Meta deletes every language by name otherwise)
      if (template.meta_template_id) params.hsm_id = template.meta_template_id;
      await axios.delete(`https://graph.facebook.com/${META_GRAPH_VERSION}/${meta.wabaId}/message_templates`, {
        params,
        headers: { Authorization: `Bearer ${meta.accessToken}` },
      });
      metaResult = 'deleted';
    } catch (err) {
      console.error('Warning: Failed to delete template from Meta:', err.response?.data || err.message);
      metaResult = 'failed';
    }
  }
  await Template.deleteOne({ _id: template._id });
  return { meta: metaResult };
}

/**
 * Sync with Meta: updates status/category/components of local templates and
 * imports templates that only exist at Meta (source: 'meta_import').
 */
async function syncTemplates(agent) {
  const meta = await getMetaCredentials(agent._id);
  if (!meta) throw new TemplateError('WhatsApp Meta provider not configured or waba_id missing', 400, 'WHATSAPP_NOT_CONFIGURED');

  const metaTemplates = [];
  let url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${meta.wabaId}/message_templates?limit=100&fields=id,name,language,status,category,components,quality_score,rejected_reason`;
  try {
    while (url) {
      const response = await axios.get(url, { headers: { Authorization: `Bearer ${meta.accessToken}` } });
      metaTemplates.push(...(response.data.data || []));
      url = response.data.paging?.next || null;
    }
  } catch (err) {
    throw new TemplateError('Failed to fetch templates from Meta', 400, 'META_ERROR', metaError(err));
  }

  const local = await Template.find({ agent: agent._id });
  const updated = [];
  const imported = [];
  for (const mt of metaTemplates) {
    const match = local.find(t => (t.meta_template_id && t.meta_template_id === mt.id) || (t.name === mt.name && t.language === mt.language));
    const status = mapStatus(mt.status);
    if (match) {
      const changes = {};
      if (match.status !== status) changes.status = status;
      if (mt.category && match.category !== mt.category) {
        changes.previous_category = match.category;
        changes.category = mt.category;
      }
      if (match.meta_template_id !== mt.id) changes.meta_template_id = mt.id;
      if (mt.quality_score?.score && match.quality_score !== mt.quality_score.score) changes.quality_score = mt.quality_score.score;
      if (!match.waba_id) changes.waba_id = meta.wabaId;
      if (mt.rejected_reason && mt.rejected_reason !== 'NONE') changes.status_reason = mt.rejected_reason;
      if (Object.keys(changes).length) {
        // Keep Crafter-side button payloads when refreshing components
        const payloads = (match.components || []).flatMap(c => (c.buttons || []).map(b => b.payload));
        const components = fromMetaComponents(mt.components);
        let i = 0;
        components.forEach(c => (c.buttons || []).forEach(b => { if (payloads[i]) b.payload = payloads[i]; i++; }));
        Object.assign(match, changes, { components, status_updated_at: new Date() });
        await match.save();
        updated.push({ id: match._id, name: match.name, language: match.language, ...changes });
      }
    } else {
      const created = await Template.create({
        agent: agent._id,
        organization: agent.organization,
        name: mt.name,
        language: mt.language,
        category: ['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(mt.category) ? mt.category : 'UTILITY',
        components: fromMetaComponents(mt.components),
        status,
        meta_template_id: mt.id,
        waba_id: meta.wabaId,
        quality_score: mt.quality_score?.score || null,
        source: 'meta_import',
        status_updated_at: new Date(),
      });
      imported.push({ id: created._id, name: created.name, language: created.language, status });
    }
  }
  return { total_from_meta: metaTemplates.length, local_templates: local.length, updated, imported };
}

// ─── template webhooks ──────────────────────────────────────────────────────

async function enqueueTemplateWebhook(wabaId, change) {
  const hash = crypto.createHash('sha256').update(JSON.stringify(change)).digest('hex').slice(0, 32);
  await jobQueue.enqueue(EVENTS_QUEUE, { waba_id: wabaId, change }, { dedupKey: `${wabaId}:${hash}`, maxAttempts: 6 });
}

/** Job handler: applies one template webhook change to every matching template. */
async function handleTemplateWebhook({ waba_id: wabaId, change }) {
  const value = change.value || {};
  const metaId = value.message_template_id ? String(value.message_template_id) : null;
  const configs = await ChannelConfig.find({ 'whatsapp.credentials.waba_id': wabaId }).select('agent').lean();
  const agentIds = configs.map(c => c.agent);
  const filter = {
    $or: [
      ...(metaId ? [{ meta_template_id: metaId }] : []),
      ...(value.message_template_name
        ? [{ agent: { $in: agentIds }, name: value.message_template_name, ...(value.message_template_language ? { language: value.message_template_language } : {}) }]
        : []),
    ],
  };
  if (!filter.$or.length) return;
  const templates = await Template.find(filter);

  for (const template of templates) {
    let eventType = null;
    const data = { template_id: template._id, name: template.name, language: template.language, meta_template_id: metaId };
    if (change.field === 'message_template_status_update') {
      const previous = template.status;
      const event = String(value.event || '').toUpperCase();
      // FLAGGED: quality dropped, still sendable until PAUSED/DISABLED
      if (event === 'FLAGGED') template.quality_score = 'RED';
      else template.status = mapStatus(event);
      template.status_reason = value.reason && value.reason !== 'NONE' ? value.reason : value.other_info?.title || null;
      eventType = 'template.status_changed';
      Object.assign(data, { from: previous, to: template.status, event, reason: template.status_reason });
    } else if (change.field === 'template_category_update') {
      const next = value.new_category || value.correct_category;
      data.from = template.category;
      data.to = next;
      if (next && ['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(next)) {
        template.previous_category = template.category;
        template.category = next;
      }
      eventType = 'template.category_changed';
    } else if (change.field === 'message_template_quality_update') {
      data.from = template.quality_score;
      template.quality_score = value.new_quality_score || template.quality_score;
      data.to = template.quality_score;
      eventType = 'template.status_changed';
      data.quality = true;
    } else {
      continue;
    }
    if (!template.waba_id) template.waba_id = wabaId;
    template.status_updated_at = new Date();
    await template.save();
    const Agent = require('../models/Agent');
    const agent = await Agent.findById(template.agent).select('organization project').lean();
    if (agent) {
      await eventService.emit(eventType, {
        organization: agent.organization,
        project: agent.project,
        agent: template.agent,
        data,
        dedupKey: `${eventType}:${template._id}:${crypto.createHash('sha1').update(JSON.stringify(change)).digest('hex')}`,
      });
    }
  }
}

function startWorker() {
  return jobQueue.runWorker(EVENTS_QUEUE, handleTemplateWebhook, { concurrency: 2 });
}

// ─── send components ────────────────────────────────────────────────────────

/**
 * Meta `components` for one recipient.
 * @param {Object} template - Template document
 * @param {Object} spec - { header: [..], body: [..], buttons: [{ index, sub_type, parameters }] }
 *                        values are templates over `view` (valueTemplate)
 * @param {Object} view
 * @returns {{ components: Array, values: Object }}
 */
function buildComponents(template, spec = {}, view = {}) {
  const components = [];
  const values = {};
  const render = v => {
    const out = valueTemplate.render(v, view);
    return out === undefined || out === null ? '' : String(out);
  };

  const header = (template.components || []).find(c => c.type === 'HEADER');
  const bodyComp = (template.components || []).find(c => c.type === 'BODY');
  const buttons = (template.components || []).find(c => c.type === 'BUTTONS')?.buttons || [];

  if (header) {
    if (header.format === 'TEXT' || !header.format) {
      const n = placeholderCount(header.text);
      if (n > 0) {
        const params = (spec.header || []).slice(0, n).map(render);
        if (params.length < n || params.some(p => !p)) throw new TemplateError(`Header needs ${n} value(s)`, 400, 'MISSING_TEMPLATE_VARIABLES');
        values.header = params;
        components.push({ type: 'header', parameters: params.map(text => ({ type: 'text', text })) });
      }
    } else {
      const link = render(spec.header?.[0] ?? spec.header_media_url);
      if (!link) throw new TemplateError(`Header needs a ${header.format.toLowerCase()} URL`, 400, 'MISSING_TEMPLATE_VARIABLES');
      const type = header.format.toLowerCase();
      values.header = [link];
      components.push({ type: 'header', parameters: [{ type, [type]: { link } }] });
    }
  }

  const n = placeholderCount(bodyComp?.text);
  if (n > 0) {
    const params = (spec.body || []).slice(0, n).map(render);
    if (params.length < n || params.some(p => p === '')) {
      throw new TemplateError(`Body needs ${n} value(s), got ${params.filter(Boolean).length}`, 400, 'MISSING_TEMPLATE_VARIABLES');
    }
    values.body = params;
    components.push({ type: 'body', parameters: params.map(text => ({ type: 'text', text: text.slice(0, 1024) })) });
  }

  const explicit = new Map((spec.buttons || []).map(b => [Number(b.index), b]));
  buttons.forEach((button, index) => {
    const given = explicit.get(index);
    if (button.type === 'QUICK_REPLY') {
      const payload = given?.parameters?.[0] !== undefined ? render(given.parameters[0]) : button.payload;
      if (payload) components.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload }] });
    } else if (button.type === 'URL' && /\{\{\s*1\s*\}\}/.test(button.url || '')) {
      const text = render(given?.parameters?.[0]);
      if (!text) throw new TemplateError(`URL button ${index} needs a value`, 400, 'MISSING_TEMPLATE_VARIABLES');
      components.push({ type: 'button', sub_type: 'url', index: String(index), parameters: [{ type: 'text', text }] });
      values[`button_${index}`] = text;
    } else if (button.type === 'COPY_CODE' && given) {
      components.push({ type: 'button', sub_type: 'copy_code', index: String(index), parameters: [{ type: 'coupon_code', coupon_code: render(given.parameters?.[0]) }] });
    }
  });
  return { components, values };
}

/** Body text with values filled in (stored on the conversation). */
function renderedBody(template, values) {
  const body = (template.components || []).find(c => c.type === 'BODY')?.text || '';
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => values.body?.[Number(n) - 1] ?? '');
}

/** Find an agent's template by ID, or by name + language. */
async function resolveTemplate(agent, ref) {
  if (!ref) return null;
  if (ref.template_id) return Template.findOne({ _id: ref.template_id, agent: agent._id });
  if (ref.name) {
    const filter = { agent: agent._id, name: ref.name };
    if (ref.language) filter.language = ref.language;
    return Template.findOne(filter).sort({ status_updated_at: -1 });
  }
  return null;
}

function serialize(t) {
  const doc = t?.toObject ? t.toObject() : t;
  return {
    id: doc._id,
    agent_id: doc.agent,
    name: doc.name,
    language: doc.language,
    category: doc.category,
    previous_category: doc.previous_category,
    status: doc.status,
    status_reason: doc.status_reason,
    quality_score: doc.quality_score,
    components: doc.components,
    label: doc.label,
    meta_template_id: doc.meta_template_id,
    waba_id: doc.waba_id,
    source: doc.source,
    status_updated_at: doc.status_updated_at,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

module.exports = {
  TemplateError,
  META_GRAPH_VERSION,
  getMetaCredentials,
  validateDefinition,
  createTemplate,
  deleteTemplate,
  syncTemplates,
  enqueueTemplateWebhook,
  handleTemplateWebhook,
  startWorker,
  buildComponents,
  renderedBody,
  resolveTemplate,
  placeholderCount,
  mapStatus,
  serialize,
};
