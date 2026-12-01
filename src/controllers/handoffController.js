const Conversation = require('../models/Conversation');
const User = require('../models/User');
const ExternalOperator = require('../models/ExternalOperator');
const {
  resolveNamespace,
  attributesToMap,
  parseAttributeFilters,
  ExternalAttributeError,
} = require('../utils/externalAttributes');
const Agent = require('../models/Agent');
const ChannelConfig = require('../models/ChannelConfig');
const { isIgnoredContact } = require('../utils/whatsappContactSettings');
const channelOrchestrator = require('../services/channelOrchestrator');
const mediaStorageService = require('../services/mediaStorageService');

/**
 * Resolve S3 keys to presigned URLs for all media in an array of messages.
 * Mutates the messages in place. Non-fatal: failures leave the S3 key as-is.
 */
async function resolveMediaUrls(messages, conversation) {
  const hasMedia = messages.some(msg => msg.channel_info?.media?.length > 0);
  if (!hasMedia || !conversation.agent) return;

  const agentId = typeof conversation.agent === 'object' ? conversation.agent._id : conversation.agent;
  const agentDoc = await Agent.findById(agentId).select('organization').lean();
  if (!agentDoc?.organization) return;

  const orgId = agentDoc.organization;
  for (const msg of messages) {
    if (msg.channel_info?.media?.length > 0) {
      for (const media of msg.channel_info.media) {
        if (media.url && !media.url.startsWith('http')) {
          try {
            const presignedUrl = await mediaStorageService.getPresignedUrl(orgId, media.url);
            if (presignedUrl) {
              media.url = presignedUrl;
            }
          } catch (err) {
            // Non-fatal: leave the S3 key as-is
          }
        }
      }
    }
  }
}

/**
 * Get conversations awaiting handoff (filtered by user's organizations)
 */
