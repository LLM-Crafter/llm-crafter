'use strict';

/**
 * Inbound connector triggers — an outside system tells Crafter that something
 * changed for a participant (a document was validated or rejected, points
 * changed…).
 *
 *   POST /api/v1/external/connectors/:connectorId/trigger
 *   auth: X-Crafter-Timestamp + X-Crafter-Signature (HMAC with the connector's inbound
 *         secret), or an API key of the connector's org with scope connectors:write
 *
 * The request is acknowledged (202) once it is on the `connector_trigger` queue,
 * deduplicated by the payload's idempotency key (or a hash of the body). The
 * worker then, for each matching participant:
 *   1. merges mapped variables into the participant,
 *   2. updates the referenced ParticipantDocument (status, reason),
 *   3. evaluates the flow's `triggers` notification rules and queues the
 *      template messages they ask for (outboundService, deduplicated per rule),
 *   4. emits connector.trigger_received / document.status_changed / participant.updated.
 */

const crypto = require('crypto');
const Agent = require('../../models/Agent');
const Participant = require('../../models/Participant');
const ParticipantDocument = require('../../models/ParticipantDocument');
const Connector = require('../../models/Connector');
const jobQueue = require('../jobQueueService');
const eventService = require('../eventService');
const participantService = require('../participantService');
const jsonPath = require('../../utils/jsonPath');
const conditions = require('../../utils/conditions');

const QUEUE = 'connector_trigger';

function readPayload(connector, body) {
  const m = connector.inbound?.mapping || {};
  const get = path => (path ? jsonPath.query(body, path) : undefined);
  const variables = {};
  for (const [name, path] of Object.entries(m.variables || {})) {
    const value = get(path);
    if (value !== undefined) variables[name] = value;
  }
  // Payloads may also carry variables directly
  if (body?.variables && typeof body.variables === 'object' && !m.variables) Object.assign(variables, body.variables);
  return {
    event: get(m.event || '$.event') || 'updated',
    phone: get(m.phone || '$.participant.phone') ?? body?.phone,
    agent_id: get(m.agent_id || '$.agent_id'),
    idempotency_key: get(m.idempotency_key || '$.idempotency_key'),
    variables,
    document: {
      reference: get(m.document_ref || '$.document.reference'),
      status: get(m.document_status || '$.document.status'),
      reason: get(m.document_reason || '$.document.reason'),
    },
  };
}

/** Called by the HTTP handler once the caller is authenticated. */
async function accept(connector, body, rawBody) {
  const parsed = readPayload(connector, body);
  if (!parsed.phone) {
    const err = new Error('The payload has no participant phone (see inbound.mapping.phone)');
    err.status = 400;
    err.code = 'PHONE_REQUIRED';
    throw err;
  }
  participantService.normalizePhone(parsed.phone);
  const key =
    parsed.idempotency_key ||
    crypto.createHash('sha256').update(rawBody || JSON.stringify(body)).digest('hex').slice(0, 40);
  const dedupKey = `${connector._id}:${key}`;
  const job = await jobQueue.enqueue(
    QUEUE,
    { connector_id: String(connector._id), body, dedup: dedupKey, received_at: new Date().toISOString() },
    { dedupKey, maxAttempts: 8, context: { connector_id: String(connector._id) } }
  );
  return { accepted: true, duplicate: job === null, idempotency_key: key };
}

async function participantsFor(connector, parsed) {
  const phone = participantService.normalizePhone(parsed.phone);
  if (parsed.agent_id) {
    const agent = await Agent.findOne({
      _id: parsed.agent_id,
      organization: connector.organization,
      project: connector.project,
    });
    if (!agent) return [];
    const { participant } = await participantService.getOrCreate(agent, phone, {});
    return [{ participant, agent }];
  }
  const participants = await Participant.find({
    organization: connector.organization,
    project: connector.project,
    phone,
    deleted_at: null,
  });
  const agents = await Agent.find({ _id: { $in: participants.map(p => p.agent) } });
  const byId = new Map(agents.map(a => [String(a._id), a]));
  return participants.filter(p => byId.has(String(p.agent))).map(p => ({ participant: p, agent: byId.get(String(p.agent)) }));
}

async function publishedDefinition(agent) {
  if (agent.type !== 'flow' || !agent.flow_config?.flow_id) return null;
  const Flow = require('../../models/Flow');
  const FlowVersion = require('../../models/FlowVersion');
  const flow = await Flow.findById(agent.flow_config.flow_id).lean();
  if (!flow?.published_version) return null;
  const version = await FlowVersion.findOne({ flow: flow._id, version: flow.published_version }).lean();
  return version ? { flow, version: version.version, definition: version.definition } : null;
}

