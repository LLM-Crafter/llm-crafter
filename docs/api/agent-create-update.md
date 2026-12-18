# Agent Create / Update API

## Endpoints

```
POST   /api/v1/organizations/:orgId/projects/:projectId/agents
PUT    /api/v1/organizations/:orgId/projects/:projectId/agents/:agentId
```

All fields marked **required** apply to `POST`. For `PUT` every field is optional — only the fields you include are updated (shallow merge for `llm_settings` and `config`).

---

## Request Body

### Top-level fields

| Field           | Type     | Required | Description                                                                                                                                                  |
| --------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`          | string   | yes      | Unique within the project. Allowed characters: `a-z A-Z 0-9 _ -`                                                                                             |
| `description`   | string   | no       | Free-text description                                                                                                                                        |
| `type`          | string   | yes      | `"chatbot"` \| `"task"` \| `"workflow"` \| `"api"`. Defaults to `"chatbot"`                                                                                  |
| `system_prompt` | string   | yes\*    | The agent's system instruction. \*Not required when `config.enable_small_agent_graph` is `true` and at least one `config.prompt_sections` field is non-empty |
| `api_key`       | string   | yes      | ID of an API key that belongs to the project                                                                                                                 |
| `tools`         | string[] | no       | List of tool names to enable (e.g. `["web_search", "faq"]`). Tool parameters are set separately via their own endpoints                                      |
| `is_active`     | boolean  | no       | Soft-enable/disable the agent. Default: `true`. Update only                                                                                                  |

---

### `llm_settings`

| Field                                       | Type    | Required | Default | Constraints                                                                                              |
| ------------------------------------------- | ------- | -------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `llm_settings.model`                        | string  | yes      | —       | Must belong to the provider linked to `api_key`                                                          |
| `llm_settings.parameters.temperature`       | number  | no       | `0.7`   | `0` – `2`                                                                                                |
| `llm_settings.parameters.max_tokens`        | integer | no       | `1000`  | ≥ 1                                                                                                      |
| `llm_settings.parameters.top_p`             | number  | no       | `1`     | `0` – `1`                                                                                                |
| `llm_settings.parameters.frequency_penalty` | number  | no       | `0`     | `-2` – `2`. Ignored on the `openai` provider, whose Responses API has no such setting                    |
| `llm_settings.parameters.presence_penalty`  | number  | no       | `0`     | `-2` – `2`. Ignored on the `openai` provider, whose Responses API has no such setting                    |
| `llm_settings.parameters.reasoning_effort`  | string  | no       | `null`  | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`. Only sent when set; supported values vary per model |
| `llm_settings.parameters.service_tier`      | string  | no       | `null`  | `default`, `fast`, `ultrafast`. OpenAI only: faster processing at a higher price. `null` sends no tier, so the OpenAI project's setting applies. See [Service tiers](../features/service-tiers-and-pricing.md) |

---

### `config`

#### Chatbot behaviour

| Field                     | Type    | Default      | Description                                                                  |
| ------------------------- | ------- | ------------ | ---------------------------------------------------------------------------- |
| `max_conversation_length` | integer | `50`         | Maximum number of messages kept in a conversation                            |
| `auto_end_after_minutes`  | integer | `30`         | Idle minutes before a conversation is auto-ended                             |
| `context_window_strategy` | string  | `"truncate"` | How to handle context overflow: `"truncate"` \| `"summarize"` \| `"sliding"` |

#### Tool results in later turns (`config.tool_context`)

