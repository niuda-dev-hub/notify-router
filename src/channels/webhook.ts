/**
 * Generic webhook channel: POST the notification as JSON, optionally signed
 * with HMAC-SHA256 (WEBHOOK_HMAC_SECRET) in `X-Notify-Router-Signature`.
 */
import type { Channel, Env, NotifyMessage } from "../types";
import { signSha256 } from "../signature";

const encoder = new TextEncoder();

export interface WebhookPayload {
  delivery_id: string;
  event: string;
  action?: string;
  repo: string;
  title: string;
  text: string;
  url?: string;
  mentions: Array<{ id: string; name: string }>;
}

export function renderWebhookPayload(message: NotifyMessage): WebhookPayload {
  return {
    delivery_id: message.deliveryId,
    event: message.event,
    action: message.action,
    repo: message.repo,
    title: message.title,
    text: [message.title, ...message.lines].join("\n"),
    url: message.url,
    mentions: message.mentions,
  };
}

export function webhookChannel(env: Env): Channel {
  return {
    type: "webhook",
    async send(target: string, message: NotifyMessage): Promise<void> {
      const body = JSON.stringify(renderWebhookPayload(message));
      const headers: Record<string, string> = {
        "Content-Type": "application/json; charset=utf-8",
        "User-Agent": "notify-router/1.0",
        "X-Notify-Router-Event": message.action ? `${message.event}.${message.action}` : message.event,
        "X-Notify-Router-Delivery": message.deliveryId,
      };
      if (env.WEBHOOK_HMAC_SECRET) {
        headers["X-Notify-Router-Signature"] = await signSha256(env.WEBHOOK_HMAC_SECRET, encoder.encode(body));
      }
      const res = await fetch(target, { method: "POST", headers, body });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`webhook send error: HTTP ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ""}`);
      }
    },
  };
}
