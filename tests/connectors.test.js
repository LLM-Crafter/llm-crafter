'use strict';

/**
 * Item 3 — connectors against a mock outside API (tests/support/mockOutsideApi.js):
 * OAuth2 client credentials (JWT access tokens) with caching and refresh,
 * multipart file upload, response/error mapping, retries, timeouts, URL safety.
 */

process.env.CONNECTOR_ALLOW_PRIVATE_NETWORKS = 'true';
process.env.ALLOW_INSECURE_HTTP_ENDPOINTS = 'true';

jest.mock('../src/utils/encryption', () => ({
  isEncrypted: value => typeof value === 'string' && value.startsWith('enc:'),
  decrypt: value => value.replace(/^enc:/, ''),
  encrypt: value => `enc:${value}`,
}));
jest.mock('../src/models/Connector', () => require('./support/fakeModel').fakeModel('Connector'));
jest.mock('../src/services/eventService', () => ({ emitSafe: jest.fn(), emit: jest.fn() }));

const Connector = require('../src/models/Connector');
const connectorService = require('../src/services/connectors/connectorService');
const tokenProvider = require('../src/services/connectors/tokenProvider');
const jsonPath = require('../src/utils/jsonPath');
const { createMockOutsideApi } = require('./support/mockOutsideApi');

const api = createMockOutsideApi();
let connector;

const pdf = { buffer: Buffer.from('%PDF-1.4 certificate 42'), mime_type: 'application/pdf', filename: 'entry.pdf' };
const resolveMedia = async () => pdf;

beforeAll(async () => {
  await api.start();
});
afterAll(async () => {
  await api.stop();
});
beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  tokenProvider._clearMemory();
  Connector.reset();
  api.state.failNext = 0;
  api.state.slowMs = 0;
  api.state.uploads.length = 0;
  api.state.documents = {};
  api.state.idempotencyKeys.clear();
  connector = Connector.seed({ _id: 'conn-1', organization: 'org-1', project: 'p-1', ...api.connector(), health: {} })[0];
  connector = Connector.docs[0];
});
afterEach(() => jest.restoreAllMocks());

