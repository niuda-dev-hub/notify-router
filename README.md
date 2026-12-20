<p align="center">
  <img src="assets/logo.svg" width="92" alt="notify-router logo">
</p>

<h1 align="center">notify-router</h1>

<p align="center">
  GitHub webhooks in, Feishu / Telegram / generic webhook out — on Cloudflare Workers, with a D1 outbox and no KV.
</p>

<p align="center">
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="runtime" src="https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white">
  <img alt="state" src="https://img.shields.io/badge/state-D1%20outbox-22d3ee">
  <img alt="no KV" src="https://img.shields.io/badge/KV-none-red">
  <img alt="tests" src="https://img.shields.io/badge/tests-vitest-6e9f18">
</p>

`notify-router` is a small, self-hosted webhook notification router. It receives
GitHub webhooks on `POST /gh`, verifies the HMAC signature over the raw body,
filters payloads against rules stored in a secret (`ROUTES_JSON`), and fans the
notification out to one or more channel adapters: **Feishu** (self-built app),
**Telegram**, and a **generic webhook**.

GitHub does not redeliver webhooks automatically and free Actions minutes run
out — so delivery state is made durable in **D1** (`deliveries` for dedupe and
audit, `outbox` for retries) instead of relying on GitHub. Deliberately **no
KV**: writes are expensive and a queue needs more than KV can give.

## Architecture

```mermaid
flowchart LR
    GH[GitHub webhook] -->|"POST /gh"| ING["POST /gh<br/>verify X-Hub-Signature-256<br/>HMAC-SHA256 over raw body"]
    ING -->|"ping"| PONG["200 pong"]
    ING -->|"insert OR IGNORE<br/>X-GitHub-Delivery"| DEL[("D1: deliveries")]
    DEL -->|"new"| ACK["200 accepted"]
    DEL -->|"duplicate"| DUP["200 duplicate"]
    ACK -->|"ctx.waitUntil()"| ROUTER["rule matcher<br/>repo / event / action / filters"]
    ROUTER --> RENDER["render message<br/>resolve @mentions"]
    RENDER --> OUT[("D1: outbox<br/>pending")]
    OUT --> SEND["send via channel adapter"]
    SEND -->|"ok"| SENT["outbox: sent"]
    SEND -->|"error"| FAILED["outbox: failed<br/>backoff"]
    CRON(["scheduled()<br/>cron every 5 min"]) --> RETRY["retry due pending/failed rows"]
    RETRY --> SEND
    RETRY -->|"attempts >= max"| DEAD["outbox: dead"]
    SEND --> FEISHU["Feishu (self-built app)"]
    SEND --> TG["Telegram bot"]
    SEND --> WH["Generic webhook"]
```

Flow:

1. `POST /gh` verifies `X-Hub-Signature-256` against `GITHUB_WEBHOOK_SECRET`
   using the **raw body bytes** and a constant-time comparison.
2. `ping` events are answered with `200 {"status":"pong"}` immediately.
3. The delivery id (`X-GitHub-Delivery`) is inserted into `deliveries` with
   `INSERT OR IGNORE`; a repeat returns `200 {"status":"duplicate"}` and does
   nothing else.
4. The Worker returns `200 {"status":"accepted"}` immediately. Routing,
   rendering, outbox insertion and the first send attempt run in
   `ctx.waitUntil()`.
5. Failed sends stay in `outbox` as `failed` with exponential backoff. The cron
   trigger (`scheduled()`) retries due rows until they reach
   `OUTBOX_MAX_ATTEMPTS`, then marks them `dead`.

## Quick start (wrangler)

Requirements: Node 22.5+ for the test suite (tests use the built-in
`node:sqlite`), tested on Node 24; npm; a Cloudflare account; and `wrangler`
(installed as a dev dependency). The Worker itself needs no Node.

