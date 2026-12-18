const OpenAI = require('openai');
const { Anthropic } = require('@anthropic-ai/sdk');
const {
  calculateTokenCost,
  normalizeServiceTier,
  supportedServiceTiers,
} = require('../config/modelPricing');

// Claude models that reject non-default sampling params (temperature/top_p)
// and support the "xhigh" effort level.
const ANTHROPIC_CURRENT_GEN_MODELS = /^claude-(fable|mythos|opus-5|opus-4-[78]|sonnet-5|haiku-5)/i;
// Claude models that support structured outputs (output_config.format).
const ANTHROPIC_STRUCTURED_OUTPUT_MODELS = /^claude-(fable|mythos|opus-(5|4-[5-9])|sonnet-(5|4-[5-9])|haiku-(5|4-5))/i;
// Claude models that accept output_config.effort.
const ANTHROPIC_EFFORT_MODELS = /^claude-(fable|mythos|opus-(5|4-[5-9])|sonnet-(5|4-6)|haiku-5)/i;
// Claude models with server-side refusal fallback (fallbacks: "default").
const ANTHROPIC_FALLBACK_MODELS = /^claude-(fable-5-1|opus-5|sonnet-5-5)/i;
// Search models only work on Chat Completions. Other chat-only models are caught
// by isResponsesUnavailableError and retried there.
const OPENAI_CHAT_ONLY_MODELS = /-search-(api|preview)$/i;
// Models that accept a reasoning effort on the Responses API.
const OPENAI_REASONING_MODELS = /^(gpt-[56](\.\d+)?(-|$)|o\d(-|$))/i;
const OPENAI_NO_EFFORT_MODELS = /-(pro|chat-latest|search-api)$/i;
// Parameters that some models reject, and that a request can safely run without.
const RESPONSES_DROPPABLE_PARAMETERS = ['temperature', 'top_p', 'reasoning', 'service_tier'];
// The agent's service tier -> OpenAI's service_tier value. Fast mode is sent by
// its older name, "priority", which OpenAI still accepts and reports back.
const OPENAI_SERVICE_TIERS = { default: 'default', fast: 'priority', ultrafast: 'ultrafast' };
// "model:service_tier" pairs OpenAI rejected, so later requests skip the tier
// instead of paying for another rejection.
const rejectedServiceTiers = new Set();
const warnedServiceTiers = new Set();
const RESPONSES_MIN_OUTPUT_TOKENS = 16;
const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

// Anthropic stop_reason -> OpenAI finish_reason
const ANTHROPIC_FINISH_REASONS = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

class OpenAIService {
  constructor(apiKey, provider = 'openai') {
    const configuration = {
      apiKey,
      baseURL: this.getBaseUrl(provider),
    };

    this.client = new OpenAI(configuration);
    this.provider = provider;

    // Claude completions go through Anthropic's native SDK: the OpenAI-compatible
    // endpoint ignores response_format and doesn't support prompt caching.
    if (provider.toLowerCase() === 'anthropic') {
      this.anthropicClient = new Anthropic({ apiKey });
    }
  }

  getBaseUrl(provider) {
    switch (provider.toLowerCase()) {
      case 'deepseek':
        return 'https://api.deepseek.com/v1';
      case 'anthropic':
        return 'https://api.anthropic.com/v1';
      case 'google':
        return 'https://generativelanguage.googleapis.com/v1beta/openai';
      case 'openrouter':
        return 'https://openrouter.ai/api/v1';
      case 'xai':
        return 'https://api.x.ai/v1';
      case 'openai':
      default:
        return 'https://api.openai.com/v1';
    }
  }

  /**
   * Cost in US dollars of one request; see config/modelPricing. serviceTier is
   * the tier the response reports, since OpenAI can serve a request on a
   * different tier than the one asked for.
   */
  calculateCost(model, promptTokens, completionTokens, cachedTokens = 0, cacheWriteTokens = 0, serviceTier = null) {
    return calculateTokenCost({
      provider: this.provider,
      model,
      promptTokens,
      completionTokens,
      cachedTokens,
      cacheWriteTokens,
      serviceTier,
    });
  }

  /**
   * The service_tier value to send for the agent's service tier setting, or null
   * to send none. Only OpenAI gets one: other providers reject the parameter or,
   * like Anthropic, give it a different meaning. A tier the model doesn't offer
   * is left out, so the request runs on the standard tier.
   */
  requestServiceTier(model, serviceTier) {
    const value = OPENAI_SERVICE_TIERS[serviceTier];
    if (!value || this.provider?.toLowerCase() !== 'openai') {
      return null;
    }
    if (value === 'default') {
      return value;
    }
    const supported = supportedServiceTiers('openai', model);
    const rejected = rejectedServiceTiers.has(`${model}:${value}`);
    if (rejected || (supported && !supported.includes(serviceTier))) {
      if (!warnedServiceTiers.has(`${model}:${value}`)) {
        warnedServiceTiers.add(`${model}:${value}`);
        console.warn(`[OpenAI] ${model} doesn't offer the ${serviceTier} service tier; using the standard tier.`);
      }
      return null;
    }
    return value;
  }

