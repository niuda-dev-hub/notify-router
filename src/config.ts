/**
 * Rule configuration parsing & validation (ROUTES_JSON secret).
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
}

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

function toArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === "string")) return undefined;
    return value as string[];
  }
  return undefined;
}

function fail(msg: string): never {
  throw new Error(`invalid ROUTES_JSON: ${msg}`);
}

/** Parse & validate the ROUTES_JSON secret. Throws a descriptive Error on bad input. */
export function parseConfig(raw: string | undefined | null): RouterConfig {
  if (!raw || !raw.trim()) fail("ROUTES_JSON is empty");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`not valid JSON (${(err as Error).message})`);
  }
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
      filters = {};
      if (f.conclusion !== undefined) {
        const conclusion = toArray(f.conclusion);
        if (!conclusion) fail(`${where}.match.filters.conclusion must be a string or string[]`);
        filters.conclusion = conclusion;
      }
      if (f.branch !== undefined) {
        const branch = toArray(f.branch);
        if (!branch) fail(`${where}.match.filters.branch must be a string or string[]`);
        filters.branch = branch;
      }
      if (f.draft !== undefined) {
        if (typeof f.draft !== "boolean") fail(`${where}.match.filters.draft must be a boolean`);
        filters.draft = f.draft;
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
