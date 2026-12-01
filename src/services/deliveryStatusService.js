'use strict';

/**
 * Delivery statuses of outgoing messages (sent / delivered / read / failed),
 * with Meta's pricing (billable, category, pricing_model, type).
 *
 * Stored per message in MessageDelivery, mirrored on the OutboundRecipient of
 * template sends (and their OutboundSend counters), reconciled with the flow
 * outbox (biz_opaque_callback_data), and emitted as outbound.* events.
 */

const MessageDelivery = require('../models/MessageDelivery');
const OutboundRecipient = require('../models/OutboundRecipient');
const OutboundSend = require('../models/OutboundSend');
const Agent = require('../models/Agent');
const eventService = require('./eventService');

const RANK = { accepted: 0, sent: 1, delivered: 2, read: 3 };
const TIMESTAMP_FIELD = { sent: 'sent_at', delivered: 'delivered_at', read: 'read_at', failed: 'failed_at' };

/** Country calling code of an E.164 / wa_id number (best effort, for cost estimates). */
function countryCode(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  // Codes the rate card is most likely to use; unknown numbers aren't guessed
  const known = ['351', '352', '353', '34', '55', '33', '44', '49', '39', '41', '32', '31', '1', '52', '54', '57', '56', '244', '258'];
  return known.sort((a, b) => b.length - a.length).find(code => digits.startsWith(code)) || null;
}

/**
 * Record a send (called by senders right after Meta accepted the message).
 */
async function recordSend({ channel = 'whatsapp', messageId, agent, conversation = null, participant = null, recipient = null, kind = 'unknown', template = null, callbackRef = null, outboundSend = null, outboundRecipient = null }) {
  if (!messageId) return null;
  const _id = `${channel}:${messageId}`;
  try {
    return await MessageDelivery.findOneAndUpdate(
      { _id },
      {
        $setOnInsert: { _id, channel, message_id: messageId, accepted_at: new Date(), status: 'accepted' },
        $set: {
          agent: String(agent._id || agent),
          organization: agent.organization ? String(agent.organization) : undefined,
          project: agent.project ? String(agent.project) : undefined,
          conversation: conversation ? String(conversation) : null,
          participant: participant ? String(participant) : null,
          recipient,
          country_code: countryCode(recipient),
          kind,
          template: template || undefined,
          callback_ref: callbackRef,
          outbound_send: outboundSend,
          outbound_recipient: outboundRecipient,
        },
      },
      { upsert: true, new: true }
    );
  } catch (error) {
    console.error('[DeliveryStatus] recordSend failed (non-fatal):', error.message);
    return null;
  }
}

/**
 * Apply a status webhook.
 * @param {string} agentId
 * @param {string} channel
 * @param {Object} status - normalized status (whatsappService.normalizeMetaStatus)
 */
async function recordStatus(agentId, channel, status) {
  if (!status?.message_id || !status.status) return { status: 'ignored' };
  const _id = `${channel}:${status.message_id}`;
  const at = status.timestamp ? new Date(status.timestamp) : new Date();

  let delivery = await MessageDelivery.findById(_id);
  let created = false;
  if (!delivery) {
    const agent = await Agent.findById(agentId).select('organization project').lean();
    delivery = new MessageDelivery({
      _id,
      channel,
      message_id: status.message_id,
      agent: agentId,
      organization: agent?.organization || null,
      project: agent?.project || null,
      recipient: status.user_identifier || null,
      country_code: countryCode(status.user_identifier),
      callback_ref: status.callback_data || null,
    });
    created = true;
  }

  const field = TIMESTAMP_FIELD[status.status];
  const firstTime = field && !delivery[field];
  if (field && !delivery[field]) delivery[field] = at;
  if (status.status === 'failed') {
    delivery.status = 'failed';
    delivery.errors = status.errors || [];
  } else if (RANK[status.status] !== undefined && delivery.status !== 'failed' && RANK[status.status] > (RANK[delivery.status] ?? -1)) {
    delivery.status = status.status;
  }
  if (status.pricing) delivery.pricing = { ...delivery.pricing?.toObject?.(), ...status.pricing };
  if (status.conversation) delivery.meta_conversation = status.conversation;
  if (status.callback_data && !delivery.callback_ref) delivery.callback_ref = status.callback_data;
  await delivery.save();

  // Template sends: mirror on the recipient and count on the send
  const recipient = await OutboundRecipient.findOne({ message_id: status.message_id });
  if (recipient && firstTime) {
    const update = { $set: { [field]: at } };
    if (status.pricing) update.$set.pricing = status.pricing;
    if (status.status === 'failed') {
      update.$set.status = 'failed';
      update.$set.error = status.errors?.[0] || { message: 'failed' };
    } else if (RANK[status.status] > (RANK[recipient.status] ?? -1) && recipient.status !== 'failed') {
      update.$set.status = status.status;
    }
    await OutboundRecipient.updateOne({ _id: recipient._id }, update);
    if (recipient.send) {
      await OutboundSend.updateOne({ _id: recipient.send }, { $inc: { [`stats.${status.status}`]: 1 } });
    }
  }

  // Flow outbox: a message stuck in 'sending' after a crash is confirmed by its status
  if (status.callback_data && status.callback_data.startsWith('flow:')) {
    await require('./flow/flowRuntime').confirmOutboxItem(status.callback_data, status.message_id).catch(() => {});
  }

  if (firstTime) {
    await eventService.emitSafe(`outbound.${status.status}`, {
      organization: delivery.organization,
      project: delivery.project,
      agent: delivery.agent,
      participant: delivery.participant || recipient?.participant || null,
      conversation: delivery.conversation,
      outbound_send: delivery.outbound_send || recipient?.send || null,
      occurred_at: at,
      data: {
        message_id: status.message_id,
        kind: delivery.kind,
        template: delivery.template?.name ? delivery.template : null,
        recipient: delivery.recipient,
        pricing: status.pricing || null,
        errors: status.status === 'failed' ? status.errors : undefined,
      },
      dedupKey: `${_id}:${status.status}`,
    });
  }
  return { status: created ? 'created' : 'updated', delivery_status: delivery.status };
}

module.exports = { recordSend, recordStatus, countryCode };
