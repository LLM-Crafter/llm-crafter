const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

const messageSchema = new mongoose.Schema({
  role: {
    type: String,
    enum: ['user', 'assistant', 'system', 'tool', 'human_operator'],
    required: true,
  },
  content: {
    type: String,
    required: false,
    default: '',
  },
  timestamp: {
    type: Date,
    default: Date.now,
  },
  // Handler information for tracking who sent the message
  handler_info: {
    agent_id: String, // If message was from agent
    human_operator: {
      // If message was from human (internal llm-crafter user)
      user_id: String,
      name: String,
      email: String,
      timestamp: Date,
    },
    external_operator: {
      // If message was from an external operator (3rd party integration)
      external_id: String,
      name: String,
      email: String,
      avatar_url: String,
      timestamp: Date,
    },
    channel_app_operator: {
      // If message was sent by someone at the business directly from the channel's own
      // app (e.g. the Instagram app), not through llm-crafter. Recorded from the echo webhook.
      channel: String,
      account_id: String, // The business's account ID on the channel
      timestamp: Date, // When the platform says it was sent
    },
  },
  // Agent thinking process (only for assistant messages)
  thinking_process: [
    {
      step: String,
      reasoning: String,
      // Planner round the step belongs to (graph agents)
      round: Number,
      // ms from the start of the turn to the start of the step, and how long it
      // took; steps that ran at the same time overlap
      started_ms: Number,
      duration_ms: Number,
      timestamp: {
        type: Date,
        default: Date.now,
      },
    },
  ],
  // Tools used in this message
  tools_used: [
    {
      tool_name: String,
      parameters: mongoose.Schema.Types.Mixed,
      result: mongoose.Schema.Types.Mixed,
      // No default: messages saved before these were stored have neither, and
      // readers fall back to whether there is a result (see utils/toolContext).
      success: Boolean,
      error: mongoose.Schema.Types.Mixed,
      execution_time_ms: Number,
      timestamp: {
        type: Date,
        default: Date.now,
      },
    },
  ],
  // Token usage for this message
  token_usage: {
    prompt_tokens: Number,
    completion_tokens: Number,
    total_tokens: Number,
    cost: Number,
  },
  // Mark if message is part of a summary
  is_summarized: {
    type: Boolean,
    default: false,
  },
  // Machine-readable code for system state-transition messages
  // Allows 3rd-party applications to render these messages as they please
  code: {
    type: String,
    enum: ['HUMAN_JOINED', 'AI_JOINED', 'HANDOFF_REFUSED', 'HANDOFF_REQUESTED', 'TEMPLATE_SENT', 'ANSWER_GATE_SKIPPED', 'OPT_OUT', 'OPT_IN', 'FLOW_HANDOFF'],
    default: null,
  },
  // Channel-specific information for each message
  channel_info: {
    channel: String, // 'whatsapp', 'telegram', 'email', 'instagram', 'messenger', 'website'
    message_id: String, // Platform-specific message ID
    reply_to: String, // For threading/replies
    media: [
      {
        file_id: String,
        type: { type: String }, // 'image', 'video', 'document', 'audio'
        url: String,
        mime_type: String,
        file_size: Number,
        filename: String,
        content_disposition: String,
        cid: String,
        stored: { type: Boolean, default: false },
        // s3 | gridfs | none (see models/MediaAsset.js); file_id is the MediaAsset ID
        storage: String,
        provider_media_id: String,
        description: String,
        interpretation_status: {
          type: String,
          enum: ['pending', 'completed', 'unsupported', 'failed'],
          default: 'pending',
        },
        interpretation_error: String,
        interpreted_at: Date,
        interpretation_model: String,
      },
    ],
    // Email-specific fields — stored as Mixed so any shape is accepted.
    // See channel_info.email schema in docs/api/individual-api-endpoints.md.
    email: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  // Emoji reaction the end user left on this message from their channel
  // (WhatsApp, Instagram, Messenger). Matched via channel_info.message_id.
  // emoji is null once the user takes the reaction back; timestamp is server
  // time of the last change so pollers can pick it up via `since`.
  reaction: {
    emoji: String,
    timestamp: Date,
  },
  // Free-form metadata for channel-specific annotations (e.g. outbound_id,
  // outbound_state for email drafts/sent tracking).
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: undefined,
  },
});

const conversationSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      default: uuidv4,
    },
    agent: {
      type: String,
      ref: 'Agent',
      required: true,
    },
    user_identifier: {
      type: String,
      required: true,
      trim: true,
    },
    title: {
      type: String,
      trim: true,
    },
    // Per-language translations of the conversation title (ISO 639-1 codes)
    title_translations: [
      {
        lang: { type: String, required: true },
        text: { type: String, required: true },
      },
    ],
    messages: [messageSchema],
    // Channel where this conversation is taking place
    channel: {
      type: String,
      enum: ['website', 'whatsapp', 'telegram', 'email', 'instagram', 'messenger'],
      default: 'website',
    },
    // Channel-specific metadata
    channel_metadata: {
      // WhatsApp specific
      whatsapp: {
        phone_number: String,
        profile_name: String,
        wa_id: String, // WhatsApp user ID
      },
      // Telegram specific
      telegram: {
        chat_id: Number,
        username: String,
        first_name: String,
        last_name: String,
      },
      // Email specific
      email: {
        from_email: String,
        from_name: String,
        subject: String,
        thread_id: String, // For email threading
        message_id: String,
        provider_message_id: String,
        provider_thread_id: String,
        mail_account: String, // MailAccount _id — used by frontend to build outbound URLs
      },
      // Website specific
      website: {
        session_id: String,
        ip_address: String,
        user_agent: String,
      },
    },
    // Track if conversation spans multiple channels
    channel_history: [
      {
        channel: String,
        switched_at: {
          type: Date,
          default: Date.now,
        },
        reason: String,
      },
    ],
    status: {
      type: String,
      enum: [
        'active',
        'ended',
        'timeout',
        'error',
        'agent_controlled',
        'human_controlled',
        'handoff_requested',
        'archived',
      ],
      default: 'agent_controlled',
    },
    current_handler: {
      type: String,
      enum: ['agent', 'human'],
      default: 'agent',
    },
    // Why the agent won't answer this conversation, when it's for a reason other than a
    // regular handoff. 'ignored_contact': the number is on the channel's ignored list.
    // Cleared on handback.
    ai_disabled_reason: {
      type: String,
      enum: ['ignored_contact', null],
      default: null,
    },
    // When the channel welcome message was sent (or attempted) on this conversation.
    // Claimed atomically so it goes out at most once.
    welcome_message_sent_at: {
      type: Date,
      default: null,
    },
    handoff_info: {
      requested_by: String, // 'agent' or human operator user ID
      requested_at: Date,
      reason: String,
      assigned_human: String, // User ID of assigned human operator (internal)
      assigned_external_operator: {
        // External operator who claimed the conversation (3rd party)
        external_id: String,
        name: String,
        email: String,
        avatar_url: String,
      },
      handed_off_at: Date,
      handoff_message: String,
      urgency: {
        type: String,
        enum: ['low', 'medium', 'high'],
        default: 'medium',
      },
      // Fallback AI messages sent while waiting for a human to join
      fallback_attempts: {
        type: Number,
        default: 0,
      },
      last_fallback_at: {
        type: Date,
        default: null,
      },
      // Optimistic lock for multi-instance coordination.
      // An instance that is generating a fallback sets this to now + 60 s.
      // Other instances skip this conversation while the lock is held.
      fallback_locked_until: {
        type: Date,
        default: null,
      },
      // Handoff refusal — set when an operator declines the handoff request
      refused_at: {
        type: Date,
        default: null,
      },
      refused_by: {
        type: String, // operator user ID, external_id, or 'system'
        default: null,
      },
      refusal_reason: {
        type: String,
        default: null,
      },
    },
    // Timestamp of the last message sent by the end-user (customer).
    // Used to compute channel-specific messaging windows (e.g. WhatsApp 24 h).
    last_customer_message_at: {
      type: Date,
      default: null,
    },
    metadata: {
      total_tokens_used: {
        type: Number,
        default: 0,
      },
      total_cost: {
        type: Number,
        default: 0,
      },
      tools_executed_count: {
        type: Number,
        default: 0,
      },
      last_activity: {
        type: Date,
        default: Date.now,
      },
      user_agent: String,
      ip_address: String,
      // Summarization metadata
      last_summary_index: {
        type: Number,
        default: -1, // Index of last message included in summary
      },
      summary_version: {
        type: Number,
        default: 0,
      },
      requires_summarization: {
        type: Boolean,
        default: false,
      },
    },
    // Detected language of the current user turn (ISO 639-1 code, e.g. "en", "fr", "pt")
    current_turn_language: {
      type: String,
      default: null,
    },
    // Dynamic context passed from external sources (stored as the most recent context)
    dynamic_context: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    // Timestamp of when dynamic_context was last updated
    dynamic_context_updated_at: {
      type: Date,
      default: null,
    },
    // Active procedure run state (see Agent.procedures). Only one procedure
    // can be active per conversation at a time. procedure_snapshot pins the
    // definition at run start so later edits don't change an in-flight run.
    procedure_state: {
      procedure_id: { type: String, default: null },
      procedure_snapshot: { type: mongoose.Schema.Types.Mixed, default: null },
      status: {
        type: String,
        enum: ['active', 'completed', 'cancelled'],
        default: null,
      },
      started_at: { type: Date, default: null },
      completed_at: { type: Date, default: null },
      // Map of field_key -> { value, validated, validation_error, updated_at }
      collected_fields: { type: mongoose.Schema.Types.Mixed, default: {} },
      step_status: [
        {
          _id: false,
          step_id: { type: String, required: true },
          status: {
            type: String,
            enum: ['pending', 'completed', 'skipped', 'failed'],
            default: 'pending',
          },
          attempts: { type: Number, default: 0 },
          completed_at: { type: Date, default: null },
        },
      ],
    },
    // Flow run state (flow agents, see services/flow). Modelled on procedure_state:
    // the definition is snapshotted at start so publishing a new version never
    // changes a running conversation.
    flow_state: {
      flow_id: { type: String, default: null },
      flow_version: { type: Number, default: null },
      snapshot: { type: mongoose.Schema.Types.Mixed, default: null },
      status: {
        type: String,
        enum: ['active', 'completed', 'expired', 'handed_off', null],
        default: null,
      },
      current_node: { type: String, default: null },
      // What the current node waits for: choice | text | media | consent | ai | null
      awaiting: { type: String, default: null },
      locale: { type: String, default: null },
      variables: { type: mongoose.Schema.Types.Mixed, default: {} },
      // Re-ask counter of the current node (unexpected input)
      retries: { type: Number, default: 0 },
      history: [
        {
          _id: false,
          node: String,
          at: Date,
          input: mongoose.Schema.Types.Mixed,
          outcome: String,
        },
      ],
      started_at: { type: Date, default: null },
      last_input_at: { type: Date, default: null },
      completed_at: { type: Date, default: null },
      // Inbound platform message IDs already applied (idempotency on job retries)
      processed_message_ids: { type: [String], default: [] },
      // Messages decided by the engine and not yet confirmed sent (transactional outbox)
      outbox: [
        {
          _id: false,
          id: { type: String, required: true },
          seq: Number,
          message: mongoose.Schema.Types.Mixed,
          status: { type: String, enum: ['pending', 'sending', 'sent', 'failed'], default: 'pending' },
          attempts: { type: Number, default: 0 },
          created_at: Date,
          sending_at: Date,
          sent_at: Date,
          message_id: String,
          error: String,
        },
      ],
      outbox_seq: { type: Number, default: 0 },
      // Results of connector / AI calls of the turn in progress, keyed by
      // message + node + visit. A job retried after a crash reuses them instead of
      // calling the outside API again. Cleared when the turn is saved.
      turn_cache: { type: mongoose.Schema.Types.Mixed, default: {} },
      // Side effects of the last saved turn not yet applied (participant updates,
      // documents, events…). Saved with the state, applied right after, re-applied
      // by a retried job until cleared.
      pending_effects: { type: mongoose.Schema.Types.Mixed, default: null },
      closed_notified_at: { type: Date, default: null },
      ai_node_turns: { type: Number, default: 0 },
      // Terms accepted in this run (also on the participant, when there is one)
      consent: { type: mongoose.Schema.Types.Mixed, default: null },
      // AI usage inside this flow run
      ai: {
        turns: { type: Number, default: 0 },
        prompt_tokens: { type: Number, default: 0 },
        completion_tokens: { type: Number, default: 0 },
        cost: { type: Number, default: 0 },
        // Short memory of the active ai_turn node: [{ role, content }]
        transcript: { type: [mongoose.Schema.Types.Mixed], default: [] },
      },
    },
    // Participant (campaign contact) this conversation belongs to
    participant: { type: String, ref: 'Participant', default: null },
    // Skills active on this conversation (see Agent.skills). Stores ids only, so
    // edits to a skill apply from the next turn. Graph mode only.
    skill_state: {
      active: [
        {
          _id: false,
          skill_id: { type: String, required: true },
          activated_at: { type: Date, required: true },
          last_selected_at: { type: Date, required: true },
          idle_turns: { type: Number, default: 0 },
        },
      ],
    },
    // Third-party annotations attached by external integrations so 3rd-party
    // frontends can filter/sort conversations server-side (e.g. a CRM tagging a
    // lead priority). Stored using the attribute pattern so MongoDB can index a
    // key set that is not known ahead of time. Exposed in API responses as the
    // nested `external_metadata` map (see toJSON transform below).
    //
    // NOTE: this is deliberately NOT sent to the LLM — unlike dynamic_context
    // it is a filtering/reporting aid only.
    external_attributes: [
      {
        _id: false,
        ns: { type: String, required: true }, // integration namespace
        key: { type: String, required: true },
        s: { type: String, default: undefined }, // string value
        n: { type: Number, default: undefined }, // numeric value
        b: { type: Boolean, default: undefined }, // boolean value
        updated_by: { type: String, default: null }, // API key id (or null)
        updated_at: { type: Date, default: Date.now },
      },
    ],
    summary: {
      type: String,
      trim: true,
    },
    // Detailed conversation summary for better context preservation
    conversation_summary: {
      key_topics: [String],
      user_preferences: mongoose.Schema.Types.Mixed,
      important_decisions: [String],
      unresolved_issues: [String],
      context_data: mongoose.Schema.Types.Mixed,
      tool_results: [{
        tool: String,
        key_data: String,
      }],
      // Per-language translations of the human-readable summary text
      summary_translations: [
        {
          lang: { type: String },
          text: { type: String },
        },
      ],
      created_at: {
        type: Date,
        default: Date.now,
      },
      message_count_when_summarized: {
        type: Number,
        default: 0,
      },
    },
    // GDPR flags mirrored from agent config at conversation-creation time
    gdpr: {
      encrypt_messages: {
        type: Boolean,
        default: false,
      },
    },
    // Whether this conversation has been archived by a human operator
    archived: {
      type: Boolean,
      default: false,
      index: true,
    },
    // Hook execution log — records each background hook that ran on this conversation
    hook_executions: [
      {
        hook_name: { type: String, required: true },
        triggered_at: { type: Date, default: Date.now },
        trigger: { type: String },
        type: { type: String, enum: ['llm', 'webhook', 'regenerate_title'] },
        success: { type: Boolean, default: true },
        tools_used: [
          {
            tool_name: { type: String },
            parameters: { type: mongoose.Schema.Types.Mixed },
            success: { type: Boolean },
          },
        ],
        token_usage: {
          prompt_tokens: { type: Number, default: 0 },
          completion_tokens: { type: Number, default: 0 },
          total_tokens: { type: Number, default: 0 },
          cost: { type: Number, default: 0 },
        },
        llm_response: { type: String, default: null },
        rejected_tools: [{ tool_name: { type: String }, reason: { type: String } }],
        error: { type: String, default: null },
      },
    ],
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      transform(doc, ret) {
        // Expose third-party annotations as a nested map and hide the internal
        // attribute-pattern array from API consumers.
        if (Array.isArray(ret.external_attributes)) {
          const { attributesToMap } = require('../utils/externalAttributes');
          ret.external_metadata = attributesToMap(ret.external_attributes);
          delete ret.external_attributes;
        }

        // Auto-decrypt message content when serialising (e.g. res.json)
        if (ret.gdpr && ret.gdpr.encrypt_messages && Array.isArray(ret.messages)) {
          const encryptionUtil = require('../utils/encryption');
          ret.messages = ret.messages.map(msg => {
            if (msg.content && encryptionUtil.isEncrypted(msg.content)) {
              try {
                msg.content = encryptionUtil.decrypt(msg.content);
              } catch (_e) {
                // Backwards compat – leave as-is if decryption fails
              }
            }
            return msg;
          });
        }
        return ret;
      },
    },
  }
);

