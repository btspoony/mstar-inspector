import { WorkerEntrypoint } from "cloudflare:workers";

/** Hosts the flag-on container may reach through the credential-free pass-through. */
export const EGRESS_PASS_THROUGH_HOSTS = ["github.com", "api.github.com"] as const;

export type EgressPassThroughHost = (typeof EGRESS_PASS_THROUGH_HOSTS)[number];

export type EgressPassThroughProps = {
  host: string;
  allowedMethods?: readonly string[];
  allowedPathPrefix?: string;
};

type PassThroughOptions = Pick<EgressPassThroughProps, "allowedMethods" | "allowedPathPrefix">;

/** The raw path of a URL, before query/fragment and without normalization. */
function rawRequestPath(rawUrl: string): string | null {
  const scheme = rawUrl.indexOf("://");
  if (scheme === -1) return null;
  const authorityStart = scheme + 3;
  const queryOrHash = rawUrl.slice(authorityStart).search(/[?#]/);
  const pathEnd = queryOrHash === -1 ? rawUrl.length : authorityStart + queryOrHash;
  const pathStart = rawUrl.indexOf("/", authorityStart);
  if (pathStart === -1 || pathStart >= pathEnd) return "";
  return rawUrl.slice(pathStart, pathEnd);
}

/**
 * A pass-through request is forwarded only when it targets the configured host
 * over HTTPS with no userinfo or custom port — no other host may be reached.
 * Optional method and bucket-prefix limits further restrict the reachable
 * surface without weakening the host check.
 */
export function isAllowedPassThroughRequest(
  request: Request,
  expectedHost: string,
  opts?: PassThroughOptions,
): boolean {
  if (expectedHost === "" || expectedHost !== expectedHost.toLowerCase()) return false;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (
    !(
      url.protocol === "https:" &&
      url.hostname === expectedHost &&
      url.port === "" &&
      url.username === "" &&
      url.password === ""
    )
  ) {
    return false;
  }
  if (
    opts?.allowedMethods !== undefined &&
    !opts.allowedMethods.map((method) => method.toUpperCase()).includes(request.method.toUpperCase())
  ) {
    return false;
  }
  if (opts?.allowedPathPrefix !== undefined) {
    const prefix = opts.allowedPathPrefix;
    if (!prefix.startsWith("/") || !prefix.endsWith("/")) return false;
    if (!url.pathname.startsWith(prefix)) return false;
    const rawPath = rawRequestPath(request.url);
    if (rawPath === null) return false;
    const lowered = rawPath.toLowerCase();
    if (lowered.includes("%2f") || lowered.includes("%5c") || lowered.includes("%2e")) return false;
    const segments = rawPath.split("/");
    if (segments.some((segment) => segment === "." || segment === "..")) return false;
    if (url.pathname.split("/").some((segment) => segment === "." || segment === "..")) return false;
  }
  return true;
}

/**
 * Loopback Fetcher for the intercepted hosts: forwards the request untouched
 * (`redirect: "manual"`, no header or credential rewrite/injection) and
 * refuses any request outside the configured host and limits.
 */
export class EgressPassThroughGateway extends WorkerEntrypoint<unknown, EgressPassThroughProps> {
  async fetch(request: Request): Promise<Response> {
    const { host, allowedMethods, allowedPathPrefix } = this.ctx.props;
    if (!isAllowedPassThroughRequest(request, host, { allowedMethods, allowedPathPrefix })) {
      return new Response("egress pass-through refused", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8", "x-should-retry": "false" },
      });
    }
    return fetch(request, { redirect: "manual" });
  }
}
