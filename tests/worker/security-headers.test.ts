import { describe, expect, test } from "bun:test";
import {
  CSP_STATIC,
  SECURITY_HEADERS,
  applySecurityHeaders,
  contentSecurityPolicy,
  generateCspNonce,
  nonceInlineScripts,
} from "../../src/worker/security-headers";

function directive(csp: string, name: string): string {
  return csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `)) ?? "";
}

describe("security headers module", () => {
  test("base headers are the strict three", () => {
    expect(SECURITY_HEADERS).toEqual({
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
    });
  });

  test("static CSP has every required directive and no unsafe-inline in script-src", () => {
    expect(directive(CSP_STATIC, "default-src")).toBe("default-src 'self'");
    expect(directive(CSP_STATIC, "script-src")).toBe("script-src 'self'");
    expect(directive(CSP_STATIC, "script-src")).not.toContain("unsafe-inline");
    expect(directive(CSP_STATIC, "style-src")).toBe("style-src 'self' 'unsafe-inline'");
    expect(directive(CSP_STATIC, "img-src")).toBe(
      "img-src 'self' https://avatars.githubusercontent.com",
    );
    expect(directive(CSP_STATIC, "font-src")).toBe("font-src 'self'");
    expect(directive(CSP_STATIC, "connect-src")).toBe("connect-src 'self'");
    expect(directive(CSP_STATIC, "object-src")).toBe("object-src 'none'");
    expect(directive(CSP_STATIC, "base-uri")).toBe("base-uri 'self'");
    expect(directive(CSP_STATIC, "frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive(CSP_STATIC, "form-action")).toBe("form-action 'self' https://github.com");
  });

  test("contentSecurityPolicy returns the static CSP without a nonce", () => {
    expect(contentSecurityPolicy()).toBe(CSP_STATIC);
  });

  test("a valid nonce is added to script-src only", () => {
    const nonce = "AbCd+/1234==";
    const csp = contentSecurityPolicy(nonce);
    expect(directive(csp, "script-src")).toBe(`script-src 'self' 'nonce-${nonce}'`);
    expect(directive(csp, "script-src")).not.toContain("unsafe-inline");
    expect(csp.replace(` 'nonce-${nonce}'`, "")).toBe(CSP_STATIC);
  });

  test("invalid nonces are ignored and never weaken the policy", () => {
    for (const nonce of ["", "has space", 'quote"', "semi;colon", "<script>"]) {
      const csp = contentSecurityPolicy(nonce);
      expect(csp, JSON.stringify(nonce)).toBe(CSP_STATIC);
      expect(directive(csp, "script-src"), JSON.stringify(nonce)).not.toContain("unsafe-inline");
    }
  });

  test("generateCspNonce produces distinct 16-byte base64 values", () => {
    const first = generateCspNonce();
    const second = generateCspNonce();
    expect(first).not.toBe(second);
    for (const nonce of [first, second]) {
      expect(nonce).toMatch(/^[A-Za-z0-9+/=]+$/);
      expect(atob(nonce)).toHaveLength(16);
    }
  });

  test("applySecurityHeaders sets all four headers and preserves cache-control and content-type", () => {
    const headers = new Headers({
      "cache-control": "private, no-store",
      "content-type": "text/html; charset=utf-8",
    });
    const returned = applySecurityHeaders(headers);
    expect(returned).toBe(headers);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("content-security-policy")).toBe(CSP_STATIC);
    expect(headers.get("cache-control")).toBe("private, no-store");
    expect(headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("applySecurityHeaders applies a nonce when given and ignores an invalid one", () => {
    const withNonce = new Headers();
    applySecurityHeaders(withNonce, { nonce: "abc123+/=" });
    expect(withNonce.get("content-security-policy")).toContain("script-src 'self' 'nonce-abc123+/='");
    const invalid = new Headers();
    applySecurityHeaders(invalid, { nonce: "bad nonce" });
    expect(invalid.get("content-security-policy")).toBe(CSP_STATIC);
  });

  test("script hashes are added to script-src only and never weaken the policy", () => {
    const hash = "DZ3jdF1yvZ4Av1dMMmPZDE4Tj18+2Bvt7OPZurlz7k0=";
    const csp = contentSecurityPolicy({ scriptHashes: [hash] });
    expect(directive(csp, "script-src")).toBe(`script-src 'self' 'sha256-${hash}'`);
    expect(directive(csp, "script-src")).not.toContain("unsafe-inline");
    expect(csp.replace(` 'sha256-${hash}'`, "")).toBe(CSP_STATIC);
  });

  test("a nonce and script hashes can coexist; invalid hashes are ignored", () => {
    const invalid = contentSecurityPolicy({ nonce: "abc123+/=", scriptHashes: ["bad hash", "also;bad"] });
    expect(directive(invalid, "script-src")).toBe("script-src 'self' 'nonce-abc123+/='");
    const both = contentSecurityPolicy({ nonce: "n1", scriptHashes: ["hashA="] });
    expect(directive(both, "script-src")).toBe("script-src 'self' 'nonce-n1' 'sha256-hashA='");
    expect(directive(both, "script-src")).not.toContain("unsafe-inline");
  });

  test("applySecurityHeaders applies script hashes and ignores invalid ones", () => {
    const headers = new Headers();
    applySecurityHeaders(headers, { scriptHashes: ["hashA="] });
    expect(headers.get("content-security-policy")).toBe(
      contentSecurityPolicy({ scriptHashes: ["hashA="] }),
    );
    expect(headers.get("content-security-policy")).toContain("script-src 'self' 'sha256-hashA='");
    const invalid = new Headers();
    applySecurityHeaders(invalid, { scriptHashes: ["bad hash"] });
    expect(invalid.get("content-security-policy")).toBe(CSP_STATIC);
  });

  test("nonceInlineScripts marks attribute-less scripts and leaves module scripts alone", () => {
    const html = '<script>theme()</script><script type="module" src="./main.tsx"></script>';
    expect(nonceInlineScripts(html, "n1")).toBe(
      '<script nonce="n1">theme()</script><script type="module" src="./main.tsx"></script>',
    );
    expect(nonceInlineScripts(html)).toBe(html);
    expect(nonceInlineScripts(html, "bad nonce")).toBe(html);
  });
});
