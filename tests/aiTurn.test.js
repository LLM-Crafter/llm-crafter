'use strict';

/**
 * Item 2 — ai_turn rules enforced by the engine, not the prompt:
 * only listed tools run, identity inputs are fixed, statuses/points need a
 * tool result (grounding guard), the model leaves only through declared exits.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key';

const connectorService = require('../src/services/connectors/connectorService');
const { runAiTurn, checkGrounding } = require('../src/services/flow/aiTurn');
const trail = require('../docs/examples/campaign/flow-trail-challenge.json');
const connectorDef = require('../docs/examples/campaign/club-api-connector.json');

const node = trail.nodes.find(n => n.id === 'ai_help');
const connector = { ...JSON.parse(JSON.stringify(connectorDef)), _id: 'c1', organization: 'o', project: 'p' };
const loadConnector = async () => connector;
const view = { participant: { phone: '+447700900001', profile_name: 'Alex', variables: { points: 7 } } };
const agent = { llm_settings: { model: 'test-model' } };

/** Scripted LLM: each call returns the next step. */
function scriptedLlm(steps) {
  let i = 0;
  const calls = [];
  const next = (kind, args) => {
    calls.push({ kind, ...args });
    const step = steps[Math.min(i++, steps.length - 1)];
    return { content: step.content || '', tool_calls: step.tool_calls || [], assistantMessage: { role: 'assistant' }, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.0002 } };
  };
  return {
    calls,
    generateToolCompletion: jest.fn(async (model, prompt, tools, rounds, params, system) => next('tools', { model, prompt, tools, rounds, system })),
    generateCompletion: jest.fn(async (model, prompt, params, system) => next('plain', { model, prompt, system })),
  };
}

const run = (llm, text = "what's my progress?") =>
  runAiTurn({ agent, node, definition: trail, text, view, transcript: [], locale: 'en-GB', loadConnector, llm });

beforeEach(() => {
  jest.spyOn(connectorService, 'executeAction').mockResolvedValue({ ok: true, status: 200, data: {}, outputs: { regions: [{ name: 'North Ridge', done: 2, goal: 3 }], regions_completed: 1 } });
});
afterEach(() => jest.restoreAllMocks());

test('offers only the node\'s tools (+ return_to_flow), with identity inputs hidden', async () => {
  const llm = scriptedLlm([{ content: 'Hi!' }]);
  await run(llm);
  const tools = llm.calls[0].tools;
  expect(tools.map(t => t.name).sort()).toEqual(['get_progress', 'get_status', 'return_to_flow']);
  const progress = tools.find(t => t.name === 'get_progress');
  expect(progress.parameters.properties.phone).toBeUndefined();
  expect(llm.calls[0].system).toContain('Never state document statuses');
  expect(llm.calls[0].system).toContain('3 approved check-ins'); // FAQ context
});

test('a tool that is not listed is refused and never executed', async () => {
  const llm = scriptedLlm([
    { tool_calls: [{ id: 't1', name: 'submit_document', arguments: '{"phone":"+447700900001"}' }] },
    { content: "I can't do that here." },
  ]);
  const res = await run(llm);
  expect(connectorService.executeAction).not.toHaveBeenCalled();
  expect(res.tools_used).toEqual([expect.objectContaining({ tool: 'submit_document', ok: false, refused: true })]);
  const refusal = llm.calls[1].rounds[0].results[0];
  expect(refusal).toMatchObject({ is_error: true });
});

test('the engine fixes the participant\'s phone; the model can\'t query someone else', async () => {
  const llm = scriptedLlm([
    { tool_calls: [{ id: 't1', name: 'get_progress', arguments: '{"phone":"+33699999999"}' }] },
    { content: 'North Ridge: 2/3.' },
  ]);
  const res = await run(llm);
  expect(connectorService.executeAction).toHaveBeenCalledWith(connector, 'get_progress', { phone: '+447700900001' });
  expect(res.reply).toBe('North Ridge: 2/3.');
  expect(res.guard).toBeNull();
});

test('stating points without a tool result is blocked (regenerated, then replaced)', async () => {
  const llm = scriptedLlm([{ content: 'You have 7 points!' }, { content: 'You have 7 points, well done!' }]);
  const res = await run(llm, 'how many points do I have?');
  expect(res.guard).toMatchObject({ action: 'replaced' });
  expect(res.reply).toContain("I can't confirm that here");
});

test('a corrected answer after the guard is kept', async () => {
  const llm = scriptedLlm([{ content: 'You have 7 points!' }, { content: 'Tap My progress to see your points.' }]);
  const res = await run(llm, 'how many points do I have?');
  expect(res.guard).toMatchObject({ action: 'regenerated' });
  expect(res.reply).toBe('Tap My progress to see your points.');
});

test('a validation status needs a tool that returned it', async () => {
  expect(checkGrounding('Your photo has been approved.', { toolText: '', contextText: '', userText: '' })).toMatch(/approved/);
  expect(checkGrounding('Your photo has been approved.', { toolText: '{"status":"approved"}', contextText: '', userText: '' })).toBeNull();
  // FAQ facts may be repeated verbatim
  expect(checkGrounding('A region is complete after 3 approved check-ins from that region.', { toolText: '', contextText: trail.ai.context.faq, userText: '' })).toBeNull();
  // Numbers the participant said are fine to repeat
  expect(checkGrounding('Thanks for your question about the 3 check-ins.', { toolText: '', contextText: '', userText: 'I sent 3 check-ins' })).toBeNull();
});

test('return_to_flow hands control back through a declared exit only', async () => {
  const llm = scriptedLlm([{ tool_calls: [{ id: 't1', name: 'return_to_flow', arguments: '{"exit":"submit_checkin","message":"Send the photo next."}' }] }]);
  const res = await run(llm, 'I want to send a check-in');
  expect(res.exit).toBe('submit_checkin');
  expect(res.reply).toBe('Send the photo next.');

  const bad = scriptedLlm([{ tool_calls: [{ id: 't1', name: 'return_to_flow', arguments: '{"exit":"accept_terms"}' }] }, { content: 'Ok.' }]);
  const res2 = await run(bad);
  expect(res2.exit).toBeNull();
});

test('usage is summed for billing', async () => {
  const llm = scriptedLlm([{ tool_calls: [{ id: 't1', name: 'get_status', arguments: '{}' }] }, { content: 'Ok.' }]);
  const res = await run(llm);
  expect(res.usage).toMatchObject({ prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 });
  expect(res.model).toBe('test-model');
});
