'use strict';

/**
 * External campaign API (API key auth). Mounted at /api/v1/external.
 * Reference: docs/external-campaign-api.md
 *
 * Every route under /organizations/:orgId/projects/:projectId checks that the
 * org is the API key's, the project belongs to it and the key may use it
 * (requireTenant); every resource is then loaded within that scope.
 */

const express = require('express');
const router = express.Router();
const { apiKeyAuth } = require('../middleware/apiKeyAuth');
const { requireTenant } = require('../middleware/tenantScope');
const { createRateLimiter, publicLimiter } = require('../middleware/rateLimiting');

const agents = require('../controllers/campaign/agentsController');
const flows = require('../controllers/campaign/flowsController');
const connectors = require('../controllers/campaign/connectorsController');
const participants = require('../controllers/campaign/participantsController');
const templates = require('../controllers/campaign/templatesController');
const outbound = require('../controllers/campaign/outboundController');
const misc = require('../controllers/campaign/mediaEventsStatsController');

const campaignLimiter = createRateLimiter({
  windowMs: 1000,
  max: parseInt(process.env.CAMPAIGN_API_RATE_PER_SECOND, 10) || 20,
  message: 'Too many requests to the campaign API, please slow down.',
});
const triggerLimiter = createRateLimiter({ windowMs: 1000, max: parseInt(process.env.CONNECTOR_TRIGGER_RATE_PER_SECOND, 10) || 50 });

const P = '/organizations/:orgId/projects/:projectId';
const scoped = (...scopes) => [campaignLimiter, apiKeyAuth(scopes), requireTenant({ requireProject: true })];

// ─── public endpoints (own auth) ────────────────────────────────────────────
router.post('/connectors/:connectorId/trigger', triggerLimiter, connectors.trigger);
router.get('/media/:mediaId/download', publicLimiter, misc.signedDownload);

// ─── flow agents ────────────────────────────────────────────────────────────
router.post(`${P}/flow-agents`, scoped('agents:write'), agents.create);
router.get(`${P}/flow-agents`, scoped('agents:read', 'agents:write'), agents.list);
router.get(`${P}/flow-agents/:agentId`, scoped('agents:read', 'agents:write'), agents.get);
router.patch(`${P}/flow-agents/:agentId`, scoped('agents:write'), agents.update);
router.post(`${P}/flow-agents/:agentId/activate`, scoped('agents:write'), agents.activate);
router.post(`${P}/flow-agents/:agentId/deactivate`, scoped('agents:write'), agents.deactivate);
router.post(`${P}/flow-agents/:agentId/duplicate`, scoped('agents:write'), agents.duplicate);
router.put(`${P}/flow-agents/:agentId/channels/whatsapp`, scoped('agents:write'), agents.attachWhatsApp);
router.get(`${P}/flow-agents/:agentId/channels/whatsapp`, scoped('agents:read', 'agents:write'), agents.getWhatsApp);
router.delete(`${P}/flow-agents/:agentId/channels/whatsapp`, scoped('agents:write'), agents.detachWhatsApp);

// ─── flows ──────────────────────────────────────────────────────────────────
router.post(`${P}/flows/validate`, scoped('flows:read', 'flows:write'), flows.validate);
router.post(`${P}/flows`, scoped('flows:write'), flows.create);
router.get(`${P}/flows`, scoped('flows:read', 'flows:write'), flows.list);
router.get(`${P}/flows/:flowId`, scoped('flows:read', 'flows:write'), flows.get);
router.patch(`${P}/flows/:flowId`, scoped('flows:write'), flows.update);
router.post(`${P}/flows/:flowId/versions`, scoped('flows:write'), flows.createVersion);
router.get(`${P}/flows/:flowId/versions`, scoped('flows:read', 'flows:write'), flows.listVersions);
router.get(`${P}/flows/:flowId/versions/:version`, scoped('flows:read', 'flows:write'), flows.getVersion);
router.post(`${P}/flows/:flowId/versions/:version/publish`, scoped('flows:write'), flows.publish);
router.post(`${P}/flows/:flowId/rollback`, scoped('flows:write'), flows.rollback);
router.post(`${P}/flows/:flowId/simulate`, scoped('flows:write'), flows.simulate);

// ─── connectors ─────────────────────────────────────────────────────────────
router.post(`${P}/connectors`, scoped('connectors:write'), connectors.create);
router.get(`${P}/connectors`, scoped('connectors:read', 'connectors:write'), connectors.list);
router.get(`${P}/connectors/:connectorId`, scoped('connectors:read', 'connectors:write'), connectors.get);
router.patch(`${P}/connectors/:connectorId`, scoped('connectors:write'), connectors.update);
router.delete(`${P}/connectors/:connectorId`, scoped('connectors:write'), connectors.remove);
router.put(`${P}/connectors/:connectorId/actions/:actionName`, scoped('connectors:write'), connectors.upsertAction);
router.delete(`${P}/connectors/:connectorId/actions/:actionName`, scoped('connectors:write'), connectors.removeAction);
router.post(`${P}/connectors/:connectorId/actions/:actionName/test`, scoped('connectors:write'), connectors.testAction);
router.get(`${P}/connectors/:connectorId/health`, scoped('connectors:read', 'connectors:write'), connectors.health);
router.post(`${P}/connectors/:connectorId/inbound/rotate-secret`, scoped('connectors:write'), connectors.rotateInboundSecret);

