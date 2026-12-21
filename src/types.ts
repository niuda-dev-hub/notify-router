/**
 * Shared types for notify-router.
 */

export type ChannelType = "feishu" | "telegram" | "webhook";

export const CHANNEL_TYPES: readonly ChannelType[] = ["feishu", "telegram", "webhook"] as const;

/** A resolved @ mention for one specific channel. */
export interface MentionEntry {
  id: string;
  name: string;
}

/** Channel-agnostic notification, rendered once and stored in the outbox. */
export interface NotifyMessage {
  deliveryId: string;
  event: string;
  action?: string;
  repo: string;
  title: string;
  lines: string[];
  url?: string;
  mentions: MentionEntry[];
  /** Event kind used for Feishu topic anchoring (e.g. "pull_request:opened"). */
  threadKind?: string;
  /** True for events that always deserve a brand-new topic (ready_for_review, CI failure). */
  needsAction?: boolean;
  /**
   * Issue / PR number the event belongs to. When present, Feishu groups every
   * notification of that issue/PR under one topic, ignoring threadKind.
   */
  topicNumber?: number;
}

/**
 * Unified channel adapter interface. One file per channel under src/channels/.
 * Implementations read their own credentials from the Worker env when created.
 */
export interface Channel {
  readonly type: ChannelType;
  send(target: string, message: NotifyMessage): Promise<void>;
}

/** Worker bindings and secrets. */
export interface Env {
  DB: D1Database;
  /** GitHub webhook HMAC secret (wrangler secret). */
  GITHUB_WEBHOOK_SECRET: string;
  /** JSON rule set (wrangler secret). Fallback only: used when D1 `config` has no row. See routes.example.json. */
  ROUTES_JSON: string;
  /** Bearer token for the admin API (`/api/*`). When unset, every /api/* request returns 503. */
  ADMIN_TOKEN?: string;
  /** Static assets binding (wrangler.toml `[assets]`). Optional so unit tests can omit it. */
  ASSETS?: Fetcher;
  /** Feishu self-built app credentials. */
  FEISHU_APP_ID?: string;
  FEISHU_APP_SECRET?: string;
  /** Telegram bot token. */
  TELEGRAM_BOT_TOKEN?: string;
  /** Optional HMAC secret for outbound generic webhook requests. */
  WEBHOOK_HMAC_SECRET?: string;
  /** Max delivery attempts before an outbox row is marked dead. Default 5. */
  OUTBOX_MAX_ATTEMPTS?: string;
}
