import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HTML_PATH = fileURLToPath(new URL("../web/index.html", import.meta.url).href);
const html = readFileSync(HTML_PATH, "utf8");

function cssRule(selector: string): string {
  const re = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}", "m");
  const m = re.exec(html);
  return m ? m[1] : "";
}

describe("admin page: rule-level config + collapsible cards + roster (issue #20)", () => {
  it("keeps the single-file constraint and compiles every inline script", () => {
    expect(html).not.toMatch(/<script[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/<link[^>]*\bhref\s*=/i);
    expect(html).not.toContain("lark-cli");
    const scripts: string[] = [];
    const re = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) scripts.push(m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const script of scripts) {
      expect(() => new vm.Script(script)).not.toThrow();
    }
  });

  it("keeps the old config model block and exports the new rule model", () => {
    expect(html).toContain('id="notify-router-config-model"');
    expect(html).toContain("NotifyRouterConfigModel");
    expect(html).toContain('id="notify-router-rules-model"');
    expect(html).toContain("NotifyRouterRuleModel");

    const oldMatch = /<script\s+id="notify-router-config-model">([\s\S]*?)<\/script>/.exec(html);
    expect(oldMatch).not.toBeNull();
    const oldSandbox: Record<string, unknown> = {};
    vm.createContext(oldSandbox);
    vm.runInContext(oldMatch![1], oldSandbox);
    const oldModel = oldSandbox.NotifyRouterConfigModel as Record<string, any>;
    expect(typeof oldModel.routesToCards).toBe("function");
    expect(oldModel.NEW_CHANNEL_TYPES).toEqual(["feishu"]);

    const newMatch = /<script\s+id="notify-router-rules-model">([\s\S]*?)<\/script>/.exec(html);
    expect(newMatch).not.toBeNull();
    const newSandbox: Record<string, unknown> = {};
    vm.createContext(newSandbox);
    vm.runInContext(newMatch![1], newSandbox);
    const newModel = newSandbox.NotifyRouterRuleModel as Record<string, any>;
    expect(typeof newModel.configToCards).toBe("function");
    expect(typeof newModel.cardsToConfig).toBe("function");
    expect(typeof newModel.validateCards).toBe("function");
  });

  it("renders collapsed cards by default and keeps expand state in memory", () => {
    // renderCards must not unconditionally emit `open` on the card details tag.
    expect(html).not.toContain('<details class="card repo-card" open');
    expect(html).toContain('<details class="card repo-card"');
    expect(html).toContain("state.openCards");
    expect(html).toContain("state.openRules");
    expect(html).toContain("data-card-key");
    expect(html).toContain("全部展开");
    expect(html).toContain("全部收起");
    expect(html).toContain('id="btn-expand-all"');
    expect(html).toContain('id="btn-collapse-all"');
  });

  it("uses a single-column, non-truncated repo list", () => {
    const repoList = cssRule(".repo-list");
    expect(repoList).not.toContain("repeat(auto-fill");
    expect(repoList).not.toMatch(/grid-template-columns:\s*repeat/);
    expect(repoList).toContain("display: block");
    const repoItemCode = cssRule(".repo-item code");
    expect(repoItemCode).not.toContain("white-space: nowrap");
    expect(repoItemCode).toContain("white-space: normal");
    expect(cssRule(".repo-item .desc")).toContain("white-space: normal");
  });

  it("exposes rule-level editing controls for every configurable field", () => {
    for (const needle of [
      "notify-router-rules-model",
      "添加规则",
      "删除这条规则",
      "过滤条件",
      "data-field=\"rule-name\"",
      "data-field=\"rule-action\"",
      "data-field=\"card-repos\"",
      "data-field=\"add-event\"",
      "data-field=\"filter-conclusion\"",
      "data-field=\"filter-branch\"",
      "data-field=\"filter-draft\"",
      "data-field=\"filter-reviewState\"",
      "data-field=\"filter-changedLabel\"",
      "data-field=\"mention-enabled\"",
      "data-field=\"mention-keyword\"",
      "data-field=\"mention-login\"",
      "data-action=\"remove-event\"",
      "data-action=\"add-channel\"",
      "data-action=\"remove-channel\"",
      "data-action=\"delete-rule\"",
      "data-action=\"add-rule\"",
      "data-action=\"apply-all\"",
      "data-action=\"remove-card\"",
      "data-field=\"preset-select\"",
      "/api/github/labels",
      "datalist",
    ]) {
      expect(html).toContain(needle);
    }
    // card-expand/apply-all semantics are implemented in JS.
    expect(html).toContain("state.openCards[cardKeyOf(card)] = true");
  });

  it("adds roster tables (群名册 / 花名册) and mentions.default editing in the Feishu block", () => {
    for (const needle of [
      "群名册",
      "花名册",
      "@ 人回落",
      "/api/feishu/roster",
      'id="roster-chats"',
      'id="roster-people"',
      'id="default-mentions"',
      'id="roster-msg"',
      "data-field=\"roster-key\"",
      "data-open-id",
      "data-old-key",
      "data-action=\"unbind-login\"",
      "data-action=\"add-default\"",
      "data-action=\"remove-default\"",
      "data-field=\"default-id\"",
      "data-field=\"default-name\"",
      "default-pick",
      "不在任何群",
      "已被占用，未覆盖",
      "mentions.logins",
    ]) {
      expect(html).toContain(needle);
    }
  });

  it("keeps every legacy baseline literal asserted by the older tests", () => {
    for (const needle of [
      "GitHub 接入",
      "应用到全部",
      "保存卡片配置",
      "高级模式",
      "历史版本",
      "通知类型",
      "通知渠道",
      "是否需要 @人",
      "飞书接入",
      'id="feishu-app-id"',
      'id="feishu-app-secret"',
      'id="btn-save-feishu"',
      "保存并验证",
      'id="feishu-status"',
      'id="feishu-msg"',
      "/api/feishu/credentials",
      "/api/feishu/status",
      "secret 尾号",
      "Webhook",
      'id="webhook-url"',
      'id="webhook-secret"',
      'id="webhook-status"',
      "/api/github/webhook-secret",
      "/api/github/status",
      "getRandomValues",
      "/gh",
      "Settings → Webhooks",
      'window.location.origin + "/gh"',
    ]) {
      expect(html).toContain(needle);
    }
    // Legacy test regexes still match the helpers in the rewritten script.
    expect(/function channelRowHtml\(card, ci, ch\)[\s\S]*?\n  \}/.exec(html)).not.toBeNull();
    expect(/function saveFeishuCredentials\(\)[\s\S]*?\n  \}/.exec(html)![0]).toContain("loadChats()");
    expect(/function loadConfig\(\)[\s\S]*?\n  \}/.exec(html)![0]).toContain("refreshFeishuStatus()");
  });
});
