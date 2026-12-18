// Small agent graph — multi-role orchestrator for chatbot agents.
//
// When agent.config.enable_small_agent_graph === true the ReAct loop is replaced by:
//
//   skill selection → [Jev gate] → planner ⇄ tools → responder → [Jev pre-check] → critic → (one revision)
//
//   - Skills   (optional) load the task instructions this turn needs (see skills.js).
//   - Planner  decides which tools to run (see planner.js). No user-facing text.
//   - Responder writes the reply from the conversation and tool results.
//   - Critic   approves the draft or lists concrete issues; on rejection the
//              responder revises once using those issues. The revision is not
//              re-checked, to bound latency.
//
// Streaming and non-streaming share this one code path: without a
// streamCallback nothing is streamed. A draft that still has to pass the
// critic is buffered; with no critic it streams straight to the client.
// The result has the same shape as agentService.executeAgentReasoning.
//
// Early responder: with config.graph_responder_funnel_state === false the
// responder prompt no longer depends on the planner's last round. The responder
// then starts as soon as a tool batch finishes, while the planner decides
// whether it needs more tools. If it doesn't (the usual case) the early reply
// is kept; if it does, the reply is discarded and the loop continues.

const OpenAIService = require('../openaiService');
const procedureService = require('../procedureService');
const jevService = require('../jevService');
const prompts = require('./prompts');
const { planAndAct } = require('./planner');
const { activateSkills } = require('./skills');
const {
  newUsage,
  accumulateUsage,
  getGraphModel,
  getGraphParameters,
  createStatusEmitter,
} = require('./shared');
const { createTurnClock, createStepLog } = require('../../utils/turnClock');

const EMPTY_REPLY =
  "I apologize, but I wasn't able to complete your request within the allowed processing time. Please try rephrasing your request.";
const ERROR_REPLY = "I'm sorry, something went wrong while processing your request. Please try again.";

/**
 * @param {Object} service        - agentService (context building and tool helpers)
 * @param {Object} agent          - populated Agent document
 * @param {Object} conversation   - Conversation document
 * @param {Object} dynamicContext - per-request dynamic context
 * @param {Object} [options]
 * @param {Object}   [options.cancellationToken] - { cancelled } set when a newer message arrives
 * @param {Function} [options.streamCallback]    - receives reply text chunks
 * @param {Function} [options.statusCallback]    - receives { stage } progress events
 * @param {Object}   [options.clock]             - turn clock (utils/turnClock); step timings count from its start
 * @param {Promise}  [options.languageReady]     - resolves once conversation.current_turn_language is set for
 *                                                 this turn; never rejects. Only the responder and critic wait for it.
 * @returns {Promise<{content: string, thinking_process: Array, tools_used: Array, token_usage: Object}>}
 */
