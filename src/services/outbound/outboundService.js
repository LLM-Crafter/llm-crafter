'use strict';

/**
 * Outbound engine — template messages to participants.
 *
 * Three sources share one pipeline:
 *   broadcast  an OutboundSend run expands its audience into recipients
 *   trigger    a connector trigger matched a flow's notification rule
 *   api        a single "send template to this phone" call
 *
 * queueTemplateMessage() creates one OutboundRecipient (unique dedup key, so a
 * retried job or a repeated trigger never creates a second message) and one
 * `outbound_message` job. The job sends at most once:
 *   - opted-out participants are skipped (checked again right before sending),
 *   - MARKETING templates need marketing consent,
 *   - quiet hours defer the message to the next allowed time,
 *   - throughput (per number, cluster-wide) and the Meta messaging tier are respected,
 *   - Meta rate-limit errors are retried with backoff; permanent errors fail the recipient,
 *   - a send interrupted by a crash is reconciled through its status webhook
 *     (biz_opaque_callback_data = "out:<recipient id>") before any retry.
 */

const crypto = require('crypto');
const Agent = require('../../models/Agent');
const ChannelConfig = require('../../models/ChannelConfig');
const OutboundSend = require('../../models/OutboundSend');
const OutboundRecipient = require('../../models/OutboundRecipient');
const MessageDelivery = require('../../models/MessageDelivery');
const Participant = require('../../models/Participant');
const Conversation = require('../../models/Conversation');
const jobQueue = require('../jobQueueService');
const eventService = require('../eventService');
const participantService = require('../participantService');
const templateService = require('../templateService');
const connectorService = require('../connectors/connectorService');
const jsonPath = require('../../utils/jsonPath');
const valueTemplate = require('../../utils/valueTemplate');
const audience = require('./audience');
const schedule = require('./schedule');
const rateLimiter = require('./rateLimiter');

const MESSAGE_QUEUE = 'outbound_message';
const RUN_QUEUE = 'outbound_run';
const SENDING_RECONCILE_MS = 60000;
const RUN_PROGRESS_EVERY = 100;

