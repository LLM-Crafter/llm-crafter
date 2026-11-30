'use strict';

/**
 * Tenant scoping for API-key routes.
 *
 * An API key belongs to one organization and may be limited to some projects.
 * Every external route that names `:orgId` / `:projectId` must check them
 * against the key, and every resource loaded by ID must be checked against the
 * org and project too — a bare `findById(req.params.x)` lets a key from org A
 * read or change org B's data just by knowing an ID.
 *
 * `requireTenant`          — `:orgId` is the key's org; `:projectId` is in that org and allowed
 *                            for the key. Sets `req.tenant = { organizationId, projectId }`.
 * `requireScopedConversation` — `:conversationId` belongs to an agent of `req.tenant`.
 * `scopedFilter(req)`      — `{ organization, project }` for model queries.
 *
 * Out-of-scope resources answer 404 (not 403) so IDs from other tenants can't be probed.
 */

const Project = require('../models/Project');
const Agent = require('../models/Agent');
const Conversation = require('../models/Conversation');

const idOf = value => (value && typeof value === 'object' ? String(value._id || value.id || '') : String(value || ''));

function notFound(res, code, error) {
  return res.status(404).json({ error, code });
}

/**
 * @param {Object} [opts]
 * @param {boolean} [opts.requireProject=true] - fail if the route has no :projectId
 */
const requireTenant = (opts = {}) => {
  const { requireProject = false } = opts;
  return async (req, res, next) => {
    try {
      if (!req.apiKey) {
        return res.status(401).json({ error: 'API key required', code: 'API_KEY_REQUIRED' });
      }
      const organizationId = idOf(req.apiKey.organization);
      const { orgId, projectId } = req.params;

      if (orgId && orgId !== organizationId) {
        return notFound(res, 'ORGANIZATION_NOT_FOUND', 'Organization not found');
      }

      if (projectId) {
        if (!req.apiKey.canAccessProject(projectId)) {
          return res.status(403).json({ error: 'Access denied to this project', code: 'PROJECT_ACCESS_DENIED' });
        }
        const project = await Project.findOne({ _id: projectId, organization: organizationId })
          .select('_id')
          .lean();
        if (!project) return notFound(res, 'PROJECT_NOT_FOUND', 'Project not found');
      } else if (requireProject) {
        return res.status(400).json({ error: 'projectId is required', code: 'PROJECT_REQUIRED' });
      }

      req.tenant = { organizationId, projectId: projectId || null };
      return next();
    } catch (error) {
      console.error('[TenantScope] error:', error.message);
      return res.status(500).json({ error: 'Failed to check access', code: 'SCOPE_CHECK_FAILED' });
    }
  };
};

/** Query filter that pins a model lookup to the caller's org (and project, if any). */
function scopedFilter(req, extra = {}) {
  const filter = { organization: req.tenant.organizationId, ...extra };
  if (req.tenant.projectId) filter.project = req.tenant.projectId;
  return filter;
}

/** Agent IDs of the caller's org/project (cached on the request). */
async function scopedAgentIds(req) {
  if (!req._scopedAgentIds) {
    const agents = await Agent.find(scopedFilter(req)).select('_id').lean();
    req._scopedAgentIds = agents.map(a => String(a._id));
  }
  return req._scopedAgentIds;
}

/** Whether an agent belongs to the caller's org/project. */
async function agentInScope(req, agentId) {
  if (!agentId) return false;
  return Boolean(await Agent.exists(scopedFilter(req, { _id: agentId })));
}

/**
 * `:conversationId` must belong to an agent of the caller's org/project.
 * Must run after `requireTenant`.
 */
const requireScopedConversation = (param = 'conversationId') => async (req, res, next) => {
  try {
    const conversationId = req.params[param];
    if (!conversationId) return next();
    const conversation = await Conversation.findById(conversationId).select('agent').lean();
    if (!conversation || !(await agentInScope(req, conversation.agent))) {
      return notFound(res, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    }
    return next();
  } catch (error) {
    console.error('[TenantScope] conversation check error:', error.message);
    return res.status(500).json({ error: 'Failed to check access', code: 'SCOPE_CHECK_FAILED' });
  }
};

/** `:agentId` must belong to the caller's org/project. Sets req.scopedAgentId. */
const requireScopedAgent = (param = 'agentId') => async (req, res, next) => {
  try {
    const agentId = req.params[param];
    if (!agentId) return next();
    if (!(await agentInScope(req, agentId))) {
      return notFound(res, 'AGENT_NOT_FOUND', 'Agent not found');
    }
    req.scopedAgentId = agentId;
    return next();
  } catch (error) {
    console.error('[TenantScope] agent check error:', error.message);
    return res.status(500).json({ error: 'Failed to check access', code: 'SCOPE_CHECK_FAILED' });
  }
};

module.exports = {
  requireTenant,
  requireScopedConversation,
  requireScopedAgent,
  scopedFilter,
  scopedAgentIds,
  agentInScope,
};