async function runAgentGraph(service, agent, conversation, dynamicContext = {}, options = {}) {
  const { cancellationToken = null, streamCallback = null, statusCallback = null } = options;
  const clock = options.clock || createTurnClock();

  const ctx = {
    service,
    agent,
    conversation,
    dynamicContext: dynamicContext || {},
    cancellationToken,
    streaming: !!streamCallback,
    clock,
    languageReady: options.languageReady || Promise.resolve(),
    thinking: createStepLog(clock),
    toolsUsed: [],
    discardedReplies: [],
    usage: newUsage(),
    emitStatus: createStatusEmitter(statusCallback),
    toolResultForPrompt: (toolName, result) => service.getToolResultForPrompt(toolName, result),
  };

  // Everything already sent to the client. The saved message must match it.
  let delivered = '';
  const deliver = text => {
    if (streamCallback && text) {
      streamCallback(text);
      delivered += text;
    }
  };

  let early = null;
  let cancelled = false;
  const discardEarly = reason => {
    if (early) {
      early.discard(reason);
      early = null;
    }
  };

  try {
    ctx.openai = new OpenAIService(agent.api_key.getDecryptedKey(), agent.api_key.provider.name);
    ctx.context = service.buildAgentContext(agent, conversation);
    const routingPromise = startResponderRouting(ctx);
    let modelPromise = null;
    const getResponderModel = () => (modelPromise ||= resolveResponderModel(ctx, routingPromise));

    await activateSkills(ctx);

    const hooks = startsResponderEarly(agent)
      ? {
        beforeNextRound: () => {
          early = startEarlyResponder(ctx, getResponderModel);
        },
        moreToolsRequested: round => discardEarly(`Planner round ${round} asked for more tools; the early reply was discarded.`),
      }
      : {};

    const { funnelState, handoff } = await planAndAct(ctx, hooks);
    if (handoff) {
      discardEarly('A human handoff was requested; the early reply was discarded.');
      deliver(handoff.content);
      return handoff;
    }

    const responderModel = await getResponderModel();
    await ctx.languageReady;
    const runCritic = shouldRunCritic(ctx, funnelState);

    ctx.emitStatus('writing');
    let draft;
    if (early) {
      const kept = early;
      early = null;
      draft = await kept.keep(ctx.streaming && !runCritic ? deliver : null, funnelState);
    } else {
      draft = await respond(ctx, responderModel, funnelState, {
        onChunk: !runCritic && ctx.streaming ? deliver : null,
      });
    }

    let finalResponse = draft;
    if (runCritic && draft) {
      const verdict = await critique(ctx, draft, { onApproved: () => deliver(draft) });
      if (!verdict.approved) {
        finalResponse = await revise(ctx, responderModel, funnelState, draft, verdict, deliver);
      }
    }

    if (!finalResponse) {
      finalResponse = EMPTY_REPLY;
    }
    if (!delivered) {
      deliver(finalResponse);
    }

    return {
      content: finalResponse,
      thinking_process: ctx.thinking,
      tools_used: ctx.toolsUsed,
      token_usage: ctx.usage,
    };
  } catch (error) {
    // A newer message superseded this turn; the caller drops it silently.
    if (error.code === 'EXECUTION_CANCELLED') {
      cancelled = true;
      throw error;
    }

    console.error('[Graph] agent graph failed:', error);
    ctx.thinking.push({ step: 'graph_error', reasoning: `Graph pipeline error: ${error.message}` });
    if (!delivered) {
      deliver(ERROR_REPLY);
    }
    return {
      content: delivered || ERROR_REPLY,
      thinking_process: ctx.thinking,
      tools_used: ctx.toolsUsed,
      token_usage: ctx.usage,
    };
  } finally {
    // A cancelled turn is not saved, so it doesn't wait for its discarded replies.
    if (!cancelled) {
      discardEarly('The turn ended before the early reply was used; it was discarded.');
      await settleDiscardedReplies(ctx);
    }
  }
}

// ---- Responder ------------------------------------------------------------------

async function respond(ctx, model, funnelState, { onChunk = null, revision = null } = {}) {
  const startedMs = ctx.clock.elapsed();
  const llm = await callResponder(ctx, model, funnelState, ctx.toolsUsed, { onChunk, revision });
  return recordResponder(ctx, llm, model, funnelState, { revision, startedMs });
}

/**
 * Send the responder request. No side effects on ctx: the prompt is built from the
 * arguments before the request starts, so later changes to ctx can't reach it.
 */
function callResponder(ctx, model, funnelState, toolResults, { onChunk = null, revision = null } = {}) {
  const { openai, agent, conversation } = ctx;
  const promptFunnelState = agent.config?.graph_responder_funnel_state === false ? null : funnelState;
  const systemPrompt = prompts.responderSystemPrompt(agent, ctx.dynamicContext, conversation.current_turn_language);
  const userPrompt = prompts.responderUserPrompt(ctx.context, toolResults, promptFunnelState, {
    toolResultForPrompt: ctx.toolResultForPrompt,
    revision,
  });
  const extraOptions = { prompt_cache_key: `agent_graph_responder_${agent._id}` };
  const parameters = getGraphParameters(agent, 'responder');

  return onChunk
    ? openai.generateStreamingCompletion(model, userPrompt, parameters, systemPrompt, onChunk, null, extraOptions)
    : openai.generateCompletion(model, userPrompt, parameters, systemPrompt, null, extraOptions);
}

