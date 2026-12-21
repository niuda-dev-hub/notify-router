import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parseConfigObject } from "../src/config";

const HTML_PATH = fileURLToPath(new URL("../web/index.html", import.meta.url).href);

interface RuleModelApi {
  GITHUB_EVENTS: string[];
  EVENT_ACTIONS: Record<string, string[]>;
  PRESETS: Record<string, any>;
  FILTER_KEYS: string[];
  MENTION_KEYWORDS: string[];
  CHANNEL_TYPES: string[];
  NEW_CHANNEL_TYPES: string[];
  configToCards(config: any): any;
  cardsToConfig(model: any): any;
  cardKey(card: any): string;
  newRule(presetKey: string, repos: string[], channels?: any[]): any;
  validateCards(model: any): string[];
  unknownMentionLogins(model: any): string[];
  applyToAll(model: any, cardIndex: number): any;
}

function loadModel(): RuleModelApi {
  const html = readFileSync(HTML_PATH, "utf8");
  const match = /<script\s+id="notify-router-rules-model">([\s\S]*?)<\/script>/.exec(html);
  expect(match, "rules model script block must exist in web/index.html").not.toBeNull();
  const sandbox: Record<string, unknown> = {};
  vm.createContext(sandbox);
  vm.runInContext(match![1], sandbox, { filename: "web/index.html#rules-model" });
  return sandbox.NotifyRouterRuleModel as RuleModelApi;
}

const model = loadModel();

const CHAT = "oc_00000000000000000000000000000001";
const MENTIONS = {
  logins: {
    "niuda-kok": { feishu: { id: "ou_00000000000000000000000000000001", name: "澜澜" } },
    niudakok: { feishu: { id: "ou_00000000000000000000000000000002", name: "老郭" } },
  },
  default: {
    feishu: [{ id: "ou_00000000000000000000000000000009", name: "On call" }],
  },
};

interface RouteOverrides {
  name?: string;
  repos: string[];
  event: string[];
  action?: string[];
  filters?: any;
  mention?: string[];
  channels?: any[];
}

function makeRoute(o: RouteOverrides): any {
  const match: any = { repo: o.repos, event: o.event };
  if (o.action !== undefined) match.action = o.action;
  if (o.filters !== undefined) match.filters = o.filters;
  const route: any = {};
  if (o.name !== undefined) route.name = o.name;
  route.match = match;
  if (o.mention !== undefined) route.mention = o.mention;
  route.channels = o.channels ?? [{ type: "feishu", target: CHAT }];
  return route;
}

function perRepoRules(repo: string, count = 3): any[] {
  const out = [
    makeRoute({
      name: `${repo} PR+Issue`,
      repos: [repo],
      event: ["pull_request", "issues"],
      action: ["opened", "reopened", "closed"],
      mention: ["author"],
    }),
  ];
  if (count >= 2) {
    out.push(
      makeRoute({
        name: `${repo} CI`,
        repos: [repo],
        event: ["workflow_run"],
        action: ["completed"],
        filters: { conclusion: ["failure", "timed_out"] },
        mention: ["actor"],
      }),
    );
  }
  if (count >= 3) {
    out.push(
      makeRoute({
        name: `${repo} release`,
        repos: [repo],
        event: ["release"],
        action: ["published"],
      }),
    );
  }
  return out;
}

