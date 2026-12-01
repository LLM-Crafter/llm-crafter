const express = require('express');
const { body } = require('express-validator');
const router = express.Router();
const proxyController = require('../controllers/proxyController');
const agentController = require('../controllers/agentController');
const handoffController = require('../controllers/handoffController');
const { uploadMiddleware, uploadFiles } = require('../controllers/uploadController');
const { apiKeyAuth, flexibleAuth } = require('../middleware/apiKeyAuth');
const {
  sessionAuth,
  flexibleSessionAuth,
} = require('../middleware/sessionAuth');
const validate = require('../middleware/validate');
const {
  requireTenant,
  requireScopedConversation,
  requireScopedAgent,
} = require('../middleware/tenantScope');
const { proxyLimiter, generalLimiter } = require('../middleware/rateLimiting');

// Validation middleware
const promptExecutionValidation = [
  body('variables')
    .optional()
    .isObject()
    .withMessage('Variables must be an object'),
];

const agentChatValidation = [
  body('message')
    .notEmpty()
    .withMessage('Message is required')
    .isLength({ max: 4000 })
    .withMessage('Message must be less than 4000 characters'),
  body('userIdentifier')
    .optional()
    .isString()
    .isLength({ max: 100 })
    .withMessage('User identifier must be less than 100 characters'),
  body('dynamicContext')
    .optional()
    .isObject()
    .withMessage('Dynamic context must be an object'),
  body('files')
    .optional()
    .isArray({ max: 5 })
    .withMessage('Files must be an array of up to 5 file IDs'),
  body('files.*')
    .optional()
    .isString()
    .withMessage('Each file ID must be a string'),
];

const agentTaskValidation = [
  body('input')
    .notEmpty()
    .withMessage('Input is required')
    .isLength({ max: 26000 })
    .withMessage('Input must be less than 12000 characters'),
  body('context')
    .optional()
    .isObject()
    .withMessage('Context must be an object'),
];

// Org/project of the URL must be the API key's (see middleware/tenantScope.js)
const validateProjectAccess = requireTenant();
const scopedConversation = requireScopedConversation();
const scopedAgent = requireScopedAgent();

// ===== PROMPT EXECUTION ROUTES =====

// Execute a prompt with API key authentication
router.post(
  '/organizations/:orgId/projects/:projectId/prompts/:promptName/execute',
  proxyLimiter, // Rate limit: 60 requests per minute
  apiKeyAuth(['prompts:execute']),
  validateProjectAccess,
  promptExecutionValidation,
  validate,
  proxyController.executePromptWithApiKey
);

// ===== AGENT EXECUTION ROUTES =====

// Upload files for attachment to chat messages
router.post(
  '/agents/upload',
  proxyLimiter,
  sessionAuth(),
  uploadMiddleware,
  uploadFiles
);

// Chat with an agent using session token
router.post(
  '/agents/chat',
  proxyLimiter, // Rate limit: 60 requests per minute
  sessionAuth(),
  agentChatValidation,
  validate,
  agentController.executeChatbotAgentWithSession
);

// Execute a task agent using session token
router.post(
  '/agents/execute',
  proxyLimiter, // Rate limit: 60 requests per minute
  sessionAuth(),
  agentTaskValidation,
  validate,
  agentController.executeTaskAgentWithSession
);

// Chat with an agent using session token (streaming)
router.post(
  '/agents/chat/stream',
  proxyLimiter, // Rate limit: 60 requests per minute
  sessionAuth(),
  agentChatValidation,
  validate,
  agentController.executeChatbotAgentWithSessionStream
);

// Execute a task agent using session token (streaming)
router.post(
  '/agents/execute/stream',
  proxyLimiter, // Rate limit: 60 requests per minute
  sessionAuth(),
  agentTaskValidation,
  validate,
  agentController.executeTaskAgentWithSessionStream
);

// Alternative: Chat with agent using API key (for simple use cases)
// This bypasses the session system but requires agents:chat scope
router.post(
  '/organizations/:orgId/projects/:projectId/agents/:agentId/chat',
  proxyLimiter, // Rate limit: 60 requests per minute (more restrictive)
  apiKeyAuth(['agents:chat']),
  validateProjectAccess,
  scopedAgent,
  agentChatValidation,
  validate,
  agentController.executeChatbotAgentWithApiKey
);

// Get agent information (read-only)
router.get(
  '/organizations/:orgId/projects/:projectId/agents/:agentId',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  apiKeyAuth(['agents:read']),
  validateProjectAccess,
  scopedAgent,
  agentController.getAgentForApiKey
);

