const Agent = require('../models/Agent');
const ChannelConfig = require('../models/ChannelConfig');
const Conversation = require('../models/Conversation');
const AgentExecution = require('../models/AgentExecution');
const Project = require('../models/Project');
const ApiKey = require('../models/ApiKey');
const FileUpload = require('../models/FileUpload');
const Organization = require('../models/Organization');
const KnowledgeBase = require('../models/KnowledgeBase');
const agentService = require('../services/agentService');
const channelOrchestrator = require('../services/channelOrchestrator');
const toolService = require('../services/toolService');
const summarizationService = require('../services/summarizationService');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const encryptionUtil = require('../utils/encryption');
const attachmentProcessingService = require('../services/attachmentProcessingService');
const { PROVIDER_NAME: JEV_PROVIDER_NAME } = require('../services/jevService');
const { validateSkills } = require('../utils/agentSkills');

const JEV_FEATURE_FLAGS = ['critic_precheck', 'planner_gate', 'language_detection', 'procedure_matching', 'skill_selection', 'email_triage'];

/**
 * Validate `config.jev` from a create/update request body.
 * Returns { status, error } or null when valid.
 */
async function validateJevConfig(jev, projectId, mainApiKey) {
  if (!jev) return null;

  const anyFeatureEnabled =
    JEV_FEATURE_FLAGS.some(flag => jev[flag] === true) || jev.responder_routing?.enabled === true;
  if (anyFeatureEnabled && !jev.api_key) {
    return { status: 400, error: 'config.jev.api_key is required when enabling Jev features' };
  }

  if (jev.api_key) {
    const jevKey = await ApiKey.findOne({ _id: jev.api_key, project: projectId }).populate('provider');
    if (!jevKey) {
      return { status: 404, error: 'Jev API key not found in this project' };
    }
    if (jevKey.provider?.name !== JEV_PROVIDER_NAME) {
      return { status: 400, error: 'config.jev.api_key must be a TypeSafe API key' };
    }
    if (jev.model && !jevKey.provider.models.includes(jev.model)) {
      return { status: 400, error: 'Invalid Jev model for the TypeSafe provider' };
    }
  }

  if (
    jev.min_confidence !== undefined &&
    (typeof jev.min_confidence !== 'number' || jev.min_confidence < 0.5 || jev.min_confidence > 1)
  ) {
    return { status: 400, error: 'config.jev.min_confidence must be a number between 0.5 and 1' };
  }

  const routing = jev.responder_routing;
  if (routing?.enabled && !routing.fast_model) {
    return { status: 400, error: 'config.jev.responder_routing.fast_model is required when routing is enabled' };
  }
  for (const model of [routing?.fast_model, routing?.powerful_model]) {
    if (model && !mainApiKey.provider.models.includes(model)) {
      return { status: 400, error: `Invalid responder routing model "${model}" for the agent's provider` };
    }
  }

  return null;
}

const PROCEDURE_STEP_TYPES = ['collect', 'ask', 'request_document', 'answer', 'tool_action', 'escalate'];
const PROCEDURE_RESPONSE_POLICIES = ['collect_before_answer', 'answer_while_collecting'];

/**
 * Validate a `procedures` array from a create/update request body.
 * Assigns stable ids where missing (mutates entries in place).
 * Returns an error message string, or null when valid.
 */
function validateProcedures(procedures) {
  if (!Array.isArray(procedures)) return 'procedures must be an array';

  const seenIds = new Set();
  for (let i = 0; i < procedures.length; i++) {
    const p = procedures[i];
    if (!p.name) return `procedures[${i}]: name is required`;
    if (!p.id) p.id = uuidv4();
    if (seenIds.has(p.id)) return `procedures[${i}]: duplicate procedure id`;
    seenIds.add(p.id);

    if (p.response_policy && !PROCEDURE_RESPONSE_POLICIES.includes(p.response_policy)) {
      return `procedures[${i}]: response_policy must be one of ${PROCEDURE_RESPONSE_POLICIES.join(', ')}`;
    }
    if (!Array.isArray(p.steps) || p.steps.length === 0) {
      return `procedures[${i}]: steps must be a non-empty array`;
    }

    const seenStepIds = new Set();
    for (let j = 0; j < p.steps.length; j++) {
      const s = p.steps[j];
      if (!s.id) s.id = uuidv4();
      if (seenStepIds.has(s.id)) return `procedures[${i}].steps[${j}]: duplicate step id`;
      seenStepIds.add(s.id);
      if (!s.name) return `procedures[${i}].steps[${j}]: name is required`;
      if (!PROCEDURE_STEP_TYPES.includes(s.type)) {
        return `procedures[${i}].steps[${j}]: type must be one of ${PROCEDURE_STEP_TYPES.join(', ')}`;
      }
      if (['collect', 'ask'].includes(s.type) && !s.field_key) {
        return `procedures[${i}].steps[${j}]: field_key is required for '${s.type}' steps`;
      }
    }
  }
  return null;
}

/**
 * Validate rag_search `knowledge_base_ids` against the agent's org/project.
 * Returns an error message string, or null when valid. Empty array = project-wide KB.
 */
async function validateKnowledgeBaseIds(ids, orgId, projectId) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) {
    return 'knowledge_base_ids must be an array of knowledge base IDs';
  }
  const unique = [...new Set(ids)];
  if (unique.length === 0) return null;

  const count = await KnowledgeBase.countDocuments({
    _id: { $in: unique },
    organization_id: orgId,
    project_id: projectId,
  });
  return count === unique.length
    ? null
    : 'One or more knowledge bases were not found in this project';
}

/**
 * Store uploaded files (from multer memoryStorage) for a task agent execution.
 * If the org has S3 configured, uploads there and returns presigned URLs.
 * Otherwise writes to local temp storage and returns file:// paths.
 *
 * @param {Array} files - req.files from multer
 * @param {string} orgId
 * @returns {Promise<Array>} - [{ filename, url, mime_type, size }]
 */
