import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import worker, { handleGitHubWebhook } from "../src/index";
import { feishuChannel, getTenantToken, resetFeishuTokenCache } from "../src/channels/feishu";
import {
  FEISHU_APP_ID_KEY,
  FEISHU_APP_SECRET_KEY,
  GITHUB_WEBHOOK_SECRET_KEY,
  getSetting,
  setSetting,
} from "../src/settings";
import type { NotifyMessage } from "../src/types";
import { PR_PAYLOAD, WEBHOOK_SECRET, makeContext, makeEnv } from "./helpers/fixtures";

const ADMIN = ["test", "admin", "token"].join("-");
const FEISHU_APP_ID = "cli_0000000000000001";
const FEISHU_APP_SECRET = "fake_feishu_secret_wxyz";
const FEISHU_ROTATED_SECRET = "fake_feishu_secret_rotated_9999";
const FEISHU_TOKEN = ["t", "tenant", "token"].join("-");
const WEBHOOK_SECRET_NEW = ["new", "webhook", "secret", "123456"].join("-");
const BASE = "https://router.example.workers.dev";

function adminEnv(overrides: Parameters<typeof makeEnv>[0] = {}) {
  return makeEnv({ ADMIN_TOKEN: ADMIN, ...overrides });
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(BASE + path, init);
}

