'use strict';

/**
 * Opt-out in every channel mode, before the ignored/human checks and
 * outside the debounce buffer; flow agents are never debounced.
 */

jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../src/utils/encryption', () => ({ isEncrypted: () => false, decrypt: v => v, encrypt: v => `enc:${v}` }));
jest.mock('../src/models/Agent', () => require('./support/fakeModel').fakeModel('Agent'));
jest.mock('../src/models/Conversation', () => require('./support/fakeModel').fakeModel('Conversation'));
jest.mock('../src/models/ChannelOutboundMessage', () => ({ exists: jest.fn(), insertMany: jest.fn() }));
jest.mock('../src/models/ChannelConfig', () => ({ find: jest.fn(), findOne: jest.fn(), updateMany: jest.fn() }));
jest.mock('../src/services/agentService', () => ({ executeChatbotAgent: jest.fn() }));
jest.mock('../src/services/hookService', () => ({ executeHooks: jest.fn(), scheduleInactivityHooks: jest.fn() }));
jest.mock('../src/services/mediaStorageService', () => ({ processAndStore: jest.fn().mockResolvedValue([]) }));
jest.mock('../src/services/attachmentProcessingService', () => ({ interpretChannelMedia: jest.fn() }));
jest.mock('../src/services/channelTurnBufferService', () => ({ bufferTurn: jest.fn(), hasNewerTurn: jest.fn() }));
jest.mock('../src/services/messageTransformerService', () => ({ process: jest.fn() }));
jest.mock('../src/services/eventService', () => ({ emitSafe: jest.fn(), emit: jest.fn() }));
jest.mock('../src/services/participantService', () => ({
  getOrCreate: jest.fn(),
  setOptOut: jest.fn(async (p, { status, source }) => ({ ...p, opt_out: { status, source } })),
  setMarketingConsent: jest.fn(async (p, value, source) => ({ ...p, consent: { ...(p.consent || {}), marketing: value, marketing_source: source } })),
  normalizePhone: p => `+${String(p).replace(/\D/g, '')}`,
}));

const Agent = require('../src/models/Agent');
const agentService = require('../src/services/agentService');
const channelTurnBufferService = require('../src/services/channelTurnBufferService');
const participantService = require('../src/services/participantService');
const eventService = require('../src/services/eventService');
const WhatsAppService = require('../src/services/channels/whatsappService');
const orchestrator = require('../src/services/channelOrchestrator');

const AGENT_ID = 'agent-1';
const metadata = { display_phone_number: '15550000000', phone_number_id: 'pnid' };
const inbound = (from, message) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata, contacts: [{ wa_id: from, profile: { name: 'Ana' } }], messages: [{ from, id: `wamid.${Math.random()}`, timestamp: '1700000000', ...message }] } }] }],
});
const text = (from, body) => inbound(from, { type: 'text', text: { body } });

let service;
let conversation;

function setAgent(fields = {}) {
  Agent.reset();
  Agent.seed({ _id: AGENT_ID, name: 'A', type: 'chatbot', organization: 'org', project: 'proj', ...fields });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  service = new WhatsAppService({ whatsapp: { enabled: true, provider: 'meta', credentials: { phone_number_id: 'pnid', access_token: 't' } } });
  jest.spyOn(service, 'sendMessage').mockResolvedValue({ message_id: 'wamid.CONFIRM' });
  jest.spyOn(orchestrator, 'initializeChannelsForAgent').mockResolvedValue({ enabled: ['whatsapp'] });
  orchestrator.channelServices.set(`${AGENT_ID}_whatsapp`, service);
  conversation = {
    _id: 'conv-1',
    status: 'agent_controlled',
    current_handler: 'agent',
    messages: [],
    save: jest.fn().mockResolvedValue(),
  };
  conversation.addMessage = jest.fn(async message => {
    conversation.messages.push(message);
    return conversation;
  });
  jest.spyOn(orchestrator, 'getOrCreateConversation').mockResolvedValue(conversation);
  participantService.getOrCreate.mockResolvedValue({ participant: { _id: 'part-1', phone: '+447700900001', opt_out: { status: false } } });
  setAgent();
});
afterEach(() => jest.restoreAllMocks());

