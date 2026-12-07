'use strict';

/**
 * Marketing consent in consent_gate: the none / combined / optional modes,
 * the validator rules, record_action's `marketing` input, check_action's
 * marketing_accepted_path and re-offering with ask_again_after_days.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key';

const { FlowEngine } = require('../src/services/flow/engine');
const { validate } = require('../src/services/flow/validator');
const connectorDef = require('../docs/examples/campaign/club-api-connector.json');

const NOW = new Date('2027-07-15T10:00:00Z');
const DAY = 24 * 3600 * 1000;

/** A small flow: consent gate → menu. `gate` overrides the gate's fields. */
function flow(gate = {}) {
  return {
    default_locale: 'en-GB',
    locales: ['en-GB'],
    start_node: 'consent',
    nodes: [
      {
        id: 'consent',
        type: 'consent_gate',
        terms_version: '2027-05',
        text: 'To take part, please accept the contest rules.',
        accept: { title: 'I accept', aliases: ['yes'] },
        decline: { title: 'No thanks', message: 'Maybe next time.' },
        record_action: { connector: 'club_api', action: 'record_consent', inputs: { phone: '{{participant.phone}}', terms_version: '2027-05' } },
        next: 'menu',
        ...gate,
      },
      { id: 'menu', type: 'buttons', text: 'What would you like to do?', buttons: [{ id: 'enter', title: 'Enter', next: 'bye' }] },
      { id: 'bye', type: 'end', message: 'Bye' },
    ],
  };
}

const NOTICE = 'Tap "I accept + news" to also get club news and offers on WhatsApp. You can stop them at any time.';

/** Runs inputs through the engine, carrying state and participant effects like the runtime. */
function session(definition, { participant = {}, replies = {}, now = NOW } = {}) {
  const calls = [];
  const p = { phone: '+447700900001', consent: {}, variables: {}, document_counts: {}, ...participant };
  let state = null;
  let clock = new Date(now);
  const effects = {
    callAction: jest.fn(async ({ action, inputs, purpose }) => {
      calls.push({ action, inputs, purpose });
      return replies[action] || { ok: true, branch: 'success', status: 200, data: {}, outputs: {} };
    }),
    runAi: jest.fn(async () => ({ reply: 'ok' })),
  };
  const send = async input => {
    const engine = new FlowEngine({ definition, state, participant: p, effects, now: clock, flowId: 'flow-1', version: 1 });
    const result = await engine.handle(input);
    state = result.state;
    if (result.consent) Object.assign(p.consent, { terms_version: result.consent.terms_version, terms_accepted_at: clock });
    if (result.marketing) Object.assign(p.consent, { marketing: result.marketing.value, marketing_at: clock, marketing_source: result.marketing.source });
    if (result.marketingAsked) p.consent.marketing_asked_at = clock;
    clock = new Date(clock.getTime() + 1000);
    return result;
  };
  return {
    text: t => send({ kind: 'text', text: t }),
    tap: id => send({ kind: 'choice', choice: { id, title: id } }),
    calls,
    participant: p,
    set clock(d) {
      clock = d;
    },
  };
}

const event = (r, type) => r.events.find(e => e.type === type)?.data;
const buttonIds = r => r.messages.find(m => m.type === 'buttons').buttons.map(b => b.id);

describe('marketing: "none" (default) — today\'s behaviour', () => {
  test('accepting records the terms only; consent.accepted says marketing false and the mode', async () => {
    const s = session(flow());
    const first = await s.text('hi');
    expect(buttonIds(first)).toEqual(['accept_terms', 'decline_terms']);
    expect(first.marketingAsked).toBe(false);
    const r = await s.tap('accept_terms');
    expect(r.consent).toMatchObject({ terms_version: '2027-05', source: 'flow' });
    expect(r.marketing).toBeNull();
    expect(event(r, 'consent.accepted')).toMatchObject({ terms_version: '2027-05', marketing: false, marketing_mode: 'none' });
    // record_action keeps its inputs: no `marketing` added
    expect(s.calls.find(c => c.action === 'record_consent').inputs).toEqual({ phone: '+447700900001', terms_version: '2027-05' });
  });

  test('consent.accepted reports an earlier marketing consent (e.g. given through the API)', async () => {
    const s = session(flow(), { participant: { consent: { marketing: true, marketing_at: NOW } } });
    await s.text('hi');
    const r = await s.tap('accept_terms');
    expect(event(r, 'consent.accepted').marketing).toBe(true);
    expect(r.marketing).toBeNull();
  });
});

