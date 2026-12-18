/**
 * Token prices, in US dollars per million tokens.
 *
 * Most prices come from modelCatalog.json, which scripts/sync-model-catalog.js
 * generates from models.dev (run `npm run sync:models`). The catalog also holds
 * long-context prices and the prices of OpenAI's service tiers.
 *
 * MANUAL_PRICING covers models the catalog doesn't price: older models, and
 * providers the catalog doesn't include (OpenRouter). The sync script lists
 * entries here that the catalog has started to price, so they can be removed.
 */
const catalog = require('./modelCatalog.json');

const MANUAL_PRICING = {
  openai: {
    // Cyber variants are priced like their family's flagship at the time of release.
    'gpt-5.6-cyber': { input: 12.5, output: 75 },
    'gpt-5.5-cyber': { input: 12.5, output: 75 },
    'gpt-5.1-pro': { input: 15, output: 120 },
    // Deprecated or retired models: last published prices.
    'gpt-5': { input: 1.25, output: 10 },
    'gpt-5-mini': { input: 0.25, output: 2 },
    'gpt-5-nano': { input: 0.05, output: 0.4 },
    'gpt-5-pro': { input: 15, output: 120 },
    'gpt-4.1-nano': { input: 0.1, output: 0.4 },
    'gpt-4': { input: 30, output: 60 },
    'gpt-4-turbo': { input: 10, output: 30 },
    'gpt-3.5-turbo': { input: 0.5, output: 1.5 },
    o1: { input: 15, output: 60 },
    'o1-pro': { input: 150, output: 600 },
    o3: { input: 2, output: 8 },
    'o3-pro': { input: 20, output: 80 },
    'o3-mini': { input: 1.1, output: 4.4 },
    'o4-mini': { input: 1.1, output: 4.4 },
    'gpt-5-search-api': { input: 1.25, output: 10 },
    'chat-latest': { input: 5, output: 30 },
    'davinci-002': { input: 2, output: 2 },
    'babbage-002': { input: 0.4, output: 0.4 },
    // Open-weight models (self-hosted) and the free moderation endpoint.
    'gpt-oss-120b': { input: 0, output: 0 },
    'gpt-oss-20b': { input: 0, output: 0 },
    'omni-moderation-latest': { input: 0, output: 0 },
  },
  anthropic: {
    'claude-mythos-5-1': { input: 10, output: 50, cache_read: 0.25 },
    'claude-mythos-5': { input: 10, output: 50 },
    'claude-sonnet-4-5-20250929': { input: 3, output: 15 },
  },
  deepseek: {
    'deepseek-chat': { input: 0.14, output: 0.28 },
    'deepseek-reasoner': { input: 0.55, output: 2.19 },
  },
  openrouter: {
    'deepseek/deepseek-r1:free': { input: 0, output: 0 },
    'deepseek/deepseek-chat': { input: 0.14, output: 0.28 },
  },
  xai: {
    'grok-build-0.1': { input: 1, output: 2 },
    'grok-imagine-image-2.0': { input: 0, output: 40 },
    'grok-imagine-image': { input: 0, output: 20 },
    // Retired; the slugs still resolve and redirect to newer models.
    'grok-4-fast-reasoning': { input: 1.25, output: 2.5 },
    'grok-4-fast-non-reasoning': { input: 1.25, output: 2.5 },
    'grok-code-fast-1': { input: 1.25, output: 2.5 },
    'grok-3': { input: 1.25, output: 2.5 },
    'grok-4': { input: 3, output: 15 },
    'grok-3-mini': { input: 0.3, output: 0.5 },
  },
};

// Service tiers an agent can ask for. "default" is the standard tier; leaving the
// setting empty lets the OpenAI project's own setting decide.
const SERVICE_TIERS = ['default', 'fast', 'ultrafast'];

// Service tier names in OpenAI responses -> our names. Fast mode was called
// "priority" until July 2026, and responses still report it that way.
const RESPONSE_TIERS = { priority: 'fast', fast: 'fast', ultrafast: 'ultrafast', flex: 'flex' };

// Multiples of the standard price, for a tier the catalog has no price for.
const DEFAULT_TIER_FACTORS = { fast: 2, ultrafast: 6, flex: 0.5 };

// Dated prices the catalog can't express. Each applies before `until`.
const TIER_PROMOTIONS = [
  // Ultrafast on GPT-6.2 costs 3x standard through 2027-02-28 (Pacific time), then 6x.
  {
    provider: 'openai',
    models: ['gpt-6.2-sol', 'gpt-6.2-astra'],
    tier: 'ultrafast',
    factor: 3,
    until: Date.parse('2027-03-01T08:00:00Z'),
  },
];

