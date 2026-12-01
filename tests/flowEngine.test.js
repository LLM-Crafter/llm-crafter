'use strict';

/**
 * Items 1–2 — the deterministic flow engine, on the two example flows in
 * docs/examples/campaign (photo contest: fixed menu; trail challenge: AI mode).
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key';

const { FlowEngine } = require('../src/services/flow/engine');
const { validate } = require('../src/services/flow/validator');
const { checkMessage } = require('../src/services/flow/metaLimits');
const contest = require('../docs/examples/campaign/flow-photo-contest.json');
const trail = require('../docs/examples/campaign/flow-trail-challenge.json');
const connectorDef = require('../docs/examples/campaign/club-api-connector.json');

const IN_CAMPAIGN = new Date('2027-07-15T10:00:00Z');
const clone = o => JSON.parse(JSON.stringify(o));

/** Runs inputs through the engine like the runtime does (state + participant carried over). */
function session(definition, { phone = '+447700900001', replies = {}, ai = [], now = IN_CAMPAIGN, participant = {} } = {}) {
  const calls = [];
  const aiCalls = [];
  let aiIndex = 0;
  const p = { phone, profile_name: 'Sam', consent: {}, variables: {}, document_counts: {}, ...participant };
  let state = null;
  let clock = new Date(now);
  const effects = {
    callAction: jest.fn(async ({ nodeId, connector, action, inputs }) => {
      calls.push({ nodeId, connector, action, inputs });
      const reply = typeof replies[action] === 'function' ? replies[action](inputs) : replies[action];
      return reply || { ok: true, branch: 'success', status: 200, data: {}, outputs: {} };
    }),
    runAi: jest.fn(async args => {
      aiCalls.push(args);
      const next = ai[Math.min(aiIndex++, ai.length - 1)] || { reply: 'ok' };
      return { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 }, tools_used: [], ...next };
    }),
  };
  const send = async (input, { advanceMs = 1000 } = {}) => {
    const engine = new FlowEngine({ definition, state, participant: p, effects, now: clock, flowId: 'flow-1', version: 1 });
    const result = await engine.handle(input);
    state = result.state;
    Object.assign(p.variables, result.participantPatch);
    if (result.consent) p.consent = { terms_version: result.consent.terms_version, terms_accepted_at: clock };
    clock = new Date(clock.getTime() + advanceMs);
    return result;
  };
  return {
    send,
    text: t => send({ kind: 'text', text: t }),
    tap: (id, title) => send({ kind: 'choice', choice: { id, title: title || id } }),
    media: (mime, extra = {}) => send({ kind: 'media', media: [{ file_id: extra.file_id || '11111111-1111-4111-8111-111111111111', type: mime.startsWith('image') ? 'image' : 'document', mime_type: mime, file_size: extra.size || 50000 }] }),
    calls,
    aiCalls,
    effects,
    get state() {
      return state;
    },
    set clock(d) {
      clock = d;
    },
    participant: p,
  };
}

const texts = result => result.messages.map(m => m.text || m.body || '').join('\n');
const ids = message => (message.buttons || (message.sections || []).flatMap(s => s.rows)).map(o => o.id);

const consentReplies = { check_consent: { ok: true, status: 404, data: { accepted: false }, outputs: { consent_accepted: false } } };
const listReply = {
  ok: true,
  status: 200,
  data: {},
  outputs: {
    validated: [{ reference: 'DOC-1', date: '2027-07-01' }],
    pending: [{ reference: 'DOC-2', date: '2027-07-10' }],
    rejected: [{ reference: 'DOC-3', reason: 'Photo too blurry' }],
    documents_total: 3,
  },
};

async function pastConsent(s) {
  await s.text('hi');
  return s.tap('accept_terms');
}

describe('example flows', () => {
  test.each([['photo contest', contest], ['trail challenge', trail]])('%s validates against the example connector', (_n, def) => {
    const result = validate(def, { connectors: [{ ...connectorDef, _id: 'c1' }] });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });
});

