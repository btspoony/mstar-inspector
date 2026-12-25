/**
 * why: Upstream SSRF gate for BYOK proxy provider base URLs. The Worker/DO
 * proxy dials the App owner's configured upstream origin with a real provider
 * key attached, so every base URL is checked once here: https only, no
 * embedded credentials, and no hostname that resolves to loopback, private
 * networks, link-local/metadata, CGNAT, ULA, unspecified or multicast space.
 *
 * Zero-dependency by construction: the module is consumed by the Worker proxy
 * and by the runner/shared graph, so it imports nothing.
 */

export type UpstreamUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Cloud metadata endpoints that must never be reachable, even when a broader
 * range would also cover them. */
const CLOUD_METADATA_HOSTS: Readonly<Record<string, true>> = {
  "169.254.169.254": true,
  "metadata.google.internal": true,
  "metadata.goog": true,
  "100.100.100.200": true,
  "fd00:ec2::254": true,
};

/** Lowercase, strip IPv6 brackets and trailing FQDN dots. */
function normalizeHostname(rawHostname: string): string {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

type Ipv4 = readonly [number, number, number, number];

function parseIpv4(host: string): Ipv4 | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function isBlockedIpv4([a, b, c, d]: Ipv4): boolean {
  // "this network" 0.0.0.0/8 (routed to loopback on Linux)
  if (a === 0) return true;
  // loopback 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // CGNAT 100.64.0.0/10 (covers 100.100.100.200)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // link-local 169.254.0.0/16 (covers 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // multicast 224.0.0.0/4
  if (a >= 224 && a <= 239) return true;
  // reserved 240.0.0.0/4
  if (a >= 240) return true;
  return false;
}

function parseIpv6(input: string): number[] | null {
  if (!input.includes(":")) return null;
  let host = input;
  const zoneIndex = host.indexOf("%");
  if (zoneIndex >= 0) host = host.slice(0, zoneIndex);

  const parseGroups = (segment: string, allowIpv4Tail: boolean): number[] | null => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (token.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (v4 === null) return null;
        groups.push(((v4[0] << 8) | v4[1]) & 0xffff, ((v4[2] << 8) | v4[3]) & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      groups.push(parseInt(token, 16));
    }
    return groups;
  };

  const halves = host.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 2) {
    const left = parseGroups(halves[0] ?? "", false);
    const right = parseGroups(halves[1] ?? "", true);
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  const groups = parseGroups(halves[0] ?? "", true);
  if (groups === null || groups.length !== 8) return null;
  return groups;
}

function isBlockedIpv6(groups: readonly number[]): boolean {
  const g = (index: number): number => groups[index] ?? 0;
  const firstFiveZero =
    g(0) === 0 && g(1) === 0 && g(2) === 0 && g(3) === 0 && g(4) === 0;
  // unspecified ::
  if (firstFiveZero && g(5) === 0 && g(6) === 0 && g(7) === 0) return true;
  // loopback ::1
  if (firstFiveZero && g(5) === 0 && g(6) === 0 && g(7) === 1) return true;
  // IPv4-mapped ::ffff:a.b.c.d — unwrap and judge as IPv4
  if (firstFiveZero && g(5) === 0xffff) {
    const v4: Ipv4 = [
      (g(6) >> 8) & 0xff,
      g(6) & 0xff,
      (g(7) >> 8) & 0xff,
      g(7) & 0xff,
    ];
    return isBlockedIpv4(v4);
  }
  // link-local fe80::/10
  if ((g(0) & 0xffc0) === 0xfe80) return true;
  // ULA fc00::/7 (covers fd00:ec2::254)
  if ((g(0) & 0xfe00) === 0xfc00) return true;
  // multicast ff00::/8
  if ((g(0) & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Whether a hostname (case-insensitive, trailing FQDN dot ignored, IPv6
 * brackets optional) is forbidden as an upstream target.
 */
export function isBlockedUpstreamHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === "") return true;
  if (CLOUD_METADATA_HOSTS[host] === true) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local")) return true;
  if (host.endsWith(".internal")) return true;
  const v4 = parseIpv4(host);
  if (v4 !== null) return isBlockedIpv4(v4);
  if (host.includes(":")) {
    const v6 = parseIpv6(host);
    if (v6 !== null) return isBlockedIpv6(v6);
  }
  // Single-label hostnames (e.g. `intranet`) are never a public provider host.
  if (!host.includes(".") && !host.includes(":")) return true;
  return false;
}

/**
 * Validate one provider base URL before the proxy may ever dial it.
 * Accepts only https URLs with no embedded credentials and a public hostname;
 * the returned URL carries the normalized lowercase, dot-stripped hostname.
 */
export function validateUpstreamBaseUrl(raw: string): UpstreamUrlCheck {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, reason: "invalid_url" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "not_https" };
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "credentials" };
  }
  const hostname = normalizeHostname(url.hostname);
  if (hostname === "") return { ok: false, reason: "empty_host" };
  if (CLOUD_METADATA_HOSTS[hostname] === true) {
    return { ok: false, reason: "metadata" };
  }
  if (isBlockedUpstreamHostname(hostname)) {
    return { ok: false, reason: "blocked_hostname" };
  }
  if (hostname !== url.hostname && !hostname.includes(":")) {
    url.hostname = hostname;
  }
  return { ok: true, url };
}
