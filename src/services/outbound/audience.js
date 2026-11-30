'use strict';

/**
 * Outbound audience filters → Participant queries.
 *
 * {
 *   "consent":   { "terms": true, "marketing": true },
 *   "variables": [ { "name": "points", "op": "gte", "value": 5 }, { "name": "points", "op": "lt", "value": 10 } ],
 *   "inactive_days": 7,           // no inbound message for at least N days
 *   "active_within_days": 30,     // an inbound message in the last N days
 *   "documents": { "validated_min": 1, "total_min": 1, "pending_min": 1, "rejected_min": 1 },
 *   "locale": "en-GB",            // or ["en-GB", "fr-FR"]
 *   "phones": ["+44…"], "participant_ids": ["…"],
 *   "first_contact_after": "2026-01-01", "first_contact_before": "2026-02-01"
 * }
 *
 * Always applied: the agent's campaign, not deleted, NOT opted out. For
 * MARKETING templates, marketing consent is required whatever the filter says.
 */

const Participant = require('../../models/Participant');
const { campaignKeyFor } = require('../participantService');

const VAR_OPS = { eq: '$eq', ne: '$ne', gt: '$gt', gte: '$gte', lt: '$lt', lte: '$lte', in: '$in', nin: '$nin' };
const NAME = /^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/;

class AudienceError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
    this.code = 'INVALID_AUDIENCE';
  }
}

function buildQuery(agent, filter = {}, { category = null, now = new Date() } = {}) {
  const query = {
    organization: String(agent.organization),
    project: String(agent.project),
    campaign_key: campaignKeyFor(agent),
    deleted_at: null,
    'opt_out.status': { $ne: true },
  };
  const and = [];
  const f = filter || {};

  if (f.consent?.terms === true) query['consent.terms_accepted_at'] = { $ne: null };
  if (f.consent?.terms === false) query['consent.terms_accepted_at'] = null;
  if (f.consent?.terms_version) query['consent.terms_version'] = String(f.consent.terms_version);
  if (f.consent?.marketing === true || String(category || '').toUpperCase() === 'MARKETING') query['consent.marketing'] = true;
  else if (f.consent?.marketing === false) query['consent.marketing'] = { $ne: true };

  for (const cond of f.variables || []) {
    if (!cond || !NAME.test(cond.name || '')) throw new AudienceError(`Invalid variable name "${cond?.name}"`);
    const path = `variables.${cond.name}`;
    if (cond.op === 'exists') {
      and.push({ [path]: { $exists: cond.value !== false } });
      continue;
    }
    const op = VAR_OPS[cond.op || 'eq'];
    if (!op) throw new AudienceError(`Unknown operator "${cond.op}"`);
    if ((op === '$in' || op === '$nin') && !Array.isArray(cond.value)) throw new AudienceError(`${cond.op} needs an array value`);
    and.push({ [path]: { [op]: cond.value } });
  }

  const day = 24 * 3600 * 1000;
  if (f.inactive_days) and.push({ $or: [{ last_inbound_at: { $lt: new Date(now - f.inactive_days * day) } }, { last_inbound_at: null }] });
  if (f.active_within_days) and.push({ last_inbound_at: { $gte: new Date(now - f.active_within_days * day) } });

  const docs = f.documents || {};
  for (const [key, field] of [
    ['validated_min', 'document_counts.validated'],
    ['pending_min', 'document_counts.pending'],
    ['rejected_min', 'document_counts.rejected'],
    ['total_min', 'document_counts.total'],
  ]) {
    if (docs[key] !== undefined) and.push({ [field]: { $gte: Number(docs[key]) } });
  }
  if (docs.validated_max !== undefined) and.push({ 'document_counts.validated': { $lte: Number(docs.validated_max) } });

  if (f.locale) query.locale = Array.isArray(f.locale) ? { $in: f.locale } : f.locale;
  if (Array.isArray(f.phones) && f.phones.length) {
    const { normalizePhone } = require('../participantService');
    query.phone = { $in: f.phones.map(normalizePhone) };
  }
  if (Array.isArray(f.participant_ids) && f.participant_ids.length) query._id = { $in: f.participant_ids.map(String) };
  if (f.first_contact_after || f.first_contact_before) {
    query.first_contact_at = {};
    if (f.first_contact_after) query.first_contact_at.$gte = new Date(f.first_contact_after);
    if (f.first_contact_before) query.first_contact_at.$lt = new Date(f.first_contact_before);
  }
  if (and.length) query.$and = and;
  return query;
}

async function count(agent, filter, opts) {
  return Participant.countDocuments(buildQuery(agent, filter, opts));
}

/** Cursor over the audience, ordered by _id (stable across restarts). */
function cursor(agent, filter, opts = {}) {
  const query = buildQuery(agent, filter, opts);
  if (opts.afterId) query._id = { ...(query._id || {}), $gt: opts.afterId };
  return Participant.find(query).sort({ _id: 1 }).cursor();
}

module.exports = { buildQuery, count, cursor, AudienceError };
