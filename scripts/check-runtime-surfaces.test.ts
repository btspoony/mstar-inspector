/**
 * why: The runtime-surface gate's decision seam (`scripts/check-runtime-surfaces.ts`).
 *
 * A runtime key or Admin route that exists in code but not in its documented,
 * API or SPA surface is invisible until an operator cannot find the control.
 * Each case is proved from a throwaway fixture tree — never this repository.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "check-runtime-surfaces.ts");

function baseFiles(): Record<string, string> {
  return {
    "src/dashboard/runtime-config-store.ts": [
      'export const DEMO_KEY = "review.demo.value";',
      "",
      "export function parseDemoSettings() {",
      "  return DEMO_KEY;",
      "}",
      "",
      "export async function setDemoSettings() {",
      "  return DEMO_KEY;",
      "}",
      "",
    ].join("\n"),
    "src/contracts/reconcile-settings.ts": "export const RECONCILE_FIELDS = [] as const;\n",
    "src/contracts/sweep-settings.ts": "export const SWEEP_FIELDS = [] as const;\n",
    "src/admin/index.ts": [
      "export const ADMIN_ROUTES = [",
      '  { method: "get", path: "/api/demo", handler: readDemo },',
      '  { method: "patch", path: "/api/demo", handler: writeDemo },',
      "];",
      "",
      "async function readRuntime(c) {",
      "  return c.json({ demo: 1 });",
      "}",
      "",
      "async function setRuntime(c) {",
      "  parseDemoSettings();",
      "  await setDemoSettings();",
      "  return c.json({ demo: 1 });",
      "}",
      "",
    ].join("\n"),
    "src/spa/admin/pages.ts": ['export const ADMIN_PAGES = [', '  { id: "demo" },', "] as const;", ""].join("\n"),
    "src/spa/admin/main.tsx": "const SCREENS = { demo: DemoPage };\n",
    "src/spa/admin/RuntimePage.tsx": [
      "export function RuntimePage() {",
      "  const demo = readRuntime();",
      "  return demo;",
      "}",
      "",
    ].join("\n"),
    "src/spa/admin/api.ts": [
      "export async function readDemo() {",
      "  return fetchJson(`${BASE}/demo`);",
      "}",
      "export async function writeDemo() {",
      '  return write("PATCH", "/demo", {});',
      "}",
      "async function readRuntime() {",
      "  const body = await fetchJson(`${BASE}/runtime`);",
      "  return body.demo;",
      "}",
      "",
    ].join("\n"),
    "docs/runtime-configuration.md": ["# Runtime", "", "| `review.demo.value` | 1 |", ""].join("\n"),
    "docs/specs/architecture/operator-admin-surface.md": [
      "# Admin",
      "",
      "`GET /_internal_admin/api/demo`",
      "",
      "`PATCH /_internal_admin/api/demo`",
      "",
      "Page `/_internal_admin/demo` (`src/spa/admin/DemoPage.tsx`).",
      "",
    ].join("\n"),
  };
}

function fixture(overrides: Record<string, string | null> = {}): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "runtime-surfaces-"));
  const files = { ...baseFiles(), ...overrides };
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function run(root: string): { code: number; out: string } {
  const proc = Bun.spawnSync(["bun", script, "--root", root], {
    cwd: tmpdir(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode!, out: proc.stdout.toString() + proc.stderr.toString() };
}

describe("check-runtime-surfaces", () => {
  test("a complete fixture passes", () => {
    const { root, cleanup } = fixture();
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toContain("runtime surfaces ok");
    } finally {
      cleanup();
    }
  });

  test("a runtime key missing from docs/runtime-configuration.md fails", () => {
    const { root, cleanup } = fixture({
      "docs/runtime-configuration.md": "# Runtime\n\nNo key here.\n",
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("runtime-doc  review.demo.value  missing from docs/runtime-configuration.md");
    } finally {
      cleanup();
    }
  });

  test("a runtime key not reached by an Admin API handler fails", () => {
    const files = baseFiles();
    files["src/admin/index.ts"] = files["src/admin/index.ts"]!.replace(
      "  parseDemoSettings();\n  await setDemoSettings();\n",
      "  return c.json({ demo: 1 });\n",
    );
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("admin-api  review.demo.value");
    } finally {
      cleanup();
    }
  });

  test("an Admin route missing from the operator-admin-surface spec fails", () => {
    const files = baseFiles();
    files["docs/specs/architecture/operator-admin-surface.md"] = [
      "# Admin",
      "",
      "`PATCH /_internal_admin/api/demo`",
      "",
      "Page `/_internal_admin/demo`.",
      "",
    ].join("\n");
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("admin-doc  GET /api/demo  missing from docs/specs/architecture/operator-admin-surface.md");
    } finally {
      cleanup();
    }
  });

  test("an Admin route with no SPA client call fails unless allowlisted", () => {
    const files = baseFiles();
    files["src/spa/admin/api.ts"] = files["src/spa/admin/api.ts"]!.replace(
      "return fetchJson(`${BASE}/demo`);",
      'return write("GET", "/other", {});',
    );
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("admin-spa  GET /api/demo");
    } finally {
      cleanup();
    }
    const topupFiles = baseFiles();
    topupFiles["src/admin/index.ts"] = topupFiles["src/admin/index.ts"]!.replace(
      "export const ADMIN_ROUTES = [\n",
      'export const ADMIN_ROUTES = [\n  { method: "get", path: "/api/topup-packs", handler: readTopup },\n',
    );
    topupFiles["docs/specs/architecture/operator-admin-surface.md"] += "\n`GET /_internal_admin/api/topup-packs`\n";
    const topup = fixture(topupFiles);
    try {
      const { code, out } = run(topup.root);
      expect(code).toBe(0);
      expect(out).toContain("runtime surfaces ok");
    } finally {
      topup.cleanup();
    }
  });

  test("a runtime response group missing from the Admin SPA fails", () => {
    const files = baseFiles();
    files["src/admin/index.ts"] = files["src/admin/index.ts"]!.replace(
      "return c.json({ demo: 1 });",
      "return c.json({ demo: 1, hiddenGroup: 2 });",
    );
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("admin-spa  GET /api/runtime.hiddenGroup");
    } finally {
      cleanup();
    }
  });

  test("an undocumented Admin page fails", () => {
    const files = baseFiles();
    files["docs/specs/architecture/operator-admin-surface.md"] = [
      "# Admin",
      "",
      "`GET /_internal_admin/api/demo`",
      "",
      "`PATCH /_internal_admin/api/demo`",
      "",
    ].join("\n");
    const { root, cleanup } = fixture(files);
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("admin-page  /_internal_admin/demo");
    } finally {
      cleanup();
    }
  });

  test("a missing required source fails closed", () => {
    const { root, cleanup } = fixture({ "src/admin/index.ts": null });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain("missing or unreadable required file");
    } finally {
      cleanup();
    }
  });
});
