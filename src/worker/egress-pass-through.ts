import { WorkerEntrypoint } from "cloudflare:workers";
import { resolveReviewInputPassThrough } from "../store/review-input-url";

/** Hosts the flag-on container may reach through the credential-free pass-through. */
export const EGRESS_PASS_THROUGH_HOSTS = ["github.com", "api.github.com"] as const;

export type EgressPassThroughHost = (typeof EGRESS_PASS_THROUGH_HOSTS)[number];

export type EgressPassThroughProps = {
  host: string;
  allowedMethods?: readonly string[];
  allowedPathPrefixes?: readonly string[];
};

const R2_ORIGIN_HOST_RE = /^[a-z0-9][a-z0-9-]*\.r2\.cloudflarestorage\.com$/;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;

function isValidPathPrefix(prefix: string): boolean {
  return (
    prefix.startsWith("/") &&
    prefix.endsWith("/") &&
    prefix.length > 1 &&
    !prefix.includes("..") &&
    !prefix.includes("/./") &&
    !prefix.includes("//") &&
    !prefix.includes("\\") &&
    !ENCODED_TRAVERSAL_RE.test(prefix)
  );
}

function isAllowedRule(rule: EgressPassThroughProps): boolean {
  if ((EGRESS_PASS_THROUGH_HOSTS as readonly string[]).includes(rule.host)) {
    return true;
  }
  return (
    R2_ORIGIN_HOST_RE.test(rule.host) &&
    rule.allowedMethods !== undefined &&
    rule.allowedMethods.length > 0 &&
    rule.allowedMethods.every((method) => method === "GET") &&
    rule.allowedPathPrefixes !== undefined &&
    rule.allowedPathPrefixes.length > 0 &&
    rule.allowedPathPrefixes.every(isValidPathPrefix)
  );
}

function extractRawPath(rawUrl: string): string | null {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return null;
  const afterScheme = schemeEnd + 3;
  const queryStart = rawUrl.indexOf("?", afterScheme);
  const hashStart = rawUrl.indexOf("#", afterScheme);
  let end = rawUrl.length;
  if (queryStart >= 0 && queryStart < end) end = queryStart;
  if (hashStart >= 0 && hashStart < end) end = hashStart;
  if (rawUrl.slice(afterScheme, end).includes("\\")) return null;
  const pathStart = rawUrl.indexOf("/", afterScheme);
  if (pathStart < 0 || pathStart >= end) return "/";
  return rawUrl.slice(pathStart, end);
}

function hasUnsafePath(path: string): boolean {
  return (
    path.includes("\\") ||
    path.includes("//") ||
    ENCODED_TRAVERSAL_RE.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  );
}

function refusedResponse(): Response {
  return new Response("egress pass-through refused", {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8", "x-should-retry": "false" },
  });
}

/**
 * A pass-through request is forwarded only when it targets the configured host
 * over HTTPS with no userinfo or custom port — no other host may be reached.
 * An R2 origin host is accepted only when strictly scoped to GET requests under
 * validated bucket path prefixes, and traversal/encoding smuggling is rejected.
 */
export function isAllowedPassThroughRequest(
  request: Request,
  expected: string | EgressPassThroughProps,
): boolean {
  const rule: EgressPassThroughProps = typeof expected === "string" ? { host: expected } : expected;
  if (!rule || typeof rule.host !== "string") return false;
  if (!isAllowedRule(rule)) return false;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== rule.host ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return false;
  }
  if (
    rule.allowedMethods !== undefined &&
    !rule.allowedMethods.includes(request.method.toUpperCase())
  ) {
    return false;
  }
  if (rule.allowedPathPrefixes !== undefined) {
    const rawPath = extractRawPath(request.url);
    if (rawPath === null || hasUnsafePath(rawPath) || hasUnsafePath(url.pathname)) {
      return false;
    }
    const matches = rule.allowedPathPrefixes.some(
      (prefix) =>
        rawPath.startsWith(prefix) &&
        rawPath.length > prefix.length &&
        url.pathname.startsWith(prefix) &&
        url.pathname.length > prefix.length,
    );
    if (!matches) return false;
  }
  return true;
}

/**
 * Loopback Fetcher for the intercepted `github.com`, `api.github.com`, and
 * optional scoped review-input R2 origin hosts: forwards allowed requests
 * untouched (`redirect: "manual"`, no header or credential rewrite/injection)
 * and refuses anything outside the configured host/method/prefix scope.
 */
export class EgressPassThroughGateway extends WorkerEntrypoint<
  { REVIEW_INPUT_ACCOUNT_ID?: string; REVIEW_INPUT_BUCKET_NAME?: string } | undefined,
  EgressPassThroughProps
> {
  async fetch(request: Request): Promise<Response> {
    const props = this.ctx.props;
    if (!isAllowedPassThroughRequest(request, props)) {
      return refusedResponse();
    }
    if (!(EGRESS_PASS_THROUGH_HOSTS as readonly string[]).includes(props.host)) {
      const expected = resolveReviewInputPassThrough(this.env);
      if (expected === null || expected === "invalid") {
        return refusedResponse();
      }
      if (
        props.host !== expected.host ||
        props.allowedPathPrefixes === undefined ||
        props.allowedPathPrefixes.length === 0 ||
        !props.allowedPathPrefixes.every((prefix) =>
          expected.allowedPathPrefixes.includes(prefix),
        )
      ) {
        return refusedResponse();
      }
    }
    return fetch(request, { redirect: "manual" });
  }
}
