const express = require('express');
const { body } = require('express-validator');
const multer = require('multer');
const router = express.Router({ mergeParams: true });
const agentController = require('../controllers/agentController');
const auth = require('../middleware/auth');
const { SERVICE_TIERS } = require('../config/modelPricing');
const validate = require('../middleware/validate');
const orgAuth = require('../middleware/organizationAuth');

// Multer for optional file attachments on task-agent execute endpoints
const taskUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
});

const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const serviceTierValidation = [
  'llm_settings.parameters.service_tier',
  'config.graph_models.planner_service_tier',
  'config.graph_models.responder_service_tier',
  'config.graph_models.critic_service_tier',
].map(field =>
  body(field)
    .optional({ nullable: true })
    .isIn(SERVICE_TIERS)
    .withMessage(`${field} must be one of: ${SERVICE_TIERS.join(', ')}`)
);

// Validation middleware
const createAgentValidation = [
  body('name')
    .trim()
    .notEmpty()
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage(
      'Name can only contain letters, numbers, underscores, and hyphens'
    ),
  body('description').optional().isString(),
  body('type')
    .isIn(['chatbot', 'task', 'workflow', 'api', 'flow'])
    .withMessage('Invalid agent type'),
  body('system_prompt').notEmpty().withMessage('System prompt is required'),
  body('api_key').notEmpty().withMessage('API key is required'),
  body('llm_settings.model').notEmpty().withMessage('Model is required'),
  body('llm_settings.parameters.temperature')
    .optional()
    .isFloat({ min: 0, max: 2 })
    .withMessage('Temperature must be between 0 and 2'),
  body('llm_settings.parameters.max_tokens')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Max tokens must be a positive integer'),
  body('llm_settings.parameters.reasoning_effort')
    .optional({ nullable: true })
    .isIn(REASONING_EFFORTS)
    .withMessage(`Reasoning effort must be one of: ${REASONING_EFFORTS.join(', ')}`),
  ...serviceTierValidation,
  body('tools').optional().isArray().withMessage('Tools must be an array'),
  body('procedures').optional().isArray().withMessage('procedures must be an array'),
  body('skills').optional().isArray().withMessage('skills must be an array'),
  // Question suggestions validation
  body('question_suggestions')
    .optional()
    .isObject()
    .withMessage('Question suggestions must be an object'),
  body('question_suggestions.enabled')
    .optional()
    .isBoolean()
    .withMessage('Question suggestions enabled must be a boolean'),
  body('question_suggestions.count')
    .optional()
    .isInt({ min: 1, max: 5 })
    .withMessage('Question suggestions count must be between 1 and 5'),
  body('question_suggestions.api_key')
    .optional()
    .isString()
    .withMessage('Question suggestions API key must be a string'),
  body('question_suggestions.model')
    .optional()
    .isString()
    .withMessage('Question suggestions model must be a string'),
  body('question_suggestions.custom_prompt')
    .optional()
    .isString()
    .withMessage('Question suggestions custom prompt must be a string'),
  // Streaming configuration validation
  body('config.enable_streaming')
    .optional()
    .isBoolean()
    .withMessage('Enable streaming must be a boolean'),
  body('config.attachment_processing.enabled').optional().isBoolean(),
  body('config.attachment_processing.extract_documents').optional().isBoolean(),
  body('config.attachment_processing.summarize_documents').optional().isBoolean(),
  body('config.attachment_processing.document_model').optional({ nullable: true }).isString(),
  body('config.attachment_processing.interpret_images').optional().isBoolean(),
  body('config.attachment_processing.image_model').optional({ nullable: true }).isString(),
  body('config.attachment_processing.max_extracted_chars')
    .optional().isInt({ min: 1000, max: 100000 }),
  body('config.attachment_processing.max_description_chars')
    .optional().isInt({ min: 250, max: 20000 }),
  // GDPR configuration validation
  body('gdpr')
    .optional()
    .isObject()
    .withMessage('gdpr must be an object'),
  body('gdpr.encrypt_messages')
    .optional()
    .isBoolean()
    .withMessage('gdpr.encrypt_messages must be a boolean'),
  body('gdpr.retention_days')
    .optional({ nullable: true })
    .custom(value => {
      if (value === null) return true;
      const days = parseInt(value, 10);
      if (isNaN(days) || days < 1) {
        throw new Error('gdpr.retention_days must be a positive integer or null');
      }
      return true;
    }),
];

