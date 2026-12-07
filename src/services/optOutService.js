'use strict';

/**
 * Opt-out handling — in every channel mode (flow agents, LLM agents and
 * human-controlled conversations).
 *
 * channelOrchestrator calls detect() for every inbound message BEFORE the
 * ignored-contact and human-control checks and before the debounce buffer, so an
 * opt-out is never merged into another message, answered by the LLM, or left
 * for an operator. A match:
 *   1. stores the message (and a system message with code OPT_OUT),
 *   2. marks the participant opted out (excluded from every outbound send) and
 *      sets consent.marketing = false (source opt_out),
 *   3. sends a confirmation directly on the channel,
 *   4. emits `opt_out`.
 *
 * Keywords (whole message, case/accent-insensitive): agent.opt_out.keywords,
 * default STOP, UNSUBSCRIBE, PARAR, CANCELAR, SAIR, BAJA. Template quick-reply payloads:
 * agent.opt_out.payloads, default "opt_out" / "OPT_OUT" / "STOP".
 */

const { normalizeKeyword, resolveText } = require('./flow/locale');

const DEFAULT_KEYWORDS = ['STOP', 'UNSUBSCRIBE', 'PARAR', 'CANCELAR', 'SAIR', 'BAJA'];
const DEFAULT_PAYLOADS = ['opt_out', 'OPT_OUT', 'STOP'];
const DEFAULT_CONFIRMATION = {
  en: "Got it. You won't receive any more messages from us on this channel.",
  fr: 'Demande reçue. Vous ne recevrez plus nos messages sur ce canal.',
  pt: 'Pedido recebido. Não voltará a receber mensagens nossas por este canal.',
  es: 'Solicitud recibida. No volverá a recibir mensajes nuestros por este canal.',
};
const DEFAULT_OPT_IN_CONFIRMATION = {
  en: "You'll receive our messages again.",
  fr: 'Vous recevrez à nouveau nos messages.',
  pt: 'Voltará a receber as nossas mensagens.',
  es: 'Volverá a recibir nuestros mensajes.',
};

/**
 * Opt-out is on by default only for flow (campaign) agents. A regular chatbot only
 * handles opt-out keywords when `opt_out.enabled` is set to true explicitly, so a
 * user typing "stop" or "cancelar" in a normal conversation isn't opted out.
 */
function isEnabled(agent) {
  const enabled = agent?.opt_out?.enabled;
  if (typeof enabled === 'boolean') return enabled;
  return agent?.type === 'flow';
}

const SETTABLE_FIELDS = ['enabled', 'keywords', 'payloads', 'confirmation_message', 'opt_in_keywords', 'opt_in_confirmation_message'];

/**
 * Applies a partial `opt_out` settings object to an agent (only the given keys change).
 * @throws {Error} with status 400 on an invalid value
 */
function applySettings(agent, patch) {
  if (patch === undefined || patch === null) return;
  const fail = message => Object.assign(new Error(message), { status: 400, code: 'INVALID_OPT_OUT' });
  if (typeof patch !== 'object' || Array.isArray(patch)) throw fail('opt_out must be an object');
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw fail('opt_out.enabled must be a boolean');
  for (const key of ['keywords', 'payloads', 'opt_in_keywords']) {
    if (patch[key] !== undefined && patch[key] !== null && !(Array.isArray(patch[key]) && patch[key].every(v => typeof v === 'string'))) {
      throw fail(`opt_out.${key} must be an array of strings`);
    }
  }
  agent.opt_out = agent.opt_out || {};
  for (const key of SETTABLE_FIELDS) if (patch[key] !== undefined) agent.opt_out[key] = patch[key];
  if (typeof agent.markModified === 'function') agent.markModified('opt_out');
}

function config(agent) {
  const c = agent?.opt_out || {};
  return {
    enabled: isEnabled(agent),
    keywords: (c.keywords && c.keywords.length ? c.keywords : DEFAULT_KEYWORDS).map(normalizeKeyword),
    payloads: c.payloads && c.payloads.length ? c.payloads.map(String) : DEFAULT_PAYLOADS,
    optInKeywords: (c.opt_in_keywords || []).map(normalizeKeyword),
    confirmation: c.confirmation_message || DEFAULT_CONFIRMATION,
    optInConfirmation: c.opt_in_confirmation_message || DEFAULT_OPT_IN_CONFIRMATION,
  };
}

/**
 * @param {Object} agent
 * @param {Object} normalized - normalized inbound message
 * @returns {{ action: 'opt_out'|'opt_in', source: string } | null}
 */