describe('flow (a) Photo contest — fixed menu', () => {
  test('the first message shows the terms with accept/decline buttons (consent checked at the outside system first)', async () => {
    const s = session(contest, { replies: consentReplies });
    const r = await s.text('Hi');
    expect(s.calls[0]).toMatchObject({ action: 'check_consent', inputs: { phone: '+447700900001' } });
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0].type).toBe('buttons');
    expect(ids(r.messages[0])).toEqual(['accept_terms', 'decline_terms']);
    expect(r.state.awaiting).toBe('consent');
    expect(r.events.map(e => e.type)).toContain('flow.started');
  });

  test('consent is enforced: other input re-asks, "menu" does not skip it', async () => {
    const s = session(contest, { replies: consentReplies });
    await s.text('Hi');
    const r1 = await s.text('I want to send a photo');
    expect(r1.state.current_node).toBe('consent');
    expect(texts(r1)).toContain('To continue');
    expect(ids(r1.messages[r1.messages.length - 1])).toContain('accept_terms');
    const r2 = await s.text('menu');
    expect(r2.state.current_node).toBe('consent');
    expect(r2.events.some(e => e.type === 'flow.keyword')).toBe(false);
  });

  test('accepting records consent (version + outside system) and opens the menu', async () => {
    const s = session(contest, { replies: consentReplies });
    await s.text('Hi');
    const r = await s.tap('accept_terms');
    expect(r.consent).toMatchObject({ terms_version: '2027-05', source: 'flow' });
    expect(r.events.find(e => e.type === 'consent.accepted').data).toMatchObject({ terms_version: '2027-05' });
    expect(s.calls.map(c => c.action)).toContain('record_consent');
    expect(r.messages[r.messages.length - 1].type).toBe('list');
    expect(ids(r.messages[r.messages.length - 1])).toEqual(['send_entry', 'my_entries', 'faq', 'contacts']);
  });

  test('consent already at the outside system skips the terms', async () => {
    const s = session(contest, { replies: { check_consent: { ok: true, status: 200, data: { accepted: true } } } });
    const r = await s.text('Hi');
    expect(r.consent).toMatchObject({ source: 'connector' });
    expect(r.state.current_node).toBe('main_menu');
  });

  test('menu taps are matched by ID, not by title', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    const byTitle = await s.text('Send a photo');
    expect(byTitle.state.current_node).toBe('main_menu');
    expect(texts(byTitle)).toContain("didn't get that");
    const byId = await s.tap('send_entry', 'Something else entirely');
    expect(byId.state.current_node).toBe('ask_entry');
    expect(byId.events.find(e => e.type === 'flow.option_selected').data).toMatchObject({ node: 'main_menu', option: 'send_entry' });
  });

  test('two photos are submitted (file input = stored media), documents recorded, media marked forwarded', async () => {
    let n = 0;
    const s = session(contest, {
      replies: {
        ...consentReplies,
        submit_document: () => ({ ok: true, branch: 'success', status: 201, data: {}, outputs: { document_ref: `DOC-${++n}`, document_status: 'pending' } }),
      },
    });
    await pastConsent(s);
    await s.tap('send_entry');
    const photo = await s.media('image/jpeg', { file_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    const submit = s.calls.find(c => c.action === 'submit_document');
    expect(submit.inputs).toMatchObject({ phone: '+447700900001', file: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', campaign: 'PHOTO27', kind: 'contest_entry' });
    expect(photo.documents).toEqual([expect.objectContaining({ media_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', external_ref: 'DOC-1', status: 'pending' })]);
    expect(photo.forwardedMedia).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']);
    expect(texts(photo)).toContain('DOC-1');
    // confirmation + "send another?" buttons go out as ONE message
    expect(photo.messages).toHaveLength(1);
    expect(photo.messages[0]).toMatchObject({ type: 'buttons', merged: true });

    await s.tap('send_another');
    const second = await s.media('image/png', { file_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    expect(second.documents[0]).toMatchObject({ external_ref: 'DOC-2' });
  });

  test('wrong input re-asks the same step (text, audio, too large)', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('send_entry');
    const text = await s.text('here you go');
    expect(text.state.current_node).toBe('ask_entry');
    expect(texts(text)).toContain('I need a photo');
    const audio = await s.media('audio/ogg');
    expect(audio.state.current_node).toBe('ask_entry');
    expect(texts(audio)).toContain("isn't accepted");
    const big = await s.media('image/jpeg', { size: 20 * 1024 * 1024 });
    expect(big.state.current_node).toBe('ask_entry');
    expect(s.calls.some(c => c.action === 'submit_document')).toBe(false);
  });

  test('a file type outside allowed_types (PDF on a photo-only step) is refused', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('send_entry');
    const pdf = await s.media('application/pdf');
    expect(pdf.state.current_node).toBe('ask_entry');
    expect(texts(pdf)).toContain("isn't accepted");
    expect(s.calls.some(c => c.action === 'submit_document')).toBe(false);
  });

  test('API branches: duplicate and unreadable', async () => {
    const s = session(contest, {
      replies: { ...consentReplies, submit_document: { ok: false, branch: 'duplicate', status: 409, data: {}, outputs: {} } },
    });
    await pastConsent(s);
    await s.tap('send_entry');
    const dup = await s.media('image/png');
    expect(texts(dup)).toContain('already sent this photo');
    expect(dup.documents).toEqual([]);
    expect(dup.forwardedMedia).toEqual([]);
    expect(dup.events.find(e => e.type === 'api_call.failed').data.branch).toBe('duplicate');
  });

  test('"my entries" renders validated / pending / rejected with reasons', async () => {
    const s = session(contest, { replies: { ...consentReplies, list_documents: listReply } });
    await pastConsent(s);
    const r = await s.tap('my_entries');
    const body = texts(r);
    expect(body).toMatch(/Approved\n• DOC-1 — 2027-07-01/);
    expect(body).toMatch(/Pending\n• DOC-2/);
    expect(body).toMatch(/Rejected\n• DOC-3 — Photo too blurry/);
    expect(body).toContain('(3)');
  });

  test('"menu" goes back to the main menu from anywhere after consent', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('faq');
    const r = await s.text('  MENU! ');
    expect(r.state.current_node).toBe('main_menu');
  });

  test('FAQ answers are tagged for statistics', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('faq');
    const r = await s.tap('faq_how');
    expect(r.events.find(e => e.type === 'flow.option_selected').data).toMatchObject({ option: 'faq_how', tag: 'faq' });
  });

  test('after max retries the fallback goes to the menu', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('faq');
    for (let i = 0; i < 3; i++) await s.text('???');
    const r = await s.text('???');
    expect(r.state.current_node).toBe('main_menu');
  });

  test('outside the campaign dates only the closed message is sent (and not on every message)', async () => {
    const s = session(contest, { now: new Date('2027-11-01T10:00:00Z'), replies: consentReplies });
    const r = await s.text('Hi');
    expect(texts(r)).toContain("isn't open right now");
    expect(s.calls).toHaveLength(0);
    const again = await s.text('hello?');
    expect(again.messages).toHaveLength(0);
  });

  test('French numbers get French texts', async () => {
    const s = session(contest, { phone: '+33612345678', replies: consentReplies });
    const r = await s.text('Bonjour');
    expect(r.state.locale).toBe('fr-FR');
    expect(texts(r)).toContain('Bienvenue');
    expect(r.messages[0].buttons.map(b => b.title)).toEqual(["J'accepte", 'Non merci']);
  });

  test('every message stays within WhatsApp limits', async () => {
    const s = session(contest, { replies: { ...consentReplies, list_documents: listReply } });
    const all = [];
    all.push(...(await s.text('hi')).messages);
    all.push(...(await s.tap('accept_terms')).messages);
    all.push(...(await s.tap('my_entries')).messages);
    all.push(...(await s.tap('back_menu')).messages);
    all.push(...(await s.tap('contacts')).messages);
    for (const m of all) expect(checkMessage(m)).toEqual([]);
  });

  test('session expiry: resume keeps the step, restart starts over', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('send_entry');
    s.clock = new Date(IN_CAMPAIGN.getTime() + 25 * 3600 * 1000);
    const resumed = await s.media('image/jpeg');
    expect(s.calls.some(c => c.action === 'submit_document')).toBe(true);
    expect(resumed.state.status).toBe('active');

    const def = clone(contest);
    def.session.on_expiry = 'restart';
    const t = session(def, { replies: consentReplies, participant: { consent: { terms_version: '2027-05', terms_accepted_at: IN_CAMPAIGN } } });
    await t.text('hi');
    await t.tap('send_entry');
    t.clock = new Date(IN_CAMPAIGN.getTime() + 25 * 3600 * 1000);
    const restarted = await t.media('image/jpeg');
    expect(restarted.events.find(e => e.type === 'flow.started').data.reason).toBe('expired');
    expect(restarted.state.current_node).toBe('main_menu');
  });

  test('declining ends the flow; the next message starts again', async () => {
    const s = session(contest, { replies: consentReplies });
    await s.text('hi');
    const r = await s.tap('decline_terms');
    expect(r.state.status).toBe('completed');
    expect(r.events.map(e => e.type)).toContain('consent.declined');
    const again = await s.text('hi');
    expect(again.state.current_node).toBe('consent');
  });
});

describe('flow (b) Trail challenge — AI mode', () => {
  const progress = { ok: true, status: 200, data: { completed: 1 }, outputs: { regions: [{ name: 'North Ridge', done: 2, goal: 3 }, { name: 'Lakeside', done: 3, goal: 3, complete: true }], regions_completed: 1 } };

  test('free text at the menu is answered by the AI step (no greeting first)', async () => {
    const s = session(trail, { ai: [{ reply: 'Each region is complete after 3 approved check-ins.' }] });
    await pastConsent(s);
    const r = await s.text('how many check-ins do I need per region?');
    expect(s.aiCalls[0]).toMatchObject({ text: 'how many check-ins do I need per region?' });
    expect(s.aiCalls[0].node.id).toBe('ai_help');
    expect(r.messages.map(m => m.text)).toEqual(['Each region is complete after 3 approved check-ins.']);
    expect(r.state.current_node).toBe('ai_help');
    expect(r.events.find(e => e.type === 'ai_turn').data).toMatchObject({ prompt_tokens: 10, total_tokens: 15 });
    expect(r.state.ai.turns).toBe(1);
  });

  test('the AI hands control back to the flow for document submission', async () => {
    const s = session(trail, { ai: [{ reply: 'Sure!', exit: 'submit_checkin' }], replies: { submit_document: { ok: true, branch: 'success', status: 201, data: {}, outputs: { document_ref: 'DOC-9' } } } });
    await pastConsent(s);
    const r = await s.text('I want to send a check-in');
    expect(r.state.current_node).toBe('ask_checkin');
    expect(r.state.awaiting).toBe('media');
    const sent = await s.media('image/jpeg');
    expect(s.calls.find(c => c.action === 'submit_document')).toBeDefined();
    expect(sent.documents[0].external_ref).toBe('DOC-9');
  });

  test('a file sent during the AI step goes to collect_media → api_call, never to the LLM', async () => {
    const s = session(trail, { ai: [{ reply: 'Go on.' }], replies: { submit_document: { ok: true, branch: 'success', status: 201, data: {}, outputs: { document_ref: 'DOC-5' } } } });
    await pastConsent(s);
    await s.tap('ask_question');
    const before = s.aiCalls.length;
    const r = await s.media('image/jpeg');
    expect(s.aiCalls.length).toBe(before);
    expect(r.documents[0].external_ref).toBe('DOC-5');
  });

  test('the AI can\'t run, or skip, before consent', async () => {
    const s = session(trail, { ai: [{ reply: 'x', exit: 'show_progress' }] });
    const first = await s.text("what's my progress?");
    expect(first.state.current_node).toBe('consent');
    expect(s.aiCalls).toHaveLength(0);

    // Even if the run were somehow sitting on the AI step without consent, its exit can't
    // reach the API call: the engine sends the participant back to the consent gate
    const forced = clone(first.state);
    forced.current_node = 'ai_help';
    forced.awaiting = 'ai';
    const engine = new FlowEngine({ definition: trail, state: forced, participant: s.participant, effects: s.effects, now: IN_CAMPAIGN });
    const r = await engine.handle({ kind: 'text', text: 'show my progress' });
    expect(r.state.current_node).toBe('consent');
    expect(r.events.some(e => e.type === 'flow.consent_enforced')).toBe(true);
    expect(s.calls.some(c => c.action === 'get_progress')).toBe(false);
  });

  test('only declared exits are followed', async () => {
    const s = session(trail, { ai: [{ reply: 'Ok', exit: 'delete_everything' }] });
    await pastConsent(s);
    const r = await s.text('hi');
    expect(r.state.current_node).toBe('ai_help');
  });

  test('progress by trail region', async () => {
    const s = session(trail, { replies: { get_progress: progress } });
    await pastConsent(s);
    const r = await s.tap('my_progress');
    const body = texts(r);
    expect(body).toContain('• North Ridge: 2/3');
    expect(body).toContain('• Lakeside: 3/3 ✅');
    expect(r.participantPatch).toEqual({ regions_completed: 1 });
  });

  test('after max_turns the AI step returns to the menu', async () => {
    const def = clone(trail);
    def.nodes.find(n => n.id === 'ai_help').max_turns = 2;
    const s = session(def, { ai: [{ reply: 'a' }, { reply: 'b' }] });
    await pastConsent(s);
    await s.text('question 1');
    const r = await s.text('question 2');
    expect(r.state.current_node).toBe('main_menu');
  });
});

describe('engine details', () => {
  const tiny = extra => ({
    default_locale: 'en-GB',
    locales: ['en-GB'],
    start_node: 'ask',
    nodes: [
      { id: 'ask', type: 'collect_text', prompt: 'What is your membership number?', variable: 'member_no', validation: { type: 'regex', pattern: '^\\d{9}$' }, invalid_message: 'Invalid membership number.', next: 'check' },
      { id: 'check', type: 'condition', branches: [{ when: { var: 'member_no', op: 'starts_with', value: '5' }, next: 'family' }], else: 'individual' },
      { id: 'family', type: 'set_variable', set: { kind: 'family', 'participant.count': { op: 'increment', by: 1 } }, next: 'done' },
      { id: 'individual', type: 'set_variable', set: { kind: 'individual' }, next: 'done' },
      { id: 'done', type: 'end', message: 'Thanks, {{kind}}!' },
    ],
    ...extra,
  });

  test('collect_text validation, condition and set_variable (incl. participant variables)', async () => {
    const s = session(tiny());
    await s.text('hi');
    const bad = await s.text('123');
    expect(texts(bad)).toContain('Invalid membership number.');
    const ok = await s.text('509999999');
    expect(texts(ok)).toBe('Thanks, family!');
    expect(ok.participantPatch).toEqual({ count: 1 });
    expect(ok.state.status).toBe('completed');
  });

  test('the validator catches broken flows', () => {
    const def = tiny();
    def.nodes.push({ id: 'orphan', type: 'message', text: 'x', next: 'done' });
    def.nodes.push({ id: 'menu', type: 'buttons', text: 'x', buttons: [{ id: 'a', title: 'A title that is far too long', next: 'done' }, { id: 'b', title: 'b' }, { id: 'c', title: 'c', next: 'nowhere' }, { id: 'd', title: 'd', next: 'done' }] });
    def.global_keywords = [{ keywords: ['menu'], goto: 'menu' }];
    const r = validate(def);
    const codes = r.errors.map(e => e.code);
    expect(codes).toEqual(expect.arrayContaining(['unreachable_node', 'meta_limit_exceeded', 'missing_transition', 'unknown_target']));
    expect(r.errors.find(e => e.code === 'unreachable_node').node).toBe('orphan');
    expect(r.valid).toBe(false);
  });

  test('the validator refuses AI tools that send files and unknown connectors', () => {
    const def = clone(trail);
    def.nodes.find(n => n.id === 'ai_help').tools.push({ connector: 'club_api', action: 'submit_document' });
    def.nodes.find(n => n.id === 'fetch_progress').connector = 'nope';
    const r = validate(def, { connectors: [{ ...connectorDef, _id: 'c1' }] });
    const codes = r.errors.map(e => e.code);
    expect(codes).toContain('action_not_allowed_for_ai');
    expect(codes).toContain('unknown_connector');
  });

  test('the validator checks list limits (10 rows) and templates', () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({ id: `r${i}`, title: `Row ${i}`, next: 'end' }));
    const r = validate({
      start_node: 'l',
      nodes: [
        { id: 'l', type: 'list', text: 'Pick {{#broken}}', button_label: 'See', sections: [{ rows }] },
        { id: 'end', type: 'end' },
      ],
    });
    expect(r.errors.map(e => e.message).join('\n')).toMatch(/11 rows/);
    expect(r.errors.map(e => e.code)).toContain('invalid_template');
  });
});

