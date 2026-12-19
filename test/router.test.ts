import { describe, expect, it } from "vitest";
import { eventBranch, eventConclusion, eventDraft, matchPattern, matchRoutes, matchesRoute } from "../src/router";
import { parseConfig, type RouteRule } from "../src/config";
import { PR_PAYLOAD, TEST_ROUTES, WORKFLOW_PAYLOAD } from "./helpers/fixtures";

const prCtx = {
  repo: "niuda-dev-hub/notify-router",
  event: "pull_request",
  action: "opened",
  payload: PR_PAYLOAD,
};

function rule(overrides: Partial<RouteRule> = {}): RouteRule {
  return {
    match: { repo: ["niuda-dev-hub/*"], event: ["pull_request"], action: ["opened"] },
    channels: [{ type: "feishu", target: "oc_demo" }],
    ...overrides,
  };
}

describe("matchPattern", () => {
  it("supports exact, wildcard and prefix patterns", () => {
    expect(matchPattern("*", "anything/here")).toBe(true);
    expect(matchPattern("niuda-dev-hub/*", "niuda-dev-hub/notify-router")).toBe(true);
    expect(matchPattern("niuda-dev-hub/*", "other-org/notify-router")).toBe(false);
    expect(matchPattern("niuda-dev-hub/notify-router", "niuda-dev-hub/notify-router")).toBe(true);
    expect(matchPattern("niuda-dev-hub/notify-router", "niuda-dev-hub/other")).toBe(false);
    expect(matchPattern("main", "main")).toBe(true);
    expect(matchPattern("release/*", "release/v1")).toBe(true);
    expect(matchPattern("main", "maintenance")).toBe(false);
  });
});

describe("matchesRoute", () => {
  it("matches repo/event/action", () => {
    expect(matchesRoute(rule(), prCtx)).toBe(true);
    expect(matchesRoute(rule({ match: { repo: ["other/*"], event: ["pull_request"], action: ["opened"] } }), prCtx)).toBe(false);
    expect(matchesRoute(rule({ match: { repo: ["*"], event: ["issues"], action: ["opened"] } }), prCtx)).toBe(false);
    expect(matchesRoute(rule({ match: { repo: ["*"], event: ["pull_request"], action: ["closed"] } }), prCtx)).toBe(false);
  });

  it("treats action as optional", () => {
    const r = rule({ match: { repo: ["*"], event: ["pull_request"] } });
    expect(matchesRoute(r, prCtx)).toBe(true);
    expect(matchesRoute(r, { ...prCtx, action: "synchronize" })).toBe(true);
  });

  it("applies the draft filter", () => {
    expect(matchesRoute(rule({ match: { repo: ["*"], event: ["pull_request"], filters: { draft: false } } }), prCtx)).toBe(true);
    expect(matchesRoute(rule({ match: { repo: ["*"], event: ["pull_request"], filters: { draft: true } } }), prCtx)).toBe(false);
    const draftPayload = { ...PR_PAYLOAD, pull_request: { ...PR_PAYLOAD.pull_request, draft: true } };
    expect(
      matchesRoute(rule({ match: { repo: ["*"], event: ["pull_request"], filters: { draft: true } } }), {
        ...prCtx,
        payload: draftPayload,
      }),
    ).toBe(true);
  });

  it("matches branch against the PR base branch and against push refs", () => {
    expect(
      matchesRoute(
        rule({ match: { repo: ["*"], event: ["pull_request"], filters: { branch: ["main"] } } }),
        prCtx,
      ),
    ).toBe(true);
    expect(
      matchesRoute(
        rule({ match: { repo: ["*"], event: ["pull_request"], filters: { branch: ["develop"] } } }),
        prCtx,
      ),
    ).toBe(false);
    const pushCtx = {
      repo: "niuda-dev-hub/notify-router",
      event: "push",
      payload: { ref: "refs/heads/main", repository: { full_name: "niuda-dev-hub/notify-router" } },
    };
    expect(eventBranch(pushCtx.payload)).toBe("main");
    expect(
      matchesRoute(rule({ match: { repo: ["*"], event: ["push"], filters: { branch: ["main"] } } }), pushCtx),
    ).toBe(true);
    expect(
      matchesRoute(rule({ match: { repo: ["*"], event: ["push"], filters: { branch: ["release/*"] } } }), pushCtx),
    ).toBe(false);
  });

  it("matches conclusion for workflow_run events and rejects missing conclusions", () => {
    const wfCtx = {
      repo: "niuda-dev-hub/notify-router",
      event: "workflow_run",
      action: "completed",
      payload: WORKFLOW_PAYLOAD,
    };
    expect(eventConclusion(wfCtx.payload)).toBe("failure");
    const r = rule({
      match: { repo: ["*"], event: ["workflow_run"], action: ["completed"], filters: { conclusion: ["failure", "timed_out"] } },
    });
    expect(matchesRoute(r, wfCtx)).toBe(true);
    const ok = { ...WORKFLOW_PAYLOAD, workflow_run: { ...WORKFLOW_PAYLOAD.workflow_run, conclusion: "success" } };
    expect(matchesRoute(r, { ...wfCtx, payload: ok })).toBe(false);
    const noConclusion = { ...WORKFLOW_PAYLOAD, workflow_run: { ...WORKFLOW_PAYLOAD.workflow_run, conclusion: null } };
    expect(matchesRoute(r, { ...wfCtx, payload: noConclusion })).toBe(false);
  });

  it("rejects when a filter value is absent from the payload", () => {
    const r = rule({ match: { repo: ["*"], event: ["pull_request"], filters: { draft: false } } });
    expect(eventDraft({})).toBeUndefined();
    expect(matchesRoute(r, { repo: "a/b", event: "pull_request", payload: { action: "opened" } })).toBe(false);
  });
});

describe("matchRoutes", () => {
  it("returns every matching rule from ROUTES_JSON", () => {
    const { routes } = parseConfig(JSON.stringify(TEST_ROUTES));
    const prRoutes = matchRoutes(routes, prCtx);
    expect(prRoutes.map((r) => r.name)).toEqual(["PR opened → feishu"]);

    const wfRoutes = matchRoutes(routes, {
      repo: "niuda-dev-hub/notify-router",
      event: "workflow_run",
      action: "completed",
      payload: WORKFLOW_PAYLOAD,
    });
    expect(wfRoutes.map((r) => r.name)).toEqual(["CI failure → telegram"]);
  });
});