const updateAgentValidation = [
  body('name')
    .optional()
    .trim()
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage(
      'Name can only contain letters, numbers, underscores, and hyphens'
    ),
  body('description').optional().isString(),
  body('system_prompt').optional().isString(),
  body('api_key').optional().isString(),
  body('llm_settings.model').optional().isString(),
  body('llm_settings.parameters.temperature')
    .optional()
    .isFloat({ min: 0, max: 2 })
    .withMessage('Temperature must be between 0 and 2'),
  body('llm_settings.parameters.max_tokens')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Max tokens must be a positive integer'),
  body('llm_settings.parameters.reasoning_effort')
    .optional({ nullable: true })
    .isIn(REASONING_EFFORTS)
    .withMessage(`Reasoning effort must be one of: ${REASONING_EFFORTS.join(', ')}`),
  ...serviceTierValidation,
  body('tools').optional().isArray().withMessage('Tools must be an array'),
  body('procedures').optional().isArray().withMessage('procedures must be an array'),
  body('skills').optional().isArray().withMessage('skills must be an array'),
  body('is_active').optional().isBoolean(),
  // Question suggestions validation
  body('question_suggestions')
    .optional()
    .isObject()
    .withMessage('Question suggestions must be an object'),
  body('question_suggestions.enabled')
    .optional()
    .isBoolean()
    .withMessage('Question suggestions enabled must be a boolean'),
  body('question_suggestions.count')
    .optional()
    .isInt({ min: 1, max: 5 })
    .withMessage('Question suggestions count must be between 1 and 5'),
  body('question_suggestions.api_key')
    .optional()
    .isString()
    .withMessage('Question suggestions API key must be a string'),
  body('question_suggestions.model')
    .optional()
    .isString()
    .withMessage('Question suggestions model must be a string'),
  body('question_suggestions.custom_prompt')
    .optional()
    .isString()
    .withMessage('Question suggestions custom prompt must be a string'),
  // Streaming configuration validation
  body('config.enable_streaming')
    .optional()
    .isBoolean()
    .withMessage('Enable streaming must be a boolean'),
  body('config.attachment_processing.enabled').optional().isBoolean(),
  body('config.attachment_processing.extract_documents').optional().isBoolean(),
  body('config.attachment_processing.summarize_documents').optional().isBoolean(),
  body('config.attachment_processing.document_model').optional({ nullable: true }).isString(),
  body('config.attachment_processing.interpret_images').optional().isBoolean(),
  body('config.attachment_processing.image_model').optional({ nullable: true }).isString(),
  body('config.attachment_processing.max_extracted_chars')
    .optional().isInt({ min: 1000, max: 100000 }),
  body('config.attachment_processing.max_description_chars')
    .optional().isInt({ min: 250, max: 20000 }),
  // GDPR configuration validation
  body('gdpr')
    .optional()
    .isObject()
    .withMessage('gdpr must be an object'),
  body('gdpr.encrypt_messages')
    .optional()
    .isBoolean()
    .withMessage('gdpr.encrypt_messages must be a boolean'),
  body('gdpr.retention_days')
    .optional({ nullable: true })
    .custom(value => {
      if (value === null) return true;
      const days = parseInt(value, 10);
      if (isNaN(days) || days < 1) {
        throw new Error('gdpr.retention_days must be a positive integer or null');
      }
      return true;
    }),
];

const chatbotExecutionValidation = [
  body('message').notEmpty().withMessage('Message is required'),
  body('user_identifier').notEmpty().withMessage('User identifier is required'),
  body('conversation_id')
    .optional()
    .custom(value => {
      if (value === null || value === undefined || typeof value === 'string') {
        return true;
      }
      throw new Error('Conversation ID must be a string or null');
    }),
];

const taskExecutionValidation = [
  body('input').notEmpty().withMessage('Input is required'),
  body('user_identifier').optional().isString(),
];

// ===== AGENT MANAGEMENT ROUTES =====

router.post(
  '/',
  auth,
  orgAuth.hasRole('member'),
  createAgentValidation,
  validate,
  agentController.createAgent
);

router.get('/', auth, orgAuth.hasRole('viewer'), agentController.getAgents);

router.get(
  '/:agentId',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getAgent
);

router.put(
  '/:agentId',
  auth,
  orgAuth.hasRole('member'),
  updateAgentValidation,
  validate,
  agentController.updateAgent
);

router.delete(
  '/:agentId',
  auth,
  orgAuth.hasRole('admin'),
  agentController.deleteAgent
);

