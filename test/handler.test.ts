import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import worker, { handleGitHubWebhook } from "../src/index";
import type { OutboxRow } from "../src/db";
import { PR_PAYLOAD, WEBHOOK_SECRET, makeContext, makeEnv } from "./helpers/fixtures";

function sign(body: string, secret = WEBHOOK_SECRET): string {
  return "sha256=" + createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

interface RequestOptions {
  event?: string;
  delivery?: string | null;
  signature?: string | null;
}

function ghRequest(body: string, opts: RequestOptions = {}): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GitHub-Event": opts.event ?? "pull_request",
  };
  const delivery = opts.delivery === undefined ? "d-handler-1" : opts.delivery;
  if (delivery !== null) headers["X-GitHub-Delivery"] = delivery;
  const signature = opts.signature === undefined ? sign(body) : opts.signature;
  if (signature !== null) headers["X-Hub-Signature-256"] = signature;
  return new Request("https://router.example.workers.dev/gh", { method: "POST", headers, body });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockChannels() {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: ["t", "cached", "token"].join("-"), expire: 7200 });
      }
      if (url.includes("open.feishu.cn")) return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_1" } });
      if (url.includes("api.telegram.org")) return jsonResponse({ ok: true, result: { message_id: 1 } });
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
  return calls;
}

async function outboxRows(db: D1Database): Promise<OutboxRow[]> {
  const res = await db.prepare("SELECT * FROM outbox ORDER BY id").all<OutboxRow>();
  return res.results;
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /gh", () => {
  it("rejects requests without a valid signature (401) and stores nothing", async () => {
    mockChannels();
    const env = makeEnv();
    const body = JSON.stringify(PR_PAYLOAD);
    const { ctx, flush } = makeContext();

    for (const signature of [null, "sha256=" + "0".repeat(64), sign(body, "wrong-secret-xyz")]) {
      const res = await handleGitHubWebhook(ghRequest(body, { signature }), env, ctx);
      expect(res.status).toBe(401);
    }
    await flush();
    expect((await outboxRows(env.DB)).length).toBe(0);
    const deliveries = await env.DB.prepare("SELECT COUNT(*) AS n FROM deliveries").first<{ n: number }>();
    expect(Number(deliveries?.n)).toBe(0);
  });

  it("answers ping with 200 without touching the database", async () => {
    const calls = mockChannels();
    const env = makeEnv();
    const body = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 });
    const { ctx, flush } = makeContext();

    const res = await handleGitHubWebhook(ghRequest(body, { event: "ping", delivery: "d-ping" }), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "pong" });
    await flush();
    expect(calls).toHaveLength(0);
    expect((await outboxRows(env.DB)).length).toBe(0);
  });

  it("accepts a valid delivery, acks before the channel send finishes, then routes in waitUntil", async () => {
    const calls: string[] = [];
    let releaseSend: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("tenant_access_token")) {
          return jsonResponse({ code: 0, msg: "ok", tenant_access_token: ["t", "cached", "token"].join("-"), expire: 7200 });
        }
        await gate; // hold the actual send until we've checked the HTTP ack
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_1" } });
      }),
    );
    const env = makeEnv();
    const body = JSON.stringify(PR_PAYLOAD);
    const { ctx, flush } = makeContext();

    const res = await handleGitHubWebhook(ghRequest(body), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "accepted", delivery_id: "d-handler-1" });
    // The HTTP response resolved while the channel send is still blocked.
    await waitFor(() => calls.some((u) => u.includes("/im/v1/messages")));
    expect(calls.filter((u) => u.includes("/im/v1/messages"))).toHaveLength(1);
    expect((await outboxRows(env.DB))[0].status).toBe("pending");

    releaseSend();
    await flush();
    expect(calls.filter((u) => u.includes("tenant_access_token"))).toHaveLength(1);
    expect(calls.filter((u) => u.includes("/im/v1/messages"))).toHaveLength(1);

    const rows = await outboxRows(env.DB);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 1, channel: "feishu", target: "oc_test_chat" });
  });

  it("dedupes by X-GitHub-Delivery: second POST returns 200 duplicate and enqueues nothing new", async () => {
    const calls = mockChannels();
    const env = makeEnv();
    const body = JSON.stringify(PR_PAYLOAD);
    const first = makeContext();
    await handleGitHubWebhook(ghRequest(body), env, first.ctx);
    await first.flush();
    const callsAfterFirst = calls.length;

    const second = makeContext();
    const res = await handleGitHubWebhook(ghRequest(body), env, second.ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "duplicate", delivery_id: "d-handler-1" });
    await second.flush();

    expect(calls.length).toBe(callsAfterFirst);
    expect((await outboxRows(env.DB)).length).toBe(1);
  });

  it("requires X-GitHub-Delivery and valid JSON", async () => {
    mockChannels();
    const env = makeEnv();
    const { ctx, flush } = makeContext();

    const noDelivery = await handleGitHubWebhook(ghRequest(JSON.stringify(PR_PAYLOAD), { delivery: null }), env, ctx);
    expect(noDelivery.status).toBe(400);
    expect(await noDelivery.json()).toEqual({ error: "missing_delivery" });

    const badJson = await handleGitHubWebhook(ghRequest("{not json"), env, ctx);
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "invalid_json" });

    await flush();
    expect((await outboxRows(env.DB)).length).toBe(0);
  });

  it("fails closed (500) when the webhook secret is not configured", async () => {
    mockChannels();
    const env = makeEnv({ GITHUB_WEBHOOK_SECRET: "" });
    const { ctx } = makeContext();
    const res = await handleGitHubWebhook(ghRequest(JSON.stringify(PR_PAYLOAD)), env, ctx);
    expect(res.status).toBe(500);
  });
});

describe("worker fetch router", () => {
  it("serves GET /health and 404 elsewhere", async () => {
    const env = makeEnv();
    const { ctx } = makeContext();
    const health = await worker.fetch(new Request("https://router.example.workers.dev/health"), env, ctx);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "notify-router" });

    const missing = await worker.fetch(new Request("https://router.example.workers.dev/nope"), env, ctx);
    expect(missing.status).toBe(404);

    const wrongMethod = await worker.fetch(new Request("https://router.example.workers.dev/gh"), env, ctx);
    expect(wrongMethod.status).toBe(404);
  });
});

describe("scheduled()", () => {
  it("retries due outbox rows through the cron handler", async () => {
    const env = makeEnv();
    // Seed a failed, due row directly in D1.
    const past = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO outbox (delivery_id, channel, target, payload, status, attempts, last_error, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 'failed', 1, 'previous error', ?, ?)",
    )
      .bind(
        "d-cron-1",
        "telegram",
        "-100999",
        JSON.stringify({
          deliveryId: "d-cron-1",
          event: "workflow_run",
          action: "completed",
          repo: "niuda-dev-hub/notify-router",
          title: "Workflow failed",
          lines: [],
          mentions: [],
        }),
        past,
        past,
      )
      .run();

    const calls = mockChannels();
    const { ctx, flush } = makeContext();
    const controller = { scheduledTime: Date.now(), cron: "*/5 * * * *", noRetry: () => {} } as unknown as ScheduledController;
    await worker.scheduled(controller, env, ctx);
    await flush();

    expect(calls.some((u) => u.includes("api.telegram.org"))).toBe(true);
    const rows = await outboxRows(env.DB);
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 2, last_error: null });
  });
});