const expectOptedOut = (result, mode) => {
  expect(result).toMatchObject({ status: 'opted_out', mode });
  expect(participantService.setOptOut).toHaveBeenCalledWith(expect.objectContaining({ _id: 'part-1' }), expect.objectContaining({ status: true }));
  expect(channelTurnBufferService.bufferTurn).not.toHaveBeenCalled();
  expect(agentService.executeChatbotAgent).not.toHaveBeenCalled();
  expect(service.sendMessage).toHaveBeenCalledWith('447700900001', expect.stringContaining("won't receive any more messages"));
  expect(eventService.emitSafe).toHaveBeenCalledWith('opt_out', expect.objectContaining({ participant: 'part-1' }));
  expect(conversation.messages.map(m => m.code).filter(Boolean)).toContain('OPT_OUT');
  // Opting out also withdraws the marketing consent
  expect(participantService.setMarketingConsent).toHaveBeenCalledWith(
    expect.objectContaining({ _id: 'part-1' }),
    false,
    'opt_out',
    expect.objectContaining({ conversation: 'conv-1' })
  );
};

test('opt-out is off by default for regular chatbots: "Stop" and "Cancelar" are normal messages', async () => {
  for (const body of ['Stop', 'Cancelar']) {
    jest.clearAllMocks();
    const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', body));
    expect(result.status).toBe('debounced');
    expect(participantService.setOptOut).not.toHaveBeenCalled();
    expect(channelTurnBufferService.bufferTurn).toHaveBeenCalled();
  }
});

test('"UNSUBSCRIBE" opts out on an LLM agent that enabled opt-out, without debounce or LLM', async () => {
  setAgent({ opt_out: { enabled: true } });
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'Unsubscribe'));
  expectOptedOut(result, 'agent');
  expect(participantService.setOptOut.mock.calls[0][1].source).toBe('keyword:UNSUBSCRIBE');
});

test('"stop" opts out on a flow agent', async () => {
  setAgent({ type: 'flow', flow_config: { flow_id: 'f1' } });
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'stop'));
  expectOptedOut(result, 'flow');
});

test('"Sair" opts out while a human handles the conversation', async () => {
  setAgent({ opt_out: { enabled: true } });
  conversation.status = 'human_controlled';
  conversation.current_handler = 'human';
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'Sair'));
  expectOptedOut(result, 'human');
});

test('a template quick-reply payload opts out', async () => {
  setAgent({ opt_out: { enabled: true } });
  const body = inbound('447700900001', { type: 'button', button: { text: 'Stop messages', payload: 'opt_out' } });
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', body);
  expectOptedOut(result, 'agent');
  expect(participantService.setOptOut.mock.calls[0][1].source).toBe('payload:opt_out');
});

test('keywords are matched case/accent/punctuation-insensitively; the built-in Spanish keyword gets a Spanish confirmation on a Spanish number', async () => {
  setAgent({ type: 'flow', flow_config: { flow_id: 'f1' } });
  participantService.getOrCreate.mockResolvedValue({ participant: { _id: 'part-1', phone: '+34600000001', opt_out: { status: false } } });
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('34600000001', '  baja. '));
  expect(result.status).toBe('opted_out');
  expect(service.sendMessage).toHaveBeenCalledWith('34600000001', expect.stringContaining('No volverá a recibir'));
});

test('French numbers get the French confirmation; unknown calling codes get English', async () => {
  setAgent({ type: 'flow', flow_config: { flow_id: 'f1' } });
  participantService.getOrCreate.mockResolvedValue({ participant: { _id: 'part-1', phone: '+33612345678', opt_out: { status: false } } });
  await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('33612345678', 'STOP'));
  expect(service.sendMessage).toHaveBeenCalledWith('33612345678', expect.stringContaining('Vous ne recevrez plus'));
  jest.clearAllMocks();
  participantService.getOrCreate.mockResolvedValue({ participant: { _id: 'part-1', phone: '+819012345678', opt_out: { status: false } } });
  await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('819012345678', 'STOP'));
  expect(service.sendMessage).toHaveBeenCalledWith('819012345678', expect.stringContaining("won't receive any more messages"));
});

test('a sentence that only contains a keyword is a normal message (debounced for LLM agents)', async () => {
  setAgent({ opt_out: { enabled: true } });
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'how do I stop getting these?'));
  expect(result.status).toBe('debounced');
  expect(participantService.setOptOut).not.toHaveBeenCalled();
  expect(channelTurnBufferService.bufferTurn).toHaveBeenCalled();
});