  /** True when OpenAI refused the requested service tier, rather than failing the request for another reason. */
  isServiceTierRejectedError(error) {
    if (error?.status === 429) {
      return false;
    }
    return error?.param === 'service_tier' || /service[_ ]tier|ultrafast/i.test(error?.message || '');
  }

  rememberRejectedServiceTier(model, value) {
    rejectedServiceTiers.add(`${model}:${value}`);
    warnedServiceTiers.add(`${model}:${value}`);
    console.warn(`[OpenAI] ${model} rejected service_tier "${value}"; using the standard tier.`);
  }

  /**
   * usage.service_tier: the tier that served the request, in our names. Left out
   * when no tier was asked for and the standard tier served it.
   */
  usageServiceTier(requested, returned) {
    const tier = normalizeServiceTier(returned);
    if (!tier || (!requested && tier === 'default')) {
      return {};
    }
    return { service_tier: tier };
  }

  /**
   * Chat Completions create, retrying without a custom temperature or a service
   * tier when the model rejects them.
   */
  async createChatCompletion(options) {
    const attempt = { ...options };
    for (let tries = 0; tries < 2; tries++) {
      try {
        return await this.client.chat.completions.create(attempt);
      } catch (err) {
        // Fallback for models unknown to isFixedTemperatureModel that still reject a custom temperature.
        if (this.isTemperatureUnsupportedError(err) && 'temperature' in attempt) {
          delete attempt.temperature;
        } else if ('service_tier' in attempt && this.isServiceTierRejectedError(err)) {
          this.rememberRejectedServiceTier(attempt.model, attempt.service_tier);
          delete attempt.service_tier;
        } else {
          throw err;
        }
      }
    }
    return this.client.chat.completions.create(attempt);
  }

  /**
   * Check if a model supports structured outputs
   * Supported on OpenAI gpt-4o-mini and later, and on Claude 4.5 and later
   * (via the native Anthropic SDK)
   */
  supportsStructuredOutputs(model) {
    if (this.provider === 'anthropic') {
      return ANTHROPIC_STRUCTURED_OUTPUT_MODELS.test(model || '');
    }
    if (this.provider !== 'openai') {
      return false;
    }

    // Models that support structured outputs
    const supportedModels = [
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-5',
      'gpt-5-mini',
      'gpt-5-nano',
      'gpt-5-pro',
      'gpt-5-chat-latest',
      'gpt-5-codex',
      'gpt-5.1',
      'gpt-5.1-chat-latest',
      'gpt-5.1-codex',
      'gpt-5.1-codex-max',
      'gpt-5.1-codex-mini',
      'gpt-5.2',
      'gpt-5.2-pro',
      'gpt-5.2-chat-latest',
      'gpt-5.3',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-pro',
      'gpt-5.4-nano',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.5-cyber',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.6-cyber',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
      'gpt-4.1',
      'gpt-4.1-mini',
      'gpt-4.1-nano',
    ];

    return supportedModels.includes(model);
  }

  /**
   * Reasoning-style models (o1/o3 family, "-pro" variants, and the gpt-5.6 and
   * gpt-6 families) only accept the default temperature (1) and reject any other
   * value with a 400 error. Newer Claude models (Fable, Mythos, Opus 4.7+,
   * Sonnet 5+, Haiku 5.5) behave the same way.
   */
  isFixedTemperatureModel(model) {
    if (!model) {
      return false;
    }
    if (this.provider === 'anthropic') {
      return ANTHROPIC_CURRENT_GEN_MODELS.test(model);
    }
    if (this.provider !== 'openai') {
      return false;
    }
    return (
      /^o\d(-|$)/i.test(model) ||
      /-pro$/i.test(model) ||
      /^gpt-(5\.6|6)(\.\d+)?(-|$)/i.test(model)
    );
  }

  /**
   * Detects the "Unsupported value: 'temperature' ... Only the default (1)
   * value is supported" style error so we can transparently retry without it.
   */
  isTemperatureUnsupportedError(error) {
    const msg = error?.message || '';
    return (
      /temperature/i.test(msg) &&
      (/does not support/i.test(msg) ||
        /not supported/i.test(msg) ||
        /only the default/i.test(msg) ||
        /unsupported_value/i.test(msg))
    );
  }