// Index for efficient queries
conversationSchema.index({ agent: 1, user_identifier: 1 });
conversationSchema.index({ agent: 1, status: 1 });
conversationSchema.index({ 'metadata.last_activity': 1 });
conversationSchema.index({ agent: 1, channel: 1, status: 1 }); // New index for channel queries
conversationSchema.index({ channel: 1, 'metadata.last_activity': 1 }); // New index for channel analytics
conversationSchema.index({ archived: 1 });
conversationSchema.index({ participant: 1, created_at: -1 });
conversationSchema.index({ 'flow_state.flow_id': 1, created_at: -1 });
// Outbox sweeper: conversations with flow messages not yet confirmed sent
conversationSchema.index(
  { 'flow_state.outbox.status': 1, updated_at: 1 },
  { partialFilterExpression: { 'flow_state.outbox.0': { $exists: true } } }
);
conversationSchema.index({ agent: 1, archived: 1 });
// Conversation list (handoffController.getOrganizationConversations): agent $in [+ status],
// sorted by last activity — lets Mongo walk the index in order instead of fetching every
// matching conversation (with all its messages) and sorting in memory.
conversationSchema.index({ agent: 1, 'metadata.last_activity': -1 });
conversationSchema.index({ agent: 1, status: 1, 'metadata.last_activity': -1 });
// Support server-side filtering of conversations by third-party annotations.
// Compound with `agent` so the org/project scoping stays part of the index scan.
conversationSchema.index({
  agent: 1,
  'external_attributes.ns': 1,
  'external_attributes.key': 1,
  'external_attributes.s': 1,
});
conversationSchema.index({
  agent: 1,
  'external_attributes.ns': 1,
  'external_attributes.key': 1,
  'external_attributes.n': 1,
});