class OutboundError extends Error {
  constructor(message, status = 400, code = 'OUTBOUND_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function recipientView(participant, jit = {}) {
  const p = participantService.serialize(participant) || {};
  return {
    participant: p,
    variables: p.variables || {},
    consent: p.consent || {},
    jit,
    phone: p.phone,
    name: p.profile_name,
    locale: p.locale,
  };
}

function classifyMetaError(error) {
  const code = error.response?.data?.error?.code;
  const status = error.response?.status;
  if ([130429, 80007, 4, 613].includes(code) || status === 429) return { retry: true, retryAfterMs: 30000, code };
  if (code === 131056) return { retry: true, retryAfterMs: 5 * 60000, code }; // pair rate limit
  if (code === 131048) return { retry: true, retryAfterMs: 30 * 60000, code }; // spam rate limit
  if (code === 131000 || code === 131016 || (status && status >= 500)) return { retry: true, retryAfterMs: 20000, code };
  if (status && status >= 400) return { retry: false, code };
  return { retry: true, retryAfterMs: 15000, code: error.code };
}

// ─── queueing one message ───────────────────────────────────────────────────

/**
 * @param {Object} p
 * @param {Object} p.agent
 * @param {Object} [p.participant] - or `phone`
 * @param {string} [p.phone]
 * @param {Object|Template} p.templateRef - Template doc, or { template_id } / { name, language }
 * @param {Object} [p.variablesSpec] - { header, body, buttons }
 * @param {Object} [p.view] - extra values for the templates
 * @param {'broadcast'|'trigger'|'api'} p.source
 * @param {string} p.dedupKey
 * @param {Object} [p.send] - OutboundSend
 * @param {string} [p.runId]
 * @param {Date}   [p.scheduledFor]
 * @returns {Promise<Object>} OutboundRecipient
 */
async function queueTemplateMessage(p) {
  const { agent, source, dedupKey } = p;
  if (!dedupKey) throw new Error('queueTemplateMessage needs a dedupKey');
  const existing = await OutboundRecipient.findOne({ dedup_key: dedupKey });
  if (existing) return existing;

  const template = p.templateRef?.components ? p.templateRef : await templateService.resolveTemplate(agent, p.templateRef);
  if (!template) throw new OutboundError('Template not found', 404, 'TEMPLATE_NOT_FOUND');

  let participant = p.participant;
  if (!participant) {
    ({ participant } = await participantService.getOrCreate(agent, p.phone, {}));
  }
  const view = { ...recipientView(participant, p.jit || {}), ...(p.view || {}) };
  const base = {
    dedup_key: dedupKey,
    organization: String(agent.organization),
    project: String(agent.project),
    agent: String(agent._id),
    source,
    send: p.send ? String(p.send._id) : null,
    run_id: p.runId || null,
    participant: String(participant._id),
    phone: participant.phone,
    template: { template_id: String(template._id), name: template.name, language: template.language, category: template.category },
    scheduled_for: p.scheduledFor || null,
  };

  let skip = null;
  if (template.status !== 'APPROVED') skip = `template_${String(template.status).toLowerCase()}`;
  else if (participant.opt_out?.status) skip = 'opted_out';
  else if (template.category === 'MARKETING' && !participant.consent?.marketing) skip = 'no_marketing_consent';

  let built = { components: [], values: {} };
  if (!skip) {
    try {
      built = templateService.buildComponents(template, p.variablesSpec || {}, view);
    } catch (error) {
      skip = 'missing_variables';
      base.error = { message: error.message };
    }
  }

  let recipient;
  try {
    recipient = await OutboundRecipient.create({
      ...base,
      components: built.components,
      variables: built.values,
      status: skip ? 'skipped' : 'queued',
      skip_reason: skip,
    });
  } catch (error) {
    if (error.code === 11000) return OutboundRecipient.findOne({ dedup_key: dedupKey });
    throw error;
  }

  if (skip) {
    if (p.send) await OutboundSend.updateOne({ _id: p.send._id }, { $inc: { 'stats.skipped': 1 } });
    await eventService.emitSafe('outbound.skipped', {
      organization: agent.organization,
      project: agent.project,
      agent: agent._id,
      participant: participant._id,
      outbound_send: p.send?._id || null,
      data: { recipient_id: recipient._id, reason: skip, source, template: base.template },
      dedupKey: `outbound.skipped:${recipient._id}`,
    });
    return recipient;
  }

  if (p.send) await OutboundSend.updateOne({ _id: p.send._id }, { $inc: { 'stats.queued': 1 } });
  await jobQueue.enqueue(
    MESSAGE_QUEUE,
    { recipient_id: String(recipient._id) },
    {
      dedupKey: String(recipient._id),
      runAt: p.scheduledFor || null,
      maxAttempts: 8,
      context: { agent_id: String(agent._id), source },
    }
  );
  return recipient;
}

// ─── sending one message ────────────────────────────────────────────────────

async function markRecipient(id, fields) {
  await OutboundRecipient.updateOne({ _id: id }, { $set: fields });
}

async function finishRecipient(recipient) {
  if (recipient.send && recipient.run_id) await maybeCompleteRun(recipient.send, recipient.run_id);
}

/** Job handler for `outbound_message`. */
async function processOutboundMessage(payload, job = null) {
  const recipient = await OutboundRecipient.findById(payload.recipient_id);
  if (!recipient || !['queued', 'sending'].includes(recipient.status)) return undefined;

  const send = recipient.send ? await OutboundSend.findById(recipient.send) : null;
  if (send) {
    if (send.status === 'cancelled') {
      await markRecipient(recipient._id, { status: 'cancelled' });
      await finishRecipient(recipient);
      return undefined;
    }
    if (send.status === 'paused') return { defer: true, delayMs: 60000 };
    if (send.quiet_hours?.enabled && !schedule.inWindow(send.quiet_hours)) {
      return { defer: true, runAt: schedule.nextAllowed(send.quiet_hours) };
    }
  }

  // Interrupted send: confirmed by its status webhook, or sent again after the grace period
  if (recipient.status === 'sending') {
    const age = Date.now() - new Date(recipient.sending_started_at || 0).getTime();
    if (age < SENDING_RECONCILE_MS) return { defer: true, delayMs: SENDING_RECONCILE_MS - age + 1000 };
    const delivered = await MessageDelivery.findOne({ callback_ref: `out:${recipient._id}` }).select('message_id').lean();
    if (delivered) {
      await markRecipient(recipient._id, { status: 'sent', message_id: delivered.message_id, sent_at: new Date() });
      await finishRecipient(recipient);
      return undefined;
    }
  }

  // Opt-out (and consent) may have changed since the message was queued
  const participant = recipient.participant ? await Participant.findById(recipient.participant) : null;
  const skip = !participant
    ? 'participant_deleted'
    : participant.opt_out?.status
      ? 'opted_out'
      : recipient.template?.category === 'MARKETING' && !participant.consent?.marketing
        ? 'no_marketing_consent'
        : null;
  if (skip) {
    await markRecipient(recipient._id, { status: 'skipped', skip_reason: skip });
    if (recipient.send) await OutboundSend.updateOne({ _id: recipient.send }, { $inc: { 'stats.skipped': 1 } });
    await eventService.emitSafe('outbound.skipped', {
      organization: recipient.organization,
      project: recipient.project,
      agent: recipient.agent,
      participant: participant ? participant._id : null,
      outbound_send: recipient.send,
      data: { recipient_id: recipient._id, reason: skip, source: recipient.source, template: recipient.template, stage: 'send' },
      dedupKey: `outbound.skipped:${recipient._id}`,
    });
    await finishRecipient(recipient);
    return undefined;
  }

  const agent = await Agent.findById(recipient.agent).select('organization project name type flow_config').lean();
  const channelOrchestrator = require('../channelOrchestrator');
  await channelOrchestrator.initializeChannelsForAgent(recipient.agent);
  const service = channelOrchestrator.getChannelService(recipient.agent, 'whatsapp');
  if (!service || service.whatsappConfig?.provider !== 'meta') {
    await markRecipient(recipient._id, { status: 'failed', failed_at: new Date(), error: { message: 'WhatsApp (Meta) is not configured for this agent' } });
    await finishRecipient(recipient);
    return undefined;
  }

  // Throughput per number (cluster-wide) and the Meta messaging tier
  const numberKey = `wa:${service.whatsappConfig.credentials.phone_number_id}`;
  const wait = await rateLimiter.acquire(numberKey, rateLimiter.perSecondLimit(send));
  if (wait > 0) return { defer: true, delayMs: wait };
  const config = await ChannelConfig.findOne({ agent: recipient.agent }).lean();
  const tier = await rateLimiter.messagingTier(config, service);
  if (tier.limit !== Infinity) {
    // Meta's tier counts unique recipients of business-initiated messages per rolling 24 h
    const recipientsLastDay = (
      await OutboundRecipient.distinct('phone', {
        agent: recipient.agent,
        sent_at: { $gte: new Date(Date.now() - 24 * 3600 * 1000) },
        status: { $in: ['sent', 'delivered', 'read'] },
      })
    ).filter(phone => phone !== recipient.phone);
    if (recipientsLastDay.length >= tier.limit) return { defer: true, delayMs: 30 * 60000 };
  }

  const claimed = await OutboundRecipient.updateOne(
    { _id: recipient._id, status: { $in: ['queued', 'sending'] } },
    { $set: { status: 'sending', sending_started_at: new Date() }, $inc: { attempts: 1 } }
  );
  if (claimed.modifiedCount === 0) return undefined;

  const to = recipient.phone.replace(/^\+/, '');
  let result;
  try {
    result = await service.sendTemplateViaMetaAPI(to, recipient.template.name, recipient.template.language, recipient.components || [], {
      callbackData: `out:${recipient._id}`,
    });
  } catch (error) {
    const verdict = classifyMetaError(error);
    const metaErr = error.response?.data?.error;
    const errInfo = { code: metaErr?.code || verdict.code, title: metaErr?.type, message: metaErr?.message || error.message, details: metaErr?.error_data?.details };
    // The job's last attempt: stop retrying and fail the recipient (so the run can complete)
    const lastAttempt = job && job.attempts >= job.max_attempts;
    if (verdict.retry && !lastAttempt) {
      await markRecipient(recipient._id, { status: 'queued', error: errInfo });
      const retry = new Error(`Template send to ${recipient._id} failed: ${errInfo.message}`);
      retry.retryAfterMs = verdict.retryAfterMs;
      throw retry;
    }
    await markRecipient(recipient._id, { status: 'failed', failed_at: new Date(), error: errInfo });
    if (recipient.send) await OutboundSend.updateOne({ _id: recipient.send }, { $inc: { 'stats.failed': 1 } });
    await eventService.emit('outbound.failed', {
      organization: recipient.organization,
      project: recipient.project,
      agent: recipient.agent,
      participant: recipient.participant,
      outbound_send: recipient.send,
      data: { recipient_id: recipient._id, template: recipient.template, error: errInfo, stage: 'send' },
      dedupKey: `outbound.failed.send:${recipient._id}`,
    });
    await finishRecipient(recipient);
    return undefined;
  }

  const messageId = result?.message_id ? String(result.message_id) : null;
  await markRecipient(recipient._id, { status: 'sent', message_id: messageId, sent_at: new Date(), error: null });
  await channelOrchestrator._recordOutboundMessageIds('whatsapp', messageId ? [messageId] : []);

  // On the participant's conversation (created if there is none)
  let conversationId = null;
  try {
    const conversation = await channelOrchestrator.getOrCreateConversation(
      String(recipient.agent),
      to,
      'whatsapp',
      { whatsapp: { phone_number: to, wa_id: to, profile_name: participant.profile_name || undefined } },
      service
    );
    conversationId = conversation._id;
    const template = await templateService.resolveTemplate({ _id: recipient.agent }, { template_id: recipient.template.template_id });
    let body = template ? templateService.renderedBody(template, recipient.variables || {}) : `Template ${recipient.template.name} sent`;
    if (conversation.gdpr?.encrypt_messages) body = require('../../utils/encryption').encrypt(body);
    await Conversation.updateOne(
      { _id: conversation._id },
      {
        $set: { participant: String(participant._id) },
        $push: {
          messages: {
            role: 'system',
            content: body,
            code: 'TEMPLATE_SENT',
            timestamp: new Date(),
            channel_info: { channel: 'whatsapp', message_id: messageId || undefined },
            metadata: { kind: 'template', template: recipient.template, outbound_recipient: recipient._id, source: recipient.source },
          },
        },
      }
    );
    await markRecipient(recipient._id, { conversation: String(conversation._id) });
  } catch (error) {
    console.error('[Outbound] Could not record the template on the conversation (non-fatal):', error.message);
  }

  await require('../deliveryStatusService').recordSend({
    channel: 'whatsapp',
    messageId,
    agent: { _id: recipient.agent, organization: agent?.organization, project: agent?.project },
    conversation: conversationId,
    participant: recipient.participant,
    recipient: to,
    kind: 'template',
    template: { name: recipient.template.name, language: recipient.template.language, category: recipient.template.category },
    callbackRef: `out:${recipient._id}`,
    outboundSend: recipient.send,
    outboundRecipient: String(recipient._id),
  });
  await eventService.emit('message.out', {
    organization: recipient.organization,
    project: recipient.project,
    agent: recipient.agent,
    participant: recipient.participant,
    conversation: conversationId,
    outbound_send: recipient.send,
    data: { channel: 'whatsapp', message_id: messageId, kind: 'template', template: recipient.template, source: recipient.source },
    dedupKey: `message.out:out:${recipient._id}`,
  });
  await finishRecipient(recipient);
  return undefined;
}

// ─── broadcasts ─────────────────────────────────────────────────────────────

function effectiveRate(send) {
  const rates = [rateLimiter.MAX_MPS];
  if (send.throttle?.per_second) rates.push(send.throttle.per_second);
  if (send.throttle?.per_minute) rates.push(send.throttle.per_minute / 60);
  return Math.max(Math.min(...rates), 0.01);
}

function firstRunAt(send, now = new Date()) {
  const s = send.schedule || {};
  if (s.type === 'at') return s.at ? new Date(s.at) : now;
  if (s.type === 'recurring') return schedule.nextOccurrence(s.recurrence, s.timezone || 'UTC', new Date(now.getTime() - 1000));
  return now;
}

async function validateSendConfig(agent, body) {
  const problems = [];
  const template = await templateService.resolveTemplate(agent, body.template || {});
  if (!template) problems.push('template not found for this agent');
  else if (template.status !== 'APPROVED') problems.push(`template status is ${template.status} (must be APPROVED to send)`);
  const s = body.schedule || {};
  if (s.type && !['now', 'at', 'recurring'].includes(s.type)) problems.push('schedule.type must be now, at or recurring');
  if (s.type === 'at' && (!s.at || isNaN(new Date(s.at)))) problems.push('schedule.at must be a date');
  if (s.type === 'recurring' && !['daily', 'weekly', 'monthly'].includes(s.recurrence?.frequency)) problems.push('schedule.recurrence.frequency must be daily, weekly or monthly');
  for (const tz of [s.timezone, body.quiet_hours?.timezone].filter(Boolean)) if (!schedule.validTimeZone(tz)) problems.push(`unknown time zone ${tz}`);
  try {
    if (body.quiet_hours?.enabled) {
      schedule.parseHm(body.quiet_hours.start, '09:00');
      schedule.parseHm(body.quiet_hours.end, '21:00');
    }
    audience.buildQuery(agent, body.audience || {}, { category: template?.category });
  } catch (error) {
    problems.push(error.message);
  }
  if (body.jit?.connector_id) {
    const Connector = require('../../models/Connector');
    const connector = await Connector.findOne({ _id: body.jit.connector_id, organization: agent.organization, project: agent.project });
    if (!connector) problems.push('jit.connector_id not found');
    else if (!connectorService.findAction(connector, body.jit.action)) problems.push(`connector has no action ${body.jit.action}`);
  }
  return { problems, template };
}

/** Schedules the next run of a send (status → scheduled). */
async function scheduleSend(send) {
  const runAt = firstRunAt(send);
  if (!runAt) throw new OutboundError('Could not compute the next run time', 400, 'INVALID_SCHEDULE');
  await OutboundSend.updateOne({ _id: send._id }, { $set: { status: 'scheduled', next_run_at: runAt, last_error: null } });
  await eventService.emitSafe('outbound_send.status_changed', {
    organization: send.organization,
    project: send.project,
    agent: send.agent,
    outbound_send: send._id,
    data: { status: 'scheduled', previous: send.status, next_run_at: runAt },
  });
  await jobQueue.enqueue(
    RUN_QUEUE,
    { send_id: String(send._id), scheduled_for: runAt.toISOString() },
    { dedupKey: `${send._id}:${runAt.toISOString()}`, runAt, maxAttempts: 5 }
  );
  return OutboundSend.findById(send._id);
}

async function fetchJit(send, connector, batch) {
  const jit = send.jit;
  const results = new Map();
  if (jit.mode === 'bulk') {
    const inputs = { ...valueTemplate.render(jit.inputs || {}, {}), [jit.bulk_input || 'phones']: batch.map(p => p.phone) };
    const res = await connectorService.executeAction(connector, jit.action, inputs);
    if (res.ok) {
      const rows = jsonPath.query(res.data, jit.bulk_results_path || '$.results') || [];
      for (const row of Array.isArray(rows) ? rows : []) {
        try {
          results.set(participantService.normalizePhone(row?.[jit.bulk_phone_field || 'phone']), row);
        } catch {
          // ignore rows without a valid phone
        }
      }
    }
    return { results, failed: !res.ok };
  }
  for (const participant of batch) {
    const res = await connectorService.executeAction(connector, jit.action, valueTemplate.render(jit.inputs || {}, recipientView(participant)));
    if (res.ok) results.set(participant.phone, Object.keys(res.outputs || {}).length ? res.outputs : res.data);
  }
  return { results, failed: false };
}

/** Job handler for `outbound_run`: expands the audience into recipients. */
async function processRun(payload) {
  const send = await OutboundSend.findById(payload.send_id);
  if (!send) return undefined;
  if (send.status === 'cancelled' || send.status === 'draft') return undefined;
  // Only the run the send is scheduled for: a reschedule leaves the earlier job behind,
  // which must not run the send a second time
  if (!send.next_run_at || new Date(send.next_run_at).toISOString() !== new Date(payload.scheduled_for).toISOString()) {
    return undefined;
  }
  if (send.status === 'paused') return { defer: true, delayMs: 60000 };
  if (send.schedule?.end_at && new Date(payload.scheduled_for) > new Date(send.schedule.end_at)) {
    await OutboundSend.updateOne({ _id: send._id }, { $set: { status: 'completed', next_run_at: null } });
    return undefined;
  }
  const agent = await Agent.findById(send.agent);
  const template = await templateService.resolveTemplate(agent, send.template);
  if (!template || template.status !== 'APPROVED') {
    const reason = `Template is not approved (${template?.status || 'missing'})`;
    await OutboundSend.updateOne({ _id: send._id }, { $set: { status: 'failed', last_error: reason } });
    await eventService.emitSafe('outbound_send.status_changed', {
      organization: send.organization,
      project: send.project,
      agent: send.agent,
      outbound_send: send._id,
      data: { status: 'failed', previous: send.status, reason },
      dedupKey: `send.failed:${send._id}:${payload.scheduled_for}`,
    });
    return undefined;
  }

  // Deterministic run ID: a retried job continues the same run
  const runId = crypto.createHash('sha1').update(`${send._id}:${payload.scheduled_for}`).digest('hex').slice(0, 16);
  const startedAt = new Date();
  const runEntry = (send.runs || []).find(r => r.run_id === runId);
  await OutboundSend.updateOne(
    { _id: send._id },
    {
      $set: { status: 'running', current_run: runId, last_run_at: startedAt },
      ...(runEntry ? {} : { $push: { runs: { run_id: runId, started_at: startedAt, status: 'running', targeted: 0 } } }),
    }
  );

  let connector = null;
  if (send.jit?.connector_id) {
    const Connector = require('../../models/Connector');
    connector = await Connector.findOne({ _id: send.jit.connector_id, organization: agent.organization, project: agent.project });
  }

  const rate = effectiveRate(send);
  const base = Math.max(Date.now(), new Date(payload.scheduled_for).getTime());
  const cur = audience.cursor(agent, send.audience || {}, { category: template.category });
  let index = await OutboundRecipient.countDocuments({ send: send._id, run_id: runId });
  let targeted = 0;
  let batch = [];

  const flush = async () => {
    if (!batch.length) return;
    let jitResults = new Map();
    let jitFailed = false;
    if (connector) ({ results: jitResults, failed: jitFailed } = await fetchJit(send, connector, batch));
    for (const participant of batch) {
      const dedupKey = `bc:${send._id}:${runId}:${participant._id}`;
      const jit = jitResults.get(participant.phone);
      if (connector && !jit && (send.jit.on_error || 'skip') === 'skip') {
        await OutboundRecipient.create({
          dedup_key: dedupKey,
          organization: String(agent.organization),
          project: String(agent.project),
          agent: String(agent._id),
          source: 'broadcast',
          send: String(send._id),
          run_id: runId,
          participant: String(participant._id),
          phone: participant.phone,
          template: { template_id: String(template._id), name: template.name, language: template.language, category: template.category },
          status: 'skipped',
          skip_reason: jitFailed ? 'jit_failed' : 'jit_no_data',
        }).catch(e => { if (e.code !== 11000) throw e; });
        continue;
      }
      let at = new Date(base + Math.floor((index * 1000) / rate));
      if (send.quiet_hours?.enabled) at = schedule.nextAllowed(send.quiet_hours, at);
      await queueTemplateMessage({
        agent,
        participant,
        templateRef: template,
        variablesSpec: send.variables || {},
        jit: jit || {},
        source: 'broadcast',
        dedupKey,
        send,
        runId,
        scheduledFor: at,
      });
      index++;
    }
    targeted += batch.length;
    batch = [];
    await OutboundSend.updateOne({ _id: send._id, 'runs.run_id': runId }, { $set: { 'runs.$.targeted': targeted } });
  };

  let seen = 0;
  for await (const participant of cur) {
    batch.push(participant);
    if (batch.length >= (connector ? send.jit.batch_size || 100 : RUN_PROGRESS_EVERY)) await flush();
    if (++seen % 1000 === 0) {
      const fresh = await OutboundSend.findById(send._id).select('status').lean();
      if (fresh?.status === 'cancelled') break;
    }
  }
  await flush();
  await OutboundSend.updateOne({ _id: send._id }, { $set: { 'stats.targeted': (send.stats?.targeted || 0) + targeted } });
  await eventService.emitSafe('outbound_send.status_changed', {
    organization: send.organization,
    project: send.project,
    agent: send.agent,
    outbound_send: send._id,
    data: { status: 'running', run_id: runId, targeted },
    dedupKey: `send.run:${send._id}:${runId}`,
  });

  // Recurring: schedule the next run now (its job is deduplicated by time)
  if (send.schedule?.type === 'recurring') {
    const next = schedule.nextOccurrence(send.schedule.recurrence, send.schedule.timezone || 'UTC', new Date(payload.scheduled_for));
    if (next && (!send.schedule.end_at || next <= new Date(send.schedule.end_at))) {
      await OutboundSend.updateOne({ _id: send._id }, { $set: { next_run_at: next } });
      await jobQueue.enqueue(RUN_QUEUE, { send_id: String(send._id), scheduled_for: next.toISOString() }, { dedupKey: `${send._id}:${next.toISOString()}`, runAt: next, maxAttempts: 5 });
    } else {
      await OutboundSend.updateOne({ _id: send._id }, { $set: { next_run_at: null } });
    }
  }
  await maybeCompleteRun(String(send._id), runId);
  return undefined;
}

/** Marks a run (and a one-off send) completed once no recipient is pending. */
async function maybeCompleteRun(sendId, runId) {
  const pending = await OutboundRecipient.exists({ send: sendId, run_id: runId, status: { $in: ['queued', 'sending'] } });
  if (pending) return false;
  const send = await OutboundSend.findById(sendId);
  if (!send || send.current_run !== runId || !['running'].includes(send.status)) return false;
  const recurring = send.schedule?.type === 'recurring' && send.next_run_at;
  const status = recurring ? 'scheduled' : 'completed';
  const updated = await OutboundSend.updateOne(
    { _id: sendId, status: 'running', current_run: runId },
    { $set: { status, 'runs.$[r].status': 'completed', 'runs.$[r].completed_at': new Date() } },
    { arrayFilters: [{ 'r.run_id': runId }] }
  );
  if (updated.modifiedCount) {
    await eventService.emitSafe('outbound_send.status_changed', {
      organization: send.organization,
      project: send.project,
      agent: send.agent,
      outbound_send: send._id,
      data: { status, run_id: runId },
      dedupKey: `send.done:${sendId}:${runId}`,
    });
  }
  return true;
}

async function setStatus(send, status) {
  const allowed = {
    paused: ['scheduled', 'running'],
    resume: ['paused'],
    cancelled: ['draft', 'scheduled', 'running', 'paused'],
  };
  const key = status === 'resume' ? 'resume' : status;
  if (!allowed[key].includes(send.status)) {
    throw new OutboundError(`Can't ${status === 'resume' ? 'resume' : status === 'paused' ? 'pause' : 'cancel'} a send that is ${send.status}`, 409, 'INVALID_STATE');
  }
  let next = status;
  if (status === 'resume') next = send.current_run && (await OutboundRecipient.exists({ send: send._id, run_id: send.current_run, status: { $in: ['queued', 'sending'] } })) ? 'running' : 'scheduled';
  await OutboundSend.updateOne({ _id: send._id }, { $set: { status: next } });
  if (status === 'cancelled') {
    const res = await OutboundRecipient.updateMany({ send: send._id, status: 'queued' }, { $set: { status: 'cancelled' } });
    await OutboundSend.updateOne({ _id: send._id }, { $set: { next_run_at: null } });
    console.log(`[Outbound] Send ${send._id} cancelled; ${res.modifiedCount} queued message(s) cancelled`);
  }
  await eventService.emitSafe('outbound_send.status_changed', {
    organization: send.organization,
    project: send.project,
    agent: send.agent,
    outbound_send: send._id,
    data: { status: next, previous: send.status },
  });
  return OutboundSend.findById(send._id);
}

/** Per-status counts of a send (or one run), plus opt-outs that followed it. */
async function results(send, runId = null) {
  const match = { send: String(send._id) };
  if (runId) match.run_id = runId;
  const rows = await OutboundRecipient.aggregate([{ $match: match }, { $group: { _id: { status: '$status', skip: '$skip_reason' }, n: { $sum: 1 } } }]);
  const byStatus = {};
  const skipped = {};
  for (const row of rows) {
    byStatus[row._id.status] = (byStatus[row._id.status] || 0) + row.n;
    if (row._id.status === 'skipped') skipped[row._id.skip || 'unknown'] = (skipped[row._id.skip || 'unknown'] || 0) + row.n;
  }
  const ever = await OutboundRecipient.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        sent: { $sum: { $cond: [{ $ifNull: ['$sent_at', false] }, 1, 0] } },
        delivered: { $sum: { $cond: [{ $ifNull: ['$delivered_at', false] }, 1, 0] } },
        read: { $sum: { $cond: [{ $ifNull: ['$read_at', false] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
      },
    },
  ]);
  const firstRun = (send.runs || [])[0]?.started_at || send.created_at;
  const recipientIds = await OutboundRecipient.distinct('participant', match);
  const optOuts = await Participant.countDocuments({ _id: { $in: recipientIds }, 'opt_out.status': true, 'opt_out.at': { $gte: firstRun } });
  return {
    send_id: send._id,
    run_id: runId,
    status: send.status,
    totals: { targeted: Object.values(byStatus).reduce((a, b) => a + b, 0), ...(ever[0] ? { sent: ever[0].sent, delivered: ever[0].delivered, read: ever[0].read, failed: ever[0].failed } : { sent: 0, delivered: 0, read: 0, failed: 0 }), opt_outs: optOuts },
    by_current_status: byStatus,
    skipped_by_reason: skipped,
  };
}

function startWorkers() {
  jobQueue.runWorker(MESSAGE_QUEUE, processOutboundMessage, {
    concurrency: parseInt(process.env.OUTBOUND_CONCURRENCY, 10) || 10,
    pollIntervalMs: 250,
  });
  jobQueue.runWorker(RUN_QUEUE, processRun, { concurrency: 2, claimTtlMs: 30 * 60 * 1000 });
}

function serializeSend(s) {
  const doc = s?.toObject ? s.toObject() : s;
  return {
    id: doc._id,
    agent_id: doc.agent,
    name: doc.name,
    template: doc.template,
    variables: doc.variables,
    audience: doc.audience,
    jit: doc.jit?.connector_id ? doc.jit : null,
    schedule: doc.schedule,
    quiet_hours: doc.quiet_hours,
    throttle: doc.throttle,
    status: doc.status,
    next_run_at: doc.next_run_at,
    last_run_at: doc.last_run_at,
    runs: doc.runs,
    stats: doc.stats,
    last_error: doc.last_error,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

function serializeRecipient(r) {
  const doc = r?.toObject ? r.toObject() : r;
  return {
    id: doc._id,
    source: doc.source,
    send_id: doc.send,
    run_id: doc.run_id,
    participant_id: doc.participant,
    conversation_id: doc.conversation,
    phone: doc.phone,
    template: doc.template,
    variables: doc.variables,
    status: doc.status,
    skip_reason: doc.skip_reason,
    message_id: doc.message_id,
    error: doc.error?.message ? doc.error : null,
    pricing: doc.pricing?.category ? doc.pricing : null,
    scheduled_for: doc.scheduled_for,
    sent_at: doc.sent_at,
    delivered_at: doc.delivered_at,
    read_at: doc.read_at,
    failed_at: doc.failed_at,
    created_at: doc.created_at,
  };
}

module.exports = {
  OutboundError,
  MESSAGE_QUEUE,
  RUN_QUEUE,
  queueTemplateMessage,
  processOutboundMessage,
  processRun,
  maybeCompleteRun,
  validateSendConfig,
  scheduleSend,
  setStatus,
  results,
  firstRunAt,
  effectiveRate,
  startWorkers,
  serializeSend,
  serializeRecipient,
  classifyMetaError,
  recipientView,
};
