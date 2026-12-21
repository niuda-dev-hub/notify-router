/**
 * Admin API: /api/config, /api/revisions, /api/revisions/{id}.
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` (constant-time compare).
 */
import type { Env } from "./types";
import { parseConfigObject } from "./config";
import { timingSafeEqual } from "./signature";
import {
  GET_CONFIG_REVISION_SQL,
  INSERT_CONFIG_REVISION_SQL,
  InvalidStoredConfigError,
  LIST_CONFIG_REVISIONS_SQL,
  UPSERT_CONFIG_SQL,
  loadConfig,
  type ConfigRevisionRow,
} from "./config-store";
import { getSetting, setSetting, setSettings, GITHUB_TOKEN_KEY, GITHUB_WEBHOOK_SECRET_KEY, FEISHU_APP_ID_KEY, FEISHU_APP_SECRET_KEY, resolveFeishuCredentials } from "./settings";
import {
  GithubAuthError,
  checkGithubToken,
  fetchGithubLabels,
  fetchGithubRepos,
  maskLast4,
  redactToken,
  validateGithubToken,
} from "./github";
import { checkTenantToken, getTenantToken, verifyFeishuCredentials } from "./channels/feishu";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

export const DEFAULT_REVISIONS_LIMIT = 20;
export const MAX_REVISIONS_LIMIT = 100;

/** Verify the bearer token; returns an error Response or null when authorized. */
function checkAuth(request: Request, env: Env): Response | null {
  const expected = env.ADMIN_TOKEN;
  if (typeof expected !== "string" || expected.trim().length === 0) {
    return json({ error: "admin_token_not_configured" }, 503);
  }
  const header = request.headers.get("Authorization");
  if (!header) return json({ error: "unauthorized" }, 401);
  const match = /^Bearer (.+)$/.exec(header);
  if (!match) return json({ error: "unauthorized" }, 401);
  const provided = match[1];
  if (provided.length !== expected.length) return json({ error: "unauthorized" }, 401);
  if (!timingSafeEqual(provided, expected)) return json({ error: "unauthorized" }, 401);
  return null;
}

function parseLimit(raw: string | null): number | null {
  if (raw === null || raw === "") return DEFAULT_REVISIONS_LIMIT;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_REVISIONS_LIMIT) return null;
  return n;
}

async function getConfig(env: Env): Promise<Response> {
  try {
    const loaded = await loadConfig(env, env.DB);
    return json({
      config: loaded.config,
      source: loaded.source,
      updated_at: loaded.updatedAt,
    });
  } catch (err) {
    if (err instanceof InvalidStoredConfigError) {
      return json({ error: "invalid_stored_config", message: err.message }, 500);
    }
    throw err;
  }
}

async function putConfig(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid_body" }, 400);
  }
  const obj = body as Record<string, unknown>;
  if (obj.config === undefined || obj.config === null) {
    return json({ error: "invalid_body" }, 400);
  }
  const noteRaw = obj.note;
  if (noteRaw !== undefined && noteRaw !== null && typeof noteRaw !== "string") {
    return json({ error: "invalid_body" }, 400);
  }
  const note = typeof noteRaw === "string" ? noteRaw : null;

  let config;
  try {
    config = parseConfigObject(obj.config);
  } catch (err) {
    return json({ error: "invalid_config", message: err instanceof Error ? err.message : String(err) }, 400);
  }

  const updatedAt = new Date().toISOString();
  const serialized = JSON.stringify(config);
  await env.DB.batch([
    env.DB.prepare(INSERT_CONFIG_REVISION_SQL).bind(serialized, note, updatedAt),
    env.DB.prepare(UPSERT_CONFIG_SQL).bind(serialized, updatedAt),
  ]);

  return json({ ok: true, updated_at: updatedAt, routes: config.routes.length }, 200);
}

async function listRevisions(url: URL, env: Env): Promise<Response> {
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return json({ error: "invalid_limit" }, 400);
  const res = await env.DB.prepare(LIST_CONFIG_REVISIONS_SQL).bind(limit).all<ConfigRevisionRow>();
  const rows = res.results ?? [];
  const revisions = rows.map((row) => {
    let routes = 0;
    try {
      const parsed = JSON.parse(row.json) as { routes?: unknown };
      if (Array.isArray(parsed.routes)) routes = parsed.routes.length;
    } catch {
      routes = 0;
    }
    return { id: Number(row.id), created_at: row.created_at, note: row.note, routes };
  });
  return json({ revisions });
}

