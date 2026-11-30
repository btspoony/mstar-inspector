/**
 * GitHub App Manifest flow (start → GitHub form POST →
 * callback → code conversion → encrypted hold cookie; the commit writes
 * the encrypted `review_bots` D1 row — the dashboard's
 * Cloudflare API dependency is retired, spec § Multi-App 契约).
 *
 * Architect locks (spec dashboard-b1-manifest.md § L6/L7/L8/L9 + L1):
 * - CSRF state cookie `__Host-mstar-manifest-state`: reuses the B0 HMAC
 *   signValue/verifyValue discipline (createStateValue), single-use,
 *   Max-Age 600; DISTINCT from B0's `__Host-mstar-oauth-state`. `state`
 *   rides the GitHub form-action query (GitHub echoes it into the
 *   redirect_url next to `code`). B5: the value CARRIES the row id minted at
 *   start — it survives start → callback only through this signed carrier
 *   (the manifest form is client-editable, so it is not a trusted carrier).
 * - Conversion: POST https://api.github.com/app-manifests/{code}/conversions
 *   with Accept: application/vnd.github+json + X-GitHub-Api-Version
 *   2022-11-28 and NO Authorization header (the code is the credential; a
 *   bearer returns 406).
 * - PEM/webhook_secret hold: AES-256-GCM encrypted cookie
 *   `__Host-mstar-manifest-hold`, key = HKDF-SHA256(DASHBOARD_SESSION_SECRET,
 *   info "mstar-manifest-hold"), Max-Age 600; bound to the callback session
 *   login, kept across retryable commit outcomes (500/502), burned on
 *   success, login mismatch, bad hold, or logout.
 *   Payload NEVER enters HTML, logs, or D1. B5: the payload also carries the
 *   row id (so the commit can write the D1 row after the state cookie is
 *   burned) and GitHub's own App slug (the bot mention target).
 * - Storage口径 (lock L1): the conversion PEM is stored VERBATIM
 *   (encrypted) — normalization to PKCS#8 stays at createReviewCommenter
 *   construction on the consumer side.
 */
import {
  base64urlDecode,
  base64urlEncode,
  serializeCookie,
  signValue,
  timingSafeEqual,
  verifyValue,
} from "./session";
import { GITHUB_CODE_SHAPE } from "./github-code-shape";

export const MANIFEST_STATE_COOKIE = "__Host-mstar-manifest-state";
export const MANIFEST_HOLD_COOKIE = "__Host-mstar-manifest-hold";
export const MANIFEST_STATE_MAX_AGE_SEC = 600;
export const MANIFEST_HOLD_MAX_AGE_SEC = 600;
export const GITHUB_MANIFEST_CREATE_URL = "https://github.com/settings/apps/new";

/** The App's user-authorization redirect — GitHub refuses authorize without it. */
export const APP_USER_AUTHORIZATION_CALLBACK_PATH = "/dashboard/oauth/app-callback";

/**
 * Per-cookie budget browsers enforce (RFC 6265 §6.1). The limit applies to the
 * whole `Set-Cookie` value — name, value and attributes — so the budget is
 * checked on that string, not on the encrypted payload alone.
 */
export const MAX_COOKIE_BYTES = 4096;

const enc = new TextEncoder();
const dec = new TextDecoder();

const GITHUB_FETCH_TIMEOUT_MS = 10_000;

const GITHUB_MANIFEST_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "mstar-inspector",
} as const;

/**
 * Structured operator log for manifest-flow failures (same convention as
 * oauth.ts logOAuthFailure). NEVER log codes, PEM, webhook_secret, or cookie
 * values — stages, reasons, and upstream statuses are not secrets.
 */
export function logManifestFailure(
  stage: "state_verify" | "start" | "callback" | "conversion" | "confirm" | "commit",
  reason: string,
  extra: Record<string, unknown> = {},
): void {
  console.warn(JSON.stringify({ event: "dashboard_manifest", stage, reason, ...extra }));
}

