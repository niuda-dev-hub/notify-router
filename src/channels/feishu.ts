/**
 * Feishu (Lark) self-built app channel.
 *
 * - tenant_access_token is fetched with the effective Feishu app credentials
 *   (D1 `settings` first, `FEISHU_APP_ID` / `FEISHU_APP_SECRET` env fallback)
 *   and cached in module scope until shortly before its expiry. The cache key
 *   includes a digest of the app secret so rotating the secret for the same
 *   app id never reuses an old token.
 * - Messages are sent as `post` (rich text) so that mentions are REAL `at`
 *   elements: {"tag":"at","user_id":"ou_…","user_name":"…"} — never a plain
 *   "@name" string inside text.
 */
import type { Channel, Env, NotifyMessage, MentionEntry } from "../types";
import {
  deleteThreadAnchor,
  getThreadAnchor,
  upsertThreadAnchor,
  type ThreadAnchorRow,
} from "../db";
import { resolveFeishuCredentials } from "../settings";

const API_BASE = "https://open.feishu.cn/open-apis";
const TOKEN_URL = `${API_BASE}/auth/v3/tenant_access_token/internal`;
const MESSAGE_URL = `${API_BASE}/im/v1/messages?receive_id_type=chat_id`;
const replyUrl = (rootMessageId: string): string =>
  `${API_BASE}/im/v1/messages/${encodeURIComponent(rootMessageId)}/reply`;
const FEISHU_THREAD_CHANNEL = "feishu";
const DEFAULT_TOKEN_TTL_SECONDS = 7200;
const REFRESH_SKEW_MS = 60_000;

interface CachedToken {
  token: string;
  expiresAt: number; // epoch ms
}

const tokenCache = new Map<string, CachedToken>();

/** Test helper: drop cached tokens. */
export function resetFeishuTokenCache(): void {
  tokenCache.clear();
}

/** Short digest of the app secret; keeps tokens for a rotated secret in a separate cache slot. */
async function secretDigest(appSecret: string): Promise<string> {
  const bytes = new TextEncoder().encode(appSecret);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex.slice(0, 16);
}

async function tokenCacheKey(appId: string, appSecret: string): Promise<string> {
  return `${appId}:${await secretDigest(appSecret)}`;
}

/** Drop cached tokens for one app id (all secret digests). */
function dropCachedTokens(appId: string): void {
  const prefix = `${appId}:`;
  for (const key of Array.from(tokenCache.keys())) {
    if (key.startsWith(prefix)) tokenCache.delete(key);
  }
}

/** Exchange app credentials for a fresh tenant token (never reads the cache). */
async function fetchTenantToken(appId: string, appSecret: string, nowMs: number): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error(`feishu token request failed: HTTP ${res.status} (non-JSON response)`);
  }
  if (!res.ok || data.code !== 0 || typeof data.tenant_access_token !== "string") {
    throw new Error(`feishu token error: HTTP ${res.status} code=${data.code ?? "?"} msg=${data.msg ?? "?"}`);
  }
  const ttlSec = Number(data.expire) > 0 ? Number(data.expire) : DEFAULT_TOKEN_TTL_SECONDS;
  tokenCache.set(await tokenCacheKey(appId, appSecret), {
    token: data.tenant_access_token,
    expiresAt: nowMs + ttlSec * 1000,
  });
  return data.tenant_access_token;
}

export async function getTenantToken(appId: string, appSecret: string, nowMs: number = Date.now()): Promise<string> {
  const cacheKey = await tokenCacheKey(appId, appSecret);
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt - REFRESH_SKEW_MS > nowMs) return cached.token;
  return fetchTenantToken(appId, appSecret, nowMs);
}

/**
 * Validate candidate Feishu app credentials with live API calls: exchange them
 * for a tenant token (cache bypassed) and list one chat. Returns the tenant
 * token on success; throws an Error carrying Feishu's message on failure.
 */
export async function verifyFeishuCredentials(appId: string, appSecret: string): Promise<string> {
  dropCachedTokens(appId);
  const token = await fetchTenantToken(appId, appSecret, Date.now());
  const res = await fetch(`${API_BASE}/im/v1/chats?page_size=1`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error(`feishu chats request failed: HTTP ${res.status} (non-JSON response)`);
  }
  if (!res.ok || data?.code !== 0) {
    throw new Error(`feishu chats error: HTTP ${res.status} code=${data?.code ?? "?"} msg=${data?.msg ?? "?"}`);
  }
  return token;
}

/** Live tenant-token check for status endpoints; never returns the token. */
export async function checkTenantToken(appId: string, appSecret: string): Promise<void> {
  try {
    await fetchTenantToken(appId, appSecret, Date.now());
  } catch (err) {
    // Credentials rejected: drop any cached token for this app so sends stop using stale ones.
    dropCachedTokens(appId);
    throw err;
  }
}

