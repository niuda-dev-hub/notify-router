/**
 * Rule matching: repo / event / action / minimal extra filters.
 */
import type { RouteRule } from "./config";

export interface MatchContext {
  repo: string;
  event: string;
  action?: string | null;
  payload: any;
}

/**
 * Pattern matcher shared by repo & branch filters:
 *   "*"          → anything
 *   "owner/*"    → anything under that prefix
 *   "anything"   → exact match
 */
export function matchPattern(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("/*")) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return pattern === value;
}

function matchesAny(patterns: string[] | undefined, value: string | undefined): boolean {
  if (!patterns || patterns.length === 0) return true;
  if (value === undefined) return false;
  return patterns.some((p) => matchPattern(p, value));
}

/** Branch an event concerns: pulled-request base branch, else pushed ref, else workflow_run head branch. */
export function eventBranch(payload: any): string | undefined {
  const prBase = payload?.pull_request?.base?.ref;
  if (typeof prBase === "string" && prBase) return prBase;
  if (typeof payload?.ref === "string" && payload.ref) {
    return payload.ref.replace(/^refs\/heads\//, "");
  }
  const headBranch = payload?.workflow_run?.head_branch;
  if (typeof headBranch === "string" && headBranch) return headBranch;
  return undefined;
}

/** Conclusion for workflow_run / check_run events. */
export function eventConclusion(payload: any): string | undefined {
  const c = payload?.workflow_run?.conclusion ?? payload?.check_run?.conclusion;
  return typeof c === "string" && c ? c : undefined;
}

/** Draft flag for pull_request events. */
export function eventDraft(payload: any): boolean | undefined {
  const d = payload?.pull_request?.draft;
  return typeof d === "boolean" ? d : undefined;
}

export function matchesRoute(route: RouteRule, ctx: MatchContext): boolean {
  const { match } = route;

  if (!match.repo.some((p) => matchPattern(p, ctx.repo))) return false;

  if (!match.event.includes(ctx.event)) return false;

  if (match.action && match.action.length > 0) {
    const action = ctx.action ?? (typeof ctx.payload?.action === "string" ? ctx.payload.action : undefined);
    if (!action || !match.action.includes(action)) return false;
  }

  const filters = match.filters;
  if (filters) {
    if (filters.conclusion && filters.conclusion.length > 0) {
      if (!matchesAny(filters.conclusion, eventConclusion(ctx.payload))) return false;
    }
    if (filters.branch && filters.branch.length > 0) {
      if (!matchesAny(filters.branch, eventBranch(ctx.payload))) return false;
    }
    if (filters.draft !== undefined) {
      if (eventDraft(ctx.payload) !== filters.draft) return false;
    }
  }

  return true;
}

export function matchRoutes(routes: RouteRule[], ctx: MatchContext): RouteRule[] {
  return routes.filter((route) => matchesRoute(route, ctx));
}
