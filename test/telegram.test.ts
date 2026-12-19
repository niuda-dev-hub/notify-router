import { afterEach, describe, expect, it, vi } from "vitest";
import { escapeHtml, renderTelegramHtml, telegramChannel } from "../src/channels/telegram";
import type { NotifyMessage } from "../src/types";
import { makeEnv } from "./helpers/fixtures";

const message: NotifyMessage = {
  deliveryId: "d-tg-1",
  event: "workflow_run",
  action: "completed",
  repo: "niuda-dev-hub/notify-router",
  title: 'CI failed on <main> & "prod"',
  lines: ["Event: workflow_run.completed", "Repository: niuda-dev-hub/notify-router"],
  url: "https://github.com/niuda-dev-hub/notify-router/actions/runs/7?a=1&b=2",
  mentions: [
    { id: "alice_tg", name: "Alice" },
    { id: "-1001234", name: "Bob & Co" },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("escapeHtml / renderTelegramHtml", () => {
  it("escapes HTML special characters", () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
  });

  it("renders bold title, escaped body and mentions (username vs numeric id)", () => {
    const html = renderTelegramHtml(message);
    expect(html).toContain("<b>CI failed on &lt;main&gt; &amp; &quot;prod&quot;</b>");
    expect(html).toContain("Repository: niuda-dev-hub/notify-router");
    expect(html).toContain("https://github.com/niuda-dev-hub/notify-router/actions/runs/7?a=1&amp;b=2");
    expect(html).toContain("@alice_tg");
    expect(html).toContain('<a href="tg://user?id=-1001234">Bob &amp; Co</a>');
  });

  it("truncates very long messages", () => {
    const huge = { ...message, lines: Array.from({ length: 400 }, () => "x".repeat(20)), mentions: [] };
    expect(renderTelegramHtml(huge).length).toBeLessThanOrEqual(4000);
  });
});

describe("telegramChannel", () => {
  it("POSTs HTML sendMessage with chat_id", async () => {
    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const env = makeEnv();
    await telegramChannel(env).send("-100999", message);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`);
    expect(calls[0].init.method).toBe("POST");
    const body = JSON.parse(calls[0].init.body);
    expect(body.chat_id).toBe("-100999");
    expect(body.parse_mode).toBe("HTML");
    expect(body.disable_web_page_preview).toBe(true);
    expect(body.text).toContain("<b>CI failed");
    expect(body.text).toContain("@alice_tg");
  });

  it("throws when the bot token is missing", async () => {
    const env = makeEnv({ TELEGRAM_BOT_TOKEN: undefined });
    await expect(telegramChannel(env).send("-100999", message)).rejects.toThrow(/not configured/);
  });

  it("throws when Telegram reports an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, error_code: 400, description: "chat not found" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await expect(telegramChannel(makeEnv()).send("-100999", message)).rejects.toThrow(/chat not found/);
  });
});