  mapParameters(parameters, model) {
    const mappedParams = { ...parameters };

    if ('max_tokens' in mappedParams) {
      mappedParams.max_completion_tokens = mappedParams.max_tokens;
      delete mappedParams.max_tokens;
    }

    if (!mappedParams.reasoning_effort) {
      delete mappedParams.reasoning_effort;
    }

    delete mappedParams.service_tier;
    const serviceTier = this.requestServiceTier(model, parameters?.service_tier);
    if (serviceTier) {
      mappedParams.service_tier = serviceTier;
    }

    if (this.provider === 'google') {
      delete mappedParams.frequency_penalty;
      delete mappedParams.presence_penalty;
    }

    if (this.provider === 'xai') {
      delete mappedParams.frequency_penalty;
      delete mappedParams.presence_penalty;
    }

    if (this.isFixedTemperatureModel(model)) {
      delete mappedParams.temperature;
    }

    return mappedParams;
  }

  async generateCompletion(
    model,
    prompt,
    parameters,
    systemPrompt = null,
    responseFormat = null,
    extraOptions = {}
  ) {
    if (this.anthropicClient) {
      return this.generateAnthropicCompletion(
        model, prompt, parameters, systemPrompt, null, responseFormat, extraOptions
      );
    }

    const viaResponses = await this.tryResponsesApi(model, () =>
      this.generateResponsesCompletion(model, prompt, parameters, systemPrompt, null, responseFormat, extraOptions)
    );
    if (viaResponses) {
      return viaResponses;
    }

    const mappedParams = this.mapParameters(parameters, model);

    // Build messages array
    const messages = [];

    // Add system message if provided
    if (systemPrompt && systemPrompt.trim()) {
      messages.push({ role: 'system', content: systemPrompt.trim() });
    }

    // Add user message
    messages.push({ role: 'user', content: prompt });

    // Add structured output configuration if provided and supported
    const completionOptions = {
      model,
      messages,
      ...mappedParams,
      ...extraOptions, // Include extra options like prompt_cache_key
    };

    if (responseFormat && this.supportsStructuredOutputs(model)) {
      completionOptions.response_format = responseFormat;
    }

    // Diagnostic: log estimated prompt size so over-limit errors are traceable.
    const estChars = messages.reduce((s, m) => s + (m.content?.length ?? 0), 0);
    if (estChars > 200_000) {
      const breakdown = messages.map(m => `${m.role}:${m.content?.length ?? 0}`).join(' ');
      console.warn(`[OpenAI] large prompt estimate=${estChars} chars model=${model} breakdown=${breakdown}`);
    }

    try {
      const completion = await this.createChatCompletion(completionOptions);

      if (!completion.choices || completion.choices.length === 0) {
        throw new Error('No completion choices returned');
      }

      const usage = completion.usage;
      
      // Extract cached token information if available
      const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
      
      const cost = this.calculateCost(
        model,
        usage.prompt_tokens,
        usage.completion_tokens,
        cachedTokens,
        usage.prompt_tokens_details?.cache_write_tokens ?? 0,
        completion.service_tier
      );

      return {
        content: completion.choices[0].message.content,
        finish_reason: completion.choices[0].finish_reason,
        usage: {
          prompt_tokens: usage.prompt_tokens,
          completion_tokens: usage.completion_tokens,
          total_tokens: usage.total_tokens,
          cached_tokens: cachedTokens,
          cost,
          ...this.usageServiceTier(completionOptions.service_tier, completion.service_tier),
        },
      };
    } catch (error) {
      throw new Error(`${this.provider} API Error: ${error.message}`);
    }
  }

  async generateStreamingCompletion(
    model,
    prompt,
    parameters,
    systemPrompt = null,
    onChunk = null,
    responseFormat = null,
    extraOptions = {}
  ) {
    if (this.anthropicClient) {
      return this.generateAnthropicCompletion(
        model, prompt, parameters, systemPrompt, onChunk, responseFormat, extraOptions
      );
    }

    const viaResponses = await this.tryResponsesApi(model, () =>
      this.generateResponsesCompletion(model, prompt, parameters, systemPrompt, onChunk, responseFormat, extraOptions)
    );
    if (viaResponses) {
      return viaResponses;
    }

    const mappedParams = this.mapParameters(parameters, model);

    // Build messages array
    const messages = [];

    // Add system message if provided
    if (systemPrompt && systemPrompt.trim()) {
      messages.push({ role: 'system', content: systemPrompt.trim() });
    }

    // Add user message
    messages.push({ role: 'user', content: prompt });

    // Add structured output configuration if provided and supported
    const streamOptions = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...mappedParams,
      ...extraOptions, // Include extra options like prompt_cache_key
    };

    if (responseFormat && this.supportsStructuredOutputs(model)) {
      streamOptions.response_format = responseFormat;
    }

    try {
      const stream = await this.createChatCompletion(streamOptions);

      let fullContent = '';
      let promptTokens = 0;
      let completionTokens = 0;
      let cachedTokens = 0;
      let cacheWriteTokens = 0;
      let servedTier = null;

      for await (const chunk of stream) {
        servedTier = chunk.service_tier || servedTier;
        const delta = chunk.choices[0]?.delta?.content;
        if (delta) {
          fullContent += delta;
          if (onChunk) {
            onChunk(delta);
          }
        }

        // Collect usage info when available (usually in the last chunk)
        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens;
          completionTokens = chunk.usage.completion_tokens;
          cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
          cacheWriteTokens = chunk.usage.prompt_tokens_details?.cache_write_tokens ?? 0;
        }
      }

