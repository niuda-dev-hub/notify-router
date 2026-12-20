import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { resetFeishuTokenCache } from "../src/channels/feishu";
import { GITHUB_TOKEN_KEY, getSetting, setSetting } from "../src/settings";
import { makeContext, makeEnv } from "./helpers/fixtures";

const ADMIN = ["test", "admin", "token"].join("-");
const TOKEN = ["fake", "github", "token", "1234", "abcd"].join("-");
const FEISHU_TENANT_TOKEN = ["t", "tenant", "token"].join("-");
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
  opts: { token?: string | null; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; text: string }> {
  const { ctx } = makeContext();
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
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

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function headerOf(init: any, name: string): string | undefined {
  const headers = init?.headers ?? {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return String(v);
  }
  return undefined;
}

async function seedGithubToken(env: ReturnType<typeof makeEnv>, token = TOKEN): Promise<void> {
  await setSetting(env, GITHUB_TOKEN_KEY, token);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetFeishuTokenCache();
});

describe("new admin endpoints auth", () => {
  it("returns 401 without a token and 503 when ADMIN_TOKEN is not configured", async () => {
    const env = adminEnv();
    const endpoints: Array<[string, string]> = [
      ["PUT", "/api/github/token"],
      ["GET", "/api/github/status"],
      ["GET", "/api/github/repos"],
      ["GET", "/api/feishu/chats"],
    ];
    for (const [method, path] of endpoints) {
      const res = await callApi(env, method, path, { token: null });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "unauthorized" });
    }
    const noAdmin = makeEnv();
    const unset = await callApi(noAdmin, "GET", "/api/github/status", { token: null });
    expect(unset.status).toBe(503);
    expect(unset.body).toEqual({ error: "admin_token_not_configured" });
  });

  it("returns 404 for unsupported methods on the new endpoints", async () => {
    const env = adminEnv();
    const checks: Array<[string, string]> = [
      ["GET", "/api/github/token"],
      ["PUT", "/api/github/status"],
      ["PUT", "/api/github/repos"],
      ["PUT", "/api/feishu/chats"],
    ];
    for (const [method, path] of checks) {
      const res = await callApi(env, method, path);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
  });
});

describe("PUT /api/github/token", () => {
  it("validates against /user, /user/repos and /user/orgs, stores the token and returns last4 only", async () => {
    const env = adminEnv();
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === "https://api.github.com/user") {
          return jsonRes({ login: "octo-test" }, 200, { "x-oauth-scopes": "repo, read:org, " });
        }
        if (url === "https://api.github.com/user/repos?per_page=1") return jsonRes([], 200);
        if (url === "https://api.github.com/user/orgs") {
          return jsonRes([{ login: "org-one" }, { login: "org-two" }], 200);
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const res = await callApi(env, "PUT", "/api/github/token", {
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      login: "octo-test",
      scopes: ["repo", "read:org"],
      orgs: ["org-one", "org-two"],
      last4: "abcd",
    });
    expect(res.text).not.toContain(TOKEN);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.github.com/user",
      "https://api.github.com/user/repos?per_page=1",
      "https://api.github.com/user/orgs",
    ]);
    for (const call of calls) {
      expect(headerOf(call.init, "Authorization")).toBe(`Bearer ${TOKEN}`);
      expect(headerOf(call.init, "User-Agent")).toBe("notify-router");
      expect(headerOf(call.init, "Accept")).toBe("application/vnd.github+json");
      expect(headerOf(call.init, "X-GitHub-Api-Version")).toBe("2022-11-28");
    }
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBe(TOKEN);
    const row = await env.DB.prepare("SELECT * FROM settings WHERE key = ?")
      .bind(GITHUB_TOKEN_KEY)
      .first<any>();
    expect(row.value).toBe(TOKEN);
    expect(typeof row.updated_at).toBe("string");
  });

  it("returns 400 invalid_github_token on 401/403 and does not store anything", async () => {
    const env = adminEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ message: "Bad credentials" }, 401)),
    );
    const res = await callApi(env, "PUT", "/api/github/token", {
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "invalid_github_token", message: "Bad credentials" });
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBeNull();

    // Failure on a later validation call (e.g. /user/orgs returns 403) must not store either.
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        calls += 1;
        if (url === "https://api.github.com/user") return jsonRes({ login: "octo-test" });
        if (url === "https://api.github.com/user/repos?per_page=1") return jsonRes([]);
        return jsonRes({ message: "Resource not accessible" }, 403);
      }),
    );
    const second = await callApi(env, "PUT", "/api/github/token", {
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(calls).toBe(3);
    expect(second.status).toBe(400);
    expect(second.body).toEqual({
      error: "invalid_github_token",
      message: "Resource not accessible",
    });
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBeNull();
  });

  it("redacts the plaintext token from upstream error messages and validates request bodies", async () => {
    const env = adminEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ message: `Bad credentials for ${TOKEN}` }, 401)),
    );
    const res = await callApi(env, "PUT", "/api/github/token", {
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_github_token");
    expect(res.text).not.toContain(TOKEN);
    expect(res.body.message).toContain("***");

    for (const body of ["{not json", "[]", JSON.stringify({})]) {
      const bad = await callApi(env, "PUT", "/api/github/token", { body });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: "invalid_body" });
    }
    const blank = await callApi(env, "PUT", "/api/github/token", {
      body: JSON.stringify({ token: "   " }),
    });
    expect(blank.status).toBe(400);
    expect(blank.body.error).toBe("invalid_github_token");
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBeNull();
  });

  it("never leaks the token through console logging", async () => {
    const env = adminEnv();
    const logs: unknown[][] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => logs.push(args));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => logs.push(args));
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => logs.push(args));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url === "https://api.github.com/user") return jsonRes({ login: "octo-test" });
        if (url === "https://api.github.com/user/repos?per_page=1") return jsonRes([]);
        return jsonRes([]);
      }),
    );
    const res = await callApi(env, "PUT", "/api/github/token", {
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });
});

