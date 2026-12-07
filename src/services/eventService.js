'use strict';

/**
 * EventService — event store + signed webhook delivery.
 *
 * emit() writes the event once (idempotent with a dedup key), then puts one
 * `event_delivery` job per matching subscription on the Mongo job queue
 * (dedup: `<event id>:<subscription id>`). The worker POSTs the event signed
 * with the subscription secret and retries with exponential backoff.
 *
 * Delivery body:
 *   { id, type, occurred_at, organization_id, project_id, agent_id, flow_id,
 *     flow_version, participant_id, conversation_id, outbound_send_id, data }
 * Headers: X-Crafter-Event-Id, X-Crafter-Event-Type, X-Crafter-Delivery-Attempt,
 *          X-Crafter-Timestamp, X-Crafter-Signature (utils/webhookSigning.js)
 */

const axios = require('axios');
const Event = require('../models/Event');
const WebhookSubscription = require('../models/WebhookSubscription');
const jobQueue = require('./jobQueueService');
const encryption = require('../utils/encryption');
const { signPayload } = require('../utils/webhookSigning');
const { assertSafeUrl } = require('../utils/urlSafety');

const DELIVERY_QUEUE = 'event_delivery';
const DELIVERY_MAX_ATTEMPTS = parseInt(process.env.EVENT_DELIVERY_MAX_ATTEMPTS, 10) || 10;
const DELIVERY_TIMEOUT_MS = parseInt(process.env.EVENT_DELIVERY_TIMEOUT_MS, 10) || 10000;

const EVENT_TYPES = [
  'message.in',
  'message.out',
  'flow.started',
  'flow.node_entered',
  'flow.option_selected',
  'flow.input_invalid',
  'flow.completed',
  'flow.expired',
  'flow.handoff',
  'flow.keyword',
  'flow.consent_enforced',
  'flow.campaign_closed',
  'flow.error',
  'consent.accepted',
  'consent.declined',
  'consent.marketing_changed',
  'api_call.succeeded',
  'api_call.failed',
  'media.received',
  'media.deleted',
  'participant.created',
  'participant.updated',
  'participant.deleted',
  'document.status_changed',
  'opt_out',
  'opt_in',
  'outbound.sent',
  'outbound.delivered',
  'outbound.read',
  'outbound.failed',
  'outbound.skipped',
  'outbound_send.status_changed',
  'template.status_changed',
  'template.category_changed',
  'connector.health_changed',
  'connector.trigger_received',
  'ai_turn',
  'webhook.test',
];

const id = value => (value && typeof value === 'object' ? String(value._id || '') : value ? String(value) : null);

function typeMatches(patterns, type) {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some(p => p === '*' || p === type || (p.endsWith('.*') && type.startsWith(p.slice(0, -1))));
}

function serialize(event) {
  return {
    id: event._id,
    type: event.type,
    occurred_at: event.occurred_at,
    organization_id: event.organization,
    project_id: event.project || null,
    agent_id: event.agent || null,
    flow_id: event.flow || null,
    flow_version: event.flow_version ?? null,
    participant_id: event.participant || null,
    conversation_id: event.conversation || null,
    outbound_send_id: event.outbound_send || null,
    data: event.data || {},
  };
}

/**
 * Record an event and queue its deliveries. Throws if it can't be stored, so a
 * job emitting it is retried (the dedup key prevents duplicates).
 *
 * @param {string} type
 * @param {Object} ctx - { organization, project, agent, flow, flow_version, participant,
 *                         conversation, outbound_send, data, occurred_at, dedupKey }
 * @returns {Promise<Object|null>} the event, or null if it was already recorded
 */
async function emit(type, ctx = {}) {
  if (!ctx.organization) throw new Error(`Event ${type} needs an organization`);
  let event;
  try {
    event = await Event.create({
      type,
      organization: id(ctx.organization),
      project: id(ctx.project),
      agent: id(ctx.agent),
      flow: id(ctx.flow),
      flow_version: ctx.flow_version ?? null,
      participant: id(ctx.participant),
      conversation: id(ctx.conversation),
      outbound_send: id(ctx.outbound_send),
      data: ctx.data || {},
      occurred_at: ctx.occurred_at || new Date(),
      dedup_key: ctx.dedupKey || null,
    });
  } catch (error) {
    if (error.code === 11000) {
      // Already recorded; its deliveries may not all be queued yet (crash in between)
      event = await Event.findOne({ organization: id(ctx.organization), dedup_key: ctx.dedupKey });
      if (event) await fanOut(event);
      return null;
    }
    throw error;
  }
  await fanOut(event);
  return event;
}

