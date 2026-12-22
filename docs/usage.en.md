English | [简体中文](usage.md)

# Usage guide

How to write rules, use @ mentions, how Feishu topic anchoring works, the HTTP
API and D1 tables, and how to inspect the outbox when troubleshooting. For
from-scratch deployment see [deploy.en.md](deploy.en.md); for the overview see
[README.en.md](../README.en.md).

All ids and domains in this document are fake (`oc_000…`, `ou_000…`,
`https://example.com/…`).

## 1. Concepts and lifecycle

One GitHub delivery travels through the Worker like this:

```
GitHub POST /gh
  │
  ├─ verify: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(webhook secret, raw body bytes)
  │    webhook secret source: D1 settings `github_webhook_secret` → env `GITHUB_WEBHOOK_SECRET`
  │    fail → 401 {"error":"invalid_signature"}, nothing is written
  │
  ├─ ping → 200 {"status":"pong"} (no database access, ROUTES_JSON not needed)
  │
  ├─ dedupe: INSERT OR IGNORE X-GitHub-Delivery into deliveries
  │    already present → 200 {"status":"duplicate"}, nothing else happens
  │
  ├─ immediately return 200 {"status":"accepted","delivery_id":"…"}
  │
  └─ in ctx.waitUntil() (response already sent):
       load config (D1 config table first, ROUTES_JSON fallback when no row)
       → match rules (repo / event / action / filters)
       → for each matched rule × each channel: resolve @ mentions → render message
       → insert outbox row (status=pending, attempts=0) → try sending once immediately
           success → outbox: sent, attempts=1
           failure → outbox: failed, attempts=1, next_attempt_at = now + backoff

cron scheduled() (*/5 * * * *)
  → select up to 100 due rows (status IN (pending, failed) AND next_attempt_at <= now)
  → retry each row
       success → sent
       failure with attempts < OUTBOX_MAX_ATTEMPTS → failed + backoff
       failure with attempts >= OUTBOX_MAX_ATTEMPTS → dead (kept for inspection, never retried)
```

Key points:

- **Signature verification uses the raw body bytes**, not the parsed and
  re-serialised JSON.
- **The dedupe key is `X-GitHub-Delivery`.** GitHub keeps the header identical
  on a redelivery, so redelivering never produces a duplicate notification.
- **No matching rule is not an error**: `deliveries` has the row, `outbox` is
  empty, no log error.
- **Invalid config** (either the D1 row or the fallback `ROUTES_JSON` is
  invalid): `processDelivery` throws, the Worker catches it in `waitUntil` and
  logs `notify-router: delivery processing failed` + `invalid config: <field
  path>` (the `ROUTES_JSON` prefix stays `invalid ROUTES_JSON:`); the delivery
  is already stored in `deliveries` for inspection, never silently dropped.
- **Messages are rendered when written to the outbox** (including resolved @
  mentions), so a retry sends exactly the same content as the first attempt.
- **Leftover `pending` rows** (from an interrupted `waitUntil`) are picked up and
  retried by cron too.

## 2. Config schema (D1 `config` table / `ROUTES_JSON` fallback)

