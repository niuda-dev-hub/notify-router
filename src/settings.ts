/**
 * Admin settings key-value store (D1 `settings` table, migration 0004).
 */
import type { Env } from "./types";

export const GITHUB_TOKEN_KEY = "github_token";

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