describe('marketing: "combined"', () => {
  const def = () => flow({ marketing: 'combined', marketing_notice: 'By accepting you also agree to receive club news on WhatsApp.' });

  test('the notice is in the same message as the terms; one accept records terms and marketing', async () => {
    const s = session(def());
    const first = await s.text('hi');
    const msg = first.messages.find(m => m.type === 'buttons');
    expect(msg.body).toBe('To take part, please accept the contest rules.\n\nBy accepting you also agree to receive club news on WhatsApp.');
    expect(buttonIds(first)).toEqual(['accept_terms', 'decline_terms']);

    const r = await s.tap('accept_terms');
    expect(r.consent).toMatchObject({ terms_version: '2027-05' });
    // The version of a combined consent is the terms version
    expect(r.marketing).toEqual({ value: true, version: '2027-05', source: 'flow:flow-1:consent', mode: 'combined', node_id: 'consent' });
    expect(event(r, 'consent.accepted')).toMatchObject({ marketing: true, marketing_mode: 'combined' });
    expect(r.state.current_node).toBe('menu');
  });

  test('record_action gets the marketing input', async () => {
    const s = session(def());
    await s.text('hi');
    await s.tap('accept_terms');
    expect(s.calls.find(c => c.action === 'record_consent').inputs).toEqual({ phone: '+447700900001', terms_version: '2027-05', marketing: true });
  });

  test('declining records nothing', async () => {
    const s = session(def());
    await s.text('hi');
    const r = await s.tap('decline_terms');
    expect(r.consent).toBeNull();
    expect(r.marketing).toBeNull();
  });
});

describe('marketing: "optional", second button (default)', () => {
  const def = (extra = {}) =>
    flow({ marketing: 'optional', marketing_notice: NOTICE, marketing_notice_version: 'news-v1', ...extra });

  test('the terms message has three buttons and the notice', async () => {
    const s = session(def());
    const first = await s.text('hi');
    const msg = first.messages.find(m => m.type === 'buttons');
    expect(msg.body).toContain(NOTICE);
    expect(msg.buttons).toEqual([
      { id: 'accept_terms', title: 'I accept' },
      { id: 'accept_marketing', title: 'I accept + news' },
      { id: 'decline_terms', title: 'No thanks' },
    ]);
    expect(first.marketingAsked).toBe(true);
  });

  test('"I accept + news" records terms and marketing (notice version, source, mode)', async () => {
    const s = session(def());
    await s.text('hi');
    const r = await s.tap('accept_marketing');
    expect(r.consent).toMatchObject({ terms_version: '2027-05', source: 'flow' });
    expect(r.marketing).toEqual({ value: true, version: 'news-v1', source: 'flow:flow-1:consent', mode: 'optional', node_id: 'consent' });
    expect(event(r, 'consent.accepted')).toMatchObject({ marketing: true, marketing_mode: 'optional' });
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe(true);
    expect(r.state.current_node).toBe('menu');
  });

  test('"I accept" records the terms and a "no" to marketing; the flow goes on', async () => {
    const s = session(def());
    await s.text('hi');
    const r = await s.tap('accept_terms');
    expect(r.consent).toMatchObject({ terms_version: '2027-05' });
    expect(r.marketing).toMatchObject({ value: false, version: 'news-v1', mode: 'optional' });
    expect(event(r, 'consent.accepted').marketing).toBe(false);
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe(false);
    expect(r.state.current_node).toBe('menu');
  });

  test('"I accept" never withdraws an earlier yes', async () => {
    const s = session(def(), { participant: { consent: { marketing: true, marketing_at: NOW } } });
    await s.text('hi');
    const r = await s.tap('accept_terms');
    expect(r.marketing).toBeNull();
    expect(event(r, 'consent.accepted').marketing).toBe(true);
  });

  test('custom ids, titles and aliases', async () => {
    const s = session(def({ marketing_accept: { id: 'yes_news', title: 'Yes + news', aliases: ['yes and news'] } }));
    const first = await s.text('hi');
    expect(buttonIds(first)).toEqual(['accept_terms', 'yes_news', 'decline_terms']);
    const r = await s.text('Yes and news');
    expect(r.marketing).toMatchObject({ value: true });
  });

  test('a node setting record_action inputs.marketing itself wins', async () => {
    const d = def();
    d.nodes[0].record_action.inputs.marketing = 'custom';
    const s = session(d);
    await s.text('hi');
    await s.tap('accept_marketing');
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe('custom');
  });
});

