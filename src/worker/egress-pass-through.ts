import { WorkerEntrypoint } from "cloudflare:workers";

/** Hosts the flag-on container may reach through the credential-free pass-through. */
export const EGRESS_PASS_THROUGH_HOSTS = ["github.com", "api.github.com"] as const;

export type EgressPassThroughHost = (typeof EGRESS_PASS_THROUGH_HOSTS)[number];

/**
 * A pass-through request is forwarded only when it targets the configured host
 * over HTTPS with no userinfo or custom port — no other host may be reached.
 */
export function isAllowedPassThroughRequest(request: Request, expectedHost: string): boolean {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === expectedHost &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

/**
 * Loopback Fetcher for the intercepted `github.com` / `api.github.com` hosts:
 * forwards the request untouched (`redirect: "manual"`, no header or credential
 * rewrite/injection) and refuses any request outside the configured host.
 */
export class EgressPassThroughGateway extends WorkerEntrypoint<
  unknown,
  { host: EgressPassThroughHost }
> {
  async fetch(request: Request): Promise<Response> {
    if (!isAllowedPassThroughRequest(request, this.ctx.props.host)) {
      return new Response("egress pass-through refused", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8", "x-should-retry": "false" },
      });
    }
    return fetch(request, { redirect: "manual" });
  }
}
