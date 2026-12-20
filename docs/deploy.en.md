English | [简体中文](deploy.md)

# Deployment guide (self-host a new instance from scratch)

This guide is for someone deploying `notify-router` for the first time: from
creating the D1 database to configuring GitHub webhooks and verifying the
deployment. Follow it in order. For rule syntax, topic anchoring and the HTTP
API see [usage.en.md](usage.en.md); for the overview see
[README.en.md](../README.en.md).

All ids, domains and secrets in the examples are fake (`oc_000…`, `ou_000…`,
`https://example.com/…`). The repository never contains real chat ids, open_ids,
secrets or instance domains.

## 0. Prerequisites

- A Cloudflare account (Workers + D1 available; the free plan is enough).
- Node **22.5+** (the test suite uses the built-in `node:sqlite`; verified on
  Node 24) and npm. The Worker runtime itself needs no Node.
- `npm install` has been run in the repository. `wrangler` is a devDependency
  (`^4.176.0` in `package.json`); always call it as `npx wrangler …`, no global
  install needed.
- `npx wrangler login` to authenticate with Cloudflare (or set
  `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`).
- `curl` and `openssl` locally (needed for the verification in step 6).

```bash
git clone https://github.com/niuda-dev-hub/notify-router.git
cd notify-router
npm install
npx wrangler login
```

## 1. Create the D1 database and fill in `database_id`

```bash
npx wrangler d1 create notify-router
```

The command prints `database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"`. Open
`wrangler.toml` and replace the placeholder in the `[[d1_databases]]` section:

```toml
[[d1_databases]]
binding = "DB"
database_name = "notify-router"
database_id = "00000000-0000-0000-0000-000000000000"   # ← replace with the real id printed above
migrations_dir = "migrations"
```