router.put(
  '/:agentId/status',
  auth,
  orgAuth.hasRole('member'),
  [body('is_active').isBoolean().withMessage('is_active must be a boolean')],
  validate,
  agentController.toggleAgentStatus
);

// ===== AGENT EXECUTION ROUTES =====

router.post(
  '/:agentId/chat',
  auth,
  orgAuth.hasRole('member'),
  chatbotExecutionValidation,
  validate,
  agentController.executeChatbotAgent
);

router.post(
  '/:agentId/chat/stream',
  auth,
  orgAuth.hasRole('member'),
  chatbotExecutionValidation,
  validate,
  agentController.executeChatbotAgentStream
);

router.post(
  '/:agentId/execute',
  auth,
  orgAuth.hasRole('member'),
  taskUpload.any(),
  taskExecutionValidation,
  validate,
  agentController.executeTaskAgent
);

router.post(
  '/:agentId/execute/stream',
  auth,
  orgAuth.hasRole('member'),
  taskUpload.any(),
  taskExecutionValidation,
  validate,
  agentController.executeTaskAgentStream
);

// ===== CONVERSATION MANAGEMENT ROUTES =====

router.get(
  '/:agentId/conversations',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getConversations
);

router.get(
  '/:agentId/conversations/:conversationId',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getConversation
);

router.delete(
  '/:agentId/conversations',
  auth,
  orgAuth.hasRole('admin'),
  agentController.deleteAllConversations
);

router.delete(
  '/:agentId/conversations/:conversationId',
  auth,
  orgAuth.hasRole('admin'),
  agentController.deleteConversation
);

// ===== EXECUTION HISTORY ROUTES =====

router.get(
  '/:agentId/executions',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getAgentExecutions
);

router.get(
  '/:agentId/executions/:executionId',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getAgentExecution
);

// ===== API ENDPOINTS CONFIGURATION ROUTES =====

const apiEndpointsValidation = [
  body('endpoints')
    .optional()
    .isObject()
    .withMessage('Endpoints must be an object'),
  body('authentication')
    .optional()
    .isObject()
    .withMessage('Authentication must be an object'),
  body('authentication.type')
    .optional()
    .isIn(['bearer_token', 'api_key', 'cookie'])
    .withMessage('Invalid authentication type'),
];

router.post(
  '/:agentId/api-config',
  auth,
  orgAuth.hasRole('member'),
  apiEndpointsValidation,
  validate,
  agentController.configureApiEndpoints
);

router.get(
  '/:agentId/api-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getApiEndpoints
);

// ===== INDIVIDUAL API ENDPOINT MANAGEMENT ROUTES =====

