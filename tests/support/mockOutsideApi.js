'use strict';

/**
 * Mock of an outside members API (the example connector in
 * docs/examples/campaign/club-api-connector.json), for connector, flow and
 * outbound tests. Starts on a random local port.
 *
 *   POST /oauth/token                         client credentials (Basic auth) → JWT access token
 *   GET  /v1/members/:phone/consent      { accepted, terms_version }
 *   POST /v1/members/:phone/consent
 *   POST /v1/members/:phone/documents    multipart (field "file") → 201 { id, status } | 409 | 422 UNREADABLE
 *   GET  /v1/members/:phone/documents    { validated:[], pending:[], rejected:[], total }
 *   GET  /v1/members/:phone/status       { points, goal, documents }
 *   GET  /v1/members/:phone/progress     { regions:[{name,done,goal,complete}], completed }
 *   POST /v1/members/points:batch        { results:[{ phone, points, goal }] }
 *
 * Knobs (mock.state): failNext (503 count), slowMs, revokeTokens(), tokenTtlSec.
 */

const http = require('http');
const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');

const CLIENT_ID = 'crafter-test';
const CLIENT_SECRET = 'test-secret';
const SIGNING_KEY = 'mock-api-signing-key';

function createMockOutsideApi() {
  const app = express();
  const upload = multer({ storage: multer.memoryStorage() });
  const state = {
    tokensIssued: 0,
    revokedBefore: 0,
    tokenTtlSec: 3600,
    failNext: 0,
    slowMs: 0,
    requests: [],
    uploads: [],
    consents: {},
    documents: {}, // phone → [{ id, sha, status, reason, date }]
    points: {},
    progress: {},
    idempotencyKeys: new Set(),
  };

  app.use((req, _res, next) => {
    state.requests.push({ method: req.method, path: req.path, headers: req.headers });
    next();
  });
  app.use(async (req, res, next) => {
    if (state.slowMs) await new Promise(r => setTimeout(r, state.slowMs));
    if (req.path !== '/oauth/token' && state.failNext > 0) {
      state.failNext--;
      return res.status(503).json({ error: 'unavailable' });
    }
    return next();
  });

  app.post('/oauth/token', express.urlencoded({ extended: false }), (req, res) => {
    const auth = req.headers.authorization || '';
    const [id, secret] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
    if (req.body.grant_type !== 'client_credentials' || id !== CLIENT_ID || secret !== CLIENT_SECRET) {
      return res.status(401).json({ error: 'invalid_client' });
    }
    state.tokensIssued++;
    const token = jwt.sign({ sub: id, scope: req.body.scope || '', n: state.tokensIssued }, SIGNING_KEY, { expiresIn: state.tokenTtlSec });
    return res.json({ access_token: token, token_type: 'Bearer', expires_in: state.tokenTtlSec });
  });

  const requireToken = (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    try {
      const claims = jwt.verify(token, SIGNING_KEY);
      if (claims.n <= state.revokedBefore) return res.status(401).json({ error: 'token_revoked' });
      req.claims = claims;
      return next();
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
  };

  const v1 = express.Router();
  v1.use(requireToken);
  v1.get('/members/:phone/consent', (req, res) => {
    const c = state.consents[req.params.phone];
    if (!c) return res.status(404).json({ accepted: false });
    return res.json({ accepted: true, terms_version: c.terms_version });
  });
  v1.post('/members/:phone/consent', express.json(), (req, res) => {
    state.consents[req.params.phone] = { terms_version: req.body.terms_version, at: new Date() };
    res.status(201).json({ ok: true });
  });
  v1.post('/members/:phone/documents', upload.single('file'), (req, res) => {
    const key = req.headers['idempotency-key'];
    if (key && state.idempotencyKeys.has(key)) return res.status(200).json(state.uploads.find(u => u.idempotencyKey === key)?.reply || {});
    if (!req.file) return res.status(400).json({ error: 'file required' });
    const sha = require('crypto').createHash('sha1').update(req.file.buffer).digest('hex');
    const list = (state.documents[req.params.phone] = state.documents[req.params.phone] || []);
    if (list.some(d => d.sha === sha)) return res.status(409).json({ code: 'DUPLICATE' });
    if (req.file.buffer.toString().includes('UNREADABLE')) return res.status(422).json({ code: 'UNREADABLE' });
    const doc = { id: `DOC-${list.length + 1}`, sha, status: 'pending', reason: null, date: '2027-06-01' };
    list.push(doc);
    const reply = { id: doc.id, status: doc.status };
    state.uploads.push({ phone: req.params.phone, field: req.file.fieldname, mimetype: req.file.mimetype, originalname: req.file.originalname, size: req.file.size, body: req.body, idempotencyKey: key, reply });
    if (key) state.idempotencyKeys.add(key);
    return res.status(201).json(reply);
  });
  v1.get('/members/:phone/documents', (req, res) => {
    const list = state.documents[req.params.phone] || [];
    const pick = s => list.filter(d => d.status === s).map(d => ({ reference: d.id, date: d.date, reason: d.reason }));
    res.json({ validated: pick('validated'), pending: pick('pending'), rejected: pick('rejected'), total: list.length });
  });
  v1.get('/members/:phone/status', (req, res) => {
    const list = state.documents[req.params.phone] || [];
    const p = state.points[req.params.phone] || { points: 0, goal: 10 };
    res.json({ ...p, documents: { validated: list.filter(d => d.status === 'validated').length, pending: list.filter(d => d.status === 'pending').length } });
  });
  v1.get('/members/:phone/progress', (req, res) => {
    res.json(state.progress[req.params.phone] || { regions: [{ name: 'North Ridge', done: 2, goal: 3, complete: false }, { name: 'Lakeside', done: 3, goal: 3, complete: true }], completed: 1 });
  });
  v1.post('/members/points:batch', express.json(), (req, res) => {
    res.json({ results: (req.body.phones || []).map(phone => ({ phone, ...(state.points[phone] || { points: 0, goal: 10 }) })) });
  });
  app.use('/v1', v1);

  /**
   * Manual checks: validate / reject a document and tell Crafter through the
   * connector's inbound trigger (signed with the inbound secret).
   *   POST /admin/documents/:docId/status  { status: 'validated'|'rejected', reason?, points?, goal?, new_event? }
   * Needs state.trigger = { url, secret, agentId } (see docs/campaign-manual-checks.md).
   */
  app.post('/admin/documents/:docId/status', express.json(), async (req, res) => {
    const entry = Object.entries(state.documents).find(([, list]) => list.some(d => d.id === req.params.docId));
    if (!entry) return res.status(404).json({ error: 'unknown document' });
    const [phone, list] = entry;
    const doc = list.find(d => d.id === req.params.docId);
    doc.status = req.body.status || 'validated';
    doc.reason = req.body.reason || null;
    if (req.body.points !== undefined) state.points[phone] = { points: req.body.points, goal: req.body.goal ?? 10 };
    if (!state.trigger?.url) return res.json({ document: doc, trigger: 'not configured' });
    const payload = JSON.stringify({
      // Same document + status → same event ID, so repeating the call tests Crafter's dedup;
      // pass { "new_event": true } to force a fresh event
      id: `evt-${doc.id}-${doc.status}${req.body.new_event ? `-${Date.now()}` : ''}`,
      event: 'document_status_changed',
      agent_id: state.trigger.agentId || undefined,
      member: { phone, ...(state.points[phone] || {}) },
      document: { id: doc.id, status: doc.status, reason: doc.reason },
    });
    const { signPayload } = require('../../src/utils/webhookSigning');
    const response = await fetch(state.trigger.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPayload(state.trigger.secret, payload) },
      body: payload,
    });
    return res.json({ document: doc, trigger: { status: response.status, body: await response.json().catch(() => null) } });
  });
  // Fault injection for the manual checks (token refresh, crash mid-call, retries)
  app.post('/admin/revoke-tokens', (_req, res) => {
    state.revokedBefore = state.tokensIssued;
    res.json({ revoked_through: state.revokedBefore });
  });
  app.post('/admin/slow', express.json(), (req, res) => {
    state.slowMs = Number(req.body?.ms) || 0;
    res.json({ slow_ms: state.slowMs });
  });
  app.post('/admin/fail-next', express.json(), (req, res) => {
    state.failNext = Number(req.body?.count) || 0;
    res.json({ fail_next: state.failNext });
  });
  app.get('/admin/state', (_req, res) => res.json({ documents: state.documents, consents: state.consents, points: state.points, uploads: state.uploads.map(u => ({ ...u, idempotencyKey: undefined })) }));

  const server = http.createServer(app);
  return {
    state,
    app,
    async start() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      this.url = `http://127.0.0.1:${server.address().port}`;
      return this.url;
    },
    async stop() {
      await new Promise(resolve => server.close(resolve));
    },
    revokeTokens() {
      state.revokedBefore = state.tokensIssued;
    },
    /** Connector definition (like the docs example) pointed at this server. */
    connector(overrides = {}) {
      const def = JSON.parse(JSON.stringify(require('../../docs/examples/campaign/club-api-connector.json')));
      def.base_url = `${this.url}/v1`;
      def.auth.token_url = `${this.url}/oauth/token`;
      def.auth.client_id = CLIENT_ID;
      def.auth.client_secret = CLIENT_SECRET;
      def.retry = { max_attempts: 2, backoff_ms: 10 };
      return { ...def, ...overrides };
    },
  };
}

module.exports = { createMockOutsideApi, CLIENT_ID, CLIENT_SECRET };