describe('regressions found in review', () => {
  test('example flows never ask participants to type an opt-out keyword', () => {
    const { DEFAULT_KEYWORDS } = require('../src/services/optOutService');
    const text = JSON.stringify([contest, trail]).toLowerCase();
    for (const kw of DEFAULT_KEYWORDS) {
      const w = kw.toLowerCase();
      expect(text.includes(`*${w}*`) || text.includes(`"${w}"`)).toBe(false);
    }
  });

  test('consent holds across turns without a participant record (website/API chat)', async () => {
    let state = null;
    const effects = { callAction: async () => ({ ok: true, status: 404, data: { accepted: false }, outputs: {} }), runAi: async () => ({}) };
    const turnIn = async input => {
      const r = await new FlowEngine({ definition: contest, state, participant: null, effects, now: IN_CAMPAIGN }).handle(input);
      state = r.state;
      return r;
    };
    await turnIn({ kind: 'text', text: 'hi' });
    await turnIn({ kind: 'choice', choice: { id: 'accept_terms' } });
    const r = await turnIn({ kind: 'choice', choice: { id: 'faq' } });
    expect(r.state.current_node).toBe('faq_menu');
  });

  test('a tap whose ID matches a keyword follows its own transition; the keyword payload still works', async () => {
    const s = session(contest, { replies: consentReplies });
    await pastConsent(s);
    await s.tap('faq');
    await s.tap('faq_how');
    const own = await s.tap('more_faq');
    expect(own.state.current_node).toBe('faq_menu');
    const viaPayload = await s.tap('menu', 'See menu'); // template quick reply payload
    expect(viaPayload.state.current_node).toBe('main_menu');
  });

  test('each set_variable assignment sees the previous one', async () => {
    const def = {
      start_node: 's',
      nodes: [
        { id: 's', type: 'set_variable', set: { a: 2, b: '{{a}}' }, next: 'e' },
        { id: 'e', type: 'end', message: '{{b}}' },
      ],
    };
    const s = session(def);
    expect(texts(await s.text('x'))).toBe('2');
  });

  test('the validator rejects on_free_text that is not an AI step', () => {
    const def = clone(contest);
    def.nodes.find(n => n.id === 'main_menu').on_free_text = 'contacts';
    const r = validate(def, { connectors: [{ ...connectorDef, _id: 'c1' }] });
    expect(r.errors.map(e => e.code)).toContain('invalid_on_free_text');
  });
});
