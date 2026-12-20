import { describe, expect, it } from "vitest";
import {
  eventBranch,
  eventChangedLabel,
  eventConclusion,
  eventDraft,
  eventReviewState,
  matchPattern,
  matchRoutes,
  matchesRoute,
} from "../src/router";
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

function reviewPayload(state?: unknown, extra: Record<string, unknown> = {}) {
  const review: Record<string, unknown> = {
    user: { login: "bob" },
    html_url: "https://github.com/niuda-dev-hub/notify-router/pull/42#pullrequestreview-1",
  };
  if (state !== undefined) review.state = state;
  return {
    action: "submitted",
    review,
    pull_request: { number: 42, title: "Add retry backoff", html_url: "https://github.com/x/y/pull/42" },
    repository: { full_name: "niuda-dev-hub/notify-router" },
    sender: { login: "bob" },
    ...extra,
  };
}

function reviewCtx(payload: any, action = "submitted") {
  return { repo: "niuda-dev-hub/notify-router", event: "pull_request_review", action, payload };
}

function reviewRule(reviewState: string[] | string) {
  return rule({
    match: { repo: ["*"], event: ["pull_request_review"], action: ["submitted"], filters: { reviewState: [reviewState].flat() } },
  });
}

describe("reviewState filter", () => {
  it("distinguishes approved / changes_requested / commented on submitted reviews", () => {
    const approved = reviewRule("approved");
    expect(matchesRoute(approved, reviewCtx(reviewPayload("approved")))).toBe(true);
    expect(matchesRoute(approved, reviewCtx(reviewPayload("changes_requested")))).toBe(false);
    expect(matchesRoute(approved, reviewCtx(reviewPayload("commented")))).toBe(false);
  });

  it("treats an array as OR across states", () => {
    const r = reviewRule(["approved", "changes_requested"]);
    expect(matchesRoute(r, reviewCtx(reviewPayload("approved")))).toBe(true);
    expect(matchesRoute(r, reviewCtx(reviewPayload("changes_requested")))).toBe(true);
    expect(matchesRoute(r, reviewCtx(reviewPayload("commented")))).toBe(false);
  });

  it("normalizes case and surrounding whitespace on both sides", () => {
    expect(matchesRoute(reviewRule(["APPROVED"]), reviewCtx(reviewPayload("approved")))).toBe(true);
    expect(matchesRoute(reviewRule(" approved "), reviewCtx(reviewPayload("Approved")))).toBe(true);
    expect(matchesRoute(reviewRule("approved"), reviewCtx(reviewPayload("  APPROVED  ")))).toBe(true);
    expect(eventReviewState(reviewPayload("approved"))).toBe("approved");
  });

  it("does not match when review.state is missing, blank or not a string", () => {
    expect(eventReviewState({})).toBeUndefined();
    expect(eventReviewState({ review: {} })).toBeUndefined();
    expect(eventReviewState({ review: { state: "" } })).toBeUndefined();
    expect(eventReviewState({ review: { state: "   " } })).toBeUndefined();
    expect(eventReviewState({ review: { state: 42 } })).toBeUndefined();
    const r = reviewRule("approved");
    expect(matchesRoute(r, reviewCtx(reviewPayload(undefined)))).toBe(false);
    expect(matchesRoute(r, reviewCtx(reviewPayload(42)))).toBe(false);
    expect(matchesRoute(r, reviewCtx({ ...reviewPayload("approved"), review: null }))).toBe(false);
  });

  it("does not match on events other than pull_request_review", () => {
    const r = reviewRule("approved");
    const prLike = { repo: "niuda-dev-hub/notify-router", event: "pull_request", action: "submitted", payload: reviewPayload("approved") };
    expect(matchesRoute(r, prLike)).toBe(false);
  });

  it("never degrades an empty/undefined reviewState into a wildcard at runtime", () => {
    const empty = rule({ match: { repo: ["*"], event: ["pull_request_review"], filters: { reviewState: [] } } });
    expect(matchesRoute(empty, reviewCtx(reviewPayload("approved")))).toBe(false);
    const legacyEmpty = rule({ match: { repo: ["*"], event: ["workflow_run"], filters: { conclusion: [] } } });
    expect(
      matchesRoute(legacyEmpty, { repo: "a/b", event: "workflow_run", payload: WORKFLOW_PAYLOAD }),
    ).toBe(false);
  });
});

