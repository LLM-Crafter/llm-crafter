'use strict';

/**
 * FlowRuntime — runs flow agents' turns durably.
 *
 * handleChatTurn() is called by agentService for agents of type 'flow' (every
 * entry point: channels, the session/API-key chat endpoints and the dashboard).
 *
 * One turn:
 *   1. Idempotency: an inbound message ID already applied is not applied again
 *      (a job retried after a crash only finishes what was left).
 *   2. Per-conversation lock, so two messages never run the engine at once.
 *   3. The engine runs on the conversation's snapshot of the flow version.
 *      Connector and AI calls are cached per (message, node, visit) in
 *      flow_state.turn_cache as soon as they return, so a retry never calls
 *      the outside API twice for the same step (plus an Idempotency-Key header).
 *   4. ONE document write stores: the user message, the assistant messages,
 *      the new flow_state, the outbox of messages to send, and the turn's
 *      pending side effects.
 *   5. Side effects (participant variables/consent, documents, media
 *      retention, events, handoff) are applied, then cleared. They are
 *      idempotent and re-applied by a retry until cleared.
 *   6. Channel delivery: a `flow_outbox` job sends the outbox in order and marks
 *      each message sent with its platform ID. Messages carry
 *      biz_opaque_callback_data = outbox ID, so a message whose send outcome
 *      was lost in a crash is confirmed by its status webhook instead of being
 *      sent twice.
 *
 * Website / API chat ("inline" delivery): messages are returned in the HTTP
 * response and marked sent right away.
 */

const crypto = require('crypto');
const Conversation = require('../../models/Conversation');
const Flow = require('../../models/Flow');
const FlowVersion = require('../../models/FlowVersion');
const Connector = require('../../models/Connector');
const Participant = require('../../models/Participant');
const ParticipantDocument = require('../../models/ParticipantDocument');
const MediaAsset = require('../../models/MediaAsset');
const JobQueue = require('../../models/JobQueue');
const jobQueue = require('../jobQueueService');
const lockService = require('../distributedLockService');
const eventService = require('../eventService');
const participantService = require('../participantService');
const { VERIFIED_CHANNEL } = require('../../utils/verifiedChannel');
const connectorService = require('../connectors/connectorService');
const { FlowEngine } = require('./engine');
const { runAiTurn } = require('./aiTurn');

const OUTBOX_QUEUE = 'flow_outbox';
const SESSION_QUEUE = 'flow_session';
const LOCK_TTL_MS = 120000;
const LOCK_RETRIES = 40;
const LOCK_RETRY_MS = 250;
const MAX_PROCESSED_IDS = 50;
const SENDING_RECONCILE_MS = 60000;
const OUTBOX_KEEP_SENT = 10;
const SWEEP_INTERVAL_MS = (parseInt(process.env.FLOW_OUTBOX_SWEEP_SECONDS, 10) || 60) * 1000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = doc => (doc && doc.toObject ? doc.toObject() : doc);
const cacheKey = (...parts) => parts.join('|').replace(/[.$]/g, '_');

// ─── loading ────────────────────────────────────────────────────────────────

async function loadPublished(agent) {
  const flowId = agent.flow_config?.flow_id;
  if (!flowId) throw Object.assign(new Error('Flow agent has no flow attached'), { code: 'FLOW_NOT_ATTACHED' });
  const flow = await Flow.findOne({ _id: flowId, organization: agent.organization }).lean();
  if (!flow) throw Object.assign(new Error('Flow not found'), { code: 'FLOW_NOT_FOUND' });
  if (!flow.published_version) throw Object.assign(new Error('Flow has no published version'), { code: 'FLOW_NOT_PUBLISHED' });
  const version = await FlowVersion.findOne({ flow: flow._id, version: flow.published_version }).lean();
  if (!version) throw Object.assign(new Error('Published flow version not found'), { code: 'FLOW_NOT_PUBLISHED' });
  return { flow, version: version.version, definition: version.definition };
}

function connectorLoader(agent) {
  const cache = new Map();
  return async ref => {
    if (!ref) return null;
    if (cache.has(ref)) return cache.get(ref);
    const scope = { organization: agent.organization, project: agent.project };
    const connector =
      (await Connector.findOne({ ...scope, _id: ref })) || (await Connector.findOne({ ...scope, name: ref }));
    cache.set(ref, connector);
    return connector;
  };
}

/** Media of this organization, for api_call file uploads. */
function mediaResolver(agent) {
  const mediaAssetService = require('../mediaAssetService');
  return async ref => {
    const id = typeof ref === 'object' ? ref.media_id : ref;
    const asset = await MediaAsset.findOne({ _id: String(id), organization: String(agent.organization) });
    if (!asset) throw new Error(`Media ${id} not found`);
    return mediaAssetService.getContent(asset);
  };
}

