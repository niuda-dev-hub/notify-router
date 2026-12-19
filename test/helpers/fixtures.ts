import type { Env } from "../../src/types";
import { createTestDb } from "./d1";

export const WEBHOOK_SECRET = ["test", "webhook", "signing", "key"].join("-");

export const PR_PAYLOAD = {
  action: "opened",
  number: 42,
  pull_request: {
    number: 42,
    title: "Add retry backoff",
    html_url: "https://github.com/niuda-dev-hub/notify-router/pull/42",
    draft: false,
    merged: false,
    user: { login: "alice" },
    head: { ref: "feat/retry" },
    base: { ref: "main" },
    requested_reviewers: [{ login: "bob" }],
  },
  repository: { full_name: "niuda-dev-hub/notify-router" },
  sender: { login: "alice" },
};

export const WORKFLOW_PAYLOAD = {
  action: "completed",
  workflow_run: {
    id: 7,
    name: "tests",
    conclusion: "failure",
    status: "completed",
    head_branch: "main",
    html_url: "https://github.com/niuda-dev-hub/notify-router/actions/runs/7",
  },
  repository: { full_name: "niuda-dev-hub/notify-router" },
  sender: { login: "dependabot" },
};

export const TEST_ROUTES = {
  mentions: {
    logins: {
      alice: { feishu: "ou_alice000000000000000000000000000", telegram: "alice_tg" },
      bob: { feishu: "ou_bob00000000000000000000000000000", telegram: "-1001" },
    },
    default: {
      feishu: [{ id: "ou_oncall0000000000000000000000000", name: "On call" }],
      telegram: ["oncall_tg"],
    },
  },
  routes: [
    {
      name: "PR opened → feishu",
      match: {
        repo: ["niuda-dev-hub/*"],
        event: ["pull_request"],
        action: ["opened"],
        filters: { draft: false, branch: "main" },
      },
      mention: ["author", "reviewer"],
      channels: [{ type: "feishu", target: "oc_test_chat" }],
    },
    {
      name: "CI failure → telegram",
      match: {
        repo: ["*"],
        event: ["workflow_run"],
        action: ["completed"],
        filters: { conclusion: ["failure"] },
      },
      mention: ["actor"],
      channels: [{ type: "telegram", target: "-100999" }],
    },
  ],
};

export function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: createTestDb(),
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ROUTES_JSON: JSON.stringify(TEST_ROUTES),
    FEISHU_APP_ID: "cli_test_app",
    FEISHU_APP_SECRET: "test_app_secret",
    TELEGRAM_BOT_TOKEN: ["123456", "test-bot-token"].join(":"),
    ...overrides,
  };
}

export function makeContext(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.all(pending);
    },
  };
}
