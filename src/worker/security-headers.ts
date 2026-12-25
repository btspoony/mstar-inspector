export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
} as const;

export const CSP_STATIC =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://avatars.githubusercontent.com; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self' https://github.com";

const CSP_NONCE_PATTERN = /^[A-Za-z0-9+/=_-]+$/;
const CSP_HASH_PATTERN = /^[A-Za-z0-9+/=_-]+$/;

export type CspOptions = { nonce?: string; scriptHashes?: readonly string[] };

/**
 * Strict CSP. `script-src` is `'self'` plus optional `'nonce-...'` and/or
 * `'sha256-...'` entries — never `'unsafe-inline'`. A bare string is treated as
 * the nonce for backwards compatibility with existing callers.
 */
export function contentSecurityPolicy(opts?: string | CspOptions): string {
  const nonce = typeof opts === "string" ? opts : opts?.nonce;
  const hashes = typeof opts === "string" ? undefined : opts?.scriptHashes;
  const sources = ["'self'"];
  if (nonce !== undefined && CSP_NONCE_PATTERN.test(nonce)) sources.push(`'nonce-${nonce}'`);
  for (const hash of hashes ?? []) {
    if (CSP_HASH_PATTERN.test(hash)) sources.push(`'sha256-${hash}'`);
  }
  if (sources.length === 1) return CSP_STATIC;
  return CSP_STATIC.replace("script-src 'self'", `script-src ${sources.join(" ")}`);
}

export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function applySecurityHeaders(headers: Headers, opts: CspOptions = {}): Headers {
  headers.set("x-content-type-options", SECURITY_HEADERS["x-content-type-options"]);
  headers.set("x-frame-options", SECURITY_HEADERS["x-frame-options"]);
  headers.set("referrer-policy", SECURITY_HEADERS["referrer-policy"]);
  headers.set("content-security-policy", contentSecurityPolicy(opts));
  return headers;
}

/**
 * Attach the per-request nonce to attribute-less inline `<script>` tags (the
 * pre-paint theme bootstrap). Module scripts carry attributes and stay as-is.
 */
export function nonceInlineScripts(html: string, nonce?: string): string {
  if (nonce === undefined || !CSP_NONCE_PATTERN.test(nonce)) return html;
  return html.replaceAll("<script>", `<script nonce="${nonce}">`);
}
