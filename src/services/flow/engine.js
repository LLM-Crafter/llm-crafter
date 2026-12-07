'use strict';

/**
 * FlowEngine — deterministic flow interpreter (no LLM in step matching).
 *
 * One call to `handle(input)` processes one inbound message against the
 * conversation's flow state and returns what should happen:
 *
 *   {
 *     state,              // new flow_state (plain object)
 *     messages,           // channel-neutral outgoing messages, in order
 *     events,             // [{ type, data }] to emit
 *     participantPatch,   // participant variables to merge
 *     consent,            // { terms_version, source, node_id } terms consent to record, or null
 *     marketing,          // { value, version, source, mode, node_id } marketing consent to record, or null
 *     marketingAsked,     // true when marketing was offered this turn (consent.marketing_asked_at)
 *     documents,          // [{ media_id, external_ref, status, data, node_id }]
 *     forwardedMedia,     // media IDs an api_call delivered (delete-after-forward)
 *     receivedMedia,      // media IDs accepted by collect_media
 *     handoff,            // { reason } when the flow hands over to a human
 *     locale,             // locale chosen for the participant
 *   }
 *
 * Side effects that need the outside world go through `effects`:
 *   effects.callAction({ nodeId, connector, action, inputs, visit }) → connector result
 *   effects.runAi({ node, text, view, transcript, visit })           → { reply, exit, usage, tools_used }
 *
 * Inputs: { kind: 'start'|'text'|'choice'|'media', text, choice: { id, title }, media: [...], message_id }
 */

const valueTemplate = require('../../utils/valueTemplate');
const conditions = require('../../utils/conditions');
const jsonPath = require('../../utils/jsonPath');
const { resolveText, resolveList, chooseLocale, normalizeKeyword } = require('./locale');
const { render } = require('./renderer');
const { LIMITS, len } = require('./metaLimits');

const MAX_STEPS_PER_TURN = 50;
const MAX_HISTORY = 50;
const MAX_TRANSCRIPT = 12;
const DEFAULT_MAX_RETRIES = 3;
const CLOSED_NOTICE_INTERVAL_MS = 10 * 60 * 1000;

const WAITING_TYPES = new Set(['buttons', 'list', 'collect_text', 'collect_media', 'consent_gate', 'ai_turn']);
// Nodes that may run before the participant accepted the terms
const PRE_CONSENT_TYPES = new Set(['consent_gate', 'end', 'handoff_human']);

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const MIME_GROUPS = {
  image: ['image/jpeg', 'image/png', 'image/webp'],
  pdf: ['application/pdf'],
  document: ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  video: ['video/mp4', 'video/3gpp'],
  audio: ['audio/ogg', 'audio/mpeg', 'audio/aac', 'audio/mp4', 'audio/amr'],
};

function mimeAllowed(mime, allowed) {
  if (!allowed || allowed.length === 0) return true;
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  return allowed.some(rule => {
    const r = String(rule).toLowerCase();
    if (MIME_GROUPS[r]) return MIME_GROUPS[r].includes(m);
    if (r.endsWith('/*')) return m.startsWith(r.slice(0, -1));
    return r === m;
  });
}

const MARKETING_MODES = ['none', 'combined', 'optional'];

/** consent_gate `marketing`: none (default) | combined | optional. */
function marketingMode(node) {
  return MARKETING_MODES.includes(node.marketing) ? node.marketing : 'none';
}

/** How an `optional` gate offers marketing: a second accept button (default) or a question after acceptance. */
function marketingAsk(node) {
  return node.marketing_ask === 'question' ? 'question' : 'button';
}

const isYes = value => value === true || value === 'true' || value === 'accepted';
const timeOf = value => (value ? new Date(value).getTime() || 0 : 0);

function nodesById(definition) {
  const map = new Map();
  for (const node of definition.nodes || []) map.set(node.id, node);
  return map;
}

/** Initial flow_state for a definition. */
function initialState(definition, { flowId, version, locale, now }) {
  return {
    flow_id: flowId || null,
    flow_version: version ?? null,
    snapshot: definition,
    status: 'active',
    current_node: null,
    awaiting: null,
    locale,
    variables: clone(definition.variables_defaults || defaultsFromVariables(definition.variables)) || {},
    retries: 0,
    history: [],
    started_at: now,
    last_input_at: now,
    completed_at: null,
    processed_message_ids: [],
    outbox: [],
    outbox_seq: 0,
    ai: { turns: 0, prompt_tokens: 0, completion_tokens: 0, cost: 0, transcript: [] },
  };
}

function defaultsFromVariables(variables) {
  if (!variables || typeof variables !== 'object') return {};
  const out = {};
  for (const [name, spec] of Object.entries(variables)) {
    if (spec && typeof spec === 'object' && 'default' in spec) out[name] = clone(spec.default);
    else if (spec === null || typeof spec !== 'object') out[name] = spec;
  }
  return out;
}

/** Whether `now` is inside the campaign schedule. */
function scheduleStatus(definition, now) {
  const s = definition.schedule;
  if (!s) return 'open';
  if (s.active_from && now < new Date(s.active_from)) return 'not_started';
  if (s.active_to && now > new Date(s.active_to)) return 'ended';
  return 'open';
}

