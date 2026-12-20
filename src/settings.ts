/**
 * Admin settings key-value store (D1 `settings` table, migration 0004).
 */
import type { Env } from "./types";

export const GITHUB_TOKEN_KEY = "github_token";
export const GITHUB_WEBHOOK_SECRET_KEY = "github_webhook_secret";
export const FEISHU_APP_ID_KEY = "feishu_app_id";
export const FEISHU_APP_SECRET_KEY = "feishu_app_secret";

export const SELECT_SETTING_SQL = "SELECT value FROM settings WHERE key = ?";

export const UPSERT_SETTING_SQL =
  "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) " +
  "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at";

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare(SELECT_SETTING_SQL).bind(key).first<{ value: string }>();
  return row && typeof row.value === "string" ? row.value : null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<string> {
  const updatedAt = new Date().toISOString();
  await env.DB.prepare(UPSERT_SETTING_SQL).bind(key, value, updatedAt).run();
  return updatedAt;
}

/** Upsert several settings atomically (one D1 batch, same updated_at). */
export async function setSettings(env: Env, entries: Array<[string, string]>): Promise<string> {
  const updatedAt = new Date().toISOString();
  const statements = entries.map(([key, value]) =>
    env.DB.prepare(UPSERT_SETTING_SQL).bind(key, value, updatedAt),
  );
  await env.DB.batch(statements);
  return updatedAt;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  /** Where the effective credentials came from: D1 `settings` or the Worker env fallback. */
  source: "settings" | "env";
}

/**
 * Effective Feishu app credentials: D1 `settings` first, Worker env
 * (`FEISHU_APP_ID` / `FEISHU_APP_SECRET`) as the fallback for older deployments.
 * Both values must come from the same source; returns null when neither is configured.
 */
export async function resolveFeishuCredentials(env: Env): Promise<FeishuCredentials | null> {
  const storedId = await getSetting(env, FEISHU_APP_ID_KEY);
  const storedSecret = await getSetting(env, FEISHU_APP_SECRET_KEY);
  if (storedId && storedSecret) {
    return { appId: storedId, appSecret: storedSecret, source: "settings" };
  }
  if (env.FEISHU_APP_ID && env.FEISHU_APP_SECRET) {
    return { appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET, source: "env" };
  }
  return null;
}

/**
 * Effective GitHub webhook HMAC secret: D1 `settings` first, Worker env
 * (`GITHUB_WEBHOOK_SECRET`) as the fallback. Returns null when neither is set.
 */
export async function resolveGithubWebhookSecret(env: Env): Promise<string | null> {
  const stored = await getSetting(env, GITHUB_WEBHOOK_SECRET_KEY);
  if (stored) return stored;
  const fromEnv = env.GITHUB_WEBHOOK_SECRET;
  return typeof fromEnv === "string" && fromEnv.length > 0 ? fromEnv : null;
}
