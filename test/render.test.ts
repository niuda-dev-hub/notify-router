import { describe, expect, it } from "vitest";
import { buildMessage, describeEvent, eventThreading, eventTopicNumber } from "../src/render";

const REPO = "niuda-dev-hub/notify-router";

function render(event: string, action: string | undefined, payload: any = {}) {
  return buildMessage({ deliveryId: "d-render", event, action, repo: REPO, payload });
}

describe("eventThreading", () => {
  it("computes pull_request kinds, distinguishing merged from closed", () => {
    expect(eventThreading("pull_request", "opened", {}).threadKind).toBe("pull_request:opened");
    expect(eventThreading("pull_request", "ready_for_review", {}).threadKind).toBe(
      "pull_request:ready_for_review",
    );
    expect(
      eventThreading("pull_request", "closed", { pull_request: { merged: true } }).threadKind,
    ).toBe("pull_request:merged");
    expect(
      eventThreading("pull_request", "closed", { pull_request: { merged: false } }).threadKind,
    ).toBe("pull_request:closed");
    expect(eventThreading("pull_request", undefined, {}).threadKind).toBe("pull_request:updated");
  });

  it("computes kinds for issues, workflow_run, release, comment, review and fallback events", () => {
    expect(eventThreading("issues", "opened", {}).threadKind).toBe("issues:opened");
    expect(eventThreading("workflow_run", "completed", { workflow_run: { conclusion: "failure" } }).threadKind).toBe(
      "workflow_run:failure",
    );
    expect(eventThreading("workflow_run", "completed", { workflow_run: { conclusion: "success" } }).threadKind).toBe(
      "workflow_run:success",
    );
    expect(
      eventThreading("workflow_run", "completed", { workflow_run: { conclusion: null, status: "in_progress" } })
        .threadKind,
    ).toBe("workflow_run:in_progress");
    expect(eventThreading("release", "published", {}).threadKind).toBe("release:published");
    expect(eventThreading("issue_comment", "created", {}).threadKind).toBe("issue_comment:created");
    expect(eventThreading("pull_request_review", "submitted", {}).threadKind).toBe(
      "pull_request_review:submitted",
    );
    expect(eventThreading("push", undefined, {}).threadKind).toBe("push:updated");
    expect(eventThreading("watch", "started", {}).threadKind).toBe("watch:started");
  });

  it("flags needsAction only for ready_for_review and CI failure/timed_out", () => {
    expect(eventThreading("pull_request", "ready_for_review", {}).needsAction).toBe(true);
    expect(eventThreading("pull_request", "opened", {}).needsAction).toBe(false);
    expect(
      eventThreading("pull_request", "closed", { pull_request: { merged: false } }).needsAction,
    ).toBe(false);
    expect(eventThreading("workflow_run", "completed", { workflow_run: { conclusion: "failure" } }).needsAction).toBe(
      true,
    );
    expect(eventThreading("workflow_run", "completed", { workflow_run: { conclusion: "timed_out" } }).needsAction).toBe(
      true,
    );
    expect(eventThreading("workflow_run", "completed", { workflow_run: { conclusion: "success" } }).needsAction).toBe(
      false,
    );
    expect(eventThreading("workflow_run", "completed", { workflow_run: { conclusion: null, status: "queued" } }).needsAction).toBe(
      false,
    );
    expect(eventThreading("issues", "opened", {}).needsAction).toBe(false);
  });
});

