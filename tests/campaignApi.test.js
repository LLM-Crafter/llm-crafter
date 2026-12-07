'use strict';

/**
 * The external campaign API over HTTP (real API-key auth and routing,
 * mocked models): scopes, tenant isolation (another org's resources are refused
 * for every resource type), and the main configuration paths.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key';
process.env.CAMPAIGN_API_RATE_PER_SECOND = '1000';

const mockFake = (name, opts) => require('./support/fakeModel').fakeModel(name, opts);
jest.mock('../src/models/UserApiKey', () => {
  const m = mockFake('UserApiKey');
  m.hashApiKey = key => `hash:${key}`;
  return m;
});
jest.mock('../src/models/Project', () => mockFake('Project'));
jest.mock('../src/models/Agent', () => mockFake('Agent'));
jest.mock('../src/models/ApiKey', () => mockFake('ApiKey'));
jest.mock('../src/models/Flow', () => mockFake('Flow'));
jest.mock('../src/models/FlowVersion', () => mockFake('FlowVersion'));
jest.mock('../src/models/Connector', () => mockFake('Connector', { toJSON: ret => require('../src/services/connectors/connectorSecrets').maskConnectorSecrets(ret) }));
jest.mock('../src/models/ChannelConfig', () => mockFake('ChannelConfig'));
jest.mock('../src/models/Participant', () => mockFake('Participant'));
jest.mock('../src/models/ParticipantDocument', () => mockFake('ParticipantDocument'));
jest.mock('../src/models/Conversation', () => mockFake('Conversation'));
jest.mock('../src/models/Template', () => mockFake('Template'));
jest.mock('../src/models/OutboundSend', () => mockFake('OutboundSend'));
jest.mock('../src/models/OutboundRecipient', () => mockFake('OutboundRecipient'));
jest.mock('../src/models/MediaAsset', () => mockFake('MediaAsset'));
jest.mock('../src/models/WebhookSubscription', () => mockFake('WebhookSubscription'));
jest.mock('../src/models/Event', () => mockFake('Event'));
jest.mock('../src/models/MessageDelivery', () => mockFake('MessageDelivery'));
jest.mock('../src/models/Organization', () => mockFake('Organization'));
jest.mock('../src/services/jobQueueService', () => ({ enqueue: jest.fn(async () => ({ _id: 'job' })), runWorker: jest.fn() }));
jest.mock('../src/services/channelOrchestrator', () => ({ clearAgentCache: jest.fn(), initializeChannelsForAgent: jest.fn(), getChannelService: jest.fn() }));
jest.mock('../src/services/gdprService', () => ({ eraseParticipant: jest.fn(async () => ({ conversations: 1, documents: 2, media: 2, events: 5 })) }));
jest.mock('../src/services/mediaAssetService', () => ({
  downloadUrl: jest.fn(async asset => ({ url: `https://crafter.example/api/v1/external/media/${asset._id}/download?expires=1&sig=x`, expires_at: new Date() })),
  getContent: jest.fn(async () => ({ buffer: Buffer.from('%PDF'), mime_type: 'application/pdf', filename: 'f.pdf' })),
  verifyDownload: jest.fn(() => false),
}));

const express = require('express');
const http = require('http');
const models = {
  UserApiKey: require('../src/models/UserApiKey'),
  Project: require('../src/models/Project'),
  Agent: require('../src/models/Agent'),
  ApiKey: require('../src/models/ApiKey'),
  Flow: require('../src/models/Flow'),
  FlowVersion: require('../src/models/FlowVersion'),
  Connector: require('../src/models/Connector'),
  ChannelConfig: require('../src/models/ChannelConfig'),
  Participant: require('../src/models/Participant'),
  ParticipantDocument: require('../src/models/ParticipantDocument'),
  Conversation: require('../src/models/Conversation'),
  Template: require('../src/models/Template'),
  OutboundSend: require('../src/models/OutboundSend'),
  OutboundRecipient: require('../src/models/OutboundRecipient'),
  MediaAsset: require('../src/models/MediaAsset'),
  WebhookSubscription: require('../src/models/WebhookSubscription'),
  Event: require('../src/models/Event'),
  Organization: require('../src/models/Organization'),
};
const jobQueue = require('../src/services/jobQueueService');
const { signPayload } = require('../src/utils/webhookSigning');
const contest = require('../docs/examples/campaign/flow-photo-contest.json');
const connectorDef = require('../docs/examples/campaign/club-api-connector.json');

const ALL_SCOPES = ['agents:read', 'agents:write', 'flows:read', 'flows:write', 'connectors:read', 'connectors:write', 'participants:read', 'participants:write', 'outbound:read', 'outbound:write', 'templates:read', 'templates:write', 'events:read', 'events:write', 'stats:read', 'media:read'];
const A = { org: 'org-a', project: 'proj-a' };
const B = { org: 'org-b', project: 'proj-b' };
const base = (t = A) => `/api/v1/external/organizations/${t.org}/projects/${t.project}`;

let server;
let url;

function seedKey(key, org, scopes, allowed = []) {
  models.UserApiKey.seed({
    _id: `key-${key}`,
    key_hash: `hash:${key}`,
    is_active: true,
    organization: { _id: org },
    user: { _id: 'user-1' },
    scopes,
    restrictions: {},
    allowed_projects: allowed,
    isExpired: () => false,
    isWithinDailyLimit: () => true,
    hasScope(scope) {
      return this.scopes.includes(scope);
    },
    canAccessProject(projectId) {
      return this.allowed_projects.length === 0 || this.allowed_projects.includes(projectId);
    },
    updateUsage: async () => {},
  });
}

async function call(method, path, { key = 'a-all', body, headers = {} } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));
  app.use('/api/v1/external', require('../src/routes/campaignApi'));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  await new Promise(r => server.close(r));
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  for (const m of Object.values(models)) m.reset();
  seedKey('a-all', A.org, ALL_SCOPES);
  seedKey('a-readonly', A.org, ['flows:read', 'participants:read']);
  seedKey('a-limited', A.org, ALL_SCOPES, ['proj-a-2']);
  models.Project.seed({ _id: A.project, organization: A.org }, { _id: 'proj-a-2', organization: A.org }, { _id: B.project, organization: B.org });
  models.ApiKey.seed({ _id: 'llm-a', project: A.project }, { _id: 'llm-b', project: B.project });
  models.Organization.seed({ _id: A.org }, { _id: B.org });
  // Org B's resources
  models.Agent.seed({ _id: 'agent-b', organization: B.org, project: B.project, type: 'flow', name: 'B', flow_config: {} });
  models.Flow.seed({ _id: 'flow-b', organization: B.org, project: B.project, name: 'B flow', latest_version: 1, published_version: 1, publish_history: [] });
  models.Connector.seed({ _id: 'conn-b', organization: B.org, project: B.project, name: 'b', base_url: 'https://b.example', auth: { type: 'bearer', token: 'b-secret' }, actions: [], inbound: { enabled: true, secret: 'b-inbound' } });
  models.Participant.seed({ _id: 'part-b', organization: B.org, project: B.project, agent: 'agent-b', phone: '+33600000000', deleted_at: null, consent: {}, opt_out: {}, variables: {} });
  models.OutboundSend.seed({ _id: 'send-b', organization: B.org, project: B.project, agent: 'agent-b', name: 'B', status: 'draft', template: {}, stats: {} });
  models.OutboundRecipient.seed({ _id: 'rec-b', organization: B.org, project: B.project, agent: 'agent-b', phone: '+33600000000', status: 'sent' });
  models.MediaAsset.seed({ _id: 'media-b', organization: B.org, project: B.project, agent: 'agent-b', storage: 'gridfs' });
  models.WebhookSubscription.seed({ _id: 'sub-b', organization: B.org, project: null, url: 'https://b.example/hook', secret: 'x', active: true, stats: {} });
  models.Template.seed({ _id: 'tpl-b', agent: 'agent-b', organization: B.org, name: 't', language: 'en_GB', status: 'APPROVED', components: [] });
});
afterEach(() => jest.restoreAllMocks());

describe('authentication and scopes', () => {
  test('no key → 401; wrong key → 401', async () => {
    expect((await call('GET', `${base()}/flows`, { key: null })).status).toBe(401);
    expect((await call('GET', `${base()}/flows`, { key: 'nope' })).status).toBe(401);
  });

  test('a key without the scope → 403', async () => {
    const res = await call('POST', `${base()}/flows`, { key: 'a-readonly', body: { name: 'x' } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
    expect((await call('GET', `${base()}/flows`, { key: 'a-readonly' })).status).toBe(200);
  });

  test('allowed_projects restricts the key', async () => {
    expect((await call('GET', `${base()}/flows`, { key: 'a-limited' })).status).toBe(403);
  });
});

describe('tenant isolation: org A can never reach org B', () => {
  test('org B in the URL → 404', async () => {
    const res = await call('GET', `${base(B)}/flows`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('ORGANIZATION_NOT_FOUND');
  });

  test('org B\'s project under org A → 404', async () => {
    const res = await call('GET', `/api/v1/external/organizations/${A.org}/projects/${B.project}/flows`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('PROJECT_NOT_FOUND');
  });

  test.each([
    ['GET', '/flow-agents/agent-b'],
    ['PATCH', '/flow-agents/agent-b', { name: 'x' }],
    ['PUT', '/flow-agents/agent-b/channels/whatsapp', { phone_number_id: '1', waba_id: '2', access_token: '3' }],
    ['GET', '/flows/flow-b'],
    ['POST', '/flows/flow-b/versions', { definition: contest }],
    ['POST', '/flows/flow-b/versions/1/publish'],
    ['POST', '/flows/flow-b/simulate', { inputs: [] }],
    ['GET', '/connectors/conn-b'],
    ['PATCH', '/connectors/conn-b', { name: 'x' }],
    ['POST', '/connectors/conn-b/actions/x/test', { inputs: {} }],
    ['GET', '/connectors/conn-b/health'],
    ['GET', '/participants/part-b'],
    ['PATCH', '/participants/part-b', { variables: { points: 1 } }],
    ['DELETE', '/participants/part-b'],
    ['GET', '/participants/part-b/timeline'],
    ['GET', '/agents/agent-b/templates'],
    ['POST', '/agents/agent-b/templates/tpl-b/send', { phone: '+33600000000' }],
    ['GET', '/outbound-sends/send-b'],
    ['POST', '/outbound-sends/send-b/cancel'],
    ['GET', '/outbound-sends/send-b/results'],
    ['GET', '/outbound-messages/rec-b'],
    ['POST', '/outbound-sends', { agent_id: 'agent-b', name: 'x', template: { template_id: 'tpl-b' } }],
    ['POST', '/outbound-sends/preview-count', { agent_id: 'agent-b' }],
    ['GET', '/media/media-b'],
    ['GET', '/media/media-b/content'],
    ['PATCH', '/webhook-subscriptions/sub-b', { active: false }],
    ['DELETE', '/webhook-subscriptions/sub-b'],
    ['GET', '/stats/flows/flow-b'],
  ])('%s %s → 404', async (method, path, ...rest) => {
    const res = await call(method, `${base()}${path}`, { body: rest[0] });
    expect(res.status).toBe(404);
    expect(res.body.code).toMatch(/NOT_FOUND$/);
  });

  test('lists only show org A\'s data', async () => {
    for (const path of ['/flow-agents', '/flows', '/connectors', '/participants', '/outbound-sends', '/webhook-subscriptions']) {
      const res = await call('GET', `${base()}${path}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body.data)).not.toMatch(/-b"/);
    }
  });

  test('org B\'s data is untouched', async () => {
    await call('PATCH', `${base()}/participants/part-b`, { body: { variables: { points: 99 } } });
    await call('DELETE', `${base()}/webhook-subscriptions/sub-b`);
    expect(models.Participant.docs.find(p => p._id === 'part-b').variables).toEqual({});
    expect(models.WebhookSubscription.docs.find(s => s._id === 'sub-b')).toBeDefined();
  });
});

describe('configuring a campaign through the API only', () => {
  test('connector → flow → publish → flow agent → WhatsApp → activate', async () => {
    const connector = await call('POST', `${base()}/connectors`, { body: connectorDef });
    expect(connector.status).toBe(201);
    expect(connector.body.data.auth.client_secret).toBe('********');
    expect(connector.body.data.auth.has_client_secret).toBe(true);
    expect(connector.body.inbound_secret).toMatch(/^whsec_/);

    const flow = await call('POST', `${base()}/flows`, { body: { name: 'Photo contest', definition: contest } });
    expect(flow.status).toBe(201);
    expect(flow.body.data.version.validation.valid).toBe(true);
    const flowId = flow.body.data.id;

    const published = await call('POST', `${base()}/flows/${flowId}/versions/1/publish`);
    expect(published.body.data.published_version).toBe(1);

    const agent = await call('POST', `${base()}/flow-agents`, { body: { name: 'Photo contest bot', flow_id: flowId } });
    expect(agent.status).toBe(201);
    expect(agent.body.data).toMatchObject({ type: 'flow', flow_id: flowId, llm: { api_key_id: 'llm-a' } });
    const agentId = agent.body.data.id;

    const wa = await call('PUT', `${base()}/flow-agents/${agentId}/channels/whatsapp`, { body: { phone_number_id: '106540352242922', waba_id: '102290129340398', access_token: 'EAAG...', app_secret: 'app-secret' } });
    expect(wa.status).toBe(200);
    expect(wa.body.data.whatsapp).toMatchObject({ enabled: true, phone_number_id: '106540352242922' });
    const stored = models.ChannelConfig.docs[0].whatsapp.credentials;
    expect(stored.access_token).not.toBe('EAAG...');
    expect(stored.app_secret).not.toBe('app-secret');

    const activated = await call('POST', `${base()}/flow-agents/${agentId}/activate`);
    expect(activated.body.data.is_active).toBe(true);
  });

  test('an invalid version is stored with its errors and can\'t be published', async () => {
    const flow = await call('POST', `${base()}/flows`, { body: { name: 'F' } });
    const bad = JSON.parse(JSON.stringify(contest));
    bad.nodes.push({ id: 'orphan', type: 'message', text: 'x', next: 'main_menu' });
    const version = await call('POST', `${base()}/flows/${flow.body.data.id}/versions`, { body: { definition: bad } });
    expect(version.status).toBe(201);
    expect(version.body.data.validation.valid).toBe(false);
    const publish = await call('POST', `${base()}/flows/${flow.body.data.id}/versions/1/publish`);
    expect(publish.status).toBe(422);
    expect(publish.body.code).toBe('FLOW_INVALID');
  });

  test('rollback publishes the previous version', async () => {
    await call('POST', `${base()}/connectors`, { body: connectorDef }); // the flow uses club_api
    const flow = await call('POST', `${base()}/flows`, { body: { name: 'F', definition: contest } });
    const id = flow.body.data.id;
    await call('POST', `${base()}/flows/${id}/versions/1/publish`);
    await call('POST', `${base()}/flows/${id}/versions`, { body: { definition: contest, publish: true } });
    expect(models.Flow.docs.find(f => f._id === id).published_version).toBe(2);
    const rolled = await call('POST', `${base()}/flows/${id}/rollback`);
    expect(rolled.body.data.published_version).toBe(1);
  });

  test('validate and simulate without WhatsApp', async () => {
    const valid = await call('POST', `${base()}/flows/validate`, { body: { definition: contest } });
    expect(valid.body.data.errors.length).toBeGreaterThan(0); // club_api doesn't exist in this project yet
    await call('POST', `${base()}/connectors`, { body: connectorDef });
    expect((await call('POST', `${base()}/flows/validate`, { body: { definition: contest } })).body.data.valid).toBe(true);

    const flow = await call('POST', `${base()}/flows`, { body: { name: 'Sim', definition: contest } });
    const sim = await call('POST', `${base()}/flows/${flow.body.data.id}/simulate`, {
      body: {
        now: '2027-07-15T10:00:00Z',
        participant: { phone: '+447700900001' },
        inputs: [{ text: 'hi' }, { choice: 'accept_terms' }, { choice: 'send_entry' }, { media: { type: 'image', mime_type: 'image/jpeg' } }],
        connector_mocks: {
          'club_api.check_consent': { status: 404, data: { accepted: false } },
          'club_api.submit_document': { status: 201, data: { id: 'DOC-77', status: 'pending' } },
        },
      },
    });
    expect(sim.status).toBe(200);
    const t = sim.body.data.transcript;
    expect(t.map(s => s.node)).toEqual(['consent', 'main_menu', 'ask_entry', 'after_submit']);
    expect(t[3].messages[0].text_preview).toContain('DOC-77');
    expect(t.flatMap(s => s.messages).every(m => m.limit_problems.length === 0)).toBe(true);
    expect(sim.body.data.connector_calls.map(c => c.action)).toEqual(['check_consent', 'record_consent', 'submit_document']);
  });

  test('template send to a phone number without a conversation (idempotent)', async () => {
    models.Agent.seed({ _id: 'agent-a', organization: A.org, project: A.project, type: 'flow', name: 'A', flow_config: {} });
    models.Template.seed({
      _id: 'tpl-a',
      agent: 'agent-a',
      organization: A.org,
      name: 'entry_approved',
      language: 'en_GB',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Photo {{1}} approved. You now have {{2}} of {{3}} points.' }],
    });
    const body = { phone: '+44 7700 900001', variables: { body: ['DOC-1', '7', '10'] }, idempotency_key: 'k1' };
    const first = await call('POST', `${base()}/agents/agent-a/templates/tpl-a/send`, { body });
    expect(first.status).toBe(202);
    expect(first.body.data).toMatchObject({ status: 'queued', phone: '+447700900001', variables: { body: ['DOC-1', '7', '10'] } });
    const again = await call('POST', `${base()}/agents/agent-a/templates/tpl-a/send`, { body });
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
    const missing = await call('POST', `${base()}/agents/agent-a/templates/tpl-a/send`, { body: { phone: '+447700900001', variables: { body: ['x'] } } });
    expect(missing.status).toBe(400);
  });

  test('participants: search by phone, update variables and consent, GDPR delete', async () => {
    models.Participant.seed({ _id: 'part-a', organization: A.org, project: A.project, agent: 'agent-a', phone: '+447700900001', deleted_at: null, consent: {}, opt_out: { status: false }, variables: { points: 3 } });
    const found = await call('GET', `${base()}/participants?phone=%2B447700900001`);
    expect(found.body.data.map(p => p.id)).toEqual(['part-a']);
    const updated = await call('PATCH', `${base()}/participants/part-a`, { body: { variables: { points: 7 }, consent: { marketing: true } } });
    expect(updated.body.data.variables.points).toBe(7);
    expect(updated.body.data.consent.marketing).toBe(true);
    const erased = await call('DELETE', `${base()}/participants/part-a`);
    expect(erased.body.data.deleted).toMatchObject({ documents: 2 });
  });

  test('connector inbound trigger: signed → 202 (deduplicated), bad signature → 401', async () => {
    const created = await call('POST', `${base()}/connectors`, { body: connectorDef });
    const id = created.body.data.id;
    const secret = created.body.inbound_secret;
    const payload = JSON.stringify({ id: 'evt-1', event: 'document_status_changed', member: { phone: '+447700900001' }, document: { id: 'DOC-1', status: 'validated' } });
    // the stored secret is used by the endpoint (the fake keeps it as given)
    models.Connector.docs.find(c => c._id === id).inbound.secret = secret;
    const ok = await call('POST', `/api/v1/external/connectors/${id}/trigger`, { key: null, body: payload, headers: signPayload(secret, payload) });
    expect(ok.status).toBe(202);
    expect(ok.body).toMatchObject({ accepted: true, idempotency_key: 'evt-1' });
    const bad = await call('POST', `/api/v1/external/connectors/${id}/trigger`, { key: null, body: payload, headers: signPayload('wrong', payload) });
    expect(bad.status).toBe(401);
    const unsigned = await call('POST', `/api/v1/external/connectors/${id}/trigger`, { key: null, body: payload });
    expect(unsigned.status).toBe(401);
    const otherOrg = await call('POST', '/api/v1/external/connectors/conn-b/trigger', { key: null, body: payload, headers: signPayload(secret, payload) });
    expect(otherOrg.status).toBe(401);
  });

  test('media: details with a short-lived download link', async () => {
    models.MediaAsset.seed({ _id: 'media-a', organization: A.org, project: A.project, agent: 'agent-a', storage: 'gridfs', mime_type: 'application/pdf' });
    const res = await call('GET', `${base()}/media/media-a`);
    expect(res.status).toBe(200);
    expect(res.body.data.download_url).toContain('/media/media-a/download');
    const content = await fetch(`${url}${base()}/media/media-a/content`, { headers: { 'X-API-Key': 'a-all' } });
    expect(content.headers.get('content-type')).toBe('application/pdf');
    const signed = await fetch(`${url}/api/v1/external/media/media-a/download?expires=1&sig=bad`);
    expect(signed.status).toBe(403);
  });

  test('webhook subscriptions: create returns the signing secret once; private URLs are refused', async () => {
    const created = await call('POST', `${base()}/webhook-subscriptions`, { body: { url: 'https://93.184.216.34/crafter-events', event_types: ['outbound.*', 'opt_out'] } });
    expect(created.status).toBe(201);
    expect(created.body.secret).toMatch(/^whsec_/);
    expect(created.body.data.secret).toBeUndefined();
    const privateUrl = await call('POST', `${base()}/webhook-subscriptions`, { body: { url: 'https://169.254.169.254/latest' } });
    expect(privateUrl.status).toBe(400);
  });

  test('statistics endpoints answer for the caller\'s flows', async () => {
    const flow = await call('POST', `${base()}/flows`, { body: { name: 'S' } });
    const stats = await call('GET', `${base()}/stats/flows/${flow.body.data.id}?from=2026-06-01&to=2026-07-01`);
    expect(stats.status).toBe(200);
    expect(stats.body.data.funnel.map(s => s.step)).toEqual(['conversation_started', 'consent_accepted', 'first_media_sent', 'api_success']);
    await call('PUT', `${base()}/stats/rate-card`, { body: { currency: 'EUR', default: { marketing: 0.05, utility: 0.02, authentication: 0.02, service: 0 } } });
    const cost = await call('GET', `${base()}/stats/cost`);
    expect(cost.body.data.currency).toBe('EUR');
  });
});

describe('marketing consent through the API', () => {
  const marketingEvents = () => models.Event.docs.filter(e => e.type === 'consent.marketing_changed');
  const seedParticipant = (consent = {}) =>
    models.Participant.seed({ _id: 'part-a', organization: A.org, project: A.project, agent: 'agent-a', phone: '+447700900001', deleted_at: null, consent, opt_out: { status: false }, variables: {} });

  test('PATCH consent.marketing records source api and the version, and emits consent.marketing_changed on change only', async () => {
    seedParticipant();
    const granted = await call('PATCH', `${base()}/participants/part-a`, { body: { consent: { marketing: true, marketing_version: 'news-v2' } } });
    expect(granted.status).toBe(200);
    expect(granted.body.data.consent).toMatchObject({ marketing: true, marketing_source: 'api', marketing_version: 'news-v2' });
    expect(marketingEvents()).toHaveLength(1);
    expect(marketingEvents()[0].data).toMatchObject({ marketing: true, change: 'granted', source: 'api', version: 'news-v2' });

    await call('PATCH', `${base()}/participants/part-a`, { body: { consent: { marketing: true } } });
    expect(marketingEvents()).toHaveLength(1);

    await call('PATCH', `${base()}/participants/part-a`, { body: { consent: { marketing: false } } });
    expect(marketingEvents().map(e => e.data.change)).toEqual(['granted', 'withdrawn']);

    const bad = await call('PATCH', `${base()}/participants/part-a`, { body: { consent: { marketing: 'yes' } } });
    expect(bad.status).toBe(400);
  });

  test('PATCH opt_out: true also withdraws the marketing consent (source opt_out)', async () => {
    seedParticipant({ marketing: true, marketing_at: new Date(), marketing_source: 'api' });
    const res = await call('PATCH', `${base()}/participants/part-a`, { body: { opt_out: true } });
    expect(res.body.data.opt_out.status).toBe(true);
    expect(res.body.data.consent).toMatchObject({ marketing: false, marketing_source: 'opt_out' });
    expect(marketingEvents()[0].data).toMatchObject({ marketing: false, change: 'withdrawn', source: 'opt_out' });
    expect(models.Event.docs.some(e => e.type === 'opt_out')).toBe(true);
  });

  test('simulate shows the marketing button, the effects and consent.marketing_changed', async () => {
    await call('POST', `${base()}/connectors`, { body: connectorDef });
    const def = JSON.parse(JSON.stringify(contest));
    Object.assign(def.nodes.find(n => n.id === 'consent'), {
      marketing: 'optional',
      marketing_notice: { 'en-GB': 'Tap "I accept + news" to also get club news.', 'fr-FR': 'Touchez « J\'accepte + infos » pour recevoir les actualités du club.' },
      marketing_accept: { title: { 'en-GB': 'I accept + news', 'fr-FR': 'J\'accepte + infos' } },
      marketing_notice_version: 'news-v1',
    });
    const flow = await call('POST', `${base()}/flows`, { body: { name: 'Sim', definition: def } });
    const sim = await call('POST', `${base()}/flows/${flow.body.data.id}/simulate`, {
      body: {
        now: '2027-07-15T10:00:00Z',
        participant: { phone: '+447700900001' },
        inputs: [{ text: 'hi' }, { choice: 'accept_marketing' }],
        connector_mocks: { 'club_api.check_consent': { status: 404, data: { accepted: false } } },
      },
    });
    expect(sim.status).toBe(200);
    expect(sim.body.data.validation.valid).toBe(true);
    const [first, second] = sim.body.data.transcript;
    expect(first.messages[0].buttons.map(b => b.id)).toEqual(['accept_terms', 'accept_marketing', 'decline_terms']);
    expect(first.messages[0].text_preview).toContain('club news');
    expect(first.effects.marketing_asked).toBe(true);
    expect(second.effects.consent).toMatchObject({ terms_version: '2027-05', source: 'flow' });
    expect(second.effects.marketing).toMatchObject({ value: true, version: 'news-v1', mode: 'optional', source: 'flow:simulation:consent' });
    expect(second.events.find(e => e.type === 'consent.accepted')).toMatchObject({ marketing: true, marketing_mode: 'optional' });
    expect(second.events.find(e => e.type === 'consent.marketing_changed')).toMatchObject({ marketing: true, change: 'granted' });
    expect(sim.body.data.final.participant.consent).toMatchObject({ marketing: true, marketing_version: 'news-v1' });
    const record = sim.body.data.connector_calls.find(c => c.action === 'record_consent');
    expect(record.inputs).toMatchObject({ marketing: true });
  });
});
