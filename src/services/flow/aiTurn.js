'use strict';

/**
 * ai_turn — free-text steps answered by the LLM inside a flow.
 *
 * The LLM gets: the flow's AI prompt, the node's prompt, campaign info, FAQ text,
 * the variables listed in `context_variables`, and as tools ONLY the connector
 * actions listed on the node (plus `return_to_flow`).
 *
 * Rules the engine enforces (not the prompt):
 *  - Tools: only the node's tools are offered, and any other call is refused
 *    without running. Actions that send a file can never be tools, so a
 *    document can only be submitted through collect_media + api_call.
 *  - Identity: tool inputs listed under the tool's `inputs` (e.g. the
 *    participant's phone) are filled by the engine and hidden from the model,
 *    so it can't look up someone else.
 *  - Control: the model leaves the step only through the node's declared exits
 *    (`return_to_flow`); the engine then enters the exit's node, and the
 *    consent check in FlowEngine.enter still applies.
 *  - Grounding guard: a reply may not state numbers or document statuses that
 *    no tool returned this turn (and that the FAQ/campaign text doesn't
 *    contain). A violating reply is regenerated once with a correction, then
 *    replaced by the guard's fallback message.
 */

const OpenAIService = require('../openaiService');
const connectorService = require('../connectors/connectorService');
const valueTemplate = require('../../utils/valueTemplate');
const { resolveText } = require('./locale');

const MAX_TOOL_ROUNDS = 4;
const MAX_TOOL_RESULT_CHARS = 4000;
const RETURN_TOOL = 'return_to_flow';

// Words that state a document status, per status (matched as whole words, accent-insensitive)
const DEFAULT_STATUS_TERMS = {
  validated: ['validada', 'validado', 'validadas', 'validados', 'aprovada', 'aprovado', 'aprovadas', 'aprovados', 'aceite', 'aceites', 'aceptada', 'aceptado', 'aceptadas', 'aceptados', 'validated', 'approved', 'accepted', 'validée', 'validé', 'validées', 'validés', 'approuvée', 'approuvé', 'acceptée', 'accepté'],
  rejected: ['rejeitada', 'rejeitado', 'rejeitadas', 'rejeitados', 'recusada', 'recusado', 'rechazada', 'rechazado', 'rechazadas', 'rechazados', 'rejected', 'refused', 'declined', 'refusée', 'refusé', 'refusées', 'refusés', 'rejetée', 'rejeté'],
  pending: ['pendente', 'pendentes', 'pendiente', 'pendientes', 'em análise', 'en revisión', 'pending', 'under review', 'en attente', 'en cours de validation'],
};

const safeJson = s => {
  try {
    return JSON.parse(s || '{}') || {};
  } catch {
    return {};
  }
};

const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function wordsOf(text) {
  return new Set(fold(text).split(/[^a-z0-9]+/).filter(Boolean));
}

const toolNameOf = (spec, action) =>
  String(spec.name || action.name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

/**
 * Grounding check. Returns null when the reply is fine, else a description of the problem.
 * @param {string} reply
 * @param {Object} grounding - { toolText, contextText, userText }
 * @param {Object} statusTerms - { status: [words] }
 */
function checkGrounding(reply, grounding, statusTerms = DEFAULT_STATUS_TERMS) {
  const problems = [];
  const corpus = `${grounding.toolText || ''} ${grounding.contextText || ''} ${grounding.userText || ''}`;
  const corpusNumbers = new Set((fold(corpus).match(/\d+(?:[.,]\d+)?/g) || []).map(n => n.replace(',', '.')));

  // Numbers (points, amounts, counts) must come from a tool, the context or the participant
  const lines = String(reply).split('\n');
  for (const line of lines) {
    const content = line.replace(/^\s*\d{1,2}[.)]\s+/, ''); // list numbering
    for (const n of content.match(/\d+(?:[.,]\d+)?/g) || []) {
      const normalized = n.replace(',', '.');
      if (!corpusNumbers.has(normalized) && !corpusNumbers.has(String(Number(normalized)))) {
        problems.push(`number ${n}`);
      }
    }
  }

  // Status words must match a status a tool returned, or appear verbatim in the FAQ/campaign text
  const replyWords = wordsOf(reply);
  const toolWords = wordsOf(grounding.toolText || '');
  const contextWords = wordsOf(grounding.contextText || '');
  for (const [status, terms] of Object.entries(statusTerms)) {
    const toolHasStatus = toolWords.has(fold(status)) || terms.some(t => fold(t).split(' ').every(w => toolWords.has(w)));
    for (const term of terms) {
      const parts = fold(term).split(' ');
      if (!parts.every(w => replyWords.has(w))) continue;
      if (toolHasStatus) continue;
      if (parts.every(w => contextWords.has(w))) continue;
      problems.push(`status "${term}"`);
    }
  }
  return problems.length ? [...new Set(problems)].join(', ') : null;
}

