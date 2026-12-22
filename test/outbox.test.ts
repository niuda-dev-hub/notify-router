import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backoffSeconds,
  processDelivery,
  recordDelivery,
  retryOutbox,
  type DeliveryInput,
} from "../src/delivery";
import type { OutboxRow } from "../src/db";
import { PR_PAYLOAD, makeEnv } from "./helpers/fixtures";

const NOW = 1_800_000_000_000; // fixed clock for deterministic backoff assertions

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockChannels(opts: { feishu?: "ok" | "fail"; telegram?: "ok" | "fail" } = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: ["t", "cached", "token"].join("-"), expire: 7200 });
      }
      if (url.includes("open.feishu.cn")) {
        if (opts.feishu === "fail") return jsonResponse({ code: 999, msg: "server busy" }, 500);
        if (url.includes("/reply")) return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_reply_1" } });
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_1" } });
      }
      if (url.includes("api.telegram.org")) {
        if (opts.telegram === "fail") return jsonResponse({ ok: false, description: "boom" }, 500);
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
  return calls;
}

function delivery(overrides: Partial<DeliveryInput> = {}): DeliveryInput {
  return {
    deliveryId: "d-outbox-1",
    event: "pull_request",
    action: "opened",
    repo: "niuda-dev-hub/notify-router",
    payload: PR_PAYLOAD,
    receivedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

async function outboxRows(db: D1Database): Promise<OutboxRow[]> {
  const res = await db.prepare("SELECT * FROM outbox ORDER BY id").all<OutboxRow>();
  return res.results;
}

async function deliveryCount(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM deliveries").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("backoffSeconds", () => {
  it("doubles from 60s and caps at 1h", () => {
    expect(backoffSeconds(1)).toBe(60);
    expect(backoffSeconds(2)).toBe(120);
    expect(backoffSeconds(3)).toBe(240);
    expect(backoffSeconds(10)).toBe(3600);
  });
});

describe("recordDelivery", () => {
  it("dedupes by delivery_id", async () => {
    const env = makeEnv();
    await expect(recordDelivery(env.DB, delivery())).resolves.toBe(true);
    await expect(recordDelivery(env.DB, delivery({ payload: { ...PR_PAYLOAD, action: "edited" } }))).resolves.toBe(false);
    expect(await deliveryCount(env.DB)).toBe(1);
  });
});

describe("processDelivery", () => {
  it("routes, enqueues and sends immediately, marking the outbox row sent", async () => {
    const env = makeEnv();
    mockChannels();
    const result = await processDelivery(env, env.DB, delivery(), NOW);
    expect(result).toEqual({ matched: 1, enqueued: 1, sent: 1, failed: 0 });

    const rows = await outboxRows(env.DB);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      delivery_id: "d-outbox-1",
      channel: "feishu",
      target: "oc_test_chat",
      status: "sent",
      attempts: 1,
      last_error: null,
    });
    const stored = JSON.parse(rows[0].payload);
    // PR author alice is also the event sender, so only reviewer bob is mentioned.
    expect(stored.mentions).toEqual([
      { id: "ou_bob00000000000000000000000000000", name: "bob" },
    ]);
  });

  it("does nothing when no rule matches", async () => {
    const env = makeEnv();
    mockChannels();
    const result = await processDelivery(env, env.DB, delivery({ event: "watch", action: "started" }), NOW);
    expect(result).toEqual({ matched: 0, enqueued: 0, sent: 0, failed: 0 });
    expect(await outboxRows(env.DB)).toHaveLength(0);
  });

  it("marks the row failed with backoff when the channel rejects", async () => {
    const env = makeEnv();
    mockChannels({ feishu: "fail" });
    const result = await processDelivery(env, env.DB, delivery(), NOW);
    expect(result).toEqual({ matched: 1, enqueued: 1, sent: 0, failed: 1 });

    const [row] = await outboxRows(env.DB);
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain("feishu send error");
    expect(row.next_attempt_at).toBe(new Date(NOW + 60_000).toISOString());
  });
});