// ─── input ──────────────────────────────────────────────────────────────────

function classifyInput(userMessage, dynamicContext = {}) {
  const media = dynamicContext.channel_info_for_message?.media || [];
  const reply = dynamicContext.channel_metadata?.whatsapp?.reply || dynamicContext.flow_input?.reply || null;
  const choiceId = dynamicContext.flow_input?.choice_id || reply?.id;
  const messageId = dynamicContext.channel_info_for_message?.message_id || dynamicContext.message_id || null;
  if (media.length) return { kind: 'media', media, text: userMessage || '', message_id: messageId };
  if (choiceId) return { kind: 'choice', choice: { id: String(choiceId), title: reply?.title || userMessage || '' }, text: userMessage, message_id: messageId };
  if (userMessage && String(userMessage).trim()) return { kind: 'text', text: String(userMessage), message_id: messageId };
  return { kind: 'start', message_id: messageId };
}

/** Text form of a flow message (inbox, website/API responses). */
function messageToText(message) {
  switch (message.type) {
    case 'text':
      return message.text;
    case 'media':
      return [message.caption, message.url].filter(Boolean).join('\n');
    case 'buttons':
      return [message.header, message.body, ...(message.buttons || []).map(b => `• ${b.title}`), message.footer].filter(Boolean).join('\n');
    case 'list':
      return [
        message.header,
        message.body,
        ...(message.sections || []).flatMap(s => [s.title ? `*${s.title}*` : null, ...(s.rows || []).map(r => `• ${r.title}${r.description ? ` — ${r.description}` : ''}`)]),
        message.footer,
      ]
        .filter(Boolean)
        .join('\n');
    default:
      return '';
  }
}

/**
 * The participant's phone: only the WhatsApp sender verified by the channel webhook.
 * Web widget / API chat turns never get a participant — their dynamicContext and
 * user identifier are whatever the client sends, so they can't be trusted as a phone.
 */
function participantPhone(conversation, dynamicContext) {
  if (dynamicContext?.[VERIFIED_CHANNEL] !== 'whatsapp' || conversation.channel !== 'whatsapp') return null;
  const raw = conversation.channel_metadata?.whatsapp?.phone_number || conversation.user_identifier;
  try {
    return participantService.normalizePhone(raw);
  } catch {
    return null;
  }
}

// ─── the turn ───────────────────────────────────────────────────────────────

async function withConversationLock(conversationId, fn) {
  for (let i = 0; i < LOCK_RETRIES; i++) {
    const result = await lockService.withLock(`flow:${conversationId}`, LOCK_TTL_MS, async () => ({ value: await fn() }));
    if (result !== null) return result.value;
    await sleep(LOCK_RETRY_MS);
  }
  const error = new Error(`Flow turn for conversation ${conversationId} is busy`);
  error.retryAfterMs = 2000;
  throw error;
}

/**
 * Run one flow turn.
 * @param {Object} params
 * @param {Object} params.agent - Agent (api_key.provider populated for ai_turn)
 * @param {Object} params.conversation - Conversation document
 * @param {string} params.userMessage
 * @param {Object} params.dynamicContext
 * @param {'channel'|'inline'} [params.delivery]
 * @returns {Promise<Object>} agent-response-shaped result plus flow_messages
 */
