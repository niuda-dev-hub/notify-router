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
