'use strict';

/**
 * Media downloads, event store, webhook subscriptions and statistics.
 */

const MediaAsset = require('../../models/MediaAsset');
const WebhookSubscription = require('../../models/WebhookSubscription');
const Flow = require('../../models/Flow');
const Organization = require('../../models/Organization');
const mediaAssetService = require('../../services/mediaAssetService');
const eventService = require('../../services/eventService');
const statsService = require('../../services/statsService');
const encryption = require('../../utils/encryption');
const { assertSafeUrl } = require('../../utils/urlSafety');
const { generateSecret } = require('../../utils/webhookSigning');
const { HttpError, handle, findScoped, requireFields, baseUrl } = require('./helpers');
const { scopedFilter } = require('../../middleware/tenantScope');

// ─── media ──────────────────────────────────────────────────────────────────

function serializeAsset(a) {
  return {
    id: a._id,
    type: a.type,
    mime_type: a.mime_type,
    size: a.size,
    filename: a.filename,
    storage: a.storage,
    participant_id: a.participant,
    conversation_id: a.conversation,
    agent_id: a.agent,
    forwarded_at: a.forwarded_at,
    delete_after: a.delete_after,
    deleted_at: a.deleted_at,
    created_at: a.created_at,
  };
}

const getMedia = handle(async (req, res) => {
  const asset = await findScoped(MediaAsset, req, req.params.mediaId, { what: 'media' });
  const data = serializeAsset(asset);
  if (!asset.deleted_at && asset.storage !== 'none') Object.assign(data, await mediaAssetService.downloadUrl(asset, baseUrl(req)).then(d => ({ download_url: d.url, download_url_expires_at: d.expires_at })));
  res.json({ success: true, data });
});