/** Job handler. */
async function processTrigger(payload) {
  const connector = await Connector.findById(payload.connector_id);
  if (!connector) return;
  const parsed = readPayload(connector, payload.body);
  const targets = await participantsFor(connector, parsed);

  for (const { participant: initial, agent } of targets) {
    let participant = initial;
    const base = {
      organization: connector.organization,
      project: connector.project,
      agent: agent._id,
      participant: participant._id,
    };

    await eventService.emit('connector.trigger_received', {
      ...base,
      data: { connector_id: connector._id, event: parsed.event, document: parsed.document, variables: parsed.variables },
      dedupKey: `trigger:${payload.dedup}:${participant._id}`,
    });

    if (Object.keys(parsed.variables).length > 0) {
      participant = await participantService.setVariables(participant, parsed.variables, 'trigger', {
        agent: agent._id,
        dedupKey: `trigger.vars:${payload.dedup}:${participant._id}`,
      });
    }

    let document = null;
    if (parsed.document.reference) {
      document = await ParticipantDocument.findOne({
        participant: participant._id,
        external_ref: String(parsed.document.reference),
      });
      if (document && parsed.document.status) {
        const previous = document.status;
        const status = normalizeDocStatus(parsed.document.status);
        document.status = status;
        document.reason = parsed.document.reason || null;
        document.status_changed_at = new Date();
        await document.save();
        await participantService.refreshDocumentCounts(participant._id);
        participant = await Participant.findById(participant._id);
        await eventService.emit('document.status_changed', {
          ...base,
          conversation: document.conversation,
          data: {
            document_id: document._id,
            reference: document.external_ref,
            from: previous,
            to: status,
            reason: document.reason,
          },
          dedupKey: `doc:${payload.dedup}:${document._id}`,
        });
      }
    }

    await runNotificationRules({ agent, participant, parsed, document, dedup: payload.dedup });
  }
}

function normalizeDocStatus(value) {
  const v = String(value || '').toLowerCase();
  if (['validated', 'valid', 'approved', 'accepted'].includes(v)) return 'validated';
  if (['rejected', 'invalid', 'refused', 'declined'].includes(v)) return 'rejected';
  if (['pending', 'in_review', 'processing'].includes(v)) return 'pending';
  if (v === 'failed') return 'failed';
  return 'pending';
}

/**
 * Flow-level rules:
 *   "triggers": [{
 *     "id": "doc_validated",
 *     "event": "document_status_changed",          // matches parsed.event; "*" = any
 *     "when": { "var": "document.status", "op": "eq", "value": "validated" },
 *     "send_template": { "name": "entry_approved", "language": "en_GB",
 *                        "variables": { "body": ["{{participant.profile_name}}", "{{variables.points}}"] } },
 *     "set_variables": { "last_validated_at": "{{now}}" }
 *   }]
 */
async function runNotificationRules({ agent, participant, parsed, document, dedup }) {
  const published = await publishedDefinition(agent);
  const rules = published?.definition?.triggers || [];
  if (rules.length === 0) return;

  const view = {
    event: parsed.event,
    document: {
      reference: document?.external_ref ?? parsed.document.reference ?? null,
      status: document?.status ?? (parsed.document.status ? normalizeDocStatus(parsed.document.status) : null),
      reason: document?.reason ?? parsed.document.reason ?? null,
    },
    participant: participantService.serialize(participant),
    variables: participant.variables || {},
    payload: parsed,
    now: new Date().toISOString(),
  };

  const outboundService = require('../outbound/outboundService');
  for (const [index, rule] of rules.entries()) {
    if (rule.event && rule.event !== '*' && rule.event !== parsed.event) continue;
    if (rule.when !== undefined && !conditions.evaluate(rule.when, view)) continue;
    const ruleId = rule.id || `rule_${index}`;

    if (rule.set_variables) {
      const valueTemplate = require('../../utils/valueTemplate');
      await participantService.setVariables(participant, valueTemplate.render(rule.set_variables, view), 'trigger', {
        agent: agent._id,
        dedupKey: `trigger.rule.vars:${dedup}:${ruleId}:${participant._id}`,
      });
    }
    if (rule.send_template) {
      await outboundService.queueTemplateMessage({
        agent,
        participant,
        templateRef: rule.send_template,
        variablesSpec: rule.send_template.variables || {},
        view,
        source: 'trigger',
        dedupKey: `trigger:${dedup}:${ruleId}:${participant._id}`,
      });
    }
  }
}

function startWorker() {
  return jobQueue.runWorker(QUEUE, processTrigger, { concurrency: parseInt(process.env.CONNECTOR_TRIGGER_CONCURRENCY, 10) || 4 });
}

module.exports = { QUEUE, accept, processTrigger, readPayload, normalizeDocStatus, startWorker, runNotificationRules };
