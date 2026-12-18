'use strict';

const {
  calculateTokenCost,
  getModelPricing,
  supportedServiceTiers,
  normalizeServiceTier,
  catalogModelIds,
  MANUAL_PRICING,
} = require('../src/config/modelPricing');
const catalog = require('../src/config/modelCatalog.json');
const { buildCatalog } = require('../scripts/sync-model-catalog');

const MILLION = 1_000_000;
// Prompts stay under the long-context threshold unless a test says otherwise.
const TOKENS = 100_000;
const cost = options => calculateTokenCost({ provider: 'openai', model: 'gpt-6.1-sol', ...options });

describe('calculateTokenCost', () => {
  test('prices catalog models per million tokens', () => {
    const pricing = getModelPricing('openai', 'gpt-6.1-sol');
    expect(cost({ promptTokens: TOKENS, completionTokens: TOKENS })).toBeCloseTo(((pricing.input + pricing.output) * TOKENS) / MILLION);
  });

  test('cached input tokens use the cache price', () => {
    const pricing = getModelPricing('openai', 'gpt-6.1-sol');
    expect(cost({ promptTokens: TOKENS, cachedTokens: TOKENS })).toBeCloseTo((pricing.cache_read * TOKENS) / MILLION);
    expect(cost({ promptTokens: TOKENS, cachedTokens: TOKENS / 2 })).toBeCloseTo(
      ((pricing.input + pricing.cache_read) * TOKENS) / 2 / MILLION
    );
  });

  test('prompts over the long-context threshold use the long-context prices', () => {
    const { long_context: long } = getModelPricing('openai', 'gpt-6.1-sol');
    const tokens = long.above_input_tokens + 1;
    expect(cost({ promptTokens: tokens, completionTokens: MILLION })).toBeCloseTo(
      (tokens * long.input) / MILLION + long.output
    );
  });

  test('the fast tier costs what the catalog lists, and OpenAI reports it as "priority"', () => {
    const fast = getModelPricing('openai', 'gpt-6.1-sol').modes.fast.cost;
    expect(cost({ promptTokens: TOKENS, completionTokens: TOKENS, serviceTier: 'priority' })).toBeCloseTo(
      ((fast.input + fast.output) * TOKENS) / MILLION
    );
    expect(cost({ promptTokens: TOKENS, serviceTier: 'fast' })).toBeCloseTo((fast.input * TOKENS) / MILLION);
  });

  test('ultrafast uses the catalog price', () => {
    const ultrafast = getModelPricing('openai', 'gpt-6.1-sol').modes.ultrafast.cost;
    expect(cost({ promptTokens: TOKENS, completionTokens: TOKENS, serviceTier: 'ultrafast' })).toBeCloseTo(
      ((ultrafast.input + ultrafast.output) * TOKENS) / MILLION
    );
  });

  test('a tier on long context scales the long-context prices', () => {
    const pricing = getModelPricing('openai', 'gpt-6.1-sol');
    const tokens = pricing.long_context.above_input_tokens + 1;
    const factor = pricing.modes.fast.cost.input / pricing.input;
    expect(cost({ promptTokens: tokens, serviceTier: 'priority' })).toBeCloseTo(
      (tokens * pricing.long_context.input * factor) / MILLION
    );
  });

  test('GPT-6.2 ultrafast costs 3x standard until March 2027, then 6x', () => {
    const { input } = getModelPricing('openai', 'gpt-6.2-sol');
    const at = date => calculateTokenCost({
      provider: 'openai',
      model: 'gpt-6.2-sol',
      promptTokens: TOKENS,
      serviceTier: 'ultrafast',
      now: Date.parse(date),
    });
    const standard = (input * TOKENS) / MILLION;
    expect(at('2026-12-17T12:00:00Z')).toBeCloseTo(standard * 3);
    expect(at('2027-02-28T23:00:00-08:00')).toBeCloseTo(standard * 3);
    expect(at('2027-03-01T00:00:00-08:00')).toBeCloseTo(standard * 6);
  });

  test('the standard tier, and tiers OpenAI reports by other names, cost the standard price', () => {
    const standard = cost({ promptTokens: TOKENS });
    expect(standard).toBeGreaterThan(0);
    expect(cost({ promptTokens: TOKENS, serviceTier: 'default' })).toBeCloseTo(standard);
    expect(cost({ promptTokens: TOKENS, serviceTier: 'scale' })).toBeCloseTo(standard);
  });

  test('models the catalog does not price fall back to the hand-written prices', () => {
    expect(catalog.providers.openai['gpt-4']?.cost).toBeUndefined();
    expect(calculateTokenCost({ provider: 'openai', model: 'gpt-4', promptTokens: MILLION })).toBeCloseTo(
      MANUAL_PRICING.openai['gpt-4'].input
    );
    expect(
      calculateTokenCost({ provider: 'openrouter', model: 'deepseek/deepseek-chat', completionTokens: MILLION })
    ).toBeCloseTo(MANUAL_PRICING.openrouter['deepseek/deepseek-chat'].output);
  });

  test('cached tokens of a model without a cache price cost 10% of input on OpenAI, full price elsewhere', () => {
    expect(
      calculateTokenCost({ provider: 'openai', model: 'gpt-4', promptTokens: MILLION, cachedTokens: MILLION })
    ).toBeCloseTo(MANUAL_PRICING.openai['gpt-4'].input * 0.1);
    expect(
      calculateTokenCost({ provider: 'xai', model: 'grok-4', promptTokens: MILLION, cachedTokens: MILLION })
    ).toBeCloseTo(MANUAL_PRICING.xai['grok-4'].input);
  });

  test('Anthropic cache writes use the cache write price', () => {
    const pricing = getModelPricing('anthropic', 'claude-opus-5');
    expect(
      calculateTokenCost({ provider: 'anthropic', model: 'claude-opus-5', promptTokens: MILLION, cacheWriteTokens: MILLION })
    ).toBeCloseTo(pricing.cache_write);
  });

  test('unknown models cost nothing', () => {
    expect(calculateTokenCost({ provider: 'openai', model: 'no-such-model', promptTokens: MILLION })).toBe(0);
    expect(calculateTokenCost({ provider: 'nobody', model: 'gpt-6.1-sol', promptTokens: MILLION })).toBe(0);
  });

  test('every hand-written price is for a model the catalog does not price', () => {
    for (const [provider, models] of Object.entries(MANUAL_PRICING)) {
      for (const model of Object.keys(models)) {
        expect(`${provider}/${model}: ${Boolean(catalog.providers[provider]?.[model]?.cost)}`).toBe(
          `${provider}/${model}: false`
        );
      }
    }
  });
});