async function handleChatTurn({ agent, conversation, userMessage, dynamicContext = {}, delivery = null }) {
  const channel = dynamicContext.channel || conversation.channel || 'website';
  const mode = delivery || (channel === 'website' ? 'inline' : 'channel');
  const input = classifyInput(userMessage, dynamicContext);
  const turnId = input.message_id || `t-${crypto.randomUUID()}`;

  return withConversationLock(conversation._id, async () => {
    let conv = await Conversation.findById(conversation._id);
    const state = plain(conv.flow_state) || {};

    // Already applied (job retry): finish pending effects and delivery, send nothing new
    if (input.message_id && (state.processed_message_ids || []).includes(input.message_id)) {
      await applyPendingEffects(agent, conv);
      if (mode === 'channel') await enqueueOutbox(conv._id);
      return { conversation_id: conv._id, response: '', flow_messages: [], duplicate: true, token_usage: emptyUsage(), tools_used: [] };
    }

    // Snapshot: a running conversation keeps the version it started on; a new or
    // finished run uses the version that is live now
    let definition = state.snapshot;
    let flowId = state.flow_id;
    let version = state.flow_version;
    const ended = !state.current_node || state.status === 'completed';
    if (!definition || ended) {
      try {
        const published = await loadPublished(agent);
        definition = published.definition;
        flowId = String(published.flow._id);
        version = published.version;
      } catch (error) {
        if (!definition) throw error; // nothing to run
      }
    }

    // Participant (WhatsApp and other channels with a phone number)
    let participant = null;
    const phone = participantPhone(conv, dynamicContext);
    if (phone) {
      ({ participant } = await participantService.getOrCreate(agent, phone, {
        inbound: true,
        userIdentifier: conv.user_identifier,
        profileName: conv.channel_metadata?.whatsapp?.profile_name,
        conversationId: conv._id,
      }));
      if (!conv.participant) conv.participant = participant._id;
    }

    // Resume across conversations (WhatsApp starts a new conversation after 24 h)
    let startState = state.current_node ? state : null;
    if (!startState && participant && (definition.session?.on_expiry || 'resume') === 'resume' && definition.session?.resume_across_conversations !== false) {
      startState = await previousRunState(conv, participant, flowId);
    }

    const loadConnector = connectorLoader(agent);
    const resolveMedia = mediaResolver(agent);
    const turnCache = { ...(state.turn_cache || {}) };
    const persistCache = async (key, value) => {
      turnCache[key] = value;
      await Conversation.updateOne({ _id: conv._id }, { $set: { [`flow_state.turn_cache.${key}`]: value } });
    };

    const effects = {
      callAction: async ({ nodeId, purpose, connector: ref, action, inputs, visit }) => {
        const key = cacheKey(turnId, nodeId, purpose, visit);
        if (turnCache[key]) return turnCache[key];
        const connector = await loadConnector(ref);
        let result;
        if (!connector) {
          result = { ok: false, branch: 'error', status: null, data: null, outputs: {}, error: { type: 'validation', message: `Connector ${ref} not found` } };
        } else {
          const res = await connectorService.executeAction(connector, action, inputs, {
            resolveMedia,
            headers: { 'Idempotency-Key': `crafter-${conv._id}-${key}`.slice(0, 255) },
          });
          // Keep what the flow needs; drop the request preview
          result = { ok: res.ok, branch: res.branch, status: res.status, data: res.data, outputs: res.outputs, latency_ms: res.latency_ms, error: res.error };
        }
        await persistCache(key, result);
        return result;
      },
      runAi: async ({ node, text, view, transcript, locale, visit, definition: def }) => {
        const key = cacheKey(turnId, node.id, 'ai', visit);
        if (turnCache[key]) return turnCache[key];
        const result = await runAiTurn({ agent, node, definition: def, text, view, transcript, locale, loadConnector });
        await persistCache(key, result);
        return result;
      },
    };

    // A run carried over from an earlier conversation keeps its own snapshot
    const runDefinition = startState && startState !== state && startState.snapshot ? startState.snapshot : definition;
    if (runDefinition !== definition) {
      flowId = startState.flow_id || flowId;
      version = startState.flow_version ?? version;
    }
    const engine = new FlowEngine({
      definition: runDefinition,
      state: startState ? { ...startState, snapshot: runDefinition } : null,
      participant: participant ? participantService.serialize(participant) : null,
      effects,
      now: new Date(),
      flowId,
      version,
    });
    const result = await engine.handle(input);

    // ── one write: user message, replies, state, outbox, pending effects ──
    // Targeted $set/$push (not a full save) so outbox items the sender is marking
    // as sent are never overwritten; outbox_seq guards against a concurrent writer.
    const newState = result.state;
    const now = new Date();
    const baseSeq = state.outbox_seq || 0;
    let seq = baseSeq;
    const encrypt = conv.gdpr?.encrypt_messages ? require('../../utils/encryption') : null;
    const content = text => (encrypt && text ? encrypt.encrypt(text) : text);

    const newMessages = [];
    if (input.kind !== 'start' || userMessage) {
      newMessages.push({
        role: 'user',
        content: content(userMessage || ''),
        timestamp: now,
        channel_info: dynamicContext.channel_info_for_message || { channel },
        metadata: { kind: 'flow_input', input_kind: input.kind, choice_id: input.choice?.id || null, node: state.current_node || null },
      });
    }
    const outgoing = [];
    const outboxItems = [];
    for (const message of result.messages) {
      seq += 1;
      const id = `flow:${conv._id}:${seq}`;
      outgoing.push({ id, message });
      outboxItems.push({
        id,
        seq,
        message,
        status: mode === 'inline' ? 'sent' : 'pending',
        attempts: 0,
        created_at: now,
        ...(mode === 'inline' ? { sent_at: now } : {}),
      });
      newMessages.push({
        role: 'assistant',
        content: content(messageToText(message)),
        timestamp: now,
        channel_info: { channel },
        metadata: { kind: 'flow', node: message.node || null, outbox_id: id, flow_message: message },
      });
    }

    const pendingEffects = {
      turn: turnId,
      participantPatch: result.participantPatch,
      consent: result.consent,
      marketing: result.marketing || null,
      marketing_asked: Boolean(result.marketingAsked),
      locale: result.locale,
      documents: result.documents,
      forwardedMedia: result.forwardedMedia,
      receivedMedia: result.receivedMedia,
      events: result.events,
      handoff: result.handoff,
      flow: { id: flowId, version },
      message_in: input.message_id || null,
      outgoing: outgoing.map(o => o.id),
      text_in: input.kind === 'text' ? String(userMessage || '').slice(0, 500) : null,
      input_kind: input.kind,
      channel,
    };
    const $set = {
      'flow_state.flow_id': newState.flow_id ?? flowId,
      'flow_state.flow_version': newState.flow_version ?? version,
      'flow_state.snapshot': newState.snapshot || runDefinition,
      'flow_state.status': newState.status,
      'flow_state.current_node': newState.current_node,
      'flow_state.awaiting': newState.awaiting,
      'flow_state.locale': newState.locale,
      'flow_state.variables': newState.variables || {},
      'flow_state.retries': newState.retries || 0,
      'flow_state.history': newState.history || [],
      'flow_state.started_at': newState.started_at,
      'flow_state.last_input_at': newState.last_input_at,
      'flow_state.completed_at': newState.completed_at || null,
      'flow_state.closed_notified_at': newState.closed_notified_at || null,
      'flow_state.ai_node_turns': newState.ai_node_turns || 0,
      'flow_state.consent': newState.consent || null,
      'flow_state.ai': newState.ai || { turns: 0, prompt_tokens: 0, completion_tokens: 0, cost: 0, transcript: [] },
      'flow_state.processed_message_ids': [...(state.processed_message_ids || []), ...(input.message_id ? [input.message_id] : [])].slice(-MAX_PROCESSED_IDS),
      'flow_state.turn_cache': {},
      'flow_state.pending_effects': pendingEffects,
      'flow_state.outbox_seq': seq,
      'metadata.last_activity': now,
      last_customer_message_at: now,
      updated_at: now,
    };
    if (participant) $set.participant = String(participant._id);
    const update = { $set };
    if (newMessages.length || outboxItems.length) {
      update.$push = {};
      if (newMessages.length) update.$push.messages = { $each: newMessages };
      if (outboxItems.length) update.$push['flow_state.outbox'] = { $each: outboxItems };
    }
    const seqFilter = baseSeq ? { 'flow_state.outbox_seq': baseSeq } : { 'flow_state.outbox_seq': { $in: [0, null] } };
    const written = await Conversation.updateOne({ _id: conv._id, ...seqFilter }, update);
    if (written.matchedCount === 0) {
      const error = new Error(`Conversation ${conv._id} changed during the flow turn; retrying`);
      error.retryAfterMs = 500;
      throw error;
    }
    conv = await Conversation.findById(conv._id);

    await applyPendingEffects(agent, conv);
    if (mode === 'channel' && outgoing.length) await enqueueOutbox(conv._id);
    await scheduleSessionExpiry(conv);
    const newStateView = conv.flow_state || {};

    const usage = aiUsageOf(result.events);
    return {
      conversation_id: conv._id,
      response: result.messages.map(messageToText).filter(Boolean).join('\n\n'),
      flow_messages: result.messages,
      flow: {
        flow_id: flowId,
        version,
        node: newStateView.current_node,
        awaiting: newStateView.awaiting,
        status: newStateView.status,
      },
      handoff_requested: Boolean(result.handoff),
      handoff_info: result.handoff ? { reason: result.handoff.reason, status: 'handoff_requested' } : undefined,
      token_usage: usage,
      tools_used: [],
      delivery: mode,
    };
  });
}

