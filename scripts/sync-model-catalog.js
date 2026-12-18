#!/usr/bin/env node
/**
 * Refreshes src/config/modelCatalog.json from models.dev, an open database of
 * model prices and capabilities (https://github.com/anomalyco/models.dev).
 *
 * The catalog gives each model's standard prices, its long-context prices and
 * the prices of OpenAI's service tiers (Fast, Ultrafast, Flex). Cost tracking
 * and the default provider model lists read it. Models models.dev doesn't price
 * keep their hand-written prices in src/config/modelPricing.js.
 *
 * Usage:
 *   node scripts/sync-model-catalog.js           write the catalog and print what changed
 *   node scripts/sync-model-catalog.js --check   exit 1 if the catalog is out of date
 *   node scripts/sync-model-catalog.js --source <file>   read api.json from a file
 */
const fs = require('fs');
const path = require('path');

const SOURCE_URL = 'https://models.dev/api.json';
const CATALOG_PATH = path.join(__dirname, '..', 'src', 'config', 'modelCatalog.json');
// models.dev provider id -> our provider name
const PROVIDERS = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  deepseek: 'deepseek',
  xai: 'xai',
};
// Speed and cost tiers a request can ask for. models.dev also lists "pro",
// which is a reasoning mode, not a tier.
const MODES = ['fast', 'ultrafast', 'flex'];
const PRICE_FIELDS = ['input', 'output', 'cache_read', 'cache_write'];

function prices(cost) {
  if (!cost) {
    return null;
  }
  const picked = {};
  for (const field of PRICE_FIELDS) {
    if (typeof cost[field] === 'number') {
      picked[field] = cost[field];
    }
  }
  return 'input' in picked && 'output' in picked ? picked : null;
}

function longContext(cost) {
  const tier = (cost?.tiers || []).find(t => t.tier?.type === 'context' && typeof t.tier.size === 'number');
  const tierPrices = tier && prices(tier);
  return tierPrices ? { above_input_tokens: tier.tier.size, ...tierPrices } : null;
}

function modes(model) {
  const found = {};
  for (const name of MODES) {
    const mode = model.experimental?.modes?.[name];
    if (!mode) {
      continue;
    }
    found[name] = {
      // What the provider expects in the request body, e.g. { service_tier: "priority" }.
      request: mode.provider?.body || {},
      ...(mode.provider?.headers && { headers: mode.provider.headers }),
      // null when models.dev has no fixed price, e.g. during a dated promotion.
      cost: prices(mode.cost),
    };
  }
  return Object.keys(found).length > 0 ? found : null;
}

function kind(model) {
  if (model.type) {
    return model.type;
  }
  return (model.modalities?.output || []).includes('text') ? 'chat' : 'other';
}

function buildCatalog(api) {
  const providers = {};
  for (const [sourceId, name] of Object.entries(PROVIDERS)) {
    const source = api[sourceId];
    if (!source?.models) {
      throw new Error(`models.dev has no "${sourceId}" provider`);
    }
    const models = {};
    for (const id of Object.keys(source.models).sort()) {
      const model = source.models[id];
      const entry = { kind: kind(model) };
      if (model.status === 'deprecated') {
        entry.deprecated = true;
      }
      const cost = prices(model.cost);
      if (cost) {
        entry.cost = cost;
      }
      const long = longContext(model.cost);
      if (long) {
        entry.long_context = long;
      }
      const modeEntries = modes(model);
      if (modeEntries) {
        entry.modes = modeEntries;
      }
      models[id] = entry;
    }
    providers[name] = models;
  }
  return { source: SOURCE_URL, providers };
}

function describeChanges(previous, next) {
  const lines = [];
  for (const [provider, models] of Object.entries(next.providers)) {
    const before = previous?.providers?.[provider] || {};
    for (const id of Object.keys(models)) {
      if (!before[id]) {
        lines.push(`+ ${provider}/${id}`);
      } else if (JSON.stringify(before[id]) !== JSON.stringify(models[id])) {
        lines.push(`~ ${provider}/${id}`);
      }
    }
    for (const id of Object.keys(before)) {
      if (!models[id]) {
        lines.push(`- ${provider}/${id}`);
      }
    }
  }
  return lines;
}

async function loadApi(sourceFile) {
  if (sourceFile) {
    return JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
  }
  const response = await fetch(SOURCE_URL, { headers: { 'user-agent': 'llm-crafter-model-sync' } });
  if (!response.ok) {
    throw new Error(`${SOURCE_URL} returned ${response.status}`);
  }
  return response.json();
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const sourceIndex = args.indexOf('--source');
  const sourceFile = sourceIndex >= 0 ? args[sourceIndex + 1] : null;

  const catalog = buildCatalog(await loadApi(sourceFile));
  const text = `${JSON.stringify(catalog, null, 2)}\n`;
  const previousText = fs.existsSync(CATALOG_PATH) ? fs.readFileSync(CATALOG_PATH, 'utf8') : null;
  const previous = previousText ? JSON.parse(previousText) : null;
  const changes = describeChanges(previous, catalog);

  if (changes.length === 0) {
    console.log('The model catalog is up to date.');
    return;
  }
  console.log(`${changes.length} model(s) changed:\n${changes.join('\n')}`);
  if (check) {
    console.log('\nRun "npm run sync:models" to update src/config/modelCatalog.json.');
    process.exitCode = 1;
    return;
  }

  fs.writeFileSync(CATALOG_PATH, text);
  console.log(`\nWrote ${path.relative(process.cwd(), CATALOG_PATH)}.`);

  // Hand-written prices that models.dev now covers can be removed.
  const { MANUAL_PRICING } = require('../src/config/modelPricing');
  const covered = [];
  for (const [provider, models] of Object.entries(MANUAL_PRICING)) {
    for (const id of Object.keys(models)) {
      if (catalog.providers[provider]?.[id]?.cost) {
        covered.push(`${provider}/${id}`);
      }
    }
  }
  if (covered.length > 0) {
    console.log(`\nmodels.dev now prices these hand-written entries; remove them from MANUAL_PRICING:\n${covered.join('\n')}`);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { buildCatalog };
