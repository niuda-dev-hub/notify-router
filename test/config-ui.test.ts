import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parseConfigObject } from "../src/config";
import { matchesRoute, type MatchContext } from "../src/router";
import { resolveMentions } from "../src/mentions";

const HTML_PATH = fileURLToPath(new URL("../web/index.html", import.meta.url).href);

interface ModelApi {
  TYPES: Record<string, any>;
  TYPE_ORDER: string[];
  MENTION_KEYWORDS: string[];
  defaultCard(repo: string): any;
  routesToCards(config: any): any;
  cardsToRoutes(model: any): any;
  validateCards(model: any): string[];
  unknownMentionLogins(model: any): string[];
  applyToAll(model: any, index: number): any;
}

function loadModel(): ModelApi {
  const html = readFileSync(HTML_PATH, "utf8");
  const match = /<script\s+id="notify-router-config-model">([\s\S]*?)<\/script>/.exec(html);
  expect(match, "model script block must exist in web/index.html").not.toBeNull();
  const sandbox: Record<string, unknown> = {};
  vm.createContext(sandbox);
  vm.runInContext(match![1], sandbox, { filename: "web/index.html#config-model" });
  return sandbox.NotifyRouterConfigModel as ModelApi;
}

const model = loadModel();

const CHAT = "oc_00000000000000000000000000000001";
const CHAT_2 = "oc_00000000000000000000000000000002";
const MENTIONS = {
  logins: {
    "niuda-kok": { feishu: "ou_00000000000000000000000000000001", telegram: "niuda_kok" },
    niudakok: { feishu: "ou_00000000000000000000000000000002", telegram: "niudakok" },
    octocat: { feishu: "ou_00000000000000000000000000000003", telegram: "octocat_tg" },
  },
  default: {
    feishu: [{ id: "ou_00000000000000000000000000000009", name: "On call" }],
    telegram: ["oncall_demo"],
  },
};

const REPOS = [
  "niuda-dev-hub/hive-erp",
  "niuda-dev-hub/repo-alpha",
  "niuda-dev-hub/repo-beta",
  "niuda-dev-hub/repo-gamma",
  "niuda-dev-hub/repo-delta",
  "niuda-dev-hub/repo-epsilon",
];

function legacyRoute(overrides: { name?: string; repo: string; event: string[]; action: string[]; filters?: any; mention?: string[]; channels?: any[] }) {
  const match: any = { repo: [overrides.repo], event: overrides.event, action: overrides.action };
  if (overrides.filters) match.filters = overrides.filters;
  const route: any = {};
  if (overrides.name !== undefined) route.name = overrides.name;
  route.match = match;
  if (overrides.mention !== undefined) route.mention = overrides.mention;
  route.channels = overrides.channels ?? [{ type: "feishu", target: CHAT }];
  return route;
}

function buildLegacyConfig(): any {
  const routes: any[] = [];
  for (const repo of REPOS) {
    routes.push(
      legacyRoute({
        name: `${repo} notifications`,
        repo,
        event: ["pull_request", "issues"],
        action: ["opened", "reopened", "ready_for_review", "closed"],
        mention: ["author"],
      }),
    );
    routes.push(
      legacyRoute({
        name: `${repo} CI failure`,
        repo,
        event: ["workflow_run"],
        action: ["completed"],
        filters: { conclusion: ["failure", "timed_out"] },
        mention: ["assignee"],
      }),
    );
    routes.push(
      legacyRoute({
        name: `${repo} release`,
        repo,
        event: ["release"],
        action: ["published"],
        mention: ["author"],
      }),
    );
  }
  // Special rule that plain cards cannot express: hive-erp ready_for_review → @niuda-kok.
  routes.push(
    legacyRoute({
      name: "hive-erp ready_for_review → @niuda-kok",
      repo: "niuda-dev-hub/hive-erp",
      event: ["pull_request"],
      action: ["ready_for_review"],
      mention: ["niuda-kok"],
    }),
  );
  // One rule for the self-test fake repo.
  routes.push(
    legacyRoute({
      name: "notify-router-selftest issue opened",
      repo: "niuda-dev-hub/notify-router-selftest",
      event: ["issues"],
      action: ["opened"],
      mention: ["niudakok"],
    }),
  );
  return { mentions: MENTIONS, routes };
}

