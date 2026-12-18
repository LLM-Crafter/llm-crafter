'use strict';

jest.mock('../src/utils/encryption', () => ({
  isEncrypted: () => false,
  decrypt: value => value,
}));
jest.mock('../src/services/toolService', () => ({ executeToolWithConfig: jest.fn() }));
jest.mock('../src/services/procedureService', () => ({
  checkToolAllowed: jest.fn(() => ({ allowed: true })),
  recordToolResult: jest.fn(),
  parseJsonResponse: content => {
    try {
      return JSON.parse(content);
    } catch {
      return null;
    }
  },
}));
jest.mock('../src/services/jevService', () => ({ isEnabled: () => false }));
jest.mock('../src/services/openaiService');

const OpenAIService = require('../src/services/openaiService');
const toolService = require('../src/services/toolService');
const { runAgentGraph } = require('../src/services/agentGraph');
const { buildToolCatalog } = require('../src/services/agentGraph/toolCatalog');

const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0, cost: 0.001 };

/** Scripted fake of OpenAIService: each method pops the next scripted reply. */
function fakeLLM(script) {
  const take = (name, args) => {
    const queue = script[name] || [];
    if (queue.length === 0) {
      throw new Error(`Unexpected ${name} call`);
    }
    const next = queue.shift();
    return typeof next === 'function' ? next(...args) : next;
  };
  const toolStep = (calls, content = '') => ({
    content,
    tool_calls: calls,
    assistantMessage: { role: 'assistant', content, tool_calls: calls },
    usage,
  });
  const llm = {
    supportsStructuredOutputs: () => true,
    isFixedTemperatureModel: () => false,
    generateToolCompletion: jest.fn(async (...args) => {
      const next = await take('tool', args);
      return next instanceof Error ? Promise.reject(next) : toolStep(next.calls || [], next.content);
    }),
    generateCompletion: jest.fn(async (...args) => ({ content: await take('complete', args), usage })),
    generateStreamingCompletion: jest.fn(async (model, prompt, params, system, onChunk, ...rest) => {
      const text = take('stream', [model, prompt, params, system, onChunk, ...rest]);
      // Emit in two pieces like a real stream.
      const mid = Math.ceil(text.length / 2);
      [text.slice(0, mid), text.slice(mid)].filter(Boolean).forEach(piece => onChunk && onChunk(piece));
      return { content: text, usage };
    }),
  };
  OpenAIService.mockImplementation(() => llm);
  return llm;
}

const approved = JSON.stringify({ approved: true, issues: [], reasoning: 'Fine.' });

function makeAgent(config = {}) {
  return {
    _id: 'agent1',
    system_prompt: 'You are Bob from Acme.',
    api_key: { getDecryptedKey: () => 'key', provider: { name: 'openai' } },
    llm_settings: { model: 'gpt-4.1', parameters: {} },
    config: { max_tool_calls: 5, ...config },
    tools: [
      { name: 'rag_search', description: 'Search the knowledge base' },
      {
        name: 'api_caller',
        description: 'Call APIs',
        parameters: {
          endpoints: {
            get_order: { base_url: 'https://api.test', path: '/orders/{order_id}', methods: ['GET'], description: 'Fetch an order' },
          },
        },
      },
    ],
  };
}

const service = {
  buildAgentContext: () => ({
    conversation_history: [{ role: 'user', content: 'Where is order 42?' }],
    procedure_directive: null,
  }),
  getToolResultForPrompt: (_name, result) => result,
  getAgentToolConfig: () => ({}),
};
const conversation = { _id: 'conv1', current_turn_language: null };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  toolService.executeToolWithConfig.mockResolvedValue({ success: true, result: { status: 'shipped' }, execution_time_ms: 3 });
});
afterEach(() => jest.restoreAllMocks());

