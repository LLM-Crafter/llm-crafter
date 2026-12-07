'use strict';

/**
 * Flow lifecycle: flows, immutable versions, validation, publish, rollback,
 * simulation. Used by the external campaign API.
 */

const Flow = require('../../models/Flow');
const FlowVersion = require('../../models/FlowVersion');
const Connector = require('../../models/Connector');
const { validate } = require('./validator');
const { FlowEngine } = require('./engine');
const { checkMessage } = require('./metaLimits');
const { messageToText } = require('./flowRuntime');
const connectorService = require('../connectors/connectorService');

class FlowError extends Error {
  constructor(message, status = 400, code = 'FLOW_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function projectConnectors(organization, project) {
  return Connector.find({ organization, project }).lean();
}

async function validateDefinition(definition, { organization, project }) {
  const connectors = await projectConnectors(organization, project);
  return validate(definition, { connectors });
}

async function createFlow({ organization, project, name, description = '' }) {
  try {
    return await Flow.create({ organization, project, name, description });
  } catch (error) {
    if (error.code === 11000) throw new FlowError(`A flow named "${name}" already exists in this project`, 409, 'FLOW_EXISTS');
    throw error;
  }
}

/** New immutable version (validated; invalid versions are stored but can't be published). */
async function createVersion(flow, definition, { notes = '', createdBy = null } = {}) {
  if (!definition || typeof definition !== 'object') throw new FlowError('definition must be a JSON object', 400, 'INVALID_DEFINITION');
  const validation = await validateDefinition(definition, flow);
  const bumped = await Flow.findOneAndUpdate({ _id: flow._id }, { $inc: { latest_version: 1 } }, { new: true });
  const version = await FlowVersion.create({
    flow: flow._id,
    organization: flow.organization,
    project: flow.project,
    version: bumped.latest_version,
    definition,
    validation,
    notes,
    created_by: createdBy,
  });
  return version;
}

async function getVersion(flow, number) {
  const version = await FlowVersion.findOne({ flow: flow._id, version: Number(number) });
  if (!version) throw new FlowError(`Version ${number} not found`, 404, 'VERSION_NOT_FOUND');
  return version;
}

/** Publish a version: re-validated against the current connectors first. */
async function publish(flow, number, { publishedBy = null } = {}) {
  const version = await getVersion(flow, number);
  const validation = await validateDefinition(version.definition, flow);
  await FlowVersion.updateOne({ _id: version._id }, { $set: { validation } });
  if (!validation.valid) throw new FlowError('The version has validation errors and cannot be published', 422, 'FLOW_INVALID', validation.errors);
  const now = new Date();
  const history = [{ version: version.version, published_at: now, published_by: publishedBy }, ...(flow.publish_history || [])].slice(0, 50);
  return Flow.findOneAndUpdate(
    { _id: flow._id },
    { $set: { published_version: version.version, published_at: now, publish_history: history } },
    { new: true }
  );
}

/** Publish the previously published version (or a given one). */
async function rollback(flow, { toVersion = null, publishedBy = null } = {}) {
  let target = toVersion;
  if (!target) {
    const previous = (flow.publish_history || []).find(h => h.version !== flow.published_version);
    if (!previous) throw new FlowError('There is no earlier published version to roll back to', 409, 'NO_PREVIOUS_VERSION');
    target = previous.version;
  }
  return publish(flow, target, { publishedBy });
}

/**
 * Runs a flow against scripted inputs without WhatsApp and returns what it would send.
 *
 * @param {Object} params
 * @param {Object} params.definition
 * @param {Array}  params.inputs - [{ text } | { choice } | { media: { type, mime_type, file_size, filename } } | { wait_minutes }]
 * @param {Object} [params.participant] - { phone, locale, consent, variables, document_counts }
 * @param {Object} [params.connectorMocks] - { "<connector>.<action>": reply | [reply, reply…] }
 *        reply: { status?: 200, data?: {...}, outputs?: {...}, error?: 'timeout' }
 * @param {boolean} [params.liveConnectors] - call the real outside APIs instead (connectors must exist)
 * @param {Array}  [params.aiReplies] - scripted ai_turn results [{ reply, exit }]
 * @param {Object} [params.agent] - with api_key populated, for live AI
 * @param {Object} params.scope - { organization, project }
 * @param {Date}   [params.now]
 */
async function simulate({ definition, inputs = [], participant = {}, connectorMocks = {}, liveConnectors = false, aiReplies = null, agent = null, scope, now = new Date() }) {
  const validation = await validateDefinition(definition, scope);
  const mockCalls = {};
  const connectorsByRef = new Map();
  const loadConnector = async ref => {
    if (!connectorsByRef.has(ref)) {
      const c = (await Connector.findOne({ ...scope, _id: ref })) || (await Connector.findOne({ ...scope, name: ref }));
      connectorsByRef.set(ref, c);
    }
    return connectorsByRef.get(ref);
  };

  const sim = {
    phone: participant.phone || '+447700900000',
    profile_name: participant.profile_name || 'Simulated participant',
    locale: participant.locale || null,
    consent: participant.consent || {},
    variables: participant.variables || {},
    document_counts: participant.document_counts || { total: 0, validated: 0, pending: 0, rejected: 0 },
  };
  const calls = [];
  let aiIndex = 0;

  const effects = {
    callAction: async ({ nodeId, connector, action, inputs: actionInputs }) => {
      const key = `${connector}.${action}`;
      if (liveConnectors) {
        const doc = await loadConnector(connector);
        if (!doc) return { ok: false, branch: 'error', error: { type: 'validation', message: `Connector ${connector} not found` }, outputs: {} };
        const res = await connectorService.executeAction(doc, action, actionInputs, {
          recordHealth: false,
          resolveMedia: async () => ({ buffer: Buffer.from('simulated file'), mime_type: 'application/pdf', filename: 'simulated.pdf' }),
        });
        calls.push({ node: nodeId, connector, action, inputs: actionInputs, status: res.status, branch: res.branch, outputs: res.outputs });
        return res;
      }
      const scripted = connectorMocks[key];
      const n = (mockCalls[key] = (mockCalls[key] || 0) + 1);
      const reply = Array.isArray(scripted) ? scripted[Math.min(n - 1, scripted.length - 1)] : scripted;
      let res;
      if (!reply) res = { ok: true, branch: 'success', status: 200, data: {}, outputs: {} };
      else if (reply.error === 'timeout') res = { ok: false, branch: 'timeout', status: null, data: null, outputs: {}, error: { type: 'timeout', message: 'simulated timeout' } };
      else {
        const status = reply.status || 200;
        const doc = await loadConnector(connector);
        const act = doc ? connectorService.findAction(doc, action) : null;
        const mapped = act ? connectorService.matchErrorMapping(act, status, reply.data) : null;
        const ok = !mapped && (act?.success_statuses?.length ? act.success_statuses.includes(status) : status >= 200 && status < 300);
        let outputs = reply.outputs;
        if (!outputs && act) outputs = require('../../utils/jsonPath').applyMapping(reply.data, act.response_mapping || {});
        res = {
          ok,
          branch: ok ? 'success' : mapped ? mapped.branch : 'error',
          status,
          data: reply.data ?? null,
          outputs: outputs || {},
          error: ok ? null : { type: mapped ? 'mapped' : 'http', message: `HTTP ${status}`, status },
        };
      }
      calls.push({ node: nodeId, connector, action, inputs: actionInputs, status: res.status, branch: res.branch, outputs: res.outputs, mocked: true });
      return res;
    },
    runAi: async ({ node, text, view, transcript, locale, definition: def }) => {
      if (aiReplies) {
        const scripted = aiReplies[Math.min(aiIndex, aiReplies.length - 1)] || {};
        aiIndex++;
        return { reply: scripted.reply || '', exit: scripted.exit || null, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 }, tools_used: [], model: 'simulated' };
      }
      if (!agent) return { reply: '[AI step: pass ai_replies or agent_id to simulate it]', exit: null, usage: {}, tools_used: [] };
      const { runAiTurn } = require('./aiTurn');
      return runAiTurn({ agent, node, definition: def, text, view, transcript, locale, loadConnector });
    },
  };