function buildTwentyRouteFixture(): any {
  const routes: any[] = [];
  routes.push(...perRepoRules("niuda-dev-hub/notify-router"));
  routes.push(
    ...perRepoRules("niuda-dev-hub/n8n-operations").map((r) => ({
      ...r,
      match: { ...r.match, repo: ["niuda-dev-hub/n8n-operations", "niuda-dev-hub/n8n-operations-backups"] },
    })),
  );
  routes.push(...perRepoRules("niuda-dev-hub/phoneagent"));
  const hive = perRepoRules("niuda-dev-hub/hive-erp");
  hive.push(
    makeRoute({
      name: "hive-erp ready_for_review → niuda-kok",
      repos: ["niuda-dev-hub/hive-erp"],
      event: ["pull_request"],
      action: ["ready_for_review"],
      mention: ["niuda-kok"],
    }),
  );
  routes.push(...hive);
  routes.push(
    ...perRepoRules("niuda-dev-hub/cfnew").map((r) => ({
      ...r,
      match: {
        ...r.match,
        repo: [
          "niuda-dev-hub/cfnew",
          "niuda-dev-hub/tuic-hy2-node.js-python",
          "niuda-dev-hub/CloudFlare-ImgBed",
        ],
      },
    })),
  );
  routes.push(
    ...perRepoRules("niuda-dev-hub/ecommerce-intelligence").map((r) => ({
      ...r,
      match: {
        ...r.match,
        repo: [
          "niuda-dev-hub/ecommerce-intelligence",
          "niuda-dev-hub/ziniao-mcp",
          "niuda-dev-hub/product-3d-models",
        ],
      },
    })),
  );
  routes.push(
    makeRoute({
      name: "notify-router-selftest issue opened",
      repos: ["niuda-dev-hub/notify-router-selftest"],
      event: ["issues"],
      action: ["opened"],
      mention: ["niudakok"],
    }),
  );
  return { mentions: MENTIONS, routes };
}

function sortedRoutes(routes: any[]): string[] {
  return routes.map((r) => JSON.stringify(r)).sort();
}

describe("NotifyRouterRuleModel: constants", () => {
  it("exposes the GitHub event/action lists, presets, filters and channel types", () => {
    for (const ev of [
      "pull_request",
      "issues",
      "workflow_run",
      "release",
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
      "push",
      "label",
      "check_run",
      "check_suite",
      "status",
      "milestone",
      "discussion",
      "create",
      "delete",
      "deployment",
      "deployment_status",
      "workflow_job",
    ]) {
      expect(model.GITHUB_EVENTS).toContain(ev);
    }
    expect(model.EVENT_ACTIONS.pull_request).toEqual(
      expect.arrayContaining([
        "opened",
        "reopened",
        "closed",
        "ready_for_review",
        "labeled",
        "unlabeled",
        "synchronize",
        "edited",
        "converted_to_draft",
      ]),
    );
    expect(model.EVENT_ACTIONS.issues).toEqual(
      expect.arrayContaining(["opened", "reopened", "closed", "labeled", "unlabeled", "edited", "assigned"]),
    );
    expect(model.EVENT_ACTIONS.workflow_run).toEqual(["completed", "requested", "in_progress"]);
    expect(model.EVENT_ACTIONS.release).toEqual(
      expect.arrayContaining(["published", "created", "prereleased", "edited", "deleted"]),
    );
    expect(model.EVENT_ACTIONS.issue_comment).toEqual(["created", "edited", "deleted"]);
    expect(model.EVENT_ACTIONS.pull_request_review).toEqual(["submitted", "edited", "dismissed"]);
    expect(model.EVENT_ACTIONS.check_run).toEqual(["completed", "created", "rerequested"]);
    expect(model.EVENT_ACTIONS.check_suite).toEqual(["completed", "requested", "rerequested"]);
    expect(Object.keys(model.PRESETS).sort()).toEqual(["ci", "custom", "issue", "label", "pr", "release"]);
    expect(model.FILTER_KEYS).toEqual(["conclusion", "branch", "draft", "reviewState", "changedLabel"]);
    expect(model.MENTION_KEYWORDS).toEqual(["actor", "author", "assignee", "reviewer"]);
    expect(model.CHANNEL_TYPES).toEqual(["feishu", "telegram", "webhook"]);
    expect(model.NEW_CHANNEL_TYPES).toEqual(["feishu"]);
  });
});

