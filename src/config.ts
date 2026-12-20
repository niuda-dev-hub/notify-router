/**
 * Rule configuration parsing & validation (D1 `config` table, falling back to the ROUTES_JSON secret).
 */
import type { ChannelType } from "./types";
import { CHANNEL_TYPES } from "./types";
import type { MentionsConfig } from "./mentions";

export interface FilterRule {
  /** Match workflow_run / check_run conclusion, e.g. ["success", "failure"]. */
  conclusion?: string[];
  /** Match branch: pushed branch for push events, base branch for pull_request. Supports `*` and `prefix/*`. */
  branch?: string[];
  /** Match pull_request.draft (strict boolean equality). */
  draft?: boolean;
  /** Match pull_request_review payload.review.state, e.g. ["approved"]. Case-insensitive. */
  reviewState?: string[];
  /** Match the label changed by issues/pull_request labeled|unlabeled. Case-insensitive. */
  changedLabel?: string[];
}

/** Every filter key the parser accepts. Anything else is a configuration error. */
export const FILTER_KEYS = ["conclusion", "branch", "draft", "reviewState", "changedLabel"] as const;

/** Events that can carry reviewState / changedLabel. */
const REVIEW_EVENTS = ["pull_request_review"];
const LABEL_EVENTS = ["issues", "pull_request"];
const LABEL_ACTIONS = ["labeled", "unlabeled"];

export interface MatchRule {
  /** "owner/name", "owner/*" or "*". */
  repo: string[];
  event: string[];
  action?: string[];
  filters?: FilterRule;
}

export interface ChannelTarget {
  type: ChannelType;
  target: string;
}

export interface RouteRule {
  name?: string;
  match: MatchRule;
  /** ["actor", "assignee", "reviewer", "author", or fixed GitHub logins]. */
  mention?: string[];
  channels: ChannelTarget[];
}

export interface RouterConfig {
  routes: RouteRule[];
  mentions?: MentionsConfig;
}

type Fail = (msg: string) => never;

function toArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === "string")) return undefined;
    return value as string[];
  }
  return undefined;
}

/**
 * Parse a list-valued filter (conclusion / branch / reviewState / changedLabel):
 * must be a non-empty string or a non-empty array of non-empty strings.
 * Returns trimmed values; matching normalizes case.
 */
function toFilterList(value: unknown, where: string, key: string, fail: Fail): string[] {
  const path = `${where}.match.filters.${key}`;
  let list: unknown[];
  if (typeof value === "string") {
    list = [value];
  } else if (Array.isArray(value)) {
    if (value.length === 0) fail(`${path} must not be an empty array`);
    list = value;
  } else {
    fail(`${path} must be a non-empty string or string[]`);
  }
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    if (typeof v !== "string") {
      fail(`${path}${typeof value === "string" ? "" : `[${i}]`} must be a non-empty string`);
    }
    const trimmed = v.trim();
    if (trimmed.length === 0) {
      fail(`${path}${typeof value === "string" ? "" : `[${i}]`} must not be empty or blank`);
    }
    out.push(trimmed);
  }
  return out;
}