function recordResponder(ctx, llm, model, funnelState, { revision = null, early = false, startedMs }) {
  accumulateUsage(ctx.usage, llm.usage);

  const content = llm.content || '';
  const startedEarly = early ? ' Started while the planner was still running.' : '';
  ctx.thinking.push({
    step: revision ? 'responder_revision' : 'responder',
    reasoning: `${revision ? 'Revised' : 'Generated'} user-facing reply (${content.length} chars, model=${model}) in funnel state "${funnelState}".${startedEarly}`,
    ...ctx.clock.since(startedMs),
  });
  console.log(`[Graph Responder] ${revision ? 'Revised' : 'Generated'} ${content.length} char reply (model=${model})${early ? ' early' : ''}.`);
  return content;
}

// ---- Early responder ------------------------------------------------------------

/**
 * Only when the funnel state is left out of the responder prompt: then nothing the
 * planner's next round returns can change the prompt, except asking for more tools.
 */
function startsResponderEarly(agent) {
  return agent.config?.graph_responder_funnel_state === false;
}

/**
 * Start the responder for the tool results collected so far.
 *
 * The request uses the same mode as the normal responder would: it streams only
 * when the critic is disabled, and then its chunks are held until keep(). keep()
 * passes the deliver function to use, or null when nothing may be sent yet.
 *
 * Providers offer no way to cancel a request, so a discarded reply runs to the
 * end and its tokens are still counted before the turn is saved.
 */
function startEarlyResponder(ctx, getResponderModel) {
  // The inputs are final at this point: the request waits for the language, skills
  // were selected before the planner, and tool results only change if the planner
  // asks for more tools, which discards this reply.
  const toolResults = ctx.toolsUsed.slice();
  const stream = ctx.streaming && ctx.agent.config?.graph_enable_critic === false;
  let discarded = false;
  let startedMs = null;
  let release = null;
  const held = [];
  const onChunk = stream
    ? chunk => (release ? release(chunk) : held.push(chunk))
    : null;

  const request = (async () => {
    const [model] = await Promise.all([getResponderModel(), ctx.languageReady]);
    if (discarded) {
      return null;
    }
    startedMs = ctx.clock.elapsed();
    const llm = await callResponder(ctx, model, null, toolResults, { onChunk });
    return { model, llm };
  })();
  // A discarded reply's failure must not surface as an unhandled rejection.
  request.catch(() => {});

  return {
    discard(reason) {
      discarded = true;
      // A request already sent runs to the end; its duration is set when it does.
      const entry = { step: 'responder_discarded', reasoning: reason, started_ms: startedMs ?? ctx.clock.elapsed() };
      ctx.thinking.push(entry);
      ctx.discardedReplies.push(request.then(result => {
        if (result) {
          accumulateUsage(ctx.usage, result.llm.usage);
          entry.duration_ms = ctx.clock.elapsed() - entry.started_ms;
        }
      }, () => {}));
      console.log(`[Graph Responder] ${reason}`);
    },

    async keep(deliver, funnelState) {
      if (deliver && stream) {
        held.splice(0).forEach(chunk => deliver(chunk));
        release = deliver;
      }
      const { model, llm } = await request;
      return recordResponder(ctx, llm, model, funnelState, { early: true, startedMs });
    },
  };
}

/** Wait for discarded early replies, so their tokens are in the usage that gets saved. */
async function settleDiscardedReplies(ctx) {
  if (ctx.discardedReplies.length > 0) {
    await Promise.all(ctx.discardedReplies.splice(0));
  }
}