async function callApi(
  env: ReturnType<typeof makeEnv>,
  method: string,
  path: string,
  opts: { token?: string | null; body?: string } = {},
): Promise<{ status: number; body: any; text: string }> {
  const { ctx } = makeContext();
  const headers: Record<string, string> = {};
  const token = opts.token === undefined ? ADMIN : opts.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(req(path, { method, headers, body: opts.body }), env, ctx);
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface FeishuCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

interface FeishuMockOptions {
  tokenBySecret?: Record<string, string>;
  tokenError?: { status?: number; code?: number; msg?: string };
  chatsError?: { status?: number; code?: number; msg?: string };
}

/** Mock all Feishu endpoints; tokens are issued per app_secret so rotation is observable. */
function mockFeishu(calls: FeishuCall[], opts: FeishuMockOptions = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: any) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, method: init?.method ?? "GET", headers, body });
      if (url.includes("tenant_access_token")) {
        if (opts.tokenError) {
          return jsonRes(
            { code: opts.tokenError.code ?? 10003, msg: opts.tokenError.msg ?? "invalid app" },
            opts.tokenError.status ?? 400,
          );
        }
        const parsed = JSON.parse(body) as { app_id: string; app_secret: string };
        const token = opts.tokenBySecret?.[parsed.app_secret] ?? FEISHU_TOKEN;
        return jsonRes({ code: 0, msg: "ok", tenant_access_token: token, expire: 7200 });
      }
      if (url.includes("/open-apis/im/v1/chats")) {
        if (opts.chatsError) {
          return jsonRes(
            { code: opts.chatsError.code ?? 99991664, msg: opts.chatsError.msg ?? "no permission" },
            opts.chatsError.status ?? 200,
          );
        }
        return jsonRes({
          code: 0,
          msg: "ok",
          data: { items: [{ chat_id: "oc_fake_chat_1", name: "群一" }], has_more: false },
        });
      }
      if (url.includes("/im/v1/messages")) {
        return jsonRes({ code: 0, msg: "ok", data: { message_id: "om_1" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

function sign(body: string, secret: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

function ghPingRequest(secret: string): Request {
  const body = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 });
  return new Request(`${BASE}/gh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "ping",
      "X-GitHub-Delivery": "d-ping-config",
      "X-Hub-Signature-256": sign(body, secret),
    },
    body,
  });
}

const message: NotifyMessage = {
  deliveryId: "d-feishu-config-1",
  event: "pull_request",
  action: "opened",
  repo: "niuda-dev-hub/notify-router",
  title: "PR #42 opened: Add retry backoff",
  lines: ["Event: pull_request.opened"],
  mentions: [],
  needsAction: true,
};

beforeEach(() => {
  resetFeishuTokenCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetFeishuTokenCache();
});

describe("new admin endpoints auth (issue #17)", () => {
  it("returns 401 without ADMIN_TOKEN for feishu credentials/status and webhook-secret", async () => {
    const env = adminEnv();
    const endpoints: Array<[string, string]> = [
      ["PUT", "/api/feishu/credentials"],
      ["GET", "/api/feishu/status"],
      ["PUT", "/api/github/webhook-secret"],
    ];
    for (const [method, path] of endpoints) {
      const res = await callApi(env, method, path, { token: null });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "unauthorized" });
    }
  });

  it("returns 404 for unsupported methods", async () => {
    const env = adminEnv();
    const checks: Array<[string, string]> = [
      ["GET", "/api/feishu/credentials"],
      ["PUT", "/api/feishu/status"],
      ["GET", "/api/github/webhook-secret"],
    ];
    for (const [method, path] of checks) {
      const res = await callApi(env, method, path);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
  });
});

describe("PUT /api/feishu/credentials", () => {
  it("verifies the credentials, stores them in D1 settings and returns last4 only", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const calls: FeishuCall[] = [];
    mockFeishu(calls, { tokenBySecret: { [FEISHU_APP_SECRET]: FEISHU_TOKEN } });

    const res = await callApi(env, "PUT", "/api/feishu/credentials", {
      body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, app_id: FEISHU_APP_ID, secret_last4: "wxyz" });
    expect(res.text).not.toContain(FEISHU_APP_SECRET);
    expect(res.text).not.toContain(FEISHU_TOKEN);

    // Token exchange with the submitted credentials, then one chats probe.
    expect(calls.map((c) => c.url)).toEqual([
      "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
      "https://open.feishu.cn/open-apis/im/v1/chats?page_size=1",
    ]);
    expect(JSON.parse(calls[0].body)).toEqual({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET });
    expect(calls[1].headers["authorization"]).toBe(`Bearer ${FEISHU_TOKEN}`);

    expect(await getSetting(env, FEISHU_APP_ID_KEY)).toBe(FEISHU_APP_ID);
    expect(await getSetting(env, FEISHU_APP_SECRET_KEY)).toBe(FEISHU_APP_SECRET);
  });

  it("does not store anything when Feishu rejects the credentials", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const calls: FeishuCall[] = [];
    mockFeishu(calls, { tokenError: { status: 400, code: 10003, msg: "invalid app_secret" } });

    const res = await callApi(env, "PUT", "/api/feishu/credentials", {
      body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET }),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_feishu_credentials");
    expect(res.body.message).toContain("invalid app_secret");
    expect(res.text).not.toContain(FEISHU_APP_SECRET);
    expect(await getSetting(env, FEISHU_APP_ID_KEY)).toBeNull();
    expect(await getSetting(env, FEISHU_APP_SECRET_KEY)).toBeNull();
  });

  it("does not store anything when the chats probe fails after a token was issued", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const calls: FeishuCall[] = [];
    mockFeishu(calls, { chatsError: { status: 200, code: 99991664, msg: "no permission" } });

    const res = await callApi(env, "PUT", "/api/feishu/credentials", {
      body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET }),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_feishu_credentials");
    expect(res.body.message).toContain("no permission");
    expect(await getSetting(env, FEISHU_APP_SECRET_KEY)).toBeNull();
  });

  it("rejects missing or blank fields with invalid_feishu_credentials and stores nothing", async () => {
    const env = adminEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const body of [
      JSON.stringify({}),
      JSON.stringify({ app_id: FEISHU_APP_ID }),
      JSON.stringify({ app_id: "  ", app_secret: FEISHU_APP_SECRET }),
      JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: "" }),
      JSON.stringify({ app_id: 123, app_secret: FEISHU_APP_SECRET }),
    ]) {
      const res = await callApi(env, "PUT", "/api/feishu/credentials", { body });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_feishu_credentials");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getSetting(env, FEISHU_APP_ID_KEY)).toBeNull();

    for (const body of ["{not json", "[]"]) {
      const bad = await callApi(env, "PUT", "/api/feishu/credentials", { body });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: "invalid_body" });
    }
  });

  it("bypasses the token cache: rotating the secret for the same app id fetches a fresh token", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const calls: FeishuCall[] = [];
    mockFeishu(calls, {
      tokenBySecret: {
        [FEISHU_APP_SECRET]: "t-old-token",
        [FEISHU_ROTATED_SECRET]: "t-new-token",
      },
    });

    // Prime the cache with the old secret for this app id.
    await getTenantToken(FEISHU_APP_ID, FEISHU_APP_SECRET);
    expect(calls).toHaveLength(1);

    const res = await callApi(env, "PUT", "/api/feishu/credentials", {
      body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_ROTATED_SECRET }),
    });
    expect(res.status).toBe(200);
    const tokenCalls = calls.filter((c) => c.url.includes("tenant_access_token"));
    expect(tokenCalls).toHaveLength(2);
    expect(JSON.parse(tokenCalls[1].body)).toEqual({
      app_id: FEISHU_APP_ID,
      app_secret: FEISHU_ROTATED_SECRET,
    });
    const probe = calls.find((c) => c.url.includes("/im/v1/chats?page_size=1"));
    expect(probe?.headers["authorization"]).toBe("Bearer t-new-token");
    expect(res.body.secret_last4).toBe("9999");
  });

  it("never leaks the secret through console logging", async () => {
    const env = adminEnv();
    const logs: unknown[][] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => logs.push(args));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => logs.push(args));
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => logs.push(args));
    const calls: FeishuCall[] = [];
    mockFeishu(calls);
    const res = await callApi(env, "PUT", "/api/feishu/credentials", {
      body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET }),
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(logs)).not.toContain(FEISHU_APP_SECRET);
  });
});

describe("GET /api/feishu/status", () => {
  it("reports not configured without calling Feishu", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/feishu/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ configured: false, valid: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-validates stored D1 credentials live and returns app_id + secret_last4", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    await setSetting(env, FEISHU_APP_ID_KEY, FEISHU_APP_ID);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_APP_SECRET);
    const calls: FeishuCall[] = [];
    mockFeishu(calls);

    const res = await callApi(env, "GET", "/api/feishu/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      valid: true,
      app_id: FEISHU_APP_ID,
      secret_last4: "wxyz",
    });
    expect(res.text).not.toContain(FEISHU_APP_SECRET);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("tenant_access_token");
    expect(JSON.parse(calls[0].body)).toEqual({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET });
  });

  it("falls back to env credentials when D1 has none", async () => {
    const env = adminEnv();
    const calls: FeishuCall[] = [];
    mockFeishu(calls);
    const res = await callApi(env, "GET", "/api/feishu/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      valid: true,
      app_id: "cli_test_app",
      secret_last4: "cret",
    });
    expect(JSON.parse(calls[0].body)).toEqual({
      app_id: "cli_test_app",
      app_secret: "test_app_secret",
    });
  });

  it("reports valid=false with a redacted message when Feishu rejects the stored credentials", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    await setSetting(env, FEISHU_APP_ID_KEY, FEISHU_APP_ID);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_APP_SECRET);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonRes({ code: 10003, msg: `invalid app_secret ${FEISHU_APP_SECRET}` }, 400),
      ),
    );

    const res = await callApi(env, "GET", "/api/feishu/status");
    expect(res.status).toBe(200);
    expect(res.body.configured).toBe(true);
    expect(res.body.valid).toBe(false);
    expect(res.body.app_id).toBe(FEISHU_APP_ID);
    expect(res.body.secret_last4).toBe("wxyz");
    expect(res.body.message).toContain("invalid app_secret");
    expect(res.text).not.toContain(FEISHU_APP_SECRET);
  });
});

describe("GET /api/feishu/chats credential source (settings → env)", () => {
  it("prefers D1 settings over env credentials", async () => {
    const env = adminEnv();
    await setSetting(env, FEISHU_APP_ID_KEY, FEISHU_APP_ID);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_APP_SECRET);
    const calls: FeishuCall[] = [];
    mockFeishu(calls);

    const res = await callApi(env, "GET", "/api/feishu/chats");
    expect(res.status).toBe(200);
    expect(res.body.chats).toEqual([{ chat_id: "oc_fake_chat_1", name: "群一" }]);
    const tokenCall = calls.find((c) => c.url.includes("tenant_access_token"));
    expect(JSON.parse(tokenCall!.body)).toEqual({
      app_id: FEISHU_APP_ID,
      app_secret: FEISHU_APP_SECRET,
    });
    expect(res.text).not.toContain(FEISHU_APP_SECRET);
  });

  it("falls back to env credentials when D1 settings are absent", async () => {
    const env = adminEnv();
    const calls: FeishuCall[] = [];
    mockFeishu(calls);
    const res = await callApi(env, "GET", "/api/feishu/chats");
    expect(res.status).toBe(200);
    const tokenCall = calls.find((c) => c.url.includes("tenant_access_token"));
    expect(JSON.parse(tokenCall!.body)).toEqual({
      app_id: "cli_test_app",
      app_secret: "test_app_secret",
    });
  });

  it("returns feishu_app_not_configured when neither settings nor env has credentials", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/feishu/chats");
    expect(res.body).toEqual({ chats: [], error: "feishu_app_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("feishuChannel send credential source (settings → env)", () => {
  it("sends with D1 settings credentials and keeps the tenant token cached", async () => {
    const env = makeEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    await setSetting(env, FEISHU_APP_ID_KEY, FEISHU_APP_ID);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_APP_SECRET);
    const calls: FeishuCall[] = [];
    mockFeishu(calls);
    const channel = feishuChannel(env);

    await channel.send("oc_chat_1", message);
    await channel.send("oc_chat_1", message);

    const tokenCalls = calls.filter((c) => c.url.includes("tenant_access_token"));
    expect(tokenCalls).toHaveLength(1);
    expect(JSON.parse(tokenCalls[0].body)).toEqual({
      app_id: FEISHU_APP_ID,
      app_secret: FEISHU_APP_SECRET,
    });
    expect(calls.filter((c) => c.url.includes("/im/v1/messages"))).toHaveLength(2);
  });

  it("prefers settings credentials over env credentials", async () => {
    const env = makeEnv();
    await setSetting(env, FEISHU_APP_ID_KEY, FEISHU_APP_ID);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_APP_SECRET);
    const calls: FeishuCall[] = [];
    mockFeishu(calls);

    await feishuChannel(env).send("oc_chat_1", message);
    const tokenCall = calls.find((c) => c.url.includes("tenant_access_token"));
    expect(JSON.parse(tokenCall!.body)).toEqual({
      app_id: FEISHU_APP_ID,
      app_secret: FEISHU_APP_SECRET,
    });
  });

  it("falls back to env credentials when D1 settings are absent and caches the token", async () => {
    const env = makeEnv();
    const calls: FeishuCall[] = [];
    mockFeishu(calls);
    const channel = feishuChannel(env);

    await channel.send("oc_chat_1", message);
    await channel.send("oc_chat_1", message);

    const tokenCalls = calls.filter((c) => c.url.includes("tenant_access_token"));
    expect(tokenCalls).toHaveLength(1);
    expect(JSON.parse(tokenCalls[0].body)).toEqual({
      app_id: "cli_test_app",
      app_secret: "test_app_secret",
    });
  });

  it("uses a fresh token after the stored secret is rotated for the same app id", async () => {
    const env = makeEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    await setSetting(env, FEISHU_APP_ID_KEY, FEISHU_APP_ID);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_APP_SECRET);
    const calls: FeishuCall[] = [];
    mockFeishu(calls, {
      tokenBySecret: { [FEISHU_APP_SECRET]: "t-old-token", [FEISHU_ROTATED_SECRET]: "t-new-token" },
    });

    await feishuChannel(env).send("oc_chat_1", message);
    await setSetting(env, FEISHU_APP_SECRET_KEY, FEISHU_ROTATED_SECRET);
    await feishuChannel(env).send("oc_chat_1", message);

    const tokenCalls = calls.filter((c) => c.url.includes("tenant_access_token"));
    expect(tokenCalls).toHaveLength(2);
    const sendCalls = calls.filter((c) => c.url.includes("/im/v1/messages"));
    expect(sendCalls[0].headers["authorization"]).toBe("Bearer t-old-token");
    expect(sendCalls[1].headers["authorization"]).toBe("Bearer t-new-token");
  });
});

describe("PUT /api/github/webhook-secret", () => {
  it("rejects secrets shorter than 16 characters and stores nothing", async () => {
    const env = adminEnv();
    for (const secret of ["", "short", "123456789012345"]) {
      const res = await callApi(env, "PUT", "/api/github/webhook-secret", {
        body: JSON.stringify({ secret }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_webhook_secret");
    }
    expect(await getSetting(env, GITHUB_WEBHOOK_SECRET_KEY)).toBeNull();
  });

  it("accepts exactly 16 characters, stores the secret and returns last4 only", async () => {
    const env = adminEnv();
    const secret = ["sixteenchar", "abcd"].join("-");
    const res = await callApi(env, "PUT", "/api/github/webhook-secret", {
      body: JSON.stringify({ secret }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, secret_last4: "abcd" });
    expect(res.text).not.toContain(secret);
    expect(await getSetting(env, GITHUB_WEBHOOK_SECRET_KEY)).toBe(secret);
  });

  it("validates the request body", async () => {
    const env = adminEnv();
    for (const body of ["{not json", "[]", JSON.stringify({ secret: 42 })]) {
      const res = await callApi(env, "PUT", "/api/github/webhook-secret", { body });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "invalid_body" });
    }
    // Missing secret counts as too short, matching the issue's length rule.
    const missing = await callApi(env, "PUT", "/api/github/webhook-secret", { body: JSON.stringify({}) });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe("invalid_webhook_secret");
    expect(await getSetting(env, GITHUB_WEBHOOK_SECRET_KEY)).toBeNull();
  });
});

describe("GET /api/github/status webhook fields", () => {
  it("reports webhook_secret_configured + last4 when a D1 secret is stored", async () => {
    const env = adminEnv();
    await setSetting(env, GITHUB_WEBHOOK_SECRET_KEY, WEBHOOK_SECRET_NEW);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await callApi(env, "GET", "/api/github/status");
    expect(res.status).toBe(200);
    expect(res.body.configured).toBe(false);
    expect(res.body.valid).toBe(false);
    expect(res.body.webhook_secret_configured).toBe(true);
    expect(res.body.webhook_secret_last4).toBe("3456");
    expect(res.text).not.toContain(WEBHOOK_SECRET_NEW);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("includes webhook fields alongside a valid token status", async () => {
    const env = adminEnv();
    const { GITHUB_TOKEN_KEY } = await import("../src/settings");
    await setSetting(env, GITHUB_TOKEN_KEY, "fake-github-token-0000abcd");
    await setSetting(env, GITHUB_WEBHOOK_SECRET_KEY, WEBHOOK_SECRET_NEW);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ login: "octo-test" })),
    );

    const res = await callApi(env, "GET", "/api/github/status");
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.webhook_secret_configured).toBe(true);
    expect(res.body.webhook_secret_last4).toBe("3456");
    expect(res.text).not.toContain(WEBHOOK_SECRET_NEW);
  });

  it("omits webhook fields when no D1 secret is stored (env fallback is not exposed)", async () => {
    const env = adminEnv();
    const res = await callApi(env, "GET", "/api/github/status");
    expect(res.body).toEqual({ configured: false, valid: false });
    expect(res.text).not.toContain(WEBHOOK_SECRET);
  });
});

describe("POST /gh webhook secret source (settings → env)", () => {
  it("verifies with the D1 settings secret even when env is empty", async () => {
    const env = makeEnv({ GITHUB_WEBHOOK_SECRET: "" });
    await setSetting(env, GITHUB_WEBHOOK_SECRET_KEY, WEBHOOK_SECRET_NEW);
    const { ctx } = makeContext();

    const ok = await handleGitHubWebhook(ghPingRequest(WEBHOOK_SECRET_NEW), env, ctx);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: "pong" });

    const bad = await handleGitHubWebhook(ghPingRequest(WEBHOOK_SECRET), env, ctx);
    expect(bad.status).toBe(401);
  });

  it("prefers the D1 settings secret over the env secret", async () => {
    const env = makeEnv();
    await setSetting(env, GITHUB_WEBHOOK_SECRET_KEY, WEBHOOK_SECRET_NEW);
    const { ctx } = makeContext();

    const withEnvSecret = await handleGitHubWebhook(ghPingRequest(WEBHOOK_SECRET), env, ctx);
    expect(withEnvSecret.status).toBe(401);

    const withStoredSecret = await handleGitHubWebhook(ghPingRequest(WEBHOOK_SECRET_NEW), env, ctx);
    expect(withStoredSecret.status).toBe(200);
  });

  it("falls back to the env secret when D1 has none", async () => {
    const env = makeEnv();
    const { ctx } = makeContext();
    const res = await handleGitHubWebhook(ghPingRequest(WEBHOOK_SECRET), env, ctx);
    expect(res.status).toBe(200);
  });

  it("fails closed (500) when neither D1 nor env has a secret", async () => {
    const env = makeEnv({ GITHUB_WEBHOOK_SECRET: "" });
    const { ctx } = makeContext();
    const res = await handleGitHubWebhook(ghPingRequest(WEBHOOK_SECRET), env, ctx);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "webhook_secret_not_configured" });
  });

  it("a full accepted delivery works with the D1 settings secret", async () => {
    const env = makeEnv({ GITHUB_WEBHOOK_SECRET: "" });
    await setSetting(env, GITHUB_WEBHOOK_SECRET_KEY, WEBHOOK_SECRET_NEW);
    const calls: FeishuCall[] = [];
    mockFeishu(calls);
    const body = JSON.stringify(PR_PAYLOAD);
    const { ctx, flush } = makeContext();
    const request = new Request(`${BASE}/gh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "pull_request",
        "X-GitHub-Delivery": "d-config-settings-1",
        "X-Hub-Signature-256": sign(body, WEBHOOK_SECRET_NEW),
      },
      body,
    });

    const res = await handleGitHubWebhook(request, env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "accepted", delivery_id: "d-config-settings-1" });
    await flush();
    expect(calls.some((c) => c.url.includes("/im/v1/messages"))).toBe(true);
  });
});
