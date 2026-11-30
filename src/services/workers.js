'use strict';

/**
 * Starts the Mongo job-queue workers and periodic sweepers that make channel
 * processing durable. Safe on every instance: jobs are claimed atomically and
 * crashed claims are re-claimed after their TTL (see jobQueueService).
 *
 * Queues
 *   channel_inbound      incoming WhatsApp webhooks (dedup: Meta message / status ID)
 *   flow_outbox          messages a flow decided to send (dedup: outbox item ID)
 *   flow_session         flow session expiry
 *   hook_inactivity      inactivity hooks
 *   event_delivery       signed webhook deliveries of platform events
 *   outbound_run         expands an outbound send into recipients
 *   outbound_message     one template message to one recipient (throttled)
 *   connector_trigger    inbound "something changed" calls from outside systems
 *   template_events      Meta template status / category webhooks
 *   media_maintenance    delete-after-forward and retention cleanup
 *
 * Disable everything with JOB_WORKERS_ENABLED=false (e.g. on a web-only replica).
 */

const STARTERS = [
  ['channel_inbound', () => require('./channelInboundService').startWorker()],
  ['hook_inactivity', () => require('./hookService').startInactivityWorker()],
  ['flow', () => require('./flow/flowRuntime').startWorkers()],
  ['events', () => require('./eventService').startWorker()],
  ['outbound', () => require('./outbound/outboundService').startWorkers()],
  ['connector_trigger', () => require('./connectors/triggerService').startWorker()],
  ['templates', () => require('./templateService').startWorker()],
  ['media', () => require('./mediaMaintenanceService').start()],
];

let started = false;

function startAll() {
  if (started || process.env.JOB_WORKERS_ENABLED === 'false') return;
  started = true;
  for (const [name, start] of STARTERS) {
    try {
      start();
    } catch (error) {
      console.error(`[Workers] Failed to start "${name}":`, error.message);
    }
  }
}

module.exports = { startAll };
