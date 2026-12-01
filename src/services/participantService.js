'use strict';

/**
 * ParticipantService — campaign contacts keyed by campaign + E.164 phone.
 * See models/Participant.js.
 */

const Participant = require('../models/Participant');
const eventService = require('./eventService');

class PhoneError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_PHONE';
    this.status = 400;
  }
}

/**
 * Normalise a phone number to E.164 ("+<country><number>").
 * Accepts "+44 7700 900123", "00447700900123", WhatsApp wa_ids ("447700900123").
 * @throws {PhoneError}
 */
function normalizePhone(raw) {
  if (raw === null || raw === undefined) throw new PhoneError('Phone number is required');
  let value = String(raw).trim().replace(/^whatsapp:/i, '');
  value = value.replace(/[\s().-]/g, '');
  if (value.startsWith('00')) value = `+${value.slice(2)}`;
  if (!value.startsWith('+')) value = `+${value}`;
  if (!/^\+[1-9]\d{6,14}$/.test(value)) throw new PhoneError(`Invalid phone number: ${raw}`);
  return value;
}

/** WhatsApp recipient / wa_id form: digits only. */
const toWaId = phone => normalizePhone(phone).slice(1);

function campaignKeyFor(agent) {
  return agent?.flow_config?.campaign_key || String(agent._id);
}

/**
 * Find or create the participant for an agent's campaign and phone.
 * @returns {Promise<{ participant: Object, created: boolean }>}
 */
/**
 * The identity of a participant: tenant (organization + project) + campaign key + phone.
 * The tenant is part of it so that two organizations (or projects) using the same
 * campaign_key never share consent, variables or documents.
 */
function identityFilter(agent, e164) {
  return {
    organization: String(agent.organization),
    project: String(agent.project),
    campaign_key: campaignKeyFor(agent),
    phone: e164,
  };
}

async function getOrCreate(agent, phone, opts = {}) {
  const e164 = normalizePhone(phone);
  const now = new Date();
  const campaignKey = campaignKeyFor(agent);
  const set = { agent: String(agent._id), last_contact_at: now };
  if (opts.inbound) set.last_inbound_at = now;
  if (opts.profileName) set.profile_name = opts.profileName;
  if (opts.userIdentifier) set.user_identifier = opts.userIdentifier;
  if (opts.conversationId) set.last_conversation = String(opts.conversationId);

  const result = await Participant.findOneAndUpdate(
    identityFilter(agent, e164),
    {
      $set: set,
      $setOnInsert: {
        organization: String(agent.organization),
        project: String(agent.project),
        campaign_key: campaignKey,
        phone: e164,
        first_contact_at: now,
        variables: opts.variables || {},
        ...(opts.locale ? { locale: opts.locale } : {}),
      },
    },
    { upsert: true, new: true, includeResultMetadata: true, setDefaultsOnInsert: true }
  );
  const participant = result.value;
  const created = !result.lastErrorObject?.updatedExisting;
  if (created) {
    await eventService.emitSafe('participant.created', {
      organization: participant.organization,
      project: participant.project,
      agent: agent._id,
      participant: participant._id,
      data: { phone: e164 },
      dedupKey: `participant.created:${participant._id}`,
    });
  }
  return { participant, created };
}

async function findByPhone(agent, phone) {
  return Participant.findOne(identityFilter(agent, normalizePhone(phone)));
}

/**
 * Merge variables (`null` deletes a key). Emits participant.updated.
 * @param {Object} participant - document or { _id, organization, project, agent }
 * @param {Object} patch
 * @param {string} source - flow | connector | trigger | api
 */
async function setVariables(participant, patch, source, extra = {}) {
  if (!patch || Object.keys(patch).length === 0) return participant;
  const $set = {};
  const $unset = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/.test(key)) continue;
    if (value === null) $unset[`variables.${key}`] = '';
    else $set[`variables.${key}`] = value;
  }
  const update = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  if (!update.$set && !update.$unset) return participant;

  const updated = await Participant.findByIdAndUpdate(participant._id, update, { new: true });
  await eventService.emitSafe('participant.updated', {
    organization: participant.organization,
    project: participant.project,
    agent: extra.agent || participant.agent,
    participant: participant._id,
    conversation: extra.conversation || null,
    data: { source, variables: patch },
    dedupKey: extra.dedupKey || null,
  });
  return updated;
}

async function recordTermsConsent(participant, { terms_version, source = 'flow', marketing = undefined }) {
  const now = new Date();
  const $set = {
    'consent.terms_version': terms_version || null,
    'consent.terms_accepted_at': now,
    'consent.terms_source': source,
  };
  if (marketing !== undefined) {
    $set['consent.marketing'] = Boolean(marketing);
    $set['consent.marketing_at'] = now;
    $set['consent.marketing_source'] = source;
  }
  return Participant.findByIdAndUpdate(participant._id, { $set }, { new: true });
}

async function setMarketingConsent(participant, value, source = 'api') {
  return Participant.findByIdAndUpdate(
    participant._id,
    { $set: { 'consent.marketing': Boolean(value), 'consent.marketing_at': new Date(), 'consent.marketing_source': source } },
    { new: true }
  );
}

async function setOptOut(participant, { status, source, channelMode = null }) {
  return Participant.findByIdAndUpdate(
    participant._id,
    {
      $set: {
        'opt_out.status': Boolean(status),
        'opt_out.at': new Date(),
        'opt_out.source': source || null,
        'opt_out.channel_mode': channelMode,
      },
    },
    { new: true }
  );
}

/** Recount the document counters from ParticipantDocument. */
async function refreshDocumentCounts(participantId) {
  const ParticipantDocument = require('../models/ParticipantDocument');
  const rows = await ParticipantDocument.aggregate([
    { $match: { participant: participantId } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  const counts = { total: 0, validated: 0, pending: 0, rejected: 0 };
  for (const row of rows) {
    counts.total += row.n;
    if (row._id === 'validated') counts.validated += row.n;
    else if (row._id === 'rejected') counts.rejected += row.n;
    else if (row._id !== 'failed') counts.pending += row.n;
  }
  await Participant.updateOne({ _id: participantId }, { $set: { document_counts: counts } });
  return counts;
}

function serialize(p) {
  const doc = p?.toObject ? p.toObject() : p;
  if (!doc) return null;
  return {
    id: doc._id,
    phone: doc.phone,
    agent_id: doc.agent,
    campaign_key: doc.campaign_key,
    profile_name: doc.profile_name,
    locale: doc.locale,
    first_contact_at: doc.first_contact_at,
    last_contact_at: doc.last_contact_at,
    last_inbound_at: doc.last_inbound_at,
    consent: doc.consent,
    opt_out: doc.opt_out,
    variables: doc.variables || {},
    document_counts: doc.document_counts,
    last_conversation_id: doc.last_conversation,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

module.exports = {
  PhoneError,
  normalizePhone,
  toWaId,
  campaignKeyFor,
  getOrCreate,
  findByPhone,
  setVariables,
  recordTermsConsent,
  setMarketingConsent,
  setOptOut,
  refreshDocumentCounts,
  serialize,
};
