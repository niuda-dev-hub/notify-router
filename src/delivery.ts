/**
 * Delivery pipeline: route → render → enqueue outbox row → try send.
 * The outbox table is the durable retry queue (retried by scheduled()).
 */
import type { Env, NotifyMessage, ChannelType } from "./types";
import { type RouterConfig } from "./config";
import { loadConfig } from "./config-store";
import { matchRoutes } from "./router";
import { resolveMentions } from "./mentions";
import { buildMessage } from "./render";
import { createChannel } from "./channels/index";
import {
  INSERT_DELIVERY_SQL,
  INSERT_OUTBOX_SQL,
  UPDATE_OUTBOX_SQL,
  DUE_OUTBOX_SQL,
  type OutboxRow,
} from "./db";

export const DEFAULT_MAX_ATTEMPTS = 5;
export const BASE_BACKOFF_SECONDS = 60;
export const MAX_BACKOFF_SECONDS = 3600;
const MAX_ERROR_LENGTH = 500;

export interface DeliveryInput {
  deliveryId: string;
  event: string;
  action?: string | null;
  repo: string | null;
  payload: any;
  receivedAt: string;
}

export interface ProcessResult {
  matched: number;
  enqueued: number;
  sent: number;
  failed: number;
}

export interface RetryResult {
  attempted: number;
  sent: number;
  failed: number;
  dead: number;
}

/** Insert a delivery row; returns true when this delivery id is new (false = duplicate). */
export async function recordDelivery(db: D1Database, input: DeliveryInput): Promise<boolean> {
  const res = await db
    .prepare(INSERT_DELIVERY_SQL)
    .bind(
      input.deliveryId,
      input.event,
      input.action ?? null,
      input.repo,
      JSON.stringify(input.payload),
      input.receivedAt,
    )
    .run();
  return Number((res.meta as any)?.changes ?? 0) > 0;
}

export function backoffSeconds(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(BASE_BACKOFF_SECONDS * 2 ** exponent, MAX_BACKOFF_SECONDS);
}

export function getMaxAttempts(env: Pick<Env, "OUTBOX_MAX_ATTEMPTS">): number {
  const n = Number(env.OUTBOX_MAX_ATTEMPTS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_ATTEMPTS;
}

function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, MAX_ERROR_LENGTH);
}

/** Insert an outbox row in `pending` state and return it. */
export async function enqueueOutbox(
  db: D1Database,
  input: { deliveryId: string; channel: ChannelType; target: string; message: NotifyMessage; nowMs: number },
): Promise<OutboxRow> {
  const nowIso = new Date(input.nowMs).toISOString();
  const res = await db
    .prepare(INSERT_OUTBOX_SQL)
    .bind(input.deliveryId, input.channel, input.target, JSON.stringify(input.message), nowIso, nowIso)
    .run();
  const id = Number((res.meta as any)?.last_row_id ?? 0);
  return {
    id,
    delivery_id: input.deliveryId,
    channel: input.channel,
    target: input.target,
    payload: JSON.stringify(input.message),
    status: "pending",
    attempts: 0,
    last_error: null,
    next_attempt_at: nowIso,
    created_at: nowIso,
  };
}

/**
 * Attempt to send one outbox row and persist the new state.
 * - success            → status `sent`, attempts = attempts + 1
 * - failure, more left → status `failed`, attempts + 1, next_attempt_at = now + backoff
 * - failure, exhausted → status `dead`, attempts + 1
 */
export async function attemptOutboxRow(
  env: Env,
  db: D1Database,
  row: OutboxRow,
  nowMs: number,
  channelFactory: (env: Env, type: ChannelType) => ReturnType<typeof createChannel> = createChannel,
): Promise<OutboxRow> {
  const attempts = row.attempts + 1;
  let status: OutboxRow["status"];
  let lastError: string | null = null;
  let nextAttemptAt: string;

  try {
    const message = JSON.parse(row.payload) as NotifyMessage;
    const channel = channelFactory(env, row.channel);
    await channel.send(row.target, message);
    status = "sent";
    nextAttemptAt = row.next_attempt_at;
  } catch (err) {
    lastError = errorMessage(err);
    if (attempts >= getMaxAttempts(env)) {
      status = "dead";
    } else {
      status = "failed";
    }
    nextAttemptAt = new Date(nowMs + backoffSeconds(attempts) * 1000).toISOString();
  }

  await db
    .prepare(UPDATE_OUTBOX_SQL)
    .bind(status, attempts, lastError, nextAttemptAt, row.id)
    .run();

  return { ...row, status, attempts, last_error: lastError, next_attempt_at: nextAttemptAt };
}

/**
 * Route one stored delivery, enqueue outbox rows and try to send them right away.
 * Called from ctx.waitUntil() after the HTTP 200 has already been returned.
 */
export async function processDelivery(
  env: Env,
  db: D1Database,
  delivery: DeliveryInput,
  nowMs: number = Date.now(),
  configOverride?: RouterConfig,
): Promise<ProcessResult> {
  const config = configOverride ?? (await loadConfig(env, db)).config;
  const repo = delivery.repo ?? "";
  const action = delivery.action ?? undefined;

  const routes = matchRoutes(config.routes, {
    repo,
    event: delivery.event,
    action,
    payload: delivery.payload,
  });

  const result: ProcessResult = { matched: routes.length, enqueued: 0, sent: 0, failed: 0 };
  if (routes.length === 0) return result;

  for (const route of routes) {
    for (const target of route.channels) {
      const mentions = resolveMentions(route.mention, delivery.payload, target.type, config.mentions);
      const message = buildMessage({
        deliveryId: delivery.deliveryId,
        event: delivery.event,
        action,
        repo,
        payload: delivery.payload,
      });
      message.mentions = mentions;

      const row = await enqueueOutbox(db, {
        deliveryId: delivery.deliveryId,
        channel: target.type,
        target: target.target,
        message,
        nowMs,
      });
      result.enqueued += 1;

      const updated = await attemptOutboxRow(env, db, row, nowMs);
      if (updated.status === "sent") result.sent += 1;
      else result.failed += 1;
    }
  }

  return result;
}

/**
 * scheduled() cron body: retry due pending/failed outbox rows with backoff,
 * marking rows dead once they reach OUTBOX_MAX_ATTEMPTS.
 */
export async function retryOutbox(
  env: Env,
  db: D1Database,
  nowMs: number = Date.now(),
  limit: number = 100,
): Promise<RetryResult> {
  const nowIso = new Date(nowMs).toISOString();
  const query = await db.prepare(DUE_OUTBOX_SQL).bind(nowIso, limit).all<OutboxRow>();
  const rows = query.results ?? [];

  const result: RetryResult = { attempted: 0, sent: 0, failed: 0, dead: 0 };
  for (const row of rows) {
    result.attempted += 1;
    const updated = await attemptOutboxRow(env, db, row, nowMs);
    if (updated.status === "sent") result.sent += 1;
    else if (updated.status === "dead") result.dead += 1;
    else result.failed += 1;
  }
  return result;
}
