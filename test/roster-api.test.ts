import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { resetFeishuTokenCache } from "../src/channels/feishu";
import { makeContext, makeEnv } from "./helpers/fixtures";

const ADMIN = ["test", "admin", "token"].join("-");
const FEISHU_TENANT_TOKEN = ["t", "tenant", "token"].join("-");
const BASE = "https://router.example.workers.dev";

function adminEnv(overrides: Parameters<typeof makeEnv>[0] = {}) {
  return makeEnv({ ADMIN_TOKEN: ADMIN, ...overrides });
}

async function callApi(
  env: ReturnType<typeof makeEnv>,
  method: string,
  path: string,
  opts: { token?: string | null } = {},
): Promise<{ status: number; body: any; text: string }> {
  const { ctx } = makeContext();
  const headers: Record<string, string> = {};
  const token = opts.token === undefined ? ADMIN : opts.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(BASE + path, { method, headers }), env, ctx);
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

function okPage(items: any[], extra: Record<string, unknown> = {}): Response {
  return jsonRes({ code: 0, msg: "ok", data: { items, has_more: false, ...extra } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetFeishuTokenCache();
});

describe("GET /api/feishu/roster", () => {
  it("requires admin auth", async () => {
    const env = adminEnv();
    const res = await callApi(env, "GET", "/api/feishu/roster", { token: null });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("returns 404 for unsupported methods", async () => {
    const env = adminEnv();
    const res = await callApi(env, "PUT", "/api/feishu/roster");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("returns feishu_app_not_configured with 200 when credentials are missing", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/feishu/roster");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      chats: [],
      people: [],
      errors: [],
      error: "feishu_app_not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("paginates chats and bots, merges people across chats and dedupes by open_id", async () => {
    const env = adminEnv();
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes("tenant_access_token")) {
          return jsonRes({ code: 0, msg: "ok", tenant_access_token: FEISHU_TENANT_TOKEN, expire: 7200 });
        }
        if (url === "https://open.feishu.cn/open-apis/im/v1/chats?page_size=100") {
          return okPage([{ chat_id: "oc_00000000000000000000000000000001", name: "群一" }], {
            has_more: true,
            page_token: "next-chats",
          });
        }
        if (
          url ===
          "https://open.feishu.cn/open-apis/im/v1/chats?page_size=100&page_token=next-chats"
        ) {
          return okPage([{ chat_id: "oc_00000000000000000000000000000002", name: "群二" }], {
            has_more: false,
          });
        }
        if (
          url ===
          "https://open.feishu.cn/open-apis/im/v1/chats/oc_00000000000000000000000000000001/members/bots?page_size=100"
        ) {
          return okPage([{ bot_id: "ou_0000000000000000000000000000000b", bot_name: "通知机器人" }], {
            has_more: true,
            page_token: "next-bots",
          });
        }
        if (
          url ===
          "https://open.feishu.cn/open-apis/im/v1/chats/oc_00000000000000000000000000000001/members/bots?page_size=100&page_token=next-bots"
        ) {
          return okPage([{ bot_id: "ou_0000000000000000000000000000000c", bot_name: "备份机器人" }], {
            has_more: false,
          });
        }
        if (
          url ===
          "https://open.feishu.cn/open-apis/im/v1/chats/oc_00000000000000000000000000000001/members?member_id_type=open_id&page_size=100"
        ) {
          return okPage([
            { member_id: "ou_00000000000000000000000000000001", name: "张三" },
            { member_id: "ou_00000000000000000000000000000002", name: "李四" },
            { member_id: "", name: "ignored" },
          ]);
        }
        if (
          url ===
          "https://open.feishu.cn/open-apis/im/v1/chats/oc_00000000000000000000000000000002/members/bots?page_size=100"
        ) {
          return okPage([]);
        }
        if (
          url ===
          "https://open.feishu.cn/open-apis/im/v1/chats/oc_00000000000000000000000000000002/members?member_id_type=open_id&page_size=100"
        ) {
          return okPage([{ member_id: "ou_00000000000000000000000000000001", name: "张三" }]);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const res = await callApi(env, "GET", "/api/feishu/roster");
    expect(res.status).toBe(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.errors).toEqual([]);
    expect(res.body.chats).toEqual([
      {
        chat_id: "oc_00000000000000000000000000000001",
        name: "群一",
        bots: [
          { open_id: "ou_0000000000000000000000000000000b", name: "通知机器人" },
          { open_id: "ou_0000000000000000000000000000000c", name: "备份机器人" },
        ],
        members: [
          { open_id: "ou_00000000000000000000000000000001", name: "张三" },
          { open_id: "ou_00000000000000000000000000000002", name: "李四" },
        ],
      },
      {
        chat_id: "oc_00000000000000000000000000000002",
        name: "群二",
        bots: [],
        members: [{ open_id: "ou_00000000000000000000000000000001", name: "张三" }],
      },
    ]);

    // People are deduped by open_id; cross-chat memberships are merged.
    expect(res.body.people).toEqual([
      {
        open_id: "ou_0000000000000000000000000000000b",
        name: "通知机器人",
        kind: "bot",
        chats: ["oc_00000000000000000000000000000001"],
      },
      {
        open_id: "ou_0000000000000000000000000000000c",
        name: "备份机器人",
        kind: "bot",
        chats: ["oc_00000000000000000000000000000001"],
      },
      {
        open_id: "ou_00000000000000000000000000000001",
        name: "张三",
        kind: "user",
        chats: [
          "oc_00000000000000000000000000000001",
          "oc_00000000000000000000000000000002",
        ],
      },
      {
        open_id: "ou_00000000000000000000000000000002",
        name: "李四",
        kind: "user",
        chats: ["oc_00000000000000000000000000000001"],
      },
    ]);

    expect(res.text).not.toContain(FEISHU_TENANT_TOKEN);
    expect(res.text).not.toContain("test_app_secret");
    for (const call of calls) {
      if (call.url.includes("tenant_access_token")) continue;
      expect((call.init.headers as Record<string, string>).Authorization).toBe(
        `Bearer ${FEISHU_TENANT_TOKEN}`,
      );
    }
    expect(calls.some((c) => c.url.endsWith("page_token=next-chats"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("page_token=next-bots"))).toBe(true);
  });

  it("records a per-chat failure in errors and still returns other chats", async () => {
    const env = adminEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes("tenant_access_token")) {
          return jsonRes({ code: 0, msg: "ok", tenant_access_token: FEISHU_TENANT_TOKEN, expire: 7200 });
        }
        if (url === "https://open.feishu.cn/open-apis/im/v1/chats?page_size=100") {
          return okPage([
            { chat_id: "oc_00000000000000000000000000000001", name: "群一" },
            { chat_id: "oc_00000000000000000000000000000002", name: "群二" },
          ]);
        }
        if (url.includes("/oc_00000000000000000000000000000001/members/bots")) {
          return okPage([{ bot_id: "ou_0000000000000000000000000000000b", bot_name: "机器人" }]);
        }
        if (url.includes("/oc_00000000000000000000000000000001/members?")) {
          return okPage([{ member_id: "ou_00000000000000000000000000000001", name: "张三" }]);
        }
        if (url.includes("/oc_00000000000000000000000000000002/members/bots")) {
          return okPage([]);
        }
        if (url.includes("/oc_00000000000000000000000000000002/members?")) {
          return jsonRes({ code: 99991664, msg: "no permission" }, 200);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const res = await callApi(env, "GET", "/api/feishu/roster");
    expect(res.status).toBe(200);
    expect(res.body.chats).toHaveLength(2);
    expect(res.body.chats[1]).toEqual({
      chat_id: "oc_00000000000000000000000000000002",
      name: "群二",
      bots: [],
      members: [],
    });
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0].chat_id).toBe("oc_00000000000000000000000000000002");
    expect(res.body.errors[0].message).toContain("no permission");
    expect(res.body.people.map((p: any) => p.open_id).sort()).toEqual([
      "ou_00000000000000000000000000000001",
      "ou_0000000000000000000000000000000b",
    ]);
  });

  it("returns a 200 error object when the tenant token or chat listing fails", async () => {
    const env = adminEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ code: 99991663, msg: "invalid app_secret" })),
    );
    const tokenFail = await callApi(env, "GET", "/api/feishu/roster");
    expect(tokenFail.status).toBe(200);
    expect(tokenFail.body.chats).toEqual([]);
    expect(tokenFail.body.people).toEqual([]);
    expect(tokenFail.body.errors).toEqual([]);
    expect(tokenFail.body.error).toContain("feishu token error");

    resetFeishuTokenCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes("tenant_access_token")) {
          return jsonRes({ code: 0, tenant_access_token: FEISHU_TENANT_TOKEN, expire: 7200 });
        }
        return jsonRes({ code: 99991664, msg: "no permission" }, 200);
      }),
    );
    const listFail = await callApi(env, "GET", "/api/feishu/roster");
    expect(listFail.status).toBe(200);
    expect(listFail.body.chats).toEqual([]);
    expect(listFail.body.error).toContain("no permission");
  });
});
