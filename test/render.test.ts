import { describe, expect, it } from "vitest";
import { buildMessage, describeEvent, eventThreading } from "../src/render";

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
});