describe("pull_request_review rendering", () => {
  const SHA_OLD = "1111111111111111111111111111111111111111";
  const SHA_HEAD = "2222222222222222222222222222222222222222";

  function reviewPayload(state: string, opts: { commitId?: string; headSha?: string; body?: string; action?: string } = {}) {
    const review: Record<string, unknown> = {
      state,
      user: { login: "bob" },
      html_url: "https://github.com/niuda-dev-hub/notify-router/pull/42#pullrequestreview-1",
    };
    if (opts.commitId) review.commit_id = opts.commitId;
    if (opts.body) review.body = opts.body;
    return {
      action: opts.action ?? "submitted",
      review,
      pull_request: {
        number: 42,
        title: "Add retry backoff",
        html_url: "https://github.com/niuda-dev-hub/notify-router/pull/42",
        head: opts.headSha ? { sha: opts.headSha } : {},
      },
      repository: { full_name: REPO },
      sender: { login: "bob" },
    };
  }

  it("includes repository, PR number/link, reviewer, state and commit lines", () => {
    const msg = render("pull_request_review", "submitted", reviewPayload("approved", { commitId: SHA_OLD }));
    const text = [msg.title, ...msg.lines].join("\n");
    expect(msg.lines).toContain(`Repository: ${REPO}`);
    expect(msg.lines).toContain("Reviewer: bob");
    expect(msg.lines).toContain("State: approved");
    expect(msg.lines).toContain("Commit: 11111111");
    expect(msg.title).toContain("PR #42");
    expect(msg.title).toContain("approved");
    expect(msg.url).toBe("https://github.com/niuda-dev-hub/notify-router/pull/42#pullrequestreview-1");
    expect(text).not.toContain("Version mismatch");
  });

  it("flags a version mismatch when the reviewed commit differs from the PR head", () => {
    const msg = render("pull_request_review", "submitted", reviewPayload("approved", { commitId: SHA_OLD, headSha: SHA_HEAD }));
    const mismatch = msg.lines.find((l) => l.startsWith("Version mismatch:"));
    expect(mismatch).toBeDefined();
    expect(mismatch).toContain("11111111");
    expect(mismatch).toContain("22222222");
  });

  it("omits the version mismatch line when the reviewed commit equals the PR head", () => {
    const msg = render("pull_request_review", "submitted", reviewPayload("approved", { commitId: SHA_HEAD, headSha: SHA_HEAD }));
    expect(msg.lines.some((l) => l.includes("Version mismatch"))).toBe(false);
    expect(msg.lines).toContain("Commit: 22222222");
  });

  it("omits Commit and mismatch lines when review.commit_id is absent", () => {
    const msg = render("pull_request_review", "submitted", reviewPayload("approved", { headSha: SHA_HEAD }));
    expect(msg.lines.some((l) => l.startsWith("Commit:"))).toBe(false);
    expect(msg.lines.some((l) => l.includes("Version mismatch"))).toBe(false);
  });

  it("renders dismissed as a revoked approval that needs re-verification and opens a new topic", () => {
    const msg = render("pull_request_review", "dismissed", reviewPayload("dismissed", { action: "dismissed" }));
    expect(msg.title).toMatch(/dismissed/i);
    expect(msg.title).toMatch(/re-verify/i);
    expect(msg.lines).toContain("State: dismissed");
    expect(msg.lines.join("\n")).toMatch(/revoked/i);
    expect(msg.needsAction).toBe(true);
    expect(eventThreading("pull_request_review", "dismissed", reviewPayload("dismissed")).needsAction).toBe(true);
    expect(eventThreading("pull_request_review", "dismissed", reviewPayload("dismissed")).threadKind).toBe(
      "pull_request_review:dismissed",
    );
    expect(eventThreading("pull_request_review", "submitted", reviewPayload("approved")).needsAction).toBe(false);
  });

  it("never says the PR is ready to merge", () => {
    for (const state of ["approved", "changes_requested", "commented", "dismissed"]) {
      const action = state === "dismissed" ? "dismissed" : "submitted";
      const msg = render("pull_request_review", action, reviewPayload(state, { action }));
      const text = [msg.title, ...msg.lines].join("\n").toLowerCase();
      expect(text).not.toContain("可合并");
      expect(text).not.toContain("可以合并");
      expect(text).not.toContain("ready to merge");
      expect(text).not.toContain("merge it");
      expect(text).toContain("github");
    }
  });

  it("keeps a commented review as commented even when the body says it passed", () => {
    const msg = render(
      "pull_request_review",
      "submitted",
      reviewPayload("commented", { body: "通过 @someone @alice 可以合并" }),
    );
    expect(msg.lines).toContain("State: commented");
    expect(msg.title).toContain("commented");
    expect(msg.title).not.toContain("@");
    expect(msg.lines.some((l) => l.includes("@"))).toBe(false);
    expect(msg.mentions).toEqual([]);
  });
});

