简体中文 | [English](deploy.en.md)

# 部署指南（从零自托管一份新实例）

本文面向第一次部署 `notify-router` 的人：从建 D1 库到 GitHub webhook 配好、验证通过，按顺序照抄即可。规则写法、话题锚定、HTTP API 等见 [usage.md](usage.md)；总览见 [README.md](../README.md)。

所有示例里的 ID、域名都是假的（`oc_000…`、`ou_000…`、`https://example.com/…`）。仓库里不放任何真实 chat_id / open_id / secret / 实例域名。

## 0. 前置条件

- 一个 Cloudflare 账号（Workers + D1 可用，免费套餐即可）。
- Node **22.5+**（跑测试用内置 `node:sqlite`；在 Node 24 上验证过）和 npm。Worker 运行时本身不需要 Node。
- 在仓库目录执行过 `npm install`。`wrangler` 是 devDependency（`package.json` 里 `^4.176.0`），命令统一用 `npx wrangler …`，不需要全局安装。
- `npx wrangler login` 登录 Cloudflare（或设置 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`）。
- 本地装了 `curl` 和 `openssl`（第 6 步验证要用）。

```bash
git clone https://github.com/niuda-dev-hub/notify-router.git
cd notify-router
npm install
npx wrangler login
```

## 1. 建 D1 库，填 `database_id`

```bash
npx wrangler d1 create notify-router
```

命令会打印 `database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"`。打开仓库里的 `wrangler.toml`，把 `[[d1_databases]]` 段的占位符换掉：

```toml
[[d1_databases]]
binding = "DB"
database_name = "notify-router"
database_id = "00000000-0000-0000-0000-000000000000"   # ← 换成上一步打印的真实 id
migrations_dir = "migrations"
```

`binding = "DB"` 必须保持 `DB`，代码里用的就是 `env.DB`。仓库约定 `wrangler.toml` 里保留占位符，改完不要把这个真实 id 提交回仓库（`git update-index --skip-worktree wrangler.toml` 或干脆不 commit）。

## 2. 应用迁移

```bash
npx wrangler d1 migrations apply notify-router --remote
```

会依次应用 `migrations/` 下的文件：

- `0001_init.sql` → `deliveries`、`outbox`（含两个索引）
- `0002_thread_anchors.sql` → `thread_anchors`（飞书话题锚定）
- `0003_config.sql` → `config`（单行，当前生效配置）、`config_revisions`（版本历史）
- `0004_settings.sql` → `settings`（键值设置表，存 GitHub token 等管理配置）

`--remote` 是操作线上 D1；本地开发用 `--local`。

## 3. Secrets 与 vars

### 3.1 清单

| 名称 | 类型 | 必填 | 默认 | 用途 |
| --- | --- | --- | --- | --- |
| `GITHUB_WEBHOOK_SECRET` | secret | 是 | — | 校验 `X-Hub-Signature-256` 的 HMAC secret；没配时 `POST /gh` 直接回 `500 {"error":"webhook_secret_not_configured"}`。**可改用管理页「GitHub 接入 → Webhook」保存到 D1 `settings`（`github_webhook_secret`），运行时 D1 优先、env 回落** |
| `ROUTES_JSON` | secret | 否（D1 有配置后不再读取，仅作回落） | — | 路由规则 + @ 人映射（JSON 字符串）。D1 `config` 表有行时不再读取；只在 D1 还没有配置时回落使用。5.1 kB 上限**已不再受限（存 D1）**，见 3.3 |
| `ADMIN_TOKEN` | secret | 用管理 API / 管理页时必填 | — | 管理 API（`/api/*`）和管理页 `/` 的 Bearer token；没配时所有 `/api/*` 回 `503 {"error":"admin_token_not_configured"}` |
| `FEISHU_APP_ID` | secret | 用飞书时必填（也可在管理页「飞书接入」保存到 D1，D1 优先） | — | 飞书自建应用 App ID |
| `FEISHU_APP_SECRET` | secret | 用飞书时必填（同上） | — | 飞书自建应用 App Secret |
| `TELEGRAM_BOT_TOKEN` | secret | 用 Telegram 时必填 | — | Telegram bot token |
| `WEBHOOK_HMAC_SECRET` | secret | 否 | — | 配置后给通用 webhook 载荷加 `X-Notify-Router-Signature` 头 |
| `OUTBOX_MAX_ATTEMPTS` | var（明文） | 否 | `5` | outbox 行重试到第几次标 `dead`；非正整数回落默认 5 |
| `DB` | D1 binding | 是 | — | 由 `wrangler.toml` 的 `[[d1_databases]]` 提供，不是 secret |