function emptyUsage() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 };
}

function aiUsageOf(events) {
  const usage = emptyUsage();
  for (const e of events || []) {
    if (e.type !== 'ai_turn') continue;
    usage.prompt_tokens += e.data.prompt_tokens || 0;
    usage.completion_tokens += e.data.completion_tokens || 0;
    usage.total_tokens += e.data.total_tokens || 0;
    usage.cost += e.data.cost || 0;
  }
  return usage;
}

async function previousRunState(conv, participant, flowId) {
  const previous = await Conversation.findOne({
    participant: participant._id,
    _id: { $ne: conv._id },
    'flow_state.flow_id': flowId,
    'flow_state.status': { $in: ['active', 'expired'] },
  })
    .sort({ created_at: -1 })
    .select('flow_state')
    .lean();
  if (!previous?.flow_state?.current_node) return null;
  const s = previous.flow_state;
  return {
    ...s,
    outbox: [],
    outbox_seq: 0,
    processed_message_ids: [],
    turn_cache: {},
    pending_effects: null,
    status: 'expired', // resumed (the engine sends resume_message if configured)
  };
}

// ─── side effects ───────────────────────────────────────────────────────────

/** Applies flow_state.pending_effects of a conversation, then clears them. Idempotent. */
async function applyPendingEffects(agent, conv) {
  const fx = conv.flow_state?.pending_effects;
  if (!fx) return;
  const base = {
    organization: agent.organization,
    project: agent.project,
    agent: agent._id,
    flow: fx.flow?.id || null,
    flow_version: fx.flow?.version ?? null,
    participant: conv.participant || null,
    conversation: conv._id,
  };
  const dedup = suffix => `${conv._id}:${fx.turn}:${suffix}`;

  if (conv.participant) {
    const participant = await Participant.findById(conv.participant);
    if (participant) {
      if (fx.participantPatch && Object.keys(fx.participantPatch).length) {
        await participantService.setVariables(participant, fx.participantPatch, 'flow', {
          agent: agent._id,
          conversation: conv._id,
          dedupKey: dedup('vars'),
        });
      }
      if (fx.consent) {
        await participantService.recordTermsConsent(participant, { terms_version: fx.consent.terms_version, source: fx.consent.source || 'flow' });
      }
      if (fx.marketing) {
        // Emits consent.marketing_changed when the value changes
        await participantService.setMarketingConsent(participant, fx.marketing.value, fx.marketing.source, {
          mode: fx.marketing.mode,
          version: fx.marketing.version,
          agent: agent._id,
          conversation: conv._id,
          flow: fx.flow?.id || null,
          flow_version: fx.flow?.version ?? null,
          dedupKey: dedup('marketing'),
        });
      }
      if (fx.marketing_asked) {
        await Participant.updateOne({ _id: participant._id }, { $set: { 'consent.marketing_asked_at': new Date() } });
      }
      if (fx.locale && participant.locale !== fx.locale) {
        await Participant.updateOne({ _id: participant._id }, { $set: { locale: fx.locale } });
      }
    }
  }

  // Documents: deterministic IDs, so re-applying never duplicates them
  for (const [i, doc] of (fx.documents || []).entries()) {
    if (!conv.participant) break;
    const _id = crypto.createHash('sha1').update(dedup(`doc:${i}`)).digest('hex');
    const media = doc.media_id ? await MediaAsset.findById(doc.media_id).select('type mime_type filename').lean() : null;
    await ParticipantDocument.updateOne(
      { _id },
      {
        $setOnInsert: {
          _id,
          organization: String(agent.organization),
          project: String(agent.project),
          agent: String(agent._id),
          participant: String(conv.participant),
          conversation: String(conv._id),
          flow: fx.flow?.id || null,
          flow_version: fx.flow?.version ?? null,
          node_id: doc.node_id,
          media: doc.media_id || null,
          media_type: media?.type || null,
          mime_type: media?.mime_type || null,
          filename: media?.filename || null,
          external_ref: doc.external_ref,
          status: ['validated', 'rejected', 'pending', 'failed', 'submitted'].includes(doc.status) ? doc.status : 'pending',
          data: doc.data || {},
          submitted_at: new Date(),
        },
      },
      { upsert: true }
    );
  }
  if ((fx.documents || []).length && conv.participant) await participantService.refreshDocumentCounts(String(conv.participant));

  // Media: retention on receipt, delete after forwarding
  const definition = conv.flow_state?.snapshot || {};
  const mediaCfg = definition.media || {};
  if (mediaCfg.retention_days && (fx.receivedMedia || []).length) {
    const at = new Date(Date.now() + mediaCfg.retention_days * 24 * 3600 * 1000);
    await MediaAsset.updateMany(
      { _id: { $in: fx.receivedMedia }, organization: String(agent.organization), delete_after: null },
      { $set: { delete_after: at, participant: conv.participant || null } }
    );
  }
  if ((fx.forwardedMedia || []).length) {
    const $set = { forwarded_at: new Date() };
    if (mediaCfg.delete_after_forward) {
      $set.delete_after = new Date(Date.now() + (mediaCfg.delete_after_forward_delay_minutes || 0) * 60 * 1000);
    }
    await MediaAsset.updateMany({ _id: { $in: fx.forwardedMedia }, organization: String(agent.organization) }, { $set });
    if (mediaCfg.delete_after_forward && !mediaCfg.delete_after_forward_delay_minutes) {
      // Delete right away (the sweeper retries anything that fails here)
      const mediaAssetService = require('../mediaAssetService');
      for (const id of fx.forwardedMedia) {
        await mediaAssetService.deleteAsset(String(id), 'deleted_after_forward').catch(err =>
          console.error(`[FlowRuntime] delete-after-forward of ${id} failed (sweeper will retry):`, err.message)
        );
      }
    }
  }

  // Events
  if (fx.message_in || fx.input_kind !== 'start') {
    await eventService.emit('message.in', {
      ...base,
      data: { channel: fx.channel, message_id: fx.message_in, kind: fx.input_kind, text: fx.text_in },
      dedupKey: dedup('message.in'),
    });
  }
  for (const [i, event] of (fx.events || []).entries()) {
    await eventService.emit(event.type, { ...base, data: event.data, dedupKey: dedup(`e${i}`) });
  }

  // Handoff to a human: the conversation goes to the team's queue
  const final = { $set: { 'flow_state.pending_effects': null } };
  if (fx.handoff && conv.status !== 'handoff_requested' && conv.status !== 'human_controlled') {
    Object.assign(final.$set, {
      status: 'handoff_requested',
      'handoff_info.requested_by': 'flow',
      'handoff_info.requested_at': new Date(),
      'handoff_info.reason': fx.handoff.reason,
      'handoff_info.urgency': 'medium',
    });
    final.$push = {
      messages: { role: 'system', content: `Flow handed the conversation to a human (${fx.handoff.reason})`, code: 'FLOW_HANDOFF', timestamp: new Date() },
    };
  }
  // Only clear the effects of this turn (a newer turn may have replaced them)
  await Conversation.updateOne({ _id: conv._id, 'flow_state.pending_effects.turn': fx.turn }, final);
}