// Update last activity on message addition and check for summarization needs
// Also auto-unarchive the conversation when a new message arrives
conversationSchema.pre('save', function (next) {
  if (this.isModified('messages')) {
    this.metadata.last_activity = new Date();

    // Track when the customer (end-user) last sent a message.
    // Used for channel messaging-window calculations (e.g. WhatsApp 24 h).
    const lastMsg = this.messages[this.messages.length - 1];
    if (lastMsg && lastMsg.role === 'user') {
      this.last_customer_message_at = new Date();
    }

    // Auto-unarchive when a new message is added so operators see the conversation again
    if (this.archived) {
      this.archived = false;
    }

    // Check if summarization is needed (every 15 messages after the last summary)
    const messagesSinceLastSummary =
      this.messages.length - (this.metadata.last_summary_index + 1);
    if (messagesSinceLastSummary >= 15) {
      this.metadata.requires_summarization = true;
    }
  }
  next();
});

// Method to add message and update metadata
// Encrypts content transparently when gdpr.encrypt_messages is enabled
conversationSchema.methods.addMessage = function (messageData) {
  const msgToStore = Object.assign({}, messageData);

  if (this.gdpr && this.gdpr.encrypt_messages && msgToStore.content) {
    const encryptionUtil = require('../utils/encryption');
    if (!encryptionUtil.isEncrypted(msgToStore.content)) {
      msgToStore.content = encryptionUtil.encrypt(msgToStore.content);
    }
  }

  this.messages.push(msgToStore);

  // Update metadata
  if (messageData.token_usage) {
    this.metadata.total_tokens_used +=
      messageData.token_usage.total_tokens || 0;
    this.metadata.total_cost += messageData.token_usage.cost || 0;
  }

  if (messageData.tools_used && messageData.tools_used.length > 0) {
    this.metadata.tools_executed_count += messageData.tools_used.length;
  }

  this.metadata.last_activity = new Date();

  return this.save();
};