```bash
git clone https://github.com/niuda-dev-hub/notify-router.git
cd notify-router
npm install

# 1. Create the D1 database and paste the printed database_id into wrangler.toml
npx wrangler d1 create notify-router

# 2. Apply the schema (deliveries + outbox + thread_anchors)
npx wrangler d1 migrations apply notify-router --remote

# 3. Secrets
npx wrangler secret put GITHUB_WEBHOOK_SECRET   # same value as in the GitHub webhook
npx wrangler secret put ROUTES_JSON             # your rules, see routes.example.json
npx wrangler secret put FEISHU_APP_ID
npx wrangler secret put FEISHU_APP_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_HMAC_SECRET     # optional, signs generic webhook payloads

# 4. Deploy
npx wrangler deploy
```

Then in the GitHub repository: **Settings → Webhooks → Add webhook**

- Payload URL: `https://<your-worker-host>/gh`
- Content type: `application/json`
- Secret: the same value as `GITHUB_WEBHOOK_SECRET`
- Events: whichever events your rules listen for (`pull_request`, `issues`,
  `workflow_run`, `push`, `release`, …)

GitHub sends a `ping` immediately; the Worker replies `200 {"status":"pong"}`.

### Deploy without wrangler (REST upload)

`npm run build` produces a single bundle with **zero runtime dependencies**:

```bash
npm run build          # → dist/worker.mjs (~28 KB, no imports)
```

`dist/worker.mjs` can be uploaded through the Cloudflare Workers REST API
(`PUT /accounts/{account_id}/workers/scripts/{script_name}` with
`Content-Type: application/javascript`) together with the D1 binding and
secrets. `npm run deploy:dry-run` (`wrangler deploy --dry-run`) validates the
bundle without any Cloudflare credentials.

### Local development

```bash
npm test               # vitest: signature, routing, mentions, payloads, outbox
npm run typecheck      # tsc --noEmit
npm run build          # single-file dist/worker.mjs
npm run deploy:dry-run # wrangler dry run, no credentials needed

# optional: run locally with a local D1
npx wrangler d1 migrations apply notify-router --local
npx wrangler dev
```

## Configuration reference

### Environment / secrets

| Name | Kind | Required | Default | Purpose |
| --- | --- | --- | --- | --- |
| `DB` | D1 binding | yes | — | Durable state (`deliveries`, `outbox`, `thread_anchors`) |
| `GITHUB_WEBHOOK_SECRET` | secret | yes | — | HMAC secret for `X-Hub-Signature-256` |
| `ROUTES_JSON` | secret | yes | — | Routing rules + mention mapping (JSON string) |
| `FEISHU_APP_ID` | secret | for Feishu | — | Feishu self-built app id |
| `FEISHU_APP_SECRET` | secret | for Feishu | — | Feishu self-built app secret |
| `TELEGRAM_BOT_TOKEN` | secret | for Telegram | — | Telegram bot token |
| `WEBHOOK_HMAC_SECRET` | secret | no | — | Adds `X-Notify-Router-Signature` to webhook payloads |
| `OUTBOX_MAX_ATTEMPTS` | var | no | `5` | Attempts before an outbox row becomes `dead` |

Rules live **only** in the `ROUTES_JSON` secret. Set it with
`npx wrangler secret put ROUTES_JSON` (paste the JSON when prompted) or
`cat routes.json | npx wrangler secret put ROUTES_JSON` in a non-interactive
shell. `routes.example.json` in the repository is a template with fake ids and
is never loaded at runtime.

### `ROUTES_JSON` schema

```json
{
  "mentions": {
    "logins": {
      "octocat": { "feishu": "ou_00000000000000000000000000000000", "telegram": "octocat_demo" }
    },
    "default": {
      "feishu": [{ "id": "ou_00000000000000000000000000000002", "name": "On call" }],
      "telegram": ["oncall_demo"]
    }
  },
  "routes": [
    {
      "name": "PR ready for review → Feishu",
      "match": {
        "repo": ["niuda-dev-hub/*"],
        "event": ["pull_request"],
        "action": ["opened", "ready_for_review"],
        "filters": { "draft": false, "branch": "main" }
      },
      "mention": ["author", "reviewer"],
      "channels": [
        { "type": "feishu", "target": "oc_00000000000000000000000000000000" },
        { "type": "telegram", "target": "-1000000000000" },
        { "type": "webhook", "target": "https://example.com/hooks/notify-router" }
      ]
    }
  ]
}
```