// ─── outbox delivery ────────────────────────────────────────────────────────

async function enqueueOutbox(conversationId, reason = '') {
  const conv = await Conversation.findById(conversationId).select('flow_state.outbox_seq').lean();
  const seq = conv?.flow_state?.outbox_seq || 0;
  await jobQueue.enqueue(
    OUTBOX_QUEUE,
    { conversation_id: String(conversationId) },
    {
      dedupKey: `${conversationId}:${seq}${reason ? `:${reason}` : ''}`,
      partition: `outbox:${conversationId}`,
      maxAttempts: 10,
      context: { conversation_id: String(conversationId) },
    }
  );
}

function classifySendError(error) {
  const metaCode = error.response?.data?.error?.code;
  const status = error.response?.status;
  const rateLimited = [130429, 131056, 80007, 4, 613].includes(metaCode) || status === 429;
  if (rateLimited) return { retry: true, retryAfterMs: 15000, code: metaCode };
  if (error.permanent || error.code === 'META_LIMIT_EXCEEDED') return { retry: false, code: error.code };
  // Outside the 24 h window, unsupported content, invalid recipient…: retrying won't help
  if (status && status >= 400 && status < 500) return { retry: false, code: metaCode || status };
  return { retry: true, code: metaCode || status || error.code };
}

