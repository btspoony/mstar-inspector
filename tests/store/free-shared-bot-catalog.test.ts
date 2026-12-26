import { describe, expect, test } from "bun:test";
import { materializeFreeSharedBotAllowed } from "../../src/store/billing-catalog";
import { createMigratedTestD1, type TestD1 } from "./helpers";

const PRIOR = "2026-11-01T00:00:00.000Z";
const NOW = "2026-12-24T00:00:00.000Z";
const LATER = "2026-12-25T00:00:00.000Z";

type CatalogRow = {
  id: string;
  plan_id: string;
  effective_from: string;
  price_cents: number | null;
  included_members: number | null;
  apps_per_workspace: number | null;
  shared_bot_allowed: number;
  included_credit_micros: number | null;
  credits_unlimited: number;
  rp_per_credit: number;
  byok_rate_bps: number;
  created_at: string;
};

function seedFreeSnapshot(db: TestD1, effectiveFrom: string, sharedBotAllowed: boolean): void {
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?, 'free', ?, 0, 5, 0, ?, 100000000, 0, 20, 500, ?)`,
    )
    .run(`free:${effectiveFrom}`, effectiveFrom, sharedBotAllowed ? 1 : 0, effectiveFrom);
}

function catalogRows(db: TestD1): CatalogRow[] {
  return db.raw
    .query("SELECT * FROM billing_catalog_versions WHERE plan_id = 'free' ORDER BY effective_from")
    .all() as CatalogRow[];
}

describe("materializeFreeSharedBotAllowed", () => {
  test("appends an immutable version carrying the covering row's frozen terms", async () => {
    const db = createMigratedTestD1();
    seedFreeSnapshot(db, PRIOR, false);
    const prior = catalogRows(db);
    const plansBefore = db.raw.query("SELECT * FROM plans WHERE id = 'free'").get();

    const result = await materializeFreeSharedBotAllowed(db, true, new Date(NOW));

    expect(result).toEqual({
      outcome: "appended",
      catalogVersionId: `free:${NOW}`,
      effectiveFrom: NOW,
      sharedBotAllowed: true,
    });
    const rows = catalogRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(prior[0]!);
    expect(rows[1]).toEqual({
      id: `free:${NOW}`,
      plan_id: "free",
      effective_from: NOW,
      price_cents: 0,
      included_members: 5,
      apps_per_workspace: 0,
      shared_bot_allowed: 1,
      included_credit_micros: 100000000,
      credits_unlimited: 0,
      rp_per_credit: 20,
      byok_rate_bps: 500,
      created_at: NOW,
    });
    expect(db.raw.query("SELECT * FROM plans WHERE id = 'free'").get()).toEqual(plansBefore);

    expect(() =>
      db.raw
        .prepare("UPDATE billing_catalog_versions SET shared_bot_allowed = 0 WHERE id = ?")
        .run(`free:${NOW}`),
    ).toThrow(/immutable/);
    expect(() =>
      db.raw.prepare("UPDATE plans SET shared_bot_allowed = 1 WHERE id = 'free'").run(),
    ).toThrow(/frozen/);
    db.raw.close();
  });

  test("identical terms are unchanged and a later difference appends", async () => {
    const db = createMigratedTestD1();
    seedFreeSnapshot(db, PRIOR, true);

    expect(await materializeFreeSharedBotAllowed(db, true, new Date(NOW))).toEqual({
      outcome: "unchanged",
      catalogVersionId: `free:${PRIOR}`,
      effectiveFrom: PRIOR,
      sharedBotAllowed: true,
    });
    expect(catalogRows(db)).toHaveLength(1);

    expect(await materializeFreeSharedBotAllowed(db, false, new Date(NOW))).toEqual({
      outcome: "appended",
      catalogVersionId: `free:${NOW}`,
      effectiveFrom: NOW,
      sharedBotAllowed: false,
    });
    expect(catalogRows(db)).toHaveLength(2);
    expect(await materializeFreeSharedBotAllowed(db, false, new Date(LATER))).toMatchObject({
      outcome: "unchanged",
      catalogVersionId: `free:${NOW}`,
    });
    expect(catalogRows(db)).toHaveLength(2);
    db.raw.close();
  });

  test("no covering snapshot writes nothing", async () => {
    const db = createMigratedTestD1();
    expect(await materializeFreeSharedBotAllowed(db, true, new Date(NOW))).toEqual({
      outcome: "no-snapshot",
      catalogVersionId: null,
      effectiveFrom: null,
      sharedBotAllowed: true,
    });
    expect(catalogRows(db)).toEqual([]);
    db.raw.close();
  });

  test("a write clock equal to the covering row still appends at a later instant", async () => {
    const db = createMigratedTestD1();
    seedFreeSnapshot(db, NOW, false);
    const result = await materializeFreeSharedBotAllowed(db, true, new Date(NOW));
    expect(result.effectiveFrom).toBe("2026-12-24T00:00:00.001Z");
    expect(result.outcome).toBe("appended");
    db.raw.close();
  });
});