describe("GET /api/github/status", () => {
  it("reports not configured without calling GitHub", async () => {
    const env = adminEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/github/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ configured: false, valid: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-validates the stored token against /user and reports login/scopes/last4", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    const fetchMock = vi.fn(async (_input: any, init?: any) => {
      expect(headerOf(init, "Authorization")).toBe(`Bearer ${TOKEN}`);
      return jsonRes({ login: "octo-test" }, 200, { "x-oauth-scopes": "repo,admin:org" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/github/status");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as any[])[0])).toBe("https://api.github.com/user");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      valid: true,
      login: "octo-test",
      scopes: ["repo", "admin:org"],
      last4: "abcd",
    });
    expect(res.text).not.toContain(TOKEN);
  });

  it("reports valid=false with a redacted message when the stored token is rejected", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ message: `Bad credentials (${TOKEN})` }, 401)),
    );
    const res = await callApi(env, "GET", "/api/github/status");
    expect(res.status).toBe(200);
    expect(res.body.configured).toBe(true);
    expect(res.body.valid).toBe(false);
    expect(res.body.last4).toBe("abcd");
    expect(res.body.message).toContain("Bad credentials");
    expect(res.text).not.toContain(TOKEN);
  });
});

describe("GET /api/github/repos", () => {
  it("returns 400 github_token_not_configured when no token is stored", async () => {
    const env = adminEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/github/repos");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "github_token_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches up to 3 pages, dedupes by full_name, sorts and strips extra fields", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    const pageNames = [
      Array.from({ length: 100 }, (_, i) => `org/r-${String(99 - i).padStart(3, "0")}`),
      [
        "org/aaa",
        ...Array.from({ length: 98 }, (_, i) => `org/p-${String(i).padStart(3, "0")}`),
        "org/r-099",
      ],
      ["org/zzz", "org/r-099", "org/mmm"],
    ];
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        urls.push(url);
        const page = /[?&]page=(\d+)/.exec(url);
        const idx = page ? Number(page[1]) - 1 : 0;
        const names = pageNames[idx] ?? [];
        return jsonRes(
          names.map((full_name, i) => ({
            full_name,
            private: i % 2 === 0,
            archived: i === 0,
            description: i === 0 ? null : `desc ${full_name}`,
            html_url: `https://github.com/${full_name}`,
            owner: { login: "ignored" },
          })),
        );
      }),
    );

    const res = await callApi(env, "GET", "/api/github/repos");
    expect(res.status).toBe(200);
    expect(urls).toEqual([
      "https://api.github.com/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member",
      "https://api.github.com/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member&page=2",
      "https://api.github.com/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member&page=3",
    ]);
    // Dedupe across pages: org/r-099 appears on all three pages, org/aaa only on page 2,
    // org/zzz and org/mmm only on page 3; a 4th page is never requested.
    const names = res.body.repos.map((r: any) => r.full_name);
    expect(names).toHaveLength(100 + 1 + 98 + 2);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
    expect(names).toContain("org/zzz");
    expect(names).toContain("org/mmm");
    expect(res.body.repos[0]).toEqual({
      full_name: "org/aaa",
      private: true,
      archived: true,
      description: null,
    });
    const r099 = res.body.repos.find((r: any) => r.full_name === "org/r-099");
    expect(r099).toEqual({
      full_name: "org/r-099",
      private: true,
      archived: true,
      description: null,
    });
    for (const repo of res.body.repos) {
      expect(Object.keys(repo).sort()).toEqual(["archived", "description", "full_name", "private"]);
    }
    expect(res.text).not.toContain(TOKEN);
  });

  it("stops after the first page when fewer than 100 repos are returned", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    const fetchMock = vi.fn(async () =>
      jsonRes([
        { full_name: "org/b", private: false, archived: false, description: null },
        { full_name: "org/a", private: true, archived: true, description: "A" },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/github/repos");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.body.repos.map((r: any) => r.full_name)).toEqual(["org/a", "org/b"]);
    expect(res.body.repos[1]).toEqual({
      full_name: "org/b",
      private: false,
      archived: false,
      description: null,
    });
  });

  it("maps a 401 from GitHub to 400 invalid_github_token without leaking the token", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ message: `token ${TOKEN} expired` }, 401)),
    );
    const res = await callApi(env, "GET", "/api/github/repos");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_github_token");
    expect(res.text).not.toContain(TOKEN);
  });
});