async function sendOneItem(conv, channelService, channel, recipient, item) {
  if (channelService.sendFlowMessage) {
    return channelService.sendFlowMessage(recipient, item.message, { callbackData: item.id });
  }
  // Channels without native flow messages get text (buttons as a list of options)
  const text = messageToText(item.message);
  return channelService.sendMessage(recipient, text);
}

/** Job handler: sends a conversation's pending outbox items in order. */
async function sendOutbox(payload) {
  const channelOrchestrator = require('../channelOrchestrator');
  const deliveryStatusService = require('../deliveryStatusService');
  const conv = await Conversation.findById(payload.conversation_id);
  if (!conv || !conv.flow_state?.outbox?.length) return undefined;

  await channelOrchestrator.initializeChannelsForAgent(conv.agent);
  const channel = conv.channel;
  const channelService = channelOrchestrator.getChannelService(conv.agent, channel);
  const recipient =
    channel === 'whatsapp'
      ? conv.channel_metadata?.whatsapp?.phone_number || conv.user_identifier
      : conv.channel_metadata?.[channel]?.sender_id || conv.channel_metadata?.[channel]?.chat_id || conv.user_identifier;
  if (!channelService) throw new Error(`Channel ${channel} is not configured for agent ${conv.agent}`);

  const items = [...conv.flow_state.outbox].filter(i => i.status === 'pending' || i.status === 'sending').sort((a, b) => a.seq - b.seq);
  const Agent = require('../../models/Agent');
  const agent = await Agent.findById(conv.agent).select('organization project').lean();

  for (const item of items) {
    if (item.status === 'sending') {
      const age = Date.now() - new Date(item.sending_at || 0).getTime();
      if (age < SENDING_RECONCILE_MS) return { defer: true, delayMs: SENDING_RECONCILE_MS - age + 1000 };
      // The send may have gone out before a crash: its status webhook would have confirmed it
      const MessageDelivery = require('../../models/MessageDelivery');
      const confirmed = await MessageDelivery.findOne({ callback_ref: item.id }).select('message_id').lean();
      if (confirmed) {
        await markItem(conv._id, item.id, { status: 'sent', sent_at: new Date(), message_id: confirmed.message_id });
        continue;
      }
    }

    const claimed = await Conversation.updateOne(
      { _id: conv._id, 'flow_state.outbox': { $elemMatch: { id: item.id, status: { $in: ['pending', 'sending'] } } } },
      { $set: { 'flow_state.outbox.$.status': 'sending', 'flow_state.outbox.$.sending_at': new Date() }, $inc: { 'flow_state.outbox.$.attempts': 1 } }
    );
    if (claimed.modifiedCount === 0) continue;

    let result;
    try {
      result = await sendOneItem(conv, channelService, channel, recipient, item);
    } catch (error) {
      const verdict = classifySendError(error);
      const detail = error.response?.data?.error?.message || error.message;
      if (verdict.retry) {
        await markItem(conv._id, item.id, { status: 'pending', error: String(detail).slice(0, 300) });
        const retryError = new Error(`Flow message ${item.id} send failed: ${detail}`);
        retryError.retryAfterMs = verdict.retryAfterMs;
        throw retryError;
      }
      console.error(`[FlowRuntime] Flow message ${item.id} failed permanently:`, detail);
      await markItem(conv._id, item.id, { status: 'failed', error: String(detail).slice(0, 300) });
      await Conversation.updateOne(
        { _id: conv._id },
        { $set: { 'messages.$[m].metadata.delivery_status': 'failed', 'messages.$[m].metadata.delivery_error': String(detail).slice(0, 300) } },
        { arrayFilters: [{ 'm.metadata.outbox_id': item.id }] }
      );
      continue;
    }

    const ids = (result?.results || [result]).map(r => r?.message_id).filter(Boolean).map(String);
    const messageId = ids[ids.length - 1] || null;
    await markItem(conv._id, item.id, { status: 'sent', sent_at: new Date(), message_id: messageId });
    await channelOrchestrator._recordOutboundMessageIds(channel, ids);
    await Conversation.updateOne(
      { _id: conv._id },
      { $set: { 'messages.$[m].channel_info.message_id': messageId, 'messages.$[m].metadata.delivery_status': 'sent' } },
      { arrayFilters: [{ 'm.metadata.outbox_id': item.id }] }
    );
    for (const id of ids) {
      await deliveryStatusService.recordSend({
        channel,
        messageId: id,
        agent: { _id: conv.agent, organization: agent?.organization, project: agent?.project },
        conversation: conv._id,
        participant: conv.participant,
        recipient,
        kind: 'flow',
        callbackRef: item.id,
      });
    }
    await eventService.emit('message.out', {
      organization: agent?.organization,
      project: agent?.project,
      agent: conv.agent,
      flow: conv.flow_state.flow_id,
      flow_version: conv.flow_state.flow_version,
      participant: conv.participant,
      conversation: conv._id,
      data: { channel, message_id: messageId, kind: 'flow', type: item.message.type, node: item.message.node || null },
      dedupKey: `message.out:${item.id}`,
    });
  }
  // Keep the outbox small: drop sent items except the last few
  const lastSeq = conv.flow_state.outbox_seq || 0;
  await Conversation.updateOne(
    { _id: conv._id },
    { $pull: { 'flow_state.outbox': { status: { $in: ['sent', 'failed'] }, seq: { $lt: lastSeq - OUTBOX_KEEP_SENT } } } }
  );
  return undefined;
}

