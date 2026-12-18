'use strict';

const { getModelPricing } = require('../src/config/modelPricing');

const MILLION = 1_000_000;
const TOKENS = 100_000;
let OpenAIService;

// The service remembers rejected tiers per process, so each test gets a fresh module.
beforeEach(() => {
  jest.resetModules();
  OpenAIService = require('../src/services/openaiService');
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const usage = { input_tokens: TOKENS, output_tokens: 0, total_tokens: TOKENS };
const textResponse = (extra = {}) => ({
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
  usage,
  ...extra,
});
const chatResponse = (extra = {}) => ({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  usage: { prompt_tokens: TOKENS, completion_tokens: 0, total_tokens: TOKENS },
  ...extra,
});

function serviceWith({ responses, chat, provider = 'openai' } = {}) {
  const service = new OpenAIService('key', provider);
  service.client = {
    responses: { create: responses || jest.fn().mockResolvedValue(textResponse()) },
    chat: { completions: { create: chat || jest.fn().mockResolvedValue(chatResponse()) } },
  };
  return service;
}

const perTokens = pricePerMillion => (pricePerMillion * TOKENS) / MILLION;

/** A mock that records each request's service_tier as sent: the service edits its request when it retries. */
function recording(...results) {
  const tiers = [];
  const create = jest.fn(async request => {
    tiers.push(request.service_tier);
    const result = results.length > 1 ? results.shift() : results[0];
    if (result instanceof Error) {
      throw result;
    }
    return result;
  });
  return { create, tiers };
}

function rejection(message, extra = {}) {
  return Object.assign(new Error(message), { status: 400, ...extra });
}

describe('service tier requests', () => {
  test('fast is sent as "priority" and ultrafast as "ultrafast" on the Responses API', async () => {
    const responses = jest.fn().mockResolvedValue(textResponse());
    const service = serviceWith({ responses });

    await service.generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'fast' });
    await service.generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'ultrafast' });
    await service.generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'default' });
    await service.generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: null });

    expect(responses.mock.calls.map(([request]) => request.service_tier)).toEqual([
      'priority',
      'ultrafast',
      'default',
      undefined,
    ]);
  });

  test('a tier the catalog says the model lacks is left out, with one warning', async () => {
    const responses = jest.fn().mockResolvedValue(textResponse());
    const service = serviceWith({ responses });

    await service.generateCompletion('gpt-6-luna', 'Hi', { service_tier: 'ultrafast' });
    await service.generateCompletion('gpt-6-luna', 'Hi', { service_tier: 'ultrafast' });

    expect(responses.mock.calls.every(([request]) => !('service_tier' in request))).toBe(true);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  test('models the catalog does not know still get the tier', async () => {
    const responses = jest.fn().mockResolvedValue(textResponse());
    await serviceWith({ responses }).generateCompletion('gpt-future', 'Hi', { service_tier: 'fast' });
    expect(responses.mock.calls[0][0].service_tier).toBe('priority');
  });

  test('a rejected tier is retried at the standard tier, and later requests skip it', async () => {
    const { create, tiers } = recording(
      rejection('Invalid value: "ultrafast".', { param: 'service_tier', code: 'invalid_value' }),
      textResponse({ service_tier: 'default' })
    );
    const service = serviceWith({ responses: create });

    const first = await service.generateCompletion('gpt-6-astra', 'Hi', { service_tier: 'ultrafast' });
    await service.generateCompletion('gpt-6-astra', 'Hi', { service_tier: 'ultrafast' });

    expect(tiers).toEqual(['ultrafast', undefined, undefined]);
    expect(first.content).toBe('ok');
    expect(first.usage.service_tier).toBe('default');
  });

  test('access errors that name the tier also fall back', async () => {
    const responses = jest
      .fn()
      .mockRejectedValueOnce(rejection('Your organization does not have access to ultrafast mode.', { status: 403 }))
      .mockResolvedValue(textResponse());
    const result = await serviceWith({ responses }).generateCompletion('gpt-6-astra', 'Hi', { service_tier: 'ultrafast' });
    expect(result.content).toBe('ok');
    expect(responses).toHaveBeenCalledTimes(2);
  });

  test('rate limits are not mistaken for a rejected tier', async () => {
    const responses = jest
      .fn()
      .mockRejectedValue(rejection('Rate limit reached for service tier priority', { status: 429 }));
    await expect(
      serviceWith({ responses }).generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'fast' })
    ).rejects.toThrow('Rate limit');
    expect(responses).toHaveBeenCalledTimes(1);
  });

  test('other providers never get a service tier', async () => {
    const chat = jest.fn().mockResolvedValue(chatResponse());
    await serviceWith({ chat, provider: 'xai' }).generateCompletion('grok-4.7', 'Hi', { service_tier: 'fast' });
    expect('service_tier' in chat.mock.calls[0][0]).toBe(false);
  });

  test('Chat Completions models get the tier and fall back the same way', async () => {
    const { create, tiers } = recording(
      rejection('This model does not support service_tier=priority'),
      chatResponse()
    );
    await serviceWith({ chat: create }).generateCompletion('gpt-5-search-api', 'Hi', { service_tier: 'fast' });

    expect(tiers).toEqual(['priority', undefined]);
  });

  test('tool completions send the tier too', async () => {
    const responses = jest.fn().mockResolvedValue(textResponse());
    await serviceWith({ responses }).generateToolCompletion(
      'gpt-6.1-sol', 'Hi', [{ name: 't', description: 'd', parameters: { type: 'object' } }], [], { service_tier: 'fast' }
    );
    expect(responses.mock.calls[0][0].service_tier).toBe('priority');
  });
});

