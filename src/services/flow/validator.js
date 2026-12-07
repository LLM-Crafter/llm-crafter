'use strict';

/**
 * Flow definition validator. Run on every new version and before publishing.
 *
 * validate(definition, { connectors }) → { valid, errors: [...], warnings: [...] }
 * Each problem: { code, message, node?, path }
 *
 * Errors (block publishing): structure, unknown/duplicate nodes, transitions to
 * missing nodes, missing transitions, unreachable nodes, WhatsApp limit
 * violations in static text, bad templates/conditions/JSONPaths, unknown
 * connectors/actions, AI tools that aren't allowed.
 * Warnings: missing translations, limits that depend on variables, AI steps
 * without exits.
 */

const conditions = require('../../utils/conditions');
const jsonPath = require('../../utils/jsonPath');
const { assertTemplate } = require('./renderer');
const { LIMITS, len } = require('./metaLimits');
const { actionAllowedForAi } = require('../connectors/connectorService');

const NODE_TYPES = [
  'message', 'buttons', 'list', 'collect_text', 'collect_media', 'consent_gate', 'api_call',
  'show_result', 'condition', 'set_variable', 'ai_turn', 'handoff_human', 'end',
];
const MEDIA_GROUPS = ['image', 'pdf', 'document', 'video', 'audio'];
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function validate(definition, { connectors = null } = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, message, extra = {}) => errors.push({ code, message, ...extra });
  const warn = (code, message, extra = {}) => warnings.push({ code, message, ...extra });

  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    err('invalid_definition', 'The definition must be a JSON object', { path: '$' });
    return { valid: false, errors, warnings };
  }
  const d = definition;
  if (d.schema_version !== undefined && d.schema_version !== 1) {
    err('unsupported_schema_version', `schema_version ${d.schema_version} is not supported (use 1)`, { path: '$.schema_version' });
  }
  if (!Array.isArray(d.nodes) || d.nodes.length === 0) {
    err('no_nodes', 'nodes must be a non-empty array', { path: '$.nodes' });
    return { valid: false, errors, warnings };
  }

  const locales = Array.isArray(d.locales) && d.locales.length ? d.locales : [d.default_locale || 'en'];
  const defaultLocale = d.default_locale || locales[0];
  if (!locales.includes(defaultLocale)) {
    err('default_locale_not_listed', `default_locale ${defaultLocale} is not in locales`, { path: '$.default_locale' });
  }
  const strategy = d.locale_selection?.strategy || 'fixed';
  if (!['fixed', 'phone_prefix', 'participant', 'ask'].includes(strategy)) {
    err('invalid_locale_strategy', `locale_selection.strategy "${strategy}" is not supported`, { path: '$.locale_selection.strategy' });
  }
  for (const [prefix, loc] of Object.entries(d.locale_selection?.prefix_map || {})) {
    if (!/^\+\d{1,4}$/.test(prefix)) err('invalid_prefix', `Prefix "${prefix}" must look like +44`, { path: '$.locale_selection.prefix_map' });
    if (!locales.includes(loc)) err('unknown_locale', `prefix_map ${prefix} → ${loc} is not in locales`, { path: '$.locale_selection.prefix_map' });
  }

  // ── nodes ────────────────────────────────────────────────────────────────
  const byId = new Map();
  d.nodes.forEach((node, i) => {
    const path = `$.nodes[${i}]`;
    if (!node || typeof node !== 'object') return err('invalid_node', 'Node must be an object', { path });
    if (!node.id || !ID_PATTERN.test(node.id)) return err('invalid_node_id', `Node id "${node.id}" must match ${ID_PATTERN}`, { path });
    if (byId.has(node.id)) err('duplicate_node_id', `Duplicate node id "${node.id}"`, { node: node.id, path });
    if (!NODE_TYPES.includes(node.type)) err('unknown_node_type', `Unknown node type "${node.type}"`, { node: node.id, path });
    byId.set(node.id, { node, path });
  });

  const exists = id => byId.has(id);
  const target = (node, path, value, label, { required = false } = {}) => {
    if (value === undefined || value === null || value === '') {
      if (required) err('missing_transition', `${label} is required`, { node: node.id, path });
      return;
    }
    if (value === '$return' && node.type === 'ai_turn') return;
    if (!exists(value)) err('unknown_target', `${label} points to unknown node "${value}"`, { node: node.id, path });
  };

  // ── text checks ─────────────────────────────────────────────────────────
  const texts = (value, path, nodeId, { limit = null, what = 'text', required = false } = {}) => {
    if (value === undefined || value === null || value === '') {
      if (required) err('missing_text', `${what} is required`, { node: nodeId, path });
      return;
    }
    const entries = typeof value === 'string' ? [[defaultLocale, value]] : typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : null;
    if (!entries) return err('invalid_text', `${what} must be a string or a locale map`, { node: nodeId, path });
    if (typeof value === 'object') {
      for (const loc of locales) {
        if (value[loc] === undefined) warn('missing_translation', `${what} has no ${loc} text`, { node: nodeId, path });
      }
      for (const loc of Object.keys(value)) {
        if (!locales.includes(loc)) warn('unknown_locale', `${what} has text for ${loc}, which is not in locales`, { node: nodeId, path });
      }
    }
    for (const [loc, text] of entries) {
      try {
        assertTemplate(text);
      } catch (e) {
        err('invalid_template', `${what} (${loc}): ${e.message}`, { node: nodeId, path });
      }
      if (limit && len(text) > limit) {
        const dynamic = /\{\{/.test(String(text));
        (dynamic ? warn : err)(
          dynamic ? 'limit_may_be_exceeded' : 'meta_limit_exceeded',
          `${what} (${loc}) is ${len(text)} characters; WhatsApp allows ${limit}`,
          { node: nodeId, path }
        );
      }
    }
  };

  const checkCondition = (cond, path, nodeId) => {
    for (const problem of conditions.validate(cond, path)) err('invalid_condition', problem, { node: nodeId, path });
  };

  const checkJsonPaths = (mapping, path, nodeId) => {
    for (const [variable, p] of Object.entries(mapping || {})) {
      if (typeof p === 'string' && p.startsWith('$')) {
        try {
          jsonPath.assertValid(p);
        } catch (e) {
          err('invalid_jsonpath', `${variable}: ${e.message}`, { node: nodeId, path });
        }
      }
    }
  };

  const findConnector = ref => {
    if (!connectors) return undefined; // unknown (validated without DB)
    return connectors.find(c => String(c._id) === String(ref) || c.name === ref) || null;
  };

  const checkActionRef = (spec, path, nodeId, { forAi = false } = {}) => {
    if (!spec?.connector || !spec?.action) {
      err('missing_action', 'connector and action are required', { node: nodeId, path });
      return;
    }
    const connector = findConnector(spec.connector);
    if (connector === null) return err('unknown_connector', `Unknown connector "${spec.connector}"`, { node: nodeId, path });
    if (!connector) return;
    const action = (connector.actions || []).find(a => a.name === spec.action);
    if (!action) return err('unknown_action', `Connector ${connector.name} has no action "${spec.action}"`, { node: nodeId, path });
    if (forAi && !actionAllowedForAi(action)) {
      err(
        'action_not_allowed_for_ai',
        `Action ${connector.name}.${action.name} can't be an AI tool (ai_tool.enabled is off, or it sends a file — documents must go through collect_media + api_call)`,
        { node: nodeId, path }
      );
    }
  };

  const checkFreeText = (node, path) => {
    if (!node.on_free_text) return;
    target(node, path, node.on_free_text, 'on_free_text');
    if (byId.has(node.on_free_text) && byId.get(node.on_free_text).node.type !== 'ai_turn') {
      err('invalid_on_free_text', 'on_free_text must point to an ai_turn node', { node: node.id, path });
    }
  };

  // consent_gate marketing: none | combined | optional
  const checkMarketing = (node, path, id) => {
    const mode = node.marketing ?? 'none';
    if (node.check_action?.marketing_accepted_path) {
      try {
        jsonPath.assertValid(node.check_action.marketing_accepted_path);
      } catch (e) {
        err('invalid_jsonpath', `check_action.marketing_accepted_path: ${e.message}`, { node: id, path });
      }
    }
    if (node.ask_again_after_days !== undefined && node.ask_again_after_days !== null) {
      if (!(Number.isInteger(node.ask_again_after_days) && node.ask_again_after_days >= 1)) {
        err('invalid_number', 'ask_again_after_days must be a whole number ≥ 1', { node: id, path });
      } else if (mode !== 'optional') {
        warn('marketing_option_ignored', 'ask_again_after_days only applies to marketing: "optional"', { node: id, path });
      }
    }
    if (!['none', 'combined', 'optional'].includes(mode)) {
      return err('invalid_marketing_mode', `marketing "${mode}" must be none, combined or optional`, { node: id, path });
    }
    if (mode === 'none') return;

    const ask = node.marketing_ask ?? 'button';
    if (mode === 'optional' && !['button', 'question'].includes(ask)) {
      err('invalid_marketing_ask', `marketing_ask "${ask}" must be button or question`, { node: id, path });
    }
    const noticeInBody = mode === 'combined' || ask === 'button';
    const noticeRequired = mode === 'combined' || ask === 'question';
    if (noticeRequired && !node.marketing_notice) {
      err(
        'missing_marketing_notice',
        mode === 'combined'
          ? 'marketing: "combined" needs a marketing_notice: the accept button records marketing consent, so the message must say so'
          : 'marketing_ask: "question" needs a marketing_notice (the question text)',
        { node: id, path }
      );
    } else if (!node.marketing_notice) {
      warn('missing_marketing_notice', 'marketing: "optional" without a marketing_notice; only the button title explains what the participant agrees to', { node: id, path });
    }
    texts(node.marketing_notice, `${path}.marketing_notice`, id, { limit: LIMITS.INTERACTIVE_BODY, what: 'marketing_notice' });
    // The notice goes in the same message as the terms text
    if (noticeInBody && node.marketing_notice && node.text) {
      const pick = (v, loc) => (typeof v === 'string' ? v : (v && (v[loc] ?? v[defaultLocale])) || '');
      for (const loc of locales.length ? locales : [defaultLocale]) {
        const body = `${pick(node.text, loc)}\n\n${pick(node.marketing_notice, loc)}`;
        if (len(body) > LIMITS.INTERACTIVE_BODY && !/\{\{/.test(body)) {
          err('meta_limit_exceeded', `terms text + marketing_notice (${loc}) is ${len(body)} characters; WhatsApp allows ${LIMITS.INTERACTIVE_BODY}`, { node: id, path });
        }
      }
    }
    if (mode === 'optional') {
      if (!node.marketing_notice_version) warn('missing_marketing_notice_version', 'marketing consent is recorded without a version (set marketing_notice_version)', { node: id, path });
      texts(node.marketing_accept?.title, `${path}.marketing_accept.title`, id, { limit: LIMITS.BUTTON_TITLE, what: 'marketing accept button title' });
      texts(node.marketing_decline?.title, `${path}.marketing_decline.title`, id, { limit: LIMITS.BUTTON_TITLE, what: 'marketing decline button title' });
      const ids = [node.accept?.id || 'accept_terms', node.marketing_accept?.id || 'accept_marketing'];
      if (ask === 'button' && node.decline) ids.push(node.decline.id || 'decline_terms');
      if (ask === 'question') ids.splice(0, 2, node.marketing_accept?.id || 'accept_marketing', node.marketing_decline?.id || 'decline_marketing');
      for (const b of ids) if (!ID_PATTERN.test(b)) err('invalid_option_id', `Button id "${b}" must match ${ID_PATTERN}`, { node: id, path });
      if (new Set(ids).size !== ids.length) err('duplicate_option_id', `consent_gate button ids must differ (${ids.join(', ')})`, { node: id, path });
    }
  };

  for (const [id, { node, path }] of byId) {
    // Texts every node type may carry
    texts(node.invalid_message, `${path}.invalid_message`, id, { limit: LIMITS.TEXT_BODY, what: 'invalid_message' });
    texts(node.invalid_type_message, `${path}.invalid_type_message`, id, { limit: LIMITS.TEXT_BODY, what: 'invalid_type_message' });
    if (node.on_max_retries && !['handoff', 'end'].includes(node.on_max_retries) && !['collect_text', 'collect_media'].includes(node.type)) {
      target(node, path, node.on_max_retries, 'on_max_retries');
    }
    for (const key of ['max_retries', 'max_turns']) {
      if (node[key] !== undefined && !(Number.isInteger(node[key]) && node[key] >= 0)) {
        err('invalid_number', `${key} must be a whole number ≥ 0`, { node: id, path });
      }
    }
    switch (node.type) {
      case 'message':
        texts(node.text, `${path}.text`, id, { limit: node.media ? LIMITS.MEDIA_CAPTION : LIMITS.TEXT_BODY, required: !node.media });
        if (node.media && !node.media.url) err('missing_media_url', 'media.url is required', { node: id, path });
        target(node, path, node.next, 'next', { required: true });
        break;

      case 'show_result':
        texts(node.text, `${path}.text`, id, { limit: LIMITS.TEXT_BODY, required: true });
        target(node, path, node.next, 'next', { required: true });
        break;

      case 'buttons': {
        texts(node.text || node.body, `${path}.text`, id, { limit: LIMITS.INTERACTIVE_BODY, required: true, what: 'body' });
        texts(node.header, `${path}.header`, id, { limit: LIMITS.HEADER_TEXT, what: 'header' });
        texts(node.footer, `${path}.footer`, id, { limit: LIMITS.FOOTER_TEXT, what: 'footer' });
        const buttons = node.buttons || [];
        if (buttons.length < 1 || buttons.length > LIMITS.MAX_BUTTONS) {
          err('meta_limit_exceeded', `${buttons.length} buttons; WhatsApp allows 1–${LIMITS.MAX_BUTTONS}`, { node: id, path });
        }
        const ids = new Set();
        buttons.forEach((b, i) => {
          const bp = `${path}.buttons[${i}]`;
          if (!b.id || !ID_PATTERN.test(b.id)) err('invalid_option_id', `Button id "${b.id}" must match ${ID_PATTERN}`, { node: id, path: bp });
          if (ids.has(b.id)) err('duplicate_option_id', `Duplicate button id "${b.id}"`, { node: id, path: bp });
          ids.add(b.id);
          texts(b.title, `${bp}.title`, id, { limit: LIMITS.BUTTON_TITLE, required: true, what: 'button title' });
          target(node, bp, b.next || node.next, `button "${b.id}" next`, { required: true });
          if (b.set_locale && !locales.includes(b.set_locale)) err('unknown_locale', `set_locale ${b.set_locale} is not in locales`, { node: id, path: bp });
        });
        checkFreeText(node, path);
        break;
      }

      case 'list': {
        texts(node.text || node.body, `${path}.text`, id, { limit: LIMITS.INTERACTIVE_BODY, required: true, what: 'body' });
        texts(node.header, `${path}.header`, id, { limit: LIMITS.HEADER_TEXT, what: 'header' });
        texts(node.footer, `${path}.footer`, id, { limit: LIMITS.FOOTER_TEXT, what: 'footer' });
        texts(node.button_label, `${path}.button_label`, id, { limit: LIMITS.LIST_BUTTON_LABEL, required: true, what: 'list button label' });
        const sections = node.sections || [];
        const rows = sections.flatMap(s => s.rows || []);
        if (sections.length < 1 || sections.length > LIMITS.MAX_LIST_SECTIONS) {
          err('meta_limit_exceeded', `${sections.length} sections; WhatsApp allows 1–${LIMITS.MAX_LIST_SECTIONS}`, { node: id, path });
        }
        if (rows.length < 1 || rows.length > LIMITS.MAX_LIST_ROWS) {
          err('meta_limit_exceeded', `${rows.length} rows; WhatsApp allows 1–${LIMITS.MAX_LIST_ROWS}`, { node: id, path });
        }
        if (sections.length > 1 && sections.some(s => !s.title)) {
          err('missing_text', 'Every section needs a title when a list has several sections', { node: id, path });
        }
        const ids = new Set();
        sections.forEach((s, si) => {
          texts(s.title, `${path}.sections[${si}].title`, id, { limit: LIMITS.LIST_SECTION_TITLE, what: 'section title' });
          (s.rows || []).forEach((r, ri) => {
            const rp = `${path}.sections[${si}].rows[${ri}]`;
            if (!r.id || !ID_PATTERN.test(r.id)) err('invalid_option_id', `Row id "${r.id}" must match ${ID_PATTERN}`, { node: id, path: rp });
            if (ids.has(r.id)) err('duplicate_option_id', `Duplicate row id "${r.id}"`, { node: id, path: rp });
            ids.add(r.id);
            texts(r.title, `${rp}.title`, id, { limit: LIMITS.LIST_ROW_TITLE, required: true, what: 'row title' });
            texts(r.description, `${rp}.description`, id, { limit: LIMITS.LIST_ROW_DESCRIPTION, what: 'row description' });
            target(node, rp, r.next || node.next, `row "${r.id}" next`, { required: true });
            if (r.set_locale && !locales.includes(r.set_locale)) err('unknown_locale', `set_locale ${r.set_locale} is not in locales`, { node: id, path: rp });
          });
        });
        checkFreeText(node, path);
        break;
      }

      case 'collect_text':
        texts(node.prompt || node.text, `${path}.prompt`, id, { limit: LIMITS.TEXT_BODY, required: true, what: 'prompt' });
        if (!node.variable && !node.participant_variable) err('missing_variable', 'collect_text needs variable', { node: id, path });
        if (node.validation?.type === 'regex') {
          try {
            new RegExp(node.validation.pattern, node.validation.flags || '');
          } catch (e) {
            err('invalid_regex', `validation.pattern: ${e.message}`, { node: id, path });
          }
        }
        if (node.validation?.type && !['regex', 'email', 'number', 'integer', 'text'].includes(node.validation.type)) {
          err('invalid_validation', `validation.type "${node.validation.type}" is not supported`, { node: id, path });
        }
        target(node, path, node.next, 'next', { required: true });
        if (node.on_max_retries && !['handoff', 'end'].includes(node.on_max_retries)) target(node, path, node.on_max_retries, 'on_max_retries');
        break;

      case 'collect_media':
        texts(node.prompt || node.text, `${path}.prompt`, id, { limit: LIMITS.TEXT_BODY, required: true, what: 'prompt' });
        if (!node.variable) err('missing_variable', 'collect_media needs variable', { node: id, path });
        for (const t of node.allowed_types || []) {
          if (!MEDIA_GROUPS.includes(t) && !/^[a-z]+\/[a-z0-9.+*-]+$/i.test(t)) {
            err('invalid_media_type', `allowed_types "${t}" is not a type group (${MEDIA_GROUPS.join(', ')}) or MIME type`, { node: id, path });
          }
        }
        if (node.max_size_mb !== undefined && !(node.max_size_mb > 0 && node.max_size_mb <= 100)) {
          err('invalid_max_size', 'max_size_mb must be between 0 and 100', { node: id, path });
        }
        target(node, path, node.next, 'next', { required: true });
        if (node.on_cancel) target(node, path, node.on_cancel, 'on_cancel');
        if (node.on_max_retries && !['handoff', 'end'].includes(node.on_max_retries)) target(node, path, node.on_max_retries, 'on_max_retries');
        break;

      case 'consent_gate':
        texts(node.text, `${path}.text`, id, { limit: LIMITS.INTERACTIVE_BODY, required: true, what: 'terms text' });
        texts(node.accept?.title || 'I accept', `${path}.accept.title`, id, { limit: LIMITS.BUTTON_TITLE, what: 'accept button title' });
        texts(node.terms_url_label, `${path}.terms_url_label`, id, { limit: LIMITS.TEXT_BODY, what: 'terms_url_label' });
        if (node.check_action?.accepted_path) {
          try {
            jsonPath.assertValid(node.check_action.accepted_path);
          } catch (e) {
            err('invalid_jsonpath', `check_action.accepted_path: ${e.message}`, { node: id, path });
          }
        }
        if (node.decline) {
          texts(node.decline.message, `${path}.decline.message`, id, { limit: LIMITS.TEXT_BODY, what: 'decline.message' });
          texts(node.decline.title, `${path}.decline.title`, id, { limit: LIMITS.BUTTON_TITLE, required: true, what: 'decline button title' });
          if (node.decline.next) target(node, path, node.decline.next, 'decline.next');
        }
        if (!node.terms_version) warn('missing_terms_version', 'consent_gate has no terms_version; consent is recorded without a version', { node: id, path });
        checkMarketing(node, path, id);
        target(node, path, node.next, 'next', { required: true });
        if (node.check_action) checkActionRef(node.check_action, `${path}.check_action`, id);
        if (node.record_action) checkActionRef(node.record_action, `${path}.record_action`, id);
        break;

      case 'api_call':
        checkActionRef(node, path, id);
        if (node.document !== undefined && (typeof node.document !== 'object' || node.document === null)) {
          err('invalid_document', 'document must be an object ({ reference, status })', { node: id, path });
        }
        checkJsonPaths(node.outputs, `${path}.outputs`, id);
        checkJsonPaths(node.participant_outputs, `${path}.participant_outputs`, id);
        target(node, path, node.on_success || node.next, 'on_success', { required: true });
        target(node, path, node.on_error, 'on_error', { required: true });
        if (node.on_timeout) target(node, path, node.on_timeout, 'on_timeout');
        for (const [branch, to] of Object.entries(node.branches || {})) target(node, path, to, `branches.${branch}`);
        break;

      case 'condition':
        (node.branches || []).forEach((b, i) => {
          checkCondition(b.when, `${path}.branches[${i}].when`, id);
          target(node, `${path}.branches[${i}]`, b.next, `branches[${i}].next`, { required: true });
        });
        target(node, path, node.else, 'else', { required: true });
        break;

      case 'set_variable':
        if (!node.set || typeof node.set !== 'object') err('missing_assignments', 'set_variable needs "set"', { node: id, path });
        target(node, path, node.next, 'next', { required: true });
        break;

      case 'ai_turn': {
        texts(node.greeting, `${path}.greeting`, id, { limit: LIMITS.TEXT_BODY, what: 'greeting' });
        (node.tools || []).forEach((t, i) => checkActionRef(t, `${path}.tools[${i}]`, id, { forAi: true }));
        const exitIds = new Set();
        (node.exits || []).forEach((e, i) => {
          if (!e.id || !ID_PATTERN.test(e.id)) err('invalid_exit_id', `Exit id "${e.id}" must match ${ID_PATTERN}`, { node: id, path: `${path}.exits[${i}]` });
          if (exitIds.has(e.id)) err('duplicate_exit_id', `Duplicate exit id "${e.id}"`, { node: id, path: `${path}.exits[${i}]` });
          exitIds.add(e.id);
          target(node, `${path}.exits[${i}]`, e.next, `exit "${e.id}" next`, { required: true });
        });
        if (!(node.exits || []).length) warn('ai_without_exits', 'ai_turn has no exits; the participant can only leave it with a global keyword', { node: id, path });
        if (node.on_media) {
          target(node, path, node.on_media, 'on_media');
          if (byId.get(node.on_media)?.node.type !== 'collect_media') {
            err('invalid_on_media', 'on_media must point to a collect_media node', { node: id, path });
          }
        }
        if (node.next) target(node, path, node.next, 'next');
        if (node.on_max_turns) target(node, path, node.on_max_turns, 'on_max_turns');
        break;
      }

      case 'handoff_human':
        texts(node.message, `${path}.message`, id, { limit: LIMITS.TEXT_BODY, what: 'message' });
        if (node.next) target(node, path, node.next, 'next');
        break;

      case 'end':
        texts(node.message, `${path}.message`, id, { limit: LIMITS.TEXT_BODY, what: 'message' });
        if (node.on_next_message && !['restart', 'ignore'].includes(node.on_next_message)) {
          const m = /^goto:(.+)$/.exec(node.on_next_message);
          if (!m) err('invalid_on_next_message', 'on_next_message must be restart, ignore or goto:<node>', { node: id, path });
          else target(node, path, m[1], 'on_next_message');
        }
        break;

      default:
        break;
    }
  }

  // ── flow-level ───────────────────────────────────────────────────────────
  if (!d.start_node) err('missing_start_node', 'start_node is required', { path: '$.start_node' });
  else if (!exists(d.start_node)) err('unknown_target', `start_node "${d.start_node}" is not a node`, { path: '$.start_node' });

  const entryPoints = new Set([d.start_node]);
  (d.global_keywords || []).forEach((kw, i) => {
    const path = `$.global_keywords[${i}]`;
    if (!kw.goto || !exists(kw.goto)) err('unknown_target', `global keyword goto "${kw.goto}" is not a node`, { path });
    else entryPoints.add(kw.goto);
    if (!kw.keywords && !kw.payloads) err('missing_keywords', 'global keyword needs keywords or payloads', { path });
  });
  if (d.fallback?.after_max_retries && !['handoff', 'end'].includes(d.fallback.after_max_retries)) {
    if (!exists(d.fallback.after_max_retries)) err('unknown_target', 'fallback.after_max_retries is not a node', { path: '$.fallback' });
    else entryPoints.add(d.fallback.after_max_retries);
  }
  if (d.fallback?.route_text_to) {
    if (byId.get(d.fallback.route_text_to)?.node.type !== 'ai_turn') err('invalid_route_text_to', 'fallback.route_text_to must be an ai_turn node', { path: '$.fallback' });
    else entryPoints.add(d.fallback.route_text_to);
  }
  for (const key of ['message', 'handoff_message', 'end_message', 'error_message']) {
    texts(d.fallback?.[key], `$.fallback.${key}`, null, { limit: LIMITS.TEXT_BODY, what: `fallback.${key}` });
  }

  if (d.schedule) {
    const from = d.schedule.active_from ? new Date(d.schedule.active_from) : null;
    const to = d.schedule.active_to ? new Date(d.schedule.active_to) : null;
    if (from && isNaN(from)) err('invalid_date', 'schedule.active_from is not a date', { path: '$.schedule' });
    if (to && isNaN(to)) err('invalid_date', 'schedule.active_to is not a date', { path: '$.schedule' });
    if (from && to && from >= to) err('invalid_schedule', 'schedule.active_from must be before active_to', { path: '$.schedule' });
    texts(d.schedule.closed_message, '$.schedule.closed_message', null, { limit: LIMITS.TEXT_BODY, required: true, what: 'schedule.closed_message' });
    texts(d.schedule.before_start_message, '$.schedule.before_start_message', null, { limit: LIMITS.TEXT_BODY, what: 'schedule.before_start_message' });
  }
  if (d.session) {
    if (d.session.expiry_minutes !== undefined && !(d.session.expiry_minutes >= 1)) err('invalid_session', 'session.expiry_minutes must be ≥ 1', { path: '$.session' });
    if (d.session.on_expiry && !['resume', 'restart'].includes(d.session.on_expiry)) err('invalid_session', 'session.on_expiry must be resume or restart', { path: '$.session' });
    for (const key of ['resume_message', 'restart_message', 'expired_message']) {
      texts(d.session[key], `$.session.${key}`, null, { limit: LIMITS.TEXT_BODY, what: `session.${key}` });
    }
    if (d.session.expired_message && d.session.expiry_minutes >= 1440) {
      warn('expired_message_outside_window', 'session.expired_message is sent when the session expires; at 24 h or more after the last message WhatsApp no longer allows free-form messages, so it will fail', { path: '$.session' });
    }
  }
  if (d.media?.retention_days !== undefined && !(d.media.retention_days >= 1)) err('invalid_media', 'media.retention_days must be ≥ 1', { path: '$.media' });

  (d.triggers || []).forEach((rule, i) => {
    const path = `$.triggers[${i}]`;
    if (rule.when !== undefined) checkCondition(rule.when, `${path}.when`, null);
    if (!rule.send_template && !rule.set_variables) err('empty_trigger', 'trigger needs send_template or set_variables', { path });
    if (rule.send_template && !(rule.send_template.template_id || (rule.send_template.name && rule.send_template.language))) {
      err('invalid_trigger_template', 'send_template needs template_id, or name and language', { path });
    }
  });

  // ── reachability ─────────────────────────────────────────────────────────
  const edges = node => {
    const out = [];
    const add = v => v && v !== '$return' && out.push(v);
    ['next', 'else', 'on_success', 'on_error', 'on_timeout', 'on_cancel', 'on_media', 'on_free_text', 'on_max_turns'].forEach(k => add(node[k]));
    if (node.on_max_retries && !['handoff', 'end'].includes(node.on_max_retries)) add(node.on_max_retries);
    (node.buttons || []).forEach(b => add(b.next));
    (node.sections || []).forEach(s => (s.rows || []).forEach(r => add(r.next)));
    (node.branches && Array.isArray(node.branches) ? node.branches : []).forEach(b => add(b.next));
    if (node.branches && !Array.isArray(node.branches)) Object.values(node.branches).forEach(add);
    (node.exits || []).forEach(e => add(e.next));
    if (node.decline?.next) add(node.decline.next);
    const m = /^goto:(.+)$/.exec(node.on_next_message || '');
    if (m) add(m[1]);
    return out;
  };
  const seen = new Set();
  const queue = [...entryPoints].filter(exists);
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of edges(byId.get(id).node)) if (exists(next) && !seen.has(next)) queue.push(next);
  }
  for (const [id, { path }] of byId) {
    if (!seen.has(id)) err('unreachable_node', `Node "${id}" can't be reached from start_node or a global keyword`, { node: id, path });
  }

  return { valid: errors.length === 0, errors, warnings };
}

module.exports = { validate, NODE_TYPES };
