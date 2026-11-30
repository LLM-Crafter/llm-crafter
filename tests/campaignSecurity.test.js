'use strict';

/**
 * Item 0 — security groundwork: Meta webhook signatures, signed Crafter
 * webhooks with replay protection, tenant scoping, TLS, tool secret encryption.
 */

process.env.META_APP_SECRET = 'meta-app-secret';

jest.mock('../src/utils/encryption', () => ({
  isEncrypted: value => typeof value === 'string' && value.startsWith('enc:'),
  decrypt: value => value.replace(/^enc:/, ''),
  encrypt: value => `enc:${value}`,
}));
jest.mock('../src/services/channelInboundService', () => ({ enqueueInbound: jest.fn().mockResolvedValue({}) }));
jest.mock('../src/models/ChannelConfig', () => ({
  find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })),
  findOne: jest.fn(() => ({ select: () => ({ lean: async () => ({ whatsapp: { provider: 'meta', credentials: { app_secret: 'enc:agent-secret' } } }) }) })),
}));
jest.mock('../src/models/Project', () => require('./support/fakeModel').fakeModel('Project'));
jest.mock('../src/models/Agent', () => require('./support/fakeModel').fakeModel('Agent'));
jest.mock('../src/models/Conversation', () => require('./support/fakeModel').fakeModel('Conversation'));

const { verifyMetaRequest, signMetaBody } = require('../src/utils/metaSignature');
const { signPayload, verifySignature, computeSignature } = require('../src/utils/webhookSigning');
const channelInboundService = require('../src/services/channelInboundService');
const channelController = require('../src/controllers/channelController');
const { requireTenant, requireScopedConversation, requireScopedAgent } = require('../src/middleware/tenantScope');
const Project = require('../src/models/Project');
const Agent = require('../src/models/Agent');
const Conversation = require('../src/models/Conversation');
const { encryptToolParameters, decryptAuth, hasPlaintextSecrets } = require('../src/utils/toolSecrets');

const mockRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.send = jest.fn(() => res);
  return res;
};

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.clearAllMocks();
});
afterEach(() => jest.restoreAllMocks());