const individualEndpointValidation = [
  body('base_url').optional(),
  body('path').optional().isString().withMessage('path must be a string'),
  body('methods').optional().isArray().withMessage('methods must be an array'),
  body('methods.*')
    .optional()
    .isIn(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
    .withMessage('Invalid HTTP method'),
  body('description')
    .optional()
    .isString()
    .withMessage('description must be a string'),
  body('authentication')
    .optional()
    .isObject()
    .withMessage('authentication must be an object'),
  body('authentication.type')
    .optional()
    .isIn(['bearer_token', 'api_key', 'cookie'])
    .withMessage('Invalid authentication type'),
  body('authentication.token')
    .optional()
    .isString()
    .withMessage('authentication token must be a string'),
  body('authentication.key_name')
    .optional()
    .isString()
    .withMessage('authentication key_name must be a string'),
  body('authentication.key_value')
    .optional()
    .isString()
    .withMessage('authentication key_value must be a string'),
  body('authentication.location')
    .optional()
    .isIn(['header', 'query'])
    .withMessage('authentication location must be header or query'),
  body('authentication.cookie')
    .optional()
    .isString()
    .withMessage('authentication cookie must be a string'),
];

const createEndpointValidation = [
  body('base_url')
    .optional()
    .isString()
    .withMessage('base_url is required and must be a valid URL with protocol'),
  body('path').notEmpty().isString().withMessage('path is required'),
  ...individualEndpointValidation.slice(2), // Include the rest of the validation
];

router.post(
  '/:agentId/api-endpoints/:endpoint_name',
  auth,
  orgAuth.hasRole('member'),
  createEndpointValidation,
  validate,
  agentController.addApiEndpoint
);

router.put(
  '/:agentId/api-endpoints/:endpoint_name',
  auth,
  orgAuth.hasRole('member'),
  individualEndpointValidation,
  validate,
  agentController.updateApiEndpoint
);

router.delete(
  '/:agentId/api-endpoints/:endpoint_name',
  auth,
  orgAuth.hasRole('member'),
  agentController.deleteApiEndpoint
);

router.get(
  '/:agentId/api-endpoints/:endpoint_name',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getApiEndpoint
);

// ===== FAQ CONFIGURATION ROUTES =====

const faqValidation = [
  body('faqs').optional().isArray().withMessage('FAQs must be an array'),
  body('faqs.*.question')
    .if(body('faqs').exists())
    .notEmpty()
    .withMessage('FAQ question is required'),
  body('faqs.*.answer')
    .if(body('faqs').exists())
    .notEmpty()
    .withMessage('FAQ answer is required'),
  body('faqs.*.category')
    .optional()
    .isString()
    .withMessage('FAQ category must be a string'),
];

router.post(
  '/:agentId/faq-config',
  auth,
  orgAuth.hasRole('member'),
  faqValidation,
  validate,
  agentController.configureFAQs
);

router.get(
  '/:agentId/faq-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getFAQs
);

// ===== CONVERSATION SUMMARIZATION ROUTES =====

router.post(
  '/:agentId/conversations/:conversationId/summarize',
  auth,
  orgAuth.hasRole('member'),
  agentController.summarizeConversation
);

router.get(
  '/:agentId/conversations/:conversationId/summary',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getConversationSummary
);

// ===== QUESTION SUGGESTIONS ROUTES =====

const questionSuggestionsValidation = [
  body('enabled')
    .optional()
    .isBoolean()
    .withMessage('Enabled must be a boolean'),
  body('count')
    .optional()
    .isInt({ min: 1, max: 5 })
    .withMessage('Count must be between 1 and 5'),
  body('api_key').optional().isString().withMessage('API key must be a string'),
  body('model').optional().isString().withMessage('Model must be a string'),
  body('custom_prompt')
    .optional()
    .isString()
    .withMessage('Custom prompt must be a string'),
];

const webSearchConfigValidation = [
  body('provider')
    .optional()
    .isIn(['brave', 'tavily'])
    .withMessage('Provider must be brave or tavily'),
  body('api_key')
    .optional()
    .isString()
    .isLength({ min: 1 })
    .withMessage('API key must be a non-empty string'),
  body('default_max_results')
    .optional()
    .isInt({ min: 1, max: 20 })
    .withMessage('Default max results must be between 1 and 20'),
];

const webpageScraperConfigValidation = [
  body('provider')
    .optional()
    .isIn(['local', 'tavily'])
    .withMessage('Provider must be local or tavily'),
  body('api_key')
    .optional()
    .isString()
    .isLength({ min: 1 })
    .withMessage('API key must be a non-empty string'),
];

router.put(
  '/:agentId/question-suggestions',
  auth,
  orgAuth.hasRole('member'),
  questionSuggestionsValidation,
  validate,
  agentController.configureQuestionSuggestions
);

router.get(
  '/:agentId/question-suggestions',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getQuestionSuggestions
);

// ===== WEB SEARCH CONFIGURATION ROUTES =====

router.post(
  '/:agentId/web-search-config',
  auth,
  orgAuth.hasRole('member'),
  webSearchConfigValidation,
  validate,
  agentController.configureWebSearch
);

router.get(
  '/:agentId/web-search-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getWebSearchConfig
);

// ===== RAG SEARCH (KNOWLEDGE BASE) CONFIGURATION ROUTES =====

router.post(
  '/:agentId/rag-config',
  auth,
  orgAuth.hasRole('member'),
  body('knowledge_base_ids')
    .isArray()
    .withMessage('knowledge_base_ids must be an array (empty = project knowledge base)'),
  validate,
  agentController.configureRagSearch
);

router.get(
  '/:agentId/rag-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getRagSearchConfig
);

// ===== WEBPAGE SCRAPER CONFIGURATION ROUTES =====

router.post(
  '/:agentId/webpage-scraper-config',
  auth,
  orgAuth.hasRole('member'),
  webpageScraperConfigValidation,
  validate,
  agentController.configureWebpageScraper
);

router.get(
  '/:agentId/webpage-scraper-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getWebpageScraperConfig
);

// ===== GOOGLE CALENDAR CONFIGURATION ROUTES =====

const googleCalendarConfigValidation = [
  body('access_token')
    .notEmpty()
    .isString()
    .withMessage('Access token is required and must be a string'),
  body('refresh_token')
    .optional()
    .isString()
    .withMessage('Refresh token must be a string'),
  body('calendar_id')
    .optional()
    .isString()
    .withMessage('Calendar ID must be a string'),
  body('timezone')
    .optional()
    .isString()
    .withMessage('Timezone must be a string'),
  body('user_email')
    .optional()
    .isEmail()
    .withMessage('User email must be a valid email address'),
];

router.post(
  '/:agentId/google-calendar-config',
  auth,
  orgAuth.hasRole('member'),
  googleCalendarConfigValidation,
  validate,
  agentController.configureGoogleCalendar
);

router.get(
  '/:agentId/google-calendar-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getGoogleCalendarConfig
);

router.delete(
  '/:agentId/google-calendar-config',
  auth,
  orgAuth.hasRole('member'),
  agentController.deleteGoogleCalendarConfig
);

// ===== VOICE CONFIGURATION ROUTES =====

const voiceConfigValidation = [
  body('provider')
    .optional()
    .isIn(['openai', 'elevenlabs'])
    .withMessage('Provider must be openai or elevenlabs'),
  body('api_key')
    .optional()
    .isString()
    .isLength({ min: 1 })
    .withMessage('API key must be a non-empty string'),
  body('voice_id')
    .optional()
    .isString()
    .withMessage('voice_id must be a string'),
  body('model')
    .optional()
    .isString()
    .withMessage('model must be a string'),
];

router.post(
  '/:agentId/voice-config',
  auth,
  orgAuth.hasRole('member'),
  voiceConfigValidation,
  validate,
  agentController.configureVoice
);

router.get(
  '/:agentId/voice-config',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getVoiceConfig
);

// ===== TOOL MANAGEMENT ROUTES =====

const addToolValidation = [
  body('tool_name')
    .notEmpty()
    .isString()
    .withMessage('Tool name is required and must be a string'),
  body('parameters')
    .optional()
    .isObject()
    .withMessage('Parameters must be an object'),
  body('enabled')
    .optional()
    .isBoolean()
    .withMessage('Enabled must be a boolean'),
];

router.post(
  '/:agentId/tools',
  auth,
  orgAuth.hasRole('member'),
  addToolValidation,
  validate,
  agentController.addToolToAgent
);

router.delete(
  '/:agentId/tools/:toolName',
  auth,
  orgAuth.hasRole('member'),
  agentController.removeToolFromAgent
);

router.get(
  '/:agentId/tools',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getAgentTools
);

// ===== HOOKS CONFIGURATION ROUTES =====

const hooksValidation = [
  body('hooks')
    .isArray()
    .withMessage('hooks must be an array'),
  body('hooks.*.name')
    .notEmpty()
    .isString()
    .withMessage('Each hook must have a name'),
  body('hooks.*.type')
    .isIn(['llm', 'webhook', 'regenerate_title'])
    .withMessage('Hook type must be llm, webhook, or regenerate_title'),
  body('hooks.*.trigger')
    .isIn(['every_message', 'user_message_only', 'human_controlled_only', 'new_conversation', 'inactivity', 'email_draft_ready'])
    .withMessage('Invalid trigger'),
  body('hooks.*.enabled')
    .optional()
    .isBoolean()
    .withMessage('enabled must be a boolean'),
  body('hooks.*.prompt')
    .optional()
    .isString()
    .withMessage('prompt must be a string'),
  body('hooks.*.model')
    .optional()
    .isString()
    .withMessage('model must be a string'),
  body('hooks.*.webhook_url')
    .optional()
    .isString()
    .withMessage('webhook_url must be a string'),
  body('hooks.*.webhook_secret')
    .optional()
    .isString()
    .withMessage('webhook_secret must be a string'),
  body('hooks.*.context_messages')
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage('context_messages must be between 1 and 50'),
  body('hooks.*.inactivity_seconds')
    .optional()
    .isInt({ min: 10 })
    .withMessage('inactivity_seconds must be >= 10'),
  body('hooks.*.inactivity_condition')
    .optional()
    .isIn(['any', 'human_controlled_only', 'agent_controlled_only'])
    .withMessage('inactivity_condition must be any, human_controlled_only, or agent_controlled_only'),
];

router.post(
  '/:agentId/hooks',
  auth,
  orgAuth.hasRole('member'),
  hooksValidation,
  validate,
  agentController.configureHooks
);

router.get(
  '/:agentId/hooks',
  auth,
  orgAuth.hasRole('viewer'),
  agentController.getHooks
);

module.exports = router;
