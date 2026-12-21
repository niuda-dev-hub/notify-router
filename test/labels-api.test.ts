import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { GITHUB_TOKEN_KEY, getSetting, setSetting } from "../src/settings";
import { makeContext, makeEnv } from "./helpers/fixtures";

const ADMIN = ["test", "admin", "token"].join("-");
const TOKEN = ["fake", "github", "token", "1234", "abcd"].join("-");
const BASE = "https://router.example.workers.dev";

function adminEnv(overrides: Parameters<typeof makeEnv>[0] = {}) {
  return makeEnv({ ADMIN_TOKEN: ADMIN, ...overrides });
}

async function callApi(
  env: ReturnType<typeof makeEnv>,
  method: string,
  path: string,
  opts: { token?: string | null } = {},
): Promise<{ status: number; body: any; text: string; headers: Headers }> {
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
  return { status: res.status, body, text, headers: res.headers };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function seedGithubToken(env: ReturnType<typeof makeEnv>, token = TOKEN): Promise<void> {
  await setSetting(env, GITHUB_TOKEN_KEY, token);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/github/labels", () => {
  it("requires admin auth", async () => {
    const env = adminEnv();
    const res = await callApi(env, "GET", "/api/github/labels?repo=owner/repo", { token: null });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("returns 404 for unsupported methods", async () => {
    const env = adminEnv();
    const res = await callApi(env, "PUT", "/api/github/labels?repo=owner/repo");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("lists labels sorted and deduped with the stored token", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === "https://api.github.com/repos/owner/repo/labels?per_page=100") {
          return jsonRes([
            { name: "ready", id: 3 },
            { name: "bug", id: 1 },
            { name: "bug", id: 4 },
            { name: "" },
            { name: 42 },
            null,
          ]);
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const res = await callApi(env, "GET", "/api/github/labels?repo=owner/repo");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ repo: "owner/repo", labels: ["bug", "ready"] });
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.github.com/repos/owner/repo/labels?per_page=100");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["User-Agent"]).toBe("notify-router");
    expect(headers.Accept).toBe("application/vnd.github+json");
    expect(res.text).not.toContain(TOKEN);
  });

  it("rejects malformed repo values before calling GitHub", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const badRepos = ["", "owner", "owner/repo/extra", "owner/..", "../repo", "owner/re po", "owner/repo?x=1"];
    for (const repo of badRepos) {
      const res = await callApi(env, "GET", `/api/github/labels?repo=${encodeURIComponent(repo)}`);
      expect(res.status, `repo=${repo}`).toBe(400);
      expect(res.body).toEqual({ error: "invalid_repo" });
    }
    const missing = await callApi(env, "GET", "/api/github/labels");
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: "invalid_repo" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns github_token_not_configured when no token is stored", async () => {
    const env = adminEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi(env, "GET", "/api/github/labels?repo=owner/repo");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "github_token_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getSetting(env, GITHUB_TOKEN_KEY)).toBeNull();
  });

  it("maps GitHub 401/403 to 400 invalid_github_token without leaking the token", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    for (const status of [401, 403]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonRes({ message: `Bad credentials for ${TOKEN}` }, status)),
      );
      const res = await callApi(env, "GET", "/api/github/labels?repo=owner/repo");
      expect(res.status, `status=${status}`).toBe(400);
      expect(res.body.error).toBe("invalid_github_token");
      expect(res.body.message).toContain("***");
      expect(res.text).not.toContain(TOKEN);
    }
  });

  it("maps other GitHub failures to 502 github_unavailable with a redacted message", async () => {
    const env = adminEnv();
    await seedGithubToken(env);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ message: `boom ${TOKEN}` }, 500)),
    );
    const res = await callApi(env, "GET", "/api/github/labels?repo=owner/repo");
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("github_unavailable");
    expect(res.body.message).toContain("***");
    expect(res.text).not.toContain(TOKEN);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`network down ${TOKEN}`);
      }),
    );
    const net = await callApi(env, "GET", "/api/github/labels?repo=owner/repo");
    expect(net.status).toBe(502);
    expect(net.body.error).toBe("github_unavailable");
    expect(net.text).not.toContain(TOKEN);
  });
});