describe('OAuth2 client credentials (JWT access tokens)', () => {
  test('gets a token, caches it, and stores it encrypted', async () => {
    const before = api.state.tokensIssued;
    const first = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    const second = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(api.state.tokensIssued - before).toBe(1);
    expect(Connector.updateOne).toHaveBeenCalledWith(
      { _id: 'conn-1' },
      { $set: expect.objectContaining({ 'token_cache.access_token': expect.stringMatching(/^enc:/) }) }
    );
  });

  test('refreshes the token when the API answers 401, then succeeds', async () => {
    await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    const issued = api.state.tokensIssued;
    api.revokeTokens();
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(res.ok).toBe(true);
    expect(api.state.tokensIssued).toBe(issued + 1);
  });

  test('refreshes before expiry', async () => {
    api.state.tokenTtlSec = 30; // shorter than the 60 s refresh skew
    await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    const issued = api.state.tokensIssued;
    await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(api.state.tokensIssued).toBe(issued + 1);
    api.state.tokenTtlSec = 3600;
  });

  test('wrong client credentials → auth error, no API call', async () => {
    connector.auth.client_secret = 'wrong';
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(res.ok).toBe(false);
    expect(res.error.type).toBe('auth');
  });

  test('concurrent requests share one token fetch', async () => {
    const before = api.state.tokensIssued;
    await Promise.all([1, 2, 3, 4].map(() => connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' })));
    expect(api.state.tokensIssued - before).toBe(1);
  });

  test('self-signed JWT auth signs iss/sub/aud/exp', () => {
    const jwt = require('jsonwebtoken');
    const { token } = tokenProvider.signJwt({ jwt_algorithm: 'HS256', secret: 's3cret', issuer: 'crafter', subject: 'campaigns', jwt_audience: 'club', ttl_seconds: 120, claims: { tenant: 't1' } });
    const claims = jwt.verify(token, 's3cret', { audience: 'club', issuer: 'crafter' });
    expect(claims).toMatchObject({ sub: 'campaigns', tenant: 't1' });
    expect(claims.exp - claims.iat).toBe(120);
  });
});

describe('actions', () => {
  test('multipart upload of a stored file, reply mapped to variables', async () => {
    const res = await connectorService.executeAction(
      connector,
      'submit_document',
      { phone: '+447700900001', file: 'media-1', campaign: 'PHOTO27', kind: 'contest_entry' },
      { resolveMedia, headers: { 'Idempotency-Key': 'crafter-conv-1-x' } }
    );
    expect(res).toMatchObject({ ok: true, branch: 'success', status: 201, outputs: { document_ref: 'DOC-1', document_status: 'pending' } });
    expect(api.state.uploads[0]).toMatchObject({
      phone: '+447700900001',
      field: 'file',
      mimetype: 'application/pdf',
      originalname: 'entry.pdf',
      size: pdf.buffer.length,
      body: { campaign: 'PHOTO27', kind: 'contest_entry' },
      idempotencyKey: 'crafter-conv-1-x',
    });
  });

  test('error mapping → flow branches (409 duplicate, 422 UNREADABLE)', async () => {
    const inputs = { phone: '+447700900001', file: 'm', campaign: 'C', kind: 'contest_entry' };
    await connectorService.executeAction(connector, 'submit_document', inputs, { resolveMedia });
    const dup = await connectorService.executeAction(connector, 'submit_document', inputs, { resolveMedia });
    expect(dup).toMatchObject({ ok: false, branch: 'duplicate', status: 409 });

    const unreadable = await connectorService.executeAction(connector, 'submit_document', inputs, {
      resolveMedia: async () => ({ buffer: Buffer.from('UNREADABLE scan'), mime_type: 'image/jpeg', filename: 'x.jpg' }),
    });
    expect(unreadable).toMatchObject({ ok: false, branch: 'unreadable', status: 422 });
  });

  test('retries 503 with backoff', async () => {
    api.state.failNext = 1;
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(2);
  });

  test('gives up after max attempts → error branch', async () => {
    api.state.failNext = 5;
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(res).toMatchObject({ ok: false, branch: 'error', status: 503, attempts: 2 });
  });

  test('timeout → timeout branch', async () => {
    await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' }); // warm the token
    api.state.slowMs = 300;
    connector.actions.find(a => a.name === 'get_status').timeout_ms = 100;
    connector.retry = { max_attempts: 1 };
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(res).toMatchObject({ ok: false, branch: 'timeout' });
  });

  test('path placeholders are URL-encoded and required inputs are checked', async () => {
    const res = await connectorService.executeAction(connector, 'get_status', {});
    expect(res.error).toMatchObject({ type: 'validation' });
    const ok = await connectorService.executeAction(connector, 'get_status', { phone: '+44 77' });
    expect(ok.request.url).toContain('/members/%2B44%2077/status');
  });

  test('preview builds the request without calling the API, secrets masked', async () => {
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' }, { send: false });
    expect(res.branch).toBe('preview');
    expect(res.request.method).toBe('GET');
    expect(JSON.stringify(res.request)).not.toContain('test-secret');
  });

  test('success_statuses lets a 404 be a normal answer (no consent yet)', async () => {
    const res = await connectorService.executeAction(connector, 'check_consent', { phone: '+447700900009' });
    expect(res).toMatchObject({ ok: true, status: 404, outputs: { consent_accepted: false } });
  });

  test('health is recorded', async () => {
    await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(Connector.updateOne).toHaveBeenCalledWith({ _id: 'conn-1' }, { $set: expect.objectContaining({ 'health.status': 'healthy', 'health.last_action': 'get_status' }) });
  });

  test('private networks are blocked unless allowed', async () => {
    process.env.CONNECTOR_ALLOW_PRIVATE_NETWORKS = 'false';
    const res = await connectorService.executeAction(connector, 'get_status', { phone: '+447700900001' });
    expect(res.error.type).toBe('unsafe_url');
    process.env.CONNECTOR_ALLOW_PRIVATE_NETWORKS = 'true';
  });

  test('actions that send files can never be AI tools', () => {
    const submit = connectorService.findAction(connector, 'submit_document');
    expect(connectorService.actionAllowedForAi({ ...submit, ai_tool: { enabled: true } })).toBe(false);
    expect(connectorService.actionAllowedForAi(connectorService.findAction(connector, 'get_progress'))).toBe(true);
    const tool = connectorService.actionAsTool(connector, connectorService.findAction(connector, 'get_progress'), 'get_progress');
    expect(tool.parameters.properties.phone).toBeDefined();
  });
});

describe('JSONPath', () => {
  const doc = { a: { b: [{ id: 1, s: 'x' }, { id: 2, s: 'y' }] }, 'odd key': 5 };
  test.each([
    ['$.a.b[0].id', 1],
    ['a.b[1].s', 'y'],
    ['$.a.b[-1].id', 2],
    ['$.a.b.length', 2],
    ["$['odd key']", 5],
    ['$.missing.x', undefined],
  ])('%s', (path, expected) => expect(jsonPath.query(doc, path)).toEqual(expected));
  test('wildcards and recursive descent return arrays', () => {
    expect(jsonPath.query(doc, '$.a.b[*].id')).toEqual([1, 2]);
    expect(jsonPath.query(doc, '$..s')).toEqual(['x', 'y']);
  });
  test('invalid paths throw', () => expect(() => jsonPath.assertValid('$.a[')).toThrow());
});
