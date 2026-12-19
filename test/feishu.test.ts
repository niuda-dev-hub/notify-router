import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFeishuPost, feishuChannel, getTenantToken, resetFeishuTokenCache } from "../src/channels/feishu";
import type { NotifyMessage } from "../src/types";
import { makeEnv } from "./helpers/fixtures";

const FIXTURE_TOKEN = ["t", "cached", "token"].join("-");

const message: NotifyMessage = {
  deliveryId: "d-feishu-1",
  event: "pull_request",
  action: "opened",
  repo: "niuda-dev-hub/notify-router",
  title: "PR #42 opened: Add retry backoff",
  lines: ["Event: pull_request.opened", "Repository: niuda-dev-hub/notify-router"],
  url: "https://github.com/niuda-dev-hub/notify-router/pull/42",
  mentions: [
    { id: "ou_alice000000000000000000000000000", name: "Alice" },
    { id: "ou_bob00000000000000000000000000000", name: "Bob" },
  ],
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockFeishu(calls: Call[], opts: { sendStatus?: number; sendCode?: number } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: any) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
      calls.push({ url, method: init?.method ?? "GET", headers, body: init?.body ?? "" });
      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: FIXTURE_TOKEN, expire: 7200 });
      }
      return jsonResponse(
        { code: opts.sendCode ?? 0, msg: opts.sendCode ? "bad request" : "ok", data: { message_id: "om_1" } },
        opts.sendStatus ?? 200,
      );
    }),
  );
}

beforeEach(() => {
  resetFeishuTokenCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("buildFeishuPost", () => {
  it("emits real `at` elements with user_id and user_name, not plain @name text", () => {
    const post = buildFeishuPost(message);
    const elements = post.content.flat();
    const ats = elements.filter((e) => e.tag === "at");
    expect(ats).toEqual([
      { tag: "at", user_id: "ou_alice000000000000000000000000000", user_name: "Alice" },
      { tag: "at", user_id: "ou_bob00000000000000000000000000000", user_name: "Bob" },
    ]);
    const text = elements
      .filter((e): e is { tag: "text"; text: string } => e.tag === "text")
      .map((e) => e.text)
      .join("\n");
    expect(text).not.toContain("@Alice");
    expect(text).not.toContain("@Bob");
    expect(post.title).toBe(message.title);
    expect(elements.some((e) => e.tag === "a" && e.href === message.url)).toBe(true);
  });

  it("omits the mention row when there are no mentions", () => {
    const post = buildFeishuPost({ ...message, mentions: [] });
    expect(post.content.flat().some((e) => e.tag === "at")).toBe(false);
  });
});

describe("feishuChannel", () => {
  it("sends a post message with at elements and caches the tenant token", async () => {
    const calls: Call[] = [];
    mockFeishu(calls);
    const channel = feishuChannel(makeEnv());

    await channel.send("oc_demo_chat", message);
    await channel.send("oc_demo_chat", message);

    const tokenCalls = calls.filter((c) => c.url.includes("tenant_access_token"));
    const sendCalls = calls.filter((c) => c.url.includes("/im/v1/messages"));
    expect(tokenCalls).toHaveLength(1); // cached in module scope
    expect(sendCalls).toHaveLength(2);

    const tokenBody = JSON.parse(tokenCalls[0].body);
    expect(tokenBody).toEqual({ app_id: "cli_test_app", app_secret: "test_app_secret" });

    const send = sendCalls[0];
    expect(send.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(send.headers["authorization"]).toBe("Bearer t-cached-token");

    const body = JSON.parse(send.body);
    expect(body.receive_id).toBe("oc_demo_chat");
    expect(body.msg_type).toBe("post");
    const content = JSON.parse(body.content);
    const elements = content.zh_cn.content.flat();
    expect(elements).toContainEqual({
      tag: "at",
      user_id: "ou_alice000000000000000000000000000",
      user_name: "Alice",
    });
    expect(content.en_us.content).toEqual(content.zh_cn.content);
  });

  it("refreshes the token after expiry", async () => {
    const calls: Call[] = [];
    mockFeishu(calls);
    await getTenantToken("cli_test_app", "test_app_secret", 1_000);
    await getTenantToken("cli_test_app", "test_app_secret", 1_000 + 3600_000);
    expect(calls).toHaveLength(1);
    await getTenantToken("cli_test_app", "test_app_secret", 1_000 + 7200_000);
    expect(calls).toHaveLength(2);
  });

  it("throws when the channel credentials are missing", async () => {
    const env = makeEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    await expect(feishuChannel(env).send("oc_demo_chat", message)).rejects.toThrow(/not configured/);
  });

  it("throws on API error responses", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { sendCode: 99991663 });
    await expect(feishuChannel(makeEnv()).send("oc_demo_chat", message)).rejects.toThrow(/feishu send error/);
  });

  it("throws when the token endpoint fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ code: 10003, msg: "invalid app" }, 400)));
    await expect(feishuChannel(makeEnv()).send("oc_demo_chat", message)).rejects.toThrow(/feishu token/);
  });
});
