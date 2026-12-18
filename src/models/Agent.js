const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { SERVICE_TIERS } = require('../config/modelPricing');

const agentSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      default: uuidv4,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
    },
    type: {
      type: String,
      enum: ['chatbot', 'task', 'workflow', 'api', 'flow'],
      required: true,
      default: 'chatbot',
    },
    organization: {
      type: String,
      ref: 'Organization',
      required: true,
    },
    project: {
      type: String,
      ref: 'Project',
      required: true,
    },
    system_prompt: {
      type: String,
      required: [
        function () {
          // system_prompt is optional when graph mode is enabled and prompt_sections are provided
          if (this.config?.enable_small_agent_graph) {
            const ps = this.config?.prompt_sections || {};
            const hasStructured = Object.values(ps).some(v => v && v.length > 0);
            if (hasStructured) return false;
          }
          return true;
        },
        'system_prompt is required (unless graph mode is enabled with prompt_sections)',
      ],
      default: '',
    },
    api_key: {
      type: String,
      ref: 'ApiKey',
      required: true,
    },
    llm_settings: {
      model: {
        type: String,
        required: true,
      },
      parameters: {
        temperature: {
          type: Number,
          min: 0,
          max: 2,
          default: 0.7,
        },
        max_tokens: {
          type: Number,
          min: 1,
          default: 1000,
        },
        top_p: {
          type: Number,
          min: 0,
          max: 1,
          default: 1,
        },
        frequency_penalty: {
          type: Number,
          min: -2,
          max: 2,
          default: 0,
        },
        presence_penalty: {
          type: Number,
          min: -2,
          max: 2,
          default: 0,
        },
        // Omitted from provider requests when null, so the model's own default applies.
        reasoning_effort: {
          type: String,
          enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', null],
          default: null,
        },
        // OpenAI processing tier: "fast" and "ultrafast" answer sooner at a higher
        // price. Ignored by other providers. When null no tier is sent, so the
        // OpenAI project's own setting applies.
        service_tier: {
          type: String,
          enum: [...SERVICE_TIERS, null],
          default: null,
        },
      },
    },
    tools: [
      {
        name: {
          type: String,
          required: true,
        },
        description: {
          type: String,
          required: true,
        },
        parameters: {
          type: mongoose.Schema.Types.Mixed,
          default: {},
        },
        enabled: {
          type: Boolean,
          default: true,
        },
      },
    ],
    // Message hooks — lightweight processors that run on every message
    // regardless of conversation state (human-controlled, agent-controlled, etc.)
    hooks: [
      {
        name: {
          type: String,
          required: true,
        },
        enabled: {
          type: Boolean,
          default: true,
        },
        // 'llm' — runs a cheap LLM call with prompt + agent tools
        // 'webhook' — POSTs message content + operator info to a URL
        // 'regenerate_title' — regenerates the conversation title using the agent's title generation logic
        type: {
          type: String,
          enum: ['llm', 'webhook', 'regenerate_title'],
          required: true,
        },
        // When the hook fires
        trigger: {
          type: String,
          enum: [
            'every_message',           // fires on all messages (user + operator)
            'user_message_only',       // fires only on user messages
            'human_controlled_only',   // fires only when conversation is human-controlled
            'new_conversation',        // fires when a new conversation is created
            'inactivity',              // fires after N seconds of no messages
            'email_draft_ready',       // fires when an email agent produces a drafted reply
          ],
          required: true,
        },
        // Inactivity trigger config
        inactivity_seconds: {
          type: Number,
          default: 60,
          min: 10,
        },
        // Only fire the inactivity hook when the conversation is in this state
        inactivity_condition: {
          type: String,
          enum: ['any', 'human_controlled_only', 'agent_controlled_only'],
          default: 'any',
        },
        // LLM hook config
        prompt: {
          type: String,
          default: null,
        },
        model: {
          type: String,
          default: null, // Falls back to agent's llm_settings.model
        },
        // Webhook hook config
        webhook_url: {
          type: String,
          default: null,
        },
        webhook_secret: {
          type: String,
          default: null,
        },
        // Maximum number of messages to include as context (for LLM hooks)
        context_messages: {
          type: Number,
          default: 5,
          min: 1,
          max: 50,
        },
      },
    ],
    config: {
      // Chatbot specific config
      max_conversation_length: {
        type: Number,
        default: 50,
      },
      auto_end_after_minutes: {
        type: Number,
        default: 30,
      },
      context_window_strategy: {
        type: String,
        enum: ['truncate', 'summarize', 'sliding'],
        default: 'truncate',
      },
      // Task agent specific config
      timeout_seconds: {
        type: Number,
        default: 300,
      },
      max_tool_calls: {
        type: Number,
        default: 10,
      },
      // General config
      enable_thinking: {
        type: Boolean,
        default: true,
      },
      thinking_depth: {
        type: String,
        enum: ['basic', 'detailed', 'verbose'],
        default: 'basic',
      },
      // Streaming config
      enable_streaming: {
        type: Boolean,
        default: false,
      },
      // Language enforcement config
      enforce_language_detection: {
        type: Boolean,
        default: true,
      },
      attachment_processing: {
        enabled: { type: Boolean, default: true },
        extract_documents: { type: Boolean, default: true },
        summarize_documents: { type: Boolean, default: true },
        document_model: { type: String, default: null },
        interpret_images: { type: Boolean, default: false },
        image_model: { type: String, default: null },
        max_extracted_chars: { type: Number, default: 20_000, min: 1000, max: 100_000 },
        max_description_chars: { type: Number, default: 4_000, min: 250, max: 20_000 },
      },
      // Tool results from earlier turns that go back into the prompt, so the
      // agent can answer follow-ups from data it already fetched. Budgets are
      // estimated tokens. The most recent turn that used tools stays as the
      // agent saw it, up to max_tokens_latest_turn; older turns share
      // max_tokens, newest first, and once it is used up older calls keep
      // only their parameters.
      tool_context: {
        enabled: { type: Boolean, default: true },
        max_tokens_latest_turn: { type: Number, default: 8000, min: 0, max: 20_000 },
        max_tokens: { type: Number, default: 3000, min: 0, max: 20_000 },
        max_tokens_per_turn: { type: Number, default: 2000, min: 0, max: 20_000 },
      },
      // ISO 639-1 language codes to generate translations for.
      // When set, conversation titles and summaries are translated into each
      // listed language and stored alongside the primary (English) value.
      // Example: ["nl", "fr", "de"]
      required_languages: {
        type: [String],
        default: [],
      },
      // Optional custom prompt for generating a user-facing display summary.
      // When set, an additional LLM call formats the structured summary into
      // human-readable text using this prompt. Does not affect the internal
      // structured summary used for context/token-saving.
      display_summary_prompt: {
        type: String,
        default: null,
      },
      // Optional custom prompt for generating conversation titles.
      // When set, this prompt is used instead of the default title generation prompt.
      // The conversation messages will be appended as context.
      title_generation_prompt: {
        type: String,
        default: null,
      },
      // Small agent graph mode (optional, chatbot-only)
      // When true, routes chatbot reasoning through a multi-role orchestrator
      // (planner → responder → optional critic) instead of the single iterative loop.
      enable_small_agent_graph: {
        type: Boolean,
        default: false,
      },
      // When enable_small_agent_graph is true, controls whether the critic
      // validation step runs after the responder. Default: true.
      graph_enable_critic: {
        type: Boolean,
        default: true,
      },
      // Show the planner's funnel state to the responder. When false, the responder
      // prompt doesn't depend on the planner's last round, so the responder starts
      // while that round runs (native planner) and its reply is kept unless the
      // planner asks for more tools. Default: true.
      graph_responder_funnel_state: {
        type: Boolean,
        default: true,
      },
      // How the graph planner calls tools. "native" uses the provider's tool
      // calling and re-plans after every batch of results; "json" uses the
      // older JSON-plan rounds. Native falls back to JSON automatically when
      // the provider rejects tool calling.
      graph_planner_mode: {
        type: String,
        enum: ['native', 'json'],
        default: 'native',
      },
      // Per-step model overrides for the small agent graph.
      // Each field is optional — when omitted the agent's main llm_settings.model is used.
      // Example for OpenAI:
      //   planner_model:   "gpt-4.1-mini"   (cheap, fast, good at structured output)
      //   responder_model: "gpt-4.1"        (full quality for user-facing text)
      //   critic_model:    "gpt-4.1-mini"   (cheap, only needs to judge quality)
      graph_models: {
        planner_model: {
          type: String,
          default: null,
        },
        responder_model: {
          type: String,
          default: null,
        },
        critic_model: {
          type: String,
          default: null,
        },
        // Per-step overrides of llm_settings.parameters.service_tier, e.g. a fast
        // responder with a standard planner. "default" forces the standard tier.
        planner_service_tier: { type: String, enum: [...SERVICE_TIERS, null], default: null },
        responder_service_tier: { type: String, enum: [...SERVICE_TIERS, null], default: null },
        critic_service_tier: { type: String, enum: [...SERVICE_TIERS, null], default: null },
        // Model that selects skills when Jev isn't used. When omitted, a small
        // model from the agent's provider is used (see agentGraph/skills.js).
        selector_model: {
          type: String,
          default: null,
        },
      },
      // How agent.skills are selected and kept active (graph mode only).
      skill_selection: {
        // Jev probability at or above this activates a skill; at or below no_threshold rejects it.
        // If any value falls in between, the selector model judges all skills and decides.
        yes_threshold: { type: Number, default: 0.7, min: 0, max: 1 },
        no_threshold: { type: Number, default: 0.3, min: 0, max: 1 },
        max_active: { type: Number, default: 3, min: 1 },
        // A skill is released after this many turns without being selected, or
        // when this many hours pass since it was last selected.
        idle_turns: { type: Number, default: 6, min: 1 },
        idle_hours: { type: Number, default: 24, min: 1 },
      },
      // Optional TypeSafe Jev classifier: fast yes/no/choice decisions that replace
      // or short-circuit LLM calls. Every feature falls back to the LLM path when
      // Jev errors or is below min_confidence.
      jev: {
        api_key: { type: String, ref: 'ApiKey', default: null }, // provider must be "typesafe"
        model: { type: String, default: 'jev-latest' },
        min_confidence: { type: Number, default: 0.85, min: 0.5, max: 1 },
        critic_precheck: { type: Boolean, default: false },
        planner_gate: { type: Boolean, default: false },
        language_detection: { type: Boolean, default: false },
        procedure_matching: { type: Boolean, default: false },
        skill_selection: { type: Boolean, default: false },
        email_triage: { type: Boolean, default: false },
        responder_routing: {
          enabled: { type: Boolean, default: false },
          fast_model: { type: String, default: null },
          powerful_model: { type: String, default: null }, // null = graph responder model
        },
      },
      // Optional structured prompt sections for graph agents.
      // When any field is non-empty the graph pipeline derives role-specific
      // prompts from these sections instead of the raw system_prompt.
      // ReAct mode continues to use system_prompt as-is.
      prompt_sections: {
        identity_and_tone: { type: String, default: '' },
        tools_and_apis: { type: String, default: '' },
        conversation_flow: { type: String, default: '' },
        output_format: { type: String, default: '' },
        guardrails: { type: String, default: '' },
        domain_workflows: { type: String, default: '' },
      },
      // Human handoff configuration
      handoff_config: {
        allow_agent_handoff: {
          type: Boolean,
          default: true,
        },
        auto_handoff_triggers: [String], // Keywords that trigger automatic handoff
        handoff_message_template: {
          type: String,
          default:
            'I understand this requires specialized assistance. Let me connect you with one of our team members who can better help you with this. Please wait a moment.',
        },
        max_failed_attempts: {
          type: Number,
          default: 3, // Auto-handoff after failures
        },
        // When true, the agent can only trigger handoff if at least one
        // external operator with status 'online' exists for this project.
        require_online_operator: {
          type: Boolean,
          default: false,
        },
        // Webhook called when a human handoff is requested.
        // The POST body includes: conversation_id, agent_id, reason, urgency,
        // context_summary, timestamp.
        // If webhook_secret is set, the request will include an
        // X-Webhook-Signature header (HMAC-SHA256 of the raw body, hex-encoded).
        webhook_url: {
          type: String,
          default: null,
        },
        webhook_secret: {
          type: String,
          default: null,
        },
        // Handoff fallback: if no human joins within fallback_timeout_seconds,
        // the AI sends a holding message generated from fallback_prompt.
        // Set fallback_timeout_seconds to null (default) to disable.
        fallback_timeout_seconds: {
          type: Number,
          default: null, // null = disabled
          min: 10,
        },
        // System instruction used to generate the fallback message.
        // The agent will see the latest conversation context plus this instruction.
        fallback_prompt: {
          type: String,
          default:
            'The human operator has not joined yet. Politely let the user know you are still waiting for an operator to connect, apologise for the delay, and offer to help with anything you can in the meantime.',
        },
        // Maximum number of AI fallback messages to send while waiting.
        // After this limit is reached the AI stops sending fallbacks.
        max_fallback_attempts: {
          type: Number,
          default: 1,
          min: 1,
        },
      },
    },
    question_suggestions: {
      enabled: {
        type: Boolean,
        default: false,
      },
      count: {
        type: Number,
        default: 3,
        min: 1,
        max: 5,
      },
      api_key: {
        type: String,
        ref: 'ApiKey',
      },
      model: {
        type: String,
      },
      custom_prompt: {
        type: String,
      },
    },
    is_active: {
      type: Boolean,
      default: true,
    },
    version: {
      type: Number,
      default: 1,
    },
    // Message transformers: post-process AI responses before sending to channels.
    // Each transformer matches a regex pattern, calls a webhook, and replaces
    // the match with a channel-specific rich message (card, interactive, etc.)
    message_transformers: [
      {
        name: { type: String, required: true },
        pattern: { type: String, required: true }, // Regex with capture groups
        webhook_url: { type: String, required: true },
        webhook_secret: { type: String }, // Shared secret for HMAC-SHA256 signing
        channels: [{ type: String }], // Empty = all non-website channels
        fallback: {
          type: { type: String, enum: ['text', 'remove', 'passthrough'], default: 'passthrough' },
        },
        timeout_ms: { type: Number, default: 5000 },
        enabled: { type: Boolean, default: true },
      },
    ],
    // Configurable procedures — deterministic multi-step flows (e.g. a refund
    // request) a chatbot should follow when a matching situation is detected.
    // Definitions are pinned onto the conversation (procedure_snapshot) when a
    // run starts, so editing a procedure never changes an already-running one.
    procedures: [
      {
        id: { type: String, required: true, default: uuidv4 },
        name: { type: String, required: true, trim: true },
        description: { type: String, default: '' },
        enabled: { type: Boolean, default: true },
        trigger: {
          // Semantic "when to use this procedure" description matched by meaning, not keywords
          description: { type: String, default: '' },
          examples: [String], // Example trigger phrases shown in the UI
        },
        response_policy: {
          type: String,
          enum: ['collect_before_answer', 'answer_while_collecting'],
          default: 'collect_before_answer',
        },
        steps: [
          {
            id: { type: String, required: true, default: uuidv4 },
            type: {
              type: String,
              enum: ['collect', 'ask', 'request_document', 'answer', 'tool_action', 'escalate'],
              required: true,
            },
            name: { type: String, required: true, trim: true },
            description: { type: String, default: '' },
            required: { type: Boolean, default: true },
            // For collect/ask steps: key values are stored under in collected_fields
            field_key: { type: String, default: null },
            field_type: {
              type: String,
              enum: ['string', 'number', 'boolean'],
              default: 'string',
            },
            // Step only applies when a previously collected field has a given value
            // (e.g. only request a photo when reason === "damage")
            condition: {
              field_key: { type: String, default: null },
              equals: { type: mongoose.Schema.Types.Mixed, default: null },
            },
            // Optional server-side validation for collect/ask steps (e.g. an
            // api_caller lookup to confirm an order number exists)
            validation_tool: { type: String, default: null },
            validation_parameters: { type: mongoose.Schema.Types.Mixed, default: {} },
            // For tool_action/escalate steps: the agent tool this step represents.
            // That tool is blocked until all preceding required steps are complete.
            gated_tool: { type: String, default: null },
          },
        ],
      },
    ],
    // Skills — task instructions loaded only on the turns that need them (graph
    // mode only). Guidance, not enforcement: use procedures for required steps.
    skills: [
      {
        id: { type: String, required: true, default: uuidv4 },
        name: { type: String, required: true, trim: true },
        // When to use this skill. The selector reads this, not the instructions.
        description: { type: String, required: true },
        // Optional near-misses this skill should not be selected for.
        not_for: { type: String, default: '' },
        instructions: { type: String, required: true },
        enabled: { type: Boolean, default: true },
      },
    ],
    // Flow agents (type 'flow'): conversations are run by the deterministic flow
    // engine (services/flow) from the flow's published version, not by the LLM.
    flow_config: {
      flow_id: { type: String, ref: 'Flow', default: null },
      // Groups participants across agents of one campaign (defaults to the agent)
      campaign_key: { type: String, default: null, trim: true },
    },
    // Opt-out keywords. When enabled, checked on every inbound message, in every channel
    // mode (flow, LLM, human-controlled), before anything else runs. See services/optOutService.js
    opt_out: {
      // Not set → on for flow agents, off for every other agent type
      enabled: { type: Boolean, default: undefined },
      // Matched case- and accent-insensitively against the whole message
      keywords: {
        type: [String],
        default: undefined, // undefined → defaults (STOP, UNSUBSCRIBE, PARAR, CANCELAR, SAIR, BAJA)
      },
      // Template quick-reply payloads that mean "opt out"
      payloads: { type: [String], default: undefined },
      // Per-locale confirmation, e.g. { 'en-GB': '...', 'fr-FR': '...' }; a string is used for every locale
      confirmation_message: { type: mongoose.Schema.Types.Mixed, default: null },
      // Keywords that undo an opt-out (empty by default)
      opt_in_keywords: { type: [String], default: undefined },
      opt_in_confirmation_message: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    // GDPR configuration
    gdpr: {
      // Encrypt message content at rest using AES-256 (see src/utils/encryption.js)
      encrypt_messages: {
        type: Boolean,
        default: false,
      },
      // Auto-delete conversations and executions older than N days (null = disabled)
      retention_days: {
        type: Number,
        default: null,
        min: 1,
      },
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// api_caller secrets are stored encrypted (utils/toolSecrets.js). Runs on every
// save, so secrets set through any path (API, config endpoints, scripts) are
// encrypted before they reach the database.
agentSchema.pre('save', function (next) {
  try {
    const { encryptToolParameters, TOOLS_WITH_AUTH } = require('../utils/toolSecrets');
    let changed = false;
    for (const tool of this.tools || []) {
      if (!TOOLS_WITH_AUTH.has(tool.name) || !tool.parameters) continue;
      const result = encryptToolParameters(tool.parameters);
      if (result.changed) {
        tool.parameters = result.parameters;
        changed = true;
      }
    }
    if (changed) this.markModified('tools');
    next();
  } catch (error) {
    next(error);
  }
});

// Ensure unique agent names within a project
agentSchema.index({ project: 1, name: 1 }, { unique: true });

// Virtual for conversations (only relevant for chatbot agents)
agentSchema.virtual('conversations', {
  ref: 'Conversation',
  localField: '_id',
  foreignField: 'agent',
  justOne: false,
});

// Virtual for executions (for task/workflow agents)
agentSchema.virtual('executions', {
  ref: 'AgentExecution',
  localField: '_id',
  foreignField: 'agent',
  justOne: false,
});

// Method to configure API endpoints for api_caller tool
agentSchema.methods.configureApiEndpoints = function (
  endpointsConfig,
  authConfig,
  summarizationConfig
) {
  const apiCallerTool = this.tools.find(tool => tool.name === 'api_caller');
  if (!apiCallerTool) {
    throw new Error('API caller tool not found in agent tools');
  }

  // Merge new configuration with existing parameters
  apiCallerTool.parameters = {
    ...apiCallerTool.parameters,
    endpoints: endpointsConfig,
    authentication: authConfig,
  };

  // Add summarization config if provided
  if (summarizationConfig && Object.keys(summarizationConfig).length > 0) {
    apiCallerTool.parameters.summarization = summarizationConfig;
  }

  return this.save();
};

// Method to get API endpoints configuration
agentSchema.methods.getApiEndpoints = function () {
  const apiCallerTool = this.tools.find(tool => tool.name === 'api_caller');
  if (!apiCallerTool) {
    return null;
  }

  return {
    endpoints: apiCallerTool.parameters?.endpoints || {},
    authentication: apiCallerTool.parameters?.authentication || {},
    summarization: apiCallerTool.parameters?.summarization || {},
  };
};

// Method to configure FAQ questions and answers for faq tool
agentSchema.methods.configureFAQs = function (faqsConfig) {
  const faqTool = this.tools.find(tool => tool.name === 'faq');
  if (!faqTool) {
    throw new Error('FAQ tool not found in agent tools');
  }

  // Merge new configuration with existing parameters
  faqTool.parameters = {
    ...faqTool.parameters,
    faqs: faqsConfig,
  };

  return this.save();
};

// Method to get FAQ configuration
agentSchema.methods.getFAQs = function () {
  const faqTool = this.tools.find(tool => tool.name === 'faq');
  if (!faqTool) {
    return null;
  }

  return {
    faqs: faqTool.parameters?.faqs || [],
    enable_partial_matching:
      faqTool.parameters?.enable_partial_matching !== false,
    default_threshold: faqTool.parameters?.default_threshold || 0.7,
  };
};

// Method to configure question suggestions
agentSchema.methods.configureQuestionSuggestions = function (config) {
  this.question_suggestions = {
    ...this.question_suggestions,
    ...config,
  };
  return this.save();
};

// Method to get question suggestions configuration
agentSchema.methods.getQuestionSuggestions = function () {
  return {
    enabled: this.question_suggestions.enabled || false,
    count: this.question_suggestions.count || 3,
    api_key: this.question_suggestions.api_key,
    model: this.question_suggestions.model,
    custom_prompt: this.question_suggestions.custom_prompt,
  };
};

// Method to configure web search tool
agentSchema.methods.configureWebSearch = function (config) {
  const webSearchTool = this.tools.find(tool => tool.name === 'web_search');
  if (!webSearchTool) {
    throw new Error('Web search tool not found in agent tools');
  }

  // Merge new configuration with existing parameters
  webSearchTool.parameters = {
    ...webSearchTool.parameters,
    ...config,
  };

  return this.save();
};

// Method to get web search configuration
agentSchema.methods.getWebSearchConfig = function () {
  const webSearchTool = this.tools.find(tool => tool.name === 'web_search');
  if (!webSearchTool) {
    return null;
  }

  return {
    provider: webSearchTool.parameters?.provider || 'brave',
    default_max_results: webSearchTool.parameters?.default_max_results || 5,
    // Don't expose the actual API key, only whether it's configured
    has_api_key: !!webSearchTool.parameters?.encrypted_api_key,
  };
};

// Method to configure webpage scraper tool
agentSchema.methods.configureWebpageScraper = function (config) {
  const webpageScraperTool = this.tools.find(
    tool => tool.name === 'webpage_scraper'
  );
  if (!webpageScraperTool) {
    throw new Error('Webpage scraper tool not found in agent tools');
  }

  // Merge new configuration with existing parameters
  webpageScraperTool.parameters = {
    ...webpageScraperTool.parameters,
    ...config,
  };

  return this.save();
};

// Method to get webpage scraper configuration
agentSchema.methods.getWebpageScraperConfig = function () {
  const webpageScraperTool = this.tools.find(
    tool => tool.name === 'webpage_scraper'
  );
  if (!webpageScraperTool) {
    return null;
  }

  return {
    provider: webpageScraperTool.parameters?.provider || 'local',
    // Don't expose the actual API key, only whether it's configured
    has_api_key: !!webpageScraperTool.parameters?.encrypted_api_key,
  };
};

// Method to configure Google Calendar tool
agentSchema.methods.configureGoogleCalendar = function (config) {
  const googleCalendarTool = this.tools.find(
    tool => tool.name === 'google_calendar'
  );
  if (!googleCalendarTool) {
    throw new Error('Google Calendar tool not found in agent tools');
  }

  // Merge new configuration with existing parameters
  googleCalendarTool.parameters = {
    ...googleCalendarTool.parameters,
    ...config,
  };

  return this.save();
};

// Method to get Google Calendar configuration
agentSchema.methods.getGoogleCalendarConfig = function () {
  const googleCalendarTool = this.tools.find(
    tool => tool.name === 'google_calendar'
  );
  if (!googleCalendarTool) {
    return null;
  }

  return {
    calendar_id: googleCalendarTool.parameters?.calendar_id || 'primary',
    timezone: googleCalendarTool.parameters?.timezone || 'UTC',
    // Don't expose the actual tokens, only whether they're configured
    has_access_token: !!googleCalendarTool.parameters?.encrypted_access_token,
    has_refresh_token: !!googleCalendarTool.parameters?.encrypted_refresh_token,
    user_email: googleCalendarTool.parameters?.user_email || null,
    configured_at: googleCalendarTool.parameters?.configured_at || null,
  };
};

// Method to configure voice (TTS) for presentation and future voice features
agentSchema.methods.configureVoice = function (config) {
  const VOICE_TOOLS = ['add_slide', 'generate_slide_audio'];

  // Apply config to all voice-capable tools that are attached to this agent
  let configured = false;
  for (const toolName of VOICE_TOOLS) {
    const tool = this.tools.find(t => t.name === toolName);
    if (tool) {
      tool.parameters = { ...tool.parameters, ...config };
      configured = true;
    }
  }

  if (!configured) {
    throw new Error(
      'No voice-capable tools found on this agent. Add add_slide or generate_slide_audio first.'
    );
  }

  return this.save();
};

// Method to get voice configuration (never exposes raw keys)
agentSchema.methods.getVoiceConfig = function () {
  const tool =
    this.tools.find(t => t.name === 'generate_slide_audio') ||
    this.tools.find(t => t.name === 'add_slide');

  if (!tool) return null;

  return {
    provider: tool.parameters?.provider || 'openai',
    voice_id: tool.parameters?.voice_id || null,
    model: tool.parameters?.model || null,
    has_elevenlabs_api_key: !!tool.parameters?.elevenlabs_api_key,
  };
};

module.exports = mongoose.model('Agent', agentSchema);
