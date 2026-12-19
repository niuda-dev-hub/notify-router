-- notify-router v1.1 schema: Feishu thread anchors (D1 / SQLite)
-- One root message per (channel, target, thread_key); later messages reply under it.

CREATE TABLE IF NOT EXISTS thread_anchors (
  channel TEXT NOT NULL,
  target TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  root_message_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel, target, thread_key)
);
