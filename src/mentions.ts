/**
 * Mention resolution: GitHub login → per-channel id, with fallback defaults.
 *
 * Config shape (inside ROUTES_JSON):
 *   "mentions": {
 *     "logins": { "octocat": { "feishu": "ou_...", "telegram": "octocat_tg" } },
 *     "default": { "feishu": [{ "id": "ou_...", "name": "On call" }],
 *                  "telegram": ["oncall_bot"] }
 *   }
 *
 * Rule shape: "mention": ["actor", "assignee", "reviewer", "author", "octocat"]
 * Logins equal to `payload.sender.login` (case-insensitive) are dropped so the
 * event trigger is never mentioned. Unresolved logins and specs that expand to
 * nobody fall back to `mentions.default`; a non-empty result fully dropped as
 * the sender does not.
 */
import type { ChannelType, MentionEntry } from "./types";

export type MentionValue = string | MentionEntry | Array<string | MentionEntry>;

export interface MentionsConfig {
  logins?: Record<string, Partial<Record<ChannelType, MentionValue>>>;
  default?: Partial<Record<ChannelType, MentionValue>>;
}

const SPEC_KEYWORDS = new Set<string>(["actor", "author", "assignee", "reviewer"]);

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Expand a single mention spec ("actor", "assignee", "author", "reviewer" or a fixed login) to GitHub logins. */
export function extractLogins(spec: string, payload: any): string[] {
  const key = spec.trim().toLowerCase();
  const logins: string[] = [];
  const add = (v: unknown) => {
    const s = str(v);
    if (s) logins.push(s);
  };

  if (key === "actor") {
    add(payload?.sender?.login);
    add(payload?.actor?.login);
  } else if (key === "author") {
    add(payload?.pull_request?.user?.login);
    add(payload?.issue?.user?.login);
    add(payload?.release?.author?.login);
    add(payload?.comment?.user?.login);
    add(payload?.review?.user?.login);
    add(payload?.discussion?.user?.login);
  } else if (key === "assignee") {
    add(payload?.pull_request?.assignee?.login);
    for (const a of payload?.pull_request?.assignees ?? []) add(a?.login);
    add(payload?.issue?.assignee?.login);
    for (const a of payload?.issue?.assignees ?? []) add(a?.login);
  } else if (key === "reviewer") {
    add(payload?.requested_reviewer?.login);
    for (const r of payload?.pull_request?.requested_reviewers ?? []) add(r?.login);
    add(payload?.pull_request?.review?.user?.login);
    add(payload?.review?.user?.login);
  } else if (!SPEC_KEYWORDS.has(key)) {
    // Fixed GitHub login written literally in the rule.
    add(spec.trim());
  }

  return dedupe(logins);
}

function dedupe<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}

function dedupeEntries(entries: MentionEntry[]): MentionEntry[] {
  const seen = new Set<string>();
  const unique: MentionEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    unique.push(entry);
  }
  return unique;
}

function normalizeValue(value: MentionValue | undefined, fallbackName?: string): MentionEntry[] {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out: MentionEntry[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) out.push({ id, name: fallbackName ?? id });
    } else if (item && typeof item === "object" && typeof (item as MentionEntry).id === "string") {
      const id = (item as MentionEntry).id.trim();
      if (id) out.push({ id, name: str((item as MentionEntry).name) ?? fallbackName ?? id });
    }
  }
  return out;
}

function findLoginMapping(logins: MentionsConfig["logins"], login: string): Partial<Record<ChannelType, MentionValue>> | undefined {
  if (!logins) return undefined;
  if (logins[login]) return logins[login];
  const lower = login.toLowerCase();
  for (const [key, value] of Object.entries(logins)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * Resolve rule mention specs for one channel.
 * - Empty/absent specs → no mentions.
 * - Logins equal to `payload.sender.login` (case-insensitive) are dropped,
 *   including `actor` and fixed logins. If every expanded login was dropped,
 *   return no mentions and do not fall back to `mentions.default`.
 * - Specs that expand to no logins at all (e.g. no assignee), or remaining
 *   logins with no mapping for the channel, add `mentions.default`.
 */
export function resolveMentions(
  specs: string[] | undefined,
  payload: any,
  channel: ChannelType,
  mentions?: MentionsConfig,
): MentionEntry[] {
  if (!specs || specs.length === 0) return [];

  const expanded = dedupe(specs.flatMap((spec) => extractLogins(spec, payload)));
  if (expanded.length === 0) {
    return dedupeEntries(normalizeValue(mentions?.default?.[channel]));
  }

  const senderLogin = str(payload?.sender?.login)?.toLowerCase();
  const logins = senderLogin
    ? expanded.filter((login) => login.toLowerCase() !== senderLogin)
    : expanded;
  if (logins.length === 0) return [];

  const resolved: MentionEntry[] = [];
  let unresolved = false;

  for (const login of logins) {
    const mapping = findLoginMapping(mentions?.logins, login);
    const entries = normalizeValue(mapping?.[channel], login);
    if (entries.length === 0) {
      unresolved = true;
    } else {
      resolved.push(...entries);
    }
  }

  if (unresolved) {
    resolved.push(...normalizeValue(mentions?.default?.[channel]));
  }

  return dedupeEntries(resolved);
}