describe('marketing: "optional", follow-up question', () => {
  const def = (extra = {}) =>
    flow({
      marketing: 'optional',
      marketing_ask: 'question',
      marketing_notice: 'Would you also like club news and offers on WhatsApp?',
      marketing_notice_version: 'news-v1',
      ...extra,
    });

  test('the terms have no marketing button; after accepting, a yes/no question follows', async () => {
    const s = session(def());
    const first = await s.text('hi');
    expect(buttonIds(first)).toEqual(['accept_terms', 'decline_terms']);
    expect(first.messages[0].body).not.toContain('club news');
    expect(first.marketingAsked).toBe(false);

    const r = await s.tap('accept_terms');
    expect(r.consent).toMatchObject({ terms_version: '2027-05' });
    expect(r.marketing).toBeNull();
    expect(r.marketingAsked).toBe(true);
    expect(r.state).toMatchObject({ current_node: 'consent', awaiting: 'marketing' });
    const q = r.messages.find(m => m.type === 'buttons');
    expect(q.body).toBe('Would you also like club news and offers on WhatsApp?');
    expect(q.buttons).toEqual([{ id: 'accept_marketing', title: 'Yes, please' }, { id: 'decline_marketing', title: 'No, thanks' }]);
    // record_action waits for the answer
    expect(s.calls.find(c => c.action === 'record_consent')).toBeUndefined();
  });

  test('yes records marketing, then record_action and the next step', async () => {
    const s = session(def());
    await s.text('hi');
    await s.tap('accept_terms');
    const r = await s.tap('accept_marketing');
    expect(r.marketing).toEqual({ value: true, version: 'news-v1', source: 'flow:flow-1:consent', mode: 'optional', node_id: 'consent' });
    expect(s.calls.filter(c => c.action === 'record_consent')).toHaveLength(1);
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe(true);
    expect(r.state.current_node).toBe('menu');
  });

  test('no records false; the flow goes on', async () => {
    const s = session(def());
    await s.text('hi');
    await s.tap('accept_terms');
    const r = await s.tap('decline_marketing');
    expect(r.marketing).toMatchObject({ value: false });
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe(false);
    expect(r.state.current_node).toBe('menu');
  });

  test('ignoring the question never blocks: anything else skips it (nothing recorded)', async () => {
    const s = session(def());
    await s.text('hi');
    await s.tap('accept_terms');
    const r = await s.text('what are the prizes?');
    expect(r.marketing).toBeNull();
    expect(r.events.some(e => e.type === 'flow.input_invalid')).toBe(false);
    expect(r.state.current_node).toBe('menu');
    // The terms still reach the outside system
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe(false);
  });

  test('a participant who already said yes is not asked', async () => {
    const s = session(def(), { participant: { consent: { marketing: true, marketing_at: NOW } } });
    await s.text('hi');
    const r = await s.tap('accept_terms');
    expect(r.marketingAsked).toBe(false);
    expect(r.state.current_node).toBe('menu');
  });
});