class FlowEngine {
  /**
   * @param {Object} opts
   * @param {Object} opts.definition - flow definition (the conversation's snapshot)
   * @param {Object|null} opts.state - current flow_state (null/empty → start)
   * @param {Object|null} opts.participant - plain participant (phone, consent, variables…)
   * @param {Object} opts.effects
   * @param {Date} [opts.now]
   * @param {string} [opts.flowId]
   * @param {number} [opts.version]
   */
  constructor({ definition, state, participant, effects, now = new Date(), flowId = null, version = null }) {
    this.def = definition;
    this.nodes = nodesById(definition);
    this.state = state && state.current_node !== undefined && state.snapshot ? clone({ ...state, snapshot: undefined }) : null;
    if (this.state) this.state.snapshot = definition;
    this.participant = participant ? clone(participant) : null;
    this.effects = effects || {};
    this.now = now;
    this.flowId = flowId;
    this.version = version;
    this.defaultLocale = definition.default_locale || (definition.locales || [])[0] || 'en';

    this.messages = [];
    this.events = [];
    this.participantPatch = {};
    this.consent = null;
    this.marketingConsent = null;
    this.marketingAsked = false;
    this.documents = [];
    this.forwardedMedia = [];
    this.receivedMedia = [];
    this.handoff = null;
    this.visits = new Map(); // node id → visits this turn (cache keys for effects)
    this.steps = 0;
    this.lastInputText = '';
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  get locale() {
    return this.state?.locale || this.defaultLocale;
  }

  text(value) {
    return resolveText(value, this.locale, this.defaultLocale);
  }

  participantVariables() {
    return { ...(this.participant?.variables || {}), ...this.participantPatch };
  }

  view() {
    const variables = this.state?.variables || {};
    return {
      ...variables,
      var: variables,
      participant: {
        phone: this.participant?.phone || null,
        profile_name: this.participant?.profile_name || null,
        locale: this.locale,
        // Chats without a participant record: the consent kept on the run
        consent: this.participant?.consent || this.state?.consent || {},
        document_counts: this.participant?.document_counts || {},
        variables: this.participantVariables(),
      },
      campaign: this.def.campaign || {},
      locale: this.locale,
      now: this.now.toISOString(),
      input: this.lastInputText,
    };
  }

  renderText(value) {
    return render(this.text(value), this.view());
  }

  emit(type, data = {}) {
    this.events.push({ type, data });
  }

  visit(nodeId) {
    const n = (this.visits.get(nodeId) || 0) + 1;
    this.visits.set(nodeId, n);
    return n;
  }

  /** Push an outgoing message; merges "text + buttons/list" into one interactive message. */
  push(message, node) {
    const msg = { ...message, node: node?.id || null };
    const prev = this.messages[this.messages.length - 1];
    const combine = this.def.combine_messages !== false;
    if (
      combine && prev && prev.type === 'text' && !prev.merged &&
      (msg.type === 'buttons' || msg.type === 'list') && msg.body
    ) {
      const merged = `${prev.text}\n\n${msg.body}`;
      if (len(merged) <= LIMITS.INTERACTIVE_BODY) {
        this.messages[this.messages.length - 1] = { ...msg, body: merged, merged: true, merged_from: prev.node };
        return;
      }
    }
    this.messages.push(msg);
  }

  /** Push a flow text (string or locale map), rendered with the current variables. */
  pushText(value, node) {
    const text = this.renderText(value);
    if (text && text.trim()) this.push({ type: 'text', text }, node);
  }

  /** Push text as-is (AI replies are never treated as templates). */
  pushRawText(text, node) {
    if (text && String(text).trim()) this.push({ type: 'text', text: String(text) }, node);
  }

  consentSatisfied() {
    const gates = (this.def.nodes || []).filter(n => n.type === 'consent_gate');
    if (gates.length === 0 || this.def.consent_required === false) return true;
    if (this.consent) return true;
    // Also kept on the run itself, for chats without a participant record (website/API)
    if (this.state?.consent?.accepted_at) {
      const v = this.state.consent.terms_version;
      if (gates.some(g => !g.terms_version || g.terms_version === v)) return true;
    }
    const accepted = this.participant?.consent?.terms_version;
    return gates.some(g => !g.terms_version || g.terms_version === accepted) && Boolean(this.participant?.consent?.terms_accepted_at);
  }

  firstConsentGate() {
    return (this.def.nodes || []).find(n => n.type === 'consent_gate') || null;
  }

  isPreConsent(node) {
    return PRE_CONSENT_TYPES.has(node.type) || node.pre_consent === true;
  }

  recordHistory(nodeId, input, outcome) {
    this.state.history.push({ node: nodeId, at: this.now, input: input ?? null, outcome: outcome || null });
    if (this.state.history.length > MAX_HISTORY) this.state.history = this.state.history.slice(-MAX_HISTORY);
  }

  // ─── public ───────────────────────────────────────────────────────────────

  async handle(input) {
    const result = () => ({
      state: this.state,
      messages: this.messages,
      events: this.events,
      participantPatch: this.participantPatch,
      consent: this.consent,
      marketing: this.marketingConsent,
      marketingAsked: this.marketingAsked,
      documents: this.documents,
      forwardedMedia: this.forwardedMedia,
      receivedMedia: this.receivedMedia,
      handoff: this.handoff,
      locale: this.locale,
    });

    this.lastInputText = input?.text || input?.choice?.title || '';

    // Campaign schedule: outside it, only the fixed message goes out
    const schedule = scheduleStatus(this.def, this.now);
    if (schedule !== 'open') {
      if (!this.state) this.state = initialState(this.def, this.initOpts());
      const last = this.state.closed_notified_at ? new Date(this.state.closed_notified_at) : null;
      if (!last || this.now - last >= CLOSED_NOTICE_INTERVAL_MS) {
        const message =
          schedule === 'not_started'
            ? this.def.schedule.before_start_message || this.def.schedule.closed_message
            : this.def.schedule.closed_message;
        this.pushText(message || { [this.defaultLocale]: 'This campaign is not active.' }, null);
        this.state.closed_notified_at = this.now;
      }
      this.emit('flow.campaign_closed', { schedule });
      this.state.last_input_at = this.now;
      return result();
    }

    // Start, restart, or resume
    const fresh = !this.state || !this.state.current_node;
    const completed = this.state?.status === 'completed';
    const expired = this.state?.status === 'expired' || this.isSessionExpired();
    const onExpiry = this.def.session?.on_expiry || 'resume';

    if (fresh || (completed && this.endBehaviour() === 'restart') || (expired && onExpiry === 'restart')) {
      const previousLocale = this.state?.locale;
      this.state = initialState(this.def, this.initOpts());
      if (previousLocale && !fresh) this.state.locale = previousLocale;
      this.emit('flow.started', { start_node: this.def.start_node, reason: fresh ? 'new' : completed ? 'restart' : 'expired' });
      if (expired && !fresh && this.def.session?.restart_message) this.pushText(this.def.session.restart_message, null);
      await this.enter(this.def.start_node);
      return this.finish(result);
    }

    if (completed) {
      // end node with on_next_message: 'ignore' → nothing; 'goto:<node>' → that node
      const behaviour = this.endBehaviour();
      this.state.last_input_at = this.now;
      if (behaviour.startsWith('goto:')) {
        this.state.status = 'active';
        await this.enter(behaviour.slice(5));
      }
      return this.finish(result);
    }

    if (expired) {
      this.state.status = 'active';
      if (this.def.session?.resume_message) this.pushText(this.def.session.resume_message, null);
    }
    this.state.last_input_at = this.now;

    // Global keywords ("menu" → main menu)
    const keywordTarget = this.matchGlobalKeyword(input);
    if (keywordTarget) {
      this.emit('flow.keyword', { node: this.state.current_node, goto: keywordTarget });
      this.recordHistory(this.state.current_node, this.lastInputText, `keyword:${keywordTarget}`);
      await this.enter(keywordTarget);
      return this.finish(result);
    }

    await this.deliver(input);
    return this.finish(result);
  }

  initOpts() {
    return {
      flowId: this.flowId,
      version: this.version,
      locale: chooseLocale(this.def, { participant: this.participant }),
      now: this.now,
    };
  }

  endBehaviour() {
    const node = this.nodes.get(this.state?.current_node);
    return node?.type === 'end' ? node.on_next_message || 'restart' : 'restart';
  }

  isSessionExpired() {
    const minutes = this.def.session?.expiry_minutes;
    if (!minutes || !this.state?.last_input_at) return false;
    return this.now - new Date(this.state.last_input_at) > minutes * 60 * 1000;
  }

  finish(result) {
    if (this.state && this.state.status === 'completed' && !this.state.completed_at) this.state.completed_at = this.now;
    return result();
  }

  matchGlobalKeyword(input) {
    // Typed text matches keywords; a tap (button, list row, template quick reply) only
    // matches a keyword's `payloads`, so a button whose ID happens to be "menu" keeps its own next
    const typed = input?.kind === 'text' ? normalizeKeyword(input.text) : null;
    const tapped = input?.kind === 'choice' ? String(input.choice?.id || '') : null;
    if (!typed && !tapped) return null;
    for (const kw of this.def.global_keywords || []) {
      const words = resolveList(kw.keywords, this.locale, this.defaultLocale).map(normalizeKeyword);
      const ids = (kw.payloads || []).map(String);
      if ((typed && words.includes(typed)) || (tapped && ids.includes(tapped))) {
        if (kw.requires_consent !== false && !this.consentSatisfied()) return null;
        return kw.goto;
      }
    }
    return null;
  }

  // ─── entering nodes ───────────────────────────────────────────────────────

  async enter(startId) {
    let id = startId;
    while (id) {
      if (++this.steps > MAX_STEPS_PER_TURN) {
        this.emit('flow.error', { error: 'step_limit', node: id });
        this.pushText(this.def.fallback?.error_message || this.def.fallback?.message, null);
        return;
      }
      const node = this.nodes.get(id);
      if (!node) {
        this.emit('flow.error', { error: 'unknown_node', node: id });
        return;
      }

      // The engine, not the prompt, enforces consent: nothing past a consent gate
      // runs (AI steps, keywords, api calls) until the terms were accepted.
      if (!this.isPreConsent(node) && !this.consentSatisfied()) {
        const gate = this.firstConsentGate();
        if (gate && gate.id !== id) {
          this.emit('flow.consent_enforced', { requested: id, gate: gate.id });
          id = gate.id;
          continue;
        }
      }

      this.state.current_node = node.id;
      this.state.awaiting = null;
      this.state.retries = 0;
      this.recordHistory(node.id, null, 'entered');
      this.emit('flow.node_entered', { node: node.id, node_type: node.type, tag: node.analytics_tag || null });

      const next = await this.run(node);
      if (next === WAIT) return;
      if (next === null || next === undefined) {
        if (WAITING_TYPES.has(node.type)) return;
        // Ran off the end of the graph without an end node
        this.state.status = 'completed';
        this.state.awaiting = null;
        this.emit('flow.completed', { node: node.id });
        return;
      }
      id = next;
    }
  }

  /** Runs a node on entry. Returns the next node ID, WAIT, or null. */
  async run(node) {
    switch (node.type) {
      case 'message':
        if (node.media) {
          this.push(
            {
              type: 'media',
              media_type: node.media.type || 'image',
              url: render(this.text(node.media.url), this.view()),
              filename: node.media.filename || undefined,
              caption: node.text ? this.renderText(node.text) : undefined,
            },
            node
          );
        } else {
          this.pushText(node.text, node);
        }
        return node.next || null;

      case 'show_result':
        this.pushText(node.text, node);
        return node.next || null;

      case 'set_variable':
        this.applyAssignments(node.set || {});
        return node.next || null;

      case 'condition': {
        const ctx = this.view();
        for (const branch of node.branches || []) {
          if (conditions.evaluate(branch.when, ctx)) return branch.next;
        }
        return node.else || null;
      }

      case 'api_call':
        return this.runApiCall(node);

      case 'buttons':
      case 'list':
        this.sendChoicePrompt(node);
        this.state.awaiting = 'choice';
        return WAIT;

      case 'collect_text':
        this.pushText(node.prompt || node.text, node);
        this.state.awaiting = 'text';
        return WAIT;

      case 'collect_media':
        this.pushText(node.prompt || node.text, node);
        this.state.awaiting = 'media';
        return WAIT;

      case 'consent_gate':
        return this.enterConsentGate(node);

      case 'ai_turn':
        if (node.greeting) this.pushText(node.greeting, node);
        this.state.awaiting = 'ai';
        this.state.ai = this.state.ai || { turns: 0, prompt_tokens: 0, completion_tokens: 0, cost: 0, transcript: [] };
        this.state.ai.transcript = [];
        this.state.ai_node_turns = 0;
        return WAIT;

      case 'handoff_human':
        this.pushText(node.message, node);
        this.handoff = { reason: node.reason || 'flow_handoff', node: node.id };
        this.state.status = 'handed_off';
        this.state.awaiting = null;
        this.emit('flow.handoff', { node: node.id, reason: node.reason || null });
        return WAIT;

      case 'end':
        this.pushText(node.message, node);
        this.state.status = 'completed';
        this.state.awaiting = null;
        this.emit('flow.completed', { node: node.id });
        return WAIT;

      default:
        this.emit('flow.error', { error: 'unknown_node_type', node: node.id, node_type: node.type });
        return null;
    }
  }

  sendChoicePrompt(node) {
    const header = node.header ? this.renderText(node.header) : undefined;
    const footer = node.footer ? this.renderText(node.footer) : undefined;
    const body = this.renderText(node.text || node.body);
    if (node.type === 'buttons') {
      this.push(
        {
          type: 'buttons',
          body,
          header,
          footer,
          image_url: node.image_url || undefined,
          buttons: (node.buttons || []).map(b => ({ id: b.id, title: this.renderText(b.title) })),
        },
        node
      );
    } else {
      this.push(
        {
          type: 'list',
          body,
          header,
          footer,
          button_label: this.renderText(node.button_label || { [this.defaultLocale]: 'Menu' }),
          sections: (node.sections || []).map(s => ({
            title: s.title ? this.renderText(s.title) : undefined,
            rows: (s.rows || []).map(r => ({
              id: r.id,
              title: this.renderText(r.title),
              description: r.description ? this.renderText(r.description) : undefined,
            })),
          })),
        },
        node
      );
    }
  }

  async enterConsentGate(node) {
    const accepted = this.participant?.consent;
    const alreadyAccepted =
      accepted?.terms_accepted_at && (!node.terms_version || accepted.terms_version === node.terms_version);
    if (alreadyAccepted && node.skip_if_accepted !== false) {
      this.recordHistory(node.id, null, 'already_accepted');
      return this.marketingOfferDue(node) ? this.askMarketing(node) : node.next || null;
    }

    // The outside system may already hold the consent (and the marketing consent)
    if (node.check_action) {
      const res = await this.callAction(node, node.check_action, 'check');
      const value = res.ok ? jsonPath.query(res.data, node.check_action.accepted_path || '$.accepted') : false;
      if (res.ok && isYes(value)) {
        const marketingPath = node.check_action.marketing_accepted_path;
        const marketing = marketingPath && isYes(jsonPath.query(res.data, marketingPath)) ? true : undefined;
        this.recordConsent(node, 'connector', { marketing });
        return this.marketingOfferDue(node) ? this.askMarketing(node) : node.next || null;
      }
    }

    const mode = marketingMode(node);
    const offerButton = mode === 'optional' && marketingAsk(node) === 'button';
    const notice = mode === 'combined' || offerButton ? this.renderText(node.marketing_notice) : '';
    const decline = node.decline;
    this.push(
      {
        type: 'buttons',
        body: [this.renderText(node.text), notice].filter(t => t && t.trim()).join('\n\n'),
        header: node.header ? this.renderText(node.header) : undefined,
        footer: node.footer ? this.renderText(node.footer) : undefined,
        buttons: [
          { id: node.accept?.id || 'accept_terms', title: this.renderText(node.accept?.title || { [this.defaultLocale]: 'I accept' }) },
          ...(offerButton ? [this.marketingButton(node, 'accept')] : []),
          ...(decline ? [{ id: decline.id || 'decline_terms', title: this.renderText(decline.title) }] : []),
        ],
      },
      node
    );
    if (offerButton) this.marketingAsked = true;
    if (node.terms_url) this.pushText(`${this.renderText(node.terms_url_label || '')} ${node.terms_url}`.trim(), node);
    this.state.awaiting = 'consent';
    return WAIT;
  }

  /**
   * Records the terms consent. `marketing` (true/false) also records the marketing
   * consent; undefined leaves it as it is.
   */
  recordConsent(node, source, { marketing } = {}) {
    if (marketing !== undefined) this.recordMarketing(node, marketing, source === 'connector' ? 'connector' : 'flow');
    const marketingNow = this.currentMarketing();
    this.consent = { terms_version: node.terms_version || null, source, node_id: node.id };
    if (this.state) {
      this.state.consent = { terms_version: node.terms_version || null, accepted_at: this.now, source, node_id: node.id, marketing: marketingNow };
    }
    if (this.participant) {
      this.participant.consent = {
        ...(this.participant.consent || {}),
        terms_version: node.terms_version || null,
        terms_accepted_at: this.now,
      };
    }
    this.emit('consent.accepted', {
      node: node.id,
      terms_version: node.terms_version || null,
      source,
      marketing: marketingNow,
      marketing_mode: marketingMode(node),
    });
  }

  /** Marketing consent effect: applied (and `consent.marketing_changed` emitted) by the runtime. */
  recordMarketing(node, value, via = 'flow') {
    const mode = marketingMode(node);
    const at = this.now;
    this.marketingConsent = {
      value: Boolean(value),
      version: (mode === 'combined' ? node.terms_version : node.marketing_notice_version) || null,
      source: `${via}:${this.flowId || 'flow'}:${node.id}`,
      mode,
      node_id: node.id,
    };
    if (this.participant) {
      this.participant.consent = {
        ...(this.participant.consent || {}),
        marketing: Boolean(value),
        marketing_at: at,
        marketing_source: this.marketingConsent.source,
        marketing_version: this.marketingConsent.version,
        marketing_mode: mode,
      };
    }
    if (this.state) this.state.consent = { ...(this.state.consent || {}), marketing: Boolean(value) };
  }

  /** The participant's marketing consent (the run's, for chats without a participant record). */
  currentMarketing() {
    const c = this.participant ? this.participant.consent : this.state?.consent;
    return c?.marketing === true;
  }

  /**
   * A returning participant (terms accepted, no marketing consent) is offered
   * marketing again by an `optional` gate once `ask_again_after_days` have passed
   * since it was last offered or answered. Without the option: never.
   */
  marketingOfferDue(node) {
    if (marketingMode(node) !== 'optional' || !this.participant) return false;
    const days = Number(node.ask_again_after_days);
    if (!(days > 0)) return false;
    const c = this.participant.consent || {};
    if (c.marketing === true) return false;
    const last = Math.max(timeOf(c.marketing_asked_at), timeOf(c.marketing_at));
    return !last || this.now.getTime() - last >= days * 24 * 3600 * 1000;
  }

  marketingButton(node, which) {
    const question = marketingAsk(node) === 'question';
    const spec = which === 'accept' ? node.marketing_accept : node.marketing_decline;
    const defaults =
      which === 'accept'
        ? { id: 'accept_marketing', title: question ? 'Yes, please' : 'I accept + news' }
        : { id: 'decline_marketing', title: 'No, thanks' };
    return { id: spec?.id || defaults.id, title: this.renderText(spec?.title || { [this.defaultLocale]: defaults.title }) };
  }

  /** The yes/no marketing question (after acceptance, or when re-offering). Never blocks the flow. */
  askMarketing(node) {
    this.push(
      {
        type: 'buttons',
        body: this.renderText(node.marketing_notice),
        buttons: [this.marketingButton(node, 'accept'), this.marketingButton(node, 'decline')],
      },
      node
    );
    this.marketingAsked = true;
    this.recordHistory(node.id, null, 'marketing_offered');
    this.state.awaiting = 'marketing';
    return WAIT;
  }

  /** record_action, then on to `next`. */
  async finishConsentGate(node) {
    if (node.record_action) {
      // Combined/optional gates pass the marketing choice to the outside system too
      const extra = marketingMode(node) === 'none' ? {} : { marketing: this.currentMarketing() };
      await this.callAction(node, node.record_action, 'record', extra);
    }
    await this.enter(node.next);
  }

  applyAssignments(assignments) {
    for (const [key, raw] of Object.entries(assignments)) {
      // Each assignment sees the ones before it
      const view = this.view();
      const isParticipant = key.startsWith('participant.');
      const name = isParticipant ? key.slice('participant.'.length).replace(/^variables\./, '') : key;
      const current = isParticipant ? this.participantVariables()[name] : this.state.variables[name];
      let value;
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.op) {
        const operand = raw.value !== undefined ? valueTemplate.render(raw.value, view) : undefined;
        switch (raw.op) {
          case 'increment':
            value = (Number(current) || 0) + (Number(raw.by ?? operand ?? 1) || 0);
            break;
          case 'decrement':
            value = (Number(current) || 0) - (Number(raw.by ?? operand ?? 1) || 0);
            break;
          case 'append':
            value = [...(Array.isArray(current) ? current : []), operand];
            break;
          case 'unset':
            value = null;
            break;
          default:
            value = operand;
        }
      } else {
        value = valueTemplate.render(raw, view);
      }
      if (isParticipant) this.participantPatch[name] = value;
      else if (value === null) delete this.state.variables[name];
      else this.state.variables[name] = value;
    }
  }