describe("GET /api/feishu/chats", () => {
  it("exchanges FEISHU_APP_ID/SECRET for a tenant token and lists chats", async () => {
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
          return jsonRes({
            code: 0,
            msg: "ok",
            data: {
              items: [
                { chat_id: "oc_fake_chat_1", name: "群一" },
                { chat_id: "oc_fake_chat_2", name: "群二" },
                { chat_id: "", name: "ignored" },
              ],
              has_more: false,
            },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const res = await callApi(env, "GET", "/api/feishu/chats");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      chats: [
        { chat_id: "oc_fake_chat_1", name: "群一" },
        { chat_id: "oc_fake_chat_2", name: "群二" },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal");
    const tokenBody = JSON.parse(calls[0].init.body);
    expect(tokenBody).toEqual({ app_id: "cli_test_app", app_secret: "test_app_secret" });
    expect(calls[1].url).toBe("https://open.feishu.cn/open-apis/im/v1/chats?page_size=100");
    expect(headerOf(calls[1].init, "Authorization")).toBe(`Bearer ${FEISHU_TENANT_TOKEN}`);
    expect(res.text).not.toContain("test_app_secret");
    expect(res.text).not.toContain(FEISHU_TENANT_TOKEN);
  });

  it("returns {chats:[], error} on token or list failures", async () => {
    const env = adminEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ code: 99991663, msg: "invalid app_secret" })),
    );
    const tokenFail = await callApi(env, "GET", "/api/feishu/chats");
    expect(tokenFail.status).toBe(200);
    expect(tokenFail.body.chats).toEqual([]);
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
    const listFail = await callApi(env, "GET", "/api/feishu/chats");
    expect(listFail.status).toBe(200);
    expect(listFail.body.chats).toEqual([]);
    expect(listFail.body.error).toContain("no permission");

    resetFeishuTokenCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const netFail = await callApi(env, "GET", "/api/feishu/chats");
    expect(netFail.status).toBe(200);
    expect(netFail.body).toEqual({ chats: [], error: "network down" });
  });

  it("returns {chats:[], error} when Feishu app credentials are missing", async () => {
    const env = adminEnv({ FEISHU_APP_ID: undefined, FEISHU_APP_SECRET: undefined });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/feishu/chats");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ chats: [], error: "feishu_app_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