describe('native planner', () => {
  test('re-plans after each batch and maps endpoint functions to api_caller', async () => {
    const llm = fakeLLM({
      tool: [
        { calls: [{ id: 'c1', name: 'get_order', arguments: '{"path_params":{"order_id":"42"}}' }] },
        { content: 'support' },
      ],
      complete: ['Your order has shipped.', approved],
    });

    const result = await runAgentGraph(service, makeAgent(), conversation, { customer_id: 'C-1' });

    expect(toolService.executeToolWithConfig).toHaveBeenCalledWith(
      'api_caller',
      { endpoint_name: 'get_order', method: 'GET', path_params: { order_id: '42' }, query_params: {} },
      {}
    );
    // Second planner call replays the first step with its result.
    expect(llm.generateToolCompletion).toHaveBeenCalledTimes(2);
    const rounds = llm.generateToolCompletion.mock.calls[1][3];
    expect(rounds[0].results).toEqual([{ id: 'c1', content: '{"status":"shipped"}', is_error: false }]);
    // Planner sees dynamic context.
    expect(llm.generateToolCompletion.mock.calls[0][1]).toContain('customer_id: "C-1"');

    expect(result.content).toBe('Your order has shipped.');
    expect(result.tools_used).toHaveLength(1);
    expect(result.thinking_process.find(s => s.step === 'planner' && s.round === 2).funnel_state).toBe('support');
    // By default the responder waits for the planner and sees its funnel state.
    expect(llm.generateCompletion.mock.calls[0][1]).toContain('## Current Funnel State\nsupport');
    expect(result.thinking_process.some(s => s.step === 'responder_discarded')).toBe(false);
  });

  test('falls back to the JSON planner when native tool calling fails', async () => {
    const llm = fakeLLM({
      tool: [new Error('tools not supported')],
      complete: [
        JSON.stringify({ funnel_state: 'informing', needs_tools: false, tools_to_call: [], needs_another_round: false, reasoning: 'none' }),
        'Hello!',
        approved,
      ],
    });

    const result = await runAgentGraph(service, makeAgent(), conversation);

    expect(result.content).toBe('Hello!');
    expect(result.thinking_process.some(s => s.step === 'planner_fallback')).toBe(true);
    expect(llm.generateCompletion).toHaveBeenCalledTimes(3);
  });

  test('answers every tool call when the budget runs out and stops planning', async () => {
    const llm = fakeLLM({
      tool: [{
        calls: [
          { id: 'a', name: 'rag_search', arguments: '{"query":"returns"}' },
          { id: 'b', name: 'rag_search', arguments: '{"query":"refunds"}' },
        ],
      }],
      complete: ['Here is our policy.', approved],
    });

    const result = await runAgentGraph(service, makeAgent({ max_tool_calls: 1 }), conversation);

    expect(toolService.executeToolWithConfig).toHaveBeenCalledTimes(1);
    expect(llm.generateToolCompletion).toHaveBeenCalledTimes(1);
    expect(result.thinking_process.some(s => s.step === 'budget_exhausted')).toBe(true);
    expect(result.content).toBe('Here is our policy.');
  });

  test('skips the planner when the agent has no callable tools', async () => {
    const llm = fakeLLM({ complete: ['Hi there.', approved] });
    const agent = { ...makeAgent(), tools: [] };

    const result = await runAgentGraph(service, agent, conversation);

    expect(llm.generateToolCompletion).not.toHaveBeenCalled();
    expect(result.content).toBe('Hi there.');
  });

  test('propagates cancellation instead of replying with an error', async () => {
    fakeLLM({});
    await expect(
      runAgentGraph(service, makeAgent(), conversation, {}, { cancellationToken: { cancelled: true } })
    ).rejects.toMatchObject({ code: 'EXECUTION_CANCELLED' });
  });
});

describe('critic', () => {
  test('a rejected draft is revised by the responder using the issues', async () => {
    const llm = fakeLLM({
      tool: [{ content: 'informing' }],
      complete: [
        'Delivery is always free!',
        JSON.stringify({ approved: false, issues: ['Remove the free delivery claim'], reasoning: 'Unsupported.' }),
        'Delivery costs depend on your location.',
      ],
    });

    const result = await runAgentGraph(service, makeAgent(), conversation);

    expect(result.content).toBe('Delivery costs depend on your location.');
    const revisionPrompt = llm.generateCompletion.mock.calls[2][1];
    expect(revisionPrompt).toContain('Delivery is always free!');
    expect(revisionPrompt).toContain('- Remove the free delivery claim');
  });

  test('greeting turns without tools skip the critic', async () => {
    const llm = fakeLLM({ tool: [{ content: 'greeting' }], complete: ['Hello! How can I help?'] });

    const result = await runAgentGraph(service, makeAgent(), conversation);

    expect(result.content).toBe('Hello! How can I help?');
    expect(llm.generateCompletion).toHaveBeenCalledTimes(1);
  });
});