Top level:

| Field | Type | Notes |
| --- | --- | --- |
| `routes` | array | Required, non-empty. Rules are evaluated in order; every matching rule fires. |
| `routes[].name` | string | Optional label for logs. |
| `routes[].match` | object | Required. See below. |
| `routes[].mention` | string \| string[] | Optional. Mention specs, see **Mentions**. |
| `routes[].channels` | array | Required. `{ "type": "feishu" \| "telegram" \| "webhook", "target": "..." }`. |
| `mentions` | object | Optional. `logins` and `default` maps. |

`match` fields:

| Field | Type | Values |
| --- | --- | --- |
| `repo` | string \| string[] | `owner/name` (exact), `owner/*` (prefix), `*` (any). |
| `event` | string \| string[] | GitHub event name from `X-GitHub-Event` (`pull_request`, `issues`, `workflow_run`, `push`, `release`, …). |
| `action` | string \| string[] | Optional. Matches `payload.action`; omit to match any action. |
| `filters.conclusion` | string \| string[] | Optional. Matches `workflow_run.conclusion` / `check_run.conclusion`. Missing conclusion never matches. |
| `filters.branch` | string \| string[] | Optional. Matches the branch the event concerns: `pull_request.base.ref` for PR events, the pushed branch for `push`, `workflow_run.head_branch` for `workflow_run`. Supports `*` and `prefix/*`. |
| `filters.draft` | boolean | Optional. Strict match against `pull_request.draft`. |
| `filters.reviewState` | string \| string[] | Optional. Only for rules whose `event` includes `pull_request_review`. Matches `review.state` (`approved`, `changes_requested`, `commented`, `dismissed`, …; no enum whitelist). Case-insensitive, whitespace trimmed. Missing / non-string state never matches. |
| `filters.changedLabel` | string \| string[] | Optional. Only for rules whose `event` includes `issues` or `pull_request`; matches the label changed by a `labeled` / `unlabeled` action (`payload.label.name`), **never** the existing `issue.labels` / `pull_request.labels` lists. Case-insensitive. Other actions (`opened`, `closed`, …) never match, even when the payload carries labels. |

All list filters accept a non-empty string or a non-empty string array (OR inside
the array, AND across filters). Empty arrays, blank strings and non-string
entries are rejected at parse time — an invalid filter can never silently widen
a rule into an unconditional match.

Filters are validated strictly before deploy:

- Any key in `filters` other than `conclusion`, `branch`, `draft`, `reviewState`
  and `changedLabel` is rejected: `routes[i].match.filters.<key> is not a recognized filter`.
- `reviewState` on a rule whose `event` has no `pull_request_review`, or
  `changedLabel` on a rule whose `event` has neither `issues` nor `pull_request`
  (or whose `action` lists only non-`labeled`/`unlabeled` actions), is rejected
  with the path to the offending field.

Example of the two newer filters:

```json
{
  "name": "PR review approved → Feishu",
  "match": {
    "repo": ["niuda-dev-hub/*"],
    "event": ["pull_request_review"],
    "action": ["submitted"],
    "filters": { "reviewState": ["approved"], "branch": "main" }
  },
  "mention": ["reviewer", "author"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000000" }]
},
{
  "name": "Issue label changed to ready/blocked → Feishu",
  "match": {
    "repo": ["niuda-dev-hub/*"],
    "event": ["issues"],
    "action": ["labeled", "unlabeled"],
    "filters": { "changedLabel": ["ready", "blocked"] }
  },
  "mention": ["assignee"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000001" }]
}
```

Validation is strict: a malformed `ROUTES_JSON` throws a descriptive error that
is logged by the Worker; the delivery is still stored in `deliveries` for
inspection rather than silently dropped.

### Review notifications

