const OpenAIService = require('./openaiService');
const toolService = require('./toolService');
const crypto = require('crypto');

const Agent = require('../models/Agent');
const Conversation = require('../models/Conversation');

const INACTIVITY_QUEUE = 'hook_inactivity';
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class HookService {
  /**
   * Execute all matching hooks for an agent on a given event.
   *
   * Hooks run asynchronously in the background — they do NOT block
   * the main conversation flow or the response to the user.
   *
   * @param {Object}  agent        – populated Agent document (with api_key.provider)
   * @param {Object}  conversation – Conversation document
   * @param {string}  message      – the raw message content
   * @param {string}  messageRole  – 'user' | 'human_operator' | 'system'
   * @param {string}  event        – 'message' | 'new_conversation' | 'email_draft_ready'
   * @param {Object}  [extra]      – event-specific payload data (e.g. { email_draft } for 'email_draft_ready')
   */
  async executeHooks(agent, conversation, message, messageRole, event = 'message', extra = {}) {
    const hooks = (agent.hooks || []).filter(h => h.enabled);
    if (hooks.length === 0) return;

    const isHumanControlled =
      conversation.current_handler === 'human' ||
      conversation.status === 'human_controlled' ||
      conversation.status === 'handoff_requested';

    const matchingHooks = hooks.filter(hook =>
      this._shouldTrigger(hook, messageRole, isHumanControlled, event)
    );

    if (matchingHooks.length === 0) return;

    // Fire all matching hooks in parallel, non-blocking
    const results = await Promise.allSettled(
      matchingHooks.map(hook =>
        this._executeHook(hook, agent, conversation, message, messageRole, event, extra)
      )
    );

    // Log failures (but never throw — hooks must not break the main flow)
    for (let i = 0; i < results.length; i++) {
      const hook = matchingHooks[i];
      if (results[i].status === 'rejected') {
        console.error(
          `[Hook] "${hook.name}" failed:`,
          results[i].reason?.message || results[i].reason
        );
        this._persistExecution(conversation._id, hook, null, results[i].reason);
      } else {
        console.log(
          `[Hook] "${hook.name}" completed`,
          results[i].value?.tools_used?.length
            ? `(${results[i].value.tools_used.length} tool calls)`
            : ''
        );
        this._persistExecution(conversation._id, hook, results[i].value, null);
      }
    }

    return results;
  }

  /**
   * Check if a hook should fire for the current event.
   */
  _shouldTrigger(hook, messageRole, isHumanControlled, event) {
    if (event === 'new_conversation') {
      return hook.trigger === 'new_conversation';
    }

    if (event === 'email_draft_ready') {
      return hook.trigger === 'email_draft_ready';
    }

    // Inactivity hooks are never triggered directly by a message —
    // they are scheduled via scheduleInactivityHooks() and fire from a durable job.
    if (hook.trigger === 'inactivity') {
      return false;
    }

    // For message events
    switch (hook.trigger) {
      case 'every_message':
        return true;
      case 'user_message_only':
        return messageRole === 'user';
      case 'human_controlled_only':
        return isHumanControlled;
      case 'new_conversation':
        return false; // Only fires on 'new_conversation' event
      default:
        return false;
    }
  }

  /**
   * Execute a single hook (LLM or webhook).
   */
  async _executeHook(hook, agent, conversation, message, messageRole, event = 'message', extra = {}) {
    if (hook.type === 'webhook') {
      return this._executeWebhook(hook, agent, conversation, message, messageRole, event, extra);
    }
    if (hook.type === 'regenerate_title') {
      return this._executeRegenerateTitleHook(hook, agent, conversation);
    }
    return this._executeLLMHook(hook, agent, conversation, message, messageRole);
  }

  // ---------------------------------------------------------------------------
  // Webhook hooks
  // ---------------------------------------------------------------------------

  /**
   * POST message content + conversation context to an external URL.
   */
  async _executeWebhook(hook, agent, conversation, message, messageRole, event = 'message', extra = {}) {
    if (!hook.webhook_url) {
      throw new Error('Webhook URL is not configured');
    }

    const payload = {
      event: event === 'email_draft_ready' ? 'email_draft_ready' : 'message_hook',
      hook_name: hook.name,
      timestamp: new Date().toISOString(),
      agent_id: agent._id,
      conversation_id: conversation._id,
      user_identifier: conversation.user_identifier,
      message: {
        role: messageRole,
        content: message,
      },
      conversation_status: conversation.status,
      current_handler: conversation.current_handler,
      // e.g. 'ignored_contact' when the number is on the channel's ignored list
      ai_disabled_reason: conversation.ai_disabled_reason || null,
    };

    // Email drafts carry extra context (recipient, subject, state) not
    // captured by the generic message/conversation fields above.
    if (extra.email_draft) {
      payload.email_draft = extra.email_draft;
    }

    // Include external operator info if conversation was taken over
    if (conversation.handoff_info?.assigned_external_operator) {
      payload.external_operator = {
        external_id: conversation.handoff_info.assigned_external_operator.external_id,
        name: conversation.handoff_info.assigned_external_operator.name,
        email: conversation.handoff_info.assigned_external_operator.email,
      };
    }

    const headers = {
      'Content-Type': 'application/json',
    };

    // Sign the payload if a secret is configured
    if (hook.webhook_secret) {
      const rawBody = JSON.stringify(payload);
      const signature = crypto
        .createHmac('sha256', hook.webhook_secret)
        .update(rawBody)
        .digest('hex');
      headers['X-Webhook-Signature'] = signature;
    }

    const response = await fetch(hook.webhook_url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000), // 10s timeout
    });

    if (!response.ok) {
      throw new Error(`Webhook returned ${response.status}: ${response.statusText}`);
    }

    return { webhook: true, status: response.status };
  }

  // ---------------------------------------------------------------------------
  // Title regeneration hooks
  // ---------------------------------------------------------------------------

  /**
   * Regenerate the conversation title using the same AI title generation logic
   * configured on the agent (agentService.generateAIConversationTitle).
   * Lazily required to avoid a circular dependency (agentService requires hookService).
   */
  async _executeRegenerateTitleHook(hook, agent, conversation) {
    const agentService = require('./agentService');

    // Saves atomically — this conversation doc is shared with the in-flight agent turn
    const titleResult = await agentService.generateAndSaveConversationTitle(
      conversation,
      agent,
      hook.model
    );

    const emptyUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 };
    if (!titleResult) {
      return { tools_used: [], token_usage: emptyUsage, llm_response: 'No title regenerated (not enough context yet)' };
    }

    const titleCost = (titleResult.titleUsage?.cost || 0) + (titleResult.titleTranslationUsage?.cost || 0);
    const titleTokens = (titleResult.titleUsage?.total_tokens || 0) + (titleResult.titleTranslationUsage?.total_tokens || 0);

    return {
      tools_used: [],
      token_usage: {
        prompt_tokens: titleResult.titleUsage?.prompt_tokens || 0,
        completion_tokens: titleResult.titleUsage?.completion_tokens || 0,
        total_tokens: titleTokens,
        cost: titleCost,
      },
      llm_response: `Title regenerated: "${titleResult.title}"`,
    };
  }

  // ---------------------------------------------------------------------------
  // LLM hooks
  // ---------------------------------------------------------------------------

  /**
   * Run a lightweight LLM call with the hook's prompt.
   * The LLM has access to the same tools as the main agent.
   */
  async _executeLLMHook(hook, agent, conversation, message, messageRole) {
    if (!hook.prompt) {
      throw new Error('Hook prompt is not configured');
    }

    const decryptedKey = agent.api_key.getDecryptedKey();
    const openai = new OpenAIService(decryptedKey, agent.api_key.provider.name);

    const model = hook.model || agent.llm_settings.model;
    const maxIterations = 3; // Keep hook tool calls limited

    // Build a minimal system prompt with tool definitions + hook instructions
    const systemPrompt = this._buildHookSystemPrompt(hook, agent);

    // Build conversation context (limited window)
    const recentMessages = this._getRecentMessages(conversation, hook.context_messages || 5);
    const userPrompt = this._buildHookUserPrompt(recentMessages, message, messageRole);

    const toolsUsed = [];
    const totalUsage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cost: 0,
    };

    // Use structured output if supported
    const responseFormat = openai.supportsStructuredOutputs(model)
      ? this._getHookResponseSchema()
      : null;

    let iteration = 0;
    let thinkingSteps = [];
    let lastRawResponse = null;

    while (iteration < maxIterations) {
      iteration++;

      // Build prompt with any tool results from previous iterations
      const iterationPrompt =
        iteration === 1
          ? userPrompt
          : this._buildHookIterationPrompt(userPrompt, thinkingSteps, toolsUsed);

      const llmResponse = await openai.generateCompletion(
        model,
        iterationPrompt,
        { temperature: 0.2, max_tokens: 500 },
        systemPrompt,
        responseFormat
      );

      totalUsage.prompt_tokens += llmResponse.usage.prompt_tokens;
      totalUsage.completion_tokens += llmResponse.usage.completion_tokens;
      totalUsage.total_tokens += llmResponse.usage.total_tokens;
      totalUsage.cost += llmResponse.usage.cost;
      lastRawResponse = llmResponse.content;

      const parsed = this._parseHookResponse(llmResponse.content);

      if (parsed.action === 'use_tool') {
        // Validate tool exists on agent
        const agentHasTool = agent.tools.some(t => t.name === parsed.tool_name);
        if (!agentHasTool) {
          thinkingSteps.push({
            step: 'tool_rejected',
            tool_name: parsed.tool_name,
            reason: 'Tool not available on this agent',
          });
          continue;
        }

        const toolResult = await toolService.executeToolWithConfig(
          parsed.tool_name,
          parsed.tool_parameters,
          this._getToolConfig(agent, parsed.tool_name, conversation._id)
        );

        const entry = {
          tool_name: parsed.tool_name,
          parameters: parsed.tool_parameters,
          success: toolResult.success,
          result: toolResult.success ? toolResult.result : null,
          error: toolResult.success ? null : toolResult.error,
          execution_time_ms: toolResult.execution_time_ms,
        };
        toolsUsed.push(entry);
        thinkingSteps.push({ step: 'tool_execution', ...entry });
        continue;
      }

      // 'done' or 'respond' — hook finished
      break;
    }

    console.log(
      `[Hook LLM] "${hook.name}" completed in ${iteration} iteration(s), ` +
        `${toolsUsed.length} tool call(s), cost: $${totalUsage.cost.toFixed(4)}`
    );

    return {
      tools_used: toolsUsed,
      token_usage: totalUsage,
      llm_response: lastRawResponse,
      rejected_tools: thinkingSteps.filter(s => s.step === 'tool_rejected'),
    };
  }

  /**
   * Structured output schema for hook LLM responses.
   */
  _getHookResponseSchema() {
    return {
      type: 'json_schema',
      json_schema: {
        name: 'hook_response',
        strict: false,
        schema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['use_tool', 'done'],
              description:
                'use_tool to call a tool, done when finished (no more actions needed)',
            },
            tool_name: {
              type: 'string',
              description: 'Name of the tool to call (when action is use_tool)',
            },
            tool_parameters: {
              type: 'object',
              description: 'Parameters for the tool call',
            },
            reasoning: {
              type: 'string',
              description: 'Why this action was chosen',
            },
          },
          required: ['action', 'reasoning'],
        },
      },
    };
  }

  /**
   * Build the system prompt for a hook LLM call.
   */
  _buildHookSystemPrompt(hook, agent) {
    let prompt = `You are a background processing hook. Your task:\n\n${hook.prompt}\n\n`;
    prompt += `IMPORTANT: You are running in the background. The user does NOT see your output.\n`;
    prompt += `You must ONLY use tools to take action. You do NOT generate user-facing replies.\n`;
    prompt += `When you are done (nothing to do, or action completed), respond with action: "done".\n\n`;

    // Add tool definitions (same as main agent)
    prompt += `## Available Tools\n\n`;
    agent.tools.forEach(tool => {
      if (tool.enabled !== false) {
        prompt += `### ${tool.name}\n${tool.description}\n`;
        if (
          tool.parameters &&
          typeof tool.parameters === 'object' &&
          Object.keys(tool.parameters).length > 0
        ) {
          prompt += `Configuration: ${JSON.stringify(tool.parameters)}\n`;
        }
        prompt += `\n`;
      }
    });

    prompt += `## Response Format\n\n`;
    prompt += `To use a tool:\n`;
    prompt += `ACTION: use_tool\nTOOL: tool_name\nPARAMETERS: {"key": "value"}\nREASONING: why\n\n`;
    prompt += `When finished:\n`;
    prompt += `ACTION: done\nREASONING: why\n`;

    return prompt;
  }

  /**
   * Get recent messages from conversation for hook context.
   */
  _getRecentMessages(conversation, limit) {
    const messages = conversation.getDecryptedMessages
      ? conversation.getDecryptedMessages()
      : conversation.messages || [];
    return messages.slice(-limit);
  }

  /**
   * Build the user prompt for the first hook iteration.
   */
  _buildHookUserPrompt(recentMessages, currentMessage, messageRole) {
    let prompt = `## Recent Conversation\n`;
    for (const msg of recentMessages) {
      prompt += `${msg.role}: ${msg.content}\n`;
    }
    prompt += `\n## Latest Message\n${messageRole}: ${currentMessage}\n\n`;
    prompt += `Analyze the conversation and take action if needed.`;
    return prompt;
  }

  /**
   * Build prompt for subsequent hook iterations (with tool results).
   */
  _buildHookIterationPrompt(basePrompt, thinkingSteps, toolsUsed) {
    let prompt = basePrompt;
    if (toolsUsed.length > 0) {
      prompt += `\n\n## Tool Results\n`;
      for (const tool of toolsUsed) {
        prompt += `- ${tool.tool_name}: ${tool.success ? 'SUCCESS' : 'FAILED'}`;
        if (tool.result) prompt += ` — ${JSON.stringify(tool.result).slice(0, 500)}`;
        if (tool.error) prompt += ` — Error: ${tool.error}`;
        prompt += `\n`;
      }
    }
    prompt += `\n\nDecide your next action.`;
    return prompt;
  }

  /**
   * Parse the hook LLM response.
   * Handles: pure JSON, JSON embedded in text/markdown, and text-based ACTION: format.
   */
  _parseHookResponse(content) {
    // Normalise action value — models sometimes use synonyms
    const normaliseAction = (val) => {
      if (!val) return 'done';
      const v = val.trim().toLowerCase().replace(/[^a-z_]/g, '');
      if (['use_tool', 'usetool', 'call_tool', 'calltool', 'tool_call', 'toolcall', 'invoke_tool', 'invoke'].includes(v)) {
        return 'use_tool';
      }
      return 'done';
    };

    // 1) Try direct JSON parse
    try {
      const parsed = JSON.parse(content);
      return {
        action: normaliseAction(parsed.action),
        tool_name: parsed.tool_name || parsed.toolName || parsed.tool,
        tool_parameters: parsed.tool_parameters || parsed.toolParameters || parsed.parameters || parsed.params || {},
        reasoning: parsed.reasoning || parsed.reason,
      };
    } catch {
      // Not pure JSON — continue
    }

    // 2) Try to extract a JSON object from within the text (markdown code blocks, etc.)
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/) ||
      content.match(/(\{[\s\S]*"action"[\s\S]*\})/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1] || jsonMatch[0]);
        return {
          action: normaliseAction(parsed.action),
          tool_name: parsed.tool_name || parsed.toolName || parsed.tool,
          tool_parameters: parsed.tool_parameters || parsed.toolParameters || parsed.parameters || parsed.params || {},
          reasoning: parsed.reasoning || parsed.reason,
        };
      } catch {
        // Fall through
      }
    }

    // 3) Text-based ACTION:/TOOL: format
    const result = { action: 'done' };
    const lines = content.split('\n');

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.match(/^ACTION:\s*/i)) {
        const val = trimmed.replace(/^ACTION:\s*/i, '').trim();
        result.action = normaliseAction(val);
      } else if (trimmed.match(/^TOOL[_\s]?(?:NAME)?:\s*/i)) {
        result.tool_name = trimmed.replace(/^TOOL[_\s]?(?:NAME)?:\s*/i, '').trim();
      } else if (trimmed.match(/^REASONING:\s*/i)) {
        result.reasoning = trimmed.replace(/^REASONING:\s*/i, '').trim();
      }
    }

    // Parse PARAMETERS block
    const paramsIdx = content.search(/PARAMETERS?:/i);
    if (paramsIdx !== -1) {
      const after = content.substring(paramsIdx).replace(/^PARAMETERS?:\s*/i, '');
      const braceStart = after.indexOf('{');
      if (braceStart !== -1) {
        let depth = 0;
        let end = braceStart;
        for (let i = braceStart; i < after.length; i++) {
          if (after[i] === '{') depth++;
          else if (after[i] === '}') depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
        try {
          result.tool_parameters = JSON.parse(
            after.substring(braceStart, end + 1)
          );
        } catch {
          result.tool_parameters = {};
        }
      }
    }

    // 4) Last resort — if we found a tool_name but no explicit action, assume use_tool
    if (result.tool_name && result.action === 'done') {
      result.action = 'use_tool';
    }

    return result;
  }

  /**
   * Build tool config for hook tool execution (mirrors agentService.getAgentToolConfig).
   */
  _getToolConfig(agent, toolName, conversationId) {
    const tool = agent.tools.find(t => t.name === toolName);
    const config = { ...(tool?.parameters || {}) };

    config.organization_id = agent.organization;
    config.project_id = agent.project;
    config.conversation_id = conversationId || null;

    if (agent.api_key) {
      if (toolName === 'rag_search') {
        config._agent_api_key_id = agent.api_key._id;
        config._agent_api_key = agent.api_key;
      }
      if (config.summarization?.enabled) {
        config._agent_api_key = {
          key: agent.api_key.key,
          provider: agent.api_key.provider.name,
        };
      }
      if (toolName === 'faq') {
        config._agent_api_key = agent.api_key;
      }
    }

    return config;
  }

  // ---------------------------------------------------------------------------
  // Persistence — store execution records on the conversation
  // ---------------------------------------------------------------------------

  /**
   * Push a hook execution record to the conversation's hook_executions array.
   */
  async _persistExecution(conversationId, hook, result, error) {
    const record = {
      hook_name: hook.name,
      triggered_at: new Date(),
      trigger: hook.trigger,
      type: hook.type,
      success: !error,
      tools_used: (result?.tools_used || []).map(t => ({
        tool_name: t.tool_name,
        parameters: t.parameters,
        success: t.success,
      })),
      token_usage: result?.token_usage || {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost: 0,
      },
      llm_response: result?.llm_response
        ? String(result.llm_response).slice(0, 2000)
        : null,
      rejected_tools: (result?.rejected_tools || []).map(r => ({
        tool_name: r.tool_name,
        reason: r.reason,
      })),
      error: error ? String(error.message || error) : null,
    };

    try {
      await Conversation.findByIdAndUpdate(conversationId, {
        $push: { hook_executions: record },
      });
    } catch (err) {
      console.error(`[Hook] Failed to persist execution for "${hook.name}":`, err.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Inactivity timer management
  // ---------------------------------------------------------------------------

  /**
   * Schedule (or reset) the inactivity hooks of a conversation.
   *
   * Called on every user message. Each hook gets one durable job on the Mongo job
   * queue (`hook_inactivity`), due `inactivity_seconds` from now; scheduling again
   * supersedes the pending job, which resets the countdown. Jobs survive restarts
   * and run on whichever instance claims them — no in-process timers.
   *
   * Never throws (callers don't await it).
   *
   * @param {Object} agent        – Agent document
   * @param {Object} conversation – Conversation document
   */
  async scheduleInactivityHooks(agent, conversation) {
    try {
      const hooks = (agent.hooks || []).filter(h => h.enabled && h.trigger === 'inactivity');
      if (hooks.length === 0) return;
      const jobQueue = require('./jobQueueService');
      const JobQueue = require('../models/JobQueue');
      const convId = String(conversation._id);

      for (const hook of hooks) {
        const partition = `inactivity:${convId}:${hook.name}`;
        // Supersede the pending countdown (resets the clock)
        await JobQueue.updateMany(
          { queue: INACTIVITY_QUEUE, partition, state: 'pending' },
          { $set: { state: 'done', completed_at: new Date(), last_error: 'superseded' } }
        );
        const delayMs = (hook.inactivity_seconds || 60) * 1000;
        await jobQueue.enqueue(
          INACTIVITY_QUEUE,
          { agent_id: String(agent._id), conversation_id: convId, hook_name: hook.name },
          { delayMs, partition, maxAttempts: 3, context: { conversation_id: convId } }
        );
        console.log(
          `[Hook] Scheduled inactivity hook "${hook.name}" for conversation ${convId} in ${hook.inactivity_seconds || 60}s`
        );
      }
    } catch (err) {
      console.error('[Hook] Failed to schedule inactivity hooks (non-fatal):', err.message);
    }
  }

  /**
   * Cancel the pending inactivity hooks of a conversation (e.g. when it ends or is deleted).
   * @param {string} conversationId
   */
  async clearInactivityTimers(conversationId) {
    try {
      const JobQueue = require('../models/JobQueue');
      const prefix = `inactivity:${String(conversationId)}:`;
      await JobQueue.updateMany(
        { queue: INACTIVITY_QUEUE, state: 'pending', partition: { $regex: `^${escapeRegex(prefix)}` } },
        { $set: { state: 'done', completed_at: new Date(), last_error: 'cleared' } }
      );
    } catch (err) {
      console.error('[Hook] Failed to clear inactivity hooks (non-fatal):', err.message);
    }
  }

  /** Job handler for `hook_inactivity`: looks the hook up again and fires it. */
  async runInactivityJob(payload) {
    const agent = await Agent.findById(payload.agent_id).select('hooks').lean();
    const hook = (agent?.hooks || []).find(
      h => h.name === payload.hook_name && h.enabled && h.trigger === 'inactivity'
    );
    if (!hook) return; // removed or disabled since it was scheduled
    await this._fireInactivityHook(hook, payload.agent_id, payload.conversation_id);
  }

  startInactivityWorker() {
    const jobQueue = require('./jobQueueService');
    return jobQueue.runWorker(INACTIVITY_QUEUE, payload => this.runInactivityJob(payload), {
      concurrency: parseInt(process.env.HOOK_INACTIVITY_CONCURRENCY, 10) || 2,
    });
  }

  /**
   * Fire an inactivity hook after the timer expires.
   * Re-fetches the conversation and agent from DB to get fresh state,
   * then checks inactivity_condition before executing.
   */
  async _fireInactivityHook(hook, agentId, conversationId) {
    // Re-fetch fresh conversation state
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      console.log(`[Hook] Inactivity hook "${hook.name}": conversation ${conversationId} no longer exists, skipping`);
      return;
    }

    // Check inactivity_condition
    const condition = hook.inactivity_condition || 'any';
    const isHumanControlled =
      conversation.current_handler === 'human' ||
      conversation.status === 'human_controlled' ||
      conversation.status === 'handoff_requested';

    if (condition === 'human_controlled_only' && !isHumanControlled) {
      console.log(`[Hook] Inactivity hook "${hook.name}": conversation is not human-controlled, skipping`);
      return;
    }
    if (condition === 'agent_controlled_only' && isHumanControlled) {
      console.log(`[Hook] Inactivity hook "${hook.name}": conversation is human-controlled, skipping`);
      return;
    }

    // Check conversation hasn't ended
    if (['ended', 'timeout', 'error'].includes(conversation.status)) {
      console.log(`[Hook] Inactivity hook "${hook.name}": conversation status is "${conversation.status}", skipping`);
      return;
    }

    // Re-fetch agent with populated API key
    const agent = await Agent.findById(agentId).populate({
      path: 'api_key',
      populate: { path: 'provider' },
    });
    if (!agent) {
      console.log(`[Hook] Inactivity hook "${hook.name}": agent ${agentId} no longer exists, skipping`);
      return;
    }

    // Get the last message content for context
    const messages = conversation.getDecryptedMessages
      ? conversation.getDecryptedMessages()
      : conversation.messages || [];
    const lastMessage = messages[messages.length - 1];
    const messageContent = lastMessage?.content || '';
    const messageRole = lastMessage?.role || 'user';

    console.log(`[Hook] Firing inactivity hook "${hook.name}" for conversation ${conversationId} (condition: ${condition})`);

    let result;
    try {
      result = await this._executeHook(
        hook,
        agent,
        conversation,
        messageContent,
        messageRole
      );

      console.log(
        `[Hook] Inactivity hook "${hook.name}" completed`,
        result?.tools_used?.length
          ? `(${result.tools_used.length} tool calls)`
          : ''
      );

      await this._persistExecution(conversationId, hook, result, null);
    } catch (err) {
      console.error(`[Hook] Inactivity hook "${hook.name}" failed:`, err.message);
      await this._persistExecution(conversationId, hook, null, err);
      throw err;
    }

    return result;
  }
}

module.exports = new HookService();
