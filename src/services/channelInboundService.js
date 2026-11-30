'use strict';

/**
 * ChannelInboundService — durable processing of incoming channel webhooks.
 *
 * Meta webhooks are acknowledged only after they are written to the Mongo job
 * queue (`channel_inbound`), never processed in the request:
 *
 *   webhook POST ──verify signature──► enqueue (dedup key = Meta message ID) ──► 200
 *                                          │
 *                       worker (any instance, partitioned per sender, FIFO)
 *                                          ▼
 *                          channelOrchestrator.handleIncomingMessage
 *
 * - **No loss:** if the process dies after the 200, the job is still in Mongo
 *   and a worker on any instance picks it up (stale claims are re-claimed).
 * - **No duplicates:** Meta redelivers webhooks; the dedup key (wamid, or
 *   status ID + status) makes the second enqueue a no-op. Downstream steps are
 *   idempotent per message ID too (see flowRuntime / channelOrchestrator).
 * - **Order:** jobs share a partition per (agent, sender), and a partitioned
 *   worker never runs a newer job while an older one of the same partition is
 *   unfinished.
 */

const crypto = require('crypto');
const jobQueue = require('./jobQueueService');

const QUEUE = 'channel_inbound';
const MAX_ATTEMPTS = parseInt(process.env.CHANNEL_INBOUND_MAX_ATTEMPTS, 10) || 8;

function hashBody(body) {
  return crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex').slice(0, 32);
}

/**
 * Stable dedup key and ordering partition for one single-change webhook body.
 */
function describeWhatsApp(agentId, body) {
  const change = body?.entry?.[0]?.changes?.[0];
  const value = change?.value || {};
  const message = value.messages?.[0];
  if (message?.id) {
    return { dedupKey: `wa:${agentId}:msg:${message.id}`, partition: `wa:${agentId}:${message.from}` };
  }
  const status = value.statuses?.[0];
  if (status?.id) {
    return {
      dedupKey: `wa:${agentId}:status:${status.id}:${status.status}`,
      partition: `wa:${agentId}:${status.recipient_id}`,
    };
  }
  const echoes = value.message_echoes || [];
  if (echoes.length > 0) {
    return {
      dedupKey: `wa:${agentId}:echo:${echoes.map(e => e.id).join(',')}`,
      partition: `wa:${agentId}:${echoes[0].to}`,
    };
  }
  return { dedupKey: `wa:${agentId}:body:${hashBody(body)}`, partition: null };
}

function describe(channel, agentId, body) {
  if (channel === 'whatsapp') return describeWhatsApp(agentId, body);
  return { dedupKey: `${channel}:${agentId}:body:${hashBody(body)}`, partition: null };
}

/**
 * Write one webhook body to the queue. Resolves once it is durable; rejects if
 * Mongo is unavailable (the caller answers 500 so Meta retries).
 */
async function enqueueInbound({ agentId, channel, body, ip }) {
  const { dedupKey, partition } = describe(channel, agentId, body);
  await jobQueue.enqueue(
    QUEUE,
    { agentId, channel, body, ip: ip || null },
    { dedupKey, partition, maxAttempts: MAX_ATTEMPTS, context: { agent_id: agentId, channel } }
  );
  return { dedupKey };
}

/** Job handler. Throws to retry with backoff. */
async function processInbound(payload) {
  const channelOrchestrator = require('./channelOrchestrator');
  const result = await channelOrchestrator.handleIncomingMessage(payload.agentId, payload.channel, payload.body, {
    ip_address: payload.ip,
  });
  if (result?.conversation_id) {
    console.log(`[ChannelInbound] ${payload.channel} message processed:`, result.conversation_id);
  }
  return undefined;
}

function startWorker() {
  return jobQueue.runWorker(QUEUE, processInbound, {
    concurrency: parseInt(process.env.CHANNEL_INBOUND_CONCURRENCY, 10) || 8,
    partitioned: true,
    pollIntervalMs: 500,
  });
}

module.exports = { QUEUE, enqueueInbound, processInbound, startWorker, describe };