describe('re-offering marketing to returning participants (ask_again_after_days)', () => {
  const accepted = extra => ({ consent: { terms_version: '2027-05', terms_accepted_at: new Date(NOW.getTime() - 60 * DAY), ...extra } });
  const def = (extra = {}) => flow({ marketing: 'optional', marketing_notice: NOTICE, marketing_notice_version: 'news-v1', ...extra });

  test('default: never — a returning participant goes straight through', async () => {
    const s = session(def(), { participant: accepted({ marketing: false, marketing_at: new Date(NOW.getTime() - 400 * DAY) }) });
    const r = await s.text('hi');
    expect(r.state.current_node).toBe('menu');
    expect(r.marketingAsked).toBe(false);
  });

  test('offered again once the days have passed (false or unknown); yes is recorded', async () => {
    const s = session(def({ ask_again_after_days: 30 }), { participant: accepted({ marketing: false, marketing_at: new Date(NOW.getTime() - 31 * DAY) }) });
    const r = await s.text('hi');
    expect(r.marketingAsked).toBe(true);
    expect(r.state).toMatchObject({ current_node: 'consent', awaiting: 'marketing' });
    expect(buttonIds(r)).toEqual(['accept_marketing', 'decline_marketing']);
    expect(r.consent).toBeNull(); // terms not recorded again

    const yes = await s.tap('accept_marketing');
    expect(yes.marketing).toMatchObject({ value: true, mode: 'optional' });
    expect(s.calls.find(c => c.action === 'record_consent').inputs.marketing).toBe(true);
    expect(yes.state.current_node).toBe('menu');

    const unknown = session(def({ ask_again_after_days: 30 }), { participant: accepted() });
    expect((await unknown.text('hi')).marketingAsked).toBe(true);
  });

  test('not before the days have passed (since the last offer or answer), and never after a yes', async () => {
    const recent = session(def({ ask_again_after_days: 30 }), { participant: accepted({ marketing_asked_at: new Date(NOW.getTime() - 10 * DAY) }) });
    expect((await recent.text('hi')).state.current_node).toBe('menu');
    const yes = session(def({ ask_again_after_days: 30 }), { participant: accepted({ marketing: true, marketing_at: new Date(NOW.getTime() - 400 * DAY) }) });
    expect((await yes.text('hi')).state.current_node).toBe('menu');
  });

  test('a skipped re-offer records nothing and does not call record_action', async () => {
    const s = session(def({ ask_again_after_days: 30 }), { participant: accepted() });
    await s.text('hi');
    const r = await s.text('menu please');
    expect(r.marketing).toBeNull();
    expect(s.calls.find(c => c.action === 'record_consent')).toBeUndefined();
    expect(r.state.current_node).toBe('menu');
  });
});

describe('consent given on the partner platform (check_action)', () => {
  const check = (extra = {}) => ({ connector: 'club_api', action: 'check_consent', inputs: { phone: '{{participant.phone}}' }, accepted_path: '$.accepted', ...extra });

  test('marketing_accepted_path: marketing given on the partner platform is respected', async () => {
    const s = session(flow({ marketing: 'optional', marketing_notice: NOTICE, check_action: check({ marketing_accepted_path: '$.marketing' }) }), {
      replies: { check_consent: { ok: true, status: 200, data: { accepted: true, marketing: true }, outputs: {} } },
    });
    const r = await s.text('hi');
    expect(r.consent).toMatchObject({ source: 'connector' });
    expect(r.marketing).toMatchObject({ value: true, source: 'connector:flow-1:consent', mode: 'optional' });
    expect(event(r, 'consent.accepted')).toMatchObject({ source: 'connector', marketing: true });
    expect(r.state.current_node).toBe('menu');
  });

  test('marketing false or missing on the partner side leaves it unchanged', async () => {
    const s = session(flow({ marketing: 'optional', marketing_notice: NOTICE, check_action: check({ marketing_accepted_path: '$.marketing' }) }), {
      replies: { check_consent: { ok: true, status: 200, data: { accepted: true, marketing: false }, outputs: {} } },
    });
    const r = await s.text('hi');
    expect(r.consent).toMatchObject({ source: 'connector' });
    expect(r.marketing).toBeNull();
  });

  test('without marketing_accepted_path only the terms are taken over', async () => {
    const s = session(flow({ check_action: check() }), { replies: { check_consent: { ok: true, status: 200, data: { accepted: true, marketing: true }, outputs: {} } } });
    const r = await s.text('hi');
    expect(r.marketing).toBeNull();
  });
});

