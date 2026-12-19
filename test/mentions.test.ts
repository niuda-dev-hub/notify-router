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
});

describe("resolveMentions", () => {
  it("returns nothing when the rule has no mention list", () => {
    expect(resolveMentions(undefined, PR_PAYLOAD, "feishu", mentions)).toEqual([]);
    expect(resolveMentions([], PR_PAYLOAD, "feishu", mentions)).toEqual([]);
  });

  it("maps GitHub logins to per-channel ids (case-insensitive lookup)", () => {
    expect(resolveMentions(["actor"], PR_PAYLOAD, "feishu", mentions)).toEqual([{ id: "ou_alice", name: "alice" }]);
    expect(resolveMentions(["reviewer"], PR_PAYLOAD, "feishu", mentions)).toEqual([{ id: "ou_bob", name: "Bob Builder" }]);
    expect(resolveMentions(["reviewer"], PR_PAYLOAD, "telegram", mentions)).toEqual([{ id: "-1001", name: "bob" }]);
    expect(resolveMentions(["Bob"], PR_PAYLOAD, "feishu", mentions)).toEqual([{ id: "ou_bob", name: "Bob Builder" }]);
  });

  it("resolves chained specs in order and dedupes", () => {
    expect(resolveMentions(["author", "actor", "bob"], PR_PAYLOAD, "feishu", mentions)).toEqual([
      { id: "ou_alice", name: "alice" },
      { id: "ou_bob", name: "Bob Builder" },
    ]);
  });

  it("falls back to the channel default list when a login is unmapped", () => {
    // "carol" is not in the login map, but alice is: alice is kept and the default is added.
    expect(resolveMentions(["actor", "carol"], PR_PAYLOAD, "feishu", mentions)).toEqual([
      { id: "ou_alice", name: "alice" },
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
    expect(resolveMentions(["alice"], PR_PAYLOAD, "webhook", mentions)).toEqual([]);
    expect(resolveMentions(["alice"], PR_PAYLOAD, "webhook", { logins: mentions.logins, default: { webhook: "https://example.test/hook" } })).toEqual([
      { id: "https://example.test/hook", name: "https://example.test/hook" },
    ]);
  });
});
