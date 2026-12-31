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

describe("form-action billing handoff origin", () => {
  test("appends zero: absent or empty formActionOrigins returns CSP_STATIC byte-for-byte", () => {
    expect(contentSecurityPolicy()).toBe(CSP_STATIC);
    expect(contentSecurityPolicy({})).toBe(CSP_STATIC);
    expect(contentSecurityPolicy({ formActionOrigins: [] })).toBe(CSP_STATIC);
  });

  test("a valid cross-origin https origin is appended to form-action only", () => {
    const csp = contentSecurityPolicy({ formActionOrigins: ["https://billing.example.test"] });
    expect(directive(csp, "form-action")).toBe(
      "form-action 'self' https://github.com https://billing.example.test",
    );
    expect(csp.replace(" https://billing.example.test", "")).toBe(CSP_STATIC);
    expect(directive(csp, "script-src")).toBe("script-src 'self'");
    expect(directive(csp, "connect-src")).toBe("connect-src 'self'");
  });

  test("extracts the exact origin from a full https URL with port, path, query and fragment", () => {
    const csp = contentSecurityPolicy({
      formActionOrigins: ["https://billing.example.test:8443/checkout?plan=pro#start"],
    });
    expect(directive(csp, "form-action")).toBe(
      "form-action 'self' https://github.com https://billing.example.test:8443",
    );
    expect(csp).not.toContain("/checkout");
    expect(csp).not.toContain("plan=pro");
    expect(csp).not.toContain("#start");
    expect(csp.replace(" https://billing.example.test:8443", "")).toBe(CSP_STATIC);
  });

  test("deduplicates the same origin supplied more than once", () => {
    const csp = contentSecurityPolicy({
      formActionOrigins: [
        "https://billing.example.test/checkout",
        "https://billing.example.test",
        "https://billing.example.test:443/other",
      ],
    });
    expect(directive(csp, "form-action")).toBe(
      "form-action 'self' https://github.com https://billing.example.test",
    );
    expect(csp.split("https://billing.example.test").length - 1).toBe(1);
  });

  test("invalid, relative, non-https and wildcard values preserve CSP_STATIC exactly", () => {
    const invalid = [
      "",
      "not a url",
      "/billing/handoff",
      "billing.example.test",
      "http://billing.example.test/handoff",
      "javascript:alert(1)",
      "https:",
      "https://",
      "*",
      "https://*",
      "https://*.example.test",
      "https://billing.example.test, https://evil.example",
      "https://billing.example.test; script-src 'unsafe-inline'",
      "https://billing.example.test' 'unsafe-inline",
      "https://billing.example.test\" https://evil.example",
      "https://billing.example.test\\@evil.example",
      "https://user:pass@billing.example.test",
      "https://billing.example.test\nscript-src *",
      " https://billing.example.test",
    ];
    for (const value of invalid) {
      const csp = contentSecurityPolicy({ formActionOrigins: [value] });
      expect(csp, JSON.stringify(value)).toBe(CSP_STATIC);
      expect(directive(csp, "form-action"), JSON.stringify(value)).not.toContain("*");
    }
  });

  test("mixed valid and invalid entries keep only the valid origin without widening", () => {
    const csp = contentSecurityPolicy({
      formActionOrigins: [
        "http://billing.example.test",
        "https://billing.example.test/handoff",
        "https://*.evil.example",
        "https://billing.example.test; default-src *",
      ],
    });
    expect(directive(csp, "form-action")).toBe(
      "form-action 'self' https://github.com https://billing.example.test",
    );
    expect(csp).not.toContain("evil.example");
    expect(directive(csp, "form-action")).not.toContain("*");
  });

  test("applySecurityHeaders threads formActionOrigins and coexists with a nonce", () => {
    const headers = new Headers();
    applySecurityHeaders(headers, {
      nonce: "n1",
      formActionOrigins: ["https://billing.example.test/checkout"],
    });
    const csp = headers.get("content-security-policy") ?? "";
    expect(directive(csp, "script-src")).toBe("script-src 'self' 'nonce-n1'");
    expect(directive(csp, "form-action")).toBe(
      "form-action 'self' https://github.com https://billing.example.test",
    );
    expect(directive(csp, "script-src")).not.toContain("unsafe-inline");

    const invalid = new Headers();
    applySecurityHeaders(invalid, { formActionOrigins: ["http://billing.example.test"] });
    expect(invalid.get("content-security-policy")).toBe(CSP_STATIC);
  });
});
