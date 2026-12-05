import type { Context } from "hono";
import { getCookie } from "hono/cookie";

/** Cookie and fallback header carrying the caller's D1 Sessions bookmark for read-your-writes. */
export const D1_BOOKMARK_COOKIE = "X-D1-Bookmark";

const D1_BOOKMARK_MAX_AGE_SEC = 60;
const UNSAFE_BOOKMARK_CHARS = /[\r\n\0;]/;

export type D1SessionConstraint = "first-primary" | "first-unconstrained";

export type D1SessionHandle = {
  getBookmark?: () => string | null;
};

export type D1SessionResult<T> = T extends { withSession(constraintOrBookmark?: string): infer S }
  ? S
  : T & D1SessionHandle;

function normalizeBookmark(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || UNSAFE_BOOKMARK_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Open a replica-eligible D1 session anchored at `bookmark` when present,
 * falling back to `"first-unconstrained"`. Returns `db` unchanged when the
 * handle (such as a minimal test double) omits `withSession`.
 */
export function sessionForRead<T extends object>(
  db: T,
  bookmark?: string | null,
): D1SessionResult<T> {
  const candidate = db as T & { withSession?: (constraintOrBookmark?: string) => unknown };
  if (typeof candidate.withSession === "function") {
    const target = normalizeBookmark(bookmark) ?? "first-unconstrained";
    return candidate.withSession(target) as D1SessionResult<T>;
  }
  return db as D1SessionResult<T>;
}

/**
 * Open a primary-anchored D1 session (`"first-primary"`) for mutations and
 * read-after-write consistency, returning `db` unchanged when `withSession` is absent.
 *
 * Limits: `"first-primary"` pins only the session's FIRST statement to the
 * primary. Later statements are sequentially consistent with it but a replica
 * may serve them, so a mutating handler runs its authorization/ownership reads
 * ahead of every other statement on this session (or on the bare binding).
 */
export function sessionForPrimary<T extends object>(db: T): D1SessionResult<T> {
  const candidate = db as T & { withSession?: (constraintOrBookmark?: string) => unknown };
  if (typeof candidate.withSession === "function") {
    return candidate.withSession("first-primary") as D1SessionResult<T>;
  }
  return db as D1SessionResult<T>;
}

/** Read the latest D1 session bookmark, or `null` when unavailable. */
export function sessionBookmark(
  session: D1SessionHandle | object | null | undefined,
): string | null {
  if (session === null || session === undefined) return null;
  const candidate = session as D1SessionHandle;
  return typeof candidate.getBookmark === "function" ? (candidate.getBookmark() ?? null) : null;
}

/** Read `X-D1-Bookmark` from the request cookie, falling back to the request header. */
export function readD1Bookmark(c: Context): string | undefined {
  const fromCookie = normalizeBookmark(getCookie(c, D1_BOOKMARK_COOKIE));
  if (fromCookie !== undefined) return fromCookie;
  return normalizeBookmark(c.req.header(D1_BOOKMARK_COOKIE));
}

function isHttpsRequest(c: Context): boolean {
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return c.req.url.startsWith("https://");
  }
}

/**
 * Append `Set-Cookie: X-D1-Bookmark=<bookmark>; HttpOnly; SameSite=Lax; Path=/; Max-Age=60`
 * (plus `; Secure` on HTTPS requests) when `session` holds a non-empty bookmark.
 */
export function appendD1BookmarkCookie(
  c: Context,
  session: D1SessionHandle | null | undefined,
): void {
  const bookmark = normalizeBookmark(sessionBookmark(session));
  if (bookmark === undefined) return;
  const secure = isHttpsRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${D1_BOOKMARK_COOKIE}=${bookmark}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${D1_BOOKMARK_MAX_AGE_SEC}${secure}`,
    { append: true },
  );
}
