# Service Tiers and Model Pricing

Every LLM call records its cost. This page explains where the prices come from, how to keep them current, and how to run an OpenAI agent on a faster, more expensive service tier.

---

## Service tiers (OpenAI)

OpenAI can process a request on a faster tier at a higher price:

| Tier        | Speed                     | Price                         | Models                                                       |
| ----------- | ------------------------- | ----------------------------- | ------------------------------------------------------------ |
| `default`   | standard                  | standard                      | all                                                          |
| `fast`      | faster                    | about 2× standard             | most current models                                          |
| `ultrafast` | fastest, for live use     | about 6× standard             | `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra`, `gpt-6.2-sol` |

Ultrafast on `gpt-6.2-sol` and `gpt-6.2-astra` costs 3× standard through 28 February 2027, then 6×. The exact prices and the models that offer each tier come from the [model catalog](#model-catalog).

Set the tier for an agent with `llm_settings.parameters.service_tier`:

```json
{
  "llm_settings": {
    "model": "gpt-6.1-sol",
    "parameters": { "service_tier": "fast" }
  }
}
```

The tier applies to every call that uses the agent's own parameters: the reply, tool planning, procedure matching and the handoff message. Background calls such as language detection, skill selection and conversation titles stay on the standard tier.

Leave it `null` (the default) to send no tier. OpenAI then uses the tier set for the API key's project. `default` asks for the standard tier explicitly.

### Per step in graph agents

A [graph agent](graph-agents.md) can set the tier per step, so only the step the user waits on pays for speed:

```json
{
  "config": {
    "graph_models": {
      "planner_service_tier": "fast",
      "responder_service_tier": "ultrafast",
      "critic_service_tier": "default"
    }
  }
}
```

A step's tier overrides `llm_settings.parameters.service_tier`. When a step uses a different model (`graph_models.responder_model` and so on), check that the model offers the tier.

### When a model doesn't offer the tier

- **Other providers.** The setting is ignored. No tier is sent to Anthropic, Google, DeepSeek or xAI.
- **The catalog says the model lacks the tier.** No tier is sent and the request runs on the standard tier. The server logs one warning per model.
- **OpenAI rejects the tier**, for example because Ultrafast access hasn't been granted to the account. The request is retried once on the standard tier. Later requests for the same model skip the tier until the server restarts.

### What you pay

OpenAI can serve a request on a lower tier than the one asked for, for example while a model's capacity ramps up. Cost is always calculated from the tier OpenAI reports in the response, not the one requested. When a tier was requested, or OpenAI served a non-standard one, the call's usage includes `service_tier` with the tier that served it.

To see the effect on a real agent, the graph benchmark takes the tier as an option:

```bash
node scripts/bench-responder-funnel-state.js --model gpt-6.1-sol --service-tier fast
node scripts/bench-responder-funnel-state.js --model gpt-6.1-sol --responder-tier ultrafast
```

The report lists which tier served each step.

---

## Model catalog

Prices come from `src/config/modelCatalog.json`. The file is generated from [models.dev](https://models.dev), an open, community-maintained database of model prices and capabilities. For OpenAI, Anthropic, Google, DeepSeek and xAI it holds, per model:

- standard prices per million tokens: input, output, cached input and cache writes;
- long-context prices, used when a prompt is over the model's threshold (272K input tokens for current OpenAI models);
- the price of each service tier, and the tiers a request can ask for;
- whether the model is deprecated.

Models the catalog doesn't price, mostly retired ones and OpenRouter models, keep hand-written prices in `MANUAL_PRICING` in `src/config/modelPricing.js`. A model in neither costs `0`.

### How cost is calculated

For one request:

- Uncached input tokens cost the input price, cached tokens the cached-input price and cache writes the cache-write price.
- If no cached-input price is known, cached tokens cost 10% of input on OpenAI and Anthropic and full price elsewhere. If no cache-write price is known, cache writes cost 1.25× input.
- Prompts over the long-context threshold use the long-context prices for the whole request.
- A non-standard tier multiplies every price by the tier's factor from the catalog, for example 2× for Fast.

### Updating the catalog

```bash
npm run sync:models          # fetch models.dev and rewrite the catalog
npm run sync:models:check    # exit 1 if the catalog is out of date
```

The script prints every model that was added, changed or removed. It also lists `MANUAL_PRICING` entries the catalog now prices, which can be removed.

A GitHub Actions workflow, `.github/workflows/sync-model-catalog.yml`, runs the sync every Monday and opens or updates a pull request when anything changed. The pull request lists the changes and whether the pricing tests pass. Review the price changes before merging: they change the cost recorded for every later request to those models. The workflow needs **Allow GitHub Actions to create and approve pull requests** under *Settings → Actions → General*.

### Models offered to projects

Each provider's model list combines the hand-written list in `src/config/defaultProviders.js` with every current, priced model the catalog lists for that provider. New models therefore reach projects through the same pull request: once it's deployed, the server adds them to the providers at startup. Deprecated models stay available to agents that already use them.
