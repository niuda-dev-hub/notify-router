import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HTML_PATH = fileURLToPath(new URL("../web/index.html", import.meta.url).href);
const html = readFileSync(HTML_PATH, "utf8");

function loadModel(): Record<string, any> {
  const match = /<script\s+id="notify-router-config-model">([\s\S]*?)<\/script>/.exec(html);
  expect(match, "model script block must exist in web/index.html").not.toBeNull();
  const sandbox: Record<string, unknown> = {};
  vm.createContext(sandbox);
  vm.runInContext(match![1], sandbox, { filename: "web/index.html#config-model" });
  return sandbox.NotifyRouterConfigModel as Record<string, any>;
}

const model = loadModel();

describe("admin page: Feishu + GitHub webhook config blocks (issue #17)", () => {
  it("keeps the single-file, no-external-dependency constraint", () => {
    expect(html).not.toMatch(/<script[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/<link[^>]*\bhref\s*=/i);
  });

  it("all inline scripts still compile", () => {
    const scripts: string[] = [];
    const re = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) scripts.push(m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const script of scripts) {
      expect(() => new vm.Script(script)).not.toThrow();
    }
  });

  it("has the Feishu credentials block with app id, secret input, save-and-verify button and status line", () => {
    for (const needle of [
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
    ]) {
      expect(html).toContain(needle);
    }
    // Secret input is a password field so the value is never shown in plain text.
    expect(html).toMatch(/<input[^>]*id="feishu-app-secret"[^>]*type="password"|<input[^>]*type="password"[^>]*id="feishu-app-secret"/);
  });

  it("has the GitHub Webhook sub-block: payload URL, secret input, generate + save buttons, status line", () => {
    for (const needle of [
      "Webhook",
      'id="webhook-url"',
      'id="webhook-secret"',
      'id="btn-gen-webhook"',
      'id="btn-save-webhook"',
      'id="webhook-status"',
      'id="webhook-msg"',
      "/api/github/webhook-secret",
      "getRandomValues",
      "/gh",
      "Settings → Webhooks",
    ]) {
      expect(html).toContain(needle);
    }
    // Payload URL is read-only and derived from location.origin.
    expect(html).toMatch(/id="webhook-url"[^>]*readonly|readonly[^>]*id="webhook-url"/);
    expect(html).toContain('window.location.origin + "/gh"');
  });

  it("refreshes Feishu status on load and reloads chats after saving credentials", () => {
    expect(html).toContain("refreshFeishuStatus()");
    const saveFn = /function saveFeishuCredentials\(\)[\s\S]*?\n  \}/.exec(html);
    expect(saveFn).not.toBeNull();
    expect(saveFn![0]).toContain("loadChats()");
    const loadFn = /function loadConfig\(\)[\s\S]*?\n  \}/.exec(html);
    expect(loadFn).not.toBeNull();
    expect(loadFn![0]).toContain("refreshFeishuStatus()");
  });

  it("offers only feishu for NEW channel rows while preserving existing telegram / webhook rows", () => {
    expect(model.NEW_CHANNEL_TYPES).toEqual(["feishu"]);
    // Validation still accepts legacy channel types so existing routes survive.
    expect(model.CHANNEL_TYPES).toEqual(["feishu", "telegram", "webhook"]);

    const card = model.defaultCard("example-org/example-repo");
    card.channels = [
      { type: "feishu", target: "oc_00000000000000000000000000000001" },
      { type: "telegram", target: "-100999" },
      { type: "webhook", target: "https://example.com/hook" },
    ];
    const out = model.cardsToRoutes({ cards: [card] });
    expect(out.routes[0].channels).toEqual(card.channels);
    expect(model.validateCards({ cards: [card] })).toEqual([]);
  });

  it("channel row dropdown keeps the row's own type for telegram/webhook and only feishu otherwise", () => {
    const rowFn = /function channelRowHtml\(card, ci, ch\)[\s\S]*?\n  \}/.exec(html);
    expect(rowFn).not.toBeNull();
    expect(rowFn![0]).toContain('type === "telegram" || type === "webhook"');
    expect(rowFn![0]).toContain("Model.NEW_CHANNEL_TYPES");
  });
});
