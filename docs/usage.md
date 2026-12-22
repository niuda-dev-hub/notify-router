简体中文 | [English](usage.en.md)

# 使用指南

本文讲怎么配规则、怎么用 @ 人、飞书话题锚定怎么工作、HTTP API 和 D1 表结构，以及怎么查 outbox 排障。从零部署见 [deploy.md](deploy.md)；总览见 [README.md](../README.md)。

文中所有 ID、域名都是假的（`oc_000…`、`ou_000…`、`https://example.com/…`）。

## 1. 概念与生命周期

一次 GitHub 投递在 Worker 里走这条链：

```
GitHub POST /gh
  │
  ├─ 验签：X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(webhook secret, 原始 body 字节)
  │    webhook secret 来源：D1 settings `github_webhook_secret` → env `GITHUB_WEBHOOK_SECRET`
  │    失败 → 401 {"error":"invalid_signature"}，什么都不写
  │
  ├─ ping → 200 {"status":"pong"}（不碰数据库，不需要 ROUTES_JSON）
  │
  ├─ 去重：X-GitHub-Delivery INSERT OR IGNORE 进 deliveries
  │    已存在 → 200 {"status":"duplicate"}，不做别的
  │
  ├─ 立刻回 200 {"status":"accepted","delivery_id":"…"}
  │
  └─ ctx.waitUntil() 里（响应已返回）：
       读取配置（D1 config 表优先，没有行时回落 ROUTES_JSON）
       → 按规则匹配（repo / event / action / filters）
       → 每条命中的规则 × 每个渠道：解析 @ 人 → 渲染消息
       → 写 outbox（status=pending, attempts=0）→ 立刻尝试发送一次
           成功 → outbox: sent, attempts=1
           失败 → outbox: failed, attempts=1, next_attempt_at = now + 退避

cron scheduled()（*/5 * * * *）
  → 取最多 100 条到期行（status IN (pending, failed) AND next_attempt_at <= now）
  → 逐条重试
       成功 → sent
       失败且 attempts < OUTBOX_MAX_ATTEMPTS → failed + 退避
       失败且 attempts >= OUTBOX_MAX_ATTEMPTS → dead（保留供排查，不再重试）
```

几个要点：

- **验签用的是原始 body 字节**，不是解析后的 JSON 再序列化。
- **去重键是 `X-GitHub-Delivery`**。GitHub 重发（Redeliver）时该头与原投递相同，所以重发不会造成重复通知。
- **规则匹配失败（没命中）** 不算错误：`deliveries` 有记录，`outbox` 为空，日志无异常。
- **配置非法**（D1 里那行或回落的 `ROUTES_JSON` 不合法）时 `processDelivery` 抛错，Worker 在 `waitUntil` 里捕获并打日志 `notify-router: delivery processing failed` + `invalid config: <字段路径>`（来自 `ROUTES_JSON` 时前缀仍是 `invalid ROUTES_JSON:`）；投递已经存进 `deliveries` 供排查，不会静默丢。
- **消息在写 outbox 时就渲染定型**（含解析好的 @ 人），所以重试发出去的内容和首发完全一致。
- **`pending` 残留**（`waitUntil` 被中断）也会被 cron 捡起来重试。

## 2. 配置 schema（D1 `config` 表 / `ROUTES_JSON` 回落）

