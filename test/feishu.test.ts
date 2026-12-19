import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFeishuPost, feishuChannel, getTenantToken, resetFeishuTokenCache } from "../src/channels/feishu";
import type { NotifyMessage } from "../src/types";
import { makeEnv } from "./helpers/fixtures";

const FIXTURE_TOKEN = ["t", "cached", "token"].join("-");
const REPO = "niuda-dev-hub/notify-router";

const message: NotifyMessage = {
  deliveryId: "d-feishu-1",
  event: "pull_request",
  action: "opened",
  repo: REPO,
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

interface MockFeishuOptions {
  sendStatus?: number;
  sendCode?: number;
  replyStatus?: number;
  replyCode?: number;
  rootMessageIds?: string[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockFeishu(calls: Call[], opts: MockFeishuOptions = {}) {
  let rootSeq = 0;
  let replySeq = 0;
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
      if (url.includes("/reply")) {
        replySeq += 1;
        if (opts.replyCode !== undefined || opts.replyStatus !== undefined) {
          return jsonResponse(
            { code: opts.replyCode ?? 999, msg: "reply error" },
            opts.replyStatus ?? 400,
          );
        }
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: `om_reply_${replySeq}` } });
      }
      if (opts.sendCode !== undefined || opts.sendStatus !== undefined) {
        return jsonResponse(
          { code: opts.sendCode ?? 999, msg: "bad request" },
          opts.sendStatus ?? 200,
        );
      }
      const id = opts.rootMessageIds?.[rootSeq] ?? `om_root_${rootSeq + 1}`;
      rootSeq += 1;
      return jsonResponse({ code: 0, msg: "ok", data: { message_id: id } });
    }),
  );
}

const isRootPost = (c: Call): boolean =>
  c.url === "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id";
const isReply = (c: Call): boolean => c.url.endsWith("/reply");