`pull_request_review` messages include `Repository`, `Reviewer`, `State`
(`approved` / `changes_requested` / `commented` / `dismissed`), the reviewed
`Commit` (first 8 chars of `review.commit_id` when present), and a
`Version mismatch` line when the reviewed commit differs from
`pull_request.head.sha` — the reader is told to re-check the current head,
independence and CI on GitHub. Notifications never say a PR is ready to merge.
A `dismissed` review (approval revoked) is worded as needing re-verification and
always opens a brand-new Feishu topic (`needsAction: true`). Review/comment
bodies are never parsed for `@` mentions or conclusions.

### Mentions

Rules can list mention specs in `mention`:

- `actor` — `payload.sender.login` (fallback `payload.actor.login`)
- `author` — PR / issue / release / comment / review author
- `assignee` — PR / issue assignee(s)
- `reviewer` — `requested_reviewer`, `requested_reviewers[]`, or review author
- any other string — treated as a fixed GitHub login (e.g. `"octocat"`)

Each GitHub login is mapped to a per-channel id in `mentions.logins`
(lookup is case-insensitive). A mapping value can be a string or an object
`{ "id": "...", "name": "..." }` (display name), either single or as an array.

If a login has no mapping for that channel, or a spec resolves to nobody
(e.g. no assignee on the issue), the channel's `mentions.default` list is
appended instead — a configured mention is never silently dropped. If a rule
has no `mention` field, nothing is mentioned.

## Channels

| Channel | `target` | Format | Mentions | Credentials |
| --- | --- | --- | --- | --- |
| `feishu` | Feishu `chat_id` (`oc_…`) | `post` rich text (`zh_cn` + `en_us`) | Real `at` elements: `{"tag":"at","user_id":"ou_…","user_name":"…"}` — never a plain `@name` string | `FEISHU_APP_ID`, `FEISHU_APP_SECRET` |
| `telegram` | Telegram chat id (`-100…` for groups) | HTML (`parse_mode: "HTML"`), truncated at 4000 chars | `@username` for text ids, `<a href="tg://user?id=…">` for numeric ids | `TELEGRAM_BOT_TOKEN` |
| `webhook` | Any `https://` URL | `POST` JSON (see below) | `mentions: [{id, name}]` in the JSON body | none; optional `WEBHOOK_HMAC_SECRET` |

Feishu specifics:

- `tenant_access_token` is fetched from
  `https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal` and
  cached in module scope until 60 seconds before `expire`.
- Messages are sent with `msg_type: "post"` to
  `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id` so
  mentions are structured `at` elements rendered as real pings, not text.

### Feishu topic threading

Feishu notifications are anchored per **chat × repository × event kind** so
related events share one topic while different kinds stay separate:

- The event kind (`threadKind`) is computed once from the GitHub payload in
  `src/render.ts`: `pull_request:<verb>` (`merged` and `closed` are distinct),
  `issues:<action>`, `workflow_run:<conclusion or status>`,
  `release:<action>`, `issue_comment:<action>`,
  `pull_request_review:<action>`, and `<event>:<action ?? "updated">` for
  anything else.
- The first message for a `(chat_id, repo, kind)` is posted as a normal new
  message (`POST /im/v1/messages`); its `data.message_id` is stored in
  `thread_anchors` (`channel = "feishu"`, `target = chat_id`,
  `thread_key = <repo>#<threadKind>`). Messages with an empty `repo` or empty
  `threadKind` are never anchored.
- Later messages for the same `(chat_id, repo, kind)` are posted as replies
  under that root: `POST /open-apis/im/v1/messages/{root_message_id}/reply`
  with `{ "msg_type": "post", "content": …, "reply_in_thread": true }` (same
  `zh_cn` + `en_us` `post` payload). In a **topic chat** the reply lands in
  the root's topic, so the group shows one topic per event kind; in a
  **normal group** the same call appears as a threaded reply under the root.
- **Action-needed events always open a brand-new topic** and never read, write
  or delete anchors: `pull_request` `ready_for_review`, `pull_request_review`
  `dismissed` (approval revoked), and completed `workflow_run` with conclusion
  `failure` or `timed_out`. Each such event is sent as a new normal root message
  (`POST /im/v1/messages`).
