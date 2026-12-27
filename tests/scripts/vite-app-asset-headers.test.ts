import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appAssetHeadersContent, copyAppStaticAssets } from "../../vite.config";
import { CSP_STATIC, SECURITY_HEADERS } from "../../src/worker/security-headers";

function headerValue(content: string, name: string): string | undefined {
  const line = content
    .split("\n")
    .find((entry) => entry.trim().toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(line.indexOf(":") + 1).trim();
}

function headerBlocks(content: string): string[] {
  return content
    .trim()
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}

function blockHeaderValue(block: string, name: string): string | undefined {
  const line = block
    .split("\n")
    .slice(1)
    .find((entry) => entry.trim().toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(line.indexOf(":") + 1).trim();
}

function blockHeaderNames(block: string): string[] {
  return block
    .split("\n")
    .slice(1)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.slice(0, entry.indexOf(":")).toLowerCase());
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

  test("keeps /app-assets/* as the first block and appends a /* fallback block", () => {
    const blocks = headerBlocks(content);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.split("\n")[0]).toBe("/app-assets/*");
    expect(blockHeaderValue(blocks[0]!, "Cache-Control")).toBe("public, max-age=31536000, immutable");
    const fallback = blocks[1]!;
    expect(fallback.split("\n")[0]).toBe("/*");
    expect(blockHeaderValue(fallback, "X-Content-Type-Options")).toBe(
      SECURITY_HEADERS["x-content-type-options"],
    );
    expect(blockHeaderValue(fallback, "X-Frame-Options")).toBe(SECURITY_HEADERS["x-frame-options"]);
    expect(blockHeaderValue(fallback, "Referrer-Policy")).toBe(SECURITY_HEADERS["referrer-policy"]);
    expect(blockHeaderValue(fallback, "Content-Security-Policy")).toBe(CSP_STATIC);
    expect(blockHeaderValue(fallback, "Cache-Control")).toBeUndefined();
    expect(fallback.toLowerCase()).not.toContain("cache-control");
  });

  test("copyAppStaticAssets writes the L3b favicon and Outfit font into app-assets", () => {
    const dir = mkdtempSync(join(tmpdir(), "app-static-assets-"));
    try {
      copyAppStaticAssets(dir);
      expect(readFileSync(join(dir, "app-assets/favicon-l3b.svg"), "utf8")).toContain('viewBox="0 0 512 512"');
      expect(readFileSync(join(dir, "app-assets/outfit-latin-variable.woff2")).subarray(0, 4).toString("latin1")).toBe("wOF2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps the /app-assets/* and /* header sets disjoint so no header is comma-joined", () => {
    const blocks = headerBlocks(content);
    const appAssets = blocks[0]!;
    const fallback = blocks[1]!;
    const securityHeaderNames = [
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
      "Content-Security-Policy",
    ];

    expect(blockHeaderValue(appAssets, "Cache-Control")).toBe("public, max-age=31536000, immutable");
    for (const name of securityHeaderNames) {
      expect(blockHeaderValue(appAssets, name), name).toBeUndefined();
    }

    for (const name of securityHeaderNames) {
      expect(blockHeaderValue(fallback, name), name).toBeDefined();
    }
    expect(blockHeaderValue(fallback, "Cache-Control")).toBeUndefined();

    const appAssetNames = blockHeaderNames(appAssets);
    const fallbackNames = blockHeaderNames(fallback);
    expect(appAssetNames).toEqual(["cache-control"]);
    expect(fallbackNames.sort()).toEqual(
      securityHeaderNames.map((name) => name.toLowerCase()).sort(),
    );
    expect(appAssetNames.filter((name) => fallbackNames.includes(name))).toEqual([]);
  });
});