// List agents in a project
router.get(
  '/organizations/:orgId/projects/:projectId/agents',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  apiKeyAuth(['agents:read']),
  validateProjectAccess,
  agentController.getAgentsForApiKey
);

// ===== PROJECT INFORMATION ROUTES =====

// Get project information
router.get(
  '/organizations/:orgId/projects/:projectId',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  apiKeyAuth(['projects:read']),
  validateProjectAccess,
  (req, res) => {
    // Simple project info endpoint
    res.json({
      success: true,
      data: {
        id: req.params.projectId,
        organization: req.params.orgId,
        accessible: true,
      },
    });
  }
);

// List accessible projects
router.get(
  '/organizations/:orgId/projects',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  apiKeyAuth(['projects:read']),
  validateProjectAccess,
  async (req, res) => {
    try {
      const Project = require('../models/Project');

      // Get projects based on API key restrictions
      const query = { organization: req.params.orgId };

      if (req.apiKey.allowed_projects.length > 0) {
        query._id = { $in: req.apiKey.allowed_projects };
      }

      const projects = await Project.find(query).select('name description');

      res.json({
        success: true,
        data: projects,
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch projects' });
    }
  }
);

// ===== CONVERSATION POLLING ROUTES =====

// Get latest messages for conversation polling (session-based)
// Note: This endpoint does NOT count towards session interaction limits
router.get(
  '/conversations/:conversationId/messages/latest',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  // lightweight: polled every few seconds by the widget/SDK; the handler
  // doesn't need the populated user/organization/agent.
  flexibleSessionAuth({ skipInteractionCount: true, lightweight: true }),
  handoffController.getLatestMessages
);

// Get latest messages for conversation polling (API key-based)
router.get(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId/messages/latest',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  apiKeyAuth(['agents:chat']),
  validateProjectAccess,
  scopedConversation,
  handoffController.getLatestMessages
);

// ===== USAGE STATISTICS ROUTES =====

// Get API key usage statistics
router.get(
  '/usage/api-key',
  generalLimiter, // Rate limit: 100 requests per 15 minutes
  apiKeyAuth(['statistics:read']),
  (req, res) => {
    res.json({
      success: true,
      data: {
        api_key_id: req.apiKey._id,
        usage: req.apiKey.usage,
        restrictions: req.apiKey.restrictions,
        daily_limit_remaining: req.apiKey.restrictions.max_executions_per_day
          ? Math.max(
              0,
              req.apiKey.restrictions.max_executions_per_day -
                req.apiKey.usage.executions_today
            )
          : null,
      },
    });
  }
);

// ===== HANDOFF ROUTES (API key auth for 3rd party integrations) =====

// Get pending handoffs for a project
router.get(
  '/organizations/:orgId/projects/:projectId/handoffs/pending',
  generalLimiter,
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  handoffController.getOrganizationPendingHandoffs
);

// Take over a conversation (supports external_operator in body)
router.post(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId/takeover',
  generalLimiter,
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  scopedConversation,
  handoffController.takeoverConversation
);

// Send message as operator (supports external_operator_id in body)
router.post(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId/message',
  generalLimiter,
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  scopedConversation,
  handoffController.sendHumanMessage
);

// Hand conversation back to agent (supports external_operator_id in body)
router.post(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId/handback',
  generalLimiter,
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  scopedConversation,
  handoffController.handBackToAgent
);

// Get conversations for a specific external operator
router.get(
  '/organizations/:orgId/projects/:projectId/handoffs/my-conversations',
  generalLimiter,
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  handoffController.getMyConversations
);

// List conversations for a project.
// Supports third-party annotation filters: ?meta.<namespace>.<key>=value
// (see docs/api/conversation-metadata.md)
router.get(
  '/organizations/:orgId/projects/:projectId/conversations',
  generalLimiter,
  apiKeyAuth(['handoffs:manage', 'conversations:annotate']),
  validateProjectAccess,
  handoffController.getOrganizationConversations
);

// Attach / update / remove third-party metadata on a conversation
router.patch(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId/metadata',
  generalLimiter,
  apiKeyAuth(['conversations:annotate']),
  validateProjectAccess,
  scopedConversation,
  handoffController.updateConversationMetadata
);

// Get conversation details
router.get(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId',
  generalLimiter,
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  scopedConversation,
  handoffController.getConversationDetails
);

// Stream conversation updates
router.get(
  '/organizations/:orgId/projects/:projectId/conversations/:conversationId/stream',
  apiKeyAuth(['handoffs:manage']),
  validateProjectAccess,
  scopedConversation,
  handoffController.streamConversation
);

module.exports = router;
