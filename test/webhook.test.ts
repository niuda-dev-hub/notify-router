import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { renderWebhookPayload, webhookChannel } from "../src/channels/webhook";
import type { NotifyMessage } from "../src/types";
import { makeEnv, WEBHOOK_SECRET } from "./helpers/fixtures";

const message: NotifyMessage = {
  deliveryId: "d-wh-1",
  event: "release",
  action: "published",
  repo: "niuda-dev-hub/notify-router",
  title: "Release v1.0.0 published",
  lines: ["Event: release.published", "Repository: niuda-dev-hub/notify-router"],
  url: "https://github.com/niuda-dev-hub/notify-router/releases/tag/v1.0.0",
  mentions: [{ id: "octocat", name: "octocat" }],
};

const SIGNING_SECRET = ["webhook", "hmac", "demo", "value"].join("-");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("renderWebhookPayload", () => {
  it("renders a plain JSON payload", () => {
    const payload = renderWebhookPayload(message);
    expect(payload.event).toBe("release");
    expect(payload.action).toBe("published");
    expect(payload.repo).toBe("niuda-dev-hub/notify-router");
    expect(payload.title).toBe(message.title);
    expect(payload.text).toContain("Event: release.published");
    expect(payload.url).toBe(message.url);
    expect(payload.mentions).toEqual([{ id: "octocat", name: "octocat" }]);
  });
});

describe("webhookChannel", () => {
  it("POSTs JSON with event headers and an HMAC signature over the raw body", async () => {
    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        calls.push({ url: String(input), init });
        return new Response("ok", { status: 200 });
      }),
    );

    const env = makeEnv({ WEBHOOK_HMAC_SECRET: SIGNING_SECRET });
    await webhookChannel(env).send("https://hooks.example.test/notify", message);

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toBe("https://hooks.example.test/notify");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toContain("application/json");
    expect(init.headers["X-Notify-Router-Event"]).toBe("release.published");
    expect(init.headers["X-Notify-Router-Delivery"]).toBe("d-wh-1");

    const expected = "sha256=" + createHmac("sha256", SIGNING_SECRET).update(init.body).digest("hex");
    expect(init.headers["X-Notify-Router-Signature"]).toBe(expected);

    const parsed = JSON.parse(init.body);
    expect(parsed.delivery_id).toBe("d-wh-1");
    expect(parsed.mentions).toHaveLength(1);
  });

  it("omits the signature header when no HMAC secret is configured", async () => {
    let headers: Record<string, string> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: any, init?: any) => {
        headers = init.headers;
        return new Response("ok", { status: 200 });
      }),
    );
    const env = makeEnv({ WEBHOOK_HMAC_SECRET: undefined });
    await webhookChannel(env).send("https://hooks.example.test/notify", message);
    expect(headers["X-Notify-Router-Signature"]).toBeUndefined();
  });

  it("throws on non-2xx responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));
    const env = makeEnv({ WEBHOOK_HMAC_SECRET: WEBHOOK_SECRET });
    await expect(webhookChannel(env).send("https://hooks.example.test/notify", message)).rejects.toThrow(
      /webhook send error: HTTP 503/,
    );
  });
});
