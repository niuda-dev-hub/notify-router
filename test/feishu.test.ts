import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFeishuPost, feishuChannel, getTenantToken, resetFeishuTokenCache } from "../src/channels/feishu";
import { buildMessage } from "../src/render";
import type { NotifyMessage } from "../src/types";
import { PR_PAYLOAD, WORKFLOW_PAYLOAD, makeEnv } from "./helpers/fixtures";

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
  threadKind: "pull_request:opened",
  needsAction: false,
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

/** D1 wrapper that records and rejects any access to thread_anchors. */
function strictAnchorDb(baseDb: D1Database): { db: D1Database; touched: string[] } {
  const touched: string[] = [];
  const db = {
    prepare(sql: string) {
      if (sql.includes("thread_anchors")) {
        touched.push(sql);
        throw new Error("thread_anchors must not be touched");
      }
      return baseDb.prepare(sql);
    },
  } as unknown as D1Database;
  return { db, touched };
}

/** Render a message through the real renderer, keeping the test mentions. */
function renderedMessage(
  event: string,
  action: string | undefined,
  payload: any,
  overrides: Partial<NotifyMessage> = {},
): NotifyMessage {
  const built = buildMessage({
    deliveryId: `d-${event}-${action ?? "updated"}`,
    event,
    action,
    repo: REPO,
    payload,
  });
  return { ...built, mentions: message.mentions, ...overrides };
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
      thread_key: `${REPO}#pull_request:opened`,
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
    const OPENED_KEY = `${REPO}#pull_request:opened`;
    const OTHER_KEY = ["niuda-dev-hub/other-repo", "pull_request:opened"].join("#");

    await channel.send("oc_chat_1", message); // chat1 × repo1 × opened → om_a
    await channel.send("oc_chat_1", { ...message, repo: "niuda-dev-hub/other-repo" }); // chat1 × repo2 × opened → om_b
    await channel.send("oc_chat_2", message); // chat2 × repo1 × opened → om_c

    expect(calls.filter(isRootPost)).toHaveLength(3);
    expect(calls.filter(isReply)).toHaveLength(0);

    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(3);
    expect(
      anchors.map((a) => [a.target, a.thread_key, a.root_message_id]),
    ).toEqual([
      ["oc_chat_1", OPENED_KEY, "om_a"],
      ["oc_chat_1", OTHER_KEY, "om_b"],
      ["oc_chat_2", OPENED_KEY, "om_c"],
    ]);

    // A later same chat + repo + kind message uses that key's root.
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
    expect(anchors[0].thread_key).toBe(`${REPO}#pull_request:opened`);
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

  it("does not anchor when threadKind is empty or missing", async () => {
    const calls: Call[] = [];
    mockFeishu(calls);
    const env = makeEnv();
    const channel = feishuChannel(env);
    const noKind = { ...message, threadKind: "" };
    const missingKind = { ...message, threadKind: undefined };

    await channel.send("oc_chat_1", noKind);
    await channel.send("oc_chat_1", noKind);
    await channel.send("oc_chat_1", missingKind);

    expect(calls.filter(isRootPost)).toHaveLength(3);
    expect(calls.filter(isReply)).toHaveLength(0);
    expect(await anchorRows(env.DB)).toHaveLength(0);
  });
});

