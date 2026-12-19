/**
 * D1 access layer: SQL statements and row types.
 * Only D1 is used for durable state (no KV).
 */
import type { ChannelType } from "./types";

export type OutboxStatus = "pending" | "sent" | "failed" | "dead";

export interface DeliveryRow {
  delivery_id: string;
  event: string;
  action: string | null;
  repo: string | null;
  payload: string;
  received_at: string;
}

export interface OutboxRow {
  id: number;
  delivery_id: string;
  channel: ChannelType;
  target: string;
  payload: string;
  status: OutboxStatus;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  created_at: string;
}

export interface ThreadAnchorRow {
  channel: string;
  target: string;
  thread_key: string;
  root_message_id: string;
  created_at: string;
  updated_at: string;
}

export const INSERT_DELIVERY_SQL =
  "INSERT OR IGNORE INTO deliveries (delivery_id, event, action, repo, payload, received_at) VALUES (?, ?, ?, ?, ?, ?)";

export const INSERT_OUTBOX_SQL =
  "INSERT INTO outbox (delivery_id, channel, target, payload, status, attempts, last_error, next_attempt_at, created_at) " +
  "VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?)";

export const UPDATE_OUTBOX_SQL =
  "UPDATE outbox SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?";

export const DUE_OUTBOX_SQL =
  "SELECT * FROM outbox WHERE status IN ('pending', 'failed') AND next_attempt_at <= ? ORDER BY id LIMIT ?";

export const GET_OUTBOX_SQL = "SELECT * FROM outbox WHERE id = ?";

export const LIST_OUTBOX_BY_DELIVERY_SQL = "SELECT * FROM outbox WHERE delivery_id = ? ORDER BY id";

export const GET_DELIVERY_SQL = "SELECT * FROM deliveries WHERE delivery_id = ?";

export const GET_THREAD_ANCHOR_SQL =
  "SELECT * FROM thread_anchors WHERE channel = ? AND target = ? AND thread_key = ?";

export const UPSERT_THREAD_ANCHOR_SQL =
  "INSERT INTO thread_anchors (channel, target, thread_key, root_message_id, created_at, updated_at) " +
  "VALUES (?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT (channel, target, thread_key) DO UPDATE SET " +
  "root_message_id = excluded.root_message_id, updated_at = excluded.updated_at";

export const DELETE_THREAD_ANCHOR_SQL =
  "DELETE FROM thread_anchors WHERE channel = ? AND target = ? AND thread_key = ?";

export async function getThreadAnchor(
  db: D1Database,
  channel: string,
  target: string,
  threadKey: string,
): Promise<ThreadAnchorRow | null> {
  const row = await db
    .prepare(GET_THREAD_ANCHOR_SQL)
    .bind(channel, target, threadKey)
    .first<ThreadAnchorRow>();
  return row ?? null;
}

export async function upsertThreadAnchor(
  db: D1Database,
  channel: string,
  target: string,
  threadKey: string,
  rootMessageId: string,
  nowIso: string = new Date().toISOString(),
): Promise<void> {
  await db
    .prepare(UPSERT_THREAD_ANCHOR_SQL)
    .bind(channel, target, threadKey, rootMessageId, nowIso, nowIso)
    .run();
}

export async function deleteThreadAnchor(
  db: D1Database,
  channel: string,
  target: string,
  threadKey: string,
): Promise<void> {
  await db.prepare(DELETE_THREAD_ANCHOR_SQL).bind(channel, target, threadKey).run();
}