describe("changedLabel filter", () => {
  function labelCtx(event: string, action: string, label: unknown, extra: Record<string, unknown> = {}) {
    const payload: Record<string, unknown> = {
      action,
      ...extra,
      repository: { full_name: "niuda-dev-hub/notify-router" },
    };
    if (label !== undefined) payload.label = label;
    return { repo: "niuda-dev-hub/notify-router", event, action, payload };
  }

  function labelRule(changedLabel: string[], action: string[] = ["labeled"]) {
    return rule({
      match: { repo: ["*"], event: ["issues"], action, filters: { changedLabel } },
    });
  }

  it("matches issues.labeled when payload.label.name is one of the configured labels", () => {
    expect(matchesRoute(labelRule(["ready", "blocked"]), labelCtx("issues", "labeled", { name: "ready" }))).toBe(true);
    expect(matchesRoute(labelRule(["ready", "blocked"]), labelCtx("issues", "labeled", { name: "blocked" }))).toBe(true);
    expect(eventChangedLabel({ label: { name: "ready" } })).toBe("ready");
  });

  it("does not match other labels even when the issue already carries the configured label", () => {
    const ctx = labelCtx("issues", "labeled", { name: "documentation" }, {
      issue: { number: 7, labels: [{ name: "ready" }, { name: "documentation" }] },
    });
    expect(matchesRoute(labelRule(["ready"]), ctx)).toBe(false);
  });

  it("does not match unlabeled or opened actions", () => {
    expect(matchesRoute(labelRule(["ready"]), labelCtx("issues", "unlabeled", { name: "ready" }))).toBe(false);
    expect(
      matchesRoute(
        labelRule(["ready"]),
        labelCtx("issues", "opened", { name: "ready" }, { issue: { number: 7, labels: [{ name: "ready" }] } }),
      ),
    ).toBe(false);
    // Rule without action: unlabeled and opened must still not match.
    expect(
      matchesRoute(
        rule({ match: { repo: ["*"], event: ["issues"], filters: { changedLabel: ["ready"] } } }),
        labelCtx("issues", "unlabeled", { name: "ready" }),
      ),
    ).toBe(false);
    expect(
      matchesRoute(
        rule({ match: { repo: ["*"], event: ["issues"], filters: { changedLabel: ["ready"] } } }),
        labelCtx("issues", "opened", { name: "ready" }),
      ),
    ).toBe(false);
    // Unlabeled matches only when the rule explicitly lists the action.
    expect(
      matchesRoute(labelRule(["ready"], ["labeled", "unlabeled"]), labelCtx("issues", "unlabeled", { name: "ready" })),
    ).toBe(true);
  });

  it("matches pull_request.labeled / unlabeled as well", () => {
    const prRule = rule({
      match: { repo: ["*"], event: ["pull_request"], filters: { changedLabel: ["ready"] } },
    });
    expect(matchesRoute(prRule, labelCtx("pull_request", "labeled", { name: "ready" }))).toBe(true);
    expect(matchesRoute(prRule, labelCtx("pull_request", "labeled", { name: "docs" }))).toBe(false);
    // unlabeled needs an explicit opt-in in match.action
    expect(matchesRoute(prRule, labelCtx("pull_request", "unlabeled", { name: "ready" }))).toBe(false);
    const prRuleUnlabeled = rule({
      match: { repo: ["*"], event: ["pull_request"], action: ["labeled", "unlabeled"], filters: { changedLabel: ["ready"] } },
    });
    expect(matchesRoute(prRuleUnlabeled, labelCtx("pull_request", "unlabeled", { name: "ready" }))).toBe(true);
  });

  it("normalizes label case and whitespace", () => {
    expect(matchesRoute(labelRule(["READY"]), labelCtx("issues", "labeled", { name: "ready" }))).toBe(true);
    expect(matchesRoute(labelRule(["ready"]), labelCtx("issues", "labeled", { name: " Ready " }))).toBe(true);
  });

  it("does not match when payload.label or label.name is missing", () => {
    expect(eventChangedLabel({})).toBeUndefined();
    expect(eventChangedLabel({ label: {} })).toBeUndefined();
    expect(eventChangedLabel({ label: { name: "" } })).toBeUndefined();
    expect(matchesRoute(labelRule(["ready"]), labelCtx("issues", "labeled", undefined))).toBe(false);
    expect(matchesRoute(labelRule(["ready"]), labelCtx("issues", "labeled", { name: 7 }))).toBe(false);
  });

  it("does not match when the event is neither issues nor pull_request", () => {
    const r = rule({ match: { repo: ["*"], event: ["workflow_run"], filters: { changedLabel: ["ready"] } } });
    expect(matchesRoute(r, labelCtx("workflow_run", "labeled", { name: "ready" }))).toBe(false);
  });

  it("falls back to payload.action when ctx.action is omitted", () => {
    const ctx = { repo: "niuda-dev-hub/notify-router", event: "issues", payload: { action: "labeled", label: { name: "ready" } } };
    expect(matchesRoute(labelRule(["ready"]), ctx)).toBe(true);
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
