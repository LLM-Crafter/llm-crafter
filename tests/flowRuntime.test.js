'use strict';

/**
 * Durable flow processing: a message is applied
 * once, an outside call is not repeated after a crash, the outbox sends each
 * message once and reconciles sends interrupted by a crash.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key';

const mockFake = name => require('./support/fakeModel').fakeModel(name);
jest.mock('../src/models/Conversation', () => mockFake('Conversation'));
jest.mock('../src/models/Flow', () => mockFake('Flow'));
jest.mock('../src/models/FlowVersion', () => mockFake('FlowVersion'));
jest.mock('../src/models/Connector', () => mockFake('Connector'));
jest.mock('../src/models/Participant', () => mockFake('Participant'));
jest.mock('../src/models/ParticipantDocument', () => mockFake('ParticipantDocument'));
jest.mock('../src/models/MediaAsset', () => mockFake('MediaAsset'));
jest.mock('../src/models/MessageDelivery', () => mockFake('MessageDelivery'));
jest.mock('../src/models/JobQueue', () => mockFake('JobQueue'));
jest.mock('../src/models/Agent', () => mockFake('Agent'));
jest.mock('../src/services/jobQueueService', () => ({ enqueue: jest.fn(async () => ({})), runWorker: jest.fn() }));
jest.mock('../src/services/distributedLockService', () => ({ withLock: jest.fn(async (key, ttl, fn) => fn()) }));
jest.mock('../src/services/eventService', () => ({ emit: jest.fn(async () => ({})), emitSafe: jest.fn(async () => ({})) }));
jest.mock('../src/services/mediaAssetService', () => ({ deleteAsset: jest.fn(async () => true), getContent: jest.fn(async () => ({ buffer: Buffer.from('img'), mime_type: 'image/jpeg', filename: 'r.jpg' })) }));
jest.mock('../src/services/channelOrchestrator', () => ({
  initializeChannelsForAgent: jest.fn(),
  getChannelService: jest.fn(),
  _recordOutboundMessageIds: jest.fn(),
}));

const Conversation = require('../src/models/Conversation');
const Flow = require('../src/models/Flow');
const FlowVersion = require('../src/models/FlowVersion');
const Connector = require('../src/models/Connector');
const Participant = require('../src/models/Participant');
const ParticipantDocument = require('../src/models/ParticipantDocument');
const MediaAsset = require('../src/models/MediaAsset');
const MessageDelivery = require('../src/models/MessageDelivery');
const Agent = require('../src/models/Agent');
const jobQueue = require('../src/services/jobQueueService');
const eventService = require('../src/services/eventService');
const mediaAssetService = require('../src/services/mediaAssetService');
const channelOrchestrator = require('../src/services/channelOrchestrator');
const connectorService = require('../src/services/connectors/connectorService');
const flowRuntime = require('../src/services/flow/flowRuntime');
const { VERIFIED_CHANNEL } = require('../src/utils/verifiedChannel');
const contest = require('../docs/examples/campaign/flow-photo-contest.json');

const agent = { _id: 'agent-1', organization: 'org-1', project: 'p-1', type: 'flow', flow_config: { flow_id: 'flow-1' } };
const MEDIA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
// Turns delivered by the channel orchestrator carry the verified-channel marker
const ctx = (messageId, extra = {}) => ({
  [VERIFIED_CHANNEL]: 'whatsapp',
  channel: 'whatsapp',
  channel_metadata: { whatsapp: { phone_number: '447700900001', wa_id: '447700900001' } },
  channel_info_for_message: { channel: 'whatsapp', message_id: messageId, ...(extra.media ? { media: extra.media } : {}) },
  ...extra.ctx,
});
const turn = (text, messageId, extra = {}) =>
  flowRuntime.handleChatTurn({ agent, conversation: { _id: 'conv-1' }, userMessage: text, dynamicContext: ctx(messageId, extra) });
const tap = (id, messageId) => turn('', messageId, { ctx: { channel_metadata: { whatsapp: { phone_number: '447700900001', reply: { type: 'list_reply', id, title: id } } } } });
const conv = () => Conversation.docs[0];

let realNow;
beforeAll(() => {
  realNow = Date.now;
  // Inside the campaign dates
  jest.useFakeTimers({ now: new Date('2027-07-15T10:00:00Z'), doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'] });
});
afterAll(() => {
  jest.useRealTimers();
  Date.now = realNow;
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  for (const m of [Conversation, Flow, FlowVersion, Connector, Participant, ParticipantDocument, MediaAsset, MessageDelivery, Agent]) m.reset();
  Agent.seed({ ...agent });
  Flow.seed({ _id: 'flow-1', organization: 'org-1', project: 'p-1', published_version: 1 });
  FlowVersion.seed({ flow: 'flow-1', version: 1, definition: contest });
  Connector.seed({ _id: 'conn-1', organization: 'org-1', project: 'p-1', name: 'club_api', actions: [] });
  MediaAsset.seed({ _id: MEDIA, organization: 'org-1', type: 'image', mime_type: 'image/jpeg' });
  Conversation.seed({
    _id: 'conv-1',
    agent: 'agent-1',
    channel: 'whatsapp',
    user_identifier: '447700900001',
    channel_metadata: { whatsapp: { phone_number: '447700900001' } },
    status: 'agent_controlled',
    messages: [],
    metadata: {},
    gdpr: {},
    flow_state: { outbox: [], outbox_seq: 0, processed_message_ids: [], turn_cache: {} },
  });
  jest.spyOn(connectorService, 'executeAction').mockImplementation(async (connector, action) => {
    if (action === 'check_consent') return { ok: true, status: 404, data: { accepted: false }, outputs: { consent_accepted: false } };
    if (action === 'submit_document') return { ok: true, branch: 'success', status: 201, data: { id: 'DOC-1' }, outputs: { document_ref: 'DOC-1', document_status: 'pending' } };
    return { ok: true, branch: 'success', status: 200, data: {}, outputs: {} };
  });
});
afterEach(() => jest.restoreAllMocks());

async function toAskEntry() {
  await turn('hi', 'wamid.1');
  await tap('accept_terms', 'wamid.2');
  await tap('send_entry', 'wamid.3');
}

test('a turn stores the user message, replies, state and outbox in one write, then queues delivery', async () => {
  const result = await turn('hi', 'wamid.1');
  expect(result.flow_messages[0].type).toBe('buttons');
  const c = conv();
  expect(c.messages.map(m => m.role)).toEqual(['user', 'assistant']);
  expect(c.messages[1].metadata).toMatchObject({ kind: 'flow', outbox_id: 'flow:conv-1:1' });
  expect(c.flow_state).toMatchObject({ current_node: 'consent', flow_version: 1, outbox_seq: 1, processed_message_ids: ['wamid.1'], pending_effects: null });
  expect(c.flow_state.outbox).toEqual([expect.objectContaining({ id: 'flow:conv-1:1', status: 'pending' })]);
  expect(c.participant).toBeDefined();
  expect(jobQueue.enqueue).toHaveBeenCalledWith('flow_outbox', { conversation_id: 'conv-1' }, expect.objectContaining({ dedupKey: 'conv-1:1', partition: 'outbox:conv-1' }));
  expect(eventService.emit).toHaveBeenCalledWith('message.in', expect.objectContaining({ dedupKey: 'conv-1:wamid.1:message.in' }));
});

test('a redelivered message is not applied again', async () => {
  await turn('hi', 'wamid.1');
  const again = await turn('hi', 'wamid.1');
  expect(again.duplicate).toBe(true);
  expect(conv().messages).toHaveLength(2);
  expect(conv().flow_state.outbox).toHaveLength(1);
});

test('crash after the outside API call but before the save: the retry does not call the API again', async () => {
  await toAskEntry();
  const realUpdate = Conversation.updateOne.getMockImplementation();
  let crashed = false;
  Conversation.updateOne.mockImplementation(async (filter, update, opts) => {
    if (!crashed && update.$set && 'flow_state.pending_effects' in update.$set && update.$set['flow_state.pending_effects']) {
      crashed = true;
      throw new Error('process killed');
    }
    return realUpdate(filter, update, opts);
  });

  const media = [{ file_id: MEDIA, type: 'image', mime_type: 'image/jpeg', file_size: 1000 }];
  await expect(turn('', 'wamid.4', { media })).rejects.toThrow('process killed');
  const submits = () => connectorService.executeAction.mock.calls.filter(c => c[1] === 'submit_document').length;
  expect(submits()).toBe(1);
  // the outside reply was kept the moment it arrived
  expect(Object.keys(conv().flow_state.turn_cache).some(k => k.includes('submit_entry'))).toBe(true);

  const retried = await turn('', 'wamid.4', { media });
  expect(submits()).toBe(1);
  expect(retried.response).toContain('DOC-1');
  expect(ParticipantDocument.docs).toHaveLength(1);
  expect(ParticipantDocument.docs[0]).toMatchObject({ external_ref: 'DOC-1', media: MEDIA, status: 'pending' });
  expect(conv().flow_state.turn_cache).toEqual({});
  // the idempotency key the outside API can use to drop a repeated upload
  const opts = connectorService.executeAction.mock.calls.find(c => c[1] === 'submit_document')[3];
  expect(opts.headers['Idempotency-Key']).toMatch(/^crafter-conv-1-wamid_4\|submit_entry\|call\|1/);
});

test('side effects interrupted after the save are applied by the retry, once', async () => {
  await toAskEntry();
  let failed = false;
  const realUpdate = ParticipantDocument.updateOne.getMockImplementation();
  ParticipantDocument.updateOne.mockImplementation(async (...args) => {
    if (!failed) {
      failed = true;
      throw new Error('db hiccup');
    }
    return realUpdate(...args);
  });
  const media = [{ file_id: MEDIA, type: 'image', mime_type: 'image/jpeg', file_size: 1000 }];
  await expect(turn('', 'wamid.4', { media })).rejects.toThrow('db hiccup');
  expect(conv().flow_state.pending_effects).toBeTruthy();
  const again = await turn('', 'wamid.4', { media });
  expect(again.duplicate).toBe(true);
  expect(ParticipantDocument.docs).toHaveLength(1);
  expect(conv().flow_state.pending_effects).toBeNull();
  // delete after forwarding (flow media.delete_after_forward)
  expect(mediaAssetService.deleteAsset).toHaveBeenCalledWith(MEDIA, 'deleted_after_forward');
});

describe('outbox delivery', () => {
  let service;
  beforeEach(() => {
    let n = 0;
    service = { sendFlowMessage: jest.fn(async () => ({ message_id: `wamid.OUT${++n}` })) };
    channelOrchestrator.getChannelService.mockReturnValue(service);
  });

  test('sends pending messages in order, each once, with the outbox ID as callback data', async () => {
    await turn('hi', 'wamid.1');
    await tap('accept_terms', 'wamid.2');
    await flowRuntime.sendOutbox({ conversation_id: 'conv-1' });
    expect(service.sendFlowMessage.mock.calls.map(c => c[2].callbackData)).toEqual(['flow:conv-1:1', 'flow:conv-1:2']);
    expect(conv().flow_state.outbox.every(i => i.status === 'sent')).toBe(true);
    expect(conv().messages.filter(m => m.role === 'assistant').map(m => m.channel_info.message_id)).toEqual(['wamid.OUT1', 'wamid.OUT2']);
    await flowRuntime.sendOutbox({ conversation_id: 'conv-1' });
    expect(service.sendFlowMessage).toHaveBeenCalledTimes(2);
  });

  test('a send cut off by a crash is confirmed by its status webhook instead of being sent twice', async () => {
    await turn('hi', 'wamid.1');
    Object.assign(conv().flow_state.outbox[0], { status: 'sending', sending_at: new Date(Date.now() - 120000) });
    MessageDelivery.seed({ _id: 'whatsapp:wamid.LOST', message_id: 'wamid.LOST', callback_ref: 'flow:conv-1:1' });
    await flowRuntime.sendOutbox({ conversation_id: 'conv-1' });
    expect(service.sendFlowMessage).not.toHaveBeenCalled();
    expect(conv().flow_state.outbox[0]).toMatchObject({ status: 'sent', message_id: 'wamid.LOST' });
  });

  test('a recent "sending" item waits (another worker may be sending it)', async () => {
    await turn('hi', 'wamid.1');
    Object.assign(conv().flow_state.outbox[0], { status: 'sending', sending_at: new Date() });
    const outcome = await flowRuntime.sendOutbox({ conversation_id: 'conv-1' });
    expect(outcome.defer).toBe(true);
    expect(service.sendFlowMessage).not.toHaveBeenCalled();
  });

  test('rate limits are retried; permanent errors fail that message only', async () => {
    await turn('hi', 'wamid.1');
    service.sendFlowMessage.mockRejectedValueOnce({ response: { status: 400, data: { error: { code: 130429, message: 'rate' } } } });
    await expect(flowRuntime.sendOutbox({ conversation_id: 'conv-1' })).rejects.toMatchObject({ retryAfterMs: 15000 });
    expect(conv().flow_state.outbox[0].status).toBe('pending');
    service.sendFlowMessage.mockRejectedValueOnce({ response: { status: 400, data: { error: { code: 131047, message: 're-engagement' } } } });
    await flowRuntime.sendOutbox({ conversation_id: 'conv-1' });
    expect(conv().flow_state.outbox[0].status).toBe('failed');
  });

  test('a status webhook confirms a "sending" item by callback data', async () => {
    await turn('hi', 'wamid.1');
    Object.assign(conv().flow_state.outbox[0], { status: 'sending' });
    await flowRuntime.confirmOutboxItem('flow:conv-1:1', 'wamid.ACK');
    expect(conv().flow_state.outbox[0]).toMatchObject({ status: 'sent', message_id: 'wamid.ACK' });
  });
});

test('flow handoff puts the conversation in the team queue', async () => {
  const def = JSON.parse(JSON.stringify(contest));
  def.nodes.find(n => n.id === 'contacts').next = 'human';
  def.nodes.push({ id: 'human', type: 'handoff_human', message: 'Vou passar a um colega.', reason: 'asked_for_contacts' });
  FlowVersion.docs[0].definition = def;
  await turn('hi', 'wamid.1');
  await tap('accept_terms', 'wamid.2');
  const r = await tap('contacts', 'wamid.3');
  expect(r.handoff_requested).toBe(true);
  expect(conv()).toMatchObject({ status: 'handoff_requested', handoff_info: expect.objectContaining({ requested_by: 'flow', reason: 'asked_for_contacts' }) });
  expect(conv().messages.some(m => m.code === 'FLOW_HANDOFF')).toBe(true);
});

test('a conversation keeps the version it started on after a new publish', async () => {
  await turn('hi', 'wamid.1');
  const v2 = JSON.parse(JSON.stringify(contest));
  v2.nodes.find(n => n.id === 'consent').text = { 'en-GB': 'NEW VERSION', 'fr-FR': 'NOUVELLE' };
  FlowVersion.seed({ flow: 'flow-1', version: 2, definition: v2 });
  Flow.docs[0].published_version = 2;
  const r = await turn('hi again', 'wamid.2');
  expect(r.flow.version).toBe(1);
  expect(r.response).not.toContain('NEW VERSION');
});

describe('participants are only tied to the verified WhatsApp sender', () => {
  test('a web/API turn that claims a WhatsApp phone in its dynamicContext gets no participant', async () => {
    Conversation.reset();
    Conversation.seed({
      _id: 'conv-web', agent: 'agent-1', channel: 'website', user_identifier: '+447700900999',
      status: 'agent_controlled', messages: [], metadata: {}, gdpr: {},
      flow_state: { outbox: [], outbox_seq: 0, processed_message_ids: [], turn_cache: {} },
    });
    const forged = { channel: 'whatsapp', channel_metadata: { whatsapp: { phone_number: '447700900001' } } };
    await flowRuntime.handleChatTurn({ agent, conversation: { _id: 'conv-web' }, userMessage: 'hi', dynamicContext: forged });
    expect(Participant.docs).toHaveLength(0);
    expect(Conversation.docs[0].participant).toBeFalsy();
  });

  test('a WhatsApp conversation reached without the channel marker (e.g. API chat with its ID) gets no participant', async () => {
    const forged = { channel: 'whatsapp', channel_metadata: { whatsapp: { phone_number: '447700900002' } } };
    await flowRuntime.handleChatTurn({ agent, conversation: { _id: 'conv-1' }, userMessage: 'hi', dynamicContext: forged });
    expect(Participant.docs).toHaveLength(0);
  });

  test('a channel turn uses the stored sender, not the phone in the context', async () => {
    await flowRuntime.handleChatTurn({
      agent, conversation: { _id: 'conv-1' }, userMessage: 'hi',
      dynamicContext: { ...ctx('wamid.X'), channel_metadata: { whatsapp: { phone_number: '447700900002' } } },
    });
    expect(Participant.docs.map(p => p.phone)).toEqual(['+447700900001']);
  });
});

describe('participants are scoped to their tenant', () => {
  test('two organizations (or projects) with the same campaign key never share a participant', async () => {
    const participantService = require('../src/services/participantService');
    const a = { _id: 'agent-a', organization: 'org-a', project: 'p-a', flow_config: { campaign_key: 'summer' } };
    const b = { _id: 'agent-b', organization: 'org-b', project: 'p-b', flow_config: { campaign_key: 'summer' } };
    const c = { _id: 'agent-c', organization: 'org-a', project: 'p-other', flow_config: { campaign_key: 'summer' } };
    const { participant: pa } = await participantService.getOrCreate(a, '+447700900001', {});
    await participantService.setVariables(pa, { points: 9 }, 'test');
    const { participant: pb, created } = await participantService.getOrCreate(b, '+447700900001', {});
    expect(created).toBe(true);
    expect(String(pb._id)).not.toBe(String(pa._id));
    expect(pb.variables).toEqual({});
    expect((await participantService.getOrCreate(c, '+447700900001', {})).created).toBe(true);
    // the same tenant + campaign key + phone is the same participant
    const again = await participantService.getOrCreate({ ...a, _id: 'agent-a2' }, '+447700900001', {});
    expect(again.created).toBe(false);
    expect(String(again.participant._id)).toBe(String(pa._id));
    expect(String((await participantService.findByPhone(b, '+447700900001'))._id)).toBe(String(pb._id));
  });
});

describe('marketing consent from a consent_gate', () => {
  const withMarketing = gate => {
    const def = JSON.parse(JSON.stringify(contest));
    Object.assign(def.nodes.find(n => n.id === 'consent'), gate);
    FlowVersion.reset();
    FlowVersion.seed({ flow: 'flow-1', version: 1, definition: def });
  };
  const marketingEvents = () => eventService.emitSafe.mock.calls.filter(([type]) => type === 'consent.marketing_changed');

  test('"I accept + news" stores marketing with time, version, source and mode, and emits consent.marketing_changed once', async () => {
    withMarketing({ marketing: 'optional', marketing_notice: { 'en-GB': 'Also get club news?', 'fr-FR': 'Recevoir les actualités du club ?' }, marketing_notice_version: 'news-v1' });
    const first = await turn('hi', 'wamid.1');
    expect(first.flow_messages[0].buttons.map(b => b.id)).toEqual(['accept_terms', 'accept_marketing', 'decline_terms']);
    expect(Participant.docs[0].consent.marketing_asked_at).toBeInstanceOf(Date);

    await tap('accept_marketing', 'wamid.2');
    const consent = Participant.docs[0].consent;
    expect(consent).toMatchObject({
      terms_version: '2027-05',
      marketing: true,
      marketing_source: 'flow:flow-1:consent',
      marketing_version: 'news-v1',
      marketing_mode: 'optional',
    });
    expect(consent.marketing_at).toBeInstanceOf(Date);
    expect(marketingEvents()).toHaveLength(1);
    expect(marketingEvents()[0][1]).toMatchObject({
      participant: Participant.docs[0]._id,
      conversation: 'conv-1',
      flow: 'flow-1',
      data: { marketing: true, change: 'granted', source: 'flow:flow-1:consent', mode: 'optional', version: 'news-v1' },
    });
    const accepted = eventService.emit.mock.calls.find(([type]) => type === 'consent.accepted');
    expect(accepted[1].data).toMatchObject({ marketing: true, marketing_mode: 'optional' });
    // record_action got the marketing input
    const record = connectorService.executeAction.mock.calls.find(([, action]) => action === 'record_consent');
    expect(record[2]).toMatchObject({ terms_version: '2027-05', marketing: true });
  });

  test('"I accept" on a fresh participant records false without a change event', async () => {
    withMarketing({ marketing: 'optional', marketing_notice: 'Also get club news?' });
    await turn('hi', 'wamid.1');
    await tap('accept_terms', 'wamid.2');
    expect(Participant.docs[0].consent).toMatchObject({ marketing: false, marketing_source: 'flow:flow-1:consent' });
    expect(Participant.docs[0].consent.marketing_at).toBeInstanceOf(Date);
    expect(marketingEvents()).toHaveLength(0);
  });

  test('"none" leaves the marketing consent alone', async () => {
    await turn('hi', 'wamid.1');
    await tap('accept_terms', 'wamid.2');
    expect(Participant.docs[0].consent.marketing_at).toBeFalsy();
    expect(marketingEvents()).toHaveLength(0);
  });
});