function routesFor(config: any, repo: string): any[] {
  return config.routes.filter((r: any) => r.match.repo.includes(repo));
}

function matchedSignatures(config: any, ctx: MatchContext): string[] {
  const out: string[] = [];
  for (const route of config.routes) {
    if (!matchesRoute(route, ctx)) continue;
    const channels = route.channels.map((c: any) => `${c.type}:${c.target}`).join(",");
    const mentions = route.channels
      .map((c: any) => resolveMentions(route.mention, ctx.payload, c.type, config.mentions))
      .flat()
      .map((m: any) => `${m.id}|${m.name}`)
      .join(",");
    out.push(`${channels}|${mentions}`);
  }
  return out.sort();
}

function payloads(repo: string) {
  const base = { repository: { full_name: repo }, sender: { login: "octocat" } };
  return {
    prOpened: { ...base, action: "opened", pull_request: { draft: false, user: { login: "octocat" }, base: { ref: "main" } } },
    prReopened: { ...base, action: "reopened", pull_request: { draft: false, user: { login: "octocat" } } },
    prClosed: { ...base, action: "closed", pull_request: { merged: true, user: { login: "octocat" } } },
    prReady: { ...base, action: "ready_for_review", pull_request: { draft: false, user: { login: "octocat" } } },
    issueOpened: { ...base, action: "opened", issue: { user: { login: "octocat" } } },
    issueReopened: { ...base, action: "reopened", issue: { user: { login: "octocat" } } },
    issueClosed: { ...base, action: "closed", issue: { user: { login: "octocat" } } },
    ciFailure: { ...base, action: "completed", workflow_run: { conclusion: "failure", status: "completed" } },
    ciTimedOut: { ...base, action: "completed", workflow_run: { conclusion: "timed_out", status: "completed" } },
    ciSuccess: { ...base, action: "completed", workflow_run: { conclusion: "success", status: "completed" } },
    releasePublished: { ...base, action: "published", release: { author: { login: "octocat" } } },
    issueLabeled: { ...base, action: "labeled", issue: { user: { login: "octocat" } }, label: { name: "bug" } },
  };
}