不用的渠道对应的 secret 可以不设：只有规则里真的用到该渠道、发送时才会检查凭据，缺了会把错误写进 `outbox.last_error`（例如 `feishu channel is not configured: set FEISHU_APP_ID and FEISHU_APP_SECRET`）。

### 3.2 写入 secrets

```bash
npx wrangler secret put GITHUB_WEBHOOK_SECRET   # 交互式粘贴，和 GitHub webhook 里的 Secret 保持一致
npx wrangler secret put ROUTES_JSON             # 交互式粘贴规则 JSON（D1 有配置后不再读取）
npx wrangler secret put ADMIN_TOKEN             # 管理 API / 管理页 token，建议 openssl rand -hex 32
npx wrangler secret put FEISHU_APP_ID
npx wrangler secret put FEISHU_APP_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_HMAC_SECRET     # 可选
```

非交互式（从文件读）：`cat routes.json | npx wrangler secret put ROUTES_JSON`。

生成一个随机 webhook secret 可以用：`openssl rand -hex 32`。**同一个值**填进 Worker 的 `GITHUB_WEBHOOK_SECRET` 和 GitHub webhook 的 Secret 字段；也可以直接在管理页「GitHub 接入 → Webhook」点「生成」+「保存」（存 D1 `settings` 的 `github_webhook_secret`，运行时 D1 优先于 env，两处都空时 `POST /gh` 仍回 500），再把同一个值填进 GitHub。飞书 App 凭据同理可在管理页「飞书接入」保存并验证（存 D1 `settings` 的 `feishu_app_id` / `feishu_app_secret`，D1 优先、env 回落）。

`npx wrangler secret put` 在 Worker 还不存在时（首次部署前），wrangler 会先建一个只含空 `fetch` 的草稿 Worker 再写入 secret；之后 `npx wrangler deploy` 用真实代码覆盖它，secret 保留。想避免草稿步骤，也可以先 `npx wrangler deploy` 再配 secret（顺序不影响最终结果，只要在接入 GitHub webhook 前把 secret 配齐）。

查看已配置的 secret 名称（不显示值）：

```bash
npx wrangler secret list
```

### 3.3 `ROUTES_JSON` 的 5.1 kB 上限（已不再受限 —— 配置存 D1）

> **现状**：路由规则和 @ 人映射现在存在 D1 的 `config` 表（迁移 `0003_config.sql`），每次保存还会追加版本历史到 `config_revisions`。规则存 D1 后**不再受单条 secret 的 5.1 kB 上限约束**；`ROUTES_JSON` 只在 D1 还没有配置行时作为回落使用。下面这段只在你仍用 `ROUTES_JSON` 回落时（或从零部署还没导配置时）适用。

Cloudflare 对单条 secret / variable 有 **5.1 kB** 的大小上限，超了会报错 `code: 10054`（`Text binding 'ROUTES_JSON' is too large … exceeds the limit of 5.1 kB`）。如果暂时还要用 `ROUTES_JSON` 回落：

- **压成单行 JSON** 再写入，去掉缩进和换行：

  ```bash
  jq -c . routes.json > routes.min.json
  wc -c routes.min.json        # 必须 < 5100 字节
  cat routes.min.json | npx wrangler secret put ROUTES_JSON
  ```

