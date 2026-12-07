# External Campaign API

This is the reference for the API that any integration with a project API key can use to run WhatsApp campaign bots on Crafter **without the dashboard**: create flow agents, version and publish their flows, connect outside systems (connectors), manage participants, send WhatsApp templates (single sends and broadcasts), download participant media, and build dashboards from the event stream, webhooks and statistics.

It is written for integration engineers. Every endpoint, field, status code and error code below comes from the implementation (`src/routes/campaignApi.js` and `src/controllers/campaign/*`). Where the code behaves in a way you might not expect, the document says so.

> The flow **definition** format (node types, texts, transitions, triggers) is documented separately in the [Flow schema](flow-schema.md). The examples here use the invented "Fernhill Hiking Club" examples in [`docs/examples/campaign/`](examples/campaign/): the flows `flow-photo-contest.json` and `flow-trail-challenge.json` and the connector `club-api-connector.json`.

## Contents

1. [Overview](#overview)
   - [Base URL](#base-url) · [Authentication](#authentication) · [Scopes](#scopes) · [Tenant isolation](#tenant-isolation) · [Rate limits](#rate-limits) · [Conventions](#conventions) · [Errors](#errors) · [Typical setup](#typical-setup)
2. [Flow agents](#flow-agents)
3. [Flows](#flows)
4. [Connectors](#connectors)
5. [Participants](#participants)
6. [Templates and single sends](#templates-and-single-sends)
7. [Outbound sends](#outbound-sends)
8. [Media](#media)
9. [Events and webhook subscriptions](#events-and-webhook-subscriptions)
10. [Statistics](#statistics)
11. [Public endpoints](#public-endpoints)
12. [Event reference](#event-reference)
13. [Verifying webhook signatures](#verifying-webhook-signatures)
14. [Retries, deduplication and delivery guarantees](#retries-deduplication-and-delivery-guarantees)
15. [Meta limits, throughput, quiet hours and opt-out](#meta-limits-throughput-quiet-hours-and-opt-out)
16. [Meta webhook signature verification (Crafter side)](#meta-webhook-signature-verification-crafter-side)
17. [Environment variables](#environment-variables)

---

## Overview

### Base URL

All endpoints are mounted under:

```
https://<your-crafter-host>/api/v1/external
```

Every endpoint except the two [public endpoints](#public-endpoints) is scoped to an organization and a project:

```
/api/v1/external/organizations/{orgId}/projects/{projectId}/...
```

The examples use these shell variables:

```bash
export CRAFTER="https://crafter.example.com/api/v1/external"
export BASE="$CRAFTER/organizations/ORG_ID/projects/PROJECT_ID"
export KEY="<your API key>"
```

`ORG_ID` and `PROJECT_ID` stand for your organization and project IDs. All other IDs in the examples are illustrative UUIDs.

### Authentication

Send the API key in either header:

```
X-API-Key: <key>
Authorization: Bearer <key>
```

The key is checked on every request (`src/middleware/apiKeyAuth.js`):

| Check | Failure |
|---|---|
| A key is present | `401 API_KEY_REQUIRED` |
| The key exists and is active | `401 INVALID_API_KEY` |
| The key has not expired | `401 API_KEY_EXPIRED` |
| The key has **at least one** of the scopes listed for the endpoint | `403 INSUFFICIENT_PERMISSIONS` (the body also lists `required_scopes` and `available_scopes`) |
| IP allow-list, `Origin`/`Referer` domain allow-list and daily execution limit of the key, when configured | `403 ACCESS_RESTRICTED` |
| Any other failure while checking the key | `401 AUTH_FAILED` |

```json
{
  "error": "Insufficient permissions",
  "code": "INSUFFICIENT_PERMISSIONS",
  "required_scopes": ["flows:write"],
  "available_scopes": ["flows:read", "events:read"]
}
```

### Scopes

An endpoint lists one or more scopes; **any one of them is enough**. Read endpoints usually accept the matching `:write` scope as well. These scopes were added for this API (`src/models/UserApiKey.js`):

| Scope | Allows |
|---|---|
| `agents:read` | List and read flow agents and their WhatsApp channel. (Existing scope, also used by other external endpoints.) |
| `agents:write` | Create, update, activate, deactivate and duplicate flow agents; attach and detach a WhatsApp number. Also accepted by every `agents:read` endpoint. |
| `flows:read` | Validate a definition; list and read flows and versions. |
| `flows:write` | Create flows and versions; publish, roll back, simulate. Also accepted by every `flows:read` endpoint. |
| `connectors:read` | List and read connectors and their health. |
| `connectors:write` | Create, update, delete connectors and actions; test actions; rotate the inbound secret. Also accepted by every `connectors:read` endpoint, and by the [connector trigger](#connector-trigger) when it is called with an API key. |
| `participants:read` | List, search and read participants and their documents; read the participant timeline. |
| `participants:write` | Update variables, consent, opt-out and locale; GDPR delete. Also accepted by every `participants:read` endpoint except the timeline. |
| `outbound:read` | Preview audience counts; list and read outbound sends, their results and recipients; read single outbound messages. |
| `outbound:write` | Create, edit, schedule, pause, resume and cancel outbound sends; send a single template; **set the rate card** (`PUT /stats/rate-card`). Also accepted by every `outbound:read` endpoint. |
| `templates:read` | List and read WhatsApp templates. |
| `templates:write` | Create, delete and sync templates; set quick-reply button payloads. Also accepted by every `templates:read` endpoint. **Sending** a template needs `outbound:write`. |
| `events:read` | Read the event store, the list of event types and the participant timeline; list webhook subscriptions. |
| `events:write` | Create, update, delete, test webhook subscriptions and rotate their secrets. Also accepted by the event-types and subscription-list endpoints (not by `GET /events`). |
| `stats:read` | All statistics endpoints except `PUT /stats/rate-card`; also accepted by `GET /outbound-sends/{sendId}/results`. |
| `media:read` | Read media metadata and download media content. |

### Tenant isolation

An API key belongs to one organization and may be limited to some projects (`allowed_projects`; empty means every project of the organization). For every scoped route Crafter checks (`src/middleware/tenantScope.js`):

1. `{orgId}` is the key's organization — otherwise **`404 ORGANIZATION_NOT_FOUND`**.
2. The key may use `{projectId}` — otherwise **`403 PROJECT_ACCESS_DENIED`** (this check runs only for keys with `allowed_projects`).
3. `{projectId}` belongs to that organization — otherwise **`404 PROJECT_NOT_FOUND`**.

Every resource addressed by ID (agent, flow, connector, participant, send, message, media, subscription, template) is then loaded **within that organization and project**. An ID that belongs to another tenant answers **404** with the same code as an ID that does not exist (for example `404 FLOW_NOT_FOUND`), so IDs can't be probed across tenants. List endpoints only return the caller's data.

Two exceptions to "project-scoped":

- **Webhook subscriptions** can be organization-wide (`all_projects: true`). Organization-wide subscriptions are listed, updated and deleted through any project of the organization — but only with a key that is **not** limited by `allowed_projects`. A project-limited key only sees and manages its own project's subscriptions and can't create organization-wide ones (`403 PROJECT_ACCESS_DENIED`).
- The **[public endpoints](#public-endpoints)** have their own authentication (signatures).

### Rate limits

| Endpoints | Limit | Variable |
|---|---|---|
| All scoped endpoints (`/organizations/...`) | 20 requests per second | `CAMPAIGN_API_RATE_PER_SECOND` |
| `POST /connectors/{connectorId}/trigger` | 50 requests per second | `CONNECTOR_TRIGGER_RATE_PER_SECOND` |
| `GET /media/{mediaId}/download` | 120 requests per minute | (fixed) |

Limits are counted per client IP address in fixed one-second windows (one minute for downloads). They are kept in memory per Crafter instance, or in Redis when the deployment runs in production with `REDIS_URL` set. When a limit is exceeded Crafter answers **`429`** with standard `RateLimit-*` headers and a `Retry-After` header. The body of a campaign-API 429 is the plain-text message `Too many requests to the campaign API, please slow down.` (not the JSON error format); the trigger and download limiters answer a JSON object `{ "error", "message", "retryAfter" }`.

### Conventions

- **Content type.** Request bodies are JSON (`Content-Type: application/json`). Responses are JSON except media downloads.
- **Success envelope.** Successful responses are `{ "success": true, "data": ... }`. Some add fields next to `data` (for example `inbound_secret`, `secret`, `duplicate`, `pagination`).
- **IDs** are strings (UUIDs). Event IDs look like `evt_<32 hex characters>`.
- **Timestamps** are ISO 8601 in UTC (`2027-07-15T10:00:00.000Z`).
- **Phone numbers** are returned in E.164 (`+447700900123`). On input Crafter accepts `+44 7700 900123`, `00447700900123`, `447700900123` or `whatsapp:+44…`; anything that doesn't normalise to `+<7–15 digits>` is `400 INVALID_PHONE`.
- **Pagination.** Endpoints that paginate take `limit` and `offset` query parameters (`limit` defaults and maximums are given per endpoint). Event lists use time ranges (`from` inclusive, `to` exclusive) instead of offsets.
- **Secrets** (connector credentials, inbound and webhook signing secrets, WhatsApp tokens) are encrypted at rest and never returned after creation; connector secrets are returned as `"********"` with a `has_<field>: true` flag.

### Errors

Errors use one JSON format (`src/controllers/campaign/helpers.js`):

```json
{
  "error": "The version has validation errors and cannot be published",
  "code": "FLOW_INVALID",
  "details": [
    { "code": "unknown_connector", "message": "Unknown connector \"club_api\"", "node": "consent", "path": "$.nodes[0].check_action" }
  ]
}
```

- `error` — a human-readable message (for `5xx` always `"Internal server error"`).
- `code` — a stable machine code (table below).
- `details` — optional: a list of problems (strings, or objects for flow validation and Mongoose validation `{ path, message }`), or the Meta error for `META_ERROR`.

A request body that fails schema validation in the database layer (for example an enum value or a number out of range) answers `400 VALIDATION_ERROR` with `details: [{ "path": "...", "message": "..." }]`.

**Error codes returned by this API**

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | A required field is missing or a value is invalid. |
| 400 | `PROJECT_REQUIRED` | The route needs a project. |
| 400 | `INVALID_PHONE` | A phone number can't be normalised to E.164. |
| 400 | `LLM_API_KEY_REQUIRED` | No LLM API key in the project, or `llm.api_key_id` is not in the project. |
| 400 | `FLOW_NOT_FOUND` | `flow_id` given to a flow agent is not a flow of this project (as `404` when the flow is addressed in the URL). |
| 400 | `INVALID_DEFINITION` | `definition` is not a JSON object. |
| 400 | `NO_VERSION` | Simulation without a `definition` on a flow that has no version. |
| 400 | `INVALID_CONNECTOR` | Connector configuration problems (listed in `details`). |
| 400 | `INVALID_ACTION` | Connector action problems (listed in `details`). |
| 400 | `INVALID_TEMPLATE` | Template definition problems (listed in `details`). |
| 400 | `WHATSAPP_NOT_CONFIGURED` | The agent has no enabled Meta WhatsApp channel with a WABA ID. |
| 400 | `META_ERROR` | Meta's Graph API refused a template operation (`details` holds Meta's `code`, `message`, `error_subcode`). |
| 400 | `MISSING_TEMPLATE_VARIABLES` | The template needs header/body/button values that were not given (or rendered empty). |
| 400 | `INVALID_SEND` | Outbound send problems (listed in `details`). |
| 400 | `INVALID_AUDIENCE` | Invalid audience filter (preview count). |
| 400 | `INVALID_SCHEDULE` | The next run time of a send can't be computed. |
| 400 | `INVALID_URL` | A webhook subscription URL is not allowed (scheme, private address…). |
| 400 | `PHONE_REQUIRED` | Connector trigger payload without a participant phone. |
| 401 | `API_KEY_REQUIRED`, `INVALID_API_KEY`, `API_KEY_EXPIRED`, `AUTH_FAILED` | See [Authentication](#authentication). |
| 401 | `INVALID_SIGNATURE`, `SIGNATURE_REQUIRED`, `AUTH_REQUIRED` | Connector trigger authentication (see [Connector trigger](#connector-trigger)). |
| 403 | `INSUFFICIENT_PERMISSIONS`, `ACCESS_RESTRICTED` | See [Authentication](#authentication). |
| 403 | `PROJECT_ACCESS_DENIED` | The key is limited to other projects. |
| 403 | `INVALID_LINK` | Signed media download link invalid or expired. |
| 404 | `ORGANIZATION_NOT_FOUND`, `PROJECT_NOT_FOUND` | See [Tenant isolation](#tenant-isolation). |
| 404 | `AGENT_NOT_FOUND`, `FLOW_NOT_FOUND`, `VERSION_NOT_FOUND`, `CONNECTOR_NOT_FOUND`, `ACTION_NOT_FOUND`, `PARTICIPANT_NOT_FOUND`, `TEMPLATE_NOT_FOUND`, `OUTBOUND_SEND_NOT_FOUND`, `OUTBOUND_MESSAGE_NOT_FOUND`, `MEDIA_NOT_FOUND`, `SUBSCRIPTION_NOT_FOUND`, `TRIGGER_NOT_FOUND` | The resource doesn't exist in this organization/project. |
| 404 / 409 / 502 | `MEDIA_UNAVAILABLE` | The media file was never stored and can't be fetched from the provider (404: no provider reference; 409: channel not configured; 502: provider returned nothing). |
| 409 | `AGENT_EXISTS`, `FLOW_EXISTS`, `CONNECTOR_EXISTS`, `TEMPLATE_EXISTS` | Name already used in the project (templates: name + language per agent). |
| 409 | `FLOW_NOT_PUBLISHED` | Activating a flow agent whose flow has no published version. |
| 409 | `NO_PREVIOUS_VERSION` | Rollback with no earlier published version. |
| 409 | `CONNECTOR_IN_USE` | Deleting a connector a published flow version uses. |
| 409 | `PHONE_NUMBER_IN_USE` | The WhatsApp number is connected to another agent. |
| 409 | `TEMPLATE_NOT_APPROVED` | Single send of a template that is not `APPROVED`. |
| 409 | `INVALID_STATE` | The outbound send's status doesn't allow the operation. |
| 410 | `MEDIA_DELETED` | The media file was deleted (retention, delete-after-forward, GDPR). |
| 422 | `FLOW_INVALID` | Publishing a version with validation errors (`details` lists them). |
| 429 | — | Rate limit (see [Rate limits](#rate-limits)). |
| 500 | `INTERNAL_ERROR`, `SCOPE_CHECK_FAILED`, `TRIGGER_FAILED`, `DOWNLOAD_FAILED` | Unexpected server error. |

Every scoped endpoint can also return the authentication, tenant and rate-limit errors above; the per-endpoint error lists below only name the endpoint-specific ones.

### Typical setup

A campaign is configured entirely through this API in this order (it is the sequence the integration tests run):

1. `POST /connectors` — the outside API (for example `club-api-connector.json`); keep the returned `inbound_secret`.
2. `POST /flows` with the definition (for example `flow-photo-contest.json`) → version 1, validated.
3. `POST /flows/{flowId}/versions/1/publish`.
4. `POST /flow-agents` with `flow_id` (and `is_active: false` until the number is connected).
5. `PUT /flow-agents/{agentId}/channels/whatsapp` with the Embedded Signup credentials.
6. `POST /agents/{agentId}/templates` (or `/templates/sync`) for the notification templates; wait for `APPROVED` (`template.status_changed` events).
7. `POST /webhook-subscriptions` for your dashboard or backend; keep the returned `secret`.
8. `POST /flow-agents/{agentId}/activate`.

---
## Flow agents

A **flow agent** (`type: "flow"`) answers its conversations with the deterministic flow engine, from the **published version** of its flow, instead of an LLM. It still needs an LLM API key of the project, used only by `ai_turn` steps of the flow.

**The flow agent object**

| Field | Type | Description |
|---|---|---|
| `id` | string | Agent ID. |
| `name` | string | Unique per project. |
| `description` | string | |
| `type` | string | `"flow"` for agents created here. |
| `is_active` | boolean | Inactive agents don't answer. |
| `flow_id` | string \| null | The flow whose published version runs. |
| `campaign_key` | string \| null | Groups participants across agents of one campaign. When `null`, the agent ID is the campaign key. Participants are unique per organization + project + campaign key + phone, so two tenants using the same campaign key never share participants. |
| `llm` | object | `{ api_key_id, model }` — the project's LLM API key and model used by `ai_turn` steps. |
| `opt_out` | object | Opt-out settings: `enabled` (default `true` for flow agents, `false` for other agents), `keywords`, `payloads`, `confirmation_message`, `opt_in_keywords`, `opt_in_confirmation_message`. Omitted keys use the defaults described in [Opt-out](#opt-out). |
| `gdpr` | object | `{ encrypt_messages: boolean, retention_days: number \| null }`. |
| `whatsapp` | object | Only on list/get and the WhatsApp endpoints: `{ enabled, provider, phone_number, phone_number_id, waba_id, disconnection }`. `disconnection` is `null`, or `{ event, reason, initiated_by, at }` when Meta reported that the business disconnected the number. |
| `created_at`, `updated_at` | string | |

### Create a flow agent

```
POST /organizations/{orgId}/projects/{projectId}/flow-agents
```

**Scopes:** `agents:write`

| Body field | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | string | yes | | Unique in the project. |
| `description` | string | no | `""` | |
| `flow_id` | string | no | `null` | A flow of this project. |
| `campaign_key` | string | no | `null` | See the agent object. |
| `is_active` | boolean | no | **`true`** | Note: creation does **not** check that the flow is published (only `/activate` does). Pass `false` and activate after connecting WhatsApp. |
| `llm.api_key_id` | string | no | the project's first LLM API key | Must be an LLM API key of the project. |
| `llm.model` | string | no | `"gpt-4.1-mini"` | |
| `system_prompt` | string | no | a fixed placeholder | Not used by the flow engine. |
| `opt_out` | object | no | defaults | Keys listed in the agent object. |
| `gdpr` | object | no | `{ encrypt_messages: false, retention_days: null }` | |

**Response:** `201` with the agent (without `whatsapp`).

Example request:

```json
{
  "name": "Photo contest bot",
  "description": "Fernhill Photo Contest — landscape photo entries",
  "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
  "campaign_key": "photo27",
  "is_active": false,
  "llm": { "model": "gpt-4.1-mini" },
  "opt_out": {
    "keywords": ["STOP", "UNSUBSCRIBE", "ARRET"],
    "opt_in_keywords": ["SUBSCRIBE"]
  }
}
```

Example response:

```json
{
  "success": true,
  "data": {
    "id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
    "name": "Photo contest bot",
    "description": "Fernhill Photo Contest — landscape photo entries",
    "type": "flow",
    "is_active": false,
    "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
    "campaign_key": "photo27",
    "llm": { "api_key_id": "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", "model": "gpt-4.1-mini" },
    "opt_out": {
      "enabled": true,
      "keywords": ["STOP", "UNSUBSCRIBE", "ARRET"],
      "confirmation_message": null,
      "opt_in_keywords": ["SUBSCRIBE"],
      "opt_in_confirmation_message": null
    },
    "gdpr": { "encrypt_messages": false, "retention_days": null },
    "created_at": "2027-06-01T09:00:00.000Z",
    "updated_at": "2027-06-01T09:00:00.000Z"
  }
}
```

```bash
curl -sS -X POST "$BASE/flow-agents" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Photo contest bot","flow_id":"9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d","campaign_key":"photo27","is_active":false}'
```

**Errors:** `400 VALIDATION_ERROR` (no `name`), `400 LLM_API_KEY_REQUIRED`, `400 FLOW_NOT_FOUND`, `409 AGENT_EXISTS`.

### List flow agents

```
GET /organizations/{orgId}/projects/{projectId}/flow-agents
```

**Scopes:** `agents:read`, `agents:write`

Returns every agent of type `flow` in the project, newest first, each with its `whatsapp` block (or without it when no channel was ever configured). No pagination.

```json
{
  "success": true,
  "data": [
    {
      "id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
      "name": "Photo contest bot",
      "description": "Fernhill Photo Contest — landscape photo entries",
      "type": "flow",
      "is_active": true,
      "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
      "campaign_key": "photo27",
      "llm": { "api_key_id": "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", "model": "gpt-4.1-mini" },
      "opt_out": { "enabled": true, "confirmation_message": null, "opt_in_confirmation_message": null },
      "gdpr": { "encrypt_messages": false, "retention_days": null },
      "whatsapp": {
        "enabled": true,
        "provider": "meta",
        "phone_number": "+44 20 7946 0001",
        "phone_number_id": "106540352242922",
        "waba_id": "102290129340398",
        "disconnection": null
      },
      "created_at": "2027-06-01T09:00:00.000Z",
      "updated_at": "2027-06-01T09:20:00.000Z"
    }
  ]
}
```

```bash
curl -sS "$BASE/flow-agents" -H "X-API-Key: $KEY"
```

### Get a flow agent

```
GET /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}
```

**Scopes:** `agents:read`, `agents:write`

Returns the agent with its `whatsapp` block, same shape as a list item.

```bash
curl -sS "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5" -H "X-API-Key: $KEY"
```

**Errors:** `404 AGENT_NOT_FOUND`.

> The agent endpoints address agents by ID within the project and don't check `type`; the list only shows `flow` agents.

### Update a flow agent

```
PATCH /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}
```

**Scopes:** `agents:write`

All fields optional: `name`, `description`, `flow_id` (`null` detaches the flow), `campaign_key` (empty → `null`), `llm.api_key_id`, `llm.model`, `gdpr` (merged into the current settings), `opt_out` (only the given keys change). Changing `flow_id` doesn't affect conversations already running: they keep the version they started on.

```json
{ "flow_id": "3c4d5e6f-7a8b-4c9d-8e0f-a1b2c3d4e5f6", "opt_out": { "confirmation_message": { "en-GB": "You won't receive any more messages from the Fernhill Photo Contest.", "fr-FR": "Vous ne recevrez plus de messages du concours photo de Fernhill." } } }
```

**Response:** `200` with the agent (without `whatsapp`).

```bash
curl -sS -X PATCH "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"description":"Photo contest — summer 2027","gdpr":{"retention_days":180}}'
```

**Errors:** `404 AGENT_NOT_FOUND`, `400 FLOW_NOT_FOUND`, `400 LLM_API_KEY_REQUIRED`, `400 VALIDATION_ERROR`.

### Activate or deactivate a flow agent

```
POST /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}/activate
POST /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}/deactivate
```

**Scopes:** `agents:write` · No body.

Activating a flow agent that has a `flow_id` requires the flow to have a published version. **Response:** `200` with the agent (`is_active` changed).

```bash
curl -sS -X POST "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/activate" -H "X-API-Key: $KEY"
```

```json
{ "success": true, "data": { "id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "name": "Photo contest bot", "type": "flow", "is_active": true, "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "campaign_key": "photo27", "llm": { "api_key_id": "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", "model": "gpt-4.1-mini" }, "opt_out": { "enabled": true }, "gdpr": { "encrypt_messages": false, "retention_days": null }, "created_at": "2027-06-01T09:00:00.000Z", "updated_at": "2027-06-01T09:30:00.000Z" } }
```

**Errors:** `404 AGENT_NOT_FOUND`, `409 FLOW_NOT_PUBLISHED` (activate only).

### Duplicate a flow agent

```
POST /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}/duplicate
```

**Scopes:** `agents:write`

Copies an agent to reuse a campaign. By default the flow is copied too: a new flow whose **version 1** is the source's published version (or its latest version when nothing is published). The new version is **not published**, and the new agent is **inactive** and has **no WhatsApp channel**.

| Body field | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | string | yes | | Name of the new agent. |
| `duplicate_flow` | boolean | no | `true` | `false` → the new agent points at the same flow. |
| `flow_name` | string | no | `"<flow name> (copy <date>-<random>)"` | Name of the copied flow. |
| `campaign_key` | string | no | `null` | |

```json
{ "name": "Photo contest bot — Winter", "flow_name": "Photo contest Winter", "campaign_key": "winter27" }
```

**Response:** `201` with the new agent.

```json
{ "success": true, "data": { "id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", "name": "Photo contest bot — Winter", "type": "flow", "is_active": false, "flow_id": "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f7a", "campaign_key": "winter27", "llm": { "api_key_id": "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", "model": "gpt-4.1-mini" }, "opt_out": { "enabled": true }, "gdpr": { "encrypt_messages": false, "retention_days": null }, "created_at": "2027-11-02T10:00:00.000Z", "updated_at": "2027-11-02T10:00:00.000Z" } }
```

```bash
curl -sS -X POST "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/duplicate" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Photo contest bot — Winter","flow_name":"Photo contest Winter","campaign_key":"winter27"}'
```

**Errors:** `404 AGENT_NOT_FOUND`, `400 VALIDATION_ERROR`, `409 AGENT_EXISTS`, `409 FLOW_EXISTS` (when `flow_name` is taken).

### Attach a WhatsApp number

```
PUT /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}/channels/whatsapp
```

**Scopes:** `agents:write`

Connects a WhatsApp Cloud API number (the credentials you get from Meta Embedded Signup and the token exchange). The provider is always `meta`. Calling it again updates the credentials. A number can serve only one agent at a time.

| Body field | Type | Required | Description |
|---|---|---|---|
| `phone_number_id` | string | yes | Meta phone number ID. |
| `waba_id` | string | yes | WhatsApp Business Account ID (template webhooks are routed by it). |
| `access_token` | string | yes | Business token for the number (stored encrypted). |
| `app_secret` | string | no | App secret of the Meta app the number's webhooks come from, when it is not covered by Crafter's `META_APP_SECRET` (see [Meta webhook signature verification](#meta-webhook-signature-verification-crafter-side)). Stored encrypted. |
| `phone_number` | string | no | Display number. |
| `verify_token` | string | no | Only for the legacy per-agent webhook URL. |
| `media_retention_days` | number \| null | no | Delete this agent's stored inbound media after N days (a flow's own `media.retention_days` takes precedence for its conversations). |
| `enabled` | boolean | no | Default `true`. Enabling clears a recorded disconnection. |

Point the Meta app's webhook at the **shared webhook** `https://<crafter-host>/api/v1/channels/webhooks/whatsapp`; Crafter routes each webhook to the agent by `phone_number_id`.

```json
{
  "phone_number_id": "106540352242922",
  "waba_id": "102290129340398",
  "access_token": "EAAG...",
  "app_secret": "4f1c...e9",
  "phone_number": "+44 20 7946 0001"
}
```

**Response:** `200` with the agent including `whatsapp`.

```json
{
  "success": true,
  "data": {
    "id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
    "name": "Photo contest bot",
    "type": "flow",
    "is_active": false,
    "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
    "campaign_key": "photo27",
    "llm": { "api_key_id": "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", "model": "gpt-4.1-mini" },
    "opt_out": { "enabled": true },
    "gdpr": { "encrypt_messages": false, "retention_days": null },
    "whatsapp": {
      "enabled": true,
      "provider": "meta",
      "phone_number": "+44 20 7946 0001",
      "phone_number_id": "106540352242922",
      "waba_id": "102290129340398",
      "disconnection": null
    },
    "created_at": "2027-06-01T09:00:00.000Z",
    "updated_at": "2027-06-01T09:00:00.000Z"
  }
}
```

```bash
curl -sS -X PUT "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/channels/whatsapp" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"phone_number_id":"106540352242922","waba_id":"102290129340398","access_token":"EAAG...","app_secret":"4f1c...e9"}'
```

**Errors:** `404 AGENT_NOT_FOUND`, `400 VALIDATION_ERROR` (missing credential), `409 PHONE_NUMBER_IN_USE` (the message names the other agent when it is in your organization).

### Get the WhatsApp channel

```
GET /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}/channels/whatsapp
```

**Scopes:** `agents:read`, `agents:write`

```json
{ "success": true, "data": { "enabled": true, "provider": "meta", "phone_number": "+44 20 7946 0001", "phone_number_id": "106540352242922", "waba_id": "102290129340398", "disconnection": null } }
```

With no channel configured: `{ "success": true, "data": { "enabled": false } }`.

```bash
curl -sS "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/channels/whatsapp" -H "X-API-Key: $KEY"
```

**Errors:** `404 AGENT_NOT_FOUND`.

### Detach the WhatsApp number

```
DELETE /organizations/{orgId}/projects/{projectId}/flow-agents/{agentId}/channels/whatsapp
```

**Scopes:** `agents:write`

Disables the channel (`whatsapp.enabled = false`); credentials are kept so a later `PUT` can re-enable it. **Response:** `200 { "success": true }`.

```bash
curl -sS -X DELETE "$BASE/flow-agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/channels/whatsapp" -H "X-API-Key: $KEY"
```

**Errors:** `404 AGENT_NOT_FOUND`.

---

## Flows

A **flow** has immutable, numbered **versions**. Every version is validated when it is created; invalid versions are stored with their errors but can't be published. The flow's `published_version` is the one new conversations start on; a running conversation keeps the version it started on, so publishing or rolling back never changes a conversation in progress.

**The flow object**

| Field | Type | Description |
|---|---|---|
| `id` | string | |
| `name` | string | Unique per project. |
| `description` | string | |
| `latest_version` | number | Highest version number created (0 = none). |
| `published_version` | number \| null | Live version. |
| `published_at` | string \| null | |
| `publish_history` | array | Newest first, up to 50: `{ version, published_at, published_by }`. |
| `archived` | boolean | A label only; it doesn't stop agents from using the flow. |
| `created_at`, `updated_at` | string | |

**The version object**

| Field | Type | Description |
|---|---|---|
| `id` | string | Version document ID. |
| `flow_id` | string | |
| `version` | number | 1, 2, 3… |
| `notes` | string | |
| `validation` | object | `{ valid, errors: [...], warnings: [...] }`. Each problem is `{ code, message, node?, path }`. |
| `definition` | object | The flow definition (omitted in version lists). |
| `created_by` | string \| null | `api_key:<key id>` for API-created versions. |
| `created_at` | string | |

Validation **errors** (block publishing) have codes such as `unknown_target`, `unreachable_node`, `missing_transition`, `unknown_connector`, `unknown_action`, `action_not_allowed_for_ai`, `meta_limit_exceeded`, `invalid_jsonpath`, `invalid_template`. **Warnings** (`missing_translation`, `missing_terms_version`, `ai_without_exits`, `unknown_locale`, `limit_may_be_exceeded`) don't block publishing. Connector and action references are checked against the connectors that exist in the project **at validation time**, and again at publish time.

### Validate a definition

```
POST /organizations/{orgId}/projects/{projectId}/flows/validate
```

**Scopes:** `flows:read`, `flows:write`

Validates a definition without storing anything. Body: `{ "definition": { ... } }` (required).

```bash
curl -sS -X POST "$BASE/flows/validate" -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d "{\"definition\": $(cat docs/examples/campaign/flow-photo-contest.json)}"
```

Response (here the project has no `club_api` connector yet):

```json
{
  "success": true,
  "data": {
    "valid": false,
    "errors": [
      { "code": "unknown_connector", "message": "Unknown connector \"club_api\"", "node": "consent", "path": "$.nodes[0].check_action" },
      { "code": "unknown_connector", "message": "Unknown connector \"club_api\"", "node": "consent", "path": "$.nodes[0].record_action" },
      { "code": "unknown_connector", "message": "Unknown connector \"club_api\"", "node": "submit_entry", "path": "$.nodes[4]" },
      { "code": "unknown_connector", "message": "Unknown connector \"club_api\"", "node": "fetch_entries", "path": "$.nodes[10]" }
    ],
    "warnings": []
  }
}
```

**Errors:** `400 VALIDATION_ERROR` (no `definition`).

### Create a flow

```
POST /organizations/{orgId}/projects/{projectId}/flows
```

**Scopes:** `flows:write`

| Body field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Unique in the project. |
| `description` | string | no | |
| `definition` | object | no | When given, version 1 is created (validated, not published). |
| `notes` | string | no | Notes of version 1. |

**Response:** `201` with the flow plus `version` (the created version, or `null`).

```bash
curl -sS -X POST "$BASE/flows" -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d "{\"name\":\"Photo contest\",\"notes\":\"First version\",\"definition\": $(cat docs/examples/campaign/flow-photo-contest.json)}"
```

```json
{
  "success": true,
  "data": {
    "id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
    "name": "Photo contest",
    "description": "",
    "latest_version": 1,
    "published_version": null,
    "published_at": null,
    "publish_history": [],
    "archived": false,
    "created_at": "2027-06-01T08:50:00.000Z",
    "updated_at": "2027-06-01T08:50:00.000Z",
    "version": {
      "id": "2a7c9e1b-3d5f-4b6a-8c9d-0e1f2a3b4c5d",
      "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
      "version": 1,
      "notes": "First version",
      "validation": { "valid": true, "errors": [], "warnings": [] },
      "definition": { "schema_version": 1, "name": "Photo contest", "default_locale": "en-GB", "start_node": "consent", "nodes": ["…the full definition…"] },
      "created_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9",
      "created_at": "2027-06-01T08:50:00.000Z"
    }
  }
}
```

**Errors:** `400 VALIDATION_ERROR`, `400 INVALID_DEFINITION`, `409 FLOW_EXISTS`.

### List flows

```
GET /organizations/{orgId}/projects/{projectId}/flows?limit=50&offset=0
```

**Scopes:** `flows:read`, `flows:write`

Newest first. `limit` default 50, max 200. Returns flow objects.

```bash
curl -sS "$BASE/flows?limit=20" -H "X-API-Key: $KEY"
```

```json
{ "success": true, "data": [ { "id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "name": "Photo contest", "description": "", "latest_version": 2, "published_version": 2, "published_at": "2027-06-10T08:00:00.000Z", "publish_history": [ { "version": 2, "published_at": "2027-06-10T08:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" }, { "version": 1, "published_at": "2027-06-01T09:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" } ], "archived": false, "created_at": "2027-06-01T08:50:00.000Z", "updated_at": "2027-06-10T08:00:00.000Z" } ] }
```

### Get a flow

```
GET /organizations/{orgId}/projects/{projectId}/flows/{flowId}
```

**Scopes:** `flows:read`, `flows:write`

The flow plus `agents`: the agents of the project that use it (`{ id, name, is_active }`).

```json
{ "success": true, "data": { "id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "name": "Photo contest", "description": "", "latest_version": 2, "published_version": 2, "published_at": "2027-06-10T08:00:00.000Z", "publish_history": [ { "version": 2, "published_at": "2027-06-10T08:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" } ], "archived": false, "created_at": "2027-06-01T08:50:00.000Z", "updated_at": "2027-06-10T08:00:00.000Z", "agents": [ { "id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "name": "Photo contest bot", "is_active": true } ] } }
```

```bash
curl -sS "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d" -H "X-API-Key: $KEY"
```

**Errors:** `404 FLOW_NOT_FOUND`.

### Update a flow

```
PATCH /organizations/{orgId}/projects/{projectId}/flows/{flowId}
```

**Scopes:** `flows:write`

Body (all optional): `name`, `description`, `archived` (boolean). The definition is changed by creating a version. **Response:** `200` with the flow.

```bash
curl -sS -X PATCH "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"description":"Summer 2027 photo contest"}'
```

**Errors:** `404 FLOW_NOT_FOUND`, `400 VALIDATION_ERROR`.

### Create a version

```
POST /organizations/{orgId}/projects/{projectId}/flows/{flowId}/versions
```

**Scopes:** `flows:write`

| Body field | Type | Required | Default | Description |
|---|---|---|---|---|
| `definition` | object | yes | | The full flow definition. |
| `notes` | string | no | `""` | |
| `publish` | boolean | no | `false` | Publish right away if the version is valid. |

The version is always stored (with its validation result). With `publish: true` and an invalid version the response is **`422 FLOW_INVALID`** with the errors in `details` — the version exists anyway and can be fixed by creating another one.

**Response:** `201` with the version plus `published` (the flow object after publishing, or `null`).

```bash
curl -sS -X POST "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d/versions" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d "{\"notes\":\"New FAQ\",\"publish\":true,\"definition\": $(cat docs/examples/campaign/flow-photo-contest.json)}"
```

```json
{
  "success": true,
  "data": {
    "id": "6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e",
    "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
    "version": 2,
    "notes": "New FAQ",
    "validation": { "valid": true, "errors": [], "warnings": [] },
    "definition": { "schema_version": 1, "name": "Photo contest", "start_node": "consent", "nodes": ["…"] },
    "created_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9",
    "created_at": "2027-06-10T08:00:00.000Z",
    "published": {
      "id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
      "name": "Photo contest",
      "description": "",
      "latest_version": 2,
      "published_version": 2,
      "published_at": "2027-06-10T08:00:00.000Z",
      "publish_history": [
        { "version": 2, "published_at": "2027-06-10T08:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" },
        { "version": 1, "published_at": "2027-06-01T09:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" }
      ],
      "archived": false,
      "created_at": "2027-06-01T08:50:00.000Z",
      "updated_at": "2027-06-10T08:00:00.000Z"
    }
  }
}
```

**Errors:** `404 FLOW_NOT_FOUND`, `400 VALIDATION_ERROR` (no `definition`), `400 INVALID_DEFINITION`, `422 FLOW_INVALID`.

### List versions

```
GET /organizations/{orgId}/projects/{projectId}/flows/{flowId}/versions
```

**Scopes:** `flows:read`, `flows:write`

All versions, newest first, **without** `definition`. No pagination.

```json
{ "success": true, "data": [ { "id": "6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e", "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "version": 2, "notes": "New FAQ", "validation": { "valid": true, "errors": [], "warnings": [] }, "created_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9", "created_at": "2027-06-10T08:00:00.000Z" }, { "id": "2a7c9e1b-3d5f-4b6a-8c9d-0e1f2a3b4c5d", "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "version": 1, "notes": "First version", "validation": { "valid": true, "errors": [], "warnings": [] }, "created_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9", "created_at": "2027-06-01T08:50:00.000Z" } ] }
```

```bash
curl -sS "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d/versions" -H "X-API-Key: $KEY"
```

**Errors:** `404 FLOW_NOT_FOUND`.

### Get a version

```
GET /organizations/{orgId}/projects/{projectId}/flows/{flowId}/versions/{version}
```

**Scopes:** `flows:read`, `flows:write`

`{version}` is the version number. Returns the version object **with** `definition`.

```bash
curl -sS "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d/versions/1" -H "X-API-Key: $KEY"
```

**Errors:** `404 FLOW_NOT_FOUND`, `404 VERSION_NOT_FOUND`.

### Publish a version

```
POST /organizations/{orgId}/projects/{projectId}/flows/{flowId}/versions/{version}/publish
```

**Scopes:** `flows:write` · No body.

Re-validates the version against the project's **current** connectors (the stored validation result is updated), then makes it the published version and adds it to `publish_history`. **Response:** `200` with the flow.

```bash
curl -sS -X POST "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d/versions/1/publish" -H "X-API-Key: $KEY"
```

```json
{ "success": true, "data": { "id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "name": "Photo contest", "description": "", "latest_version": 1, "published_version": 1, "published_at": "2027-06-01T09:00:00.000Z", "publish_history": [ { "version": 1, "published_at": "2027-06-01T09:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" } ], "archived": false, "created_at": "2027-06-01T08:50:00.000Z", "updated_at": "2027-06-01T09:00:00.000Z" } }
```

Publishing an invalid version:

```json
{
  "error": "The version has validation errors and cannot be published",
  "code": "FLOW_INVALID",
  "details": [
    { "code": "unreachable_node", "message": "Node \"orphan\" can't be reached from start_node or a global keyword", "node": "orphan", "path": "$.nodes[19]" }
  ]
}
```

**Errors:** `404 FLOW_NOT_FOUND`, `404 VERSION_NOT_FOUND`, `422 FLOW_INVALID`.

### Roll back

```
POST /organizations/{orgId}/projects/{projectId}/flows/{flowId}/rollback
```

**Scopes:** `flows:write`

Body (optional): `{ "to_version": 1 }`. Without `to_version`, Crafter publishes the most recent entry of `publish_history` whose version differs from the current one. Rollback is a publish: the target is re-validated and the rollback is added to `publish_history`. **Response:** `200` with the flow.

```bash
curl -sS -X POST "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d/rollback" -H "X-API-Key: $KEY"
```

```json
{ "success": true, "data": { "id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "name": "Photo contest", "latest_version": 2, "published_version": 1, "published_at": "2027-06-11T07:00:00.000Z", "publish_history": [ { "version": 1, "published_at": "2027-06-11T07:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" }, { "version": 2, "published_at": "2027-06-10T08:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" }, { "version": 1, "published_at": "2027-06-01T09:00:00.000Z", "published_by": "api_key:5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9" } ], "archived": false, "description": "", "created_at": "2027-06-01T08:50:00.000Z", "updated_at": "2027-06-11T07:00:00.000Z" } }
```

**Errors:** `404 FLOW_NOT_FOUND`, `404 VERSION_NOT_FOUND`, `409 NO_PREVIOUS_VERSION`, `422 FLOW_INVALID`.

### Simulate a flow

```
POST /organizations/{orgId}/projects/{projectId}/flows/{flowId}/simulate
```

**Scopes:** `flows:write`

Runs the flow against scripted inputs **without WhatsApp** and returns what it would send, step by step. Nothing is stored, no events are emitted and no participant is created. Connector calls are mocked unless `live_connectors` is `true`.

| Body field | Type | Required | Default | Description |
|---|---|---|---|---|
| `definition` | object | no | | Simulate this definition instead of a stored version. |
| `version` | number | no | published, else latest | Stored version to simulate (when no `definition`). |
| `inputs` | array | yes | | Up to 200 inputs, in order. Each is one of: `{ "text": "..." }`, `{ "choice": "<button/row id>", "title"?: "..." }`, `{ "media": { "type", "mime_type", "file_size", "filename" } \| [ ... ], "caption"?: "..." }`, `{ "wait_minutes": N }` (advances the clock, e.g. to test session expiry). Any other object is a "start" input. |
| `participant` | object | no | | `{ phone (default "+447700900000"), profile_name, locale, consent, variables, document_counts }`. |
| `connector_mocks` | object | no | `{}` | `{ "<connector>.<action>": reply \| [reply, reply, …] }`. A reply is `{ status?: 200, data?: {...}, outputs?: {...} }` or `{ error: "timeout" }`. With a list, the n-th call gets the n-th reply (the last one repeats). Without a mock a call succeeds with `200 {}`. The connector's `success_statuses`, `error_mapping` and `response_mapping` are applied to mocked replies when the connector exists. |
| `live_connectors` | boolean | no | `false` | Call the real outside APIs (the connectors must exist; files sent are a dummy PDF). |
| `ai_replies` | array | no | | Scripted `ai_turn` results `[{ "reply": "...", "exit": "<exit id>" \| null }]`, used in order. |
| `agent_id` | string | no | | Run `ai_turn` steps with this agent's LLM (ignored when `ai_replies` is given). Without both, AI steps answer a placeholder text. |
| `now` | string | no | current time | Simulated clock (campaign schedule, session expiry). |

**Response:** `200`:

| Field | Description |
|---|---|
| `validation` | Validation result of the simulated definition. |
| `transcript[]` | One entry per input (except `wait_minutes`): `input`, `messages[]` (each outgoing message plus `text_preview` and `limit_problems` — WhatsApp limit violations after variables are filled in), `node` (current node after the input), `awaiting`, `status`, `events[]` (`{ type, ...data }`, see [Event reference](#event-reference)), `effects`, `documents[]`, `handoff`. `effects` lists the participant changes the runtime would apply: `consent` (the terms consent recorded: `{ terms_version, source, node_id }`), `marketing` (the marketing consent recorded: `{ value, version, source, mode, node_id }`) and `marketing_asked` (a consent gate offered marketing). When the marketing consent changes, `events[]` also includes the `consent.marketing_changed` event the runtime would emit (the flow ID in `source` is `simulation`). |
| `final` | `{ node, status, locale, variables, participant, ai }` after the last input. |
| `connector_calls[]` | `{ node, connector, action, inputs, status, branch, outputs, mocked? }` for every connector call. |

Example request (the photo contest flow, abridged response):

```json
{
  "now": "2027-07-15T10:00:00Z",
  "participant": { "phone": "+447700900456" },
  "inputs": [
    { "text": "hi" },
    { "choice": "accept_terms" },
    { "choice": "send_entry" },
    { "media": { "type": "image", "mime_type": "image/jpeg" } }
  ],
  "connector_mocks": {
    "club_api.check_consent": { "status": 404, "data": { "accepted": false } },
    "club_api.submit_document": { "status": 201, "data": { "id": "DOC-77", "status": "pending" } }
  }
}
```

```json
{
  "success": true,
  "data": {
    "validation": { "valid": true, "errors": [], "warnings": [] },
    "transcript": [
      {
        "input": { "text": "hi" },
        "messages": [
          {
            "type": "buttons",
            "body": "Hi! 👋 Welcome to the Fernhill Photo Contest.\n\nTo take part, please accept the contest rules and the privacy policy: https://fernhill.example/contest/rules",
            "buttons": [ { "id": "accept_terms", "title": "I accept" }, { "id": "decline_terms", "title": "No thanks" } ],
            "node": "consent",
            "text_preview": "Hi! 👋 Welcome to the Fernhill Photo Contest.\n\nTo take part, please accept the contest rules and the privacy policy: https://fernhill.example/contest/rules\n• I accept\n• No thanks",
            "limit_problems": []
          }
        ],
        "node": "consent",
        "awaiting": "consent",
        "status": "active",
        "events": [
          { "type": "flow.started", "start_node": "consent", "reason": "new" },
          { "type": "flow.node_entered", "node": "consent", "node_type": "consent_gate", "tag": null },
          { "type": "api_call.succeeded", "node": "consent", "connector": "club_api", "action": "check_consent", "status": 404, "branch": "success", "result": { "consent_accepted": false }, "error": null }
        ],
        "effects": { "consent": null, "marketing": null, "marketing_asked": false },
        "documents": [],
        "handoff": null
      },
      {
        "input": { "choice": "accept_terms" }, "node": "main_menu", "messages": ["…"], "events": ["…consent.accepted…"],
        "effects": { "consent": { "terms_version": "2027-05", "source": "flow", "node_id": "consent" }, "marketing": null, "marketing_asked": false }
      },
      { "input": { "choice": "send_entry" }, "node": "ask_entry", "messages": ["…"], "events": ["…"] },
      {
        "input": { "media": { "type": "image", "mime_type": "image/jpeg" } },
        "messages": [
          { "type": "text", "text": "✅ Photo received (ref. DOC-77). The judges will review it and we'll let you know once it's approved.", "node": "entry_ok", "text_preview": "✅ Photo received (ref. DOC-77). The judges will review it and we'll let you know once it's approved.", "limit_problems": [] },
          { "type": "buttons", "body": "Want to send another?", "buttons": [ { "id": "send_another", "title": "Send another" }, { "id": "back_menu", "title": "Main menu" } ], "node": "after_submit", "text_preview": "Want to send another?\n• Send another\n• Main menu", "limit_problems": [] }
        ],
        "node": "after_submit",
        "awaiting": "choice",
        "status": "active",
        "events": ["…media.received, api_call.succeeded, flow.node_entered…"],
        "documents": [ { "media_id": "00000000-0000-4000-8000-000000000001", "external_ref": "DOC-77", "status": "pending", "data": { "document_ref": "DOC-77", "document_status": "pending" }, "node_id": "submit_entry" } ],
        "handoff": null
      }
    ],
    "final": {
      "node": "after_submit",
      "status": "active",
      "locale": "en-GB",
      "variables": {
        "entry": { "media_id": "00000000-0000-4000-8000-000000000001", "type": "image", "mime_type": "image/jpeg", "filename": null, "size": 120000 },
        "document_ref": "DOC-77",
        "document_status": "pending"
      },
      "participant": { "phone": "+447700900456", "profile_name": "Simulated participant", "locale": "en-GB", "consent": { "terms_version": "2027-05", "terms_accepted_at": "2027-07-15T10:00:01.000Z" }, "variables": {}, "document_counts": { "total": 1, "validated": 0, "pending": 1, "rejected": 0 } },
      "ai": null
    },
    "connector_calls": [
      { "node": "consent", "connector": "club_api", "action": "check_consent", "inputs": { "phone": "+447700900456" }, "status": 404, "branch": "success", "outputs": { "consent_accepted": false }, "mocked": true },
      { "node": "consent", "connector": "club_api", "action": "record_consent", "inputs": { "phone": "+447700900456", "terms_version": "2027-05" }, "status": 200, "branch": "success", "outputs": {}, "mocked": true },
      { "node": "submit_entry", "connector": "club_api", "action": "submit_document", "inputs": { "phone": "+447700900456", "file": "00000000-0000-4000-8000-000000000001", "campaign": "PHOTO27", "kind": "contest_entry" }, "status": 201, "branch": "success", "outputs": { "document_ref": "DOC-77", "document_status": "pending" }, "mocked": true }
    ]
  }
}
```

```bash
curl -sS -X POST "$BASE/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d/simulate" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d @simulate-request.json
```

**Errors:** `404 FLOW_NOT_FOUND`, `404 VERSION_NOT_FOUND`, `400 NO_VERSION`, `400 VALIDATION_ERROR` (`inputs` missing, not an array, or more than 200), `404 AGENT_NOT_FOUND` (`agent_id`).

---
## Connectors

A **connector** describes an outside API once per project — base URL, authentication and named **actions** — so flows can call it from `api_call` steps (and consent checks), `ai_turn` steps can use allowed actions as tools, and outbound sends can fetch per-recipient values just in time. A connector can also accept **inbound triggers** from the outside system (see [Connector trigger](#connector-trigger)).

The example connector [`club-api-connector.json`](examples/campaign/club-api-connector.json) uses OAuth2 client credentials, a multipart file upload with error mapping, AI tools and an inbound mapping.

**Connector fields**

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | | Required. Unique per project. Flows reference connectors by name or ID. |
| `description` | string | `""` | |
| `base_url` | string | | Required. `https://` (plain `http://` only with `ALLOW_INSECURE_HTTP_ENDPOINTS=true`), no credentials in the URL. Requests to hosts that resolve to private or reserved addresses are refused at call time unless `CONNECTOR_ALLOW_PRIVATE_NETWORKS=true`. |
| `default_headers` | object | `{}` | Sent with every action; values may use `{{input}}` templates. |
| `timeout_ms` | number | `10000` | 100–120000. |
| `retry` | object | `{ max_attempts: 2, backoff_ms: 500 }` | `max_attempts` 1–10, `backoff_ms` 0–60000. |
| `tls` | object | `{ allow_insecure: false, reason: null }` | Certificates are always verified unless `allow_insecure: true` **with** a `reason`. |
| `auth` | object | `{ type: "none" }` | See below. |
| `actions` | array | `[]` | See below. Names must be unique. |
| `inbound` | object | disabled | See [Connector trigger](#connector-trigger). |

**Authentication (`auth.type`)**

| Type | Fields |
|---|---|
| `none` | — |
| `api_key` | `key_name` (required), `key_location` (`header` default \| `query`), `key_value` (secret). |
| `bearer` | `token` (secret), `header_name` (default `Authorization`), `header_scheme` (default `Bearer`). |
| `basic` | `username`, `password` (secret). |
| `oauth2_client_credentials` | `token_url` and `client_id` (required), `client_secret` (secret), `scope`, `audience`, `client_auth` (`body` default \| `basic`), `extra_params` (object added to the token request), `header_name`, `header_scheme`. |
| `jwt` | Signs a JWT with `jwt_algorithm` (`HS256` default, `HS384`, `HS512`, `RS256`, `RS384`, `RS512`, `ES256`) using `secret` (HS\*) or `private_key` (PEM, RS\*/ES\*), with `iss`/`sub`/`aud` from `issuer`/`subject`/`jwt_audience`, `exp` from `ttl_seconds` (default 300), a random `jti`, optional `key_id` (JWT `kid`) and extra `claims`. Used directly as the bearer token, or with `jwt_exchange: true` exchanged at `token_url` (RFC 7523 `jwt-bearer` grant; then `token_url` is required). |

Machine tokens (`oauth2_client_credentials`, `jwt`) are cached in memory and in the database (encrypted), shared between instances, refreshed 60 s before they expire, and refreshed once immediately when the API answers `401`. Concurrent requests share one token fetch. A token response without `expires_in` is cached for 3600 s.

Secret fields — `key_value`, `token`, `password`, `client_secret`, `secret`, `private_key` and `inbound.secret` — are encrypted on save and returned as `"********"` with `has_<field>: true`. On update, sending `"********"` or leaving a secret out keeps the stored value.

**Action fields**

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | | `[a-zA-Z0-9_.-]{1,64}`. |
| `description` | string | `""` | |
| `method` | string | `GET` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`. |
| `path` | string | | Required. Relative to `base_url`; `{param}` placeholders are filled from inputs (URL-encoded; a missing one is a `validation` error). |
| `query` | object | `{}` | Values may use `{{input}}` templates; empty values are dropped. |
| `headers` | object | `{}` | |
| `body` | any | `null` | JSON template with `{{input}}` placeholders. With `body_type: json` and no `body`, all inputs are sent (except the file input). For `multipart`, the non-file fields. |
| `body_type` | string | `json` | `none`, `json`, `form`, `multipart`, `raw`. `GET` and `DELETE` never send a body. |
| `file` | object | | `{ input, field_name: "file", filename }` — send a stored media file: `input` names the input holding the media ID; `multipart` puts it in `field_name`, `raw` sends it as the whole body. `filename` is a template (default: the stored filename). Requires `body_type` `multipart` or `raw`. |
| `inputs` | array | `[]` | `{ name, type: string\|number\|boolean\|object\|media, required, description }`. Missing required inputs are a `validation` error. |
| `response_mapping` | object | `{}` | `{ variable: "$.json.path" }` applied to the JSON reply → the action's outputs (flow variables). |
| `success_statuses` | number[] | 2xx | Statuses that count as success (e.g. `[200, 404]`). |
| `error_mapping` | array | `[]` | First match wins: `{ when: { status: [409] } \| { status_range: [500, 599] } \| { path, equals \| in \| exists }, branch: "<name>", response_mapping? }` → the flow takes `branches.<name>`. |
| `timeout_ms` | number | connector's | 100–120000. |
| `retry` | object | connector's | `{ max_attempts (1–10), backoff_ms (0–60000), retry_on }`. `retry_on` lists statuses and `"timeout"` / `"network"`; default `[429, 502, 503, 504, "timeout", "network"]`. |
| `ai_tool` | object | `{ enabled: false }` | `{ enabled, description }` — whether `ai_turn` steps may use the action as a tool. Actions that send a file can never be AI tools. |

**How an action call behaves.** Delay between attempts is `backoff_ms × 2^(attempt−1)` plus up to `backoff_ms` of jitter, or the reply's `Retry-After` (seconds, at most 30 s). Redirects are not followed. Replies over 5 MB are refused. The result has a **branch**: `success`, an `error_mapping` branch, `timeout`, or `error`; `error.type` is one of `http`, `timeout`, `network`, `auth`, `validation`, `unsafe_url`, `mapped`, `mapping`. Calls from flow `api_call` steps carry an `Idempotency-Key` header (see [Connector calls](#connector-calls)).

**Health.** Every call made by a flow or the test endpoint updates the connector's `health`: `healthy` after a success (or a reply that shows the API is up: a mapped business error or any status below 500 other than 429), `degraded` after a failure, `failing` after 3 consecutive failures. Changes into or out of `failing` (and the first change from `unknown`) emit `connector.health_changed`.

### Create a connector

```
POST /organizations/{orgId}/projects/{projectId}/connectors
```

**Scopes:** `connectors:write`

Body: the connector fields above (`name` and `base_url` required). If `inbound.enabled` is `true`, Crafter generates the inbound signing secret (or uses `inbound.secret` when you pass one) and returns it **once** as `inbound_secret`.

**Response:** `201` `{ success, data: <connector>, inbound_secret? }`.

```bash
curl -sS -X POST "$BASE/connectors" -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d @docs/examples/campaign/club-api-connector.json
```

Response (abridged to two actions):

```json
{
  "success": true,
  "data": {
    "_id": "5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81",
    "id": "5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81",
    "organization": "ORG_ID",
    "project": "PROJECT_ID",
    "name": "club_api",
    "description": "Example members API of a fictional hiking club (photo entries, consent, points, challenge progress). Machine credentials: OAuth2 client credentials, JWT access tokens.",
    "base_url": "https://api.fernhill.example/v1",
    "default_headers": {},
    "timeout_ms": 10000,
    "retry": { "max_attempts": 3, "backoff_ms": 500 },
    "tls": { "allow_insecure": false, "reason": null },
    "auth": {
      "type": "oauth2_client_credentials",
      "token_url": "https://api.fernhill.example/oauth/token",
      "client_id": "crafter-flows",
      "client_secret": "********",
      "has_client_secret": true,
      "scope": "documents:write members:read",
      "client_auth": "basic",
      "key_location": "header",
      "jwt_algorithm": "HS256",
      "ttl_seconds": 300,
      "jwt_exchange": false,
      "header_name": "Authorization",
      "header_scheme": "Bearer"
    },
    "actions": [
      {
        "name": "check_consent",
        "description": "Whether the member already accepted the current rules",
        "method": "GET",
        "path": "/members/{phone}/consent",
        "query": {},
        "headers": {},
        "body": null,
        "body_type": "json",
        "file": { "input": null, "field_name": "file", "filename": null },
        "inputs": [ { "name": "phone", "type": "string", "required": true, "description": "" } ],
        "response_mapping": { "consent_accepted": "$.accepted", "consent_version": "$.terms_version" },
        "success_statuses": [200, 404],
        "error_mapping": [],
        "timeout_ms": null,
        "retry": { "max_attempts": null, "backoff_ms": null },
        "ai_tool": { "enabled": false, "description": "" }
      },
      {
        "name": "submit_document",
        "description": "Upload a photo (contest entry or trail check-in) for review",
        "method": "POST",
        "path": "/members/{phone}/documents",
        "query": {},
        "headers": {},
        "body": { "campaign": "{{campaign}}", "kind": "{{kind}}" },
        "body_type": "multipart",
        "file": { "input": "file", "field_name": "file", "filename": null },
        "inputs": [
          { "name": "phone", "type": "string", "required": true, "description": "" },
          { "name": "file", "type": "media", "required": true, "description": "" },
          { "name": "campaign", "type": "string", "required": true, "description": "" },
          { "name": "kind", "type": "string", "required": true, "description": "" }
        ],
        "response_mapping": { "document_ref": "$.id", "document_status": "$.status" },
        "error_mapping": [
          { "when": { "status": [409] }, "branch": "duplicate" },
          { "when": { "status": [422], "path": "$.code", "equals": "UNREADABLE" }, "branch": "unreadable" }
        ],
        "timeout_ms": 20000,
        "retry": { "max_attempts": 2, "backoff_ms": 1000, "retry_on": [502, 503, 504, "network"] },
        "ai_tool": { "enabled": false, "description": "" }
      }
    ],
    "inbound": {
      "enabled": true,
      "secret": "********",
      "has_secret": true,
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
    },
    "health": { "status": "unknown", "last_success_at": null, "last_error_at": null, "last_error": null, "last_status_code": null, "last_latency_ms": null, "last_action": null, "consecutive_failures": 0, "checked_at": null },
    "created_at": "2027-06-01T08:40:00.000Z",
    "updated_at": "2027-06-01T08:40:00.000Z"
  },
  "inbound_secret": "whsec_3f9a0c1d2e4b5a6978c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4"
}
```

**Errors:** `400 VALIDATION_ERROR` (missing `name`/`base_url`, or a value out of range), `400 INVALID_CONNECTOR` (`details` lists problems such as `base_url: Plain http URLs are not allowed…`, `auth.key_name is required for api_key`, `auth.token_url and auth.client_id are required for oauth2_client_credentials`, `tls.allow_insecure needs tls.reason (documented exception)`, `actions.<name>: …`, `action names must be unique`, `inbound.mapping.<key>: <JSONPath error>`), `409 CONNECTOR_EXISTS`.

### List connectors

```
GET /organizations/{orgId}/projects/{projectId}/connectors?limit=50&offset=0
```

**Scopes:** `connectors:read`, `connectors:write`

Newest first; `limit` default 50, max 200. Returns connector objects (secrets masked).

```bash
curl -sS "$BASE/connectors" -H "X-API-Key: $KEY"
```

```json
{ "success": true, "data": [ { "_id": "5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81", "id": "5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81", "name": "club_api", "base_url": "https://api.fernhill.example/v1", "auth": { "type": "oauth2_client_credentials", "client_id": "crafter-flows", "client_secret": "********", "has_client_secret": true }, "actions": ["…"], "inbound": { "enabled": true, "secret": "********", "has_secret": true, "allow_api_key": false, "mapping": { "event": "$.event" } }, "health": { "status": "healthy", "consecutive_failures": 0 }, "created_at": "2027-06-01T08:40:00.000Z", "updated_at": "2027-06-15T12:00:00.000Z" } ] }
```

### Get a connector

```
GET /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}
```

**Scopes:** `connectors:read`, `connectors:write`

Returns the connector object (same shape as on create, without `inbound_secret`).

```bash
curl -sS "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81" -H "X-API-Key: $KEY"
```

**Errors:** `404 CONNECTOR_NOT_FOUND`.

### Update a connector

```
PATCH /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}
```

**Scopes:** `connectors:write`

Body: any connector fields. Top-level fields are replaced (`actions` replaces the whole list). `auth` is **merged** into the stored auth (masked or omitted secrets are kept; `null` clears a secret); changing `auth` drops the cached machine token. `inbound` is merged into the stored settings, but `inbound.secret` can't be changed here — use [rotate-secret](#rotate-the-inbound-secret). Enabling the trigger (`inbound.enabled: true`) on a connector that has no secret yet generates one and returns it **once** as `inbound_secret`. **Response:** `200` with the connector.

```json
{ "timeout_ms": 15000, "auth": { "client_secret": "new-client-secret" } }
```

```bash
curl -sS -X PATCH "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"timeout_ms":15000,"auth":{"client_secret":"new-client-secret"}}'
```

**Errors:** `404 CONNECTOR_NOT_FOUND`, `400 INVALID_CONNECTOR`, `400 VALIDATION_ERROR`.

### Delete a connector

```
DELETE /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}
```

**Scopes:** `connectors:write`

Refused while the **published** version of any flow in the project references the connector (by ID, or by name in a `"connector"` field). Unpublished versions and outbound sends' `jit.connector_id` are not checked. **Response:** `200 { "success": true }`.

```bash
curl -sS -X DELETE "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81" -H "X-API-Key: $KEY"
```

```json
{ "error": "Flow \"Photo contest\" (published v2) uses this connector", "code": "CONNECTOR_IN_USE" }
```

**Errors:** `404 CONNECTOR_NOT_FOUND`, `409 CONNECTOR_IN_USE`.

### Create or replace an action

```
PUT /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}/actions/{actionName}
```

**Scopes:** `connectors:write`

Body: the action fields (the name comes from the URL). Replaces the action with that name or adds it. **Response:** `200` with the stored action.

```json
{
  "method": "GET",
  "path": "/members/{phone}/status",
  "description": "Club points and goal of the member",
  "inputs": [ { "name": "phone", "type": "string", "required": true } ],
  "response_mapping": { "points": "$.points", "goal": "$.goal", "documents_validated": "$.documents.validated", "documents_pending": "$.documents.pending" },
  "ai_tool": { "enabled": true, "description": "Get the member's club points, goal and how many photos are approved or pending." }
}
```

```json
{ "success": true, "data": { "name": "get_status", "description": "Club points and goal of the member", "method": "GET", "path": "/members/{phone}/status", "query": {}, "headers": {}, "body": null, "body_type": "json", "file": { "input": null, "field_name": "file", "filename": null }, "inputs": [ { "name": "phone", "type": "string", "required": true, "description": "" } ], "response_mapping": { "points": "$.points", "goal": "$.goal", "documents_validated": "$.documents.validated", "documents_pending": "$.documents.pending" }, "error_mapping": [], "timeout_ms": null, "retry": { "max_attempts": null, "backoff_ms": null }, "ai_tool": { "enabled": true, "description": "Get the member's club points, goal and how many photos are approved or pending." } } }
```

```bash
curl -sS -X PUT "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/actions/get_status" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d @get_status.json
```

**Errors:** `404 CONNECTOR_NOT_FOUND`, `400 INVALID_ACTION` (`details`: `name must match [a-zA-Z0-9_.-]{1,64}`, `path is required`, `raw body_type needs file.input`, `file.input needs body_type multipart or raw`, `response_mapping.<var>: <JSONPath error>`, `actions that send a file cannot be AI tools`), `400 VALIDATION_ERROR`.

### Delete an action

```
DELETE /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}/actions/{actionName}
```

**Scopes:** `connectors:write` · **Response:** `200 { "success": true }`. Flows that use the action fail validation from then on.

```bash
curl -sS -X DELETE "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/actions/get_status" -H "X-API-Key: $KEY"
```

**Errors:** `404 CONNECTOR_NOT_FOUND`, `404 ACTION_NOT_FOUND`.

### Test an action

```
POST /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}/actions/{actionName}/test
```

**Scopes:** `connectors:write`

Calls the action with sample inputs (or only builds the request). Files come from `sample_file`, never from participants' media. A real call records connector health.

| Body field | Type | Default | Description |
|---|---|---|---|
| `inputs` | object | `{}` | Action inputs. |
| `send` | boolean | `true` | `false` → preview: build the request (URL, masked headers) without calling the API. |
| `sample_file` | object | | `{ content_base64, mime_type, filename }` for actions that send a file. |
| `refresh_token` | boolean | `false` | Fetch a new machine token first. |

**Response:** `200` — the call result plus `auth`. The HTTP status is `200` even when the outside API failed; look at `ok`, `branch` and `error`.

| Field | Description |
|---|---|
| `ok` | Success. |
| `branch` | `success`, `error`, `timeout`, an `error_mapping` branch, or `preview`. |
| `status` | HTTP status of the reply (`null` on timeout/network error). |
| `data` | Parsed reply. |
| `outputs` | `response_mapping` applied. |
| `latency_ms`, `attempts` | |
| `error` | `{ type, message, status }` or `null`. |
| `request` | `{ method, url, headers (Authorization, Cookie, X-API-Key, Proxy-Authorization masked), body_type }`. |
| `auth` | `{ type, token?: { source: "memory" \| "store" \| "fetched", expires_at } }`. |

```json
{ "inputs": { "phone": "+447700900123" } }
```

```json
{
  "success": true,
  "data": {
    "ok": true,
    "branch": "success",
    "status": 200,
    "data": { "points": 7, "goal": 10, "documents": { "validated": 7, "pending": 1 } },
    "outputs": { "points": 7, "goal": 10, "documents_validated": 7, "documents_pending": 1 },
    "latency_ms": 184,
    "attempts": 1,
    "request": { "method": "GET", "url": "https://api.fernhill.example/v1/members/%2B447700900123/status", "headers": { "Accept": "application/json" }, "body_type": "json" },
    "error": null,
    "auth": { "type": "oauth2_client_credentials", "token": { "source": "fetched", "expires_at": "2027-06-01T09:40:00.000Z" } }
  }
}
```

If the token request fails, the response is `200` with `{ "ok": false, "branch": "error", "error": { "type": "auth", "message": "Token endpoint refused the credentials: invalid_client" }, "auth": {...}, "latency_ms": ... }`.

```bash
curl -sS -X POST "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/actions/get_status/test" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"inputs":{"phone":"+447700900123"}}'
```

**Errors:** `404 CONNECTOR_NOT_FOUND`, `404 ACTION_NOT_FOUND`.

### Connector health

```
GET /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}/health
```

**Scopes:** `connectors:read`, `connectors:write`

```json
{
  "success": true,
  "data": {
    "connector_id": "5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81",
    "name": "club_api",
    "status": "degraded",
    "last_success_at": "2027-07-15T09:58:12.000Z",
    "last_error_at": "2027-07-15T10:01:40.000Z",
    "last_error": "HTTP 503",
    "last_status_code": 503,
    "last_latency_ms": 2140,
    "last_action": "submit_document",
    "consecutive_failures": 1,
    "checked_at": "2027-07-15T10:01:40.000Z"
  }
}
```

```bash
curl -sS "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/health" -H "X-API-Key: $KEY"
```

**Errors:** `404 CONNECTOR_NOT_FOUND`.

### Rotate the inbound secret

```
POST /organizations/{orgId}/projects/{projectId}/connectors/{connectorId}/inbound/rotate-secret
```

**Scopes:** `connectors:write` · No body.

Generates a new inbound signing secret, **enables** the inbound trigger, and returns the secret once. The old secret stops working immediately.

```json
{ "success": true, "data": { "inbound_secret": "whsec_8c1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c", "trigger_url": "/api/v1/external/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/trigger" } }
```

```bash
curl -sS -X POST "$BASE/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/inbound/rotate-secret" -H "X-API-Key: $KEY"
```

**Errors:** `404 CONNECTOR_NOT_FOUND`.

---

## Participants

A **participant** is one phone number taking part in a campaign. Participants are keyed by **organization + project + campaign key + E.164 phone**, so consent, opt-out, variables and document counters outlive WhatsApp's 24-hour conversations, and two organizations (or projects) using the same campaign key never share them. Every WhatsApp sender of an agent becomes a participant on their first message; template sends to a new number create one as well. The phone is always the **WhatsApp sender verified by the channel webhook**: web widget and API chat conversations never get a participant, whatever phone or `channel_metadata` the client sends.

**The participant object**

| Field | Type | Description |
|---|---|---|
| `id` | string | |
| `phone` | string | E.164. |
| `agent_id` | string | The agent the participant last talked to. |
| `campaign_key` | string | |
| `profile_name` | string \| null | WhatsApp profile name. |
| `locale` | string \| null | |
| `first_contact_at`, `last_contact_at` | string \| null | |
| `last_inbound_at` | string \| null | Last message from the participant (opens Meta's 24-hour customer service window). |
| `consent` | object | `{ terms_version, terms_accepted_at, terms_source ("flow" \| "api" \| "connector"), marketing, marketing_at, marketing_source, marketing_version, marketing_mode, marketing_asked_at }`. See the table below. |
| `opt_out` | object | `{ status, at, source ("keyword:STOP", "payload:opt_out", "api"…), channel_mode ("flow" \| "agent" \| "human") }`. |
| `variables` | object | Free-form values written by flows, connector triggers and this API (points, goal…). |
| `document_counts` | object | `{ total, validated, pending, rejected }`. |
| `last_conversation_id` | string \| null | |
| `created_at`, `updated_at` | string | |

**Consent fields:**

| Field | Description |
|---|---|
| `terms_version`, `terms_accepted_at`, `terms_source` | The accepted terms: the version, when they were accepted, and how (`flow`, `connector` when the gate's `check_action` confirmed it, or `api`). |
| `marketing` | `true` when the participant agreed to marketing messages. `MARKETING` templates are sent only to these participants. |
| `marketing_at` | When the marketing choice was recorded. It is `null` while the choice is unknown (`marketing` is then `false`). |
| `marketing_source` | Where the choice came from: `flow:<flow_id>:<node_id>` (a consent gate), `connector:<flow_id>:<node_id>` (the gate's `check_action` reported consent from your platform), `api` (`PATCH`), or `opt_out` (the participant opted out). |
| `marketing_version` | The version of the text the participant agreed to: the gate's `marketing_notice_version`, the terms version for a `combined` gate, or `consent.marketing_version` from `PATCH`. |
| `marketing_mode` | The mode of the consent gate that recorded it: `combined` or `optional`. It is `null` for the API and opt-out. |
| `marketing_asked_at` | The last time a consent gate offered marketing. |

Flows record marketing consent with the consent gate's `marketing` setting (`none`, `combined` or `optional`). See [flow-schema.md 3.6](flow-schema.md#36-consent_gate).

### List participants

```
GET /organizations/{orgId}/projects/{projectId}/participants
```

**Scopes:** `participants:read`, `participants:write`

| Query | Description |
|---|---|
| `agent_id` | Participants whose last agent is this one. |
| `campaign_key` | |
| `phone` | A full number (any accepted format) matches exactly; a partial number matches as a prefix of the digits. URL-encode `+` as `%2B`. |
| `opted_out` | `true` / `false`. |
| `marketing_consent` | `true` / `false`. |
| `limit`, `offset` | `limit` default 50, max 200. |

Sorted by `last_contact_at`, newest first. The response includes `pagination: { total, limit, offset }`.

```bash
curl -sS "$BASE/participants?phone=%2B447700900123" -H "X-API-Key: $KEY"
```

```json
{
  "success": true,
  "data": [
    {
      "id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
      "phone": "+447700900123",
      "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
      "campaign_key": "photo27",
      "profile_name": "Sam",
      "locale": "en-GB",
      "first_contact_at": "2027-06-03T18:21:00.000Z",
      "last_contact_at": "2027-07-15T10:02:00.000Z",
      "last_inbound_at": "2027-07-15T10:02:00.000Z",
      "consent": { "terms_version": "2027-05", "terms_accepted_at": "2027-06-03T18:21:30.000Z", "terms_source": "flow", "marketing": false, "marketing_at": null, "marketing_source": null },
      "opt_out": { "status": false, "at": null, "source": null, "channel_mode": null },
      "variables": { "points": 7, "goal": 10 },
      "document_counts": { "total": 8, "validated": 7, "pending": 1, "rejected": 0 },
      "last_conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
      "created_at": "2027-06-03T18:21:00.000Z",
      "updated_at": "2027-07-15T10:02:05.000Z"
    }
  ],
  "pagination": { "total": 1, "limit": 50, "offset": 0 }
}
```

### Get a participant

```
GET /organizations/{orgId}/projects/{projectId}/participants/{participantId}
```

**Scopes:** `participants:read`, `participants:write`

The participant plus:

- `documents[]` — up to 200, newest first (see [documents](#list-participant-documents)).
- `conversations[]` — up to 20, newest first: `{ id, agent_id, channel, status, flow: { flow_id, version, node, status } | null, created_at, last_activity }`.
- `conversation` — the latest conversation with its last 200 `messages`: `{ role, content, timestamp, code?, media: [{ media_id, type, mime_type, filename, stored }], message_id, delivery_status, kind }`; `null` when there is none.

```json
{
  "success": true,
  "data": {
    "id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
    "phone": "+447700900123",
    "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
    "campaign_key": "photo27",
    "profile_name": "Sam",
    "locale": "en-GB",
    "consent": { "terms_version": "2027-05", "terms_accepted_at": "2027-06-03T18:21:30.000Z", "terms_source": "flow", "marketing": false, "marketing_at": null, "marketing_source": null },
    "opt_out": { "status": false, "at": null, "source": null, "channel_mode": null },
    "variables": { "points": 7, "goal": 10 },
    "document_counts": { "total": 8, "validated": 7, "pending": 1, "rejected": 0 },
    "last_conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
    "documents": [
      { "id": "e2c1f0a9b8d7c6e5f4a3b2c1d0e9f8a7b6c5d4e3", "status": "pending", "reason": null, "external_ref": "DOC-81", "media_id": "0f1e2d3c-4b5a-4968-8776-655443322110", "media_type": "image", "mime_type": "image/jpeg", "filename": "lakeside.jpg", "data": { "document_ref": "DOC-81", "document_status": "pending" }, "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "node_id": "submit_entry", "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", "submitted_at": "2027-07-15T10:02:04.000Z", "status_changed_at": null }
    ],
    "conversations": [
      { "id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "channel": "whatsapp", "status": "active", "flow": { "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "version": 2, "node": "after_submit", "status": "active" }, "created_at": "2027-07-15T10:00:00.000Z", "last_activity": "2027-07-15T10:02:05.000Z" }
    ],
    "conversation": {
      "id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
      "messages": [
        { "role": "user", "content": "", "timestamp": "2027-07-15T10:02:00.000Z", "media": [ { "media_id": "0f1e2d3c-4b5a-4968-8776-655443322110", "type": "image", "mime_type": "image/jpeg", "filename": "lakeside.jpg", "stored": true } ], "message_id": "wamid.HBgMNDQ3NzAwOTAwMTIzFQIAEhgg", "kind": "flow_input" },
        { "role": "assistant", "content": "✅ Photo received (ref. DOC-81). The judges will review it and we'll let you know once it's approved.", "timestamp": "2027-07-15T10:02:04.000Z", "media": [], "message_id": "wamid.HBgMNDQ3NzAwOTAwMTIzFQIAERgS", "delivery_status": "sent", "kind": "flow" }
      ]
    },
    "first_contact_at": "2027-06-03T18:21:00.000Z",
    "last_contact_at": "2027-07-15T10:02:00.000Z",
    "last_inbound_at": "2027-07-15T10:02:00.000Z",
    "created_at": "2027-06-03T18:21:00.000Z",
    "updated_at": "2027-07-15T10:02:05.000Z"
  }
}
```

```bash
curl -sS "$BASE/participants/4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70" -H "X-API-Key: $KEY"
```

**Errors:** `404 PARTICIPANT_NOT_FOUND`.

### Update a participant

```
PATCH /organizations/{orgId}/projects/{projectId}/participants/{participantId}
```

**Scopes:** `participants:write`

| Body field | Type | Description |
|---|---|---|
| `variables` | object | Merged into the variables; `null` deletes a key. Keys must match `[a-zA-Z_][a-zA-Z0-9_.]{0,63}` (others are ignored). Emits `participant.updated` (`source: "api"`). |
| `consent.marketing` | boolean | Marketing consent (required for MARKETING templates). Recorded with `marketing_source: "api"` and the current time. Emits `consent.marketing_changed` when the value changes. Anything other than `true` or `false` is refused with `400 VALIDATION_ERROR`. |
| `consent.marketing_version` | string | Optional. The version of the marketing text the participant agreed to, stored as `marketing_version`. Used with `consent.marketing`. |
| `consent.accepted` | `true` | Record terms acceptance now, with `consent.terms_version`. |
| `consent.terms_version` | string | Used with `consent.accepted`. |
| `opt_out` | boolean | `true` opts the participant out (excluded from every send), `false` back in. Emits `opt_out` / `opt_in` with `data.source: "api"`. `true` also withdraws the marketing consent (`marketing: false`, `marketing_source: "opt_out"`); `false` doesn't restore it. |
| `locale` | string \| null | |

**Response:** `200` with the participant.

```json
{ "variables": { "points": 8, "tier": "gold", "old_flag": null }, "consent": { "marketing": true } }
```

```bash
curl -sS -X PATCH "$BASE/participants/4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"variables":{"points":8,"tier":"gold"},"consent":{"marketing":true}}'
```

```json
{ "success": true, "data": { "id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70", "phone": "+447700900123", "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "campaign_key": "photo27", "profile_name": "Sam", "locale": "en-GB", "consent": { "terms_version": "2027-05", "terms_accepted_at": "2027-06-03T18:21:30.000Z", "terms_source": "flow", "marketing": true, "marketing_at": "2027-07-16T08:00:00.000Z", "marketing_source": "api" }, "opt_out": { "status": false, "at": null, "source": null, "channel_mode": null }, "variables": { "points": 8, "goal": 10, "tier": "gold" }, "document_counts": { "total": 8, "validated": 7, "pending": 1, "rejected": 0 }, "last_conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", "first_contact_at": "2027-06-03T18:21:00.000Z", "last_contact_at": "2027-07-15T10:02:00.000Z", "last_inbound_at": "2027-07-15T10:02:00.000Z", "created_at": "2027-06-03T18:21:00.000Z", "updated_at": "2027-07-16T08:00:00.000Z" } }
```

**Errors:** `404 PARTICIPANT_NOT_FOUND`, `400 VALIDATION_ERROR` (`variables` not an object).

### Delete a participant (GDPR erasure)

```
DELETE /organizations/{orgId}/projects/{projectId}/participants/{participantId}
```

**Scopes:** `participants:write`

Permanently erases the participant and everything tied to them: their conversations, documents, stored media files, outbound message records, delivery records and **events** (including from the event store). Then emits `participant.deleted`. This can't be undone.

```json
{ "success": true, "data": { "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70", "deleted": { "conversations": 3, "documents": 8, "media": 8, "events": 214, "recipients": 4, "deliveries": 19 } } }
```

```bash
curl -sS -X DELETE "$BASE/participants/4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70" -H "X-API-Key: $KEY"
```

**Errors:** `404 PARTICIPANT_NOT_FOUND`.

### List participant documents

```
GET /organizations/{orgId}/projects/{projectId}/participants/{participantId}/documents
```

**Scopes:** `participants:read`, `participants:write`

Documents (contest entries, check-in photos…) the participant submitted through a flow and that an `api_call` forwarded, newest first, up to 500. `status` is `submitted`, `pending`, `validated`, `rejected` or `failed`; `external_ref` is the outside system's ID used by [connector triggers](#connector-trigger) to report a new status.

```json
{ "success": true, "data": [ { "id": "e2c1f0a9b8d7c6e5f4a3b2c1d0e9f8a7b6c5d4e3", "status": "validated", "reason": null, "external_ref": "DOC-77", "media_id": "0f1e2d3c-4b5a-4968-8776-655443322110", "media_type": "image", "mime_type": "image/jpeg", "filename": "lakeside.jpg", "data": { "document_ref": "DOC-77", "document_status": "pending" }, "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "node_id": "submit_entry", "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", "submitted_at": "2027-07-14T16:10:00.000Z", "status_changed_at": "2027-07-15T09:00:00.000Z" } ] }
```

```bash
curl -sS "$BASE/participants/4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70/documents" -H "X-API-Key: $KEY"
```

**Errors:** `404 PARTICIPANT_NOT_FOUND`.

### Participant timeline

```
GET /organizations/{orgId}/projects/{projectId}/participants/{participantId}/timeline
```

**Scopes:** `events:read`, `participants:read`

The participant's events in chronological order (oldest first), in the [event envelope](#event-envelope) format.

| Query | Description |
|---|---|
| `type` | Exact event type. |
| `from`, `to` | `occurred_at` ≥ `from` and < `to` (ISO dates). |
| `limit` | Default 200, max 1000. |

```bash
curl -sS "$BASE/participants/4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70/timeline?from=2027-07-15" -H "X-API-Key: $KEY"
```

```json
{
  "success": true,
  "data": [
    { "id": "evt_1a2b3c4d5e6f40718293a4b5c6d7e8f9", "type": "message.in", "occurred_at": "2027-07-15T10:02:01.000Z", "organization_id": "ORG_ID", "project_id": "PROJECT_ID", "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "flow_version": 2, "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70", "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", "outbound_send_id": null, "data": { "channel": "whatsapp", "message_id": "wamid.HBgMNDQ3NzAwOTAwMTIzFQIAEhgg", "kind": "media", "text": null } },
    { "id": "evt_2b3c4d5e6f7a40818293a4b5c6d7e8f0", "type": "api_call.succeeded", "occurred_at": "2027-07-15T10:02:04.000Z", "organization_id": "ORG_ID", "project_id": "PROJECT_ID", "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d", "flow_version": 2, "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70", "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", "outbound_send_id": null, "data": { "node": "submit_entry", "connector": "club_api", "action": "submit_document", "status": 201, "branch": "success", "latency_ms": 812, "result": { "document_ref": "DOC-81", "document_status": "pending" }, "error": null } }
  ]
}
```

**Errors:** `404 PARTICIPANT_NOT_FOUND`.

---
## Templates and single sends

WhatsApp message templates belong to an agent (and its WhatsApp Business Account). Templates are created at Meta through Crafter, or imported with `sync`. Their status follows Meta's review through the template webhooks (`template.status_changed`, `template.category_changed` events) — Meta must send the WABA's `message_template_status_update`, `template_category_update` and `message_template_quality_update` webhook fields to Crafter's shared webhook.

These endpoints use `/agents/{agentId}/...` (not `/flow-agents`); the agent must be in the project.

**The template object**

| Field | Type | Description |
|---|---|---|
| `id` | string | Crafter template ID. |
| `agent_id` | string | |
| `name`, `language` | string | Unique per agent (name + language). |
| `category` | string | `UTILITY`, `MARKETING` or `AUTHENTICATION` (as Meta last reported it). |
| `previous_category` | string \| null | Category before Meta changed it. |
| `status` | string | `PENDING`, `APPROVED`, `REJECTED`, `PAUSED`, `DISABLED`, `IN_APPEAL`, `PENDING_DELETION`, `DELETED`, `LIMIT_EXCEEDED`, `ARCHIVED`. Only `APPROVED` templates are sent. |
| `status_reason` | string \| null | Why Meta rejected, paused or disabled it. |
| `quality_score` | string \| null | `GREEN`, `YELLOW`, `RED`, `UNKNOWN`. |
| `components` | array | `HEADER` / `BODY` / `FOOTER` / `BUTTONS` (see below). |
| `label` | string | Free label. |
| `meta_template_id`, `waba_id` | string \| null | |
| `source` | string | `crafter` (created here) or `meta_import` (found by sync). |
| `status_updated_at`, `created_at`, `updated_at` | string | |

**Components.** `{ type, format?, text?, example?, buttons? }`. `HEADER.format` is `TEXT` (default), `IMAGE`, `VIDEO` or `DOCUMENT`. `text` uses Meta's `{{1}}`, `{{2}}` placeholders. `example` holds Meta's review samples (`{ body_text: [["DOC-123", "7", "10"]] }`, `{ header_text: ["Sam"] }`, `{ header_handle: ["<upload handle>"] }`). Buttons: `{ type, text, url?, phone_number?, example?, payload? }` with `type` `QUICK_REPLY`, `URL`, `PHONE_NUMBER`, `COPY_CODE`, `OTP`, `FLOW`, `CATALOG`, `MPM` or `VOICE_CALL`. `payload` is Crafter-only: the stable ID sent with a `QUICK_REPLY` button and matched when the participant taps it (for example `opt_out`).

### List templates

```
GET /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates?status=APPROVED
```

**Scopes:** `templates:read`, `templates:write`

Query filters (exact match): `language`, `status`, `category`. Sorted by name, then language. No pagination.

```bash
curl -sS "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates?status=APPROVED" -H "X-API-Key: $KEY"
```

```json
{
  "success": true,
  "data": [
    {
      "id": "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
      "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
      "name": "entry_approved",
      "language": "en_GB",
      "category": "UTILITY",
      "previous_category": null,
      "status": "APPROVED",
      "status_reason": null,
      "quality_score": "GREEN",
      "components": [
        { "type": "BODY", "text": "Your photo {{1}} has been approved! You now have {{2}} of {{3}} club points.", "example": { "body_text": [["DOC-123", "7", "10"]] }, "buttons": [] },
        { "type": "BUTTONS", "buttons": [ { "type": "QUICK_REPLY", "text": "Menu", "payload": "menu" }, { "type": "QUICK_REPLY", "text": "Stop messages", "payload": "opt_out" } ] }
      ],
      "label": "Entry approved",
      "meta_template_id": "1029384756473829",
      "waba_id": "102290129340398",
      "source": "crafter",
      "status_updated_at": "2027-06-02T11:00:00.000Z",
      "created_at": "2027-06-01T09:10:00.000Z",
      "updated_at": "2027-06-02T11:00:00.000Z"
    }
  ]
}
```

**Errors:** `404 AGENT_NOT_FOUND`.

### Create a template

```
POST /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates
```

**Scopes:** `templates:write`

Validates the template, registers it at Meta (`POST /{waba_id}/message_templates`), then stores it with the status Meta returned (usually `PENDING`). Crafter-only button `payload`s are not sent to Meta.

| Body field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | `[a-z0-9_]{1,512}`. |
| `language` | string | yes | Meta language code, e.g. `en_GB`, `fr_FR`. |
| `category` | string | no | `UTILITY` (default), `MARKETING`, `AUTHENTICATION`. Meta may assign another category; the stored one is Meta's answer. |
| `components` | array | yes | See above; a `BODY` with text is required. |
| `label` | string | no | |

The checks Crafter applies before calling Meta are listed in [Template limits](#template-limits).

```json
{
  "name": "entry_approved",
  "language": "en_GB",
  "category": "UTILITY",
  "label": "Entry approved",
  "components": [
    { "type": "BODY", "text": "Your photo {{1}} has been approved! You now have {{2}} of {{3}} club points.", "example": { "body_text": [["DOC-123", "7", "10"]] } },
    { "type": "BUTTONS", "buttons": [ { "type": "QUICK_REPLY", "text": "Menu", "payload": "menu" }, { "type": "QUICK_REPLY", "text": "Stop messages", "payload": "opt_out" } ] }
  ]
}
```

**Response:** `201` with the template (`status` as returned by Meta, e.g. `PENDING`).

```bash
curl -sS -X POST "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d @entry_approved.json
```

**Errors:** `404 AGENT_NOT_FOUND`, `400 VALIDATION_ERROR` (missing `name`, `language` or `components`), `400 INVALID_TEMPLATE` (`details` lists the problems), `400 WHATSAPP_NOT_CONFIGURED`, `400 META_ERROR` (`details`: `{ code, message, error_subcode }` from Meta), `409 TEMPLATE_EXISTS`.

### Sync templates with Meta

```
POST /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates/sync
```

**Scopes:** `templates:write` · No body.

Reads every template of the agent's WABA from Meta. Local templates (matched by Meta ID, or name + language) get Meta's status, category, quality score and components (Crafter button payloads are kept); templates that exist only at Meta are imported with `source: "meta_import"`. Sync does not emit events.

```json
{
  "success": true,
  "data": {
    "total_from_meta": 4,
    "local_templates": 3,
    "updated": [ { "id": "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d", "name": "entry_approved", "language": "en_GB", "status": "APPROVED", "quality_score": "GREEN" } ],
    "imported": [ { "id": "f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f", "name": "points_reminder", "language": "en_GB", "status": "APPROVED" } ]
  }
}
```

```bash
curl -sS -X POST "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates/sync" -H "X-API-Key: $KEY"
```

**Errors:** `404 AGENT_NOT_FOUND`, `400 WHATSAPP_NOT_CONFIGURED`, `400 META_ERROR`.

### Get a template

```
GET /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates/{templateId}
```

**Scopes:** `templates:read`, `templates:write` · Returns the template object.

```bash
curl -sS "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates/6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d" -H "X-API-Key: $KEY"
```

**Errors:** `404 AGENT_NOT_FOUND`, `404 TEMPLATE_NOT_FOUND`.

### Delete a template

```
DELETE /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates/{templateId}
```

**Scopes:** `templates:write`

Deletes the template at Meta (only this language, when the Meta template ID is known) and in Crafter. The Crafter copy is deleted even when Meta's call fails.

```json
{ "success": true, "data": { "meta": "deleted" } }
```

`meta` is `deleted`, `failed` (Meta refused; check at Meta) or `skipped` (no Meta channel configured).

```bash
curl -sS -X DELETE "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates/6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d" -H "X-API-Key: $KEY"
```

**Errors:** `404 AGENT_NOT_FOUND`, `404 TEMPLATE_NOT_FOUND`.

### Set quick-reply button payloads

```
PATCH /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates/{templateId}/buttons
```

**Scopes:** `templates:write`

Sets the Crafter-side `payload` of `QUICK_REPLY` buttons (by index in the `BUTTONS` component). Payloads are sent with every message and matched when the participant taps the button — a button whose payload is in the agent's opt-out payloads (default `opt_out`, `OPT_OUT`, `STOP`) opts the participant out. An empty payload removes it. Doesn't change anything at Meta.

```json
{ "buttons": [ { "index": 0, "payload": "menu" }, { "index": 1, "payload": "opt_out" } ] }
```

**Response:** `200` with the template.

```bash
curl -sS -X PATCH "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates/6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d/buttons" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d '{"buttons":[{"index":1,"payload":"opt_out"}]}'
```

**Errors:** `404 AGENT_NOT_FOUND`, `404 TEMPLATE_NOT_FOUND`, `400 VALIDATION_ERROR` (`No button at index N`, `Button N is not a QUICK_REPLY button`, `payload must match [A-Za-z0-9_.:-]{1,128}`).

### Send a template to a phone number

```
POST /organizations/{orgId}/projects/{projectId}/agents/{agentId}/templates/{templateId}/send
```

**Scopes:** `outbound:write`

Sends one template message to a phone number, whether or not a conversation or participant exists (the participant is created if needed). The message is **queued**: the answer is `202` and the result follows on [`GET /outbound-messages/{id}`](#get-an-outbound-message) and in `outbound.*` / `message.out` events.

| Body field | Type | Required | Description |
|---|---|---|---|
| `phone` | string | yes | Any accepted phone format. |
| `variables` | object | depends on the template | `{ header: [...], body: [...], buttons: [{ index, sub_type?, parameters: [...] }] }`. Values may use [value templates](#template-variables). |
| `idempotency_key` | string | no | Up to 200 characters. Repeating a send with the same key (for the same agent) returns the first message with `200` and `duplicate: true` — it is not sent twice. Without a key every call sends a new message. |
| `send_at` | string | no | ISO date; the message is held until then. |

Before queueing, Crafter checks the template is `APPROVED` and that the variables fill every placeholder. The participant's opt-out and, for `MARKETING` templates, marketing consent are checked when queueing and **again right before sending**: a blocked message is stored with `status: "skipped"` and a `skip_reason` (the answer is still `202`).

```json
{ "phone": "+44 7700 900123", "variables": { "body": ["DOC-77", "7", "10"] }, "idempotency_key": "doc-77-validated" }
```

Response `202`:

```json
{
  "success": true,
  "duplicate": false,
  "data": {
    "id": "3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7",
    "source": "api",
    "send_id": null,
    "run_id": null,
    "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
    "conversation_id": null,
    "phone": "+447700900123",
    "template": { "template_id": "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d", "name": "entry_approved", "language": "en_GB", "category": "UTILITY" },
    "variables": { "body": ["DOC-77", "7", "10"] },
    "status": "queued",
    "skip_reason": null,
    "message_id": null,
    "error": null,
    "pricing": null,
    "scheduled_for": null,
    "sent_at": null,
    "delivered_at": null,
    "read_at": null,
    "failed_at": null,
    "created_at": "2027-07-15T09:00:00.000Z"
  }
}
```

The same request again answers `200` with `"duplicate": true` and the same `data.id`.

```bash
curl -sS -X POST "$BASE/agents/7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5/templates/6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d/send" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"phone":"+447700900123","variables":{"body":["DOC-77","7","10"]},"idempotency_key":"doc-77-validated"}'
```

**Errors:** `404 AGENT_NOT_FOUND`, `404 TEMPLATE_NOT_FOUND`, `400 VALIDATION_ERROR` (no `phone`), `400 INVALID_PHONE`, `409 TEMPLATE_NOT_APPROVED`, `400 MISSING_TEMPLATE_VARIABLES` (e.g. `Body needs 3 value(s), got 1`).

#### Template variables

`variables.header`, `variables.body` and `variables.buttons[].parameters` are lists, one value per placeholder, in order. Each value may be a literal or a `{{...}}` template rendered per recipient over:

| Name | Value |
|---|---|
| `participant.*` | The [participant object](#participants) (`participant.profile_name`, `participant.phone`…). |
| `variables.*` | The participant's variables (`{{variables.points}}`). |
| `consent.*` | The participant's consent. |
| `jit.*` | Values fetched just in time by an outbound send (see [JIT](#just-in-time-values-jit)). |
| `phone`, `name`, `locale` | Shortcuts for the participant's phone, profile name and locale. |

Connector-triggered notifications (flow `triggers[].send_template`) additionally see `event`, `document.{reference,status,reason}`, `payload` and `now`.

Rules: a header with a text placeholder needs `header` values; a media header (`IMAGE`/`VIDEO`/`DOCUMENT`) needs the media URL as `header[0]` (or `header_media_url`); every body placeholder needs a **non-empty** value (a value that renders empty — for example a participant without `profile_name` — makes the message `skipped` with `missing_variables` in a broadcast, or `400 MISSING_TEMPLATE_VARIABLES` on a single send); body values are cut at 1024 characters. Buttons: a `QUICK_REPLY` sends `parameters[0]` or the stored `payload`; a `URL` button with `{{1}}` needs `parameters[0]`; `COPY_CODE` takes the code as `parameters[0]`.

---

## Outbound sends

An **outbound send** (broadcast) sends one approved template to an audience of participants of one agent: now, at a set time, or on a recurring schedule, within quiet hours and throttled. Each run expands the audience into one **outbound message** (recipient) per participant.

**Lifecycle**

```
draft ──schedule / start──► scheduled ──run time──► running ──all messages done──► completed
                               ▲   │                   │                          (recurring: back to scheduled)
                               │   └──pause──► paused ◄┘
                               └────resume─────┘   (resume → running if the current run still has queued messages)
draft / scheduled / running / paused ──cancel──► cancelled
                                     template not approved at run time ──► failed
```

**The outbound send object**

| Field | Type | Description |
|---|---|---|
| `id` | string | |
| `agent_id` | string | |
| `name` | string | |
| `template` | object | `{ template_id, name, language, category }`. |
| `variables` | object | `{ header: [], body: [], buttons: [] }` ([template variables](#template-variables)). |
| `audience` | object | [Audience filter](#audience-filter). |
| `jit` | object \| null | [Just-in-time values](#just-in-time-values-jit). |
| `schedule` | object | `{ type: "now" \| "at" \| "recurring", at, recurrence, timezone (default "UTC"), end_at }`. |
| `quiet_hours` | object | `{ enabled (false), start ("09:00"), end ("21:00"), timezone ("UTC"), days ([] = every day) }` — the window in which sending is **allowed**. |
| `throttle` | object | `{ per_second (0.1–1000), per_minute (1–60000) }`. |
| `status` | string | `draft`, `scheduled`, `running`, `paused`, `completed`, `cancelled`, `failed`. |
| `next_run_at`, `last_run_at` | string \| null | |
| `runs` | array | `{ run_id, started_at, completed_at, status, targeted }`. |
| `stats` | object | Counters: `targeted`, `queued`, `sent`, `delivered`, `read`, `failed`, `skipped`, `opt_outs`. Use [results](#outbound-send-results) for exact per-status counts. |
| `last_error` | string \| null | E.g. why the send `failed`. |
| `created_at`, `updated_at` | string | |

#### Audience filter

```json
{
  "consent": { "terms": true, "terms_version": "2027-05", "marketing": true },
  "variables": [ { "name": "points", "op": "gte", "value": 5 }, { "name": "points", "op": "lt", "value": 10 } ],
  "inactive_days": 7,
  "active_within_days": 30,
  "documents": { "validated_min": 1, "total_min": 1, "pending_min": 1, "rejected_min": 1, "validated_max": 9 },
  "locale": ["en-GB", "fr-FR"],
  "phones": ["+447700900123"],
  "participant_ids": ["4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70"],
  "first_contact_after": "2027-06-01",
  "first_contact_before": "2027-07-01"
}
```

All keys are optional and combined with AND. `variables[].op` is `eq` (default), `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin` (array value) or `exists` (`value: false` for "does not exist"). `consent.terms: false` selects participants who never accepted. `inactive_days` = no inbound message for at least N days (or never); `active_within_days` = an inbound message in the last N days.

**Always applied:** the agent's campaign (campaign key), participant not deleted, **not opted out**; for `MARKETING` templates, **marketing consent is required** whatever the filter says.

#### Just-in-time values (JIT)

Fetch per-recipient values from a connector action while the run expands the audience; the values are available as `{{jit.<field>}}`.

| Field | Default | Description |
|---|---|---|
| `connector_id`, `action` | | A connector of the project and one of its actions. |
| `mode` | `single` | `single`: one call per recipient, `inputs` rendered per recipient; the action's outputs (or the whole reply when it has no `response_mapping`) become `jit`. `bulk`: one call per batch with the batch's phones in input `bulk_input`; the reply's array at `bulk_results_path` is matched to recipients by `bulk_phone_field`. |
| `inputs` | `{}` | Action inputs (templates). |
| `bulk_input` | `phones` | |
| `bulk_results_path` | `$.results` | |
| `bulk_phone_field` | `phone` | |
| `batch_size` | `100` | 1–1000. |
| `on_error` | `skip` | `skip`: recipients without JIT data are stored as `skipped` (`jit_failed` / `jit_no_data`). `send_without`: send with empty `jit`. |

### Preview the audience count

```
POST /organizations/{orgId}/projects/{projectId}/outbound-sends/preview-count
```

**Scopes:** `outbound:read`, `outbound:write`

Body: `{ agent_id (required), audience, template? }` (`template` = `{ template_id }` or `{ name, language }`, used to apply the MARKETING rule). Returns how many participants the filter selects **now**.

```json
{ "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5", "template": { "name": "points_reminder", "language": "en_GB" }, "audience": { "variables": [ { "name": "points", "op": "gte", "value": 5 }, { "name": "points", "op": "lt", "value": 10 } ], "inactive_days": 7 } }
```

```json
{ "success": true, "data": { "count": 1284, "marketing_consent_required": true } }
```

```bash
curl -sS -X POST "$BASE/outbound-sends/preview-count" -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"agent_id":"7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5","audience":{"inactive_days":7}}'
```

**Errors:** `400 VALIDATION_ERROR` (no `agent_id`), `404 AGENT_NOT_FOUND`, `400 INVALID_AUDIENCE` (`Invalid variable name`, `Unknown operator`, `in needs an array value`), `400 INVALID_PHONE` (`phones`).

### Create an outbound send

```
POST /organizations/{orgId}/projects/{projectId}/outbound-sends
```

**Scopes:** `outbound:write`

| Body field | Type | Required | Description |
|---|---|---|---|
| `agent_id` | string | yes | Agent of the project with a Meta WhatsApp channel. |
| `name` | string | yes | |
| `template` | object | yes | `{ template_id }` or `{ name, language? }` — must be `APPROVED`. |
| `variables` | object | depends | [Template variables](#template-variables). |
| `audience` | object | no | [Audience filter](#audience-filter) (`{}` = everyone eligible). |
| `jit` | object | no | [JIT](#just-in-time-values-jit). |
| `schedule` | object | no | `type` `now` (default), `at` (needs `at`), `recurring` (needs `recurrence`). `recurrence`: `{ frequency: "daily" \| "weekly" \| "monthly", time: "HH:MM" (default 10:00), weekdays: [1..7] (weekly; 1 = Monday), day_of_month: 1..28 (monthly, default 1) }`, evaluated in `timezone`. `end_at`: no runs after this date. |
| `quiet_hours` | object | no | See the send object; `end` before `start` spans midnight. |
| `throttle` | object | no | `per_second` caps the per-number send rate; `per_minute` spaces the scheduled times. |
| `start` | boolean | no | `true` → schedule immediately (status `scheduled`); otherwise the send stays `draft`. |

```json
{
  "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
  "name": "Points reminder — July",
  "template": { "name": "points_reminder", "language": "en_GB" },
  "variables": { "body": ["{{participant.profile_name}}", "{{variables.points}}", "{{variables.goal}}"] },
  "audience": {
    "consent": { "terms": true },
    "variables": [ { "name": "points", "op": "gte", "value": 5 }, { "name": "points", "op": "lt", "value": 10 } ],
    "inactive_days": 7
  },
  "schedule": { "type": "at", "at": "2027-07-20T09:30:00Z", "timezone": "Europe/London" },
  "quiet_hours": { "enabled": true, "start": "09:00", "end": "21:00", "timezone": "Europe/London", "days": [1, 2, 3, 4, 5, 6] },
  "throttle": { "per_second": 10 },
  "start": true
}
```

**Response:** `201` with the send.

```json
{
  "success": true,
  "data": {
    "id": "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e",
    "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
    "name": "Points reminder — July",
    "template": { "template_id": "f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f", "name": "points_reminder", "language": "en_GB", "category": "MARKETING" },
    "variables": { "header": [], "body": ["{{participant.profile_name}}", "{{variables.points}}", "{{variables.goal}}"], "buttons": [] },
    "audience": { "consent": { "terms": true }, "variables": [ { "name": "points", "op": "gte", "value": 5 }, { "name": "points", "op": "lt", "value": 10 } ], "inactive_days": 7 },
    "jit": null,
    "schedule": { "type": "at", "at": "2027-07-20T09:30:00.000Z", "recurrence": null, "timezone": "Europe/London", "end_at": null },
    "quiet_hours": { "enabled": true, "start": "09:00", "end": "21:00", "timezone": "Europe/London", "days": [1, 2, 3, 4, 5, 6] },
    "throttle": { "per_second": 10, "per_minute": null },
    "status": "scheduled",
    "next_run_at": "2027-07-20T09:30:00.000Z",
    "last_run_at": null,
    "runs": [],
    "stats": { "targeted": 0, "queued": 0, "sent": 0, "delivered": 0, "read": 0, "failed": 0, "skipped": 0, "opt_outs": 0 },
    "last_error": null,
    "created_at": "2027-07-15T08:00:00.000Z",
    "updated_at": "2027-07-15T08:00:00.000Z"
  }
}
```

```bash
curl -sS -X POST "$BASE/outbound-sends" -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d @points-reminder.json
```

**Errors:** `400 VALIDATION_ERROR` (missing `agent_id`, `name` or `template`; out-of-range values), `404 AGENT_NOT_FOUND`, `400 INVALID_SEND` (`details`: `template not found for this agent`, `template status is PENDING (must be APPROVED to send)`, `schedule.type must be now, at or recurring`, `schedule.at must be a date`, `schedule.recurrence.frequency must be daily, weekly or monthly`, `unknown time zone …`, `Invalid time "…" (use HH:MM)`, audience errors, `jit.connector_id not found`, `connector has no action …`), `400 INVALID_SCHEDULE`.

### List outbound sends

```
GET /organizations/{orgId}/projects/{projectId}/outbound-sends?agent_id=…&status=running&limit=50&offset=0
```

**Scopes:** `outbound:read`, `outbound:write`

Newest first; filters `agent_id`, `status`; `limit` default 50, max 200. Returns send objects.

```bash
curl -sS "$BASE/outbound-sends?status=running" -H "X-API-Key: $KEY"
```

### Get an outbound send

```
GET /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}
```

**Scopes:** `outbound:read`, `outbound:write` · Returns the send object.

```bash
curl -sS "$BASE/outbound-sends/8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e" -H "X-API-Key: $KEY"
```

**Errors:** `404 OUTBOUND_SEND_NOT_FOUND`.

### Update an outbound send

```
PATCH /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}
```

**Scopes:** `outbound:write`

Only `draft`, `scheduled` or `paused` sends can be edited. Editable: `name`, `template`, `variables`, `audience`, `jit`, `schedule`, `quiet_hours`, `throttle`. The merged configuration is validated like on create. Changing `schedule` of a `scheduled` send schedules a new run at the new time (see the note in [Schedule](#schedule-an-outbound-send)). **Response:** `200` with the send.

```bash
curl -sS -X PATCH "$BASE/outbound-sends/8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"name":"Points reminder — July (v2)","throttle":{"per_second":5}}'
```

**Errors:** `404 OUTBOUND_SEND_NOT_FOUND`, `409 INVALID_STATE` (`A running send can't be edited`), `400 INVALID_SEND`, `400 VALIDATION_ERROR`.

### Schedule an outbound send

```
POST /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}/schedule
```

**Scopes:** `outbound:write`

Body (optional): `{ "schedule": { ... } }` replaces the schedule first. Allowed for `draft` and `scheduled` sends. Computes the first run time (`now` → immediately, `at` → that time, `recurring` → next occurrence) and sets `status: "scheduled"`.

> Re-scheduling is safe: only the run at the send's current `next_run_at` executes. A run queued for an earlier time (a previous `/schedule` call or a `PATCH` of `schedule`) is skipped when it comes due, so the audience never receives the send twice.

```bash
curl -sS -X POST "$BASE/outbound-sends/8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e/schedule" -H "X-API-Key: $KEY"
```

**Response:** `200` with the send (`status: "scheduled"`, `next_run_at`).

**Errors:** `404 OUTBOUND_SEND_NOT_FOUND`, `409 INVALID_STATE`, `400 INVALID_SCHEDULE`, `400 VALIDATION_ERROR`.

### Pause, resume or cancel an outbound send

```
POST /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}/pause
POST /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}/resume
POST /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}/cancel
```

**Scopes:** `outbound:write` · No body.

| Action | Allowed from | Effect |
|---|---|---|
| `pause` | `scheduled`, `running` | Queued messages and the run wait (checked every minute). |
| `resume` | `paused` | → `running` if the current run still has queued messages, else `scheduled`. |
| `cancel` | `draft`, `scheduled`, `running`, `paused` | Every queued message becomes `cancelled`; no further runs. Messages already sent are not affected. |

Each transition emits `outbound_send.status_changed` with `{ status, previous }`. **Response:** `200` with the send.

```bash
curl -sS -X POST "$BASE/outbound-sends/8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e/pause" -H "X-API-Key: $KEY"
```

```json
{ "error": "Can't resume a send that is running", "code": "INVALID_STATE" }
```

**Errors:** `404 OUTBOUND_SEND_NOT_FOUND`, `409 INVALID_STATE`.

### Outbound send results

```
GET /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}/results?run_id=…
```

**Scopes:** `outbound:read`, `outbound:write`, `stats:read`

Exact counts computed from the messages of the send (or of one run).

| Field | Description |
|---|---|
| `totals.targeted` | Messages created (all statuses). |
| `totals.sent`, `delivered`, `read` | Messages that ever reached that state (a read message counts as sent and delivered too). |
| `totals.failed` | Messages currently failed. |
| `totals.opt_outs` | Recipients who opted out after the first run started. |
| `by_current_status` | `{ queued, sending, sent, delivered, read, failed, skipped, cancelled }` (only present statuses). |
| `skipped_by_reason` | `{ opted_out, no_marketing_consent, missing_variables, template_<status>, participant_deleted, jit_failed, jit_no_data }`. |

```json
{
  "success": true,
  "data": {
    "send_id": "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e",
    "run_id": null,
    "status": "completed",
    "totals": { "targeted": 1284, "sent": 1251, "delivered": 1240, "read": 903, "failed": 11, "opt_outs": 9 },
    "by_current_status": { "read": 903, "delivered": 337, "failed": 11, "skipped": 33 },
    "skipped_by_reason": { "missing_variables": 30, "opted_out": 3 }
  }
}
```

```bash
curl -sS "$BASE/outbound-sends/8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e/results" -H "X-API-Key: $KEY"
```

**Errors:** `404 OUTBOUND_SEND_NOT_FOUND`.

### List the messages of an outbound send

```
GET /organizations/{orgId}/projects/{projectId}/outbound-sends/{sendId}/recipients?status=failed&run_id=…&limit=100&offset=0
```

**Scopes:** `outbound:read`, `outbound:write`

Oldest first; filters `run_id`, `status`; `limit` default 100, max 1000. Returns [outbound message](#get-an-outbound-message) objects.

```bash
curl -sS "$BASE/outbound-sends/8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e/recipients?status=failed" -H "X-API-Key: $KEY"
```

**Errors:** `404 OUTBOUND_SEND_NOT_FOUND`.

### Get an outbound message

```
GET /organizations/{orgId}/projects/{projectId}/outbound-messages/{recipientId}
```

**Scopes:** `outbound:read`, `outbound:write`

One template message (from a broadcast, a connector-triggered notification or a single send).

| Field | Description |
|---|---|
| `source` | `broadcast`, `trigger` or `api`. |
| `send_id`, `run_id` | For broadcasts. |
| `participant_id`, `conversation_id`, `phone` | |
| `template`, `variables` | The template and the values used. |
| `status` | `queued`, `sending`, `sent`, `delivered`, `read`, `failed`, `skipped`, `cancelled`. |
| `skip_reason` | See results. |
| `message_id` | WhatsApp message ID (`wamid…`). |
| `error` | `{ code, title, message, details }` (Meta's error) or `null`. |
| `pricing` | `{ billable, category, pricing_model, type }` from Meta's status webhooks, or `null`. |
| `scheduled_for`, `sent_at`, `delivered_at`, `read_at`, `failed_at`, `created_at` | |

```json
{
  "success": true,
  "data": {
    "id": "3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7",
    "source": "api",
    "send_id": null,
    "run_id": null,
    "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
    "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
    "phone": "+447700900123",
    "template": { "template_id": "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d", "name": "entry_approved", "language": "en_GB", "category": "UTILITY" },
    "variables": { "body": ["DOC-77", "7", "10"] },
    "status": "read",
    "skip_reason": null,
    "message_id": "wamid.HBgMNDQ3NzAwOTAwMTIzFQIAERgSQjE2",
    "error": null,
    "pricing": { "billable": true, "category": "utility", "pricing_model": "PMP", "type": "regular" },
    "scheduled_for": null,
    "sent_at": "2027-07-15T09:00:02.000Z",
    "delivered_at": "2027-07-15T09:00:03.000Z",
    "read_at": "2027-07-15T09:04:41.000Z",
    "failed_at": null,
    "created_at": "2027-07-15T09:00:00.000Z"
  }
}
```

```bash
curl -sS "$BASE/outbound-messages/3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7" -H "X-API-Key: $KEY"
```

**Errors:** `404 OUTBOUND_MESSAGE_NOT_FOUND`.

---
## Media

Media that participants send (photos, PDF documents…) is stored by Crafter — in the organization's S3 bucket when one is configured, otherwise in MongoDB GridFS (up to `MEDIA_GRIDFS_MAX_MB`, default 16 MB). If the download from Meta failed, only Meta's media ID is kept (`storage: "none"`) and the file is fetched from Meta on first access. Media IDs appear in `media.received` events, flow variables (`{{entry.media_id}}`), participant documents and conversation messages.

A flow's `media.delete_after_forward` and `media.retention_days`, and the channel's `media_retention_days`, delete files automatically; deleted media answers `410 MEDIA_DELETED`.

### Get media details

```
GET /organizations/{orgId}/projects/{projectId}/media/{mediaId}
```

**Scopes:** `media:read`

Metadata plus a short-lived download link (when the file exists): an S3 presigned URL, or a signed Crafter URL ([signed download](#signed-media-download)) valid for `MEDIA_DOWNLOAD_URL_TTL_SEC` (default 300 s). Signed Crafter URLs are built on `PUBLIC_BASE_URL` (or the request's host).

```json
{
  "success": true,
  "data": {
    "id": "0f1e2d3c-4b5a-4968-8776-655443322110",
    "type": "image",
    "mime_type": "image/jpeg",
    "size": 183422,
    "filename": "lakeside.jpg",
    "storage": "gridfs",
    "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
    "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
    "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
    "forwarded_at": "2027-07-15T10:02:04.000Z",
    "delete_after": "2027-08-14T10:02:01.000Z",
    "deleted_at": null,
    "created_at": "2027-07-15T10:02:01.000Z",
    "download_url": "https://crafter.example.com/api/v1/external/media/0f1e2d3c-4b5a-4968-8776-655443322110/download?expires=1815646000&sig=9c4e…",
    "download_url_expires_at": "2027-07-16T08:05:00.000Z"
  }
}
```

`storage` is `s3`, `gridfs` or `none`. No `download_url` is returned for deleted media or `storage: "none"` (use the content endpoint).

```bash
curl -sS "$BASE/media/0f1e2d3c-4b5a-4968-8776-655443322110" -H "X-API-Key: $KEY"
```

**Errors:** `404 MEDIA_NOT_FOUND`.

### Download media content

```
GET /organizations/{orgId}/projects/{projectId}/media/{mediaId}/content
```

**Scopes:** `media:read`

Streams the file with `Content-Type` (the stored MIME type), `Content-Length`, `Content-Disposition: attachment; filename="…"` and `Cache-Control: private, no-store`. Unstored media is fetched from Meta first (and stored).

```bash
curl -sS "$BASE/media/0f1e2d3c-4b5a-4968-8776-655443322110/content" -H "X-API-Key: $KEY" -o lakeside.jpg
```

**Errors:** `404 MEDIA_NOT_FOUND`, `410 MEDIA_DELETED`, `404`/`409`/`502 MEDIA_UNAVAILABLE`.

---

## Events and webhook subscriptions

Every campaign-relevant fact — messages in and out, flow steps, consent, API calls, media, participants, documents, opt-outs, deliveries, template and connector changes — is written **once** to the event store. Read it with `GET /events` (for backfills and dashboards) and receive it in real time through **webhook subscriptions**. The payload is the same in both: the [event envelope](#event-envelope). Event types are listed in the [Event reference](#event-reference).

### List events

```
GET /organizations/{orgId}/projects/{projectId}/events
```

**Scopes:** `events:read`

| Query | Description |
|---|---|
| `type` | An exact type (`flow.option_selected`) or a prefix wildcard (`outbound.*`). |
| `participant_id`, `agent_id`, `flow_id`, `conversation_id`, `outbound_send_id` | Exact filters. |
| `from`, `to` | `occurred_at` ≥ `from` and < `to`. |
| `order` | `asc` (default) or `desc`. |
| `limit` | Default 100, max 1000. |
| `include_types` | Any value → the response also has `event_types` (the list of types). |

Events are sorted by `occurred_at`, then ID. There is no cursor: to page forward, repeat the query with `from` set to the last `occurred_at` you received and drop the events whose `id` you already have (several events can share a timestamp).

```bash
curl -sS "$BASE/events?type=outbound.*&from=2027-07-20T00:00:00Z&limit=500" -H "X-API-Key: $KEY"
```

```json
{
  "success": true,
  "data": [
    {
      "id": "evt_9f8e7d6c5b4a43219876fedcba012345",
      "type": "outbound.delivered",
      "occurred_at": "2027-07-20T09:30:04.000Z",
      "organization_id": "ORG_ID",
      "project_id": "PROJECT_ID",
      "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
      "flow_id": null,
      "flow_version": null,
      "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
      "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
      "outbound_send_id": "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e",
      "data": {
        "message_id": "wamid.HBgMNDQ3NzAwOTAwMTIzFQIAERgSQUJD",
        "kind": "template",
        "template": { "name": "points_reminder", "language": "en_GB", "category": "MARKETING" },
        "recipient": "447700900123",
        "pricing": { "billable": true, "category": "marketing", "pricing_model": "PMP", "type": "regular" }
      }
    }
  ]
}
```

### List event types

```
GET /organizations/{orgId}/projects/{projectId}/event-types
```

**Scopes:** `events:read`, `events:write`

```json
{ "success": true, "data": ["message.in", "message.out", "flow.started", "flow.node_entered", "flow.option_selected", "flow.input_invalid", "flow.completed", "flow.expired", "flow.handoff", "flow.keyword", "flow.consent_enforced", "flow.campaign_closed", "flow.error", "consent.accepted", "consent.declined", "consent.marketing_changed", "api_call.succeeded", "api_call.failed", "media.received", "media.deleted", "participant.created", "participant.updated", "participant.deleted", "document.status_changed", "opt_out", "opt_in", "outbound.sent", "outbound.delivered", "outbound.read", "outbound.failed", "outbound.skipped", "outbound_send.status_changed", "template.status_changed", "template.category_changed", "connector.health_changed", "connector.trigger_received", "ai_turn", "webhook.test"] }
```

```bash
curl -sS "$BASE/event-types" -H "X-API-Key: $KEY"
```

### Create a webhook subscription

```
POST /organizations/{orgId}/projects/{projectId}/webhook-subscriptions
```

**Scopes:** `events:write`

| Body field | Type | Required | Default | Description |
|---|---|---|---|---|
| `url` | string | yes | | `https://` endpoint (plain `http` only with `ALLOW_INSECURE_HTTP_ENDPOINTS=true`). The host must resolve to public addresses (unless `CONNECTOR_ALLOW_PRIVATE_NETWORKS=true`); no credentials in the URL. Redirects are not followed. |
| `name` | string | no | `""` | |
| `event_types` | string[] | no | `["*"]` | Exact types, `"*"`, or prefix wildcards such as `"outbound.*"`, `"flow.*"`. |
| `agent_ids` | string[] | no | `[]` (all) | Only events of these agents. Events without an agent (`connector.health_changed`, `webhook.test`) are then not delivered. |
| `all_projects` | boolean | no | `false` | `true` → every project of the organization. Not allowed for keys limited by `allowed_projects` (`403 PROJECT_ACCESS_DENIED`). |
| `active` | boolean | no | `true` | |

The signing **secret is returned once**, in `secret` (outside `data`). Store it to [verify signatures](#verifying-webhook-signatures).

```json
{ "name": "Campaign dashboard", "url": "https://dashboard.example.com/crafter/events", "event_types": ["outbound.*", "opt_out", "opt_in", "flow.*", "document.status_changed"] }
```

```json
{
  "success": true,
  "data": {
    "id": "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e",
    "name": "Campaign dashboard",
    "url": "https://dashboard.example.com/crafter/events",
    "project_id": "PROJECT_ID",
    "event_types": ["outbound.*", "opt_out", "opt_in", "flow.*", "document.status_changed"],
    "agent_ids": [],
    "active": true,
    "has_secret": true,
    "stats": { "delivered": 0, "failed": 0, "last_delivery_at": null, "last_failure_at": null, "last_error": null, "consecutive_failures": 0 },
    "created_at": "2027-06-01T09:15:00.000Z",
    "updated_at": "2027-06-01T09:15:00.000Z"
  },
  "secret": "whsec_0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071"
}
```

```bash
curl -sS -X POST "$BASE/webhook-subscriptions" -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Campaign dashboard","url":"https://dashboard.example.com/crafter/events","event_types":["outbound.*","opt_out","flow.*"]}'
```

**Errors:** `400 VALIDATION_ERROR` (no `url`; `event_types must be an array of strings`), `400 INVALID_URL` (`Only http(s) URLs are allowed`, `Plain http URLs are not allowed…`, `Credentials in the URL are not allowed`, `<host> resolves to a private or reserved address`).

### List webhook subscriptions

```
GET /organizations/{orgId}/projects/{projectId}/webhook-subscriptions
```

**Scopes:** `events:read`, `events:write`

The project's subscriptions and the organization-wide ones (`project_id: null`), newest first. Secrets are never returned (`has_secret`). `stats` shows `delivered`, `failed`, `last_delivery_at`, `last_failure_at`, `last_error` and `consecutive_failures`.

```bash
curl -sS "$BASE/webhook-subscriptions" -H "X-API-Key: $KEY"
```

```json
{ "success": true, "data": [ { "id": "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e", "name": "Campaign dashboard", "url": "https://dashboard.example.com/crafter/events", "project_id": "PROJECT_ID", "event_types": ["outbound.*", "opt_out", "opt_in", "flow.*", "document.status_changed"], "agent_ids": [], "active": true, "has_secret": true, "stats": { "delivered": 18240, "failed": 3, "last_delivery_at": "2027-07-20T09:31:00.000Z", "last_failure_at": "2027-07-18T02:00:12.000Z", "last_error": "Webhook answered HTTP 503", "consecutive_failures": 0 }, "created_at": "2027-06-01T09:15:00.000Z", "updated_at": "2027-07-20T09:31:00.000Z" } ] }
```

### Update a webhook subscription

```
PATCH /organizations/{orgId}/projects/{projectId}/webhook-subscriptions/{subscriptionId}
```

**Scopes:** `events:write`

Body (all optional): `name`, `url` (checked again), `event_types`, `agent_ids`, `active`. Setting `active: true` resets `consecutive_failures` — use it to re-enable a subscription that Crafter disabled after a `410`. **Response:** `200` with the subscription.

```bash
curl -sS -X PATCH "$BASE/webhook-subscriptions/b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e" -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"active":true}'
```

**Errors:** `404 SUBSCRIPTION_NOT_FOUND`, `400 INVALID_URL`, `400 VALIDATION_ERROR`.

### Delete a webhook subscription

```
DELETE /organizations/{orgId}/projects/{projectId}/webhook-subscriptions/{subscriptionId}
```

**Scopes:** `events:write` · **Response:** `200 { "success": true }`. Pending deliveries to it are dropped.

```bash
curl -sS -X DELETE "$BASE/webhook-subscriptions/b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e" -H "X-API-Key: $KEY"
```

**Errors:** `404 SUBSCRIPTION_NOT_FOUND`.

### Rotate a subscription secret

```
POST /organizations/{orgId}/projects/{projectId}/webhook-subscriptions/{subscriptionId}/rotate-secret
```

**Scopes:** `events:write` · No body.

Returns the new secret once. Every delivery from then on — including retries of earlier events — is signed with the new secret only. To rotate without dropping deliveries, make your receiver accept both secrets for a few minutes (verify against the new one, fall back to the old one), then remove the old one.

```json
{ "success": true, "secret": "whsec_7e8f90a1b2c3d4e5f60718293a4b5c6d0a1b2c3d4e5f6071" }
```

```bash
curl -sS -X POST "$BASE/webhook-subscriptions/b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e/rotate-secret" -H "X-API-Key: $KEY"
```

**Errors:** `404 SUBSCRIPTION_NOT_FOUND`.

### Test a webhook subscription

```
POST /organizations/{orgId}/projects/{projectId}/webhook-subscriptions/{subscriptionId}/test
```

**Scopes:** `events:write` · No body.

Records a `webhook.test` event and delivers it to **this subscription only**, once (no retries), signed like any delivery. Its `event_types` and `agent_ids` filters are not applied; an inactive subscription receives nothing. The event is also visible in `GET /events`.

```json
{ "success": true, "data": { "event_id": "evt_0c1d2e3f4a5b46c7d8e9f0a1b2c3d4e5" } }
```

Delivered body:

```json
{ "id": "evt_0c1d2e3f4a5b46c7d8e9f0a1b2c3d4e5", "type": "webhook.test", "occurred_at": "2027-06-01T09:16:00.000Z", "organization_id": "ORG_ID", "project_id": "PROJECT_ID", "agent_id": null, "flow_id": null, "flow_version": null, "participant_id": null, "conversation_id": null, "outbound_send_id": null, "data": { "subscription_id": "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e", "message": "Test delivery from Crafter" } }
```

```bash
curl -sS -X POST "$BASE/webhook-subscriptions/b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e/test" -H "X-API-Key: $KEY"
```

**Response:** `202`. **Errors:** `404 SUBSCRIPTION_NOT_FOUND`.

---

## Statistics

Statistics are computed on request from the event store, participants, outbound messages and per-message delivery records. All endpoints take `from` and `to` (ISO dates; `from` inclusive, `to` exclusive; both optional) and an optional `agent_id`.

### Flow statistics

```
GET /organizations/{orgId}/projects/{projectId}/stats/flows/{flowId}?from=2027-06-01&to=2027-07-01
```

**Scopes:** `stats:read`

| Query | Description |
|---|---|
| `from`, `to`, `agent_id` | |
| `api_node` | Count only `api_call.succeeded` of this node in the funnel's last step (e.g. `submit_entry`). |
| `limit` | Rows of `top_options` / `top_faq` (default 20, max 100). |
| `faq_tag` | `analytics_tag` used for `top_faq` (default `faq`). |

| Field | Description |
|---|---|
| `funnel[]` | `conversation_started` (distinct conversations with `flow.started`) → `consent_accepted` → `first_media_sent` (`media.received`) → `api_success` (`api_call.succeeded`), each in distinct participants, with `rate_from_previous` (0–1, 3 decimals; `null` for the first step or after a zero). |
| `nodes[]` | Per node: `entered` (count of `flow.node_entered`), distinct `participants`, `invalid_inputs` (`flow.input_invalid`). |
| `top_options[]` | Most chosen buttons/rows (`flow.option_selected`): `{ node, option, title, count }`. |
| `top_faq[]` | The same, only options tagged `faq_tag` (the option's or its node's `analytics_tag`). |
| `ai[]` | AI usage per month (see [AI statistics](#ai-statistics)). |

```json
{
  "success": true,
  "data": {
    "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
    "from": "2027-06-01",
    "to": "2027-07-01",
    "funnel": [
      { "step": "conversation_started", "count": 5120, "rate_from_previous": null },
      { "step": "consent_accepted", "count": 4410, "rate_from_previous": 0.861 },
      { "step": "first_media_sent", "count": 3302, "rate_from_previous": 0.749 },
      { "step": "api_success", "count": 3187, "rate_from_previous": 0.965 }
    ],
    "nodes": [
      { "node": "main_menu", "node_type": "list", "entered": 12840, "participants": 4398, "invalid_inputs": 311 },
      { "node": "ask_entry", "node_type": "collect_media", "entered": 6120, "participants": 3350, "invalid_inputs": 208 }
    ],
    "top_options": [
      { "node": "main_menu", "option": "send_entry", "title": "Send a photo", "count": 6010 },
      { "node": "main_menu", "option": "my_entries", "title": "My entries", "count": 2210 }
    ],
    "top_faq": [
      { "node": "faq_menu", "option": "faq_valid", "title": "Which photos count?", "count": 540 },
      { "node": "faq_menu", "option": "faq_time", "title": "How long does it take?", "count": 388 }
    ],
    "ai": []
  }
}
```

```bash
curl -sS "$BASE/stats/flows/9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d?from=2027-06-01&to=2027-07-01&api_node=submit_entry" -H "X-API-Key: $KEY"
```

**Errors:** `404 FLOW_NOT_FOUND`.

### Participant statistics

```
GET /organizations/{orgId}/projects/{projectId}/stats/participants?from=…&to=…&agent_id=…&flow_id=…
```

**Scopes:** `stats:read`

For the given agent, or every agent of the project (only those using `flow_id` when given): `new` (participants created in the range), `active` (distinct participants with a `message.in`), `opt_outs` (`opt_out` events).

```json
{ "success": true, "data": { "new": 1820, "active": 4398, "opt_outs": 57 } }
```

```bash
curl -sS "$BASE/stats/participants?from=2027-07-01&to=2027-08-01" -H "X-API-Key: $KEY"
```

### AI statistics

```
GET /organizations/{orgId}/projects/{projectId}/stats/ai?from=…&to=…&agent_id=…&flow_id=…
```

**Scopes:** `stats:read`

AI steps (`ai_turn` events) grouped by month and flow: `turns`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `cost` (as reported by the provider integration), `guarded` (turns where the AI guard replaced the answer), distinct `conversations`.

```json
{ "success": true, "data": [ { "month": "2027-07", "flow_id": "3c4d5e6f-7a8b-4c9d-8e0f-a1b2c3d4e5f6", "turns": 2310, "prompt_tokens": 1983000, "completion_tokens": 201400, "total_tokens": 2184400, "cost": 0.6214, "guarded": 14, "conversations": 905 } ] }
```

```bash
curl -sS "$BASE/stats/ai?from=2027-07-01" -H "X-API-Key: $KEY"
```

### Outbound statistics

```
GET /organizations/{orgId}/projects/{projectId}/stats/outbound?from=…&to=…&agent_id=…
```

**Scopes:** `stats:read`

Per outbound send (up to 200, newest first; with a range, sends created or last run in it): `targeted`, `sent`, `delivered`, `read`, `failed`, `skipped`, `opt_outs` (recipients who opted out after the send's first run).

```json
{ "success": true, "data": [ { "send_id": "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e", "name": "Points reminder — July", "status": "completed", "template": "points_reminder", "category": "MARKETING", "targeted": 1284, "sent": 1251, "delivered": 1240, "read": 903, "failed": 11, "skipped": 33, "opt_outs": 9 } ] }
```

```bash
curl -sS "$BASE/stats/outbound?from=2027-07-01" -H "X-API-Key: $KEY"
```

### Cost estimate

```
GET /organizations/{orgId}/projects/{projectId}/stats/cost?from=…&to=…&agent_id=…
```

**Scopes:** `stats:read`

Estimated Meta cost of every outgoing message with pricing information (from Meta's status webhooks) in the range: billable messages per pricing category (and recipient country) × the organization's [rate card](#set-the-rate-card). Categories without a rate are counted in `unpriced_messages`; `complete` is `true` only when a rate card exists and every billable message was priced. Meta's invoices are authoritative.

```json
{
  "success": true,
  "data": {
    "currency": "EUR",
    "total_estimated_cost": 64.3347,
    "complete": true,
    "by_category": [
      { "category": "marketing", "messages": 1251, "billable_messages": 1251, "estimated_cost": 55.6695, "unpriced_messages": 0 },
      { "category": "utility", "messages": 512, "billable_messages": 498, "estimated_cost": 8.6652, "unpriced_messages": 0 },
      { "category": "service", "messages": 20114, "billable_messages": 0, "estimated_cost": 0, "unpriced_messages": 0 }
    ],
    "note": "Estimate from your rate card; Meta invoices are authoritative."
  }
}
```

```bash
curl -sS "$BASE/stats/cost?from=2027-07-01&to=2027-08-01" -H "X-API-Key: $KEY"
```

### Get the rate card

```
GET /organizations/{orgId}/projects/{projectId}/stats/rate-card
```

**Scopes:** `stats:read` · The organization's rate card, or `data: null`.

```json
{ "success": true, "data": { "currency": "EUR", "default": { "marketing": 0.0445, "utility": 0.0174, "authentication": 0.0174, "service": 0 }, "by_country": { "44": { "marketing": 0.0445, "utility": 0.0174 }, "33": { "marketing": 0.0509, "utility": 0.02 } } } }
```

```bash
curl -sS "$BASE/stats/rate-card" -H "X-API-Key: $KEY"
```

### Set the rate card

```
PUT /organizations/{orgId}/projects/{projectId}/stats/rate-card
```

**Scopes:** `outbound:write`

Replaces the **organization's** rate card (shared by all its projects). `currency` (default `EUR`), `default` and `by_country` (keyed by country calling code without `+`) hold rates per message for `marketing`, `utility`, `authentication`, `service` (and any other category Meta reports, lowercase). Rates must be non-negative numbers. **Response:** `200 { "success": true }`.

```bash
curl -sS -X PUT "$BASE/stats/rate-card" -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"currency":"EUR","default":{"marketing":0.0445,"utility":0.0174,"authentication":0.0174,"service":0},"by_country":{"33":{"marketing":0.0509,"utility":0.02}}}'
```

**Errors:** `400 VALIDATION_ERROR` (`default.marketing must be a non-negative number`).

---

## Public endpoints

These two endpoints are not under `/organizations/...` and don't use the API-key scopes of the scoped routes.

### Connector trigger

```
POST /api/v1/external/connectors/{connectorId}/trigger
```

**Rate limit:** `CONNECTOR_TRIGGER_RATE_PER_SECOND` (default 50/s per IP).

An outside system tells Crafter that something changed for a participant — a document was validated or rejected, points changed… The connector's `inbound.enabled` must be `true`.

**Authentication** — one of:

1. **Signature** (recommended): `X-Crafter-Timestamp` and `X-Crafter-Signature` computed with the connector's inbound secret, exactly like [webhook signatures](#verifying-webhook-signatures) (`v1=` + hex HMAC-SHA256 of `timestamp + "." + rawBody`, ±300 s). Sign the exact bytes you send.
2. **API key** (`X-API-Key` or `Authorization: Bearer`) with scope `connectors:write`, of the connector's organization and allowed for its project — only when `inbound.allow_api_key` is `true` (the default; the example connector sets it to `false`).

Send `Content-Type: application/json`.

**Payload.** Crafter reads the payload through the connector's `inbound.mapping` (JSONPaths; defaults in brackets):

| Mapping key | Default path | Meaning |
|---|---|---|
| `event` | `$.event` | Event name matched by the flow's `triggers[].event` (`"updated"` when absent). |
| `phone` | `$.participant.phone` | **Required** (falls back to a top-level `phone`). |
| `agent_id` | `$.agent_id` | Optional: only this agent's participant (created if missing). Without it, every participant with this phone in the connector's project is updated. |
| `idempotency_key` | `$.idempotency_key` | Deduplication key; without it, the SHA-256 of the raw body is used. |
| `document_ref` | `$.document.reference` | `external_ref` of a [participant document](#list-participant-documents). |
| `document_status` | `$.document.status` | Normalised: `validated`/`valid`/`approved`/`accepted` → `validated`; `rejected`/`invalid`/`refused`/`declined` → `rejected`; `pending`/`in_review`/`processing` → `pending`; `failed` → `failed`; anything else → `pending`. |
| `document_reason` | `$.document.reason` | |
| `variables` | — | `{ variable: "$.path" }` merged into the participant's variables. Without a `variables` mapping, a top-level `variables` object in the payload is merged as is. |

Example payload for the example connector (`phone` mapped to `$.member.phone`, `idempotency_key` to `$.id`, document reference to `$.document.id`, `variables` to `$.member.points` / `$.member.goal`):

```json
{
  "id": "evt-20270715-000123",
  "event": "document_status_changed",
  "member": { "phone": "+447700900123", "points": 8, "goal": 10 },
  "document": { "id": "DOC-77", "status": "validated" }
}
```

```bash
BODY='{"id":"evt-20270715-000123","event":"document_status_changed","member":{"phone":"+447700900123","points":8,"goal":10},"document":{"id":"DOC-77","status":"validated"}}'
TS=$(date +%s)
SIG="v1=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$INBOUND_SECRET" -hex | sed 's/^.* //')"
curl -sS -X POST "$CRAFTER/connectors/5b6f3c0e-8d1a-4f7b-9a2e-3c4d5e6f7a81/trigger" \
  -H "Content-Type: application/json" -H "X-Crafter-Timestamp: $TS" -H "X-Crafter-Signature: $SIG" \
  --data-raw "$BODY"
```

**Response:** `202` once the trigger is durably queued:

```json
{ "success": true, "accepted": true, "duplicate": false, "idempotency_key": "evt-20270715-000123" }
```

A repeated trigger with the same idempotency key (or identical body) also answers `202`, with `"duplicate": true`, and is not processed again.

**Processing** (asynchronous, queue `connector_trigger`). For each matching participant:

1. emits `connector.trigger_received`;
2. merges the mapped variables (emits `participant.updated`, `source: "trigger"`);
3. if the document reference matches one of the participant's documents and a status is given, updates the document's status and reason, recounts `document_counts`, emits `document.status_changed`;
4. evaluates the **published** flow's `triggers` rules (`event` match or `"*"`, optional `when` condition over `{ event, document, participant, variables, payload, now }`): `set_variables`, and `send_template` — queues the template for the participant (deduplicated per trigger, rule and participant; opt-out and marketing consent apply).

Triggers for phones without a participant (and without `agent_id`) are accepted but change nothing.

**Errors:**

| Status | Code | When |
|---|---|---|
| 404 | `TRIGGER_NOT_FOUND` | Unknown connector, inbound disabled, or an API key of another organization/project. |
| 401 | `INVALID_SIGNATURE` | Signature present but wrong; the body has `reason`: `missing_signature`, `invalid_timestamp`, `timestamp_out_of_tolerance`, `invalid_signature`, `no_secret`. |
| 401 | `SIGNATURE_REQUIRED` | API key used but `inbound.allow_api_key` is `false`. |
| 401 | `AUTH_REQUIRED` | Neither a signature nor an API key. |
| 401/403 | API-key codes | See [Authentication](#authentication). |
| 400 | `PHONE_REQUIRED` | No phone in the payload. |
| 400 | `INVALID_PHONE` | |
| 429 | — | Rate limit. |
| 500 | `TRIGGER_FAILED` | |

### Signed media download

```
GET /api/v1/external/media/{mediaId}/download?expires=<unix seconds>&sig=<hex>
```

**Rate limit:** 120 requests per minute per IP.

The short-lived link returned by [Get media details](#get-media-details). No API key: the signature authorises the download until `expires`, so treat the link as a secret. Same response headers as the [content endpoint](#download-media-content).

```bash
curl -sS -o lakeside.jpg "https://crafter.example.com/api/v1/external/media/0f1e2d3c-4b5a-4968-8776-655443322110/download?expires=1815646000&sig=9c4e…"
```

**Errors:** `403 INVALID_LINK` (bad or expired signature), `404 MEDIA_NOT_FOUND`, `410 MEDIA_DELETED`, `404`/`409`/`502 MEDIA_UNAVAILABLE`, `500 DOWNLOAD_FAILED`.

---
## Event reference

### Event envelope

Every event — in `GET /events`, the participant timeline and webhook deliveries — has this shape:

| Field | Type | Description |
|---|---|---|
| `id` | string | `evt_<32 hex>`. Unique per event; the same in every delivery attempt and in `GET /events`. **Deduplicate on it.** |
| `type` | string | One of the types below. |
| `occurred_at` | string | When it happened (for `outbound.sent/delivered/read/failed`, Meta's status timestamp). |
| `organization_id` | string | |
| `project_id` | string \| null | |
| `agent_id` | string \| null | |
| `flow_id` | string \| null | Set on events of flow conversations. |
| `flow_version` | number \| null | The version the conversation runs. |
| `participant_id` | string \| null | |
| `conversation_id` | string \| null | |
| `outbound_send_id` | string \| null | Set on events of broadcast messages and sends. |
| `data` | object | Type-specific, below. |

```json
{
  "id": "evt_5c6d7e8f9a0b41c2d3e4f5a6b7c8d9e0",
  "type": "flow.option_selected",
  "occurred_at": "2027-07-15T10:01:12.000Z",
  "organization_id": "ORG_ID",
  "project_id": "PROJECT_ID",
  "agent_id": "7f3a1c5e-2b4d-4e6f-8a9b-c0d1e2f3a4b5",
  "flow_id": "9e2d4b1a-6c3f-4a8e-b5d7-1f2e3a4b5c6d",
  "flow_version": 2,
  "participant_id": "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70",
  "conversation_id": "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f",
  "outbound_send_id": null,
  "data": { "node": "main_menu", "option": "send_entry", "title": "Send a photo", "tag": null }
}
```

Events are emitted once per fact (each emitter uses a deduplication key, so a retried job doesn't record an event twice), but **deliveries are not ordered**: sort by `occurred_at` if order matters. Ignore unknown fields and unknown types — new ones may be added.

### Event types

**Emitter** tells you where the event comes from:

- **Engine** — the flow engine, for flow-agent conversations. Recorded by the flow runtime after the turn is stored, with `agent_id`, `flow_id`, `flow_version`, `participant_id` and `conversation_id` set. (The same events are returned, not recorded, by [simulate](#simulate-a-flow).)
- **Runtime** — the flow runtime (outbox delivery, session expiry).
- **Channel** — inbound message handling for agents that are not flow agents, and opt-out handling for every agent.
- **Outbound** — template sends (broadcasts, triggered notifications, single sends).
- **Delivery** — Meta status webhooks (sent / delivered / read / failed) of any outgoing WhatsApp message.
- **Connector** — connector health and inbound triggers.
- **Participants** — participant records (flows, triggers, this API).
- **Templates** — Meta template webhooks.
- **API** — calls to this API.

| Type | Emitter | `data` |
|---|---|---|
| `message.in` | Engine | `{ channel, message_id, kind, text }` — `kind` is the flow input kind (`text`, `choice`, `media`); `text` is the participant's text (first 500 characters) for text inputs, otherwise `null`. |
| `message.in` | Channel | `{ channel, message_id, kind: "text" \| "choice" \| "media", reply_id }` — non-flow agents. Not emitted for opt-out/opt-in messages. |
| `message.out` | Runtime | `{ channel, message_id, kind: "flow", type: "text" \| "buttons" \| "list" \| "media", node }` — a flow message was sent (with flow context). |
| `message.out` | Outbound | `{ channel: "whatsapp", message_id, kind: "template", template: { template_id, name, language, category }, source: "broadcast" \| "trigger" \| "api" }`. |
| `message.out` | Channel | `{ channel, message_id, kind: "agent" }` — reply of a non-flow agent. |
| `flow.started` | Engine | `{ start_node, reason: "new" \| "restart" \| "expired" }`. |
| `flow.node_entered` | Engine | `{ node, node_type, tag }` — `tag` is the node's `analytics_tag`. |
| `flow.option_selected` | Engine | `{ node, option, title, tag }` — a button or list row was chosen (`title` in the participant's locale; `tag` from the option or its node). |
| `flow.input_invalid` | Engine | `{ node, reason, retries }` — input not accepted at this step. |
| `flow.completed` | Engine | `{ node }`, or `{ node, reason: "max_retries" }`. |
| `flow.expired` | Runtime | `{ node }` — the session expired (`session.expiry_minutes` without input). |
| `flow.handoff` | Engine | `{ node, reason }` — handed to a human (`reason` from the node, or `"max_retries"`). |
| `flow.keyword` | Engine | `{ node, goto }` — a global keyword (e.g. "menu") jumped to `goto`. |
| `flow.consent_enforced` | Engine | `{ requested, gate }` — a step that needs consent was requested before it; the consent gate ran instead. |
| `flow.campaign_closed` | Engine | `{ schedule: "not_started" \| "ended" }` — message outside the flow's `schedule`. |
| `flow.error` | Engine | `{ error: "step_limit" \| "unknown_node" \| "unknown_node_type", node, node_type? }`. |
| `consent.accepted` | Engine | `{ node, terms_version, source: "flow" \| "connector", marketing, marketing_mode }`. `source` is `connector` when the gate's `check_action` found existing consent. `marketing` (`true` or `false`) is the participant's marketing consent after this step. `marketing_mode` is the gate's setting: `none`, `combined` or `optional`. |
| `consent.marketing_changed` | Participants | `{ marketing, change: "granted" \| "withdrawn", source, mode, version }` — the participant's marketing consent changed. `source` is `flow:<flow_id>:<node_id>`, `connector:<flow_id>:<node_id>`, `api` (participant `PATCH`) or `opt_out` (opt-out keyword, payload or `PATCH` with `opt_out: true`). `mode` is `combined` or `optional` for consent gates, else `null`. `version` is the text version, or `null`. Recording the same value again emits nothing. |
| `consent.declined` | Engine | `{ node, terms_version }`. |
| `api_call.succeeded` | Engine | `{ node, connector, action, status, branch, latency_ms, result, error }` — a connector call of an `api_call` step or consent gate; `result` = mapped outputs. |
| `api_call.failed` | Engine | Same fields; `branch` is `error`, `timeout` or an error-mapping branch; `error` = `{ type, message, status }`. |
| `media.received` | Engine | `{ node, media_id, mime_type, size }` — accepted by a `collect_media` step. |
| `media.received` | Channel | `{ channel, media_id, mime_type, size, stored }` — non-flow agents. |
| `media.deleted` | Media | `{ media_id, reason: "deleted_after_forward" \| "retention" \| "gdpr_retention" \| "gdpr_erasure" }`. |
| `participant.created` | Participants | `{ phone }` — first message, first template send, or a trigger with `agent_id`. |
| `participant.updated` | Participants | `{ source: "flow" \| "trigger" \| "api", variables }` — `variables` is the patch as applied (`null` = key deleted). |
| `participant.deleted` | API | `{ participant_id, reason: "gdpr_erasure" }` — the envelope's `participant_id` is `null` (the participant no longer exists). Delete your copy of their data. |
| `document.status_changed` | Connector | `{ document_id, reference, from, to, reason }` — from a connector trigger; `conversation_id` is the document's conversation. |
| `opt_out` | Channel | `{ source: "keyword:<WORD>" \| "payload:<payload>", channel, mode: "flow" \| "agent" \| "human" }`. |
| `opt_out` | API | `{ source: "api" }` (participant `PATCH`). |
| `opt_in` | Channel / API | Same shapes as `opt_out` (opt-in keyword, or `PATCH` with `opt_out: false`). |
| `outbound.sent` | Delivery | `{ message_id, kind, template, recipient, pricing }` — `kind` is `template`, `flow`, or `unknown` (messages Crafter didn't record at send time, e.g. LLM agent replies); `template` is `{ name, language, category }` or `null`; `recipient` is the wa_id (digits); `pricing` is Meta's `{ billable, category, pricing_model, type }` or `null`. Emitted once per message and status. |
| `outbound.delivered` | Delivery | Same as `outbound.sent`. |
| `outbound.read` | Delivery | Same as `outbound.sent`. |
| `outbound.failed` | Delivery | Same as `outbound.sent` plus `errors` (Meta's error list). |
| `outbound.failed` | Outbound | `{ recipient_id, template, error: { code, title, message, details }, stage: "send" }` — Meta refused a template send permanently. |
| `outbound.skipped` | Outbound | `{ recipient_id, reason, source, template, stage? }` — a template message was not sent. At queue time `reason` is `opted_out`, `no_marketing_consent`, `missing_variables` or `template_<status>`; at send time (`stage: "send"`, the participant changed after queueing) it is `opted_out`, `no_marketing_consent` or `participant_deleted`. |
| `outbound_send.status_changed` | Outbound | Run started: `{ status: "running", run_id, targeted }`. Run finished: `{ status: "completed" \| "scheduled", run_id }`. Pause/resume/cancel: `{ status, previous }`. Scheduled: `{ status: "scheduled", previous, next_run_at }`. Failed at run time: `{ status: "failed", previous, reason }` (e.g. the template is no longer approved). |
| `template.status_changed` | Templates | `{ template_id, name, language, meta_template_id, from, to, event, reason }` — `event` is Meta's event (`APPROVED`, `REJECTED`, `PAUSED`, `FLAGGED`…; `FLAGGED` sets quality `RED` and leaves the status). Quality updates: `{ template_id, name, language, meta_template_id, from, to, quality: true }` (`from`/`to` are quality scores). |
| `template.category_changed` | Templates | `{ template_id, name, language, meta_template_id, from, to }`. |
| `connector.health_changed` | Connector | `{ connector_id, name, from, to, last_error }` — health became or stopped being `failing`, or left `unknown`. `agent_id` is `null`. |
| `connector.trigger_received` | Connector | `{ connector_id, event, document: { reference, status, reason }, variables }` — one per matched participant. |
| `ai_turn` | Engine | `{ node, model, prompt_tokens, completion_tokens, total_tokens, cost, tools_used: [{ tool, ok }], exit, guard }` — one AI step. |
| `webhook.test` | API | `{ subscription_id, message }`. |

---

## Verifying webhook signatures

### What Crafter sends

Each event is POSTed to the subscription URL as JSON, one event per request:

```
POST /crafter/events HTTP/1.1
Content-Type: application/json
User-Agent: Crafter-Webhooks/1.0
X-Crafter-Event-Id: evt_5c6d7e8f9a0b41c2d3e4f5a6b7c8d9e0
X-Crafter-Event-Type: flow.option_selected
X-Crafter-Delivery-Attempt: 1
X-Crafter-Timestamp: 1815645672
X-Crafter-Signature: v1=6f0d9c3e5b1a...e2

{"id":"evt_5c6d7e8f9a0b41c2d3e4f5a6b7c8d9e0","type":"flow.option_selected",...}
```

| Header | Meaning |
|---|---|
| `X-Crafter-Event-Id` | The event `id`. The same on every retry. |
| `X-Crafter-Event-Type` | The event `type`. |
| `X-Crafter-Delivery-Attempt` | 1 for the first attempt, 2 for the first retry… |
| `X-Crafter-Timestamp` | Unix time (seconds) when this attempt was signed. |
| `X-Crafter-Signature` | `v1=` + hex HMAC-SHA256, keyed with the subscription secret, of `<X-Crafter-Timestamp> + "." + <raw request body>`. |

### How to verify

1. Read the **raw body bytes** before any JSON parsing. Re-serialising parsed JSON doesn't reproduce the bytes (key order, spacing, Unicode escapes) and the signature won't match.
2. Reject the request if `X-Crafter-Timestamp` is more than **300 seconds** from your clock (replay protection; the timestamp is part of the signed string, so it can't be changed without breaking the signature).
3. Compute `HMAC-SHA256(secret, timestamp + "." + rawBody)` as hex and compare it with the value after `v1=` in **constant time**.
4. During a [secret rotation](#rotate-a-subscription-secret), accept either secret.
5. Deduplicate on `X-Crafter-Event-Id` (deliveries are at-least-once), then answer **2xx quickly** and process asynchronously. Deliveries time out after 10 s by default.

**Node.js (Express)**

```js
const crypto = require('crypto');
const express = require('express');

const SECRETS = [process.env.CRAFTER_WEBHOOK_SECRET]; // add the previous secret while rotating
const TOLERANCE_SEC = 300;

function verifyCrafterSignature(rawBody, timestamp, signature, secrets = SECRETS) {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > TOLERANCE_SEC) return false;
  const provided = String(signature).replace(/^v1=/, '');
  if (!/^[0-9a-f]{64}$/i.test(provided)) return false;
  const given = Buffer.from(provided, 'hex');
  return secrets.filter(Boolean).some(secret => {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]))
      .digest();
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
}

const app = express();

// express.raw keeps the exact bytes in req.body (a Buffer)
app.post('/crafter/events', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  const ok = verifyCrafterSignature(req.body, req.get('X-Crafter-Timestamp'), req.get('X-Crafter-Signature'));
  if (!ok) return res.status(401).send('invalid signature');

  const event = JSON.parse(req.body.toString('utf8'));
  if (await seenBefore(event.id)) return res.sendStatus(200); // duplicate delivery
  await enqueueForProcessing(event); // your queue
  return res.sendStatus(200);
});
```

**Python (Flask)**

```python
import hashlib
import hmac
import json
import os
import time

from flask import Flask, abort, request

SECRETS = [os.environ["CRAFTER_WEBHOOK_SECRET"]]  # add the previous secret while rotating
TOLERANCE_SEC = 300

def verify_crafter_signature(raw_body: bytes, timestamp: str, signature: str, secrets=SECRETS) -> bool:
    if not timestamp or not signature:
        return False
    try:
        ts = float(timestamp)
    except ValueError:
        return False
    if abs(time.time() - ts) > TOLERANCE_SEC:
        return False
    provided = signature[3:] if signature.startswith("v1=") else signature
    signed = timestamp.encode("utf-8") + b"." + raw_body
    for secret in filter(None, secrets):
        expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
        if hmac.compare_digest(expected, provided.lower()):
            return True
    return False

app = Flask(__name__)

@app.post("/crafter/events")
def crafter_events():
    raw = request.get_data()  # raw bytes, before any JSON parsing
    if not verify_crafter_signature(raw, request.headers.get("X-Crafter-Timestamp", ""),
                                    request.headers.get("X-Crafter-Signature", "")):
        abort(401)
    event = json.loads(raw)
    if seen_before(event["id"]):  # duplicate delivery
        return "", 200
    enqueue_for_processing(event)  # your queue
    return "", 200
```

### Signing inbound connector triggers

[Connector triggers](#connector-trigger) use the same scheme in the other direction, keyed with the connector's **inbound secret**. Crafter checks the timestamp (±300 s) and the signature over the exact bytes it received.

**Node.js**

```js
const crypto = require('crypto');

async function sendTrigger(connectorId, payload, inboundSecret) {
  const body = JSON.stringify(payload); // sign and send these exact bytes
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = 'v1=' + crypto.createHmac('sha256', inboundSecret).update(`${timestamp}.${body}`).digest('hex');
  const res = await fetch(`https://crafter.example.com/api/v1/external/connectors/${connectorId}/trigger`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Crafter-Timestamp': timestamp, 'X-Crafter-Signature': signature },
    body,
  });
  if (res.status !== 202) throw new Error(`Trigger refused: ${res.status} ${await res.text()}`);
  return res.json(); // { success, accepted, duplicate, idempotency_key }
}
```

**Python**

```python
import hashlib, hmac, json, time
import requests

def send_trigger(connector_id: str, payload: dict, inbound_secret: str) -> dict:
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")  # sign and send these exact bytes
    timestamp = str(int(time.time()))
    signature = "v1=" + hmac.new(inbound_secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    res = requests.post(
        f"https://crafter.example.com/api/v1/external/connectors/{connector_id}/trigger",
        data=body,
        headers={"Content-Type": "application/json", "X-Crafter-Timestamp": timestamp, "X-Crafter-Signature": signature},
        timeout=10,
    )
    res.raise_for_status()
    return res.json()
```

Give every trigger a stable idempotency key (mapped by `inbound.mapping.idempotency_key`) so retries on your side are deduplicated.

---

## Retries, deduplication and delivery guarantees

All background work runs on a durable job queue in MongoDB, shared by every Crafter instance. A job is claimed atomically by one worker; a job whose worker crashed is claimed again after 5 minutes. A failed job is retried after `min(2 s × 2^n, 30 min)`, where `n` is the number of attempts made so far (4 s, 8 s, 16 s…), unless the error says when to retry or that retrying is pointless. Jobs carry deduplication keys: enqueuing a job whose key already exists is a no-op. Completed jobs are kept, so a deduplication key stays "used".

### Event deliveries (webhooks)

- **One job per event and subscription** (deduplication key `<event id>:<subscription id>`), queue `event_delivery`, so an event is never queued twice for the same subscription — even when the code that emitted it is retried.
- **Success** = any `2xx` answer. Anything else (other statuses, timeouts after `EVENT_DELIVERY_TIMEOUT_MS` = 10 s, network errors, redirects — they are not followed) is a failure.
- **Retries:** up to `EVENT_DELIVERY_MAX_ATTEMPTS` attempts in total (default **10**), with the backoff above: with the defaults the last attempt is about 34 minutes after the first. A `429` with a numeric `Retry-After` (seconds) is retried after that delay instead.
- **`410 Gone`** stops retries and **disables the subscription** (`active: false`). Re-enable it with `PATCH { "active": true }`.
- Other failures never disable a subscription; `stats.consecutive_failures` and `stats.last_error` show the trouble. After the last attempt the delivery is abandoned — the event stays in the event store: backfill with `GET /events` (for example from the time of `stats.last_failure_at`).
- Deliveries to an inactive or deleted subscription are dropped, not retried later.
- **At-least-once:** a delivery that reached you but whose answer was lost (timeout, crash) is sent again with the same `X-Crafter-Event-Id`. **Receivers must deduplicate on `X-Crafter-Event-Id`** (or `body.id`).
- Order is not guaranteed (8 deliveries run in parallel per instance by default, and retries reorder). Use `occurred_at`.

### Inbound WhatsApp webhooks

- Meta's webhook is answered `200` **only after** it is written to the queue `channel_inbound`. If storing fails, Crafter answers `500` and Meta redelivers.
- **Deduplication by Meta's IDs:** messages by message ID (`wamid`), statuses by status ID + status, echoes by their IDs (other payloads by a hash of the body). Meta's redeliveries are no-ops. Message processing is also idempotent per message ID (a message already stored on the conversation, or already applied by the flow, is not processed again).
- **Order:** jobs are partitioned per agent and sender; a sender's messages run strictly in arrival order (across instances), different senders in parallel.
- Retries: up to `CHANNEL_INBOUND_MAX_ATTEMPTS` (default 8).

### Flow conversations

- A turn runs under a per-conversation lock, and its result (user message, replies, flow state, outbox, pending side effects) is stored in **one write**. Side effects (variables, consent, documents, media retention, events, handoff) are idempotent and re-applied until done.
- **Outbox:** the flow's messages are sent by queue `flow_outbox`, in order, one conversation at a time. Every message carries Meta's `biz_opaque_callback_data` = its outbox ID. If Crafter crashes after sending but before recording the send, the item stays `sending`; after 60 s Crafter looks for a status webhook carrying that callback ID and marks it sent instead of sending it again.

### Connector calls

- A connector call of a flow step is cached in the conversation as soon as it returns, per (inbound message, node, purpose, visit). A retried turn reuses the cached result and never calls the outside API twice for the same step.
- Flow `api_call` steps and consent-gate `check_action` / `record_action` calls send an **`Idempotency-Key`** header: `crafter-<conversation id>-<message id>|<node id>|<call|check|record>|<visit>` (with `.` and `$` replaced by `_`, at most 255 characters). The key is the same on every retry of that step — including the action's own retries — so your API can deduplicate. AI-tool calls and outbound JIT calls don't send it.
- Each action retries according to its `retry` policy (see [Connectors](#connectors)); default retried outcomes are `429`, `502`, `503`, `504`, timeouts and network errors. A `401` with machine-token auth refreshes the token and retries once without counting an attempt.

### Template sends

- Every template message (broadcast, trigger, single send) is one **outbound message** with a **unique deduplication key**: `bc:<send>:<run>:<participant>` for broadcasts (a run ID is derived from the send and its scheduled time, so a retried run continues the same run), `trigger:<trigger key>:<rule>:<participant>` for triggered notifications, `api:<agent>:<idempotency_key>` for single sends. A repeated request, retried job or redelivered trigger never creates a second message.
- **Single sends:** pass `idempotency_key`. The repeat answers `200` with `duplicate: true` and the original message. Without a key every call is a new message.
- A message is sent by one job (queue `outbound_message`, up to 8 attempts). Meta rate-limit and temporary errors are retried later (see [Throughput](#throughput-and-messaging-tier)); permanent errors (other 4xx) fail the message (`outbound.failed`). A temporary error on the last attempt also fails it, so a send always finishes.
- The send carries `biz_opaque_callback_data = "out:<message id>"`. A send interrupted by a crash (`sending` for more than 60 s) is marked sent if a status webhook with that callback ID arrived; otherwise it is **sent again**.

### Connector triggers

- `202` only after the trigger is on the queue `connector_trigger` (up to 8 attempts).
- Deduplicated by connector + the payload's idempotency key, or the SHA-256 of the raw body when there is none. Repeats answer `202` with `duplicate: true`. The deduplication has no expiry: an identical body sent again later is still a duplicate — include a unique ID in every distinct notification.
- Each step of processing is idempotent (events, variable updates, notification messages are keyed by the trigger), so a retried job doesn't repeat them.

### The remaining at-least-once window

WhatsApp's Cloud API `/messages` endpoint has no idempotency key. If Crafter crashes, or loses Meta's answer, **after Meta accepted a message but before Crafter recorded it**, Crafter can only learn that the message went out from its status webhook (matched by `biz_opaque_callback_data`). If no status webhook has arrived 60 seconds later, the flow outbox and template sender send the message again, so the participant may — rarely — receive it twice. Everything else Crafter controls (event recording, webhook fan-out, inbound processing, connector calls within a step, template message creation) is deduplicated; webhook **deliveries** to you are at-least-once by design.

---

## Meta limits, throughput, quiet hours and opt-out

### Flow message limits

Crafter enforces WhatsApp Cloud API limits on flow messages. The validator rejects definitions whose static texts break them (`meta_limit_exceeded`; a too-long text that contains variables is only a `limit_may_be_exceeded` warning), the simulator reports them in `limit_problems`, and the sender checks again after variables are filled in (a message that still breaks them fails permanently instead of being sent).

| Limit | Value |
|---|---|
| Text message body | 4096 characters |
| Body of a button or list message | 1024 |
| Header text | 60 |
| Footer text | 60 |
| Buttons per message | 1–3 |
| Button title | 20 |
| Button ID | 256 |
| List button label | 20 |
| List rows (all sections) | 1–10 |
| List sections | 1–10 (each needs a title when there are several) |
| Section title | 24 |
| Row title | 24 |
| Row description | 72 |
| Row ID | 200 |
| Media caption | 1024 |

Characters are counted as Unicode code points. IDs must be unique within a message. A text followed by buttons/list is merged into one interactive message when the combined body fits in 1024 characters (unless the flow sets `combine_messages: false`).

### Template limits

Checked before a template is sent to Meta for review (`INVALID_TEMPLATE`):

- `name`: lowercase letters, digits and underscores, 1–512 characters; `language` required; `category` `UTILITY`, `MARKETING` or `AUTHENTICATION`.
- A `BODY` component with text is required; body text ≤ 1024 characters.
- A body with `{{1}}…{{n}}` needs `example.body_text[0]` with at least `n` sample values; a header with a variable needs `example.header_text`.
- Header text ≤ 60, footer text ≤ 60 characters; button text ≤ 25 characters.
- A `URL` button whose URL contains `{{1}}` needs `example`.

Meta applies its own review on top of these.

### Throughput and messaging tier

- **Per-number throughput.** Template messages to one WhatsApp number are limited cluster-wide to `OUTBOUND_MAX_MPS` messages per second (default **20**; Meta allows 80/s by default), or the send's `throttle.per_second` when lower. A message over the limit waits for the next one-second window.
- **Broadcast pacing.** A run spaces the recipients' scheduled times by the send's effective rate (the lowest of `OUTBOUND_MAX_MPS`, `throttle.per_second` and `throttle.per_minute / 60`).
- **Messaging tier.** Crafter reads the number's `messaging_limit_tier` from the Graph API (cached 6 hours: `TIER_50`, `TIER_250`, `TIER_1K`, `TIER_10K`, `TIER_100K`, `TIER_UNLIMITED`). When the number of **unique recipients** of the agent's template messages in the last 24 hours reaches the tier's limit (messages to someone already reached in that window don't count again), further messages wait 30 minutes and try again. If the tier can't be read, sends are not blocked (Meta enforces it anyway).
- **Meta errors on template sends.** Rate limits (`130429`, `80007`, `4`, `613`, HTTP 429) retry after 30 s; pair rate limit `131056` after 5 min; spam rate limit `131048` after 30 min; `131000`, `131016` and HTTP 5xx after 20 s; network errors after 15 s; any other 4xx fails the message permanently.
- Concurrency per instance: `OUTBOUND_CONCURRENCY` (default 10) message jobs.

### Quiet hours

`quiet_hours` on an outbound send define the window in which sending is **allowed**, in local time: `start`/`end` as `HH:MM` (`end` earlier than `start` spans midnight), `timezone` (IANA, e.g. `Europe/London`, daylight saving handled), `days` (ISO weekdays 1 = Monday … 7 = Sunday; empty = every day). Each recipient's scheduled time is moved to the next allowed moment, and the window is checked again right before sending (a message is held until the next opening, without counting as a failed attempt). Quiet hours apply to outbound sends only — single API sends and triggered notifications go out immediately (or at `send_at`).

### Opt-out

- **On by default for flow agents only.** Flow agents handle opt-out unless `opt_out.enabled` is `false`. Other agents (regular LLM chatbots) only handle it when `opt_out.enabled` is set to `true`, so someone typing "stop" or "cancelar" to a normal chatbot isn't opted out.
- **Checked first, in every mode.** When enabled, every inbound message of the agent (in flow mode, LLM mode or while a human operator handles the conversation) is checked for opt-out **before anything else** — before the ignored-contacts list, human control and message batching — so an opt-out is never answered by the flow or the LLM, merged with other messages or left waiting for an operator.
- **Keywords:** the agent's `opt_out.keywords`, default **`STOP`, `UNSUBSCRIBE`, `PARAR`, `CANCELAR`, `SAIR`, `BAJA`** (English plus common Portuguese and Spanish words). The whole message must be the keyword; matching ignores case, accents, extra spaces and surrounding punctuation (`"Stop!"` matches, `"please stop"` doesn't). Opt-out runs before the flow sees the message, so flows must not use these words as their own keywords: pick words for leaving a step or going back that are not opt-out keywords (the example flows use "back" / "retour").
- **Button payloads:** template quick-reply payloads in `opt_out.payloads`, default **`opt_out`, `OPT_OUT`, `STOP`** (set them with [button payloads](#set-quick-reply-button-payloads)).
- **On a match** Crafter stores the message, marks the participant opted out (`opt_out.status`, `at`, `source`, `channel_mode`), withdraws their marketing consent (`consent.marketing: false`, `marketing_source: "opt_out"`, emitting `consent.marketing_changed` if it was `true`), sends a confirmation directly on the channel (`opt_out.confirmation_message`: a string, or texts per locale; the default confirmations exist in `en`, `fr`, `pt` and `es`). The language is the participant's locale (matched by language too, so `en-GB` picks `en`; a language with no text falls back to `en`, then to the first text); without one it is guessed from the phone's calling code (`351`, `55`, `244`, `258` → `pt`; `34`, `52`, `54`, `56`, `57` → `es`; `33` → `fr`), else `en`. The opt-in confirmation (`opt_out.opt_in_confirmation_message`) is chosen the same way. Then it emits `opt_out`. The flow or agent does not run for that message.
- **Opt-in:** only through `opt_out.opt_in_keywords` (none by default) or the API (`PATCH /participants/{id}` with `opt_out: false`), which emit `opt_in`.
- **Excluded from every send:** opted-out participants are never selected by an audience, are skipped when a message is queued (`skip_reason: "opted_out"`) and are **checked again right before sending**, so an opt-out that arrives while a broadcast is running stops the remaining messages to that person.
- **Marketing consent:** `MARKETING` templates go only to participants with `consent.marketing = true` — the audience query requires it and it is checked at queue time and again at send time (`no_marketing_consent`). It is set by a flow's consent gate (`marketing: "combined"` or `"optional"`, see [flow-schema.md 3.6](flow-schema.md#36-consent_gate)) or through the API. Opting out sets it to `false` (`marketing_source: "opt_out"`); opting back in doesn't restore it.
- Opt-out can be disabled per agent with `opt_out.enabled: false`, or enabled on a non-flow agent with `opt_out.enabled: true`.

---

## Meta webhook signature verification (Crafter side)

Meta signs every webhook POST with the **app secret** of the Meta app the webhook subscription belongs to (`X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`). Crafter verifies it on the WhatsApp (shared and per-agent), Instagram and Messenger webhooks before storing anything:

- Secrets come from `META_APP_SECRET` (several comma-separated secrets, for rotation or several apps) and, for WhatsApp, from the `app_secret` of the channels whose `phone_number_id`s appear in the payload (set with [Attach a WhatsApp number](#attach-a-whatsapp-number)).
- **When a secret is known**, the signature must match it: a missing or wrong signature → `401 { "error": "Invalid webhook signature", "code": "INVALID_SIGNATURE" }`, nothing is queued.
- **When no secret is known** for a webhook (no `META_APP_SECRET` and no `app_secret` on the channel, e.g. numbers onboarded through a third-party Meta app whose secret you don't have), it is accepted **unverified** and a warning is logged once. Set `META_WEBHOOK_SIGNATURE_REQUIRED=true` to reject those instead (fail closed).
- Mixing apps: if `META_APP_SECRET` is set, it applies to every number that has no `app_secret` of its own, so a number whose webhooks come from a different Meta app needs that app's `app_secret` on its channel, or it is rejected.
- `META_WEBHOOK_SIGNATURE_DISABLED=true` skips the check for local development only; Crafter refuses to start with it when `NODE_ENV=production`.

**For Embedded Signup integrations:**

1. Configure the Meta app's WhatsApp webhook callback URL as `https://<crafter-host>/api/v1/channels/webhooks/whatsapp` (the shared webhook) with the verify token in Crafter's `META_WEBHOOK_VERIFY_TOKEN`. Crafter routes each payload to the agent by `phone_number_id`, and template webhooks by WABA ID.
2. Subscribe the fields `messages` (messages and statuses), `message_template_status_update`, `template_category_update`, `message_template_quality_update` and `account_update` (Crafter records number disconnections from it, shown as `whatsapp.disconnection`).
3. If you know the app secret of the Meta app the number's webhooks come from and it is not in Crafter's `META_APP_SECRET`, pass it as `app_secret` when attaching the number so its webhooks are verified. Without any known secret they are accepted unverified (see above); if `META_APP_SECRET` is set, they are rejected.

---

## Environment variables

Variables introduced or used by this API (set on the Crafter deployment):

| Variable | Default | Description |
|---|---|---|
| `META_APP_SECRET` | — | Meta app secret(s), comma-separated, for `X-Hub-Signature-256` verification. Optional: without it (and without a per-channel `app_secret`) Meta webhooks are accepted unverified. |
| `META_WEBHOOK_SIGNATURE_REQUIRED` | `false` | `true` rejects Meta webhooks for which no app secret is known, instead of accepting them unverified. |
| `META_WEBHOOK_SIGNATURE_DISABLED` | `false` | `true` skips Meta signature checks (development only; startup fails in production). |
| `META_WEBHOOK_VERIFY_TOKEN` | — | Verify token of the shared webhook's GET handshake (existing variable). |
| `PUBLIC_BASE_URL` | request host | Public base URL used in signed media download links. |
| `CAMPAIGN_API_RATE_PER_SECOND` | `20` | Requests per second per IP on the scoped campaign API. |
| `CONNECTOR_TRIGGER_RATE_PER_SECOND` | `50` | Requests per second per IP on the connector trigger. |
| `CONNECTOR_ALLOW_PRIVATE_NETWORKS` | `false` | `true` lets connectors and webhook subscriptions reach private/reserved addresses (on-prem integrations, tests). |
| `ALLOW_INSECURE_HTTP_ENDPOINTS` | `false` | `true` allows plain `http://` connector and webhook URLs. |
| `OUTBOUND_MAX_MPS` | `20` | Template messages per second per WhatsApp number (cluster-wide). |
| `OUTBOUND_CONCURRENCY` | `10` | Concurrent template-send jobs per instance. |
| `EVENT_DELIVERY_MAX_ATTEMPTS` | `10` | Attempts per webhook delivery. |
| `EVENT_DELIVERY_TIMEOUT_MS` | `10000` | Timeout of one webhook delivery. |
| `EVENT_DELIVERY_CONCURRENCY` | `8` | Concurrent deliveries per instance. |
| `CHANNEL_INBOUND_MAX_ATTEMPTS` | `8` | Attempts to process one inbound webhook. |
| `CHANNEL_INBOUND_CONCURRENCY` | `8` | Concurrent inbound jobs per instance. |
| `CONNECTOR_TRIGGER_CONCURRENCY` | `4` | Concurrent trigger jobs per instance. |
| `FLOW_OUTBOX_CONCURRENCY` | `8` | Concurrent flow outbox jobs per instance. |
| `FLOW_OUTBOX_SWEEP_SECONDS` | `60` | Interval of the flow outbox sweeper. |
| `HOOK_INACTIVITY_CONCURRENCY` | `2` | Concurrency of the inactivity-hook worker. |
| `MEDIA_GRIDFS_MAX_MB` | `16` | Largest file stored in MongoDB GridFS when the organization has no S3 bucket. |
| `MEDIA_DOWNLOAD_URL_TTL_SEC` | `300` | Lifetime of signed media download links (and S3 presigned URLs). |
| `MEDIA_MAINTENANCE_INTERVAL_SECONDS` | `300` | Interval of media retention / delete-after-forward cleanup. |
| `JOB_WORKERS_ENABLED` | `true` | `false` disables all job-queue workers on this instance (web-only replicas). At least one instance must run them. |
| `ENCRYPTION_KEY` | — | Existing variable; also keys the signatures of media download links (changing it invalidates outstanding links). |
| `REDIS_URL` | — | Existing variable; in production, rate-limit counters are shared through Redis when set. |
