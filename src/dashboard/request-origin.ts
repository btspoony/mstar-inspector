import type { MiddlewareHandler } from "hono";

const MUTATING_METHODS: Record<string, true> = { POST: true, PUT: true, PATCH: true, DELETE: true };

type OriginRequest = {
  method: string;
  header(name: string): string | undefined;
  url: string;
};

/**
 * Pure same-origin check for mutating requests. The session cookie's
 * `SameSite=Lax` stays the primary guard; this rejects browser-driven
 * cross-site mutations carrying Fetch Metadata or a mismatched Origin, while
 * headerless non-browser clients still pass.
 */
export function sameOriginMutation(c: { req: OriginRequest }): "pass" | "reject" {
  if (MUTATING_METHODS[c.req.method.toUpperCase()] !== true) return "pass";
  const fetchSite = c.req.header("Sec-Fetch-Site");
  if (fetchSite !== undefined) {
    return fetchSite === "same-origin" || fetchSite === "none" ? "pass" : "reject";
  }
  const origin = c.req.header("Origin");
  if (origin === undefined) return "pass";
  let requestOrigin: string;
  try {
    requestOrigin = new URL(c.req.url).origin;
  } catch {
    return "reject";
  }
  return origin === requestOrigin ? "pass" : "reject";
}

const API_PATH = /(?:^|\/)api(?:\/|$)/;

/** Hono middleware shared by the cookie-authenticated dashboard and admin apps. */
export const sameOriginGuard: MiddlewareHandler = async (c, next) => {
  if (sameOriginMutation(c) === "reject") {
    return API_PATH.test(c.req.path)
      ? c.json({ error: "cross_origin_request" }, 403)
      : c.text("cross-origin request rejected", 403);
  }
  await next();
};
