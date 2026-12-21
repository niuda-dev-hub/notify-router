简体中文 | [English](README.en.md)

<p align="center">
  <img src="assets/logo.svg" width="92" alt="notify-router logo">
</p>

<h1 align="center">notify-router</h1>

<p align="center">
  GitHub webhook 进，飞书 / Telegram / 通用 webhook 出 —— 跑在 Cloudflare Workers 上，用 D1 outbox 保证送达，不用 KV。
</p>

<p align="center">
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="runtime" src="https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white">
  <img alt="state" src="https://img.shields.io/badge/state-D1%20outbox-22d3ee">
  <img alt="no KV" src="https://img.shields.io/badge/KV-none-red">
  <img alt="tests" src="https://img.shields.io/badge/tests-vitest-6e9f18">
</p>

## 这是什么

`notify-router` 是一个小而自托管的 webhook 通知路由。它在 `POST /gh` 接收 GitHub webhook，对**原始请求体**做 HMAC 签名校验，按存在 D1（`config` 表，没配置时回落到 `ROUTES_JSON` secret）里的规则过滤，然后把通知分发到一个或多个渠道适配器：**飞书**（自建应用）、**Telegram**、**通用 webhook**。规则可以在管理页 `/` 或管理 API（`/api/config`）里改，每次保存都会留一个版本。

## 为什么

GitHub 不会自动重发失败的 webhook，免费的 Actions 分钟也会用尽 —— 所以投递状态放在 **D1** 里（`deliveries` 用于去重和审计，`outbox` 用于重试），不依赖 GitHub 重发。刻意**不用 KV**：写入贵，而且队列需要的能力 KV 给不了。

## 核心特性

- **验签**：`X-Hub-Signature-256`，HMAC-SHA256 对原始 body 字节校验，常量时间比较。
- **幂等去重**：`X-GitHub-Delivery` 写入 `deliveries`（`INSERT OR IGNORE`），重复投递直接回 `duplicate`。
- **快速应答**：验签、落库后立刻返回 200；路由、渲染、首次发送在 `ctx.waitUntil()` 里执行。
- **D1 outbox 重试**：发送失败进 `outbox`，cron（每 5 分钟）按指数退避重试，超过 `OUTBOX_MAX_ATTEMPTS`（默认 5）标 `dead`。
- **规则存 D1，带版本历史**：路由规则和 @ 人映射存在 D1 的 `config` 表（单行，`id = 1`），每次保存追加一行到 `config_revisions`。`ROUTES_JSON` secret 只在 D1 还没有配置时回落；`routes.example.json` 只是假 ID 模板，运行时不会加载。
- **管理 API + 管理页**：`/api/config`（GET/PUT）、`/api/revisions`、`/api/revisions/{id}`、`/api/github/token`、`/api/github/status`、`/api/github/repos`、`/api/github/labels`、`/api/github/webhook-secret`、`/api/feishu/chats`、`/api/feishu/roster`、`/api/feishu/credentials`、`/api/feishu/status`，用 `Authorization: Bearer <ADMIN_TOKEN>` 鉴权；`/` 是托管在 Workers 静态资源上的中文管理页：配置并验证 GitHub token（含 Webhook Payload URL 与 secret 生成/保存）→ 配置并验证飞书接入（App ID / App Secret，下方群名册 / 花名册 / @ 人回落）→ 单列仓库列表 → 折叠式仓库卡片（每张卡里逐条规则可展开编辑名称 / 事件 / 动作 / 过滤条件 / @人 / 渠道，含「添加规则」预设与「应用到全部」）→ 保存，下方折叠整份 JSON 与历史版本。GitHub token、Webhook secret、飞书 App 凭据只存 D1 `settings` 表，接口只回尾号（`last4` / `secret_last4`）。
- **强校验**：配置解析严格（D1、secret、API 走同一套校验器），未知过滤键、空数组、空字符串、不可能命中的过滤条件都会报错并给出字段路径，不会静默放宽成无条件匹配。
- **飞书话题锚定**：同一「群 × 仓库 × Issue/PR 单号」的所有通知（opened / assigned / 评论 / 复核 / CI / merged / closed）都回复进该单的第一个话题；`ready_for_review`、审核被撤销、带单号的 CI 失败也落进该单话题。没有单号的事件（release、push、无关联 PR 的 CI）沿用「群 × 仓库 × 事件类型」口径，其中需要人处理的仍每次开新话题。
- **@ 人**：`mention` 支持 `actor` / `author` / `assignee` / `reviewer` 和固定 GitHub login，按渠道映射到飞书 open_id / Telegram username；映射不到时回落 `mentions.default`。
- **多通道**：飞书自建应用（`post` 富文本 + 真实 `at`）、Telegram（HTML）、通用 webhook（JSON，可选 HMAC 签名）。
- **零运行时依赖**：`npm run build` 产出单文件 `dist/worker.mjs`，可直接走 Workers REST API 上传。
- **无 KV**：只有 D1 一个持久化存储。

## 架构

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

流程简述（细节见 [docs/usage.md](docs/usage.md)）：

