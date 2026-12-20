-- notify-router v1.3 schema: admin settings (D1 / SQLite)
-- Simple key-value store for admin configuration such as the GitHub token.

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
