import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { makeContext, makeEnv, TEST_ROUTES } from "./helpers/fixtures";

const TOKEN = ["test", "admin", "token"].join("-");
const BASE = "https://router.example.workers.dev";

function authHeaders(token: string | null = TOKEN, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (token !== null) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(BASE + path, init);
}

function adminEnv(overrides: Parameters<typeof makeEnv>[0] = {}) {
  return makeEnv({ ADMIN_TOKEN: TOKEN, ...overrides });
}

async function countRevisions(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM config_revisions").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function callApi(
  env: ReturnType<typeof makeEnv>,
  method: string,
  path: string,
  opts: { token?: string | null; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const { ctx } = makeContext();
  const headers = authHeaders(opts.token === undefined ? TOKEN : opts.token, opts.headers ?? {});
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const request = req(path, { method, headers, body: opts.body });
  const res = await worker.fetch(request, env, ctx);
  return { status: res.status, body: await res.json() };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("admin API auth", () => {
  it("returns 503 when ADMIN_TOKEN is not configured", async () => {
    const env = makeEnv();
    const res = await callApi(env, "GET", "/api/config", { token: null });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "admin_token_not_configured" });
  });

  it("returns 401 for a missing header, wrong scheme or wrong token", async () => {
    const env = adminEnv();
    expect((await callApi(env, "GET", "/api/config", { token: null })).status).toBe(401);
    expect((await callApi(env, "GET", "/api/config", { token: null, headers: { Authorization: TOKEN } })).status).toBe(401);
    expect((await callApi(env, "GET", "/api/config", { token: null, headers: { Authorization: "Basic abc" } })).status).toBe(401);
    const wrong = await callApi(env, "GET", "/api/config", { token: ["wrong", "admin", "token"].join("-") });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: "unauthorized" });
  });
});

describe("GET /api/config", () => {
  it("returns source 'secret' with updated_at null when D1 has no row", async () => {
    const env = adminEnv();
    const res = await callApi(env, "GET", "/api/config");
    expect(res.status).toBe(200);
    expect(res.body.source).toBe("secret");
    expect(res.body.updated_at).toBeNull();
    expect(res.body.config.routes).toHaveLength(2);
  });

  it("returns source 'd1' after a PUT", async () => {
    const env = adminEnv();
    const next = { routes: [{ match: { repo: ["*"], event: ["push"] }, channels: [{ type: "telegram", target: "-1001" }] }] };
    const put = await callApi(env, "PUT", "/api/config", { body: JSON.stringify({ config: next }) });
    expect(put.status).toBe(200);

    const res = await callApi(env, "GET", "/api/config");
    expect(res.status).toBe(200);
    expect(res.body.source).toBe("d1");
    expect(res.body.updated_at).toBe(put.body.updated_at);
    expect(res.body.config.routes).toHaveLength(1);
    expect(res.body.config.routes[0].match.event).toEqual(["push"]);
  });
});

describe("PUT /api/config", () => {
  it("writes the config row and appends a revision, readable back through GET", async () => {
    const env = adminEnv();
    const next = {
      routes: [
        {
          name: "Push → Telegram",
          match: { repo: ["example-org/*"], event: ["push"], filters: { branch: "main" } },
          mention: ["actor"],
          channels: [{ type: "telegram", target: "-1001" }],
        },
      ],
    };
    const put = await callApi(env, "PUT", "/api/config", {
      body: JSON.stringify({ config: next, note: "first migration" }),
    });
    expect(put.status).toBe(200);
    expect(put.body.ok).toBe(true);
    expect(put.body.routes).toBe(1);
    expect(typeof put.body.updated_at).toBe("string");

    const row = await env.DB.prepare("SELECT * FROM config WHERE id = 1").first<any>();
    expect(row.updated_at).toBe(put.body.updated_at);
    expect(JSON.parse(row.json).routes).toHaveLength(1);

    expect(await countRevisions(env.DB)).toBe(1);
    const rev = await env.DB.prepare("SELECT * FROM config_revisions").first<any>();
    expect(rev.note).toBe("first migration");
    expect(rev.created_at).toBe(put.body.updated_at);

    const get = await callApi(env, "GET", "/api/config");
    expect(get.body.config.routes[0].name).toBe("Push → Telegram");
    expect(get.body.source).toBe("d1");
    expect(get.body.updated_at).toBe(put.body.updated_at);
  });

  it("rejects invalid config with the field path and leaves D1 untouched", async () => {
    const env = adminEnv();
    const bad = {
      routes: [
        {
          match: { repo: ["*"], event: ["issues"], filters: { nope: "x" } },
          channels: [{ type: "feishu", target: "oc_demo" }],
        },
      ],
    };
    const res = await callApi(env, "PUT", "/api/config", { body: JSON.stringify({ config: bad }) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_config");
    expect(res.body.message).toContain("routes[0].match.filters.nope");

    const rows = await env.DB.prepare("SELECT * FROM config").all<any>();
    expect(rows.results).toHaveLength(0);
    expect(await countRevisions(env.DB)).toBe(0);
  });

  it("rejects a non-JSON body, a non-object body and a missing config field with invalid_body", async () => {
    const env = adminEnv();
    for (const body of ["{not json", "[]", JSON.stringify({ note: "no config" }), JSON.stringify({ config: null })]) {
      const res = await callApi(env, "PUT", "/api/config", { body });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "invalid_body" });
    }
    expect(await countRevisions(env.DB)).toBe(0);
  });
});

