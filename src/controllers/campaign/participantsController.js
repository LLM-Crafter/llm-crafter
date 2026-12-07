'use strict';

/**
 * Participants: list/search, details (variables, consent, documents,
 * conversation), update, GDPR delete, timeline.
 */

const Participant = require('../../models/Participant');
const ParticipantDocument = require('../../models/ParticipantDocument');
const Conversation = require('../../models/Conversation');
const participantService = require('../../services/participantService');
const eventService = require('../../services/eventService');
const gdprService = require('../../services/gdprService');
const { HttpError, handle, findScoped, pagination } = require('./helpers');
const { scopedFilter } = require('../../middleware/tenantScope');

function serializeDocument(d) {
  const doc = d?.toObject ? d.toObject() : d;
  return {
    id: doc._id,
    status: doc.status,
    reason: doc.reason,
    external_ref: doc.external_ref,
    media_id: doc.media,
    media_type: doc.media_type,
    mime_type: doc.mime_type,
    filename: doc.filename,
    data: doc.data,
    flow_id: doc.flow,
    node_id: doc.node_id,
    conversation_id: doc.conversation,
    submitted_at: doc.submitted_at,
    status_changed_at: doc.status_changed_at,
  };
}

const list = handle(async (req, res) => {
  const { limit, offset } = pagination(req);
  const filter = scopedFilter(req, { deleted_at: null });
  if (req.query.agent_id) filter.agent = String(req.query.agent_id);
  if (req.query.campaign_key) filter.campaign_key = String(req.query.campaign_key);
  if (req.query.phone) {
    const raw = String(req.query.phone);
    if (/^\+?\d{7,15}$/.test(raw.replace(/[\s-]/g, ''))) filter.phone = participantService.normalizePhone(raw);
    else filter.phone = { $regex: `^\\+?${raw.replace(/\D/g, '')}` };
  }
  if (req.query.opted_out !== undefined) filter['opt_out.status'] = req.query.opted_out === 'true' ? true : { $ne: true };
  if (req.query.marketing_consent !== undefined) filter['consent.marketing'] = req.query.marketing_consent === 'true' ? true : { $ne: true };
  const [items, total] = await Promise.all([
    Participant.find(filter).sort({ last_contact_at: -1 }).skip(offset).limit(limit),
    Participant.countDocuments(filter),
  ]);
  res.json({ success: true, data: items.map(participantService.serialize), pagination: { total, limit, offset } });
});

const get = handle(async (req, res) => {
  const participant = await findScoped(Participant, req, req.params.participantId, { what: 'participant' });
  const [documents, conversations] = await Promise.all([
    ParticipantDocument.find({ participant: participant._id }).sort({ submitted_at: -1 }).limit(200),
    Conversation.find({ participant: participant._id }).sort({ created_at: -1 }).limit(20),
  ]);
  const last = conversations[0];
  res.json({
    success: true,
    data: {
      ...participantService.serialize(participant),
      documents: documents.map(serializeDocument),
      conversations: conversations.map(c => ({
        id: c._id,
        agent_id: c.agent,
        channel: c.channel,
        status: c.status,
        flow: c.flow_state?.flow_id ? { flow_id: c.flow_state.flow_id, version: c.flow_state.flow_version, node: c.flow_state.current_node, status: c.flow_state.status } : null,
        created_at: c.created_at,
        last_activity: c.metadata?.last_activity,
      })),
      conversation: last
        ? {
          id: last._id,
          messages: last.getDecryptedMessages({ includeAttachmentContext: false }).slice(-200).map(m => ({
            role: m.role,
            content: m.content,
            timestamp: m.timestamp,
            code: m.code || undefined,
            media: (m.channel_info?.media || []).map(x => ({ media_id: x.file_id || null, type: x.type, mime_type: x.mime_type, filename: x.filename, stored: x.stored })),
            message_id: m.channel_info?.message_id,
            delivery_status: m.metadata?.delivery_status,
            kind: m.metadata?.kind,
          })),
        }
        : null,
    },
  });
});

/**
 * Body: { variables?: { key: value|null },
 *         consent?: { marketing?: bool, marketing_version?, terms_version?, accepted? },
 *         opt_out?: bool, locale? }
 * opt_out: true also withdraws the marketing consent (source opt_out).
 */
const update = handle(async (req, res) => {
  let participant = await findScoped(Participant, req, req.params.participantId, { what: 'participant' });
  const body = req.body || {};
  if (body.variables) {
    if (typeof body.variables !== 'object' || Array.isArray(body.variables)) throw new HttpError(400, 'VALIDATION_ERROR', 'variables must be an object');
    participant = await participantService.setVariables(participant, body.variables, 'api');
  }
  if (body.consent?.marketing !== undefined) {
    if (typeof body.consent.marketing !== 'boolean') throw new HttpError(400, 'VALIDATION_ERROR', 'consent.marketing must be a boolean');
    participant = await participantService.setMarketingConsent(participant, body.consent.marketing, 'api', {
      version: body.consent.marketing_version ? String(body.consent.marketing_version) : null,
    });
  }
  if (body.consent?.accepted === true) participant = await participantService.recordTermsConsent(participant, { terms_version: body.consent.terms_version || null, source: 'api' });
  if (body.opt_out !== undefined) {
    participant = await participantService.setOptOut(participant, { status: Boolean(body.opt_out), source: 'api' });
    if (body.opt_out) participant = await participantService.setMarketingConsent(participant, false, 'opt_out');
    await eventService.emitSafe(body.opt_out ? 'opt_out' : 'opt_in', {
      organization: participant.organization,
      project: participant.project,
      agent: participant.agent,
      participant: participant._id,
      data: { source: 'api' },
    });
  }
  if (body.locale !== undefined) {
    participant.locale = body.locale || null;
    await participant.save();
  }
  res.json({ success: true, data: participantService.serialize(participant) });
});

const remove = handle(async (req, res) => {
  const participant = await findScoped(Participant, req, req.params.participantId, { what: 'participant' });
  const result = await gdprService.eraseParticipant(participant);
  await eventService.emitSafe('participant.deleted', {
    organization: participant.organization,
    project: participant.project,
    agent: participant.agent,
    data: { participant_id: participant._id, reason: 'gdpr_erasure' },
  });
  res.json({ success: true, data: { participant_id: participant._id, deleted: result } });
});

const documents = handle(async (req, res) => {
  const participant = await findScoped(Participant, req, req.params.participantId, { what: 'participant' });
  const docs = await ParticipantDocument.find({ participant: participant._id }).sort({ submitted_at: -1 }).limit(500);
  res.json({ success: true, data: docs.map(serializeDocument) });
});

const timeline = handle(async (req, res) => {
  const participant = await findScoped(Participant, req, req.params.participantId, { what: 'participant' });
  const events = await eventService.list(
    { organization: participant.organization, participant: participant._id, ...(req.query.type ? { type: String(req.query.type) } : {}) },
    { limit: parseInt(req.query.limit, 10) || 200, after: req.query.from, before: req.query.to, order: 1 }
  );
  res.json({ success: true, data: events });
});

module.exports = { list, get, update, remove, documents, timeline, serializeDocument };