function detect(agent, normalized) {
  const c = config(agent);
  if (!c.enabled || !normalized) return null;
  const reply = normalized.channel_metadata?.whatsapp?.reply;
  if (reply?.id && c.payloads.includes(String(reply.id))) {
    return { action: 'opt_out', source: `payload:${reply.id}` };
  }
  const text = normalizeKeyword(normalized.content || '');
  if (!text) return null;
  if (c.keywords.includes(text)) return { action: 'opt_out', source: `keyword:${text.toUpperCase()}` };
  if (c.optInKeywords.includes(text)) return { action: 'opt_in', source: `keyword:${text.toUpperCase()}` };
  return null;
}

// Language of the default confirmations, guessed from the calling code (longest first)
const PREFIX_LANGUAGES = [
  ['351', 'pt'], ['55', 'pt'], ['244', 'pt'], ['258', 'pt'],
  ['34', 'es'], ['52', 'es'], ['54', 'es'], ['56', 'es'], ['57', 'es'],
  ['33', 'fr'],
].sort((a, b) => b[0].length - a[0].length);

function guessLocale(participant, phone) {
  if (participant?.locale) return participant.locale;
  const p = String(phone || participant?.phone || '');
  const digits = p.replace(/\D/g, '');
  const match = PREFIX_LANGUAGES.find(([prefix]) => digits.startsWith(prefix));
  return match ? match[1] : 'en';
}

/**
 * Apply a detected opt-out / opt-in.
 * @returns {Promise<Object>} orchestrator result
 */
async function handle({ agent, channel, channelService, conversation, participant, normalized, storedMedia = [], detection, recordOutboundIds }) {
  const participantService = require('./participantService');
  const eventService = require('./eventService');
  const mode =
    conversation.current_handler === 'human' || conversation.status === 'human_controlled'
      ? 'human'
      : agent.type === 'flow'
        ? 'flow'
        : 'agent';

  // Idempotent on job retries: the message is stored once
  const already = normalized.message_id
    ? (conversation.messages || []).some(m => m.channel_info?.message_id === normalized.message_id)
    : false;

  if (!already) {
    // addMessage encrypts the content when the agent has gdpr.encrypt_messages on
    await conversation.addMessage({
      role: 'user',
      content: normalized.content || '',
      timestamp: new Date(),
      channel_info: {
        channel,
        message_id: normalized.message_id || undefined,
        media: storedMedia.length ? storedMedia : undefined,
      },
      metadata: { kind: detection.action, source: detection.source },
    });
    await conversation.addMessage({
      role: 'system',
      content: detection.action === 'opt_out' ? `Participant opted out (${detection.source})` : `Participant opted back in (${detection.source})`,
      code: detection.action === 'opt_out' ? 'OPT_OUT' : 'OPT_IN',
      timestamp: new Date(),
    });
  }

  let updated = participant;
  if (participant) {
    updated = await participantService.setOptOut(participant, {
      status: detection.action === 'opt_out',
      source: detection.source,
      channelMode: mode,
    });
    // Opting out also withdraws the marketing consent; opting back in doesn't restore it
    // (the participant agrees again through a consent_gate or the API)
    if (detection.action === 'opt_out') {
      updated =
        (await participantService.setMarketingConsent(updated || participant, false, 'opt_out', {
          agent: agent._id,
          conversation: conversation._id,
          dedupKey: normalized.message_id ? `marketing:opt_out:${channel}:${normalized.message_id}` : null,
        })) || updated;
    }
  }

  const c = config(agent);
  const locale = guessLocale(updated, normalized.channel_metadata?.whatsapp?.phone_number || normalized.user_identifier);
  const text = resolveText(detection.action === 'opt_out' ? c.confirmation : c.optInConfirmation, locale, 'en');
  if (!already && text && channelService) {
    try {
      const recipient = normalized.channel_metadata?.whatsapp?.phone_number || normalized.user_identifier;
      const result = await channelService.sendMessage(recipient, text);
      if (result?.message_id && recordOutboundIds) await recordOutboundIds(channel, [String(result.message_id)]);
      await conversation.addMessage({
        role: 'assistant',
        content: text,
        timestamp: new Date(),
        channel_info: { channel, message_id: result?.message_id ? String(result.message_id) : undefined },
        metadata: { kind: `${detection.action}_confirmation` },
      });
    } catch (error) {
      console.error(`[OptOut] Confirmation failed for conversation ${conversation._id}:`, error.message);
    }
  }

  await eventService.emitSafe(detection.action, {
    organization: agent.organization,
    project: agent.project,
    agent: agent._id,
    participant: updated?._id || null,
    conversation: conversation._id,
    data: { source: detection.source, channel, mode },
    dedupKey: normalized.message_id ? `${detection.action}:${channel}:${normalized.message_id}` : null,
  });

  return {
    success: true,
    status: detection.action === 'opt_out' ? 'opted_out' : 'opted_in',
    conversation_id: conversation._id,
    mode,
  };
}

module.exports = { detect, handle, config, isEnabled, applySettings, DEFAULT_KEYWORDS, DEFAULT_PAYLOADS };
