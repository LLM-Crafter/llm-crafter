'use strict';

/**
 * Item 6 — outbound engine: audiences, quiet hours and schedules, template
 * components, send-once queueing, throttled/retried sends, delivery statuses
 * with pricing, and triggered notifications from the connector trigger.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key';

const mockFake = name => require('./support/fakeModel').fakeModel(name);
jest.mock('../src/models/Participant', () => mockFake('Participant'));
jest.mock('../src/models/OutboundRecipient', () => mockFake('OutboundRecipient'));
jest.mock('../src/models/OutboundSend', () => mockFake('OutboundSend'));
jest.mock('../src/models/MessageDelivery', () => mockFake('MessageDelivery'));
jest.mock('../src/models/Agent', () => mockFake('Agent'));
jest.mock('../src/models/ChannelConfig', () => mockFake('ChannelConfig'));
jest.mock('../src/models/Conversation', () => mockFake('Conversation'));
jest.mock('../src/models/Template', () => mockFake('Template'));
jest.mock('../src/models/Connector', () => mockFake('Connector'));
jest.mock('../src/models/ParticipantDocument', () => mockFake('ParticipantDocument'));
jest.mock('../src/models/Flow', () => mockFake('Flow'));
jest.mock('../src/models/FlowVersion', () => mockFake('FlowVersion'));
jest.mock('../src/services/jobQueueService', () => ({ enqueue: jest.fn(async () => ({ _id: 'job' })), runWorker: jest.fn() }));
jest.mock('../src/services/eventService', () => ({ emit: jest.fn(), emitSafe: jest.fn() }));
jest.mock('../src/services/outbound/rateLimiter', () => ({
  acquire: jest.fn().mockResolvedValue(0),
  perSecondLimit: () => 20,
  messagingTier: jest.fn().mockResolvedValue({ tier: 'TIER_1K', limit: 1000 }),
  MAX_MPS: 20,
}));
jest.mock('../src/services/channelOrchestrator', () => ({
  initializeChannelsForAgent: jest.fn(),
  getChannelService: jest.fn(),
  _recordOutboundMessageIds: jest.fn(),
  getOrCreateConversation: jest.fn(async () => ({ _id: 'conv-1' })),
}));

const Participant = require('../src/models/Participant');
const OutboundRecipient = require('../src/models/OutboundRecipient');
const OutboundSend = require('../src/models/OutboundSend');
const MessageDelivery = require('../src/models/MessageDelivery');
const Agent = require('../src/models/Agent');
const Template = require('../src/models/Template');
const Connector = require('../src/models/Connector');
const ParticipantDocument = require('../src/models/ParticipantDocument');
const Flow = require('../src/models/Flow');
const FlowVersion = require('../src/models/FlowVersion');
const jobQueue = require('../src/services/jobQueueService');
const eventService = require('../src/services/eventService');
const rateLimiter = require('../src/services/outbound/rateLimiter');
const channelOrchestrator = require('../src/services/channelOrchestrator');
const audience = require('../src/services/outbound/audience');
const schedule = require('../src/services/outbound/schedule');
const templateService = require('../src/services/templateService');
const outboundService = require('../src/services/outbound/outboundService');
const deliveryStatusService = require('../src/services/deliveryStatusService');
const triggerService = require('../src/services/connectors/triggerService');
const contest = require('../docs/examples/campaign/flow-photo-contest.json');

const agent = { _id: 'agent-1', organization: 'org-1', project: 'p-1', type: 'flow', flow_config: { flow_id: 'flow-1', campaign_key: null } };
const utilityTemplate = {
  _id: 'tpl-1',
  agent: 'agent-1',
  organization: 'org-1',
  name: 'entry_approved',
  language: 'en_GB',
  category: 'UTILITY',
  status: 'APPROVED',
  components: [
    { type: 'BODY', text: 'Your photo {{1}} has been approved! You now have {{2}} of {{3}} points.' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'See menu', payload: 'menu' }, { type: 'QUICK_REPLY', text: 'Stop messages', payload: 'opt_out' }] },
  ],
};
const marketingTemplate = {
  ...utilityTemplate,
  _id: 'tpl-2',
  name: 'points_reminder',
  category: 'MARKETING',
  components: [{ type: 'BODY', text: 'Hi {{1}}! You have {{2}} of {{3}} points.' }],
};
const person = (id, extra = {}) => ({
  _id: id,
  organization: 'org-1',
  project: 'p-1',
  agent: 'agent-1',
  campaign_key: 'agent-1',
  phone: `+4477009000${id.slice(-2)}`,
  profile_name: `P${id}`,
  deleted_at: null,
  consent: { terms_accepted_at: new Date('2027-05-02'), marketing: true },
  opt_out: { status: false },
  variables: { points: 7, goal: 10 },
  document_counts: { validated: 1 },
  ...extra,
});

let waService;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  for (const m of [Participant, OutboundRecipient, OutboundSend, MessageDelivery, Agent, Template, Connector, ParticipantDocument, Flow, FlowVersion]) m.reset();
  Agent.seed({ ...agent });
  Template.seed(JSON.parse(JSON.stringify(utilityTemplate)), JSON.parse(JSON.stringify(marketingTemplate)));
  waService = {
    whatsappConfig: { provider: 'meta', credentials: { phone_number_id: 'pnid' } },
    sendTemplateViaMetaAPI: jest.fn().mockResolvedValue({ message_id: 'wamid.OUT1' }),
  };
  channelOrchestrator.getChannelService.mockReturnValue(waService);
});
afterEach(() => jest.restoreAllMocks());

describe('audience', () => {
  test('opted-out participants are always excluded; MARKETING forces marketing consent', () => {
    const q = audience.buildQuery(agent, { consent: { marketing: false } }, { category: 'MARKETING' });
    expect(q['opt_out.status']).toEqual({ $ne: true });
    expect(q['consent.marketing']).toBe(true);
    expect(q.campaign_key).toBe('agent-1');
  });

  test('variables between X and Y, inactivity, documents', () => {
    const now = new Date('2026-07-15T10:00:00Z');
    const q = audience.buildQuery(agent, {
      consent: { terms: true },
      variables: [{ name: 'points', op: 'gte', value: 5 }, { name: 'points', op: 'lt', value: 10 }],
      inactive_days: 7,
      documents: { validated_min: 1 },
    }, { now });
    expect(q['consent.terms_accepted_at']).toEqual({ $ne: null });
    expect(q.$and).toEqual(expect.arrayContaining([
      { 'variables.points': { $gte: 5 } },
      { 'variables.points': { $lt: 10 } },
      { 'document_counts.validated': { $gte: 1 } },
    ]));
    expect(JSON.stringify(q.$and)).toContain('last_inbound_at');
  });

  test('the preview count matches the participants the filter selects', async () => {
    Participant.seed(person('p01'), person('p02', { opt_out: { status: true } }), person('p03', { consent: { marketing: false } }), person('p04', { variables: { points: 2 } }));
    expect(await audience.count(agent, { variables: [{ name: 'points', op: 'gte', value: 5 }] }, { category: 'MARKETING' })).toBe(1);
  });

  test('invalid filters are rejected', () => {
    expect(() => audience.buildQuery(agent, { variables: [{ name: '$where', op: 'eq', value: 1 }] })).toThrow(/Invalid variable/);
    expect(() => audience.buildQuery(agent, { variables: [{ name: 'points', op: 'regex', value: 1 }] })).toThrow(/Unknown operator/);
  });
});

describe('quiet hours and schedules', () => {
  const quiet = { enabled: true, start: '09:00', end: '21:00', timezone: 'Europe/London', days: [1, 2, 3, 4, 5, 6] };

  test('inside / outside the allowed window (London summer time is UTC+1)', () => {
    expect(schedule.inWindow(quiet, new Date('2026-07-15T08:30:00Z'))).toBe(true); // 09:30 local
    expect(schedule.inWindow(quiet, new Date('2026-07-15T07:30:00Z'))).toBe(false); // 08:30 local
    expect(schedule.inWindow(quiet, new Date('2026-07-15T20:30:00Z'))).toBe(false); // 21:30 local
    expect(schedule.inWindow(quiet, new Date('2026-07-19T10:00:00Z'))).toBe(false); // Sunday
  });

  test('a message outside the window waits for the next opening (skipping Sunday)', () => {
    expect(schedule.nextAllowed(quiet, new Date('2026-07-15T21:00:00Z')).toISOString()).toBe('2026-07-16T08:00:00.000Z');
    expect(schedule.nextAllowed(quiet, new Date('2026-07-18T21:00:00Z')).toISOString()).toBe('2026-07-20T08:00:00.000Z');
  });

  test('recurrence: weekly on Mondays at 10:00 London, across the DST change', () => {
    const next = schedule.nextOccurrence({ frequency: 'weekly', time: '10:00', weekdays: [1] }, 'Europe/London', new Date('2026-10-20T12:00:00Z'));
    expect(next.toISOString()).toBe('2026-10-26T10:00:00.000Z'); // winter time: UTC+0
  });
});

describe('template components', () => {
  test('body variables per recipient and quick-reply payloads', () => {
    const { components, values } = templateService.buildComponents(utilityTemplate, { body: ['{{doc}}', '{{variables.points}}', '{{variables.goal}}'] }, { doc: 'DOC-1', variables: { points: 7, goal: 10 } });
    expect(values.body).toEqual(['DOC-1', '7', '10']);
    expect(components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: 'DOC-1' }, { type: 'text', text: '7' }, { type: 'text', text: '10' }] },
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'menu' }] },
      { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'opt_out' }] },
    ]);
    expect(templateService.renderedBody(utilityTemplate, values)).toBe('Your photo DOC-1 has been approved! You now have 7 of 10 points.');
  });

  test('missing variables are an error', () => {
    expect(() => templateService.buildComponents(utilityTemplate, { body: ['x'] }, {})).toThrow(/Body needs 3/);
  });
});

describe('queueing and sending', () => {
  const queue = (participant, extra = {}) =>
    outboundService.queueTemplateMessage({
      agent,
      participant,
      templateRef: { template_id: 'tpl-2' },
      variablesSpec: { body: ['{{participant.profile_name}}', '{{variables.points}}', '{{variables.goal}}'] },
      source: 'broadcast',
      dedupKey: `bc:send-1:run-1:${participant._id}`,
      ...extra,
    });

  test('per-recipient variables ("You have 7 of 10 points"), queued once', async () => {
    const [p] = Participant.seed(person('p01'));
    const r1 = await queue(p);
    const r2 = await queue(p);
    expect(r1.status).toBe('queued');
    expect(r1.variables.body).toEqual(['Pp01', '7', '10']);
    expect(r2._id).toBe(r1._id);
    expect(OutboundRecipient.docs).toHaveLength(1);
    expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
    expect(jobQueue.enqueue).toHaveBeenCalledWith('outbound_message', { recipient_id: r1._id }, expect.objectContaining({ dedupKey: r1._id }));
  });

  test('opted-out and non-consenting participants are skipped, never queued', async () => {
    const [out, noConsent] = Participant.seed(person('p02', { opt_out: { status: true } }), person('p03', { consent: { marketing: false } }));
    expect((await queue(out)).skip_reason).toBe('opted_out');
    expect((await queue(noConsent)).skip_reason).toBe('no_marketing_consent');
    expect(jobQueue.enqueue).not.toHaveBeenCalled();
  });

  test('sending: template with components, callback data for reconciliation, recorded on the conversation', async () => {
    const [p] = Participant.seed(person('p01'));
    const r = await queue(p);
    await outboundService.processOutboundMessage({ recipient_id: r._id });
    expect(waService.sendTemplateViaMetaAPI).toHaveBeenCalledWith('447700900001', 'points_reminder', 'en_GB', expect.any(Array), { callbackData: `out:${r._id}` });
    const after = OutboundRecipient.docs[0];
    expect(after).toMatchObject({ status: 'sent', message_id: 'wamid.OUT1' });
    expect(MessageDelivery.docs[0]).toMatchObject({ _id: 'whatsapp:wamid.OUT1', kind: 'template', callback_ref: `out:${r._id}` });
  });

  test('an opt-out after queueing stops the send', async () => {
    const [p] = Participant.seed(person('p01'));
    const r = await queue(p);
    Participant.docs[0].opt_out.status = true;
    await outboundService.processOutboundMessage({ recipient_id: r._id });
    expect(waService.sendTemplateViaMetaAPI).not.toHaveBeenCalled();
    expect(OutboundRecipient.docs[0]).toMatchObject({ status: 'skipped', skip_reason: 'opted_out' });
  });

  test('throttled: waits for the next slot instead of sending', async () => {
    const [p] = Participant.seed(person('p01'));
    const r = await queue(p);
    rateLimiter.acquire.mockResolvedValueOnce(700);
    const outcome = await outboundService.processOutboundMessage({ recipient_id: r._id });
    expect(outcome).toEqual({ defer: true, delayMs: 700 });
    expect(waService.sendTemplateViaMetaAPI).not.toHaveBeenCalled();
  });

  test('quiet hours and pause defer the message', async () => {
    const [send] = OutboundSend.seed({ _id: 'send-1', organization: 'org-1', project: 'p-1', agent: 'agent-1', status: 'running', quiet_hours: { enabled: true, start: '09:00', end: '09:01', timezone: 'UTC' }, stats: {} });
    const [p] = Participant.seed(person('p01'));
    const r = await queue(p, { send });
    const outcome = await outboundService.processOutboundMessage({ recipient_id: r._id });
    expect(outcome.defer).toBe(true);
    expect(outcome.runAt).toBeInstanceOf(Date);
    OutboundSend.docs[0].status = 'paused';
    OutboundSend.docs[0].quiet_hours.enabled = false;
    expect(await outboundService.processOutboundMessage({ recipient_id: r._id })).toEqual({ defer: true, delayMs: 60000 });
  });

  test('Meta rate-limit errors are retried later; permanent errors fail the recipient', async () => {
    const [p1, p2] = Participant.seed(person('p01'), person('p02'));
    const r1 = await queue(p1);
    waService.sendTemplateViaMetaAPI.mockRejectedValueOnce({ response: { status: 400, data: { error: { code: 130429, message: 'Rate limit hit' } } } });
    await expect(outboundService.processOutboundMessage({ recipient_id: r1._id })).rejects.toMatchObject({ retryAfterMs: 30000 });
    expect(OutboundRecipient.docs.find(d => d._id === r1._id).status).toBe('queued');

    const r2 = await queue(p2);
    waService.sendTemplateViaMetaAPI.mockRejectedValueOnce({ response: { status: 400, data: { error: { code: 132000, message: 'Number of parameters does not match' } } } });
    await outboundService.processOutboundMessage({ recipient_id: r2._id });
    expect(OutboundRecipient.docs.find(d => d._id === r2._id)).toMatchObject({ status: 'failed', error: expect.objectContaining({ code: 132000 }) });
  });

  test('a send interrupted by a crash is confirmed by its status webhook, not sent again', async () => {
    const [p] = Participant.seed(person('p01'));
    const r = await queue(p);
    Object.assign(OutboundRecipient.docs[0], { status: 'sending', sending_started_at: new Date(Date.now() - 120000) });
    MessageDelivery.seed({ _id: 'whatsapp:wamid.LOST', message_id: 'wamid.LOST', callback_ref: `out:${r._id}` });
    await outboundService.processOutboundMessage({ recipient_id: r._id });
    expect(waService.sendTemplateViaMetaAPI).not.toHaveBeenCalled();
    expect(OutboundRecipient.docs[0]).toMatchObject({ status: 'sent', message_id: 'wamid.LOST' });
  });
});

describe('delivery statuses with pricing', () => {
  test('sent → delivered → read, pricing category stored and mirrored on the recipient', async () => {
    OutboundSend.seed({ _id: 'send-1', stats: {} });
    OutboundRecipient.seed({ _id: 'r1', send: 'send-1', message_id: 'wamid.X', status: 'sent', participant: 'p1' });
    MessageDelivery.seed({ _id: 'whatsapp:wamid.X', message_id: 'wamid.X', agent: 'agent-1', organization: 'org-1', status: 'accepted', kind: 'template' });
    const pricing = { billable: true, category: 'marketing', pricing_model: 'PMP', type: 'regular' };
    await deliveryStatusService.recordStatus('agent-1', 'whatsapp', { status: 'delivered', message_id: 'wamid.X', pricing, timestamp: new Date() });
    await deliveryStatusService.recordStatus('agent-1', 'whatsapp', { status: 'read', message_id: 'wamid.X', pricing, timestamp: new Date() });
    // a late "delivered" never moves it back
    await deliveryStatusService.recordStatus('agent-1', 'whatsapp', { status: 'delivered', message_id: 'wamid.X', timestamp: new Date() });
    const delivery = MessageDelivery.docs[0];
    expect(delivery.status).toBe('read');
    expect(delivery.pricing).toMatchObject({ category: 'marketing', billable: true });
    expect(OutboundRecipient.docs[0]).toMatchObject({ status: 'read', pricing });
    expect(OutboundSend.docs[0].stats).toMatchObject({ delivered: 1, read: 1 });
    expect(eventService.emitSafe.mock.calls.map(c => c[0])).toEqual(['outbound.delivered', 'outbound.read']);
    expect(eventService.emitSafe.mock.calls[0][1].data.pricing.category).toBe('marketing');
  });

  test('failed statuses keep the error code', async () => {
    MessageDelivery.seed({ _id: 'whatsapp:wamid.F', message_id: 'wamid.F', agent: 'agent-1', status: 'sent' });
    await deliveryStatusService.recordStatus('agent-1', 'whatsapp', { status: 'failed', message_id: 'wamid.F', errors: [{ code: 131026, title: 'Message undeliverable' }] });
    expect(MessageDelivery.docs[0]).toMatchObject({ status: 'failed', errors: [{ code: 131026 }] });
  });
});

describe('triggered notifications (connector trigger → template)', () => {
  beforeEach(() => {
    Connector.seed({ _id: 'conn-1', organization: 'org-1', project: 'p-1', name: 'club_api', inbound: { enabled: true, mapping: require('../docs/examples/campaign/club-api-connector.json').inbound.mapping } });
    Flow.seed({ _id: 'flow-1', published_version: 1 });
    FlowVersion.seed({ flow: 'flow-1', version: 1, definition: contest });
    Participant.seed(person('p01', { phone: '+447700900001', variables: { points: 6, goal: 10 } }));
    ParticipantDocument.seed({ _id: 'd1', participant: 'p01', external_ref: 'DOC-1', status: 'pending', conversation: 'conv-1' });
  });

  const payload = {
    id: 'evt-123',
    event: 'document_status_changed',
    agent_id: 'agent-1',
    member: { phone: '+447700900001', points: 7, goal: 10 },
    document: { id: 'DOC-1', status: 'validated' },
  };

  test('"validated" updates the document and variables and queues the utility template once', async () => {
    jest.spyOn(outboundService, 'queueTemplateMessage').mockResolvedValue({ _id: 'r' });
    const { participantService } = { participantService: require('../src/services/participantService') };
    jest.spyOn(participantService, 'getOrCreate').mockImplementation(async () => ({ participant: Participant.docs[0] }));
    jest.spyOn(participantService, 'refreshDocumentCounts').mockResolvedValue({});
    await triggerService.processTrigger({ connector_id: 'conn-1', body: payload, dedup: 'conn-1:evt-123' });
    expect(ParticipantDocument.docs[0]).toMatchObject({ status: 'validated' });
    expect(Participant.docs[0].variables).toMatchObject({ points: 7, goal: 10 });
    expect(outboundService.queueTemplateMessage).toHaveBeenCalledTimes(1);
    const call = outboundService.queueTemplateMessage.mock.calls[0][0];
    expect(call).toMatchObject({ source: 'trigger', templateRef: expect.objectContaining({ name: 'entry_approved' }), dedupKey: 'trigger:conn-1:evt-123:entry_approved:p01' });
    expect(call.view.document).toMatchObject({ reference: 'DOC-1', status: 'validated' });
    const rendered = templateService.buildComponents(utilityTemplate, call.variablesSpec, call.view);
    expect(rendered.values.body).toEqual(['DOC-1', '7', '10']);
    expect(eventService.emit.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(['connector.trigger_received', 'document.status_changed']));
  });

  test('accept() deduplicates by the payload idempotency key', async () => {
    const connector = Connector.docs[0];
    jobQueue.enqueue.mockResolvedValueOnce({ _id: 'job' }).mockResolvedValueOnce(null);
    const first = await triggerService.accept(connector, payload, Buffer.from(JSON.stringify(payload)));
    const second = await triggerService.accept(connector, payload, Buffer.from(JSON.stringify(payload)));
    expect(first).toMatchObject({ accepted: true, duplicate: false, idempotency_key: 'evt-123' });
    expect(second.duplicate).toBe(true);
    expect(jobQueue.enqueue.mock.calls[0][2].dedupKey).toBe('conn-1:evt-123');
  });
});

describe('template status webhooks (routed by WABA ID)', () => {
  const ChannelConfig = require('../src/models/ChannelConfig');
  beforeEach(() => {
    ChannelConfig.reset();
    ChannelConfig.seed({ agent: 'agent-1', whatsapp: { credentials: { waba_id: 'waba-1' } } });
    Object.assign(Template.docs[0], { meta_template_id: '555' });
  });

  test('status update by template ID → PAUSED with reason, event emitted', async () => {
    await templateService.handleTemplateWebhook({
      waba_id: 'waba-1',
      change: { field: 'message_template_status_update', value: { event: 'PAUSED', message_template_id: 555, message_template_name: 'entry_approved', message_template_language: 'en_GB', reason: 'LOW_QUALITY' } },
    });
    expect(Template.docs[0]).toMatchObject({ status: 'PAUSED', status_reason: 'LOW_QUALITY', waba_id: 'waba-1' });
    expect(eventService.emit).toHaveBeenCalledWith('template.status_changed', expect.objectContaining({ data: expect.objectContaining({ from: 'APPROVED', to: 'PAUSED' }) }));
  });

  test('category update by name + language (no template ID stored yet)', async () => {
    delete Template.docs[0].meta_template_id;
    await templateService.handleTemplateWebhook({
      waba_id: 'waba-1',
      change: { field: 'template_category_update', value: { message_template_name: 'entry_approved', message_template_language: 'en_GB', previous_category: 'UTILITY', new_category: 'MARKETING' } },
    });
    expect(Template.docs[0]).toMatchObject({ category: 'MARKETING', previous_category: 'UTILITY' });
    expect(eventService.emit).toHaveBeenCalledWith('template.category_changed', expect.anything());
  });
});

describe('regressions found in review', () => {
  test('a rescheduled send does not run at the old time too', async () => {
    OutboundSend.seed({ _id: 'send-9', organization: 'org-1', project: 'p-1', agent: 'agent-1', status: 'scheduled', template: { template_id: 'tpl-1' }, next_run_at: new Date('2026-07-16T09:00:00Z'), schedule: { type: 'at' }, runs: [], stats: {} });
    Participant.seed(person('p01'));
    await outboundService.processRun({ send_id: 'send-9', scheduled_for: '2026-07-15T09:00:00.000Z' });
    expect(OutboundRecipient.docs).toHaveLength(0);
    expect(OutboundSend.docs.find(s => s._id === 'send-9').status).toBe('scheduled');
  });

  test('the last retry fails the recipient instead of leaving it queued', async () => {
    const [p] = Participant.seed(person('p01'));
    const r = await outboundService.queueTemplateMessage({ agent, participant: p, templateRef: { template_id: 'tpl-1' }, variablesSpec: { body: ['DOC-1', '7', '10'] }, source: 'api', dedupKey: 'api:x' });
    waService.sendTemplateViaMetaAPI.mockRejectedValueOnce({ response: { status: 429, data: { error: { code: 130429, message: 'rate' } } } });
    await outboundService.processOutboundMessage({ recipient_id: r._id }, { attempts: 8, max_attempts: 8 });
    expect(OutboundRecipient.docs[0]).toMatchObject({ status: 'failed' });
    expect(eventService.emit).toHaveBeenCalledWith('outbound.failed', expect.anything());
  });

  test('a template without BODY text is a 400, not a crash', () => {
    expect(templateService.validateDefinition({ name: 'x', language: 'en_GB', components: [{ type: 'BODY' }] })).toContain('a BODY component with text is required');
  });
});
