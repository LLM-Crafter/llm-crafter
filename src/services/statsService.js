'use strict';

/**
 * Campaign statistics, computed from the event store, participants and
 * per-message delivery records. All functions take a tenant scope and a date
 * range { from, to } (to exclusive).
 */

const Event = require('../models/Event');
const Participant = require('../models/Participant');
const MessageDelivery = require('../models/MessageDelivery');
const OutboundSend = require('../models/OutboundSend');
const Agent = require('../models/Agent');

function range(from, to) {
  const r = {};
  if (from) r.$gte = new Date(from);
  if (to) r.$lt = new Date(to);
  return Object.keys(r).length ? r : null;
}

function eventMatch(scope, extra = {}) {
  const m = { organization: scope.organization, ...extra };
  if (scope.project) m.project = scope.project;
  if (scope.flow) m.flow = scope.flow;
  if (scope.agent) m.agent = scope.agent;
  const r = range(scope.from, scope.to);
  if (r) m.occurred_at = r;
  return m;
}

async function distinctCount(match, field) {
  const rows = await Event.aggregate([{ $match: match }, { $group: { _id: `$${field}` } }, { $count: 'n' }]);
  return rows[0]?.n || 0;
}

/**
 * Funnel per flow: conversations started → consent accepted → first media sent → API success.
 * Counted as distinct participants (conversations for the first step).
 */
async function funnel(scope, { apiNode = null } = {}) {
  const started = await distinctCount(eventMatch(scope, { type: 'flow.started' }), 'conversation');
  const consent = await distinctCount(eventMatch(scope, { type: 'consent.accepted' }), 'participant');
  const media = await distinctCount(eventMatch(scope, { type: 'media.received' }), 'participant');
  const apiMatch = eventMatch(scope, { type: 'api_call.succeeded' });
  if (apiNode) apiMatch['data.node'] = apiNode;
  const api = await distinctCount(apiMatch, 'participant');
  const steps = [
    { step: 'conversation_started', count: started },
    { step: 'consent_accepted', count: consent },
    { step: 'first_media_sent', count: media },
    { step: 'api_success', count: api },
  ];
  return steps.map((s, i) => ({
    ...s,
    rate_from_previous: i === 0 || !steps[i - 1].count ? null : Math.round((s.count / steps[i - 1].count) * 1000) / 1000,
  }));
}

async function nodeCounts(scope) {
  const rows = await Event.aggregate([
    { $match: eventMatch(scope, { type: 'flow.node_entered' }) },
    { $group: { _id: { node: '$data.node', type: '$data.node_type' }, entered: { $sum: 1 }, participants: { $addToSet: '$participant' } } },
    { $project: { _id: 0, node: '$_id.node', node_type: '$_id.type', entered: 1, participants: { $size: '$participants' } } },
    { $sort: { entered: -1 } },
  ]);
  const invalid = await Event.aggregate([
    { $match: eventMatch(scope, { type: 'flow.input_invalid' }) },
    { $group: { _id: '$data.node', n: { $sum: 1 } } },
  ]);
  const invalidBy = new Map(invalid.map(r => [r._id, r.n]));
  return rows.map(r => ({ ...r, invalid_inputs: invalidBy.get(r.node) || 0 }));
}

async function topOptions(scope, { limit = 20, tag = null } = {}) {
  const match = eventMatch(scope, { type: 'flow.option_selected' });
  if (tag) match['data.tag'] = tag;
  return Event.aggregate([
    { $match: match },
    { $group: { _id: { node: '$data.node', option: '$data.option' }, title: { $last: '$data.title' }, count: { $sum: 1 } } },
    { $project: { _id: 0, node: '$_id.node', option: '$_id.option', title: 1, count: 1 } },
    { $sort: { count: -1 } },
    { $limit: Math.min(limit, 100) },
  ]);
}

async function participants(scope) {
  const agents = scope.agent
    ? [scope.agent]
    : (await Agent.find({ organization: scope.organization, ...(scope.project ? { project: scope.project } : {}), ...(scope.flow ? { 'flow_config.flow_id': scope.flow } : {}) }).select('_id').lean()).map(a => String(a._id));
  const created = range(scope.from, scope.to);
  const newCount = await Participant.countDocuments({ organization: scope.organization, agent: { $in: agents }, ...(created ? { created_at: created } : {}) });
  const active = await distinctCount(eventMatch({ ...scope, flow: null, agent: undefined }, { type: 'message.in', agent: { $in: agents } }), 'participant');
  const optOuts = await Event.countDocuments(eventMatch({ ...scope, flow: null, agent: undefined }, { type: 'opt_out', agent: { $in: agents } }));
  return { new: newCount, active, opt_outs: optOuts };
}

