import { afterEach, describe, expect, it, vi } from "vitest";
import { processDelivery, type DeliveryInput } from "../src/delivery";
import { UPSERT_CONFIG_SQL } from "../src/config-store";
import type { OutboxRow } from "../src/db";
import { PR_PAYLOAD, makeEnv } from "./helpers/fixtures";

const NOW = 1_800_000_000_000;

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

function delivery(overrides: Partial<DeliveryInput> = {}): DeliveryInput {
  return {
    deliveryId: "d-d1-config-1",
    event: "pull_request",
    action: "opened",
    repo: "example-org/example-repo",
    payload: PR_PAYLOAD,
    receivedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

async function outboxRows(db: D1Database): Promise<OutboxRow[]> {
  const res = await db.prepare("SELECT * FROM outbox ORDER BY id").all<OutboxRow>();
  return res.results;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("processDelivery with D1 config", () => {
  it("uses the D1 config instead of ROUTES_JSON and marks the outbox row sent", async () => {
    const env = makeEnv();
    // ROUTES_JSON (secret) only has niuda-dev-hub/* routes; this delivery is for example-org.
    const d1Config = {
      routes: [
        {
          name: "D1 rule",
          match: { repo: ["example-org/*"], event: ["pull_request"], action: ["opened"] },
          channels: [{ type: "feishu", target: "oc_from_d1" }],
        },
      ],
    };
    await env.DB.prepare(UPSERT_CONFIG_SQL)
      .bind(JSON.stringify(d1Config), new Date(NOW).toISOString())
      .run();

    mockChannels();
    const result = await processDelivery(env, env.DB, delivery(), NOW);
    expect(result).toEqual({ matched: 1, enqueued: 1, sent: 1, failed: 0 });

    const rows = await outboxRows(env.DB);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "feishu", target: "oc_from_d1", status: "sent", attempts: 1 });
  });

  it("still honours an explicit configOverride", async () => {
    const env = makeEnv();
    const override = {
      routes: [
        {
          match: { repo: ["*"], event: ["pull_request"], action: ["opened"] },
          channels: [{ type: "telegram" as const, target: "-100override" }],
        },
      ],
    };
    mockChannels();
    const result = await processDelivery(env, env.DB, delivery(), NOW, override);
    expect(result).toEqual({ matched: 1, enqueued: 1, sent: 1, failed: 0 });
    const rows = await outboxRows(env.DB);
    expect(rows[0]).toMatchObject({ channel: "telegram", target: "-100override", status: "sent" });
  });
});