// Method to get recent messages (for context management)
conversationSchema.methods.getRecentMessages = function (limit = 10) {
  return this.messages.slice(-limit);
};

// Merge a `{ key: value }` patch into external_attributes for a single
// namespace and persist. `null` values delete a key; pass { replace: true }
// to also drop keys in the namespace that are absent from `values`.
// Returns a summary: { namespace, updated, removed, key_count }.
conversationSchema.methods.setExternalMetadata = async function (
  namespace,
  values,
  apiKeyId = null,
  options = {}
) {
  const { applyNamespacePatch } = require('../utils/externalAttributes');
  const result = applyNamespacePatch(this, namespace, values, apiKeyId, options);
  await this.save();
  return result;
};

// Decrypt a single content string if encryption is enabled (backwards-compatible)
conversationSchema.methods.decryptContent = function (content) {
  if (!content || !this.gdpr || !this.gdpr.encrypt_messages) return content;
  const encryptionUtil = require('../utils/encryption');
  if (encryptionUtil.isEncrypted(content)) {
    try {
      return encryptionUtil.decrypt(content);
    } catch (_e) {
      return content; // Backwards compat – return as-is
    }
  }
  return content;
};

// Return a plain array of messages with content decrypted (does not mutate the document)
// By default, attachment analysis descriptions are appended to message content so the
// agent has that context. Pass { includeAttachmentContext: false } for consumer-facing
// views (e.g. the external handoff API) where the raw message content should be returned.
conversationSchema.methods.getDecryptedMessages = function (options = {}) {
  const { includeAttachmentContext = true } = options;
  const appendAttachmentContext = message => {
    if (!includeAttachmentContext) return message;
    const media = message.channel_info?.media || [];
    const descriptions = media
      .filter(item => item.description)
      .map(item => `[Attachment: ${item.filename || item.mime_type || 'file'}]\n${item.description}`);
    if (descriptions.length > 0) {
      message.content = `${message.content || ''}\n\n${descriptions.join('\n\n')}`.trim();
    }
    return message;
  };
  if (!this.gdpr || !this.gdpr.encrypt_messages) {
    return this.messages.map(m => appendAttachmentContext(
      m.toObject ? m.toObject() : Object.assign({}, m)
    ));
  }
  const encryptionUtil = require('../utils/encryption');
  return this.messages.map(m => {
    const obj = m.toObject ? m.toObject() : Object.assign({}, m);
    if (obj.content && encryptionUtil.isEncrypted(obj.content)) {
      try {
        obj.content = encryptionUtil.decrypt(obj.content);
      } catch (_e) {
        // Backwards compat
      }
    }
    return appendAttachmentContext(obj);
  });
};

