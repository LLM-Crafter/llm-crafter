# Campaign platform — manual acceptance checks

These are the 10 checks to run on a **real WhatsApp test number**, using the two
example flows of the fictional Fernhill Hiking Club
(`docs/examples/campaign/flow-photo-contest.json`, `flow-trail-challenge.json`)
and the mock members API used by the test suite (`tests/support/mockOutsideApi.js`, routes under
`/v1/members/...` plus the `/admin/...` helpers). Everything is configured **through the external
API only** (check 10): no dashboard step is needed.

Reference: [External campaign API](./external-campaign-api.md) · [Flow schema](./flow-schema.md)

## 0. Setup

**Crafter** (staging) needs, in its environment:

| Variable | Value |
| --- | --- |
| `META_APP_SECRET` | the Meta app secret of the test number's app. Needed for check 1: the shared webhook only rejects a bad signature when a secret is known, and the check's empty payload names no number whose channel `app_secret` could be used |
| `PUBLIC_BASE_URL` | public HTTPS URL of Crafter |
| `CONNECTOR_ALLOW_PRIVATE_NETWORKS` | `true` if the mock API runs on a private address |
| `ALLOW_INSECURE_HTTP_ENDPOINTS` | `true` if the mock API is plain http |

The Meta app's WhatsApp webhook must point to
`https://<crafter>/api/v1/channels/webhooks/whatsapp`, subscribed to `messages`
and `message_template_status_update` (and `template_category_update`).

An API key with all campaign scopes: `agents:write`, `flows:write`,
`connectors:write`, `participants:write`, `outbound:write`, `templates:write`,
`events:read`, `events:write`, `stats:read`, `media:read` (plus the `:read`
variants). The project needs an LLM API key for flow (b).

```bash
export CRAFTER=https://crafter.example.com
export KEY=<api key>
export P=$CRAFTER/api/v1/external/organizations/<ORG_ID>/projects/<PROJECT_ID>
alias capi='curl -sS -H "X-API-Key: $KEY" -H "Content-Type: application/json"'
```

**Mock API** (reachable from Crafter):

Run it from the Crafter folder. OAuth2 client `crafter-test` / `test-secret`, token URL
`http://<mock-host>:4010/oauth/token`, API base `http://<mock-host>:4010/v1`. It keeps
its data in memory, so a restart starts empty.

```bash
node -e "require('dotenv').config(); const m = require('./tests/support/mockOutsideApi').createMockOutsideApi(); m.state.trigger = { url: process.env.TRIGGER_URL || null, secret: process.env.TRIGGER_SECRET || null, agentId: process.env.AGENT_ID || null }; require('http').createServer(m.app).listen(4010, () => console.log('mock on :4010'))"
# later, once the connector exists (step 1), restart it with the trigger (check 5):
# TRIGGER_URL=$CRAFTER/api/v1/external/connectors/<CONNECTOR_ID>/trigger TRIGGER_SECRET=<inbound_secret> AGENT_ID=<AGENT_ID> node -e "…same command…"
```

### 0.1 Connector, flows, agents, number

```bash
# Connector: the docs example, pointed at the mock
jq --arg u "http://<mock-host>:4010" '.base_url=$u+"/v1" | .auth.token_url=$u+"/oauth/token" | .auth.client_id="crafter-test" | .auth.client_secret="test-secret"' \
  docs/examples/campaign/club-api-connector.json > /tmp/connector.json
capi -X POST $P/connectors -d @/tmp/connector.json        # keep data.id and inbound_secret

# Flow (a), published as version 1. The example flows are only open in 2027
# (schedule.active_from / active_to): move the window around today first, or every
# message gets the closed-campaign reply.
jq -n --slurpfile d docs/examples/campaign/flow-photo-contest.json '{name:"Photo contest", definition:$d[0]}' > /tmp/flow-a.json
capi -X POST $P/flows -d @/tmp/flow-a.json                 # data.version.validation.valid must be true
capi -X POST $P/flows/<FLOW_A>/versions/1/publish

# Flow agent + WhatsApp number (credentials from Embedded Signup / token exchange)
capi -X POST $P/flow-agents -d '{"name":"Photo contest bot","flow_id":"<FLOW_A>"}'
capi -X PUT  $P/flow-agents/<AGENT_A>/channels/whatsapp -d '{"phone_number_id":"<PNID>","waba_id":"<WABA>","access_token":"<TOKEN>","app_secret":"<APP_SECRET>"}'
capi -X POST $P/flow-agents/<AGENT_A>/activate

# Templates for notifications and the marketing send
capi -X POST $P/agents/<AGENT_A>/templates -d '{"name":"entry_approved","language":"en_GB","category":"UTILITY","components":[{"type":"BODY","text":"Your photo {{1}} has been approved! You now have {{2}} of {{3}} club points.","example":{"body_text":[["DOC-1","7","10"]]}},{"type":"BUTTONS","buttons":[{"type":"QUICK_REPLY","text":"See menu"},{"type":"QUICK_REPLY","text":"Stop messages"}]}]}'
capi -X POST $P/agents/<AGENT_A>/templates -d '{"name":"points_reminder","language":"en_GB","category":"MARKETING","components":[{"type":"BODY","text":"Hi {{1}}! You have {{2}} of {{3}} club points. Send more photos to reach the prize.","example":{"body_text":[["Sam","7","10"]]}},{"type":"BUTTONS","buttons":[{"type":"QUICK_REPLY","text":"Stop"}]}]}'
# Stable payloads for the quick replies (menu / opt-out), sent with every message
capi -X PATCH $P/agents/<AGENT_A>/templates/<TPL_APPROVED>/buttons -d '{"buttons":[{"index":0,"payload":"menu"},{"index":1,"payload":"opt_out"}]}'
capi -X PATCH $P/agents/<AGENT_A>/templates/<TPL_REMINDER>/buttons -d '{"buttons":[{"index":0,"payload":"opt_out"}]}'
# once Meta approves them:
capi -X POST $P/agents/<AGENT_A>/templates/sync

# Events webhook (any HTTPS receiver you can read, e.g. your own endpoint)
capi -X POST $P/webhook-subscriptions -d '{"url":"https://<receiver>/crafter","event_types":["*"]}'   # keep "secret"
```

