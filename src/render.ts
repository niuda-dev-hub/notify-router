/**
 * Turn a GitHub webhook payload into a channel-agnostic NotifyMessage.
 * Mentions are attached later, per channel.
 */
import type { NotifyMessage } from "./types";

export interface RenderedBase {
  title: string;
  lines: string[];
  url?: string;
  threadKind: string;
  needsAction: boolean;
  /** Issue / PR number this event belongs to (Feishu topic aggregation key). */
  topicNumber?: number;
}

function positiveInt(v: any): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/**
 * Issue / PR number the event belongs to, if any. Issues and pull requests share
 * one numbering space per repo, so the bare number is enough as a topic key.
 */
export function eventTopicNumber(event: string, payload: any): number | undefined {
  switch (event) {
    case "pull_request":
      return positiveInt(payload?.pull_request?.number) ?? positiveInt(payload?.number);
    case "issues":
    case "issue_comment":
      return positiveInt(payload?.issue?.number);
    case "pull_request_review":
      return positiveInt(payload?.pull_request?.number);
    case "workflow_run": {
      const prs = payload?.workflow_run?.pull_requests;
      return Array.isArray(prs) ? positiveInt(prs[0]?.number) : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Stable event kind for Feishu topic keys, plus whether the event should always
 * open a brand-new topic (action needed by a human), plus the Issue/PR number
 * when the event belongs to one.
 */
export function eventThreading(
  event: string,
  action: string | undefined,
  payload: any,
): { threadKind: string; needsAction: boolean; topicNumber?: number } {
  const topicNumber = eventTopicNumber(event, payload);
  const act = action ?? "updated";
  switch (event) {
    case "pull_request": {
      const verb =
        action === "closed"
          ? payload?.pull_request?.merged
            ? "merged"
            : "closed"
          : action ?? "updated";
      return {
        threadKind: `pull_request:${verb}`,
        needsAction: action === "ready_for_review",
        topicNumber,
      };
    }
    case "issues":
      return { threadKind: `issues:${act}`, needsAction: false, topicNumber };
    case "workflow_run": {
      const run = payload?.workflow_run ?? {};
      const outcome = run.conclusion ?? run.status ?? "updated";
      return {
        threadKind: `workflow_run:${outcome}`,
        needsAction: run.conclusion === "failure" || run.conclusion === "timed_out",
        topicNumber,
      };
    }
    case "release":
      return { threadKind: `release:${act}`, needsAction: false, topicNumber };
    case "issue_comment":
      return { threadKind: `issue_comment:${act}`, needsAction: false, topicNumber };
    case "pull_request_review": {
      const dismissed = action === "dismissed";
      return { threadKind: `pull_request_review:${act}`, needsAction: dismissed, topicNumber };
    }
    default:
      return { threadKind: `${event}:${act}`, needsAction: false, topicNumber };
  }
}

function login(v: any): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** Human-readable title / lines / url for a GitHub event. Exported for tests. */
export function describeEvent(event: string, action: string | undefined, payload: any): RenderedBase {
  const lines: string[] = [];
  const add = (label: string, value: string | number | undefined | null) => {
    if (value === undefined || value === null || value === "") return;
    lines.push(`${label}: ${value}`);
  };
  const actor = login(payload?.sender?.login);
  let title = `${event}${action ? `.${action}` : ""}`;
  let url: string | undefined;

  if (event === "pull_request" && payload?.pull_request) {
    const pr = payload.pull_request;
    const num = pr.number ?? payload.number;
    const verb = action === "closed" ? (pr.merged ? "merged" : "closed") : action ?? "updated";
    title = `PR #${num} ${verb}: ${pr.title ?? ""}`.trim();
    url = pr.html_url;
    add("Author", pr.user?.login);
    add("Branch", pr.head?.ref && pr.base?.ref ? `${pr.head.ref} → ${pr.base.ref}` : undefined);
    if (pr.draft) add("Draft", "yes");
    if (pr.merged) add("Merged", "yes");
  } else if (event === "issues" && payload?.issue) {
    const issue = payload.issue;
    title = `Issue #${issue.number} ${action ?? "updated"}: ${issue.title ?? ""}`.trim();
    url = issue.html_url;
    add("Author", issue.user?.login);
    if (issue.assignee?.login) add("Assignee", issue.assignee.login);
  } else if (event === "issue_comment" && payload?.comment) {
    const issue = payload.issue ?? {};
    const kind = issue.pull_request ? "PR" : "issue";
    title = `Comment on ${kind} #${issue.number ?? "?"}: ${issue.title ?? ""}`.trim();
    url = payload.comment.html_url;
    add("Comment by", payload.comment.user?.login);
  } else if (event === "pull_request_review" && payload?.review) {
    const pr = payload.pull_request ?? {};
    const review = payload.review;
    const state = login(review.state);
    const dismissed = action === "dismissed" || state === "dismissed";
    const prLabel = `PR #${pr.number ?? "?"}`;
    if (dismissed) {
      title = `Review dismissed on ${prLabel} — re-verify before acting: ${pr.title ?? ""}`.trim();
    } else {
      title = `Review ${state ?? action ?? "submitted"} on ${prLabel}: ${pr.title ?? ""}`.trim();
    }
    url = review.html_url;
    add("Reviewer", review.user?.login);
    if (state) add("State", state);
    const reviewedSha = login(review.commit_id);
    const headSha = login(pr.head?.sha);
    if (reviewedSha) add("Commit", reviewedSha.slice(0, 8));
    if (reviewedSha && headSha && reviewedSha !== headSha) {
      add(
        "Version mismatch",
        `reviewed ${reviewedSha.slice(0, 8)}, PR head is ${headSha.slice(0, 8)} — re-check before acting`,
      );
    }
    if (dismissed) {
      add("Action", "approval revoked — re-verify the current head, independence and CI on GitHub");
    } else {
      add("Next", "verify the current head, independence and CI on GitHub before acting");
    }
  } else if (event === "workflow_run" && payload?.workflow_run) {
    const run = payload.workflow_run;
    const outcome = run.conclusion ?? run.status ?? "updated";
    title = `Workflow "${run.name ?? "workflow"}" ${outcome}`;
    url = run.html_url;
    add("Branch", run.head_branch);
    add("Event", run.event);
  } else if (event === "push" && payload?.repository) {
    const branch = typeof payload.ref === "string" ? payload.ref.replace(/^refs\/heads\//, "") : undefined;
    const commits = Array.isArray(payload.commits) ? payload.commits.length : 0;
    title = `Push to ${branch ?? "branch"} (${commits} commit${commits === 1 ? "" : "s"})`;
    url = payload.compare ?? payload.repository.html_url;
    add("Pusher", login(payload.pusher?.name));
    const last = commits > 0 ? payload.commits[commits - 1] : undefined;
    if (last?.message) add("Last commit", String(last.message).split("\n")[0]);
  } else if (event === "release" && payload?.release) {
    const release = payload.release;
    title = `Release ${release.tag_name ?? ""} ${action ?? ""}`.trim();
    url = release.html_url;
    add("Author", release.author?.login);
    if (release.name) add("Name", release.name);
  } else {
    if (typeof payload?.html_url === "string") url = payload.html_url;
    else if (typeof payload?.repository?.html_url === "string") url = payload.repository.html_url;
  }

  if (actor) add("Actor", actor);
  const { threadKind, needsAction, topicNumber } = eventThreading(event, action, payload);
  return { title, lines, url, threadKind, needsAction, topicNumber };
}

export interface MessageInput {
  deliveryId: string;
  event: string;
  action?: string | null;
  repo: string;
  payload: any;
}

/** Build the channel-agnostic message (mentions empty; callers attach per-channel mentions). */
export function buildMessage(input: MessageInput): NotifyMessage {
  const action = input.action ?? undefined;
  const described = describeEvent(input.event, action, input.payload);
  const lines = [`Event: ${input.event}${action ? `.${action}` : ""}`, `Repository: ${input.repo}`, ...described.lines];
  return {
    deliveryId: input.deliveryId,
    event: input.event,
    action,
    repo: input.repo,
    title: described.title,
    lines,
    url: described.url,
    mentions: [],
    threadKind: described.threadKind,
    needsAction: described.needsAction,
    topicNumber: described.topicNumber,
  };
}