describe("config UI model: legacy 20-route compatibility", () => {
  it("maps 20 legacy routes to per-repo cards and back to valid config with 20 routes", () => {
    const legacy = buildLegacyConfig();
    expect(legacy.routes).toHaveLength(20);

    const cards = model.routesToCards(legacy);
    expect(cards.mentions).toEqual(MENTIONS);
    expect(cards.cards.map((c: any) => c.repo)).toEqual([
      ...REPOS,
      "niuda-dev-hub/notify-router-selftest",
    ]);
    for (const repo of REPOS) {
      const card = cards.cards.find((c: any) => c.repo === repo);
      expect(card.types).toEqual({ pr: true, issue: true, ci: true, release: true });
      expect(card.channels).toEqual([{ type: "feishu", target: CHAT }]);
      expect(card.mentionEnabled).toBe(true);
      expect(card.mentionSpecs).toEqual(["author"]);
    }
    const hive = cards.cards.find((c: any) => c.repo === "niuda-dev-hub/hive-erp");
    expect(hive.extraRoutes).toHaveLength(1);
    expect(hive.extraRoutes[0].mention).toEqual(["niuda-kok"]);
    const selftest = cards.cards.find((c: any) => c.repo === "niuda-dev-hub/notify-router-selftest");
    expect(selftest.types).toEqual({ pr: false, issue: false, ci: false, release: false });
    expect(selftest.extraRoutes).toHaveLength(1);

    const out = model.cardsToRoutes(cards);
    expect(out.mentions).toEqual(MENTIONS);
    expect(out.routes).toHaveLength(20);
    expect(() => parseConfigObject(out)).not.toThrow();
  });

  it("keeps the hive-erp ready_for_review → @niuda-kok rule intact and avoids double matching it", () => {
    const legacy = buildLegacyConfig();
    const out = model.cardsToRoutes(model.routesToCards(legacy));

    const special = out.routes.find(
      (r: any) =>
        r.match.repo[0] === "niuda-dev-hub/hive-erp" &&
        r.match.event.indexOf("pull_request") !== -1 &&
        r.match.action.length === 1 &&
        r.match.action[0] === "ready_for_review",
    );
    expect(special).toEqual(
      legacy.routes.find(
        (r: any) => r.match.repo[0] === "niuda-dev-hub/hive-erp" && r.match.action[0] === "ready_for_review",
      ),
    );
    expect(special.mention).toEqual(["niuda-kok"]);

    const p = payloads("niuda-dev-hub/hive-erp");
    const readyCtx: MatchContext = {
      repo: "niuda-dev-hub/hive-erp",
      event: "pull_request",
      action: "ready_for_review",
      payload: p.prReady,
    };
    const matched = out.routes.filter((r: any) => matchesRoute(r, readyCtx));
    expect(matched).toHaveLength(1);
    expect(matched[0].mention).toEqual(["niuda-kok"]);
    const resolved = resolveMentions(matched[0].mention, p.prReady, "feishu", out.mentions);
    expect(resolved).toEqual([{ id: "ou_00000000000000000000000000000001", name: "niuda-kok" }]);

    // The card-generated hive-erp PR route must no longer include ready_for_review.
    const combined = out.routes.find(
      (r: any) =>
        r.match.repo[0] === "niuda-dev-hub/hive-erp" &&
        r.match.event.length === 2 &&
        r.match.event.includes("pull_request") &&
        r.match.event.includes("issues"),
    );
    expect(combined.match.action).not.toContain("ready_for_review");
    expect(combined.match.action).toEqual(["opened", "reopened", "closed"]);

    // Other hive-erp PR actions are still covered by the card route.
    for (const action of ["opened", "reopened", "closed"]) {
      const ctx: MatchContext = {
        repo: "niuda-dev-hub/hive-erp",
        event: "pull_request",
        action,
        payload: action === "opened" ? p.prOpened : action === "reopened" ? p.prReopened : p.prClosed,
      };
      expect(out.routes.filter((r: any) => matchesRoute(r, ctx))).toHaveLength(1);
    }
  });

  it("is semantically equivalent for every non-special event across repos", () => {
    const legacy = buildLegacyConfig();
    const out = model.cardsToRoutes(model.routesToCards(legacy));
    const repos = [...REPOS, "niuda-dev-hub/notify-router-selftest"];
    for (const repo of repos) {
      const p = payloads(repo);
      const contexts: Array<[string, string, string, any]> = [
        ["pull_request", "opened", "prOpened", p.prOpened],
        ["pull_request", "reopened", "prReopened", p.prReopened],
        ["pull_request", "closed", "prClosed", p.prClosed],
        ["issues", "opened", "issueOpened", p.issueOpened],
        ["issues", "reopened", "issueReopened", p.issueReopened],
        ["issues", "closed", "issueClosed", p.issueClosed],
        ["issues", "labeled", "issueLabeled", p.issueLabeled],
        ["workflow_run", "completed", "ciFailure", p.ciFailure],
        ["workflow_run", "completed", "ciTimedOut", p.ciTimedOut],
        ["workflow_run", "completed", "ciSuccess", p.ciSuccess],
        ["release", "published", "releasePublished", p.releasePublished],
      ];
      for (const [event, action, , payload] of contexts) {
        const ctx: MatchContext = { repo, event, action, payload };
        expect(matchedSignatures(out, ctx), `${repo} ${event}.${action}`).toEqual(
          matchedSignatures(legacy, ctx),
        );
      }
    }
    // hive-erp ready_for_review is the one intentional de-duplication: old matched 2 routes, new matches 1.
    const readyCtx: MatchContext = {
      repo: "niuda-dev-hub/hive-erp",
      event: "pull_request",
      action: "ready_for_review",
      payload: payloads("niuda-dev-hub/hive-erp").prReady,
    };
    expect(legacy.routes.filter((r: any) => matchesRoute(r, readyCtx)).length).toBeGreaterThan(1);
    expect(out.routes.filter((r: any) => matchesRoute(r, readyCtx))).toHaveLength(1);
  });

  it("preserves routes for repos without card-expressible types and wildcard routes verbatim", () => {
    const legacy = buildLegacyConfig();
    const out = model.cardsToRoutes(model.routesToCards(legacy));
    const selftestRoute = legacy.routes.find(
      (r: any) => r.match.repo[0] === "niuda-dev-hub/notify-router-selftest",
    );
    expect(out.routes).toContainEqual(selftestRoute);

    const globalExtra = {
      name: "org wildcard push",
      match: { repo: ["niuda-dev-hub/*"], event: ["push"], filters: { branch: "main" } },
      mention: ["actor"],
      channels: [{ type: "telegram", target: "-100123" }],
    };
    const withWildcard = {
      mentions: MENTIONS,
      routes: [...legacy.routes, globalExtra],
    };
    const modelWithExtra = model.routesToCards(withWildcard);
    expect(modelWithExtra.extraRoutes).toEqual([globalExtra]);
    const out2 = model.cardsToRoutes(modelWithExtra);
    expect(out2.routes).toContainEqual(globalExtra);
    expect(out2.routes).toHaveLength(21);
  });

  it("keeps non-canonical filtered routes as per-card extras instead of dropping them", () => {
    const filtered = {
      name: "PR only main",
      match: {
        repo: ["niuda-dev-hub/filtered-repo"],
        event: ["pull_request"],
        action: ["opened", "reopened", "ready_for_review", "closed"],
        filters: { branch: "main" },
      },
      mention: ["author"],
      channels: [{ type: "feishu", target: CHAT }],
    };
    const cfg = { routes: [filtered] };
    const cards = model.routesToCards(cfg);
    expect(cards.cards).toHaveLength(1);
    expect(cards.cards[0].types).toEqual({ pr: false, issue: false, ci: false, release: false });
    expect(cards.cards[0].extraRoutes).toEqual([filtered]);
    const out = model.cardsToRoutes(cards);
    expect(out.routes).toEqual([filtered]);
  });
});