describe('Meta webhook signatures (X-Hub-Signature-256)', () => {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, messages: [{ id: 'wamid.1', from: '447700900000', type: 'text', text: { body: 'hi' } }] } }] }],
  };
  // Exact bytes Meta sent (spacing differs from JSON.stringify on purpose)
  const raw = Buffer.from(JSON.stringify(body, null, 1));
  const req = signature => ({ method: 'POST', body, rawBody: raw, headers: signature ? { 'x-hub-signature-256': signature } : {}, ip: '1.1.1.1', params: {} });

  test('a valid signature over the raw body passes', () => {
    expect(verifyMetaRequest(req(signMetaBody(raw, 'meta-app-secret')))).toEqual({ ok: true });
  });

  test('a signature over re-serialised JSON does not', () => {
    const reserialized = signMetaBody(Buffer.from(JSON.stringify(body)), 'meta-app-secret');
    expect(verifyMetaRequest(req(reserialized)).ok).toBe(false);
  });

  test('the access token is not the secret', () => {
    expect(verifyMetaRequest(req(signMetaBody(raw, 'EAAG-access-token'))).reason).toBe('invalid_signature');
  });

  test('a missing signature is rejected when a secret is known', () => {
    expect(verifyMetaRequest(req(null)).reason).toBe('missing_signature');
  });

  test('with no secret known the webhook passes unverified, unless META_WEBHOOK_SIGNATURE_REQUIRED', () => {
    const saved = process.env.META_APP_SECRET;
    delete process.env.META_APP_SECRET;
    try {
      expect(verifyMetaRequest(req(null))).toEqual({ ok: true, reason: 'unverified_no_app_secret' });
      expect(verifyMetaRequest(req(signMetaBody(raw, 'x'))).ok).toBe(true);
      // a channel's own secret is still enforced
      expect(verifyMetaRequest(req(signMetaBody(raw, 'x')), { extraSecrets: ['agent-secret'] }).reason).toBe('invalid_signature');
      process.env.META_WEBHOOK_SIGNATURE_REQUIRED = 'true';
      expect(verifyMetaRequest(req(signMetaBody(raw, 'x'))).reason).toBe('no_app_secret_configured');
    } finally {
      delete process.env.META_WEBHOOK_SIGNATURE_REQUIRED;
      process.env.META_APP_SECRET = saved;
    }
  });

  test('rotation: any of the comma-separated secrets works', () => {
    process.env.META_APP_SECRET = 'old-secret, meta-app-secret';
    expect(verifyMetaRequest(req(signMetaBody(raw, 'old-secret'))).ok).toBe(true);
    process.env.META_APP_SECRET = 'meta-app-secret';
  });

  test('the shared webhook rejects a bad signature with 401 and enqueues nothing', async () => {
    const res = mockRes();
    await channelController.handleWhatsAppSharedWebhook(req('sha256=' + '0'.repeat(64)), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
    expect(channelInboundService.enqueueInbound).not.toHaveBeenCalled();
  });

  test('the shared webhook accepts a good signature, enqueues durably, then answers 200', async () => {
    const ChannelConfig = require('../src/models/ChannelConfig');
    ChannelConfig.find.mockReturnValue({ sort: () => ({ select: () => ({ lean: async () => [{ agent: 'agent-1' }] }) }), select: () => ({ lean: async () => [] }) });
    Agent.seed({ _id: 'agent-1', name: 'A' });
    const res = mockRes();
    await channelController.handleWhatsAppSharedWebhook(req(signMetaBody(raw, 'meta-app-secret')), res);
    expect(channelInboundService.enqueueInbound).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-1', channel: 'whatsapp' }));
    expect(res.status).toHaveBeenCalledWith(200);
    Agent.reset();
  });

  test('the per-agent webhook accepts the channel\'s own app secret', async () => {
    const res = mockRes();
    await channelController.handleWhatsAppWebhook({ ...req(signMetaBody(raw, 'agent-secret')), params: { agentId: 'agent-1' } }, res);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('without META_APP_SECRET, the per-agent webhook still enforces the channel app secret', async () => {
    const saved = process.env.META_APP_SECRET;
    delete process.env.META_APP_SECRET;
    try {
      const bad = mockRes();
      await channelController.handleWhatsAppWebhook({ ...req(signMetaBody(raw, 'wrong')), params: { agentId: 'agent-1' } }, bad);
      expect(bad.status).toHaveBeenCalledWith(401);
      const unsigned = mockRes();
      await channelController.handleWhatsAppWebhook({ ...req(null), params: { agentId: 'agent-1' } }, unsigned);
      expect(unsigned.status).toHaveBeenCalledWith(401);
    } finally {
      process.env.META_APP_SECRET = saved;
    }
  });

  test('without any known secret, the shared webhook accepts unsigned payloads', async () => {
    const saved = process.env.META_APP_SECRET;
    delete process.env.META_APP_SECRET;
    const ChannelConfig = require('../src/models/ChannelConfig');
    ChannelConfig.find.mockReturnValue({ sort: () => ({ select: () => ({ lean: async () => [{ agent: 'agent-1' }] }) }), select: () => ({ lean: async () => [] }) });
    Agent.seed({ _id: 'agent-1', name: 'A' });
    try {
      const res = mockRes();
      await channelController.handleWhatsAppSharedWebhook(req(null), res);
      expect(res.status).toHaveBeenCalledWith(200);
    } finally {
      Agent.reset();
      process.env.META_APP_SECRET = saved;
    }
  });

  test('Instagram and Messenger webhooks are verified too', async () => {
    for (const handler of [channelController.handleInstagramWebhook, channelController.handleMessengerWebhook]) {
      const res = mockRes();
      await handler({ method: 'POST', body: { object: 'page', entry: [] }, rawBody: Buffer.from('{}'), headers: { 'x-hub-signature-256': 'sha256=' + 'a'.repeat(64) }, get: () => null }, res);
      expect(res.status).toHaveBeenCalledWith(401);
    }
  });
});

describe('Crafter webhook signatures (X-Crafter-Timestamp / X-Crafter-Signature)', () => {
  const raw = '{"id":"evt_1","type":"opt_out"}';

  test('signature = HMAC-SHA256(timestamp + "." + rawBody)', () => {
    const headers = signPayload('whsec_x', raw, 1700000000);
    const crypto = require('crypto');
    const expected = crypto.createHmac('sha256', 'whsec_x').update(`1700000000.${raw}`).digest('hex');
    expect(headers['X-Crafter-Timestamp']).toBe('1700000000');
    expect(headers['X-Crafter-Signature']).toBe(`v1=${expected}`);
    expect(computeSignature('whsec_x', '1700000000', raw)).toBe(expected);
  });

  test('verifies, and rejects tampering and replays outside the tolerance', () => {
    const now = Date.now();
    const ts = Math.floor(now / 1000);
    const { 'X-Crafter-Signature': sig } = signPayload('whsec_x', raw, ts);
    expect(verifySignature({ secrets: ['whsec_x'], timestamp: ts, signature: sig, rawBody: raw, now }).ok).toBe(true);
    expect(verifySignature({ secrets: ['whsec_x'], timestamp: ts, signature: sig, rawBody: raw + ' ', now }).reason).toBe('invalid_signature');
    expect(verifySignature({ secrets: ['whsec_x'], timestamp: ts, signature: sig, rawBody: raw, now: now + 301000 }).reason).toBe('timestamp_out_of_tolerance');
    // Reusing the signature with a fresh timestamp fails: the timestamp is signed
    expect(verifySignature({ secrets: ['whsec_x'], timestamp: ts + 200, signature: sig, rawBody: raw, now }).reason).toBe('invalid_signature');
  });
});

describe('tenant scoping', () => {
  const key = (org, allowed = []) => ({
    organization: { _id: org },
    allowed_projects: allowed,
    canAccessProject(projectId) {
      return allowed.length === 0 || allowed.includes(projectId);
    },
  });
  const run = async (mw, req) => {
    const res = mockRes();
    const next = jest.fn();
    await mw(req, res, next);
    return { res, next };
  };

  beforeEach(() => {
    Project.reset();
    Agent.reset();
    Conversation.reset();
    Project.seed({ _id: 'p-a', organization: 'org-a' }, { _id: 'p-b', organization: 'org-b' });
    Agent.seed({ _id: 'agent-a', organization: 'org-a', project: 'p-a' }, { _id: 'agent-b', organization: 'org-b', project: 'p-b' });
    Conversation.seed({ _id: 'conv-b', agent: 'agent-b' }, { _id: 'conv-a', agent: 'agent-a' });
  });

  test('a key of org A cannot address org B', async () => {
    const { res, next } = await run(requireTenant(), { apiKey: key('org-a'), params: { orgId: 'org-b', projectId: 'p-b' } });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ORGANIZATION_NOT_FOUND' }));
  });

  test('a project of another org is not found even under the right org', async () => {
    const { res } = await run(requireTenant(), { apiKey: key('org-a'), params: { orgId: 'org-a', projectId: 'p-b' } });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PROJECT_NOT_FOUND' }));
  });

  test('allowed_projects is enforced', async () => {
    Project.seed({ _id: 'p-a2', organization: 'org-a' });
    const { res } = await run(requireTenant(), { apiKey: key('org-a', ['p-a']), params: { orgId: 'org-a', projectId: 'p-a2' } });
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a conversation of another tenant is refused by ID', async () => {
    const req = { apiKey: key('org-a'), params: { orgId: 'org-a', projectId: 'p-a', conversationId: 'conv-b' } };
    await run(requireTenant(), req);
    const { res, next } = await run(requireScopedConversation(), req);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    const own = { ...req, params: { ...req.params, conversationId: 'conv-a' } };
    await run(requireTenant(), own);
    expect((await run(requireScopedConversation(), own)).next).toHaveBeenCalled();
  });

  test('an agent of another tenant is refused by ID', async () => {
    const req = { apiKey: key('org-a'), params: { orgId: 'org-a', projectId: 'p-a', agentId: 'agent-b' } };
    await run(requireTenant(), req);
    const { res } = await run(requireScopedAgent(), req);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('api_caller secrets', () => {
  const params = {
    authentication: { type: 'bearer_token', token: 'plain-token' },
    endpoints: {
      orders: { base_url: 'https://x.example', path: '/o', authentication: { type: 'api_key', key_name: 'X-Key', key_value: 'k1', location: 'header' } },
    },
  };

  test('are encrypted (tool-wide and per endpoint) and decrypted for use only', () => {
    const { parameters, changed } = encryptToolParameters(params);
    expect(changed).toBe(true);
    expect(parameters.authentication.token).toBe('enc:plain-token');
    expect(parameters.endpoints.orders.authentication.key_value).toBe('enc:k1');
    expect(parameters.endpoints.orders.authentication.key_name).toBe('X-Key');
    expect(hasPlaintextSecrets(parameters)).toBe(false);
    expect(decryptAuth(parameters.endpoints.orders.authentication).key_value).toBe('k1');
  });

  test('re-encrypting is a no-op (safe for re-saves)', () => {
    const once = encryptToolParameters(params).parameters;
    const twice = encryptToolParameters(once);
    expect(twice.changed).toBe(false);
    expect(twice.parameters.authentication.token).toBe('enc:plain-token');
  });

  test('the startup migration drops the old cross-tenant participants index, once', async () => {
    const mongoose = require('mongoose');
    const { dropLegacyParticipantIndex } = require('../src/services/startupMigrations');
    let indexes = [
      { name: '_id_', key: { _id: 1 } },
      { name: 'campaign_key_1_phone_1', key: { campaign_key: 1, phone: 1 }, unique: true },
      { name: 'organization_1_project_1_campaign_key_1_phone_1', key: { organization: 1, project: 1, campaign_key: 1, phone: 1 }, unique: true },
    ];
    const dropIndex = jest.fn(async name => { indexes = indexes.filter(i => i.name !== name); });
    const spy = jest.spyOn(mongoose.connection, 'collection').mockReturnValue({ indexes: async () => indexes, dropIndex });
    try {
      expect(await dropLegacyParticipantIndex()).toBe(true);
      expect(dropIndex).toHaveBeenCalledWith('campaign_key_1_phone_1');
      expect(await dropLegacyParticipantIndex()).toBe(false);
      expect(dropIndex).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('the startup migration drops the legacy { project, name, language } template indexes', async () => {
    const mongoose = require('mongoose');
    const { dropLegacyTemplateIndexes } = require('../src/services/startupMigrations');
    let indexes = [
      { name: '_id_', key: { _id: 1 } },
      { name: 'project_1_name_1_language_1', key: { project: 1, name: 1, language: 1 }, unique: true },
      { name: 'project_1', key: { project: 1 } },
      { name: 'agent_1_name_1_language_1', key: { agent: 1, name: 1, language: 1 }, unique: true },
    ];
    const dropIndex = jest.fn(async name => { indexes = indexes.filter(i => i.name !== name); });
    const spy = jest.spyOn(mongoose.connection, 'collection').mockReturnValue({ indexes: async () => indexes, dropIndex });
    try {
      expect(await dropLegacyTemplateIndexes()).toEqual(['project_1_name_1_language_1', 'project_1']);
      expect(indexes.map(i => i.name)).toEqual(['_id_', 'agent_1_name_1_language_1']);
      expect(await dropLegacyTemplateIndexes()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test('the startup migration encrypts stored plaintext secrets, only if the agent is unchanged', async () => {
    const mongoose = require('mongoose');
    const { encryptPlaintextToolSecrets } = require('../src/services/toolSecretsMigration');
    const stored = [
      { _id: 'a1', name: 'plain', tools: [{ name: 'api_caller', parameters: params }, { name: 'web_search', parameters: { token: 'x' } }] },
      { _id: 'a2', name: 'done', tools: [{ name: 'api_caller', parameters: encryptToolParameters(params).parameters }] },
      { _id: 'a3', name: 'edited meanwhile', tools: [{ name: 'api_caller', parameters: params }] },
    ];
    const updateOne = jest.fn(async filter => ({ modifiedCount: filter._id === 'a3' ? 0 : 1 }));
    const spy = jest.spyOn(mongoose.connection, 'collection').mockReturnValue({
      find: () => (async function* () { yield* stored; })(),
      updateOne,
    });
    try {
      const result = await encryptPlaintextToolSecrets({ log: () => {} });
      expect(result).toEqual({ scanned: 3, migrated: 1 });
      expect(updateOne).toHaveBeenCalledTimes(2); // a2 is already encrypted
      const [filter, update] = updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: 'a1', tools: stored[0].tools });
      expect(update.$set.tools[0].parameters.authentication.token).toBe('enc:plain-token');
      expect(update.$set.tools[1]).toBe(stored[0].tools[1]); // other tools untouched

      updateOne.mockClear();
      expect(await encryptPlaintextToolSecrets({ dryRun: true, log: () => {} })).toEqual({ scanned: 3, migrated: 2 });
      expect(updateOne).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('api_caller TLS', () => {
  test('certificates are verified unless allow_insecure_tls is set explicitly', () => {
    const source = require('fs').readFileSync(require.resolve('../src/services/toolService'), 'utf8');
    expect(source).not.toMatch(/rejectUnauthorized:\s*false/);
    expect(source).toMatch(/rejectUnauthorized: !allowInsecureTls/);
  });
});