const getPendingHandoffs = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      urgency,
      organizationId,
      projectId,
    } = req.query;
    const skip = (page - 1) * limit;

    // Get user's organizations
    const Organization = require('../models/Organization');
    const Agent = require('../models/Agent');

    const userOrganizations = await Organization.find({
      'members.user': req.user._id,
    }).select('_id');

    const orgIds = userOrganizations.map(org => org._id);

    // Build agent filter
    const agentFilter = { organization: { $in: orgIds } };

    // If organizationId is provided, filter by that organization only
    if (organizationId) {
      // Verify user has access to this organization
      if (!orgIds.some(id => id.toString() === organizationId)) {
        return res
          .status(403)
          .json({ error: 'Access denied to this organization' });
      }
      agentFilter.organization = organizationId;
    }

    // If projectId is provided, filter by that project
    if (projectId) {
      agentFilter.project = projectId;
    }

    // Find all agents belonging to user's organizations (filtered by params)
    const agents = await Agent.find(agentFilter).select('_id');
    const agentIds = agents.map(agent => agent._id);

    // Build filter for conversations
    const filter = {
      status: 'handoff_requested',
      agent: { $in: agentIds },
    };

    if (urgency) {
      filter['handoff_info.urgency'] = urgency;
    }

    const conversationDocs = await Conversation.find(filter)
      .select(
        '-procedure_state -skill_state -dynamic_context -messages.token_usage -messages.thinking_process -messages.tools_used'
      )
      .populate('agent', 'name type')
      .sort({ 'handoff_info.requested_at': -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // gdpr is still loaded so the toJSON transform can decrypt message
    // content; strip it from the response afterwards.
    const conversations = conversationDocs.map(doc => {
      const json = doc.toJSON();
      delete json.gdpr;
      return json;
    });

    const total = await Conversation.countDocuments(filter);

    res.json({
      conversations,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching pending handoffs:', error);
    res.status(500).json({ error: 'Failed to fetch pending handoffs' });
  }
};

/**
 * Get pending handoffs for a specific organization
 */
const getOrganizationPendingHandoffs = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { page = 1, limit = 20, urgency } = req.query;
    const skip = (page - 1) * limit;

    // Get Agent model to query agents by organization
    const Agent = require('../models/Agent');

    // Find all agents belonging to this organization
    const agents = await Agent.find({ organization: orgId }).select('_id');
    const agentIds = agents.map(agent => agent._id);

    // Build filter for conversations
    const filter = {
      status: 'handoff_requested',
      agent: { $in: agentIds },
    };

    if (urgency) {
      filter['handoff_info.urgency'] = urgency;
    }

    const conversations = await Conversation.find(filter)
      .populate('agent', 'name type')
      .sort({ 'handoff_info.requested_at': -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Conversation.countDocuments(filter);

    res.json({
      conversations,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching organization pending handoffs:', error);
    res
      .status(500)
      .json({ error: 'Failed to fetch organization pending handoffs' });
  }
};

/**
 * Take over a conversation
 * Supports both internal users (via req.user) and external operators.
 * When `external_operator` is provided in the body, the conversation
 * is assigned to that external operator instead of the authenticated user.
 * The external_operator does not need to be pre-registered.
 */
const takeoverConversation = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { message, external_operator } = req.body;

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (conversation.status === 'human_controlled') {
      return res
        .status(400)
        .json({ error: 'Conversation already under human control' });
    }

    // Determine operator identity
    let operatorInfo; // { type, id, name, email, avatar_url }
    if (external_operator) {
      // External operator path — pre-registration is optional
      if (!external_operator.external_id || !external_operator.name) {
        return res.status(400).json({
          error: 'external_operator requires at least external_id and name',
        });
      }

      // Enrich with registered operator data if available
      // Scoped to the project, so another tenant's operator with the same ID never matches
      const registeredOp = await ExternalOperator.findOne({
        external_id: external_operator.external_id,
        ...(req.params.projectId ? { project: req.params.projectId } : {}),
      });

      const email = external_operator.email || registeredOp?.email || null;
      const avatarUrl =
        external_operator.avatar_url || registeredOp?.avatar_url || null;

      await conversation.assignExternalOperator(
        external_operator.external_id,
        external_operator.name,
        email,
        avatarUrl
      );
      operatorInfo = {
        type: 'external',
        id: external_operator.external_id,
        name: external_operator.name,
        email,
        avatar_url: avatarUrl,
      };
    } else {
      // Internal user path (backwards compatible)
      const humanOperator = req.user;
      await conversation.assignHuman(
        humanOperator._id,
        humanOperator.name || humanOperator.email,
        humanOperator.email
      );
      operatorInfo = {
        type: 'internal',
        id: humanOperator._id,
        name: humanOperator.name || humanOperator.email,
        email: humanOperator.email,
      };
    }

    // Send initial message if provided
    if (message) {
      const handlerInfo = operatorInfo.type === 'external'
        ? {
            external_operator: {
              external_id: operatorInfo.id,
              name: operatorInfo.name,
              email: operatorInfo.email,
              avatar_url: operatorInfo.avatar_url,
              timestamp: new Date(),
            },
          }
        : {
            human_operator: {
              user_id: operatorInfo.id,
              name: operatorInfo.name,
              email: operatorInfo.email,
              timestamp: new Date(),
            },
          };

      conversation.messages.push({
        role: 'human_operator',
        content: message,
        timestamp: new Date(),
        handler_info: handlerInfo,
      });
      const operatorMessageId = conversation.messages[conversation.messages.length - 1]._id;
      await conversation.save();

      // Send message through the appropriate channel
      if (conversation.channel && conversation.channel !== 'website') {
        try {
          const platformMessageId = await channelOrchestrator.sendChannelMessage(
            conversation.agent,
            conversation.channel,
            conversation.user_identifier,
            message,
            conversation.channel_metadata
          );
          await channelOrchestrator.recordPlatformMessageId(
            conversation._id,
            operatorMessageId,
            conversation.channel,
            platformMessageId
          );
          console.log(
            `[Handoff] Takeover message sent via ${conversation.channel}`
          );
        } catch (error) {
          console.error(
            '[Handoff] Error sending message through channel:',
            error
          );
        }
      }
    }

    res.json({
      success: true,
      conversation,
      operator: operatorInfo,
      message: 'Conversation taken over successfully',
    });
  } catch (error) {
    console.error('Error taking over conversation:', error);
    res.status(500).json({ error: 'Failed to takeover conversation' });
  }
};

/**
 * Send message as human operator.
 * Supports both internal users and external operators.
 * If `external_operator_id` is provided, the message is attributed to that
 * operator. Otherwise it defaults to the operator who took over the
 * conversation (internal or external).
 */
const sendHumanMessage = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { message, external_operator_id } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (conversation.current_handler !== 'human') {
      return res.status(403).json({
        error: 'Conversation is not under human control',
      });
    }

    // Determine who is sending: explicit override → takeover operator → auth user
    let handlerInfo;

    if (external_operator_id) {
      // Explicit external operator override
      // Try to look up registered operator for name/email enrichment
      const registeredOp = await ExternalOperator.findOne({
        external_id: external_operator_id,
        ...(req.params.projectId ? { project: req.params.projectId } : {}),
      });
      handlerInfo = {
        external_operator: {
          external_id: external_operator_id,
          name: registeredOp?.name || external_operator_id,
          email: registeredOp?.email || null,
          avatar_url: registeredOp?.avatar_url || null,
          timestamp: new Date(),
        },
      };
    } else if (
      conversation.handoff_info?.assigned_external_operator?.external_id
    ) {
      // Default to the external operator who took over
      const extOp = conversation.handoff_info.assigned_external_operator;
      handlerInfo = {
        external_operator: {
          external_id: extOp.external_id,
          name: extOp.name,
          email: extOp.email || null,
          avatar_url: extOp.avatar_url || null,
          timestamp: new Date(),
        },
      };
    } else {
      // Default to internal user (backwards compatible)
      const humanOperator = req.user;

      // Authorization check for internal operators
      if (
        conversation.handoff_info?.assigned_human &&
        conversation.handoff_info.assigned_human !==
          humanOperator._id.toString()
      ) {
        return res.status(403).json({
          error: 'Not authorized to send messages in this conversation',
        });
      }

      handlerInfo = {
        human_operator: {
          user_id: humanOperator._id,
          name: humanOperator.name || humanOperator.email,
          email: humanOperator.email,
          timestamp: new Date(),
        },
      };
    }

    // Add message
    conversation.messages.push({
      role: 'human_operator',
      content: message,
      timestamp: new Date(),
      handler_info: handlerInfo,
    });
    const operatorMessageId = conversation.messages[conversation.messages.length - 1]._id;

    await conversation.save();

    // Send message through the appropriate channel
    if (conversation.channel && conversation.channel !== 'website') {
      try {
        const platformMessageId = await channelOrchestrator.sendChannelMessage(
          conversation.agent,
          conversation.channel,
          conversation.user_identifier,
          message,
          conversation.channel_metadata
        );
        await channelOrchestrator.recordPlatformMessageId(
          conversation._id,
          operatorMessageId,
          conversation.channel,
          platformMessageId
        );
        console.log(
          `[Handoff] Human message sent via ${conversation.channel} to ${conversation.user_identifier}`
        );
      } catch (error) {
        console.error(
          '[Handoff] Error sending message through channel:',
          error
        );
        return res.status(500).json({
          error: 'Message saved but failed to send through channel',
          details: error.message,
        });
      }
    }

    res.json({
      success: true,
      message: 'Message sent successfully',
      conversation,
    });
  } catch (error) {
    console.error('Error sending human message:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
};

/**
 * Hand conversation back to agent.
 * Supports both internal users and external operators.
 * When `external_operator_id` is provided, authorization is checked
 * against the assigned external operator instead of the internal user.
 */
const handBackToAgent = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { external_operator_id } = req.body || {};

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Authorization: check either external operator or internal user
    if (external_operator_id) {
      const assignedExt =
        conversation.handoff_info?.assigned_external_operator?.external_id;
      if (assignedExt && assignedExt !== external_operator_id) {
        return res
          .status(403)
          .json({ error: 'Not authorized to hand back this conversation' });
      }
    } else {
      const humanOperator = req.user;
      if (
        conversation.handoff_info?.assigned_human &&
        conversation.handoff_info.assigned_human !==
          humanOperator._id.toString()
      ) {
        // Also allow if the conversation was taken by an external operator
        // (the internal API user acts on behalf of the external operator)
        if (!conversation.handoff_info?.assigned_external_operator?.external_id) {
          return res
            .status(403)
            .json({ error: 'Not authorized to hand back this conversation' });
        }
      }
    }

    // The agent never answers ignored numbers, so it can't take the conversation back
    // while the number is still listed. Remove it from the channel's ignored_contacts first.
    if (conversation.channel === 'whatsapp') {
      const channelConfig = await ChannelConfig.findOne({ agent: conversation.agent })
        .select('whatsapp.ignored_contacts')
        .lean();
      if (isIgnoredContact(channelConfig?.whatsapp, conversation.user_identifier)) {
        return res.status(409).json({
          error:
            'This number is on the agent\'s ignored contacts list. Remove it from whatsapp.ignored_contacts before handing the conversation back.',
          code: 'CONTACT_IGNORED',
        });
      }
    }

    await conversation.handBackToAgent();

    res.json({
      success: true,
      message: 'Conversation handed back to agent',
      conversation,
    });
  } catch (error) {
    console.error('Error handing back conversation:', error);
    res.status(500).json({ error: 'Failed to hand back conversation' });
  }
};