/** Kick off Jev responder routing early so it overlaps with the planner. */
function startResponderRouting(ctx) {
  const { agent, context } = ctx;
  if (!jevService.isEnabled(agent, 'responder_routing')) {
    return null;
  }
  const startedMs = ctx.clock.elapsed();
  return jevService.routeResponder(agent, { conversationHistory: context.conversation_history })
    .then(route => route && { ...route, timing: ctx.clock.since(startedMs) });
}

async function resolveResponderModel(ctx, routingPromise) {
  const { agent } = ctx;
  const defaultModel = getGraphModel(agent, 'responder');
  const route = routingPromise ? await routingPromise : null;
  if (!route) {
    return defaultModel;
  }

  accumulateUsage(ctx.usage, route.usage);
  const routing = agent.config.jev.responder_routing;
  const model = (route.tier === 'fast' ? routing.fast_model : routing.powerful_model) || defaultModel;
  ctx.thinking.push({
    step: 'responder_routing',
    reasoning: `Jev routed responder to "${route.tier}" tier (confidence=${route.confidence.toFixed(2)}, ${route.latency_ms}ms) → ${model}.`,
    ...route.timing,
  });
  return model;
}

// ---- Critic -------------------------------------------------------------------

function shouldRunCritic(ctx, funnelState) {
  if (ctx.agent.config?.graph_enable_critic === false) {
    ctx.thinking.push({ step: 'critic', reasoning: 'Critic disabled via agent.config.graph_enable_critic.' });
    return false;
  }
  if (funnelState === 'greeting' && ctx.toolsUsed.length === 0) {
    ctx.thinking.push({ step: 'critic', reasoning: 'Critic skipped — greeting turn with no tool use.' });
    return false;
  }
  return true;
}

/**
 * Judge the draft. Returns { approved, issues, reasoning }. When streaming,
 * onApproved fires as soon as the critic's output shows approval, so the
 * buffered draft reaches the client before the critic finishes its reasoning.
 */
async function critique(ctx, draft, { onApproved }) {
  const { openai, agent, conversation } = ctx;

  if (await jevCriticPrecheck(ctx, draft)) {
    return { approved: true, issues: [] };
  }

  ctx.emitStatus('reviewing');

  const model = getGraphModel(agent, 'critic');
  const responseFormat = openai.supportsStructuredOutputs(model) ? prompts.criticSchema() : null;
  const baseSystemPrompt = prompts.criticSystemPrompt(agent, conversation.current_turn_language);
  const systemPrompt = responseFormat
    ? baseSystemPrompt
    : prompts.withJsonOutputInstructions(baseSystemPrompt, prompts.criticSchema());
  const userPrompt = prompts.criticUserPrompt(ctx.context, ctx.toolsUsed, draft, ctx.dynamicContext, {
    toolResultForPrompt: ctx.toolResultForPrompt,
  });
  // The critic only returns a verdict now, so it needs far fewer tokens than the reply.
  const parameters = {
    ...getGraphParameters(agent, 'critic'),
    temperature: 0.1,
    max_tokens: openai.isFixedTemperatureModel(model) ? 2000 : 500,
  };
  const extraOptions = { prompt_cache_key: `agent_graph_critic_${agent._id}` };
  const startedMs = ctx.clock.elapsed();

  let flushed = false;
  let llm;
  if (ctx.streaming) {
    let buffer = '';
    llm = await openai.generateStreamingCompletion(model, userPrompt, parameters, systemPrompt, chunk => {
      buffer += chunk;
      if (!flushed && /"approved"\s*:\s*true/.test(buffer)) {
        flushed = true;
        onApproved();
      }
    }, responseFormat, extraOptions);
  } else {
    llm = await openai.generateCompletion(model, userPrompt, parameters, systemPrompt, responseFormat, extraOptions);
  }
  accumulateUsage(ctx.usage, llm.usage);

  let verdict = procedureService.parseJsonResponse(llm.content);
  if (!verdict || typeof verdict.approved !== 'boolean') {
    console.warn(`[Graph Critic] Failed to parse critic JSON (finish_reason=${llm.finish_reason}), approving by default.`);
    verdict = { approved: true, issues: [], reasoning: 'Critic output was not valid JSON; approved by default.' };
  }
  if (flushed && !verdict.approved) {
    // The draft already reached the client; it can't be revised any more.
    verdict = { ...verdict, approved: true, reasoning: `${verdict.reasoning || ''} (Draft was already delivered; kept.)`.trim() };
  }

  ctx.thinking.push({
    step: 'critic',
    reasoning: verdict.reasoning || 'Critic evaluated the draft reply.',
    approved: verdict.approved,
    issues: verdict.issues || [],
    ...ctx.clock.since(startedMs),
  });
  console.log(`[Graph Critic] approved=${verdict.approved}${verdict.issues?.length ? `, issues=${verdict.issues.length}` : ''}`);
  return verdict;
}