export type FeishuPostElement =
  | { tag: "text"; text: string }
  | { tag: "a"; text: string; href: string }
  | { tag: "at"; user_id: string; user_name: string };

export interface FeishuPostBody {
  title: string;
  content: FeishuPostElement[][];
}

export function buildFeishuPost(message: NotifyMessage): FeishuPostBody {
  const content: FeishuPostElement[][] = [[{ tag: "text", text: message.title }]];
  for (const line of message.lines) {
    content.push([{ tag: "text", text: line }]);
  }
  if (message.url) {
    content.push([{ tag: "a", text: message.url, href: message.url }]);
  }
  if (message.mentions.length > 0) {
    const row: FeishuPostElement[] = [];
    message.mentions.forEach((m: MentionEntry, i: number) => {
      if (i > 0) row.push({ tag: "text", text: " " });
      row.push({ tag: "at", user_id: m.id, user_name: m.name });
    });
    content.push(row);
  }
  return { title: message.title, content };
}

/** POST JSON to a Feishu API endpoint and return the parsed response; throws on error. */
async function postFeishuJson(url: string, token: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error(`feishu send failed: HTTP ${res.status} (non-JSON response)`);
  }
  if (!res.ok || data.code !== 0) {
    throw new Error(`feishu send error: HTTP ${res.status} code=${data.code ?? "?"} msg=${data.msg ?? "?"}`);
  }
  return data;
}

export function feishuChannel(env: Env): Channel {
  return {
    type: "feishu",
    async send(target: string, message: NotifyMessage): Promise<void> {
      const creds = await resolveFeishuCredentials(env);
      if (!creds) {
        throw new Error("feishu channel is not configured: set FEISHU_APP_ID and FEISHU_APP_SECRET");
      }
      const { appId, appSecret } = creds;
      const token = await getTenantToken(appId, appSecret);
      const post = buildFeishuPost(message);
      const content = JSON.stringify({ zh_cn: post, en_us: post });
      const needsAction = message.needsAction === true;
      const repoPart = typeof message.repo === "string" ? message.repo.trim() : "";
      // One topic per Issue/PR: any event carrying a number goes under `<repo>#<number>`,
      // even when it needs action (ready_for_review, dismissed review, CI failure).
      const numberPart =
        typeof message.topicNumber === "number" && Number.isInteger(message.topicNumber) && message.topicNumber > 0
          ? String(message.topicNumber)
          : "";
      const kindPart =
        !needsAction && typeof message.threadKind === "string" ? message.threadKind.trim() : "";
      const threadKey = repoPart && numberPart
        ? `${repoPart}#${numberPart}`
        : repoPart && kindPart
          ? `${repoPart}#${kindPart}`
          : "";
      const db = env.DB;

      let anchor: ThreadAnchorRow | null = null;
      if (threadKey) {
        try {
          anchor = await getThreadAnchor(db, FEISHU_THREAD_CHANNEL, target, threadKey);
        } catch (err) {
          console.error("notify-router: feishu thread anchor lookup failed", {
            target,
            threadKey,
            error: String(err),
          });
        }
      }

      if (anchor) {
        try {
          await postFeishuJson(replyUrl(anchor.root_message_id), token, {
            msg_type: "post",
            content,
            reply_in_thread: true,
          });
          return;
        } catch (err) {
          console.error("notify-router: feishu thread reply failed, falling back to new root", {
            target,
            threadKey,
            rootMessageId: anchor.root_message_id,
            error: String(err),
          });
          try {
            await deleteThreadAnchor(db, FEISHU_THREAD_CHANNEL, target, threadKey);
          } catch (deleteErr) {
            console.error("notify-router: feishu thread anchor delete failed", {
              target,
              threadKey,
              error: String(deleteErr),
            });
          }
          // Fall through once: send a new root message below.
        }
      }

      const data = await postFeishuJson(MESSAGE_URL, token, {
        receive_id: target,
        msg_type: "post",
        content,
      });
      const rootMessageId =
        typeof data?.data?.message_id === "string" ? (data.data.message_id as string) : "";
      if (threadKey && rootMessageId) {
        try {
          await upsertThreadAnchor(db, FEISHU_THREAD_CHANNEL, target, threadKey, rootMessageId);
        } catch (err) {
          // Never fail a successful send over anchor bookkeeping: the outbox would retry and duplicate.
          console.error("notify-router: feishu thread anchor save failed", {
            target,
            threadKey,
            rootMessageId,
            error: String(err),
          });
        }
      }
    },
  };
}