describe('streaming', () => {
  test('sends the approved draft once, after status events', async () => {
    fakeLLM({
      tool: [
        { calls: [{ id: 'c1', name: 'rag_search', arguments: '{"query":"hours"}' }] },
        { content: 'informing' },
      ],
      complete: ['We open at 9.'],
      stream: [approved],
    });
    const events = [];

    const result = await runAgentGraph(service, makeAgent(), conversation, {}, {
      streamCallback: text => events.push(['text', text]),
      statusCallback: status => events.push(['status', status.stage]),
    });

    expect(result.content).toBe('We open at 9.');
    expect(events).toEqual([
      ['status', 'planning'],
      ['status', 'searching_knowledge_base'],
      ['status', 'writing'],
      ['status', 'reviewing'],
      ['text', 'We open at 9.'],
    ]);
  });

  test('streams only the revision when the critic rejects the draft', async () => {
    fakeLLM({
      tool: [{ content: 'informing' }],
      complete: ['Bad draft.'],
      stream: [
        JSON.stringify({ approved: false, issues: ['Be accurate'], reasoning: 'x' }),
        'Good reply.',
      ],
    });
    let streamed = '';

    const result = await runAgentGraph(service, makeAgent(), conversation, {}, {
      streamCallback: text => { streamed += text; },
    });

    expect(streamed).toBe('Good reply.');
    expect(result.content).toBe('Good reply.');
  });

  test('streams the draft directly when the critic is disabled', async () => {
    const llm = fakeLLM({ tool: [{ content: 'informing' }], stream: ['Direct reply.'] });
    const chunks = [];

    const result = await runAgentGraph(service, makeAgent({ graph_enable_critic: false }), conversation, {}, {
      streamCallback: text => chunks.push(text),
    });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe('Direct reply.');
    expect(result.content).toBe('Direct reply.');
    expect(llm.generateCompletion).not.toHaveBeenCalled();
  });
});