describe("config UI model: card editing, apply-all and validation", () => {
  it("builds PR/Issue combined, CI failure and Release routes from a new card", () => {
    const card = model.defaultCard("example-org/example-repo");
    expect(card.types).toEqual({ pr: true, issue: true, ci: true, release: true });
    expect(model.validateCards({ cards: [card], mentions: MENTIONS })).toContain(
      "仓库 example-org/example-repo：至少选择一个通知渠道",
    );
    card.channels = [
      { type: "feishu", target: CHAT },
      { type: "telegram", target: "-100111" },
      { type: "webhook", target: "https://example.com/hook" },
    ];
    const out = model.cardsToRoutes({ cards: [card] });
    expect(out.routes).toHaveLength(3);
    const combined = out.routes.find((r: any) => r.match.event.includes("issues"));
    expect(combined.match).toEqual({
      repo: ["example-org/example-repo"],
      event: ["pull_request", "issues"],
      action: ["opened", "reopened", "ready_for_review", "closed"],
    });
    expect(combined.channels).toEqual(card.channels);
    expect(combined.mention).toBeUndefined();
    const ci = out.routes.find((r: any) => r.match.event[0] === "workflow_run");
    expect(ci.match).toEqual({
      repo: ["example-org/example-repo"],
      event: ["workflow_run"],
      action: ["completed"],
      filters: { conclusion: ["failure", "timed_out"] },
    });
    const release = out.routes.find((r: any) => r.match.event[0] === "release");
    expect(release.match.action).toEqual(["published"]);
    expect(() => parseConfigObject(out)).not.toThrow();
  });

  it("respects per-type checkboxes and @ mention specs (keywords + fixed logins)", () => {
    const card = model.defaultCard("example-org/example-repo");
    card.types = { pr: true, issue: false, ci: true, release: false };
    card.channels = [{ type: "feishu", target: CHAT }];
    card.mentionEnabled = true;
    card.mentionSpecs = ["author", "reviewer", "niuda-kok"];
    const out = model.cardsToRoutes({ cards: [card], mentions: MENTIONS });
    expect(out.routes).toHaveLength(2);
    const pr = out.routes.find((r: any) => r.match.event[0] === "pull_request");
    expect(pr.match.action).toEqual(["opened", "reopened", "ready_for_review", "closed"]);
    expect(pr.mention).toEqual(["author", "reviewer", "niuda-kok"]);
    expect(out.routes.some((r: any) => r.match.event.includes("issues"))).toBe(false);
    expect(out.routes.some((r: any) => r.match.event[0] === "release")).toBe(false);

    card.types = { pr: false, issue: true, ci: false, release: true };
    const out2 = model.cardsToRoutes({ cards: [card], mentions: MENTIONS });
    expect(out2.routes).toHaveLength(2);
    const issue = out2.routes.find((r: any) => r.match.event[0] === "issues");
    expect(issue.match.action).toEqual(["opened", "reopened", "closed"]);
    const release = out2.routes.find((r: any) => r.match.event[0] === "release");
    expect(release.mention).toEqual(["author", "reviewer", "niuda-kok"]);
  });

  it("applies one card's types, channels and mentions to every other card without touching repos/extras", () => {
    const a = model.defaultCard("example-org/a");
    a.channels = [{ type: "feishu", target: CHAT_2 }];
    a.types = { pr: true, issue: false, ci: true, release: false };
    a.mentionEnabled = true;
    a.mentionSpecs = ["assignee", "octocat"];
    const b = model.defaultCard("example-org/b");
    b.channels = [{ type: "telegram", target: "-100999" }];
    const extra = {
      name: "kept extra",
      match: { repo: ["example-org/b"], event: ["push"] },
      channels: [{ type: "webhook", target: "https://example.com/keep" }],
    };
    b.extraRoutes = [extra];
    const m = { cards: [a, b], mentions: MENTIONS };
    model.applyToAll(m, 0);
    expect(b.repo).toBe("example-org/b");
    expect(b.types).toEqual(a.types);
    expect(b.channels).toEqual(a.channels);
    expect(b.mentionEnabled).toBe(true);
    expect(b.mentionSpecs).toEqual(["assignee", "octocat"]);
    expect(b.extraRoutes).toEqual([extra]);
  });

  it("validates channels and mention choices before saving", () => {
    const card = model.defaultCard("example-org/repo");
    card.channels = [{ type: "feishu", target: "  " }];
    card.mentionEnabled = true;
    card.mentionSpecs = [];
    const errors = model.validateCards({ cards: [card] });
    expect(errors.some((e) => e.includes("target 不能为空"))).toBe(true);
    expect(errors.some((e) => e.includes("开启了 @人"))).toBe(true);

    const noTypes = model.defaultCard("example-org/repo");
    noTypes.types = { pr: false, issue: false, ci: false, release: false };
    expect(model.validateCards({ cards: [noTypes] })).toEqual([]);
  });

  it("reports fixed GitHub logins missing from mentions.logins (case-insensitive keywords ignored)", () => {
    const card = model.defaultCard("example-org/repo");
    card.channels = [{ type: "feishu", target: CHAT }];
    card.mentionEnabled = true;
    card.mentionSpecs = ["Author", "ghost", "NIUDA-KOK"];
    const m: any = {
      cards: [card],
      mentions: { logins: { "niuda-kok": { feishu: "ou_fake" } } },
    };
    expect(model.unknownMentionLogins(m)).toEqual(["ghost"]);
    m.mentions.logins.ghost = { feishu: "ou_fake_ghost" };
    expect(model.unknownMentionLogins(m)).toEqual([]);

    card.mentionEnabled = false;
    expect(model.unknownMentionLogins(m)).toEqual([]);
  });

  it("round-trips newly generated cards → routes → cards → routes", () => {
    const card = model.defaultCard("example-org/repo");
    card.channels = [{ type: "feishu", target: CHAT }];
    card.mentionEnabled = true;
    card.mentionSpecs = ["author", "octocat"];
    const first = model.cardsToRoutes({ cards: [card], mentions: MENTIONS });
    const back = model.routesToCards(first);
    expect(back.cards).toHaveLength(1);
    expect(back.cards[0].types).toEqual({ pr: true, issue: true, ci: true, release: true });
    expect(back.cards[0].channels).toEqual(card.channels);
    expect(back.cards[0].mentionSpecs).toEqual(["author", "octocat"]);
    const second = model.cardsToRoutes(back);
    expect(second).toEqual(first);
  });
});

describe("web/index.html single-file admin page", () => {
  const html = readFileSync(HTML_PATH, "utf8");

  it("contains no external script/stylesheet dependencies", () => {
    expect(html).not.toMatch(/<script[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/<link[^>]*\bhref\s*=/i);
    expect(html).not.toContain("lark-cli");
  });

  it("all inline scripts compile and expose the card UI entry points", () => {
    const scripts: string[] = [];
    const re = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) scripts.push(m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const script of scripts) {
      expect(() => new vm.Script(script)).not.toThrow();
    }
    for (const needle of [
      "GitHub 接入",
      "应用到全部",
      "保存卡片配置",
      "高级模式",
      "历史版本",
      "通知类型",
      "通知渠道",
      "是否需要 @人",
    ]) {
      expect(html).toContain(needle);
    }
  });
});
