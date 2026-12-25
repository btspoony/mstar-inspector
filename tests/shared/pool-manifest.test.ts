import { describe, expect, test } from "bun:test";
import {
  buildPoolManifest,
  hasConfiguredProvider,
} from "../../packages/shared/src/pool-manifest";

describe("buildPoolManifest", () => {
  test("lists configured providers with only provider/configured keys", () => {
    const manifest = buildPoolManifest(["opencode", "custom-one"]);
    expect(manifest).toEqual({
      providers: [
        { provider: "opencode", configured: true },
        { provider: "custom-one", configured: true },
      ],
    });
    for (const entry of manifest.providers) {
      expect(Object.keys(entry).sort()).toEqual(["configured", "provider"]);
    }
    expect(Object.keys(manifest)).toEqual(["providers"]);
  });

  test("dedupes repeated ids and skips empty ids", () => {
    expect(buildPoolManifest(["opencode", "opencode", "", "custom-one"])).toEqual({
      providers: [
        { provider: "opencode", configured: true },
        { provider: "custom-one", configured: true },
      ],
    });
    expect(buildPoolManifest([])).toEqual({ providers: [] });
  });

  test("carries no key bytes or pool sizes", () => {
    const manifest = buildPoolManifest(["opencode"]);
    const json = JSON.stringify(manifest);
    expect(json).not.toMatch(/key|size|count|secret|sk-/i);
  });
});

describe("hasConfiguredProvider", () => {
  test("matches only configured entries", () => {
    const manifest = buildPoolManifest(["opencode"]);
    expect(hasConfiguredProvider(manifest, "opencode")).toBe(true);
    expect(hasConfiguredProvider(manifest, "custom-one")).toBe(false);
    expect(
      hasConfiguredProvider({ providers: [{ provider: "x", configured: false }] }, "x"),
    ).toBe(false);
    expect(hasConfiguredProvider({ providers: [] }, "opencode")).toBe(false);
  });
});