/** Jev pre-check in front of the LLM critic. True when Jev confidently approves. */
async function jevCriticPrecheck(ctx, draft) {
  const { agent, conversation } = ctx;
  if (!jevService.isEnabled(agent, 'critic_precheck')) {
    return false;
  }

  const startedMs = ctx.clock.elapsed();
  const check = await jevService.checkDraftReply(agent, {
    conversationHistory: ctx.context.conversation_history,
    toolResults: ctx.toolsUsed.map(tr => ({
      tool_name: tr.tool_name,
      success: tr.success,
      result: tr.success ? ctx.toolResultForPrompt(tr.tool_name, tr.result) : undefined,
      error: tr.error,
    })),
    draftReply: draft,
    agentInstructions: prompts.criticInstructions(agent, ctx.context.skills_directive),
    procedureDirective: ctx.context.procedure_directive,
    language: agent.config.enforce_language_detection !== false ? conversation.current_turn_language : null,
  });
  if (!check) {
    return false;
  }

  accumulateUsage(ctx.usage, check.usage);
  ctx.thinking.push({
    step: check.passed ? 'critic' : 'critic_precheck',
    reasoning: check.passed
      ? `Approved by Jev pre-check (${check.summary}; ${check.latency_ms}ms). LLM critic skipped.`
      : `Jev pre-check not confident (${check.summary}; ${check.latency_ms}ms). Running LLM critic.`,
    ...ctx.clock.since(startedMs),
  });
  console.log(`[Graph Critic] Jev pre-check passed=${check.passed} (${check.summary}, ${check.latency_ms}ms)`);
  return check.passed;
}

/**
 * Have the responder fix a rejected draft. Streams the revision when streaming.
 * Falls back to the original draft if the revision fails before any text was sent.
 */
async function revise(ctx, model, funnelState, draft, verdict, deliver) {
  ctx.emitStatus('revising');
  const issues = verdict.issues?.length
    ? verdict.issues
    : [verdict.reasoning || 'The draft did not meet the quality criteria.'];

  let streamed = '';
  const onChunk = ctx.streaming
    ? chunk => {
      streamed += chunk;
      deliver(chunk);
    }
    : null;

  try {
    const revised = await respond(ctx, model, funnelState, { onChunk, revision: { draft, issues } });
    if (revised) {
      return revised;
    }
    ctx.thinking.push({ step: 'responder_revision_failed', reasoning: 'Revision came back empty; keeping the original draft.' });
    return draft;
  } catch (error) {
    if (error.code === 'EXECUTION_CANCELLED') {
      throw error;
    }
    console.warn(`[Graph Responder] Revision failed: ${error.message}`);
    ctx.thinking.push({
      step: 'responder_revision_failed',
      reasoning: streamed
        ? `Revision failed mid-stream (${error.message}); keeping the text already sent.`
        : `Revision failed (${error.message}); keeping the original draft.`,
    });
    return streamed || draft;
  }
}

module.exports = { runAgentGraph };