  let state = null;
  let clock = new Date(now);
  let mediaSeq = 0;
  const transcript = [];
  for (const raw of inputs) {
    if (raw.wait_minutes) {
      clock = new Date(clock.getTime() + raw.wait_minutes * 60000);
      continue;
    }
    let input;
    if (raw.choice) input = { kind: 'choice', choice: { id: String(raw.choice), title: raw.title || String(raw.choice) } };
    else if (raw.media) {
      mediaSeq++;
      const items = (Array.isArray(raw.media) ? raw.media : [raw.media]).map(m => ({
        file_id: m.file_id || `00000000-0000-4000-8000-${String(mediaSeq).padStart(12, '0')}`,
        type: m.type || 'image',
        mime_type: m.mime_type || 'image/jpeg',
        file_size: m.file_size || 120000,
        filename: m.filename || null,
      }));
      input = { kind: 'media', media: items, text: raw.caption || '' };
    } else if (raw.text !== undefined) input = { kind: 'text', text: String(raw.text) };
    else input = { kind: 'start' };

    const engine = new FlowEngine({ definition, state, participant: sim, effects, now: clock, flowId: 'simulation', version: null });
    const result = await engine.handle(input);
    state = result.state;
    // Apply participant effects, as the runtime would
    Object.assign(sim.variables, result.participantPatch);
    if (result.consent) sim.consent = { ...sim.consent, terms_version: result.consent.terms_version, terms_accepted_at: clock };
    const simEvents = result.events.map(e => ({ type: e.type, ...e.data }));
    if (result.marketing) {
      const previous = sim.consent.marketing === true;
      const m = result.marketing;
      sim.consent = { ...sim.consent, marketing: m.value, marketing_at: clock, marketing_source: m.source, marketing_version: m.version, marketing_mode: m.mode };
      // The runtime emits this through participantService when the value changes
      if (previous !== m.value) {
        simEvents.push({ type: 'consent.marketing_changed', marketing: m.value, change: m.value ? 'granted' : 'withdrawn', source: m.source, mode: m.mode, version: m.version });
      }
    }
    if (result.marketingAsked) sim.consent = { ...sim.consent, marketing_asked_at: clock };
    if (result.locale) sim.locale = result.locale;
    for (const doc of result.documents) {
      sim.document_counts.total++;
      if (doc.status === 'validated') sim.document_counts.validated++;
      else if (doc.status === 'rejected') sim.document_counts.rejected++;
      else sim.document_counts.pending++;
    }

    transcript.push({
      input: raw,
      messages: result.messages.map(m => ({ ...m, text_preview: messageToText(m), limit_problems: checkMessage(m) })),
      node: state.current_node,
      awaiting: state.awaiting,
      status: state.status,
      events: simEvents,
      // Participant effects of this step, as the runtime would apply them
      effects: {
        consent: result.consent,
        marketing: result.marketing,
        marketing_asked: result.marketingAsked,
      },
      documents: result.documents,
      handoff: result.handoff,
    });
    clock = new Date(clock.getTime() + 1000);
  }

