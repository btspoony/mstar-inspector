import { describe, expect, test } from "bun:test";
import { buildManifest } from "../../src/dashboard/manifest";

const ORIGIN = "https://review.example.com";

describe("the GitHub App manifest", () => {
  test("setup_url is exactly {origin}/setup/{workspaceId}/{appId}", () => {
    const manifest = buildManifest(ORIGIN, "octocat", "ws_abc", "app-uuid");
    expect(manifest.setup_url).toBe(`${ORIGIN}/setup/ws_abc/app-uuid`);
  });

  test("the hook URL, redirect URL and permissions are unchanged", () => {
    const manifest = buildManifest(ORIGIN, "octocat", "ws_abc", "app-uuid");
    expect(manifest.hook_attributes.url).toBe(`${ORIGIN}/webhook/ws_abc/app-uuid`);
    expect(manifest.redirect_url).toBe(`${ORIGIN}/dashboard/manifest/callback`);
    expect(manifest.default_permissions).toEqual({
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
      checks: "write",
    });
    expect(manifest.public).toBe(false);
  });
});