test('custom keywords, and opt-out can be disabled per agent (also flow agents)', async () => {
  setAgent({ opt_out: { enabled: true, keywords: ['LEAVE'] } });
  expect((await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'leave'))).status).toBe('opted_out');
  jest.clearAllMocks();
  participantService.getOrCreate.mockResolvedValue({ participant: { _id: 'part-1', phone: '+447700900001' } });
  setAgent({ opt_out: { enabled: false } });
  expect((await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'STOP'))).status).toBe('debounced');
  const optOutService = require('../src/services/optOutService');
  expect(optOutService.isEnabled({ type: 'flow', opt_out: { enabled: false } })).toBe(false);
  expect(optOutService.isEnabled({ type: 'flow', opt_out: {} })).toBe(true);
  expect(optOutService.isEnabled({ type: 'chatbot' })).toBe(false);
});

test('flow agents are never debounced: each message is its own step', async () => {
  setAgent({ type: 'flow', flow_config: { flow_id: 'f1' } });
  agentService.executeChatbotAgent.mockResolvedValue({ response: 'x', flow_messages: [], flow: { node: 'main_menu' } });
  jest.spyOn(orchestrator, 'sendResponse');
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'hi'));
  expect(channelTurnBufferService.bufferTurn).not.toHaveBeenCalled();
  expect(agentService.executeChatbotAgent).toHaveBeenCalled();
  // the flow outbox sends; nothing is sent inline
  expect(orchestrator.sendResponse).not.toHaveBeenCalled();
  expect(result).toMatchObject({ success: true, flow: { node: 'main_menu' } });
});

test('a redelivered message is not processed twice', async () => {
  const body = text('447700900001', 'hi');
  const id = body.entry[0].changes[0].value.messages[0].id;
  conversation.messages = [{ role: 'user', content: 'hi', channel_info: { message_id: id } }];
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', body);
  expect(result.status).toBe('duplicate');
  expect(channelTurnBufferService.bufferTurn).not.toHaveBeenCalled();
});

test('button and list replies expose their stable IDs', async () => {
  const button = service.handleMetaWebhook(inbound('447700900001', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'send_entry', title: 'Send a photo' } } }));
  expect(button.channel_metadata.whatsapp.reply).toEqual({ type: 'button_reply', id: 'send_entry', title: 'Send a photo' });
  expect(button.content).toBe('Send a photo');
  const list = service.handleMetaWebhook(inbound('447700900001', { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'faq_how', title: 'How do I enter?' } } }));
  expect(list.channel_metadata.whatsapp.reply).toMatchObject({ type: 'list_reply', id: 'faq_how' });
  const template = service.handleMetaWebhook(inbound('447700900001', { type: 'button', button: { text: 'See menu', payload: 'menu' }, context: { id: 'wamid.TPL' } }));
  expect(template.channel_metadata.whatsapp).toMatchObject({ reply: { type: 'template_button', id: 'menu' }, context_message_id: 'wamid.TPL' });
});

test('opt_out settings: only the given keys change; bad values are rejected', () => {
  const optOutService = require('../src/services/optOutService');
  const agent = { type: 'chatbot', opt_out: { keywords: ['LEAVE'] } };
  optOutService.applySettings(agent, { enabled: true });
  expect(agent.opt_out).toEqual({ keywords: ['LEAVE'], enabled: true });
  expect(optOutService.isEnabled(agent)).toBe(true);
  expect(() => optOutService.applySettings(agent, { enabled: 'yes' })).toThrow('opt_out.enabled must be a boolean');
  expect(() => optOutService.applySettings(agent, { keywords: 'STOP' })).toThrow('array of strings');
  expect(() => optOutService.applySettings(agent, [])).toThrow('must be an object');
});

test('opting back in (opt_in_keywords) does not restore the marketing consent', async () => {
  setAgent({ type: 'flow', flow_config: { flow_id: 'f1' }, opt_out: { opt_in_keywords: ['START'] } });
  const result = await orchestrator.handleIncomingMessage(AGENT_ID, 'whatsapp', text('447700900001', 'start'));
  expect(result.status).toBe('opted_in');
  expect(participantService.setOptOut).toHaveBeenCalledWith(expect.objectContaining({ _id: 'part-1' }), expect.objectContaining({ status: false }));
  expect(participantService.setMarketingConsent).not.toHaveBeenCalled();
});
