/**
 * Minimal D1 shim over Node's built-in `node:sqlite`, running every
 * migrations/*.sql file in filename order so SQL is exercised for real.
 */
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url).href);

/** All migrations in filename order (0001_init.sql, 0002_thread_anchors.sql, …). */
function loadMigrations(): string {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(join(MIGRATIONS_DIR, name), "utf8"))
    .join("\n");
}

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
  /** D1 batches run sequentially inside one transaction: all succeed or all roll back. */
  async batch(statements: FakeStatement[]) {
    this.db.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

export function createTestDb(): D1Database {
  const raw = new DatabaseSync(":memory:");
  raw.exec(loadMigrations());
  return new FakeDatabase(raw) as unknown as D1Database;
}