// Enhanced method to get optimized conversation context for agent
// Always returns plaintext content (decrypts if encrypt_messages is enabled)
// `beforeIndex` hides that message and everything after it (used when regenerating a reply).
conversationSchema.methods.getContextForAgent = function (maxTokens = 4000, { beforeIndex } = {}) {
  // Use decrypted in-memory view so the LLM always receives plaintext
  const allMessages = this.getDecryptedMessages();
  const workingMessages = Number.isInteger(beforeIndex)
    ? allMessages.slice(0, beforeIndex)
    : allMessages;

  const messages = [];

  // Always include system messages
  const systemMessages = workingMessages.filter(m => m.role === 'system');
  messages.push(...systemMessages);

  // If we have a summary, include it as context
  if (this.conversation_summary && this.metadata.last_summary_index >= 0) {
    const summaryContext = this.buildSummaryContext();
    messages.push({
      role: 'system',
      content: summaryContext,
      timestamp: this.conversation_summary.created_at,
      is_summarized: true,
    });

    // Include a small overlap of messages before the summary cutoff for continuity
    const overlapCount = 4;
    const overlapStart = Math.max(0, this.metadata.last_summary_index + 1 - overlapCount);
    const overlapMessages = workingMessages.slice(
      overlapStart,
      this.metadata.last_summary_index + 1
    ).filter(m => m.role !== 'system');

    if (overlapMessages.length > 0) {
      messages.push(...overlapMessages);
    }

    // Include recent messages after the last summary, but still respect the
    // token budget. Without this guard a long thread with a summary blows
    // through the model's context window.
    const alreadyUsed = this.estimateTokenCount(messages);
    const remainingTokens = Math.max(maxTokens - alreadyUsed, 500);
    const recentMessages = this._getSmartTruncatedFromArray(
      workingMessages.slice(this.metadata.last_summary_index + 1),
      remainingTokens
    );
    messages.push(...recentMessages);
  } else {
    // No summary yet, include recent messages with smart truncation
    const recentMessages = this._getSmartTruncatedFromArray(workingMessages, maxTokens);
    messages.push(...recentMessages);
  }

  return messages;
};

// Method to estimate token count for messages (rough approximation).
// Counts only what the history puts in the prompt: thinking steps are never
// sent, and earlier tool results have their own budget (see utils/toolContext).
conversationSchema.methods.estimateTokenCount = function (messages) {
  return messages.reduce((total, msg) => {
    // Rough estimate: 1 token ≈ 4 characters for ASCII English.
    // Email bodies can contain dense HTML/quoted text where the real ratio
    // is closer to 1 token per 2-3 chars, so we use a conservative 3.
    return total + Math.ceil((msg.content || '').length / 3);
  }, 0);
};

// Method to get smartly truncated messages within token limit (uses raw this.messages)
conversationSchema.methods.getSmartTruncatedMessages = function (
  maxTokens = 4000
) {
  return this._getSmartTruncatedFromArray(this.getDecryptedMessages(), maxTokens);
};

// Internal helper – accepts any messages array so both encrypted and decrypted
// views can be truncated without duplication
conversationSchema.methods._getSmartTruncatedFromArray = function (
  allMessages,
  maxTokens = 4000
) {
  const systemMessages = allMessages.filter(m => m.role === 'system');
  const conversationMessages = allMessages.filter(m => m.role !== 'system');

  // Reserve tokens for system messages
  const systemTokens = this.estimateTokenCount(systemMessages);
  const availableTokens = maxTokens - systemTokens;

  // Start from the end and work backwards
  const selectedMessages = [];
  let currentTokens = 0;

  for (let i = conversationMessages.length - 1; i >= 0; i--) {
    const message = conversationMessages[i];
    const messageTokens = this.estimateTokenCount([message]);

    if (currentTokens + messageTokens <= availableTokens) {
      selectedMessages.unshift(message);
      currentTokens += messageTokens;
    } else {
      break;
    }
  }

  return [...systemMessages, ...selectedMessages];
};

