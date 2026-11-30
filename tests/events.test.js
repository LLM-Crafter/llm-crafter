'use strict';

/**
 * Item 8 — event store and signed webhook delivery (with retries and dedup).
 */

// The test webhook receiver listens on localhost over http
process.env.CONNECTOR_ALLOW_PRIVATE_NETWORKS = 'true';
process.env.ALLOW_INSECURE_HTTP_ENDPOINTS = 'true';

jest.mock('../src/utils/encryption', () => ({
  isEncrypted: v => typeof v === 'string' && v.startsWith('enc:'),
  decrypt: v => v.replace(/^enc:/, ''),
  encrypt: v => `enc:${v}`,
}));
jest.mock('../src/models/Event', () => require('./support/fakeModel').fakeModel('Event'));
jest.mock('../src/models/WebhookSubscription', () => require('./support/fakeModel').fakeModel('WebhookSubscription'));
jest.mock('../src/services/jobQueueService', () => ({ enqueue: jest.fn(async () => ({})), runWorker: jest.fn() }));

const http = require('http');
const Event = require('../src/models/Event');
const WebhookSubscription = require('../src/models/WebhookSubscription');
const jobQueue = require('../src/services/jobQueueService');
const eventService = require('../src/services/eventService');
const { verifySignature } = require('../src/utils/webhookSigning');

let server;
let url;
let received = [];
let answer = 200;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = answer;
      res.end('ok');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/hook`;
});
afterAll(async () => new Promise(r => server.close(r)));

beforeEach(() => {
  jest.clearAllMocks();
  Event.reset();
  WebhookSubscription.reset();
  received = [];
  answer = 200;
  WebhookSubscription.seed(
    { _id: 'sub-all', organization: 'org-1', project: null, url, secret: 'enc:whsec_test', active: true, event_types: ['*'], agents: [], stats: {} },
    { _id: 'sub-outbound', organization: 'org-1', project: 'p-1', url, secret: 'enc:whsec_test', active: true, event_types: ['outbound.*'], agents: [], stats: {} },
    { _id: 'sub-other-org', organization: 'org-2', project: null, url, secret: 'enc:x', active: true, event_types: ['*'], agents: [], stats: {} }
  );
});

test('emit stores the event once and queues one delivery per matching subscription', async () => {
  const ctx = { organization: 'org-1', project: 'p-1', agent: 'agent-1', participant: 'part-1', data: { source: 'keyword:PARAR' }, dedupKey: 'opt_out:whatsapp:wamid.1' };
  const event = await eventService.emit('opt_out', ctx);
  expect(event.type).toBe('opt_out');
  expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
  expect(jobQueue.enqueue).toHaveBeenCalledWith('event_delivery', { event_id: event._id, subscription_id: 'sub-all' }, expect.objectContaining({ dedupKey: `${event._id}:sub-all` }));

  // emitting again with the same dedup key: no second event
  Event.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
  expect(await eventService.emit('opt_out', ctx)).toBeNull();
  expect(Event.docs).toHaveLength(1);
});

test('type filters with prefix wildcards', async () => {
  await eventService.emit('outbound.delivered', { organization: 'org-1', project: 'p-1', data: {} });
  const subs = jobQueue.enqueue.mock.calls.map(c => c[1].subscription_id).sort();
  expect(subs).toEqual(['sub-all', 'sub-outbound']);
  expect(eventService.typeMatches(['outbound.*'], 'outbound_send.status_changed')).toBe(false);
});

test('delivery is signed (timestamp + raw body) and carries the event ID', async () => {
  const event = await eventService.emit('flow.completed', { organization: 'org-1', project: 'p-1', flow: 'f1', flow_version: 3, conversation: 'c1', data: { node: 'end' } });
  await eventService.deliver({ event_id: event._id, subscription_id: 'sub-all' }, { attempts: 1 });
  expect(received).toHaveLength(1);
  const { headers, body } = received[0];
  expect(headers['x-crafter-event-id']).toBe(event._id);
  expect(headers['x-crafter-event-type']).toBe('flow.completed');
  const verdict = verifySignature({ secrets: ['whsec_test'], timestamp: headers['x-crafter-timestamp'], signature: headers['x-crafter-signature'], rawBody: body });
  expect(verdict.ok).toBe(true);
  expect(JSON.parse(body)).toMatchObject({ id: event._id, type: 'flow.completed', flow_id: 'f1', flow_version: 3, conversation_id: 'c1', data: { node: 'end' } });
  expect(WebhookSubscription.docs[0].stats.delivered).toBe(1);
});

test('non-2xx answers throw so the job queue retries; 410 disables the subscription', async () => {
  const event = await eventService.emit('message.in', { organization: 'org-1', data: {} });
  answer = 500;
  await expect(eventService.deliver({ event_id: event._id, subscription_id: 'sub-all' }, { attempts: 1 })).rejects.toThrow('HTTP 500');
  expect(WebhookSubscription.docs[0].stats).toMatchObject({ failed: 1, consecutive_failures: 1 });
  answer = 410;
  await expect(eventService.deliver({ event_id: event._id, subscription_id: 'sub-all' }, { attempts: 2 })).rejects.toMatchObject({ permanent: true });
  expect(WebhookSubscription.docs[0].active).toBe(false);
});

test('the participant timeline lists events in order', async () => {
  await eventService.emit('consent.accepted', { organization: 'org-1', participant: 'part-1', occurred_at: new Date('2026-07-01T10:00:00Z') });
  await eventService.emit('media.received', { organization: 'org-1', participant: 'part-1', occurred_at: new Date('2026-07-01T10:05:00Z') });
  const timeline = await eventService.list({ organization: 'org-1', participant: 'part-1' });
  expect(timeline.map(e => e.type)).toEqual(['consent.accepted', 'media.received']);
});
