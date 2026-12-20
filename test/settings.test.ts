import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/d1";
import { GITHUB_TOKEN_KEY, getSetting, setSetting } from "../src/settings";
import type { Env } from "../src/types";

describe("migration 0004 settings table and settings helpers", () => {
  it("creates the settings table with key/value/updated_at and a key primary key", async () => {
    const db = createTestDb();
    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
      .all<{ name: string }>();
    expect(tables.results.map((r) => r.name)).toEqual(["settings"]);

    const columns = await db
      .prepare("PRAGMA table_info(settings)")
      .all<{ name: string; notnull: number; pk: number }>();
    expect(columns.results.map((c) => c.name)).toEqual(["key", "value", "updated_at"]);
    expect(columns.results.filter((c) => c.pk > 0).map((c) => c.name)).toEqual(["key"]);
    expect(columns.results.find((c) => c.name === "value")?.notnull).toBe(1);
    expect(columns.results.find((c) => c.name === "updated_at")?.notnull).toBe(1);
  });

  it("reads and upserts settings values through the helpers", async () => {
    const env = { DB: createTestDb() } as unknown as Env;
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBeNull();

    const firstUpdatedAt = await setSetting(env, GITHUB_TOKEN_KEY, "first-value");
    expect(typeof firstUpdatedAt).toBe("string");
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBe("first-value");

    await setSetting(env, GITHUB_TOKEN_KEY, "second-value");
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBe("second-value");
    const rows = await env.DB.prepare("SELECT * FROM settings").all<any>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].key).toBe(GITHUB_TOKEN_KEY);
    expect(rows.results[0].value).toBe("second-value");
    expect(typeof rows.results[0].updated_at).toBe("string");
  });

  it("rejects duplicate keys on raw insert (PRIMARY KEY constraint)", async () => {
    const db = createTestDb();
    const insert = () =>
      db
        .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
        .bind("github_token", "v", "2026-01-01T00:00:00.000Z")
        .run();
    await insert();
    await expect(insert()).rejects.toThrow(/UNIQUE|PRIMARY/i);
  });
});