- 规则多到单行也超过 5.1 kB 时，精简规则（合并 `action` / `filters` 列表、减少重复规则、删掉不需要的 `name` 字段），或者拆成多个 Worker 实例各管一部分仓库。

`routes.example.json` 只是模板（假 ID，运行时不会加载）。规则语法见 [usage.md](usage.md#2-配置-schema-d1-config-表--routes_json-回落)。

### 3.4 把现有 `ROUTES_JSON` 导进 D1

部署好带 `0003` 迁移的版本、配好 `ADMIN_TOKEN` 后，把现有规则导进 D1（之后 `ROUTES_JSON` 不再被读取，仅留作回落）：

```bash
HOST='https://notify-router.example.workers.dev'
ADMIN_TOKEN='替换成你的 ADMIN_TOKEN'

curl -sS -X PUT "$HOST/api/config" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "note": "从 ROUTES_JSON 导入",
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
# 期望：{"ok":true,"updated_at":"2026-01-01T00:00:00.000Z","routes":1}
```

校验通过会返回 `200 {"ok":true,"updated_at":"…","routes":<条数>}`，同时写入 `config` 与一条 `config_revisions`；配置非法会返回 `400 {"error":"invalid_config","message":"…"}`（带字段路径）且不落库。确认生效：

```bash
curl -sS "$HOST/api/config" -H "Authorization: Bearer $ADMIN_TOKEN"
# source 应为 "d1"
```

也可以直接打开管理页 `$HOST/`（填同一个 token），在页面里加载配置、用仓库卡片编辑订阅（先在「GitHub 接入」配好 GitHub token、在「GitHub 接入 → Webhook」生成并保存 webhook secret、在「飞书接入」保存并验证飞书 App 凭据）、保存、看历史版本；卡片表达不了的特殊规则会保留为高级规则，高级模式里仍有整份 JSON。GitHub token、webhook secret、飞书 App 凭据都只存 D1 `settings` 表，不是 Worker secret。

### 3.5 设置 `OUTBOX_MAX_ATTEMPTS`（可选 var）

默认 5，一般不用动。要改的话在 `wrangler.toml` 加：

```toml
[vars]
OUTBOX_MAX_ATTEMPTS = "3"
```

或者在 Cloudflare 控制台 Worker → Settings → Variables and Secrets 加明文变量。改完重新 `npx wrangler deploy`。

## 4. 部署

```bash
npx wrangler deploy
```

`wrangler.toml` 里已经配好：

- `name = "notify-router"`、`main = "src/index.ts"`、`compatibility_date = "2026-12-01"`
- `workers_dev = true` → 部署后拿到 `https://notify-router.<你的子域>.workers.dev`
- `[triggers] crons = ["*/5 * * * *"]` → 每 5 分钟触发一次 `scheduled()` 重试 outbox
- `[assets] directory = "./web"`、`binding = "ASSETS"` → 管理页 `/` 从 `web/index.html` 托管（不设 `not_found_handling`，避免吞掉 `/gh` 的 404）
- `[observability] enabled = true` → Workers Logs

想用自己的域名，在控制台 Worker → Settings → Domains & Routes 绑定即可，webhook 的 Payload URL 换成你的域名。

### 可选：不用 wrangler 部署（REST 上传）

`npm run build` 产出单文件、**零运行时依赖**的 bundle：

```bash
npm run build          # → dist/worker.mjs（约 37 KB，无 import）
```

`dist/worker.mjs` 可以通过 Cloudflare Workers REST API 上传：
`PUT /accounts/{account_id}/workers/scripts/{script_name}`（`Content-Type: application/javascript`），再单独配好 D1 binding、cron 和 secrets。

不接触 Cloudflare 凭据也可以先验证 bundle 能过 wrangler 校验：

```bash
npm run deploy:dry-run # wrangler deploy --dry-run --outdir .wrangler-dry
```

## 5. GitHub 侧配置

Payload URL 统一是 `https://<你的 Worker 域名>/gh`（不是 `/`，根路径 `/` 是管理页；管理页「GitHub 接入 → Webhook」里也会显示只读的 Payload URL 和「复制」按钮）。`Content type` 必须选 `application/json`（Worker 对**原始 body 字节**验签，`application/x-www-form-urlencoded` 会验签失败）。Secret 填和 Worker 的 `GITHUB_WEBHOOK_SECRET`（或管理页存进 D1 的 `github_webhook_secret`）**完全相同**的值。

### 5.1 仓库级 webhook（单个仓库）

1. 打开仓库 → **Settings** → **Webhooks** → **Add webhook**。
2. **Payload URL**：`https://<host>/gh`（例如 `https://notify-router.example.workers.dev/gh`）。
3. **Content type**：`application/json`。
4. **Secret**：与 `GITHUB_WEBHOOK_SECRET` 相同的值。
5. **SSL verification**：Enable SSL verification（保持开启）。
6. **Which events would you like to trigger this webhook?** 选 **Let me select individual events**，勾上规则里用到的（例如 `Pull requests`、`Pull request reviews`、`Issues`、`Workflow runs`、`Pushes`、`Releases`、`Issue comments`）。GitHub 只推送勾选的事件；规则里写了没勾的事件永远不会触发。
7. **Active** 勾上 → **Add webhook**。

GitHub 保存后立刻发一个 `ping`，Worker 回 `200 {"status":"pong"}`（`ping` 不碰数据库，也不需要 `ROUTES_JSON` 正确）。在 webhook 的 **Recent Deliveries** 里应看到 200。

### 5.2 组织级 webhook（整个组织，需要组织 owner）

1. 打开组织页 → **Settings** → **Webhooks** → **Add webhook**。
2. 字段和仓库级一样：**Payload URL** `https://<host>/gh`、**Content type** `application/json`、**Secret** = `GITHUB_WEBHOOK_SECRET`、**SSL verification** 开启。
3. **Which events** 同样按需勾选（组织级 webhook 会对组织下**所有仓库**投递勾选的事件，包括以后新建的仓库）。
4. **Active** 勾上 → **Add webhook**。

组织级 webhook 会对所有仓库都发请求，所以一定要在 `ROUTES_JSON` 里用 `match.repo` 圈定范围（例如 `"repo": ["niuda-dev-hub/*"]` 或具体仓库名），否则别的仓库的事件也会被当成 `*` 规则命中。Worker 不区分仓库级/组织级 webhook，只看 `X-GitHub-Event`、`X-GitHub-Delivery`、`X-Hub-Signature-256` 和载荷里的 `repository.full_name`。

## 6. 部署后验证清单

按顺序做，全部通过再算部署完成。

### 6.0 管理页

打开 `https://<host>/` 应看到中文管理页；填 `ADMIN_TOKEN` 后点「加载配置」应显示配置来源与仓库卡片（刚部署、D1 还没导配置时来源显示 `secret 回落（ROUTES_JSON）`，按 [3.4](#34-把现有-routes_json-导进-d1) 导入后显示 D1）。在「GitHub 接入」填 GitHub token 点「保存并验证」应显示已连接 `<login>`、权限和仓库数；「GitHub 接入 → Webhook」区显示 Payload URL（`<origin>/gh`）、可生成/保存 Secret 并显示尾号；「飞书接入」填 App ID / App Secret 点「保存并验证」应显示「已连接 `<app_id>` · secret 尾号 xxxx」并刷新下方群下拉；折叠的「高级模式」仍有整份 JSON 与历史版本。

### 6.1 健康检查

```bash
curl -sS https://<host>/health
# {"ok":true,"service":"notify-router"}
```

### 6.2 带签名的测试请求（新 secret 场景可直接跑）

把 `<host>` 和 `SECRET` 换成你自己的。脚本只依赖 `curl` + `openssl`；`printf '%s'` 保证签名和发送的字节完全一致：

```bash
HOST='https://notify-router.example.workers.dev'
SECRET='替换成你的 GITHUB_WEBHOOK_SECRET'
BODY='{"zen":"Keep it logically awesome.","hook_id":1}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"

curl -sS -X POST "$HOST/gh" \
  -H 'Content-Type: application/json' \
  -H 'X-GitHub-Event: ping' \
  -H "X-GitHub-Delivery: test-$(date +%s)" \
  -H "X-Hub-Signature-256: $SIG" \
  --data-binary "$BODY"
# 期望：{"status":"pong"}
```

再发一条真实事件的投递（会走路由 → outbox）。把 `repository.full_name` 改成你 `ROUTES_JSON` 里能命中的仓库：

```bash
HOST='https://notify-router.example.workers.dev'
SECRET='替换成你的 GITHUB_WEBHOOK_SECRET'
BODY='{"action":"opened","repository":{"full_name":"example-org/example-repo"},"sender":{"login":"octocat"}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"

curl -sS -X POST "$HOST/gh" \
  -H 'Content-Type: application/json' \
  -H 'X-GitHub-Event: issues' \
  -H "X-GitHub-Delivery: test-$(date +%s)-issues" \
  -H "X-Hub-Signature-256: $SIG" \
  --data-binary "$BODY"
# 期望：{"status":"accepted","delivery_id":"test-…-issues"}
# 同一个 X-GitHub-Delivery 再发一次 → {"status":"duplicate","delivery_id":"…"}
```

签名不对会回 `401 {"error":"invalid_signature"}`，且不写任何表。

### 6.3 看 D1 里的投递与 outbox

```bash
npx wrangler d1 execute notify-router --remote \
  --command "SELECT delivery_id, event, action, repo, received_at FROM deliveries ORDER BY received_at DESC LIMIT 10"

npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, status, attempts, last_error, next_attempt_at FROM outbox ORDER BY id DESC LIMIT 10"
```

- `deliveries` 里应有你刚发的 `test-…` 行。
- `outbox` 里每个命中的规则 × 渠道一行：发送成功是 `status = sent`、`attempts = 1`、`last_error = NULL`；失败是 `failed`（带退避时间）或 `dead`（`last_error` 里有原因）。
- 一条都没命中规则时 `outbox` 为空，这是正常的（说明规则没匹配上，检查 `match.repo` / `event` / `action` / `filters`）。

### 6.4 在 GitHub 侧确认 `ping` → `pong`

webhook 的 **Recent Deliveries** 里点开 `ping` 投递，响应应为 `200`、body `{"status":"pong"}`。之后每次真实事件都应看到 `200` 且 body 为 `{"status":"accepted","delivery_id":"…"}`。

### 6.5 本地检查（可选）

```bash
npm test               # vitest：签名、路由、@ 人、渲染、outbox、渠道
npm run typecheck      # tsc --noEmit
npm run build          # 单文件 dist/worker.mjs
npm run deploy:dry-run # wrangler dry run，不需要 Cloudflare 凭据

# 本地起一个带本地 D1 的 Worker
npx wrangler d1 migrations apply notify-router --local
npx wrangler dev       # 本地 secrets 放 .dev.vars（已在 .gitignore 里）
```

## 7. 升级与回滚

### 7.1 升级

```bash
git fetch origin && git checkout main && git pull --ff-only
npm ci
npx wrangler d1 migrations apply notify-router --remote   # 有新迁移才会应用
npx wrangler deploy
```

`npm ci` 按 `package-lock.json` 装依赖。迁移是追加式的（`0001` → `0002` → `0003` → `0004`），重复执行 `migrations apply` 只会应用还没应用过的文件。

### 7.2 查看与回滚

```bash
npx wrangler deployments list          # 最近 10 次部署（含 version id、时间、消息）
npx wrangler deployments status        # 当前线上版本
npx wrangler rollback <version-id>     # 回滚到指定 version id
npx wrangler rollback                  # 不带参数时自动选上一个稳定版本，交互确认后回滚
```

回滚只回滚 Worker 代码，**不回滚 D1 迁移**。迁移都是建表/加表，旧代码会忽略新表，所以代码回滚是安全的；反过来，如果新代码依赖新表，别只回滚代码就以为回到了旧状态（表还在，只是旧代码不用）。

## 8. 排障

### 8.1 `401 {"error":"invalid_signature"}`

验签失败。按顺序排查：

1. GitHub webhook 的 **Secret** 和 Worker 验签用的 secret 不一致（验签 secret 取 D1 settings `github_webhook_secret`，没存时回落 `GITHUB_WEBHOOK_SECRET`；改了 secret 后 GitHub 那边也要同步改）。
2. **Content type** 不是 `application/json`。Worker 对原始 body 字节验签，表单编码会变字节。
3. 请求没有 `X-Hub-Signature-256` 头，或格式不是 `sha256=<64 位小写 hex>`。
4. 中间有代理/WAF/网关改了 body 或去掉了头。
5. 自己用 curl 测时：`--data-binary` 不要用 `--data`（会去掉换行），签名用的字符串和发送的 body 必须逐字节一致。

### 8.2 secret 太大（5.1 kB，错误 10054）

`wrangler secret put ROUTES_JSON` 或 `wrangler deploy` 报 `code: 10054` / `exceeds the limit of 5.1 kB`。这是 `ROUTES_JSON` 回落路径的限制；把配置导进 D1 后就不再受限（见 [3.4](#34-把现有-routes_json-导进-d1)）。如果还要用回落，把 JSON 压成单行（`jq -c .`）并精简规则，见 [3.3](#33-routes_json-的-51-kb-上限已不再受限--配置存-d1)。

### 8.3 `outbox` 行 `dead`

`attempts` 达到 `OUTBOX_MAX_ATTEMPTS`（默认 5）后标 `dead`，不再重试。先看 `last_error`：

```bash
npx wrangler d1 execute notify-router --remote \
  --command "SELECT id, delivery_id, channel, target, status, attempts, last_error, created_at FROM outbox WHERE status = 'dead' ORDER BY id DESC LIMIT 20"
```

常见 `last_error` 与处理：

| `last_error` 关键字 | 原因 | 处理 |
| --- | --- | --- |
| `feishu channel is not configured` / `telegram channel is not configured` | 缺对应渠道的 secret | 补 secret（`secret put` 会立刻生效） |
| `feishu token error` / `feishu send error` | App ID/Secret 错、应用没权限、群 id 不对、机器人不在群里 | 核对 `FEISHU_APP_ID`/`FEISHU_APP_SECRET`、chat_id、应用可见范围 |
| `telegram send error` | bot token 错、chat_id 不对、bot 没被拉进群 | 核对 `TELEGRAM_BOT_TOKEN` 与 chat id |
| `webhook send error: HTTP 4xx/5xx` | 下游地址错或返回非 2xx | 修下游，或改 `target` |

修好后可以把 `dead` 行重新排进重试队列（改成 `failed` 且 `attempts = 0`，`next_attempt_at` 设为当前时间，下一次 cron 会重试）：

```bash
npx wrangler d1 execute notify-router --remote \
  --command "UPDATE outbox SET status = 'failed', attempts = 0, last_error = NULL, next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 123"
```

（`123` 换成要重试的 `id`。也可以不重试，直接在飞书/Telegram 里手动补发。）

### 8.4 cron 没跑（outbox 一直 `failed` / `pending` 不动）

- `wrangler.toml` 里 `[triggers] crons = ["*/5 * * * *"]` 还在吗？部署时有没有被覆盖？
- Cloudflare 控制台 Worker → Settings → Trigger Events → Cron Triggers 应有一条 `*/5 * * * *`。
- `scheduled()` 每次最多处理 100 条到期行（`status IN ('pending','failed') AND next_attempt_at <= now`）。积压超过 100 条时下一轮继续。
- 失败行有指数退避（`60s × 2^(attempts-1)`，封顶 1 小时），刚失败的行要等到 `next_attempt_at` 才会被重试，不是立刻。
- 看日志：`npx wrangler tail`（或控制台 Workers Logs，`[observability] enabled = true`）。每次 cron 会打一行 `notify-router: outbox retry {"attempted":…,"sent":…,"failed":…,"dead":…}`。
- 手动触发一次本地 scheduled 事件（仅本地调试）：`npx wrangler dev --test-scheduled` 后访问 `http://localhost:8787/__scheduled?cron=*/5+*+*+*+*`。

### 8.5 `workers.dev` 偶发 TLS 抖动 / 连接失败

`*.workers.dev` 偶尔会出现 TLS 握手失败或连接被重置，GitHub 的 webhook 投递里会显示失败。GitHub **不会**自动重发失败投递，但可以在 webhook 的 **Recent Deliveries** 里点 **Redeliver**（3 天内的投递可重发）。

重发时 `X-GitHub-Delivery` 和原投递**相同**，所以：

- 原投递根本没到达 Worker → 这次会被正常处理（`accepted`）。
- 原投递已到达并入库 → 这次回 `{"status":"duplicate"}`，不会重复通知，安全。

如果抖动频繁，给 Worker 绑定自己的域名（走 Cloudflare 边缘，不依赖 workers.dev）会稳一些。

### 8.6 其它响应码

| 响应 | 含义 |
| --- | --- |
| `400 {"error":"missing_event"}` | 缺 `X-GitHub-Event` 头 |
| `400 {"error":"missing_delivery"}` | 缺 `X-GitHub-Delivery` 头 |
| `400 {"error":"invalid_json"}` | body 不是合法 JSON |
| `404 {"error":"not_found"}` | 路径或方法不对（`POST /gh`、`GET /health`、`/api/*` 由 Worker 处理，其余交给 `ASSETS` 静态资源） |
| `503 {"error":"admin_token_not_configured"}` | 没配 `ADMIN_TOKEN`，所有 `/api/*` 都回这个 |
| `401 {"error":"unauthorized"}` | 管理 API 缺 `Authorization: Bearer <ADMIN_TOKEN>` 或 token 不对 |
| `400 {"error":"invalid_config","message":"…"}` | `PUT /api/config` 的 `config` 没通过校验（`message` 带字段路径），没有落库 |
| `400 {"error":"invalid_body"}` | `PUT /api/config` 的 body 不是合法 JSON / 不是对象 / 缺 `config` |
| `400 {"error":"invalid_limit"}` | `GET /api/revisions` 的 `limit` 不是 1–100 的整数 |
| `500 {"error":"webhook_secret_not_configured"}` | D1 `settings.github_webhook_secret` 和 env `GITHUB_WEBHOOK_SECRET` 都没配 |
| `400 {"error":"invalid_feishu_credentials","message":"…"}` | `PUT /api/feishu/credentials` 缺字段或飞书验证失败（未落库） |
| `400 {"error":"invalid_webhook_secret","message":"…"}` | `PUT /api/github/webhook-secret` 的 secret 去空白后不足 16 字符（未落库） |
| `500 {"error":"storage_unavailable"}` | D1 写 `deliveries` 失败（binding 错、库被删、配额） |
| 200 `accepted` 但没通知 | 规则没命中；或配置非法（D1 行或 `ROUTES_JSON` 没通过校验，日志里有 `notify-router: delivery processing failed` + `invalid config: …` / `invalid ROUTES_JSON: …` 带字段路径）；或渠道发送失败留在 outbox（见 8.3） |