describe("feishuChannel topics per issue/PR number (v1.3)", () => {
  it("replies under the first root for repeated events of the same issue/PR", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_opened_root"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const opened = renderedMessage("pull_request", "opened", PR_PAYLOAD);

    expect(opened.topicNumber).toBe(42);

    await channel.send("oc_chat_1", opened);
    await channel.send("oc_chat_1", opened);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    const replies = calls.filter(isReply);
    expect(replies).toHaveLength(1);
    expect(replies[0].url).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_opened_root/reply",
    );
    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].thread_key).toBe(`${REPO}#42`);
  });

  it("keeps opened, review and merged events of one PR in a single topic", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_pr42_root"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const opened = renderedMessage("pull_request", "opened", PR_PAYLOAD);
    const reviewed = renderedMessage("pull_request_review", "submitted", {
      action: "submitted",
      pull_request: PR_PAYLOAD.pull_request,
      review: {
        state: "approved",
        html_url: "https://github.com/niuda-dev-hub/notify-router/pull/42#pullrequestreview-1",
        user: { login: "bob" },
      },
    });
    const merged = renderedMessage("pull_request", "closed", {
      ...PR_PAYLOAD,
      action: "closed",
      pull_request: { ...PR_PAYLOAD.pull_request, merged: true },
    });

    expect(opened.threadKind).toBe("pull_request:opened");
    expect(reviewed.threadKind).toBe("pull_request_review:submitted");
    expect(merged.threadKind).toBe("pull_request:merged");
    expect([opened.topicNumber, reviewed.topicNumber, merged.topicNumber]).toEqual([42, 42, 42]);

    await channel.send("oc_chat_1", opened);
    await channel.send("oc_chat_1", reviewed);
    await channel.send("oc_chat_1", merged);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply).map((c) => c.url)).toEqual([
      "https://open.feishu.cn/open-apis/im/v1/messages/om_pr42_root/reply",
      "https://open.feishu.cn/open-apis/im/v1/messages/om_pr42_root/reply",
    ]);

    const anchors = await anchorRows(env.DB);
    expect(anchors.map((a) => [a.thread_key, a.root_message_id])).toEqual([
      [`${REPO}#42`, "om_pr42_root"],
    ]);
  });

  it("gives different issue/PR numbers independent topics", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_pr42", "om_pr43"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const pr42 = renderedMessage("pull_request", "opened", PR_PAYLOAD);
    const pr43 = renderedMessage("pull_request", "opened", {
      ...PR_PAYLOAD,
      number: 43,
      pull_request: {
        ...PR_PAYLOAD.pull_request,
        number: 43,
        html_url: "https://github.com/niuda-dev-hub/notify-router/pull/43",
      },
    });

    await channel.send("oc_chat_1", pr42);
    await channel.send("oc_chat_1", pr43);
    await channel.send("oc_chat_1", pr42);
    await channel.send("oc_chat_1", pr43);

    expect(calls.filter(isRootPost)).toHaveLength(2);
    expect(calls.filter(isReply).map((c) => c.url)).toEqual([
      "https://open.feishu.cn/open-apis/im/v1/messages/om_pr42/reply",
      "https://open.feishu.cn/open-apis/im/v1/messages/om_pr43/reply",
    ]);
    const anchors = await anchorRows(env.DB);
    expect(anchors.map((a) => [a.thread_key, a.root_message_id])).toEqual([
      [`${REPO}#42`, "om_pr42"],
      [`${REPO}#43`, "om_pr43"],
    ]);
  });

  it("keeps issue opened, assigned and comment events of one issue in a single topic", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_issue23_root"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const issue = {
      number: 23,
      title: "Topics per issue",
      html_url: "https://github.com/niuda-dev-hub/notify-router/issues/23",
      user: { login: "alice" },
    };
    const opened = renderedMessage("issues", "opened", { action: "opened", issue });
    const assigned = renderedMessage("issues", "assigned", {
      action: "assigned",
      issue: { ...issue, assignee: { login: "mazai" } },
    });
    const commented = renderedMessage("issue_comment", "created", {
      action: "created",
      issue,
      comment: {
        html_url: "https://github.com/niuda-dev-hub/notify-router/issues/23#issuecomment-1",
        user: { login: "bob" },
      },
    });

    expect([opened.topicNumber, assigned.topicNumber, commented.topicNumber]).toEqual([23, 23, 23]);

    await channel.send("oc_chat_1", opened);
    await channel.send("oc_chat_1", assigned);
    await channel.send("oc_chat_1", commented);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply)).toHaveLength(2);
    const anchors = await anchorRows(env.DB);
    expect(anchors.map((a) => a.thread_key)).toEqual([`${REPO}#23`]);
  });

  it("posts ready_for_review into the PR topic instead of opening a new one", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_opened"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const opened = renderedMessage("pull_request", "opened", PR_PAYLOAD);
    const ready = renderedMessage("pull_request", "ready_for_review", {
      ...PR_PAYLOAD,
      action: "ready_for_review",
    });

    expect(ready.threadKind).toBe("pull_request:ready_for_review");
    expect(ready.needsAction).toBe(true);
    expect(ready.topicNumber).toBe(42);

    await channel.send("oc_chat_1", opened);
    await channel.send("oc_chat_1", ready);
    await channel.send("oc_chat_1", ready);
    await channel.send("oc_chat_1", opened);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply).map((c) => c.url)).toEqual([
      "https://open.feishu.cn/open-apis/im/v1/messages/om_opened/reply",
      "https://open.feishu.cn/open-apis/im/v1/messages/om_opened/reply",
      "https://open.feishu.cn/open-apis/im/v1/messages/om_opened/reply",
    ]);

    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({
      thread_key: `${REPO}#42`,
      root_message_id: "om_opened",
    });
  });

  it("posts CI failure into the PR topic when the run carries a pull_request number", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_pr_root"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const opened = renderedMessage("pull_request", "opened", PR_PAYLOAD);
    const failed = renderedMessage("workflow_run", "completed", {
      ...WORKFLOW_PAYLOAD,
      workflow_run: { ...WORKFLOW_PAYLOAD.workflow_run, pull_requests: [{ number: 42 }] },
    });

    expect(failed.threadKind).toBe("workflow_run:failure");
    expect(failed.needsAction).toBe(true);
    expect(failed.topicNumber).toBe(42);

    await channel.send("oc_chat_1", opened);
    await channel.send("oc_chat_1", failed);
    await channel.send("oc_chat_1", failed);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply)).toHaveLength(2);
    const anchors = await anchorRows(env.DB);
    expect(anchors.map((a) => a.thread_key)).toEqual([`${REPO}#42`]);
  });

  it("opens a new root for CI failure and timed_out without touching anchors", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_fail_1", "om_fail_2", "om_timeout_1", "om_timeout_2"] });
    const { db, touched } = strictAnchorDb(makeEnv().DB);
    const env = makeEnv({ DB: db });
    const channel = feishuChannel(env);
    const failed = renderedMessage("workflow_run", "completed", WORKFLOW_PAYLOAD);
    const timedOut = renderedMessage("workflow_run", "completed", {
      ...WORKFLOW_PAYLOAD,
      workflow_run: { ...WORKFLOW_PAYLOAD.workflow_run, conclusion: "timed_out" },
    });

    expect(failed.threadKind).toBe("workflow_run:failure");
    expect(failed.needsAction).toBe(true);
    expect(timedOut.threadKind).toBe("workflow_run:timed_out");
    expect(timedOut.needsAction).toBe(true);

    await channel.send("oc_chat_1", failed);
    await channel.send("oc_chat_1", failed);
    await channel.send("oc_chat_1", timedOut);
    await channel.send("oc_chat_1", timedOut);

    expect(touched).toEqual([]);
    expect(calls.filter(isRootPost)).toHaveLength(4);
    expect(calls.filter(isReply)).toHaveLength(0);
  });

  it("still anchors successful workflow_run events under their own kind", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_success_root"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const success = renderedMessage("workflow_run", "completed", {
      ...WORKFLOW_PAYLOAD,
      workflow_run: { ...WORKFLOW_PAYLOAD.workflow_run, conclusion: "success" },
    });

    expect(success.threadKind).toBe("workflow_run:success");
    expect(success.needsAction).toBe(false);

    await channel.send("oc_chat_1", success);
    await channel.send("oc_chat_1", success);

    expect(calls.filter(isRootPost)).toHaveLength(1);
    expect(calls.filter(isReply)).toHaveLength(1);
    const anchors = await anchorRows(env.DB);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].thread_key).toBe(`${REPO}#workflow_run:success`);
  });

  it("keeps the event-kind key for events without a number (release, push)", async () => {
    const calls: Call[] = [];
    mockFeishu(calls, { rootMessageIds: ["om_release_root", "om_push_root"] });
    const env = makeEnv();
    const channel = feishuChannel(env);
    const release = renderedMessage("release", "published", {
      action: "published",
      release: {
        tag_name: "v1.3.0",
        html_url: "https://github.com/niuda-dev-hub/notify-router/releases/tag/v1.3.0",
        author: { login: "alice" },
      },
    });
    const push = renderedMessage("push", undefined, {
      ref: "refs/heads/main",
      repository: { full_name: REPO, html_url: "https://github.com/niuda-dev-hub/notify-router" },
      commits: [],
      pusher: { name: "alice" },
    });

    expect(release.topicNumber).toBeUndefined();
    expect(push.topicNumber).toBeUndefined();

    await channel.send("oc_chat_1", release);
    await channel.send("oc_chat_1", release);
    await channel.send("oc_chat_1", push);
    await channel.send("oc_chat_1", push);

    expect(calls.filter(isRootPost)).toHaveLength(2);
    expect(calls.filter(isReply)).toHaveLength(2);
    const anchors = await anchorRows(env.DB);
    expect(anchors.map((a) => a.thread_key)).toEqual([
      `${REPO}#push:updated`,
      `${REPO}#release:published`,
    ]);
  });
});
