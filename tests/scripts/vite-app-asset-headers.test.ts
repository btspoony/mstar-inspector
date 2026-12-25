import { describe, expect, test } from "bun:test";
import { appAssetHeadersContent } from "../../vite.config";
import { CSP_STATIC, SECURITY_HEADERS } from "../../src/worker/security-headers";

function headerValue(content: string, name: string): string | undefined {
  const line = content
    .split("\n")
    .find((entry) => entry.trim().toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(line.indexOf(":") + 1).trim();
}

describe("vite _headers app-asset block", () => {
  const content = appAssetHeadersContent();

  test("targets /app-assets/* with immutable cache-control", () => {
    expect(content.split("\n")[0]).toBe("/app-assets/*");
    expect(headerValue(content, "Cache-Control")).toBe("public, max-age=31536000, immutable");
  });

  test("adds the three base security headers from the shared module", () => {
    expect(headerValue(content, "X-Content-Type-Options")).toBe(
      SECURITY_HEADERS["x-content-type-options"],
    );
    expect(headerValue(content, "X-Frame-Options")).toBe(SECURITY_HEADERS["x-frame-options"]);
    expect(headerValue(content, "Referrer-Policy")).toBe(SECURITY_HEADERS["referrer-policy"]);
  });

  test("adds the static CSP and never allows unsafe-inline in script-src", () => {
    const csp = headerValue(content, "Content-Security-Policy");
    expect(csp).toBe(CSP_STATIC);
    const scriptSrc = (csp ?? "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src "));
    expect(scriptSrc).toBe("script-src 'self'");
    expect(scriptSrc).not.toContain("unsafe-inline");
    expect(csp).toContain("form-action 'self' https://github.com");
    expect(csp).toContain("img-src 'self' https://avatars.githubusercontent.com");
  });
});