// ─── participants ───────────────────────────────────────────────────────────
router.get(`${P}/participants`, scoped('participants:read', 'participants:write'), participants.list);
router.get(`${P}/participants/:participantId`, scoped('participants:read', 'participants:write'), participants.get);
router.patch(`${P}/participants/:participantId`, scoped('participants:write'), participants.update);
router.delete(`${P}/participants/:participantId`, scoped('participants:write'), participants.remove);
router.get(`${P}/participants/:participantId/documents`, scoped('participants:read', 'participants:write'), participants.documents);
router.get(`${P}/participants/:participantId/timeline`, scoped('events:read', 'participants:read'), participants.timeline);

// ─── templates & single sends ───────────────────────────────────────────────
router.get(`${P}/agents/:agentId/templates`, scoped('templates:read', 'templates:write'), templates.list);
router.post(`${P}/agents/:agentId/templates`, scoped('templates:write'), templates.create);
router.post(`${P}/agents/:agentId/templates/sync`, scoped('templates:write'), templates.sync);
router.get(`${P}/agents/:agentId/templates/:templateId`, scoped('templates:read', 'templates:write'), templates.get);
router.delete(`${P}/agents/:agentId/templates/:templateId`, scoped('templates:write'), templates.remove);
router.patch(`${P}/agents/:agentId/templates/:templateId/buttons`, scoped('templates:write'), templates.setButtonPayloads);
router.post(`${P}/agents/:agentId/templates/:templateId/send`, scoped('outbound:write'), templates.send);

// ─── outbound sends ─────────────────────────────────────────────────────────
router.post(`${P}/outbound-sends/preview-count`, scoped('outbound:read', 'outbound:write'), outbound.previewCount);
router.post(`${P}/outbound-sends`, scoped('outbound:write'), outbound.create);
router.get(`${P}/outbound-sends`, scoped('outbound:read', 'outbound:write'), outbound.list);
router.get(`${P}/outbound-sends/:sendId`, scoped('outbound:read', 'outbound:write'), outbound.get);
router.patch(`${P}/outbound-sends/:sendId`, scoped('outbound:write'), outbound.update);
router.post(`${P}/outbound-sends/:sendId/schedule`, scoped('outbound:write'), outbound.schedule);
router.post(`${P}/outbound-sends/:sendId/pause`, scoped('outbound:write'), outbound.pause);
router.post(`${P}/outbound-sends/:sendId/resume`, scoped('outbound:write'), outbound.resume);
router.post(`${P}/outbound-sends/:sendId/cancel`, scoped('outbound:write'), outbound.cancel);
router.get(`${P}/outbound-sends/:sendId/results`, scoped('outbound:read', 'outbound:write', 'stats:read'), outbound.results);
router.get(`${P}/outbound-sends/:sendId/recipients`, scoped('outbound:read', 'outbound:write'), outbound.recipients);
router.get(`${P}/outbound-messages/:recipientId`, scoped('outbound:read', 'outbound:write'), outbound.getMessage);

// ─── media ──────────────────────────────────────────────────────────────────
router.get(`${P}/media/:mediaId`, scoped('media:read'), misc.getMedia);
router.get(`${P}/media/:mediaId/content`, scoped('media:read'), misc.getMediaContent);

// ─── events & webhooks ──────────────────────────────────────────────────────
router.get(`${P}/events`, scoped('events:read'), misc.listEvents);
router.get(`${P}/event-types`, scoped('events:read', 'events:write'), misc.listEventTypes);
router.post(`${P}/webhook-subscriptions`, scoped('events:write'), misc.createSubscription);
router.get(`${P}/webhook-subscriptions`, scoped('events:read', 'events:write'), misc.listSubscriptions);
router.patch(`${P}/webhook-subscriptions/:subscriptionId`, scoped('events:write'), misc.updateSubscription);
router.delete(`${P}/webhook-subscriptions/:subscriptionId`, scoped('events:write'), misc.deleteSubscription);
router.post(`${P}/webhook-subscriptions/:subscriptionId/rotate-secret`, scoped('events:write'), misc.rotateSubscriptionSecret);
router.post(`${P}/webhook-subscriptions/:subscriptionId/test`, scoped('events:write'), misc.testSubscription);

// ─── statistics ─────────────────────────────────────────────────────────────
router.get(`${P}/stats/flows/:flowId`, scoped('stats:read'), misc.flowStats);
router.get(`${P}/stats/participants`, scoped('stats:read'), misc.participantStats);
router.get(`${P}/stats/ai`, scoped('stats:read'), misc.aiStats);
router.get(`${P}/stats/outbound`, scoped('stats:read'), misc.outboundStats);
router.get(`${P}/stats/cost`, scoped('stats:read'), misc.costStats);
router.get(`${P}/stats/rate-card`, scoped('stats:read'), misc.getRateCard);
router.put(`${P}/stats/rate-card`, scoped('outbound:write'), misc.putRateCard);

module.exports = router;