  async callAction(node, spec, purpose = 'call', extraInputs = {}) {
    const visit = this.visit(`${node.id}:${purpose}`);
    // Inputs the node sets win over the engine's extra inputs
    const inputs = { ...extraInputs, ...valueTemplate.render(spec.inputs || {}, this.view()) };
    return this.effects.callAction({
      nodeId: node.id,
      purpose,
      connector: spec.connector,
      action: spec.action,
      inputs,
      visit,
    });
  }

  async runApiCall(node) {
    const res = await this.callAction(node, node);
    const view = this.view();

    // Mapped outputs: action.response_mapping (res.outputs) + node.outputs on the raw reply
    const outputs = { ...(res.outputs || {}) };
    for (const [variable, path] of Object.entries(node.outputs || {})) {
      try {
        outputs[variable] = typeof path === 'string' && path.startsWith('$') ? jsonPath.query(res.data, path) : valueTemplate.render(path, view);
      } catch {
        outputs[variable] = undefined;
      }
    }
    const saveAs = node.save_as || node.id;
    this.state.variables[saveAs] = {
      ok: res.ok,
      branch: res.branch,
      status: res.status,
      error: res.error ? res.error.message : null,
      ...outputs,
    };
    for (const [variable, value] of Object.entries(outputs)) {
      if (value !== undefined) this.state.variables[variable] = value;
    }
    for (const [variable, path] of Object.entries(node.participant_outputs || {})) {
      try {
        const value = typeof path === 'string' && path.startsWith('$') ? jsonPath.query(res.data, path) : outputs[path];
        if (value !== undefined) this.participantPatch[variable] = value;
      } catch {
        // ignore unmappable values
      }
    }

    // A document submission: remember the media and the outside reference
    const mediaRefs = this.mediaInputs(node, res);
    if (res.ok && node.document) {
      const ref = node.document.reference ? valueTemplate.render(node.document.reference, this.view()) : null;
      const status = node.document.status ? valueTemplate.render(node.document.status, this.view()) : 'pending';
      for (const mediaId of mediaRefs.length ? mediaRefs : [null]) {
        this.documents.push({
          media_id: mediaId,
          external_ref: ref !== undefined && ref !== null ? String(ref) : null,
          status: status || 'pending',
          data: outputs,
          node_id: node.id,
        });
      }
    }
    if (res.ok && mediaRefs.length) this.forwardedMedia.push(...mediaRefs);

    this.emit(res.ok ? 'api_call.succeeded' : 'api_call.failed', {
      node: node.id,
      connector: node.connector,
      action: node.action,
      status: res.status,
      branch: res.branch,
      latency_ms: res.latency_ms,
      result: outputs,
      error: res.error || null,
    });
    this.recordHistory(node.id, null, `api:${res.branch}`);

    if (res.ok) return node.on_success || node.next || null;
    const custom = node.branches?.[res.branch];
    if (custom) return custom;
    if (res.branch === 'timeout' && node.on_timeout) return node.on_timeout;
    return node.on_error || null;
  }