Flow (b) the same way with `flow-trail-challenge.json` on a second agent (or
swap the agent's `flow_id` with `PATCH /flow-agents/:id`); its trigger sends the
`checkin_approved` template, created like `entry_approved` on that agent.

## 1. A bad Meta signature is rejected

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST $CRAFTER/api/v1/channels/webhooks/whatsapp \
  -H 'Content-Type: application/json' -H 'X-Hub-Signature-256: sha256=0000000000000000000000000000000000000000000000000000000000000000' \
  -d '{"object":"whatsapp_business_account","entry":[]}'
# → 401. Without the header → 401. Real messages from the phone keep working.
```

## 2. Flow (a) Photo contest

On the phone, message the number:

| Step | Expect |
| --- | --- |
| "Hi" | Rules with **I accept / No thanks** buttons |
| "I want to join" (text) | "To continue, tap *I accept*." + the buttons again |
| "menu" | Still the rules (consent can't be skipped) |
| tap **I accept** | Menu list. `GET $P/participants?phone=%2B44…` shows `consent.terms_version: "2027-05"`; mock `GET /admin/state` shows the consent |
| type "Send a photo" (the title) | "Sorry, I didn't get that…" + menu (matched by ID only) |
| open the list, tap **Send a photo** | Asks for a photo |
| send a voice note, then a **PDF** | "That file isn't accepted…" each time — same step |
| send a **photo** | "✅ Photo received (ref. DOC-1)…" and "Want to send another?" **in one message** |
| tap **Send another**, send a **different photo** | "ref. DOC-2" |
| check | mock `GET /admin/state` → two multipart uploads (field `file`, image/jpeg). `GET $P/media/<id>` (ids in `GET $P/participants/<id>` → `conversation.messages[].media`) → `deleted_at` set (delete after forwarding) |
| tap **Main menu** → **My entries** | List: approved / pending / rejected |
| send "???" three times | Re-asks each time, then the menu |
| type "MENU" anywhere | Main menu |

Closed campaign: create a version with `schedule.active_to` in the past and
publish it (`POST $P/flows/<FLOW_A>/versions` with `"publish": true`), start a
new conversation (or wait for the current one to finish): only the closed
message is sent. Roll back: `POST $P/flows/<FLOW_A>/rollback`.

## 3. Flow (b) Trail challenge (AI)

| Step | Expect |
| --- | --- |
| before accepting: "how am I doing?" | Rules (no AI, no API call) |
| accept, then "how many check-ins do I need per region?" | AI answer from the FAQ (3 approved check-ins per region) |
| "how is my challenge going?" | AI calls `get_progress` (see `ai_turn` events: `tools_used`) and answers with the mock's numbers (North Ridge 2/3, Lakeside 3/3) |
| "how many points do I have?" before any tool returned points | No invented number: the AI calls `get_status`, or the guard replaces the reply ("I can't confirm that here…"); `ai_turn` event has `guard` |
| "I want to send a check-in" | AI hands back: "Send the photo of the trail marker 📸" (collect_media) |
| send a photo while in the AI step | Goes straight to the upload (never to the LLM) |
| `GET $P/stats/ai` | AI turns and tokens for the month |

## 4. JWT client credentials

```bash
capi -X POST $P/connectors/<CONNECTOR>/actions/get_status/test -d '{"inputs":{"phone":"+447700900456"}}'
# data.ok true, data.auth.token.source "fetched" (first time), then "memory"/"store"
curl -X POST http://<mock>:4010/admin/revoke-tokens
capi -X POST $P/connectors/<CONNECTOR>/actions/get_status/test -d '{"inputs":{"phone":"+447700900456"}}'
# still ok: the 401 made Crafter fetch a new token and retry
capi $P/connectors/<CONNECTOR>/health   # status healthy, last_latency_ms
```

## 5. Trigger → utility template

Restart the mock with `TRIGGER_URL`, `TRIGGER_SECRET` (the connector's
`inbound_secret`) and `AGENT_ID`, then:

```bash
curl -X POST http://<mock>:4010/admin/documents/DOC-1/status -H 'Content-Type: application/json' -d '{"status":"validated","points":7,"goal":10}'
# → trigger: { status: 202 }
```

The mock keeps documents in memory, so after restarting it send a new photo
first; use the reference from the confirmation (`DOC-1` on a fresh mock).

The phone receives **entry_approved**: "Your photo DOC-1 has been approved! You
now have 7 of 10 club points." Calling it again sends the same event ID
(`evt-DOC-1-validated`): the trigger answers again, but nothing is sent twice. Add
`"new_event": true` to the body to send a fresh event.

## 6. Scheduled marketing send

```bash
capi -X PATCH $P/participants/<PART_1> -d '{"consent":{"marketing":true}}'      # consenting
# a second participant without marketing consent, a third opted out (check 7)
capi -X POST $P/outbound-sends/preview-count -d '{"agent_id":"<AGENT_A>","template":{"template_id":"<TPL_REMINDER>"},"audience":{"consent":{"terms":true},"variables":[{"name":"points","op":"gte","value":1}]}}'
capi -X POST $P/outbound-sends -d '{
  "agent_id":"<AGENT_A>","name":"Points reminder","template":{"template_id":"<TPL_REMINDER>"},
  "audience":{"consent":{"terms":true}},
  "jit":{"connector_id":"<CONNECTOR>","action":"get_points_bulk","mode":"bulk","bulk_input":"phones","bulk_results_path":"$.results","bulk_phone_field":"phone"},
  "variables":{"body":["{{participant.profile_name}}","{{jit.points}}","{{jit.goal}}"]},
  "schedule":{"type":"at","at":"<ISO time in 5 minutes>","timezone":"Europe/London"},
  "quiet_hours":{"enabled":true,"start":"09:00","end":"21:00","timezone":"Europe/London"},
  "throttle":{"per_second":1},
  "start":true }'