- If the reply fails because the root is gone (recalled/deleted), the anchor
  is deleted, one new root message is sent, and the new `message_id` becomes
  the anchor (single fallback; if that send also fails the error propagates so
  the outbox retries).
- Immediate sends and `scheduled()` outbox retries use the same logic; no
  extra configuration fields or schema migrations are needed.
- Anchor bookkeeping failures after a successful send are logged and swallowed
  (never fail the delivery), so the outbox never retries and duplicates a
  message.

Generic webhook body (JSON):

```json
{
  "delivery_id": "…",
  "event": "pull_request",
  "action": "opened",
  "repo": "niuda-dev-hub/notify-router",
  "title": "PR #42 opened: Add retry backoff",
  "text": "PR #42 opened: Add retry backoff\nEvent: pull_request.opened\n…",
  "url": "https://github.com/…",
  "mentions": [{ "id": "…", "name": "…" }]
}
```

Headers: `X-Notify-Router-Event` (`event` or `event.action`),
`X-Notify-Router-Delivery`, and — when `WEBHOOK_HMAC_SECRET` is set —
`X-Notify-Router-Signature: sha256=<hex HMAC-SHA256 of the raw body>`.

Adding a channel is one new file under `src/channels/` exporting a `Channel`
(`send(target, message)`) plus one line in `src/channels/index.ts`.

## HTTP API

| Method | Path | Response |
| --- | --- | --- |
| `POST` | `/gh` | `200 {"status":"accepted","delivery_id":"…"}`, `200 {"status":"duplicate",…}`, `200 {"status":"pong"}` for `ping`, `401 {"error":"invalid_signature"}`, `400` for missing delivery/event or invalid JSON, `500` if the secret or D1 is unavailable |
| `GET` | `/health` | `200 {"ok":true,"service":"notify-router"}` |

## State and retries (D1)

`migrations/0001_init.sql` creates:

- `deliveries` — `delivery_id` (PK), `event`, `action`, `repo`, `payload`,
  `received_at`. Dedupe + audit.
- `outbox` — `id`, `delivery_id`, `channel`, `target`, `payload`, `status`,
  `attempts`, `last_error`, `next_attempt_at`, `created_at`. The rendered
  message (including resolved mentions) is stored in `payload`, so a retry
  sends exactly the same notification.

`migrations/0002_thread_anchors.sql` adds:

- `thread_anchors` — primary key `(channel, target, thread_key)`,
  `root_message_id`, `created_at`, `updated_at`. Currently used by the Feishu
  channel (`channel = "feishu"`, `target = chat_id`,
  `thread_key = <repo>#<event kind>`) to send later messages as thread replies
  under the first root message.

Outbox status machine:

```
pending ──send ok──▶ sent
   │
   └─send fails─▶ failed ──retry ok──▶ sent
                    │
                    └─attempts >= OUTBOX_MAX_ATTEMPTS──▶ dead
```

- `attempts` counts every attempt (including successful ones).
- Backoff after failure: `60s * 2^(attempts-1)`, capped at 1 hour
  (60s, 120s, 240s, …).
- `scheduled()` runs every 5 minutes (`crons = ["*/5 * * * *"]`), picks up to
  100 due `pending`/`failed` rows (`next_attempt_at <= now`), and retries them.
  `pending` rows left behind by an interrupted `waitUntil()` are picked up too.
- `dead` rows are kept for inspection and never retried.

## Non-goals (v1)

- No management UI, no rule editor, no admin API.
- No KV, no Cloudflare Queues, no Durable Objects.
- No sources other than GitHub webhooks.
- No deployment or CI triggering (free Actions minutes are not spent on this
  project; there is no workflow in the repository).
- No real chat ids, open_ids, webhook secrets or tokens in the repository —
  `routes.example.json` uses fake ids only.
- No inbound reply handling (one-way notifications).

## License

MIT © 2026 niuda-dev-hub