/**
 * Get conversations handled by current human operator.
 * Supports filtering by external_operator_id query param.
 */
const getMyConversations = async (req, res) => {
  try {
    const { page = 1, limit = 20, external_operator_id } = req.query;
    const skip = (page - 1) * limit;

    let filter;
    if (external_operator_id) {
      // External operator path
      filter = {
        'handoff_info.assigned_external_operator.external_id':
          external_operator_id,
        status: 'human_controlled',
      };
    } else {
      // Internal user path (backwards compatible)
      filter = {
        'handoff_info.assigned_human': req.user._id.toString(),
        status: 'human_controlled',
      };
    }

    const conversations = await Conversation.find(filter)
      .populate('agent', 'name type')
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Conversation.countDocuments(filter);

    res.json({
      conversations,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching my conversations:', error);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
};

/**
 * Get all conversations for an organization
 */
const getOrganizationConversations = async (req, res) => {
  try {
    const { orgId, projectId } = req.params;
    const { page = 1, limit = 20, status, channel, archived, conversationIds } = req.query;
    const skip = (page - 1) * limit;

    // Get Agent model to query agents by organization
    const Agent = require('../models/Agent');

    // Find all agents belonging to this organization (and project, when the
    // route is project-scoped — e.g. the API-key variant under /external).
    const agentQuery = { organization: orgId };
    if (projectId) {
      agentQuery.project = projectId;
    }
    const agents = await Agent.find(agentQuery).select('_id');
    const agentIds = agents.map(agent => agent._id);

    // Build filter for conversations
    const filter = { agent: { $in: agentIds } };

    // Third-party annotation filters: ?meta.<namespace>.<key>=value
    // (see docs/api/conversation-metadata.md)
    const { clauses: metaClauses, errors: metaErrors } =
      parseAttributeFilters(req.query);
    if (metaErrors.length > 0) {
      return res
        .status(400)
        .json({ error: 'Invalid metadata filter', details: metaErrors });
    }
    if (metaClauses.length > 0) {
      filter.$and = [...(filter.$and || []), ...metaClauses];
    }

    // Filter by specific conversation IDs if provided
    if (conversationIds) {
      const ids = Array.isArray(conversationIds) ? conversationIds : conversationIds.split(',');
      filter._id = { $in: ids };
    }

    // Add optional filters
    if (status) {
      filter.status = status;
    }
    if (channel) {
      const channels = Array.isArray(channel)
        ? channel
        : channel
            .split(',')
            .map(c => c.trim())
            .filter(Boolean);
      filter.channel = channels.length > 1 ? { $in: channels } : channels[0];
    }
    // archived filter: 'true' = only archived, 'false' = only not archived (incl. null/missing), omitted = all
    if (archived === 'true') {
      filter.archived = true;
    } else if (archived === 'false') {
      filter.archived = { $ne: true };
    }

    const conversations = await Conversation.find(filter)
      .select(
        '-messages.token_usage -messages.thinking_process -messages.tools_used'
      )
      .populate('agent', 'name type')
      .sort({ 'metadata.last_activity': -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Conversation.countDocuments(filter);

    res.json({
      conversations,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching organization conversations:', error);
    res
      .status(500)
      .json({ error: 'Failed to fetch organization conversations' });
  }
};

/**
 * Attach / update / remove third-party metadata on a conversation.
 *
 * Used by external integrations (CRMs, ticketing systems, …) to annotate
 * conversations with their own key/value data so 3rd-party frontends can
 * filter server-side via getOrganizationConversations.
 *
 * Route params: :orgId, :conversationId, and optionally :projectId
 * Auth:  API key with `conversations:annotate` scope, or an org member (JWT).
 *
 * Body:
 *   values     {Object}  required — { "<key>": <string|number|boolean|null> }
 *                                    null deletes the key
 *   replace    {Boolean} optional — also drop keys in the namespace that are
 *                                    absent from `values` (full namespace sync)
 *   namespace  {String}  optional — only honoured for JWT callers; API keys
 *                                    always write into their own namespace
 *
 * The namespace scopes writes so integrations never clobber each other's keys.
 */
const updateConversationMetadata = async (req, res) => {
  try {
    const { orgId, projectId, conversationId } = req.params;
    const { values, replace = false, namespace: bodyNamespace } = req.body || {};

    if (
      values === undefined ||
      values === null ||
      typeof values !== 'object' ||
      Array.isArray(values)
    ) {
      return res
        .status(400)
        .json({ error: '`values` must be an object of key/value pairs' });
    }

    const conversation = await Conversation.findById(conversationId).populate(
      'agent',
      'organization project'
    );
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Verify the conversation belongs to the org (and project, when scoped).
    const agent = conversation.agent;
    if (!agent || String(agent.organization) !== String(orgId)) {
      return res
        .status(404)
        .json({ error: 'Conversation not found in this organization' });
    }
    if (projectId && String(agent.project) !== String(projectId)) {
      return res
        .status(404)
        .json({ error: 'Conversation not found in this project' });
    }

    let namespace;
    try {
      namespace = resolveNamespace(req, bodyNamespace);
    } catch (err) {
      return res.status(422).json({ error: err.message });
    }

    let changed;
    try {
      changed = await conversation.setExternalMetadata(
        namespace,
        values,
        req.apiKey ? req.apiKey._id : null,
        { replace: Boolean(replace) }
      );
    } catch (err) {
      if (err instanceof ExternalAttributeError) {
        return res.status(err.statusCode || 422).json({ error: err.message });
      }
      throw err;
    }

    res.json({
      success: true,
      conversation_id: conversation._id,
      namespace,
      changed,
      external_metadata: attributesToMap(conversation.external_attributes),
    });
  } catch (error) {
    console.error('Error updating conversation metadata:', error);
    res.status(500).json({ error: 'Failed to update conversation metadata' });
  }
};

/**
 * Archive (or unarchive) a conversation
 */
const archiveConversation = async (req, res) => {
  try {
    const { conversationId } = req.params;

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Toggle: if archived body param is provided use it, otherwise flip the current state
    const archived = req.body.archived !== undefined ? req.body.archived : !conversation.archived;

    // Verify the requesting user is a member of the organization that owns this conversation
    const Agent = require('../models/Agent');
    const Organization = require('../models/Organization');

    const agent = await Agent.findById(conversation.agent).select('organization');
    if (!agent) {
      return res.status(404).json({ error: 'Agent not found for this conversation' });
    }

    const org = await Organization.findOne({
      _id: agent.organization,
      'members.user': req.user._id,
    }).select('_id');

    if (!org) {
      return res.status(403).json({ error: 'Access denied to this organization' });
    }

    conversation.archived = Boolean(archived);
    await conversation.save();

    console.log(`Conversation ${conversationId} ${conversation.archived ? 'archived' : 'unarchived'} by user ${req.user._id}`);

    res.json({
      success: true,
      archived: conversation.archived,
      message: conversation.archived
        ? 'Conversation archived'
        : 'Conversation unarchived',
      conversation,
    });
  } catch (error) {
    console.error('Error archiving conversation:', error);
    res.status(500).json({ error: 'Failed to archive conversation' });
  }
};

/**
 * Stream conversation updates for human operators
 */
const streamConversation = async (req, res) => {
  try {
    const { conversationId } = req.params;

    // Set up Server-Sent Events
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Cache-Control');

    // Send connection confirmation
    res.write('data: {"type": "connected"}\n\n');

    let lastMessageCount = 0;

    // Set up polling for conversation updates
    const interval = setInterval(async () => {
      try {
        const conversation = await Conversation.findById(conversationId);
        if (conversation) {
          // Check if there are new messages
          if (conversation.messages.length > lastMessageCount) {
            const newMessages = conversation.messages.slice(lastMessageCount);
            lastMessageCount = conversation.messages.length;

            res.write(
              `data: ${JSON.stringify({
                type: 'new_messages',
                messages: newMessages,
                conversation_status: conversation.status,
                current_handler: conversation.current_handler,
              })}\n\n`
            );
          }

          // Send periodic status updates
          res.write(
            `data: ${JSON.stringify({
              type: 'status_update',
              conversation_status: conversation.status,
              current_handler: conversation.current_handler,
              message_count: conversation.messages.length,
            })}\n\n`
          );
        }
      } catch (error) {
        console.error('Streaming error:', error);
        res.write(
          `data: ${JSON.stringify({
            type: 'error',
            message: 'Error fetching conversation updates',
          })}\n\n`
        );
      }
    }, 1000);

    // Clean up on client disconnect
    req.on('close', () => {
      clearInterval(interval);
    });

    req.on('end', () => {
      clearInterval(interval);
    });
  } catch (error) {
    console.error('Error setting up conversation stream:', error);
    res.status(500).json({ error: 'Failed to setup conversation stream' });
  }
};

/**
 * Get conversation details by ID
 */
const getConversationDetails = async (req, res) => {
  try {
    const { conversationId } = req.params;

    const conversation = await Conversation.findById(conversationId).populate(
      'agent',
      'name type description'
    );

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Resolve S3 keys to presigned URLs for media in all messages
    const convObj = conversation.toJSON();
    await resolveMediaUrls(convObj.messages || [], conversation);

    // Compute messaging window for WhatsApp conversations
    let messagingWindow = null;
    if (conversation.channel === 'whatsapp') {
      const WINDOW_MS = 24 * 60 * 60 * 1000;
      const lastCustomerMsg = conversation.last_customer_message_at;
      if (lastCustomerMsg) {
        const expiresAt = new Date(lastCustomerMsg.getTime() + WINDOW_MS);
        messagingWindow = {
          last_customer_message_at: lastCustomerMsg.toISOString(),
          expires_at: expiresAt.toISOString(),
          is_open: Date.now() < expiresAt.getTime(),
        };
      } else {
        messagingWindow = {
          last_customer_message_at: null,
          expires_at: null,
          is_open: false,
        };
      }
    }

    res.json({
      success: true,
      conversation: convObj,
      messaging_window: messagingWindow,
    });
  } catch (error) {
    console.error('Error fetching conversation details:', error);
    res.status(500).json({ error: 'Failed to fetch conversation details' });
  }
};

/**
 * Get latest messages for polling
 */
const getLatestMessages = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { since, include_system = 'true' } = req.query;

    // Get messages since timestamp
    let sinceDate;
    if (since) {
      sinceDate = new Date(since);
      if (Number.isNaN(sinceDate.getTime())) {
        return res.status(400).json({ error: 'Invalid `since` timestamp' });
      }
    } else {
      // Default to last 30 seconds if no timestamp provided
      sinceDate = new Date(Date.now() - 30000);
    }

    // This endpoint is polled every few seconds, so filter messages inside
    // Mongo and only ship the new ones (without heavy per-message fields)
    // instead of loading and hydrating the whole conversation each time.
    const messageConditions = [{ $gt: ['$$m.timestamp', sinceDate] }];
    if (include_system !== 'true') {
      messageConditions.push({ $ne: ['$$m.role', 'system'] });
    }

    const [rawConversation] = await Conversation.aggregate([
      // aggregate() doesn't cast; _id is a UUID string so match it as-is.
      { $match: { _id: String(conversationId) } },
      {
        $project: {
          agent: 1,
          channel: 1,
          status: 1,
          current_handler: 1,
          ai_disabled_reason: 1,
          handoff_info: 1,
          last_customer_message_at: 1,
          gdpr: 1,
          messages: {
            $filter: {
              input: '$messages',
              as: 'm',
              cond: { $and: messageConditions },
            },
          },
          // Reactions set/removed since the last poll, on messages of any age
          reactions: {
            $map: {
              input: {
                $filter: {
                  input: '$messages',
                  as: 'm',
                  cond: { $gt: ['$$m.reaction.timestamp', sinceDate] },
                },
              },
              as: 'm',
              in: {
                message_id: '$$m._id',
                emoji: '$$m.reaction.emoji',
                timestamp: '$$m.reaction.timestamp',
              },
            },
          },
        },
      },
      {
        $project: {
          'messages.thinking_process': 0,
          'messages.tools_used': 0,
          'messages.token_usage': 0,
        },
      },
    ]);

    // Session tokens are issued per agent: only let them read that agent's
    // conversations. (JWT / API key callers are unaffected.)
    const sessionAgent = req.sessionToken?.agent;
    const sessionAgentId = sessionAgent?._id ?? sessionAgent;
    if (
      !rawConversation ||
      (sessionAgentId && String(rawConversation.agent) !== String(sessionAgentId))
    ) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const conversation = Conversation.hydrate(rawConversation);

    // TODO: Add access control - check if user has permission to view this conversation
    // This could be based on:
    // - User is the original conversation user
    // - User is a human operator assigned to this conversation
    // - User has appropriate role/permissions

    // Messages were already filtered by timestamp/role in the query; decrypt
    // only those (GDPR-encrypted conversations). Attachment analysis text is
    // meant for the agent only, not this consumer-facing feed.
    const newMessages = conversation.getDecryptedMessages({
      includeAttachmentContext: false,
    });

    // Sort by timestamp (oldest first)
    newMessages.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    // Resolve S3 keys to presigned URLs for media attachments
    await resolveMediaUrls(newMessages, conversation);

    // Get current conversation state
    const handoffInfo = conversation.handoff_info || {};
    const currentHandler = conversation.current_handler || 'agent';
    const conversationStatus = conversation.status || 'agent_controlled';

    // Compute messaging window status for channels with time limits (e.g. WhatsApp 24h)
    let messagingWindow = null;
    if (conversation.channel === 'whatsapp') {
      const WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
      const lastCustomerMsg = conversation.last_customer_message_at;
      if (lastCustomerMsg) {
        const expiresAt = new Date(lastCustomerMsg.getTime() + WINDOW_MS);
        messagingWindow = {
          last_customer_message_at: lastCustomerMsg.toISOString(),
          expires_at: expiresAt.toISOString(),
          is_open: Date.now() < expiresAt.getTime(),
        };
      } else {
        messagingWindow = {
          last_customer_message_at: null,
          expires_at: null,
          is_open: false,
        };
      }
    }

    // emoji: null means the user removed their reaction
    const reactions = (rawConversation.reactions || []).map(r => ({
      message_id: String(r.message_id),
      emoji: r.emoji ?? null,
      timestamp: r.timestamp,
    }));

    res.json({
      conversation_id: conversationId,
      new_messages: newMessages,
      reactions,
      current_handler: currentHandler,
      conversation_status: conversationStatus,
      ai_disabled_reason: conversation.ai_disabled_reason || null,
      messaging_window: messagingWindow,
      handoff_active:
        conversationStatus === 'human_controlled' ||
        conversationStatus === 'handoff_requested',
      handler_info: {
        assigned_human: handoffInfo.assigned_human || null,
        assigned_external_operator:
          handoffInfo.assigned_external_operator || null,
        handed_off_at: handoffInfo.handed_off_at || null,
        reason: handoffInfo.reason || null,
        urgency: handoffInfo.urgency || null,
      },
      last_poll: new Date().toISOString(),
      message_count: newMessages.length,
    });
  } catch (error) {
    console.error('Error fetching latest messages:', error);
    res.status(500).json({
      error: 'Failed to fetch latest messages',
      details: error.message,
    });
  }
};

/**
 * Refuse a pending handoff request and immediately resume AI control.
 *
 * The conversation is reverted to agent_controlled and a system message is
 * injected so the AI understands why the handoff was refused.  The AI then
 * generates a reply to the user in the same request.
 *
 * Body (all optional):
 *   reason            {string}  – Human-readable reason for the refusal
 *   external_operator_id {string} – External operator ID (auth check)
 */
const refuseHandoff = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { reason = '', external_operator_id } = req.body || {};

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (conversation.status !== 'handoff_requested') {
      return res.status(400).json({
        error: 'Conversation is not in a pending handoff state',
        current_status: conversation.status,
      });
    }

    // Determine the refusing operator's identity
    let refusedBy;
    if (external_operator_id) {
      refusedBy = external_operator_id;
    } else {
      refusedBy = req.user._id.toString();
    }

    // Revert to agent control and inject system message
    await conversation.refuseHandoff(refusedBy, reason);

    // Ask the agent to respond immediately so the user isn't left in silence
    const agentService = require('../services/agentService');
    let aiResponse = null;
    try {
      aiResponse = await agentService.resumeAfterHandoffRefusal(conversationId);
    } catch (aiErr) {
      // Non-fatal: the refusal was already saved; log and continue
      console.error('[HandoffRefuse] AI resume failed:', aiErr.message);
    }

    return res.json({
      success: true,
      message: 'Handoff refused and conversation returned to AI',
      ai_response: aiResponse?.response || null,
      token_usage: aiResponse?.token_usage || null,
    });
  } catch (error) {
    console.error('Error refusing handoff:', error);
    res.status(500).json({ error: 'Failed to refuse handoff' });
  }
};

module.exports = {
  getPendingHandoffs,
  getOrganizationPendingHandoffs,
  takeoverConversation,
  sendHumanMessage,
  handBackToAgent,
  refuseHandoff,
  getMyConversations,
  getOrganizationConversations,
  updateConversationMetadata,
  archiveConversation,
  streamConversation,
  getConversationDetails,
  getLatestMessages,
};