  return {
    validation,
    transcript,
    final: {
      node: state?.current_node || null,
      status: state?.status || null,
      locale: state?.locale || null,
      variables: state?.variables || {},
      participant: sim,
      ai: state?.ai ? { turns: state.ai.turns } : null,
    },
    connector_calls: calls,
  };
}

function serializeFlow(flow) {
  const f = flow?.toObject ? flow.toObject() : flow;
  return {
    id: f._id,
    name: f.name,
    description: f.description,
    latest_version: f.latest_version,
    published_version: f.published_version,
    published_at: f.published_at,
    publish_history: f.publish_history,
    archived: f.archived,
    created_at: f.created_at,
    updated_at: f.updated_at,
  };
}

function serializeVersion(v, { withDefinition = true } = {}) {
  const d = v?.toObject ? v.toObject() : v;
  return {
    id: d._id,
    flow_id: d.flow,
    version: d.version,
    notes: d.notes,
    validation: d.validation,
    ...(withDefinition ? { definition: d.definition } : {}),
    created_by: d.created_by,
    created_at: d.created_at,
  };
}

module.exports = {
  FlowError,
  validateDefinition,
  createFlow,
  createVersion,
  getVersion,
  publish,
  rollback,
  simulate,
  serializeFlow,
  serializeVersion,
};