async function markItem(conversationId, itemId, fields) {
  const $set = {};
  for (const [k, v] of Object.entries(fields)) $set[`flow_state.outbox.$.${k}`] = v;
  await Conversation.updateOne({ _id: conversationId, 'flow_state.outbox.id': itemId }, { $set });
}

/** Status webhook with biz_opaque_callback_data = outbox ID → the item was sent. */
async function confirmOutboxItem(itemId, messageId) {
  const match = /^flow:(.+):(\d+)$/.exec(itemId);
  if (!match) return;
  await Conversation.updateOne(
    { _id: match[1], 'flow_state.outbox': { $elemMatch: { id: itemId, status: 'sending' } } },
    { $set: { 'flow_state.outbox.$.status': 'sent', 'flow_state.outbox.$.sent_at': new Date(), 'flow_state.outbox.$.message_id': messageId } }
  );
}

/** Re-queues outboxes left pending (e.g. the process died between save and enqueue). */
async function sweepOutboxes() {
  return lockService.withLock('flow_outbox_sweep', SWEEP_INTERVAL_MS, async () => {
    const stale = await Conversation.find({
      'flow_state.outbox.status': { $in: ['pending', 'sending'] },
      updated_at: { $lt: new Date(Date.now() - 30000) },
    })
      .select('_id')
      .limit(200)
      .lean();
    const bucket = Math.floor(Date.now() / SWEEP_INTERVAL_MS);
    for (const c of stale) await enqueueOutbox(c._id, `sweep${bucket}`).catch(() => {});
    // Turns whose side effects weren't applied
    const pending = await Conversation.find({ 'flow_state.pending_effects.turn': { $exists: true }, updated_at: { $lt: new Date(Date.now() - 30000) } })
      .select('_id agent')
      .limit(100);
    const Agent = require('../../models/Agent');
    for (const c of pending) {
      const agent = await Agent.findById(c.agent);
      const conv = await Conversation.findById(c._id);
      if (agent && conv) await applyPendingEffects(agent, conv).catch(err => console.error('[FlowRuntime] pending effects:', err.message));
    }
    return stale.length;
  });
}

