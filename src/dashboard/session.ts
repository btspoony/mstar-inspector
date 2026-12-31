
const enc = new TextEncoder();
const dec = new TextDecoder();

export const SESSION_COOKIE = "__Host-mstar-session";
export const OAUTH_STATE_COOKIE = "__Host-mstar-oauth-state";
export const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 7;
export const OAUTH_STATE_MAX_AGE_SEC = 600;
/**
 * One-shot carrier of "this sign-in created the instance's first account"
 * from the OAuth callback (the last moment the `users` table is empty) to the
 * shell it redirects to. Signed with the session secret AND purpose-bound by
 * `kind`, so neither a later request nor a value minted for any other carrier
 * can claim the guidance; short-lived because the shell expires it on read.
 */
export const FIRST_INSTANCE_COOKIE = "__Host-mstar-first-instance";
export const FIRST_INSTANCE_MAX_AGE_SEC = 120;
const FIRST_INSTANCE_KIND = "first-instance";

/**
 * Signed, login-bound preference naming the workspace this user most recently
 * visited or selected. Landing redirects (`/dashboard`, `/dashboard/apps`,
 * OAuth completion) honor it only when the signature verifies for the current
 * login and the workspace is still a live membership; explicit workspace URLs
 * are never overridden by it.
 */
export const LAST_WORKSPACE_COOKIE = "__Host-mstar-last-workspace";
export const LAST_WORKSPACE_MAX_AGE_SEC = 60 * 60 * 24 * 30;
const LAST_WORKSPACE_KIND = "last-workspace";

/**
 * The session cookie's payload. `kind` is the namespace marker: the same secret
 * signs every other cookie (OAuth state, first-instance marker, the setup
 * intent), so a verifier that accepts any well-shaped payload would let one
 * token stand in for another. `readSessionValue` accepts `"session"` or the
 * strict legacy key set `{login, name?, iat, exp}` (span-bounded).
 */
export type SessionPayload = {
  /** Absent only on a legacy cookie minted before the marker existed. */
  kind?: "session";
  login: string;
  name?: string;
  iat: number;
  exp: number;
};

const SESSION_KIND = "session";


