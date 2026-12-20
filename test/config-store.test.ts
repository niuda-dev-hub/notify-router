import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/d1";
import { makeEnv, TEST_ROUTES } from "./helpers/fixtures";
import { loadConfig, UPSERT_CONFIG_SQL } from "../src/config-store";
import { parseConfigObject } from "../src/config";

describe("migration 0003_config", () => {
  it("creates config and config_revisions tables", async () => {
    const db = createTestDb();
    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>();
    const names = tables.results.map((r) => r.name);
    expect(names).toContain("config");
    expect(names).toContain("config_revisions");

    const configCols = await db.prepare("PRAGMA table_info(config)").all<{ name: string }>();
    expect(configCols.results.map((c) => c.name)).toEqual(["id", "json", "updated_at"]);

    const revCols = await db.prepare("PRAGMA table_info(config_revisions)").all<{ name: string }>();
    expect(revCols.results.map((c) => c.name)).toEqual(["id", "json", "note", "created_at"]);
  });

  it("allows only the single config row id = 1", async () => {
    const db = createTestDb();
    const insert = (id: number) =>
      db
        .prepare("INSERT INTO config (id, json, updated_at) VALUES (?, ?, ?)")
        .bind(id, JSON.stringify({ routes: [] }), "2026-01-01T00:00:00.000Z")
        .run();

    await insert(1);
    await expect(insert(2)).rejects.toThrow(/CHECK|constraint/i);

    const rows = await db.prepare("SELECT * FROM config").all<any>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].id).toBe(1);
  });
});

describe("loadConfig", () => {
  it("returns source 'd1' when the config table has a row", async () => {
    const env = makeEnv();
    const config = parseConfigObject(TEST_ROUTES);
    const updatedAt = "2026-01-02T03:04:05.000Z";
    await env.DB.prepare(UPSERT_CONFIG_SQL).bind(JSON.stringify(config), updatedAt).run();

    const loaded = await loadConfig(env, env.DB);
    expect(loaded.source).toBe("d1");
    expect(loaded.updatedAt).toBe(updatedAt);
    expect(loaded.config.routes).toHaveLength(2);
    expect(loaded.config.routes[0].channels[0].target).toBe("oc_test_chat");
  });

  it("falls back to ROUTES_JSON with source 'secret' when D1 has no row", async () => {
    const env = makeEnv();
    const loaded = await loadConfig(env, env.DB);
    expect(loaded.source).toBe("secret");
    expect(loaded.updatedAt).toBeNull();
    expect(loaded.config.routes).toHaveLength(2);
  });

  it("throws when neither D1 nor ROUTES_JSON provides a config", async () => {
    const env = makeEnv({ ROUTES_JSON: "" });
    await expect(loadConfig(env, env.DB)).rejects.toThrow(/invalid ROUTES_JSON: ROUTES_JSON is empty/);
  });
});