describe("NotifyRouterRuleModel: 20-route fixture → cards", () => {
  it("groups into 7 cards / 20 rules and keeps multi-repo cards and hive-erp special rule", () => {
    const config = buildTwentyRouteFixture();
    expect(config.routes).toHaveLength(20);

    const cards = model.configToCards(config);
    expect(cards.mentions).toEqual(MENTIONS);
    expect(cards.cards).toHaveLength(7);
    expect(cards.cards.reduce((n: number, c: any) => n + c.rules.length, 0)).toBe(20);

    const byTitle = (prefix: string) =>
      cards.cards.find((c: any) => (c.repos as string[]).some((r) => r.startsWith(prefix)));

    const routerCard = cards.cards.find((c: any) => c.repos[0] === "niuda-dev-hub/notify-router");
    expect(routerCard.repos).toEqual(["niuda-dev-hub/notify-router"]);
    expect(routerCard.title).toBe("niuda-dev-hub/notify-router");
    expect(routerCard.rules).toHaveLength(3);

    const hiveCard = cards.cards.find((c: any) => c.repos[0] === "niuda-dev-hub/hive-erp");
    expect(hiveCard.rules).toHaveLength(4);
    expect(
      hiveCard.rules.some(
        (r: any) =>
          r.match.action.length === 1 &&
          r.match.action[0] === "ready_for_review" &&
          JSON.stringify(r.mention) === JSON.stringify(["niuda-kok"]),
      ),
    ).toBe(true);

    const n8nCard = cards.cards.find((c: any) =>
      c.repos.includes("niuda-dev-hub/n8n-operations-backups"),
    );
    expect(n8nCard.repos).toHaveLength(2);
    expect(n8nCard.title).toBe("多仓共用：niuda-dev-hub/n8n-operations / niuda-dev-hub/n8n-operations-backups");
    expect(n8nCard.rules).toHaveLength(3);

    const cfCard = cards.cards.find((c: any) => c.repos.includes("niuda-dev-hub/cfnew"));
    expect(cfCard.repos).toHaveLength(3);
    expect(cfCard.title.startsWith("多仓共用：")).toBe(true);
    expect(cfCard.rules).toHaveLength(3);

    const ecomCard = cards.cards.find((c: any) => c.repos.includes("niuda-dev-hub/ecommerce-intelligence"));
    expect(ecomCard.repos).toHaveLength(3);
    expect(ecomCard.title.startsWith("多仓共用：")).toBe(true);
    expect(ecomCard.rules).toHaveLength(3);

    const selftestCard = cards.cards.find((c: any) => c.repos[0] === "niuda-dev-hub/notify-router-selftest");
    expect(selftestCard.rules).toHaveLength(1);

    expect(byTitle("niuda-dev-hub/phoneagent").rules).toHaveLength(3);
    expect(model.cardKey(routerCard)).toBe("niuda-dev-hub/notify-router");
    expect(model.cardKey(cfCard)).toBe(
      "niuda-dev-hub/cfnew|niuda-dev-hub/tuic-hy2-node.js-python|niuda-dev-hub/CloudFlare-ImgBed",
    );
  });

  it("round-trips card → config with identical route multiset and mentions, and parses", () => {
    const config = buildTwentyRouteFixture();
    const out = model.cardsToConfig(model.configToCards(config));
    expect(out.mentions).toEqual(config.mentions);
    expect(out.routes).toHaveLength(20);
    expect(sortedRoutes(out.routes)).toEqual(sortedRoutes(config.routes));
    expect(() => parseConfigObject(out)).not.toThrow();
  });
});

