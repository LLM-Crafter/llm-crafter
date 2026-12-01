const Template = require('../models/Template');
const Agent = require('../models/Agent');
const Conversation = require('../models/Conversation');
const channelOrchestrator = require('../services/channelOrchestrator');
const templateService = require('../services/templateService');


/**
 * Load agent + verify it belongs to the org/project in the URL
 */
async function loadAgent(req) {
  const { orgId, projectId, agentId } = req.params;
  return Agent.findOne({
    _id: agentId,
    project: projectId,
    organization: orgId,
  });
}

// ─── CRUD ────────────────────────────────────────────────────────────────────

/**
 * List templates for an agent
 * Query params: ?language=xx  ?status=APPROVED  ?channel=whatsapp
 */
const listTemplates = async (req, res) => {
  try {
    const agent = await loadAgent(req);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const filter = { agent: agent._id, organization: agent.organization };
    if (req.query.language) filter.language = req.query.language;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.channel) filter.channel = req.query.channel;

    const templates = await Template.find(filter).sort({ name: 1, language: 1 });
    return res.json(templates);
  } catch (error) {
    console.error('Error listing templates:', error);
    return res.status(500).json({ error: 'Failed to list templates' });
  }
};

/**
 * Get a single template
 */
const getTemplate = async (req, res) => {
  try {
    const agent = await loadAgent(req);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const template = await Template.findOne({
      _id: req.params.templateId,
      agent: agent._id,
    });
    if (!template) return res.status(404).json({ error: 'Template not found' });

    return res.json(template);
  } catch (error) {
    console.error('Error getting template:', error);
    return res.status(500).json({ error: 'Failed to get template' });
  }
};

/**
 * Create a template locally AND register it with Meta.
 *
 * Body:
 *  - name        (required) — must be lowercase, alphanumeric + underscores
 *  - language    (required) — e.g. "en_US", "pt_BR"
 *  - category    (optional) — UTILITY | MARKETING | AUTHENTICATION
 *  - components  (required) — array of Meta component objects
 *  - label       (optional) — UI display name
 */
const createTemplate = async (req, res) => {
  try {
    const agent = await loadAgent(req);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const template = await templateService.createTemplate(agent, req.body);
    return res.status(201).json(template);
  } catch (error) {
    if (error instanceof templateService.TemplateError) {
      return res.status(error.status).json({ error: error.message, code: error.code, ...(error.code === 'META_ERROR' ? { meta_error: error.details } : { details: error.details }) });
    }
    console.error('Error creating template:', error);
    return res.status(500).json({ error: 'Failed to create template' });
  }
};

/**
 * Delete a template locally AND from Meta.
 * Note: Meta deletes ALL languages for a given template name.
 */
const deleteTemplate = async (req, res) => {
  try {
    const agent = await loadAgent(req);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const template = await Template.findOne({
      _id: req.params.templateId,
      agent: agent._id,
    });
    if (!template) return res.status(404).json({ error: 'Template not found' });

    await templateService.deleteTemplate(agent, template);
    return res.json({ success: true });
  } catch (error) {
    console.error('Error deleting template:', error);
    return res.status(500).json({ error: 'Failed to delete template' });
  }
};

// ─── META SYNC ──────────────────────────────────────────────────────────────

/**
 * Sync template statuses from Meta.
 * Fetches all templates from the WABA and updates local records.
 */
const syncTemplates = async (req, res) => {
  try {
    const agent = await loadAgent(req);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const result = await templateService.syncTemplates(agent);
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof templateService.TemplateError) {
      return res.status(error.status).json({ error: error.message, code: error.code, meta_error: error.details });
    }
    console.error('Error syncing templates:', error);
    return res.status(500).json({ error: 'Failed to sync templates' });
  }
};

// ─── SEND ───────────────────────────────────────────────────────────────────

/**
 * Send a template message to a conversation.
 * Only APPROVED templates can be sent.
 *
 * Body:
 *  - conversationId (required)
 *  - parameters     (optional) — component parameters for variable substitution
 */
const sendTemplate = async (req, res) => {
  try {
    const agent = await loadAgent(req);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const { conversationId, parameters } = req.body;
    if (!conversationId) {
      return res.status(400).json({ error: 'conversationId is required' });
    }

    // Only allow sending APPROVED templates
    const template = await Template.findOne({
      _id: req.params.templateId,
      agent: agent._id,
    });
    if (!template) return res.status(404).json({ error: 'Template not found' });

    if (template.status !== 'APPROVED') {
      return res.status(400).json({
        error: `Template is not approved (current status: ${template.status})`,
      });
    }

    // Fetch conversation
    // Only this agent's conversations (never another tenant's contact)
    const conversation = await Conversation.findOne({ _id: conversationId, agent: agent._id });
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (conversation.channel !== 'whatsapp') {
      return res.status(400).json({ error: 'Template messages are only supported for WhatsApp' });
    }

    const recipientPhone =
      conversation.channel_metadata?.whatsapp?.phone_number ||
      conversation.user_identifier;

    if (!recipientPhone) {
      return res.status(400).json({ error: 'No recipient phone number found' });
    }

    // Get the WhatsApp channel service
    await channelOrchestrator.initializeChannelsForAgent(agent._id);
    const channelService = channelOrchestrator.getChannelService(agent._id, 'whatsapp');

    if (!channelService) {
      return res.status(400).json({ error: 'WhatsApp channel not configured for this agent' });
    }

    if (channelService.whatsappConfig.provider !== 'meta') {
      return res.status(400).json({ error: 'Template messages are only supported with Meta provider' });
    }

    // Send
    const result = await channelService.sendTemplateViaMetaAPI(
      recipientPhone,
      template.name,
      template.language,
      parameters || []
    );

    // Record in conversation
    conversation.messages.push({
      role: 'system',
      content: `Template message sent: ${template.label || template.name} (${template.language})`,
      code: 'TEMPLATE_SENT',
      timestamp: new Date(),
      channel_info: {
        channel: 'whatsapp',
        message_id: result.message_id,
      },
    });
    await conversation.save();

    return res.json({
      success: true,
      message_id: result.message_id,
      template: { name: template.name, language: template.language },
    });
  } catch (error) {
    console.error('Error sending template:', error);

    if (error.response?.data?.error) {
      const metaError = error.response.data.error;
      return res.status(400).json({
        error: 'Failed to send template via Meta API',
        meta_error: {
          code: metaError.code,
          message: metaError.message,
          error_subcode: metaError.error_subcode,
        },
      });
    }

    return res.status(500).json({ error: 'Failed to send template message' });
  }
};

module.exports = {
  listTemplates,
  getTemplate,
  createTemplate,
  deleteTemplate,
  syncTemplates,
  sendTemplate,
};