async function getRevision(idRaw: string, env: Env): Promise<Response> {
  if (!/^\d+$/.test(idRaw)) return json({ error: "not_found" }, 404);
  const id = Number(idRaw);
  const row = await env.DB.prepare(GET_CONFIG_REVISION_SQL).bind(id).first<ConfigRevisionRow>();
  if (!row) return json({ error: "not_found" }, 404);
  let config: unknown;
  try {
    config = parseConfigObject(JSON.parse(row.json));
  } catch (err) {
    return json({ error: "invalid_config", message: err instanceof Error ? err.message : String(err) }, 500);
  }
  return json({ id: Number(row.id), created_at: row.created_at, note: row.note, config });
}

async function putGithubToken(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid_body" }, 400);
  }
  const raw = (body as Record<string, unknown>).token;
  if (typeof raw !== "string") {
    return json({ error: "invalid_body" }, 400);
  }
  if (raw.trim().length === 0) {
    return json({ error: "invalid_github_token", message: "token is required" }, 400);
  }
  const token = raw.trim();
  try {
    const info = await validateGithubToken(token);
    await setSetting(env, GITHUB_TOKEN_KEY, token);
    return json(
      { ok: true, login: info.login, scopes: info.scopes, orgs: info.orgs, last4: maskLast4(token) },
      200,
    );
  } catch (err) {
    if (err instanceof GithubAuthError) {
      return json({ error: "invalid_github_token", message: redactToken(err.message, token) }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return json({ error: "github_unavailable", message: redactToken(message, token) }, 502);
  }
}

async function getGithubStatus(env: Env): Promise<Response> {
  const token = await getSetting(env, GITHUB_TOKEN_KEY);
  const webhookSecret = await getSetting(env, GITHUB_WEBHOOK_SECRET_KEY);
  // Webhook fields reflect the D1-stored secret only; omitted when none is stored
  // (env fallback GITHUB_WEBHOOK_SECRET is never exposed).
  const webhook = webhookSecret
    ? { webhook_secret_configured: true, webhook_secret_last4: maskLast4(webhookSecret) }
    : {};
  if (!token) return json({ configured: false, valid: false, ...webhook }, 200);
  const last4 = maskLast4(token);
  try {
    const info = await checkGithubToken(token);
    return json(
      { configured: true, valid: true, login: info.login, scopes: info.scopes, last4, ...webhook },
      200,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ configured: true, valid: false, last4, message: redactToken(message, token), ...webhook }, 200);
  }
}

async function putGithubWebhookSecret(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid_body" }, 400);
  }
  const raw = (body as Record<string, unknown>).secret;
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return json({ error: "invalid_body" }, 400);
  }
  const secret = typeof raw === "string" ? raw.trim() : "";
  if (secret.length < 16) {
    return json(
      { error: "invalid_webhook_secret", message: "secret must be at least 16 characters" },
      400,
    );
  }
  await setSetting(env, GITHUB_WEBHOOK_SECRET_KEY, secret);
  return json({ ok: true, secret_last4: maskLast4(secret) }, 200);
}