/** Shared validation body. `fail` decides the error message prefix. */
function validateConfig(parsed: unknown, fail: Fail): RouterConfig {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("top level must be an object");

  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.routes)) fail("`routes` must be an array");

  const routes: RouteRule[] = obj.routes.map((entry, index) => {
    const where = `routes[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`${where} must be an object`);
    const r = entry as Record<string, unknown>;
    const m = r.match;
    if (!m || typeof m !== "object" || Array.isArray(m)) fail(`${where}.match must be an object`);
    const matchObj = m as Record<string, unknown>;

    const repo = toArray(matchObj.repo);
    if (!repo || repo.length === 0) fail(`${where}.match.repo must be a non-empty string or string[]`);
    const event = toArray(matchObj.event);
    if (!event || event.length === 0) fail(`${where}.match.event must be a non-empty string or string[]`);
    const action = toArray(matchObj.action);

    const filtersRaw = matchObj.filters;
    let filters: FilterRule | undefined;
    if (filtersRaw !== undefined) {
      if (!filtersRaw || typeof filtersRaw !== "object" || Array.isArray(filtersRaw)) {
        fail(`${where}.match.filters must be an object`);
      }
      const f = filtersRaw as Record<string, unknown>;
      for (const key of Object.keys(f)) {
        if (!(FILTER_KEYS as readonly string[]).includes(key)) {
          fail(
            `${where}.match.filters.${key} is not a recognized filter (allowed: ${FILTER_KEYS.join(", ")})`,
          );
        }
      }
      filters = {};
      if (f.conclusion !== undefined) filters.conclusion = toFilterList(f.conclusion, where, "conclusion", fail);
      if (f.branch !== undefined) filters.branch = toFilterList(f.branch, where, "branch", fail);
      if (f.draft !== undefined) {
        if (typeof f.draft !== "boolean") fail(`${where}.match.filters.draft must be a boolean`);
        filters.draft = f.draft;
      }
      if (f.reviewState !== undefined) {
        filters.reviewState = toFilterList(f.reviewState, where, "reviewState", fail);
      }
      if (f.changedLabel !== undefined) {
        filters.changedLabel = toFilterList(f.changedLabel, where, "changedLabel", fail);
      }

      // Reject filters that can never match the configured events/actions.
      if (filters.reviewState && !event.some((e) => REVIEW_EVENTS.includes(e))) {
        fail(
          `${where}.match.filters.reviewState requires match.event to include ${REVIEW_EVENTS.join(" or ")}`,
        );
      }
      if (filters.changedLabel) {
        if (!event.some((e) => LABEL_EVENTS.includes(e))) {
          fail(
            `${where}.match.filters.changedLabel requires match.event to include ${LABEL_EVENTS.join(" or ")}`,
          );
        }
        if (action && action.length > 0 && !action.some((a) => LABEL_ACTIONS.includes(a))) {
          fail(
            `${where}.match.filters.changedLabel requires match.action to include ${LABEL_ACTIONS.join(" or ")}`,
          );
        }
      }
    }

    const channelsRaw = r.channels;
    if (!Array.isArray(channelsRaw) || channelsRaw.length === 0) {
      fail(`${where}.channels must be a non-empty array`);
    }
    const channels: ChannelTarget[] = channelsRaw.map((c, ci) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) fail(`${where}.channels[${ci}] must be an object`);
      const co = c as Record<string, unknown>;
      const type = co.type;
      if (typeof type !== "string" || !CHANNEL_TYPES.includes(type as ChannelType)) {
        fail(`${where}.channels[${ci}].type must be one of ${CHANNEL_TYPES.join(", ")}`);
      }
      const target = co.target;
      if (typeof target !== "string" || target.trim().length === 0) {
        fail(`${where}.channels[${ci}].target must be a non-empty string`);
      }
      return { type: type as ChannelType, target: target.trim() };
    });

    let mention: string[] | undefined;
    if (r.mention !== undefined) {
      const mlist = toArray(r.mention);
      if (!mlist) fail(`${where}.mention must be a string or string[]`);
      mention = mlist.filter((s) => s.trim().length > 0);
    }

    return {
      name: typeof r.name === "string" ? r.name : undefined,
      match: { repo, event, action, filters },
      mention,
      channels,
    };
  });

  let mentions: MentionsConfig | undefined;
  if (obj.mentions !== undefined) {
    if (!obj.mentions || typeof obj.mentions !== "object" || Array.isArray(obj.mentions)) {
      fail("`mentions` must be an object");
    }
    mentions = obj.mentions as MentionsConfig;
  }

  return { routes, mentions };
}

/**
 * Validate an already-parsed configuration object (used for D1 rows and the admin API).
 * Throws `Error("invalid config: <field path> …")` on bad input.
 */
export function parseConfigObject(value: unknown): RouterConfig {
  const fail: Fail = (msg) => {
    throw new Error(`invalid config: ${msg}`);
  };
  return validateConfig(value, fail);
}

function failRoutes(msg: string): never {
  throw new Error(`invalid ROUTES_JSON: ${msg}`);
}

/**
 * Parse & validate the ROUTES_JSON secret.
 * Keeps the historical `invalid ROUTES_JSON: ` prefix (tests and logs depend on it).
 */
export function parseConfig(raw: string | undefined | null): RouterConfig {
  if (!raw || !raw.trim()) failRoutes("ROUTES_JSON is empty");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    failRoutes(`not valid JSON (${(err as Error).message})`);
  }
  try {
    return parseConfigObject(parsed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const prefix = "invalid config: ";
    failRoutes(msg.startsWith(prefix) ? msg.slice(prefix.length) : msg);
  }
}