// Providers whose cached input tokens cost 10% of input when no cache price is known.
const CACHE_DISCOUNT_PROVIDERS = new Set(['openai', 'anthropic']);

const isPrice = value => typeof value === 'number';

function catalogModel(provider, model) {
  return catalog.providers[provider]?.[model] || null;
}

/** The tier a response reports, in our names: 'default', 'fast', 'ultrafast' or 'flex'. */
function normalizeServiceTier(value) {
  if (!value) {
    return null;
  }
  return RESPONSE_TIERS[value] || 'default';
}

/**
 * Prices for a model, or null when neither the catalog nor MANUAL_PRICING has them.
 * @returns {{input, output, cache_read?, cache_write?, long_context, modes}|null}
 */
function getModelPricing(provider, model) {
  const entry = catalogModel(provider, model);
  if (entry?.cost) {
    return { ...entry.cost, long_context: entry.long_context || null, modes: entry.modes || {} };
  }
  const manual = MANUAL_PRICING[provider]?.[model];
  return manual ? { ...manual, long_context: null, modes: {} } : null;
}

/**
 * Service tiers the catalog says a model offers, e.g. ['fast', 'flex'], or null
 * when the catalog doesn't know the model. Only tiers chosen with the request's
 * service_tier are listed.
 */
function supportedServiceTiers(provider, model) {
  const entry = catalogModel(provider, model);
  if (!entry) {
    return null;
  }
  return Object.entries(entry.modes || {})
    .filter(([, mode]) => mode.request?.service_tier)
    .map(([name]) => name);
}

/** How many times the standard price a tier costs for one price field. */
function tierFactor(provider, model, pricing, tier, field, now) {
  const promotion = TIER_PROMOTIONS.find(
    p => p.provider === provider && p.tier === tier && p.models.includes(model) && now < p.until
  );
  if (promotion) {
    return promotion.factor;
  }
  const modeCost = pricing.modes[tier]?.cost;
  if (modeCost) {
    const key = isPrice(modeCost[field]) && pricing[field] ? field : 'input';
    if (isPrice(modeCost[key]) && pricing[key]) {
      return modeCost[key] / pricing[key];
    }
  }
  return DEFAULT_TIER_FACTORS[tier] ?? 1;
}

/**
 * Cost in US dollars of one request.
 *
 * promptTokens includes cachedTokens and cacheWriteTokens. Prompts over a
 * model's long-context threshold are priced at its long-context rates. A
 * service tier other than the standard one scales every token price.
 */
function calculateTokenCost({
  provider,
  model,
  promptTokens = 0,
  completionTokens = 0,
  cachedTokens = 0,
  cacheWriteTokens = 0,
  serviceTier = null,
  now = Date.now(),
}) {
  const pricing = getModelPricing(provider, model);
  if (!pricing) {
    return 0;
  }

  const long = pricing.long_context && promptTokens > pricing.long_context.above_input_tokens;
  const base = long ? pricing.long_context : pricing;
  const tier = normalizeServiceTier(serviceTier);
  const scaled = field =>
    tier && tier !== 'default' ? base[field] * tierFactor(provider, model, pricing, tier, field, now) : base[field];

  const input = scaled('input');
  let cacheRead = CACHE_DISCOUNT_PROVIDERS.has(provider) ? input * 0.1 : input;
  if (isPrice(base.cache_read)) {
    cacheRead = scaled('cache_read');
  }
  const cacheWrite = isPrice(base.cache_write) ? scaled('cache_write') : input * 1.25;
  const fullPriceTokens = Math.max(promptTokens - cachedTokens - cacheWriteTokens, 0);

  return (
    (fullPriceTokens * input +
      cachedTokens * cacheRead +
      cacheWriteTokens * cacheWrite +
      completionTokens * scaled('output')) /
    1e6
  );
}

/** Priced, current model ids the catalog lists for a provider. */
function catalogModelIds(provider, kinds = ['chat', 'embedding']) {
  return Object.entries(catalog.providers[provider] || {})
    .filter(([, entry]) => entry.cost && !entry.deprecated && kinds.includes(entry.kind))
    .map(([id]) => id);
}

module.exports = {
  MANUAL_PRICING,
  SERVICE_TIERS,
  getModelPricing,
  supportedServiceTiers,
  normalizeServiceTier,
  calculateTokenCost,
  catalogModelIds,
};
