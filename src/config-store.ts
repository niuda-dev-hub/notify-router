/**
 * Config store: D1 `config` table first, ROUTES_JSON secret as fallback.
 */
import type { Env } from "./types";
import { parseConfig, parseConfigObject, type RouterConfig } from "./config";

export interface LoadedConfig {
  config: RouterConfig;
  source: "d1" | "secret";
  updatedAt: string | null;
}

export const SELECT_CONFIG_SQL = "SELECT json, updated_at FROM config WHERE id = 1";

export const UPSERT_CONFIG_SQL =
  "INSERT INTO config (id, json, updated_at) VALUES (1, ?, ?) " +
  "ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at";

export const INSERT_CONFIG_REVISION_SQL =
  "INSERT INTO config_revisions (json, note, created_at) VALUES (?, ?, ?)";

export const LIST_CONFIG_REVISIONS_SQL =
  "SELECT id, json, note, created_at FROM config_revisions ORDER BY id DESC LIMIT ?";

export const GET_CONFIG_REVISION_SQL =
  "SELECT id, json, note, created_at FROM config_revisions WHERE id = ?";

export interface ConfigRow {
  json: string;
  updated_at: string;
}

export interface ConfigRevisionRow {
  id: number;
  json: string;
  note: string | null;
  created_at: string;
}

/** Thrown when the stored D1 `config` row cannot be parsed or validated. */
export class InvalidStoredConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidStoredConfigError";
  }
}

/** Load the effective config: D1 row when present, else env.ROUTES_JSON, else throw. */
export async function loadConfig(env: Env, db: D1Database): Promise<LoadedConfig> {
  const row = await db.prepare(SELECT_CONFIG_SQL).first<ConfigRow>();
  if (row) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.json);
    } catch (err) {
      throw new InvalidStoredConfigError(
        `stored config is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    try {
      return { config: parseConfigObject(parsed), source: "d1", updatedAt: row.updated_at };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const prefix = "invalid config: ";
      throw new InvalidStoredConfigError(
        `stored config failed validation: ${msg.startsWith(prefix) ? msg.slice(prefix.length) : msg}`,
      );
    }
  }
  return { config: parseConfig(env.ROUTES_JSON), source: "secret", updatedAt: null };
}