  /** Media IDs sent by an api_call (inputs that hold a collected media object or ID). */
  mediaInputs(node) {
    const refs = [];
    const collect = value => {
      if (!value) return;
      if (typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) && this.receivedMediaIds().has(value)) refs.push(value);
      else if (typeof value === 'object' && value.media_id) refs.push(value.media_id);
    };
    const rendered = valueTemplate.render(node.inputs || {}, this.view());
    Object.values(rendered || {}).forEach(collect);
    return [...new Set(refs)];
  }

  receivedMediaIds() {
    const ids = new Set(this.receivedMedia);
    for (const value of Object.values(this.state.variables || {})) {
      if (value && typeof value === 'object' && value.media_id) ids.add(value.media_id);
      if (Array.isArray(value)) value.forEach(v => v && v.media_id && ids.add(v.media_id));
    }
    return ids;
  }

  // ─── delivering input to the current node ─────────────────────────────────

  async deliver(input) {
    const node = this.nodes.get(this.state.current_node);
    if (!node) {
      await this.enter(this.def.start_node);
      return;
    }
    if (this.state.status === 'handed_off') {
      // Back from a human (handback) — continue at the handoff node's next, or start
      this.state.status = 'active';
      await this.enter(node.next || this.def.start_node);
      return;
    }

    switch (node.type) {
      case 'buttons':
      case 'list':
        return this.deliverChoice(node, input);
      case 'collect_text':
        return this.deliverText(node, input);
      case 'collect_media':
        return this.deliverMedia(node, input);
      case 'consent_gate':
        return this.deliverConsent(node, input);
      case 'ai_turn':
        return this.deliverAi(node, input);
      default:
        // A non-waiting node can only be current if the previous turn stopped on an error
        await this.enter(node.next || this.def.start_node);
    }
  }

  options(node) {
    if (node.type === 'buttons') return node.buttons || [];
    return (node.sections || []).flatMap(s => s.rows || []);
  }

  matchOption(node, input) {
    const options = this.options(node);
    if (input.kind === 'choice' && input.choice?.id) {
      const byId = options.find(o => o.id === input.choice.id);
      if (byId) return byId;
    }
    const typed = input.kind === 'text' ? input.text : null;
    if (!typed) return null;
    const normalized = normalizeKeyword(typed);
    const byAlias = options.find(o =>
      resolveList(o.aliases, this.locale, this.defaultLocale).map(normalizeKeyword).includes(normalized)
    );
    if (byAlias) return byAlias;
    if (node.accept_numbers && /^\d{1,2}$/.test(normalized)) return options[Number(normalized) - 1] || null;
    return null;
  }

  async deliverChoice(node, input) {
    const option = this.matchOption(node, input);
    if (option) {
      if (node.variable) this.state.variables[node.variable] = option.id;
      if (option.set) this.applyAssignments(option.set);
      if (option.set_locale && (this.def.locales || []).includes(option.set_locale)) {
        this.state.locale = option.set_locale;
      }
      this.emit('flow.option_selected', {
        node: node.id,
        option: option.id,
        title: resolveText(option.title, this.locale, this.defaultLocale),
        tag: option.analytics_tag || node.analytics_tag || null,
      });
      this.recordHistory(node.id, option.id, 'selected');
      await this.enter(option.next || node.next);
      return;
    }
    // Free text where a menu was expected can go to an AI step ("AI mode")
    const aiTarget = [node.on_free_text, this.def.fallback?.route_text_to].find(t => t && this.nodes.get(t)?.type === 'ai_turn');
    if (input.kind === 'text' && input.text && aiTarget && this.nodes.get(aiTarget)?.type === 'ai_turn') {
      this.recordHistory(node.id, input.text, 'routed_to_ai');
      await this.enter(aiTarget);
      if (this.state.current_node === aiTarget && this.state.awaiting === 'ai') {
        // Drop the greeting: the participant asked something, answer it
        this.messages = this.messages.filter(m => m.node !== aiTarget);
        await this.deliverAi(this.nodes.get(aiTarget), input, { returnTo: node.id });
      }
      return;
    }
    await this.reask(node, input);
  }

  validateText(node, text) {
    const v = node.validation || {};
    const value = String(text || '').trim();
    if (!value) return 'empty';
    if (v.min_length && len(value) < v.min_length) return 'too_short';
    if (v.max_length && len(value) > v.max_length) return 'too_long';
    switch (v.type) {
      case 'number':
      case 'integer': {
        const n = Number(value.replace(',', '.'));
        if (isNaN(n)) return 'not_a_number';
        if (v.type === 'integer' && !Number.isInteger(n)) return 'not_an_integer';
        if (v.min !== undefined && n < v.min) return 'too_small';
        if (v.max !== undefined && n > v.max) return 'number_too_large';
        return null;
      }
      case 'email':
        return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value) ? null : 'invalid_email';
      case 'regex':
        try {
          return new RegExp(v.pattern, v.flags || '').test(value) ? null : 'no_match';
        } catch {
          return 'bad_pattern';
        }
      default:
        return null;
    }
  }

  async deliverText(node, input) {
    const text = input.kind === 'text' ? input.text : input.kind === 'choice' ? input.choice?.title : null;
    const problem = text === null || text === undefined ? 'not_text' : this.validateText(node, text);
    if (problem) return this.reask(node, input, problem);
    let value = String(text).trim();
    if (node.validation?.type === 'number' || node.validation?.type === 'integer') value = Number(value.replace(',', '.'));
    if (node.variable) this.state.variables[node.variable] = value;
    if (node.participant_variable) this.participantPatch[node.participant_variable] = value;
    this.recordHistory(node.id, typeof value === 'string' ? value.slice(0, 200) : value, 'collected');
    await this.enter(node.next);
  }

  async deliverMedia(node, input) {
    if (input.kind !== 'media' || !input.media?.length) {
      const cancel = resolveList(node.cancel_keywords, this.locale, this.defaultLocale).map(normalizeKeyword);
      if (input.kind === 'text' && cancel.includes(normalizeKeyword(input.text)) && node.on_cancel) {
        this.recordHistory(node.id, input.text, 'cancelled');
        await this.enter(node.on_cancel);
        return;
      }
      return this.reask(node, input, 'not_media');
    }
    const maxBytes = node.max_size_mb ? node.max_size_mb * 1024 * 1024 : null;
    const accepted = [];
    let problem = null;
    for (const item of input.media) {
      if (!mimeAllowed(item.mime_type, node.allowed_types)) problem = 'type_not_allowed';
      else if (maxBytes && item.file_size && item.file_size > maxBytes) problem = 'too_large';
      else if (!item.file_id) problem = item.error === 'file_too_large' ? 'too_large' : 'not_stored';
      else accepted.push(item);
    }
    if (accepted.length === 0) return this.reask(node, input, problem || 'not_media');

    const values = accepted.map(item => ({
      media_id: String(item.file_id),
      type: item.type,
      mime_type: item.mime_type,
      filename: item.filename || null,
      size: item.file_size || null,
    }));
    this.receivedMedia.push(...values.map(v => v.media_id));
    if (node.variable) this.state.variables[node.variable] = node.multiple ? values : values[0];
    for (const v of values) this.emit('media.received', { node: node.id, media_id: v.media_id, mime_type: v.mime_type, size: v.size });
    this.recordHistory(node.id, values.map(v => v.media_id), 'media_collected');
    await this.enter(node.next);
  }

  /** Whether the input is a tap on `id` or one of the typed `aliases`. */
  matchesConsentOption(input, id, aliases) {
    if (input.kind === 'choice') return input.choice?.id === id;
    if (input.kind !== 'text') return false;
    const typed = normalizeKeyword(input.text);
    return Boolean(typed) && resolveList(aliases, this.locale, this.defaultLocale).map(normalizeKeyword).includes(typed);
  }

  async deliverConsent(node, input) {
    if (this.state.awaiting === 'marketing') return this.deliverMarketing(node, input);

    const mode = marketingMode(node);
    const ask = marketingAsk(node);
    const acceptId = node.accept?.id || 'accept_terms';
    const declineId = node.decline?.id || 'decline_terms';
    const marketingId = this.marketingButton(node, 'accept').id;
    const acceptedWithMarketing =
      mode === 'optional' && ask === 'button' && this.matchesConsentOption(input, marketingId, node.marketing_accept?.aliases);
    const accepted = acceptedWithMarketing || this.matchesConsentOption(input, acceptId, node.accept?.aliases);
    const declined = node.decline && this.matchesConsentOption(input, declineId, node.decline.aliases);

    if (accepted) {
      let marketing; // undefined: unchanged
      if (mode === 'combined') marketing = true;
      // Accepting the terms only is a "no" to marketing, but never withdraws an earlier yes
      else if (mode === 'optional' && ask === 'button') marketing = acceptedWithMarketing || (this.currentMarketing() ? undefined : false);
      this.recordConsent(node, 'flow', { marketing });
      this.recordHistory(node.id, acceptedWithMarketing ? marketingId : acceptId, acceptedWithMarketing ? 'accepted_with_marketing' : 'accepted');
      if (mode === 'optional' && ask === 'question' && !this.currentMarketing()) {
        this.askMarketing(node);
        return;
      }
      await this.finishConsentGate(node);
      return;
    }
    if (declined) {
      this.emit('consent.declined', { node: node.id, terms_version: node.terms_version || null });
      this.recordHistory(node.id, declineId, 'declined');
      if (node.decline.message) this.pushText(node.decline.message, node);
      if (node.decline.next) await this.enter(node.decline.next);
      else {
        this.state.status = 'completed';
        this.state.awaiting = null;
        this.emit('flow.completed', { node: node.id, reason: 'consent_declined' });
      }
      return;
    }
    // Anything else: the flow can't continue until the terms are accepted
    await this.reask(node, input, 'consent_required');
  }

  /**
   * Answer to the marketing question. Yes/no is recorded; anything else skips the
   * question (nothing recorded) and the flow goes on — it never blocks.
   */
  async deliverMarketing(node, input) {
    const yes = this.matchesConsentOption(input, this.marketingButton(node, 'accept').id, node.marketing_accept?.aliases);
    const no = !yes && this.matchesConsentOption(input, this.marketingButton(node, 'decline').id, node.marketing_decline?.aliases);
    if (yes || no) this.recordMarketing(node, yes, 'flow');
    this.recordHistory(node.id, input.choice?.id || null, yes ? 'marketing_granted' : no ? 'marketing_declined' : 'marketing_skipped');
    this.state.awaiting = null;
    // record_action runs once the gate is done: after this question when the terms
    // were accepted at this gate in this run, or when a re-offer got an answer
    const acceptedHere = this.state.consent?.node_id === node.id && this.state.consent?.source === 'flow';
    if (node.record_action && (yes || no || acceptedHere)) {
      await this.callAction(node, node.record_action, 'record', { marketing: this.currentMarketing() });
    }
    await this.enter(node.next);
  }

  async deliverAi(node, input, { returnTo = null } = {}) {
    // A file sent during the AI step goes to the document step, never to the LLM
    if (input.kind === 'media') {
      if (node.on_media) {
        this.recordHistory(node.id, null, 'media_redirected');
        await this.enter(node.on_media);
        const target = this.nodes.get(this.state.current_node);
        if (target?.type === 'collect_media' && this.state.awaiting === 'media') {
          this.messages = this.messages.filter(m => m.node !== target.id);
          await this.deliverMedia(target, input);
        }
        return;
      }
      return this.reask(node, input, 'media_not_expected');
    }

    const text = input.kind === 'choice' ? input.choice?.title || input.choice?.id : input.text;
    if (!text || !String(text).trim()) return this.reask(node, input, 'empty');

    const visit = this.visit(`${node.id}:ai`);
    const res = await this.effects.runAi({
      node,
      text: String(text),
      view: this.view(),
      transcript: this.state.ai?.transcript || [],
      locale: this.locale,
      visit,
      definition: this.def,
    });

    this.state.ai = this.state.ai || { turns: 0, prompt_tokens: 0, completion_tokens: 0, cost: 0, transcript: [] };
    this.state.ai.turns += 1;
    this.state.ai.prompt_tokens += res.usage?.prompt_tokens || 0;
    this.state.ai.completion_tokens += res.usage?.completion_tokens || 0;
    this.state.ai.cost += res.usage?.cost || 0;
    this.state.ai_node_turns = (this.state.ai_node_turns || 0) + 1;
    this.emit('ai_turn', {
      node: node.id,
      model: res.model || null,
      prompt_tokens: res.usage?.prompt_tokens || 0,
      completion_tokens: res.usage?.completion_tokens || 0,
      total_tokens: res.usage?.total_tokens || 0,
      cost: res.usage?.cost || 0,
      tools_used: (res.tools_used || []).map(t => ({ tool: t.tool, ok: t.ok })),
      exit: res.exit || null,
      guard: res.guard || null,
    });

    if (res.reply) this.pushRawText(res.reply, node);
    const transcript = [...(this.state.ai.transcript || []), { role: 'user', content: String(text).slice(0, 1000) }];
    if (res.reply) transcript.push({ role: 'assistant', content: res.reply.slice(0, 1000) });
    this.state.ai.transcript = transcript.slice(-MAX_TRANSCRIPT);
    this.recordHistory(node.id, String(text).slice(0, 200), res.exit ? `ai_exit:${res.exit}` : 'ai_reply');

    if (res.exit) {
      const exit = (node.exits || []).find(e => e.id === res.exit);
      // Only declared exits; the engine ignores anything else the model asks for
      if (exit?.next) {
        this.state.ai.transcript = [];
        await this.enter(exit.next === '$return' ? returnTo || node.next || this.def.start_node : exit.next);
        return;
      }
    }
    if (node.max_turns && this.state.ai_node_turns >= node.max_turns && (node.next || node.on_max_turns)) {
      await this.enter(node.on_max_turns || node.next);
    }
  }

  async reask(node, input, reason = 'unexpected_input') {
    this.state.retries = (this.state.retries || 0) + 1;
    this.emit('flow.input_invalid', { node: node.id, reason, retries: this.state.retries });
    this.recordHistory(node.id, input?.text ? String(input.text).slice(0, 200) : input?.choice?.id || input?.kind, `invalid:${reason}`);
    const maxRetries = node.max_retries ?? this.def.fallback?.max_retries ?? DEFAULT_MAX_RETRIES;
    if (this.state.retries > maxRetries) {
      const after = node.on_max_retries || this.def.fallback?.after_max_retries;
      if (after === 'handoff') {
        this.handoff = { reason: 'max_retries', node: node.id };
        this.state.status = 'handed_off';
        this.pushText(this.def.fallback?.handoff_message, node);
        this.emit('flow.handoff', { node: node.id, reason: 'max_retries' });
        return;
      }
      if (after === 'end') {
        this.state.status = 'completed';
        this.state.awaiting = null;
        this.pushText(this.def.fallback?.end_message, node);
        this.emit('flow.completed', { node: node.id, reason: 'max_retries' });
        return;
      }
      if (after && this.nodes.has(after)) {
        await this.enter(after);
        return;
      }
    }
    const message =
      (reason === 'type_not_allowed' || reason === 'too_large') && node.invalid_type_message
        ? node.invalid_type_message
        : node.invalid_message || this.def.fallback?.message;
    if (message) this.pushText(message, node);
    // Re-ask the same step
    if (node.type === 'buttons' || node.type === 'list') this.sendChoicePrompt(node);
    else if (node.type === 'consent_gate') {
      this.state.retries = this.state.retries; // keep the counter
      const saved = this.state.retries;
      await this.enterConsentGate({ ...node, skip_if_accepted: false, check_action: null });
      this.state.retries = saved;
    } else if (node.type === 'collect_text' || node.type === 'collect_media') {
      if (node.reprompt !== false) this.pushText(node.prompt || node.text, node);
    }
  }
}

const WAIT = Symbol('wait');

module.exports = { FlowEngine, initialState, scheduleStatus, mimeAllowed, marketingMode, WAITING_TYPES, PRE_CONSENT_TYPES, MARKETING_MODES };