Keep `binding = "DB"`: the code reads `env.DB`. The repository convention is to
keep the placeholder in `wrangler.toml`; do not commit the real id back (use
`git update-index --skip-worktree wrangler.toml` or simply don't commit it).

## 2. Apply migrations

```bash
npx wrangler d1 migrations apply notify-router --remote
```

This applies the files under `migrations/` in order:

- `0001_init.sql` → `deliveries`, `outbox` (with two indexes)
- `0002_thread_anchors.sql` → `thread_anchors` (Feishu topic anchoring)
- `0003_config.sql` → `config` (single row, effective config), `config_revisions` (revision history)
- `0004_settings.sql` → `settings` (key-value settings table: GitHub token and other admin settings)

`--remote` targets the production D1 database; use `--local` for local
development.

## 3. Secrets and vars

### 3.1 List

| Name | Kind | Required | Default | Purpose |
| --- | --- | --- | --- | --- |
| `GITHUB_WEBHOOK_SECRET` | secret | yes | — | HMAC secret for `X-Hub-Signature-256`; when unset, `POST /gh` returns `500 {"error":"webhook_secret_not_configured"}`. **Can instead be saved from the admin page "GitHub 接入 → Webhook" into D1 `settings` (`github_webhook_secret`); D1 wins at runtime, env is the fallback** |
| `ROUTES_JSON` | secret | no (ignored once D1 has a config; fallback only) | — | Routing rules + mention mapping (JSON string). Not read once the D1 `config` table has a row; only a fallback while D1 is empty. The 5.1 kB limit **no longer applies (config lives in D1)**, see 3.3 |
| `ADMIN_TOKEN` | secret | when using the admin API / admin page | — | Bearer token for the admin API (`/api/*`) and admin page `/`; when unset every `/api/*` returns `503 {"error":"admin_token_not_configured"}` |
| `FEISHU_APP_ID` | secret | when using Feishu (or save it in the admin page "飞书接入"; D1 wins) | — | Feishu self-built app App ID |
| `FEISHU_APP_SECRET` | secret | when using Feishu (same) | — | Feishu self-built app App Secret |
| `TELEGRAM_BOT_TOKEN` | secret | when using Telegram | — | Telegram bot token |
| `WEBHOOK_HMAC_SECRET` | secret | no | — | When set, adds `X-Notify-Router-Signature` to generic webhook payloads |
| `OUTBOX_MAX_ATTEMPTS` | plain var | no | `5` | Attempts before an outbox row is marked `dead`; non-positive / non-numeric values fall back to 5 |
| `DB` | D1 binding | yes | — | Provided by `[[d1_databases]]` in `wrangler.toml`; not a secret |

Secrets for channels you don't use can be left unset: credentials are only
checked when a rule actually sends to that channel, and a missing credential
lands in `outbox.last_error` (for example `feishu channel is not configured: set
FEISHU_APP_ID and FEISHU_APP_SECRET`).

### 3.2 Setting secrets

```bash
npx wrangler secret put GITHUB_WEBHOOK_SECRET   # paste interactively; must equal the GitHub webhook Secret
npx wrangler secret put ROUTES_JSON             # paste the rules JSON (ignored once D1 has a config)
npx wrangler secret put ADMIN_TOKEN             # admin API / admin page token; generate with openssl rand -hex 32
npx wrangler secret put FEISHU_APP_ID
npx wrangler secret put FEISHU_APP_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_HMAC_SECRET     # optional
```

Non-interactive (read from a file):
`cat routes.json | npx wrangler secret put ROUTES_JSON`.

To generate a random webhook secret: `openssl rand -hex 32`. Put the **same
value** into the Worker's `GITHUB_WEBHOOK_SECRET` and the GitHub webhook's
Secret field; or click "生成" + "保存" in the admin page "GitHub 接入 → Webhook"
(stored in D1 `settings` as `github_webhook_secret`, which wins over env at
runtime; when both are empty `POST /gh` still returns 500) and paste the same
value into GitHub. Feishu app credentials can likewise be saved and verified in
the admin page "飞书接入" (D1 `settings` `feishu_app_id` / `feishu_app_secret`,
D1 first, env fallback).

If the Worker does not exist yet (before the first deploy),
`npx wrangler secret put` first creates a draft Worker with an empty `fetch`
handler and then uploads the secret; the later `npx wrangler deploy` replaces
the code with the real bundle and keeps the secrets. To skip the draft step,
you can also `npx wrangler deploy` first and set the secrets afterwards — the
order does not matter as long as every secret is in place before GitHub starts
delivering.

List configured secret names (values are never shown):

```bash
npx wrangler secret list
```

### 3.3 The 5.1 kB limit on `ROUTES_JSON` (no longer applies — config lives in D1)

> **Current state**: routes and mention mappings now live in the D1 `config`
> table (migration `0003_config.sql`), and every save appends to
> `config_revisions`. Storing rules in D1 **removes the 5.1 kB single-secret
> limit**; `ROUTES_JSON` is only a fallback while D1 has no config row. The
> section below applies only while you still rely on the `ROUTES_JSON` fallback
> (e.g. a fresh deployment before importing config).

Cloudflare caps a single secret / variable at **5.1 kB**. Going over fails with
`code: 10054` (`Text binding 'ROUTES_JSON' is too large … exceeds the limit of
5.1 kB`). If you still need the `ROUTES_JSON` fallback:

- **Minify the JSON to one line** before uploading (no indentation, no
  newlines):

  ```bash
  jq -c . routes.json > routes.min.json
  wc -c routes.min.json        # must be < 5100 bytes
  cat routes.min.json | npx wrangler secret put ROUTES_JSON
  ```

- If the minified rules still exceed 5.1 kB, trim them (merge `action` /
  `filters` lists, drop duplicate rules, remove unneeded `name` fields), or split
  the work across multiple Worker instances.

`routes.example.json` is a template only (fake ids, never loaded at runtime).
For rule syntax see [usage.en.md](usage.en.md#2-config-schema-d1-config-table--routes_json-fallback).

### 3.4 Importing the existing `ROUTES_JSON` into D1

Once the version with migration `0003` is deployed and `ADMIN_TOKEN` is set,
import the current rules into D1 (after that `ROUTES_JSON` is no longer read and
stays only as a fallback):

```bash
HOST='https://notify-router.example.workers.dev'
ADMIN_TOKEN='replace with your ADMIN_TOKEN'

curl -sS -X PUT "$HOST/api/config" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "note": "imported from ROUTES_JSON",
    "config": {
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
            "repo": ["example-org/*"],
            "event": ["pull_request"],
            "action": ["opened", "ready_for_review"],
            "filters": { "draft": false, "branch": "main" }
          },
          "mention": ["author", "reviewer"],
          "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000000" }]
        }
      ]
    }
  }'
# expect: {"ok":true,"updated_at":"2026-01-01T00:00:00.000Z","routes":1}
```

A valid config returns `200 {"ok":true,"updated_at":"…","routes":<count>}` and
writes both `config` and one `config_revisions` row; an invalid config returns
`400 {"error":"invalid_config","message":"…"}` (with the field path) and writes
nothing. Confirm it is active:

```bash
curl -sS "$HOST/api/config" -H "Authorization: Bearer $ADMIN_TOKEN"
# source should be "d1"
```

You can also open the admin page `$HOST/` (enter the same token) to load the
config, edit subscriptions with repository cards (first save a GitHub token in
the "GitHub 接入" card, generate/save the webhook secret under "GitHub 接入 →
Webhook", and save/verify the Feishu app credentials in "飞书接入"), save and
browse revisions; rules cards cannot express are kept as per-card advanced
rules, and the advanced mode still has the whole JSON. The GitHub token, webhook
secret and Feishu app credentials live in the D1 `settings` table, not Worker
secrets.

### 3.5 Setting `OUTBOX_MAX_ATTEMPTS` (optional var)

The default is 5 and usually needs no change. To override, add to
`wrangler.toml`:

```toml
[vars]
OUTBOX_MAX_ATTEMPTS = "3"
```

or add a plain-text variable in the Cloudflare dashboard (Worker → Settings →
Variables and Secrets), then `npx wrangler deploy` again.

## 4. Deploy

```bash
npx wrangler deploy
```

`wrangler.toml` already configures:

- `name = "notify-router"`, `main = "src/index.ts"`, `compatibility_date = "2026-12-01"`
- `workers_dev = true` → the Worker gets `https://notify-router.<your-subdomain>.workers.dev`
- `[triggers] crons = ["*/5 * * * *"]` → `scheduled()` retries the outbox every 5 minutes
- `[assets] directory = "./web"`, `binding = "ASSETS"` → the admin page `/` is served from `web/index.html` (no `not_found_handling`, so `/gh` 404s are not swallowed)
- `[observability] enabled = true` → Workers Logs

To use your own domain, bind it in the dashboard (Worker → Settings → Domains &
Routes) and point the webhook Payload URL at it.

### Optional: deploy without wrangler (REST upload)

`npm run build` produces a single-file bundle with **zero runtime
dependencies**:

```bash
npm run build          # → dist/worker.mjs (~37 KB, no imports)
```

`dist/worker.mjs` can be uploaded through the Cloudflare Workers REST API:
`PUT /accounts/{account_id}/workers/scripts/{script_name}` with
`Content-Type: application/javascript`, plus the D1 binding, cron trigger and
secrets configured separately.

You can validate the bundle without any Cloudflare credentials:

```bash
npm run deploy:dry-run # wrangler deploy --dry-run --outdir .wrangler-dry
```

## 5. GitHub side

The Payload URL is always `https://<your-worker-host>/gh` (not `/`; the root path is the admin page — the admin page "GitHub 接入 → Webhook" also shows a read-only Payload URL with a copy button). `Content type` must be `application/json` (the Worker
verifies the **raw body bytes**; `application/x-www-form-urlencoded` will fail
verification). The Secret must be **identical** to the Worker's
`GITHUB_WEBHOOK_SECRET` (or the `github_webhook_secret` saved to D1 from the admin page).

### 5.1 Repository-level webhook (one repository)

1. Open the repository → **Settings** → **Webhooks** → **Add webhook**.
2. **Payload URL**: `https://<host>/gh` (e.g. `https://notify-router.example.workers.dev/gh`).
3. **Content type**: `application/json`.
4. **Secret**: the same value as `GITHUB_WEBHOOK_SECRET`.
5. **SSL verification**: Enable SSL verification (leave on).
6. **Which events would you like to trigger this webhook?** Choose **Let me
   select individual events** and tick the ones your rules use (e.g. `Pull
   requests`, `Pull request reviews`, `Issues`, `Workflow runs`, `Pushes`,
   `Releases`, `Issue comments`). GitHub only delivers ticked events; a rule
   listening to an unticked event will never fire.
7. Tick **Active** → **Add webhook**.

GitHub sends a `ping` immediately after saving; the Worker replies
`200 {"status":"pong"}` (`ping` does not touch the database and does not need
`ROUTES_JSON` to be valid). Check **Recent Deliveries** on the webhook — it
should show 200.

### 5.2 Organization-level webhook (whole organization; requires an org owner)

1. Open the organization → **Settings** → **Webhooks** → **Add webhook**.
2. Same fields as repository-level: **Payload URL** `https://<host>/gh`,
   **Content type** `application/json`, **Secret** = `GITHUB_WEBHOOK_SECRET`,
   **SSL verification** on.
3. **Which events**: tick what you need (an org webhook delivers the ticked
   events for **every repository** in the organization, including repositories
   created later).
4. Tick **Active** → **Add webhook**.

An org webhook sends requests for all repositories, so scope your rules with
`match.repo` (e.g. `"repo": ["niuda-dev-hub/*"]` or exact names), otherwise
events from other repositories will also hit any `*` rule. The Worker does not
distinguish repository-level from organization-level webhooks: it only looks at
`X-GitHub-Event`, `X-GitHub-Delivery`, `X-Hub-Signature-256` and
`repository.full_name` in the payload.

## 6. Post-deploy verification checklist

Run these in order; deployment is complete when all pass.

### 6.0 Admin page

Open `https://<host>/` — the Chinese admin page should load. Enter
`ADMIN_TOKEN` and click "加载配置"; the config source and repository cards
should appear (right after deploying, before importing config, the source reads
`secret 回落（ROUTES_JSON）`; after
[3.4](#34-importing-the-existing-routes_json-into-d1) it reads D1). Enter a
GitHub token in "GitHub 接入" and click "保存并验证"; it should show the
connected `<login>`, scopes and repository count. The "GitHub 接入 → Webhook"
area shows the Payload URL (`<origin>/gh`), can generate/save a secret and
shows its last 4 chars; in "飞书接入" enter App ID / App Secret and click
"保存并验证" — it should show "已连接 `<app_id>` · secret 尾号 xxxx" and refresh
the chat dropdown. The collapsed "高级模式" still contains the whole JSON editor
and revision history.

### 6.1 Health check

```bash
curl -sS https://<host>/health
# {"ok":true,"service":"notify-router"}
```

### 6.2 Signed test request (works with a freshly generated secret)

Replace `<host>` and `SECRET` with your own values. Only `curl` + `openssl` are
needed; `printf '%s'` guarantees the signed bytes equal the sent bytes:

```bash
HOST='https://notify-router.example.workers.dev'
SECRET='your-github-webhook-secret'
BODY='{"zen":"Keep it logically awesome.","hook_id":1}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"

curl -sS -X POST "$HOST/gh" \
  -H 'Content-Type: application/json' \
  -H 'X-GitHub-Event: ping' \
  -H "X-GitHub-Delivery: test-$(date +%s)" \
  -H "X-Hub-Signature-256: $SIG" \
  --data-binary "$BODY"
# expect: {"status":"pong"}
```

Then send a real event delivery (goes through routing → outbox). Set
`repository.full_name` to a repository your `ROUTES_JSON` matches:

```bash
HOST='https://notify-router.example.workers.dev'
SECRET='your-github-webhook-secret'
BODY='{"action":"opened","repository":{"full_name":"example-org/example-repo"},"sender":{"login":"octocat"}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"

curl -sS -X POST "$HOST/gh" \
  -H 'Content-Type: application/json' \
  -H 'X-GitHub-Event: issues' \
  -H "X-GitHub-Delivery: test-$(date +%s)-issues" \
  -H "X-Hub-Signature-256: $SIG" \
  --data-binary "$BODY"
# expect: {"status":"accepted","delivery_id":"test-…-issues"}
# sending the same X-GitHub-Delivery again → {"status":"duplicate","delivery_id":"…"}
```

A wrong signature returns `401 {"error":"invalid_signature"}` and writes
nothing.

### 6.3 Inspect deliveries and outbox in D1

```bash
npx wrangler d1 execute notify-router --remote \
  --command "SELECT delivery_id, event, action, repo, received_at FROM deliveries ORDER BY received_at DESC LIMIT 10"

npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, status, attempts, last_error, next_attempt_at FROM outbox ORDER BY id DESC LIMIT 10"
```

- `deliveries` should contain the `test-…` row you just sent.
- `outbox` gets one row per matched rule × channel: a successful send is
  `status = sent`, `attempts = 1`, `last_error = NULL`; a failure is `failed`
  (with a backoff time) or `dead` (`last_error` explains why).
- If no rule matched, `outbox` stays empty — that is expected (check
  `match.repo` / `event` / `action` / `filters`).

### 6.4 Confirm `ping` → `pong` on the GitHub side

Open the `ping` delivery under the webhook's **Recent Deliveries**: response
should be `200` with body `{"status":"pong"}`. Later real events should show
`200` with `{"status":"accepted","delivery_id":"…"}`.

### 6.5 Local checks (optional)

```bash
npm test               # vitest: signature, routing, mentions, rendering, outbox, channels
npm run typecheck      # tsc --noEmit
npm run build          # single-file dist/worker.mjs
npm run deploy:dry-run # wrangler dry run, no Cloudflare credentials needed

# run the Worker locally with a local D1
npx wrangler d1 migrations apply notify-router --local
npx wrangler dev       # local secrets go in .dev.vars (already in .gitignore)
```

## 7. Upgrade and rollback

### 7.1 Upgrade

```bash
git fetch origin && git checkout main && git pull --ff-only
npm ci
npx wrangler d1 migrations apply notify-router --remote   # applies only new migrations
npx wrangler deploy
```

`npm ci` installs exactly what `package-lock.json` pins. Migrations are
additive (`0001` → `0002` → `0003` → `0004`); re-running `migrations apply` only applies files
that have not been applied yet.

### 7.2 Inspect and roll back

```bash
npx wrangler deployments list          # the 10 most recent deployments (version id, time, message)
npx wrangler deployments status        # current production version
npx wrangler rollback <version-id>     # roll back to a specific version id
npx wrangler rollback                  # without an id: picks the previous stable version, asks to confirm
```

A rollback only reverts Worker code, **not** D1 migrations. Migrations here only
create tables, and older code ignores newer tables, so rolling back code is safe;
conversely, do not assume rolling back code reverts the schema — new tables stay.

## 8. Troubleshooting

### 8.1 `401 {"error":"invalid_signature"}`

Signature verification failed. Check, in order:

1. The GitHub webhook **Secret** differs from the secret the Worker verifies
   with (the Worker reads D1 settings `github_webhook_secret` and falls back to
   `GITHUB_WEBHOOK_SECRET`; after rotating, update GitHub too).
2. **Content type** is not `application/json`. The Worker verifies the raw body
   bytes; form encoding changes them.
3. The request lacks `X-Hub-Signature-256`, or it is not `sha256=<64 lowercase
   hex chars>`.
4. A proxy / WAF / gateway in between altered the body or stripped the header.
5. When testing with curl yourself: use `--data-binary`, not `--data` (which
   strips newlines); the signed string and the sent body must match byte for
   byte.

### 8.2 Secret too large (5.1 kB, error 10054)

`wrangler secret put ROUTES_JSON` or `wrangler deploy` fails with `code: 10054`
/ `exceeds the limit of 5.1 kB`. This is a limit of the `ROUTES_JSON` fallback
path; once the config is imported into D1 it no longer applies (see
[3.4](#34-importing-the-existing-routes_json-into-d1)). If you still rely on the
fallback, minify the JSON (`jq -c .`) and trim rules — see
[3.3](#33-the-51-kb-limit-on-routes_json-no-longer-applies--config-lives-in-d1).

### 8.3 Outbox row is `dead`

After `attempts` reaches `OUTBOX_MAX_ATTEMPTS` (default 5) the row is marked
`dead` and no longer retried. Look at `last_error` first:

```bash
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, status, attempts, last_error, created_at FROM outbox WHERE status = 'dead' ORDER BY id DESC LIMIT 20"
```

Common `last_error` values and fixes:

| `last_error` keyword | Cause | Fix |
| --- | --- | --- |
| `feishu channel is not configured` / `telegram channel is not configured` | Missing secret for that channel | Set the secret (`secret put` takes effect immediately) |
| `feishu token error` / `feishu send error` | Wrong App ID/Secret, app lacks permission, wrong chat id, bot not in the chat | Verify `FEISHU_APP_ID`/`FEISHU_APP_SECRET`, the chat_id, app visibility |
| `telegram send error` | Wrong bot token, wrong chat_id, bot not added to the group | Verify `TELEGRAM_BOT_TOKEN` and the chat id |
| `webhook send error: HTTP 4xx/5xx` | Bad downstream URL or non-2xx response | Fix downstream, or change `target` |

After fixing the cause, re-queue a `dead` row (set it to `failed` with
`attempts = 0` and `next_attempt_at` = now; the next cron run retries it):

```bash
npx wrangler d1 execute notify-router --remote \
  --command "UPDATE outbox SET status = 'failed', attempts = 0, last_error = NULL, next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 123"
```

(Replace `123` with the row's `id`. Or skip the retry and post manually in
Feishu/Telegram.)

### 8.4 Cron not running (outbox rows stay `failed` / `pending`)

- Is `[triggers] crons = ["*/5 * * * *"]` still in `wrangler.toml` and deployed?
- Cloudflare dashboard → Worker → Settings → Trigger Events → Cron Triggers
  should list `*/5 * * * *`.
- Each `scheduled()` run handles at most 100 due rows
  (`status IN ('pending','failed') AND next_attempt_at <= now`); larger
  backlogs drain over subsequent runs.
- Failed rows back off exponentially (`60s × 2^(attempts-1)`, capped at 1
  hour), so a freshly failed row waits until `next_attempt_at`, not immediately.
- Check logs: `npx wrangler tail` (or Workers Logs in the dashboard;
  `[observability] enabled = true`). Every cron run logs
  `notify-router: outbox retry {"attempted":…,"sent":…,"failed":…,"dead":…}`.
- Trigger a scheduled event locally (debugging only): `npx wrangler dev
  --test-scheduled`, then visit
  `http://localhost:8787/__scheduled?cron=*/5+*+*+*+*`.

### 8.5 Occasional `workers.dev` TLS hiccups

`*.workers.dev` occasionally has TLS handshake failures or connection resets,
which show up as failed deliveries in GitHub's webhook log. GitHub does **not**
retry failed deliveries automatically, but you can click **Redeliver** under
**Recent Deliveries** (deliveries from the last 3 days can be redelivered).

A redelivery carries the **same** `X-GitHub-Delivery` as the original, so:

- The original never reached the Worker → this attempt is processed normally
  (`accepted`).
- The original did reach the Worker and was stored → this attempt returns
  `{"status":"duplicate"}`; no duplicate notification, safe.

If hiccups are frequent, bind a custom domain to the Worker (served through
Cloudflare's edge without depending on workers.dev) for better stability.

### 8.6 Other responses

| Response | Meaning |
| --- | --- |
| `400 {"error":"missing_event"}` | `X-GitHub-Event` header missing |
| `400 {"error":"missing_delivery"}` | `X-GitHub-Delivery` header missing |
| `400 {"error":"invalid_json"}` | Body is not valid JSON |
| `404 {"error":"not_found"}` | Wrong path or method (`POST /gh`, `GET /health` and `/api/*` are handled by the Worker; everything else goes to `ASSETS` static files) |
| `503 {"error":"admin_token_not_configured"}` | `ADMIN_TOKEN` is not set; every `/api/*` returns this |
| `401 {"error":"unauthorized"}` | Admin API request missing `Authorization: Bearer <ADMIN_TOKEN>` or wrong token |
| `400 {"error":"invalid_config","message":"…"}` | `PUT /api/config` `config` failed validation (`message` carries the field path); nothing written |
| `400 {"error":"invalid_body"}` | `PUT /api/config` body is not valid JSON / not an object / missing `config` |
| `400 {"error":"invalid_limit"}` | `GET /api/revisions` `limit` is not an integer in 1–100 |
| `500 {"error":"webhook_secret_not_configured"}` | Neither D1 `settings.github_webhook_secret` nor env `GITHUB_WEBHOOK_SECRET` is set |
| `400 {"error":"invalid_feishu_credentials","message":"…"}` | `PUT /api/feishu/credentials` missing fields or Feishu validation failed (nothing stored) |
| `400 {"error":"invalid_webhook_secret","message":"…"}` | `PUT /api/github/webhook-secret` secret shorter than 16 chars after trimming (nothing stored) |
| `500 {"error":"storage_unavailable"}` | Writing `deliveries` to D1 failed (binding, deleted DB, quota) |
| 200 `accepted` but no notification | No rule matched; or the config is invalid (D1 row or `ROUTES_JSON` failed validation; logs show `notify-router: delivery processing failed` + `invalid config: …` / `invalid ROUTES_JSON: …` with the field path); or the channel send failed and sits in the outbox (see 8.3) |
