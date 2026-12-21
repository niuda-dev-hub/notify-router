English | [简体中文](README.md)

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

## What is this

`notify-router` is a small, self-hosted webhook notification router. It receives
GitHub webhooks on `POST /gh`, verifies the HMAC signature over the **raw body
bytes**, filters payloads against rules stored in D1 (the `config` table, falling
back to the `ROUTES_JSON` secret when D1 has no row), and
fans the notification out to one or more channel adapters: **Feishu**
(self-built app), **Telegram**, and a **generic webhook**. Rules can be edited
in the admin page at `/` or through the admin API (`/api/config`); every save
keeps a revision.

## Why

GitHub does not redeliver failed webhooks automatically and free Actions minutes
run out — so delivery state is made durable in **D1** (`deliveries` for dedupe
and audit, `outbox` for retries) instead of relying on GitHub. Deliberately
**no KV**: writes are expensive and a queue needs more than KV can give.

## Core features

- **Signature verification**: `X-Hub-Signature-256`, HMAC-SHA256 over the raw
  body bytes with a constant-time comparison.
- **Idempotent dedupe**: `X-GitHub-Delivery` is inserted into `deliveries`
  (`INSERT OR IGNORE`); a repeat returns `duplicate`.
- **Fast ack**: returns 200 right after verification and storage; routing,
  rendering and the first send run in `ctx.waitUntil()`.
- **D1 outbox retries**: failed sends stay in `outbox`; a cron (every 5 minutes)
  retries them with exponential backoff and marks them `dead` after
  `OUTBOX_MAX_ATTEMPTS` (default 5).
- **Config in D1 with revision history**: routes and mention mappings live in
  the D1 `config` table (single row, `id = 1`); every save appends a row to
  `config_revisions`. The `ROUTES_JSON` secret is only a fallback used when D1
  has no config yet; `routes.example.json` is a template with fake ids and is
  never loaded at runtime.
- **Admin API + admin page**: `/api/config` (GET/PUT), `/api/revisions`,
  `/api/revisions/{id}`, `/api/github/token`, `/api/github/status`,
  `/api/github/repos`, `/api/github/webhook-secret`, `/api/feishu/chats`,
  `/api/feishu/credentials` and `/api/feishu/status` guarded by
  `Authorization: Bearer <ADMIN_TOKEN>`; `/` is a Chinese-language admin page
  served from Workers static assets — connect a GitHub token (with the Webhook
  Payload URL and secret generator/save controls), connect the Feishu app
  (App ID / App Secret), pick repositories, edit one card per repository
  (notification types / channels / @ mentions plus "apply to all") and save;
  the whole JSON editor and revision history stay collapsed below. The GitHub
  token, webhook secret and Feishu app credentials live only in the D1
  `settings` table and responses expose only their last 4 characters.
- **Strict validation**: unknown filter keys, empty arrays, blank strings and
  filters that can never match are rejected with the field path (D1, secret and
  API share one validator) — an invalid filter can never silently widen a rule
  into an unconditional match.
- **Feishu topic anchoring**: every notification about one chat × repository ×
  issue/PR number (`opened` / `assigned` / comments / reviews / CI / `merged` /
  `closed`) replies under that item's first message's topic; `ready_for_review`,
  dismissed reviews and CI failures that carry a PR number land in that topic
  too. Events without a number (release, push, CI with no linked PR) keep the
  chat × repository × event-kind rule, and the action-needed ones among them
  still open a brand-new topic.
- **@ mentions**: `mention` supports `actor` / `author` / `assignee` / `reviewer`
  and fixed GitHub logins, mapped per channel to Feishu open_id / Telegram
  username; unmapped logins fall back to `mentions.default`.
- **Multi-channel**: Feishu self-built app (`post` rich text + real `at`),
  Telegram (HTML), generic webhook (JSON, optional HMAC signature).
- **Zero runtime dependencies**: `npm run build` produces a single-file
  `dist/worker.mjs` that can be uploaded through the Workers REST API.
- **No KV**: D1 is the only durable store.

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

Flow in short (details in [docs/usage.en.md](docs/usage.en.md)):

1. `POST /gh` verifies `X-Hub-Signature-256` against `GITHUB_WEBHOOK_SECRET`
   using the **raw body bytes**.
2. `ping` events are answered with `200 {"status":"pong"}` without touching the
   database.
3. `X-GitHub-Delivery` is inserted into `deliveries` with `INSERT OR IGNORE`; a
   repeat returns `200 {"status":"duplicate"}` and does nothing else.
4. The Worker returns `200 {"status":"accepted"}` immediately; routing,
   rendering, outbox insertion and the first send run in `ctx.waitUntil()`.
