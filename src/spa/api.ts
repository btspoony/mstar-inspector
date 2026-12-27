import { SPA_POST_FORM_HEADER, SPA_POST_FORM_VALUE } from "./post-form-headers";
import { clearQueryCache, invalidateApiPrefix } from "./query-cache";

/**
 * Mutation-to-read invalidation map. A successful write drops exactly the
 * snapshots whose facts it moved; unrelated reads stay warm.
 */
const MUTATION_INVALIDATIONS: ReadonlyArray<{ match: RegExp; prefixes: readonly string[] }> = [
  {
    match: /\/api\/targets(?:\/|$|\?)/,
    prefixes: ["/api/targets", "/api/insights", "/api/pull-requests", "/api/apps"],
  },
  {
    match: /\/api\/(?:apps|default-app)(?:\/|$|\?)/,
    prefixes: ["/api/apps", "/api/review-bots", "/api/targets", "/api/pull-requests"],
  },
  {
    match: /\/api\/review-bots(?:\/|$|\?)/,
    prefixes: ["/api/review-bots", "/api/apps"],
  },
  {
    match: /\/api\/members(?:\/|$|\?)|\/members\/(?:role|remove)(?:\/|$|\?)/,
    prefixes: ["/api/members"],
  },
  {
    match: /\/api\/settings\//,
    prefixes: ["/api/settings/"],
  },
  {
    // A command's answer is the gateway link, not the new subscription state:
    // the state moves on the provider's canonical event, so the next billing
    // read must go back to the server instead of replaying a warm snapshot.
    match: /\/api\/billing\/subscription(?:\/|$|\?)/,
    prefixes: ["/api/billing"],
  },
];

const CLEARS_CACHE = /\/api\/workspace\/delete(?:\/|$|\?)/;

function invalidateAfterMutation(url: string, status: number): void {
  if (status < 200 || status >= 300) return;
  if (CLEARS_CACHE.test(url)) {
    clearQueryCache();
    return;
  }
  for (const rule of MUTATION_INVALIDATIONS) {
    if (!rule.match.test(url)) continue;
    for (const prefix of rule.prefixes) invalidateApiPrefix(prefix);
  }
}

/** The closed family a failed SPA read belongs to; `http` catches any other status. */
type ApiErrorCause =
  | "unauthorized"
  | "forbidden"
  | "server"
  | "network"
  | "contract"
  | "http";

/**
 * Same-origin JSON fetch for SPA pages.
 *
 * Manual redirects expose session expiry as an opaque redirect in browsers.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly cause: ApiErrorCause;

  constructor(status: number, body: string, cause: ApiErrorCause = "http", message = `HTTP ${status}`) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.cause = cause;
  }
}

function classifyStatus(status: number, type: ResponseType): ApiErrorCause {
  if (type === "opaqueredirect" || status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status >= 500) return "server";
  return "http";
}

function handleRedirect(res: Response): void {
  if (res.type === "opaqueredirect") {
    window.location.replace("/dashboard/login");
    throw new ApiError(res.status, "", classifyStatus(res.status, res.type));
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("Location");
    if (location) window.location.replace(location);
    throw new ApiError(res.status, "", classifyStatus(res.status, res.type));
  }
}

export async function fetchJson(url: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      redirect: "manual",
    });
  } catch (err) {
    throw new ApiError(0, "", "network", err instanceof Error ? err.message : String(err));
  }
  handleRedirect(res);
  if (!res.ok) throw new ApiError(res.status, await res.text(), classifyStatus(res.status, res.type));
  try {
    return await res.json();
  } catch {
    throw new ApiError(res.status, "", "contract");
  }
}

/** POST an existing pinned HTML form path; 4xx stays in-SPA so we can refetch. Body text is returned so JSON verify-key 400s can surface their `reason`. */
export async function postForm(
  url: string,
  body: Record<string, string> | URLSearchParams,
): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      [SPA_POST_FORM_HEADER]: SPA_POST_FORM_VALUE,
    },
    body: new URLSearchParams(body),
  });
  handleRedirect(res);
  const text = await res.text();
  invalidateAfterMutation(url, res.status);
  return { status: res.status, body: text };
}

/**
 * POST the App metadata refresh. A 2xx drops the App list, whose cards carry
 * the metadata this read just replaced; the auto-refresh and the manual button
 * share this one sender so neither keeps a pre-refresh snapshot warm.
 */
export async function refreshAppMetadata(
  base: string,
  githubAppId: number,
): Promise<{ ok: boolean; body: string }> {
  try {
    const res = await fetch(`${base}/api/apps/${githubAppId}/refresh-metadata`, {
      method: "POST",
      headers: { Accept: "application/json" },
    });
    const body = await res.text();
    if (res.ok) invalidateApiPrefix(`${base}/api/apps`);
    return { ok: res.ok, body };
  } catch {
    return { ok: false, body: "" };
  }
}

/** PUT a JSON body on a settings path; the 4xx body comes back for its keyed `code`/`key`. */
export async function putJson(url: string, body: unknown): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: "PUT",
    credentials: "same-origin",
    redirect: "manual",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  handleRedirect(res);
  const text = await res.text();
  invalidateAfterMutation(url, res.status);
  return { status: res.status, body: text };
}

/** PATCH a JSON body (the bot-scope transition); the 4xx body comes back for its `error` cause. */
export async function patchJson(url: string, body: unknown): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: "PATCH",
    credentials: "same-origin",
    redirect: "manual",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  handleRedirect(res);
  const text = await res.text();
  invalidateAfterMutation(url, res.status);
  return { status: res.status, body: text };
}

/**
 * Choose the workspace default App; the answer carries the re-resolved block,
 * so the caller renders the server's value (fallback included) with no second
 * read. `base` is the dashboard base path (`/dashboard/<ref>`).
 */
export function saveDefaultApp(
  base: string,
  botId: string,
): Promise<{ status: number; body: string }> {
  return patchJson(`${base}/api/default-app`, { bot_id: botId });
}

/**
 * POST a JSON body; the 4xx body comes back for the caller to parse (the
 * add-repository refusal names the repositories that already existed). A 3xx
 * is the session-expiry redirect and is followed exactly as the other verbs do.
 */
export async function postJson(url: string, body: unknown): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  handleRedirect(res);
  const text = await res.text();
  invalidateAfterMutation(url, res.status);
  return { status: res.status, body: text };
}

export async function deleteJson(url: string): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: "DELETE",
    credentials: "same-origin",
    redirect: "manual",
    headers: { Accept: "application/json" },
  });
  handleRedirect(res);
  const text = await res.text();
  invalidateAfterMutation(url, res.status);
  return { status: res.status, body: text };
}
