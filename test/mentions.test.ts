import { describe, expect, it } from "vitest";
import { extractLogins, resolveMentions, type MentionsConfig } from "../src/mentions";
import { PR_PAYLOAD } from "./helpers/fixtures";

const mentions: MentionsConfig = {
  logins: {
    alice: { feishu: "ou_alice", telegram: "alice_tg" },
    Bob: { feishu: [{ id: "ou_bob", name: "Bob Builder" }], telegram: "-1001" },
  },
  default: {
    feishu: [{ id: "ou_oncall", name: "On call" }],
    telegram: ["oncall_tg"],
  },
};

describe("extractLogins", () => {
  it("resolves actor / author / assignee / reviewer from the payload", () => {
    expect(extractLogins("actor", PR_PAYLOAD)).toEqual(["alice"]);
    expect(extractLogins("author", PR_PAYLOAD)).toEqual(["alice"]);
    expect(extractLogins("reviewer", PR_PAYLOAD)).toEqual(["bob"]);

    const assigned = {
      issue: { assignee: { login: "alice" }, assignees: [{ login: "bob" }, { login: "alice" }] },
      sender: { login: "carol" },
    };
    expect(extractLogins("assignee", assigned)).toEqual(["alice", "bob"]);
    expect(extractLogins("actor", assigned)).toEqual(["carol"]);
  });

  it("returns fixed logins as-is and nothing when the payload has no such person", () => {
    expect(extractLogins("octocat", PR_PAYLOAD)).toEqual(["octocat"]);
    expect(extractLogins("assignee", PR_PAYLOAD)).toEqual([]);
    expect(extractLogins("reviewer", { sender: { login: "x" } })).toEqual([]);
  });

  it("keeps the raw author expansion even when it includes the sender", () => {
    const payload = {
      issue: { user: { login: "alice" } },
      comment: { user: { login: "bob" } },
      sender: { login: "bob" },
    };
    expect(extractLogins("author", payload)).toEqual(["alice", "bob"]);
  });
});

describe("resolveMentions", () => {
  it("returns nothing when the rule has no mention list", () => {
    expect(resolveMentions(undefined, PR_PAYLOAD, "feishu", mentions)).toEqual([]);
    expect(resolveMentions([], PR_PAYLOAD, "feishu", mentions)).toEqual([]);
  });

  it("maps GitHub logins to per-channel ids (case-insensitive lookup)", () => {
    const actorNotSender = { ...PR_PAYLOAD, actor: { login: "alice" }, sender: { login: "carol" } };
    expect(resolveMentions(["actor"], actorNotSender, "feishu", mentions)).toEqual([{ id: "ou_alice", name: "alice" }]);
    expect(resolveMentions(["reviewer"], PR_PAYLOAD, "feishu", mentions)).toEqual([{ id: "ou_bob", name: "Bob Builder" }]);
    expect(resolveMentions(["reviewer"], PR_PAYLOAD, "telegram", mentions)).toEqual([{ id: "-1001", name: "bob" }]);
    expect(resolveMentions(["Bob"], PR_PAYLOAD, "feishu", mentions)).toEqual([{ id: "ou_bob", name: "Bob Builder" }]);
  });

  it("resolves chained specs in order and dedupes", () => {
    const notSentByAuthor = { ...PR_PAYLOAD, sender: { login: "carol" } };
    expect(resolveMentions(["author", "actor", "bob"], notSentByAuthor, "feishu", mentions)).toEqual([
      { id: "ou_alice", name: "alice" },
      { id: "ou_bob", name: "Bob Builder" },
    ]);
  });

  it("falls back to the channel default list when a login is unmapped", () => {
    // "carol" is not in the login map, but Bob is: Bob is kept and the default is added.
    expect(resolveMentions(["Bob", "carol"], PR_PAYLOAD, "feishu", mentions)).toEqual([
      { id: "ou_bob", name: "Bob Builder" },
      { id: "ou_oncall", name: "On call" },
    ]);
    expect(resolveMentions(["carol"], PR_PAYLOAD, "telegram", mentions)).toEqual([
      { id: "oncall_tg", name: "oncall_tg" },
    ]);
  });

  it("falls back to the default list when a spec resolves to nobody (e.g. no assignee)", () => {
    expect(resolveMentions(["assignee"], PR_PAYLOAD, "feishu", mentions)).toEqual([
      { id: "ou_oncall", name: "On call" },
    ]);
  });

  it("never drops a mention: unknown channel mapping also uses the default", () => {
    expect(resolveMentions(["Bob"], PR_PAYLOAD, "webhook", mentions)).toEqual([]);
    expect(resolveMentions(["Bob"], PR_PAYLOAD, "webhook", { logins: mentions.logins, default: { webhook: "https://example.test/hook" } })).toEqual([
      { id: "https://example.test/hook", name: "https://example.test/hook" },
    ]);
  });

  it("skips the event trigger on issue_comment: reviewer comment mentions only the PR author", () => {
    const payload = {
      action: "created",
      issue: { user: { login: "alice" }, number: 42, pull_request: {} },
      comment: { user: { login: "bob" } },
      sender: { login: "bob" },
    };
    expect(resolveMentions(["author"], payload, "feishu", mentions)).toEqual([
      { id: "ou_alice", name: "alice" },
    ]);
  });

  it("skips the event trigger on pull_request_review", () => {
    const payload = {
      action: "submitted",
      pull_request: { user: { login: "alice" } },
      review: { user: { login: "bob" } },
      sender: { login: "bob" },
    };
    expect(resolveMentions(["author"], payload, "feishu", mentions)).toEqual([
      { id: "ou_alice", name: "alice" },
    ]);
  });

  it("does not fall back to the default when every resolved login is the trigger", () => {
    const payload = {
      action: "created",
      issue: { user: { login: "alice" } },
      comment: { user: { login: "alice" } },
      sender: { login: "alice" },
    };
    // mentions.default.feishu is non-empty, but it must not be used here.
    expect(mentions.default?.feishu).toEqual([{ id: "ou_oncall", name: "On call" }]);
    expect(resolveMentions(["author"], payload, "feishu", mentions)).toEqual([]);
  });

  it("skips fixed logins and actor specs matching the trigger (case-insensitive)", () => {
    expect(resolveMentions(["alice"], PR_PAYLOAD, "feishu", mentions)).toEqual([]);
    expect(resolveMentions(["Alice"], PR_PAYLOAD, "feishu", mentions)).toEqual([]);
    expect(resolveMentions(["actor"], PR_PAYLOAD, "feishu", mentions)).toEqual([]);
    expect(resolveMentions(["actor", "reviewer"], PR_PAYLOAD, "feishu", mentions)).toEqual([
      { id: "ou_bob", name: "Bob Builder" },
    ]);
  });

  it("is unchanged when the payload has no sender", () => {
    const payload = {
      issue: { user: { login: "alice" } },
      comment: { user: { login: "alice" } },
    };
    expect(resolveMentions(["author"], payload, "feishu", mentions)).toEqual([
      { id: "ou_alice", name: "alice" },
    ]);
  });
});