describe("NotifyRouterRuleModel: presets and newRule", () => {
  it("builds the six preset rule shapes with empty channels by default", () => {
    const repos = ["niuda-dev-hub/notify-router"];

    const pr = model.newRule("pr", repos);
    expect(pr).toEqual({
      match: {
        repo: ["niuda-dev-hub/notify-router"],
        event: ["pull_request"],
        action: ["opened", "reopened", "ready_for_review", "closed"],
      },
      channels: [],
    });

    const issue = model.newRule("issue", repos);
    expect(issue.match).toEqual({
      repo: ["niuda-dev-hub/notify-router"],
      event: ["issues"],
      action: ["opened", "reopened", "closed"],
    });
    expect(issue.channels).toEqual([]);

    const ci = model.newRule("ci", repos);
    expect(ci.match).toEqual({
      repo: ["niuda-dev-hub/notify-router"],
      event: ["workflow_run"],
      action: ["completed"],
      filters: { conclusion: ["failure", "timed_out"] },
    });

    const release = model.newRule("release", repos);
    expect(release.match).toEqual({
      repo: ["niuda-dev-hub/notify-router"],
      event: ["release"],
      action: ["published"],
    });

    const label = model.newRule("label", repos);
    expect(label.match).toEqual({
      repo: ["niuda-dev-hub/notify-router"],
      event: ["pull_request", "issues"],
      action: ["labeled"],
      filters: { changedLabel: [] },
    });

    const custom = model.newRule("custom", repos);
    expect(custom.match).toEqual({
      repo: ["niuda-dev-hub/notify-router"],
      event: [],
      action: [],
    });

    const channels = [{ type: "feishu", target: CHAT }];
    const withChannels = model.newRule("pr", repos, channels);
    expect(withChannels.channels).toEqual(channels);
    // Defensive copies: mutating the source arrays must not affect the rule.
    repos.push("niuda-dev-hub/other");
    channels[0].target = "oc_changed";
    expect(withChannels.match.repo).toEqual(["niuda-dev-hub/notify-router"]);
    expect(withChannels.channels[0].target).toBe(CHAT);
  });
});

describe("NotifyRouterRuleModel: validateCards", () => {
  function baseRule(overrides: any = {}): any {
    return {
      match: {
        repo: ["niuda-dev-hub/notify-router"],
        event: ["pull_request"],
        action: ["opened"],
        ...(overrides.match || {}),
      },
      ...(overrides.name !== undefined ? { name: overrides.name } : {}),
      ...(overrides.mention !== undefined ? { mention: overrides.mention } : {}),
      channels: overrides.channels !== undefined ? overrides.channels : [{ type: "feishu", target: CHAT }],
    };
  }

  function check(rule: any, mentions: any = MENTIONS): string[] {
    return model.validateCards({
      mentions,
      cards: [{ repos: ["niuda-dev-hub/notify-router"], title: "niuda-dev-hub/notify-router", rules: [rule] }],
    });
  }

  it("flags empty channels, invalid channel type and empty target", () => {
    expect(check(baseRule({ channels: [] })).join("\n")).toContain("channels 不能为空");
    expect(check(baseRule({ channels: [{ type: "email", target: "x" }] })).join("\n")).toContain("type 无效");
    expect(check(baseRule({ channels: [{ type: "feishu", target: "  " }] })).join("\n")).toContain("target 不能为空");
  });

  it("flags empty event and accepts a non-empty event list", () => {
    expect(check(baseRule({ match: { event: [] } })).join("\n")).toContain("match.event 不能为空");
    expect(check(baseRule({ match: { event: ["issues"] } }))).toEqual([]);
  });

  it("enforces changedLabel event/action compatibility", () => {
    const release = check(
      baseRule({ match: { event: ["release"], action: ["published"], filters: { changedLabel: ["bug"] } } }),
    );
    expect(release.join("\n")).toContain("changedLabel");

    const badAction = check(
      baseRule({
        match: { event: ["pull_request"], action: ["opened"], filters: { changedLabel: ["bug"] } },
      }),
    );
    expect(badAction.join("\n")).toContain("changedLabel");

    expect(
      check(
        baseRule({
          match: { event: ["pull_request"], action: ["labeled"], filters: { changedLabel: ["bug"] } },
        }),
      ),
    ).toEqual([]);
    // Empty changedLabel list is allowed as an unset placeholder (label preset).
    expect(
      check(
        baseRule({
          match: { event: ["pull_request", "issues"], action: ["labeled"], filters: { changedLabel: [] } },
        }),
      ),
    ).toEqual([]);
    // Empty action means any action, so labeled/unlabeled is not required.
    expect(
      check(
        baseRule({
          match: { event: ["issues"], action: [], filters: { changedLabel: ["bug"] } },
        }),
      ),
    ).toEqual([]);
  });

  it("enforces reviewState event compatibility", () => {
    const bad = check(
      baseRule({ match: { event: ["issues"], action: ["opened"], filters: { reviewState: ["approved"] } } }),
    );
    expect(bad.join("\n")).toContain("reviewState");
    expect(
      check(
        baseRule({
          match: { event: ["pull_request_review"], action: ["submitted"], filters: { reviewState: ["approved"] } },
        }),
      ),
    ).toEqual([]);
  });

  it("requires draft to be a boolean", () => {
    const bad = check(
      baseRule({ match: { event: ["pull_request"], action: ["opened"], filters: { draft: "yes" } } }),
    );
    expect(bad.join("\n")).toContain("draft");
    expect(
      check(baseRule({ match: { event: ["pull_request"], action: ["opened"], filters: { draft: false } } })),
    ).toEqual([]);
  });

  it("reports unknown fixed mention logins with 缺少 @ 映射 and accepts keywords", () => {
    const missing = check(baseRule({ mention: ["actor", "ghost"] }));
    expect(missing.join("\n")).toContain("缺少 @ 映射");
    expect(missing.join("\n")).toContain("ghost");
    expect(check(baseRule({ mention: ["author", "reviewer", "niuda-kok"] }))).toEqual([]);
    // Case-insensitive match against mentions.logins keys.
    expect(check(baseRule({ mention: ["NIUDA-KOK"] }))).toEqual([]);
  });
});