function buildSystemPrompt({ definition, node, view, locale, exits }) {
  const ai = definition.ai || {};
  const lines = [];
  if (ai.prompt) lines.push(resolveText(ai.prompt, locale, definition.default_locale));
  if (node.prompt) lines.push(resolveText(node.prompt, locale, definition.default_locale));

  const context = [];
  if (definition.campaign) context.push(`Campaign:\n${JSON.stringify(definition.campaign, null, 2)}`);
  const faq = ai.context?.faq ?? ai.faq;
  if (faq) context.push(`FAQ:\n${typeof faq === 'string' ? faq : resolveText(faq, locale, definition.default_locale)}`);
  const exposed = {};
  for (const name of [...(ai.context_variables || []), ...(node.context_variables || [])]) {
    exposed[name] = valueTemplate.lookup(view, name);
  }
  if (Object.keys(exposed).length) context.push(`Known values:\n${JSON.stringify(exposed, null, 2)}`);
  if (context.length) lines.push(context.join('\n\n'));

  lines.push(
    [
      'Rules:',
      `- Answer in the participant's language (${locale}), briefly, as a WhatsApp message (plain text, no markdown headings).`,
      '- Never state document statuses, validation results, points, amounts or prizes unless a tool returned them in this turn. If you need them, call the matching tool; if no tool can tell you, say you can\'t see it here.',
      '- You cannot accept terms, submit documents or change anything for the participant.',
      exits.length
        ? `- When the participant wants something the flow handles, call ${RETURN_TOOL} with one of these exits: ${exits.map(e => `"${e.id}" (${e.description || e.id})`).join('; ')}.`
        : '',
      '- Tools already know who the participant is; never ask for their phone number.',
    ]
      .filter(Boolean)
      .join('\n')
  );
  return lines.join('\n\n');
}

function transcriptPrompt(transcript, text) {
  const history = (transcript || [])
    .map(m => `${m.role === 'user' ? 'Participant' : 'Assistant'}: ${m.content}`)
    .join('\n');
  return `${history ? `Conversation so far:\n${history}\n\n` : ''}Participant: ${text}`;
}

/**
 * Runs one AI turn.
 * @param {Object} params
 * @param {Object} params.agent - Agent with api_key.provider populated
 * @param {Object} params.node
 * @param {Object} params.definition
 * @param {string} params.text
 * @param {Object} params.view
 * @param {Array}  params.transcript
 * @param {string} params.locale
 * @param {(ref:string) => Promise<Object|null>} params.loadConnector
 * @param {Object} [params.llm] - injectable { generateToolCompletion } for tests
 * @returns {Promise<{ reply, exit, usage, tools_used, guard, model }>}
 */