describe('catalog lookups', () => {
  test('supportedServiceTiers lists the tiers a request can ask for', () => {
    expect(supportedServiceTiers('openai', 'gpt-6.1-sol')).toEqual(expect.arrayContaining(['fast', 'ultrafast']));
    expect(supportedServiceTiers('openai', 'gpt-6-luna')).not.toContain('ultrafast');
    expect(supportedServiceTiers('openai', 'no-such-model')).toBeNull();
    // Anthropic's fast mode is a different request field, not a service tier.
    expect(supportedServiceTiers('anthropic', 'claude-opus-5')).toEqual([]);
  });

  test('normalizeServiceTier maps response names to ours', () => {
    expect(normalizeServiceTier('priority')).toBe('fast');
    expect(normalizeServiceTier('ultrafast')).toBe('ultrafast');
    expect(normalizeServiceTier('default')).toBe('default');
    expect(normalizeServiceTier(undefined)).toBeNull();
  });

  test('catalogModelIds leaves out deprecated and unpriced models', () => {
    const ids = catalogModelIds('openai');
    expect(ids).toContain('gpt-6.1-sol');
    expect(ids).not.toContain('gpt-4o'); // deprecated
    expect(ids).not.toContain('gpt-image-2'); // image model
    expect(catalogModelIds('google')).not.toContain('lyria-3-pro-preview'); // no price
  });
});

describe('sync-model-catalog buildCatalog', () => {
  const provider = models => ({ models });
  const api = {
    openai: provider({
      'gpt-x': {
        id: 'gpt-x',
        modalities: { output: ['text'] },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
          reasoning: 10,
          tiers: [{ input: 4, output: 15, cache_read: 0.2, tier: { type: 'context', size: 272000 } }],
        },
        experimental: {
          modes: {
            fast: { cost: { input: 4, output: 20 }, provider: { body: { service_tier: 'priority' } } },
            ultrafast: { provider: { body: { service_tier: 'ultrafast' } } },
            pro: { provider: { body: { reasoning: { mode: 'pro' } } } },
          },
        },
      },
      'old-x': { id: 'old-x', status: 'deprecated', modalities: { output: ['text'] }, cost: { input: 1, output: 1 } },
      'embed-x': { id: 'embed-x', type: 'embedding', modalities: { output: ['text'] }, cost: { input: 0.1, output: 0 } },
    }),
    anthropic: provider({}),
    google: provider({}),
    deepseek: provider({}),
    xai: provider({}),
  };

  test('keeps prices, long-context prices and service tiers', () => {
    const { providers } = buildCatalog(api);
    expect(providers.openai['gpt-x']).toEqual({
      kind: 'chat',
      cost: { input: 2, output: 10, cache_read: 0.1 },
      long_context: { above_input_tokens: 272000, input: 4, output: 15, cache_read: 0.2 },
      modes: {
        fast: { request: { service_tier: 'priority' }, cost: { input: 4, output: 20 } },
        ultrafast: { request: { service_tier: 'ultrafast' }, cost: null },
      },
    });
    expect(providers.openai['old-x']).toEqual({ kind: 'chat', deprecated: true, cost: { input: 1, output: 1 } });
    expect(providers.openai['embed-x'].kind).toBe('embedding');
  });

  test('fails when models.dev drops a provider', () => {
    const { xai, ...rest } = api;
    expect(xai).toBeDefined();
    expect(() => buildCatalog(rest)).toThrow('models.dev has no "xai" provider');
  });
});