async function anchorRows(db: D1Database): Promise<any[]> {
  const res = await db
    .prepare("SELECT * FROM thread_anchors ORDER BY channel, target, thread_key")
    .all<any>();
  return res.results;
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

describe("feishuChannel thread anchors", () => {
  it("first send posts a new message and stores its message_id as the anchor", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_root_abc"] });
    const env = makeEnv();

    await feishuChannel(env).send("oc_chat_1", message);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply)).toHaveLength(0);
    expect(JSON.parse(calls.find(isRootPost)!.body).receive_id).toBe("oc_chat_1");

    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({
      channel: "feishu",
      target: "oc_chat_1",
      thread_key: REPO,
      root_message_id: "om_root_abc",
    });
    expect(anchors[0].created_at).toBeTruthy();
    expect(anchors[0].updated_at).toBeTruthy();
  });

  it("second send in the same chat + repo replies in the root thread without opening a new message", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_root_1"] });
    const env = makeEnv();
    const channel = feishuChannel(env);

    await channel.send("oc_chat_1", message);
    await channel.send("oc_chat_1", { ...message, title: "PR #43 opened: Follow-up" });

    expect(calls.filter(isRootPost)).toHaveLength(1);
    const replies = calls.filter(isReply);
    expect(replies).toHaveLength(1);
    expect(replies[0].url).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_root_1/reply",
    );
    expect(replies[0].headers["authorization"]).toBe("Bearer t-cached-token");

    const body = JSON.parse(replies[0].body);
    expect(body.reply_in_thread).toBe(true);
    expect(body.msg_type).toBe("post");
    expect(body.receive_id).toBeUndefined();
    const content = JSON.parse(body.content);
    expect(content.zh_cn.title).toBe("PR #43 opened: Follow-up");
    expect(content.en_us.content).toEqual(content.zh_cn.content);
    expect(content.zh_cn.content.flat()).toContainEqual({
      tag: "at",
      user_id: "ou_alice000000000000000000000000000",
      user_name: "Alice",
    });

    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].root_message_id).toBe("om_root_1");
  });

  it("keeps independent anchors per repo and per chat", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_a", "om_b", "om_c"] });
    const env = makeEnv();
    const channel = feishuChannel(env);

    await channel.send("oc_chat_1", message); // chat1 × repo1 → om_a
    await channel.send("oc_chat_1", { ...message, repo: "niuda-dev-hub/other-repo" }); // chat1 × repo2 → om_b
    await channel.send("oc_chat_2", message); // chat2 × repo1 → om_c

    expect(calls.filter(isRootPost)).toHaveLength(3);
    expect(calls.filter(isReply)).toHaveLength(0);

    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(3);
    expect(
      anchors.map((a) => [a.target, a.thread_key, a.root_message_id]),
    ).toEqual([
      ["oc_chat_1", REPO, "om_a"],
      ["oc_chat_1", "niuda-dev-hub/other-repo", "om_b"],
      ["oc_chat_2", REPO, "om_c"],
    ]);

    // A later same chat + repo message uses that key's root.
    await channel.send("oc_chat_1", { ...message, title: "Second for repo1" });
    const replies = calls.filter(isReply);
    expect(replies).toHaveLength(1);
    expect(replies[0].url).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_a/reply",
    );
  });

  it("reply failure deletes the anchor, sends one new root, and stores the new anchor", async () => {
    const firstCalls: Call[] = [];
    mockFeishu(firstCalls, { rootMessageIds: ["om_root_old"] });
    const env = makeEnv();
    await feishuChannel(env).send("oc_chat_1", message);

    const calls: Call[] = [];
    mockFeishu(calls, { replyCode: 230011, rootMessageIds: ["om_root_new"] });
    await feishuChannel(env).send("oc_chat_1", message);

    expect(calls.filter(isReply)).toHaveLength(1);
    expect(calls.filter(isRootPost)).toHaveLength(1);
    const roots = calls.filter(isRootPost);
    expect(JSON.parse(roots[0].body).receive_id).toBe("oc_chat_1");

    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].root_message_id).toBe("om_root_new");

    // Subsequent message replies under the replacement root.
    const nextCalls: Call[] = [];
    mockFeishu(nextCalls);
    await feishuChannel(env).send("oc_chat_1", message);
    expect(nextCalls.filter(isRootPost)).toHaveLength(0);
    expect(nextCalls.filter(isReply)[0].url).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_root_new/reply",
    );
  });

  it("throws when the fallback root send also fails (so the outbox retries)", async () => {
    const setupCalls: Call[] = [];
    mockFeishu(setupCalls, { rootMessageIds: ["om_root_old"] });
    const env = makeEnv();
    await feishuChannel(env).send("oc_chat_1", message);

    const calls: Call[] = [];
    mockFeishu(calls, { replyCode: 230011, sendCode: 9999, rootMessageIds: ["om_never"] });
    await expect(feishuChannel(env).send("oc_chat_1", message)).rejects.toThrow(/feishu send error/);

    expect(calls.filter(isReply)).toHaveLength(1);
    expect(calls.filter(isRootPost)).toHaveLength(1);
    // Anchor was deleted before the fallback attempt.
    expect(await anchorRows(env.DB)).toHaveLength(0);
  });

  it("does not fail the send when anchor bookkeeping fails after a successful send", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_root_1"] });
    const baseEnv = makeEnv();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingDb = {
      prepare(sql: string) {
        if (sql.includes("thread_anchors")) throw new Error("d1 unavailable");
        return baseEnv.DB.prepare(sql);
      },
    } as unknown as D1Database;
    const env = makeEnv({ DB: failingDb });

    try {
      await expect(feishuChannel(env).send("oc_chat_1", message)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply)).toHaveLength(0);
  });

  it("does not anchor messages without a repo", async () => {
    const calls: Call[] = [];
    mockFeishu(calls);
    const env = makeEnv();
    const channel = feishuChannel(env);
    const noRepo = { ...message, repo: "" };

    await channel.send("oc_chat_1", noRepo);
    await channel.send("oc_chat_1", noRepo);

    expect(calls.filter(isRootPost)).toHaveLength(2);
    expect(calls.filter(isReply)).toHaveLength(0);
    expect(await anchorRows(env.DB)).toHaveLength(0);
  });
});
