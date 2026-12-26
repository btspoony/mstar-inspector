import { describe, expect, test } from "bun:test";
import {
  parseBillingCatalog,
  parseBillingCatalogPacks,
  parseBillingCatalogSnapshot,
  parseBillingReturnFrom,
} from "../../src/spa/pages/data";

/**
 * Pinned parser contracts (plan Task 2):
 * - `parseBillingCatalog(data)` keeps returning `BillingCatalogPlan[] | null`.
 * - `parseBillingCatalogPacks(data)` takes the raw catalog response object and
 *   returns active packs sorted by `sortOrder` ascending, or `null` when a
 *   present `packs` array/entry is malformed. Missing `packs` -> `[]`.
 * - `parseBillingCatalogSnapshot(data)` returns
 *   `{ plans, packs, checkoutOpen } | null` (`checkoutOpen` defaults `true`).
 * - `parseBillingReturnFrom(raw, workspaceRef)` returns `raw` unchanged only
 *   when it is a safe same-workspace `/dashboard/<ref>/...` path; else `null`.
 */

type PackFixture = {
  id: string;
  name: string;
  priceCents: number;
  creditMicros: number;
  maxQuantity: number;
  sortOrder: number;
  packVersionId: string;
};

const planFixture = {
  id: "pro",
  name: "Pro",
  priceCents: 2900,
  includedMembers: 5,
  includedCreditMicros: 200_000_000,
  creditsUnlimited: false,
  appsPerWorkspace: 3,
  sharedBotAllowed: true,
};

const packFixture = (overrides: Partial<PackFixture> = {}): PackFixture => ({
  id: "pack_synth_core",
  name: "Synth Core Pack",
  priceCents: 1400,
  creditMicros: 64_000_000,
  maxQuantity: 7,
  sortOrder: 20,
  packVersionId: "pack_synth_core:v3",
  ...overrides,
});

const catalogFixture = (packs: unknown = [packFixture()]) => ({
  checkoutOpen: true,
  plans: [planFixture],
  packs,
});