export function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64urlDecode(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  const b64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Byte-wise XOR accumulation — never short-circuits (timing-safe). */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function importHmacKey(secret: string): Promise<CryptoKey> {
  let pending = hmacKeyCache.get(secret);
  if (pending !== undefined) return pending;
  pending = crypto.subtle
    .importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    .catch((err) => {
      hmacKeyCache.delete(secret);
      throw err;
    });
  hmacKeyCache.set(secret, pending);
  return pending;
}

async function hmacSign(secret: string, data: string): Promise<Uint8Array> {
  const key = await importHmacKey(secret);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

/** `base64url(payload).base64url(HMAC-SHA256(payload, secret))` */
export async function signValue(payload: string, secret: string): Promise<string> {
  const body = base64urlEncode(enc.encode(payload));
  const sig = await hmacSign(secret, body);
  return `${body}.${base64urlEncode(sig)}`;
}

/** Returns the payload when the signature verifies, null otherwise. */
export async function verifyValue(value: string, secret: string): Promise<string | null> {
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const body = value.slice(0, dot);
  const sig = base64urlDecode(value.slice(dot + 1));
  if (!sig) return null;
  const expected = await hmacSign(secret, body);
  if (!timingSafeEqual(sig, expected)) return null;
  const payloadBytes = base64urlDecode(body);
  if (!payloadBytes) return null;
  return dec.decode(payloadBytes);
}


export async function createSessionValue(
  login: string,
  name: string | null | undefined,
  secret: string,
  nowMs = Date.now(),
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  const payload: SessionPayload = {
    kind: SESSION_KIND,
    login,
    ...(name ? { name } : {}),
    iat: nowSec,
    exp: nowSec + SESSION_MAX_AGE_SEC,
  };
  return signValue(JSON.stringify(payload), secret);
}

/**
 * The keys a pre-`kind` session could carry. A legacy token must use ONLY these:
 * every other same-secret payload (setup intent, bind state, manifest state,
 * first-instance marker) has different keys or its own `kind`, so this shape
 * check cannot widen into accepting one of them.
 */
const LEGACY_SESSION_KEYS: Record<string, true> = {
  login: true,
  name: true,
  iat: true,
  exp: true,
};

/**
 * Valid signature + shape + not expired → payload; anything else → null.
 *
 * Two accepted shapes, both strict:
 * - `kind: "session"` (what this release mints);
 * - a LEGACY session, signed before `kind` existed: no `kind` key at all, keys a
 *   subset of `{login, name, iat, exp}`, and a span no longer than the cookie's
 *   own lifetime. It exists so a cookie already in a browser keeps working for
 *   its remaining seven days instead of forcing a re-login. Any other `kind`,
 *   or a legacy-shaped token carrying an extra key, is refused.
 */
export async function readSessionValue(
  value: string | undefined,
  secret: string,
  nowMs = Date.now(),
): Promise<SessionPayload | null> {
  if (!value) return null;
  const raw = await verifyValue(value, secret);
  if (!raw) return null;
  let payload: Partial<SessionPayload> & Record<string, unknown>;
  try {
    payload = JSON.parse(raw) as Partial<SessionPayload> & Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  if (typeof payload.login !== "string" || payload.login.length === 0) return null;
  if (typeof payload.exp !== "number") return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (payload.exp <= nowSec) return null;

  if (payload.kind === SESSION_KIND) return payload as SessionPayload;
  if ("kind" in payload) return null;

  // Legacy shape: the previous issuer wrote exactly these keys and nothing else.
  const keys = Object.keys(payload);
  if (!keys.every((key) => LEGACY_SESSION_KEYS[key] === true)) return null;
  if (typeof payload.iat !== "number") return null;
  if (payload.exp - payload.iat > SESSION_MAX_AGE_SEC) return null;
  return payload as SessionPayload;
}


/**
 * Mint the marker for the login that just created this instance's first
 * account. Bound to that login: the shell only honours it for the same
 * session, so a copied cookie cannot tell another account the instance story.
 */
export async function createFirstInstanceValue(
  login: string,
  secret: string,
  nowMs = Date.now(),
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  return signValue(
    JSON.stringify({ kind: FIRST_INSTANCE_KIND, login, iat: nowSec, exp: nowSec + FIRST_INSTANCE_MAX_AGE_SEC }),
    secret,
  );
}

/** Whether the marker is valid for THIS login (bad signature / expired / another login → false). */
export async function readFirstInstanceValue(
  value: string | undefined,
  login: string,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!value) return false;
  const raw = await verifyValue(value, secret);
  if (!raw) return false;
  let payload: { kind?: unknown; login?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(raw) as { kind?: unknown; login?: unknown; exp?: unknown };
  } catch {
    return false;
  }
  if (payload.kind !== FIRST_INSTANCE_KIND) return false;
  if (payload.login !== login) return false;
  if (typeof payload.exp !== "number") return false;
  return payload.exp > Math.floor(nowMs / 1000);
}

/**
 * Mint a signed, login-bound last-workspace preference value carrying
 * `{ kind: "last-workspace", login, workspaceId, iat, exp }`.
 */
export async function createLastWorkspaceValue(
  login: string,
  workspaceId: string,
  secret: string,
  nowMs = Date.now(),
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  return signValue(
    JSON.stringify({
      kind: LAST_WORKSPACE_KIND,
      login,
      workspaceId,
      iat: nowSec,
      exp: nowSec + LAST_WORKSPACE_MAX_AGE_SEC,
    }),
    secret,
  );
}

/**
 * Verify a last-workspace cookie value for THIS login. Returns `workspaceId`
 * only when the HMAC signature verifies, `kind === "last-workspace"`,
 * `payload.login === login`, `workspaceId` is a non-empty string, and the
 * token has not expired; otherwise null.
 */
export async function readLastWorkspaceValue(
  value: string | undefined,
  login: string,
  secret: string,
  nowMs = Date.now(),
): Promise<string | null> {
  if (!value) return null;
  const raw = await verifyValue(value, secret);
  if (!raw) return null;
  let payload: { kind?: unknown; login?: unknown; workspaceId?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(raw) as {
      kind?: unknown;
      login?: unknown;
      workspaceId?: unknown;
      exp?: unknown;
    };
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  if (payload.kind !== LAST_WORKSPACE_KIND) return null;
  if (payload.login !== login) return null;
  if (typeof payload.workspaceId !== "string" || payload.workspaceId.length === 0) return null;
  if (typeof payload.exp !== "number") return null;
  return payload.exp > Math.floor(nowMs / 1000) ? payload.workspaceId : null;
}

export function randomToken(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}

const RETURN_PATH_BASE = "https://placeholder.invalid";

/**
 * The return paths the login leg will honour: this origin's setup route and
 * the MCP OAuth authorize route (exact pathname, optional query).
 * The raw string is only a candidate — it is resolved against a placeholder
 * origin and accepted only when EVERY part of the normalization is a no-op:
 * the same origin, the same pathname, still an allowlisted path, no `//`, no
 * backslash. That refuses an explicit scheme or authority, and any `.`/`..`
 * segment in raw or percent-encoded form (normalization would shorten the
 * path, so the pathname would no longer match). 512 chars keeps the signed
 * cookie under a header budget.
 */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > 512) return null;
  if (value.includes("//") || value.includes("\\")) return null;
  const queryAt = value.indexOf("?");
  const rawPath = queryAt === -1 ? value : value.slice(0, queryAt);
  if (rawPath === "/dashboard/logout" || rawPath.startsWith("/dashboard/logout/")) return null;
  if (
    !rawPath.startsWith("/setup/") &&
    rawPath !== "/mcp/oauth/authorize" &&
    rawPath !== "/dashboard" &&
    !rawPath.startsWith("/dashboard/")
  ) {
    return null;
  }
  for (const segment of rawPath.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("\\") || decoded.includes("/")) {
      return null;
    }
  }
  let url: URL;
  try {
    url = new URL(value, RETURN_PATH_BASE);
  } catch {
    return null;
  }
  if (url.origin !== RETURN_PATH_BASE) return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== rawPath) return null;
  if (
    !url.pathname.startsWith("/setup/") &&
    url.pathname !== "/mcp/oauth/authorize" &&
    url.pathname !== "/dashboard" &&
    !url.pathname.startsWith("/dashboard/")
  ) {
    return null;
  }
  if (url.pathname.includes("//") || url.pathname.includes("\\")) return null;
  return `${url.pathname}${url.search}`;
}

