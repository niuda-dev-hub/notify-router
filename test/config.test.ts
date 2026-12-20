import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config";

function configWith(match: Record<string, unknown>, index = 0): string {
  const routes: unknown[] = [];
  for (let i = 0; i <= index; i++) {
    routes.push({
      match: { repo: ["*"], event: ["push"] },
      channels: [{ type: "feishu", target: "oc_demo" }],
    });
  }
  routes[index] = { channels: [{ type: "feishu", target: "oc_demo" }], match };
  return JSON.stringify({ routes });
}

function expectReject(raw: string, path: string): void {
  let err: unknown;
  try {
    parseConfig(raw);
  } catch (e) {
    err = e;
  }
  expect(err, "parseConfig should have thrown").toBeInstanceOf(Error);
  const msg = (err as Error).message;
  expect(msg.startsWith("invalid ROUTES_JSON: ")).toBe(true);
  expect(msg).toContain(path);
}

describe("parseConfig filter validation", () => {
  it("accepts the new reviewState / changedLabel keys on compatible events", () => {
    const cfg = parseConfig(
      JSON.stringify({
        routes: [
          {
            match: {
              repo: ["*"],
              event: ["pull_request_review"],
              action: ["submitted"],
              filters: { reviewState: ["approved", "changes_requested"], branch: "main" },
            },
            channels: [{ type: "feishu", target: "oc_demo" }],
          },
          {
            match: {
              repo: ["*"],
              event: ["issues", "pull_request"],
              action: ["labeled", "unlabeled"],
              filters: { changedLabel: ["ready", "blocked"] },
            },
            channels: [{ type: "feishu", target: "oc_demo" }],
          },
        ],
      }),
    );
    expect(cfg.routes[0].match.filters).toEqual({
      reviewState: ["approved", "changes_requested"],
      branch: ["main"],
    });
    expect(cfg.routes[1].match.filters).toEqual({ changedLabel: ["ready", "blocked"] });
  });

  it("accepts a bare string for reviewState / changedLabel", () => {
    const cfg = parseConfig(
      JSON.stringify({
        routes: [
          {
            match: {
              repo: ["*"],
              event: ["pull_request_review"],
              filters: { reviewState: "approved" },
            },
            channels: [{ type: "feishu", target: "oc_demo" }],
          },
          {
            match: {
              repo: ["*"],
              event: ["issues"],
              filters: { changedLabel: "ready" },
            },
            channels: [{ type: "feishu", target: "oc_demo" }],
          },
        ],
      }),
    );
    expect(cfg.routes[0].match.filters?.reviewState).toEqual(["approved"]);
    expect(cfg.routes[1].match.filters?.changedLabel).toEqual(["ready"]);
  });

  it("rejects unknown filter keys and points at the rule and key", () => {
    expectReject(
      configWith({ repo: ["*"], event: ["pull_request_review"], filters: { review_states: "approved" } }, 1),
      "routes[1].match.filters.review_states",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["issues"], filters: { changed_labels: ["ready"] } }, 1),
      "routes[1].match.filters.changed_labels",
    );
  });

  it("rejects empty arrays, empty strings and non-string entries with the field path", () => {
    expectReject(
      configWith({ repo: ["*"], event: ["pull_request_review"], filters: { reviewState: [] } }),
      "routes[0].match.filters.reviewState",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["issues"], filters: { changedLabel: "" } }),
      "routes[0].match.filters.changedLabel",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["issues"], filters: { changedLabel: ["ready", "  "] } }),
      "routes[0].match.filters.changedLabel",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["issues"], filters: { changedLabel: [1] } }),
      "routes[0].match.filters.changedLabel",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["issues"], filters: { changedLabel: { name: "ready" } } }),
      "routes[0].match.filters.changedLabel",
    );
  });

  it("tightens the legacy keys: empty arrays and blank strings are rejected too", () => {
    expectReject(
      configWith({ repo: ["*"], event: ["workflow_run"], filters: { conclusion: [] } }),
      "routes[0].match.filters.conclusion",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["workflow_run"], filters: { conclusion: "" } }),
      "routes[0].match.filters.conclusion",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["pull_request"], filters: { branch: [] } }),
      "routes[0].match.filters.branch",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["pull_request"], filters: { branch: ["main", ""] } }),
      "routes[0].match.filters.branch",
    );
  });

  it("rejects reviewState on rules that do not listen to pull_request_review", () => {
    expectReject(
      configWith({ repo: ["*"], event: ["issues"], filters: { reviewState: "approved" } }, 1),
      "routes[1].match.filters.reviewState",
    );
    expectReject(
      configWith({ repo: ["*"], event: ["pull_request"], filters: { reviewState: "approved" } }),
      "routes[0].match.filters.reviewState",
    );
  });

  it("rejects changedLabel on rules that do not listen to issues / pull_request", () => {
    expectReject(
      configWith({ repo: ["*"], event: ["workflow_run"], filters: { changedLabel: "ready" } }, 1),
      "routes[1].match.filters.changedLabel",
    );
  });

  it("rejects changedLabel combined with actions that are never labeled/unlabeled", () => {
    expectReject(
      configWith({
        repo: ["*"],
        event: ["issues"],
        action: ["opened", "closed"],
        filters: { changedLabel: "ready" },
      }),
      "routes[0].match.filters.changedLabel",
    );
    // A mixed action list that includes labeled is still valid.
    const ok = parseConfig(
      configWith({ repo: ["*"], event: ["issues"], action: ["labeled", "opened"], filters: { changedLabel: "ready" } }),
    );
    expect(ok.routes[0].match.filters?.changedLabel).toEqual(["ready"]);
  });
});