describe("dynamic Top-Up catalog pack parsing", () => {
  test("preserves parseBillingCatalog plan-array callers and reads checkoutOpen in snapshot", () => {
    const payload = catalogFixture([packFixture()]);

    const legacyPlans = parseBillingCatalog(payload);
    expect(legacyPlans).not.toBeNull();
    expect(legacyPlans?.map((plan) => plan.id)).toEqual(["pro"]);
    expect(Array.isArray(legacyPlans)).toBe(true);

    const snapshot = parseBillingCatalogSnapshot(payload);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.plans.map((plan) => plan.id)).toEqual(["pro"]);
    expect(snapshot?.checkoutOpen).toBe(true);
    expect(snapshot?.packs.map((pack) => pack.id)).toEqual(["pack_synth_core"]);
    expect(snapshot?.packs[0]).toMatchObject({
      id: "pack_synth_core",
      name: "Synth Core Pack",
      priceCents: 1400,
      creditMicros: 64_000_000,
      maxQuantity: 7,
      sortOrder: 20,
      packVersionId: "pack_synth_core:v3",
    });
  });

  test("checkoutOpen is boolean with legacy default true and strict malformed rejection", () => {
    expect(parseBillingCatalogSnapshot(catalogFixture())?.checkoutOpen).toBe(true);
    expect(parseBillingCatalogSnapshot({ ...catalogFixture(), checkoutOpen: false })?.checkoutOpen).toBe(false);
    const { checkoutOpen: _omitted, ...withoutFlag } = catalogFixture();
    expect(parseBillingCatalogSnapshot(withoutFlag)?.checkoutOpen).toBe(true);

    for (const checkoutOpen of ["true", 1, null, {}, []]) {
      expect(parseBillingCatalogSnapshot({ ...catalogFixture(), checkoutOpen })).toBeNull();
    }
  });

  test("sorts runtime packs by sortOrder without mutating input", () => {
    const input = [
      packFixture({ id: "pack_late", sortOrder: 40 }),
      packFixture({ id: "pack_early", sortOrder: 10 }),
      packFixture({ id: "pack_mid", sortOrder: 25 }),
      packFixture({ id: "pack_negative", sortOrder: -5 }),
    ];
    const orderBefore = input.map((pack) => pack.id);
    const expectedIds = input
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((pack) => pack.id);

    const packs = parseBillingCatalogPacks(catalogFixture(input));
    expect(packs).not.toBeNull();
    expect(packs?.map((pack) => pack.id)).toEqual(expectedIds);
    expect(input.map((pack) => pack.id)).toEqual(orderBefore);

    const snapshot = parseBillingCatalogSnapshot(catalogFixture(input));
    expect(snapshot?.packs.map((pack) => pack.id)).toEqual(expectedIds);
  });

  test("missing packs is legacy-compatible empty list while non-array packs is rejected", () => {
    const { packs: _omitted, ...withoutPacks } = catalogFixture();
    expect(parseBillingCatalogPacks(withoutPacks)).toEqual([]);
    expect(parseBillingCatalogSnapshot(withoutPacks)?.packs).toEqual([]);
    expect(parseBillingCatalogPacks(catalogFixture([]))).toEqual([]);

    for (const packs of [null, "packs", {}, 42]) {
      expect(parseBillingCatalogPacks({ ...catalogFixture(), packs })).toBeNull();
      expect(parseBillingCatalogSnapshot({ ...catalogFixture(), packs })).toBeNull();
    }
  });

  test("rejects every malformed pack domain rather than partially accepting a catalog", () => {
    const badOverrides: Array<Record<string, unknown>> = [
      { id: "" },
      { id: 42 },
      { name: "" },
      { name: "   " },
      { priceCents: 0 },
      { priceCents: -100 },
      { priceCents: 10.5 },
      { priceCents: Number.MAX_SAFE_INTEGER + 1 },
      { creditMicros: 0 },
      { creditMicros: -1_000_000 },
      { creditMicros: 100.25 },
      { maxQuantity: 0 },
      { maxQuantity: 101 },
      { maxQuantity: 2.5 },
      { sortOrder: "10" },
      { sortOrder: 1.25 },
      { packVersionId: "" },
      { rpPerCredit: 20 },
      { monthlyRp: 100 },
      { nested: { balanceRpMicros: 5 } },
    ];

    for (const overrides of badOverrides) {
      const bad = packFixture(overrides as Partial<PackFixture>);
      const payload = catalogFixture([packFixture({ sortOrder: 10 }), bad]);
      expect(parseBillingCatalogPacks(payload), JSON.stringify(overrides)).toBeNull();
      expect(parseBillingCatalogSnapshot(payload), JSON.stringify(overrides)).toBeNull();
    }

    const missingVersion = packFixture() as Record<string, unknown>;
    delete missingVersion["packVersionId"];
    expect(parseBillingCatalogPacks(catalogFixture([missingVersion]))).toBeNull();
  });

  test("accepts domain boundaries including maxQuantity 100 and fractional-micros amounts that are safe integers", () => {
    const edge = packFixture({ id: "pack_edge", maxQuantity: 100, priceCents: 1, creditMicros: 1, sortOrder: -10 });
    const parsed = parseBillingCatalogPacks(catalogFixture([edge]));
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0]?.id).toBe("pack_edge");
  });

  test("plan includedMembers accepts null (unlimited) and still rejects malformed seat caps", () => {
    const unlimitedPlan = { ...planFixture, includedMembers: null };
    const plans = parseBillingCatalog({ plans: [planFixture, unlimitedPlan] });
    expect(plans?.map((plan) => plan.includedMembers)).toEqual([5, null]);
    expect(parseBillingCatalogSnapshot({ plans: [unlimitedPlan] })?.plans[0]?.includedMembers).toBeNull();

    for (const includedMembers of [-1, 1.5, "5", undefined, true, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        parseBillingCatalog({ plans: [{ ...planFixture, includedMembers }] }),
        String(includedMembers),
      ).toBeNull();
    }
  });

  test("snapshot and pack parsers preserve hasRpKey fail-closed guard on plans or metadata", () => {
    expect(parseBillingCatalog({ ...catalogFixture(), monthlyRp: 100 })).toBeNull();
    expect(parseBillingCatalogPacks(catalogFixture([{ ...packFixture(), rpPerCredit: 20 }]))).toBeNull();
    expect(
      parseBillingCatalogSnapshot({
        ...catalogFixture(),
        plans: [{ ...planFixture, monthlyRp: 200 }],
      }),
    ).toBeNull();

    expect(parseBillingCatalog({ ...catalogFixture(), plans: [] })).toEqual([]);
    expect(parseBillingCatalogSnapshot(null)).toBeNull();
    expect(parseBillingCatalogSnapshot({ packs: [] })).toBeNull();
  });
});

