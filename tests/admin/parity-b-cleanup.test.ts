import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { enAdmin } from "../../src/i18n/admin/en";
import { zhCNAdmin } from "../../src/i18n/admin/zh-CN";

const REPO = new URL("../../", import.meta.url).pathname;

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return prefix === "" ? [] : [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    flattenKeys(child, prefix === "" ? key : `${prefix}.${key}`),
  );
}

describe("L1 — unused admin i18n keys are removed with EN/ZH parity", () => {
  const RETIRED = [
    "admin.workspaces.officialLoadFailed",
    "admin.pagination.previous",
    "admin.pagination.next",
    "admin.pagination.page",
  ] as const;

  test("the four retired keys are absent from both admin dictionaries", () => {
    const en = new Set(flattenKeys(enAdmin));
    const zh = new Set(flattenKeys(zhCNAdmin));
    for (const key of RETIRED) {
      expect(en.has(key), `en ${key}`).toBe(false);
      expect(zh.has(key), `zh_CN ${key}`).toBe(false);
    }
  });

  test("EN and ZH admin key sets stay equal", () => {
    expect(flattenKeys(zhCNAdmin).sort()).toEqual(flattenKeys(enAdmin).sort());
  });
});

describe("L3 — bench-app-settings route strings stay live", () => {
  test("the bench script is removed or targets the live bot and models routes only", () => {
    const path = `${REPO}scripts/bench-app-settings.ts`;
    if (!existsSync(path)) return;
    const source = readFileSync(path, "utf8");
    expect(source).not.toContain("/settings");
    expect(source).toContain("/review-bots/");
    expect(source).toContain("/bot");
    expect(source).toContain("/models");
  });
});

describe("L4 — dashboard views carry no dead /dashboard/members link", () => {
  test("views.ts no longer renders the unregistered members link", () => {
    const source = readFileSync(`${REPO}src/dashboard/views.ts`, "utf8");
    expect(source).not.toContain("/dashboard/members");
  });
});