describe("buildMessage threading fields", () => {
  it("carries threadKind and needsAction from describeEvent", () => {
    const payload = { pull_request: { number: 42, title: "Add retry backoff", merged: true } };
    const described = describeEvent("pull_request", "closed", payload);
    expect(described.threadKind).toBe("pull_request:merged");
    expect(described.needsAction).toBe(false);

    const message = render("pull_request", "closed", payload);
    expect(message.threadKind).toBe("pull_request:merged");
    expect(message.needsAction).toBe(false);
  });

  it("marks a ready_for_review PR message as needing action", () => {
    const message = render("pull_request", "ready_for_review", {
      pull_request: { number: 42, title: "Add retry backoff", merged: false },
    });
    expect(message.threadKind).toBe("pull_request:ready_for_review");
    expect(message.needsAction).toBe(true);
  });

  it("carries the issue/PR number so every event of it shares one topic", () => {
    expect(render("pull_request", "opened", { pull_request: { number: 42 } }).topicNumber).toBe(42);
    expect(render("issues", "assigned", { issue: { number: 23 } }).topicNumber).toBe(23);
    expect(
      render("issue_comment", "created", { issue: { number: 23 }, comment: { html_url: "u" } })
        .topicNumber,
    ).toBe(23);
    expect(
      render("pull_request_review", "submitted", {
        pull_request: { number: 42 },
        review: { state: "approved", html_url: "u" },
      }).topicNumber,
    ).toBe(42);
    expect(
      render("workflow_run", "completed", {
        workflow_run: { conclusion: "failure", pull_requests: [{ number: 42 }] },
      }).topicNumber,
    ).toBe(42);
    expect(
      render("workflow_run", "completed", { workflow_run: { conclusion: "failure" } }).topicNumber,
    ).toBeUndefined();
    expect(render("release", "published", { release: { tag_name: "v1" } }).topicNumber).toBeUndefined();
    expect(render("push", undefined, { ref: "refs/heads/main" }).topicNumber).toBeUndefined();
  });
});

describe("eventTopicNumber", () => {
  it("reads the number from the payload of every numbered event", () => {
    expect(eventTopicNumber("pull_request", { pull_request: { number: 42 } })).toBe(42);
    expect(eventTopicNumber("pull_request", { number: 42 })).toBe(42);
    expect(eventTopicNumber("issues", { issue: { number: 23 } })).toBe(23);
    expect(eventTopicNumber("issue_comment", { issue: { number: 23 } })).toBe(23);
    expect(eventTopicNumber("pull_request_review", { pull_request: { number: 42 } })).toBe(42);
    expect(
      eventTopicNumber("workflow_run", { workflow_run: { pull_requests: [{ number: 42 }] } }),
    ).toBe(42);
    expect(eventTopicNumber("workflow_run", { workflow_run: { pull_requests: [] } })).toBeUndefined();
    expect(eventTopicNumber("workflow_run", { workflow_run: {} })).toBeUndefined();
    expect(eventTopicNumber("release", { release: { tag_name: "v1" } })).toBeUndefined();
    expect(eventTopicNumber("push", { ref: "refs/heads/main" })).toBeUndefined();
    expect(eventTopicNumber("watch", { action: "started" })).toBeUndefined();
  });

  it("ignores missing, non-numeric and non-positive numbers", () => {
    expect(eventTopicNumber("pull_request", { pull_request: {} })).toBeUndefined();
    expect(eventTopicNumber("pull_request", { pull_request: { number: "42" } })).toBeUndefined();
    expect(eventTopicNumber("issues", { issue: { number: 0 } })).toBeUndefined();
    expect(eventTopicNumber("issues", { issue: { number: -3 } })).toBeUndefined();
    expect(eventTopicNumber("issues", { issue: { number: 2.5 } })).toBeUndefined();
  });

  it("exposes the number through eventThreading and describeEvent", () => {
    const payload = { pull_request: { number: 42, title: "Add retry backoff" } };
    expect(eventThreading("pull_request", "ready_for_review", payload).topicNumber).toBe(42);
    expect(describeEvent("pull_request", "ready_for_review", payload).topicNumber).toBe(42);
  });
});