// Method to build summary context string
conversationSchema.methods.buildSummaryContext = function () {
  if (!this.conversation_summary) {
    return '';
  }

  const summary = this.conversation_summary;
  
  // Build a natural-language briefing instead of analytical headers
  // This prevents the LLM from mimicking the analytical format in its responses
  let parts = [];

  if (summary.key_topics && summary.key_topics.length > 0) {
    parts.push(`The conversation has covered: ${summary.key_topics.join(', ')}.`);
  }

  if (summary.important_decisions && summary.important_decisions.length > 0) {
    parts.push(`Key decisions made: ${summary.important_decisions.join('. ')}.`);
  }

  if (summary.unresolved_issues && summary.unresolved_issues.length > 0) {
    parts.push(`Still pending: ${summary.unresolved_issues.join('. ')}.`);
  }

  if (
    summary.user_preferences &&
    Object.keys(summary.user_preferences).length > 0
  ) {
    const prefs = Object.entries(summary.user_preferences)
      .map(([k, v]) => `${k}: ${v}`)
      .join(', ');
    parts.push(`User preferences: ${prefs}.`);
  }

  if (summary.context_data && Object.keys(summary.context_data).length > 0) {
    const data = Object.entries(summary.context_data)
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(', ');
    parts.push(`Important details: ${data}.`);
  }

  if (summary.tool_results && summary.tool_results.length > 0) {
    const toolData = summary.tool_results
      .map(t => `${t.tool}: ${t.key_data}`)
      .join('; ');
    parts.push(`Data from previous tool lookups: ${toolData}.`);
  }

  let context = `[Previous conversation context (${summary.message_count_when_summarized} messages): ${parts.join(' ')}]`;

  return context;
};

// Method to update conversation summary
conversationSchema.methods.updateSummary = function (summaryData, summaryTranslations = [], displaySummaryText = null) {
  this.conversation_summary = {
    key_topics: summaryData.key_topics || [],
    user_preferences: summaryData.user_preferences || {},
    important_decisions: summaryData.important_decisions || [],
    unresolved_issues: summaryData.unresolved_issues || [],
    context_data: summaryData.context_data || {},
    tool_results: summaryData.tool_results || [],
    summary_translations: summaryTranslations,
    created_at: new Date(),
    message_count_when_summarized: this.messages.length,
  };

  // Leave a buffer of recent messages outside the summary window
  // so the agent retains raw conversation context for continuity
  const bufferSize = 6;
  this.metadata.last_summary_index = Math.max(0, this.messages.length - 1 - bufferSize);
  this.metadata.summary_version += 1;
  this.metadata.requires_summarization = false;

  // Use custom display summary if provided, otherwise fall back to simple format
  this.summary = displaySummaryText || this.generateSimpleSummary(summaryData);

  return this.save();
};

// Method to generate a simple text summary
conversationSchema.methods.generateSimpleSummary = function (summaryData) {
  const parts = [];

  if (summaryData.key_topics && summaryData.key_topics.length > 0) {
    parts.push(`Topics: ${summaryData.key_topics.join(', ')}`);
  }

  if (
    summaryData.important_decisions &&
    summaryData.important_decisions.length > 0
  ) {
    parts.push(`Decisions: ${summaryData.important_decisions.join('; ')}`);
  }

  return parts.join(' | ');
};

// Method to check if conversation needs summarization
conversationSchema.methods.needsSummarization = function () {
  return this.metadata.requires_summarization;
};

// Method to summarize conversation
conversationSchema.methods.summarizeConversation = function () {
  // Simple summary logic - to be enhanced
  const assistantMessages = this.messages.filter(
    m => m.role === 'assistant' && !m.is_summarized
  );

  if (assistantMessages.length === 0) {
    return this.summary; // No new messages to summarize
  }

  // Create a summary from the content of assistant messages
  const summaryContent = assistantMessages
    .map(m => m.content)
    .join(' ')
    .trim();

  // Update summary fields
  this.summary = summaryContent;
  this.metadata.last_summary_index = this.messages.length - 1;
  this.metadata.summary_version += 1;
  this.metadata.requires_summarization = false;

  // Mark messages as summarized
  assistantMessages.forEach(m => {
    m.is_summarized = true;
  });

  return this.save();
};