async function getGithubRepos(env: Env): Promise<Response> {
  const token = await getSetting(env, GITHUB_TOKEN_KEY);
  if (!token) return json({ error: "github_token_not_configured" }, 400);
  try {
    const repos = await fetchGithubRepos(token);
    return json({ repos }, 200);
  } catch (err) {
    if (err instanceof GithubAuthError) {
      return json({ error: "invalid_github_token", message: redactToken(err.message, token) }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return json({ error: "github_unavailable", message: redactToken(message, token) }, 502);
  }
}

async function getFeishuChats(env: Env): Promise<Response> {
  const creds = await resolveFeishuCredentials(env);
  if (!creds) {
    return json({ chats: [], error: "feishu_app_not_configured" }, 200);
  }
  const { appId, appSecret } = creds;
  try {
    const token = await getTenantToken(appId, appSecret);
    const res = await fetch("https://open.feishu.cn/open-apis/im/v1/chats?page_size=100", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    let data: any;
    try {
      data = await res.json();
    } catch {
      return json(
        { chats: [], error: `feishu chats request failed: HTTP ${res.status} (non-JSON response)` },
        200,
      );
    }
    if (!res.ok || data?.code !== 0) {
      return json(
        {
          chats: [],
          error: `feishu chats error: HTTP ${res.status} code=${data?.code ?? "?"} msg=${data?.msg ?? "?"}`,
        },
        200,
      );
    }
    const items = Array.isArray(data?.data?.items) ? data.data.items : [];
    const chats: Array<{ chat_id: string; name: string }> = [];
    for (const item of items) {
      if (!item || typeof item.chat_id !== "string" || !item.chat_id.trim()) continue;
      chats.push({
        chat_id: item.chat_id,
        name: typeof item.name === "string" ? item.name : "",
      });
    }
    return json({ chats }, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ chats: [], error: message }, 200);
  }
}

const FEISHU_API_BASE = "https://open.feishu.cn/open-apis";

async function fetchFeishuPaged(token: string, basePath: string, initialQuery: string): Promise<any[]> {
  const items: any[] = [];
  let pageToken = "";
  for (let page = 0; page < 100; page++) {
    let path = `${basePath}?${initialQuery}`;
    if (pageToken) path += `&page_token=${encodeURIComponent(pageToken)}`;
    const res = await fetch(FEISHU_API_BASE + path, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new Error(`feishu request failed: HTTP ${res.status} (non-JSON response)`);
    }
    if (!res.ok || data?.code !== 0) {
      throw new Error(
        `feishu error: HTTP ${res.status} code=${data?.code ?? "?"} msg=${data?.msg ?? "?"}`,
      );
    }
    const list = Array.isArray(data?.data?.items) ? data.data.items : [];
    for (const item of list) items.push(item);
    if (!data?.data?.has_more) break;
    const next = typeof data?.data?.page_token === "string" ? data.data.page_token : "";
    if (!next) break;
    pageToken = next;
  }
  return items;
}

interface RosterPerson {
  open_id: string;
  name: string;
  kind: "bot" | "user";
  chats: string[];
}

async function getFeishuRoster(env: Env): Promise<Response> {
  const creds = await resolveFeishuCredentials(env);
  if (!creds) {
    return json({ chats: [], people: [], errors: [], error: "feishu_app_not_configured" }, 200);
  }
  const { appId, appSecret } = creds;
  try {
    const token = await getTenantToken(appId, appSecret);
    let chatItems: any[];
    try {
      chatItems = await fetchFeishuPaged(token, "/im/v1/chats", "page_size=100");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json({ chats: [], people: [], errors: [], error: message }, 200);
    }

    const chats: Array<{ chat_id: string; name: string; bots: Array<{ open_id: string; name: string }>; members: Array<{ open_id: string; name: string }> }> = [];
    const errors: Array<{ chat_id: string; message: string }> = [];
    const peopleMap = new Map<string, RosterPerson>();
    const addPerson = (openId: string, name: string, kind: "bot" | "user", chatId: string): void => {
      const existing = peopleMap.get(openId);
      if (!existing) {
        peopleMap.set(openId, { open_id: openId, name, kind, chats: [chatId] });
        return;
      }
      if (existing.kind !== "bot" && kind === "bot") {
        existing.kind = "bot";
        existing.name = name;
      }
      if (!existing.chats.includes(chatId)) existing.chats.push(chatId);
    };

    for (const item of chatItems) {
      if (!item || typeof item.chat_id !== "string" || !item.chat_id.trim()) continue;
      const chatId = item.chat_id;
      const chatName = typeof item.name === "string" ? item.name : "";
      const bots: Array<{ open_id: string; name: string }> = [];
      const members: Array<{ open_id: string; name: string }> = [];

      try {
        const botItems = await fetchFeishuPaged(
          token,
          `/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`,
          "page_size=100",
        );
        for (const b of botItems) {
          if (!b || typeof b.bot_id !== "string" || !b.bot_id.trim()) continue;
          const entry = {
            open_id: b.bot_id,
            name: typeof b.bot_name === "string" ? b.bot_name : "",
          };
          bots.push(entry);
          addPerson(entry.open_id, entry.name, "bot", chatId);
        }
      } catch (err) {
        errors.push({ chat_id: chatId, message: err instanceof Error ? err.message : String(err) });
      }

      try {
        const memberItems = await fetchFeishuPaged(
          token,
          `/im/v1/chats/${encodeURIComponent(chatId)}/members`,
          "member_id_type=open_id&page_size=100",
        );
        for (const m of memberItems) {
          if (!m || typeof m.member_id !== "string" || !m.member_id.trim()) continue;
          const entry = {
            open_id: m.member_id,
            name: typeof m.name === "string" ? m.name : "",
          };
          members.push(entry);
          addPerson(entry.open_id, entry.name, "user", chatId);
        }
      } catch (err) {
        errors.push({ chat_id: chatId, message: err instanceof Error ? err.message : String(err) });
      }

      chats.push({ chat_id: chatId, name: chatName, bots, members });
    }

    return json({ chats, people: Array.from(peopleMap.values()), errors }, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ chats: [], people: [], errors: [], error: message }, 200);
  }
}

async function getGithubLabels(url: URL, env: Env): Promise<Response> {
  const repo = (url.searchParams.get("repo") ?? "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes("..")) {
    return json({ error: "invalid_repo" }, 400);
  }
  const token = await getSetting(env, GITHUB_TOKEN_KEY);
  if (!token) return json({ error: "github_token_not_configured" }, 400);
  try {
    const labels = await fetchGithubLabels(token, repo);
    return json({ repo, labels }, 200);
  } catch (err) {
    if (err instanceof GithubAuthError) {
      return json({ error: "invalid_github_token", message: redactToken(err.message, token) }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return json({ error: "github_unavailable", message: redactToken(message, token) }, 502);
  }
}

async function putFeishuCredentials(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid_body" }, 400);
  }
  const obj = body as Record<string, unknown>;
  const appIdRaw = obj.app_id;
  const appSecretRaw = obj.app_secret;
  if (typeof appIdRaw !== "string" || typeof appSecretRaw !== "string") {
    return json(
      { error: "invalid_feishu_credentials", message: "app_id and app_secret are required" },
      400,
    );
  }
  const appId = appIdRaw.trim();
  const appSecret = appSecretRaw.trim();
  if (!appId || !appSecret) {
    return json(
      { error: "invalid_feishu_credentials", message: "app_id and app_secret are required" },
      400,
    );
  }
  try {
    await verifyFeishuCredentials(appId, appSecret);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ error: "invalid_feishu_credentials", message: redactToken(message, appSecret) }, 400);
  }
  await setSettings(env, [
    [FEISHU_APP_ID_KEY, appId],
    [FEISHU_APP_SECRET_KEY, appSecret],
  ]);
  return json({ ok: true, app_id: appId, secret_last4: maskLast4(appSecret) }, 200);
}