describe("NotifyRouterRuleModel: unknownMentionLogins and applyToAll", () => {
  it("collects unknown logins across cards and rules case-insensitively", () => {
    const m: any = {
      mentions: { logins: { "niuda-kok": { feishu: "ou_x" } } },
      cards: [
        {
          repos: ["a/a"],
          rules: [
            { match: { repo: ["a/a"], event: ["push"] }, mention: ["author", "Ghost"], channels: [] },
            { match: { repo: ["a/a"], event: ["push"] }, mention: ["ghost", "NIUDA-KOK"], channels: [] },
          ],
        },
        {
          repos: ["b/b", "c/c"],
          rules: [{ match: { repo: ["b/b", "c/c"], event: ["push"] }, mention: ["reviewer", "Ghost"], channels: [] }],
        },
      ],
    };
    expect(model.unknownMentionLogins(m)).toEqual(["Ghost"]);
    m.mentions.logins.ghost = { feishu: "ou_y" } as any;
    expect(model.unknownMentionLogins(m)).toEqual([]);
  });

  it("applies the first rule's channels and mention to every rule of other cards only", () => {
    const sourceRule: any = {
      name: "src first",
      match: { repo: ["a/a"], event: ["push"], filters: { branch: ["main"] } },
      mention: ["author", "niuda-kok"],
      channels: [{ type: "feishu", target: CHAT }],
    };
    const sourceSecond = {
      name: "src second",
      match: { repo: ["a/a"], event: ["issues"] },
      channels: [{ type: "telegram", target: "-100999" }],
      mention: ["actor"],
    };
    const targetRule = {
      name: "target",
      match: { repo: ["b/b"], event: ["release"], action: ["published"], filters: { draft: false } },
      channels: [{ type: "webhook", target: "https://example.com/hook" }],
      mention: ["reviewer"],
    };
    const m: any = {
      mentions: MENTIONS,
      cards: [
        { repos: ["a/a"], title: "a/a", rules: [sourceRule, sourceSecond] },
        { repos: ["b/b"], title: "b/b", rules: [targetRule] },
      ],
    };

    const returned = model.applyToAll(m, 0);
    expect(returned).toBe(m);
    expect(targetRule.channels).toEqual([{ type: "feishu", target: CHAT }]);
    expect(targetRule.mention).toEqual(["author", "niuda-kok"]);
    // match / name / filters untouched
    expect(targetRule.name).toBe("target");
    expect(targetRule.match).toEqual({
      repo: ["b/b"],
      event: ["release"],
      action: ["published"],
      filters: { draft: false },
    });
    // source card's own other rule untouched
    expect(sourceSecond.channels).toEqual([{ type: "telegram", target: "-100999" }]);
    expect(sourceSecond.mention).toEqual(["actor"]);

    // Removing mention on the source rule clears mention on other cards too.
    delete sourceRule.mention;
    model.applyToAll(m, 0);
    expect("mention" in targetRule).toBe(false);
    expect("mention" in sourceSecond).toBe(true);
  });
});