// Request handoff from agent to human
conversationSchema.methods.requestHandoff = function (
  requestedBy,
  reason,
  urgency = 'medium',
  contextSummary = ''
) {
  this.status = 'handoff_requested';
  this.handoff_info = {
    requested_by: requestedBy,
    requested_at: new Date(),
    reason: reason,
    urgency: urgency,
    handoff_message: contextSummary,
  };
  return this.save();
};

// Assign human operator (internal llm-crafter user)
conversationSchema.methods.assignHuman = function (
  humanUserId,
  humanName,
  humanEmail
) {
  this.status = 'human_controlled';
  this.current_handler = 'human';
  this.handoff_info.assigned_human = humanUserId;
  this.handoff_info.handed_off_at = new Date();

  // Add system message about handoff
  this.messages.push({
    role: 'system',
    content: `You are now connected with ${humanName} from our support team.`,
    code: 'HUMAN_JOINED',
    timestamp: new Date(),
    handler_info: {
      human_operator: {
        user_id: humanUserId,
        name: humanName,
        email: humanEmail,
        timestamp: new Date(),
      },
    },
  });

  return this.save();
};

// Assign external operator (3rd party integration)
conversationSchema.methods.assignExternalOperator = function (
  externalId,
  name,
  email,
  avatarUrl
) {
  this.status = 'human_controlled';
  this.current_handler = 'human';
  this.handoff_info.assigned_external_operator = {
    external_id: externalId,
    name: name,
    email: email || null,
    avatar_url: avatarUrl || null,
  };
  this.handoff_info.handed_off_at = new Date();

  // Add system message about handoff
  this.messages.push({
    role: 'system',
    content: `You are now connected with ${name} from our support team.`,
    code: 'HUMAN_JOINED',
    timestamp: new Date(),
    handler_info: {
      external_operator: {
        external_id: externalId,
        name: name,
        email: email || null,
        avatar_url: avatarUrl || null,
        timestamp: new Date(),
      },
    },
  });

  return this.save();
};

// Assign someone at the business replying from the channel's own app (e.g. the Instagram
// app). Nobody in llm-crafter is assigned, so any operator can hand it back.
conversationSchema.methods.assignChannelAppOperator = function (channel, accountId) {
  this.status = 'human_controlled';
  this.current_handler = 'human';
  this.handoff_info.assigned_human = undefined;
  this.handoff_info.assigned_external_operator = undefined;
  this.handoff_info.handed_off_at = new Date();

  const appName = channel === 'whatsapp' ? 'WhatsApp' : channel.charAt(0).toUpperCase() + channel.slice(1);
  this.messages.push({
    role: 'system',
    content: `A member of our team joined from the ${appName} app.`,
    code: 'HUMAN_JOINED',
    timestamp: new Date(),
    handler_info: {
      channel_app_operator: {
        channel,
        account_id: accountId,
        timestamp: new Date(),
      },
    },
  });

  return this.save();
};

// Hand back to agent
conversationSchema.methods.handBackToAgent = function () {
  this.status = 'agent_controlled';
  this.current_handler = 'agent';
  this.ai_disabled_reason = null;

  // Add system message
  this.messages.push({
    role: 'system',
    content: 'You are now back with our AI assistant.',
    code: 'AI_JOINED',
    timestamp: new Date(),
  });

  return this.save();
};

// Refuse a pending handoff — revert to agent control and record the refusal
conversationSchema.methods.refuseHandoff = function (
  refusedBy,
  refusalReason = ''
) {
  this.status = 'agent_controlled';
  this.current_handler = 'agent';

  this.handoff_info = {
    ...((this.handoff_info || {}).toObject
      ? this.handoff_info.toObject()
      : this.handoff_info || {}),
    refused_at: new Date(),
    refused_by: refusedBy,
    refusal_reason: refusalReason || null,
    // Reset fallback state so the fallback poller ignores this conversation
    fallback_locked_until: null,
  };

  const reasonText = refusalReason
    ? ` Reason given: "${refusalReason}".`
    : '';

  this.messages.push({
    role: 'system',
    content:
      `A human operator has declined the handoff request.${reasonText} ` +
      'Inform the user politely that no human operator is available right now and offer to continue assisting them yourself.',
    code: 'HANDOFF_REFUSED',
    timestamp: new Date(),
  });

  return this.save();
};

module.exports = mongoose.model('Conversation', conversationSchema);