// ─── session expiry ─────────────────────────────────────────────────────────

async function scheduleSessionExpiry(conv) {
  const minutes = conv.flow_state?.snapshot?.session?.expiry_minutes;
  if (!minutes || !['active'].includes(conv.flow_state.status)) return;
  const partition = `flowsession:${conv._id}`;
  await JobQueue.updateMany(
    { queue: SESSION_QUEUE, partition, state: 'pending' },
    { $set: { state: 'done', completed_at: new Date(), last_error: 'superseded' } }
  );
  const lastInput = new Date(conv.flow_state.last_input_at || Date.now());
  await jobQueue.enqueue(
    SESSION_QUEUE,
    { conversation_id: String(conv._id), last_input_at: lastInput.toISOString() },
    { runAt: new Date(lastInput.getTime() + minutes * 60 * 1000), partition, maxAttempts: 3 }
  );
}

async function expireSession(payload) {
  return withConversationLock(payload.conversation_id, async () => {
    const conv = await Conversation.findById(payload.conversation_id);
    const state = conv?.flow_state;
    if (!state || state.status !== 'active') return;
    if (new Date(state.last_input_at).getTime() > new Date(payload.last_input_at).getTime() + 1000) return; // newer input
    const Agent = require('../../models/Agent');
    const agent = await Agent.findById(conv.agent).select('organization project').lean();

    const update = { $set: { 'flow_state.status': 'expired' } };
    const message = state.snapshot?.session?.expired_message;
    let enqueue = false;
    if (message) {
      const { renderText } = require('./renderer');
      const text = renderText(message, plain(state.variables) || {}, state.locale, state.snapshot?.default_locale);
      if (text) {
        const seq = (state.outbox_seq || 0) + 1;
        const id = `flow:${conv._id}:${seq}`;
        update.$set['flow_state.outbox_seq'] = seq;
        update.$push = {
          'flow_state.outbox': { id, seq, message: { type: 'text', text, node: null }, status: 'pending', attempts: 0, created_at: new Date() },
          messages: { role: 'assistant', content: text, timestamp: new Date(), channel_info: { channel: conv.channel }, metadata: { kind: 'flow', outbox_id: id, reason: 'session_expired' } },
        };
        enqueue = conv.channel !== 'website';
      }
    }
    await Conversation.updateOne({ _id: conv._id, 'flow_state.outbox_seq': state.outbox_seq || 0 }, update);
    await eventService.emit('flow.expired', {
      organization: agent?.organization,
      project: agent?.project,
      agent: conv.agent,
      flow: state.flow_id,
      flow_version: state.flow_version,
      participant: conv.participant,
      conversation: conv._id,
      data: { node: state.current_node },
      dedupKey: `flow.expired:${conv._id}:${payload.last_input_at}`,
    });
    if (enqueue) await enqueueOutbox(conv._id);
  });
}

// ─── workers ────────────────────────────────────────────────────────────────

let sweepTimer = null;
function startWorkers() {
  jobQueue.runWorker(OUTBOX_QUEUE, sendOutbox, {
    concurrency: parseInt(process.env.FLOW_OUTBOX_CONCURRENCY, 10) || 8,
    partitioned: true,
    pollIntervalMs: 500,
  });
  jobQueue.runWorker(SESSION_QUEUE, expireSession, { concurrency: 2 });
  if (!sweepTimer) {
    sweepTimer = setInterval(() => sweepOutboxes().catch(err => console.error('[FlowRuntime] sweep failed:', err.message)), SWEEP_INTERVAL_MS);
    sweepTimer.unref?.();
  }
}

module.exports = {
  OUTBOX_QUEUE,
  SESSION_QUEUE,
  handleChatTurn,
  classifyInput,
  messageToText,
  loadPublished,
  applyPendingEffects,
  sendOutbox,
  confirmOutboxItem,
  sweepOutboxes,
  expireSession,
  startWorkers,
  classifySendError,
};