function errorType(err: unknown): string {
  if (err instanceof Error) return err.name;
  return String(err);
}


export type ManifestPayload = {
  name: string;
  url: string;
  hook_attributes: { url: string };
  redirect_url: string;
  callback_urls: string[];
  setup_url: string;
  public: false;
  default_events: ["pull_request", "issue_comment", "check_run"];
  default_permissions: {
    contents: "write";
    metadata: "read";
    pull_requests: "write";
    issues: "write";
    checks: "write";
  };
};
/** Manifest App name prefix; GitHub rejects App names over 34 characters. */
export const APP_NAME_PREFIX = "mstar-inspector-";
export const GITHUB_APP_NAME_MAX_LENGTH = 34;

/**
 * Manifest App name: prefix + login, truncated to GitHub's 34-char cap.
 * Without the cap a long login makes GitHub reject the manifest POST and no
 * callback ever fires (the App is never created).
 */
export function buildAppName(login: string): string {
  return `${APP_NAME_PREFIX}${login}`.slice(0, GITHUB_APP_NAME_MAX_LENGTH);
}

/**
 * Manifest JSON for the locked review permission set (spec §7.6:
 * `contents: "write"` is authorized for Worker-side thread resolution —
 * Worker-only; the `checks: "write"` grant covers the advisory Check run;
 * mirrors the `.env.example` permission comment; no extra permissions, no
 * OAuth App fields, no old-App migration branch).
 * `redirect_url` stays the bare callback — CSRF `state` rides the
 * form-action query instead (GitHub echoes it back next to `code`). B5: the
 * webhook is the App's OWN route `{origin}/webhook/{workspaceId}/{appId}` —
 * both ids exist before GitHub creates the App, so the hook URL needs no
 * GitHub fact and survives a rename. `setup_url` names the APP ONLY: one
 * GitHub App has one setup URL, and every consumer installing a shared App is
 * redirected to the same one, so it cannot embed the creator's workspace. The
 * route resolves the claiming workspace from the signed-in manager.
 *
 * `callback_urls` is the App's user-authorization redirect, distinct from
 * `redirect_url` (the manifest-callback that receives `code`). Without it
 * GitHub refuses the App's authorize step with a `redirect_uri` error, so a
 * manifest-created App carries it from creation; the route behind it is the
 * repo-claim flow's.
 */
export function buildManifest(
  origin: string,
  login: string,
  workspaceId: string,
  appId: string,
): ManifestPayload {
  return {
    name: buildAppName(login),
    url: origin,
    hook_attributes: { url: `${origin}/webhook/${workspaceId}/${appId}` },
    redirect_url: `${origin}/dashboard/manifest/callback`,
    callback_urls: [`${origin}${APP_USER_AUTHORIZATION_CALLBACK_PATH}`],
    setup_url: `${origin}/setup/${appId}`,
    public: false,
    default_events: ["pull_request", "issue_comment", "check_run"],
    default_permissions: {
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
      checks: "write",
    },
  };
}

/** GitHub form-action URL carrying the CSRF state (official manifest flow). */
export function buildManifestCreateUrl(state: string): string {
  const url = new URL(GITHUB_MANIFEST_CREATE_URL);
  url.searchParams.set("state", state);
  return url.toString();
}


export type ManifestStatePayload = {
  appId: string;
  workspaceId: string;
};

/**
 * Signed manifest state carrying the App id minted at start plus the target
 * workspace. Same discipline as B0's createStateValue: HMAC-signed with
 * DASHBOARD_SESSION_SECRET, used as BOTH the state cookie value and the
 * form-action query param, single-use (expired at the callback).
 */
export async function createManifestStateValue(
  secret: string,
  appId: string,
  workspaceId: string,
): Promise<string> {
  return signValue(JSON.stringify({ appId, workspaceId }), secret);
}

/**
 * Callback check (verifyStateValue discipline): cookie === param byte-compare
 * (timing-safe), HMAC verify, then payload shape. Anything off → null.
 */