/**
 * OAuth CSRF state: HMAC-signed random token, its own expiry, and the optional
 * post-sign-in return path (filtered here, so the callback never trusts it
 * again). The signed value doubles as both the state cookie value and the
 * `state` authorize param.
 */
export async function createStateValue(
  secret: string,
  returnTo?: string | null,
  nowMs = Date.now(),
): Promise<string> {
  return signValue(
    JSON.stringify({
      nonce: randomToken(),
      returnTo: safeReturnPath(returnTo),
      exp: Math.floor(nowMs / 1000) + OAUTH_STATE_MAX_AGE_SEC,
    }),
    secret,
  );
}

/**
 * Callback check: state param must equal the cookie value AND verify AND be
 * unexpired. Answers the carried return path (`null` when the flow asked for
 * none) or null when the state itself is unacceptable.
 */
export async function verifyStateValue(
  cookieValue: string | undefined,
  stateParam: string | null | undefined,
  secret: string,
  nowMs = Date.now(),
): Promise<{ returnTo: string | null } | null> {
  if (!cookieValue || !stateParam) return null;
  if (!timingSafeEqual(enc.encode(cookieValue), enc.encode(stateParam))) return null;
  const raw = await verifyValue(cookieValue, secret);
  if (raw === null) return null;
  try {
    const payload = JSON.parse(raw) as { returnTo?: unknown; exp?: unknown };
    if (typeof payload.exp !== "number" || payload.exp <= Math.floor(nowMs / 1000)) return null;
    return { returnTo: safeReturnPath(typeof payload.returnTo === "string" ? payload.returnTo : null) };
  } catch {
    return null;
  }
}


export function serializeCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function expireCookie(name: string): string {
  return `${name}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