Tool results from earlier turns go back into the prompt, so the agent can answer follow-ups such as "the black one" from data it already fetched. The most recent turn that used tools is shown as the agent saw it; older turns are cut down only as far as their budget requires. See [Conversations](../concepts/conversations.md#tool-results-from-earlier-turns).

| Field                    | Type    | Default | Description                                                                                                                         |
| ------------------------ | ------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                | boolean | `true`  | Put tool results from earlier turns back into the prompt                                                                            |
| `max_tokens_latest_turn` | integer | `8000`  | Estimated tokens for the most recent turn that used tools (0–20000). Within this, its results are shown in full; above it, cut down |
| `max_tokens`             | integer | `3000`  | Estimated tokens for all older turns together (0–20000). Once used up, their calls are listed without results                       |
| `max_tokens_per_turn`    | integer | `2000`  | Estimated tokens for each older turn (0–20000)                                                                                      |

#### Tool-call limits (task agents)

| Field             | Type    | Default | Description                |
| ----------------- | ------- | ------- | -------------------------- |
| `timeout_seconds` | integer | `300`   | Max execution time per run |
| `max_tool_calls`  | integer | `10`    | Max tool calls per run     |

#### General

| Field                        | Type     | Default   | Description                                                                                      |
| ---------------------------- | -------- | --------- | ------------------------------------------------------------------------------------------------ |
| `enable_thinking`            | boolean  | `true`    | Enable chain-of-thought reasoning                                                                |
| `thinking_depth`             | string   | `"basic"` | `"basic"` \| `"detailed"` \| `"verbose"`                                                         |
| `enable_streaming`           | boolean  | `false`   | Stream responses via SSE                                                                         |
| `enforce_language_detection` | boolean  | `true`    | Detect and match the user's language                                                             |
| `required_languages`         | string[] | `[]`      | ISO 639-1 codes for which conversation titles/summaries are also translated. E.g. `["nl", "fr"]` |

#### Small agent graph mode (chatbot only)

| Field                          | Type    | Default | Description                                                                                      |
| ------------------------------ | ------- | ------- | ------------------------------------------------------------------------------------------------ |
| `enable_small_agent_graph`     | boolean | `false` | Route reasoning through a planner → responder → critic pipeline instead of the single ReAct loop |
| `graph_enable_critic`          | boolean | `true`  | Run the critic validation step after the responder (only relevant when graph mode is on)         |
| `graph_responder_funnel_state` | boolean | `true`  | Show the planner's funnel state to the responder. `false` leaves it out, which lets the responder start while the planner's last round is still running (native planner). See [Early responder](../features/graph-agents.md#early-responder) |
| `graph_planner_mode`           | string  | `native` | `native`: the planner uses the provider's tool calling and sees every batch of tool results before deciding what to do next. `json`: the older JSON-plan rounds. Native falls back to JSON automatically if the provider rejects tool calling |
| `graph_models.planner_model`   | string  | `null`  | Model override for the planner step. Falls back to `llm_settings.model` when `null`              |
| `graph_models.responder_model` | string  | `null`  | Model override for the responder step                                                            |
| `graph_models.critic_model`    | string  | `null`  | Model override for the critic step                                                               |
| `graph_models.selector_model`  | string  | `null`  | Model that selects [skills](../features/skills.md). Falls back to a small model from the agent's provider, then `llm_settings.model` |
| `graph_models.planner_service_tier`   | string | `null` | Service tier for the planner step (`default`, `fast`, `ultrafast`). Overrides `llm_settings.parameters.service_tier` |
| `graph_models.responder_service_tier` | string | `null` | Service tier for the responder step                                                              |
| `graph_models.critic_service_tier`    | string | `null` | Service tier for the critic step                                                                 |
| `skill_selection.yes_threshold` | number | `0.7`   | Jev probability at or above which a skill is activated                                            |
| `skill_selection.no_threshold` | number  | `0.3`   | Jev probability at or below which a skill is not activated. If any value falls in between, the selector model judges all skills and decides |
| `skill_selection.max_active`   | integer | `3`     | Most skills active at once                                                                        |
| `skill_selection.idle_turns`   | integer | `6`     | Turns without being selected before a skill is released                                           |
| `skill_selection.idle_hours`   | number  | `24`    | Hours since a skill was last selected before it is released                                       |

When the critic rejects a reply it lists the issues, and the responder rewrites the reply once using them; the rewrite is not checked again. The critic is skipped on greeting turns that used no tools.

In graph mode the streaming endpoints also send progress events before the reply text, for example `data: {"type": "status", "stage": "searching_knowledge_base"}`. Stages: `planning`, `searching_knowledge_base`, `searching_web`, `reading_webpage`, `looking_up_data`, `checking_calendar`, `contacting_team`, `working`, `writing`, `reviewing`, `revising`. Clients that don't handle them can ignore them.

##### `config.prompt_sections` (graph mode)

When any section is non-empty and `enable_small_agent_graph` is `true`, the pipeline derives role-specific prompts from these sections instead of `system_prompt`.

| Field               | Type   | Default | Description                                |
| ------------------- | ------ | ------- | ------------------------------------------ |
| `identity_and_tone` | string | `""`    | Who the agent is and how it speaks         |
| `tools_and_apis`    | string | `""`    | Which tools to use and when                |
| `conversation_flow` | string | `""`    | Turn-by-turn interaction rules             |
| `output_format`     | string | `""`    | Response structure / formatting guidelines |
| `guardrails`        | string | `""`    | Topics to avoid, safety rules              |
| `domain_workflows`  | string | `""`    | Domain-specific procedures or scripts      |

##### `skills` (graph mode)

A top-level array of task instructions, loaded only on the turns that need them. `PUT` replaces the whole array. See [Skills](../features/skills.md) for the fields and how to write them.

#### Human handoff (`config.handoff_config`)

| Field                      | Type     | Default       | Description                                                                                             |
| -------------------------- | -------- | ------------- | ------------------------------------------------------------------------------------------------------- |
| `allow_agent_handoff`      | boolean  | `true`        | Allow the agent to request a human handoff                                                              |
| `auto_handoff_triggers`    | string[] | `[]`          | Keywords that automatically trigger a handoff                                                           |
| `handoff_message_template` | string   | _(see below)_ | Message shown to the user when a handoff is requested                                                   |
| `max_failed_attempts`      | integer  | `3`           | Auto-trigger handoff after this many failed AI attempts                                                 |
| `require_online_operator`  | boolean  | `false`       | Only allow handoff if at least one external operator has `status: "online"`                             |
| `webhook_url`              | string   | `null`        | URL called (HTTP POST) when a handoff is requested                                                      |
| `webhook_secret`           | string   | `null`        | HMAC-SHA256 secret; when set, requests include `X-Webhook-Signature`                                    |
| `fallback_timeout_seconds` | integer  | `null`        | Seconds to wait for a human to join before the AI sends a holding message. `null` = disabled. Min: `10` |
| `fallback_prompt`          | string   | _(see below)_ | Instruction used to generate the holding message                                                        |
| `max_fallback_attempts`    | integer  | `1`           | Maximum number of AI holding messages to send while waiting. Min: `1`                                   |

Default `handoff_message_template`:

> "I understand this requires specialized assistance. Let me connect you with one of our team members who can better help you with this. Please wait a moment."

Default `fallback_prompt`:

> "The human operator has not joined yet. Politely let the user know you are still waiting for an operator to connect, apologise for the delay, and offer to help with anything you can in the meantime."

---

### `question_suggestions`

Automatically generate follow-up question suggestions after each AI reply.

| Field           | Type    | Required when enabled | Default | Description                                                                   |
| --------------- | ------- | --------------------- | ------- | ----------------------------------------------------------------------------- |
| `enabled`       | boolean | —                     | `false` | Turn suggestions on/off                                                       |
| `count`         | integer | no                    | `3`     | Number of suggestions to generate. `1` – `5`                                  |
| `api_key`       | string  | yes (when enabled)    | —       | ID of the API key used for suggestions (can differ from the agent's main key) |
| `model`         | string  | yes (when enabled)    | —       | Model used for suggestions; must belong to the `api_key`'s provider           |
| `custom_prompt` | string  | no                    | `null`  | Override the built-in suggestion generation prompt                            |

---

### `gdpr`

| Field              | Type            | Default | Description                                                              |
| ------------------ | --------------- | ------- | ------------------------------------------------------------------------ |
| `encrypt_messages` | boolean         | `false` | Encrypt message content at rest with AES-256                             |
| `retention_days`   | integer \| null | `null`  | Auto-delete conversations older than N days. `null` = disabled. Min: `1` |

---

### `opt_out`

Opt-out keywords on messaging channels such as WhatsApp. **Off by default for these agents** (on by default only for flow agents), so a user typing "stop" isn't opted out unless you enable it. Only the keys you send change.

| Field                          | Type             | Default                                              | Description                                                              |
| ------------------------------ | ---------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| `enabled`                      | boolean          | `false`                                              | Handle opt-out keywords and payloads on every inbound message             |
| `keywords`                     | string[]         | `STOP`, `UNSUBSCRIBE`, `PARAR`, `CANCELAR`, `SAIR`, `BAJA` | Whole-message keywords (case, accents and punctuation ignored)      |
| `payloads`                     | string[]         | `opt_out`, `OPT_OUT`, `STOP`                          | Template quick-reply payloads that opt out                                |
| `confirmation_message`         | string \| object | built-in (en/fr/pt/es)                               | A string, or texts per locale                                             |
| `opt_in_keywords`              | string[]         | none                                                 | Keywords that undo an opt-out                                             |
| `opt_in_confirmation_message`  | string \| object | built-in (en/fr/pt/es)                               |                                                                          |

See [Opt-out](../external-campaign-api.md#opt-out) for the full behaviour.

---

### `procedures`

Deterministic multi-step flows (e.g. a refund request) the chatbot follows once a matching situation is detected. `PUT` replaces the entire array. See [Procedures](/features/procedures) for the full schema, matching/enforcement behavior, and an example.

| Field                          | Type   | Required | Default                 | Description                                                 |
| ------------------------------ | ------ | -------- | ----------------------- | ----------------------------------------------------------- |
| `procedures[].name`            | string | yes      | —                       | Shown in the prompt directive and step status               |
| `procedures[].trigger`         | object | no       | `{}`                    | `description` (semantic match text) + `examples` (string[]) |
| `procedures[].response_policy` | string | no       | `collect_before_answer` | `collect_before_answer` \| `answer_while_collecting`        |
| `procedures[].steps`           | array  | yes      | —                       | Non-empty. See step fields in the linked doc.               |

---

## Full example

```json
{
  "name": "support-bot",
  "description": "Customer support chatbot",
  "type": "chatbot",
  "system_prompt": "You are a helpful support assistant.",
  "api_key": "key_abc123",
  "llm_settings": {
    "model": "gpt-4.1",
    "parameters": {
      "temperature": 0.5,
      "max_tokens": 800
    }
  },
  "tools": ["web_search", "faq"],
  "config": {
    "max_conversation_length": 40,
    "auto_end_after_minutes": 20,
    "context_window_strategy": "summarize",
    "enable_thinking": true,
    "thinking_depth": "detailed",
    "enable_streaming": true,
    "enforce_language_detection": true,
    "required_languages": ["nl", "fr"],
    "enable_small_agent_graph": false,
    "handoff_config": {
      "allow_agent_handoff": true,
      "auto_handoff_triggers": ["speak to a human", "real person"],
      "require_online_operator": true,
      "webhook_url": "https://your-system.example.com/webhooks/handoff",
      "webhook_secret": "whsec_...",
      "fallback_timeout_seconds": 60,
      "max_fallback_attempts": 2
    }
  },
  "question_suggestions": {
    "enabled": true,
    "count": 3,
    "api_key": "key_suggestions456",
    "model": "gpt-4.1-mini"
  },
  "gdpr": {
    "encrypt_messages": true,
    "retention_days": 90
  }
}
```

---

## Error responses

| Status | Error                                                               | Cause                                                                                |
| ------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `400`  | `Agent name already exists in this project`                         | Duplicate `name`                                                                     |
| `400`  | `Invalid model for selected provider`                               | `llm_settings.model` not in the provider's model list                                |
| `400`  | `Invalid tools: <names>`                                            | Tool name(s) not recognised                                                          |
| `400`  | `API key and model are required when enabling question suggestions` | `question_suggestions.enabled: true` without `api_key` / `model`                     |
| `400`  | `gdpr.retention_days must be a positive integer or null`            | Invalid retention value                                                              |
| `400`  | `procedures[i]: ...` / `procedures[i].steps[j]: ...`                | Invalid procedure or step — see [Procedures](/features/procedures#validation-errors) |
| `404`  | `API key not found in this project`                                 | `api_key` does not belong to the project                                             |
| `500`  | `Failed to create agent` / `Failed to update agent`                 | Unexpected server error                                                              |
