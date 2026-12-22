import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  computeTopupGrantMicros,
  computeTopupRevokeMicros,
  createTopupPack,
  listTopupCatalogVersions,
  listTopupPacks,
  quoteTopupPack,
  quoteTopupPacks,
  readTopupCatalogVersion,
  readTopupPack,
  TopupPackConflictError,
  updateTopupPack,
} from "../../src/store/billing-topup-packs";

const AT = "2026-12-05T00:00:00.000Z";
const LATER = "2026-12-20T00:00:00.000Z";
const MARCH = "2027-03-01T00:00:00.000Z";
const ACTOR = "operator";

function db(): TestD1 {
  return createMigratedTestD1();
}

function insertVersion(
  database: TestD1,
  input: {
    packId?: string;
    effectiveFrom?: string;
    priceCents?: number | null;
    creditMicros?: number;
    maxQuantity?: number;
  } = {},
): void {
  const packId = input.packId ?? "topup_100";
  const effectiveFrom = input.effectiveFrom ?? AT;
  database.raw
    .prepare(
      `INSERT INTO billing_topup_catalog_versions (
         id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `${packId}:${effectiveFrom}`,
      packId,
      effectiveFrom,
      input.priceCents === undefined ? 1000 : input.priceCents,
      input.creditMicros ?? 100_000_000,
      input.maxQuantity ?? 10,
      effectiveFrom,
    );
}

function versionRows(
  database: TestD1,
): Array<{
  id: string;
  pack_id: string;
  effective_from: string;
  price_cents: number | null;
  credit_micros: number;
  max_quantity: number;
}> {
  return database.raw
    .query(
      `SELECT id, pack_id, effective_from, price_cents, credit_micros, max_quantity
         FROM billing_topup_catalog_versions ORDER BY pack_id, effective_from`,
    )
    .all() as Array<{
    id: string;
    pack_id: string;
    effective_from: string;
    price_cents: number | null;
    credit_micros: number;
    max_quantity: number;
  }>;
}

describe("the runtime Top-Up pack store", () => {
  test("reads the seeded pack and lists packs in deterministic display order", async () => {
    const database = db();
    expect(await readTopupPack(database, "topup_100")).toEqual({
      id: "topup_100",
      name: "100 Credits",
      creditMicros: 100_000_000,
      maxQuantity: 10,
      sortOrder: 10,
      active: true,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(await readTopupPack(database, "ghost")).toBeNull();

    const created = await createTopupPack(
      database,
      {
        id: "topup_550",
        name: "550 Credits",
        creditMicros: 550_000_000,
        maxQuantity: 5,
        sortOrder: 5,
      },
      AT,
      ACTOR,
    );
    expect(created).toEqual({
      id: "topup_550",
      name: "550 Credits",
      creditMicros: 550_000_000,
      maxQuantity: 5,
      sortOrder: 5,
      active: true,
      createdAt: AT,
      updatedAt: AT,
    });
    expect((await listTopupPacks(database)).map((pack) => pack.id)).toEqual([
      "topup_550",
      "topup_100",
    ]);
  });

  test("quotes only active packs with a covering priced snapshot", async () => {
    const database = db();
    expect(await quoteTopupPacks(database, AT)).toEqual([]);
    expect(await quoteTopupPack(database, "topup_100", AT)).toBeNull();

    insertVersion(database, { effectiveFrom: AT, priceCents: 1000 });
    const expectedQuote = {
      packId: "topup_100",
      name: "100 Credits",
      priceCents: 1000,
      creditMicros: 100_000_000,
      maxQuantity: 10,
      sortOrder: 10,
      packVersionId: `topup_100:${AT}`,
    };
    expect(await quoteTopupPacks(database, AT)).toEqual([expectedQuote]);
    expect(await quoteTopupPack(database, "topup_100", AT)).toEqual(expectedQuote);
    expect(await quoteTopupPack(database, "topup_100", "2026-11-01T00:00:00.000Z")).toBeNull();

    // An inactive priced snapshot unprices the pack without erasing history.
    insertVersion(database, { effectiveFrom: LATER, priceCents: null });
    expect(await quoteTopupPacks(database, LATER)).toEqual([]);
    expect((await quoteTopupPack(database, "topup_100", AT))?.priceCents).toBe(1000);

    await createTopupPack(
      database,
      {
        id: "topup_retired",
        name: "Retired",
        creditMicros: 10_000_000,
        maxQuantity: 1,
        sortOrder: 1,
        active: false,
      },
      AT,
      ACTOR,
    );
    insertVersion(database, {
      packId: "topup_retired",
      effectiveFrom: AT,
      priceCents: 500,
      creditMicros: 10_000_000,
      maxQuantity: 1,
    });
    expect((await quoteTopupPacks(database, AT)).map((quote) => quote.packId)).toEqual([
      "topup_100",
    ]);
    expect(await quoteTopupPack(database, "topup_retired", AT)).toBeNull();
    await expect(quoteTopupPacks(database, "2026-12-05")).rejects.toThrow(/RFC3339/);
  });

  test("updating credit or quantity appends an immutable version at the prior price", async () => {
    const database = db();
    insertVersion(database, { effectiveFrom: AT, priceCents: 1000 });

    const updated = await updateTopupPack(
      database,
      "topup_100",
      { creditMicros: 120_000_000 },
      LATER,
      ACTOR,
    );
    expect(updated).toMatchObject({
      id: "topup_100",
      creditMicros: 120_000_000,
      maxQuantity: 10,
      updatedAt: LATER,
    });
    expect(versionRows(database)).toEqual([
      {
        id: `topup_100:${AT}`,
        pack_id: "topup_100",
        effective_from: AT,
        price_cents: 1000,
        credit_micros: 100_000_000,
        max_quantity: 10,
      },
      {
        id: `topup_100:${LATER}`,
        pack_id: "topup_100",
        effective_from: LATER,
        price_cents: 1000,
        credit_micros: 120_000_000,
        max_quantity: 10,
      },
    ]);

    await updateTopupPack(database, "topup_100", { maxQuantity: 5 }, MARCH, ACTOR);
    expect(versionRows(database).at(-1)).toEqual({
      id: `topup_100:${MARCH}`,
      pack_id: "topup_100",
      effective_from: MARCH,
      price_cents: 1000,
      credit_micros: 120_000_000,
      max_quantity: 5,
    });

    // A display-only change moves no commercial term snapshot.
    const renamed = await updateTopupPack(
      database,
      "topup_100",
      { name: "120 Credits", sortOrder: 2 },
      "2027-04-01T00:00:00.000Z",
      ACTOR,
    );
    expect(renamed).toMatchObject({ name: "120 Credits", sortOrder: 2 });
    expect(versionRows(database)).toHaveLength(3);

    expect(await readTopupCatalogVersion(database, `topup_100:${MARCH}`)).toMatchObject({
      packId: "topup_100",
      effectiveFrom: MARCH,
      priceCents: 1000,
      creditMicros: 120_000_000,
      maxQuantity: 5,
    });
    expect((await listTopupCatalogVersions(database)).map((version) => version.id)).toEqual([
      `topup_100:${AT}`,
      `topup_100:${LATER}`,
      `topup_100:${MARCH}`,
    ]);
  });

  test("an unpriced latest snapshot appends nothing when the pack terms change", async () => {
    const database = db();
    insertVersion(database, { effectiveFrom: AT, priceCents: null });
    const updated = await updateTopupPack(
      database,
      "topup_100",
      { creditMicros: 150_000_000 },
      LATER,
      ACTOR,
    );
    expect(updated?.creditMicros).toBe(150_000_000);
    expect(versionRows(database)).toHaveLength(1);
    expect(await updateTopupPack(database, "ghost", { name: "x" }, LATER, ACTOR)).toBeNull();
  });

  test("a stale-read race throws a conflict and writes neither snapshot nor audit", async () => {
    const database = db();
    insertVersion(database, { effectiveFrom: AT, priceCents: 1000 });
    let raced = false;
    const racingDb = {
      prepare: database.prepare.bind(database),
      async batch(statements: Parameters<TestD1["batch"]>[0]) {
        if (!raced) {
          raced = true;
          await updateTopupPack(
            database,
            "topup_100",
            { creditMicros: 130_000_000 },
            MARCH,
            "winner",
          );
        }
        return database.batch(statements);
      },
    };
    await expect(
      updateTopupPack(
        racingDb,
        "topup_100",
        { creditMicros: 120_000_000 },
        LATER,
        "loser",
      ),
    ).rejects.toBeInstanceOf(TopupPackConflictError);

    expect(await readTopupPack(database, "topup_100")).toMatchObject({
      creditMicros: 130_000_000,
      updatedAt: MARCH,
    });
    expect(versionRows(database)).toEqual([
      {
        id: `topup_100:${AT}`,
        pack_id: "topup_100",
        effective_from: AT,
        price_cents: 1000,
        credit_micros: 100_000_000,
        max_quantity: 10,
      },
      {
        id: `topup_100:${MARCH}`,
        pack_id: "topup_100",
        effective_from: MARCH,
        price_cents: 1000,
        credit_micros: 130_000_000,
        max_quantity: 10,
      },
    ]);
    expect(
      database.raw
        .query("SELECT actor_login, action, target_id FROM platform_audit_events")
        .all(),
    ).toEqual([{ actor_login: "winner", action: "topup_pack.update", target_id: "topup_100" }]);
  });

  test("a second update at the same instant throws a conflict without writing", async () => {
    const database = db();
    insertVersion(database, { effectiveFrom: AT, priceCents: 1000 });
    await updateTopupPack(database, "topup_100", { creditMicros: 120_000_000 }, LATER, ACTOR);
    await expect(
      updateTopupPack(database, "topup_100", { maxQuantity: 5 }, LATER, ACTOR),
    ).rejects.toBeInstanceOf(TopupPackConflictError);
    expect(versionRows(database)).toHaveLength(2);
    expect(
      (database.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get() as { n: number }).n,
    ).toBe(1);
    expect(await readTopupPack(database, "topup_100")).toMatchObject({
      creditMicros: 120_000_000,
      maxQuantity: 10,
      updatedAt: LATER,
    });
  });

  test("updating terms with a historical purchase keeps prior snapshot and purchase untouched", async () => {
    const database = db();
    insertVersion(database, { effectiveFrom: AT, priceCents: 1000 });
    database.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-1', 'ws-1', 'WS', NULL, ?, NULL)",
      )
      .run(AT);
    database.raw
      .prepare(
         `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('top_up:ws-1:purchase-1', 'ws-1', 'top_up', 100000000, 100000000, NULL, 1, NULL, 'purchase-1', ?)`,
      )
      .run(AT);
    database.raw
      .prepare(
        `INSERT INTO billing_topup_purchases (
           workspace_id, purchase_ref, lot_id, pack_id, pack_version_id, quantity,
           amount_cents, refunded_cents, purchased_at, created_at, updated_at
         ) VALUES ('ws-1', 'purchase-1', 'top_up:ws-1:purchase-1', 'topup_100', ?, 1, 1000, 0, ?, ?, ?)`,
      )
      .run(`topup_100:${AT}`, AT, AT, AT);
    const versionsBefore = versionRows(database);
    const purchaseBefore = database.raw.query("SELECT * FROM billing_topup_purchases").all();

    await updateTopupPack(database, "topup_100", { maxQuantity: 5 }, LATER, ACTOR);

    expect(database.raw.query("SELECT * FROM billing_topup_purchases").all()).toEqual(purchaseBefore);
    expect(versionRows(database).slice(0, versionsBefore.length)).toEqual(versionsBefore);
    expect(versionRows(database).at(-1)).toEqual({
      id: `topup_100:${LATER}`,
      pack_id: "topup_100",
      effective_from: LATER,
      price_cents: 1000,
      credit_micros: 100_000_000,
      max_quantity: 5,
    });
  });

  test("computeTopupGrantMicros multiplies exactly and refuses unsafe values", () => {
    expect(computeTopupGrantMicros(100_000_000, 3)).toBe(300_000_000);
    expect(() => computeTopupGrantMicros(Number.MAX_SAFE_INTEGER, 2)).toThrow(
      /safe integer/i,
    );
    expect(() => computeTopupGrantMicros(100_000_000, 0)).toThrow(/quantity/i);
    expect(() => computeTopupGrantMicros(100_000_000, 1.5)).toThrow(/quantity/i);
    expect(() => computeTopupGrantMicros(0, 1)).toThrow(/creditMicros/i);
  });

  test("computeTopupRevokeMicros rounds up proportionally, caps at remaining and refuses invalid inputs", () => {
    expect(computeTopupRevokeMicros(200_000_000, 500, 2000)).toBe(50_000_000);
    expect(computeTopupRevokeMicros(100, 1, 3)).toBe(34);
    expect(computeTopupRevokeMicros(100, 5, 1)).toBe(100);
    expect(computeTopupRevokeMicros(0, 1, 1)).toBe(0);
    expect(() => computeTopupRevokeMicros(-1, 1, 1)).toThrow(/remainingMicros/i);
    expect(() => computeTopupRevokeMicros(100, 0, 1)).toThrow(/deltaCents/i);
    expect(() => computeTopupRevokeMicros(100, 1, 0)).toThrow(/remainingValueCents/i);
  });
});