规则存在 D1 的 `config` 表（单行，`id = 1`，见第 8 节）；只有 D1 里还没有配置行时才回落读 `ROUTES_JSON` secret。存进 D1 后不再受单条 secret 5.1 kB 上限约束（见 [deploy.md](deploy.md#33-routes_json-的-51-kb-上限已不再受限--配置存-d1)）。`routes.example.json` 是假 ID 模板，运行时不会加载。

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

### 2.1 顶层字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `routes` | array | 是 | 必须存在。空数组 `[]` 合法但匹配不到任何事件。按顺序求值，**每条命中的规则都会触发**（不是首个命中就停）。 |
| `routes[].name` | string | 否 | 标识用的标签，解析时保留；目前不参与匹配、不影响发送、不写入日志。 |
| `routes[].match` | object | 是 | 匹配条件，见 2.2。 |
| `routes[].mention` | string \| string[] | 否 | @ 人规格，见第 4 节。省略则不 @ 任何人。 |
| `routes[].channels` | array | 是 | 非空。每项 `{ "type": "feishu" \| "telegram" \| "webhook", "target": "<非空字符串>" }`。 |
| `mentions` | object | 否 | `logins` 与 `default` 映射，见第 4 节。 |

### 2.2 `match`

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `repo` | string \| string[] | 是 | 非空。`owner/name`（精确）、`owner/*`（前缀）、`*`（任意）。取自 `payload.repository.full_name`。 |
| `event` | string \| string[] | 是 | 非空。`X-GitHub-Event` 的事件名：`pull_request`、`issues`、`workflow_run`、`push`、`release`、`issue_comment`、`pull_request_review` 等。精确匹配（区分大小写）。 |
| `action` | string \| string[] | 否 | 匹配 `payload.action`；省略表示任意 action。 |
| `filters` | object | 否 | 额外过滤，只接受 5 个键，见 2.3。 |

### 2.3 `filters`（五个键）

| 键 | 类型 | 取值来源 | 适用事件 | 动作限制 | 大小写 / 归一化 |
| --- | --- | --- | --- | --- | --- |
| `conclusion` | string \| string[] | `workflow_run.conclusion`，否则 `check_run.conclusion` | 任意（通常 `workflow_run`） | 无 | 精确匹配（区分大小写）。缺 conclusion 的载荷**永不命中** |
| `branch` | string \| string[] | 见下 | 任意 | 无 | 精确匹配，支持 `*` 和 `prefix/*`。取不到分支**永不命中** |
| `draft` | boolean | `pull_request.draft` | 任意（通常 `pull_request`） | 无 | 严格布尔相等；`draft` 缺失（`undefined`）**永不命中** |
| `reviewState` | string \| string[] | `payload.review.state` | 规则的 `event` 必须包含 `pull_request_review` | 无 | 忽略大小写、两侧去空白；缺失 / 空白 / 非字符串**永不命中**；不做枚举白名单（`approved`、`changes_requested`、`commented`、`dismissed` 等任意值都按字面比） |
| `changedLabel` | string \| string[] | `payload.label.name`（**只看本次变更的标签**，不扫描 `issue.labels` / `pull_request.labels`） | 规则的 `event` 必须包含 `issues` 或 `pull_request` | 规则写了 `action` 时，其中必须至少包含 `labeled` 或 `unlabeled` | 忽略大小写、两侧去空白；`label.name` 缺失 / 空白 / 非字符串**永不命中** |

`branch` 的取值规则（`eventBranch`）：

1. 有 `pull_request.base.ref` → 用它（PR 事件比的是**目标分支**，不是源分支）；
2. 否则有 `ref` → 去掉 `refs/heads/` 前缀（`push` 事件）；
3. 否则有 `workflow_run.head_branch` → 用它；
4. 都没有 → `undefined`，带 `branch` 过滤的规则不命中。

列表过滤通用规则：

- 列表可以写成单个非空字符串或非空字符串数组；**数组内是 OR，不同过滤器之间是 AND**。
- 空数组、空字符串、全空白字符串、非字符串元素在解析期直接报错（带字段路径），避免「写错的过滤器悄悄变成无条件匹配」。
- 运行期如果列表为空（只可能来自绕过解析器的直接调用），一律视为不命中，绝不当通配符。

`changedLabel` 的两个额外运行期规则（与解析期校验对应）：

- 只有 `action` 是 `labeled` 或 `unlabeled` 才会匹配；`opened`、`closed` 等即使载荷里带 `label` 或 `issue.labels` 也不命中。
- `unlabeled` **只有规则在 `match.action` 里显式列出 `unlabeled` 时才匹配**；只写 `["labeled"]` 的规则不会被取消标签触发。没写 `action` 时，`labeled` 可以命中、`unlabeled` 不命中。

标签条件统一写 `filters.changedLabel`（配合 `issues` / `pull_request` 的 `labeled` / `unlabeled` 动作）；`label` 事件本身是标签定义变更，不用于路由。

### 2.4 严格校验与报错

`parseConfigObject(value)`（D1 行、管理 API 的 `PUT /api/config` 用）对任何非法输入都抛 `Error("invalid config: …")`；`parseConfig(raw)`（`ROUTES_JSON` secret）把前缀换成 `invalid ROUTES_JSON: `。两者消息里都带字段路径：

| 情况 | 报错示例 |
| --- | --- |
| `ROUTES_JSON` 空 | `invalid ROUTES_JSON: ROUTES_JSON is empty` |
| 不是合法 JSON / 顶层不是对象 / 缺 `routes` | `… not valid JSON (…)` / `… top level must be an object` / `… \`routes\` must be an array` |
| `match` 不是对象、`repo` / `event` 为空 | `routes[0].match must be an object`、`routes[0].match.repo must be a non-empty string or string[]` |
| `filters` 里出现未知键 | `routes[1].match.filters.review_states is not a recognized filter (allowed: conclusion, branch, draft, reviewState, changedLabel)` |
| 列表过滤器为空数组 / 空串 / 空白 / 非字符串 | `routes[0].match.filters.changedLabel must not be an empty array`、`routes[0].match.filters.changedLabel[1] must not be empty or blank` |
| `draft` 不是布尔 | `routes[0].match.filters.draft must be a boolean` |
| `reviewState` 用在没监听 `pull_request_review` 的规则上 | `routes[1].match.filters.reviewState requires match.event to include pull_request_review` |
| `changedLabel` 用在没监听 `issues` / `pull_request` 的规则上 | `routes[0].match.filters.changedLabel requires match.event to include issues or pull_request` |
| `changedLabel` 配了不可能出现 `labeled`/`unlabeled` 的 `action` 列表 | `routes[0].match.filters.changedLabel requires match.action to include labeled or unlabeled` |
| `channels` 为空 / 渠道类型不认识 / `target` 为空 | `routes[0].channels must be a non-empty array`、`routes[0].channels[0].type must be one of feishu, telegram, webhook` |
| `mention` 不是字符串或字符串数组 | `routes[0].mention must be a string or string[]` |

注意 `reviewState` / `changedLabel` 的解析期校验是看规则的 `event` 列表**是否包含**适用事件；规则可以同时监听多个事件（例如 `event: ["issues", "pull_request"]` + `changedLabel`），运行期只有适用事件才会命中。

## 3. 场景配方

以下片段都可以直接放进 `routes` 数组（ID 换成自己的，`repo` 换成自己的组织/仓库）。完整可解析示例见 [routes.example.json](../routes.example.json)。

### 3.1 PR opened / ready_for_review（非草稿、目标 main）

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

`ready_for_review` 标 `needsAction`，落进该 PR 自己的话题（见第 5 节）；`opened` 同样按单号锚定。

### 3.2 CI 失败（workflow_run）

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

`conclusion` 为 `failure` 或 `timed_out` 的完成事件标 `needsAction`：带关联 PR 号的落进该 PR 话题，没有关联 PR 的每次开新话题（见第 5 节）。

### 3.3 issue 标签变化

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

只看本次加的/去掉的标签名；issue 上原本就挂着的 `ready` 不会被别的标签事件带出来。只关心「加上」就写 `"action": ["labeled"]`。

### 3.4 PR 审核通过 / 撤销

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

- 想同时收 `changes_requested`，写 `"reviewState": ["approved", "changes_requested"]`。
- 撤销的规则用 `action: ["dismissed"]` 就够了；渲染层把 `action === "dismissed"` 或 `review.state === "dismissed"` 都当作审核被撤销（想更严可以再加 `"filters": { "reviewState": "dismissed" }`）。
- `dismissed` 事件标 `needsAction`，落进该 PR 自己的话题（见第 5 节）。

审核消息的渲染内容（`src/render.ts`）：

- 标题：`Review <state> on PR #<n>: <title>`；撤销时是 `Review dismissed on PR #<n> — re-verify before acting: <title>`。
- 行：`Repository`、`Reviewer`、`State`（`approved` / `changes_requested` / `commented` / `dismissed`）、`Commit`（`review.commit_id` 前 8 位，存在时）、`Next` 或 `Action`（提示去 GitHub 核对当前 head、独立性和 CI）。
- 当 `review.commit_id` 与 `pull_request.head.sha` 不一致时多一行 `Version mismatch: reviewed <8位>, PR head is <8位> — re-check before acting`。
- 消息**永远不会说 PR 可以合并**；审核正文/评论正文**不会被解析**成 @ 或结论。

### 3.5 release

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

### 3.6 push main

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

`push` 没有 `action`，所以 `action` 不要写。消息里有分支名、提交数、pusher、最后一条提交的首行。

## 4. @ 人

### 4.1 规则里的 `mention` 规格

`routes[].mention` 是字符串或字符串数组，每项按以下规则展开成 GitHub login：

| 规格 | 来源（按顺序取，全部收集） |
| --- | --- |
| `actor` | `payload.sender.login`，再 `payload.actor.login` |
| `author` | `pull_request.user`、`issue.user`、`release.author`、`comment.user`、`review.user`、`discussion.user` 的 `login` |
| `assignee` | `pull_request.assignee` 与 `pull_request.assignees[]`、`issue.assignee` 与 `issue.assignees[]` 的 `login` |
| `reviewer` | `requested_reviewer.login`、`pull_request.requested_reviewers[].login`、`pull_request.review.user.login`、`review.user.login` |
| 其它任意字符串 | 当作固定 GitHub login 字面使用（例如 `"octocat"`） |

规格关键字大小写不敏感（`"Actor"` 等同 `"actor"`）；固定 login 按字面（trim 后）使用。展开结果按出现顺序去重。

解析结果里等于 `payload.sender.login`（大小写不敏感）的 login 会被丢弃（不 @ 触发人）；全部被丢弃时不回落 `mentions.default`。

### 4.2 `mentions.logins` 映射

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

- login 查表**大小写不敏感**（`Bob` 能命中 `bob`）。
- 每个渠道的值可以是：单个字符串 id、单个 `{ "id": "…", "name": "…" }` 对象，或它们的数组。
- 字符串形式的 id，显示名回落为 login 本身；对象形式不写 `name` 时也回落为 login。
- 渠道含义：
  - `feishu`：`id` 是 open_id（`ou_…`），渲染成 `post` 里的真实 `at` 元素 `{"tag":"at","user_id":"…","user_name":"…"}`。
  - `telegram`：纯数字 id（可带负号，群/用户数字 id）渲染成 `<a href="tg://user?id=…">name</a>`；其它字符串渲染成 `@id`（开头的 `@` 会去掉）。
  - `webhook`：以 `{id, name}` 原样进 JSON 的 `mentions` 数组。

### 4.3 `mentions.default` 回落

```json
"mentions": {
  "default": {
    "feishu": [{ "id": "ou_00000000000000000000000000000002", "name": "On call" }],
    "telegram": ["oncall_demo"]
  }
}
```

回落规则：

- 规则没写 `mention`（或为空数组）→ **不 @ 任何人**，不回落。
- 解析结果里等于 `payload.sender.login` 的 login 会被丢弃（不 @ 触发人）；全部被丢弃时不回落 `mentions.default`（视为有意不 @ 人，与「规格展开不出任何 login」不同）。
- 写了 `mention`，只要出现以下任一情况，就把该渠道的 `mentions.default` 追加到结果里（已解析出的照常保留）：
  - 某个 login 在 `mentions.logins` 里没有该渠道的映射；
  - 某个规格展开后一个人都没取到（例如 issue 没 assignee、PR 没 requested_reviewer）。
- 最终结果按 `id` 去重，保持顺序。
- 该渠道既没映射也没配 `default` → 该渠道最终无 @（不会报错）。

## 5. 飞书话题锚定

飞书消息按 **群（chat_id）× 仓库（repo）× Issue/PR 单号（`topicNumber`）** 锚定：同一张 Issue / PR 的所有通知（`opened` / `assigned` / 评论 / 复核 / CI 结果 / `ready_for_review` / `merged` / `closed`）都回复进同一个话题——第一条建根消息，其余 `reply_in_thread` 到该根消息。没有单号的事件（`release`、`push`、没有关联 PR 的 `workflow_run`）沿用旧的 **群 × 仓库 × 事件类型（`threadKind`）** 口径。

### 5.1 单号来源（`src/render.ts` 的 `eventTopicNumber`）

`buildMessage()` 把单号落到 `NotifyMessage.topicNumber`（正整数，取不到就是 `undefined`）：

| 事件 | 单号来源 |
| --- | --- |
| `pull_request` | `pull_request.number`（回落 payload 顶层 `number`） |
| `issues` / `issue_comment` | `issue.number`（评论挂在 PR 上时即该 PR 号） |
| `pull_request_review` | `pull_request.number` |
| `workflow_run` | `workflow_run.pull_requests[0].number`（可为空） |
| `release` / `push` / 其它 | 无 |

### 5.2 `threadKey` 规则（`src/channels/feishu.ts`）

- 有单号 → `<repo>#<number>`。GitHub 同仓 Issue 与 PR 共享编号空间，不会撞号。
- 无单号 → `<repo>#<threadKind>`（`threadKind` 见下表）。

### 5.3 `threadKind` 规则（`src/render.ts` 的 `eventThreading`）

| 事件 | `threadKind` | 说明 |
| --- | --- | --- |
| `pull_request` | `pull_request:<verb>` | `verb`：`closed` 时按 `pull_request.merged` 分成 `merged` / `closed`；其它取 `action`；没有 action 取 `updated` |
| `issues` | `issues:<action>` | 无 action 时 `issues:updated` |
| `workflow_run` | `workflow_run:<conclusion 或 status 或 updated>` | 优先 `workflow_run.conclusion`，否则 `workflow_run.status` |
| `release` | `release:<action>` | 无 action 时 `release:updated` |
| `issue_comment` | `issue_comment:<action>` | |
| `pull_request_review` | `pull_request_review:<action>` | 无 action 时 `pull_request_review:updated` |
| 其它 | `<event>:<action 或 updated>` | 如 `push:updated`、`watch:started` |

`repo` 为空、或既没有单号也没有 `threadKind` 的消息**不做锚定**（每次都是新消息）。

### 5.4 锚定流程

- 该 `(chat_id, repo, key)` 还没有锚点 → 发一条普通新消息（`POST /im/v1/messages?receive_id_type=chat_id`），把返回的 `data.message_id` 写入 `thread_anchors`（`channel = "feishu"`、`target = chat_id`、`thread_key` 按 5.2 规则：有单号 `<repo>#<number>`，无单号 `<repo>#<threadKind>`）。
- 已有锚点 → 发回复：`POST /open-apis/im/v1/messages/{root_message_id}/reply`，body `{ "msg_type": "post", "content": …, "reply_in_thread": true }`。在**话题群**里回复会落进根消息的话题；在**普通群**里表现为根消息下的线程回复。
- 立即发送（`waitUntil`）和 `scheduled()` 重试走同一套逻辑，不需要额外配置或迁移。

### 5.5 `needsAction` 与新话题

`needsAction: true` 仍然标记「需要人处理」，但**有单号时不再强制新开话题**：

- 有单号（`pull_request` 的 `ready_for_review`、`pull_request_review` 的 `dismissed`、带 `pull_requests[0].number` 的 `workflow_run` 失败/超时）→ 正常读/写锚点，消息落进该单自己的话题。
- 无单号且 `needsAction`（例如 main 分支上、没有关联 PR 的 CI 失败）→ 每次发新的根消息，且完全不读/写/删 `thread_anchors`：

  - `pull_request` 的 `ready_for_review`（payload 缺单号时）
  - `pull_request_review` 的 `dismissed`（审核被撤销，payload 缺单号时）
  - `workflow_run` 的 `workflow_run.conclusion` 为 `failure` 或 `timed_out` 且没有 `pull_requests[0].number`（GitHub 只在完成后带 conclusion）

（`workflow_run` 的 `success` 等其它结论、以及带单号的失败，都按单号正常锚定。）

### 5.6 锚点失效回落

- 回复失败（根消息被撤回/删除等）→ 删除该锚点 → 发一条新的根消息 → 把新的 `message_id` 存为锚点（只回落一次）。如果这次新根消息也失败，错误向上抛，交给 outbox 重试。
- 发送成功后锚点写入/删除失败只打日志、不抛错（避免发送成功却让 outbox 重试造成重复通知）。
- 锚点查询失败（D1 报错）也按「无锚点」继续发新根消息。

## 6. HTTP API

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| `POST` | `/gh` | `200 {"status":"accepted","delivery_id":"…"}`；`200 {"status":"duplicate","delivery_id":"…"}`；`200 {"status":"pong"}`（`ping`）；`401 {"error":"invalid_signature"}`；`400 {"error":"missing_event"}` / `{"error":"missing_delivery"}` / `{"error":"invalid_json"}`；`500 {"error":"webhook_secret_not_configured"}` / `{"error":"storage_unavailable"}` |
| `GET` | `/health` | `200 {"ok":true,"service":"notify-router"}` |
| `GET` | `/api/config` | `200 {"config":{…},"source":"d1"\|"secret","updated_at":"<iso>"\|null}`（需 `ADMIN_TOKEN`） |
| `PUT` | `/api/config` | body `{"config":{…},"note":"可选"}`；`200 {"ok":true,"updated_at":"…","routes":<条数>}`；非法 → `400 {"error":"invalid_config","message":"…"}`；body 不对 → `400 {"error":"invalid_body"}` |
| `GET` | `/api/revisions?limit=20` | `200 {"revisions":[{"id","created_at","note","routes"}]}`，新的在前；`limit` 默认 20、最大 100，非法 → `400 {"error":"invalid_limit"}` |
| `GET` | `/api/revisions/{id}` | `200 {"id","created_at","note","config":{…}}`；不存在 → `404 {"error":"not_found"}` |
| `PUT` | `/api/github/token` | body `{"token":"…"}`；用该 token 调 GitHub `/user` + `/user/repos?per_page=1` + `/user/orgs` 验证，成功 `200 {"ok":true,"login":"…","scopes":[…],"orgs":[…],"last4":"…"}` 并把 token 写入 D1 `settings`（`github_token`）；400 `{"error":"invalid_github_token","message":"…"}`（不落库）；body 不对 `400 {"error":"invalid_body"}` |
| `GET` | `/api/github/status` | `200 {"configured":true\|false,"valid":true\|false,"login?","scopes?","last4?","message?","webhook_secret_configured?":true,"webhook_secret_last4?":"…"}`；已配置时实时调 GitHub `GET /user` 复验；D1 存了 `github_webhook_secret` 时附带 `webhook_secret_configured:true` 与尾号（没存则不带这两个字段，env 回落不暴露） |
| `PUT` | `/api/github/webhook-secret` | body `{"secret":"…"}`；长度须 ≥16（去首尾空白后），成功存 D1 `settings`（`github_webhook_secret`）并回 `200 {"ok":true,"secret_last4":"…"}`；太短/缺失 → `400 {"error":"invalid_webhook_secret","message":"…"}`（不落库）；body 不对 `400 {"error":"invalid_body"}` |
| `GET` | `/api/github/repos` | 用存好的 token 拉 `/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member`（最多 3 页），按 `full_name` 去重排序 → `200 {"repos":[{"full_name","private","archived","description"}]}`；未配置 token `400 {"error":"github_token_not_configured"}` |
| `GET` | `/api/github/labels?repo=owner/name` | `repo` 必须匹配 `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` 且不含 `..`，否则 `400 {"error":"invalid_repo"}`；用 D1 存的 token 调 `GET /repos/{repo}/labels?per_page=100` → `200 {"repo":"owner/name","labels":["bug","ready"]}`（去重排序）；未配 token `400 {"error":"github_token_not_configured"}`；401/403 → `400 {"error":"invalid_github_token","message":"…"}`；其它失败 → `502 {"error":"github_unavailable","message":"…"}`（message 里的 token 已打码） |
| `GET` | `/api/feishu/chats` | 凭据来源 **D1 settings（`feishu_app_id` / `feishu_app_secret`）→ env（`FEISHU_APP_ID` / `FEISHU_APP_SECRET`）**；换 tenant token 调 `/open-apis/im/v1/chats?page_size=100` → `200 {"chats":[{"chat_id","name"}]}`；失败或未配凭据 `200 {"chats":[],"error":"…"}`（页面回退手填 target） |
| `GET` | `/api/feishu/roster` | 凭据来源同 `/api/feishu/chats`；`/open-apis/im/v1/chats`、每群 `/members/bots` 与 `/members?member_id_type=open_id` 都按 `page_size=100` + `page_token` 分页 → `200 {"chats":[{"chat_id","name","bots":[{"open_id","name"}],"members":[{"open_id","name"}]}],"people":[{"open_id","name","kind":"bot"\|"user","chats":["oc_…"]}],"errors":[{"chat_id","message"}]}`；`people` 按 `open_id` 去重（多群合并 `chats`，`kind` bot 优先）；单群/单接口失败记进 `errors` 继续；未配凭据 `200 {"chats":[],"people":[],"errors":[],"error":"feishu_app_not_configured"}` |
| `PUT` | `/api/feishu/credentials` | body `{"app_id":"cli_…","app_secret":"…"}`；用提交的凭据实时换 tenant token（不命中旧缓存）并调 `GET /open-apis/im/v1/chats?page_size=1` 验证，成功写 D1 `settings`（`feishu_app_id` / `feishu_app_secret`）→ `200 {"ok":true,"app_id":"cli_…","secret_last4":"…"}`；缺字段/空串/验证失败 → `400 {"error":"invalid_feishu_credentials","message":"…"}`（不落库）；body 不对 `400 {"error":"invalid_body"}` |
| `GET` | `/api/feishu/status` | 未配 `200 {"configured":false,"valid":false}`；已配（D1 或 env 回落）实时验一次 tenant token：有效 `{"configured":true,"valid":true,"app_id":"cli_…","secret_last4":"…"}`，失效 `{"configured":true,"valid":false,"app_id":"cli_…","secret_last4":"…","message":"…"}` |
| `GET` | `/` | 管理页（Workers 静态资源，见 6.2） |
| 其它 | 任意 | `404 {"error":"not_found"}`（`/gh`、`/health`、`/api/*` 由 Worker 处理，其余交给 `ASSETS` 静态资源；没有 `ASSETS` 绑定时一律 404） |

`POST /gh` 请求头：

| 头 | 必需 | 说明 |
| --- | --- | --- |
| `X-Hub-Signature-256` | 是 | `sha256=<64 位 hex>`，HMAC-SHA256(webhook secret, 原始 body 字节)；secret 取 D1 settings `github_webhook_secret`，回落 env `GITHUB_WEBHOOK_SECRET` |
| `X-GitHub-Event` | 是 | 事件名；`ping` 直接回 pong |
| `X-GitHub-Delivery` | 是（`ping` 除外） | 去重键 |

响应均为 `Content-Type: application/json; charset=utf-8`（`/` 是 HTML）。

### 6.1 管理 API（`/api/*`）

鉴权：请求头 `Authorization: Bearer <ADMIN_TOKEN>`，常量时间比较（`src/signature.ts` 的 `timingSafeEqual`）。

- `ADMIN_TOKEN` 没配 → 所有 `/api/*` 回 `503 {"error":"admin_token_not_configured"}`。
- 缺头 / 不是 `Bearer …` / token 不对 → `401 {"error":"unauthorized"}`。
- 未知 `/api/*` 路径或方法 → `404 {"error":"not_found"}`。
- 新增的 GitHub / 飞书端点同样走 `ADMIN_TOKEN` 鉴权；**任何响应和日志都不出现明文 GitHub token**（只回 `last4`，上游错误消息里回显的 token 会被替换成 `***`）。

`PUT /api/config` 的行为：

- 走 `parseConfigObject` 校验（与 D1 读取、`ROUTES_JSON` 同一套校验器）；失败 → `400 {"error":"invalid_config","message":"<带字段路径的报错原文>"}` 且**不落库**。
- 成功 → 同一时间戳 `new Date().toISOString()` 写入 `config_revisions`（一行）并 upsert `config`（`id = 1`），返回 `200 {"ok":true,"updated_at":"…","routes":<条数>}`。
- 立刻对后续投递生效（下一次 `processDelivery` 读到的就是 D1 里这份）。
- body 不是合法 JSON / 不是对象 / 缺 `config` / `note` 不是字符串 → `400 {"error":"invalid_body"}`。

`GET /api/config` 的 `source` 告诉你当前生效配置来自哪里：`d1` 表示读的 `config` 表（`updated_at` 是该行时间），`secret` 表示 D1 还没配置、回落到 `ROUTES_JSON`（`updated_at` 为 `null`）。

`PUT /api/github/token` 的行为：

- body `{"token":"…"}`；用该 token 依次调 GitHub `GET /user`（取 `login` 与 `x-oauth-scopes` 响应头）、`GET /user/repos?per_page=1`、`GET /user/orgs` 验证权限；成功 → 把 token 写入 D1 `settings` 表（`key = github_token`）并回 `200 {"ok":true,"login":"…","scopes":[…],"orgs":[…],"last4":"…"}`。
- GitHub 返回 401/403 → `400 {"error":"invalid_github_token","message":"<GitHub 原话>"}` 且**不写库**；其它 GitHub 失败 → `502 {"error":"github_unavailable","message":"…"}`。
- body 不是合法 JSON / 不是对象 / 缺 `token` 或非字符串 → `400 {"error":"invalid_body"}`；空 token → `400 {"error":"invalid_github_token","message":"token is required"}`。

`GET /api/github/status`：没配 token → `{"configured":false,"valid":false}`；已配置则实时调一次 GitHub `GET /user`，有效 → `{"configured":true,"valid":true,"login":"…","scopes":[…],"last4":"…"}`，失效/吊销 → `{"configured":true,"valid":false,"last4":"…","message":"…"}`（仍为 200）。

`GET /api/github/repos`：用存好的 token 拉 `/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member`，最多 3 页，按 `full_name` 去重排序，回 `{"repos":[{"full_name","private","archived","description"}]}`；没配 token → `400 {"error":"github_token_not_configured"}`。

`GET /api/feishu/chats`：凭据来源 **D1 settings（`feishu_app_id` / `feishu_app_secret`）优先，回落 env（`FEISHU_APP_ID` / `FEISHU_APP_SECRET`）**；换 tenant token，调 `/open-apis/im/v1/chats?page_size=100`，回 `200 {"chats":[{"chat_id","name"}]}`；凭据缺失或飞书失败 → `200 {"chats":[],"error":"…"}`（页面回退手填 target，不抛 500）。

`PUT /api/feishu/credentials`：body `{"app_id":"cli_…","app_secret":"…"}`。

- 缺字段 / 空串 / 非字符串 → `400 {"error":"invalid_feishu_credentials","message":"…"}`，不落库。
- 用提交的凭据实时换 `tenant_access_token`（绕过并清掉该 appId 的旧 token 缓存，同 appId 换 secret 也能验出真伪），再调 `GET /open-apis/im/v1/chats?page_size=1` 确认能列群；任一步失败 → `400 {"error":"invalid_feishu_credentials","message":"<飞书原话>"}`（回显的 secret 会被替换成 `***`），不落库。
- 成功 → 用一次 D1 batch 写入 `settings` 的 `feishu_app_id` 与 `feishu_app_secret`，回 `200 {"ok":true,"app_id":"cli_…","secret_last4":"…"}`；响应和日志不含明文 secret。

`GET /api/feishu/status`：凭据来源同 `chats`（D1 → env）。未配 → `{"configured":false,"valid":false}`；已配则实时调一次 tenant token：有效 → `{"configured":true,"valid":true,"app_id":"cli_…","secret_last4":"…"}`，失效 → `{"configured":true,"valid":false,"app_id":"cli_…","secret_last4":"…","message":"…"}`（仍 200；失效时同时清掉该 appId 的 token 缓存）。

`GET /api/github/labels?repo=owner/name`：`repo` 必须是 `owner/name`（只允许字母数字 `_ . -`，且不允许 `..`），否则 `400 {"error":"invalid_repo"}`，不调 GitHub；token 取法同 `/api/github/repos`（D1 `github_token`），没配 → `400 {"error":"github_token_not_configured"}`；调 `GET /repos/{repo}/labels?per_page=100`，回 `200 {"repo","labels":[...]}`（名称去重、按字典序排序）；GitHub 401/403 → `400 {"error":"invalid_github_token","message":"…"}`，其它失败 → `502 {"error":"github_unavailable","message":"…"}`（message 过 `redactToken`，不含明文 token）。

`GET /api/feishu/roster`：凭据来源同 `chats`（D1 settings → env）。未配 → `200 {"chats":[],"people":[],"errors":[],"error":"feishu_app_not_configured"}`；成功换 tenant token 后分页列群（`/open-apis/im/v1/chats?page_size=100`，按 `has_more` + `page_token` 翻页），每群再分页拉机器人（`/im/v1/chats/{chat_id}/members/bots?page_size=100` → `bots: [{open_id: bot_id, name: bot_name}]`）与成员（`/im/v1/chats/{chat_id}/members?member_id_type=open_id&page_size=100` → `members: [{open_id: member_id, name}]`）。响应 `chats` 逐群给出 `{chat_id, name, bots, members}`，`people` 按 `open_id` 去重并合并 `chats`（`kind` 为 `bot` 或 `user`，同 open_id 既是机器人又是人时按 bot），单群或单接口失败把 `{chat_id, message}` 记进 `errors` 并继续其它群，整体仍 200；token 或列群失败 → `200 {chats:[], people:[], errors:[], error:"…"}`。

`PUT /api/github/webhook-secret`：body `{"secret":"…"}`。

- 去首尾空白后长度 < 16（含缺字段）→ `400 {"error":"invalid_webhook_secret","message":"…"}`，不落库。
- 成功 → 写 `settings` 的 `github_webhook_secret`，回 `200 {"ok":true,"secret_last4":"…"}`。
- body 不是合法 JSON / 不是对象 / `secret` 不是字符串 → `400 {"error":"invalid_body"}`。

`POST /gh` 验签 secret 来源顺序：**D1 settings `github_webhook_secret` → env `GITHUB_WEBHOOK_SECRET`**；两处都没有 → 仍 `500 {"error":"webhook_secret_not_configured"}`。

### 6.2 管理页（`/`）

`/` 由 `web/index.html` 提供（单文件、内联 CSS/JS、无外部 CDN / 外链依赖，离线可用，中文界面）：

1. 填管理 token（只存 `sessionStorage`，页面重开要重填），点「加载配置」→ `GET /api/config`，显示来源与更新时间；同时自动调 `GET /api/github/status`、`GET /api/feishu/status`、`GET /api/feishu/chats` 与 `GET /api/feishu/roster`。
2. 「GitHub 接入」卡片：填 GitHub token 点「保存并验证」→ `PUT /api/github/token`；已配置时自动 `GET /api/github/status` 显示「已连接 `<login>` · 权限 `<scopes>` · 可见 N 个仓库」，失效标红。卡片里的「Webhook」小区：只读的 Payload URL（`location.origin + "/gh"`，带「复制」）、Webhook Secret 密码框 +「生成」（`crypto.getRandomValues` 生成 32 字节 hex）+「保存」（`PUT /api/github/webhook-secret`），已配置时状态行显示「Webhook Secret 已配置 · 尾号 xxxx」并提示 GitHub 仓库 Settings → Webhooks 的 Secret 填同一个值。
3. 「飞书接入」卡片：App ID 输入框、App Secret 密码框、「保存并验证」→ `PUT /api/feishu/credentials`；状态行显示「已连接 `<app_id>` · secret 尾号 xxxx」/ 未配置 / 失效标红；保存成功后自动重拉 `GET /api/feishu/chats` 与 `GET /api/feishu/roster`。卡片下方两张实时表（点「加载配置」后自动拉，也可点「刷新名册」）：**群名册**列出群名 / chat_id / 机器人数 / 人数 / 被当前规则引用条数；**花名册**列出机器人 + 人（名称 / 类型 / open_id / 所在群 / **@ 用的键** 可编辑输入 + 「取消绑定」），并把 `mentions.logins` 里存在但名册里没有的条目也列出、标「不在任何群」。改键即写 `mentions.logins[键] = { feishu: { id, name } }`（保留该键已有的其它渠道映射）；键与其它条目冲突时提示「已被占用，未覆盖」；清空 = 解绑。读入时把旧的字符串形式 `feishu: "ou_…"` 归一成 `{ id, name }`（name 用花名册里的名字，查不到用 id）。花名册下方是 **@ 人回落**（`mentions.default.feishu`）：条目可编辑 id / name、从花名册下拉挑选或手填、可删（空 = 不设 `default` 键；其它渠道的回落原样保留）。
4. 仓库列表：`GET /api/github/repos` 单列展示（仓库全名不截断、描述换行，带搜索框），勾选要订阅的仓库 → 生成一张空卡片（提示用「添加规则」选预设）。
5. 仓库订阅卡片（`<details>` 默认折叠；展开状态存在内存里，重渲染后保留；上方有「全部展开」「全部收起」）：summary 一行显示 `仓库名（多仓显示「多仓共用：A / B」） · N 条规则 · 渠道数 · 是否 @人`。卡片内可编辑 **仓库组**（`match.repo`，空格/逗号分隔 `owner/name`，卡片 key 随保存重算；同组仓库的规则共用一张卡）。卡片里每条规则是一个可折叠的 `<details class="rule">`（summary 一行 `事件 · 动作 → 群名（@ 谁）`），展开后可编辑全部字段：**名称** `name`；**事件**（已选 chips + 下拉从 GitHub 事件清单添加 / 移除）；**动作**（文本，空格/逗号分隔，按已选事件给 datalist 建议）；**过滤条件** 五个键各一行（`conclusion` / `branch` / `reviewState` / `changedLabel` 逗号分隔文本，空 = 不设该键、保存时不写空数组；`draft` 三态下拉 不限 / true / false；`changedLabel` 带 datalist，单仓卡片自动拉 `GET /api/github/labels?repo=` 一次，失败静默退回手填）；**是否需要 @人** 开关 + `actor` / `author` / `assignee` / `reviewer` 复选 + 从 `mentions.logins` 勾选（显示「名称 · 键」；不在 `mentions.logins` 里的固定登录名也会标出并可移除）；**通知渠道**（可多个：新增渠道只提供 feishu，下拉选 `GET /api/feishu/chats` 的群，列表不可用时手填 chat_id；已有配置里的 telegram / webhook 渠道照原样显示并保留，不会丢失或改写）；以及「删除这条规则」。卡片底部：「添加规则」选预设（PR / Issue / CI 失败 / Release / 按标签 @人 / 自定义）追加一条并展开；「应用到全部」（把该卡片第一条规则的渠道与 @人 设置复制到其它所有卡片的每条规则，不动 `match` / `name` / `filters`，只改页面状态）；「取消订阅（移出卡片）」。
6. 「保存卡片配置」→ 先按与 `src/config.ts` 相同的口径检查（事件非空、渠道非空且 type 合法、target 非空、`changedLabel` 需要 `issues`/`pull_request` 且动作允许、`reviewState` 需要 `pull_request_review`、`draft` 必须是布尔、固定登录名必须在 `mentions.logins` 里）→ 剥离空的过滤条件数组 → 把卡片规则顺序拼成 `routes`（`mentions` 原样带上）后 `PUT /api/config`（仍走服务端严格校验、版本历史、`updated_at`）；成功后可继续编辑或刷新。
7. 折叠的「高级模式」保留整份配置 JSON 编辑框与「按 JSON 保存」（`mentions.logins` / `mentions.default` 也可在飞书接入下的花名册里维护，两处都能改）；历史版本列表点某一版 → `GET /api/revisions/{id}` 回填到卡片与高级 JSON（只填不自动保存）。

向后兼容：旧脚本块 `notify-router-config-model`（`NotifyRouterConfigModel`）保留不动；新页面使用 `notify-router-rules-model`（`NotifyRouterRuleModel`）。加载已有配置时按 `match.repo` 分组为卡片（多仓共用一组就是一张多仓卡片），规则往返等价（条数与字段不丢）；保存前剥离空的过滤器数组，服务端校验通过即生效。

`wrangler.toml` 的 `[assets]` 把 `./web` 作为静态资源绑定为 `ASSETS`，并**故意不设 `not_found_handling`**（SPA fallback 会把 `/gh` 的 404 变成 index.html）。`/gh`、`/health`、`/api/*` 由 Worker 先处理，其余路径才交给 `ASSETS.fetch`。

## 7. 渠道与通用 webhook 载荷

| 渠道 | `target` | 格式 | @ 人 | 凭据 |
| --- | --- | --- | --- | --- |
| `feishu` | 飞书 `chat_id`（`oc_…`） | `post` 富文本，`content` 同时带 `zh_cn` 和 `en_us`（同一份内容） | 真实 `at` 元素 `{"tag":"at","user_id":"ou_…","user_name":"…"}` | D1 settings `feishu_app_id` / `feishu_app_secret`，回落 `FEISHU_APP_ID`, `FEISHU_APP_SECRET` |
| `telegram` | Telegram chat id（群 `-100…`） | `sendMessage`，`parse_mode: "HTML"`，`disable_web_page_preview: true`，超过 4000 字符截断 | 文本 id → `@username`，数字 id → `<a href="tg://user?id=…">` | `TELEGRAM_BOT_TOKEN` |
| `webhook` | 任意 `https://` URL | `POST` JSON（见下） | JSON 里的 `mentions: [{id, name}]` | 无；可选 `WEBHOOK_HMAC_SECRET` |

飞书细节：

- `tenant_access_token` 从 `https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal` 获取，按 `app_id` + app secret 摘要缓存在模块作用域（同 appId 换 secret 不会命中旧 token），到期前 60 秒刷新。发送时凭据来源为 D1 settings（`feishu_app_id` / `feishu_app_secret`）优先，回落 env。
- 消息体是 `post`：第一行标题，然后逐行正文，然后 URL 链接（`a` 元素），最后一行 @ 人；`title` 字段也设为消息标题。
- 发送失败（非 2xx 或 `code !== 0`）会抛错，交给 outbox 重试。

Telegram 细节：标题加粗、正文逐行转义 HTML（`& < > "`），URL 单独一行；发送失败（非 2xx 或 `ok !== true`）抛错交给 outbox。

### 7.1 通用 webhook 载荷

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

- `text` 是 `title` + 所有 `lines` 用 `\n` 连接。
- `action` 没有时该字段省略（JSON 序列化会丢掉 `undefined`）；`url` 同理。
- 请求头：
  - `Content-Type: application/json; charset=utf-8`
  - `User-Agent: notify-router/1.0`
  - `X-Notify-Router-Event`：有 action 时为 `<event>.<action>`，否则 `<event>`
  - `X-Notify-Router-Delivery`：delivery id
  - `X-Notify-Router-Signature`：仅当配置了 `WEBHOOK_HMAC_SECRET`，值为 `sha256=<hex HMAC-SHA256(secret, 原始 body)>`
- 下游返回非 2xx 时抛错（错误信息带状态码和响应体前 200 字符），交给 outbox 重试。

## 8. D1 表结构

`migrations/0001_init.sql`：

- `deliveries`：`delivery_id`（PK）、`event`、`action`、`repo`、`payload`（原始载荷 JSON 字符串）、`received_at`。去重 + 审计。
- `outbox`：`id`（自增 PK）、`delivery_id`、`channel`、`target`、`payload`（渲染好的 `NotifyMessage` JSON，含解析后的 mentions）、`status`、`attempts`、`last_error`、`next_attempt_at`、`created_at`。索引 `idx_outbox_due (status, next_attempt_at)`、`idx_outbox_delivery (delivery_id)`。

`migrations/0002_thread_anchors.sql`：

- `thread_anchors`：主键 `(channel, target, thread_key)`，`root_message_id`、`created_at`、`updated_at`。目前由飞书渠道使用（`channel = "feishu"`、`target = chat_id`、`thread_key = <repo>#<单号>`，无单号的事件用 `<repo>#<threadKind>`）。

`migrations/0003_config.sql`：

- `config`：单行表（`id INTEGER PRIMARY KEY CHECK (id = 1)`），`json`（整份 `RouterConfig` 的规范化 JSON 字符串，形状同 `routes.example.json`）、`updated_at`（ISO 时间戳）。当前生效的配置。
- `config_revisions`：`id`（自增 PK）、`json`、`note`（可空）、`created_at`。每次保存追加一行，新的在前（`ORDER BY id DESC`）。

`migrations/0004_settings.sql`：

- `settings`：`key`（TEXT 主键）、`value`、`updated_at`（ISO 时间戳）的键值表。目前存 `github_token`（GitHub 访问令牌）、`github_webhook_secret`（`/gh` 验签 secret，env 回落）、`feishu_app_id` / `feishu_app_secret`（飞书自建应用凭据，env 回落）；接口只回尾号（`last4` / `secret_last4`），响应和日志不出现明文。

读取顺序（`loadConfig`）：D1 `config` 有行 → 用它（`source = "d1"`）；没行 → 回落 `env.ROUTES_JSON`（`source = "secret"`）；两样都没有 → 抛错（`invalid ROUTES_JSON: ROUTES_JSON is empty`）。

`outbox` 状态机：

```
pending ──发送成功──▶ sent
   │
   └─发送失败─▶ failed ──重试成功──▶ sent
                  │
                  └─attempts >= OUTBOX_MAX_ATTEMPTS──▶ dead
```

- `attempts` 统计每一次尝试（包括成功那次）；首发成功即 `attempts = 1`。
- 失败退避：`60s × 2^(attempts-1)`，封顶 1 小时（60s、120s、240s、…）。
- `scheduled()` 每 5 分钟（`crons = ["*/5 * * * *"]`）取最多 100 条到期行（`status IN ('pending','failed') AND next_attempt_at <= now`）重试；`waitUntil` 中断残留的 `pending` 行也会被捡起。
- `dead` 行保留供排查，不再重试。
- `OUTBOX_MAX_ATTEMPTS` 非正整数（或没设）时按 5 处理。

## 9. 查 D1 排障

命令模板（`--remote` 查线上库；本地开发用 `--local`）：

```bash
# 最近 10 条投递
npx wrangler d1 execute notify-router --remote \
  --command "SELECT delivery_id, event, action, repo, received_at FROM deliveries ORDER BY received_at DESC LIMIT 10"

# 某次投递对应的 outbox 行
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, channel, target, status, attempts, last_error, next_attempt_at FROM outbox WHERE delivery_id = 'd-example' ORDER BY id"

# 非 sent 的行（failed / pending / dead）
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, status, attempts, last_error, next_attempt_at FROM outbox WHERE status != 'sent' ORDER BY id DESC LIMIT 20"

# dead 行
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, attempts, last_error, created_at FROM outbox WHERE status = 'dead' ORDER BY id DESC LIMIT 20"

# 某个群的锚点
npx wrangler d1 execute notify-router --remote \
  --command "SELECT channel, target, thread_key, root_message_id, updated_at FROM thread_anchors WHERE target = 'oc_00000000000000000000000000000000'"
```

常见处理：

- **`dead` 重试**：修好原因（凭据 / 下游 / chat id）后把行改回可重试状态，下一次 cron 会重试：

  ```bash
  npx wrangler d1 execute notify-router --remote \
    --command "UPDATE outbox SET status = 'failed', attempts = 0, last_error = NULL, next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 123"
  ```

- **立即重试而不等 cron**：`next_attempt_at` 改成过去时间（`strftime('%Y-%m-%dT%H:%M:%fZ','now')`），下一次 cron 触发时处理；`next_attempt_at` 用 UTC ISO 字符串（`YYYY-MM-DDTHH:MM:SS.sssZ`），与代码里的 `toISOString()` 同格式。
- **清理**：`dead` 行或旧 `deliveries` 可以直接删（`DELETE FROM outbox WHERE status = 'dead' AND id = 123`），不影响其它行；`deliveries` 删了之后同 `X-GitHub-Delivery` 的重发会被当成新投递。
- **重新发送某条投递**：GitHub 侧 Redeliver（同 `X-GitHub-Delivery`）会被去重忽略；要在本地重发，删掉 `deliveries` 里那一行再让 GitHub Redeliver，或用新的 `X-GitHub-Delivery` 重放请求。

## 10. 加新渠道

新增一个渠道 = **一个文件 + 一行注册**（外加类型声明）：

1. 新建 `src/channels/<name>.ts`，导出一个工厂函数 `(env: Env) => Channel`：

   ```ts
   import type { Channel, Env, NotifyMessage } from "../types";

   export function myChannel(env: Env): Channel {
     return {
       type: "my" as Channel["type"],
       async send(target: string, message: NotifyMessage): Promise<void> {
         // 用 env.<YOUR_CREDENTIAL> 调下游；非 2xx 或业务错误就 throw（交给 outbox 重试）
       },
     };
   }
   ```

   `send(target, message)` 拿到的 `NotifyMessage` 有：`deliveryId`、`event`、`action`、`repo`、`title`、`lines`、`url`、`mentions`（已按该渠道解析好的 `{id, name}[]`）、`threadKind`、`needsAction`、`topicNumber`（Issue/PR 单号，没有则为 `undefined`）。
2. 在 `src/channels/index.ts` 的 `FACTORIES` 里注册一行：`my: myChannel,`（`createChannels` 里也补一行，保持一致）。
3. 在 `src/types.ts` 里把 `"my"` 加进 `ChannelType` 和 `CHANNEL_TYPES`（`ROUTES_JSON` 的 `channels[].type` 校验用的就是 `CHANNEL_TYPES`），并把该渠道的凭据字段加到 `Env` 接口。
4. 凭据在部署时用 `npx wrangler secret put <NAME>` 配置（见 [deploy.md](deploy.md)）。

不需要改路由、渲染、outbox 或迁移 —— 它们都是渠道无关的。