      // If usage wasn't provided in stream, estimate token counts
      if (promptTokens === 0 && completionTokens === 0) {
        // Estimate tokens: ~4 characters per token on average
        const promptText = messages.map(m => m.content).join(' ');
        promptTokens = Math.ceil(promptText.length / 4);
        completionTokens = Math.ceil(fullContent.length / 4);
      }

      const cost = this.calculateCost(model, promptTokens, completionTokens, cachedTokens, cacheWriteTokens, servedTier);

      return {
        content: fullContent,
        finish_reason: 'stop',
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          cached_tokens: cachedTokens,
          cost,
          ...this.usageServiceTier(streamOptions.service_tier, servedTier),
        },
      };
    } catch (error) {
      throw new Error(`${this.provider} API Error: ${error.message}`);
    }
  }

  /**
   * Completion via Anthropic's native Messages API. Always streams (even when
   * onChunk is null) to avoid HTTP timeouts on large max_tokens, and returns the
   * same shape as the OpenAI-compatible path.
   */
  async generateAnthropicCompletion(
    model,
    prompt,
    parameters = {},
    systemPrompt = null,
    onChunk = null,
    responseFormat = null,
    extraOptions = {}
  ) {
    const params = {
      model,
      max_tokens: parameters.max_tokens || parameters.max_completion_tokens || 16000,
      messages: [{ role: 'user', content: this.toAnthropicContent(prompt) }],
    };

    if (systemPrompt && systemPrompt.trim()) {
      params.system = systemPrompt.trim();
    }

    // Native API rejects temperature > 1; current-gen models reject anything but the default.
    if (parameters.temperature != null && !this.isFixedTemperatureModel(model)) {
      params.temperature = Math.min(parameters.temperature, 1);
    }

    if (parameters.stop) {
      params.stop_sequences = [].concat(parameters.stop);
    }

    const outputConfig = {};
    const effort = this.toAnthropicEffort(model, parameters.reasoning_effort);
    if (effort) {
      outputConfig.effort = effort;
    }

    // Free-form objects in the schema are requested as JSON strings; these are
    // the paths to decode back into objects once the response arrives.
    const jsonStringPaths = [];
    if (responseFormat?.json_schema?.schema && this.supportsStructuredOutputs(model)) {
      outputConfig.format = {
        type: 'json_schema',
        schema: this.toAnthropicSchema(responseFormat.json_schema.schema, [], jsonStringPaths),
      };
    }

    if (Object.keys(outputConfig).length > 0) {
      params.output_config = outputConfig;
    }

    // Callers pass prompt_cache_key for stable, repeated prompts — enable automatic caching.
    if (extraOptions.prompt_cache_key) {
      params.cache_control = { type: 'ephemeral' };
    }

    // Retry safety-classifier refusals on Anthropic's recommended fallback model.
    let messagesApi = this.anthropicClient.messages;
    if (ANTHROPIC_FALLBACK_MODELS.test(model)) {
      params.betas = [ANTHROPIC_FALLBACK_BETA];
      params.fallbacks = 'default';
      messagesApi = this.anthropicClient.beta.messages;
    }

    try {
      const stream = messagesApi.stream(params);
      if (onChunk) {
        stream.on('text', onChunk);
      }
      const message = await stream.finalMessage();

      if (message.stop_reason === 'refusal') {
        console.warn(
          `[Anthropic] ${model} declined the request (category=${message.stop_details?.category ?? 'unknown'})`
        );
      }

      const text = message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('');

      const usage = message.usage;
      const cachedTokens = usage.cache_read_input_tokens || 0;
      const cacheWriteTokens = usage.cache_creation_input_tokens || 0;
      const promptTokens = usage.input_tokens + cachedTokens + cacheWriteTokens;
      const completionTokens = usage.output_tokens;

      return {
        content: this.decodeJsonStringPaths(text, jsonStringPaths),
        finish_reason: ANTHROPIC_FINISH_REASONS[message.stop_reason] || 'stop',
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          cached_tokens: cachedTokens,
          // A fallback may have served the request, so price by the model that answered.
          cost: this.calculateCost(
            message.model || model,
            promptTokens,
            completionTokens,
            cachedTokens,
            cacheWriteTokens
          ),
        },
      };
    } catch (error) {
      throw new Error(`${this.provider} API Error: ${error.message}`);
    }
  }

  /**
   * One step of a native tool-calling loop. `tools` are provider-neutral
   * { name, description, parameters } definitions. `rounds` replays the earlier
   * steps of the same turn as { assistantMessage, results: [{ id, content, is_error }] },
   * where assistantMessage is exactly what a previous call returned (kept
   * provider-native so reasoning/signature fields survive the round trip).
   *
   * @returns {Promise<{content: string, tool_calls: Array<{id: string, name: string, arguments: string}>,
   *   assistantMessage: Object, finish_reason: string, usage: Object}>}
   *   tool_calls[].arguments is the model's raw JSON string.
   */
  async generateToolCompletion(
    model,
    prompt,
    tools,
    rounds = [],
    parameters = {},
    systemPrompt = null,
    extraOptions = {}
  ) {
    if (this.anthropicClient) {
      return this.generateAnthropicToolCompletion(
        model, prompt, tools, rounds, parameters, systemPrompt, extraOptions
      );
    }

    const viaResponses = await this.tryResponsesApi(model, () =>
      this.generateResponsesToolCompletion(model, prompt, tools, rounds, parameters, systemPrompt, extraOptions)
    );
    if (viaResponses) {
      return viaResponses;
    }

    const messages = [];
    if (systemPrompt && systemPrompt.trim()) {
      messages.push({ role: 'system', content: systemPrompt.trim() });
    }
    messages.push({ role: 'user', content: prompt });
    for (const round of rounds) {
      messages.push(round.assistantMessage);
      for (const result of round.results) {
        messages.push({ role: 'tool', tool_call_id: result.id, content: result.content });
      }
    }

    const completionOptions = {
      model,
      messages,
      tools: tools.map(tool => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      tool_choice: 'auto',
      ...this.mapParameters(parameters, model),
      ...extraOptions,
    };

    try {
      const completion = await this.createChatCompletion(completionOptions);

      if (!completion.choices || completion.choices.length === 0) {
        throw new Error('No completion choices returned');
      }

      const message = completion.choices[0].message;
      // Some OpenAI-compatible providers omit tool call ids; assign stable ones so
      // the tool results we send back can reference them.
      const rawCalls = (message.tool_calls || []).map((call, i) => ({
        ...call,
        id: call.id || `call_${rounds.length}_${i}`,
      }));
      const assistantMessage = rawCalls.length > 0 ? { ...message, tool_calls: rawCalls } : message;

      const usage = completion.usage;
      const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;

      return {
        content: message.content || '',
        tool_calls: rawCalls.map(call => ({
          id: call.id,
          name: call.function?.name,
          arguments: call.function?.arguments || '{}',
        })),
        assistantMessage,
        finish_reason: completion.choices[0].finish_reason,
        usage: {
          prompt_tokens: usage.prompt_tokens,
          completion_tokens: usage.completion_tokens,
          total_tokens: usage.total_tokens,
          cached_tokens: cachedTokens,
          cost: this.calculateCost(
            model,
            usage.prompt_tokens,
            usage.completion_tokens,
            cachedTokens,
            usage.prompt_tokens_details?.cache_write_tokens ?? 0,
            completion.service_tier
          ),
          ...this.usageServiceTier(completionOptions.service_tier, completion.service_tier),
        },
      };
    } catch (error) {
      throw new Error(`${this.provider} API Error: ${error.message}`);
    }
  }

  // ---- OpenAI Responses API ---------------------------------------------------
  // Only the "openai" provider uses Responses. Other OpenAI-compatible providers
  // stay on Chat Completions: Google's compatible endpoint doesn't offer Responses,
  // and support elsewhere varies by model and feature.

  usesResponsesApi(model) {
    return this.provider?.toLowerCase() === 'openai' && !OPENAI_CHAT_ONLY_MODELS.test(model || '');
  }

  /**
   * Run a Responses API call for providers and models that use it. Returns null
   * when the caller should use Chat Completions instead: the provider doesn't use
   * Responses, or OpenAI says this model isn't available there.
   */
  async tryResponsesApi(model, call) {
    if (!this.usesResponsesApi(model)) {
      return null;
    }
    try {
      return await call();
    } catch (error) {
      if (!error.responsesUnavailable) {
        throw error;
      }
      console.warn(`[OpenAI] ${model} isn't available on the Responses API; using Chat Completions.`);
      return null;
    }
  }

  isResponsesUnavailableError(error) {
    return /only supported in (the )?\/?(v1\/)?chat\/completions|not supported (in|on|by|with) (the )?\/?(v1\/)?responses/i
      .test(error?.message || '');
  }

  /** Wrap an API error the same way the Chat Completions path does. */
  responsesError(error) {
    const wrapped = new Error(`${this.provider} API Error: ${error.message}`);
    wrapped.responsesUnavailable = this.isResponsesUnavailableError(error);
    return wrapped;
  }

  /** Name of the request parameter an error rejects, if a request can run without it. */
  droppableResponsesParameter(error, request) {
    const message = error?.message || '';
    const named =
      (error?.code === 'unsupported_parameter' && error.param) ||
      message.match(/Unsupported parameter: '([^']+)'/i)?.[1] ||
      (this.isTemperatureUnsupportedError(error) ? 'temperature' : null);
    const parameter = named ? named.split('.')[0] : null;
    if (!parameter && 'service_tier' in request && this.isServiceTierRejectedError(error)) {
      return 'service_tier';
    }
    return RESPONSES_DROPPABLE_PARAMETERS.includes(parameter) && parameter in request ? parameter : null;
  }

  /** Create a response, retrying without any optional parameter the model rejects. */
  async createResponse(request) {
    const attempt = { ...request };
    for (let tries = 0; tries <= RESPONSES_DROPPABLE_PARAMETERS.length; tries++) {
      try {
        return await this.client.responses.create(attempt);
      } catch (error) {
        const parameter = this.droppableResponsesParameter(error, attempt);
        if (!parameter) {
          throw error;
        }
        if (parameter === 'service_tier') {
          this.rememberRejectedServiceTier(attempt.model, attempt.service_tier);
        } else {
          console.warn(`[OpenAI] ${attempt.model} rejected "${parameter}"; retrying without it.`);
        }
        delete attempt[parameter];
      }
    }
    throw new Error('Responses API request kept being rejected');
  }

  /**
   * Map provider-neutral parameters. Responses has no frequency_penalty,
   * presence_penalty or stop, so those are left out.
   */
  mapResponsesParameters(parameters = {}, model) {
    const { temperature, top_p: topP, max_tokens: maxTokens, max_completion_tokens: maxCompletionTokens } = parameters;
    const mapped = {};

    const maxOutput = maxTokens ?? maxCompletionTokens;
    if (maxOutput != null) {
      mapped.max_output_tokens = Math.max(maxOutput, RESPONSES_MIN_OUTPUT_TOKENS);
    }
    if (temperature != null && !this.isFixedTemperatureModel(model)) {
      mapped.temperature = temperature;
    }
    // 1 is the default, and reasoning models can reject the parameter altogether.
    if (topP != null && topP !== 1) {
      mapped.top_p = topP;
    }
    if (parameters.reasoning_effort) {
      mapped.reasoning = { effort: parameters.reasoning_effort };
    }
    const serviceTier = this.requestServiceTier(model, parameters.service_tier);
    if (serviceTier) {
      mapped.service_tier = serviceTier;
    }
    return mapped;
  }

  /** Convert a prompt, which may be OpenAI-style content parts, to Responses input content. */
  toResponsesContent(prompt) {
    if (!Array.isArray(prompt)) {
      return prompt;
    }
    return prompt.map(part => {
      if (part.type === 'text') {
        return { type: 'input_text', text: part.text };
      }
      if (part.type === 'image_url') {
        return {
          type: 'input_image',
          image_url: part.image_url?.url,
          ...(part.image_url?.detail && { detail: part.image_url.detail }),
        };
      }
      return part;
    });
  }

  toResponsesTextFormat(responseFormat) {
    if (responseFormat.type !== 'json_schema') {
      return { type: responseFormat.type };
    }
    const { name, schema, strict, description } = responseFormat.json_schema;
    return { type: 'json_schema', name, schema, strict: strict ?? false, ...(description && { description }) };
  }

  buildResponsesRequest(model, prompt, parameters, systemPrompt, extraOptions) {
    const request = {
      model,
      input: [{ role: 'user', content: this.toResponsesContent(prompt) }],
      // Responses stores data by default; conversations are stored by this application only.
      store: false,
      ...this.mapResponsesParameters(parameters, model),
      ...extraOptions,
    };
    if (systemPrompt && systemPrompt.trim()) {
      request.instructions = systemPrompt.trim();
    }
    return request;
  }

  responsesOutputText(response) {
    return (response.output || [])
      .filter(item => item.type === 'message')
      .flatMap(item => item.content || [])
      .filter(part => part.type === 'output_text')
      .map(part => part.text)
      .join('');
  }

  /** Finish reason in Chat Completions terms, which is what callers expect. Throws on a failed response. */
  responsesFinishReason(response, hasToolCalls = false) {
    if (response.status === 'failed') {
      throw new Error(response.error?.message || 'The response failed');
    }
    if (response.status === 'incomplete') {
      return response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
    }
    return hasToolCalls ? 'tool_calls' : 'stop';
  }

  /** Usage in Chat Completions terms. request and response give the asked-for and the served service tier. */
  responsesUsage(model, usage = {}, request = {}, response = null) {
    const promptTokens = usage.input_tokens || 0;
    const completionTokens = usage.output_tokens || 0;
    const cachedTokens = usage.input_tokens_details?.cached_tokens ?? 0;
    const cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens ?? 0;
    return {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: usage.total_tokens ?? promptTokens + completionTokens,
      cached_tokens: cachedTokens,
      cost: this.calculateCost(
        model, promptTokens, completionTokens, cachedTokens, cacheWriteTokens, response?.service_tier
      ),
      ...this.usageServiceTier(request.service_tier, response?.service_tier),
    };
  }

  /** Plain or streaming completion. Streams when onChunk is given. */
  async generateResponsesCompletion(model, prompt, parameters, systemPrompt, onChunk, responseFormat, extraOptions) {
    const request = this.buildResponsesRequest(model, prompt, parameters, systemPrompt, extraOptions);
    if (responseFormat && this.supportsStructuredOutputs(model)) {
      request.text = { format: this.toResponsesTextFormat(responseFormat) };
    }

    try {
      if (!onChunk) {
        const response = await this.createResponse(request);
        return {
          content: this.responsesOutputText(response),
          finish_reason: this.responsesFinishReason(response),
          usage: this.responsesUsage(model, response.usage, request, response),
        };
      }

      const stream = await this.createResponse({ ...request, stream: true });
      let content = '';
      let finalResponse = null;
      for await (const event of stream) {
        if (event.type === 'response.output_text.delta') {
          content += event.delta;
          onChunk(event.delta);
        } else if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
          finalResponse = event.response;
        } else if (event.type === 'error') {
          throw new Error(event.message || 'Streaming error');
        }
      }

      return {
        content,
        finish_reason: finalResponse ? this.responsesFinishReason(finalResponse) : 'stop',
        usage: this.responsesUsage(model, finalResponse?.usage, request, finalResponse),
      };
    } catch (error) {
      throw this.responsesError(error);
    }
  }

  /**
   * One step of a tool-calling loop. assistantMessage is the response's output
   * items, so reasoning items are passed back with their tool calls as OpenAI
   * requires. Each step sends the full history because nothing is stored.
   */
  async generateResponsesToolCompletion(model, prompt, tools, rounds, parameters = {}, systemPrompt, extraOptions) {
    const request = this.buildResponsesRequest(model, prompt, parameters, systemPrompt, extraOptions);
    for (const round of rounds) {
      request.input.push(...round.assistantMessage);
      for (const result of round.results) {
        request.input.push({ type: 'function_call_output', call_id: result.id, output: result.content });
      }
    }
    // strict: false keeps free-form objects such as query_params working.
    request.tools = tools.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    }));
    request.tool_choice = 'auto';

    // Choosing tools shouldn't wait on a model's default effort, usually medium.
    if (!request.reasoning && OPENAI_REASONING_MODELS.test(model) && !OPENAI_NO_EFFORT_MODELS.test(model)) {
      request.reasoning = { effort: 'low' };
    }

    try {
      const response = await this.createResponse(request);
      const toolCalls = (response.output || [])
        .filter(item => item.type === 'function_call')
        .map(item => ({ id: item.call_id, name: item.name, arguments: item.arguments || '{}' }));

      return {
        content: this.responsesOutputText(response),
        tool_calls: toolCalls,
        assistantMessage: response.output || [],
        finish_reason: this.responsesFinishReason(response, toolCalls.length > 0),
        usage: this.responsesUsage(model, response.usage, request, response),
      };
    } catch (error) {
      throw this.responsesError(error);
    }
  }

  /** Anthropic variant of generateToolCompletion (native Messages API tool use). */
  async generateAnthropicToolCompletion(
    model,
    prompt,
    tools,
    rounds = [],
    parameters = {},
    systemPrompt = null,
    extraOptions = {}
  ) {
    const messages = [{ role: 'user', content: this.toAnthropicContent(prompt) }];
    for (const round of rounds) {
      messages.push(round.assistantMessage);
      messages.push({
        role: 'user',
        content: round.results.map(result => ({
          type: 'tool_result',
          tool_use_id: result.id,
          content: result.content,
          ...(result.is_error && { is_error: true }),
        })),
      });
    }

    const params = {
      model,
      max_tokens: parameters.max_tokens || parameters.max_completion_tokens || 16000,
      messages,
      tools: tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      })),
    };

    if (systemPrompt && systemPrompt.trim()) {
      params.system = systemPrompt.trim();
    }
    if (parameters.temperature != null && !this.isFixedTemperatureModel(model)) {
      params.temperature = Math.min(parameters.temperature, 1);
    }
    if (parameters.stop) {
      params.stop_sequences = [].concat(parameters.stop);
    }
    const effort = this.toAnthropicEffort(model, parameters.reasoning_effort);
    if (effort) {
      params.output_config = { effort };
    }
    if (extraOptions.prompt_cache_key) {
      params.cache_control = { type: 'ephemeral' };
    }

    let messagesApi = this.anthropicClient.messages;
    if (ANTHROPIC_FALLBACK_MODELS.test(model)) {
      params.betas = [ANTHROPIC_FALLBACK_BETA];
      params.fallbacks = 'default';
      messagesApi = this.anthropicClient.beta.messages;
    }

    try {
      const message = await messagesApi.stream(params).finalMessage();

      const usage = message.usage;
      const cachedTokens = usage.cache_read_input_tokens || 0;
      const cacheWriteTokens = usage.cache_creation_input_tokens || 0;
      const promptTokens = usage.input_tokens + cachedTokens + cacheWriteTokens;
      const completionTokens = usage.output_tokens;

      return {
        content: message.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join(''),
        tool_calls: message.content
          .filter(block => block.type === 'tool_use')
          .map(block => ({ id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) })),
        assistantMessage: { role: 'assistant', content: message.content },
        finish_reason: ANTHROPIC_FINISH_REASONS[message.stop_reason] || 'stop',
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          cached_tokens: cachedTokens,
          cost: this.calculateCost(
            message.model || model,
            promptTokens,
            completionTokens,
            cachedTokens,
            cacheWriteTokens
          ),
        },
      };
    } catch (error) {
      throw new Error(`${this.provider} API Error: ${error.message}`);
    }
  }

  /** Convert OpenAI-style content parts (text / image_url) to Anthropic content blocks. */
  toAnthropicContent(prompt) {
    if (!Array.isArray(prompt)) {
      return prompt;
    }
    return prompt.map(part => {
      if (part.type !== 'image_url') {
        return part; // text parts share the same shape
      }
      const url = part.image_url?.url || '';
      const dataUrl = url.match(/^data:([^;]+);base64,(.*)$/s);
      return dataUrl
        ? { type: 'image', source: { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] } }
        : { type: 'image', source: { type: 'url', url } };
    });
  }

  /** Map the agent's reasoning_effort onto the levels each Claude model accepts. */
  toAnthropicEffort(model, reasoningEffort) {
    if (!reasoningEffort || !ANTHROPIC_EFFORT_MODELS.test(model)) {
      return null;
    }
    if (reasoningEffort === 'none' || reasoningEffort === 'minimal') {
      return 'low';
    }
    if (reasoningEffort === 'xhigh' && !ANTHROPIC_CURRENT_GEN_MODELS.test(model)) {
      return 'high';
    }
    return reasoningEffort;
  }

  /**
   * Convert an OpenAI-style JSON schema into one Claude structured outputs accept:
   * every object needs additionalProperties: false and type arrays become anyOf.
   * Free-form objects (no properties, e.g. tool_parameters) can't be expressed, so
   * they are requested as JSON-encoded strings and their paths recorded in
   * jsonStringPaths for decodeJsonStringPaths.
   */
  toAnthropicSchema(node, path = [], jsonStringPaths = []) {
    if (!node || typeof node !== 'object') {
      return node;
    }

    if (Array.isArray(node.type)) {
      const { type, description, ...rest } = node;
      return {
        ...(description && { description }),
        anyOf: type.map(t => this.toAnthropicSchema({ ...rest, type: t }, path, jsonStringPaths)),
      };
    }

    if (node.type === 'object') {
      const entries = Object.entries(node.properties || {});
      if (entries.length === 0 && path.length > 0) {
        jsonStringPaths.push(path);
        return {
          type: 'string',
          description: `${node.description ? `${node.description} ` : ''}Encode as a JSON object string.`,
        };
      }
      return {
        ...node,
        properties: Object.fromEntries(
          entries.map(([key, value]) => [
            key,
            this.toAnthropicSchema(value, [...path, key], jsonStringPaths),
          ])
        ),
        additionalProperties: false,
      };
    }

    if (node.type === 'array' && node.items) {
      return {
        ...node,
        items: this.toAnthropicSchema(node.items, [...path, '[]'], jsonStringPaths),
      };
    }

    return node;
  }

  /** Decode the JSON-string fields recorded by toAnthropicSchema back into objects. */
  decodeJsonStringPaths(text, jsonStringPaths) {
    if (jsonStringPaths.length === 0) {
      return text;
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }

    const decodeAt = (container, path) => {
      if (!container || typeof container !== 'object') {
        return;
      }
      const [head, ...rest] = path;
      const keys = head === '[]' ? [...container.keys?.() ?? []] : [head];
      for (const key of keys) {
        if (rest.length > 0) {
          decodeAt(container[key], rest);
        } else if (typeof container[key] === 'string') {
          try {
            container[key] = JSON.parse(container[key]);
          } catch {
            // Leave the raw string; callers already handle bad tool parameters.
          }
        }
      }
    };

    jsonStringPaths.forEach(path => decodeAt(parsed, path));
    return JSON.stringify(parsed);
  }

  async createEmbedding(options) {
    const { model = 'text-embedding-3-small', input } = options;

    if (!input) {
      throw new Error('Input text is required for embedding');
    }

    try {
      const response = await this.client.embeddings.create({
        model,
        input,
      });

      if (!response.data || response.data.length === 0) {
        throw new Error('No embedding data returned');
      }

      return {
        data: response.data,
        model: response.model,
        usage: response.usage,
      };
    } catch (error) {
      throw new Error(`${this.provider} Embedding API Error: ${error.message}`);
    }
  }
}

module.exports = OpenAIService;