describe('early responder (graph_responder_funnel_state: false)', () => {
  const earlyAgent = (config = {}) => makeAgent({ graph_responder_funnel_state: false, ...config });
  const orderCall = { id: 'c1', name: 'get_order', arguments: '{"path_params":{"order_id":"42"}}' };
  const searchCall = { id: 'c2', name: 'rag_search', arguments: '{"query":"delivery times"}' };
  // A planner round that answers only after everything already started has run.
  const slowRound = step => () => new Promise(resolve => setImmediate(() => resolve(step)));

  test('starts the responder while the next planner round runs, and keeps the reply', async () => {
    const order = [];
    const llm = fakeLLM({
      tool: [
        { calls: [orderCall] },
        () => slowRound({ content: 'support' })().then(step => {
          order.push('planner round 2 done');
          return step;
        }),
      ],
      complete: [
        () => {
          order.push('responder started');
          return 'Your order has shipped.';
        },
        approved,
      ],
    });

    const result = await runAgentGraph(service, earlyAgent(), conversation);

    expect(order).toEqual(['responder started', 'planner round 2 done']);
    expect(result.content).toBe('Your order has shipped.');
    // One responder call and one critic call: nothing was discarded or repeated.
    expect(llm.generateCompletion).toHaveBeenCalledTimes(2);
    expect(llm.generateCompletion.mock.calls[0][1]).not.toContain('Current Funnel State');
    expect(llm.generateCompletion.mock.calls[0][1]).toContain('shipped');
    const responder = result.thinking_process.find(s => s.step === 'responder');
    expect(responder.reasoning).toContain('funnel state "support"');
    expect(responder.reasoning).toContain('Started while the planner was still running.');
    expect(result.token_usage.total_tokens).toBe(4 * usage.total_tokens);
  });

  test('leaves the funnel state out of the prompt even when no tools run', async () => {
    const llm = fakeLLM({ tool: [{ content: 'informing' }], complete: ['We open at 9.', approved] });

    await runAgentGraph(service, earlyAgent(), conversation);

    expect(llm.generateCompletion.mock.calls[0][1]).not.toContain('Current Funnel State');
  });

  test('discards the early reply when the planner asks for more tools, and still counts its tokens', async () => {
    const llm = fakeLLM({
      tool: [{ calls: [orderCall] }, { calls: [searchCall] }, { content: 'support' }],
      complete: ['Early reply.', 'Final reply.', approved],
    });

    const result = await runAgentGraph(service, earlyAgent(), conversation);

    expect(result.content).toBe('Final reply.');
    // The discarded reply saw one tool result, the kept one both.
    expect(llm.generateCompletion.mock.calls[0][1]).not.toContain('- rag_search:');
    expect(llm.generateCompletion.mock.calls[1][1]).toContain('- rag_search:');
    expect(result.thinking_process.filter(s => s.step === 'responder_discarded')).toHaveLength(1);
    expect(result.thinking_process.filter(s => s.step === 'responder')).toHaveLength(1);
    // 3 planner rounds + discarded reply + kept reply + critic.
    expect(result.token_usage.total_tokens).toBe(6 * usage.total_tokens);
  });

  test('with the critic off, holds streamed text until the planner is done and never sends a discarded reply', async () => {
    fakeLLM({
      tool: [{ calls: [orderCall] }, { calls: [searchCall] }, slowRound({ content: 'support' })],
      stream: ['Early reply.', 'Final reply.'],
    });
    const events = [];

    const result = await runAgentGraph(service, earlyAgent({ graph_enable_critic: false }), conversation, {}, {
      streamCallback: text => events.push(['text', text]),
      statusCallback: status => events.push(['status', status.stage]),
    });

    expect(result.content).toBe('Final reply.');
    const writingAt = events.findIndex(e => e[0] === 'status' && e[1] === 'writing');
    const texts = events.filter(e => e[0] === 'text');
    expect(texts.map(e => e[1]).join('')).toBe('Final reply.');
    expect(events.findIndex(e => e[0] === 'text')).toBeGreaterThan(writingAt);
  });

  test('a handoff in a later round discards the early reply', async () => {
    toolService.executeToolWithConfig.mockImplementation(async name => ({
      success: true,
      result: name === 'request_human_handoff' ? { handoff: true } : { status: 'shipped' },
      execution_time_ms: 3,
    }));
    const agent = earlyAgent();
    agent.tools = [...agent.tools, { name: 'request_human_handoff', description: 'Hand off to a person' }];
    fakeLLM({
      tool: [
        { calls: [orderCall] },
        { calls: [{ id: 'h1', name: 'request_human_handoff', arguments: '{"reason":"angry","handoff_message":"A colleague will take over."}' }] },
      ],
      complete: ['Early reply.'],
    });

    const result = await runAgentGraph(service, agent, conversation);

    expect(result.content).toBe('A colleague will take over.');
    expect(result.thinking_process.some(s => s.step === 'responder_discarded')).toBe(true);
    // 2 planner rounds + the discarded reply.
    expect(result.token_usage.total_tokens).toBe(3 * usage.total_tokens);
  });

  test('a failed early reply ends the turn like a failed responder does today', async () => {
    fakeLLM({
      tool: [{ calls: [orderCall] }, { content: 'support' }],
      complete: [() => {
        throw new Error('provider down');
      }],
    });

    const result = await runAgentGraph(service, earlyAgent(), conversation);

    expect(result.content).toMatch(/something went wrong/);
    expect(result.thinking_process.some(s => s.step === 'graph_error')).toBe(true);
  });

  test('is not used by the JSON planner', async () => {
    const llm = fakeLLM({
      complete: [
        JSON.stringify({
          funnel_state: 'support', needs_tools: true, needs_another_round: false, reasoning: 'look up',
          tools_to_call: [{ tool_name: 'rag_search', tool_parameters: { query: 'hours' } }],
        }),
        'We open at 9.',
        approved,
      ],
    });

    const result = await runAgentGraph(service, earlyAgent({ graph_planner_mode: 'json' }), conversation);

    expect(result.content).toBe('We open at 9.');
    expect(llm.generateCompletion).toHaveBeenCalledTimes(3);
  });
});