Rules live in the D1 `config` table (single row, `id = 1`, see section 8); the
`ROUTES_JSON` secret is only read as a fallback while D1 has no config row.
Once stored in D1 the 5.1 kB single-secret limit no longer applies (see
[deploy.en.md](deploy.en.md#33-the-51-kb-limit-on-routes_json)).
`routes.example.json` is a template with fake ids and is never loaded at
runtime.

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
        "repo": ["example-org/*"],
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

### 2.1 Top-level fields

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `routes` | array | yes | Required. An empty array `[]` is accepted but matches nothing. Evaluated in order; **every matching rule fires** (not just the first). |
| `routes[].name` | string | no | Label kept by the parser; currently does not participate in matching, sending or logging. |
| `routes[].match` | object | yes | Matching conditions, see 2.2. |
| `routes[].mention` | string \| string[] | no | Mention specs, see section 4. Omit to mention nobody. |
| `routes[].channels` | array | yes | Non-empty. Each item `{ "type": "feishu" \| "telegram" \| "webhook", "target": "<non-empty string>" }`. |
| `mentions` | object | no | `logins` and `default` maps, see section 4. |

### 2.2 `match`

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `repo` | string \| string[] | yes | Non-empty. `owner/name` (exact), `owner/*` (prefix), `*` (any). Taken from `payload.repository.full_name`. |
| `event` | string \| string[] | yes | Non-empty. Event name from `X-GitHub-Event`: `pull_request`, `issues`, `workflow_run`, `push`, `release`, `issue_comment`, `pull_request_review`, … Exact match (case-sensitive). |
| `action` | string \| string[] | no | Matches `payload.action`; omit to match any action. |
| `filters` | object | no | Extra filters; only 5 keys are accepted, see 2.3. |

### 2.3 `filters` (five keys)

| Key | Type | Value source | Applicable events | Action restriction | Case / normalisation |
| --- | --- | --- | --- | --- | --- |
| `conclusion` | string \| string[] | `workflow_run.conclusion`, else `check_run.conclusion` | any (typically `workflow_run`) | none | exact (case-sensitive). A payload without a conclusion **never matches** |
| `branch` | string \| string[] | see below | any | none | exact, supports `*` and `prefix/*`. No branch in payload **never matches** |
| `draft` | boolean | `pull_request.draft` | any (typically `pull_request`) | none | strict boolean equality; missing `draft` (`undefined`) **never matches** |
| `reviewState` | string \| string[] | `payload.review.state` | rule `event` must include `pull_request_review` | none | case-insensitive, trimmed on both sides; missing / blank / non-string **never matches**; no enum whitelist (`approved`, `changes_requested`, `commented`, `dismissed`, … compared literally) |
| `changedLabel` | string \| string[] | `payload.label.name` (**the label changed by this event only**, never `issue.labels` / `pull_request.labels`) | rule `event` must include `issues` or `pull_request` | if the rule lists `action`, it must include `labeled` or `unlabeled` | case-insensitive, trimmed on both sides; missing / blank / non-string `label.name` **never matches** |

Where `branch` comes from (`eventBranch`):

1. `pull_request.base.ref` if present (PR events compare the **base** branch, not
   the head branch);
2. else `ref` with the `refs/heads/` prefix stripped (`push` events);
3. else `workflow_run.head_branch`;
4. else `undefined`, and a rule with a `branch` filter does not match.

General list-filter rules:

- A list may be a single non-empty string or a non-empty array of strings;
  **OR inside the array, AND across filters**.
- Empty arrays, empty strings, blank strings and non-string entries are rejected
  at parse time (with the field path) so a typo can never silently turn a rule
  into an unconditional match.
- At runtime an empty list (only reachable by bypassing the parser) is treated
  as "never matches", never as a wildcard.

Two extra runtime rules for `changedLabel` (mirroring the parse-time checks):

- Only actions `labeled` and `unlabeled` can match; `opened`, `closed`, … never
  match even when the payload carries `label` or `issue.labels`.
- `unlabeled` **only matches when the rule explicitly lists `unlabeled` in
  `match.action`**; a rule with only `["labeled"]` is not triggered by removing a
  label. With no `action` field at all, `labeled` matches and `unlabeled` does
  not.

### 2.4 Strict validation and errors

`parseConfigObject(value)` (used for the D1 row and `PUT /api/config`) throws
`Error("invalid config: …")` for any invalid input; `parseConfig(raw)` (the
`ROUTES_JSON` secret) rewrites the prefix to `invalid ROUTES_JSON: `. Both
messages carry the field path:

| Case | Example error |
| --- | --- |
| empty `ROUTES_JSON` | `invalid ROUTES_JSON: ROUTES_JSON is empty` |
| not valid JSON / top level not an object / no `routes` | `… not valid JSON (…)` / `… top level must be an object` / `… \`routes\` must be an array` |
| `match` not an object, empty `repo` / `event` | `routes[0].match must be an object`, `routes[0].match.repo must be a non-empty string or string[]` |
| unknown key in `filters` | `routes[1].match.filters.review_states is not a recognized filter (allowed: conclusion, branch, draft, reviewState, changedLabel)` |
| list filter empty array / empty string / blank / non-string | `routes[0].match.filters.changedLabel must not be an empty array`, `routes[0].match.filters.changedLabel[1] must not be empty or blank` |
| `draft` not a boolean | `routes[0].match.filters.draft must be a boolean` |
| `reviewState` on a rule not listening to `pull_request_review` | `routes[1].match.filters.reviewState requires match.event to include pull_request_review` |
| `changedLabel` on a rule not listening to `issues` / `pull_request` | `routes[0].match.filters.changedLabel requires match.event to include issues or pull_request` |
| `changedLabel` with an `action` list that can never be `labeled`/`unlabeled` | `routes[0].match.filters.changedLabel requires match.action to include labeled or unlabeled` |
| empty `channels` / unknown channel type / empty `target` | `routes[0].channels must be a non-empty array`, `routes[0].channels[0].type must be one of feishu, telegram, webhook` |
| `mention` not a string or string[] | `routes[0].mention must be a string or string[]` |

Note that the parse-time checks for `reviewState` / `changedLabel` only look at
whether the rule's `event` list **includes** an applicable event; a rule may
listen to several events (e.g. `event: ["issues", "pull_request"]` +
`changedLabel`), and at runtime only the applicable events can match.

## 3. Recipes

Every snippet below can be pasted into the `routes` array (replace the ids and
`repo` with your own). A complete parseable example lives in
[routes.example.json](../routes.example.json).

### 3.1 PR opened / ready_for_review (non-draft, base main)

```json
{
  "name": "PR ready for review → Feishu",
  "match": {
    "repo": ["example-org/*"],
    "event": ["pull_request"],
    "action": ["opened", "ready_for_review", "reopened"],
    "filters": { "draft": false, "branch": "main" }
  },
  "mention": ["author", "reviewer"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000000" }]
}
```

`ready_for_review` sets `needsAction` and lands in that PR's own topic, just
like `opened` (see section 5).

### 3.2 CI failure (workflow_run)

```json
{
  "name": "CI failures on main → Telegram + webhook",
  "match": {
    "repo": ["example-org/*"],
    "event": ["workflow_run"],
    "action": ["completed"],
    "filters": { "conclusion": ["failure", "timed_out"], "branch": "main" }
  },
  "mention": ["actor", "octocat"],
  "channels": [
    { "type": "telegram", "target": "-1000000000000" },
    { "type": "webhook", "target": "https://example.com/hooks/notify-router" }
  ]
}
```

A completed run with conclusion `failure` or `timed_out` sets `needsAction`: it
lands in the linked PR's topic when the run carries a PR number, and opens a new
topic when it does not (see section 5).

### 3.3 Issue label changed

```json
{
  "name": "Issue label changed to ready/blocked → Feishu",
  "match": {
    "repo": ["example-org/*"],
    "event": ["issues"],
    "action": ["labeled", "unlabeled"],
    "filters": { "changedLabel": ["ready", "blocked"] }
  },
  "mention": ["assignee"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000001" }]
}
```

Only the label added/removed by this event counts; a `ready` label already on
the issue is not picked up by some other label event. To react to adding only,
use `"action": ["labeled"]`.

### 3.4 PR review approved / dismissed

```json
{
  "name": "PR review approved → Feishu",
  "match": {
    "repo": ["example-org/*"],
    "event": ["pull_request_review"],
    "action": ["submitted"],
    "filters": { "reviewState": ["approved"], "branch": "main" }
  },
  "mention": ["reviewer", "author"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000000" }]
},
{
  "name": "PR review dismissed (approval revoked) → Feishu",
  "match": {
    "repo": ["example-org/*"],
    "event": ["pull_request_review"],
    "action": ["dismissed"]
  },
  "mention": ["author"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000000" }]
}
```

- To also receive `changes_requested`, write
  `"reviewState": ["approved", "changes_requested"]`.
- `action: ["dismissed"]` is enough for dismissal; the renderer treats
  `action === "dismissed"` or `review.state === "dismissed"` as a revoked
  approval (add `"filters": { "reviewState": "dismissed" }` if you want it
  stricter).
- A `dismissed` event sets `needsAction` and lands in that PR's own topic (see
  section 5).

What a review message contains (`src/render.ts`):

- Title: `Review <state> on PR #<n>: <title>`; on dismissal:
  `Review dismissed on PR #<n> — re-verify before acting: <title>`.
- Lines: `Repository`, `Reviewer`, `State` (`approved` / `changes_requested` /
  `commented` / `dismissed`), `Commit` (first 8 chars of `review.commit_id`,
  when present), and `Next` or `Action` (telling the reader to verify the
  current head, independence and CI on GitHub).
- When `review.commit_id` differs from `pull_request.head.sha`, an extra line:
  `Version mismatch: reviewed <8 chars>, PR head is <8 chars> — re-check before acting`.
- Messages **never say a PR is ready to merge**; review and comment bodies are
  **never parsed** for @ mentions or conclusions.

### 3.5 Release

```json
{
  "name": "Release published → Feishu",
  "match": {
    "repo": ["example-org/*"],
    "event": ["release"],
    "action": ["published"]
  },
  "mention": ["author"],
  "channels": [{ "type": "feishu", "target": "oc_00000000000000000000000000000000" }]
}
```

### 3.6 Push to main

```json
{
  "name": "Push to main → Telegram",
  "match": {
    "repo": ["example-org/example-repo"],
    "event": ["push"],
    "filters": { "branch": "main" }
  },
  "mention": ["actor"],
  "channels": [{ "type": "telegram", "target": "-1000000000000" }]
}
```

`push` has no `action`, so don't write one. The message carries the branch, the
commit count, the pusher and the first line of the last commit message.

## 4. @ Mentions

### 4.1 `mention` specs in a rule

`routes[].mention` is a string or an array of strings; each spec expands into
GitHub logins:

| Spec | Source (all collected, in order) |
| --- | --- |
| `actor` | `payload.sender.login`, then `payload.actor.login` |
| `author` | `login` of `pull_request.user`, `issue.user`, `release.author`, `comment.user`, `review.user`, `discussion.user` |
| `assignee` | `login` of `pull_request.assignee` and `pull_request.assignees[]`, `issue.assignee` and `issue.assignees[]` |
| `reviewer` | `requested_reviewer.login`, `pull_request.requested_reviewers[].login`, `pull_request.review.user.login`, `review.user.login` |
| any other string | treated as a fixed GitHub login (e.g. `"octocat"`) |

Spec keywords are case-insensitive (`"Actor"` equals `"actor"`); fixed logins
are used literally (trimmed). Expansion results are deduped in order of
appearance.

Any resolved login equal to `payload.sender.login` (case-insensitive) is
dropped so the event trigger is not mentioned; if everything is dropped this
way, `mentions.default` is NOT used.

### 4.2 `mentions.logins` mapping

```json
"mentions": {
  "logins": {
    "octocat": {
      "feishu": "ou_00000000000000000000000000000000",
      "telegram": "octocat_demo"
    },
    "reviewer-demo": {
      "feishu": [{ "id": "ou_00000000000000000000000000000001", "name": "Reviewer Demo" }],
      "telegram": "-1001"
    }
  }
}
```

- Login lookup is **case-insensitive** (`Bob` finds `bob`).
- Each channel value may be a single string id, a single `{ "id": "…", "name": "…" }`
  object, or an array of those.
- A string id gets the login as its display name; an object without `name`
  also falls back to the login.
- Channel meaning:
  - `feishu`: `id` is an open_id (`ou_…`), rendered as a real `at` element in
    `post`: `{"tag":"at","user_id":"…","user_name":"…"}`.
  - `telegram`: a numeric id (optionally negative, group/user numeric id)
    renders as `<a href="tg://user?id=…">name</a>`; any other string renders as
    `@id` (a leading `@` is stripped).
  - `webhook`: `{id, name}` goes into the JSON `mentions` array as-is.

### 4.3 `mentions.default` fallback

```json
"mentions": {
  "default": {
    "feishu": [{ "id": "ou_00000000000000000000000000000002", "name": "On call" }],
    "telegram": ["oncall_demo"]
  }
}
```

Fallback rules:

- A rule with no `mention` (or an empty array) → **nobody is mentioned**, no
  fallback.
- Any resolved login equal to `payload.sender.login` (case-insensitive) is
  dropped (do not mention the trigger); if everything is dropped this way,
  `mentions.default` is NOT used (intentionally mention nobody — distinct from
  a spec that expands to no logins at all).
- A rule with `mention`: if any of the following happens, that channel's
  `mentions.default` entries are appended to the result (anything already
  resolved is kept):
  - a login has no mapping for that channel in `mentions.logins`;
  - a spec resolves to nobody (e.g. an issue with no assignee, a PR with no
    requested reviewer).
- The final list is deduped by `id`, keeping order.
- If the channel has neither a mapping nor a `default` → that channel ends up
  with no mentions (no error).

## 5. Feishu topic anchoring

Feishu messages are anchored per **chat (chat_id) × repository (repo) × issue/PR
number (`topicNumber`)**: every notification about one issue or pull request
(`opened` / `assigned` / comments / reviews / CI results / `ready_for_review` /
`merged` / `closed`) lands in that item's single topic — the first message
becomes the root, the rest are `reply_in_thread` replies to it. Events without a
number (`release`, `push`, a `workflow_run` with no linked PR) keep the older
**chat × repo × event kind (`threadKind`)** rule.

### 5.1 Where the number comes from (`eventTopicNumber` in `src/render.ts`)

`buildMessage()` puts it on `NotifyMessage.topicNumber` (a positive integer, or
`undefined` when unavailable):

| Event | Number source |
| --- | --- |
| `pull_request` | `pull_request.number` (falls back to the top-level `number`) |
| `issues` / `issue_comment` | `issue.number` (for a PR comment this is the PR number) |
| `pull_request_review` | `pull_request.number` |
| `workflow_run` | `workflow_run.pull_requests[0].number` (may be absent) |
| `release` / `push` / anything else | none |

### 5.2 `threadKey` rule (`src/channels/feishu.ts`)

- With a number → `<repo>#<number>`. Issues and pull requests share one numbering
  space per repo, so numbers never collide.
- Without a number → `<repo>#<threadKind>` (see the table below).

### 5.3 `threadKind` rules (`eventThreading` in `src/render.ts`)

| Event | `threadKind` | Notes |
| --- | --- | --- |
| `pull_request` | `pull_request:<verb>` | `verb`: for `closed`, split by `pull_request.merged` into `merged` / `closed`; otherwise `action`; `updated` when no action |
| `issues` | `issues:<action>` | `issues:updated` when no action |
| `workflow_run` | `workflow_run:<conclusion or status or updated>` | `workflow_run.conclusion` first, else `workflow_run.status` |
| `release` | `release:<action>` | `release:updated` when no action |
| `issue_comment` | `issue_comment:<action>` | |
| `pull_request_review` | `pull_request_review:<action>` | `pull_request_review:updated` when no action |
| anything else | `<event>:<action or updated>` | e.g. `push:updated`, `watch:started` |

Messages with an empty `repo`, or with neither a number nor a `threadKind`, are
**never anchored** (always a new message).

### 5.4 Anchoring flow

- No anchor for `(chat_id, repo, key)` yet → post a normal new message
  (`POST /im/v1/messages?receive_id_type=chat_id`) and store the returned
  `data.message_id` in `thread_anchors` (`channel = "feishu"`,
  `target = chat_id`, `thread_key` per 5.2: `<repo>#<number>` with a number,
  `<repo>#<threadKind>` without).
- Anchor exists → post a reply:
  `POST /open-apis/im/v1/messages/{root_message_id}/reply` with body
  `{ "msg_type": "post", "content": …, "reply_in_thread": true }`. In a **topic
  chat** the reply lands in the root's topic; in a **normal group** it appears
  as a threaded reply under the root.
- Immediate sends (`waitUntil`) and `scheduled()` retries use the same logic; no
  extra configuration or migration needed.

### 5.5 `needsAction` and new topics

`needsAction: true` still means "a human must act", but a message **with a
number no longer forces a new topic**:

- With a number (`pull_request` `ready_for_review`, `pull_request_review`
  `dismissed`, a failed/timed-out `workflow_run` carrying
  `pull_requests[0].number`) → anchors are read/written normally and the message
  lands in that item's own topic.
- Without a number and `needsAction` (e.g. a CI failure on `main` with no linked
  PR) → **always post a new root message without reading, writing or deleting
  `thread_anchors` at all**:

  - `pull_request` `ready_for_review` (payload without a number)
  - `pull_request_review` `dismissed` (approval revoked, payload without a number)
  - `workflow_run` whose `workflow_run.conclusion` is `failure` or `timed_out`
    and that has no `pull_requests[0].number` (GitHub only carries a conclusion
    once the run completes)

(`workflow_run` with other conclusions such as `success`, and failures carrying
a number, are anchored normally.)

### 5.6 Fallback when an anchor is stale

- If the reply fails (root message recalled/deleted, …) → delete the anchor →
  post one new root message → store the new `message_id` as the anchor (a single
  fallback). If that new root send also fails, the error propagates so the
  outbox retries.
- Anchor bookkeeping failures after a successful send are logged and swallowed
  (never fail the delivery, so the outbox never retries and duplicates a
  message).
- An anchor lookup failure (D1 error) is treated as "no anchor" and a new root
  message is posted.

## 6. HTTP API

| Method | Path | Response |
| --- | --- | --- |
| `POST` | `/gh` | `200 {"status":"accepted","delivery_id":"…"}`; `200 {"status":"duplicate","delivery_id":"…"}`; `200 {"status":"pong"}` (`ping`); `401 {"error":"invalid_signature"}`; `400 {"error":"missing_event"}` / `{"error":"missing_delivery"}` / `{"error":"invalid_json"}`; `500 {"error":"webhook_secret_not_configured"}` / `{"error":"storage_unavailable"}` |
| `GET` | `/health` | `200 {"ok":true,"service":"notify-router"}` |
| `GET` | `/api/config` | `200 {"config":{…},"source":"d1"\|"secret","updated_at":"<iso>"\|null}` (needs `ADMIN_TOKEN`) |
| `PUT` | `/api/config` | body `{"config":{…},"note":"optional"}`; `200 {"ok":true,"updated_at":"…","routes":<count>}`; invalid → `400 {"error":"invalid_config","message":"…"}`; bad body → `400 {"error":"invalid_body"}` |
| `GET` | `/api/revisions?limit=20` | `200 {"revisions":[{"id","created_at","note","routes"}]}`, newest first; `limit` defaults to 20, max 100, invalid → `400 {"error":"invalid_limit"}` |
| `GET` | `/api/revisions/{id}` | `200 {"id","created_at","note","config":{…}}`; missing → `404 {"error":"not_found"}` |
| `PUT` | `/api/github/token` | body `{"token":"…"}`; validates with GitHub `/user` + `/user/repos?per_page=1` + `/user/orgs`: `200 {"ok":true,"login":"…","scopes":[…],"orgs":[…],"last4":"…"}` and stores the token in D1 `settings` (`github_token`); `400 {"error":"invalid_github_token","message":"…"}` (nothing stored); bad body → `400 {"error":"invalid_body"}` |
| `GET` | `/api/github/status` | `200 {"configured":true\|false,"valid":true\|false,"login?","scopes?","last4?","message?","webhook_secret_configured?":true,"webhook_secret_last4?":"…"}`; when configured, re-checks GitHub `GET /user` in real time; when D1 holds `github_webhook_secret` the response also carries `webhook_secret_configured:true` and its last 4 chars (omitted when no D1 secret is stored; the env fallback is never exposed) |
| `PUT` | `/api/github/webhook-secret` | body `{"secret":"…"}`; trimmed length must be ≥16, on success stores it in D1 `settings` (`github_webhook_secret`) and returns `200 {"ok":true,"secret_last4":"…"}`; too short / missing → `400 {"error":"invalid_webhook_secret","message":"…"}` (nothing stored); bad body → `400 {"error":"invalid_body"}` |
| `GET` | `/api/github/repos` | uses the stored token on `/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member` (max 3 pages), dedupes and sorts by `full_name` → `200 {"repos":[{"full_name","private","archived","description"}]}`; no token → `400 {"error":"github_token_not_configured"}` |
| `GET` | `/api/feishu/chats` | credential source: **D1 settings (`feishu_app_id` / `feishu_app_secret`) first, then env (`FEISHU_APP_ID` / `FEISHU_APP_SECRET`)**; exchanges them for a tenant token and calls `/open-apis/im/v1/chats?page_size=100` → `200 {"chats":[{"chat_id","name"}]}`; failure or missing credentials → `200 {"chats":[],"error":"…"}` (the page falls back to typing a target) |
| `PUT` | `/api/feishu/credentials` | body `{"app_id":"cli_…","app_secret":"…"}`; validates live with the submitted credentials (tenant token bypassing the old cache, then `GET /open-apis/im/v1/chats?page_size=1`), on success stores them in D1 `settings` (`feishu_app_id` / `feishu_app_secret`) → `200 {"ok":true,"app_id":"cli_…","secret_last4":"…"}`; missing/blank fields or failed validation → `400 {"error":"invalid_feishu_credentials","message":"…"}` (nothing stored); bad body → `400 {"error":"invalid_body"}` |
| `GET` | `/api/feishu/status` | unconfigured `200 {"configured":false,"valid":false}`; when configured (D1 or env fallback) re-checks the tenant token live: valid `{"configured":true,"valid":true,"app_id":"cli_…","secret_last4":"…"}`, invalid `{"configured":true,"valid":false,"app_id":"cli_…","secret_last4":"…","message":"…"}` |
| `GET` | `/` | Admin page (Workers static assets, see 6.2) |
| anything else | any | `404 {"error":"not_found"}` (`/gh`, `/health` and `/api/*` are handled by the Worker; everything else goes to `ASSETS`; without an `ASSETS` binding it is 404) |

`POST /gh` request headers:

| Header | Required | Notes |
| --- | --- | --- |
| `X-Hub-Signature-256` | yes | `sha256=<64 hex>`, HMAC-SHA256(webhook secret, raw body bytes); the secret comes from D1 settings `github_webhook_secret`, falling back to env `GITHUB_WEBHOOK_SECRET` |
| `X-GitHub-Event` | yes | Event name; `ping` answers pong |
| `X-GitHub-Delivery` | yes (except `ping`) | Dedupe key |

All JSON responses are `Content-Type: application/json; charset=utf-8` (`/` is
HTML).

### 6.1 Admin API (`/api/*`)

Auth: request header `Authorization: Bearer <ADMIN_TOKEN>`, constant-time
compare (`timingSafeEqual` in `src/signature.ts`).

- `ADMIN_TOKEN` unset → every `/api/*` returns `503 {"error":"admin_token_not_configured"}`.
- Missing header / not `Bearer …` / wrong token → `401 {"error":"unauthorized"}`.
- Unknown `/api/*` path or method → `404 {"error":"not_found"}`.
- The new GitHub / Feishu endpoints use the same `ADMIN_TOKEN` auth; **no response or log ever contains the plaintext GitHub token** (only `last4`; a token echoed by an upstream error message is replaced with `***`).

`PUT /api/config`:

- Validated with `parseConfigObject` (same validator as D1 reads and
  `ROUTES_JSON`); failure → `400 {"error":"invalid_config","message":"<original
  error with field path>"}` and **nothing is written**.
- Success → one `config_revisions` row plus an upsert of `config` (`id = 1`)
  using the same `new Date().toISOString()` timestamp, returns
  `200 {"ok":true,"updated_at":"…","routes":<count>}`.
- Takes effect for the next delivery immediately (the next `processDelivery`
  reads the D1 row).
- Body not valid JSON / not an object / missing `config` / non-string `note` →
  `400 {"error":"invalid_body"}`.

`GET /api/config`'s `source` says where the effective config comes from: `d1`
means the `config` table (`updated_at` is that row's timestamp), `secret` means
D1 has no config yet and `ROUTES_JSON` is used (`updated_at` is `null`).

`PUT /api/github/token`:

- Body `{"token":"…"}`. Validates by calling GitHub `GET /user` (reads `login`
  and the `x-oauth-scopes` header), `GET /user/repos?per_page=1` and
  `GET /user/orgs`. Success → stores the token in D1 `settings` (`key = github_token`)
  and returns `200 {"ok":true,"login":"…","scopes":[…],"orgs":[…],"last4":"…"}`.
- GitHub 401/403 → `400 {"error":"invalid_github_token","message":"<GitHub message>"}`
  and **nothing is stored**; other GitHub failures → `502 {"error":"github_unavailable","message":"…"}`.
- Bad JSON / non-object body / missing or non-string `token` → `400 {"error":"invalid_body"}`;
  blank token → `400 {"error":"invalid_github_token","message":"token is required"}`.

`GET /api/github/status`: no stored token → `{"configured":false,"valid":false}`;
otherwise re-checks GitHub `GET /user` live: valid →
`{"configured":true,"valid":true,"login":"…","scopes":[…],"last4":"…"}`, revoked/expired
→ `{"configured":true,"valid":false,"last4":"…","message":"…"}` (still HTTP 200).

`GET /api/github/repos`: uses the stored token on
`/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member`
(up to 3 pages), dedupes and sorts by `full_name`, returns
`{"repos":[{"full_name","private","archived","description"}]}`; no token →
`400 {"error":"github_token_not_configured"}`.

`GET /api/feishu/chats`: credential source **D1 settings (`feishu_app_id` /
`feishu_app_secret`) first, then env (`FEISHU_APP_ID` / `FEISHU_APP_SECRET`)**;
exchanges them for a tenant token and calls `/open-apis/im/v1/chats?page_size=100`,
returning `200 {"chats":[{"chat_id","name"}]}`; missing credentials or a Feishu
failure → `200 {"chats":[],"error":"…"}` (the page falls back to typing a
target; no 500).

`PUT /api/feishu/credentials`: body `{"app_id":"cli_…","app_secret":"…"}`.

- Missing / blank / non-string fields → `400 {"error":"invalid_feishu_credentials","message":"…"}`, nothing stored.
- Validates live with the submitted credentials (exchanges a tenant token while bypassing and clearing the cached token for that app id, then calls `GET /open-apis/im/v1/chats?page_size=1`); any failure → `400 {"error":"invalid_feishu_credentials","message":"<Feishu message>"}` (an echoed secret is replaced with `***`), nothing stored.
- Success → writes `feishu_app_id` and `feishu_app_secret` to D1 `settings` in one batch and returns `200 {"ok":true,"app_id":"cli_…","secret_last4":"…"}`; responses and logs never contain the plaintext secret.

`GET /api/feishu/status`: same credential source as `chats` (D1 → env).
Unconfigured → `{"configured":false,"valid":false}`; otherwise re-checks the
tenant token live: valid → `{"configured":true,"valid":true,"app_id":"cli_…","secret_last4":"…"}`,
invalid → `{"configured":true,"valid":false,"app_id":"cli_…","secret_last4":"…","message":"…"}`
(still 200; an invalid check also clears the cached token for that app id).

`PUT /api/github/webhook-secret`: body `{"secret":"…"}`.

- Trimmed length < 16 (including a missing field) → `400 {"error":"invalid_webhook_secret","message":"…"}`, nothing stored.
- Success → stores `github_webhook_secret` in D1 `settings`, returns `200 {"ok":true,"secret_last4":"…"}`.
- Body not valid JSON / not an object / `secret` not a string → `400 {"error":"invalid_body"}`.

`POST /gh` signature secret source order: **D1 settings `github_webhook_secret` → env `GITHUB_WEBHOOK_SECRET`**; neither set → still `500 {"error":"webhook_secret_not_configured"}`.

### 6.2 Admin page (`/`)

`/` is served from `web/index.html` (single file, inline CSS/JS, no external
CDN or external resources, works offline, Chinese UI):

1. Enter the admin token (kept in `sessionStorage` only; retype after reopening)
   and click "加载配置" → `GET /api/config`, showing the source and updated time;
   `GET /api/github/status`, `GET /api/feishu/status` and `GET /api/feishu/chats`
   are fetched automatically too.
2. "GitHub 接入" card: enter a GitHub token and click "保存并验证" →
   `PUT /api/github/token`; when configured, `GET /api/github/status` shows
   "已连接 `<login>` · 权限 `<scopes>` · 可见 N 个仓库", invalid tokens turn red.
   Its "Webhook" sub-block shows a read-only Payload URL
   (`location.origin + "/gh"`, with a copy button), a Webhook Secret password
   field with a "生成" button (`crypto.getRandomValues`, 32 bytes hex) and a
   "保存" button (`PUT /api/github/webhook-secret`); when configured the status
   line shows "Webhook Secret 已配置 · 尾号 xxxx" and reminds you to use the same
   value in GitHub repository Settings → Webhooks.
3. "飞书接入" card: App ID field, App Secret password field and "保存并验证" →
   `PUT /api/feishu/credentials`; the status line shows
   "已连接 `<app_id>` · secret 尾号 xxxx" / unconfigured / red when invalid;
   after a successful save `GET /api/feishu/chats` is re-fetched to refresh the
   chat dropdown.
4. Repository list from `GET /api/github/repos` (with search); tick repositories
   to subscribe → one card per repository is created.
5. Repository card (one per repo, expandable): **notification types** (PR / Issue /
   CI failure / Release checkboxes), **channels** (multiple: new rows only offer
   feishu, a dropdown from `GET /api/feishu/chats`, or type a chat_id if the list
   is unavailable; existing telegram / webhook channels in saved configs are
   shown and kept as-is and never dropped or rewritten), **@ mentions** (toggle +
   `author` / `assignee` / `reviewer` / fixed GitHub logins; fixed logins must
   already exist in `config.mentions.logins`, otherwise saving warns), "应用到全部"
   (copies this card's types / channels / mentions to all other cards in page
   state only), and "取消订阅（移出卡片）" (remove card).
6. "保存卡片配置" turns card state into `routes` and calls `PUT /api/config`
   (still server-validated, revisioned, `updated_at`).
7. Collapsible "高级模式" keeps the whole-config JSON editor
   (`mentions.logins` / `mentions.default` are still edited here) with
   "按 JSON 保存"; clicking a revision loads `GET /api/revisions/{id}` back
   into cards and the advanced JSON (fill only, never auto-saves).

Backward compatibility: loading the existing config and saving without edits is
semantically equivalent. Recognisable rules fold into cards; rules cards cannot
express (e.g. `hive-erp` `ready_for_review` → a specific login) are kept
verbatim as per-card advanced rules, and card-generated PR action sets exclude
actions already covered by those preserved rules so the same event is not sent
twice.

`wrangler.toml`'s `[assets]` binds `./web` as `ASSETS` and deliberately does
**not** set `not_found_handling` (SPA fallback would turn `/gh` 404s into
index.html). `/gh`, `/health` and `/api/*` are handled by the Worker first;
only other paths reach `ASSETS.fetch`.

## 7. Channels and the generic webhook payload

| Channel | `target` | Format | Mentions | Credentials |
| --- | --- | --- | --- | --- |
| `feishu` | Feishu `chat_id` (`oc_…`) | `post` rich text; `content` carries both `zh_cn` and `en_us` (same body) | Real `at` elements `{"tag":"at","user_id":"ou_…","user_name":"…"}` | D1 settings `feishu_app_id` / `feishu_app_secret`, falling back to `FEISHU_APP_ID`, `FEISHU_APP_SECRET` |
| `telegram` | Telegram chat id (groups `-100…`) | `sendMessage`, `parse_mode: "HTML"`, `disable_web_page_preview: true`, truncated at 4000 chars | text id → `@username`, numeric id → `<a href="tg://user?id=…">` | `TELEGRAM_BOT_TOKEN` |
| `webhook` | Any `https://` URL | `POST` JSON (see below) | `mentions: [{id, name}]` in the JSON body | none; optional `WEBHOOK_HMAC_SECRET` |

Feishu specifics:

- `tenant_access_token` is fetched from
  `https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal`,
  cached per `app_id` + app-secret digest in module scope (so rotating the
  secret for the same app id never reuses an old token) and refreshed 60
  seconds before expiry. Sends resolve credentials from D1 settings first, then env.
- The message body is a `post`: title row, one row per line, a URL link row
  (`a` element), and a mentions row last; the `title` field is also set to the
  message title.
- A failed send (non-2xx or `code !== 0`) throws so the outbox retries.

Telegram specifics: bold title, HTML-escaped lines (`& < > "`), URL on its own
line; a failed send (non-2xx or `ok !== true`) throws so the outbox retries.

### 7.1 Generic webhook payload

```json
{
  "delivery_id": "…",
  "event": "pull_request",
  "action": "opened",
  "repo": "example-org/example-repo",
  "title": "PR #42 opened: Add retry backoff",
  "text": "PR #42 opened: Add retry backoff\nEvent: pull_request.opened\nRepository: example-org/example-repo\n…",
  "url": "https://github.com/example-org/example-repo/pull/42",
  "mentions": [{ "id": "…", "name": "…" }]
}
```

- `text` is `title` + all `lines` joined with `\n`.
- When there is no action the `action` field is omitted (JSON drops
  `undefined`); same for `url`.
- Request headers:
  - `Content-Type: application/json; charset=utf-8`
  - `User-Agent: notify-router/1.0`
  - `X-Notify-Router-Event`: `<event>.<action>` when there is an action, else
    `<event>`
  - `X-Notify-Router-Delivery`: delivery id
  - `X-Notify-Router-Signature`: only when `WEBHOOK_HMAC_SECRET` is set, value
    `sha256=<hex HMAC-SHA256(secret, raw body)>`
- A non-2xx downstream response throws (the error carries the status code and
  the first 200 chars of the response body) so the outbox retries.

## 8. D1 tables

`migrations/0001_init.sql`:

- `deliveries`: `delivery_id` (PK), `event`, `action`, `repo`, `payload` (raw
  payload JSON string), `received_at`. Dedupe + audit.
- `outbox`: `id` (autoincrement PK), `delivery_id`, `channel`, `target`,
  `payload` (rendered `NotifyMessage` JSON including resolved mentions),
  `status`, `attempts`, `last_error`, `next_attempt_at`, `created_at`. Indexes
  `idx_outbox_due (status, next_attempt_at)` and
  `idx_outbox_delivery (delivery_id)`.

`migrations/0002_thread_anchors.sql`:

- `thread_anchors`: primary key `(channel, target, thread_key)`,
  `root_message_id`, `created_at`, `updated_at`. Currently used by the Feishu
  channel (`channel = "feishu"`, `target = chat_id`,
  `thread_key = <repo>#<threadKind>`).

`migrations/0003_config.sql`:

- `config`: single-row table (`id INTEGER PRIMARY KEY CHECK (id = 1)`), `json`
  (normalised `RouterConfig` JSON string, same shape as `routes.example.json`),
  `updated_at` (ISO timestamp). The effective config.
- `config_revisions`: `id` (autoincrement PK), `json`, `note` (nullable),
  `created_at`. One row appended per save; newest first (`ORDER BY id DESC`).

`migrations/0004_settings.sql`:

- `settings`: key-value table with `key` (TEXT primary key), `value` and
  `updated_at` (ISO timestamp). Currently holds `github_token` (GitHub access
  token), `github_webhook_secret` (`/gh` signature secret, env fallback) and
  `feishu_app_id` / `feishu_app_secret` (Feishu app credentials, env fallback);
  responses only expose `last4` / `secret_last4`, never the plaintext.

Read order (`loadConfig`): D1 `config` has a row → use it (`source = "d1"`);
no row → fall back to `env.ROUTES_JSON` (`source = "secret"`); neither →
throw (`invalid ROUTES_JSON: ROUTES_JSON is empty`).

Outbox state machine:

```
pending ──send ok──▶ sent
   │
   └─send fails─▶ failed ──retry ok──▶ sent
                    │
                    └─attempts >= OUTBOX_MAX_ATTEMPTS──▶ dead
```

- `attempts` counts every attempt (including the successful one); a successful
  first send is `attempts = 1`.
- Backoff after failure: `60s × 2^(attempts-1)`, capped at 1 hour (60s, 120s,
  240s, …).
- `scheduled()` runs every 5 minutes (`crons = ["*/5 * * * *"]`), picks up to
  100 due rows (`status IN ('pending','failed') AND next_attempt_at <= now`)
  and retries them; `pending` rows left behind by an interrupted `waitUntil()`
  are picked up too.
- `dead` rows are kept for inspection and never retried.
- A non-positive or unset `OUTBOX_MAX_ATTEMPTS` falls back to 5.

## 9. Inspecting D1 when troubleshooting

Command templates (`--remote` targets the production DB; use `--local` for
local development):

```bash
# last 10 deliveries
npx wrangler d1 execute notify-router --remote \
  --command "SELECT delivery_id, event, action, repo, received_at FROM deliveries ORDER BY received_at DESC LIMIT 10"

# outbox rows for one delivery
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, channel, target, status, attempts, last_error, next_attempt_at FROM outbox WHERE delivery_id = 'd-example' ORDER BY id"

# rows that are not sent (failed / pending / dead)
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, status, attempts, last_error, next_attempt_at FROM outbox WHERE status != 'sent' ORDER BY id DESC LIMIT 20"

# dead rows
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, attempts, last_error, created_at FROM outbox WHERE status = 'dead' ORDER BY id DESC LIMIT 20"

# anchors for one chat
npx wrangler d1 execute notify-router --remote \
  --command "SELECT channel, target, thread_key, root_message_id, updated_at FROM thread_anchors WHERE target = 'oc_00000000000000000000000000000000'"
```

Common actions:

- **Retry a `dead` row**: fix the cause (credentials / downstream / chat id),
  then reset the row to a retryable state; the next cron run retries it:

  ```bash
  npx wrangler d1 execute notify-router --remote \
    --command "UPDATE outbox SET status = 'failed', attempts = 0, last_error = NULL, next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 123"
  ```

- **Retry without waiting for the backoff**: set `next_attempt_at` to a past
  time (`strftime('%Y-%m-%dT%H:%M:%fZ','now')`); the next cron tick picks it up.
  `next_attempt_at` uses UTC ISO strings (`YYYY-MM-DDTHH:MM:SS.sssZ`), the same
  format as `toISOString()` in the code.
- **Cleanup**: `dead` rows or old `deliveries` can be deleted directly
  (`DELETE FROM outbox WHERE status = 'dead' AND id = 123`) without affecting
  other rows; deleting a `deliveries` row makes a redelivery with the same
  `X-GitHub-Delivery` count as a new delivery.
- **Re-send a delivery**: a GitHub Redeliver (same `X-GitHub-Delivery`) is
  ignored by dedupe; to replay locally, delete that `deliveries` row and
  Redeliver from GitHub, or replay the request with a new `X-GitHub-Delivery`.

## 10. Adding a new channel

A new channel is **one file + one registration line** (plus the type
declaration):

1. Create `src/channels/<name>.ts` exporting a factory `(env: Env) => Channel`:

   ```ts
   import type { Channel, Env, NotifyMessage } from "../types";

   export function myChannel(env: Env): Channel {
     return {
       type: "my" as Channel["type"],
       async send(target: string, message: NotifyMessage): Promise<void> {
         // call downstream with env.<YOUR_CREDENTIAL>; throw on non-2xx / API error (the outbox retries)
       },
     };
   }
   ```

   `send(target, message)` receives a `NotifyMessage` with `deliveryId`,
   `event`, `action`, `repo`, `title`, `lines`, `url`, `mentions` (already
   resolved for this channel as `{id, name}[]`), `threadKind` and `needsAction`.
2. Register one line in `FACTORIES` in `src/channels/index.ts`:
   `my: myChannel,` (and add the matching line in `createChannels` for
   consistency).
3. In `src/types.ts` add `"my"` to `ChannelType` and `CHANNEL_TYPES` (that list
   validates `channels[].type` in `ROUTES_JSON`), and add the credential field
   to the `Env` interface.
4. Configure the credential at deploy time with `npx wrangler secret put <NAME>`
   (see [deploy.en.md](deploy.en.md)).

No changes to routing, rendering, the outbox or migrations are needed — they
are all channel-agnostic.
