
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { GITHUB_CODE_SHAPE } from "./github-code-shape";
import { fetchUserInstallations } from "./github-app-metadata";

export const OAUTH_SCOPE = "read:user";
/** The step-up scope the installation bind asks for: org admin roles are under `read:org`. */
export const BIND_OAUTH_SCOPE = "read:user read:org";

const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "mstar-inspector",
} as const;
const GITHUB_FETCH_TIMEOUT_MS = 10_000;


/**
 * Structured operator log for OAuth verification failures (same convention as
 * webhooks.ts signature-reject logging). NEVER log codes/tokens/secrets —
 * stages, reasons, and upstream statuses are not secrets.
 */
export function logOAuthFailure(
  stage:
    | "state_verify"
    | "callback"
    | "token_exchange"
    | "user_fetch"
    | "sign_in"
    | "installation_bind"
    | "app_user_claim"
    | "app_user_attach"
    | "app_user_connect",
  reason: string,
  extra: Record<string, unknown> = {},
): void {
  console.warn(JSON.stringify({ event: "dashboard_oauth", stage, reason, ...extra }));
}

function errorType(err: unknown): string {
  if (err instanceof Error) return err.name;
  return String(err);
}

export function buildAuthorizeUrl(
  clientId: string,
  redirectUri: string,
  state: string,
  scope: string = OAUTH_SCOPE,
): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scope);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * The App USER authorization URL. No `scope` (a GitHub App's granted
 * permissions govern its user token) and no `login` hint — the signed-in user
 * authorizes the App itself.
 */
export function buildAppAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

/** null on any upstream failure or OAuth error payload (fail-closed). */
export async function exchangeCodeForToken(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string,
): Promise<string | null> {
  if (!GITHUB_CODE_SHAPE.test(code)) {
    logOAuthFailure("token_exchange", "unsafe_code_shape");
    return null;
  }
  let res: Response;
  try {
    res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      headers: {
        ...GITHUB_HEADERS,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
  } catch (err) {
    logOAuthFailure("token_exchange", "fetch_failed", { error_type: errorType(err) });
    return null;
  }
  if (!res.ok) {
    const githubStatus = res.status;
    await res.body?.cancel();
    logOAuthFailure("token_exchange", "http_error", { github_status: githubStatus });
    return null;
  }
  const data = (await res.json().catch(() => null)) as { access_token?: unknown; error?: unknown } | null;
  if (data && typeof data.access_token === "string" && data.access_token.length > 0) {
    return data.access_token;
  }
  // GitHub's own error code (`bad_verification_code`,
  // `incorrect_client_credentials`, `redirect_uri_mismatch`, …) tells a rotated
  // secret from a stale code; it is not a secret, so it may be logged.
  logOAuthFailure(
    "token_exchange",
    "unexpected_payload",
    typeof data?.error === "string" ? { github_error: data.error } : {},
  );
  return null;
}

export type GitHubUser = {
  login: string;
  name: string | null;
  /** RFC3339 `created_at` normalized to UTC ISO-8601, or null when absent/malformed. */
  githubCreatedAt: string | null;
};

/** null on any upstream failure or unexpected payload (fail-closed). */
export async function fetchGitHubUser(accessToken: string): Promise<GitHubUser | null> {
  let res: Response;
  try {
    res = await fetch("https://api.github.com/user", {
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${accessToken}` },
    });
  } catch (err) {
    logOAuthFailure("user_fetch", "fetch_failed", { error_type: errorType(err) });
    return null;
  }
  if (!res.ok) {
    const githubStatus = res.status;
    await res.body?.cancel();
    logOAuthFailure("user_fetch", "http_error", { github_status: githubStatus });
    return null;
  }
  const data = (await res.json().catch(() => null)) as {
    login?: unknown;
    name?: unknown;
    created_at?: unknown;
  } | null;
  if (data && typeof data.login === "string" && data.login.length > 0) {
    return {
      login: data.login,
      name: typeof data.name === "string" ? data.name : null,
      githubCreatedAt:
        typeof data.created_at === "string" ? normalizeRfc3339(data.created_at) ?? null : null,
    };
  }
  logOAuthFailure("user_fetch", "unexpected_payload");
  return null;
}

/**
 * The token's user's relationship to `org` — `GET /user/memberships/orgs/{org}`
 * with the user's own token (needs `read:org`).
 *
 * Tri-state on purpose: `"admin"` and `"member"` are ANSWERS, while `"unknown"`
 * means GitHub could not tell us (non-2xx, a payload without a role/state, a
 * timeout). A caller may compensate for `"unknown"`; it must never treat a
 * proven `"member"` as one.
 */
export type OrgAdminStatus = "admin" | "member" | "unknown";

export async function orgAdminStatus(accessToken: string, org: string): Promise<OrgAdminStatus> {
  try {
    const res = await fetch(`https://api.github.com/user/memberships/orgs/${encodeURIComponent(org)}`, {
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      await res.body?.cancel();
      return "unknown";
    }
    const data = (await res.json().catch(() => null)) as { state?: unknown; role?: unknown } | null;
    if (typeof data?.state !== "string" || typeof data.role !== "string") return "unknown";
    return data.state === "active" && data.role === "admin" ? "admin" : "member";
  } catch {
    return "unknown";
  }
}

/**
 * Whether the signed-in user can see `installationId` — GitHub's own answer,
 * `GET /user/installations`, via {@link fetchUserInstallations}. This is the
 * attachment proof that replaces an organization-membership read; no
 * `/user/memberships` call is ever made here.
 *
 * Three answers, because the caller's next step differs:
 * - `visible: true` — the id is in the user's listing for this App, so the
 *   installation is attached. Its repository count is irrelevant: an
 *   installation with no repositories is a valid, visible installation.
 * - `visible: false` — the listing ANSWERED and the id is not in it (another
 *   account's installation, another App's, or a stale id). Refuse.
 * - `ok: false` — the listing could not answer (`unusable`: malformed page,
 *   HTTP failure, foreign next link; `too_many`: budget/pages exhausted). No
 *   proof exists, so a caller must fail closed rather than attach.
 */
export type InstallationVisibility =
  | { ok: true; visible: boolean }
  | { ok: false; reason: "unusable" | "too_many" };

export async function installationVisibility(
  userToken: string,
  githubAppId: number,
  installationId: number,
): Promise<InstallationVisibility> {
  const listed = await fetchUserInstallations(userToken, githubAppId);
  if (!listed.ok) return { ok: false, reason: listed.reason };
  return { ok: true, visible: listed.installationIds.includes(installationId) };
}