async function runAiTurn({ agent, node, definition, text, view, transcript, locale, loadConnector, llm = null }) {
  const exits = node.exits || [];
  const tools = [];
  const toolSpecs = new Map();

  for (const spec of node.tools || []) {
    const connector = await loadConnector(spec.connector);
    const action = connector ? connectorService.findAction(connector, spec.action) : null;
    if (!connector || !action || !connectorService.actionAllowedForAi(action)) continue;
    const name = toolNameOf(spec, action);
    const fixed = valueTemplate.render(spec.inputs || {}, view);
    const def = connectorService.actionAsTool(connector, action, name);
    for (const key of Object.keys(fixed)) {
      delete def.parameters.properties[key];
      def.parameters.required = def.parameters.required.filter(r => r !== key);
    }
    if (spec.description) def.description = spec.description;
    tools.push(def);
    toolSpecs.set(name, { connector, action, fixed });
  }
  if (exits.length) {
    tools.push({
      name: RETURN_TOOL,
      description: 'Hand the conversation back to the flow when the participant wants something the flow handles.',
      parameters: {
        type: 'object',
        properties: {
          exit: { type: 'string', enum: exits.map(e => e.id), description: 'Which flow step to go to' },
          message: { type: 'string', description: 'Optional short message to send before the flow continues' },
        },
        required: ['exit'],
        additionalProperties: false,
      },
    });
  }

  const model = node.model || definition.ai?.model || agent.llm_settings?.model;
  const service = llm || new OpenAIService(agent.api_key.getDecryptedKey(), agent.api_key.provider.name);
  const params = {
    temperature: node.temperature ?? definition.ai?.temperature ?? 0.3,
    max_tokens: node.max_tokens ?? definition.ai?.max_tokens ?? 500,
  };
  const baseSystem = buildSystemPrompt({ definition, node, view, locale, exits });
  const prompt = transcriptPrompt(transcript, text);
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 };
  const toolsUsed = [];
  const toolTexts = [];
  let exit = null;
  let exitMessage = null;

  const addUsage = u => {
    if (!u) return;
    usage.prompt_tokens += u.prompt_tokens || 0;
    usage.completion_tokens += u.completion_tokens || 0;
    usage.total_tokens += u.total_tokens || (u.prompt_tokens || 0) + (u.completion_tokens || 0);
    usage.cost += u.cost || 0;
  };

  const generate = async systemPrompt => {
    const rounds = [];
    const maxRounds = Math.min(node.max_tool_rounds ?? MAX_TOOL_ROUNDS, MAX_TOOL_ROUNDS);
    if (tools.length === 0) {
      const completion = await service.generateCompletion(model, prompt, params, systemPrompt);
      addUsage(completion.usage);
      return completion.content || '';
    }
    for (let round = 0; round <= maxRounds; round++) {
      const completion = await service.generateToolCompletion(model, prompt, tools, rounds, params, systemPrompt);
      addUsage(completion.usage);
      if (!completion.tool_calls?.length) return completion.content || '';
      // Last round: no more tools run, whatever the model asks for (an exit is still honoured)
      if (round === maxRounds) {
        const back = completion.tool_calls.find(c => c.name === RETURN_TOOL);
        const chosen = back && exits.find(e => e.id === safeJson(back.arguments).exit);
        if (chosen) {
          exit = chosen.id;
          toolsUsed.push({ tool: RETURN_TOOL, ok: true, exit: chosen.id });
        }
        return completion.content || '';
      }

      const results = [];
      for (const call of completion.tool_calls) {
        let args = {};
        try {
          args = JSON.parse(call.arguments || '{}');
        } catch {
          args = {};
        }
        if (call.name === RETURN_TOOL) {
          const chosen = exits.find(e => e.id === args.exit);
          if (chosen) {
            exit = chosen.id;
            exitMessage = typeof args.message === 'string' ? args.message : null;
            toolsUsed.push({ tool: RETURN_TOOL, ok: true, exit: chosen.id });
            return completion.content || '';
          }
          results.push({ id: call.id, content: JSON.stringify({ error: `Unknown exit "${args.exit}"` }), is_error: true });
          continue;
        }
        const spec = toolSpecs.get(call.name);
        if (!spec) {
          // Not one of this node's tools: refused, never executed
          toolsUsed.push({ tool: call.name, ok: false, refused: true });
          results.push({ id: call.id, content: JSON.stringify({ error: 'This tool is not available here.' }), is_error: true });
          continue;
        }
        const allowedInputs = new Set((spec.action.inputs || []).map(i => i.name));
        const inputs = { ...Object.fromEntries(Object.entries(args).filter(([k]) => allowedInputs.has(k))), ...spec.fixed };
        const res = await connectorService.executeAction(spec.connector, spec.action.name, inputs);
        const payload = res.ok ? (Object.keys(res.outputs || {}).length ? res.outputs : res.data) : { error: res.error?.message || 'failed' };
        const content = JSON.stringify(payload ?? null).slice(0, MAX_TOOL_RESULT_CHARS);
        if (res.ok) toolTexts.push(content);
        toolsUsed.push({ tool: call.name, ok: res.ok, status: res.status });
        results.push({ id: call.id, content, is_error: !res.ok });
      }
      rounds.push({ assistantMessage: completion.assistantMessage, results });
    }
    return '';
  };

  let reply = (await generate(baseSystem)).trim();
  if (exitMessage && !reply) reply = exitMessage.trim();

  // Grounding guard (also on the message sent with an exit)
  const guardCfg = definition.ai?.guard || {};
  let guard = null;
  if (reply && guardCfg.enabled !== false) {
    const faq = definition.ai?.context?.faq ?? definition.ai?.faq;
    const contextVars = {};
    for (const name of [...(definition.ai?.context_variables || []), ...(node.context_variables || [])]) {
      contextVars[name] = valueTemplate.lookup(view, name);
    }
    const grounding = {
      toolText: toolTexts.join(' '),
      contextText: [
        JSON.stringify(definition.campaign || {}),
        typeof faq === 'string' ? faq : JSON.stringify(faq || ''),
        JSON.stringify(contextVars),
        resolveText(definition.ai?.prompt, locale, definition.default_locale),
        resolveText(node.prompt, locale, definition.default_locale),
        // Earlier replies of this step passed the guard, so repeating them is fine
        (transcript || []).filter(m => m.role === 'assistant').map(m => m.content).join(' '),
      ].join(' '),
      userText: text,
    };
    const statusTerms = guardCfg.status_terms || DEFAULT_STATUS_TERMS;
    let problem = checkGrounding(reply, grounding, statusTerms);
    if (problem) {
      guard = { violation: problem, action: 'regenerated' };
      const savedExit = exit;
      const retry = (
        await generate(
          `${baseSystem}\n\nYour previous answer stated ${problem}, which no tool returned. Answer again without stating it; call a tool if one can tell you.`
        )
      ).trim();
      exit = exit || savedExit;
      problem = retry ? checkGrounding(retry, { ...grounding, toolText: toolTexts.join(' ') }, statusTerms) : 'empty';
      if (!problem) reply = retry;
      else {
        guard = { violation: problem, action: 'replaced' };
        reply = resolveText(
          guardCfg.fallback_message || node.guard_fallback_message || {
            en: "I can't confirm that here. You can check the status from the menu.",
            fr: 'Je ne peux pas le confirmer ici. Vous pouvez consulter le statut depuis le menu.',
            pt: 'Não consigo confirmar essa informação aqui. Pode consultar o estado no menu.',
            es: 'No puedo confirmar esa información aquí. Puede consultar el estado en el menú.',
          },
          locale,
          definition.default_locale
        );
      }
    }
  }

  return { reply, exit, usage, tools_used: toolsUsed, guard, model };
}

module.exports = { runAiTurn, checkGrounding, buildSystemPrompt, DEFAULT_STATUS_TERMS, RETURN_TOOL };