async function streamAsset(res, asset) {
  const content = await mediaAssetService.getContent(asset);
  res.setHeader('Content-Type', content.mime_type);
  res.setHeader('Content-Length', content.buffer.length);
  res.setHeader('Content-Disposition', `attachment; filename="${String(content.filename).replace(/["\\\r\n]/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(content.buffer);
}

const getMediaContent = handle(async (req, res) => {
  const asset = await findScoped(MediaAsset, req, req.params.mediaId, { what: 'media' });
  await streamAsset(res, asset);
});

/** Public signed download (short-lived URL from getMedia). */
const signedDownload = async (req, res) => {
  try {
    if (!mediaAssetService.verifyDownload(req.params.mediaId, req.query.expires, req.query.sig)) {
      return res.status(403).json({ error: 'Invalid or expired link', code: 'INVALID_LINK' });
    }
    const asset = await MediaAsset.findById(req.params.mediaId);
    if (!asset) return res.status(404).json({ error: 'Media not found', code: 'MEDIA_NOT_FOUND' });
    return await streamAsset(res, asset);
  } catch (error) {
    const status = error.status || 500;
    return res.status(status).json({ error: status >= 500 ? 'Internal server error' : error.message, code: error.code || 'DOWNLOAD_FAILED' });
  }
};

// ─── events ─────────────────────────────────────────────────────────────────

const listEvents = handle(async (req, res) => {
  const filter = scopedFilter(req);
  for (const [q, field] of [['type', 'type'], ['participant_id', 'participant'], ['agent_id', 'agent'], ['flow_id', 'flow'], ['conversation_id', 'conversation'], ['outbound_send_id', 'outbound_send']]) {
    if (req.query[q]) filter[field] = String(req.query[q]);
  }
  if (req.query.type && String(req.query.type).endsWith('.*')) filter.type = { $regex: `^${String(req.query.type).slice(0, -2).replace(/[.]/g, '\\.')}\\.` };
  const events = await eventService.list(filter, {
    limit: Math.min(parseInt(req.query.limit, 10) || 100, 1000),
    after: req.query.from,
    before: req.query.to,
    order: req.query.order === 'desc' ? -1 : 1,
  });
  res.json({ success: true, data: events, event_types: req.query.include_types ? eventService.EVENT_TYPES : undefined });
});

const listEventTypes = handle(async (req, res) => {
  res.json({ success: true, data: eventService.EVENT_TYPES });
});

// ─── webhook subscriptions ─────────────────────────────────────────────────

/** Never includes the secret (it is only returned once, on create / rotate). */
function serializeSubscription(sub) {
  const s = sub?.toObject ? sub.toObject() : sub;
  return {
    id: s._id,
    name: s.name,
    url: s.url,
    project_id: s.project || null,
    event_types: s.event_types,
    agent_ids: s.agents || [],
    active: s.active,
    has_secret: Boolean(s.secret),
    stats: s.stats,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
}

async function checkSubscriptionBody(body, partial = false) {
  if (!partial || body.url !== undefined) {
    try {
      await assertSafeUrl(body.url);
    } catch (error) {
      throw new HttpError(400, 'INVALID_URL', error.message);
    }
  }
  if (body.event_types !== undefined && (!Array.isArray(body.event_types) || body.event_types.some(t => typeof t !== 'string'))) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'event_types must be an array of strings');
  }
}

/** Keys limited to some projects only see and manage their projects' subscriptions. */
const restrictedKey = req => Boolean(req.apiKey?.allowed_projects?.length);
const visibleSubscriptions = req =>
  restrictedKey(req)
    ? { organization: req.tenant.organizationId, project: req.tenant.projectId }
    : { organization: req.tenant.organizationId, $or: [{ project: null }, { project: req.tenant.projectId }] };

const createSubscription = handle(async (req, res) => {
  requireFields(req.body, ['url']);
  if (req.body.all_projects && restrictedKey(req)) {
    throw new HttpError(403, 'PROJECT_ACCESS_DENIED', 'An API key limited to some projects cannot create organization-wide subscriptions');
  }
  await checkSubscriptionBody(req.body);
  const secret = generateSecret();
  const sub = await WebhookSubscription.create({
    organization: req.tenant.organizationId,
    project: req.body.all_projects ? null : req.tenant.projectId,
    name: req.body.name || '',
    url: req.body.url,
    event_types: req.body.event_types?.length ? req.body.event_types : ['*'],
    agents: req.body.agent_ids || [],
    secret: encryption.encrypt(secret),
    active: req.body.active !== false,
  });
  res.status(201).json({ success: true, data: serializeSubscription(sub), secret });
});

const listSubscriptions = handle(async (req, res) => {
  const subs = await WebhookSubscription.find(visibleSubscriptions(req)).sort({ created_at: -1 });
  res.json({ success: true, data: subs.map(serializeSubscription) });
});

async function subscriptionOf(req) {
  const sub = await WebhookSubscription.findOne({ _id: req.params.subscriptionId, ...visibleSubscriptions(req) });
  if (!sub) throw new HttpError(404, 'SUBSCRIPTION_NOT_FOUND', 'Webhook subscription not found');
  return sub;
}

const updateSubscription = handle(async (req, res) => {
  const sub = await subscriptionOf(req);
  await checkSubscriptionBody(req.body || {}, true);
  for (const key of ['name', 'url', 'event_types', 'active']) if (req.body[key] !== undefined) sub[key] = req.body[key];
  if (req.body.agent_ids !== undefined) sub.agents = req.body.agent_ids;
  if (req.body.active === true) sub.stats.consecutive_failures = 0;
  await sub.save();
  res.json({ success: true, data: serializeSubscription(sub) });
});

const deleteSubscription = handle(async (req, res) => {
  const sub = await subscriptionOf(req);
  await WebhookSubscription.deleteOne({ _id: sub._id });
  res.json({ success: true });
});

const rotateSubscriptionSecret = handle(async (req, res) => {
  const sub = await subscriptionOf(req);
  const secret = generateSecret();
  sub.secret = encryption.encrypt(secret);
  await sub.save();
  res.json({ success: true, secret });
});

/** Sends a `webhook.test` event to this subscription only. */
const testSubscription = handle(async (req, res) => {
  const sub = await subscriptionOf(req);
  const Event = require('../../models/Event');
  const event = await Event.create({
    type: 'webhook.test',
    organization: req.tenant.organizationId,
    project: req.tenant.projectId,
    data: { subscription_id: sub._id, message: 'Test delivery from Crafter' },
  });
  const jobQueue = require('../../services/jobQueueService');
  await jobQueue.enqueue(eventService.DELIVERY_QUEUE, { event_id: event._id, subscription_id: sub._id }, { dedupKey: `${event._id}:${sub._id}`, maxAttempts: 1 });
  res.status(202).json({ success: true, data: { event_id: event._id } });
});

// ─── statistics ─────────────────────────────────────────────────────────────

function statsScope(req, extra = {}) {
  return {
    organization: req.tenant.organizationId,
    project: req.tenant.projectId,
    from: req.query.from || null,
    to: req.query.to || null,
    agent: req.query.agent_id ? String(req.query.agent_id) : undefined,
    ...extra,
  };
}

const flowStats = handle(async (req, res) => {
  const flow = await findScoped(Flow, req, req.params.flowId, { what: 'flow' });
  const scope = statsScope(req, { flow: String(flow._id) });
  const [funnel, nodes, options, faq, ai] = await Promise.all([
    statsService.funnel(scope, { apiNode: req.query.api_node || null }),
    statsService.nodeCounts(scope),
    statsService.topOptions(scope, { limit: parseInt(req.query.limit, 10) || 20 }),
    statsService.topOptions(scope, { limit: parseInt(req.query.limit, 10) || 20, tag: req.query.faq_tag || 'faq' }),
    statsService.aiUsage(scope),
  ]);
  res.json({ success: true, data: { flow_id: flow._id, from: scope.from, to: scope.to, funnel, nodes, top_options: options, top_faq: faq, ai } });
});

const participantStats = handle(async (req, res) => {
  const scope = statsScope(req, { flow: req.query.flow_id ? String(req.query.flow_id) : undefined });
  res.json({ success: true, data: await statsService.participants(scope) });
});

const aiStats = handle(async (req, res) => {
  const scope = statsScope(req, { flow: req.query.flow_id ? String(req.query.flow_id) : undefined });
  res.json({ success: true, data: await statsService.aiUsage(scope) });
});

const outboundStats = handle(async (req, res) => {
  res.json({ success: true, data: await statsService.outbound(statsScope(req)) });
});

const costStats = handle(async (req, res) => {
  const org = await Organization.findById(req.tenant.organizationId).select('campaign_settings').lean();
  res.json({ success: true, data: await statsService.costEstimate(statsScope(req), org?.campaign_settings?.meta_rate_card || null) });
});

const getRateCard = handle(async (req, res) => {
  const org = await Organization.findById(req.tenant.organizationId).select('campaign_settings').lean();
  res.json({ success: true, data: org?.campaign_settings?.meta_rate_card || null });
});

const putRateCard = handle(async (req, res) => {
  const card = req.body || {};
  const checkRates = (rates, path) => {
    for (const [k, v] of Object.entries(rates || {})) {
      if (typeof v !== 'number' || v < 0) throw new HttpError(400, 'VALIDATION_ERROR', `${path}.${k} must be a non-negative number`);
    }
  };
  checkRates(card.default, 'default');
  for (const [cc, rates] of Object.entries(card.by_country || {})) checkRates(rates, `by_country.${cc}`);
  await Organization.updateOne({ _id: req.tenant.organizationId }, { $set: { 'campaign_settings.meta_rate_card': { currency: card.currency || 'EUR', default: card.default || {}, by_country: card.by_country || {} } } });
  res.json({ success: true });
});

module.exports = {
  getMedia,
  getMediaContent,
  signedDownload,
  listEvents,
  listEventTypes,
  createSubscription,
  listSubscriptions,
  updateSubscription,
  deleteSubscription,
  rotateSubscriptionSecret,
  testSubscription,
  flowStats,
  participantStats,
  aiStats,
  outboundStats,
  costStats,
  getRateCard,
  putRateCard,
  serializeAsset,
};