5. Failed sends stay in `outbox` as `failed` with exponential backoff; the cron
   trigger (`scheduled()`) retries due rows until they reach
   `OUTBOX_MAX_ATTEMPTS`, then marks them `dead`.

## Quick start (short version)

Requirements: a Cloudflare account; Node 22.5+ for the test suite (tests use the
built-in `node:sqlite`, verified on Node 24); `npm install` (`wrangler` is a dev
dependency). The Worker itself needs no Node.

```bash
git clone https://github.com/niuda-dev-hub/notify-router.git
cd notify-router
npm install

# 1. Create the D1 database and paste the printed database_id into wrangler.toml
npx wrangler d1 create notify-router

# 2. Apply the schema (deliveries + outbox + thread_anchors + config / config_revisions + settings)
npx wrangler d1 migrations apply notify-router --remote

# 3. Secrets
npx wrangler secret put GITHUB_WEBHOOK_SECRET   # same value as in the GitHub webhook
npx wrangler secret put ROUTES_JSON             # your rules, see routes.example.json (ignored once D1 has a config)
npx wrangler secret put ADMIN_TOKEN             # admin API / admin page token
npx wrangler secret put FEISHU_APP_ID               # optional: the admin page "飞书接入" saves to D1 instead
npx wrangler secret put FEISHU_APP_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_HMAC_SECRET     # optional, signs generic webhook payloads

# 4. Deploy
npx wrangler deploy
```

Then add a webhook in the GitHub repository (or organization): Payload URL
`https://<host>/gh`, Content type `application/json`, Secret equal to
`GITHUB_WEBHOOK_SECRET` (or generate and save one in the admin page
"GitHub 接入 → Webhook", which stores it in D1 and is used before the env
fallback), and whichever events your rules listen for. Feishu credentials can
likewise be saved in the admin page "飞书接入" (D1 `settings` first, env
fallback).

For the complete from-scratch deployment guide (including organization-level
webhooks, post-deploy verification, upgrades/rollbacks and troubleshooting) see
**[docs/deploy.en.md](docs/deploy.en.md)**; for rule syntax, topic anchoring,
the HTTP API and D1 tables see **[docs/usage.en.md](docs/usage.en.md)**.

## Channels

| Channel | `target` | Format | Mentions | Credentials |
| --- | --- | --- | --- | --- |
| `feishu` | Feishu `chat_id` (`oc_…`) | `post` rich text (`zh_cn` + `en_us`) | Real `at` elements: `{"tag":"at","user_id":"ou_…","user_name":"…"}` — never a plain `@name` string | `FEISHU_APP_ID`, `FEISHU_APP_SECRET` |
| `telegram` | Telegram chat id (`-100…` for groups) | HTML (`parse_mode: "HTML"`), truncated at 4000 chars | `@username` for text ids, `<a href="tg://user?id=…">` for numeric ids | `TELEGRAM_BOT_TOKEN` |
| `webhook` | Any `https://` URL | `POST` JSON | `mentions: [{id, name}]` in the JSON body | none; optional `WEBHOOK_HMAC_SECRET` |

## Documentation

| Document | Contents |
| --- | --- |
| [README.md](README.md) | 中文总览（默认 / default） |
| [README.en.md](README.en.md) | English overview |
| [docs/deploy.md](docs/deploy.md) | Deployment guide (Chinese) |
| [docs/deploy.en.md](docs/deploy.en.md) | From-scratch deployment: D1, secrets, GitHub webhooks, verification, upgrades/rollbacks, troubleshooting |
| [docs/usage.md](docs/usage.md) | Usage guide (Chinese) |
| [docs/usage.en.md](docs/usage.en.md) | Lifecycle, config schema, recipes, mentions, topic anchoring, HTTP API (incl. admin API), D1 tables |
| [routes.example.json](routes.example.json) | Rule template with fake ids (never loaded at runtime) |
| [LICENSE](LICENSE) | MIT |

## Non-goals (v1)

- No per-field rule form editor, and no web UI for `mentions.logins` / global
  `mentions` (still edited in the advanced JSON); the admin page offers
  repo-card subscription editing plus a collapsed whole-JSON editor.
- No MCP server.
- No KV, no Cloudflare Queues, no Durable Objects.
- No sources other than GitHub webhooks.
- No deployment or CI triggering (free Actions minutes are not spent on this
  project; there is no workflow in the repository).
- No real chat ids, open_ids, webhook secrets or tokens in the repository —
  `routes.example.json` uses fake ids only.
- No inbound reply handling (one-way notifications).

## License

MIT © 2026 niuda-dev-hub