describe("parseBillingReturnFrom same-workspace allow/deny matrix", () => {
  const ref = "ws_acme";

  test("allows same-workspace dashboard paths, queries and fragments and preserves the string", () => {
    const allowed = [
      "/dashboard/ws_acme/settings",
      "/dashboard/ws_acme/settings?tab=plan-usage",
      "/dashboard/ws_acme/repos/7?tab=pull-requests&pr=acme%2Fweb%2F42",
      `/dashboard/${encodeURIComponent(ref)}/repos/acme%2Fweb`,
      "/dashboard/ws_acme/settings?tab=plan-usage#records",
    ];
    for (const raw of allowed) {
      expect(parseBillingReturnFrom(raw, ref), raw).toBe(raw);
    }
  });

  test("denies non-strings, external schemes/hosts, protocol-relative and cross-workspace prefixes", () => {
    const denied: unknown[] = [
      null,
      undefined,
      42,
      "",
      "/",
      "/dashboard",
      "/dashboard/",
      "/dashboard/ws_acme",
      "/dashboard/ws_acme_evil/settings",
      "/dashboard/ws_beta/settings",
      "/dashboard/ws_beta/repos/7",
      "/settings",
      "dashboard/ws_acme/settings",
      "//evil.example/dashboard/ws_acme/settings",
      "https://evil.example/dashboard/ws_acme/settings",
      "http://evil.example",
      "javascript:alert(1)",
      "/dashboard/ws_acme/settings?next=https%3A%2F%2Fevil.example",
      "/Dashboard/ws_acme/settings",
    ];
    for (const raw of denied) {
      expect(parseBillingReturnFrom(raw, ref), String(raw)).toBeNull();
    }
  });

  test("denies dot segments, encoded traversal, backslashes, control characters and malformed escapes", () => {
    const denied = [
      "/dashboard/ws_acme/../ws_beta/settings",
      "/dashboard/ws_acme/repos/..",
      "/dashboard/ws_acme/./../evil",
      "/dashboard/ws_acme/%2e%2e/ws_beta/settings",
      "/dashboard/ws_acme/%2E%2E%2fws_beta",
      "/dashboard/ws_acme/a\\b",
      "/dashboard/ws_acme/%5C..%5Cevil",
      "/dashboard/ws_acme/\r\nLocation:%20https://evil.example",
      "/dashboard/ws_acme/%0d%0a",
      "/dashboard/ws_acme/%00null",
      "/dashboard/ws_acme/\u007f",
      "/dashboard/ws_acme/%E0%A4%A",
      "/dashboard/ws_acme/%ZZ",
    ];
    for (const raw of denied) {
      expect(parseBillingReturnFrom(raw, ref), JSON.stringify(raw)).toBeNull();
    }
  });

  test("validates against encoded workspaceRef when ref contains reserved characters", () => {
    expect(parseBillingReturnFrom("/dashboard/ws%20acme/settings", "ws acme")).toBe("/dashboard/ws%20acme/settings");
    expect(parseBillingReturnFrom("/dashboard/ws acme/settings", "ws acme")).toBe("/dashboard/ws acme/settings");
    expect(parseBillingReturnFrom("/dashboard/ws%20acme_evil/settings", "ws acme")).toBeNull();
    expect(parseBillingReturnFrom("/dashboard/ws%20other/settings", "ws acme")).toBeNull();
  });
});