export async function readManifestStateValue(
  cookieValue: string | undefined,
  stateParam: string | null | undefined,
  secret: string,
): Promise<ManifestStatePayload | null> {
  if (!cookieValue || !stateParam) return null;
  if (!timingSafeEqual(enc.encode(cookieValue), enc.encode(stateParam))) return null;
  const raw = await verifyValue(cookieValue, secret);
  if (raw === null) return null;
  let payload: ManifestStatePayload;
  try {
    payload = JSON.parse(raw) as ManifestStatePayload;
  } catch {
    return null;
  }
  if (typeof payload.appId !== "string" || !/^[a-zA-Z0-9-]+$/.test(payload.appId)) {
    return null;
  }
  if (typeof payload.workspaceId !== "string" || payload.workspaceId.length === 0) return null;
  return payload;
}


export type ManifestConversion = {
  id: number;
  name: string;
  slug: string | null;
  pem: string;
  webhook_secret: string;
  /** The App's public OAuth identifier — stored plainly, never a secret. */
  client_id: string;
  /** OAuth client secret — sealed by the commit, never logged or returned. */
  client_secret: string;
};

/** null on any upstream failure or unexpected payload (fail-closed). */
export async function exchangeManifestCode(code: string): Promise<ManifestConversion | null> {
  if (!GITHUB_CODE_SHAPE.test(code)) {
    logManifestFailure("conversion", "unsafe_code_shape");
    return null;
  }
  const conversionUrl = [
    "https://api.github.com/app-manifests/",
    encodeURIComponent(code),
    "/conversions",
  ].join("");
  let res: Response;
  try {
    res = await fetch(conversionUrl, {
      method: "POST",
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      headers: { ...GITHUB_MANIFEST_HEADERS },
    });
  } catch (err) {
    logManifestFailure("conversion", "fetch_failed", { error_type: errorType(err) });
    return null;
  }
  if (!res.ok) {
    const githubStatus = res.status;
    await res.body?.cancel();
    logManifestFailure("conversion", "http_error", { github_status: githubStatus });
    return null;
  }
  const data = (await res.json().catch(() => null)) as {
    id?: unknown;
    name?: unknown;
    slug?: unknown;
    pem?: unknown;
    webhook_secret?: unknown;
    client_id?: unknown;
    client_secret?: unknown;
  } | null;
  if (
    data &&
    typeof data.id === "number" &&
    typeof data.name === "string" &&
    data.name.length > 0 &&
    typeof data.pem === "string" &&
    data.pem.length > 0 &&
    typeof data.webhook_secret === "string" &&
    data.webhook_secret.length > 0 &&
    typeof data.client_id === "string" &&
    data.client_id.length > 0 &&
    typeof data.client_secret === "string" &&
    data.client_secret.length > 0
  ) {
    return {
      id: data.id,
      name: data.name,
      slug: typeof data.slug === "string" && data.slug.length > 0 ? data.slug : null,
      pem: data.pem,
      webhook_secret: data.webhook_secret,
      client_id: data.client_id,
      client_secret: data.client_secret,
    };
  }
  logManifestFailure("conversion", "unexpected_payload");
  return null;
}


export type ManifestHoldPayload = {
  id: number;
  name: string;
  login: string;
  slug: string | null;
  appId: string;
  workspaceId: string;
  pem: string;
  webhook_secret: string;
  client_id: string;
  client_secret: string;
  exp: number;
};

