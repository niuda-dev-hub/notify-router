/**
 * Telegram Bot API channel. Sends HTML messages via sendMessage.
 */
import type { Channel, Env, NotifyMessage } from "../types";

export function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Telegram caps messages at 4096 chars; leave headroom for HTML entities. */
const MAX_TEXT_LENGTH = 4000;

export function renderTelegramHtml(message: NotifyMessage): string {
  const parts: string[] = [`<b>${escapeHtml(message.title)}</b>`];
  if (message.lines.length > 0) parts.push(message.lines.map(escapeHtml).join("\n"));
  if (message.url) parts.push(escapeHtml(message.url));
  if (message.mentions.length > 0) {
    const mentionParts = message.mentions.map((m) => {
      if (/^-?\d+$/.test(m.id)) {
        return `<a href="tg://user?id=${m.id}">${escapeHtml(m.name)}</a>`;
      }
      return `@${escapeHtml(m.id.replace(/^@/, ""))}`;
    });
    parts.push(mentionParts.join(" "));
  }
  let text = parts.join("\n\n");
  if (text.length > MAX_TEXT_LENGTH) text = `${text.slice(0, MAX_TEXT_LENGTH - 1)}…`;
  return text;
}

export function telegramChannel(env: Env): Channel {
  return {
    type: "telegram",
    async send(target: string, message: NotifyMessage): Promise<void> {
      const token = env.TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("telegram channel is not configured: set TELEGRAM_BOT_TOKEN");
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          chat_id: target,
          text: renderTelegramHtml(message),
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      });
      let data: any;
      try {
        data = await res.json();
      } catch {
        throw new Error(`telegram send failed: HTTP ${res.status} (non-JSON response)`);
      }
      if (!res.ok || data.ok !== true) {
        throw new Error(
          `telegram send error: HTTP ${res.status} ${data.description ?? data.error_code ?? ""}`.trim(),
        );
      }
    },
  };
}
