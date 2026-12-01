/**
 * Channel Orchestrator Service
 * Coordinates all channel services and routes messages to agents
 */

const Agent = require('../models/Agent');
const Conversation = require('../models/Conversation');
const ChannelConfig = require('../models/ChannelConfig');
const ChannelOutboundMessage = require('../models/ChannelOutboundMessage');
const agentService = require('./agentService');
const mediaStorageService = require('./mediaStorageService');
const attachmentProcessingService = require('./attachmentProcessingService');
const channelTurnBufferService = require('./channelTurnBufferService');
const messageTransformerService = require('./messageTransformerService');
const hookService = require('./hookService');
const { isIgnoredContact, getActiveWelcomeMessage } = require('../utils/whatsappContactSettings');
const optOutService = require('./optOutService');
const { VERIFIED_CHANNEL } = require('../utils/verifiedChannel');

// Import channel services
const WhatsAppService = require('./channels/whatsappService');
const TelegramService = require('./channels/telegramService');
const EmailService = require('./channels/emailService');
const InstagramService = require('./channels/instagramService');
const MessengerService = require('./channels/messengerService');

// Channels where incoming messages are debounced before the agent runs, so a quick burst
// of messages (e.g. someone typing across several bubbles, or sending photos) is handled
// as a single turn instead of one reply per message. Website is intentionally excluded —
// it has its own upload-then-send flow and immediate request/response expectations.
// Buffering lives in Mongo (`channelTurnBufferService`), not in-process, so it works
// correctly across multiple app instances (see startTurnScheduler()).
const MESSAGE_DEBOUNCE_CHANNELS = new Set(['whatsapp', 'telegram', 'instagram', 'messenger']);
const MESSAGE_DEBOUNCE_MS = parseInt(process.env.MESSAGE_DEBOUNCE_MS, 10) || 3000;
const TURN_POLL_INTERVAL_MS = parseInt(process.env.CHANNEL_TURN_POLL_INTERVAL_MS, 10) || 1000;
// How often an in-progress generation checks whether a newer message was buffered
// (on any instance) for its conversation, so it can cancel and let the next turn take over.
const TURN_CANCEL_CHECK_INTERVAL_MS = 750;
// Channels that echo messages our account sends back through the webhook (on WhatsApp, via
// smb_message_echoes on coexistence numbers). Echoes of messages sent from the platform's own
// app (not by Crafter) are recorded on the conversation.
const ECHO_CHANNELS = new Set(['instagram', 'messenger', 'whatsapp']);
// How long an unrecognised echo waits for our send path to record its ID before it's
// treated as sent from the platform's app.
const ECHO_MATCH_GRACE_MS = parseInt(process.env.CHANNEL_ECHO_MATCH_GRACE_MS, 10) || 5000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class ChannelOrchestrator {
  constructor() {
    this.channelServices = new Map(); // Map of agentId_channel -> service instance
    this.initialized = new Set(); // Track which agents have been initialized
    this.configVersions = new Map(); // Map of agentId -> updatedAt of the config the services were built from
    this.executionTokens = new Map(); // Map of conversationId -> { cancelled: boolean }
    this.turnPollTimer = null; // setInterval handle for the debounce-turn poller
    this.turnPollInFlight = false; // guards against overlapping poll ticks
  }

  /**
   * Start polling for due buffered turns (see `channelTurnBufferService`). Safe to call on
   * every app instance — claiming is an atomic `findOneAndDelete`, so a turn is only ever
   * picked up by one instance.
   */
  startTurnScheduler() {
    if (this.turnPollTimer) return;
    this.turnPollTimer = setInterval(() => this._pollDueTurns(), TURN_POLL_INTERVAL_MS);
    console.log(`[ChannelOrchestrator] Turn scheduler started (poll interval ${TURN_POLL_INTERVAL_MS}ms)`);
  }

  stopTurnScheduler() {
    if (!this.turnPollTimer) return;
    clearInterval(this.turnPollTimer);
    this.turnPollTimer = null;
  }

  /** Claims every currently-due turn and dispatches each (concurrently, not awaited here). */
  async _pollDueTurns() {
    if (this.turnPollInFlight) return;
    this.turnPollInFlight = true;
    try {
      for (;;) {
        const claimed = await channelTurnBufferService.claimDueTurn();
        if (!claimed) break;
        this._processClaimedTurn(claimed).catch(err => {
          console.error(
            `[ChannelOrchestrator] Error processing buffered turn for conversation ${claimed._id}:`,
            err
          );
        });
      }
    } catch (err) {
      console.error('[ChannelOrchestrator] Turn poll failed:', err.message);
    } finally {
      this.turnPollInFlight = false;
    }
  }

  /**
   * Runs a turn claimed from the buffer, re-fetching the conversation and re-creating the
   * channel service locally (channel services aren't serializable, so they're never stored
   * in Mongo — every instance can lazily recreate them from `ChannelConfig`).
   */
  async _processClaimedTurn(claimed) {
    const conversation = await Conversation.findById(claimed._id);
    if (!conversation) return;

    const normalizedMessage = {
      user_identifier: claimed.user_identifier,
      content: claimed.content || '',
      message_id: claimed.message_id || null,
      channel_metadata: claimed.channel_metadata || {},
    };
    const storedMedia = claimed.stored_media || [];

    await this.initializeChannelsForAgent(claimed.agent);
    const channelService = this.channelServices.get(`${claimed.agent}_${claimed.channel}`);

    // The number may have been added to the ignored list while the turn was buffered
    if (this._isIgnoredContact(claimed.channel, channelService, normalizedMessage.user_identifier)) {
      await this._handleIgnoredContactMessage(conversation, claimed.channel, normalizedMessage, storedMedia);
      return;
    }

    if (
      conversation.current_handler === 'human' &&
      conversation.status === 'human_controlled'
    ) {
      await this._recordHumanControlledMessage(conversation, claimed.channel, normalizedMessage, storedMedia);
      return;
    }

    await this._runAgentTurn(
      claimed.agent,
      claimed.channel,
      channelService,
      conversation,
      normalizedMessage,
      storedMedia,
      claimed.options || {}
    );
  }

  /**
   * Initialize channel services for an agent
   * @param {string} agentId - Agent ID
   * @returns {Promise<Object>} - Enabled channels
   */
  async initializeChannelsForAgent(agentId) {
    try {
      // Reuse the cached services only if they were built from the current config. It may
      // have been changed through another app instance, e.g. a reconnect with a new token.
      if (this.initialized.has(agentId)) {
        const current = await ChannelConfig.findOne({ agent: agentId }).select('updatedAt').lean();
        if (current?.updatedAt?.getTime() === this.configVersions.get(agentId)) {
          return { enabled: this.getEnabledChannels(agentId) };
        }
        this.clearAgentCache(agentId);
      }

      // Use lean() to get raw data without toJSON transformation that strips credentials
      const channelConfig = await ChannelConfig.findOne({
        agent: agentId,
      }).lean();

      if (!channelConfig) {
        console.log(
          `[ChannelOrchestrator] No channel config for agent ${agentId}`
        );
        return { enabled: [] };
      }

      const enabledChannels = [];

      // Initialize WhatsApp if enabled
      if (channelConfig.whatsapp?.enabled) {
        const service = new WhatsAppService(channelConfig);
        this.channelServices.set(`${agentId}_whatsapp`, service);
        enabledChannels.push('whatsapp');
        console.log(
          `[ChannelOrchestrator] WhatsApp enabled for agent ${agentId}`
        );
      }

      // Initialize Telegram if enabled
      if (channelConfig.telegram?.enabled) {
        const service = new TelegramService(channelConfig);
        this.channelServices.set(`${agentId}_telegram`, service);
        enabledChannels.push('telegram');
        console.log(
          `[ChannelOrchestrator] Telegram enabled for agent ${agentId}`
        );
      }

      // Initialize Email if enabled
      if (channelConfig.email?.enabled) {
        const service = new EmailService(channelConfig);
        this.channelServices.set(`${agentId}_email`, service);
        enabledChannels.push('email');
        console.log(`[ChannelOrchestrator] Email enabled for agent ${agentId}`);
      }

      // Initialize Instagram if enabled
      if (channelConfig.instagram?.enabled) {
        const service = new InstagramService(channelConfig);
        this.channelServices.set(`${agentId}_instagram`, service);
        enabledChannels.push('instagram');
        console.log(
          `[ChannelOrchestrator] Instagram enabled for agent ${agentId}`
        );
      }

      // Initialize Messenger if enabled
      if (channelConfig.messenger?.enabled) {
        const service = new MessengerService(channelConfig);
        this.channelServices.set(`${agentId}_messenger`, service);
        enabledChannels.push('messenger');
        console.log(
          `[ChannelOrchestrator] Messenger enabled for agent ${agentId}`
        );
      }

      // Website is always available (backward compatibility)
      enabledChannels.push('website');

      this.initialized.add(agentId);
      this.configVersions.set(agentId, channelConfig.updatedAt?.getTime());

      return {
        enabled: enabledChannels,
        config: channelConfig,
      };
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error initializing channels for agent ${agentId}:`,
        error
      );
      throw error;
    }
  }

  /**
   * Get enabled channels for an agent
   * @param {string} agentId - Agent ID
   * @returns {Array<string>}
   */
  getEnabledChannels(agentId) {
    const channels = [];
    if (this.channelServices.has(`${agentId}_whatsapp`))
      channels.push('whatsapp');
    if (this.channelServices.has(`${agentId}_telegram`))
      channels.push('telegram');
    if (this.channelServices.has(`${agentId}_email`)) channels.push('email');
    if (this.channelServices.has(`${agentId}_instagram`))
      channels.push('instagram');
    if (this.channelServices.has(`${agentId}_messenger`))
      channels.push('messenger');
    channels.push('website'); // Always available
    return channels;
  }

  /**
   * Main entry point for incoming messages from any channel
   * @param {string} agentId - Agent ID
   * @param {string} channel - Channel name (whatsapp, telegram, email, website)
   * @param {Object} rawMessage - Raw message from channel
   * @param {Object} options - Additional options
   * @returns {Promise<Object>} - Result with conversation_id and response
   */
  async handleIncomingMessage(agentId, channel, rawMessage, options = {}) {
    try {
      console.log(
        `[ChannelOrchestrator] Handling ${channel} message for agent ${agentId}`
      );

      // Initialize channels if not already done
      await this.initializeChannelsForAgent(agentId);

      // Get channel service
      const channelService = this.channelServices.get(`${agentId}_${channel}`);

      if (!channelService && channel !== 'website') {
        throw new Error(
          `Channel ${channel} not configured for agent ${agentId}`
        );
      }

      let normalizedMessage;

      // For website, message is already normalized
      if (channel === 'website') {
        normalizedMessage = {
          channel: 'website',
          user_identifier:
            rawMessage.user_identifier || rawMessage.userIdentifier,
          content: rawMessage.message || rawMessage.content,
          timestamp: new Date(),
          channel_metadata: {
            website: {
              session_id: rawMessage.session_id,
              ip_address: options.ip_address,
              user_agent: options.user_agent,
            },
          },
        };
      } else {
        // Normalize the message using channel service
        normalizedMessage =
          await channelService.handleIncomingMessage(rawMessage);

        // null means a non-message webhook (e.g. status updates) - nothing to process
        if (!normalizedMessage) {
          return { success: true, status: 'ignored', reason: 'non_message_webhook' };
        }

        // One webhook can carry several echoes (WhatsApp smb_message_echoes)
        if (Array.isArray(normalizedMessage)) {
          return this._recordEchoes(agentId, channel, channelService, normalizedMessage);
        }

        // Reactions update the message they target — never a new message or an agent turn
        if (normalizedMessage.type === 'reaction') {
          return this._applyReaction(agentId, channel, normalizedMessage);
        }

        // Echoes of our own account's messages are recorded, never an agent turn
        if (normalizedMessage.type === 'echo') {
          return this._recordEcho(agentId, channel, channelService, normalizedMessage);
        }

        // A message we sent could not be delivered (reported after the send succeeded)
        if (normalizedMessage.type === 'delivery_failed') {
          return this._recordDeliveryFailure(agentId, channel, normalizedMessage);
        }

        // sent / delivered / read / failed, with Meta pricing
        if (normalizedMessage.type === 'status') {
          return this._recordStatus(agentId, channel, normalizedMessage);
        }
      }

      // Show typing indicator for channels that support it
      if (channel === 'telegram' && channelService) {
        const chatId = normalizedMessage.channel_metadata?.telegram?.chat_id;
        if (chatId) {
          await channelService.sendTypingAction(chatId);
        }
      }
      if (channel === 'instagram' && channelService) {
        const senderId = normalizedMessage.channel_metadata?.instagram?.sender_id;
        if (senderId) {
          await channelService.sendTypingAction(senderId);
        }
      }
      if (channel === 'messenger' && channelService) {
        const senderId = normalizedMessage.channel_metadata?.messenger?.sender_id;
        if (senderId) {
          await channelService.sendTypingAction(senderId);
        }
      }

      // Find or create conversation
      const conversation = await this.getOrCreateConversation(
        agentId,
        normalizedMessage.user_identifier,
        channel,
        normalizedMessage.channel_metadata,
        channelService
      );

      console.log(
        `[ChannelOrchestrator] Processing message for conversation: ${conversation._id}, status: ${conversation.status}, handler: ${conversation.current_handler}`
      );

      // A message already stored (webhook or job redelivery) is not processed again
      if (await this._isAlreadyStored(conversation, normalizedMessage.message_id)) {
        return { success: true, status: 'duplicate', conversation_id: conversation._id };
      }

      const agent = await this._loadAgentLite(agentId);
      const participant = await this._linkParticipant(agent, channel, conversation, normalizedMessage);

      // Ensure content is at least an empty string (never null/undefined)
      if (!normalizedMessage.content) {
        normalizedMessage.content = '';
      }

      // Opt-out comes first, in every mode (flow, LLM, human-controlled), and is never
      // merged into the debounce buffer
      const optOut = agent ? optOutService.detect(agent, normalizedMessage) : null;
      if (optOut) {
        return optOutService.handle({
          agent,
          channel,
          channelService,
          conversation,
          participant,
          normalized: normalizedMessage,
          detection: optOut,
          recordOutboundIds: (ch, ids) => this._recordOutboundMessageIds(ch, ids),
        });
      }

      // Numbers on the ignored list never reach the agent (or any LLM, so their media isn't
      // interpreted); the team handles them
      const isIgnored = this._isIgnoredContact(channel, channelService, normalizedMessage.user_identifier);

      const storedMedia = await this._storeIncomingMedia(
        agentId,
        channel,
        channelService,
        conversation,
        normalizedMessage.media,
        { interpret: !isIgnored && agent?.type !== 'flow', participantId: participant?._id || null, projectId: agent?.project || null }
      );

      // Flow agents emit message.in themselves (with the flow context)
      if (agent && agent.type !== 'flow') {
        this._emitMessageIn(agent, channel, conversation, participant, normalizedMessage, storedMedia);
      }

      if (isIgnored) {
        return this._handleIgnoredContactMessage(conversation, channel, normalizedMessage, storedMedia);
      }

      // Check if conversation is human-controlled
      if (
        conversation.current_handler === 'human' &&
        conversation.status === 'human_controlled'
      ) {
        console.log(
          `[ChannelOrchestrator] Conversation ${conversation._id} is human-controlled, adding message without agent processing`
        );

        await this._recordHumanControlledMessage(conversation, channel, normalizedMessage, storedMedia);

        // Optionally send acknowledgment that message was received
        // Uncomment below if you want auto-acknowledgment for every user message during human handoff
        /*
        const acknowledgment = "Your message has been received. A human operator will respond shortly.";
        await this.sendResponse(
          agentId,
          channel,
          normalizedMessage.user_identifier,
          acknowledgment,
          conversation._id
        );
        */

        return {
          conversation_id: conversation._id,
          status: 'human_controlled',
          message: 'Message received by human operator',
        };
      }

      // Debounce agent processing on chat-style channels so a burst of messages (or
      // messages plus attachments) from the same exchange gets handled as a single turn.
      // Buffered in Mongo (not in-process) so this is correct across multiple app instances.
      // Flow agents are never debounced: every tap and message is its own step, and the
      // inbound queue already runs one sender's messages in order.
      const convKey = String(conversation._id);
      if (MESSAGE_DEBOUNCE_CHANNELS.has(channel) && agent?.type !== 'flow') {
        await channelTurnBufferService.bufferTurn(
          convKey,
          {
            agentId,
            channel,
            userIdentifier: normalizedMessage.user_identifier,
            content: normalizedMessage.content,
            messageId: normalizedMessage.message_id,
            channelMetadata: normalizedMessage.channel_metadata,
            storedMedia,
            options,
          },
          MESSAGE_DEBOUNCE_MS
        );
        return { success: true, status: 'debounced', conversation_id: conversation._id };
      }

      return this._runAgentTurn(
        agentId,
        channel,
        channelService,
        conversation,
        normalizedMessage,
        storedMedia,
        options
      );
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error handling ${channel} message:`,
        error
      );
      throw error;
    }
  }

  /** Agent fields the channel pipeline needs (null if it can't be loaded). */
  async _loadAgentLite(agentId) {
    try {
      return (await Agent.findById(agentId).select('type opt_out organization project flow_config name').lean()) || null;
    } catch {
      return null;
    }
  }

  /** Whether a platform message ID is already on the conversation. */
  async _isAlreadyStored(conversation, messageId) {
    if (!messageId) return false;
    if ((conversation.messages || []).some(m => m.channel_info?.message_id === messageId)) return true;
    // Flow agents record applied message IDs on the flow state
    return Boolean(conversation.flow_state?.processed_message_ids?.includes?.(messageId));
  }

  /**
   * Campaign participant for WhatsApp senders (any agent type), so consent, opt-out and
   * variables are kept per number. Non-fatal.
   */
  async _linkParticipant(agent, channel, conversation, normalizedMessage) {
    if (!agent || channel !== 'whatsapp') return null;
    try {
      const participantService = require('./participantService');
      const phone = normalizedMessage.channel_metadata?.whatsapp?.phone_number || normalizedMessage.user_identifier;
      const { participant } = await participantService.getOrCreate(agent, phone, {
        inbound: true,
        userIdentifier: normalizedMessage.user_identifier,
        profileName: normalizedMessage.channel_metadata?.whatsapp?.profile_name,
        conversationId: conversation._id,
      });
      if (participant && !conversation.participant) {
        conversation.participant = participant._id;
        await Conversation.updateOne({ _id: conversation._id }, { $set: { participant: participant._id } });
      }
      return participant;
    } catch (error) {
      console.error('[ChannelOrchestrator] Participant link failed (non-fatal):', error.message);
      return null;
    }
  }

  _emitMessageIn(agent, channel, conversation, participant, normalizedMessage, storedMedia) {
    require('./eventService').emitSafe('message.in', {
      organization: agent.organization,
      project: agent.project,
      agent: agent._id,
      participant: participant?._id || null,
      conversation: conversation._id,
      data: {
        channel,
        message_id: normalizedMessage.message_id || null,
        kind: storedMedia.length ? 'media' : normalizedMessage.channel_metadata?.whatsapp?.reply ? 'choice' : 'text',
        reply_id: normalizedMessage.channel_metadata?.whatsapp?.reply?.id || null,
      },
      dedupKey: normalizedMessage.message_id ? `message.in:${channel}:${normalizedMessage.message_id}` : null,
    });
    storedMedia.forEach((item, i) => {
      require('./eventService').emitSafe('media.received', {
        organization: agent.organization,
        project: agent.project,
        agent: agent._id,
        participant: participant?._id || null,
        conversation: conversation._id,
        data: { channel, media_id: item.file_id || null, mime_type: item.mime_type, size: item.file_size || null, stored: item.stored },
        dedupKey: normalizedMessage.message_id ? `media.received:${channel}:${normalizedMessage.message_id}:${i}` : null,
      });
    });
  }

  /** Delivery status webhook: stored per message (deliveryStatusService). */
  async _recordStatus(agentId, channel, status) {
    const deliveryStatusService = require('./deliveryStatusService');
    let failure = null;
    if (status.status === 'failed') {
      failure = await this._recordDeliveryFailure(agentId, channel, {
        user_identifier: status.user_identifier,
        message_id: status.message_id,
        errors: status.errors,
      });
    }
    // Throws on database errors so the inbound job is retried (recording is idempotent)
    const delivery = await deliveryStatusService.recordStatus(agentId, channel, status);
    return failure ? { ...failure, delivery } : { success: true, status: 'status_recorded', delivery };
  }

  /**
   * Persists an incoming user message without triggering agent processing (human handoff).
   */
  async _recordHumanControlledMessage(conversation, channel, normalizedMessage, storedMedia) {
    await conversation.addMessage({
      role: 'user',
      content: normalizedMessage.content,
      timestamp: new Date(),
      channel_info: {
        channel,
        message_id: normalizedMessage.message_id || undefined,
        media: storedMedia.length > 0 ? storedMedia : undefined,
      },
    });
    // Same as user messages on human-controlled conversations from the API/website
    // (agentService.executeChatbotAgent): message hooks still fire, so the team hears of it
    await this._fireUserMessageHooks(conversation, normalizedMessage.content);
  }

  /** Fires the agent's message hooks and (re)schedules inactivity hooks. Non-fatal. */
  async _fireUserMessageHooks(conversation, content) {
    try {
      const agent = await Agent.findById(conversation.agent).populate({
        path: 'api_key',
        populate: { path: 'provider' },
      });
      if (!agent?.hooks?.length) return;
      hookService.executeHooks(agent, conversation, content, 'user', 'message').catch(err => {
        console.error('[Hook] message hook error:', err.message);
      });
      hookService.scheduleInactivityHooks(agent, conversation);
    } catch (error) {
      console.error(`[ChannelOrchestrator] Failed to fire hooks for conversation ${conversation._id} (non-fatal):`, error.message);
    }
  }

  /** Whether the sender is on the channel's ignored list (WhatsApp only). */
  _isIgnoredContact(channel, channelService, userIdentifier) {
    return channel === 'whatsapp' && isIgnoredContact(channelService?.config, userIdentifier);
  }

  /**
   * A message from a number on the ignored list: stored as usual, but the agent never runs.
   * The conversation goes to the team (human_controlled, ai_disabled_reason 'ignored_contact')
   * and message hooks fire so they hear of it. Handback is refused while the number is
   * listed (see handoffController.handBackToAgent).
   */
  async _handleIgnoredContactMessage(conversation, channel, normalizedMessage, storedMedia) {
    if (
      conversation.status !== 'human_controlled' ||
      conversation.current_handler !== 'human' ||
      conversation.ai_disabled_reason !== 'ignored_contact'
    ) {
      if (conversation.status !== 'human_controlled') {
        conversation.handoff_info = conversation.handoff_info || {};
        conversation.handoff_info.handed_off_at = new Date();
      }
      conversation.status = 'human_controlled';
      conversation.current_handler = 'human';
      conversation.ai_disabled_reason = 'ignored_contact';

      // Stop a reply this instance may be generating. Buffered turns check when claimed.
      const executionToken = this.executionTokens.get(String(conversation._id));
      if (executionToken) executionToken.cancelled = true;

      console.log(`[ChannelOrchestrator] ${channel} sender on conversation ${conversation._id} is an ignored contact — passing it to the team`);
    }

    // Saves the status change along with the message
    await this._recordHumanControlledMessage(conversation, channel, normalizedMessage, storedMedia);

    return {
      conversation_id: conversation._id,
      status: 'human_controlled',
      reason: 'ignored_contact',
    };
  }

  /**
   * Logs a message the platform failed to deliver after accepting it, and marks the stored
   * message (matched by platform message ID) with metadata.delivery_status 'failed'.
   */
  async _recordDeliveryFailure(agentId, channel, failure) {
    console.error(
      `[ChannelOrchestrator] ${channel} message ${failure.message_id} to ${failure.user_identifier} failed to deliver:`,
      JSON.stringify(failure.errors)
    );
    if (!failure.message_id) {
      return { success: true, status: 'ignored', reason: 'failure_without_id' };
    }

    const result = await Conversation.updateOne(
      { agent: agentId, channel, 'messages.channel_info.message_id': failure.message_id },
      {
        $set: {
          'messages.$[m].metadata.delivery_status': 'failed',
          'messages.$[m].metadata.delivery_errors': failure.errors,
          'messages.$[m].metadata.delivery_failed_at': new Date(),
        },
      },
      { arrayFilters: [{ 'm.channel_info.message_id': failure.message_id }] }
    );
    return {
      success: true,
      status: result.matchedCount > 0 ? 'delivery_failure_recorded' : 'ignored',
      ...(result.matchedCount === 0 && { reason: 'message_not_found' }),
    };
  }

  /**
   * Decides whether this turn gets the channel's welcome message: it's the first turn of a
   * number's first-ever conversation with this agent. A number that wrote before has an
   * earlier conversation (or earlier messages here), so it isn't greeted when the setting
   * is switched on. Returns the function that sends it once the user message is stored,
   * or null.
   */
  async _prepareWelcomeMessage(agentId, channel, channelService, conversation, normalizedMessage) {
    if (channel !== 'whatsapp' || !channelService?.isEnabled?.()) return null;
    // Flows send their own first message
    const agentType = (await this._loadAgentLite(agentId))?.type;
    if (agentType === 'flow') return null;
    const welcome = getActiveWelcomeMessage(channelService.config);
    if (!welcome || conversation.welcome_message_sent_at) return null;
    if ((conversation.messages || []).some(m => m.role !== 'system')) return null;

    const hasEarlierConversation = await Conversation.exists({
      agent: agentId,
      channel,
      user_identifier: conversation.user_identifier,
      _id: { $ne: conversation._id },
    });
    if (hasEarlierConversation) return null;

    return storedConversation =>
      this._sendWelcomeMessage(channel, channelService, storedConversation, normalizedMessage, welcome);
  }

  /**
   * Sends the welcome message and stores it as an assistant message (metadata.kind
   * 'welcome_message'), right after the user message it answers. Claimed atomically so
   * it goes out at most once per conversation, and never retried: a failure is logged and
   * the agent reply still goes out.
   */
  async _sendWelcomeMessage(channel, channelService, conversation, normalizedMessage, welcome) {
    const claimed = await Conversation.updateOne(
      { _id: conversation._id, welcome_message_sent_at: null },
      { $set: { welcome_message_sent_at: new Date() } }
    );
    if (claimed.modifiedCount === 0) return;

    const recipient = normalizedMessage.channel_metadata?.whatsapp?.phone_number || conversation.user_identifier;
    let result;
    try {
      result = await channelService.sendWelcomeMessage(recipient, welcome);
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Welcome message failed for agent ${conversation.agent}, conversation ${conversation._id}, recipient ${recipient}:`,
        error.response?.data ? JSON.stringify(error.response.data) : error.message
      );
      return;
    }

    const platformMessageId = result?.message_id ? String(result.message_id) : undefined;
    if (platformMessageId) {
      await this._recordOutboundMessageIds(channel, [platformMessageId]);
    }
    console.log(
      `[ChannelOrchestrator] Welcome message sent on conversation ${conversation._id} (${welcome.image_url ? 'image' : 'text'}, message ${platformMessageId})`
    );

    await conversation.addMessage({
      role: 'assistant',
      content: welcome.text || '',
      timestamp: new Date(),
      channel_info: {
        channel,
        message_id: platformMessageId,
        media: welcome.image_url
          ? [{ type: 'image', url: welcome.image_url, stored: false, interpretation_status: 'unsupported' }]
          : undefined,
      },
      metadata: { kind: 'welcome_message' },
    });
  }

  /**
   * Stores incoming media via the org's S3 config and (unless `interpret` is false)
   * interprets it for the agent. Failures are logged and leave whatever was stored so far.
   */
  async _storeIncomingMedia(agentId, channel, channelService, conversation, media, { interpret = true, participantId = null, projectId = null } = {}) {
    let storedMedia = [];
    if (!media || media.length === 0 || channel === 'website') return storedMedia;
    try {
      const agent = await Agent.findById(agentId).populate({
        path: 'api_key',
        populate: { path: 'provider' },
      });
      storedMedia = await mediaStorageService.processAndStore({
        orgId: agent.organization,
        projectId: projectId || agent.project || null,
        participantId: participantId ? String(participantId) : null,
        agentId,
        conversationId: String(conversation._id),
        mediaItems: media,
        channelService,
        channel,
      });
      if (interpret && storedMedia.length > 0) {
        storedMedia = await attachmentProcessingService.interpretChannelMedia(agent, storedMedia);
      }
    } catch (mediaErr) {
      console.error(`[ChannelOrchestrator] ${channel} media processing failed (non-fatal):`, mediaErr.message);
    }
    return storedMedia;
  }

  /**
   * Records a webhook's echoes in order. The webhook was already acknowledged, so a failed
   * echo won't be redelivered and must not take the rest of the batch down with it.
   */
  async _recordEchoes(agentId, channel, channelService, echoes) {
    const results = [];
    for (const echo of echoes) {
      try {
        results.push(await this._recordEcho(agentId, channel, channelService, echo));
      } catch (error) {
        console.error(`[ChannelOrchestrator] Failed to record ${channel} echo ${echo.message_id}:`, error);
        results.push({ success: false, status: 'failed', message_id: echo.message_id });
      }
    }
    return { success: true, status: 'echoes_processed', results };
  }

  /**
   * Records an echo — a message our own account sent on the channel — unless Crafter sent
   * it (an agent reply, or an operator reply from Crafter), which is already on the
   * conversation. What's left was sent by someone at the business from the platform's own
   * app; it's stored as a human_operator message flagged with handler_info.channel_app_operator,
   * and never runs the agent. That person has taken over, so the conversation becomes
   * human_controlled (operators hand it back to the agent from Crafter as usual).
   *
   * Meta can dispatch the echo before our send call returns, so an unrecognised ID gets a
   * grace period for the send path to record it before it's treated as sent from the app.
   * The stored timestamp is server time so pollers using `since` still pick it up.
   */
  async _recordEcho(agentId, channel, channelService, echo) {
    const messageId = echo.message_id;
    if (!messageId || !echo.user_identifier) {
      return { success: true, status: 'ignored', reason: 'echo_without_id' };
    }

    if (await this._isOwnMessage(agentId, channel, messageId)) {
      return { success: true, status: 'ignored', reason: 'own_echo' };
    }
    await sleep(ECHO_MATCH_GRACE_MS);
    if (await this._isOwnMessage(agentId, channel, messageId)) {
      return { success: true, status: 'ignored', reason: 'own_echo' };
    }

    if (!echo.content && !echo.media?.length) {
      return { success: true, status: 'ignored', reason: 'empty_echo' };
    }

    // No metadata: the echo's sender is our account, which must not overwrite the user's
    const conversation = await this.getOrCreateConversation(
      agentId,
      echo.user_identifier,
      channel,
      null,
      channelService
    );
    const storedMedia = await this._storeIncomingMedia(agentId, channel, channelService, conversation, echo.media);

    if (conversation.status !== 'human_controlled') {
      await conversation.assignChannelAppOperator(channel, echo.account_id);
      // Stop a reply this instance is generating. Buffered turns check the status when claimed.
      const executionToken = this.executionTokens.get(String(conversation._id));
      if (executionToken) executionToken.cancelled = true;
    }

    await conversation.addMessage({
      role: 'human_operator',
      content: echo.content || '',
      timestamp: new Date(),
      handler_info: {
        channel_app_operator: {
          channel,
          account_id: echo.account_id,
          timestamp: echo.timestamp,
        },
      },
      channel_info: {
        channel,
        message_id: messageId,
        media: storedMedia.length > 0 ? storedMedia : undefined,
      },
    });

    console.log(`[ChannelOrchestrator] Recorded ${channel} message sent from the platform app on conversation ${conversation._id}`);
    return { success: true, status: 'echo_recorded', conversation_id: conversation._id };
  }

  /**
   * Whether a platform message ID belongs to a message Crafter sent, or one already stored
   * (covers webhook redelivery).
   */
  async _isOwnMessage(agentId, channel, messageId) {
    const [outbound, stored] = await Promise.all([
      ChannelOutboundMessage.exists({ _id: `${channel}:${messageId}` }),
      Conversation.exists({ agent: agentId, channel, 'messages.channel_info.message_id': messageId }),
    ]);
    return Boolean(outbound || stored);
  }

  /**
   * Remembers platform message IDs we sent on a channel that echoes them back, so the
   * echoes can be recognised as ours (see _recordEcho). Non-fatal.
   */
  async _recordOutboundMessageIds(channel, messageIds) {
    if (!ECHO_CHANNELS.has(channel) || messageIds.length === 0) return;
    try {
      await ChannelOutboundMessage.insertMany(
        messageIds.map(id => ({ _id: `${channel}:${id}` })),
        { ordered: false }
      );
    } catch (error) {
      if (error.code !== 11000) {
        console.error(`[ChannelOrchestrator] Failed to record outbound ${channel} message IDs (non-fatal):`, error.message);
      }
    }
  }

  /**
   * Applies (or removes) an end-user reaction on the message it targets, matched by the
   * platform message ID stored in channel_info.message_id. Reactions to messages we can't
   * match (e.g. sent before IDs were recorded) are dropped.
   *
   * Removal is stored as emoji: null rather than unsetting the field so pollers
   * (getLatestMessages) can see it, and the timestamp is server time — not the webhook's
   * event time — so a late-delivered webhook still lands after the poller's `since`.
   */
  async _applyReaction(agentId, channel, normalizedReaction) {
    const { message_id: targetId, emoji } = normalizedReaction.reaction;
    if (!targetId) {
      return { success: true, status: 'ignored', reason: 'reaction_without_target' };
    }

    const result = await Conversation.updateOne(
      {
        agent: agentId,
        channel,
        user_identifier: normalizedReaction.user_identifier,
        'messages.channel_info.message_id': targetId,
      },
      { $set: { 'messages.$[m].reaction': { emoji: emoji || null, timestamp: new Date() } } },
      { arrayFilters: [{ 'm.channel_info.message_id': targetId }] }
    );

    if (result.matchedCount === 0) {
      console.log(`[ChannelOrchestrator] ${channel} reaction target ${targetId} not found — ignoring`);
      return { success: true, status: 'ignored', reason: 'reaction_target_not_found' };
    }

    console.log(`[ChannelOrchestrator] ${channel} reaction ${emoji ? `"${emoji}" applied to` : 'removed from'} ${targetId}`);
    return { success: true, status: emoji ? 'reaction_applied' : 'reaction_removed' };
  }

  /**
   * Stores the platform message ID returned by a send on the conversation message it
   * corresponds to, so later reactions to it can be matched. Non-fatal.
   */
  async recordPlatformMessageId(conversationId, messageId, channel, platformMessageId) {
    if (!conversationId || !messageId || !platformMessageId) return;
    try {
      await Conversation.updateOne(
        { _id: conversationId, 'messages._id': messageId },
        {
          $set: {
            'messages.$.channel_info.channel': channel,
            'messages.$.channel_info.message_id': platformMessageId,
          },
        }
      );
    } catch (error) {
      console.error(`[ChannelOrchestrator] Failed to record ${channel} message ID (non-fatal):`, error.message);
    }
  }

  /**
   * Runs agent reasoning for a (possibly debounced/merged) incoming message and sends the
   * response back through the originating channel.
   */
  async _runAgentTurn(agentId, channel, channelService, conversation, normalizedMessage, storedMedia, options) {
    try {
      // Build dynamic context with channel info
      const dynamicContext = {
        channel,
        channel_metadata: normalizedMessage.channel_metadata,
        ...(options.context || {}),
        // Server-side marker that the sender was verified by the channel webhook
        // (a Symbol: client-supplied JSON context can never carry it)
        [VERIFIED_CHANNEL]: channel,
      };

      // Include media attachment info in dynamic context so the agent knows
      if (storedMedia.length > 0) {
        dynamicContext.attachments = storedMedia.map(m => ({
          type: m.type,
          mime_type: m.mime_type,
          filename: m.filename || null,
          stored: m.stored,
        }));
      }
      // Persist the platform message ID (so reactions can find it) and any media on the user message
      if (storedMedia.length > 0 || normalizedMessage.message_id) {
        dynamicContext.channel_info_for_message = {
          channel,
          message_id: normalizedMessage.message_id || undefined,
          media: storedMedia.length > 0 ? storedMedia : undefined,
        };
      }

      // Cancel any in-progress execution for this conversation, then create a fresh token
      const convKey = String(conversation._id);
      const existingToken = this.executionTokens.get(convKey);
      if (existingToken) {
        console.log(`[ChannelOrchestrator] Cancelling in-progress execution for conversation ${conversation._id}`);
        existingToken.cancelled = true;
      }
      const cancellationToken = { cancelled: false };
      this.executionTokens.set(convKey, cancellationToken);

      // While generating, watch for a newer message buffered for this conversation on ANY
      // instance (see channelTurnBufferService) and cancel this run so the next turn takes
      // over — this is what makes cancellation work across multiple app instances.
      let cancelWatcher = null;
      if (MESSAGE_DEBOUNCE_CHANNELS.has(channel)) {
        cancelWatcher = setInterval(async () => {
          try {
            if (cancellationToken.cancelled) return;
            if (await channelTurnBufferService.hasNewerTurn(convKey)) {
              console.log(`[ChannelOrchestrator] Newer message detected — cancelling in-progress reasoning for conversation ${conversation._id}`);
              cancellationToken.cancelled = true;
            }
          } catch (err) {
            console.error(`[ChannelOrchestrator] Cancellation check failed for conversation ${conversation._id}:`, err.message);
          }
        }, TURN_CANCEL_CHECK_INTERVAL_MS);
      }

      // A number's first-ever conversation gets the channel's welcome message before the
      // reply. Sent once the user message is stored, so the agent doesn't run (and nothing
      // is sent) when it's disabled or the conversation is with a human.
      let sendWelcomeMessage = null;
      try {
        sendWelcomeMessage = await this._prepareWelcomeMessage(
          agentId,
          channel,
          channelService,
          conversation,
          normalizedMessage
        );
      } catch (err) {
        console.error(`[ChannelOrchestrator] Welcome message check failed for conversation ${conversation._id} (non-fatal):`, err.message);
      }

      let agentResponse;
      try {
        // Execute agent (your existing logic!)
        agentResponse = await agentService.executeChatbotAgent(
          agentId,
          conversation._id,
          normalizedMessage.content,
          normalizedMessage.user_identifier,
          dynamicContext,
          cancellationToken,
          sendWelcomeMessage ? { onUserMessageStored: sendWelcomeMessage } : {}
        );
      } catch (err) {
        if (err.code === 'EXECUTION_CANCELLED') {
          console.log(`[ChannelOrchestrator] Execution cancelled for conversation ${conversation._id} — newer message took over`);
          return { success: true, status: 'cancelled', conversation_id: conversation._id };
        }
        throw err;
      } finally {
        if (cancelWatcher) clearInterval(cancelWatcher);
        // Only remove our token if it hasn't already been replaced by a newer execution
        if (this.executionTokens.get(convKey) === cancellationToken) {
          this.executionTokens.delete(convKey);
        }
      }

      // Flow agents: the flow outbox delivers the messages (durable, in order, with
      // buttons and lists) — nothing to send here
      if (agentResponse.flow_messages !== undefined || agentResponse.duplicate) {
        await this.updateChannelAnalytics(agentId, channel);
        return {
          success: true,
          conversation_id: conversation._id,
          response: agentResponse.response,
          channel,
          flow: agentResponse.flow,
          handoff_requested: agentResponse.handoff_requested,
        };
      }

      // Send response back through the correct channel
      const platformMessageId = await this.sendResponse(
        agentId,
        channelService,
        normalizedMessage.user_identifier,
        agentResponse,
        channel,
        normalizedMessage.channel_metadata,
        { ...options, conversationId: conversation._id }
      );
      await this.recordPlatformMessageId(conversation._id, agentResponse.message_id, channel, platformMessageId);
      if (platformMessageId) {
        const agentLite = await this._loadAgentLite(agentId);
        if (agentLite) {
          require('./eventService').emitSafe('message.out', {
            organization: agentLite.organization,
            project: agentLite.project,
            agent: agentId,
            participant: conversation.participant || null,
            conversation: conversation._id,
            data: { channel, message_id: platformMessageId, kind: 'agent' },
            dedupKey: `message.out:${channel}:${platformMessageId}`,
          });
        }
      }

      // Update channel analytics
      await this.updateChannelAnalytics(agentId, channel);

      return {
        success: true,
        conversation_id: conversation._id,
        response: agentResponse.response,
        channel,
        handoff_requested: agentResponse.handoff_requested,
        handoff_info: agentResponse.handoff_info,
      };
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error handling ${channel} message:`,
        error
      );
      throw error;
    }
  }

  /**
   * Handle streaming response (for channels that support it)
   * @param {string} agentId - Agent ID
   * @param {string} channel - Channel name
   * @param {Object} rawMessage - Raw message
   * @param {Function} streamCallback - Callback for streaming chunks
   * @param {Object} options - Additional options
   * @returns {Promise<Object>}
   */
  async handleStreamingMessage(
    agentId,
    channel,
    rawMessage,
    streamCallback,
    options = {}
  ) {
    try {
      console.log(
        `[ChannelOrchestrator] Handling streaming ${channel} message for agent ${agentId}`
      );

      // Initialize channels if not already done
      await this.initializeChannelsForAgent(agentId);

      // Get channel service
      const channelService = this.channelServices.get(`${agentId}_${channel}`);

      let normalizedMessage;

      // For website, message is already normalized
      if (channel === 'website') {
        normalizedMessage = {
          channel: 'website',
          user_identifier:
            rawMessage.user_identifier || rawMessage.userIdentifier,
          content: rawMessage.message || rawMessage.content,
          timestamp: new Date(),
          channel_metadata: {
            website: {
              session_id: rawMessage.session_id,
              ip_address: options.ip_address,
              user_agent: options.user_agent,
            },
          },
        };
      } else if (channelService) {
        normalizedMessage =
          await channelService.handleIncomingMessage(rawMessage);
      } else {
        throw new Error(
          `Channel ${channel} not configured for agent ${agentId}`
        );
      }

      // Find or create conversation
      const conversation = await this.getOrCreateConversation(
        agentId,
        normalizedMessage.user_identifier,
        channel,
        normalizedMessage.channel_metadata,
        channelService
      );

      const storedMedia = await this._storeIncomingMedia(
        agentId,
        channel,
        channelService,
        conversation,
        normalizedMessage.media
      );

      // Ensure content is at least an empty string (never null/undefined)
      if (!normalizedMessage.content) {
        normalizedMessage.content = '';
      }

      // Build dynamic context
      const dynamicContext = {
        channel,
        channel_metadata: normalizedMessage.channel_metadata,
        ...(options.context || {}),
        // Server-side marker that the sender was verified by the channel webhook
        // (a Symbol: client-supplied JSON context can never carry it)
        [VERIFIED_CHANNEL]: channel,
      };

      // Include media attachment info in dynamic context so the agent knows
      if (storedMedia.length > 0) {
        dynamicContext.attachments = storedMedia.map(m => ({
          type: m.type,
          mime_type: m.mime_type,
          filename: m.filename || null,
          stored: m.stored,
        }));
        dynamicContext.channel_info_for_message = {
          channel,
          message_id: normalizedMessage.message_id || undefined,
          media: storedMedia,
        };
      }

      // Cancel any in-progress execution for this conversation, then create a fresh token
      const convKey = String(conversation._id);
      const existingToken = this.executionTokens.get(convKey);
      if (existingToken) {
        console.log(`[ChannelOrchestrator] Cancelling in-progress streaming execution for conversation ${conversation._id}`);
        existingToken.cancelled = true;
      }
      const cancellationToken = { cancelled: false };
      this.executionTokens.set(convKey, cancellationToken);

      let agentResponse;
      try {
        // Execute agent with streaming
        agentResponse = await agentService.executeChatbotAgentStream(
          agentId,
          conversation._id,
          normalizedMessage.content,
          normalizedMessage.user_identifier,
          dynamicContext,
          streamCallback,
          cancellationToken
        );
      } catch (err) {
        if (err.code === 'EXECUTION_CANCELLED') {
          console.log(`[ChannelOrchestrator] Streaming execution cancelled for conversation ${conversation._id} — newer message took over`);
          return { success: true, status: 'cancelled', conversation_id: conversation._id };
        }
        throw err;
      } finally {
        if (this.executionTokens.get(convKey) === cancellationToken) {
          this.executionTokens.delete(convKey);
        }
      }

      // Update analytics
      await this.updateChannelAnalytics(agentId, channel);

      return {
        success: true,
        conversation_id: conversation._id,
        channel,
        ...agentResponse,
      };
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error handling streaming ${channel} message:`,
        error
      );
      throw error;
    }
  }

  /**
   * Get or create conversation for a user on a channel
   * @param {string} agentId - Agent ID
   * @param {string} userIdentifier - User identifier
   * @param {string} channel - Channel name
   * @param {Object} channelMetadata - Channel-specific metadata
   * @returns {Promise<Object>} - Conversation document
   */
  async getOrCreateConversation(
    agentId,
    userIdentifier,
    channel,
    channelMetadata,
    channelService
  ) {
    try {
      // Channels with session windows that require new conversations after inactivity
      const channelSessionWindows = {
        whatsapp: 24 * 60 * 60 * 1000, // 24 hours (Meta's messaging window)
      };

      const queryFilter = {
        agent: agentId,
        user_identifier: userIdentifier,
        channel: channel,
        status: {
          $in: [
            'active',
            'agent_controlled',
            'human_controlled',
            'handoff_requested',
          ],
        },
      };

      // For channels with session windows, only match conversations with recent activity
      const sessionWindow = channelSessionWindows[channel];
      if (sessionWindow) {
        queryFilter['metadata.last_activity'] = {
          $gte: new Date(Date.now() - sessionWindow),
        };
      }

      // Try to find existing active conversation
      // Include all active statuses except 'closed' to avoid creating duplicates
      let conversation = await Conversation.findOne(queryFilter).sort({
        'metadata.last_activity': -1,
      });

      // Close stale conversations for channels with session windows
      if (!conversation && sessionWindow) {
        await Conversation.updateMany(
          {
            agent: agentId,
            user_identifier: userIdentifier,
            channel: channel,
            status: {
              $in: [
                'active',
                'agent_controlled',
                'human_controlled',
                'handoff_requested',
              ],
            },
            'metadata.last_activity': {
              $lt: new Date(Date.now() - sessionWindow),
            },
          },
          { $set: { status: 'ended' } }
        );
      }

      if (!conversation) {
        // Fetch user profile for channels that support it
        if (
          (channel === 'instagram' || channel === 'messenger') &&
          channelService
        ) {
          try {
            const profile = await channelService.getUserProfile(userIdentifier);
            if (profile) {
              if (!channelMetadata) channelMetadata = {};
              if (!channelMetadata[channel]) channelMetadata[channel] = {};
              if (channel === 'messenger') {
                const fullName = [profile.first_name, profile.last_name]
                  .filter(Boolean)
                  .join(' ');
                channelMetadata[channel].user_name = fullName || null;
                channelMetadata[channel].profile_pic = profile.profile_pic || null;
              } else {
                channelMetadata[channel].user_name = profile.name || null;
                channelMetadata[channel].username = profile.username || null;
                channelMetadata[channel].profile_pic = profile.profile_pic || null;
              }
            }
          } catch (profileErr) {
            console.warn(
              `[ChannelOrchestrator] Failed to fetch ${channel} user profile (non-fatal):`,
              profileErr.message
            );
          }
        }

        // Create new conversation
        const title = this.generateConversationTitle(
          channel,
          userIdentifier,
          channelMetadata
        );

        conversation = new Conversation({
          agent: agentId,
          user_identifier: userIdentifier,
          channel: channel,
          channel_metadata: channelMetadata,
          title: title,
          status: 'agent_controlled',
        });

        await conversation.save();

        console.log(
          `[ChannelOrchestrator] Created new ${channel} conversation: ${conversation._id}`
        );
      } else {
        // Update channel metadata if it has changed
        if (channelMetadata && channelMetadata[channel]) {
          // Only update the specific channel's metadata, not all channels
          conversation.channel_metadata = conversation.channel_metadata || {};
          conversation.channel_metadata[channel] = channelMetadata[channel];
          conversation.markModified('channel_metadata');
        }

        await conversation.save();
      }

      return conversation;
    } catch (error) {
      console.error(
        '[ChannelOrchestrator] Error getting/creating conversation:',
        error
      );
      throw error;
    }
  }

  /**
   * Generate conversation title based on channel and metadata
   * @param {string} channel - Channel name
   * @param {string} userIdentifier - User identifier
   * @param {Object} channelMetadata - Channel metadata
   * @returns {string}
   */
  generateConversationTitle(channel, userIdentifier, channelMetadata) {
    switch (channel) {
      case 'whatsapp':
        const name = channelMetadata?.whatsapp?.profile_name;
        return name
          ? `WhatsApp: ${name}`
          : `WhatsApp: ${channelMetadata?.whatsapp?.phone_number || userIdentifier}`;

      case 'telegram':
        const tgName = channelMetadata?.telegram?.first_name;
        return tgName
          ? `Telegram: ${tgName}`
          : `Telegram: ${channelMetadata?.telegram?.username || userIdentifier}`;

      case 'email':
        const emailName = channelMetadata?.email?.from_name;
        return emailName
          ? `Email: ${emailName}`
          : `Email: ${channelMetadata?.email?.from_email || userIdentifier}`;

      case 'instagram':
        const igName = channelMetadata?.instagram?.user_name;
        return igName
          ? `Instagram: ${igName}`
          : `Instagram: ${userIdentifier}`;

      case 'messenger':
        const fbName = channelMetadata?.messenger?.user_name;
        return fbName
          ? `Messenger: ${fbName}`
          : `Messenger: ${userIdentifier}`;

      case 'website':
        return `Website Chat: ${userIdentifier}`;

      default:
        return `${channel}: ${userIdentifier}`;
    }
  }

  /**
   * Send response through appropriate channel
   * @param {string} agentId - Agent ID
   * @param {Object} channelService - Channel service instance
   * @param {string} userIdentifier - User identifier
   * @param {Object} agentResponse - Agent response
   * @param {string} channel - Channel name
   * @param {Object} channelMetadata - Channel metadata
   * @param {Object} options - Additional options
   * @returns {Promise<string|null>} - Platform message ID of the first message sent, if any
   */
  async sendResponse(
    agentId,
    channelService,
    userIdentifier,
    agentResponse,
    channel,
    channelMetadata,
    options = {}
  ) {
    try {
      // Website uses SSE/WebSocket, handled by the controller
      if (channel === 'website' || options.skipSend) {
        return;
      }

      if (!channelService) {
        console.warn(
          `[ChannelOrchestrator] No channel service for ${channel}, skipping send`
        );
        return;
      }

      // Extract recipient identifier based on channel
      let recipient;
      let sendOptions = {};

      switch (channel) {
        case 'whatsapp':
          // Conversations started by an echo have no metadata; the identifier is the user's number
          recipient = channelMetadata?.whatsapp?.phone_number || userIdentifier;
          break;

        case 'telegram':
          recipient = channelMetadata?.telegram?.chat_id;
          break;

        case 'email':
          recipient = channelMetadata?.email?.from_email;
          sendOptions = {
            subject: `Re: ${channelMetadata?.email?.subject || 'Your inquiry'}`,
            inReplyTo: channelMetadata?.email?.message_id,
            references: channelMetadata?.email?.thread_id,
          };
          break;

        case 'instagram':
          recipient = channelMetadata?.instagram?.sender_id || userIdentifier;
          break;

        case 'messenger':
          recipient = channelMetadata?.messenger?.sender_id || userIdentifier;
          break;

        default:
          console.warn(`[ChannelOrchestrator] Unknown channel: ${channel}`);
          return;
      }

      if (!recipient) {
        throw new Error(`Unable to determine recipient for ${channel}`);
      }

      // Run message transformers (if the agent has any configured)
      let textToSend = agentResponse.response;
      let cards = [];

      try {
        const [agent, conversation] = await Promise.all([
          Agent.findById(agentId).select('message_transformers').lean(),
          Conversation.findById(options.conversationId).select('current_turn_language').lean(),
        ]);
        if (agent?.message_transformers?.length > 0) {
          const result = await messageTransformerService.process(
            textToSend,
            agent.message_transformers,
            channel,
            { agentId, conversationId: options.conversationId, language: conversation?.current_turn_language || null }
          );
          textToSend = result.text;
          cards = result.cards;
        }
      } catch (transformErr) {
        console.error(`[ChannelOrchestrator] Transformer pipeline error (non-fatal):`, transformErr.message);
        // Fall through with original text
      }

      // Rich cards return { results: [...] } instead of a single message_id
      const sentIds = [];
      const trackSent = async result => {
        const ids = (result?.results || [result])
          .map(r => r?.message_id)
          .filter(Boolean)
          .map(String);
        sentIds.push(...ids);
        await this._recordOutboundMessageIds(channel, ids);
      };

      // 1. Send the plain text (if any remains after pattern removal)
      if (textToSend && textToSend.trim()) {
        await trackSent(await channelService.sendMessage(recipient, textToSend, sendOptions));
      }

      // 2. Send each rich card via the channel's native format.
      // Carousels are native on Instagram/Messenger; elsewhere each element goes as its own card.
      const supportsCarousel = channel === 'instagram' || channel === 'messenger';
      const cardsToSend = cards.flatMap(card =>
        card.type === 'carousel' && !supportsCarousel
          ? (card.elements || []).map(element => ({ ...element, type: 'card' }))
          : [card]
      );

      for (const card of cardsToSend) {
        try {
          await trackSent(await channelService.sendRichCard(recipient, card, sendOptions));
        } catch (cardErr) {
          console.error(`[ChannelOrchestrator] Failed to send rich card via ${channel}:`, cardErr.message);
          // Fallback: send a text-only version of the card
          const fallbackText = this._cardToFallbackText(card);
          if (fallbackText) {
            await trackSent(await channelService.sendMessage(recipient, fallbackText, sendOptions));
          }
        }
      }

      console.log(
        `[ChannelOrchestrator] Response sent via ${channel} to ${recipient}` +
          (cards.length > 0 ? ` (${cards.length} card${cards.length > 1 ? 's' : ''})` : '')
      );

      return sentIds[0] || null;
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error sending response via ${channel}:`,
        error
      );
      // Don't throw - we don't want to fail the whole operation if sending fails
    }
  }

  /**
   * Build a plain-text fallback from a rich card when sending fails.
   */
  _cardToFallbackText(card) {
    if (card.type === 'carousel') {
      const items = (card.elements || []).map(e => this._cardToFallbackText(e)).filter(Boolean);
      return items.length > 0 ? items.join('\n\n') : null;
    }
    const parts = [];
    if (card.title) parts.push(`*${card.title}*`);
    if (card.subtitle) parts.push(card.subtitle);
    if (card.body) parts.push(card.body);
    for (const section of card.sections || []) {
      for (const row of section.rows || []) {
        parts.push(`• ${row.title}${row.description ? ` — ${row.description}` : ''}`);
      }
    }
    if (card.actions?.length > 0) {
      for (const action of card.actions) {
        if (action.type === 'url' && action.url) {
          parts.push(`${action.label}: ${action.url}`);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }

  /**
   * Update channel analytics
   * @param {string} agentId - Agent ID
   * @param {string} channel - Channel name
   */
  async updateChannelAnalytics(agentId, channel) {
    try {
      const channelConfig = await ChannelConfig.findOne({ agent: agentId });
      if (channelConfig) {
        await channelConfig.updateAnalytics(channel);
      }
    } catch (error) {
      console.error('[ChannelOrchestrator] Error updating analytics:', error);
      // Don't throw - analytics failure shouldn't break message handling
    }
  }

  /**
   * Get channel service for an agent and channel
   * @param {string} agentId - Agent ID
   * @param {string} channel - Channel name
   * @returns {Object|null} - Channel service instance
   */
  getChannelService(agentId, channel) {
    return this.channelServices.get(`${agentId}_${channel}`) || null;
  }

  /**
   * Test channel connection
   * @param {string} agentId - Agent ID
   * @param {string} channel - Channel name
   * @returns {Promise<Object>} - Test result
   */
  async testChannelConnection(agentId, channel) {
    try {
      await this.initializeChannelsForAgent(agentId);

      const channelService = this.getChannelService(agentId, channel);

      if (!channelService) {
        throw new Error(`Channel ${channel} not configured or not enabled`);
      }

      // Perform channel-specific tests
      switch (channel) {
        case 'email':
          return await channelService.verifyConnection();

        case 'telegram':
          const botInfo = await channelService.getBotInfo();
          return {
            success: true,
            bot_info: botInfo,
          };

        case 'whatsapp':
          // WhatsApp doesn't have a simple test endpoint
          return {
            success: true,
            message: 'WhatsApp configuration loaded',
          };

        default:
          return {
            success: true,
            message: `${channel} service initialized`,
          };
      }
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error testing ${channel} connection:`,
        error
      );
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Clear cached services for an agent (useful after config changes)
   * @param {string} agentId - Agent ID
   */
  clearAgentCache(agentId) {
    for (const key of this.channelServices.keys()) {
      if (key.startsWith(`${agentId}_`)) this.channelServices.delete(key);
    }
    this.initialized.delete(agentId);
    this.configVersions.delete(agentId);
    console.log(`[ChannelOrchestrator] Cleared cache for agent ${agentId}`);
  }

  /**
   * Send a message through a channel (simplified for external use like handoff)
   * @param {string} agentId - Agent ID
   * @param {string} channel - Channel name
   * @param {string} userIdentifier - User identifier
   * @param {string} message - Message to send
   * @param {Object} channelMetadata - Optional channel metadata
   * @returns {Promise<void>}
   */
  async sendChannelMessage(
    agentId,
    channel,
    userIdentifier,
    message,
    channelMetadata = null
  ) {
    try {
      // Initialize channels if not already done
      await this.initializeChannelsForAgent(agentId);

      // Get channel service
      const channelService = this.getChannelService(agentId, channel);

      if (!channelService) {
        throw new Error(
          `Channel ${channel} not initialized for agent ${agentId}`
        );
      }

      // If metadata not provided, try to extract from user_identifier
      if (!channelMetadata) {
        channelMetadata = {};

        // Parse user identifier to get channel-specific metadata
        if (channel === 'telegram' && userIdentifier.startsWith('telegram_')) {
          const chatId = parseInt(userIdentifier.replace('telegram_', ''));
          channelMetadata.telegram = { chat_id: chatId };
        } else if (
          channel === 'whatsapp' &&
          userIdentifier.startsWith('whatsapp_')
        ) {
          const phone = userIdentifier.replace('whatsapp_', '');
          channelMetadata.whatsapp = { phone_number: phone };
        } else if (channel === 'email' && userIdentifier.startsWith('email_')) {
          const email = userIdentifier.replace('email_', '');
          channelMetadata.email = { email_address: email };
        } else if (channel === 'instagram') {
          channelMetadata.instagram = { sender_id: userIdentifier };
        } else if (channel === 'messenger') {
          channelMetadata.messenger = { sender_id: userIdentifier };
        }
      }

      // Send the message
      // Wrap plain string message in object format expected by sendResponse
      const messageObject =
        typeof message === 'string' ? { response: message } : message;

      const platformMessageId = await this.sendResponse(
        agentId,
        channelService,
        userIdentifier,
        messageObject,
        channel,
        channelMetadata
      );

      console.log(
        `[ChannelOrchestrator] Message sent via ${channel} to ${userIdentifier}`
      );

      return platformMessageId;
    } catch (error) {
      console.error(
        `[ChannelOrchestrator] Error sending message via ${channel}:`,
        error
      );
      throw error;
    }
  }
}

// Export singleton instance
module.exports = new ChannelOrchestrator();