async function aiUsage(scope) {
  const rows = await Event.aggregate([
    { $match: eventMatch(scope, { type: 'ai_turn' }) },
    {
      $group: {
        _id: { month: { $dateToString: { format: '%Y-%m', date: '$occurred_at' } }, flow: '$flow' },
        turns: { $sum: 1 },
        prompt_tokens: { $sum: '$data.prompt_tokens' },
        completion_tokens: { $sum: '$data.completion_tokens' },
        total_tokens: { $sum: '$data.total_tokens' },
        cost: { $sum: '$data.cost' },
        guarded: { $sum: { $cond: [{ $ifNull: ['$data.guard', false] }, 1, 0] } },
        conversations: { $addToSet: '$conversation' },
      },
    },
    {
      $project: {
        _id: 0,
        month: '$_id.month',
        flow_id: '$_id.flow',
        turns: 1,
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 1,
        cost: 1,
        guarded: 1,
        conversations: { $size: '$conversations' },
      },
    },
    { $sort: { month: 1 } },
  ]);
  return rows;
}

async function outbound(scope) {
  const sendFilter = { organization: scope.organization };
  if (scope.project) sendFilter.project = scope.project;
  if (scope.agent) sendFilter.agent = scope.agent;
  const r = range(scope.from, scope.to);
  if (r) sendFilter.$or = [{ last_run_at: r }, { created_at: r }];
  const sends = await OutboundSend.find(sendFilter).sort({ created_at: -1 }).limit(200).lean();
  const OutboundRecipient = require('../models/OutboundRecipient');
  const perSend = [];
  for (const send of sends) {
    const rows = await OutboundRecipient.aggregate([
      { $match: { send: String(send._id) } },
      {
        $group: {
          _id: null,
          targeted: { $sum: 1 },
          sent: { $sum: { $cond: [{ $ifNull: ['$sent_at', false] }, 1, 0] } },
          delivered: { $sum: { $cond: [{ $ifNull: ['$delivered_at', false] }, 1, 0] } },
          read: { $sum: { $cond: [{ $ifNull: ['$read_at', false] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
          skipped: { $sum: { $cond: [{ $eq: ['$status', 'skipped'] }, 1, 0] } },
          participants: { $addToSet: '$participant' },
        },
      },
    ]);
    const row = rows[0] || { targeted: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, participants: [] };
    const since = send.runs?.[0]?.started_at || send.created_at;
    const optOuts = await Participant.countDocuments({ _id: { $in: row.participants }, 'opt_out.status': true, 'opt_out.at': { $gte: since } });
    perSend.push({
      send_id: send._id,
      name: send.name,
      status: send.status,
      template: send.template?.name,
      category: send.template?.category,
      targeted: row.targeted,
      sent: row.sent,
      delivered: row.delivered,
      read: row.read,
      failed: row.failed,
      skipped: row.skipped,
      opt_outs: optOuts,
    });
  }
  return perSend;
}

/**
 * Estimated Meta cost: billable messages by pricing category (and country) × the
 * organization's rate card (Organization.campaign_settings.meta_rate_card):
 *   { currency: 'EUR', default: { marketing, utility, authentication, service },
 *     by_country: { '44': { marketing, … }, '33': { … } } }
 * Categories without a rate are counted but not priced.
 */
async function costEstimate(scope, rateCard = null) {
  const match = { organization: scope.organization, 'pricing.category': { $ne: null } };
  if (scope.project) match.project = scope.project;
  if (scope.agent) match.agent = scope.agent;
  const r = range(scope.from, scope.to);
  if (r) match.created_at = r;
  const rows = await MessageDelivery.aggregate([
    { $match: match },
    {
      $group: {
        _id: { category: '$pricing.category', country: '$country_code', billable: '$pricing.billable' },
        messages: { $sum: 1 },
      },
    },
  ]);
  const card = rateCard || {};
  const byCategory = {};
  let total = 0;
  let priced = true;
  for (const row of rows) {
    const category = String(row._id.category || 'unknown').toLowerCase();
    const entry = (byCategory[category] = byCategory[category] || { category, messages: 0, billable_messages: 0, estimated_cost: 0, unpriced_messages: 0 });
    entry.messages += row.messages;
    if (row._id.billable === false) continue;
    entry.billable_messages += row.messages;
    const rate = card.by_country?.[row._id.country]?.[category] ?? card.default?.[category];
    if (rate === undefined || rate === null) {
      entry.unpriced_messages += row.messages;
      priced = false;
      continue;
    }
    entry.estimated_cost += row.messages * rate;
    total += row.messages * rate;
  }
  for (const entry of Object.values(byCategory)) entry.estimated_cost = Math.round(entry.estimated_cost * 10000) / 10000;
  return {
    currency: card.currency || null,
    total_estimated_cost: Math.round(total * 10000) / 10000,
    complete: priced && Boolean(rateCard),
    by_category: Object.values(byCategory),
    note: rateCard ? 'Estimate from your rate card; Meta invoices are authoritative.' : 'No rate card configured: counts only (PUT /stats/rate-card).',
  };
}

module.exports = { funnel, nodeCounts, topOptions, participants, aiUsage, outbound, costEstimate, eventMatch };