async function storeInputFiles(files, orgId) {
  if (!files || files.length === 0) return [];

  const org = await Organization.findById(orgId).select('media_storage').lean();
  const ms = org?.media_storage;

  const results = [];

  for (const file of files) {
    try {
      if (ms?.enabled && ms?.credentials?.bucket) {
        const creds = ms.credentials;
        const accessKeyId = encryptionUtil.isEncrypted(creds.access_key_id)
          ? encryptionUtil.decrypt(creds.access_key_id) : creds.access_key_id;
        const secretAccessKey = encryptionUtil.isEncrypted(creds.secret_access_key)
          ? encryptionUtil.decrypt(creds.secret_access_key) : creds.secret_access_key;

        const clientConfig = { region: creds.region || 'us-east-1', credentials: { accessKeyId, secretAccessKey } };
        if (creds.endpoint) { clientConfig.endpoint = creds.endpoint; clientConfig.forcePathStyle = true; }

        const s3 = new S3Client(clientConfig);
        const keyParts = [ms.base_path, String(orgId), 'task-inputs', `${uuidv4()}_${file.originalname}`].filter(Boolean);
        const s3Key = keyParts.join('/');

        await s3.send(new PutObjectCommand({ Bucket: creds.bucket, Key: s3Key, Body: file.buffer, ContentType: file.mimetype }));
        const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: creds.bucket, Key: s3Key }), { expiresIn: 86400 });
        results.push({ filename: file.originalname, url, mime_type: file.mimetype, size: file.size });
      } else {
        // Local fallback — write to storage/task-inputs/
        const dir = path.join(process.cwd(), 'storage', 'task-inputs');
        fs.mkdirSync(dir, { recursive: true });
        const stored = `${uuidv4()}_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const filePath = path.join(dir, stored);
        fs.writeFileSync(filePath, file.buffer);
        results.push({ filename: file.originalname, url: filePath, mime_type: file.mimetype, size: file.size });
      }
    } catch (err) {
      console.warn(`[TaskAgent] Failed to store uploaded file "${file.originalname}":`, err.message);
    }
  }

  return results;
}

/**
 * Parse a value that may be a JSON string (from multipart form data) or already an object.
 */
function parseBodyField(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return value; }
  }
  return value;
}

/**
 * Resolve file IDs from an upload request into media objects for channel_info.
 * Only returns files that belong to the given agent and were successfully stored.
 * @param {Array<string>} fileIds - File IDs from the request body
 * @param {string} agentId - Agent ID (ownership check)
 * @returns {Promise<Array>} - Array of media objects ready for channel_info
 */
async function resolveFileAttachments(fileIds, agentId) {
  if (!fileIds || fileIds.length === 0) return [];

  const files = await FileUpload.find({
    _id: { $in: fileIds },
    agent: agentId,
    stored: true,
  });
  const agent = await Agent.findById(agentId).populate({
    path: 'api_key',
    populate: { path: 'provider' },
  });
  if (!agent) return [];
  await FileUpload.updateMany(
    { _id: { $in: files.map(file => file._id) } },
    { $set: { expires_at: null } }
  );
  return attachmentProcessingService.interpretStoredFiles(
    agent,
    files.map(file => ({ file_id: file._id }))
  );
}

const createAgent = async (req, res) => {
  try {
    // Verify project exists and belongs to the organization
    const project = await Project.findOne({
      _id: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!project) {
      return res
        .status(404)
        .json({ error: 'Project not found in this organization' });
    }

    // Verify API key exists and belongs to the project
    const apiKey = await ApiKey.findOne({
      _id: req.body.api_key,
      project: req.params.projectId,
    }).populate('provider');

    if (!apiKey) {
      return res
        .status(404)
        .json({ error: 'API key not found in this project' });
    }

    if (apiKey.provider.name === JEV_PROVIDER_NAME) {
      return res.status(400).json({
        error: 'TypeSafe keys can only be used for Jev (config.jev.api_key), not as the agent LLM key',
      });
    }

    // Verify the model belongs to the provider
    if (!apiKey.provider.models.includes(req.body.llm_settings.model)) {
      return res
        .status(400)
        .json({ error: 'Invalid model for selected provider' });
    }

    const jevError = await validateJevConfig(req.body.config?.jev, req.params.projectId, apiKey);
    if (jevError) {
      return res.status(jevError.status).json({ error: jevError.error });
    }
    const documentModel = req.body.config?.attachment_processing?.document_model;
    if (documentModel && !apiKey.provider.models.includes(documentModel)) {
      return res.status(400).json({
        error: 'Invalid attachment document model for selected provider',
      });
    }
    const imageModel = req.body.config?.attachment_processing?.image_model;
    if (imageModel && !apiKey.provider.models.includes(imageModel)) {
      return res.status(400).json({
        error: 'Invalid attachment image model for selected provider',
      });
    }

    // Get available tools
    const availableTools = await toolService.getAvailableTools();
    const requestedTools = req.body.tools || [];

    // Validate requested tools exist
    const toolNames = availableTools.map(tool => tool.name);
    const invalidTools = requestedTools.filter(
      toolName => !toolNames.includes(toolName)
    );

    if (invalidTools.length > 0) {
      return res.status(400).json({
        error: `Invalid tools: ${invalidTools.join(', ')}`,
      });
    }

    // Build tools array with full tool information
    const agentTools = requestedTools.map(toolName => {
      const tool = availableTools.find(t => t.name === toolName);
      return {
        name: tool.name,
        description: tool.description,
        parameters: {}, // Initialize with empty object for configuration
        enabled: true,
      };
    });

    // Validate question suggestions if provided
    let questionSuggestions = {};
    if (req.body.question_suggestions) {
      const { enabled, count, api_key, model, custom_prompt } =
        req.body.question_suggestions;

      // If enabled, validate required fields
      if (enabled) {
        if (!api_key || !model) {
          return res.status(400).json({
            error:
              'API key and model are required when enabling question suggestions',
          });
        }

        // Validate suggestion API key exists and belongs to the project
        const suggestionApiKey = await ApiKey.findOne({
          _id: api_key,
          project: req.params.projectId,
        }).populate('provider');

        if (!suggestionApiKey) {
          return res
            .status(404)
            .json({ error: 'Suggestion API key not found in this project' });
        }

        // Verify the model belongs to the provider
        if (!suggestionApiKey.provider.models.includes(model)) {
          return res
            .status(400)
            .json({ error: 'Invalid suggestion model for selected provider' });
        }

        // Validate count if provided
        if (count && (count < 1 || count > 5)) {
          return res.status(400).json({
            error: 'Question count must be between 1 and 5',
          });
        }

        questionSuggestions = {
          enabled: true,
          count: count || 3,
          api_key,
          model,
          custom_prompt: custom_prompt || null,
        };
      } else {
        questionSuggestions = {
          enabled: false,
          count: count || 3,
          api_key: api_key || null,
          model: model || null,
          custom_prompt: custom_prompt || null,
        };
      }
    }

    // Build GDPR config
    let gdprConfig = {};
    if (req.body.gdpr) {
      if (req.body.gdpr.encrypt_messages !== undefined) {
        gdprConfig.encrypt_messages = !!req.body.gdpr.encrypt_messages;
      }
      if (req.body.gdpr.retention_days !== undefined) {
        if (req.body.gdpr.retention_days === null) {
          gdprConfig.retention_days = null;
        } else {
          const days = parseInt(req.body.gdpr.retention_days, 10);
          if (isNaN(days) || days < 1) {
            return res.status(400).json({ error: 'gdpr.retention_days must be a positive integer' });
          }
          gdprConfig.retention_days = days;
        }
      }
    }

    // Validate message transformers if provided
    let messageTransformers;
    if (req.body.message_transformers) {
      const transformers = req.body.message_transformers;
      if (!Array.isArray(transformers)) {
        return res.status(400).json({ error: 'message_transformers must be an array' });
      }
      for (let i = 0; i < transformers.length; i++) {
        const t = transformers[i];
        if (!t.name || !t.pattern || !t.webhook_url) {
          return res.status(400).json({
            error: `message_transformers[${i}]: name, pattern, and webhook_url are required`,
          });
        }
        try {
          new RegExp(t.pattern);
        } catch (regexErr) {
          return res.status(400).json({
            error: `message_transformers[${i}]: invalid regex pattern — ${regexErr.message}`,
          });
        }
        try {
          const parsed = new URL(t.webhook_url);
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error('must be http or https');
          }
        } catch (urlErr) {
          return res.status(400).json({
            error: `message_transformers[${i}]: invalid webhook_url — ${urlErr.message}`,
          });
        }
      }
      messageTransformers = transformers;
    }

    // Validate procedures if provided
    let procedures;
    if (req.body.procedures) {
      const procedureError = validateProcedures(req.body.procedures);
      if (procedureError) {
        return res.status(400).json({ error: procedureError });
      }
      procedures = req.body.procedures;
    }

    // Validate skills if provided
    if (req.body.skills !== undefined) {
      const skillError = validateSkills(req.body.skills);
      if (skillError) {
        return res.status(400).json({ error: skillError });
      }
    }

    let optOutSettings;
    try {
      optOutSettings = {};
      require('../services/optOutService').applySettings(optOutSettings, req.body.opt_out);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const agent = new Agent({
      name: req.body.name,
      description: req.body.description,
      type: req.body.type || 'chatbot',
      organization: req.params.orgId,
      project: req.params.projectId,
      system_prompt: req.body.system_prompt,
      api_key: req.body.api_key,
      llm_settings: req.body.llm_settings,
      tools: agentTools,
      config: req.body.config || {},
      question_suggestions: questionSuggestions,
      gdpr: gdprConfig,
      ...(optOutSettings.opt_out ? { opt_out: optOutSettings.opt_out } : {}),
      message_transformers: messageTransformers || [],
      procedures: procedures || [],
      skills: req.body.skills || [],
    });

    await agent.save();

    res.status(201).json(agent);
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(400)
        .json({ error: 'Agent name already exists in this project' });
    }
    console.error('Create agent error:', error);
    res.status(500).json({ error: 'Failed to create agent' });
  }
};

const getAgents = async (req, res) => {
  try {
    const agents = await Agent.find({
      project: req.params.projectId,
      organization: req.params.orgId,
    })
      .populate('api_key', 'name provider')
      .populate({
        path: 'api_key',
        populate: {
          path: 'provider',
          select: 'name',
        },
      });

    res.json(agents);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch agents' });
  }
};

const getAgent = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    })
      .populate('api_key')
      .populate({
        path: 'api_key',
        populate: {
          path: 'provider',
        },
      });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    res.json(agent);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch agent' });
  }
};

const updateAgent = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Validate models against the selected (or existing) provider.
    if (
      req.body.api_key ||
      req.body.llm_settings?.model ||
      req.body.config?.attachment_processing?.document_model ||
      req.body.config?.attachment_processing?.image_model ||
      req.body.config?.jev
    ) {
      const apiKey = await ApiKey.findOne({
        _id: req.body.api_key || agent.api_key,
        project: req.params.projectId,
      }).populate('provider');

      if (!apiKey) {
        return res
          .status(404)
          .json({ error: 'API key not found in this project' });
      }

      if (req.body.api_key && apiKey.provider.name === JEV_PROVIDER_NAME) {
        return res.status(400).json({
          error: 'TypeSafe keys can only be used for Jev (config.jev.api_key), not as the agent LLM key',
        });
      }

      const jevError = await validateJevConfig(req.body.config?.jev, req.params.projectId, apiKey);
      if (jevError) {
        return res.status(jevError.status).json({ error: jevError.error });
      }

      // Verify the model belongs to the provider
      if (
        req.body.llm_settings?.model &&
        !apiKey.provider.models.includes(req.body.llm_settings.model)
      ) {
        return res
          .status(400)
          .json({ error: 'Invalid model for selected provider' });
      }

      const documentModel = req.body.config?.attachment_processing?.document_model;
      if (documentModel && !apiKey.provider.models.includes(documentModel)) {
        return res.status(400).json({
          error: 'Invalid attachment document model for selected provider',
        });
      }

      const imageModel = req.body.config?.attachment_processing?.image_model;
      if (imageModel && !apiKey.provider.models.includes(imageModel)) {
        return res.status(400).json({
          error: 'Invalid attachment image model for selected provider',
        });
      }

      if (req.body.api_key) {
        agent.api_key = apiKey._id;
      }
    }

    // Update tools if provided
    if (req.body.tools) {
      const availableTools = await toolService.getAvailableTools();
      const toolNames = availableTools.map(tool => tool.name);
      const invalidTools = req.body.tools.filter(
        toolName => !toolNames.includes(toolName)
      );

      if (invalidTools.length > 0) {
        return res.status(400).json({
          error: `Invalid tools: ${invalidTools.join(', ')}`,
        });
      }

      const agentTools = req.body.tools.map(toolName => {
        const tool = availableTools.find(t => t.name === toolName);

        // Check if this tool already exists in the agent and preserve its parameters
        const existingTool = agent.tools.find(
          existingTool => existingTool.name === toolName
        );

        return {
          name: tool.name,
          description: tool.description,
          // Preserve existing parameters if tool was already configured, otherwise use empty object
          parameters: existingTool ? existingTool.parameters : {},
          enabled: existingTool ? existingTool.enabled : true,
        };
      });

      agent.tools = agentTools;
    }

    // Update other fields
    if (req.body.name !== undefined) {
      agent.name = req.body.name;
    }
    if (req.body.description !== undefined) {
      agent.description = req.body.description;
    }
    if (req.body.system_prompt !== undefined) {
      agent.system_prompt = req.body.system_prompt;
    }
    if (req.body.llm_settings) {
      const { parameters, ...llmSettings } = req.body.llm_settings;
      for (const [key, value] of Object.entries(llmSettings)) {
        agent.set(`llm_settings.${key}`, value);
      }
      // Merge per-field so a partial update (e.g. only reasoning_effort) keeps the rest.
      for (const [key, value] of Object.entries(parameters || {})) {
        agent.set(`llm_settings.parameters.${key}`, value);
      }
    }
    if (req.body.config) {
      agent.config = { ...agent.config, ...req.body.config };
    }
    if (req.body.is_active !== undefined) {
      agent.is_active = req.body.is_active;
    }

    // Update question suggestions if provided
    if (req.body.question_suggestions !== undefined) {
      const { enabled, count, api_key, model, custom_prompt } =
        req.body.question_suggestions;

      // If enabling, validate required fields
      if (enabled) {
        if (!api_key || !model) {
          return res.status(400).json({
            error:
              'API key and model are required when enabling question suggestions',
          });
        }

        // Validate suggestion API key exists and belongs to the project
        const suggestionApiKey = await ApiKey.findOne({
          _id: api_key,
          project: req.params.projectId,
        }).populate('provider');

        if (!suggestionApiKey) {
          return res
            .status(404)
            .json({ error: 'Suggestion API key not found in this project' });
        }

        // Verify the model belongs to the provider
        if (!suggestionApiKey.provider.models.includes(model)) {
          return res
            .status(400)
            .json({ error: 'Invalid suggestion model for selected provider' });
        }
      }

      // Validate count if provided
      if (count !== undefined && (count < 1 || count > 5)) {
        return res.status(400).json({
          error: 'Question count must be between 1 and 5',
        });
      }

      // Update question suggestions configuration
      agent.question_suggestions = {
        enabled:
          enabled !== undefined ? enabled : agent.question_suggestions.enabled,
        count: count !== undefined ? count : agent.question_suggestions.count,
        api_key:
          api_key !== undefined ? api_key : agent.question_suggestions.api_key,
        model: model !== undefined ? model : agent.question_suggestions.model,
        custom_prompt:
          custom_prompt !== undefined
            ? custom_prompt
            : agent.question_suggestions.custom_prompt,
      };
    }

    // Update GDPR config if provided
    if (req.body.gdpr !== undefined) {
      const gdprUpdate = req.body.gdpr || {};
      if (gdprUpdate.encrypt_messages !== undefined) {
        agent.gdpr.encrypt_messages = !!gdprUpdate.encrypt_messages;
      }
      if (gdprUpdate.retention_days !== undefined) {
        if (gdprUpdate.retention_days === null) {
          agent.gdpr.retention_days = null;
        } else {
          const days = parseInt(gdprUpdate.retention_days, 10);
          if (isNaN(days) || days < 1) {
            return res.status(400).json({ error: 'gdpr.retention_days must be a positive integer or null' });
          }
          agent.gdpr.retention_days = days;
        }
      }
    }

    // Opt-out keywords (off by default for non-flow agents; see services/optOutService.js)
    if (req.body.opt_out !== undefined) {
      try {
        require('../services/optOutService').applySettings(agent, req.body.opt_out);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }

    // Update message transformers if provided
    if (req.body.message_transformers !== undefined) {
      const transformers = req.body.message_transformers;
      if (!Array.isArray(transformers)) {
        return res.status(400).json({ error: 'message_transformers must be an array' });
      }
      for (let i = 0; i < transformers.length; i++) {
        const t = transformers[i];
        if (!t.name || !t.pattern || !t.webhook_url) {
          return res.status(400).json({
            error: `message_transformers[${i}]: name, pattern, and webhook_url are required`,
          });
        }
        // Validate the regex pattern
        try {
          new RegExp(t.pattern);
        } catch (regexErr) {
          return res.status(400).json({
            error: `message_transformers[${i}]: invalid regex pattern — ${regexErr.message}`,
          });
        }
        // Validate webhook URL
        try {
          const parsed = new URL(t.webhook_url);
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error('must be http or https');
          }
        } catch (urlErr) {
          return res.status(400).json({
            error: `message_transformers[${i}]: invalid webhook_url — ${urlErr.message}`,
          });
        }
      }
      agent.message_transformers = transformers;
    }

    // Update procedures if provided
    if (req.body.procedures !== undefined) {
      const procedureError = validateProcedures(req.body.procedures);
      if (procedureError) {
        return res.status(400).json({ error: procedureError });
      }
      agent.procedures = req.body.procedures;
    }

    // Update skills if provided
    if (req.body.skills !== undefined) {
      const skillError = validateSkills(req.body.skills);
      if (skillError) {
        return res.status(400).json({ error: skillError });
      }
      agent.skills = req.body.skills;
    }

    // Increment version on update
    agent.version += 1;

    await agent.save();

    // Fetch updated agent with populated fields
    const updatedAgent = await Agent.findById(agent._id)
      .populate('api_key')
      .populate({
        path: 'api_key',
        populate: {
          path: 'provider',
        },
      });

    res.json(updatedAgent);
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(400)
        .json({ error: 'Agent name already exists in this project' });
    }
    console.log('Update agent error:', error);
    res.status(500).json({ error: 'Failed to update agent' });
  }
};

const deleteAgent = async (req, res) => {
  try {
    const agent = await Agent.findOneAndDelete({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Free the agent's channel accounts — a leftover config would keep shared
    // webhooks (WhatsApp/Instagram/Messenger) routing to the deleted agent.
    await ChannelConfig.deleteOne({ agent: agent._id });
    channelOrchestrator.clearAgentCache(agent._id);

    res.json({ message: 'Agent deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete agent' });
  }
};

const toggleAgentStatus = async (req, res) => {
  try {
    const { is_active } = req.body;

    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    agent.is_active = is_active;
    await agent.save();

    res.json({
      success: true,
      message: `Agent ${is_active ? 'enabled' : 'disabled'} successfully`,
      agent: {
        id: agent._id,
        name: agent.name,
        is_active: agent.is_active,
      },
    });
  } catch (error) {
    console.error('Toggle agent status error:', error);
    res.status(500).json({ error: 'Failed to update agent status' });
  }
};

// ===== AGENT EXECUTION ENDPOINTS =====

const executeChatbotAgent = async (req, res) => {
  try {
    const { message, conversation_id, user_identifier, context } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }

    if (!user_identifier) {
      return res.status(400).json({ error: 'User identifier is required' });
    }

    const result = await agentService.executeChatbotAgent(
      req.params.agentId,
      conversation_id,
      message,
      user_identifier,
      context
    );

    res.json(result);
  } catch (error) {
    console.error('Chatbot execution error:', error);
    res
      .status(500)
      .json({ error: error.message || 'Failed to execute chatbot agent' });
  }
};

const executeTaskAgent = async (req, res) => {
  try {
    const input = parseBodyField(req.body.input);
    const user_identifier = req.body.user_identifier;
    const context = parseBodyField(req.body.context) || {};

    if (!input) {
      return res.status(400).json({ error: 'Input is required' });
    }

    // Store any uploaded files and pass them as input_files in context
    const inputFiles = await storeInputFiles(req.files, req.params.orgId);
    const dynamicContext = inputFiles.length > 0
      ? { ...context, input_files: inputFiles }
      : context;

    const result = await agentService.executeTaskAgent(
      req.params.agentId,
      input,
      user_identifier,
      dynamicContext
    );

    res.json(result);
  } catch (error) {
    console.error('Task execution error:', error);
    res
      .status(500)
      .json({ error: error.message || 'Failed to execute task agent' });
  }
};

const executeTaskAgentStream = async (req, res) => {
  try {
    const input = parseBodyField(req.body.input);
    const user_identifier = req.body.user_identifier;
    const context = parseBodyField(req.body.context) || {};

    if (!input) {
      return res.status(400).json({ error: 'Input is required' });
    }

    const inputFiles = await storeInputFiles(req.files, req.params.orgId);
    const dynamicContext = inputFiles.length > 0
      ? { ...context, input_files: inputFiles }
      : context;

    // Set up Server-Sent Events headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization'
    );

    // Send connection established event
    res.write(
      'data: {"type": "connected", "message": "Stream established"}\n\n'
    );

    let isResponseComplete = false;

    // Stream callback function
    const streamCallback = chunk => {
      if (!isResponseComplete) {
        const data = JSON.stringify({
          type: 'response_chunk',
          content: chunk,
        });
        res.write(`data: ${data}\n\n`);
      }
    };

    try {
      // Execute task agent with streaming
      const result = await agentService.executeTaskAgentStream(
        req.params.agentId,
        input,
        user_identifier,
        dynamicContext,
        streamCallback
      );

      isResponseComplete = true;

      // Send completion event with metadata
      const completionData = JSON.stringify({
        type: 'complete',
        execution_id: result.execution_id,
        token_usage: result.token_usage,
        tools_used: result.tools_used,
        status: result.status,
      });
      res.write(`data: ${completionData}\n\n`);

      res.end();
    } catch (error) {
      console.error('Task streaming error:', error);
      isResponseComplete = true;

      const errorData = JSON.stringify({
        type: 'error',
        error: error.message || 'Failed to execute task agent',
      });
      res.write(`data: ${errorData}\n\n`);
      res.end();
    }
  } catch (error) {
    console.error('Task streaming setup error:', error);
    res
      .status(500)
      .json({ error: error.message || 'Failed to setup task agent streaming' });
  }
};

const executeChatbotAgentStream = async (req, res) => {
  try {
    const { message, conversation_id, user_identifier, context } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }

    if (!user_identifier) {
      return res.status(400).json({ error: 'User identifier is required' });
    }

    // Set up Server-Sent Events headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization'
    );

    // Send connection established event
    res.write(
      'data: {"type": "connected", "message": "Stream established"}\n\n'
    );

    let isResponseComplete = false;

    // Stream callback function
    const streamCallback = chunk => {
      if (!isResponseComplete) {
        const data = JSON.stringify({
          type: 'response_chunk',
          content: chunk,
        });
        res.write(`data: ${data}\n\n`);
      }
    };

    // Progress events (graph-mode agents only), e.g. { stage: 'searching_knowledge_base' }
    const statusCallback = status => {
      if (!isResponseComplete) {
        res.write(`data: ${JSON.stringify({ type: 'status', ...status })}\n\n`);
      }
    };

    try {
      // Execute agent with streaming
      const result = await agentService.executeChatbotAgentStream(
        req.params.agentId,
        conversation_id,
        message,
        user_identifier,
        context,
        streamCallback,
        null,
        statusCallback
      );

      isResponseComplete = true;

      // Send completion event with handoff info if present
      const completionData = JSON.stringify({
        type: 'complete',
        conversation_id: result.conversation_id,
        token_usage: result.token_usage,
        handoff_requested: result.handoff_requested || false,
        handoff_info: result.handoff_info || null,
        suggestions: result.suggestions || null,
      });
      res.write(`data: ${completionData}\n\n`);
    } catch (error) {
      console.error('Streaming chatbot execution error:', error);
      const errorData = JSON.stringify({
        type: 'error',
        error: error.message || 'Failed to execute chatbot agent',
      });
      res.write(`data: ${errorData}\n\n`);
    }

    res.end();
  } catch (error) {
    console.error('Streaming setup error:', error);
    res
      .status(500)
      .json({ error: error.message || 'Failed to setup streaming' });
  }
};

// ===== CONVERSATION MANAGEMENT =====

const getConversations = async (req, res) => {
  try {
    const { page = 1, limit = 10, user_identifier, status } = req.query;
    const skip = (page - 1) * limit;

    const filter = { agent: req.params.agentId };
    if (user_identifier) {
      filter.user_identifier = user_identifier;
    }
    if (status) {
      filter.status = status;
    }

    const [conversations, total] = await Promise.all([
      Conversation.find(filter)
        .sort({ 'metadata.last_activity': -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .select(
          '_id user_identifier title status channel channel_metadata metadata created_at updated_at dynamic_context dynamic_context_updated_at'
        ),

      Conversation.countDocuments(filter),
    ]);

    res.json({
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      conversations,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
};

const getConversation = async (req, res) => {
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.conversationId,
      agent: req.params.agentId,
    });

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    res.json(conversation);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch conversation' });
  }
};

// ===== EXECUTION HISTORY =====

const getAgentExecutions = async (req, res) => {
  try {
    const { page = 1, limit = 10, status, type } = req.query;
    const skip = (page - 1) * limit;

    const filter = { agent: req.params.agentId };
    if (status) {
      filter.status = status;
    }
    if (type) {
      filter.type = type;
    }

    const [executions, total] = await Promise.all([
      AgentExecution.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .select('_id type status usage execution_time_ms createdAt metadata'),

      AgentExecution.countDocuments(filter),
    ]);

    res.json({
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      executions,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch agent executions' });
  }
};

const getAgentExecution = async (req, res) => {
  try {
    const execution = await AgentExecution.findOne({
      _id: req.params.executionId,
      agent: req.params.agentId,
    });

    if (!execution) {
      return res.status(404).json({ error: 'Execution not found' });
    }

    res.json(execution);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch execution' });
  }
};

// ===== API ENDPOINTS CONFIGURATION =====

const configureApiEndpoints = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has api_caller tool
    const hasApiCallerTool = agent.tools.some(
      tool => tool.name === 'api_caller'
    );
    if (!hasApiCallerTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have api_caller tool configured' });
    }

    const { endpoints, authentication, summarization } = req.body;

    // Validate endpoints configuration
    if (endpoints) {
      for (const [endpointName, config] of Object.entries(endpoints)) {
        if (!config.base_url || !config.path) {
          return res.status(400).json({
            error: `Endpoint '${endpointName}' must have base_url and path`,
          });
        }

        // Validate methods array
        if (config.methods && !Array.isArray(config.methods)) {
          return res.status(400).json({
            error: `Endpoint '${endpointName}' methods must be an array`,
          });
        }
      }
    }

    // Validate authentication configuration
    if (authentication && authentication.type) {
      const validAuthTypes = ['bearer_token', 'api_key', 'cookie'];
      if (!validAuthTypes.includes(authentication.type)) {
        return res.status(400).json({
          error: `Invalid authentication type. Must be one of: ${validAuthTypes.join(', ')}`,
        });
      }
    }

    // Validate summarization configuration
    if (summarization) {
      if (
        typeof summarization.enabled !== 'undefined' &&
        typeof summarization.enabled !== 'boolean'
      ) {
        return res.status(400).json({
          error: "Summarization 'enabled' field must be a boolean",
        });
      }

      if (
        summarization.max_tokens &&
        (typeof summarization.max_tokens !== 'number' ||
          summarization.max_tokens < 10 ||
          summarization.max_tokens > 72000)
      ) {
        return res.status(400).json({
          error:
            "Summarization 'max_tokens' must be a number between 10 and 72000",
        });
      }

      if (
        summarization.min_size &&
        (typeof summarization.min_size !== 'number' ||
          summarization.min_size < 100)
      ) {
        return res.status(400).json({
          error: "Summarization 'min_size' must be a number >= 100",
        });
      }

      if (summarization.model && typeof summarization.model !== 'string') {
        return res.status(400).json({
          error: "Summarization 'model' must be a string",
        });
      }

      if (
        summarization.endpoint_rules &&
        typeof summarization.endpoint_rules !== 'object'
      ) {
        return res.status(400).json({
          error: "Summarization 'endpoint_rules' must be an object",
        });
      }

      // Validate endpoint-specific rules
      if (summarization.endpoint_rules) {
        for (const [endpointName, rules] of Object.entries(
          summarization.endpoint_rules
        )) {
          if (
            rules.max_tokens &&
            (typeof rules.max_tokens !== 'number' ||
              rules.max_tokens < 10 ||
              rules.max_tokens > 1000)
          ) {
            return res.status(400).json({
              error: `Endpoint rule '${endpointName}' max_tokens must be a number between 10 and 1000`,
            });
          }
          if (rules.focus && typeof rules.focus !== 'string') {
            return res.status(400).json({
              error: `Endpoint rule '${endpointName}' focus must be a string`,
            });
          }
        }
      }
    }

    await agent.configureApiEndpoints(
      endpoints || {},
      authentication || {},
      summarization || {}
    );

    const responseData = {
      message: 'API configuration updated successfully',
      endpoints: endpoints || {},
      authentication: authentication ? { type: authentication.type } : {},
    };

    // Include summarization in response if provided
    if (summarization) {
      responseData.summarization = summarization;
    }

    res.json(responseData);
  } catch (error) {
    console.error('Configure API endpoints error:', error);
    res.status(500).json({ error: 'Failed to configure API endpoints' });
  }
};

const getApiEndpoints = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const apiConfig = agent.getApiEndpoints();
    if (!apiConfig) {
      return res
        .status(404)
        .json({ error: 'Agent does not have api_caller tool configured' });
    }

    // Sanitize authentication details at endpoint level (don't expose tokens/keys)
    const sanitizedEndpoints = {};
    if (apiConfig.endpoints) {
      for (const [name, endpoint] of Object.entries(apiConfig.endpoints)) {
        sanitizedEndpoints[name] = {
          ...endpoint,
          authentication: endpoint.authentication
            ? {
                type: endpoint.authentication.type,
                ...(endpoint.authentication.type === 'api_key' && {
                  key_name: endpoint.authentication.key_name,
                  location: endpoint.authentication.location,
                }),
                configured: true,
              }
            : null,
        };
      }
    }

    // Keep global authentication for backward compatibility (deprecated)
    const sanitizedAuth = apiConfig.authentication
      ? {
          type: apiConfig.authentication.type,
          configured: !!(
            apiConfig.authentication.token ||
            apiConfig.authentication.api_key ||
            apiConfig.authentication.cookie
          ),
          deprecated: true, // Mark as deprecated
        }
      : {};

    res.json({
      endpoints: sanitizedEndpoints,
      authentication: sanitizedAuth,
      summarization: apiConfig.summarization || {},
    });
  } catch (error) {
    console.error('Get API endpoints error:', error);
    res.status(500).json({ error: 'Failed to get API endpoints' });
  }
};

// ===== INDIVIDUAL API ENDPOINT MANAGEMENT =====

const addApiEndpoint = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has api_caller tool
    const apiCallerTool = agent.tools.find(tool => tool.name === 'api_caller');
    if (!apiCallerTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have api_caller tool configured' });
    }

    const { endpoint_name } = req.params;
    const { base_url, path, methods, description, authentication } = req.body;

    // Validate required fields
    if (!base_url || !path) {
      return res.status(400).json({
        error: 'base_url and path are required',
      });
    }

    // Validate methods array
    if (methods && !Array.isArray(methods)) {
      return res.status(400).json({
        error: 'methods must be an array',
      });
    }

    // Validate authentication if provided
    if (authentication) {
      const validAuthTypes = ['bearer_token', 'api_key', 'cookie'];
      if (
        !authentication.type ||
        !validAuthTypes.includes(authentication.type)
      ) {
        return res.status(400).json({
          error: `Invalid authentication type. Must be one of: ${validAuthTypes.join(', ')}`,
        });
      }

      // Validate required auth fields based on type
      if (authentication.type === 'bearer_token' && !authentication.token) {
        return res.status(400).json({
          error: 'Bearer token is required for bearer_token authentication',
        });
      }
      if (authentication.type === 'api_key') {
        if (!authentication.key_name || !authentication.key_value) {
          return res.status(400).json({
            error:
              'key_name and key_value are required for api_key authentication',
          });
        }
        if (
          !authentication.location ||
          !['header', 'query'].includes(authentication.location)
        ) {
          return res.status(400).json({
            error:
              'location must be either "header" or "query" for api_key authentication',
          });
        }
      }
      if (authentication.type === 'cookie' && !authentication.cookie) {
        return res.status(400).json({
          error: 'Cookie value is required for cookie authentication',
        });
      }
    }

    // Initialize endpoints object if it doesn't exist
    if (!apiCallerTool.parameters) {
      apiCallerTool.parameters = {};
    }
    if (!apiCallerTool.parameters.endpoints) {
      apiCallerTool.parameters.endpoints = {};
    }

    // Check if endpoint already exists
    if (apiCallerTool.parameters.endpoints[endpoint_name]) {
      return res.status(400).json({
        error: `Endpoint '${endpoint_name}' already exists. Use PUT to update it.`,
      });
    }

    // Add new endpoint
    apiCallerTool.parameters.endpoints[endpoint_name] = {
      base_url,
      path,
      methods: methods || ['GET'],
      description: description || '',
      authentication: authentication || null,
    };

    // Mark the nested object as modified for Mongoose
    agent.markModified('tools');
    await agent.save();

    res.status(201).json({
      message: 'API endpoint added successfully',
      endpoint_name,
      endpoint: apiCallerTool.parameters.endpoints[endpoint_name],
    });
  } catch (error) {
    console.error('Add API endpoint error:', error);
    res.status(500).json({ error: 'Failed to add API endpoint' });
  }
};

const updateApiEndpoint = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has api_caller tool
    const apiCallerTool = agent.tools.find(tool => tool.name === 'api_caller');
    if (!apiCallerTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have api_caller tool configured' });
    }

    const { endpoint_name } = req.params;
    const { base_url, path, methods, description, authentication } = req.body;

    // Check if endpoint exists
    if (!apiCallerTool.parameters?.endpoints?.[endpoint_name]) {
      return res.status(404).json({
        error: `Endpoint '${endpoint_name}' not found`,
      });
    }

    // Validate methods array if provided
    if (methods && !Array.isArray(methods)) {
      return res.status(400).json({
        error: 'methods must be an array',
      });
    }

    // Validate authentication if provided
    if (authentication) {
      const validAuthTypes = ['bearer_token', 'api_key', 'cookie'];
      if (
        !authentication.type ||
        !validAuthTypes.includes(authentication.type)
      ) {
        return res.status(400).json({
          error: `Invalid authentication type. Must be one of: ${validAuthTypes.join(', ')}`,
        });
      }

      // Validate required auth fields based on type
      if (authentication.type === 'bearer_token' && !authentication.token) {
        return res.status(400).json({
          error: 'Bearer token is required for bearer_token authentication',
        });
      }
      if (authentication.type === 'api_key') {
        if (!authentication.key_name || !authentication.key_value) {
          return res.status(400).json({
            error:
              'key_name and key_value are required for api_key authentication',
          });
        }
        if (
          !authentication.location ||
          !['header', 'query'].includes(authentication.location)
        ) {
          return res.status(400).json({
            error:
              'location must be either "header" or "query" for api_key authentication',
          });
        }
      }
      if (authentication.type === 'cookie' && !authentication.cookie) {
        return res.status(400).json({
          error: 'Cookie value is required for cookie authentication',
        });
      }
    }

    // Update endpoint with provided fields
    const currentEndpoint = apiCallerTool.parameters.endpoints[endpoint_name];
    apiCallerTool.parameters.endpoints[endpoint_name] = {
      base_url: base_url !== undefined ? base_url : currentEndpoint.base_url,
      path: path !== undefined ? path : currentEndpoint.path,
      methods: methods !== undefined ? methods : currentEndpoint.methods,
      description:
        description !== undefined ? description : currentEndpoint.description,
      authentication:
        authentication !== undefined
          ? authentication
          : currentEndpoint.authentication,
    };

    // Mark the nested object as modified for Mongoose
    agent.markModified('tools');
    await agent.save();

    res.json({
      message: 'API endpoint updated successfully',
      endpoint_name,
      endpoint: apiCallerTool.parameters.endpoints[endpoint_name],
    });
  } catch (error) {
    console.error('Update API endpoint error:', error);
    res.status(500).json({ error: 'Failed to update API endpoint' });
  }
};

const deleteApiEndpoint = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has api_caller tool
    const apiCallerTool = agent.tools.find(tool => tool.name === 'api_caller');
    if (!apiCallerTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have api_caller tool configured' });
    }

    const { endpoint_name } = req.params;

    // Check if endpoint exists
    if (!apiCallerTool.parameters?.endpoints?.[endpoint_name]) {
      return res.status(404).json({
        error: `Endpoint '${endpoint_name}' not found`,
      });
    }

    // Delete endpoint
    delete apiCallerTool.parameters.endpoints[endpoint_name];

    // Mark the nested object as modified for Mongoose
    agent.markModified('tools');
    await agent.save();

    res.json({
      message: 'API endpoint deleted successfully',
      endpoint_name,
    });
  } catch (error) {
    console.error('Delete API endpoint error:', error);
    res.status(500).json({ error: 'Failed to delete API endpoint' });
  }
};

const getApiEndpoint = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has api_caller tool
    const apiCallerTool = agent.tools.find(tool => tool.name === 'api_caller');
    if (!apiCallerTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have api_caller tool configured' });
    }

    const { endpoint_name } = req.params;

    // Check if endpoint exists
    const endpoint = apiCallerTool.parameters?.endpoints?.[endpoint_name];
    if (!endpoint) {
      return res.status(404).json({
        error: `Endpoint '${endpoint_name}' not found`,
      });
    }

    // Sanitize authentication details (don't expose tokens/keys)
    const sanitizedEndpoint = {
      ...endpoint,
      authentication: endpoint.authentication
        ? {
            type: endpoint.authentication.type,
            ...(endpoint.authentication.type === 'api_key' && {
              key_name: endpoint.authentication.key_name,
              location: endpoint.authentication.location,
            }),
            configured: true,
          }
        : null,
    };

    res.json({
      endpoint_name,
      endpoint: sanitizedEndpoint,
    });
  } catch (error) {
    console.error('Get API endpoint error:', error);
    res.status(500).json({ error: 'Failed to get API endpoint' });
  }
};

// ===== FAQ CONFIGURATION =====

const configureFAQs = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has FAQ tool
    const hasFAQTool = agent.tools.some(tool => tool.name === 'faq');
    if (!hasFAQTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have faq tool configured' });
    }

    const { faqs } = req.body;

    // Validate FAQs configuration
    if (faqs && !Array.isArray(faqs)) {
      return res.status(400).json({
        error: 'FAQs must be an array',
      });
    }

    if (faqs) {
      for (let i = 0; i < faqs.length; i++) {
        const faq = faqs[i];
        if (!faq.question || !faq.answer) {
          return res.status(400).json({
            error: `FAQ at index ${i} must have both question and answer`,
          });
        }
        if (
          typeof faq.question !== 'string' ||
          typeof faq.answer !== 'string'
        ) {
          return res.status(400).json({
            error: `FAQ at index ${i} question and answer must be strings`,
          });
        }
        if (faq.category && typeof faq.category !== 'string') {
          return res.status(400).json({
            error: `FAQ at index ${i} category must be a string`,
          });
        }
      }
    }

    await agent.configureFAQs(faqs || []);

    res.json({
      message: 'FAQ configuration updated successfully',
      faqs: faqs || [],
      count: (faqs || []).length,
    });
  } catch (error) {
    console.error('Configure FAQs error:', error);
    res.status(500).json({ error: 'Failed to configure FAQs' });
  }
};

const getFAQs = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const faqConfig = agent.getFAQs();
    if (!faqConfig) {
      return res
        .status(404)
        .json({ error: 'Agent does not have faq tool configured' });
    }

    res.json({
      faqs: faqConfig.faqs,
      enable_partial_matching: faqConfig.enable_partial_matching,
      default_threshold: faqConfig.default_threshold,
      count: faqConfig.faqs.length,
    });
  } catch (error) {
    console.error('Get FAQs error:', error);
    res.status(500).json({ error: 'Failed to get FAQs' });
  }
};

// ===== CONVERSATION SUMMARIZATION =====

const summarizeConversation = async (req, res) => {
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.conversationId,
      agent: req.params.agentId,
    });

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const agent = await Agent.findById(req.params.agentId).populate('api_key');
    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if summarization is needed
    if (!summarizationService.shouldSummarize(conversation)) {
      return res.json({
        message: 'Conversation does not need summarization',
        summary_status: {
          has_summary: !!conversation.conversation_summary,
          messages_count: conversation.messages.length,
          last_summary_index: conversation.metadata.last_summary_index,
          requires_summarization: conversation.metadata.requires_summarization,
        },
      });
    }

    // Force summarization
    await agentService.handleConversationSummarization(conversation, agent);

    // Reload conversation to get updated summary
    const updatedConversation = await Conversation.findById(conversation._id);

    res.json({
      message: 'Conversation summarized successfully',
      summary: updatedConversation.conversation_summary,
      summary_status: {
        has_summary: true,
        messages_count: updatedConversation.messages.length,
        last_summary_index: updatedConversation.metadata.last_summary_index,
        summary_version: updatedConversation.metadata.summary_version,
        requires_summarization: false,
      },
    });
  } catch (error) {
    console.error('Manual summarization error:', error);
    res.status(500).json({ error: 'Failed to summarize conversation' });
  }
};

const getConversationSummary = async (req, res) => {
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.conversationId,
      agent: req.params.agentId,
    }).select(
      'conversation_summary metadata.last_summary_index metadata.summary_version metadata.requires_summarization messages'
    );

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const messagesSinceLastSummary =
      conversation.messages.length -
      (conversation.metadata.last_summary_index + 1);
    const estimatedTokenSavings = conversation.conversation_summary
      ? summarizationService.estimateTokenSavings(
          conversation.messages.slice(
            0,
            conversation.metadata.last_summary_index + 1
          )
        )
      : 0;

    res.json({
      summary: conversation.conversation_summary,
      summary_status: {
        has_summary: !!conversation.conversation_summary,
        messages_count: conversation.messages.length,
        messages_since_last_summary: messagesSinceLastSummary,
        last_summary_index: conversation.metadata.last_summary_index,
        summary_version: conversation.metadata.summary_version || 0,
        requires_summarization: conversation.metadata.requires_summarization,
        estimated_token_savings: estimatedTokenSavings,
      },
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch conversation summary' });
  }
};

// ===== QUESTION SUGGESTIONS CONFIGURATION =====

const configureQuestionSuggestions = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const { enabled, count, api_key, model, custom_prompt } = req.body;

    // Validate configuration
    if (enabled && (!api_key || !model)) {
      return res.status(400).json({
        error:
          'API key and model are required when enabling question suggestions',
      });
    }

    if (count && (count < 1 || count > 5)) {
      return res.status(400).json({
        error: 'Question count must be between 1 and 5',
      });
    }

    // Validate API key exists and belongs to the project
    if (api_key) {
      const apiKeyObj = await ApiKey.findOne({
        _id: api_key,
        project: req.params.projectId,
      }).populate('provider');

      if (!apiKeyObj) {
        return res
          .status(404)
          .json({ error: 'API key not found in this project' });
      }

      // Verify the model belongs to the provider
      if (model && !apiKeyObj.provider.models.includes(model)) {
        return res
          .status(400)
          .json({ error: 'Invalid model for selected provider' });
      }
    }

    const config = {};
    if (enabled !== undefined) {
      config.enabled = enabled;
    }
    if (count !== undefined) {
      config.count = count;
    }
    if (api_key !== undefined) {
      config.api_key = api_key;
    }
    if (model !== undefined) {
      config.model = model;
    }
    if (custom_prompt !== undefined) {
      config.custom_prompt = custom_prompt;
    }

    await agent.configureQuestionSuggestions(config);

    res.json({
      message: 'Question suggestions configuration updated successfully',
      configuration: agent.getQuestionSuggestions(),
    });
  } catch (error) {
    console.error('Configure question suggestions error:', error);
    res.status(500).json({ error: 'Failed to configure question suggestions' });
  }
};

const getQuestionSuggestions = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const config = agent.getQuestionSuggestions();

    // Don't expose the API key ID in the response for security
    const sanitizedConfig = {
      enabled: config.enabled,
      count: config.count,
      model: config.model,
      custom_prompt: config.custom_prompt,
      api_key_configured: !!config.api_key,
    };

    res.json(sanitizedConfig);
  } catch (error) {
    console.error('Get question suggestions error:', error);
    res
      .status(500)
      .json({ error: 'Failed to get question suggestions configuration' });
  }
};

// ===== EXTERNAL API EXECUTION METHODS =====

/**
 * Execute chatbot agent using session token (for external API access)
 */
const executeChatbotAgentWithSession = async (req, res) => {
  try {
    const { message, conversationId, userIdentifier, dynamicContext, files } =
      req.body;

    // req.session is populated by sessionAuth middleware
    // req.agent is the agent this session is authorized for
    // req.remainingInteractions shows how many interactions are left

    // Resolve uploaded file attachments (if any)
    const resolvedContext = { ...(dynamicContext || {}) };
    const mediaAttachments = await resolveFileAttachments(files, req.agent._id);
    if (mediaAttachments.length > 0) {
      resolvedContext.attachments = mediaAttachments.map(m => ({
        type: m.type, mime_type: m.mime_type, filename: m.filename, stored: m.stored,
      }));
      resolvedContext.channel_info_for_message = {
        channel: 'website',
        media: mediaAttachments,
      };
    }

    const result = await agentService.executeChatbotAgent(
      req.agent._id,
      conversationId,
      message,
      userIdentifier || `session_${req.sessionID}`,
      resolvedContext
    );

    let parsedResult = { ...result };
    delete parsedResult.thinking_process; // Remove internal thinking process details
    delete parsedResult.tools_used; // Remove tool call details
    delete parsedResult.token_usage; // Remove token usage details
    delete parsedResult.suggestion_usage; // Remove question suggestion usage details

    // Add session information to the response
    res.json({
      ...parsedResult,
      session_info: {
        session_id: req.sessionID,
        remaining_interactions: req.remainingInteractions,
        expires_at: req.session.expires_at,
      },
    });
  } catch (error) {
    console.error('Session-based chatbot execution error:', error);
    res.status(500).json({
      error: error.message || 'Failed to execute chatbot agent',
      code: 'EXECUTION_FAILED',
    });
  }
};

/**
 * Execute task agent using session token (for external API access)
 */
const executeTaskAgentWithSession = async (req, res) => {
  try {
    const { input, context } = req.body;

    // req.session is populated by sessionAuth middleware
    // req.agent is the agent this session is authorized for

    const result = await agentService.executeTaskAgent(
      req.agent._id,
      input,
      `session_${req.sessionID}`,
      context
    );

    // Add session information to the response
    res.json({
      ...result,
      session_info: {
        session_id: req.sessionToken._id,
        remaining_interactions: req.remainingInteractions,
        expires_at: req.sessionToken.expires_at,
      },
    });
  } catch (error) {
    console.error('Session-based task execution error:', error);
    res.status(500).json({
      error: error.message || 'Failed to execute task agent',
      code: 'EXECUTION_FAILED',
    });
  }
};

/**
 * Execute chatbot agent using session token with streaming (for external API access)
 */
const executeChatbotAgentWithSessionStream = async (req, res) => {
  try {
    const { message, conversationId, userIdentifier, dynamicContext, files } =
      req.body;

    // Resolve uploaded file attachments (if any)
    const resolvedContext = { ...(dynamicContext || {}) };
    const mediaAttachments = await resolveFileAttachments(files, req.agent._id);
    if (mediaAttachments.length > 0) {
      resolvedContext.attachments = mediaAttachments.map(m => ({
        type: m.type, mime_type: m.mime_type, filename: m.filename, stored: m.stored,
      }));
      resolvedContext.channel_info_for_message = {
        channel: 'website',
        media: mediaAttachments,
      };
    }

    // Set up Server-Sent Events headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization'
    );

    // Send connection established event
    res.write(
      'data: {"type": "connected", "message": "Stream established"}\n\n'
    );

    let isResponseComplete = false;

    // Stream callback function
    const streamCallback = chunk => {
      if (!isResponseComplete) {
        const data = JSON.stringify({
          type: 'response_chunk',
          content: chunk,
        });
        res.write(`data: ${data}\n\n`);
      }
    };

    // Progress events (graph-mode agents only), e.g. { stage: 'searching_knowledge_base' }
    const statusCallback = status => {
      if (!isResponseComplete) {
        res.write(`data: ${JSON.stringify({ type: 'status', ...status })}\n\n`);
      }
    };

    try {
      // Execute agent with streaming
      const result = await agentService.executeChatbotAgentStream(
        req.agent._id,
        conversationId,
        message,
        userIdentifier || `session_${req.sessionID}`,
        resolvedContext,
        streamCallback,
        null,
        statusCallback
      );

      isResponseComplete = true;

      // Send completion event with session info (excluding sensitive details)
      const completionData = JSON.stringify({
        type: 'complete',
        conversation_id: result.conversation_id,
        message_id: result.message_id || null,
        suggestions: result.suggestions,
        handoff_requested: result.handoff_requested || false,
        handoff_info: result.handoff_info || null,
        session_info: {
          session_id: req.sessionID,
          remaining_interactions: req.remainingInteractions,
          expires_at: req.session.expires_at,
        },
      });
      res.write(`data: ${completionData}\n\n`);

      res.end();
    } catch (error) {
      console.error('Session-based chatbot streaming error:', error);
      isResponseComplete = true;

      const errorData = JSON.stringify({
        type: 'error',
        error: error.message || 'Failed to execute chatbot agent',
        code: 'EXECUTION_FAILED',
      });
      res.write(`data: ${errorData}\n\n`);
      res.end();
    }
  } catch (error) {
    console.error('Session-based chatbot streaming setup error:', error);
    res.status(500).json({
      error: error.message || 'Failed to setup chatbot agent streaming',
      code: 'STREAMING_SETUP_FAILED',
    });
  }
};

/**
 * Execute task agent using session token with streaming (for external API access)
 */
const executeTaskAgentWithSessionStream = async (req, res) => {
  try {
    const { input, context } = req.body;

    // Set up Server-Sent Events headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization'
    );

    // Send connection established event
    res.write(
      'data: {"type": "connected", "message": "Stream established"}\n\n'
    );

    let isResponseComplete = false;

    // Stream callback function
    const streamCallback = chunk => {
      if (!isResponseComplete) {
        const data = JSON.stringify({
          type: 'response_chunk',
          content: chunk,
        });
        res.write(`data: ${data}\n\n`);
      }
    };

    try {
      // Execute task agent with streaming
      const result = await agentService.executeTaskAgentStream(
        req.agent._id,
        input,
        `session_${req.sessionID}`,
        context,
        streamCallback
      );

      isResponseComplete = true;

      // Send completion event with session info
      const completionData = JSON.stringify({
        type: 'complete',
        execution_id: result.execution_id,
        status: result.status,
        session_info: {
          session_id: req.sessionToken._id,
          remaining_interactions: req.remainingInteractions,
          expires_at: req.sessionToken.expires_at,
        },
      });
      res.write(`data: ${completionData}\n\n`);

      res.end();
    } catch (error) {
      console.error('Session-based task streaming error:', error);
      isResponseComplete = true;

      const errorData = JSON.stringify({
        type: 'error',
        error: error.message || 'Failed to execute task agent',
        code: 'EXECUTION_FAILED',
      });
      res.write(`data: ${errorData}\n\n`);
      res.end();
    }
  } catch (error) {
    console.error('Session-based task streaming setup error:', error);
    res.status(500).json({
      error: error.message || 'Failed to setup task agent streaming',
      code: 'STREAMING_SETUP_FAILED',
    });
  }
};

/**
 * Execute chatbot agent using API key (for simple external access)
 * This bypasses the session system but requires agents:chat scope
 */
const executeChatbotAgentWithApiKey = async (req, res) => {
  try {
    const { message, conversationId, userIdentifier, dynamicContext, files } =
      req.body;

    // req.apiKey is populated by apiKeyAuth middleware
    // Validate that the API key can access this agent's project
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Resolve uploaded file attachments (if any)
    const resolvedContext = { ...(dynamicContext || {}) };
    const mediaAttachments = await resolveFileAttachments(files, req.params.agentId);
    if (mediaAttachments.length > 0) {
      resolvedContext.attachments = mediaAttachments.map(m => ({
        type: m.type, mime_type: m.mime_type, filename: m.filename, stored: m.stored,
      }));
      resolvedContext.channel_info_for_message = {
        channel: 'website',
        media: mediaAttachments,
      };
    }

    const result = await agentService.executeChatbotAgent(
      req.params.agentId,
      conversationId,
      message,
      userIdentifier || `apikey_${req.apiKey._id}`,
      resolvedContext
    );

    // Add API key usage information to the response
    res.json({
      ...result,
      api_key_info: {
        api_key_id: req.apiKey._id,
        daily_limit_remaining: req.apiKey.restrictions.max_executions_per_day
          ? Math.max(
              0,
              req.apiKey.restrictions.max_executions_per_day -
                req.apiKey.usage.executions_today
            )
          : null,
      },
    });
  } catch (error) {
    console.error('API key-based chatbot execution error:', error);
    res.status(500).json({
      error: error.message || 'Failed to execute chatbot agent',
      code: 'EXECUTION_FAILED',
    });
  }
};

/**
 * Get agent information for API key access (read-only)
 */
const getAgentForApiKey = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    })
      .select(
        'name description type system_prompt tools config version is_active'
      )
      .populate('api_key', 'name provider')
      .populate({
        path: 'api_key',
        populate: {
          path: 'provider',
          select: 'name',
        },
      });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Don't expose sensitive configuration details for external access
    const sanitizedAgent = {
      id: agent._id,
      name: agent.name,
      description: agent.description,
      type: agent.type,
      version: agent.version,
      is_active: agent.is_active,
      tools: agent.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        enabled: tool.enabled,
      })),
      // Don't expose system_prompt or detailed config
      api_key: agent.api_key
        ? {
            name: agent.api_key.name,
            provider: agent.api_key.provider?.name,
          }
        : null,
    };

    res.json({
      success: true,
      data: sanitizedAgent,
    });
  } catch (error) {
    console.error('Get agent for API key error:', error);
    res.status(500).json({ error: 'Failed to fetch agent' });
  }
};

/**
 * List agents accessible via API key
 */
const getAgentsForApiKey = async (req, res) => {
  try {
    const agents = await Agent.find({
      project: req.params.projectId,
      organization: req.params.orgId,
      is_active: true,
    })
      .select('name description type version is_active')
      .sort({ name: 1 });

    const sanitizedAgents = agents.map(agent => ({
      id: agent._id,
      name: agent.name,
      description: agent.description,
      type: agent.type,
      version: agent.version,
      is_active: agent.is_active,
    }));

    res.json({
      success: true,
      data: sanitizedAgents,
    });
  } catch (error) {
    console.error('Get agents for API key error:', error);
    res.status(500).json({ error: 'Failed to fetch agents' });
  }
};

// ===== WEB SEARCH CONFIGURATION =====

const configureWebSearch = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has web_search tool
    const hasWebSearchTool = agent.tools.some(
      tool => tool.name === 'web_search'
    );
    if (!hasWebSearchTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have web_search tool configured' });
    }

    const { provider, api_key, default_max_results } = req.body;

    // Prepare config object
    const config = {};
    if (provider) config.provider = provider;
    if (default_max_results) config.default_max_results = default_max_results;

    // If API key is provided, encrypt it and store directly in tool config
    if (api_key) {
      const encryptionUtil = require('../utils/encryption');
      config.encrypted_api_key = encryptionUtil.encrypt(api_key);
    }

    await agent.configureWebSearch(config);

    res.json({
      message: 'Web search configuration updated successfully',
      provider: provider || 'brave',
      has_api_key: !!api_key,
      default_max_results: default_max_results || 5,
    });
  } catch (error) {
    console.error('Configure web search error:', error);
    res.status(500).json({ error: 'Failed to configure web search' });
  }
};

const getWebSearchConfig = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const webSearchConfig = agent.getWebSearchConfig();
    if (!webSearchConfig) {
      return res
        .status(404)
        .json({ error: 'Agent does not have web_search tool configured' });
    }

    res.json({
      success: true,
      data: webSearchConfig,
    });
  } catch (error) {
    console.error('Get web search config error:', error);
    res.status(500).json({ error: 'Failed to get web search configuration' });
  }
};

// ===== RAG SEARCH (KNOWLEDGE BASE) CONFIGURATION =====

const configureRagSearch = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const ragTool = agent.tools.find(tool => tool.name === 'rag_search');
    if (!ragTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have rag_search tool configured' });
    }

    const { knowledge_base_ids = [] } = req.body;
    const kbError = await validateKnowledgeBaseIds(
      knowledge_base_ids,
      req.params.orgId,
      req.params.projectId
    );
    if (kbError) {
      return res.status(400).json({ error: kbError });
    }

    const ids = [...new Set(knowledge_base_ids)];
    ragTool.parameters = { ...(ragTool.parameters || {}), knowledge_base_ids: ids };
    agent.markModified('tools');
    await agent.save();

    res.json({
      message: 'RAG search configuration updated successfully',
      knowledge_base_ids: ids,
      scope: ids.length > 0 ? 'isolated' : 'project',
    });
  } catch (error) {
    console.error('Configure RAG search error:', error);
    res.status(500).json({ error: 'Failed to configure RAG search' });
  }
};

const getRagSearchConfig = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const ragTool = agent.tools.find(tool => tool.name === 'rag_search');
    if (!ragTool) {
      return res
        .status(404)
        .json({ error: 'Agent does not have rag_search tool configured' });
    }

    const ids = ragTool.parameters?.knowledge_base_ids || [];
    res.json({
      success: true,
      data: {
        knowledge_base_ids: ids,
        scope: ids.length > 0 ? 'isolated' : 'project',
      },
    });
  } catch (error) {
    console.error('Get RAG search config error:', error);
    res.status(500).json({ error: 'Failed to get RAG search configuration' });
  }
};

// ===== WEBPAGE SCRAPER CONFIGURATION =====

const configureWebpageScraper = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has webpage_scraper tool
    const hasWebpageScraperTool = agent.tools.some(
      tool => tool.name === 'webpage_scraper'
    );
    if (!hasWebpageScraperTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have webpage_scraper tool configured' });
    }

    const { provider, api_key } = req.body;

    // Prepare config object
    const config = {};
    if (provider) config.provider = provider;

    // If API key is provided, encrypt it and store directly in tool config
    if (api_key) {
      const encryptionUtil = require('../utils/encryption');
      config.encrypted_api_key = encryptionUtil.encrypt(api_key);
    }

    await agent.configureWebpageScraper(config);

    res.json({
      message: 'Webpage scraper configuration updated successfully',
      provider: provider || 'local',
      has_api_key: !!api_key,
    });
  } catch (error) {
    console.error('Configure webpage scraper error:', error);
    res.status(500).json({ error: 'Failed to configure webpage scraper' });
  }
};

const getWebpageScraperConfig = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const webpageScraperConfig = agent.getWebpageScraperConfig();
    if (!webpageScraperConfig) {
      return res
        .status(404)
        .json({ error: 'Agent does not have webpage_scraper tool configured' });
    }

    res.json({
      success: true,
      data: webpageScraperConfig,
    });
  } catch (error) {
    console.error('Get webpage scraper config error:', error);
    res
      .status(500)
      .json({ error: 'Failed to get webpage scraper configuration' });
  }
};

// ===== GOOGLE CALENDAR CONFIGURATION =====

const configureGoogleCalendar = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if agent has google_calendar tool
    const hasGoogleCalendarTool = agent.tools.some(
      tool => tool.name === 'google_calendar'
    );
    if (!hasGoogleCalendarTool) {
      return res
        .status(400)
        .json({ error: 'Agent does not have google_calendar tool configured' });
    }

    const { access_token, refresh_token, calendar_id, timezone, user_email } =
      req.body;

    // Validate required fields
    if (!access_token) {
      return res.status(400).json({
        error: 'Access token is required for Google Calendar configuration',
      });
    }

    // Prepare config object
    const config = {};
    if (calendar_id) config.calendar_id = calendar_id;
    if (timezone) config.timezone = timezone;
    if (user_email) config.user_email = user_email;
    config.configured_at = new Date().toISOString();

    // Encrypt and store tokens
    const encryptionUtil = require('../utils/encryption');
    config.encrypted_access_token = encryptionUtil.encrypt(access_token);

    if (refresh_token) {
      config.encrypted_refresh_token = encryptionUtil.encrypt(refresh_token);
    }

    await agent.configureGoogleCalendar(config);

    res.json({
      message: 'Google Calendar configuration updated successfully',
      calendar_id: calendar_id || 'primary',
      timezone: timezone || 'UTC',
      has_access_token: true,
      has_refresh_token: !!refresh_token,
      user_email: user_email || null,
      configured_at: config.configured_at,
    });
  } catch (error) {
    console.error('Configure Google Calendar error:', error);
    res.status(500).json({ error: 'Failed to configure Google Calendar' });
  }
};

const getGoogleCalendarConfig = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const googleCalendarConfig = agent.getGoogleCalendarConfig();
    if (!googleCalendarConfig) {
      return res
        .status(404)
        .json({ error: 'Agent does not have google_calendar tool configured' });
    }

    res.json({
      success: true,
      data: googleCalendarConfig,
    });
  } catch (error) {
    console.error('Get Google Calendar config error:', error);
    res
      .status(500)
      .json({ error: 'Failed to get Google Calendar configuration' });
  }
};

const deleteGoogleCalendarConfig = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Remove Google Calendar configuration
    const googleCalendarTool = agent.tools.find(
      tool => tool.name === 'google_calendar'
    );
    if (googleCalendarTool) {
      googleCalendarTool.parameters = {};
      await agent.save();
    }

    res.json({
      message: 'Google Calendar configuration removed successfully',
    });
  } catch (error) {
    console.error('Delete Google Calendar config error:', error);
    res
      .status(500)
      .json({ error: 'Failed to delete Google Calendar configuration' });
  }
};

// ===== VOICE CONFIGURATION =====

const configureVoice = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const { provider, api_key, voice_id, model } = req.body;

    const config = {};
    if (provider) config.provider = provider;
    if (voice_id) config.voice_id = voice_id;
    if (model) config.model = model;

    if (api_key) {
      const encryptionUtil = require('../utils/encryption');
      if (provider === 'elevenlabs' || (!provider && api_key)) {
        config.elevenlabs_api_key = encryptionUtil.encrypt(api_key);
      }
    }

    await agent.configureVoice(config);

    res.json({
      message: 'Voice configuration updated successfully',
      provider: provider || 'openai',
      voice_id: voice_id || null,
      model: model || null,
      has_api_key: !!api_key,
    });
  } catch (error) {
    console.error('Configure voice error:', error);
    res.status(500).json({ error: error.message || 'Failed to configure voice' });
  }
};

const getVoiceConfig = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const voiceConfig = agent.getVoiceConfig();
    if (!voiceConfig) {
      return res.status(404).json({
        error: 'No voice tools configured on this agent',
        message: 'Add the add_slide or generate_slide_audio tool first.',
      });
    }

    res.json({ success: true, data: voiceConfig });
  } catch (error) {
    console.error('Get voice config error:', error);
    res.status(500).json({ error: 'Failed to get voice configuration' });
  }
};

// ===== TOOL MANAGEMENT =====

const addToolToAgent = async (req, res) => {
  try {
    const { tool_name, parameters, enabled } = req.body;

    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if tool exists in available tools
    const availableTools = await toolService.getAvailableTools();
    const toolExists = availableTools.find(tool => tool.name === tool_name);

    if (!toolExists) {
      return res.status(404).json({
        error: 'Tool not found',
        message: `Tool '${tool_name}' is not available. Check available tools list.`,
      });
    }

    // Check if tool is already added to agent
    const existingTool = agent.tools.find(tool => tool.name === tool_name);
    if (existingTool) {
      return res.status(400).json({
        error: 'Tool already exists',
        message: `Tool '${tool_name}' is already added to this agent. Use PUT /:agentId to update tool configuration.`,
      });
    }

    if (
      tool_name === 'rag_search' &&
      parameters?.knowledge_base_ids !== undefined
    ) {
      const kbError = await validateKnowledgeBaseIds(
        parameters.knowledge_base_ids,
        req.params.orgId,
        req.params.projectId
      );
      if (kbError) {
        return res.status(400).json({ error: kbError });
      }
    }

    // Add tool to agent
    agent.tools.push({
      name: tool_name,
      description: toolExists.description,
      parameters: parameters || {},
      enabled: enabled !== undefined ? enabled : true,
    });

    await agent.save();

    res.status(201).json({
      message: 'Tool added successfully',
      tool: {
        name: tool_name,
        description: toolExists.description,
        parameters: parameters || {},
        enabled: enabled !== undefined ? enabled : true,
      },
    });
  } catch (error) {
    console.error('Add tool to agent error:', error);
    res.status(500).json({ error: 'Failed to add tool to agent' });
  }
};

const removeToolFromAgent = async (req, res) => {
  try {
    const { toolName } = req.params;

    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Check if tool exists on agent
    const toolIndex = agent.tools.findIndex(tool => tool.name === toolName);
    if (toolIndex === -1) {
      return res.status(404).json({
        error: 'Tool not found',
        message: `Tool '${toolName}' is not configured for this agent.`,
      });
    }

    // Remove tool from agent
    agent.tools.splice(toolIndex, 1);
    await agent.save();

    res.json({
      message: 'Tool removed successfully',
      tool_name: toolName,
    });
  } catch (error) {
    console.error('Remove tool from agent error:', error);
    res.status(500).json({ error: 'Failed to remove tool from agent' });
  }
};

const getAgentTools = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    res.json({
      tools: agent.tools,
      count: agent.tools.length,
    });
  } catch (error) {
    console.error('Get agent tools error:', error);
    res.status(500).json({ error: 'Failed to get agent tools' });
  }
};

const deleteAllConversations = async (req, res) => {
  try {
    const { agentId } = req.params;

    const agent = await Agent.findById(agentId);
    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const result = await Conversation.deleteMany({ agent: agentId });

    res.json({
      message: 'All conversations deleted successfully',
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    console.error('Delete all conversations error:', error);
    res.status(500).json({ error: 'Failed to delete conversations' });
  }
};

const deleteConversation = async (req, res) => {
  try {
    const { agentId, conversationId } = req.params;

    const conversation = await Conversation.findOneAndDelete({
      _id: conversationId,
      agent: agentId,
    });

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    res.json({
      message: 'Conversation deleted successfully',
      conversationId: conversation._id,
    });
  } catch (error) {
    console.error('Delete conversation error:', error);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
};

// ===== HOOKS CONFIGURATION =====

const configureHooks = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const hooks = req.body.hooks;

    if (!Array.isArray(hooks)) {
      return res.status(400).json({ error: 'hooks must be an array' });
    }

    const validTriggers = [
      'every_message',
      'user_message_only',
      'human_controlled_only',
      'new_conversation',
      'inactivity',
      'email_draft_ready',
    ];
    const validTypes = ['llm', 'webhook', 'regenerate_title'];

    for (const hook of hooks) {
      if (!hook.name || typeof hook.name !== 'string') {
        return res.status(400).json({ error: 'Each hook must have a name' });
      }
      if (!validTypes.includes(hook.type)) {
        return res
          .status(400)
          .json({ error: `Invalid hook type "${hook.type}". Must be one of: ${validTypes.join(', ')}` });
      }
      if (!validTriggers.includes(hook.trigger)) {
        return res
          .status(400)
          .json({ error: `Invalid trigger "${hook.trigger}". Must be one of: ${validTriggers.join(', ')}` });
      }
      if (hook.type === 'llm' && !hook.prompt) {
        return res
          .status(400)
          .json({ error: `LLM hook "${hook.name}" requires a prompt` });
      }
      if (hook.type === 'webhook' && !hook.webhook_url) {
        return res
          .status(400)
          .json({ error: `Webhook hook "${hook.name}" requires a webhook_url` });
      }
      if (hook.trigger === 'inactivity') {
        if (hook.inactivity_seconds !== undefined) {
          const secs = Number(hook.inactivity_seconds);
          if (isNaN(secs) || secs < 10) {
            return res
              .status(400)
              .json({ error: `Hook "${hook.name}": inactivity_seconds must be >= 10` });
          }
        }
        if (hook.inactivity_condition !== undefined) {
          const validConditions = ['any', 'human_controlled_only', 'agent_controlled_only'];
          if (!validConditions.includes(hook.inactivity_condition)) {
            return res
              .status(400)
              .json({ error: `Hook "${hook.name}": inactivity_condition must be one of: ${validConditions.join(', ')}` });
          }
        }
      }
    }

    agent.hooks = hooks;
    agent.version += 1;
    await agent.save();

    const updatedAgent = await Agent.findById(agent._id);
    res.json({ hooks: updatedAgent.hooks });
  } catch (error) {
    console.error('Configure hooks error:', error);
    res.status(500).json({ error: 'Failed to configure hooks' });
  }
};

const getHooks = async (req, res) => {
  try {
    const agent = await Agent.findOne({
      _id: req.params.agentId,
      project: req.params.projectId,
      organization: req.params.orgId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    res.json({ hooks: agent.hooks || [] });
  } catch (error) {
    console.error('Get hooks error:', error);
    res.status(500).json({ error: 'Failed to get hooks' });
  }
};

module.exports = {
  createAgent,
  getAgents,
  getAgent,
  updateAgent,
  deleteAgent,
  toggleAgentStatus,
  executeChatbotAgent,
  executeChatbotAgentStream,
  executeTaskAgent,
  executeTaskAgentStream,
  getConversations,
  getConversation,
  getAgentExecutions,
  getAgentExecution,
  configureApiEndpoints,
  getApiEndpoints,
  addApiEndpoint,
  updateApiEndpoint,
  deleteApiEndpoint,
  getApiEndpoint,
  configureFAQs,
  getFAQs,
  summarizeConversation,
  getConversationSummary,
  configureQuestionSuggestions,
  getQuestionSuggestions,
  // New external API methods
  executeChatbotAgentWithSession,
  executeChatbotAgentWithSessionStream,
  executeTaskAgentWithSession,
  executeTaskAgentWithSessionStream,
  executeChatbotAgentWithApiKey,
  getAgentForApiKey,
  getAgentsForApiKey,
  configureWebSearch,
  getWebSearchConfig,
  configureRagSearch,
  getRagSearchConfig,
  configureWebpageScraper,
  getWebpageScraperConfig,
  configureGoogleCalendar,
  getGoogleCalendarConfig,
  deleteGoogleCalendarConfig,
  configureVoice,
  getVoiceConfig,
  addToolToAgent,
  removeToolFromAgent,
  getAgentTools,
  deleteAllConversations,
  deleteConversation,
  configureHooks,
  getHooks,
};