/** Same as emit, but only logs failures (for non-critical call sites). */
async function emitSafe(type, ctx = {}) {
  try {
    return await emit(type, ctx);
  } catch (error) {
    console.error(`[Events] Failed to emit ${type}:`, error.message);
    return null;
  }
}

async function fanOut(event) {
  const subs = await WebhookSubscription.find({
    organization: event.organization,
    active: true,
    $or: [{ project: null }, { project: event.project }],
  })
    .select('_id event_types agents')
    .lean();

  for (const sub of subs) {
    if (!typeMatches(sub.event_types, event.type)) continue;
    if (sub.agents?.length && !sub.agents.includes(event.agent)) continue;
    await jobQueue.enqueue(
      DELIVERY_QUEUE,
      { event_id: event._id, subscription_id: sub._id },
      {
        dedupKey: `${event._id}:${sub._id}`,
        maxAttempts: DELIVERY_MAX_ATTEMPTS,
        context: { event_type: event.type },
      }
    );
  }
}

/** Job handler: POST one event to one subscription. */
async function deliver(payload, job) {
  const [event, sub] = await Promise.all([
    Event.findById(payload.event_id).lean(),
    WebhookSubscription.findById(payload.subscription_id),
  ]);
  if (!event || !sub || !sub.active) return;

  const rawBody = JSON.stringify(serialize(event));
  const secret = encryption.isEncrypted(sub.secret) ? encryption.decrypt(sub.secret) : sub.secret;
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'Crafter-Webhooks/1.0',
    'X-Crafter-Event-Id': event._id,
    'X-Crafter-Event-Type': event.type,
    'X-Crafter-Delivery-Attempt': String(job?.attempts || 1),
    ...signPayload(secret, rawBody),
  };

  try {
    // Checked again on every delivery: DNS may have changed since the subscription was made
    await assertSafeUrl(sub.url);
    const response = await axios.post(sub.url, rawBody, {
      headers,
      timeout: DELIVERY_TIMEOUT_MS,
      maxRedirects: 0,
      validateStatus: () => true,
      transformRequest: [data => data],
    });
    if (response.status >= 200 && response.status < 300) {
      await WebhookSubscription.updateOne(
        { _id: sub._id },
        {
          $inc: { 'stats.delivered': 1 },
          $set: { 'stats.last_delivery_at': new Date(), 'stats.consecutive_failures': 0 },
        }
      );
      return;
    }
    const error = new Error(`Webhook answered HTTP ${response.status}`);
    // 410 Gone: the receiver asks us to stop
    if (response.status === 410) {
      error.permanent = true;
      sub.active = false;
    }
    const retryAfter = Number(response.headers?.['retry-after']);
    if (response.status === 429 && Number.isFinite(retryAfter)) error.retryAfterMs = retryAfter * 1000;
    throw error;
  } catch (error) {
    await WebhookSubscription.updateOne(
      { _id: sub._id },
      {
        $inc: { 'stats.failed': 1, 'stats.consecutive_failures': 1 },
        $set: {
          'stats.last_failure_at': new Date(),
          'stats.last_error': String(error.message).slice(0, 500),
          ...(sub.active === false ? { active: false } : {}),
        },
      }
    );
    throw error;
  }
}

function startWorker() {
  return jobQueue.runWorker(DELIVERY_QUEUE, deliver, {
    concurrency: parseInt(process.env.EVENT_DELIVERY_CONCURRENCY, 10) || 8,
  });
}

/** Events in order, for timelines and statistics. */
async function list(filter, { limit = 100, before = null, after = null, order = 1 } = {}) {
  const query = { ...filter };
  if (before || after) {
    query.occurred_at = {};
    if (after) query.occurred_at.$gte = new Date(after);
    if (before) query.occurred_at.$lt = new Date(before);
  }
  const events = await Event.find(query).sort({ occurred_at: order, _id: order }).limit(Math.min(limit, 1000)).lean();
  return events.map(serialize);
}

module.exports = {
  EVENT_TYPES,
  DELIVERY_QUEUE,
  emit,
  emitSafe,
  deliver,
  startWorker,
  list,
  serialize,
  typeMatches,
};
