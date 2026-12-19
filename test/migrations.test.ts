import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/d1";

describe("migrations", () => {
  it("applies 0001 and 0002 (deliveries, outbox, thread_anchors) in the node:sqlite shim", async () => {
    const db = createTestDb();
    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>();
    const names = tables.results.map((r) => r.name);
    expect(names).toContain("deliveries");
    expect(names).toContain("outbox");
    expect(names).toContain("thread_anchors");

    const columns = await db.prepare("PRAGMA table_info(thread_anchors)").all<{
      name: string;
      pk: number;
    }>();
    expect(columns.results.map((c) => c.name)).toEqual([
      "channel",
      "target",
      "thread_key",
      "root_message_id",
      "created_at",
      "updated_at",
    ]);
    expect(columns.results.filter((c) => c.pk > 0).map((c) => c.name)).toEqual([
      "channel",
      "target",
      "thread_key",
    ]);
  });

  it("enforces the (channel, target, thread_key) primary key", async () => {
    const db = createTestDb();
    const insert = (root: string) =>
      db
        .prepare(
          "INSERT INTO thread_anchors (channel, target, thread_key, root_message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind("feishu", "oc_chat", "owner/repo", root, "t0", "t0")
        .run();

    await insert("om_1");
    await expect(insert("om_2")).rejects.toThrow(/UNIQUE/i);

    const rows = await db.prepare("SELECT * FROM thread_anchors").all<any>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].root_message_id).toBe("om_1");
  });
});