describe('chats without a participant record (website/API)', () => {
  test('the marketing choice is kept on the run and reported in consent.accepted', async () => {
    const effects = { callAction: async () => ({ ok: true, status: 200, data: {}, outputs: {} }), runAi: async () => ({}) };
    const def = flow({ marketing: 'optional', marketing_notice: NOTICE });
    let r = await new FlowEngine({ definition: def, state: null, participant: null, effects, now: NOW }).handle({ kind: 'text', text: 'hi' });
    r = await new FlowEngine({ definition: def, state: r.state, participant: null, effects, now: NOW }).handle({ kind: 'choice', choice: { id: 'accept_marketing' } });
    expect(r.state.consent).toMatchObject({ terms_version: '2027-05', marketing: true });
    expect(event(r, 'consent.accepted').marketing).toBe(true);
  });
});

describe('validator', () => {
  const connectors = [{ ...connectorDef, _id: 'c1' }];
  const codes = def => {
    const r = validate(def, { connectors });
    return { errors: r.errors.map(e => e.code), warnings: r.warnings.map(w => w.code), valid: r.valid };
  };

  test('the three modes validate when configured', () => {
    expect(codes(flow()).valid).toBe(true);
    expect(codes(flow({ marketing: 'combined', marketing_notice: 'You also agree to receive club news.' })).valid).toBe(true);
    expect(codes(flow({ marketing: 'optional', marketing_notice: NOTICE, marketing_notice_version: 'v1', ask_again_after_days: 90 })).valid).toBe(true);
    expect(codes(flow({ marketing: 'optional', marketing_ask: 'question', marketing_notice: 'News?', marketing_notice_version: 'v1' })).valid).toBe(true);
  });

  test('"combined" without a marketing_notice is rejected', () => {
    const r = codes(flow({ marketing: 'combined' }));
    expect(r.valid).toBe(false);
    expect(r.errors).toContain('missing_marketing_notice');
  });

  test('a follow-up question needs a notice; a second button only warns without one', () => {
    expect(codes(flow({ marketing: 'optional', marketing_ask: 'question' })).errors).toContain('missing_marketing_notice');
    const button = codes(flow({ marketing: 'optional', marketing_notice_version: 'v1' }));
    expect(button.valid).toBe(true);
    expect(button.warnings).toContain('missing_marketing_notice');
  });

  test('bad mode, ask, days, ids, path and lengths are rejected', () => {
    expect(codes(flow({ marketing: 'always' })).errors).toContain('invalid_marketing_mode');
    expect(codes(flow({ marketing: 'optional', marketing_notice: NOTICE, marketing_ask: 'popup' })).errors).toContain('invalid_marketing_ask');
    expect(codes(flow({ marketing: 'optional', marketing_notice: NOTICE, ask_again_after_days: 0 })).errors).toContain('invalid_number');
    expect(codes(flow({ marketing: 'optional', marketing_notice: NOTICE, marketing_accept: { id: 'accept_terms' } })).errors).toContain('duplicate_option_id');
    expect(codes(flow({ marketing: 'optional', marketing_notice: NOTICE, marketing_accept: { title: 'Yes, and send me all the news' } })).errors).toContain('meta_limit_exceeded');
    expect(codes(flow({ marketing: 'combined', marketing_notice: 'x'.repeat(1000) })).errors).toContain('meta_limit_exceeded');
    const badPath = flow({ marketing: 'optional', marketing_notice: NOTICE, check_action: { connector: 'club_api', action: 'check_consent', inputs: { phone: '{{participant.phone}}' }, marketing_accepted_path: '$.a[' } });
    expect(codes(badPath).errors).toContain('invalid_jsonpath');
  });

  test('ask_again_after_days outside "optional" and a missing notice version warn', () => {
    expect(codes(flow({ ask_again_after_days: 30 })).warnings).toContain('marketing_option_ignored');
    expect(codes(flow({ marketing: 'optional', marketing_notice: NOTICE })).warnings).toContain('missing_marketing_notice_version');
  });
});