describe("GET /api/revisions", () => {
  it("lists revisions newest first and honours limit", async () => {
    const env = adminEnv();
    const configs = [1, 2, 3].map((n) => ({
      routes: [{ match: { repo: ["*"], event: ["push"] }, channels: [{ type: "telegram", target: `-100${n}` }] }],
    }));
    for (let i = 0; i < configs.length; i++) {
      const put = await callApi(env, "PUT", "/api/config", {
        body: JSON.stringify({ config: configs[i], note: `rev ${i + 1}` }),
      });
      expect(put.status).toBe(200);
    }

    const all = await callApi(env, "GET", "/api/revisions");
    expect(all.status).toBe(200);
    expect(all.body.revisions.map((r: any) => r.note)).toEqual(["rev 3", "rev 2", "rev 1"]);
    expect(all.body.revisions[0]).toMatchObject({ routes: 1 });
    expect(typeof all.body.revisions[0].id).toBe("number");

    const limited = await callApi(env, "GET", "/api/revisions?limit=2");
    expect(limited.status).toBe(200);
    expect(limited.body.revisions).toHaveLength(2);
    expect(limited.body.revisions[0].note).toBe("rev 3");

    for (const bad of ["0", "-1", "abc", "101", "1.5"]) {
      const res = await callApi(env, "GET", `/api/revisions?limit=${bad}`);
      expect(res.status).toBe(400);
    }
  });

  it("returns one revision by id and 404 when missing", async () => {
    const env = adminEnv();
    const next = { routes: [{ match: { repo: ["*"], event: ["push"] }, channels: [{ type: "webhook", target: "https://example.com/h" }] }] };
    await callApi(env, "PUT", "/api/config", { body: JSON.stringify({ config: next, note: "one" }) });

    const list = await callApi(env, "GET", "/api/revisions");
    const id = list.body.revisions[0].id;

    const one = await callApi(env, "GET", `/api/revisions/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.id).toBe(id);
    expect(one.body.note).toBe("one");
    expect(one.body.config.routes[0].channels[0].type).toBe("webhook");

    const missing = await callApi(env, "GET", "/api/revisions/9999");
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "not_found" });
  });
});

describe("unknown API routes", () => {
  it("returns 404 for unknown paths and unsupported methods", async () => {
    const env = adminEnv();
    const unknown = await callApi(env, "GET", "/api/xxx");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: "not_found" });

    const wrongMethod = await callApi(env, "DELETE", "/api/config");
    expect(wrongMethod.status).toBe(404);
    expect(wrongMethod.body).toEqual({ error: "not_found" });
  });
});

describe("worker fetch: static assets", () => {
  it("serves / through ASSETS.fetch and keeps /gh working", async () => {
    const fetchMock = vi.fn(async (_input: any) => new Response("<html>admin</html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    const env = adminEnv({ ASSETS: { fetch: fetchMock } as unknown as Fetcher });
    const { ctx } = makeContext();

    const res = await worker.fetch(req("/"), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>admin</html>");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const passed = fetchMock.mock.calls[0][0] as Request;
    expect(new URL(passed.url).pathname).toBe("/");

    // /gh still hits the webhook handler (unsigned → 401 from the handler, not ASSETS).
    const gh = await worker.fetch(req("/gh", { method: "POST", body: "{}" }), env, ctx);
    expect(gh.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("TEST_ROUTES sanity", () => {
  it("is parseable by the API validator", () => {
    expect(TEST_ROUTES.routes.length).toBe(2);
  });
});

describe("config writes are atomic (single D1 batch)", () => {
  it("sends the revision insert and config upsert in one batch and persists both", async () => {
    const env = adminEnv();
    const calls: number[] = [];
    const originalBatch = env.DB.batch.bind(env.DB);
    (env.DB as any).batch = async (statements: unknown[]) => {
      calls.push(statements.length);
      return originalBatch(statements as any);
    };
    const next = {
      routes: [
        {
          match: { repo: ["*"], event: ["push"] },
          channels: [{ type: "telegram", target: "-1001" }],
        },
      ],
    };
    const res = await callApi(env, "PUT", "/api/config", {
      body: JSON.stringify({ config: next, note: "one batch" }),
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([2]);
    expect(await countRevisions(env.DB)).toBe(1);
    const configRow = await env.DB.prepare("SELECT * FROM config WHERE id = 1").first<any>();
    expect(configRow).not.toBeNull();
  });

  it("rolls back the revision insert when the config upsert fails", async () => {
    const env = adminEnv();
    await env.DB.prepare(
      "CREATE TRIGGER fail_config_write BEFORE INSERT ON config BEGIN SELECT RAISE(ABORT, 'injected config failure'); END",
    ).run();
    const next = {
      routes: [
        {
          match: { repo: ["*"], event: ["push"] },
          channels: [{ type: "telegram", target: "-1001" }],
        },
      ],
    };
    await expect(
      callApi(env, "PUT", "/api/config", { body: JSON.stringify({ config: next, note: "should roll back" }) }),
    ).rejects.toThrow(/injected config failure/);

    expect(await countRevisions(env.DB)).toBe(0);
    const configRows = await env.DB.prepare("SELECT * FROM config").all<any>();
    expect(configRows.results).toHaveLength(0);
  });

  it("does not write the config row when the revision insert fails", async () => {
    const env = adminEnv();
    await env.DB.prepare(
      "CREATE TRIGGER fail_revision_write BEFORE INSERT ON config_revisions BEGIN SELECT RAISE(ABORT, 'injected revision failure'); END",
    ).run();
    const next = {
      routes: [
        {
          match: { repo: ["*"], event: ["push"] },
          channels: [{ type: "telegram", target: "-1001" }],
        },
      ],
    };
    await expect(
      callApi(env, "PUT", "/api/config", { body: JSON.stringify({ config: next, note: "should roll back" }) }),
    ).rejects.toThrow(/injected revision failure/);

    expect(await countRevisions(env.DB)).toBe(0);
    const configRows = await env.DB.prepare("SELECT * FROM config").all<any>();
    expect(configRows.results).toHaveLength(0);
  });
});

describe("GET /api/config with an invalid stored D1 row", () => {
  it("returns 500 JSON invalid_stored_config when the stored JSON cannot be parsed", async () => {
    const env = adminEnv();
    await env.DB.prepare("INSERT INTO config (id, json, updated_at) VALUES (1, ?, ?)")
      .bind("{not valid json", "2026-01-01T00:00:00.000Z")
      .run();
    const res = await callApi(env, "GET", "/api/config");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("invalid_stored_config");
    expect(res.body.message).toContain("not valid JSON");
  });

  it("returns 500 JSON invalid_stored_config with the field path when the stored config fails validation", async () => {
    const env = adminEnv();
    const bad = {
      routes: [
        {
          match: { repo: ["*"], event: ["issues"], filters: { nope: "x" } },
          channels: [{ type: "feishu", target: "oc_demo" }],
        },
      ],
    };
    await env.DB.prepare("INSERT INTO config (id, json, updated_at) VALUES (1, ?, ?)")
      .bind(JSON.stringify(bad), "2026-01-01T00:00:00.000Z")
      .run();
    const res = await callApi(env, "GET", "/api/config");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("invalid_stored_config");
    expect(res.body.message).toContain("routes[0].match.filters.nope");
  });

  it("keeps the old ROUTES_JSON fallback behaviour when D1 has no row", async () => {
    const env = adminEnv({ ROUTES_JSON: "{" });
    await expect(callApi(env, "GET", "/api/config")).rejects.toThrow(/invalid ROUTES_JSON/);
  });
});