async function getFeishuStatus(env: Env): Promise<Response> {
  const creds = await resolveFeishuCredentials(env);
  if (!creds) return json({ configured: false, valid: false }, 200);
  const { appId, appSecret } = creds;
  const secretLast4 = maskLast4(appSecret);
  try {
    await checkTenantToken(appId, appSecret);
    return json({ configured: true, valid: true, app_id: appId, secret_last4: secretLast4 }, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json(
      { configured: true, valid: false, app_id: appId, secret_last4: secretLast4, message: redactToken(message, appSecret) },
      200,
    );
  }
}

/** Dispatch `/api/*`. Caller guarantees the pathname starts with `/api/`. */
export async function handleApi(request: Request, env: Env): Promise<Response> {
  const denied = checkAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === "/api/config") {
    if (method === "GET") return getConfig(env);
    if (method === "PUT") return putConfig(request, env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/github/token") {
    if (method === "PUT") return putGithubToken(request, env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/github/status") {
    if (method === "GET") return getGithubStatus(env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/github/webhook-secret") {
    if (method === "PUT") return putGithubWebhookSecret(request, env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/github/repos") {
    if (method === "GET") return getGithubRepos(env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/github/labels") {
    if (method === "GET") return getGithubLabels(url, env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/feishu/chats") {
    if (method === "GET") return getFeishuChats(env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/feishu/roster") {
    if (method === "GET") return getFeishuRoster(env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/feishu/credentials") {
    if (method === "PUT") return putFeishuCredentials(request, env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/feishu/status") {
    if (method === "GET") return getFeishuStatus(env);
    return json({ error: "not_found" }, 404);
  }
  if (path === "/api/revisions") {
    if (method === "GET") return listRevisions(url, env);
    return json({ error: "not_found" }, 404);
  }
  const revisionMatch = /^\/api\/revisions\/([^/]+)$/.exec(path);
  if (revisionMatch) {
    if (method === "GET") return getRevision(revisionMatch[1], env);
    return json({ error: "not_found" }, 404);
  }
  return json({ error: "not_found" }, 404);
}
