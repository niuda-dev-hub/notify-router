/**
 * Minimal D1 shim over Node's built-in `node:sqlite`, running the real
 * migrations/0001_init.sql so SQL is exercised for real in unit tests.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MIGRATION_PATH = fileURLToPath(new URL("../../migrations/0001_init.sql", import.meta.url).href);

class FakeStatement {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly params: unknown[];

  constructor(db: DatabaseSync, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }

  async first<T = unknown>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.params as any[])) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (column) return (row[column] ?? null) as T;
    return row as T;
  }

  async all<T = unknown>() {
    const results = this.db.prepare(this.sql).all(...(this.params as any[])) as T[];
    return { results, success: true, meta: { changes: 0, last_row_id: 0, duration: 0 } };
  }

  async run() {
    const info = this.db.prepare(this.sql).run(...(this.params as any[]));
    return {
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid), duration: 0 },
      results: [],
    };
  }
}

class FakeDatabase {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }
}

export function createTestDb(): D1Database {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(MIGRATION_PATH, "utf8"));
  return new FakeDatabase(raw) as unknown as D1Database;
}