1. `POST /gh` 用原始 body 字节校验 `X-Hub-Signature-256`（secret = `GITHUB_WEBHOOK_SECRET`）。
2. `ping` 事件直接回 `200 {"status":"pong"}`，不碰数据库。
3. `X-GitHub-Delivery` 以 `INSERT OR IGNORE` 写入 `deliveries`；重复投递回 `200 {"status":"duplicate"}`，什么都不做。
4. Worker 立刻回 `200 {"status":"accepted"}`；路由、渲染、写 outbox、首次发送都在 `ctx.waitUntil()` 里执行。
5. 发送失败留在 `outbox`（`failed` + 指数退避）；cron `scheduled()` 重试到期行，达到 `OUTBOX_MAX_ATTEMPTS` 后标 `dead`。

## 快速开始（简版）

环境要求：Cloudflare 账号；Node 22.5+（测试用内置 `node:sqlite`，在 Node 24 上验证过）；`npm install`（`wrangler` 是 devDependency）。Worker 本身不需要 Node。

```bash
git clone https://github.com/niuda-dev-hub/notify-router.git
cd notify-router
npm install

# 1. 建 D1 库，把打印的 database_id 填进 wrangler.toml
npx wrangler d1 create notify-router

# 2. 应用迁移（deliveries + outbox + thread_anchors + config / config_revisions + settings）
npx wrangler d1 migrations apply notify-router --remote

# 3. secrets
npx wrangler secret put GITHUB_WEBHOOK_SECRET   # 与 GitHub webhook 里的 Secret 相同
npx wrangler secret put ROUTES_JSON             # 规则，参考 routes.example.json（D1 有配置后不再读取）
npx wrangler secret put ADMIN_TOKEN             # 管理 API / 管理页 token
npx wrangler secret put FEISHU_APP_ID               # 可选：也可在管理页「飞书接入」填，存 D1 优先
npx wrangler secret put FEISHU_APP_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_HMAC_SECRET     # 可选，给通用 webhook 载荷签名

# 4. 部署
npx wrangler deploy
```

然后在 GitHub 仓库（或组织）里加 webhook：Payload URL `https://<host>/gh`，Content type `application/json`，Secret 填和 `GITHUB_WEBHOOK_SECRET` 相同的值（或直接在管理页「GitHub 接入 → Webhook」生成并保存到 D1，再把同一个值填进 GitHub），选规则关心的事件。飞书凭据同理可在管理页「飞书接入」保存到 D1 `settings`，运行时 D1 优先、env 回落。

从零部署的完整步骤（含组织级 webhook、部署后验证、升级/回滚、排障）见 **[docs/deploy.md](docs/deploy.md)**；规则写法、话题锚定、HTTP API、D1 表结构见 **[docs/usage.md](docs/usage.md)**。

## 渠道

| 渠道 | `target` | 格式 | @ 人 | 凭据 |
| --- | --- | --- | --- | --- |
| `feishu` | 飞书 `chat_id`（`oc_…`） | `post` 富文本（`zh_cn` + `en_us`） | 真实 `at` 元素：`{"tag":"at","user_id":"ou_…","user_name":"…"}`，不是纯文本 `@name` | `FEISHU_APP_ID`, `FEISHU_APP_SECRET` |
| `telegram` | Telegram chat id（群为 `-100…`） | HTML（`parse_mode: "HTML"`），超过 4000 字符截断 | 文本 id 渲染成 `@username`，数字 id 渲染成 `<a href="tg://user?id=…">` | `TELEGRAM_BOT_TOKEN` |
| `webhook` | 任意 `https://` URL | `POST` JSON | JSON body 里的 `mentions: [{id, name}]` | 无；可选 `WEBHOOK_HMAC_SECRET` |

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [README.md](README.md) | 中文总览（默认） |
| [README.en.md](README.en.md) | English overview |
| [docs/deploy.md](docs/deploy.md) | 从零部署：D1、secrets、GitHub webhook、验证、升级/回滚、排障 |
| [docs/deploy.en.md](docs/deploy.en.md) | Deployment guide (English) |
| [docs/usage.md](docs/usage.md) | 使用：生命周期、配置 schema、场景配方、@ 人、话题锚定、HTTP API（含管理 API）、D1 表 |
| [docs/usage.en.md](docs/usage.en.md) | Usage guide (English) |
| [routes.example.json](routes.example.json) | 假 ID 的规则模板（运行时不会加载） |
| [LICENSE](LICENSE) | MIT |

## 非目标（v1）

- 不做仓库级/组织级多租户或复杂权限（管理页只用一个 `ADMIN_TOKEN`），也不做在线规则模拟器（保存仍是整份配置校验 + 版本历史）。
- 不做 MCP server。
- 不用 KV、Cloudflare Queues、Durable Objects。
- 除 GitHub webhook 之外没有别的来源。
- 不触发部署或 CI（本项目不消耗免费 Actions 分钟，仓库里没有 workflow）。
- 仓库里不放真实 chat id、open_id、webhook secret 或 token —— `routes.example.json` 只用假 ID。
- 不处理入站回复（单向通知）。

## License

MIT © 2026 niuda-dev-hub
