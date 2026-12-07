# Flow definition reference

This document describes the JSON **flow definitions** that drive WhatsApp campaign conversations in Crafter: what each field means, how the engine interprets it, what the validator checks before a version can be published, and how flows call outside APIs through **connectors**.

It is written for teams that author flows as JSON and send them to Crafter's external campaign API. Everything here is derived from the engine's code. If a field is not listed, the engine does not read it.

A flow is **deterministic**. Code, never an LLM, matches button taps, list choices, typed keywords and files to steps. An LLM is involved only inside `ai_turn` steps, and even there the engine, not the prompt, decides which tools may run and where the conversation can go next.

Two complete example flows and the connector they use are in [section 11](#11-complete-examples). They are also stored in `docs/examples/campaign/`.

---

## Table of contents

1. [Overview and lifecycle](#1-overview-and-lifecycle)
   - [1.1 How a flow runs](#11-how-a-flow-runs)
   - [1.2 Flow state](#12-flow-state)
   - [1.3 Versions, validation, publishing and rollback](#13-versions-validation-publishing-and-rollback)
   - [1.4 Simulating a flow](#14-simulating-a-flow)
   - [1.5 Events](#15-events)
2. [The flow definition](#2-the-flow-definition)
   - [2.1 Top-level keys](#21-top-level-keys)
   - [2.2 Building blocks](#22-building-blocks)
   - [2.3 JSON Schema](#23-json-schema)
3. [Node types](#3-node-types)
   - [3.0 Fields and behaviour shared by all nodes](#30-fields-and-behaviour-shared-by-all-nodes)
   - [3.1 `message`](#31-message)
   - [3.2 `buttons`](#32-buttons)
   - [3.3 `list`](#33-list)
   - [3.4 `collect_text`](#34-collect_text)
   - [3.5 `collect_media`](#35-collect_media)
   - [3.6 `consent_gate`](#36-consent_gate)
   - [3.7 `api_call`](#37-api_call)
   - [3.8 `show_result`](#38-show_result)
   - [3.9 `condition`](#39-condition)
   - [3.10 `set_variable`](#310-set_variable)
   - [3.11 `ai_turn`](#311-ai_turn)
   - [3.12 `handoff_human`](#312-handoff_human)
   - [3.13 `end`](#313-end)
4. [Locales](#4-locales)
5. [Templates and the variable view](#5-templates-and-the-variable-view)
6. [Conditions](#6-conditions)
7. [AI steps](#7-ai-steps)
8. [Connectors](#8-connectors)
9. [Campaign behaviour](#9-campaign-behaviour)
   - [9.1 Schedule](#91-schedule)
   - [9.2 Sessions and expiry](#92-sessions-and-expiry)
   - [9.3 Media handling](#93-media-handling)
   - [9.4 Global keywords](#94-global-keywords)
   - [9.5 Fallback](#95-fallback)
   - [9.6 Triggers (notification rules)](#96-triggers-notification-rules)
   - [9.7 Opt-out](#97-opt-out)
10. [WhatsApp limits and validation rules](#10-whatsapp-limits-and-validation-rules)
11. [Complete examples](#11-complete-examples)
    - [11.1 The `club_api` connector](#111-the-club_api-connector)
    - [11.2 Flow A: "Photo contest" (fixed menu)](#112-flow-a-photo-contest-fixed-menu)
    - [11.3 Flow B: "Trail challenge" (AI mode)](#113-flow-b-trail-challenge-ai-mode)

---

## 1. Overview and lifecycle

### 1.1 How a flow runs

A flow is a graph of **nodes** (steps). Each node has an `id` and a `type`. The flow begins at `start_node`, and nodes point to each other through transition fields such as `next`, `on_success` or a button's `next`.

Each inbound message from a participant is one **turn**. In a turn, the engine:

1. hands the message to the node the conversation is waiting on, then
2. follows transitions, running every node that doesn't wait for input, until it reaches a node that does wait, or one that ends the run.

| Kind of node | Types | What happens when the engine enters it |
|---|---|---|
| Runs straight through | `message`, `show_result`, `set_variable`, `condition`, `api_call` | Does its work and moves on to the next node in the same turn. |
| Waits for input | `buttons`, `list`, `collect_text`, `collect_media`, `consent_gate`, `ai_turn` | Sends its prompt, if it has one, and the turn ends. The next inbound message is delivered to this node. |
| Ends the run | `end`, `handoff_human` | Sends its message and stops. |

A turn runs at most **50 nodes**. If a loop goes past that limit, the engine emits `flow.error` with `error: "step_limit"`, sends `fallback.error_message` (or `fallback.message`), and stops. If a node that runs straight through has no next node, the run is marked `completed`.

**The order of processing for one inbound WhatsApp message:**

1. **Opt-out.** Opt-out keywords are handled before the flow sees anything ([9.7](#97-opt-out)). A matching message never reaches the flow.
2. **Idempotency.** A WhatsApp message ID that was already applied is not applied again. A retried job only finishes delivery and side effects.
3. **Campaign schedule.** Outside `schedule`, only the closed message is sent ([9.1](#91-schedule)).
4. **Start, restart or resume.**
   - A new run starts at `start_node` when there is no run yet, when the previous run is `completed` (unless it ended at an `end` node with `on_next_message` set to `ignore` or `goto:`), or when the session expired with `on_expiry: "restart"`.
   - Otherwise the run continues. An expired session sends `resume_message` first ([9.2](#92-sessions-and-expiry)).
   - The message that starts or restarts a run is not interpreted as an answer; it only triggers the start.
5. **Global keywords.** For example, "menu" takes the participant to the main menu from any step ([9.4](#94-global-keywords)).
6. **Delivery.** The message goes to the waiting node, which matches it, re-asks, or moves on.
7. **Sending.** All messages produced in the turn are sent in order. A text message directly followed by a button or list message is merged into one interactive message ([3.0](#30-fields-and-behaviour-shared-by-all-nodes)).

Messages are channel-neutral (`text`, `media`, `buttons`, `list`). WhatsApp gets native interactive messages. Website or API chat responses, and channels without interactive messages, get a text form in which buttons and rows appear as `• option` lines.

### 1.2 Flow state

Each conversation stores its run in `flow_state`:

| Field | Meaning |
|---|---|
| `status` | `active`, `completed`, `expired` (the session timed out, see [9.2](#92-sessions-and-expiry)) or `handed_off` (waiting for a human). |
| `current_node` | The node the run is on. |
| `awaiting` | What the current node waits for: `choice`, `text`, `media`, `consent`, `ai`, or `null`. |
| `variables` | Conversation variables, which belong to this run. Participant variables are stored on the participant and survive across runs ([3.10](#310-set_variable)). |
| `locale` | The locale of this run ([4](#4-locales)). |
| `history` | The last 50 steps, with input and outcome. |
| `ai` | AI usage of this run: `turns`, `prompt_tokens`, `completion_tokens`, `cost` ([7](#7-ai-steps)). |
| `flow_id`, `flow_version`, `snapshot` | The flow version this run executes (see the snapshot rule below). |

### 1.3 Versions, validation, publishing and rollback

All routes are under `/api/v1/external/organizations/{orgId}/projects/{projectId}` and use an API key with the scopes shown.

| Method and path | Body | Purpose | Scope |
|---|---|---|---|
| `POST /flows` | `name`, `description?`, `definition?`, `notes?` | Create a flow. If `definition` is given, version 1 is created too. | `flows:write` |
| `GET /flows` | | List flows. | `flows:read` |
| `GET /flows/{flowId}` | | A flow, plus the agents that use it. | `flows:read` |
| `PATCH /flows/{flowId}` | `name?`, `description?`, `archived?` | Rename or archive. | `flows:write` |
| `POST /flows/validate` | `definition` | Validate without storing. Returns `{ valid, errors, warnings }`. | `flows:read` |
| `POST /flows/{flowId}/versions` | `definition`, `notes?`, `publish?` | Create the next version. With `publish: true` it is also published, if it is valid. | `flows:write` |
| `GET /flows/{flowId}/versions` | | List versions (without definitions). | `flows:read` |
| `GET /flows/{flowId}/versions/{version}` | | One version, with its definition and stored validation result. | `flows:read` |
| `POST /flows/{flowId}/versions/{version}/publish` | | Publish a version. | `flows:write` |
| `POST /flows/{flowId}/rollback` | `to_version?` | Publish an earlier version again. | `flows:write` |
| `POST /flows/{flowId}/simulate` | see [1.4](#14-simulating-a-flow) | Dry-run a flow with scripted inputs. | `flows:write` |

**The rules:**

- **Versions are immutable.** Every `POST .../versions` creates the next number (1, 2, 3…). To change a flow, create a new version.
- **Every version is validated when it is stored.** Invalid versions are stored too, with their validation result, but they cannot be published.
- **Publishing validates the version again**, against the project's connectors as they are *now*. If an action was removed or renamed since the version was created, publishing fails with HTTP 422, `code: "FLOW_INVALID"`, and the list of errors. `POST .../versions` with `publish: true` fails the same way, but the version is still created.
- **Rollback** with `to_version` publishes that version. Without it, rollback publishes the most recent entry in the publish history whose version differs from the current one. If there is none, it fails with HTTP 409 `NO_PREVIOUS_VERSION`. The history keeps the last 50 publications.
- **A flow runs through a flow agent.** A flow agent (`POST .../flow-agents` with `flow_id`) runs the flow's *published* version, and it can only be activated once a version is published (HTTP 409 `FLOW_NOT_PUBLISHED` otherwise).
- **Snapshot rule.** A conversation keeps a copy of the version it started on and runs that copy until the run is `completed`. Publishing a new version, or rolling back, affects new runs and runs that restart after they ended. It never changes a run in progress. A run resumed from an earlier conversation keeps its own copy too ([9.2](#92-sessions-and-expiry)).
- **Triggers are the exception.** Notification rules ([9.6](#96-triggers-notification-rules)) are always read from the version that is published *now*.

### 1.4 Simulating a flow

`POST .../flows/{flowId}/simulate` runs a flow against scripted inputs, without WhatsApp, and returns what it would send.

**Request body:**

| Field | Meaning |
|---|---|
| `definition` | The definition to run. If omitted, `version` is used, then the published version, then the latest version. |
| `version` | The version number to run when `definition` is not given. |
| `inputs` | Required. An array of at most 200 inputs, in order (see the next table). |
| `participant` | The simulated participant: `phone` (default `+447700900000`), `profile_name`, `locale`, `consent` (for example `{ "terms_version": "2027-05", "terms_accepted_at": "…", "marketing": false, "marketing_at": "…" }`), `variables`, `document_counts`. |
| `connector_mocks` | Scripted connector replies, keyed by `"<connector>.<action>"`, where `<connector>` is the reference exactly as written in the flow. The value is one reply, or an array of replies used in order (the last one repeats). A reply is `{ "status": 200, "data": {…}, "outputs": {…} }` or `{ "error": "timeout" }`. |
| `live_connectors` | `true` calls the real outside APIs instead of the mocks. The connectors must exist in the project. Files are replaced by a placeholder PDF. |
| `ai_replies` | Scripted results for `ai_turn` steps, used in order (the last one repeats): `[{ "reply": "…", "exit": "submit_checkin" }]`. |
| `agent_id` | A flow agent whose LLM settings run the AI steps for real. Ignored when `ai_replies` is given. |
| `now` | The simulated start time, as an ISO date. The default is the current time. |

**Input formats:**

| Input | Meaning |
|---|---|
| `{ "text": "hello" }` | The participant types text. |
| `{ "choice": "accept_terms", "title": "I accept" }` | The participant taps a button or list row with this ID. `title` is optional and defaults to the ID. |
| `{ "media": { "type": "image", "mime_type": "image/jpeg", "file_size": 250000, "filename": "photo.jpg" }, "caption": "…" }` | The participant sends a file. `media` may also be an array of files. The defaults are an image, `image/jpeg` and 120 000 bytes. |
| `{ "wait_minutes": 1500 }` | Moves the simulated clock forward, for example to test session expiry or the campaign schedule. Nothing is sent. |
| `{}` | An empty message. |

The clock advances one second after each input.

**How mocks resolve:**

- A connector call without a mock succeeds with HTTP 200 and empty data.
- If a mock reply has no `outputs`, and the connector exists in the project, the action's `response_mapping` is applied to `data`, and its `error_mapping` and `success_statuses` decide the branch, just as for a real reply.
- If the connector doesn't exist in the project, `outputs` are empty and a 2xx status counts as success.

**The response** (`data`):

```json
{
  "validation": { "valid": true, "errors": [], "warnings": [] },
  "transcript": [
    {
      "input": { "text": "Hello" },
      "messages": [ { "type": "buttons", "body": "…", "buttons": [ … ], "node": "consent", "text_preview": "…", "limit_problems": [] } ],
      "node": "consent", "awaiting": "consent", "status": "active",
      "events": [ { "type": "flow.started", "start_node": "consent", "reason": "new" } ],
      "effects": { "consent": null, "marketing": null, "marketing_asked": false },
      "documents": [], "handoff": null
    }
  ],
  "final": { "node": "…", "status": "…", "locale": "en-GB", "variables": { }, "participant": { }, "ai": { "turns": 0 } },
  "connector_calls": [ { "node": "submit_entry", "connector": "club_api", "action": "submit_document", "inputs": { }, "status": 201, "branch": "success", "outputs": { }, "mocked": true } ]
}
```

`limit_problems` lists WhatsApp limit violations of each rendered message ([10](#10-whatsapp-limits-and-validation-rules)). An empty list means the message can be sent.

`effects` shows the participant changes of each step, as the live runtime would apply them:

- `consent` is the terms consent recorded (`{ terms_version, source, node_id }`).
- `marketing` is the marketing consent recorded (`{ value, version, source, mode, node_id }`, [3.6](#36-consent_gate)).
- `marketing_asked` is `true` when a consent gate offered marketing in that step.

When the marketing consent changes, the step's `events` also include the `consent.marketing_changed` event that the runtime would emit. In a simulation the flow ID in `source` is `simulation`, for example `flow:simulation:consent`.

**Example request:**

```json
{
  "version": 3,
  "participant": { "phone": "+447700900123", "profile_name": "Alice" },
  "inputs": [
    { "text": "Hello" },
    { "choice": "accept_terms" },
    { "choice": "send_entry" },
    { "media": { "type": "image", "mime_type": "image/jpeg", "file_size": 250000 } },
    { "choice": "send_another" },
    { "media": { "type": "image", "mime_type": "image/png", "file_size": 90000 } },
    { "wait_minutes": 1500 },
    { "text": "menu" }
  ],
  "connector_mocks": {
    "club_api.check_consent": { "status": 404, "data": { "accepted": false } },
    "club_api.submit_document": [
      { "status": 201, "data": { "id": "DOC-1", "status": "pending" } },
      { "status": 409, "data": {} }
    ]
  }
}
```

**What a simulation does not do:**

- It doesn't store events or send webhooks.
- It doesn't apply opt-out keywords ([9.7](#97-opt-out)).
- It doesn't run the background session-expiry job (`session.expired_message`). Session expiry is still detected when the next input arrives.
- It still applies participant variables, consent (terms and marketing), locale and document counts between inputs, as the live runtime does.
- With `agent_id`, the LLM is really called. The provider charges for those calls, but no `ai_turn` events are recorded.

### 1.5 Events

The engine and the runtime emit these events. They are stored, and delivered to webhook subscriptions. Every event carries the flow ID and version, the agent, the participant and the conversation.

| Event | When | `data` |
|---|---|---|
| `message.in` | A participant message was processed by the flow. | `channel`, `message_id`, `kind` (`text`, `choice`, `media`, `start`), `text` (the first 500 characters, for text input) |
| `message.out` | A flow message was sent on the channel. | `channel`, `message_id`, `kind: "flow"`, `type`, `node` |
| `flow.started` | A run starts. | `start_node`, `reason` (`new`, `restart` or `expired`) |
| `flow.node_entered` | Any node is entered. | `node`, `node_type`, `tag` (the node's `analytics_tag`) |
| `flow.option_selected` | A button or list option was matched. | `node`, `option`, `title`, `tag` (the option's `analytics_tag`, else the node's) |
| `flow.input_invalid` | Input was rejected and the step re-asked. | `node`, `reason` (see below), `retries` |
| `flow.keyword` | A global keyword matched. | `node` (where the participant was), `goto` |
| `flow.consent_enforced` | A node was replaced by the consent gate because the terms were not accepted. | `requested`, `gate` |
| `flow.campaign_closed` | A message arrived outside the schedule. | `schedule` (`not_started` or `ended`) |
| `flow.completed` | The run ended: an `end` node, the end of the graph, `after_max_retries: "end"`, or a decline without `decline.next`. | `node`, `reason?` (`max_retries`, `consent_declined`) |
| `flow.handoff` | The flow handed over to a human. | `node`, `reason` |
| `flow.expired` | The background session-expiry job marked the run expired. | `node` |
| `flow.error` | `step_limit`, `unknown_node` (a transition to a missing node) or `unknown_node_type`. | `error`, `node`, `node_type?` |
| `consent.accepted` | The terms were accepted. | `node`, `terms_version`, `source` (`flow`, or `connector` when `check_action` confirmed it), `marketing` (the participant's marketing consent after this step: `true` or `false`), `marketing_mode` (the gate's `marketing`: `none`, `combined` or `optional`) |
| `consent.declined` | The terms were declined. | `node`, `terms_version` |
| `api_call.succeeded` / `api_call.failed` | An `api_call` node returned. | `node`, `connector`, `action`, `status`, `branch`, `latency_ms`, `result` (the mapped outputs), `error` |
| `media.received` | `collect_media` accepted a file. | `node`, `media_id`, `mime_type`, `size` |
| `ai_turn` | One AI turn ran ([7](#7-ai-steps)). | `node`, `model`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `cost`, `tools_used` (`[{ tool, ok }]`), `exit`, `guard` |

Other parts of the system emit events that flows interact with: `consent.marketing_changed` ([3.6](#36-consent_gate)), `document.status_changed` and `connector.trigger_received` ([9.6](#96-triggers-notification-rules)), `opt_out` and `opt_in` ([9.7](#97-opt-out)), `media.deleted` ([9.3](#93-media-handling)), and `connector.health_changed` ([8](#8-connectors)).

**`flow.input_invalid` reasons:**

| Reason | Cause |
|---|---|
| `unexpected_input` | Anything that didn't match a menu. |
| `not_text` | A file where text was expected. |
| `empty` | A blank message. |
| `too_short`, `too_long` | The text is outside `min_length` or `max_length`. |
| `not_a_number`, `not_an_integer`, `too_small`, `number_too_large` | Number validation failed (`too_small` is below `min`, `number_too_large` is above `max`). |
| `invalid_email` | Email validation failed. |
| `no_match`, `bad_pattern` | Regex validation failed, or the regex is invalid. |
| `not_media` | Text or a tap where a file was expected. |
| `type_not_allowed` | The file type is not in `allowed_types`. |
| `too_large` | The file is larger than `max_size_mb`. |
| `not_stored` | The file could not be stored. |
| `consent_required` | Anything other than accept or decline at a consent gate. |
| `media_not_expected` | A file at an AI step that has no `on_media`. |

---

## 2. The flow definition

### 2.1 Top-level keys

| Key | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `schema_version` | `1` | no | | If present, it must be `1`. |
| `name` | string | no | | Informational. The engine doesn't read it. |
| `default_locale` | string | no | the first entry of `locales`, else `en` | The locale used when nothing else applies. It must be listed in `locales`. |
| `locales` | string[] | no | `[default_locale]` | The locales the flow supports, for example `["en-GB", "fr-FR"]`. |
| `locale_selection` | object | no | `{ "strategy": "fixed" }` | How a participant's locale is chosen ([4](#4-locales)). |
| `campaign` | object | no | `{}` | Free-form campaign facts (name, dates, contacts…). Available to templates as `{{campaign.…}}`, and sent to the LLM in AI steps ([7](#7-ai-steps)). |
| `variables` | object | no | | Initial conversation variables: `{ "name": { "default": value } }` or `{ "name": value }` (a plain, non-object value). |
| `variables_defaults` | object | no | | Initial conversation variables as a plain object. Takes precedence over `variables`. |
| `start_node` | node ID | **yes** | | Where every run starts. |
| `nodes` | node[] | **yes** | | The steps. At least one. |
| `global_keywords` | object[] | no | `[]` | Keywords that jump to a node from anywhere ([9.4](#94-global-keywords)). |
| `fallback` | object | no | | What to do with input that doesn't fit ([9.5](#95-fallback)). |
| `schedule` | object | no | always open | The campaign's dates ([9.1](#91-schedule)). |
| `session` | object | no | never expires | Inactivity expiry ([9.2](#92-sessions-and-expiry)). |
| `media` | object | no | | Retention and deletion of received files ([9.3](#93-media-handling)). |
| `ai` | object | no | | Shared configuration of AI steps ([7](#7-ai-steps)). |
| `triggers` | object[] | no | `[]` | Notification rules for outside events ([9.6](#96-triggers-notification-rules)). |
| `consent_required` | boolean | no | `true` | `false` turns off consent enforcement, even when the flow has a `consent_gate` ([3.6](#36-consent_gate)). |
| `combine_messages` | boolean | no | `true` | `false` stops the engine from merging a text and the following button or list message ([3.0](#30-fields-and-behaviour-shared-by-all-nodes)). |

### 2.2 Building blocks

**Node IDs and option IDs** must match `^[A-Za-z0-9_.:-]{1,64}$`. This applies to node `id`s, button and row `id`s, and AI exit `id`s.

**Text** is either a string, used for every locale, or a **locale map**:

```json
"text": { "en-GB": "Hello {{participant.profile_name}}", "fr-FR": "Bonjour {{participant.profile_name}}" }
```

Every text is a Mustache template ([5](#5-templates-and-the-variable-view)). How a locale is picked from a map is described in [4](#4-locales).

**Keyword lists** are used by `aliases`, `cancel_keywords`, `global_keywords[].keywords` and the consent gate's `accept.aliases` and `decline.aliases`. A keyword list is:

- an array of strings: `["menu", "start"]`,
- a single string, or
- a locale map of arrays: `{ "en-GB": ["back", "menu"], "fr-FR": ["retour", "menu"] }`.

With a locale map, the active locale's list and the default locale's list are both used. If neither exists, all lists are used.

Keywords are compared after **normalisation** on both sides: accents removed, lowercase, whitespace collapsed and trimmed, and these characters stripped from both ends: `! ¡ ? ¿ . , ; : " ' ( ) * _ ~ -`. So `"  MENU! "` matches `menu`, and `début` matches `debut`. The whole message must equal the keyword; there is no substring matching.

**Transitions** are node IDs in fields such as `next`, `else`, `on_success`, `on_error`, `on_timeout`, `on_cancel`, `on_media`, `on_free_text`, `on_max_turns`, `on_max_retries`, `buttons[].next`, `rows[].next`, `branches`, `exits[].next`, `decline.next` and `end.on_next_message: "goto:<id>"`. The validator checks that every target exists, and that every node can be reached from `start_node`, a global keyword target, `fallback.after_max_retries` or `fallback.route_text_to`.

**Value templates** fill connector inputs, `set_variable` values, `api_call` outputs and trigger variables. They use only `{{path}}` placeholders, without Mustache sections. A string that is exactly one placeholder keeps the value's type: `"{{entry}}"` is the media object and `"{{points}}"` is a number. Any other string is interpolated, with missing values becoming empty strings. Objects and arrays are rendered recursively. Paths use dots and `[n]`, for example `documents[0].status`.

### 2.3 JSON Schema

This JSON Schema (draft 2020-12) describes the structure the engine and validator accept.

- It checks **shape only**. The validator checks the rest: that targets exist, that every node is reachable, WhatsApp length limits on static text, Mustache syntax, JSONPath syntax, regular expressions, and that connectors and actions exist ([10](#10-whatsapp-limits-and-validation-rules)).
- Objects are left open (no `additionalProperties: false`) because the engine ignores keys it doesn't know. Note that this also means a misspelt key is silently ignored.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:crafter:flow-definition:1",
  "title": "Crafter flow definition (schema_version 1)",
  "type": "object",
  "required": ["start_node", "nodes"],
  "properties": {
    "schema_version": { "const": 1 },
    "name": { "type": "string", "description": "Informational; not read by the engine." },
    "default_locale": { "type": "string", "description": "Defaults to locales[0], else en. Must be listed in locales." },
    "locales": { "type": "array", "items": { "type": "string" }, "minItems": 1, "uniqueItems": true },
    "locale_selection": {
      "type": "object",
      "properties": {
        "strategy": { "enum": ["fixed", "phone_prefix", "participant", "ask"], "default": "fixed" },
        "prefix_map": {
          "type": "object",
          "propertyNames": { "pattern": "^\\+\\d{1,4}$" },
          "additionalProperties": { "type": "string", "description": "A locale listed in locales." }
        }
      }
    },
    "campaign": { "type": "object", "description": "Free-form; exposed to templates as campaign.* and to AI steps as context." },
    "variables": {
      "type": "object",
      "additionalProperties": {
        "anyOf": [
          { "type": "object", "required": ["default"], "properties": { "default": {} } },
          { "type": ["string", "number", "boolean", "null"] }
        ]
      }
    },
    "variables_defaults": { "type": "object", "description": "Initial conversation variables; takes precedence over variables." },
    "start_node": { "$ref": "#/$defs/nodeId" },
    "nodes": { "type": "array", "minItems": 1, "items": { "$ref": "#/$defs/node" } },
    "global_keywords": { "type": "array", "items": { "$ref": "#/$defs/globalKeyword" } },
    "fallback": { "$ref": "#/$defs/fallback" },
    "schedule": { "$ref": "#/$defs/schedule" },
    "session": { "$ref": "#/$defs/session" },
    "media": { "$ref": "#/$defs/mediaOptions" },
    "ai": { "$ref": "#/$defs/aiConfig" },
    "triggers": { "type": "array", "items": { "$ref": "#/$defs/trigger" } },
    "consent_required": { "type": "boolean", "default": true },
    "combine_messages": { "type": "boolean", "default": true }
  },

  "$defs": {
    "nodeId": { "type": "string", "pattern": "^[A-Za-z0-9_.:-]{1,64}$" },

    "text": {
      "description": "A string (every locale) or a locale map. Mustache template.",
      "anyOf": [
        { "type": "string" },
        { "type": "object", "additionalProperties": { "type": "string" } }
      ]
    },

    "keywordList": {
      "anyOf": [
        { "type": "string" },
        { "type": "array", "items": { "type": "string" } },
        { "type": "object", "additionalProperties": { "type": "array", "items": { "type": "string" } } }
      ]
    },

    "condition": {
      "anyOf": [
        { "type": "boolean" },
        { "type": "object", "required": ["all"], "properties": { "all": { "type": "array", "items": { "$ref": "#/$defs/condition" } } } },
        { "type": "object", "required": ["any"], "properties": { "any": { "type": "array", "items": { "$ref": "#/$defs/condition" } } } },
        { "type": "object", "required": ["not"], "properties": { "not": { "$ref": "#/$defs/condition" } } },
        {
          "type": "object",
          "required": ["var"],
          "properties": {
            "var": { "type": "string" },
            "op": { "enum": ["eq", "ne", "gt", "gte", "lt", "lte", "in", "nin", "exists", "empty", "contains", "starts_with", "matches"], "default": "eq" },
            "value": { "description": "A literal, or { \"var\": \"other.path\" } to compare two values." }
          }
        }
      ]
    },

    "assignments": {
      "type": "object",
      "description": "name → value template, or an operation object. Keys starting with participant. (or participant.variables.) set participant variables.",
      "additionalProperties": {
        "anyOf": [
          { "$ref": "#/$defs/assignmentOp" },
          { "not": { "type": "object", "required": ["op"] } }
        ]
      }
    },

    "assignmentOp": {
      "type": "object",
      "required": ["op"],
      "properties": {
        "op": { "type": "string", "description": "increment | decrement | append | unset; any other value assigns `value`." },
        "by": { "type": "number", "description": "increment/decrement step (literal). Defaults to value, then 1." },
        "value": { "description": "Value template." }
      }
    },

    "actionRef": {
      "type": "object",
      "required": ["connector", "action"],
      "properties": {
        "connector": { "type": "string", "description": "Connector name or ID in the same project." },
        "action": { "type": "string" },
        "inputs": { "type": "object", "description": "Value templates rendered against the flow view." }
      }
    },

    "retryTarget": {
      "anyOf": [ { "enum": ["handoff", "end"] }, { "$ref": "#/$defs/nodeId" } ]
    },

    "nodeBase": {
      "type": "object",
      "required": ["id", "type"],
      "properties": {
        "id": { "$ref": "#/$defs/nodeId" },
        "type": { "type": "string" },
        "analytics_tag": { "type": "string" },
        "pre_consent": { "type": "boolean", "default": false }
      }
    },

    "retryFields": {
      "type": "object",
      "properties": {
        "invalid_message": { "$ref": "#/$defs/text" },
        "max_retries": { "type": "integer", "minimum": 0 },
        "on_max_retries": { "$ref": "#/$defs/retryTarget" }
      }
    },

    "option": {
      "type": "object",
      "required": ["id", "title"],
      "properties": {
        "id": { "$ref": "#/$defs/nodeId" },
        "title": { "$ref": "#/$defs/text" },
        "next": { "$ref": "#/$defs/nodeId" },
        "aliases": { "$ref": "#/$defs/keywordList" },
        "set": { "$ref": "#/$defs/assignments" },
        "set_locale": { "type": "string" },
        "analytics_tag": { "type": "string" }
      }
    },

    "listRow": {
      "allOf": [ { "$ref": "#/$defs/option" } ],
      "properties": { "description": { "$ref": "#/$defs/text" } }
    },

    "node": {
      "oneOf": [
        { "$ref": "#/$defs/messageNode" },
        { "$ref": "#/$defs/buttonsNode" },
        { "$ref": "#/$defs/listNode" },
        { "$ref": "#/$defs/collectTextNode" },
        { "$ref": "#/$defs/collectMediaNode" },
        { "$ref": "#/$defs/consentGateNode" },
        { "$ref": "#/$defs/apiCallNode" },
        { "$ref": "#/$defs/showResultNode" },
        { "$ref": "#/$defs/conditionNode" },
        { "$ref": "#/$defs/setVariableNode" },
        { "$ref": "#/$defs/aiTurnNode" },
        { "$ref": "#/$defs/handoffHumanNode" },
        { "$ref": "#/$defs/endNode" }
      ]
    },

    "messageNode": {
      "allOf": [
        { "$ref": "#/$defs/nodeBase" },
        { "anyOf": [ { "required": ["text"] }, { "required": ["media"] } ] }
      ],
      "required": ["next"],
      "properties": {
        "type": { "const": "message" },
        "text": { "$ref": "#/$defs/text", "description": "Message text, or the caption when media is set." },
        "media": {
          "type": "object",
          "required": ["url"],
          "properties": {
            "type": { "enum": ["image", "video", "audio", "document"], "default": "image" },
            "url": { "$ref": "#/$defs/text", "description": "Template; rendered." },
            "filename": { "type": "string" }
          }
        },
        "next": { "$ref": "#/$defs/nodeId" }
      }
    },

    "showResultNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" } ],
      "required": ["text", "next"],
      "properties": {
        "type": { "const": "show_result" },
        "text": { "$ref": "#/$defs/text" },
        "next": { "$ref": "#/$defs/nodeId" }
      }
    },

    "buttonsNode": {
      "allOf": [
        { "$ref": "#/$defs/nodeBase" },
        { "$ref": "#/$defs/retryFields" },
        { "anyOf": [ { "required": ["text"] }, { "required": ["body"] } ] }
      ],
      "required": ["buttons"],
      "properties": {
        "type": { "const": "buttons" },
        "text": { "$ref": "#/$defs/text" },
        "body": { "$ref": "#/$defs/text", "description": "Alias of text." },
        "header": { "$ref": "#/$defs/text" },
        "footer": { "$ref": "#/$defs/text" },
        "image_url": { "type": "string", "description": "Image header (not a template). Replaces a text header." },
        "buttons": { "type": "array", "minItems": 1, "maxItems": 3, "items": { "$ref": "#/$defs/option" } },
        "next": { "$ref": "#/$defs/nodeId", "description": "Default target for buttons without next." },
        "variable": { "type": "string", "description": "Stores the chosen option id." },
        "accept_numbers": { "type": "boolean", "default": false },
        "on_free_text": { "$ref": "#/$defs/nodeId", "description": "An ai_turn node." }
      }
    },

    "listNode": {
      "allOf": [
        { "$ref": "#/$defs/nodeBase" },
        { "$ref": "#/$defs/retryFields" },
        { "anyOf": [ { "required": ["text"] }, { "required": ["body"] } ] }
      ],
      "required": ["button_label", "sections"],
      "properties": {
        "type": { "const": "list" },
        "text": { "$ref": "#/$defs/text" },
        "body": { "$ref": "#/$defs/text" },
        "header": { "$ref": "#/$defs/text" },
        "footer": { "$ref": "#/$defs/text" },
        "button_label": { "$ref": "#/$defs/text" },
        "sections": {
          "type": "array",
          "minItems": 1,
          "maxItems": 10,
          "items": {
            "type": "object",
            "required": ["rows"],
            "properties": {
              "title": { "$ref": "#/$defs/text", "description": "Required when there is more than one section." },
              "rows": { "type": "array", "minItems": 1, "maxItems": 10, "items": { "$ref": "#/$defs/listRow" } }
            }
          }
        },
        "next": { "$ref": "#/$defs/nodeId" },
        "variable": { "type": "string" },
        "accept_numbers": { "type": "boolean", "default": false },
        "on_free_text": { "$ref": "#/$defs/nodeId" }
      }
    },

    "collectTextNode": {
      "allOf": [
        { "$ref": "#/$defs/nodeBase" },
        { "$ref": "#/$defs/retryFields" },
        { "anyOf": [ { "required": ["prompt"] }, { "required": ["text"] } ] },
        { "anyOf": [ { "required": ["variable"] }, { "required": ["participant_variable"] } ] }
      ],
      "required": ["next"],
      "properties": {
        "type": { "const": "collect_text" },
        "prompt": { "$ref": "#/$defs/text" },
        "text": { "$ref": "#/$defs/text", "description": "Alias of prompt." },
        "variable": { "type": "string" },
        "participant_variable": { "type": "string" },
        "validation": {
          "type": "object",
          "properties": {
            "type": { "enum": ["text", "number", "integer", "email", "regex"] },
            "min_length": { "type": "integer", "minimum": 1 },
            "max_length": { "type": "integer", "minimum": 1 },
            "min": { "type": "number" },
            "max": { "type": "number" },
            "pattern": { "type": "string" },
            "flags": { "type": "string" }
          }
        },
        "reprompt": { "type": "boolean", "default": true },
        "next": { "$ref": "#/$defs/nodeId" }
      }
    },

    "collectMediaNode": {
      "allOf": [
        { "$ref": "#/$defs/nodeBase" },
        { "$ref": "#/$defs/retryFields" },
        { "anyOf": [ { "required": ["prompt"] }, { "required": ["text"] } ] }
      ],
      "required": ["variable", "next"],
      "properties": {
        "type": { "const": "collect_media" },
        "prompt": { "$ref": "#/$defs/text" },
        "text": { "$ref": "#/$defs/text" },
        "variable": { "type": "string" },
        "allowed_types": {
          "type": "array",
          "items": {
            "anyOf": [
              { "enum": ["image", "pdf", "document", "video", "audio"] },
              { "type": "string", "pattern": "^[A-Za-z]+/[A-Za-z0-9.+*-]+$" }
            ]
          }
        },
        "max_size_mb": { "type": "number", "exclusiveMinimum": 0, "maximum": 100 },
        "multiple": { "type": "boolean", "default": false },
        "invalid_type_message": { "$ref": "#/$defs/text" },
        "cancel_keywords": { "$ref": "#/$defs/keywordList" },
        "on_cancel": { "$ref": "#/$defs/nodeId" },
        "reprompt": { "type": "boolean", "default": true },
        "next": { "$ref": "#/$defs/nodeId" }
      }
    },

    "consentGateNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" }, { "$ref": "#/$defs/retryFields" } ],
      "required": ["text", "next"],
      "properties": {
        "type": { "const": "consent_gate" },
        "text": { "$ref": "#/$defs/text" },
        "header": { "$ref": "#/$defs/text" },
        "footer": { "$ref": "#/$defs/text" },
        "terms_version": { "type": "string" },
        "terms_url": { "type": "string" },
        "terms_url_label": { "$ref": "#/$defs/text" },
        "accept": {
          "type": "object",
          "properties": {
            "id": { "type": "string", "default": "accept_terms" },
            "title": { "$ref": "#/$defs/text" },
            "aliases": { "$ref": "#/$defs/keywordList" }
          }
        },
        "decline": {
          "type": "object",
          "required": ["title"],
          "properties": {
            "id": { "type": "string", "default": "decline_terms" },
            "title": { "$ref": "#/$defs/text" },
            "aliases": { "$ref": "#/$defs/keywordList" },
            "message": { "$ref": "#/$defs/text" },
            "next": { "$ref": "#/$defs/nodeId" }
          }
        },
        "skip_if_accepted": { "type": "boolean", "default": true },
        "marketing": { "enum": ["none", "combined", "optional"], "default": "none" },
        "marketing_notice": { "$ref": "#/$defs/text", "description": "Required for combined and for optional with marketing_ask: question." },
        "marketing_notice_version": { "type": "string" },
        "marketing_ask": { "enum": ["button", "question"], "default": "button" },
        "marketing_accept": {
          "type": "object",
          "properties": {
            "id": { "type": "string", "default": "accept_marketing" },
            "title": { "$ref": "#/$defs/text" },
            "aliases": { "$ref": "#/$defs/keywordList" }
          }
        },
        "marketing_decline": {
          "type": "object",
          "properties": {
            "id": { "type": "string", "default": "decline_marketing" },
            "title": { "$ref": "#/$defs/text" },
            "aliases": { "$ref": "#/$defs/keywordList" }
          }
        },
        "ask_again_after_days": { "type": "integer", "minimum": 1 },
        "check_action": {
          "allOf": [ { "$ref": "#/$defs/actionRef" } ],
          "properties": {
            "accepted_path": { "type": "string", "default": "$.accepted" },
            "marketing_accepted_path": { "type": "string" }
          }
        },
        "record_action": { "$ref": "#/$defs/actionRef" },
        "next": { "$ref": "#/$defs/nodeId" }
      },
      "if": { "properties": { "marketing": { "const": "combined" } }, "required": ["marketing"] },
      "then": { "required": ["marketing_notice"] }
    },

    "apiCallNode": {
      "allOf": [
        { "$ref": "#/$defs/nodeBase" },
        { "anyOf": [ { "required": ["on_success"] }, { "required": ["next"] } ] }
      ],
      "required": ["connector", "action", "on_error"],
      "properties": {
        "type": { "const": "api_call" },
        "connector": { "type": "string" },
        "action": { "type": "string" },
        "inputs": { "type": "object" },
        "outputs": { "type": "object", "description": "variable → JSONPath on the raw reply (\"$…\") or value template." },
        "participant_outputs": { "type": "object", "additionalProperties": { "type": "string" }, "description": "participant variable → JSONPath on the raw reply, or the name of an output." },
        "save_as": { "type": "string", "description": "Defaults to the node id." },
        "document": {
          "type": "object",
          "properties": {
            "reference": { "type": "string", "description": "Value template." },
            "status": { "type": "string", "default": "pending" }
          }
        },
        "on_success": { "$ref": "#/$defs/nodeId" },
        "next": { "$ref": "#/$defs/nodeId", "description": "Used when on_success is absent." },
        "on_error": { "$ref": "#/$defs/nodeId" },
        "on_timeout": { "$ref": "#/$defs/nodeId" },
        "branches": { "type": "object", "additionalProperties": { "$ref": "#/$defs/nodeId" }, "description": "error_mapping branch name → node." }
      }
    },

    "conditionNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" } ],
      "required": ["else"],
      "properties": {
        "type": { "const": "condition" },
        "branches": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["when", "next"],
            "properties": { "when": { "$ref": "#/$defs/condition" }, "next": { "$ref": "#/$defs/nodeId" } }
          }
        },
        "else": { "$ref": "#/$defs/nodeId" }
      }
    },

    "setVariableNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" } ],
      "required": ["set", "next"],
      "properties": {
        "type": { "const": "set_variable" },
        "set": { "$ref": "#/$defs/assignments" },
        "next": { "$ref": "#/$defs/nodeId" }
      }
    },

    "aiTurnNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" }, { "$ref": "#/$defs/retryFields" } ],
      "properties": {
        "type": { "const": "ai_turn" },
        "greeting": { "$ref": "#/$defs/text" },
        "prompt": { "$ref": "#/$defs/text" },
        "tools": {
          "type": "array",
          "items": {
            "allOf": [ { "$ref": "#/$defs/actionRef" } ],
            "properties": {
              "name": { "type": "string", "description": "Tool name shown to the model; defaults to the action name." },
              "description": { "type": "string" }
            }
          }
        },
        "exits": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["id", "next"],
            "properties": {
              "id": { "$ref": "#/$defs/nodeId" },
              "description": { "type": "string" },
              "next": { "anyOf": [ { "$ref": "#/$defs/nodeId" }, { "const": "$return" } ] }
            }
          }
        },
        "on_media": { "$ref": "#/$defs/nodeId", "description": "A collect_media node." },
        "max_turns": { "type": "integer", "minimum": 0, "description": "0 or absent: no limit." },
        "on_max_turns": { "$ref": "#/$defs/nodeId" },
        "next": { "$ref": "#/$defs/nodeId" },
        "context_variables": { "type": "array", "items": { "type": "string" } },
        "model": { "type": "string" },
        "temperature": { "type": "number" },
        "max_tokens": { "type": "integer", "minimum": 1 },
        "max_tool_rounds": { "type": "integer", "minimum": 0, "maximum": 4 },
        "guard_fallback_message": { "$ref": "#/$defs/text" }
      }
    },

    "handoffHumanNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" } ],
      "properties": {
        "type": { "const": "handoff_human" },
        "message": { "$ref": "#/$defs/text" },
        "reason": { "type": "string", "default": "flow_handoff" },
        "next": { "$ref": "#/$defs/nodeId", "description": "Where the flow continues after the conversation comes back from a human." }
      }
    },

    "endNode": {
      "allOf": [ { "$ref": "#/$defs/nodeBase" } ],
      "properties": {
        "type": { "const": "end" },
        "message": { "$ref": "#/$defs/text" },
        "on_next_message": { "type": "string", "pattern": "^(restart|ignore|goto:.+)$", "default": "restart" }
      }
    },

    "globalKeyword": {
      "type": "object",
      "required": ["goto"],
      "anyOf": [ { "required": ["keywords"] }, { "required": ["payloads"] } ],
      "properties": {
        "id": { "type": "string", "description": "Informational." },
        "keywords": { "$ref": "#/$defs/keywordList" },
        "payloads": { "type": "array", "items": { "type": "string" }, "description": "Tap IDs (button, list row, template quick reply) that trigger the keyword. Taps never match keywords." },
        "goto": { "$ref": "#/$defs/nodeId" },
        "requires_consent": { "type": "boolean", "default": true }
      }
    },

    "fallback": {
      "type": "object",
      "properties": {
        "message": { "$ref": "#/$defs/text" },
        "max_retries": { "type": "integer", "minimum": 0, "default": 3 },
        "after_max_retries": { "$ref": "#/$defs/retryTarget" },
        "route_text_to": { "$ref": "#/$defs/nodeId", "description": "An ai_turn node." },
        "handoff_message": { "$ref": "#/$defs/text" },
        "end_message": { "$ref": "#/$defs/text" },
        "error_message": { "$ref": "#/$defs/text" }
      }
    },

    "schedule": {
      "type": "object",
      "required": ["closed_message"],
      "properties": {
        "active_from": { "type": "string", "description": "A date/time string, e.g. 2027-05-01T00:00:00+01:00." },
        "active_to": { "type": "string" },
        "closed_message": { "$ref": "#/$defs/text" },
        "before_start_message": { "$ref": "#/$defs/text" }
      }
    },

    "session": {
      "type": "object",
      "properties": {
        "expiry_minutes": { "type": "number", "minimum": 1 },
        "on_expiry": { "enum": ["resume", "restart"], "default": "resume" },
        "resume_message": { "$ref": "#/$defs/text" },
        "restart_message": { "$ref": "#/$defs/text" },
        "expired_message": { "$ref": "#/$defs/text" },
        "resume_across_conversations": { "type": "boolean", "default": true }
      }
    },

    "mediaOptions": {
      "type": "object",
      "properties": {
        "delete_after_forward": { "type": "boolean", "default": false },
        "delete_after_forward_delay_minutes": { "type": "number", "minimum": 0, "default": 0 },
        "retention_days": { "type": "number", "minimum": 1 }
      }
    },

    "aiConfig": {
      "type": "object",
      "properties": {
        "prompt": { "$ref": "#/$defs/text" },
        "context": { "type": "object", "properties": { "faq": { "$ref": "#/$defs/text" } } },
        "faq": { "$ref": "#/$defs/text", "description": "Used when context.faq is absent." },
        "context_variables": { "type": "array", "items": { "type": "string" } },
        "model": { "type": "string" },
        "temperature": { "type": "number", "default": 0.3 },
        "max_tokens": { "type": "integer", "minimum": 1, "default": 500 },
        "guard": {
          "type": "object",
          "properties": {
            "enabled": { "type": "boolean", "default": true },
            "status_terms": { "type": "object", "additionalProperties": { "type": "array", "items": { "type": "string" } } },
            "fallback_message": { "$ref": "#/$defs/text" }
          }
        }
      }
    },

    "trigger": {
      "type": "object",
      "anyOf": [ { "required": ["send_template"] }, { "required": ["set_variables"] } ],
      "properties": {
        "id": { "type": "string", "description": "Defaults to rule_<index>; part of the de-duplication key." },
        "event": { "type": "string", "description": "Matches the inbound payload's event; \"*\" or absent = any." },
        "when": { "$ref": "#/$defs/condition" },
        "set_variables": { "type": "object", "description": "participant variable → value template." },
        "send_template": {
          "type": "object",
          "anyOf": [ { "required": ["template_id"] }, { "required": ["name", "language"] } ],
          "properties": {
            "template_id": { "type": "string" },
            "name": { "type": "string" },
            "language": { "type": "string", "description": "WhatsApp template language code, e.g. en_GB." },
            "variables": {
              "type": "object",
              "properties": {
                "header": { "type": "array", "items": { "type": "string" } },
                "header_media_url": { "type": "string" },
                "body": { "type": "array", "items": { "type": "string" } },
                "buttons": {
                  "type": "array",
                  "items": {
                    "type": "object",
                    "required": ["index"],
                    "properties": {
                      "index": { "type": "integer", "minimum": 0 },
                      "parameters": { "type": "array", "items": { "type": "string" } }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
```

---

## 3. Node types

### 3.0 Fields and behaviour shared by all nodes

| Field | Applies to | Meaning |
|---|---|---|
| `id` | all | A unique node ID (`^[A-Za-z0-9_.:-]{1,64}$`). |
| `type` | all | One of the 13 types below. |
| `analytics_tag` | all | Copied into `flow.node_entered`. `flow.option_selected` uses the option's tag, or else the node's. Use it to group steps in statistics, for example `"faq"`. |
| `pre_consent` | all | `true` lets the node run before the terms are accepted ([3.6](#36-consent_gate)). |
| `invalid_message` | waiting nodes | Sent when input is rejected. If absent, `fallback.message` is sent. |
| `max_retries` | waiting nodes | How many invalid inputs are re-asked before `on_max_retries` applies. The default is `fallback.max_retries`, then 3. |
| `on_max_retries` | waiting nodes | `"handoff"`, `"end"`, or a node ID. If absent, `fallback.after_max_retries` is used. |

The waiting nodes are `buttons`, `list`, `collect_text`, `collect_media`, `consent_gate` and `ai_turn`.

**Invalid input and retries.** When a waiting node rejects input:

1. The node's retry counter goes up by one. It resets to 0 whenever any node is entered.
2. `flow.input_invalid` is emitted with the reason.
3. If the counter is now **greater than** `max_retries`, the target `on_max_retries` (or else `fallback.after_max_retries`) applies:
   - `"handoff"` sends `fallback.handoff_message` and hands the conversation to a human, with reason `max_retries`.
   - `"end"` sends `fallback.end_message` and completes the run.
   - A node ID enters that node.
   - If there is no target, or it is not a known node, the engine keeps re-asking.

   With `max_retries: 3`, the first three invalid inputs are re-asked and the fourth applies the target.
4. Otherwise the engine sends a message:
   - `invalid_type_message`, if the reason is `type_not_allowed` or `too_large` and the node has one;
   - else `invalid_message`;
   - else `fallback.message`, if any.
5. Then it re-asks:
   - `buttons` and `list` send the menu again;
   - `consent_gate` sends the terms again (without calling `check_action`);
   - `collect_text` and `collect_media` send their prompt again, unless `reprompt: false`;
   - `ai_turn` sends nothing more.

**Message merging.** When a text message is followed, in the same turn, by a `buttons` or `list` message, the two are sent as **one** interactive message. The text comes first, separated by a blank line. This only happens if the combined body is at most 1024 characters. Typical cases:

- an `invalid_message` and the menu that is re-sent;
- a confirmation (`message`) and the next menu;
- a `show_result` screen and its follow-up buttons.

Only the text directly before the interactive message is merged. Media messages and texts that come *after* a menu are never merged. To turn merging off for the whole flow, set `"combine_messages": false`.

**Empty text.** A text that renders to an empty or whitespace-only string is not sent.

### 3.1 `message`

Sends a text, or a media file with an optional caption, then continues.

| Field | Required | Meaning |
|---|---|---|
| `text` | yes, unless `media` | The text, up to 4096 characters. With `media`, it is the caption, up to 1024 characters. |
| `media.type` | no | `image` (the default), `video`, `audio` or `document`. |
| `media.url` | yes, with `media` | A public URL of the file. It is a template, so it may contain `{{…}}`. |
| `media.filename` | no | The file name shown for documents. |
| `next` | yes | The next node. |

```json
{ "id": "welcome", "type": "message", "pre_consent": true,
  "text": { "en-GB": "Welcome to the {{campaign.name}}!", "fr-FR": "Bienvenue au {{campaign.name}} !" },
  "next": "consent" }
```

```json
{ "id": "rules_pdf", "type": "message",
  "media": { "type": "document", "url": "https://fernhill.example/contest/rules.pdf", "filename": "Contest-rules.pdf" },
  "text": "Contest rules", "next": "main_menu" }
```

### 3.2 `buttons`

Sends an interactive message with 1 to 3 reply buttons, then waits for a choice.

| Field | Required | Meaning |
|---|---|---|
| `text` (or `body`) | yes | The message body, up to 1024 characters. |
| `header`, `footer` | no | Up to 60 characters each. |
| `image_url` | no | An image header. It is a static URL, not a template, and it replaces a text `header`. |
| `buttons[]` | yes, 1 to 3 | The options (see the next table). |
| `next` | no | The default target for buttons without their own `next`. Every button needs a target, its own or this one. |
| `variable` | no | A conversation variable that receives the chosen option's `id`. |
| `accept_numbers` | no | `true` lets "1", "2"… select the first, second… option. |
| `on_free_text` | no | An `ai_turn` node that answers typed text that matches no option ("AI mode"). It must be an `ai_turn` (validation error `invalid_on_free_text`). |
| `invalid_message`, `max_retries`, `on_max_retries` | no | See [3.0](#30-fields-and-behaviour-shared-by-all-nodes). |

**Option fields** (buttons and list rows):

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | A unique ID within the node. It is what a tap sends back. |
| `title` | yes | Up to 20 characters for buttons, 24 for list rows. |
| `next` | yes, unless the node has `next` | The node to go to. |
| `aliases` | no | A keyword list. Typed text that equals an alias selects this option. |
| `set` | no | Assignments applied when the option is chosen, with the same syntax as [`set_variable`](#310-set_variable). |
| `set_locale` | no | Switches the run's locale. The value must be listed in `locales` ([4](#4-locales)). |
| `analytics_tag` | no | Used in `flow.option_selected`. |
| `description` | no, list rows only | Up to 72 characters. |

**How input is matched** (the same for `buttons` and `list`):

1. A **tap** is matched by option **ID**. The tapped title doesn't matter.
2. **Typed text** is matched against the options' `aliases`, after normalisation ([2.2](#22-building-blocks)).
3. With `accept_numbers: true`, a typed number of one or two digits selects that option, counting from 1 in the order the options appear. For lists, the count runs across sections.
4. Typed text that equals an option's **title** is **not** a match unless the title is also listed in `aliases`.

When an option matches, the engine:

1. stores its ID in `variable`, if set;
2. applies `set`;
3. applies `set_locale`;
4. emits `flow.option_selected`;
5. goes to the option's `next`, or else the node's `next`.

When nothing matches:

- Typed text goes to the first of `on_free_text` and `fallback.route_text_to` that is an `ai_turn` (the validator requires both to be `ai_turn` nodes). The AI answers the text straight away, its greeting is not sent, and an exit with `next: "$return"` comes back to this menu.
- Otherwise the input is invalid ([3.0](#30-fields-and-behaviour-shared-by-all-nodes)).

Global keywords are checked before the menu ([9.4](#94-global-keywords)). Typed text that equals a keyword triggers it. A tap triggers a keyword only if its ID is listed in that keyword's `payloads`; a button whose ID merely equals a keyword word (for example `menu`) follows its own `next`.

```json
{
  "id": "after_submit", "type": "buttons",
  "text": { "en-GB": "Want to send another?", "fr-FR": "Envoyer une autre photo ?" },
  "buttons": [
    { "id": "send_another", "title": { "en-GB": "Send another", "fr-FR": "Une autre" }, "aliases": { "en-GB": ["yes", "another"], "fr-FR": ["oui", "une autre"] }, "next": "ask_entry" },
    { "id": "back_menu", "title": { "en-GB": "Main menu", "fr-FR": "Menu principal" }, "next": "main_menu" }
  ],
  "accept_numbers": true
}
```

### 3.3 `list`

Sends an interactive list message (a button that opens a list of rows), then waits for a choice. Matching, `variable`, `accept_numbers`, `on_free_text`, `set`, `set_locale` and retries work exactly as for [`buttons`](#32-buttons).

| Field | Required | Meaning |
|---|---|---|
| `text` (or `body`) | yes | The message body, up to 1024 characters. |
| `header`, `footer` | no | Up to 60 characters each. |
| `button_label` | yes | The label of the button that opens the list, up to 20 characters. |
| `sections[]` | yes, 1 to 10 | Groups of rows. |
| `sections[].title` | required when there are several sections | Up to 24 characters. |
| `sections[].rows[]` | yes | The options, with `id`, `title` (up to 24 characters), `description` (up to 72), `next`, `aliases`, `set`, `set_locale` and `analytics_tag`. There are **at most 10 rows in total** across all sections. |
| `next`, `variable`, `accept_numbers`, `on_free_text`, `invalid_message`, `max_retries`, `on_max_retries` | no | As for `buttons`. |

```json
{
  "id": "language", "type": "list", "pre_consent": true,
  "text": "Choose your language / Choisissez votre langue",
  "button_label": "Language",
  "sections": [ { "rows": [
    { "id": "lang_en", "title": "English", "set_locale": "en-GB", "next": "consent" },
    { "id": "lang_fr", "title": "Français", "set_locale": "fr-FR", "next": "consent" }
  ] } ]
}
```

### 3.4 `collect_text`

Sends a prompt and waits for a typed answer, which it validates and stores.

| Field | Required | Meaning |
|---|---|---|
| `prompt` (or `text`) | yes | Up to 4096 characters. |
| `variable` | at least one of `variable` and `participant_variable` | The conversation variable that receives the answer. |
| `participant_variable` | | The participant variable that receives the answer. It is kept across runs. |
| `validation.type` | no | `text` (the default: only the length checks apply), `number`, `integer`, `email` or `regex`. |
| `validation.min_length`, `validation.max_length` | no | Lengths in characters, for every type. |
| `validation.min`, `validation.max` | no | Inclusive bounds, for `number` and `integer`. |
| `validation.pattern`, `validation.flags` | no | A JavaScript regular expression and its flags, for `regex`. The validator checks that it compiles. |
| `reprompt` | no | `false` doesn't repeat the prompt after an invalid answer. The default is `true`. |
| `next` | yes | The next node. |
| `invalid_message`, `max_retries`, `on_max_retries` | no | See [3.0](#30-fields-and-behaviour-shared-by-all-nodes). |

**Behaviour:**

- The answer is trimmed. An empty answer is rejected as `empty`; a file is rejected as `not_text`. A tap is accepted, and its title is used as the answer.
- `number` accepts a comma as the decimal separator (`"12,5"` becomes `12.5`). `number` and `integer` answers are stored as numbers. A value below `min` is rejected as `too_small`, and one above `max` as `number_too_large` (which, unlike a file's `too_large`, never uses `invalid_type_message`).
- `email` requires the form `name@domain.tld`, with a top-level domain of at least two characters.
- Any other answer is stored as the trimmed string.

```json
{ "id": "ask_member_no", "type": "collect_text",
  "prompt": "What is your club membership number?", "variable": "member_no", "participant_variable": "member_no",
  "validation": { "type": "regex", "pattern": "^FH\\d{6}$", "flags": "i" },
  "invalid_message": "Your membership number is FH followed by 6 digits, for example FH123456.", "max_retries": 2, "on_max_retries": "main_menu",
  "next": "check_member" }
```

### 3.5 `collect_media`

Sends a prompt and waits for a file, which it checks and stores. The file is then usually sent to an outside API by an [`api_call`](#37-api_call).

| Field | Required | Meaning |
|---|---|---|
| `prompt` (or `text`) | yes | Up to 4096 characters. |
| `variable` | yes | The conversation variable that receives the file reference. |
| `allowed_types` | no | Type groups and/or MIME types. If empty or absent, any file is accepted. |
| `max_size_mb` | no | The maximum size, greater than 0 and at most 100 (1 MB = 1024 × 1024 bytes). |
| `multiple` | no | `true` stores an array of all accepted files in the one inbound message. It does not wait for more messages. |
| `invalid_message` | no | Sent when the input is not a file. |
| `invalid_type_message` | no | Sent when the file has the wrong type or is too large. If absent, `invalid_message` is sent. |
| `cancel_keywords` | no | A keyword list. When the participant types one, the node goes to `on_cancel`. |
| `on_cancel` | no | The target for `cancel_keywords`. |
| `reprompt` | no | `false` doesn't repeat the prompt after invalid input. |
| `next` | yes | The next node. |
| `max_retries`, `on_max_retries` | no | See [3.0](#30-fields-and-behaviour-shared-by-all-nodes). |

**Type groups:**

| Group | MIME types |
|---|---|
| `image` | `image/jpeg`, `image/png`, `image/webp` |
| `pdf` | `application/pdf` |
| `document` | `application/pdf`, `application/msword`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document` |
| `video` | `video/mp4`, `video/3gpp` |
| `audio` | `audio/ogg`, `audio/mpeg`, `audio/aac`, `audio/mp4`, `audio/amr` |

A MIME type can also be given exactly (`"image/heic"`) or with a wildcard (`"image/*"`). Matching ignores case and MIME parameters such as `; codecs=opus`.

**Behaviour:**

- **Text or a tap:** if it equals a `cancel_keywords` entry and `on_cancel` is set, the node goes to `on_cancel`. Otherwise the input is invalid (`not_media`).
- **Files:** each file in the message is checked, in this order:
  1. type (`type_not_allowed`),
  2. size (`too_large`),
  3. whether Crafter could store it (`not_stored`; a file refused for its size at download counts as `too_large`).

  Accepted files continue; rejected files are dropped silently. If no file is accepted, the input is invalid, with the reason of the last rejected file.
- **The stored value** is `{ "media_id", "type", "mime_type", "filename", "size" }`, or an array of these with `multiple`. Pass `{{<variable>.media_id}}`, or the whole object `{{<variable>}}`, to a connector input.
- `media.received` is emitted for each accepted file, and the media retention rules start to apply ([9.3](#93-media-handling)).

> **Note.** Opt-out keywords (by default `STOP`, `UNSUBSCRIBE`, `PARAR`, `CANCELAR`, `SAIR`, `BAJA`) are handled before the flow ([9.7](#97-opt-out)), so a cancel keyword that equals one of them never reaches the node. Choose cancel words that don't collide with the opt-out list, such as "back" or "retour".

```json
{ "id": "ask_entry", "type": "collect_media",
  "prompt": "Send your photo (JPG or PNG, up to 10 MB).",
  "variable": "entry", "allowed_types": ["image"], "max_size_mb": 10,
  "invalid_message": "I need a photo for your entry.",
  "invalid_type_message": "That file isn't accepted. Send a JPG or PNG photo of up to 10 MB.",
  "cancel_keywords": { "en-GB": ["back"], "fr-FR": ["retour"] }, "on_cancel": "main_menu",
  "next": "submit_entry" }
```

### 3.6 `consent_gate`

Asks the participant to accept the terms, records the acceptance, and keeps the rest of the flow locked until then.

| Field | Required | Meaning |
|---|---|---|
| `text` | yes | The terms message, up to 1024 characters. It is sent as the body of a button message. |
| `header`, `footer` | no | Up to 60 characters each. |
| `terms_version` | recommended | The version of the terms. It is stored with the consent. Without it, the validator warns and consent is recorded without a version. |
| `terms_url`, `terms_url_label` | no | If set, a separate text `"<label> <url>"` is sent after the buttons. The label is a template; the URL is not. |
| `accept.id` | no | The accept button ID. The default is `accept_terms`. |
| `accept.title` | no | The default is `"I accept"` (English only), so set it in every language the flow supports. Up to 20 characters. |
| `accept.aliases` | no | Typed words that count as accepting, for example `["i accept", "yes"]`. |
| `decline` | no | Adds a decline button: `id` (default `decline_terms`), `title` (required), `aliases`, `message` (sent on decline) and `next`. |
| `skip_if_accepted` | no | The default is `true`: a participant who already accepted this `terms_version` passes straight through. |
| `check_action` | no | A connector action asking the outside system whether the participant already accepted: `{ connector, action, inputs, accepted_path, marketing_accepted_path }`. `accepted_path` defaults to `$.accepted`. `marketing_accepted_path` (optional) reads the marketing consent given on the outside platform. Both are read from the raw reply. |
| `record_action` | no | A connector action called once the gate is done, for example to store the consent in the outside system. With `marketing` set to `combined` or `optional`, the engine adds a `marketing` input (`true` or `false`). Its result does not change the flow. |
| `marketing` | no | How the gate handles marketing consent: `none` (the default), `combined` or `optional`. See [Marketing consent](#marketing-consent) below. |
| `marketing_notice` | see below | The marketing text, a string or a locale map. Required for `combined`, and for `optional` with `marketing_ask: "question"`. |
| `marketing_notice_version` | recommended for `optional` | The version of the marketing text, stored with the marketing consent. A `combined` gate stores `terms_version` instead. |
| `marketing_ask` | no | For `optional`: `button` (the default) adds a second accept button; `question` asks a yes/no question after acceptance. |
| `marketing_accept` | no | For `optional`: `id` (default `accept_marketing`), `title` and `aliases` of the button that says yes to marketing. The default title is `"I accept + news"` for `button` and `"Yes, please"` for `question` (English only). Up to 20 characters. |
| `marketing_decline` | no | For `marketing_ask: "question"`: `id` (default `decline_marketing`), `title` (default `"No, thanks"`) and `aliases` of the "no" button. |
| `ask_again_after_days` | no | For `optional`: offer marketing again to returning participants after this many days. The default is never. |
| `next` | yes | Where to go once the terms are accepted. |
| `invalid_message`, `max_retries`, `on_max_retries` | no | See [3.0](#30-fields-and-behaviour-shared-by-all-nodes). |

**On entry:**

1. If the participant already accepted (`terms_accepted_at` is set, and the node has no `terms_version` or it equals the participant's), and `skip_if_accepted` is not `false`, the node continues to `next` straight away. An `optional` gate may first offer marketing again ([Re-offering marketing](#re-offering-marketing)).
2. Otherwise, if there is a `check_action`, the engine calls it. If the call succeeds and the value at `accepted_path` is `true`, `"true"` or `"accepted"`, the consent is recorded (`consent.accepted` with `source: "connector"`) and the node continues to `next`. If `marketing_accepted_path` is set and its value is `true`, `"true"` or `"accepted"`, the marketing consent is recorded too. Any other value leaves the marketing consent as it is.
3. Otherwise it sends the terms as a button message and waits. The buttons are **Accept**, the marketing button for `optional` with `marketing_ask: "button"`, and **Decline** if `decline` is set.

**On input:**

| Input | Result |
|---|---|
| Accept tap (by ID) or an `accept.aliases` word | Consent is recorded: `terms_version`, the time, and `consent.accepted` with `source: "flow"`. What happens to the marketing consent depends on `marketing` (see below). Then `record_action` runs, and the flow continues at `next`. |
| Marketing accept tap or a `marketing_accept.aliases` word (only `optional` with `marketing_ask: "button"`) | Terms and marketing consent are recorded. Then `record_action` runs, and the flow continues at `next`. |
| Decline tap or a `decline.aliases` word (only with `decline`) | `consent.declined` is emitted and `decline.message` is sent. Nothing is recorded. The flow goes to `decline.next`. If there is none, the run completes and `flow.completed` is emitted with `reason: "consent_declined"`. |
| Anything else | Invalid input (`consent_required`): `invalid_message` (or `fallback.message`), and the terms are sent again. |

**Where consent is stored.** Recorded consent is written to the participant record (`terms_version`, `terms_accepted_at`, and `terms_source`, which is `flow` or `connector` depending on how it was given). It is also stored on the run itself (`flow_state.consent`), so chats without a participant record (website and API chats never have one: only a WhatsApp sender verified by the channel becomes a participant) keep the consent for the rest of the run. A new run in such a chat asks again.

#### Marketing consent

Marketing templates are only sent to participants whose `consent.marketing` is `true`. A consent gate can record that consent in one of three modes:

| `marketing` | What the participant sees | What is recorded |
|---|---|---|
| `none` (default) | The terms, as before. | The terms only. The marketing consent is left as it is. |
| `combined` | The terms with `marketing_notice` below them, in the same message, and one accept button. | Accepting records the terms **and** marketing consent (`true`). The validator rejects a `combined` gate without `marketing_notice` (`missing_marketing_notice`), because the message must say what accepting also means. |
| `optional` | The terms as usual, plus a separate, optional marketing choice: a second accept button (`marketing_ask: "button"`, the default) or a yes/no question after acceptance (`marketing_ask: "question"`). | The terms as usual. Marketing is recorded only from the participant's own choice. Saying no, or ignoring the choice, never blocks the flow. |

`optional` in detail:

- **`marketing_ask: "button"`.** `marketing_notice` (recommended) is added below the terms. The buttons are **I accept**, **I accept + news** and, with `decline`, **No thanks**, which uses all three buttons WhatsApp allows. **I accept + news** records marketing `true`. **I accept** records marketing `false`, unless the participant had already said yes: accepting the terms alone never withdraws an earlier marketing consent.
- **`marketing_ask: "question"`.** After the terms are accepted, `marketing_notice` is sent as a question with **Yes, please** and **No, thanks** (the node waits with `awaiting: "marketing"`). Yes records `true`; no records `false`. Anything else (text, a file, another tap) skips the question: nothing is recorded, the message is not answered, and the flow goes on to `next`. `record_action` runs after the question. Participants who already gave marketing consent are not asked.

For every recorded marketing choice, the participant record keeps:

| Field | Value |
|---|---|
| `consent.marketing` | `true` or `false`. |
| `consent.marketing_at` | When it was recorded. It is `null` while the choice is unknown. |
| `consent.marketing_version` | `marketing_notice_version`, or `terms_version` for a `combined` gate. |
| `consent.marketing_source` | `flow:<flow_id>:<node_id>`, or `connector:<flow_id>:<node_id>` when `check_action` returned it. The API writes `api`, and an opt-out writes `opt_out`. |
| `consent.marketing_mode` | The gate's mode: `combined` or `optional`. |
| `consent.marketing_asked_at` | The last time a gate offered marketing (the second button or the question). |

Terms consent is recorded as before. `consent.accepted` carries `marketing` (the participant's marketing consent after the step) and `marketing_mode`. In `question` mode, `consent.accepted` is emitted when the terms are accepted, before the answer, so it carries the earlier value. Each change of `consent.marketing` emits `consent.marketing_changed` with `data: { marketing, change, source, mode, version }`. `change` is `granted` or `withdrawn`. Recording the same value again emits nothing. The same event is emitted when the API changes the consent (`PATCH /participants/{id}`) and when the participant opts out ([9.7](#97-opt-out)).

**Consent from the outside platform.** A participant may already have agreed to marketing on the outside platform. With `check_action.marketing_accepted_path`, that consent is taken over when `check_action` confirms the terms. To send the choice back, map the `marketing` input in the connector action, for example a body `{ "terms_version": "{{terms_version}}", "marketing": "{{marketing}}" }` with an input `{ "name": "marketing", "type": "boolean" }`. A node that sets `record_action.inputs.marketing` itself overrides the engine's value. `{{participant.consent.marketing}}` is also available in any template.

#### Re-offering marketing

A returning participant who already accepted the terms passes the gate straight away. With `ask_again_after_days` on an `optional` gate, a participant whose marketing consent is `false` or unknown is first asked the yes/no marketing question (as in `question` mode). This happens when no offer or answer was recorded in the last `ask_again_after_days` days (`marketing_asked_at` and `marketing_at`). Participants who said yes are never asked again. A skipped re-offer records nothing, and `record_action` runs only when the participant answers. Without `ask_again_after_days`, nobody is asked again.

**Withdrawing.** Opt-out keywords and payloads also set `consent.marketing` to `false` with source `opt_out` ([9.7](#97-opt-out)). Opting back in doesn't restore it. The participant agrees again through a consent gate (an `optional` gate with `ask_again_after_days`, for example) or through the API.

**Consent enforcement.** Consent is enforced when the flow contains at least one `consent_gate` and `consent_required` is not `false`.

- **When consent counts as given:** the terms were accepted in this turn; or the run's stored consent has a `terms_version` that equals the `terms_version` of some gate; or the participant has `terms_accepted_at` and their `terms_version` equals the `terms_version` of some gate. A gate without `terms_version` accepts any version.
- **What is locked until then:** entering any node *other than* `consent_gate`, `end`, `handoff_human` or a node with `pre_consent: true` sends the participant to the **first `consent_gate` in the `nodes` array** instead, and emits `flow.consent_enforced`. This applies to every route: `start_node`, menu choices, keyword targets, AI exits and retry targets.
- **Global keywords** are ignored before consent, unless the keyword has `requires_consent: false`.

As a result:

- A welcome `message`, a language menu or a `condition` placed before the gate needs `"pre_consent": true`.
- Changing `terms_version` asks every participant to accept again.
- Consent given on WhatsApp is kept on the participant record, keyed by phone number, so later runs and conversations don't ask again for the same `terms_version`.

```json
{
  "id": "consent", "type": "consent_gate", "terms_version": "2027-05",
  "text": "To take part, please accept the contest rules: https://fernhill.example/contest/rules",
  "accept": { "title": "I accept", "aliases": ["i accept", "yes"] },
  "decline": { "title": "No thanks", "message": "You need to accept the rules to take part.", "next": "bye" },
  "check_action": { "connector": "club_api", "action": "check_consent", "inputs": { "phone": "{{participant.phone}}" } },
  "record_action": { "connector": "club_api", "action": "record_consent", "inputs": { "phone": "{{participant.phone}}", "terms_version": "2027-05" } },
  "next": "main_menu"
}
```

The same gate in each marketing mode (only the marketing fields are shown):

```json
{ "marketing": "none" }
```

```json
{
  "marketing": "combined",
  "marketing_notice": {
    "en-GB": "By accepting, you also agree to receive club news and offers on WhatsApp. Send STOP at any time to unsubscribe.",
    "fr-FR": "En acceptant, vous acceptez aussi de recevoir les actualités et offres du club sur WhatsApp. Envoyez STOP à tout moment pour vous désabonner."
  }
}
```

```json
{
  "marketing": "optional",
  "marketing_notice": {
    "en-GB": "Tap *I accept + news* to also get club news and offers on WhatsApp. You can stop them at any time.",
    "fr-FR": "Touchez *J'accepte + infos* pour recevoir aussi les actualités et offres du club sur WhatsApp. Vous pouvez arrêter à tout moment."
  },
  "marketing_notice_version": "news-2027-05",
  "marketing_accept": { "title": { "en-GB": "I accept + news", "fr-FR": "J'accepte + infos" } },
  "ask_again_after_days": 90
}
```

```json
{
  "marketing": "optional",
  "marketing_ask": "question",
  "marketing_notice": {
    "en-GB": "One more thing: would you like club news and offers on WhatsApp?",
    "fr-FR": "Une dernière chose : souhaitez-vous recevoir les actualités et offres du club sur WhatsApp ?"
  },
  "marketing_notice_version": "news-2027-05",
  "marketing_accept": { "title": { "en-GB": "Yes, please", "fr-FR": "Oui, merci" } },
  "marketing_decline": { "title": { "en-GB": "No, thanks", "fr-FR": "Non, merci" } },
  "check_action": {
    "connector": "club_api", "action": "check_consent", "inputs": { "phone": "{{participant.phone}}" },
    "accepted_path": "$.accepted", "marketing_accepted_path": "$.marketing"
  }
}
```

### 3.7 `api_call`

Calls a connector action ([8](#8-connectors)), stores what it returns, and branches on the outcome. It doesn't wait for the participant.

| Field | Required | Meaning |
|---|---|---|
| `connector` | yes | The connector's name or ID, in the same project. |
| `action` | yes | The action name. |
| `inputs` | no | Value templates ([2.2](#22-building-blocks)) rendered against the flow view, for example `{ "phone": "{{participant.phone}}", "file": "{{entry.media_id}}" }`. |
| `outputs` | no | Extra mappings `{ "variable": … }`. A value that starts with `$` is a JSONPath applied to the **raw reply**; anything else is a value template rendered against the flow view. |
| `participant_outputs` | no | `{ "participant_variable": … }`. A value that starts with `$` is a JSONPath on the raw reply; anything else is the name of an output (from `response_mapping` or `outputs`). |
| `save_as` | no | The variable that receives the result summary. The default is the node's `id`. |
| `document` | no | Records a participant document when the call succeeds: `reference` (a value template, for example `"{{document_ref}}"`) and `status` (a value template; the default is `pending`). |
| `on_success` (or `next`) | yes | The target when the call succeeds. |
| `on_error` | yes | The target for any failure that has no more specific target. |
| `on_timeout` | no | The target when the call timed out. |
| `branches` | no | `{ "<branch>": "<node>" }` for the branch names produced by the action's `error_mapping` (for example `duplicate`). The keys `error` and `timeout` are allowed too. |

**What happens:**

1. The `inputs` are rendered, and the action is executed with its timeout and retries ([8](#8-connectors)).
2. **Outputs** are collected: the action's `response_mapping` (`outputs` of the result), plus this node's `outputs`.
3. The variable `save_as` (default: the node ID) receives `{ ok, branch, status, error, …outputs }`. `error` is the error message, or `null`. Every output that isn't `undefined` is **also** stored as a top-level variable, so `response_mapping: { "document_ref": "$.id" }` makes `{{document_ref}}` available.
4. `participant_outputs` are written to participant variables. Values that are `undefined` are skipped.
5. **Documents.** If the call succeeded and `document` is set, one participant document is recorded for each media file passed in `inputs`, or one without a file if there is none. A media file counts when an input is a collected media object, or the ID of a file received in this run. Each document gets the rendered `reference` (its `external_ref`, used later to match status updates, see [9.6](#96-triggers-notification-rules)), the `status`, and the outputs as data. The recognised statuses are `validated`, `rejected`, `pending`, `failed` and `submitted`; anything else is stored as `pending`.
6. **Forwarded files.** If the call succeeded, the media files passed in `inputs` are marked as forwarded, which `media.delete_after_forward` relies on ([9.3](#93-media-handling)).
7. `api_call.succeeded` or `api_call.failed` is emitted.
8. **The transition:**
   - success → `on_success`, or else `next`;
   - failure → `branches[<branch>]` if present;
   - else, for a timeout, `on_timeout`;
   - else `on_error`.

**Branches.** A result is `success`, `error` (HTTP error, network error, auth failure, missing input), `timeout`, or a branch name from the action's `error_mapping`. A mapped branch counts as a failure, even when the HTTP status was 2xx.

**Retries of the same step.** Each call's result is cached per inbound message, node and visit. If the processing of a message is retried, for example after a crash, the outside API is not called a second time for the same step. The request also carries a stable `Idempotency-Key` header ([8](#8-connectors)).

```json
{
  "id": "submit_entry", "type": "api_call",
  "connector": "club_api", "action": "submit_document",
  "inputs": { "phone": "{{participant.phone}}", "file": "{{entry.media_id}}", "campaign": "PHOTO27", "kind": "contest_entry" },
  "outputs": { "entry_name": "{{entry.filename}}", "api_message": "$.message" },
  "document": { "reference": "{{document_ref}}", "status": "pending" },
  "on_success": "entry_ok", "on_error": "entry_error", "on_timeout": "entry_error",
  "branches": { "duplicate": "entry_duplicate", "unreadable": "entry_unreadable" }
}
```

After this node, a `condition` could test `{ "var": "submit_entry.branch", "op": "eq", "value": "duplicate" }`.

### 3.8 `show_result`

Sends a text and continues, exactly like a text-only `message`. It is meant for screens that present results of an `api_call`: lists, totals, progress.

| Field | Required | Meaning |
|---|---|---|
| `text` | yes | Up to 4096 characters. Usually uses Mustache sections ([5](#5-templates-and-the-variable-view)). |
| `next` | yes | The next node. |

```json
{ "id": "show_points", "type": "show_result",
  "text": "You have {{points}} of {{goal}} points.{{#prize}} Prize: {{prize}}{{/prize}}",
  "next": "main_menu" }
```

### 3.9 `condition`

Chooses the next node from conditions on variables ([6](#6-conditions)). It doesn't send anything.

| Field | Required | Meaning |
|---|---|---|
| `branches[]` | no | `{ "when": <condition>, "next": "<node>" }`, evaluated in order. The first true condition wins. |
| `else` | yes | The target when no branch matches. |

```json
{ "id": "check_goal", "type": "condition",
  "branches": [
    { "when": { "var": "participant.variables.points", "op": "gte", "value": { "var": "participant.variables.goal" } }, "next": "goal_reached" },
    { "when": { "var": "participant.document_counts.pending", "op": "gt", "value": 0 }, "next": "still_pending" }
  ],
  "else": "main_menu" }
```

### 3.10 `set_variable`

Sets conversation or participant variables. It doesn't send anything.

| Field | Required | Meaning |
|---|---|---|
| `set` | yes | `{ "<name>": <value or operation> }`. |
| `next` | yes | The next node. |

**Names:**

- `"name"` is a conversation variable. It lives for the current run.
- `"participant.name"`, or `"participant.variables.name"`, is a participant variable. It is stored on the participant after the turn, kept across runs, and readable as `{{participant.variables.name}}`, including later in the same turn.

**Values:**

| Value | Result |
|---|---|
| Any JSON value | Rendered as a value template ([2.2](#22-building-blocks)). `"{{points}}"` keeps the number; `"Hello {{x}}"` gives a string. A value that renders to `null` deletes a conversation variable. |
| `{ "op": "increment", "by": 1 }` | The current value (as a number, else 0) plus `by`. Without `by`, the rendered `value` is used, else 1. |
| `{ "op": "decrement", "by": 1 }` | The same, minus. |
| `{ "op": "append", "value": "{{entry}}" }` | Adds the rendered `value` to the current array, starting from `[]`. |
| `{ "op": "unset" }` | Deletes a conversation variable, or sets a participant variable to `null`. |
| `{ "op": "<anything else>", "value": … }` | Assigns the rendered `value`. |

Assignments are applied in order, and each one sees the results of the ones before it in the same `set`: `{ "a": 1, "b": "{{a}}" }` sets `b` to 1. `increment`, `decrement` and `append` read the current value of their own variable. The same syntax is used by `set` on buttons and list rows.

```json
{ "id": "count_submission", "type": "set_variable",
  "set": {
    "participant.submissions": { "op": "increment", "by": 1 },
    "entries_this_run": { "op": "append", "value": "{{entry}}" },
    "last_submitted_at": "{{now}}"
  },
  "next": "after_submit" }
```

### 3.11 `ai_turn`

A free-text step answered by an LLM, inside limits that the engine enforces. The full behaviour, the rules and the shared `ai` configuration are in [section 7](#7-ai-steps).

| Field | Required | Meaning |
|---|---|---|
| `greeting` | no | Sent when the step is entered, up to 4096 characters. It is not sent when free text was routed here from a menu. |
| `prompt` | no | Instructions for this step, added to `ai.prompt`. |
| `tools[]` | no | Connector actions the model may call: `{ connector, action, inputs, name?, description? }`. `inputs` are fixed by the engine and hidden from the model. |
| `exits[]` | recommended | `{ id, description, next }`: the only ways the model can hand control back to the flow. `next` may be `"$return"`. Without exits, the validator warns that only a global keyword can leave the step. |
| `on_media` | no | A `collect_media` node that receives files sent during the AI step. |
| `max_turns` | no | After this many AI answers in one visit, the flow moves on to `on_max_turns`, or else `next`. |
| `on_max_turns` | no | The target after `max_turns`. |
| `next` | no | Used by `"$return"` when there is no menu to return to, and by `max_turns`. |
| `context_variables` | no | Variable paths whose values are shown to the model, added to `ai.context_variables`. |
| `model`, `temperature`, `max_tokens` | no | Override the `ai` block's settings. |
| `max_tool_rounds` | no | Rounds of tool calls per turn. The default and the maximum are both 4. |
| `guard_fallback_message` | no | Used when `ai.guard.fallback_message` is not set. |
| `invalid_message`, `max_retries`, `on_max_retries` | no | For empty messages, and for files when there is no `on_media`. |

**What it sends and waits for:** the greeting, then each AI reply as plain text. Replies are **not** treated as templates. The step waits for text; a tap is read as its title.

**Transitions:**

- a declared exit chosen by the model;
- a file sent during the step, which goes to `on_media`;
- `max_turns`;
- a global keyword.

### 3.12 `handoff_human`

Hands the conversation to the human team.

| Field | Required | Meaning |
|---|---|---|
| `message` | no | Sent to the participant, up to 4096 characters. |
| `reason` | no | Stored with the handoff request. The default is `flow_handoff`. |
| `next` | no | Where the flow continues once the conversation comes back to it. The default is `start_node`. |

**What happens:**

- The run's status becomes `handed_off`.
- The conversation is put in the team's queue (status `handoff_requested`, reason as given, requested by `flow`), and `flow.handoff` is emitted.
- While the conversation is waiting in the queue (`handoff_requested`) or controlled by an operator, the participant's messages go to the human path, not the flow.
- Once the conversation is handed back, the next message sets the run active again and enters `next` (or `start_node`). That message itself is not interpreted as an answer.

```json
{ "id": "talk_to_us", "type": "handoff_human", "reason": "participant_request",
  "message": "I'm passing you to someone from the club team. We'll reply soon.", "next": "main_menu" }
```

### 3.13 `end`

Ends the run.

| Field | Required | Meaning |
|---|---|---|
| `message` | no | Sent to the participant, up to 4096 characters. |
| `on_next_message` | no | What the next message from the participant does: `restart` (the default), `ignore`, or `goto:<node>`. |

**What the next message does:**

- **`restart`** starts a new run at `start_node`. Conversation variables are reset, the locale is kept, and the version that is published now is used. The message itself only triggers the restart.
- **`ignore`** means later messages in this conversation get no reply, from global keywords included. A new conversation starts a new run.
- **`goto:<node>`** makes the run active again at that node, keeping its variables. The message itself is not interpreted as an answer.

```json
{ "id": "declined", "type": "end", "message": "Thanks. See you on the trail!", "on_next_message": "restart" }
```

---

## 4. Locales

Every text in a flow is either a plain string, used for all locales, or a locale map. The run's **locale** decides which entry is used.

**Picking a text from a locale map**, in order:

1. the exact locale (`en-GB`);
2. the first key with the same language (`en-US` when the locale is `en-GB`, `fr-CA` when it is `fr-FR`);
3. `default_locale`;
4. the first entry of the map.

Keyword lists given as locale maps combine the active locale's list and the default locale's list ([2.2](#22-building-blocks)).

**Choosing the locale** happens when a run starts, according to `locale_selection.strategy`:

| Strategy | Locale chosen |
|---|---|
| `fixed` (default) | Always `default_locale`. |
| `phone_prefix` | The **longest** prefix in `prefix_map` that the participant's phone number (E.164, for example `+44…`) starts with. With no match, `default_locale`. |
| `participant` | The locale stored on the participant from an earlier run. If there is none, as `phone_prefix`. |
| `ask` | `default_locale`, until the participant picks a button or list option that has `set_locale`. |

- A chosen locale that is not listed in `locales` falls back to `default_locale`.
- `prefix_map` keys must look like `+44` (a `+` and 1 to 4 digits), and their values must be listed in `locales`.
- **`set_locale`** on any button or list row switches the run's locale as soon as the option is chosen, whatever the strategy, as long as the locale is listed in `locales`. Use it with `ask` for a language menu (with `pre_consent: true` if it comes before the consent gate).
- The run's locale is stored on the participant after each turn. That is what `participant` reads next time.
- When a run restarts (after `end`, or after session expiry with `restart`), it keeps the previous run's locale.
- `{{locale}}` and `{{participant.locale}}` give the active locale in templates.

```json
"default_locale": "en-GB",
"locales": ["en-GB", "fr-FR"],
"locale_selection": { "strategy": "phone_prefix", "prefix_map": { "+44": "en-GB", "+33": "fr-FR" } }
```

**The validator** warns (`missing_translation`) when a locale map lacks one of the `locales`, and warns (`unknown_locale`) when it has an entry for a locale that is not listed. It reports an error when `default_locale` is not listed in `locales`.

A flow that sets neither `default_locale` nor `locales` uses `en` as its locale.

---

## 5. Templates and the variable view

All flow texts (message texts, prompts, button and row titles, headers, footers, descriptions, `fallback` and `schedule` messages, `media.url`) are **Mustache** templates, rendered with mustache.js 4.

- **No HTML escaping:** `{{x}}` and `{{{x}}}` give the same result.
- A missing value renders as an empty string.
- After rendering, three or more consecutive newlines collapse to one blank line, and the text is trimmed.
- A template that can't be parsed is a validation error (`invalid_template`). Each locale's text is its own template.

**The view**, which holds the values a template can use:

| Name | Value |
|---|---|
| `<variable>` | Every conversation variable, at the top level: `{{document_ref}}`, `{{entry.filename}}`, `{{submit_entry.status}}`. |
| `var` | All conversation variables as one object (`{{var.document_ref}}`). Use it when a variable has the same name as one of the names below, which take precedence. |
| `participant.phone` | The participant's phone number, in E.164 form (`+447700900123`). |
| `participant.profile_name` | The participant's WhatsApp profile name. |
| `participant.locale` | The active locale. |
| `participant.consent` | `{ terms_version, terms_accepted_at, terms_source, marketing, … }`. |
| `participant.document_counts` | `{ total, validated, pending, rejected }` for the participant's documents. |
| `participant.variables` | Participant variables, including changes made earlier in the same turn. |
| `campaign` | The definition's `campaign` object: `{{campaign.contacts.email}}`. |
| `locale` | The active locale. |
| `now` | The time of the turn, as an ISO 8601 string. |
| `input` | The current message: the typed text, the tapped option's title, or a file's caption. |

The same view is the context for [conditions](#6-conditions) and for value templates (connector `inputs`, `set_variable`, `api_call.outputs`).

**Mustache features you can use:**

| Syntax | Effect |
|---|---|
| `{{name}}`, `{{a.b.c}}` | A value, with dotted paths. Objects render as `[object Object]` and arrays as comma-separated values, so address their fields. |
| `{{#list}}…{{/list}}` | Repeats the block for each item of an array. Inside the block, the item's fields are available directly (`{{reference}}`), and `{{.}}` is the item itself (for arrays of strings). |
| `{{#value}}…{{/value}}` | Renders the block once if the value is truthy. An object becomes the context of the block. `false`, `null`, missing, `""`, `0` and empty arrays skip the block. |
| `{{^value}}…{{/value}}` | An inverted section: renders the block when the value is falsy or an empty array. Use it for "nothing yet" texts. |
| `{{! comment }}` | Ignored. |

Partials and lambdas are not available.

**Standalone tag lines.** A line that contains only a section tag (`{{#x}}`, `{{/x}}` or `{{^x}}`) is removed entirely, including its line break. Put the tag on the same line as text when you want to keep a line break.

**A list screen** ("my entries"), where the `list_documents` action maps `validated`, `pending` and `rejected` to arrays of `{ reference, date, reason }`:

```
📷 *Your entries* ({{documents_total}})

✅ Approved
{{#validated}}• {{reference}} — {{date}}
{{/validated}}{{^validated}}• none
{{/validated}}
⏳ Pending
{{#pending}}• {{reference}} — {{date}}
{{/pending}}{{^pending}}• none
{{/pending}}
❌ Rejected
{{#rejected}}• {{reference}} — {{reason}}
{{/rejected}}{{^rejected}}• none
{{/rejected}}
```

With one document of each kind, this renders as:

```
📷 *Your entries* (3)

✅ Approved
• DOC-1 — 2027-06-01
⏳ Pending
• DOC-2 — 2027-06-10
❌ Rejected
• DOC-3 — Photo is too blurry
```

The `{{/validated}}` lines are standalone tag lines, so no blank line appears before "⏳ Pending".

**A progress screen** (progress by trail region), where `regions` is `[{ "name": "North Ridge", "done": 2, "goal": 3 }, { "name": "Lakeside", "done": 3, "goal": 3, "complete": true }]`:

```
📊 *Your progress*

{{#regions}}• {{name}}: {{done}}/{{goal}}{{#complete}} ✅{{/complete}}
{{/regions}}
Regions completed: {{regions_completed}}
```

renders as:

```
📊 *Your progress*

• North Ridge: 2/3
• Lakeside: 3/3 ✅
Regions completed: 1
```

**An optional greeting:** `Hi{{#participant.profile_name}} {{participant.profile_name}}{{/participant.profile_name}}!` gives "Hi Alice!", or "Hi!" when the profile name is unknown.

**Length.** The validator checks the length of static texts. A text that contains `{{` only gets a `limit_may_be_exceeded` warning, because its final length depends on the data. Every message is checked again just before it is sent. A rendered message that breaks a WhatsApp limit (for example a list body over 1024 characters) is **not sent**; the outbox marks it failed. Keep repeated sections short, or use `show_result` (a text, up to 4096 characters) for long lists.

---

## 6. Conditions

Conditions are JSON, never code. They are used by `condition` nodes and by trigger rules (`triggers[].when`).

```json
{ "var": "points", "op": "gte", "value": 10 }
{ "all": [ <condition>, <condition> ] }
{ "any": [ <condition>, <condition> ] }
{ "not": <condition> }
true
false
```

- `var` is a dot path into the context: the template view ([5](#5-templates-and-the-variable-view)) in flows, the trigger view in triggers ([9.6](#96-triggers-notification-rules)). Array indexes are written `items[0].status`.
- `value` is a literal, or `{ "var": "other.path" }` to compare two values.
- `op` defaults to `eq`.
- When an object has more than one of `all`, `any`, `not` and `var`, they are tried in that order and the first one present is used.

| Operator | True when |
|---|---|
| `eq` | The values are equal, loosely: identical values; or two numbers, or numeric strings, with the same value (`"10"` eq `10`); or strings equal ignoring case. `null` or missing only equals `null` or missing. |
| `ne` | Not `eq`. A missing variable is `ne` any non-null value. |
| `gt`, `gte`, `lt`, `lte` | A numeric comparison. Numbers and numeric strings are compared as numbers; anything else is false. |
| `in` | `value` is an array and contains a value that is `eq` to the variable. |
| `nin` | `value` is an array and contains no value that is `eq` to the variable. If `value` is not an array, the result is false. |
| `exists` | The variable is not `null` or missing. Use `"value": false` to test that it is missing. |
| `empty` | The variable is missing, `null`, `""`, `[]` or `{}`. Use `"value": false` to test that it is not empty. |
| `contains` | For an array: some element is `eq` to `value`. For a string: it contains `value`, ignoring case. |
| `starts_with` | A string that starts with `value`, ignoring case. |
| `matches` | A string that matches the regular expression in `value`, ignoring case. An invalid regex is a validation error (and false at run time). |

An unknown operator is a validation error.

**Examples:**

```json
{ "var": "submit_entry.branch", "op": "in", "value": ["duplicate", "unreadable"] }
{ "all": [
    { "var": "participant.consent.marketing", "op": "eq", "value": true },
    { "var": "participant.document_counts.validated", "op": "gte", "value": 3 }
] }
{ "not": { "var": "participant.variables.member_no", "op": "exists" } }
{ "var": "input", "op": "matches", "value": "^FH\\d{6}$" }
```

---

## 7. AI steps

An `ai_turn` node lets participants ask questions in their own words. An LLM answers them, inside a box that the **engine** enforces. The prompt is not what keeps the model in bounds.

### 7.1 How an AI step works

**Entering the step:**

- The step's `greeting` is sent, if it has one, and the step waits for text.
- The step's conversation memory and turn counter are reset.
- When typed text was routed here from a menu (`on_free_text` or `fallback.route_text_to`), the greeting is dropped and that text is answered straight away.

**Each message is one AI turn:**

1. **Text** is sent to the model. A tap is read as its title.
2. **A file** never goes to the model. If `on_media` is set, the file is delivered directly to that `collect_media` node, without its prompt, and the normal document path (`collect_media`, then `api_call`) takes over. Without `on_media`, the file is invalid input (`media_not_expected`).
3. **An empty message** is invalid input (`empty`).

**What the model receives:**

- A **system prompt** built from:
  - `ai.prompt`;
  - the node's `prompt`;
  - the `campaign` object (as JSON);
  - the FAQ (`ai.context.faq`, or `ai.faq`);
  - "known values": the variables listed in `ai.context_variables` and the node's `context_variables`, looked up in the template view, for example `"participant.profile_name"`;
  - fixed rules: answer in the participant's language, briefly, as a WhatsApp message; never state document statuses, validation results, points, amounts or prizes unless a tool returned them in this turn; it cannot accept terms, submit documents or change anything; use `return_to_flow` with one of the listed exits; never ask for the phone number.
- The **conversation so far** in this step: up to the last 12 entries (6 exchanges), each cut to 1000 characters, followed by the participant's message.
- The **tools** listed on the node, plus `return_to_flow` if the node has exits.

**Tools and replies:**

- The model may call tools for up to `max_tool_rounds` rounds (the default and the maximum are both 4).
- Each tool result returned to the model is the action's mapped outputs, or the raw reply if the action has no mapping, cut to 4000 characters. A failed call returns `{ "error": "…" }`.
- In the last round, further tool calls are not run, but an exit is still honoured.
- The reply is sent as plain text. It is never rendered as a template.

**Leaving the step:**

- When the model calls `return_to_flow` with a declared exit, the engine enters that exit's `next`. Any optional `message` the model passed is sent first, if the model gave no other text.
- `next: "$return"` goes back to the menu that routed the free text here, or else to the node's `next`, or else `start_node`.
- After `max_turns` answers in one visit, the engine moves to `on_max_turns`, or else `next`, if either is set. The answer is still sent first.

### 7.2 Rules the engine enforces

| Rule | How |
|---|---|
| **Only the node's tools** | Only the connector actions listed in the node's `tools` are offered. A call to any other tool name is refused without running, and the model is told "This tool is not available here." Each action must have `ai_tool.enabled: true` on the connector; the validator rejects any other (`action_not_allowed_for_ai`). |
| **No file-sending tools** | An action that sends a file (it has `file.input`, or an input of type `media`) can never be a tool. The validator rejects it, and it is skipped at run time. Documents can only be submitted through `collect_media` and `api_call`. |
| **Fixed identity inputs** | Inputs given in a tool's `inputs` (for example `"phone": "{{participant.phone}}"`) are filled by the engine from the flow view and **removed from the tool schema** the model sees. Values the model passes for them are overwritten. Arguments that are not declared inputs of the action are dropped. So the model cannot look up another participant. |
| **Exits only** | The model leaves the step only through `return_to_flow` with one of the node's exit IDs. An undeclared exit returns an error to the model and is ignored by the engine. |
| **Consent still applies** | An exit's target goes through consent enforcement like any other node ([3.6](#36-consent_gate)). An AI step cannot run, or be skipped, before the terms are accepted. |
| **Grounding guard** | See [7.3](#73-grounding-guard). |
| **Files never reach the model** | See `on_media` above. |

### 7.3 Grounding guard

Unless `ai.guard.enabled` is `false`, every non-empty reply is checked, including a message the model sends with an exit.

**Numbers.** Every number in the reply must appear in at least one of:

- the results of tools that succeeded **in this turn**;
- the context text: the `campaign` JSON, the FAQ, the context variables, `ai.prompt`, the node's `prompt`, and the earlier replies of this AI step that are in its conversation memory (they already passed the guard);
- the participant's message.

`3,5` and `3.5` count as the same number. List numbering at the start of a line (`1. `, `2) `) is ignored.

**Status words.** The guard has a table of words per document status:

| Status | Default words |
|---|---|
| `validated` | validada, validado, validadas, validados, aprovada, aprovado, aprovadas, aprovados, aceite, aceites, aceptada, aceptado, aceptadas, aceptados, validated, approved, accepted, validée, validé, validées, validés, approuvée, approuvé, acceptée, accepté |
| `rejected` | rejeitada, rejeitado, rejeitadas, rejeitados, recusada, recusado, rechazada, rechazado, rechazadas, rechazados, rejected, refused, declined, refusée, refusé, refusées, refusés, rejetée, rejeté |
| `pending` | pendente, pendentes, pendiente, pendientes, em análise, en revisión, pending, under review, en attente, en cours de validation |

Words are matched as whole words, ignoring accents and case. A reply that uses a status word passes only if a tool result in this turn contains that status (its key, such as `validated`, or one of its words), or if the word appears in the context text. For example, the FAQ sentence "3 approved check-ins" may be repeated.

`ai.guard.status_terms` replaces this table entirely: `{ "validated": [ … ], "rejected": [ … ], … }`.

**When a reply violates the guard:**

1. The model is asked once more, with a correction ("Your previous answer stated …, which no tool returned"). Tools can be called again in that attempt.
2. If the new reply passes, it is sent. The `ai_turn` event gets `guard: { violation, action: "regenerated" }`.
3. If it fails again, or is empty, it is replaced by `ai.guard.fallback_message`, or else the node's `guard_fallback_message`, or else a built-in message in English, French, Portuguese or Spanish ("I can't confirm that here. You can check the status from the menu."), picked by the run's locale (English when none matches). The event gets `guard: { violation, action: "replaced" }`.

Because earlier replies of the step count as context, the model may repeat a number or status that it stated in an earlier turn of the same step, for example points a tool returned two messages ago. The step's memory holds the last 12 entries and is cleared when the step is entered again or left through an exit; after that, the value needs a tool result again. Facts the model may always state belong in the FAQ, `campaign` or `context_variables`.

### 7.4 Configuration

The **`ai` block** (top level) is shared by all AI steps:

| Field | Default | Meaning |
|---|---|---|
| `prompt` | | Text or locale map. The base instructions, for example the assistant's role and tone. |
| `context.faq` (or `faq`) | | Text or locale map. Facts the model may use and repeat; the grounding guard trusts them. |
| `context_variables` | `[]` | Paths in the template view whose values are given to the model, for example `["participant.profile_name", "participant.variables.points"]`. |
| `model` | the flow agent's model | The model name. The flow agent's LLM API key and provider are used. |
| `temperature` | `0.3` | |
| `max_tokens` | `500` | The maximum length of each completion. |
| `guard.enabled` | `true` | `false` turns the grounding guard off. |
| `guard.status_terms` | the table in [7.3](#73-grounding-guard) | Replaces the status-word table. |
| `guard.fallback_message` | built-in | The text used when a reply is replaced. |

Node-level `prompt`, `context_variables`, `model`, `temperature`, `max_tokens`, `max_tool_rounds` and `guard_fallback_message` are described in [3.11](#311-ai_turn).

**Tool entries** (`ai_turn.tools[]`):

| Field | Meaning |
|---|---|
| `connector`, `action` | The connector action. It must have `ai_tool.enabled` and must not send files. |
| `inputs` | Fixed inputs (value templates). They are hidden from the model. |
| `name` | The tool name the model sees. The default is the action name; characters outside `[a-zA-Z0-9_-]` become `_`, and it is cut to 64 characters. |
| `description` | Overrides the tool description. The default is `ai_tool.description`, then the action's `description`, then `"<connector>: <action>"`. |

The tool's parameters come from the action's declared `inputs`, without `media` inputs and without the fixed inputs.

**Exits** (`ai_turn.exits[]`): `id` is shown to the model as an allowed value of `return_to_flow.exit`, and `description` explains when to use it. `next` is a node, or `"$return"`.

### 7.5 Usage and billing

- The usage of every LLM call in a turn (tool rounds and a guard regeneration included) is added up: `prompt_tokens`, `completion_tokens`, `total_tokens` and `cost`, as reported by Crafter's provider integration.
- Each turn emits one **`ai_turn` event** with this usage, the model, the tools used (`[{ tool, ok }]`), the exit, and the guard outcome.
- The run's `flow_state.ai` accumulates `turns`, `prompt_tokens`, `completion_tokens` and `cost`.
- API and website chat responses return the turn's usage as `token_usage`.
- `GET .../stats/ai` (scope `stats:read`) aggregates `ai_turn` events per month and flow: turns, tokens, cost, the number of guarded replies, and the number of conversations.
- Simulations with `agent_id` call the model, so the provider charges for them, but they record no events.

---

<a id="connectors"></a>

## 8. Connectors

A **connector** is a reusable description of an outside API in a project: its base URL, authentication and named **actions**. Flows call actions from `api_call` nodes and from `consent_gate.check_action` and `record_action`. Actions that allow it can be AI tools. A flow refers to a connector by its `name` or its ID.

### 8.1 Connector API

Connectors are managed under `/api/v1/external/organizations/{orgId}/projects/{projectId}`, with the scopes `connectors:read` and `connectors:write`.

| Method and path | Purpose |
|---|---|
| `POST /connectors` | Create. If `inbound.enabled` is true, the response includes `inbound_secret`, once. |
| `GET /connectors`, `GET /connectors/{id}` | Read. Secrets are always masked. |
| `PATCH /connectors/{id}`, `DELETE /connectors/{id}` | Update, delete. |
| `PUT /connectors/{id}/actions/{actionName}`, `DELETE …` | Add, replace or remove one action. |
| `POST /connectors/{id}/actions/{actionName}/test` | Run an action. The body is `{ inputs, send?, sample_file?, refresh_token? }`. `send: false` only builds the request (a preview). `sample_file: { content_base64, mime_type, filename }` supplies the file for file-sending actions. `refresh_token: true` forces a new machine token. |
| `GET /connectors/{id}/health` | Health status. |
| `POST /connectors/{id}/inbound/rotate-secret` | A new inbound trigger secret. |

Secrets (`key_value`, `token`, `password`, `client_secret`, `private_key`, `secret` and the inbound secret) are encrypted when stored and never returned.

**The connector API rejects:**

- `api_key` auth without `key_name`;
- `oauth2_client_credentials` without `token_url` and `client_id`;
- `jwt` with `jwt_exchange` and no `token_url`;
- `body_type: "raw"` without `file.input`;
- `file.input` with a `body_type` other than `multipart` or `raw`;
- invalid JSONPaths in `response_mapping` or `inbound.mapping`;
- `ai_tool.enabled` on an action that sends a file;
- duplicate action names;
- `tls.allow_insecure` without `tls.reason`.

### 8.2 Connector fields

| Field | Default | Meaning |
|---|---|---|
| `name` | required | Unique in the project. Flows use it to refer to the connector. |
| `description` | | |
| `base_url` | required | The base URL. It must be `https`, and its host must resolve to public addresses, unless the server is configured to allow insecure or private endpoints. |
| `default_headers` | `{}` | Headers for every action. Values are value templates over the action's inputs. |
| `timeout_ms` | `10000` | The timeout of each attempt (100 to 120000), unless the action overrides it. |
| `retry.max_attempts` | `2` | The total number of attempts (1 to 10), unless the action overrides it. |
| `retry.backoff_ms` | `500` | The base delay between attempts (0 to 60000). |
| `tls.allow_insecure`, `tls.reason` | `false` | Skip TLS certificate checks. This needs a written reason. |
| `auth` | `{ "type": "none" }` | See [8.6](#86-authentication). |
| `actions[]` | `[]` | See [8.3](#83-actions). |
| `inbound` | | The trigger endpoint, for an outside system calling Crafter ([9.6](#96-triggers-notification-rules)). |

### 8.3 Actions

| Field | Default | Meaning |
|---|---|---|
| `name` | required | `^[a-zA-Z0-9_.-]{1,64}$`. Unique in the connector. |
| `description` | | Also used as the AI tool description if `ai_tool.description` is empty. |
| `method` | `GET` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. |
| `path` | required | Relative to `base_url`. `{name}` placeholders are filled with URL-encoded input values; a missing value is an error. |
| `query` | `{}` | Query parameters, as value templates. Empty and null values are left out; objects are sent as JSON. |
| `headers` | `{}` | Action headers, as value templates. |
| `body` | `null` | A value template for the body. For `multipart`, these are the non-file fields. |
| `body_type` | `json` | `none`, `json`, `form`, `multipart` or `raw`. |
| `file.input` | | The name of the input that holds the file (a media ID, or a collected media object). |
| `file.field_name` | `file` | The multipart field name of the file. |
| `file.filename` | the stored file name | A value template for the upload's file name. `{{file.filename}}` and `{{file.mime_type}}` are available. |
| `inputs[]` | `[]` | `{ name, type, required, description }`. `type` is `string`, `number`, `boolean`, `object` or `media`. Required inputs that are missing, `null` or `""` make the call fail with `error` before any request is sent. |
| `response_mapping` | `{}` | `{ "output": "$.json.path" }`, applied to a successful reply ([8.5](#85-jsonpath-subset)). A value that doesn't start with `$` is taken literally. |
| `success_statuses` | 2xx | The HTTP statuses that count as success, for example `[200, 404]`. |
| `error_mapping` | `[]` | Rules that turn replies into named branches ([8.4](#84-replies-branches-and-retries)). |
| `timeout_ms` | the connector's | The timeout of each attempt. |
| `retry.max_attempts`, `retry.backoff_ms` | the connector's | |
| `retry.retry_on` | `[429, 502, 503, 504, "timeout", "network"]` | What is retried: HTTP statuses, `"timeout"`, `"network"`. This can only be set per action. |
| `ai_tool.enabled` | `false` | Whether `ai_turn` nodes may list the action as a tool. It is never possible for actions that send a file. |
| `ai_tool.description` | | The tool description given to the model. |

**Building the request:**

- **Flow values reach an action only through the calling node's `inputs`.** Templates in `path`, `query`, `headers`, `default_headers`, `body` and `file.filename` see only the action's inputs: `{{phone}}`, or `{{inputs.phone}}`. They do not see flow variables directly. A `"{{name}}"` value that is a whole placeholder keeps its type (a number stays a number, an object stays an object).
- **Headers**, in order: `Accept: application/json`, `default_headers`, the action's `headers`, then (for flow calls) a stable **`Idempotency-Key`** derived from the conversation, the inbound message, the node and the visit, then the auth header.
- **Body**, by `body_type`:

  | `body_type` | Body sent |
  |---|---|
  | `none` | No body. `GET` and `DELETE` never send a body either. |
  | `json` | The rendered `body`. If there is no `body`: all inputs except the file input. |
  | `form` | URL-encoded, from the rendered `body`, or else all inputs except the file input. Object values are JSON-encoded. |
  | `multipart` | The rendered `body` fields, plus the file part. Inputs are **not** added automatically, so list every field in `body`. |
  | `raw` | The file's bytes as the whole body, with the file's `Content-Type`. |

- **Files:** for `multipart` and `raw` actions with `file.input`, Crafter loads the stored file the input refers to (only files of the same organization) and uploads it. In a flow, pass `"{{entry.media_id}}"` or `"{{entry}}"`.

### 8.4 Replies, branches and retries

**Reading the reply:**

- The reply is parsed as JSON when its `Content-Type` contains `json`, or when the body starts with `{` or `[`. Otherwise it is text.
- Replies above 5 MB are refused. Redirects are not followed.

**The outcome** of a call:

1. **`error_mapping`** is checked against every reply that has an HTTP status, **including** statuses in `success_statuses`. The first rule that matches decides a **named branch** (a failure). A rule's `when` can combine:

   | Condition | Matches when |
   |---|---|
   | `status` | The status equals the number, or is in the list. |
   | `status_range: [lo, hi]` | The status is in the range, inclusive. |
   | `path` with `equals` | The value at the JSONPath equals the given value (strict equality). |
   | `path` with `in` | The value at the JSONPath is in the given list. |
   | `path` with `exists` | The value at the JSONPath exists (`true`) or does not (`false`). |

   All conditions given in a rule must hold; a rule whose `when` is empty matches every reply. A rule may carry its own `response_mapping`, which is applied to the error reply, so that a branch can still read fields such as a reason:

   ```json
   "error_mapping": [
     { "when": { "status": [409] }, "branch": "duplicate" },
     { "when": { "status": [422], "path": "$.code", "equals": "UNREADABLE" }, "branch": "unreadable",
       "response_mapping": { "reject_reason": "$.message" } }
   ]
   ```

2. **Success:** the status is in `success_statuses` (or 2xx) and no rule matched. `response_mapping` is applied; if mapping fails, the result is `error`.
3. **`timeout`:** the last attempt timed out.
4. **`error`:** any other failure. That is an HTTP status outside the success statuses, a network error, an authentication failure, a missing required input, a missing path parameter or file, or an unsafe URL.

In an `api_call`, the branch selects the next node ([3.7](#37-api_call)).

**Timeouts and retries:**

- Each attempt has `timeout_ms` (the action's, else the connector's, else 10 s).
- Up to `max_attempts` attempts are made (the action's, else the connector's, else 1; new connectors default to 2).
- A failed attempt is retried only if its outcome is in `retry_on`.
- The delay before a retry is the reply's `Retry-After` header (in seconds, at most 30 s), or else `backoff_ms × 2^(attempt−1)` plus a random jitter of up to `backoff_ms`.
- A `401` reply on a connector with `oauth2_client_credentials` or `jwt` auth discards the cached token, fetches a new one, and retries once at once. That retry doesn't count as an attempt.
- Retries happen inside the flow step, while the participant waits. Keep `timeout_ms × max_attempts` short.
- Because `POST` calls can be retried, the outside API should honour the `Idempotency-Key` header. It is the same for all attempts, and for a retried processing of the same message.

**Health.** Each call updates the connector's health:

- `healthy` after a success;
- `degraded` after a failure;
- `failing` after 3 consecutive failures.

Replies matched by `error_mapping`, and 4xx statuses other than 429, count as "the API is up". Transitions to or from `failing` emit `connector.health_changed`.

### 8.5 JSONPath subset

`response_mapping`, `api_call.outputs`, `participant_outputs`, `error_mapping` paths, `check_action.accepted_path` and `inbound.mapping` use this subset of JSONPath:

| Syntax | Meaning |
|---|---|
| `$` | The whole reply. |
| `$.a.b` | Member access. Names may contain letters, digits, `_`, `$` and `-`. |
| `$['a b']`, `$["a b"]` | Member access for any name. |
| `$.items[0]`, `$.items[-1]` | An array index; a negative index counts from the end. |
| `$.items[*].id`, `$.obj.*` | A wildcard over array items or object values. The result is an **array**. |
| `$..id` | Recursive descent: every `id` at any depth. The result is an **array**. `$..*` gives every value. |
| `$.items.length` | The length of an array. |

- A path without a wildcard or recursive descent returns one value, or `undefined` when nothing matches. A path with one returns an array, possibly empty.
- Filters (`[?(…)]`), slices (`[0:2]`) and unions (`[0,1]`) are **not** supported; they are validation errors.
- In mappings, only strings that start with `$` are paths. Other values are literals in `response_mapping`, and value templates in `api_call.outputs`.

### 8.6 Authentication

| `auth.type` | Fields | What is sent |
|---|---|---|
| `none` | | Nothing. |
| `api_key` | `key_name` (required), `key_value`, `key_location` (`header`, the default, or `query`) | The header `key_name: key_value`, or the query parameter `?key_name=key_value`. |
| `bearer` | `token`, `header_name` (default `Authorization`), `header_scheme` (default `Bearer`) | `Authorization: Bearer <token>`. |
| `basic` | `username`, `password` | `Authorization: Basic base64(username:password)`. |
| `oauth2_client_credentials` | `token_url`, `client_id` (both required), `client_secret`, `scope`, `audience`, `client_auth` (`body`, the default, or `basic`), `extra_params`, `header_name`, `header_scheme` | Crafter POSTs `grant_type=client_credentials` (plus `scope`, `audience` and `extra_params`, form-encoded) to `token_url`. The client authenticates with HTTP Basic (`client_auth: "basic"`, URL-encoded id and secret) or with `client_id` and `client_secret` in the body. The reply's `access_token` is sent as `Authorization: Bearer <token>`. |
| `jwt` | `jwt_algorithm` (`HS256` (the default), `HS384`, `HS512`, `RS256`, `RS384`, `RS512` or `ES256`), `secret` (for HS*), `private_key` (PEM, for RS* and ES*), `key_id`, `issuer`, `subject`, `jwt_audience`, `ttl_seconds` (default 300), `claims`, `jwt_exchange`, `token_url`, plus `scope`, `audience` and client credentials for the exchange | Crafter signs a JWT with `iss`, `sub`, `aud`, `iat`, `exp`, a random `jti` and your `claims`. Without `jwt_exchange`, the JWT itself is the bearer token. With `jwt_exchange: true`, it is exchanged at `token_url` (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>`) for an access token. |

**Machine tokens** (`oauth2_client_credentials`, and `jwt`):

- The access token is opaque to Crafter, which never decodes it. A JWT issued by your authorisation server works like any other token.
- Tokens are cached in memory and in the database (encrypted), so they are shared by all Crafter instances and survive restarts.
- A token is refreshed 60 s before it expires (`expires_in`, default 3600 s), and at once after a `401`.
- Concurrent requests share one token fetch.
- A token endpoint that refuses the credentials makes the call fail with an `auth` error (branch `error`).
- The token type returned by the server (`Bearer`) is used unless `header_scheme` is set.

---

## 9. Campaign behaviour

### 9.1 Schedule

```json
"schedule": {
  "active_from": "2027-05-01T00:00:00+01:00",
  "active_to": "2027-09-01T00:00:00+01:00",
  "closed_message": { "en-GB": "The photo contest is closed.", "fr-FR": "Le concours photo est terminé." },
  "before_start_message": { "en-GB": "The photo contest opens on 1 May.", "fr-FR": "Le concours photo ouvre le 1er mai." }
}
```

| Field | Meaning |
|---|---|
| `active_from`, `active_to` | Optional dates, parsed as JavaScript dates. Include a time zone offset. The campaign is open from `active_from` to `active_to`, both inclusive. |
| `closed_message` | Required when `schedule` is present. It is sent after `active_to`, and before `active_from` if there is no `before_start_message`. |
| `before_start_message` | Sent before `active_from`. |

Outside the dates, the engine does nothing except send the closed message:

- no consent, no keywords, no connector calls;
- the run's state is not advanced;
- the message is sent **at most once every 10 minutes** per conversation, and later messages within those 10 minutes get no reply;
- `flow.campaign_closed` is emitted for every message.

**The validator** checks that the dates parse, that `active_from` is before `active_to`, and that `closed_message` is present and within limits.

### 9.2 Sessions and expiry

```json
"session": {
  "expiry_minutes": 720,
  "on_expiry": "resume",
  "resume_message": { "en-GB": "Welcome back! 👋", "fr-FR": "Bon retour ! 👋" },
  "restart_message": "Let's start again.",
  "expired_message": "Your session has timed out. Send us a message to carry on.",
  "resume_across_conversations": true
}
```

| Field | Default | Meaning |
|---|---|---|
| `expiry_minutes` | none (never expires) | The inactivity time, counted from the participant's last message. At least 1. |
| `on_expiry` | `resume` | `resume` continues at the step the participant was on. `restart` starts a new run at `start_node`. |
| `resume_message` | | Sent when an expired run resumes. |
| `restart_message` | | Sent when an expired run restarts. |
| `expired_message` | | Sent proactively when the session expires (see below). |
| `resume_across_conversations` | `true` | With `on_expiry: "resume"`: a new conversation picks up the participant's unfinished run. |

**At the next message.** If more than `expiry_minutes` passed since the participant's last message, or the run is marked expired:

- with **`resume`**, `resume_message` is sent and the message is then handled normally by the current step;
- with **`restart`**, `restart_message` is sent and a new run starts at `start_node`, with fresh variables and the same locale. That message only triggers the restart.

**In the background.** At the time of the last message plus `expiry_minutes`, a job marks the run `expired` if it is still active and no newer message has arrived. It emits `flow.expired`, and sends `expired_message` if one is set.

- `expired_message` is rendered with the conversation variables only; `participant.*` and `campaign.*` are not available in it.
- WhatsApp only allows free-form messages within 24 hours of the participant's last message. An `expired_message` sent 24 hours or more after it (`expiry_minutes` ≥ 1440) is refused by WhatsApp and marked failed. The validator warns about this combination (`expired_message_outside_window`).

**Across conversations.** When the participant's messages open a new conversation in Crafter (for WhatsApp, after 24 hours), the new conversation has no run yet. With `on_expiry: "resume"` and `resume_across_conversations` not `false`, Crafter takes the participant's most recent `active` or `expired` run of the same flow from an earlier conversation. It continues that run, **with that run's own version**, and treats it as expired, so `resume_message` is sent. Otherwise the new conversation starts a new run.

### 9.3 Media handling

```json
"media": { "delete_after_forward": true, "delete_after_forward_delay_minutes": 0, "retention_days": 30 }
```

| Field | Default | Meaning |
|---|---|---|
| `retention_days` | | When `collect_media` accepts a file, the file is scheduled for deletion this many days later (unless a deletion date was already set). At least 1. |
| `delete_after_forward` | `false` | When an `api_call` that carried the file **succeeds**, the file is marked as forwarded and scheduled for deletion. |
| `delete_after_forward_delay_minutes` | `0` | The delay before that deletion. With 0, Crafter deletes the file right away. |

- Files are deleted by a background sweep, every 5 minutes by default, which emits `media.deleted`. The sweep also retries any deletion that failed.
- If the `api_call` failed, the file is not marked as forwarded, and `retention_days` (if set) still applies.
- Files received in AI steps go to `on_media`, never to the model ([7](#7-ai-steps)).

### 9.4 Global keywords

```json
"global_keywords": [
  { "id": "menu", "keywords": { "en-GB": ["menu", "start"], "fr-FR": ["menu", "accueil"] }, "goto": "main_menu" },
  { "id": "help", "keywords": ["help", "aide"], "payloads": ["HELP"], "goto": "talk_to_us", "requires_consent": false }
]
```

| Field | Required | Meaning |
|---|---|---|
| `keywords` | `keywords` or `payloads` | A keyword list ([2.2](#22-building-blocks)), matched against **typed text** only. It must equal the **whole** message after normalisation. |
| `payloads` | | Tap IDs (a button, a list row or a template quick-reply payload) that trigger the keyword, matched exactly. |
| `goto` | yes | The target node. |
| `requires_consent` | no | The default `true` ignores the keyword until the terms are accepted. With `false`, the keyword works before consent, but its target is still subject to consent enforcement. |
| `id` | no | Informational. |

- Keywords are checked **before** the current step sees the message, at any step, `collect_text`, `collect_media` and AI steps included. The first matching keyword wins.
- A tap only triggers a keyword when its ID is listed in `payloads`. A button or row whose ID equals a keyword word follows its own `next`. To let a template's "menu" quick-reply button jump to the menu, list its payload: `"payloads": ["menu"]`.
- Keywords do not apply to the message that starts or restarts a run, or to a completed run.
- A match emits `flow.keyword`.
- Keyword targets count as entry points for the validator's reachability check.

### 9.5 Fallback

| Field | Default | Used for |
|---|---|---|
| `message` | | The invalid-input message of every step that has no `invalid_message`. Also sent at the step limit if there is no `error_message`. |
| `max_retries` | `3` | The default `max_retries` of waiting steps. |
| `after_max_retries` | | The default `on_max_retries`: `"handoff"`, `"end"` or a node ID. |
| `handoff_message` | | Sent when the retry target is `"handoff"`. |
| `end_message` | | Sent when the retry target is `"end"`. |
| `error_message` | | Sent when a turn hits the 50-step limit. |
| `route_text_to` | | An `ai_turn` node that answers typed text at any `buttons` or `list` step without its own `on_free_text` ("AI mode"). |

With `route_text_to`, typed text at a menu never counts as invalid input. Only taps that match no option do.

```json
"fallback": {
  "message": { "en-GB": "Sorry, I didn't get that. Pick an option or type *menu*.", "fr-FR": "Je n'ai pas compris. Choisissez une option ou écrivez *menu*." },
  "max_retries": 3,
  "after_max_retries": "main_menu",
  "route_text_to": "ai_help"
}
```

### 9.6 Triggers (notification rules)

An outside system can tell Crafter that something changed for a participant: a document was validated or rejected, points changed, and so on. Crafter updates the participant and can notify them with an approved WhatsApp template. The connector's `inbound` block controls the endpoint and how the payload is read. The flow's `triggers` decide which notifications go out.

**The endpoint:**

```
POST /api/v1/external/connectors/{connectorId}/trigger
```

Authenticate in one of two ways:

- **Signed request:** `X-Crafter-Timestamp: <unix seconds>` and `X-Crafter-Signature: v1=<hex>`, where the hex value is HMAC-SHA256 over `"<timestamp>.<raw body>"` with the connector's inbound secret. The timestamp must be within 5 minutes.
- **API key:** an API key of the connector's organization (`X-API-Key`, or `Authorization: Bearer …`) with scope `connectors:write`. This works only when `inbound.allow_api_key` is `true` (the default).

The endpoint answers `202` once the request is queued. Requests are de-duplicated by the payload's idempotency key, or else by a hash of the body.

**Reading the payload** (`connector.inbound.mapping`, JSONPaths):

| Mapping | Default path | Meaning |
|---|---|---|
| `event` | `$.event` | The event name. The default value is `updated`. |
| `phone` | `$.participant.phone` | Required (falls back to `body.phone`). |
| `agent_id` | `$.agent_id` | Optional. Limits the update to one flow agent's participant. |
| `idempotency_key` | `$.idempotency_key` | |
| `document_ref` | `$.document.reference` | Matches the `external_ref` that an `api_call` recorded with `document.reference`. |
| `document_status` | `$.document.status` | Normalised: `validated`, `valid`, `approved`, `accepted` → `validated`; `rejected`, `invalid`, `refused`, `declined` → `rejected`; `pending`, `in_review`, `processing` → `pending`; `failed` → `failed`; anything else → `pending`. |
| `document_reason` | `$.document.reason` | |
| `variables` | | `{ "participant_variable": "$.path" }`. Without it, a `variables` object in the body is merged as is. |

**What happens**, for each matching participant (the one of `agent_id`, or every participant with that phone number in the connector's project):

1. `connector.trigger_received` is emitted.
2. The mapped variables are merged into the participant's variables.
3. If a document with that reference exists and a status was sent, its status and reason are updated, the participant's `document_counts` are refreshed, and `document.status_changed` is emitted.
4. The `triggers` of the flow version that is **published now** for that agent are evaluated.

**Rules** (`triggers[]`) are evaluated in order, and **every** matching rule fires:

| Field | Meaning |
|---|---|
| `id` | The rule's ID. The default is `rule_<index>`. It is part of the de-duplication key, so each rule notifies at most once per trigger and participant. |
| `event` | Matches the payload's `event` (the outside system's name, for example `document_status_changed`). `"*"` or absent matches any event. |
| `when` | A condition ([6](#6-conditions)) on the trigger view. |
| `set_variables` | `{ "participant_variable": <value template> }`, written to the participant. |
| `send_template` | `{ "template_id": … }` or `{ "name": …, "language": … }`: one of the agent's WhatsApp templates. `language` is the template's language code (`en_GB`, `fr`), not the flow locale. |
| `send_template.variables` | `body`: an array of value templates, one per `{{1}}`, `{{2}}`… of the template body. `header`: an array for a text header with placeholders, or `[url]` for a media header (or `header_media_url`). `buttons`: `[{ "index": 0, "parameters": ["…"] }]` for URL buttons with a placeholder, quick-reply payloads or copy-code values. |

`set_variables` runs before `send_template` in the same rule, but the template uses the view as it was before that rule's `set_variables`.

**The trigger view**, used by `when` and by the templates:

| Name | Value |
|---|---|
| `event` | The payload's event name. |
| `document` | `{ reference, status, reason }`, with the status normalised. |
| `participant` | The participant: `id`, `phone`, `profile_name`, `locale`, `consent`, `opt_out`, `variables`, `document_counts`, and more. |
| `variables` | The participant's variables, after this trigger's variables were merged. |
| `payload` | The parsed payload: `event`, `phone`, `agent_id`, `idempotency_key`, `variables`, `document`. |
| `now` | The current time, as an ISO string. |
| `phone`, `name`, `locale`, `consent` | Shortcuts (templates only). |

**Sending rules** (the outbound engine):

- The template must be `APPROVED`.
- Opted-out participants are skipped.
- `MARKETING` templates need the participant's marketing consent.
- Missing body values skip the message (`missing_variables`).
- Quiet hours and throughput limits apply.
- Skipped messages emit `outbound.skipped`.

To notify each participant in their language, use one rule per language with a `when` on `participant.locale`:

```json
"triggers": [
  { "id": "approved_en", "event": "document_status_changed",
    "when": { "all": [ { "var": "document.status", "op": "eq", "value": "validated" }, { "var": "participant.locale", "op": "ne", "value": "fr-FR" } ] },
    "send_template": { "name": "entry_approved", "language": "en_GB", "variables": { "body": ["{{document.reference}}", "{{variables.points}}"] } } },
  { "id": "approved_fr", "event": "document_status_changed",
    "when": { "all": [ { "var": "document.status", "op": "eq", "value": "validated" }, { "var": "participant.locale", "op": "eq", "value": "fr-FR" } ] },
    "send_template": { "name": "entry_approved", "language": "fr", "variables": { "body": ["{{document.reference}}", "{{variables.points}}"] } },
    "set_variables": { "last_validated_at": "{{now}}" } }
]
```

**An example payload** for the `club_api` connector in [11.1](#111-the-club_api-connector), whose mapping reads the phone from `$.member.phone` instead of the default `$.participant.phone`:

```json
{
  "id": "evt-7781",
  "event": "document_status_changed",
  "member": { "phone": "+447700900123", "points": 40, "goal": 100 },
  "document": { "id": "DOC-1", "status": "approved", "reason": null }
}
```

This sets the participant variables `points = 40` and `goal = 100`. It marks the document `DOC-1` as `validated`, which fires the photo contest flow's `entry_approved` rule: template `entry_approved` with body values `DOC-1`, `40`, `100`.

### 9.7 Opt-out

Opt-out is configured on the **flow agent** (`opt_out` in `POST` and `PATCH .../flow-agents`), not in the flow:

| Field | Default |
|---|---|
| `enabled` | `true` for flow agents (`false` for other agent types unless set) |
| `keywords` | `STOP`, `UNSUBSCRIBE`, `PARAR`, `CANCELAR`, `SAIR`, `BAJA` |
| `payloads` | `opt_out`, `OPT_OUT`, `STOP` (template quick-reply payloads) |
| `confirmation_message` | A built-in English, French, Portuguese or Spanish confirmation (see below). |
| `opt_in_keywords` | none |
| `opt_in_confirmation_message` | A built-in English, French, Portuguese or Spanish confirmation. |

**What happens:**

- Every inbound message from a messaging channel such as WhatsApp is checked **before** anything else: before the flow, before human control, and before messages are combined.
- A message whose whole text, once normalised, equals an opt-out keyword, or a tap with an opt-out payload:
  1. stores the message;
  2. marks the participant opted out, and sets their marketing consent to `false` with source `opt_out` (emitting `consent.marketing_changed` if it was `true`);
  3. sends the confirmation directly;
  4. emits `opt_out`.
- **The flow never sees that message**, and the run stays exactly where it was.
- Opted-out participants are excluded from every outbound template send, trigger notifications included. If they write again, the flow still answers them.
- `opt_in_keywords` reverse the opt-out the same way. They don't restore the marketing consent: the participant agrees again through a consent gate ([3.6](#36-consent_gate)) or the API.
- Opt-out is not applied in website or API chat, or in simulations; it only applies to messaging channels.
- **The language of the built-in confirmations** is the participant's stored locale, else a guess from the phone number's calling code (351, 55, 244 and 258 → Portuguese; 34, 52, 54, 56 and 57 → Spanish; 33 → French), else English. Set `confirmation_message` and `opt_in_confirmation_message` to use your own texts.

> **Don't reuse opt-out keywords.** Opt-out keywords (by default `STOP`, `UNSUBSCRIBE`, `PARAR`, `CANCELAR`, `SAIR`, `BAJA`) are handled before the flow, so a global keyword, alias or `cancel_keywords` entry that equals one never reaches the flow: the participant is opted out instead. Check your cancel and menu words against the opt-out list, in every language the flow supports, and use other words (the examples use "back" and "retour"), or change the agent's `opt_out.keywords`.

---

## 10. WhatsApp limits and validation rules

### 10.1 WhatsApp limits

Crafter enforces these WhatsApp Cloud API limits twice. The **validator** checks static texts when a version is stored or published. The **sender** checks every rendered message just before sending it; a message that breaks a limit is not sent and is marked failed.

| Item | Limit |
|---|---|
| Text message body | 4096 characters |
| Body of a button or list message (including consent gates and merged texts) | 1024 |
| Header text | 60 |
| Footer text | 60 |
| Buttons per message | 1 to 3 |
| Button title | 20 |
| Button ID | 256 (the validator's ID pattern allows 64) |
| List button label | 20 |
| List sections | 1 to 10 |
| List rows, across all sections | 1 to 10 |
| Section title | 24 (required when there are several sections) |
| Row title | 24 |
| Row description | 72 |
| Row ID | 200 (the validator's ID pattern allows 64) |
| Media caption | 1024 |

Lengths are counted in Unicode code points. The sender also refuses:

- an empty text or body;
- buttons or rows without a title;
- duplicate button or row IDs;
- a list without a button label;
- media without a URL.

### 10.2 Validation errors (they block publishing)

Each problem has a `code`, a `message`, a `path` (for example `$.nodes[3].buttons[1]`) and, for node problems, `node`.

**Structure:**

| Code | Raised when |
|---|---|
| `invalid_definition` | The definition is not a JSON object. |
| `unsupported_schema_version` | `schema_version` is present and is not `1`. |
| `no_nodes` | `nodes` is missing or empty. |
| `invalid_node` | A node is not an object. |
| `invalid_node_id` | A node ID doesn't match `^[A-Za-z0-9_.:-]{1,64}$`. |
| `duplicate_node_id` | Two nodes share an ID. |
| `unknown_node_type` | A node `type` is not one of the 13 types. |
| `missing_start_node` | `start_node` is missing. |

**Transitions:**

| Code | Raised when |
|---|---|
| `unknown_target` | A transition (including `on_max_retries` on any node type), `start_node`, a global keyword's `goto`, `fallback.after_max_retries` or `on_next_message: goto:` points to a node that doesn't exist. |
| `missing_transition` | A required transition is missing: `message`, `show_result`, `collect_*` and `set_variable` need `next`; every button or row needs its own `next` or the node's; `api_call` needs `on_success` (or `next`) and `on_error`; `condition` needs each branch's `next` and `else`; `consent_gate` needs `next`; each AI exit needs `next`. |
| `unreachable_node` | A node can't be reached from `start_node`, a global keyword target, `fallback.after_max_retries` or `fallback.route_text_to`. |

**Texts and templates:**

| Code | Raised when |
|---|---|
| `missing_text` | A required text is missing: a `message` text (unless it has media), a `show_result` text, a button or list body, a button or row title, a list `button_label`, a `collect_*` prompt, a `consent_gate` text, the decline title, or `schedule.closed_message`. Also raised when a list with several sections has a section without a title. |
| `invalid_text` | A text is neither a string nor a locale map. |
| `invalid_template` | A text can't be parsed as Mustache. |
| `meta_limit_exceeded` | A static text (one without `{{`) exceeds its WhatsApp limit, or the number of buttons, sections or rows is out of range. For a `consent_gate` whose `marketing_notice` goes in the terms message (`combined`, or `optional` with a second button), the terms text plus the notice must fit in 1024 characters. |

`invalid_text`, `invalid_template`, `meta_limit_exceeded` and the locale warnings apply to every text the flow can send: node texts and prompts, `invalid_message` and `invalid_type_message` on any node, `greeting`, `terms_url_label`, `decline.message`, `marketing_notice`, the marketing button titles, the `end` and `handoff_human` messages, all `fallback` messages (`message`, `handoff_message`, `end_message`, `error_message`), `schedule.closed_message` and `before_start_message`, and `session.resume_message`, `restart_message` and `expired_message`.

**Locales:**

| Code | Raised when |
|---|---|
| `default_locale_not_listed` | `default_locale` is not in `locales`. |
| `invalid_locale_strategy` | `locale_selection.strategy` is not `fixed`, `phone_prefix`, `participant` or `ask`. |
| `invalid_prefix` | A `prefix_map` key doesn't look like `+44`. |
| `unknown_locale` (error) | A `prefix_map` value or a `set_locale` is not in `locales`. |

**Nodes:**

| Code | Raised when |
|---|---|
| `missing_media_url` | `message.media` has no `url`. |
| `invalid_option_id`, `duplicate_option_id` | A button or row ID is invalid, or repeated within the node. For a `consent_gate` with `marketing: "optional"`, the accept, marketing and decline button IDs must differ. |
| `missing_variable` | A `collect_text` has neither `variable` nor `participant_variable`, or a `collect_media` has no `variable`. |
| `invalid_regex` | `validation.pattern` doesn't compile. |
| `invalid_validation` | `validation.type` is not `text`, `number`, `integer`, `email` or `regex`. |
| `invalid_media_type` | An `allowed_types` entry is neither a type group nor a MIME type. |
| `invalid_max_size` | `max_size_mb` is not greater than 0 and at most 100. |
| `missing_assignments` | A `set_variable` has no `set` object. |
| `invalid_condition` | A condition is malformed: it is not an object or boolean, has no `var` (or `all`, `any`, `not`), has an unknown `op`, or has an invalid `matches` regex. This applies to `condition` nodes and to `triggers[].when`. |
| `invalid_jsonpath` | An `api_call` `outputs` or `participant_outputs` path, or a `consent_gate` `check_action.accepted_path` or `check_action.marketing_accepted_path`, can't be parsed. |
| `invalid_document` | `api_call.document` is present but is not an object. |
| `invalid_number` | `max_retries` or `max_turns` is not a whole number ≥ 0, or `ask_again_after_days` is not a whole number ≥ 1. |
| `invalid_marketing_mode` | A `consent_gate` `marketing` is not `none`, `combined` or `optional`. |
| `invalid_marketing_ask` | A `consent_gate` `marketing_ask` is not `button` or `question`. |
| `missing_marketing_notice` (error) | A `consent_gate` with `marketing: "combined"`, or `marketing: "optional"` with `marketing_ask: "question"`, has no `marketing_notice`. |
| `invalid_on_free_text` | `on_free_text` on a `buttons` or `list` node doesn't point to an `ai_turn` node. |
| `invalid_exit_id`, `duplicate_exit_id` | An AI exit ID is invalid or repeated. |
| `invalid_on_media` | An `ai_turn.on_media` doesn't point to a `collect_media` node. |
| `invalid_on_next_message` | `end.on_next_message` is not `restart`, `ignore` or `goto:<node>`. |

**Connectors** (checked against the project's connectors):

| Code | Raised when |
|---|---|
| `missing_action` | An `api_call`, `check_action`, `record_action` or AI tool lacks `connector` or `action`. |
| `unknown_connector` | No connector in the project has that name or ID. |
| `unknown_action` | The connector has no action with that name. |
| `action_not_allowed_for_ai` | An AI tool's action doesn't have `ai_tool.enabled`, or sends a file. |

**Flow level:**

| Code | Raised when |
|---|---|
| `missing_keywords` | A global keyword has neither `keywords` nor `payloads`. |
| `invalid_route_text_to` | `fallback.route_text_to` is not an `ai_turn` node. |
| `invalid_date` | A `schedule` date doesn't parse. |
| `invalid_schedule` | `active_from` is not before `active_to`. |
| `invalid_session` | `expiry_minutes` is less than 1, or `on_expiry` is not `resume` or `restart`. |
| `invalid_media` | `media.retention_days` is less than 1. |
| `empty_trigger` | A trigger has neither `send_template` nor `set_variables`. |
| `invalid_trigger_template` | `send_template` has neither `template_id` nor both `name` and `language`. |

### 10.3 Validation warnings (they don't block publishing)

| Code | Raised when |
|---|---|
| `missing_translation` | A locale map has no text for one of the `locales`. |
| `unknown_locale` (warning) | A locale map has text for a locale that is not in `locales`. |
| `limit_may_be_exceeded` | A text with `{{…}}` is already over its limit before variables are filled in. |
| `missing_terms_version` | A `consent_gate` has no `terms_version`. |
| `missing_marketing_notice` (warning) | A `consent_gate` with `marketing: "optional"` and a second button has no `marketing_notice`, so only the button title says what the participant agrees to. |
| `missing_marketing_notice_version` | A `consent_gate` with `marketing: "optional"` has no `marketing_notice_version`; marketing consent is recorded without a version. |
| `marketing_option_ignored` | `ask_again_after_days` is set on a `consent_gate` whose `marketing` is not `optional`. |
| `ai_without_exits` | An `ai_turn` has no exits, so only a global keyword can leave it. |
| `expired_message_outside_window` | `session.expired_message` is set and `expiry_minutes` is 1440 or more, so WhatsApp will refuse it ([9.2](#92-sessions-and-expiry)). |

---

## 11. Complete examples

The two example flows belong to the fictional Fernhill Hiking Club and share one connector, `club_api`, which describes the club's members API. Both flows validate with no errors and no warnings against it, and both are run end to end by the test suite. The files are in `docs/examples/campaign/`:

- [`club-api-connector.json`](examples/campaign/club-api-connector.json): the connector ([11.1](#111-the-club_api-connector));
- [`flow-photo-contest.json`](examples/campaign/flow-photo-contest.json): flow A, a fixed menu ([11.2](#112-flow-a-photo-contest-fixed-menu));
- [`flow-trail-challenge.json`](examples/campaign/flow-trail-challenge.json): flow B, AI mode ([11.3](#113-flow-b-trail-challenge-ai-mode)).

### 11.1 The `club_api` connector

The connector describes the members API of the club: photo submissions (contest entries and trail check-ins), consent, club points and challenge progress.

- **Authentication** is OAuth2 client credentials: Crafter fetches access tokens from `token_url`, using HTTP Basic client authentication and the given `scope`. The authorisation server issues JWT access tokens, but Crafter treats them as opaque bearer tokens. They are cached until 60 s before `expires_in` and refreshed at once after a `401`.
- **Inbound triggers** only accept signed requests (`allow_api_key: false`).

```json
{
  "name": "club_api",
  "description": "Example members API of a fictional hiking club (photo entries, consent, points, challenge progress). Machine credentials: OAuth2 client credentials, JWT access tokens.",
  "base_url": "https://api.fernhill.example/v1",
  "timeout_ms": 10000,
  "retry": { "max_attempts": 3, "backoff_ms": 500 },
  "auth": {
    "type": "oauth2_client_credentials",
    "token_url": "https://api.fernhill.example/oauth/token",
    "client_id": "crafter-flows",
    "client_secret": "REPLACE_ME",
    "scope": "documents:write members:read",
    "client_auth": "basic"
  },
  "actions": [
    {
      "name": "check_consent",
      "description": "Whether the member already accepted the current rules",
      "method": "GET",
      "path": "/members/{phone}/consent",
      "inputs": [{ "name": "phone", "type": "string", "required": true }],
      "response_mapping": { "consent_accepted": "$.accepted", "consent_version": "$.terms_version" },
      "success_statuses": [200, 404]
    },
    {
      "name": "record_consent",
      "method": "POST",
      "path": "/members/{phone}/consent",
      "body_type": "json",
      "body": { "terms_version": "{{terms_version}}", "accepted": true, "channel": "whatsapp" },
      "inputs": [
        { "name": "phone", "type": "string", "required": true },
        { "name": "terms_version", "type": "string", "required": true }
      ]
    },
    {
      "name": "submit_document",
      "description": "Upload a photo (contest entry or trail check-in) for review",
      "method": "POST",
      "path": "/members/{phone}/documents",
      "body_type": "multipart",
      "body": { "campaign": "{{campaign}}", "kind": "{{kind}}" },
      "file": { "input": "file", "field_name": "file" },
      "inputs": [
        { "name": "phone", "type": "string", "required": true },
        { "name": "file", "type": "media", "required": true },
        { "name": "campaign", "type": "string", "required": true },
        { "name": "kind", "type": "string", "required": true }
      ],
      "response_mapping": { "document_ref": "$.id", "document_status": "$.status" },
      "error_mapping": [
        { "when": { "status": [409] }, "branch": "duplicate" },
        { "when": { "status": [422], "path": "$.code", "equals": "UNREADABLE" }, "branch": "unreadable" }
      ],
      "timeout_ms": 20000,
      "retry": { "max_attempts": 2, "backoff_ms": 1000, "retry_on": [502, 503, 504, "network"] }
    },
    {
      "name": "list_documents",
      "method": "GET",
      "path": "/members/{phone}/documents",
      "inputs": [{ "name": "phone", "type": "string", "required": true }],
      "response_mapping": {
        "validated": "$.validated",
        "pending": "$.pending",
        "rejected": "$.rejected",
        "documents_total": "$.total"
      }
    },
    {
      "name": "get_status",
      "description": "Club points and goal of the member",
      "method": "GET",
      "path": "/members/{phone}/status",
      "inputs": [{ "name": "phone", "type": "string", "required": true }],
      "response_mapping": { "points": "$.points", "goal": "$.goal", "documents_validated": "$.documents.validated", "documents_pending": "$.documents.pending" },
      "ai_tool": { "enabled": true, "description": "Get the member's club points, goal and how many photos are approved or pending." }
    },
    {
      "name": "get_progress",
      "description": "Challenge progress by trail region",
      "method": "GET",
      "path": "/members/{phone}/progress",
      "inputs": [{ "name": "phone", "type": "string", "required": true }],
      "response_mapping": { "regions": "$.regions", "regions_completed": "$.completed" },
      "ai_tool": { "enabled": true, "description": "Get the member's challenge progress per trail region (done / goal)." }
    },
    {
      "name": "get_points_bulk",
      "description": "Points for many members (just-in-time variables of outbound sends)",
      "method": "POST",
      "path": "/members/points:batch",
      "body_type": "json",
      "body": { "phones": "{{phones}}" },
      "inputs": [{ "name": "phones", "type": "object", "required": true }]
    }
  ],
  "inbound": {
    "enabled": true,
    "allow_api_key": false,
    "mapping": {
      "event": "$.event",
      "phone": "$.member.phone",
      "agent_id": "$.agent_id",
      "idempotency_key": "$.id",
      "document_ref": "$.document.id",
      "document_status": "$.document.status",
      "document_reason": "$.document.reason",
      "variables": { "points": "$.member.points", "goal": "$.member.goal" }
    }
  }
}
```

| Action | What it does | Notes |
|---|---|---|
| `check_consent` | `GET /members/{phone}/consent` | `404` is a success status: an unknown member has simply not accepted. The consent gate reads `$.accepted` from the raw reply. The phone is URL-encoded in the path (`%2B44…`). |
| `record_consent` | `POST` JSON `{ terms_version, accepted: true, channel: "whatsapp" }` | The phone goes in the path, so only the listed fields are in the body. |
| `submit_document` | `POST` multipart: fields `campaign` and `kind`, plus the file in field `file` | The `file` input is of type `media`, which also makes it impossible to use as an AI tool. It maps `document_ref` (`$.id`) and `document_status`. 409 → `duplicate`; 422 with `code: "UNREADABLE"` → `unreadable`. It has a 20 s timeout, and retries once only on 502, 503, 504 and network errors, not on timeouts, so that a slow upload is not sent twice. |
| `list_documents` | `GET /members/{phone}/documents` | Maps three arrays and a total, for the "My entries" screen of flow A. |
| `get_status` | `GET /members/{phone}/status` | It is an AI tool: club points, goal, and approved and pending counts. |
| `get_progress` | `GET /members/{phone}/progress` | It is an AI tool, and also used by the progress screen of flow B: `regions`, `regions_completed`. |
| `get_points_bulk` | `POST /members/points:batch` | Used by outbound sends (just-in-time variables), not by these flows. |

The `inbound` mapping reads the members API's events. `$.id` is the idempotency key. `$.member.phone` identifies the participant. `$.document.id` is the reference that `submit_document` returned (stored by the flows as `document.reference`). `points` and `goal` (from `$.member.points` and `$.member.goal`) become participant variables. An example payload is in [9.6](#96-triggers-notification-rules).

### 11.2 Flow A: "Photo contest" (fixed menu)

This flow runs a landscape photo contest. It is a classic menu: consent, then a main menu to send a photo, list "My entries", read the FAQ, or see the contacts. Typed text is only understood as menu aliases and keywords.

```json
{
  "schema_version": 1,
  "name": "Photo contest",
  "default_locale": "en-GB",
  "locales": ["en-GB", "fr-FR"],
  "locale_selection": {
    "strategy": "phone_prefix",
    "prefix_map": { "+44": "en-GB", "+33": "fr-FR" }
  },
  "campaign": {
    "name": "Fernhill Photo Contest",
    "code": "PHOTO27",
    "ends": "2027-08-31",
    "contacts": { "email": "contest@fernhill.example", "phone": "+44 20 7946 0000", "hours": "Mon–Fri, 9am–5pm" }
  },
  "schedule": {
    "active_from": "2027-05-01T00:00:00+01:00",
    "active_to": "2027-09-01T00:00:00+01:00",
    "closed_message": {
      "en-GB": "The Fernhill Photo Contest isn't open right now. Thanks for your interest!",
      "fr-FR": "Le concours photo de Fernhill n'est pas ouvert en ce moment. Merci de votre intérêt !"
    }
  },
  "session": { "expiry_minutes": 1440, "on_expiry": "resume" },
  "media": { "delete_after_forward": true, "retention_days": 30 },
  "global_keywords": [
    { "id": "menu", "keywords": { "en-GB": ["menu", "start", "home"], "fr-FR": ["menu", "accueil", "début"] }, "payloads": ["menu"], "goto": "main_menu" }
  ],
  "fallback": {
    "message": {
      "en-GB": "Sorry, I didn't get that. Pick an option below or type *menu*.",
      "fr-FR": "Je n'ai pas compris. Choisissez une option ci-dessous ou écrivez *menu*."
    },
    "max_retries": 3,
    "after_max_retries": "main_menu"
  },
  "start_node": "consent",
  "nodes": [
    {
      "id": "consent",
      "type": "consent_gate",
      "terms_version": "2027-05",
      "text": {
        "en-GB": "Hi! 👋 Welcome to the {{campaign.name}}.\n\nTo take part, please accept the contest rules and the privacy policy: https://fernhill.example/contest/rules",
        "fr-FR": "Bonjour ! 👋 Bienvenue au concours photo de Fernhill.\n\nPour participer, acceptez le règlement et la politique de confidentialité : https://fernhill.example/concours/reglement"
      },
      "accept": { "id": "accept_terms", "title": { "en-GB": "I accept", "fr-FR": "J'accepte" }, "aliases": { "en-GB": ["i accept", "accept", "yes"], "fr-FR": ["j'accepte", "accepte", "oui"] } },
      "decline": {
        "id": "decline_terms",
        "title": { "en-GB": "No thanks", "fr-FR": "Non merci" },
        "next": "declined"
      },
      "check_action": { "connector": "club_api", "action": "check_consent", "inputs": { "phone": "{{participant.phone}}" }, "accepted_path": "$.accepted" },
      "record_action": { "connector": "club_api", "action": "record_consent", "inputs": { "phone": "{{participant.phone}}", "terms_version": "2027-05" } },
      "invalid_message": {
        "en-GB": "To continue, tap *I accept*.",
        "fr-FR": "Pour continuer, appuyez sur *J'accepte*."
      },
      "next": "main_menu"
    },
    {
      "id": "declined",
      "type": "end",
      "message": {
        "en-GB": "You need to accept the rules to take part. If you change your mind, just send us a message.",
        "fr-FR": "Il faut accepter le règlement pour participer. Si vous changez d'avis, envoyez-nous un message."
      },
      "on_next_message": "restart"
    },
    {
      "id": "main_menu",
      "type": "list",
      "text": {
        "en-GB": "What would you like to do?",
        "fr-FR": "Que souhaitez-vous faire ?"
      },
      "footer": { "en-GB": "Type menu at any time", "fr-FR": "Écrivez menu à tout moment" },
      "button_label": { "en-GB": "See options", "fr-FR": "Voir les options" },
      "sections": [
        {
          "title": { "en-GB": "Contest", "fr-FR": "Concours" },
          "rows": [
            { "id": "send_entry", "title": { "en-GB": "Send a photo", "fr-FR": "Envoyer une photo" }, "description": { "en-GB": "Enter a landscape photo", "fr-FR": "Participez avec un paysage" }, "next": "ask_entry" },
            { "id": "my_entries", "title": { "en-GB": "My entries", "fr-FR": "Mes photos" }, "description": { "en-GB": "Approved, pending and rejected", "fr-FR": "Acceptées, en attente, refusées" }, "next": "fetch_entries" }
          ]
        },
        {
          "title": { "en-GB": "Help", "fr-FR": "Aide" },
          "rows": [
            { "id": "faq", "title": { "en-GB": "FAQ", "fr-FR": "Questions fréquentes" }, "next": "faq_menu" },
            { "id": "contacts", "title": { "en-GB": "Contact us", "fr-FR": "Nous contacter" }, "next": "contacts" }
          ]
        }
      ]
    },
    {
      "id": "ask_entry",
      "type": "collect_media",
      "prompt": {
        "en-GB": "Send your *photo* (JPG or PNG, up to 10 MB). One landscape per message, please. (Type *back* to return to the menu)",
        "fr-FR": "Envoyez votre *photo* (JPG ou PNG, 10 Mo maximum). Un paysage par message, s'il vous plaît. (Écrivez *retour* pour revenir au menu)"
      },
      "variable": "entry",
      "allowed_types": ["image"],
      "max_size_mb": 10,
      "invalid_message": {
        "en-GB": "I need a photo (JPG/PNG) for your entry.",
        "fr-FR": "J'ai besoin d'une photo (JPG/PNG) pour votre participation."
      },
      "invalid_type_message": {
        "en-GB": "That file isn't accepted. Send a JPG or PNG photo of up to 10 MB.",
        "fr-FR": "Ce fichier n'est pas accepté. Envoyez une photo JPG ou PNG de 10 Mo maximum."
      },
      "cancel_keywords": { "en-GB": ["back"], "fr-FR": ["retour"] },
      "on_cancel": "main_menu",
      "max_retries": 3,
      "on_max_retries": "main_menu",
      "next": "submit_entry"
    },
    {
      "id": "submit_entry",
      "type": "api_call",
      "connector": "club_api",
      "action": "submit_document",
      "inputs": { "phone": "{{participant.phone}}", "file": "{{entry.media_id}}", "campaign": "PHOTO27", "kind": "contest_entry" },
      "document": { "reference": "{{document_ref}}", "status": "pending" },
      "on_success": "entry_ok",
      "on_error": "entry_error",
      "on_timeout": "entry_error",
      "branches": { "duplicate": "entry_duplicate", "unreadable": "entry_unreadable" }
    },
    {
      "id": "entry_ok",
      "type": "message",
      "text": {
        "en-GB": "✅ Photo received (ref. {{document_ref}}). The judges will review it and we'll let you know once it's approved.",
        "fr-FR": "✅ Photo reçue (réf. {{document_ref}}). Le jury va l'examiner et nous vous préviendrons dès qu'elle sera acceptée."
      },
      "next": "after_submit"
    },
    {
      "id": "entry_duplicate",
      "type": "message",
      "text": {
        "en-GB": "You've already sent this photo.",
        "fr-FR": "Vous avez déjà envoyé cette photo."
      },
      "next": "after_submit"
    },
    {
      "id": "entry_unreadable",
      "type": "message",
      "text": {
        "en-GB": "We couldn't open that photo. Please send it again, ideally as the original file.",
        "fr-FR": "Nous n'avons pas pu ouvrir cette photo. Renvoyez-la, de préférence le fichier d'origine."
      },
      "next": "ask_entry"
    },
    {
      "id": "entry_error",
      "type": "message",
      "text": {
        "en-GB": "We couldn't finish that right now. Please try again in a few minutes.",
        "fr-FR": "Impossible de terminer pour le moment. Réessayez dans quelques minutes."
      },
      "next": "main_menu"
    },
    {
      "id": "after_submit",
      "type": "buttons",
      "text": { "en-GB": "Want to send another?", "fr-FR": "Envoyer une autre photo ?" },
      "buttons": [
        { "id": "send_another", "title": { "en-GB": "Send another", "fr-FR": "Une autre" }, "next": "ask_entry" },
        { "id": "back_menu", "title": { "en-GB": "Main menu", "fr-FR": "Menu principal" }, "next": "main_menu" }
      ]
    },
    {
      "id": "fetch_entries",
      "type": "api_call",
      "connector": "club_api",
      "action": "list_documents",
      "inputs": { "phone": "{{participant.phone}}" },
      "on_success": "show_entries",
      "on_error": "entry_error"
    },
    {
      "id": "show_entries",
      "type": "show_result",
      "text": {
        "en-GB": "📷 *Your entries* ({{documents_total}})\n\n✅ Approved\n{{#validated}}• {{reference}} — {{date}}\n{{/validated}}{{^validated}}• none\n{{/validated}}\n⏳ Pending\n{{#pending}}• {{reference}} — {{date}}\n{{/pending}}{{^pending}}• none\n{{/pending}}\n❌ Rejected\n{{#rejected}}• {{reference}} — {{reason}}\n{{/rejected}}{{^rejected}}• none\n{{/rejected}}",
        "fr-FR": "📷 *Vos photos* ({{documents_total}})\n\n✅ Acceptées\n{{#validated}}• {{reference}} — {{date}}\n{{/validated}}{{^validated}}• aucune\n{{/validated}}\n⏳ En attente\n{{#pending}}• {{reference}} — {{date}}\n{{/pending}}{{^pending}}• aucune\n{{/pending}}\n❌ Refusées\n{{#rejected}}• {{reference}} — {{reason}}\n{{/rejected}}{{^rejected}}• aucune\n{{/rejected}}"
      },
      "next": "after_entries"
    },
    {
      "id": "after_entries",
      "type": "buttons",
      "text": { "en-GB": "What next?", "fr-FR": "Et maintenant ?" },
      "buttons": [
        { "id": "send_entry", "title": { "en-GB": "Send a photo", "fr-FR": "Envoyer une photo" }, "next": "ask_entry" },
        { "id": "back_menu", "title": { "en-GB": "Main menu", "fr-FR": "Menu principal" }, "next": "main_menu" }
      ]
    },
    {
      "id": "faq_menu",
      "type": "list",
      "analytics_tag": "faq",
      "text": { "en-GB": "Pick a question:", "fr-FR": "Choisissez une question :" },
      "button_label": { "en-GB": "Questions", "fr-FR": "Questions" },
      "sections": [
        {
          "rows": [
            { "id": "faq_how", "title": { "en-GB": "How do I enter?", "fr-FR": "Comment participer ?" }, "next": "faq_how_answer" },
            { "id": "faq_valid", "title": { "en-GB": "Which photos count?", "fr-FR": "Quelles photos ?" }, "next": "faq_valid_answer" },
            { "id": "faq_time", "title": { "en-GB": "How long does it take?", "fr-FR": "Quel délai ?" }, "next": "faq_time_answer" },
            { "id": "back_menu", "title": { "en-GB": "Main menu", "fr-FR": "Menu principal" }, "next": "main_menu" }
          ]
        }
      ]
    },
    {
      "id": "faq_how_answer",
      "type": "message",
      "text": {
        "en-GB": "Send your landscape photos here. Every approved photo earns club points and goes into the gallery, where the judges pick the winners.",
        "fr-FR": "Envoyez vos photos de paysage ici. Chaque photo acceptée rapporte des points au club et rejoint la galerie, où le jury choisit les gagnants."
      },
      "next": "faq_more"
    },
    {
      "id": "faq_valid_answer",
      "type": "message",
      "text": {
        "en-GB": "Photos must be your own, taken outdoors between 1 May and 31 August 2027, with no added text or borders.",
        "fr-FR": "Les photos doivent être les vôtres, prises en extérieur entre le 1er mai et le 31 août 2027, sans texte ni cadre ajouté."
      },
      "next": "faq_more"
    },
    {
      "id": "faq_time_answer",
      "type": "message",
      "text": {
        "en-GB": "The judges review photos within 3 working days. We'll tell you here when yours is approved.",
        "fr-FR": "Le jury examine les photos sous 3 jours ouvrés. Nous vous préviendrons ici quand la vôtre sera acceptée."
      },
      "next": "faq_more"
    },
    {
      "id": "faq_more",
      "type": "buttons",
      "text": { "en-GB": "Anything else?", "fr-FR": "Autre chose ?" },
      "buttons": [
        { "id": "more_faq", "title": { "en-GB": "Another question", "fr-FR": "Autre question" }, "next": "faq_menu" },
        { "id": "back_menu", "title": { "en-GB": "Main menu", "fr-FR": "Menu principal" }, "next": "main_menu" }
      ]
    },
    {
      "id": "contacts",
      "type": "message",
      "text": {
        "en-GB": "📞 {{campaign.contacts.phone}}\n✉️ {{campaign.contacts.email}}\n🕘 {{campaign.contacts.hours}}",
        "fr-FR": "📞 {{campaign.contacts.phone}}\n✉️ {{campaign.contacts.email}}\n🕘 Lun–Ven, 9h–17h"
      },
      "next": "main_menu"
    }
  ],
  "triggers": [
    {
      "id": "entry_approved",
      "event": "document_status_changed",
      "when": { "var": "document.status", "op": "eq", "value": "validated" },
      "send_template": {
        "name": "entry_approved",
        "language": "en_GB",
        "variables": { "body": ["{{document.reference}}", "{{variables.points}}", "{{variables.goal}}"] }
      }
    },
    {
      "id": "entry_rejected",
      "event": "document_status_changed",
      "when": { "var": "document.status", "op": "eq", "value": "rejected" },
      "send_template": {
        "name": "entry_rejected",
        "language": "en_GB",
        "variables": { "body": ["{{document.reference}}", "{{document.reason}}"] }
      }
    }
  ]
}
```

**Flow settings:**

| Setting | Effect |
|---|---|
| Locales | English (`en-GB`) for `+44` numbers, French (`fr-FR`) for `+33` numbers, English for any other number. |
| `campaign` | The name is used in the English terms text (`{{campaign.name}}`), and the contacts are shown on the contacts screen. The code `PHOTO27` is repeated in the `submit_entry` inputs. |
| `schedule` | Open from 1 May to 1 September 2027 (UTC+1). Outside those dates, only the closed message is sent, at most every 10 minutes. |
| `session` | After 24 hours without a message, the next message resumes at the same step (no resume message is set). |
| `media` | A photo is deleted right after the members API accepted it. Photos that were never forwarded are deleted after 30 days. |
| `global_keywords` | Typing "menu", "start" or "home", or tapping a template quick-reply button with payload `menu`, opens the main menu from any step, once the terms are accepted. French-locale participants can also type "accueil" or "début" (keyword lists combine the active locale's list and the default locale's, [2.2](#22-building-blocks)). |
| `fallback` | "Sorry, I didn't get that…" for anything unexpected. After 3 re-asks, the participant goes to the main menu. |

**Node by node:**

| Node | Type | What it does |
|---|---|---|
| `consent` | `consent_gate` | The start. It first asks `club_api.check_consent`. If the API already has the consent, it goes straight to the menu. Otherwise it sends the terms with **I accept** and **No thanks**. Typing "i accept", "accept" or "yes" also accepts. On accept, it calls `record_consent` and opens `main_menu`. Anything else re-asks with "To continue, tap *I accept*." (merged into the terms message). The terms version is `2027-05`. |
| `declined` | `end` | Sent on decline. The next message restarts the flow at the terms. |
| `main_menu` | `list` | Two sections: *Contest* (Send a photo, My entries) and *Help* (FAQ, Contact us), behind the button **See options**, with the footer "Type menu at any time". Rows are matched by ID; typing a title is not understood. |
| `ask_entry` | `collect_media` | Waits for a JPEG, PNG or WebP image of at most 10 MB, stored in `entry`. Wrong types and sizes get `invalid_type_message`; text gets `invalid_message`. "back" (or "retour" for French-locale participants) goes back to the menu. After 3 re-asks, it goes to the menu. |
| `submit_entry` | `api_call` | Uploads the photo with `submit_document` (multipart), with the phone, `PHOTO27` and `contest_entry`. On success it records a participant document with reference `{{document_ref}}` (the API's `$.id`) and status `pending`, marks the file forwarded (so it is deleted), and goes to `entry_ok`. 409 → `entry_duplicate`; 422 `UNREADABLE` → `entry_unreadable`; errors and timeouts → `entry_error`. |
| `entry_ok` | `message` | "✅ Photo received (ref. DOC-…)…". It is merged with the next buttons. |
| `entry_duplicate` | `message` | "You've already sent this photo." Then `after_submit`. |
| `entry_unreadable` | `message` | Asks for the photo again, ideally the original file, and goes back to `ask_entry`. |
| `entry_error` | `message` | "We couldn't finish that right now…", then the menu. |
| `after_submit` | `buttons` | **Send another** (back to `ask_entry`) or **Main menu**. |
| `fetch_entries` | `api_call` | `list_documents` maps `validated`, `pending`, `rejected` and `documents_total` into variables. Errors go to `entry_error`. |
| `show_entries` | `show_result` | The "My entries" screen, with three lists and "none" for empty ones ([5](#5-templates-and-the-variable-view)). |
| `after_entries` | `buttons` | **Send a photo** or **Main menu**. The `show_entries` text is merged into it. |
| `faq_menu` | `list` | One untitled section with three questions and the way back. `analytics_tag: "faq"` tags the `flow.option_selected` events for FAQ statistics. |
| `faq_how_answer`, `faq_valid_answer`, `faq_time_answer` | `message` | Fixed answers, each followed by `faq_more`. |
| `faq_more` | `buttons` | **Another question** or **Main menu**. |
| `contacts` | `message` | Phone, email and hours from `campaign.contacts` (the French text writes the hours out). It is merged with the menu that follows. |

**Triggers.** When the members API reports `document_status_changed` with a validated status, the participant gets the `entry_approved` template (reference, points, goal). With a rejected status, they get `entry_rejected` (reference, reason). Both templates are English (`en_GB`) for every participant; see [9.6](#96-triggers-notification-rules) for a per-language variant.

**An example conversation** (a UK number; the API has no consent yet):

| # | Participant | Crafter |
|---|---|---|
| 1 | "Hello" | *(calls `check_consent`, which answers 404)* A button message: "Hi! 👋 Welcome to the Fernhill Photo Contest. To take part, please accept the contest rules and the privacy policy…" with **I accept** and **No thanks**. |
| 2 | "I want to send a photo" | The same buttons, with "To continue, tap *I accept*." above the terms. The menu keyword would not work yet either. |
| 3 | *taps* **I accept** | *(records consent 2027-05, calls `record_consent`)* A list: "What would you like to do?", button **See options**, with the rows Send a photo, My entries, FAQ and Contact us. |
| 4 | *taps* **Send a photo** | "Send your *photo* (JPG or PNG, up to 10 MB). One landscape per message, please. (Type *back* to return to the menu)" |
| 5 | *sends a PDF* | "That file isn't accepted. Send a JPG or PNG photo of up to 10 MB.", then the prompt again. |
| 6 | *sends a photo* | *(uploads it with `submit_document`; the API returns 201 with `id: DOC-1`)* One button message: "✅ Photo received (ref. DOC-1). The judges will review it and we'll let you know once it's approved. Want to send another?" with **Send another** and **Main menu**. A pending document `DOC-1` is recorded, and the photo is deleted. |
| 7 | *taps* **Main menu** | The main menu list. |
| 8 | *taps* **My entries** | *(`list_documents`)* One button message: "📷 *Your entries* (1) ✅ Approved • none ⏳ Pending • DOC-1 — 2027-06-12 ❌ Rejected • none. What next?" with **Send a photo** and **Main menu**. |
| 9 | "  MENU! " | The main menu list (the global keyword). |
| 10 | *taps* **Contact us** | One list message: "📞 +44 20 7946 0000 ✉️ contest@fernhill.example 🕘 Mon–Fri, 9am–5pm. What would you like to do?" with the menu. |
| | *later, the judges approve DOC-1* | The `entry_approved` template: DOC-1, the points and the goal. |

A `+33` number gets the French texts from the first message ("Bonjour ! 👋 Bienvenue au concours photo de Fernhill…", **J'accepte** and **Non merci**).

### 11.3 Flow B: "Trail challenge" (AI mode)

This is the club's Five Peaks Challenge: members collect approved check-in photos, taken at the trail markers, in five regions. The menu has three buttons, and anything the member **types** is answered by an AI step that can look up the member's progress and points. Photos still go through the deterministic `collect_media`, then `api_call`, path. Progress is shown per region.

```json
{
  "schema_version": 1,
  "name": "Trail challenge",
  "default_locale": "en-GB",
  "locales": ["en-GB", "fr-FR"],
  "locale_selection": {
    "strategy": "phone_prefix",
    "prefix_map": { "+44": "en-GB", "+33": "fr-FR" }
  },
  "campaign": {
    "name": "Five Peaks Challenge",
    "regions": ["North Ridge", "Lakeside", "Old Forest", "Coastal Path", "High Moor"],
    "rule": "A region is complete after 3 approved check-in photos from that region."
  },
  "schedule": {
    "active_from": "2027-04-01T00:00:00Z",
    "active_to": "2027-10-01T00:00:00Z",
    "closed_message": {
      "en-GB": "The Five Peaks Challenge is closed at the moment.",
      "fr-FR": "Le défi des Cinq Sommets est fermé pour le moment."
    }
  },
  "session": { "expiry_minutes": 720, "on_expiry": "resume", "resume_message": { "en-GB": "Welcome back! 👋", "fr-FR": "Bon retour ! 👋" } },
  "media": { "delete_after_forward": true, "retention_days": 14 },
  "ai": {
    "prompt": {
      "en-GB": "You are the assistant of the Five Peaks Challenge, a hiking challenge run by the Fernhill Hiking Club. Answer questions about the challenge and about the member's progress. Keep it short and friendly.",
      "fr-FR": "Tu es l'assistant du défi des Cinq Sommets, un défi de randonnée organisé par le Fernhill Hiking Club. Réponds aux questions sur le défi et sur la progression du membre. Sois bref et aimable."
    },
    "context": {
      "faq": "How to take part: at the trail marker of a route, take a photo that shows the marker and send it through this WhatsApp. Each check-in photo is reviewed within 2 working days. Regions: North Ridge, Lakeside, Old Forest, Coastal Path, High Moor. A region is complete after 3 approved check-ins from that region. Rewards: completing 3 regions earns the club's enamel badge; completing all 5 regions earns a club jacket. The challenge ends on 30 September 2027."
    },
    "context_variables": ["participant.profile_name"],
    "temperature": 0.2,
    "guard": {
      "fallback_message": {
        "en-GB": "I can't confirm that here. Tap *My progress* in the menu to see your latest figures.",
        "fr-FR": "Je ne peux pas le confirmer ici. Appuyez sur *Ma progression* dans le menu pour voir vos chiffres à jour."
      }
    }
  },
  "global_keywords": [
    { "id": "menu", "keywords": { "en-GB": ["menu"], "fr-FR": ["menu"] }, "payloads": ["menu"], "goto": "main_menu" }
  ],
  "fallback": {
    "message": { "en-GB": "Sorry, I didn't get that. Pick an option or type *menu*.", "fr-FR": "Je n'ai pas compris. Choisissez une option ou écrivez *menu*." },
    "route_text_to": "ai_help",
    "max_retries": 3,
    "after_max_retries": "main_menu"
  },
  "start_node": "consent",
  "nodes": [
    {
      "id": "consent",
      "type": "consent_gate",
      "terms_version": "2027-04",
      "text": {
        "en-GB": "Welcome to the Five Peaks Challenge 🥾\n\nTo take part, please accept the challenge rules and the privacy policy: https://fernhill.example/five-peaks/rules",
        "fr-FR": "Bienvenue au défi des Cinq Sommets 🥾\n\nPour participer, acceptez le règlement et la politique de confidentialité : https://fernhill.example/cinq-sommets/reglement"
      },
      "accept": { "id": "accept_terms", "title": { "en-GB": "I accept", "fr-FR": "J'accepte" } },
      "decline": { "id": "decline_terms", "title": { "en-GB": "No thanks", "fr-FR": "Non merci" }, "next": "declined" },
      "record_action": { "connector": "club_api", "action": "record_consent", "inputs": { "phone": "{{participant.phone}}", "terms_version": "2027-04" } },
      "next": "main_menu"
    },
    {
      "id": "declined",
      "type": "end",
      "message": { "en-GB": "You need to accept the rules to take part.", "fr-FR": "Il faut accepter le règlement pour participer." }
    },
    {
      "id": "main_menu",
      "type": "buttons",
      "text": {
        "en-GB": "Hi{{#participant.profile_name}} {{participant.profile_name}}{{/participant.profile_name}}! You can send a check-in photo, see your progress or ask a question.",
        "fr-FR": "Bonjour{{#participant.profile_name}} {{participant.profile_name}}{{/participant.profile_name}} ! Vous pouvez envoyer une photo de passage, voir votre progression ou poser une question."
      },
      "buttons": [
        { "id": "send_checkin", "title": { "en-GB": "Send check-in", "fr-FR": "Envoyer une photo" }, "next": "ask_checkin" },
        { "id": "my_progress", "title": { "en-GB": "My progress", "fr-FR": "Ma progression" }, "next": "fetch_progress" },
        { "id": "ask_question", "title": { "en-GB": "Ask a question", "fr-FR": "Poser une question" }, "next": "ai_help" }
      ],
      "on_free_text": "ai_help"
    },
    {
      "id": "ai_help",
      "type": "ai_turn",
      "greeting": { "en-GB": "Go ahead, what's your question? 🙂", "fr-FR": "Je vous écoute, quelle est votre question ? 🙂" },
      "prompt": {
        "en-GB": "If the member wants to send a check-in photo, use the submit_checkin exit. To see detailed progress per region, use the get_progress tool.",
        "fr-FR": "Si le membre veut envoyer une photo de passage, utilise la sortie submit_checkin. Pour voir la progression par région, utilise l'outil get_progress."
      },
      "tools": [
        { "connector": "club_api", "action": "get_progress", "inputs": { "phone": "{{participant.phone}}" } },
        { "connector": "club_api", "action": "get_status", "inputs": { "phone": "{{participant.phone}}" } }
      ],
      "exits": [
        { "id": "submit_checkin", "description": "the member wants to send a check-in photo now", "next": "ask_checkin" },
        { "id": "show_progress", "description": "the member wants to see the progress screen", "next": "fetch_progress" },
        { "id": "menu", "description": "the member wants the main menu or is done", "next": "main_menu" }
      ],
      "on_media": "ask_checkin",
      "max_turns": 8,
      "on_max_turns": "main_menu"
    },
    {
      "id": "ask_checkin",
      "type": "collect_media",
      "prompt": { "en-GB": "Send the photo of the trail marker 📸", "fr-FR": "Envoyez la photo de la balise du sentier 📸" },
      "variable": "checkin",
      "allowed_types": ["image"],
      "max_size_mb": 10,
      "invalid_message": { "en-GB": "I need a photo that shows the trail marker.", "fr-FR": "J'ai besoin d'une photo où l'on voit la balise du sentier." },
      "cancel_keywords": { "en-GB": ["back"], "fr-FR": ["retour"] },
      "on_cancel": "main_menu",
      "next": "submit_checkin"
    },
    {
      "id": "submit_checkin",
      "type": "api_call",
      "connector": "club_api",
      "action": "submit_document",
      "inputs": { "phone": "{{participant.phone}}", "file": "{{checkin.media_id}}", "campaign": "FIVEPEAKS", "kind": "checkin" },
      "document": { "reference": "{{document_ref}}", "status": "pending" },
      "on_success": "checkin_ok",
      "on_error": "checkin_error",
      "on_timeout": "checkin_error",
      "branches": { "duplicate": "checkin_duplicate", "unreadable": "checkin_unreadable" }
    },
    {
      "id": "checkin_ok",
      "type": "message",
      "text": {
        "en-GB": "✅ Check-in received (ref. {{document_ref}}). We'll let you know once it's approved.",
        "fr-FR": "✅ Photo reçue (réf. {{document_ref}}). Nous vous préviendrons dès qu'elle sera validée."
      },
      "next": "main_menu"
    },
    {
      "id": "checkin_duplicate",
      "type": "message",
      "text": { "en-GB": "You've already sent this check-in.", "fr-FR": "Vous avez déjà envoyé cette photo." },
      "next": "main_menu"
    },
    {
      "id": "checkin_unreadable",
      "type": "message",
      "text": { "en-GB": "We can't make out the trail marker in that photo. Send another one with the marker clearly in view.", "fr-FR": "On ne distingue pas la balise sur cette photo. Envoyez-en une autre où la balise est bien visible." },
      "next": "ask_checkin"
    },
    {
      "id": "checkin_error",
      "type": "message",
      "text": { "en-GB": "We couldn't send it right now. Please try again in a few minutes.", "fr-FR": "Impossible de l'envoyer pour le moment. Réessayez dans quelques minutes." },
      "next": "main_menu"
    },
    {
      "id": "fetch_progress",
      "type": "api_call",
      "connector": "club_api",
      "action": "get_progress",
      "inputs": { "phone": "{{participant.phone}}" },
      "participant_outputs": { "regions_completed": "$.completed" },
      "on_success": "show_progress",
      "on_error": "checkin_error"
    },
    {
      "id": "show_progress",
      "type": "show_result",
      "text": {
        "en-GB": "📊 *Your progress*\n\n{{#regions}}• {{name}}: {{done}}/{{goal}}{{#complete}} ✅{{/complete}}\n{{/regions}}\nRegions completed: {{regions_completed}}",
        "fr-FR": "📊 *Votre progression*\n\n{{#regions}}• {{name}} : {{done}}/{{goal}}{{#complete}} ✅{{/complete}}\n{{/regions}}\nRégions terminées : {{regions_completed}}"
      },
      "next": "main_menu"
    }
  ],
  "triggers": [
    {
      "id": "checkin_approved",
      "event": "document_status_changed",
      "when": { "var": "document.status", "op": "eq", "value": "validated" },
      "send_template": {
        "name": "checkin_approved",
        "language": "en_GB",
        "variables": { "body": ["{{document.reference}}", "{{variables.points}}", "{{variables.goal}}"] }
      }
    }
  ]
}
```

**Flow settings:**

| Setting | Effect |
|---|---|
| Locales | As in flow A: by phone prefix. |
| `campaign` | The regions and the completion rule. They are available to templates, and the model receives them as context. Because they are in the context, the guard accepts the number 3 in AI replies. |
| `schedule` | Open from 1 April to 1 October 2027 (UTC). |
| `session` | After 12 hours of silence, the next message gets "Welcome back! 👋" and continues at the same step. |
| `media` | Check-in photos are deleted once forwarded. Unforwarded ones are deleted after 14 days. |
| `ai` | The assistant's role (per locale), an FAQ the model may repeat, the member's profile name as a known value, a low temperature (0.2), and a custom guard fallback that points to **My progress**. The model is the flow agent's. |
| `global_keywords` | "menu" opens the main menu, from the AI step too. |
| `fallback` | `route_text_to: "ai_help"` sends typed text at any menu to the AI step. 3 retries, then the menu. |

**Node by node:**

| Node | Type | What it does |
|---|---|---|
| `consent` | `consent_gate` | The terms (version `2027-04`), with **I accept** and **No thanks**, but no `check_action` and no aliases. On accept, `record_consent`, then the menu. Before acceptance, nothing else can run, the AI step included. |
| `declined` | `end` | `on_next_message` defaults to `restart`. |
| `main_menu` | `buttons` | "Hi Alice! You can send a check-in photo, see your progress or ask a question." with three buttons: **Send check-in**, **My progress** and **Ask a question**. `on_free_text: "ai_help"` makes any typed text an AI question. |
| `ai_help` | `ai_turn` | Sends a greeting when it is entered from **Ask a question**; there is no greeting when free text was routed here. Its tools are `get_progress` and `get_status`, with the phone fixed to the participant's, so the model never sees or chooses it. Its exits are `submit_checkin` → `ask_checkin`, `show_progress` → `fetch_progress`, and `menu` → `main_menu`. A file sent here goes to `ask_checkin`. After 8 answers, it returns to the menu. |
| `ask_checkin` | `collect_media` | An image up to 10 MB, stored in `checkin`. There is no `invalid_type_message`, so wrong files get `invalid_message` too. "back" (or "retour" for French-locale participants) returns to the menu. |
| `submit_checkin` | `api_call` | The same document submission as flow A, with campaign `FIVEPEAKS` and kind `checkin`, and the same branches. |
| `checkin_ok`, `checkin_duplicate`, `checkin_unreadable`, `checkin_error` | `message` | The outcomes. Each is merged with the menu buttons that follow, except `checkin_unreadable`, which asks for a new photo with the trail marker in view. |
| `fetch_progress` | `api_call` | `get_progress` maps `regions` and `regions_completed`. `participant_outputs` also stores `regions_completed` (`$.completed`) on the participant, where triggers and later runs can use it. Errors go to `checkin_error`. |
| `show_progress` | `show_result` | One line per region, `done/goal`, with ✅ for complete regions, then the number of complete regions. It is merged with the menu. |

**Triggers.** An approved check-in (status `validated`) sends the `checkin_approved` template (`en_GB`: reference, points, goal).

**An example conversation:**

| # | Participant | Crafter |
|---|---|---|
| 1 | "how am I doing?" | The terms, with **I accept** and **No thanks**. The question is not sent to the AI, because consent comes first. |
| 2 | *taps* **I accept** | *(`record_consent`)* "Hi Alice! You can send a check-in photo, see your progress or ask a question." with **Send check-in**, **My progress** and **Ask a question**. |
| 3 | "how many check-ins do I need per region?" | *(AI, no greeting)* "A region is complete after 3 approved check-in photos from that region." The guard accepts "3" and "approved" because the campaign rule and the FAQ contain them. |
| 4 | "I want to send a check-in" | *(the model answers and calls `return_to_flow` with exit `submit_checkin`)* "Sure! Send it next.", then "Send the photo of the trail marker 📸". |
| 5 | *sends a photo* | *(`submit_document` → `DOC-9`)* One button message: "✅ Check-in received (ref. DOC-9). We'll let you know once it's approved. Hi Alice! You can send…" with the three buttons. |
| 6 | *taps* **My progress** | *(`get_progress`)* "📊 *Your progress* • North Ridge: 2/3 • Lakeside: 3/3 ✅ Regions completed: 1", merged with the menu. The participant variable `regions_completed` becomes 1. |
| 7 | *taps* **Ask a question** | "Go ahead, what's your question? 🙂" |
| 8 | "how many points do I have?" | *(the model calls `get_status`; the engine sends `phone=+447700900123` itself; the API returns `points: 40`)* "You have 40 points." This passes the guard, because 40 came from the tool in this turn. If the model had answered "You have 7 points" without calling the tool, the reply would have been regenerated, and then replaced by "I can't confirm that here. Tap *My progress* in the menu to see your latest figures." |
| 9 | *sends a photo* | *(it goes to `ask_checkin`, then `submit_checkin`, never to the model)* "✅ Check-in received (ref. …)" with the menu. |
| 10 | "menu" | The main menu (the global keyword). |

Each AI answer (steps 3, 4 and 8) emits an `ai_turn` event with its token usage and cost ([7.5](#75-usage-and-billing)).