describe('service tier costs', () => {
  const pricing = getModelPricing('openai', 'gpt-6.1-sol');

  test('cost follows the tier the response reports', async () => {
    const service = serviceWith({ responses: jest.fn().mockResolvedValue(textResponse({ service_tier: 'priority' })) });
    const result = await service.generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'fast' });
    expect(result.usage.service_tier).toBe('fast');
    expect(result.usage.cost).toBeCloseTo(perTokens(pricing.modes.fast.cost.input));
  });

  test('a request OpenAI moved to the standard tier costs the standard price', async () => {
    const service = serviceWith({ responses: jest.fn().mockResolvedValue(textResponse({ service_tier: 'default' })) });
    const result = await service.generateCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'fast' });
    expect(result.usage.service_tier).toBe('default');
    expect(result.usage.cost).toBeCloseTo(perTokens(pricing.input));
  });

  test('standard requests without a tier setting keep the usage shape', async () => {
    const service = serviceWith({ responses: jest.fn().mockResolvedValue(textResponse({ service_tier: 'default' })) });
    const result = await service.generateCompletion('gpt-6.1-sol', 'Hi', {});
    expect(result.usage).not.toHaveProperty('service_tier');
  });

  test('streamed responses read the tier from the final event', async () => {
    async function* events() {
      yield { type: 'response.output_text.delta', delta: 'ok' };
      yield { type: 'response.completed', response: { status: 'completed', usage, service_tier: 'ultrafast' } };
    }
    const service = serviceWith({ responses: jest.fn().mockResolvedValue(events()) });
    const result = await service.generateStreamingCompletion('gpt-6.1-sol', 'Hi', { service_tier: 'ultrafast' }, null, () => {});
    expect(result.usage.service_tier).toBe('ultrafast');
    expect(result.usage.cost).toBeCloseTo(perTokens(pricing.modes.ultrafast.cost.input));
  });

  test('streamed Chat Completions read the tier from the chunks', async () => {
    async function* chunks() {
      yield { choices: [{ delta: { content: 'ok' } }], service_tier: 'priority' };
      yield { choices: [], usage: { prompt_tokens: TOKENS, completion_tokens: 0 }, service_tier: 'priority' };
    }
    const service = serviceWith({ chat: jest.fn().mockResolvedValue(chunks()) });
    const result = await service.generateStreamingCompletion('gpt-5-search-api', 'Hi', { service_tier: 'fast' }, null, () => {});
    expect(result.usage.service_tier).toBe('fast');
    expect(result.usage.cost).toBeCloseTo(perTokens(MANUAL_SEARCH_INPUT * 2));
  });
});

const MANUAL_SEARCH_INPUT = require('../src/config/modelPricing').MANUAL_PRICING.openai['gpt-5-search-api'].input;

describe('graph step overrides', () => {
  test('getGraphParameters applies a step tier over the agent tier', () => {
    const { getGraphParameters } = require('../src/services/agentGraph/shared');
    const agent = {
      llm_settings: { parameters: { temperature: 0.5, service_tier: 'fast' } },
      config: { graph_models: { planner_service_tier: 'default', responder_service_tier: null } },
    };
    expect(getGraphParameters(agent, 'planner')).toEqual({ temperature: 0.5, service_tier: 'default' });
    expect(getGraphParameters(agent, 'responder')).toEqual({ temperature: 0.5, service_tier: 'fast' });
    expect(getGraphParameters({ llm_settings: { parameters: {} } }, 'critic')).toEqual({});
  });
});

describe('cache writes', () => {
  test('cache write tokens OpenAI reports are priced as cache writes', async () => {
    const pricing = getModelPricing('openai', 'gpt-6.1-sol');
    const response = textResponse({
      usage: { input_tokens: TOKENS, output_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: TOKENS } },
    });
    const result = await serviceWith({ responses: jest.fn().mockResolvedValue(response) }).generateCompletion('gpt-6.1-sol', 'Hi', {});
    expect(result.usage.cost).toBeCloseTo(perTokens(pricing.cache_write));
  });
});