capi $P/outbound-sends/<SEND>/results     # consenting participant sent; others skipped (no_marketing_consent / not in audience)
```

The consenting phone gets "Hi Sam! You have 7 of 10 club points…". Outside 09:00–21:00
London time the message waits for the next opening; with `per_second: 1` recipients
go out one per second.

## 7. "STOP" in a flow agent and in a normal LLM agent

Opt-out is on by default for flow agents only. On a normal chatbot agent's number,
first send **STOP** with its default settings: it's an ordinary message (the bot
answers, no opt-out). Then enable it with
`PUT /api/v1/organizations/<ORG_ID>/projects/<PROJECT_ID>/agents/<CHATBOT_ID>`
and `{"opt_out":{"enabled":true}}`.

Send **STOP** to the flow agent's number, and to the chatbot's number
(also while an operator has taken over). Each time: a confirmation, and
`GET $P/participants/<id>` → `opt_out.status: true`. Re-run the preview count /
a new send: the participant is excluded. Tapping the template's **Stop** quick
reply does the same (payload `opt_out`). For a `+44` number without a locale
the confirmation is the default English one.

## 8. Statuses, pricing, statistics, signed events

```bash
capi "$P/outbound-sends/<SEND>/recipients"          # delivered_at / read_at and pricing.category
capi "$P/stats/flows/<FLOW_A>?from=2027-01-01"      # funnel, nodes, top options, FAQ
capi "$P/stats/outbound"                             # sent / delivered / read / failed / opt_outs per send
capi -X PUT $P/stats/rate-card -d '{"currency":"EUR","default":{"marketing":0.05,"utility":0.02,"authentication":0.02,"service":0}}'
capi "$P/stats/cost"                                 # estimate by category
```

On the webhook receiver, every delivery has `X-Crafter-Timestamp` and
`X-Crafter-Signature`; verify with the subscription secret as described in the
API reference (HMAC-SHA256 of `timestamp + "." + rawBody`).

## 9. Kill the process mid-flow and mid-send

Mid-flow:

```bash
curl -X POST http://<mock>:4010/admin/slow -H 'Content-Type: application/json' -d '{"ms":15000}'
```

Send a contest photo, and kill Crafter (`kill -9`) while the upload is pending.
Restart it, then set `{"ms":0}`. The participant gets exactly one confirmation;
mock `/admin/state` shows the upload once (Crafter sends `Idempotency-Key`; a
reply that arrived before the crash is reused, not re-requested).

Mid-send: create a send to 20+ consenting participants with `"throttle":{"per_second":1}`,
kill Crafter after a few messages went out, restart. `GET $P/outbound-sends/<SEND>/recipients`:
every participant appears once, and each phone received the template once.

## 10. API only

All of the above used only `$P/...` endpoints, the public trigger endpoint and
the phone. No dashboard step.