describe("retryOutbox", () => {
  it("skips rows that are not due yet and retries them once due", async () => {
    const env = makeEnv();
    mockChannels({ feishu: "fail" });
    await processDelivery(env, env.DB, delivery(), NOW);

    // Not due at +30s.
    expect(await retryOutbox(env, env.DB, NOW + 30_000)).toEqual({
      attempted: 0,
      sent: 0,
      failed: 0,
      dead: 0,
    });

    // Due at +60s, this time the channel succeeds.
    mockChannels();
    expect(await retryOutbox(env, env.DB, NOW + 60_000)).toEqual({
      attempted: 1,
      sent: 1,
      failed: 0,
      dead: 0,
    });
    const [row] = await outboxRows(env.DB);
    expect(row.status).toBe("sent");
    expect(row.attempts).toBe(2);
    expect(row.last_error).toBeNull();

    // Sent rows are never retried again.
    mockChannels({ feishu: "fail" });
    expect(await retryOutbox(env, env.DB, NOW + 10_000_000)).toEqual({
      attempted: 0,
      sent: 0,
      failed: 0,
      dead: 0,
    });
  });

  it("marks rows dead after OUTBOX_MAX_ATTEMPTS failures", async () => {
    const env = makeEnv({ OUTBOX_MAX_ATTEMPTS: "3" });
    mockChannels({ feishu: "fail" });

    await processDelivery(env, env.DB, delivery(), NOW);
    let [row] = await outboxRows(env.DB);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });

    await retryOutbox(env, env.DB, NOW + 60_000);
    [row] = await outboxRows(env.DB);
    expect(row).toMatchObject({ status: "failed", attempts: 2 });
    expect(row.next_attempt_at).toBe(new Date(NOW + 60_000 + 120_000).toISOString());

    const final = await retryOutbox(env, env.DB, NOW + 60_000 + 120_000);
    expect(final).toEqual({ attempted: 1, sent: 0, failed: 0, dead: 1 });
    [row] = await outboxRows(env.DB);
    expect(row).toMatchObject({ status: "dead", attempts: 3 });
    expect(row.last_error).toBeTruthy();

    // Dead rows are never retried again.
    expect(await retryOutbox(env, env.DB, NOW + 50_000_000)).toEqual({
      attempted: 0,
      sent: 0,
      failed: 0,
      dead: 0,
    });
  });

  it("retries pending rows left behind by an interrupted waitUntil", async () => {
    const env = makeEnv();
    const nowIso = new Date(NOW - 10_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO outbox (delivery_id, channel, target, payload, status, attempts, last_error, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?)",
    )
      .bind(
        "d-leftover",
        "telegram",
        "-100999",
        JSON.stringify({
          deliveryId: "d-leftover",
          event: "workflow_run",
          action: "completed",
          repo: "niuda-dev-hub/notify-router",
          title: "Workflow failed",
          lines: [],
          mentions: [],
        }),
        nowIso,
        nowIso,
      )
      .run();

    mockChannels();
    expect(await retryOutbox(env, env.DB, NOW)).toEqual({
      attempted: 1,
      sent: 1,
      failed: 0,
      dead: 0,
    });
    const [row] = await outboxRows(env.DB);
    expect(row).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("anchors immediate sends per chat+repo+issue/PR number: second delivery replies under the first root", async () => {
    const env = makeEnv();
    const calls = mockChannels();

    const first = await processDelivery(env, env.DB, delivery({ deliveryId: "d-thread-1" }), NOW);
    const second = await processDelivery(env, env.DB, delivery({ deliveryId: "d-thread-2" }), NOW + 1000);
    expect(first).toEqual({ matched: 1, enqueued: 1, sent: 1, failed: 0 });
    expect(second).toEqual({ matched: 1, enqueued: 1, sent: 1, failed: 0 });

    const roots = calls.filter((u) => u.includes("/im/v1/messages?receive_id_type=chat_id"));
    const replies = calls.filter((u) => u.includes("/reply"));
    expect(roots).toHaveLength(1);
    expect(replies).toEqual([
      "https://open.feishu.cn/open-apis/im/v1/messages/om_1/reply",
    ]);

    const anchors = await env.DB.prepare("SELECT * FROM thread_anchors").all<any>();
    expect(anchors.results).toHaveLength(1);
    expect(anchors.results[0]).toMatchObject({
      channel: "feishu",
      target: "oc_test_chat",
      thread_key: "niuda-dev-hub/notify-router#42",
      root_message_id: "om_1",
    });
  });

  it("uses the existing anchor when scheduled() retries an outbox row", async () => {
    const env = makeEnv();
    const nowIso = new Date(NOW).toISOString();
    await env.DB.prepare(
      "INSERT INTO thread_anchors (channel, target, thread_key, root_message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind("feishu", "oc_test_chat", "niuda-dev-hub/notify-router#pull_request:opened", "om_seed_root", nowIso, nowIso)
      .run();
    const dueIso = new Date(NOW - 10_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO outbox (delivery_id, channel, target, payload, status, attempts, last_error, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 'failed', 1, 'previous error', ?, ?)",
    )
      .bind(
        "d-thread-retry",
        "feishu",
        "oc_test_chat",
        JSON.stringify({
          deliveryId: "d-thread-retry",
          event: "pull_request",
          action: "opened",
          repo: "niuda-dev-hub/notify-router",
          title: "PR #42 opened: Add retry backoff",
          lines: [],
          mentions: [],
          threadKind: "pull_request:opened",
          needsAction: false,
        }),
        dueIso,
        dueIso,
      )
      .run();

    const calls = mockChannels();
    expect(await retryOutbox(env, env.DB, NOW)).toEqual({
      attempted: 1,
      sent: 1,
      failed: 0,
      dead: 0,
    });

    expect(calls.filter((u) => u.includes("/im/v1/messages?receive_id_type=chat_id"))).toHaveLength(0);
    expect(calls.filter((u) => u.includes("/reply"))).toEqual([
      "https://open.feishu.cn/open-apis/im/v1/messages/om_seed_root/reply",
    ]);
    const [row] = await outboxRows(env.DB);
    expect(row).toMatchObject({ status: "sent", attempts: 2, last_error: null });
  });
});