async function holdKey(secret: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: enc.encode("mstar-manifest-hold"),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Build the plaintext hold payload (the callback auto-commit
 * consumes the payload directly while ALSO minting the cookie string, so
 * the payload construction is shared instead of built twice).
 */
export function buildHoldPayload(
  conversion: ManifestConversion,
  login: string,
  appId: string,
  workspaceId: string,
  nowMs = Date.now(),
): ManifestHoldPayload {
  return {
    id: conversion.id,
    name: conversion.name,
    login,
    slug: conversion.slug,
    appId,
    workspaceId,
    pem: conversion.pem,
    webhook_secret: conversion.webhook_secret,
    client_id: conversion.client_id,
    client_secret: conversion.client_secret,
    exp: Math.floor(nowMs / 1000) + MANIFEST_HOLD_MAX_AGE_SEC,
  };
}

/**
 * `base64url(12B IV ‖ AES-256-GCM ciphertext‖16B tag)`. RSA-2048 PEM ≈ 1.7KB
 * → serialized value ≈ 2.4KB, under the 4096B single-cookie budget.
 */
export async function encryptHoldValue(payload: ManifestHoldPayload, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await holdKey(secret);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(payload))),
  );
  const value = new Uint8Array(iv.length + ciphertext.length);
  value.set(iv, 0);
  value.set(ciphertext, iv.length);
  return base64urlEncode(value);
}

/** Cookie string for a fresh conversion (signature kept for tests/callers). */
export async function createHoldValue(
  conversion: ManifestConversion,
  login: string,
  secret: string,
  appId: string,
  workspaceId: string,
  nowMs = Date.now(),
): Promise<string> {
  return encryptHoldValue(buildHoldPayload(conversion, login, appId, workspaceId, nowMs), secret);
}

/**
 * The hold cookie exactly as the callback sends it, with the browser budget
 * checked on the COMPLETE `Set-Cookie` value: name, encrypted payload and
 * attributes. `too_large` is a refusal, not a truncation — a silently shortened
 * cookie would fail to decrypt at the commit and strand the flow.
 */
export type ManifestHoldCookie =
  | { kind: "ok"; cookie: string; bytes: number }
  | { kind: "too_large"; bytes: number };

export async function buildHoldCookie(
  payload: ManifestHoldPayload,
  secret: string,
): Promise<ManifestHoldCookie> {
  const value = await encryptHoldValue(payload, secret);
  const cookie = serializeCookie(MANIFEST_HOLD_COOKIE, value, MANIFEST_HOLD_MAX_AGE_SEC);
  const bytes = enc.encode(cookie).length;
  if (bytes > MAX_COOKIE_BYTES) return { kind: "too_large", bytes };
  return { kind: "ok", cookie, bytes };
}

/** Decrypts + shape/expiry check; anything off → null (treat as flow expired). */
export async function readHoldValue(
  value: string | undefined,
  secret: string,
  nowMs = Date.now(),
): Promise<ManifestHoldPayload | null> {
  if (!value) return null;
  const bytes = base64urlDecode(value);
  if (!bytes || bytes.length <= 12 + 16) return null;
  const iv = bytes.slice(0, 12);
  const ciphertext = bytes.slice(12);
  const key = await holdKey(secret);
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
  } catch {
    return null;
  }
  let payload: ManifestHoldPayload;
  try {
    payload = JSON.parse(dec.decode(plaintext)) as ManifestHoldPayload;
  } catch {
    return null;
  }
  if (typeof payload.id !== "number") return null;
  if (typeof payload.name !== "string" || payload.name.length === 0) return null;
  if (typeof payload.login !== "string" || payload.login.length === 0) return null;
  if (payload.slug !== null && (typeof payload.slug !== "string" || payload.slug.length === 0)) {
    return null;
  }
  if (typeof payload.appId !== "string" || payload.appId.length === 0) return null;
  if (typeof payload.workspaceId !== "string" || payload.workspaceId.length === 0) return null;
  if (typeof payload.pem !== "string" || payload.pem.length === 0) return null;
  if (typeof payload.webhook_secret !== "string" || payload.webhook_secret.length === 0) return null;
  if (typeof payload.client_id !== "string" || payload.client_id.length === 0) return null;
  if (typeof payload.client_secret !== "string" || payload.client_secret.length === 0) return null;
  if (typeof payload.exp !== "number") return null;
  if (payload.exp <= Math.floor(nowMs / 1000)) return null;
  return payload;
}
