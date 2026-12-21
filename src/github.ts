/**
 * GitHub API helpers for the admin UI: token validation, status check and
 * repository listing. Never log or return the plaintext token.
 */
const GITHUB_API = "https://api.github.com";
const REQUEST_HEADERS: Record<string, string> = {
  "User-Agent": "notify-router",
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};

export class GithubAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubAuthError";
  }
}

export class GithubRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubRequestError";
  }
}

export interface GithubRepoInfo {
  full_name: string;
  private: boolean;
  archived: boolean;
  description: string | null;
}

export interface GithubTokenInfo {
  login: string;
  scopes: string[];
}

/** Last four characters only; short tokens are fully masked so the value can never leak in full. */
export function maskLast4(token: string): string {
  if (token.length > 4) return token.slice(-4);
  return "*".repeat(token.length);
}

/** Remove any accidental echo of the token from an error message. */
export function redactToken(message: string, token: string): string {
  if (!token) return message;
  return message.split(token).join("***");
}

function responseMessage(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed?.message === "string" && parsed.message.trim()) return parsed.message;
  } catch {
    // Non-JSON response: fall through to the truncated body below.
  }
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, 200) : `GitHub API request failed with HTTP ${status}`;
}

interface GithubResponse {
  data: unknown;
  headers: Headers;
}

export async function githubFetch(token: string, path: string, init: RequestInit = {}): Promise<GithubResponse> {
  const headers: Record<string, string> = {
    ...REQUEST_HEADERS,
    ...((init.headers as Record<string, string> | undefined) ?? {}),
    Authorization: `Bearer ${token}`,
  };
  const res = await fetch(GITHUB_API + path, { ...init, headers });
  const text = await res.text();
  let data: unknown = null;
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (res.status === 401 || res.status === 403) {
    throw new GithubAuthError(responseMessage(res.status, text));
  }
  if (!res.ok) {
    throw new GithubRequestError(responseMessage(res.status, text));
  }
  return { data, headers: res.headers };
}

export function parseScopes(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

/** GET /user — returns login and the token's OAuth scopes from the response header. */
export async function checkGithubToken(token: string): Promise<GithubTokenInfo> {
  const user = await githubFetch(token, "/user");
  const login = (user.data as { login?: unknown } | null)?.login;
  if (!login || typeof login !== "string") {
    throw new GithubRequestError("GitHub /user response did not include a login");
  }
  return { login, scopes: parseScopes(user.headers.get("x-oauth-scopes")) };
}

/** Validate a candidate token with /user + /user/repos + /user/orgs. */
export async function validateGithubToken(
  token: string,
): Promise<{ login: string; scopes: string[]; orgs: string[] }> {
  const info = await checkGithubToken(token);
  await githubFetch(token, "/user/repos?per_page=1");
  const orgsResponse = await githubFetch(token, "/user/orgs");
  const orgs: string[] = [];
  if (Array.isArray(orgsResponse.data)) {
    for (const item of orgsResponse.data) {
      const login = (item as { login?: unknown } | null)?.login;
      if (typeof login === "string" && login.trim()) orgs.push(login);
    }
  }
  return { login: info.login, scopes: info.scopes, orgs };
}

/**
 * Load visible repositories (/user/repos, up to 3 pages of 100), dedupe by
 * full_name and sort by full_name.
 */
export async function fetchGithubRepos(token: string): Promise<GithubRepoInfo[]> {
  const byName = new Map<string, GithubRepoInfo>();
  const basePath =
    "/user/repos?per_page=100&sort=full_name&affiliation=owner,collaborator,organization_member";
  for (let page = 1; page <= 3; page++) {
    const path = page === 1 ? basePath : `${basePath}&page=${page}`;
    const response = await githubFetch(token, path);
    if (!Array.isArray(response.data)) {
      throw new GithubRequestError("GitHub /user/repos response is not an array");
    }
    for (const entry of response.data) {
      if (!entry || typeof entry !== "object") continue;
      const repo = entry as Record<string, unknown>;
      if (typeof repo.full_name !== "string" || !repo.full_name.trim()) continue;
      if (byName.has(repo.full_name)) continue;
      byName.set(repo.full_name, {
        full_name: repo.full_name,
        private: repo.private === true,
        archived: repo.archived === true,
        description: typeof repo.description === "string" ? repo.description : null,
      });
    }
    if (response.data.length < 100) break;
  }
  return Array.from(byName.values()).sort((a, b) =>
    a.full_name < b.full_name ? -1 : a.full_name > b.full_name ? 1 : 0,
  );
}

/** Load label names for one repository (/repos/{repo}/labels?per_page=100), deduped and sorted. */
export async function fetchGithubLabels(token: string, repo: string): Promise<string[]> {
  const response = await githubFetch(token, `/repos/${repo}/labels?per_page=100`);
  if (!Array.isArray(response.data)) {
    throw new GithubRequestError("GitHub /repos/{repo}/labels response is not an array");
  }
  const names = new Set<string>();
  for (const entry of response.data) {
    if (!entry || typeof entry !== "object") continue;
    const name = (entry as { name?: unknown }).name;
    if (typeof name === "string" && name.trim().length > 0) names.add(name);
  }
  return Array.from(names).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