describe('step timings and the turn language', () => {
  const later = (fn, ms) => new Promise(resolve => setTimeout(() => resolve(fn()), ms));

  test('every step has started_ms and duration_ms on the turn clock', async () => {
    fakeLLM({
      tool: [
        () => later(() => ({ calls: [{ id: 'c1', name: 'rag_search', arguments: '{"query":"hours"}' }] }), 15),
        () => later(() => ({ content: 'informing' }), 15),
      ],
      complete: [() => later(() => 'We open at 9.', 15), approved],
    });
    toolService.executeToolWithConfig.mockImplementation(() => later(() => ({ success: true, result: { hours: '9-5' }, execution_time_ms: 15 }), 15));

    const result = await runAgentGraph(service, makeAgent(), { _id: 'c', current_turn_language: null });

    for (const step of result.thinking_process) {
      expect(step).toEqual(expect.objectContaining({ started_ms: expect.any(Number), duration_ms: expect.any(Number) }));
    }
    const [round1, round2] = result.thinking_process.filter(s => s.step === 'planner');
    const tool = result.thinking_process.find(s => s.step === 'tool_execution');
    const responder = result.thinking_process.find(s => s.step === 'responder');
    expect(round1.duration_ms).toBeGreaterThanOrEqual(10);
    expect(tool.duration_ms).toBeGreaterThanOrEqual(10);
    // Steps follow each other on one clock.
    expect(tool.started_ms).toBeGreaterThanOrEqual(round1.started_ms + round1.duration_ms - 1);
    expect(round2.started_ms).toBeGreaterThanOrEqual(tool.started_ms + tool.duration_ms - 1);
    expect(responder.started_ms).toBeGreaterThanOrEqual(round2.started_ms + round2.duration_ms - 1);
    expect(responder.duration_ms).toBeGreaterThanOrEqual(10);
  });

  test('only the responder waits for the language; the planner runs while it is detected', async () => {
    const order = [];
    const conversation = { _id: 'c', current_turn_language: null };
    const languageReady = later(() => {
      order.push('language ready');
      conversation.current_turn_language = 'nl';
    }, 20);
    const llm = fakeLLM({
      tool: [() => {
        order.push('planner');
        return { content: 'informing' };
      }],
      complete: [() => {
        order.push('responder');
        return 'Wij openen om 9 uur.';
      }, approved],
    });

    await runAgentGraph(service, makeAgent(), conversation, {}, { languageReady });

    expect(order).toEqual(['planner', 'language ready', 'responder']);
    expect(llm.generateCompletion.mock.calls[0][3]).toContain('language code "nl"');
  });

  test('the early responder waits for the language too', async () => {
    const conversation = { _id: 'c', current_turn_language: null };
    const languageReady = later(() => {
      conversation.current_turn_language = 'nl';
    }, 20);
    const llm = fakeLLM({
      tool: [{ calls: [{ id: 'c1', name: 'rag_search', arguments: '{"query":"hours"}' }] }, { content: 'informing' }],
      complete: ['Wij openen om 9 uur.', approved],
    });

    await runAgentGraph(service, makeAgent({ graph_responder_funnel_state: false }), conversation, {}, { languageReady });

    expect(llm.generateCompletion.mock.calls[0][3]).toContain('language code "nl"');
  });

  test('a discarded early reply records how long it ran', async () => {
    fakeLLM({
      tool: [
        { calls: [{ id: 'c1', name: 'rag_search', arguments: '{"query":"a"}' }] },
        { calls: [{ id: 'c2', name: 'rag_search', arguments: '{"query":"b"}' }] },
        { content: 'informing' },
      ],
      complete: [() => later(() => 'Early.', 20), 'Final.', approved],
    });

    const result = await runAgentGraph(service, makeAgent({ graph_responder_funnel_state: false }), { _id: 'c' });

    const discarded = result.thinking_process.find(s => s.step === 'responder_discarded');
    expect(discarded.duration_ms).toBeGreaterThanOrEqual(15);
  });
});

describe('tool catalog', () => {
  test('renames endpoints that clash with tools or have invalid names', () => {
    const agent = {
      tools: [
        { name: 'rag_search', description: 'KB' },
        {
          name: 'api_caller',
          description: 'APIs',
          parameters: {
            endpoints: {
              rag_search: { path: '/search', methods: ['GET'] },
              'create lead!': { path: '/leads', methods: ['POST'] },
            },
          },
        },
      ],
    };
    const { functions, resolve } = buildToolCatalog(agent);

    expect(functions.map(f => f.name)).toEqual(['rag_search', 'api_rag_search', 'api_create_lead_']);
    expect(functions[2].parameters.properties).toHaveProperty('body_data');
    expect(resolve({ name: 'api_create_lead_', arguments: '{"body_data":{"name":"Ana"}}' })).toEqual({
      tool_name: 'api_caller',
      tool_parameters: { endpoint_name: 'create lead!', method: 'POST', path_params: {}, query_params: {}, body_data: { name: 'Ana' } },
    });
    expect(resolve({ name: 'rag_search', arguments: 'not json' })).toEqual({ error: 'Arguments were not valid JSON.' });
    expect(resolve({ name: 'nope', arguments: '{}' }).error).toMatch(/Unknown tool/);
  });
});
