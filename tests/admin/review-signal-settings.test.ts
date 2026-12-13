/**
 * The review-result signal sender settings (architecture §4.5): five operator
 * keys, their documented defaults and ranges, the degraded-read contract, and
 * the audited one-batch write.
 *
 * The two properties that matter: a broken or untrusted read must answer the
 * defaults with the backfill OFF (never widen a retry bound, never authorize a
 * window), and an unsafe window (a lone end, an unreadable instant, a start
 * after its end) must never reach the table.
 */
import { describe, expect, test } from "bun:test";
import {
  REVIEW_SIGNAL_ATTEMPTS_DEFAULT,
  REVIEW_SIGNAL_ATTEMPTS_KEY,
  REVIEW_SIGNAL_ATTEMPTS_MAX,
  REVIEW_SIGNAL_ATTEMPTS_MIN,
  REVIEW_SIGNAL_BACKFILL_FROM_KEY,
  REVIEW_SIGNAL_BACKFILL_TO_KEY,
  REVIEW_SIGNAL_OUTBOX_DEFAULT,
  REVIEW_SIGNAL_OUTBOX_KEY,
  REVIEW_SIGNAL_OUTBOX_MAX,
  REVIEW_SIGNAL_OUTBOX_MIN,
  REVIEW_SIGNAL_RETRY_DEFAULT,
  REVIEW_SIGNAL_RETRY_KEY,
  REVIEW_SIGNAL_RETRY_MAX,
  REVIEW_SIGNAL_RETRY_MIN,
  RuntimeConfigError,
  getReviewSignalSettings,
  parseReviewSignalSettings,
  setReviewSignalSettings,
  type ReviewSignalValues,
} from "../../src/dashboard/runtime-config-store";
import { REVIEW_SIGNAL_DEFAULT_SETTINGS } from "../../src/worker/review-signals";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const DEFAULTS = {
  retryMs: REVIEW_SIGNAL_RETRY_DEFAULT,
  maxAttempts: REVIEW_SIGNAL_ATTEMPTS_DEFAULT,
  outboxCap: REVIEW_SIGNAL_OUTBOX_DEFAULT,
  backfillFrom: null,
  backfillTo: null,
};

const ACCEPTED: ReviewSignalValues = {
  retryMs: 120_000,
  maxAttempts: 5,
  outboxCap: 25,
  backfillFrom: "2026-12-01T00:00:00.000Z",
  backfillTo: "2026-12-08T00:00:00.000Z",
};

function settingsOf(entries: Array<[string, unknown]>): Map<string, unknown> {
  return new Map(entries);
}

function store(db: TestD1, key: string, value: string): void {
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value, new Date().toISOString());
}

function storedRows(db: TestD1): Array<{ key: string; value: string }> {
  return db.raw
    .prepare("SELECT key, value FROM review_runtime_settings ORDER BY key")
    .all() as Array<{ key: string; value: string }>;
}

function auditRows(db: TestD1): Array<{ action: string; target_id: string; detail_json: string }> {
  return db.raw
    .prepare("SELECT action, target_id, detail_json FROM platform_audit_events ORDER BY rowid")
    .all() as Array<{ action: string; target_id: string; detail_json: string }>;
}

describe("parseReviewSignalSettings", () => {
  test("absent rows are the documented defaults, not a degradation", () => {
    expect(parseReviewSignalSettings(new Map())).toEqual({ ...DEFAULTS, degraded: false });
  });

  test("the store defaults and the sender's fallback cannot drift apart", () => {
    expect(REVIEW_SIGNAL_RETRY_DEFAULT).toBe(REVIEW_SIGNAL_DEFAULT_SETTINGS.retryMs);
    expect(REVIEW_SIGNAL_ATTEMPTS_DEFAULT).toBe(REVIEW_SIGNAL_DEFAULT_SETTINGS.maxAttempts);
    expect(REVIEW_SIGNAL_OUTBOX_DEFAULT).toBe(REVIEW_SIGNAL_DEFAULT_SETTINGS.outboxCap);
  });

  test("both range boundaries parse", () => {
    const low = parseReviewSignalSettings(
      settingsOf([
        [REVIEW_SIGNAL_RETRY_KEY, String(REVIEW_SIGNAL_RETRY_MIN)],
        [REVIEW_SIGNAL_ATTEMPTS_KEY, String(REVIEW_SIGNAL_ATTEMPTS_MIN)],
        [REVIEW_SIGNAL_OUTBOX_KEY, String(REVIEW_SIGNAL_OUTBOX_MIN)],
      ]),
    );
    expect(low).toMatchObject({
      retryMs: REVIEW_SIGNAL_RETRY_MIN,
      maxAttempts: REVIEW_SIGNAL_ATTEMPTS_MIN,
      outboxCap: REVIEW_SIGNAL_OUTBOX_MIN,
      degraded: false,
    });
    const high = parseReviewSignalSettings(
      settingsOf([
        [REVIEW_SIGNAL_RETRY_KEY, String(REVIEW_SIGNAL_RETRY_MAX)],
        [REVIEW_SIGNAL_ATTEMPTS_KEY, String(REVIEW_SIGNAL_ATTEMPTS_MAX)],
        [REVIEW_SIGNAL_OUTBOX_KEY, String(REVIEW_SIGNAL_OUTBOX_MAX)],
      ]),
    );
    expect(high).toMatchObject({
      retryMs: REVIEW_SIGNAL_RETRY_MAX,
      maxAttempts: REVIEW_SIGNAL_ATTEMPTS_MAX,
      outboxCap: REVIEW_SIGNAL_OUTBOX_MAX,
      degraded: false,
    });
  });

  test("an out-of-range or unreadable number answers ALL defaults, degraded", () => {
    const cases: Array<[string, unknown]> = [
      [REVIEW_SIGNAL_RETRY_KEY, String(REVIEW_SIGNAL_RETRY_MIN - 1)],
      [REVIEW_SIGNAL_RETRY_KEY, String(REVIEW_SIGNAL_RETRY_MAX + 1)],
      [REVIEW_SIGNAL_RETRY_KEY, "soon"],
      [REVIEW_SIGNAL_ATTEMPTS_KEY, "0"],
      [REVIEW_SIGNAL_ATTEMPTS_KEY, String(REVIEW_SIGNAL_ATTEMPTS_MAX + 1)],
      [REVIEW_SIGNAL_ATTEMPTS_KEY, "8.5"],
      [REVIEW_SIGNAL_OUTBOX_KEY, "0"],
      [REVIEW_SIGNAL_OUTBOX_KEY, String(REVIEW_SIGNAL_OUTBOX_MAX + 1)],
      [REVIEW_SIGNAL_OUTBOX_KEY, ""],
    ];
    for (const [key, value] of cases) {
      expect(parseReviewSignalSettings(settingsOf([[key, value]]))).toEqual({ ...DEFAULTS, degraded: true });
    }
  });

  test("a selected field the read could not supply is a degradation", () => {
    expect(parseReviewSignalSettings(settingsOf([[REVIEW_SIGNAL_RETRY_KEY, undefined]]))).toEqual({
      ...DEFAULTS,
      degraded: true,
    });
  });

  test("a window normalizes both bounds to one UTC form", () => {
    const parsed = parseReviewSignalSettings(
      settingsOf([
        [REVIEW_SIGNAL_BACKFILL_FROM_KEY, "2026-12-01T10:00:00+02:00"],
        [REVIEW_SIGNAL_BACKFILL_TO_KEY, "2026-12-08T00:00:00Z"],
      ]),
    );
    expect(parsed).toMatchObject({
      backfillFrom: "2026-12-01T08:00:00.000Z",
      backfillTo: "2026-12-08T00:00:00.000Z",
      degraded: false,
    });
  });

  test("a lone end, an unreadable instant or an inverted window turns the backfill OFF, degraded", () => {
    const cases: Array<Array<[string, unknown]>> = [
      [[REVIEW_SIGNAL_BACKFILL_FROM_KEY, "2026-12-01T00:00:00.000Z"]],
      [[REVIEW_SIGNAL_BACKFILL_TO_KEY, "2026-12-08T00:00:00.000Z"]],
      [
        [REVIEW_SIGNAL_BACKFILL_FROM_KEY, "2026-12-01T00:00:00.000Z"],
        [REVIEW_SIGNAL_BACKFILL_TO_KEY, "next week"],
      ],
      [
        [REVIEW_SIGNAL_BACKFILL_FROM_KEY, "2026-12-09T00:00:00.000Z"],
        [REVIEW_SIGNAL_BACKFILL_TO_KEY, "2026-12-08T00:00:00.000Z"],
      ],
    ];
    for (const entries of cases) {
      expect(parseReviewSignalSettings(settingsOf(entries))).toEqual({ ...DEFAULTS, degraded: true });
    }
  });

  test("a failed read degrades the whole group", () => {
    expect(parseReviewSignalSettings(null)).toEqual({ ...DEFAULTS, degraded: true });
  });
});

describe("getReviewSignalSettings", () => {
  test("reads all five keys in one statement", async () => {
    const db = createMigratedTestD1();
    let prepares = 0;
    const wrapped = {
      ...db,
      prepare(query: string) {
        prepares += 1;
        return db.prepare(query);
      },
    } as TestD1;

    expect(await getReviewSignalSettings(wrapped as never)).toEqual({ ...DEFAULTS, degraded: false });
    expect(prepares).toBe(1);
  });

  test("stored rows answer their effective values", async () => {
    const db = createMigratedTestD1();
    store(db, REVIEW_SIGNAL_RETRY_KEY, "90000");
    store(db, REVIEW_SIGNAL_ATTEMPTS_KEY, "6");
    store(db, REVIEW_SIGNAL_OUTBOX_KEY, "80");
    store(db, REVIEW_SIGNAL_BACKFILL_FROM_KEY, "2026-12-01T00:00:00.000Z");
    store(db, REVIEW_SIGNAL_BACKFILL_TO_KEY, "2026-12-08T00:00:00.000Z");

    expect(await getReviewSignalSettings(db as never)).toEqual({
      retryMs: 90_000,
      maxAttempts: 6,
      outboxCap: 80,
      backfillFrom: "2026-12-01T00:00:00.000Z",
      backfillTo: "2026-12-08T00:00:00.000Z",
      degraded: false,
    });
  });

  test("a read fault answers the defaults, degraded — never a throw", async () => {
    const broken = {
      prepare() {
        throw new Error("D1 unavailable");
      },
      batch: async () => [],
    } as never;
    expect(await getReviewSignalSettings(broken)).toEqual({ ...DEFAULTS, degraded: true });
  });
});

describe("setReviewSignalSettings", () => {
  test("one accepted group stores five rows and audits before/after in one batch", async () => {
    const db = createMigratedTestD1();
    store(db, REVIEW_SIGNAL_RETRY_KEY, "60000");
    store(db, REVIEW_SIGNAL_ATTEMPTS_KEY, "8");
    store(db, REVIEW_SIGNAL_OUTBOX_KEY, "50");

    expect(await setReviewSignalSettings(db as never, ACCEPTED, "operator")).toEqual(ACCEPTED);

    expect(storedRows(db)).toEqual([
      { key: REVIEW_SIGNAL_BACKFILL_FROM_KEY, value: ACCEPTED.backfillFrom! },
      { key: REVIEW_SIGNAL_BACKFILL_TO_KEY, value: ACCEPTED.backfillTo! },
      { key: REVIEW_SIGNAL_ATTEMPTS_KEY, value: "5" },
      { key: REVIEW_SIGNAL_OUTBOX_KEY, value: "25" },
      { key: REVIEW_SIGNAL_RETRY_KEY, value: "120000" },
    ]);
    const [audit] = auditRows(db);
    expect(audit).toMatchObject({ action: "runtime.review_signal.set", target_id: "review.signal.outbox" });
    expect(JSON.parse(audit!.detail_json)).toEqual({
      before: { retryMs: 60000, maxAttempts: 8, outboxCap: 50, backfillFrom: null, backfillTo: null },
      after: {
        retryMs: 120_000,
        maxAttempts: 5,
        outboxCap: 25,
        backfillFrom: ACCEPTED.backfillFrom,
        backfillTo: ACCEPTED.backfillTo,
      },
    });
    expect(await getReviewSignalSettings(db as never)).toEqual({ ...ACCEPTED, degraded: false });
  });

  test("clearing both instants deletes the window rows", async () => {
    const db = createMigratedTestD1();
    await setReviewSignalSettings(db as never, ACCEPTED, "operator");

    await setReviewSignalSettings(db as never, { ...ACCEPTED, backfillFrom: null, backfillTo: null }, "operator");

    expect(storedRows(db).map((row) => row.key)).toEqual([
      REVIEW_SIGNAL_ATTEMPTS_KEY,
      REVIEW_SIGNAL_OUTBOX_KEY,
      REVIEW_SIGNAL_RETRY_KEY,
    ]);
    const settings = await getReviewSignalSettings(db as never);
    expect(settings).toMatchObject({ backfillFrom: null, backfillTo: null, degraded: false });
  });

  test("an unsafe group is refused wholly: no row, no audit", async () => {
    const cases: Array<Partial<ReviewSignalValues>> = [
      { retryMs: REVIEW_SIGNAL_RETRY_MIN - 1 },
      { retryMs: REVIEW_SIGNAL_RETRY_MAX + 1 },
      { maxAttempts: 0 },
      { maxAttempts: REVIEW_SIGNAL_ATTEMPTS_MAX + 1 },
      { outboxCap: 0 },
      { outboxCap: REVIEW_SIGNAL_OUTBOX_MAX + 1 },
      { outboxCap: 2.5 },
      { backfillFrom: "tomorrow" },
      { backfillTo: "2026-13-01T00:00:00Z" },
      { backfillFrom: null },
      { backfillTo: null },
      { backfillFrom: "2026-12-09T00:00:00.000Z", backfillTo: "2026-12-08T00:00:00.000Z" },
    ];
    for (const overrides of cases) {
      const db = createMigratedTestD1();
      await expect(
        setReviewSignalSettings(db as never, { ...ACCEPTED, ...overrides }, "operator"),
      ).rejects.toBeInstanceOf(RuntimeConfigError);
      expect(storedRows(db), JSON.stringify(overrides)).toEqual([]);
      expect(auditRows(db), JSON.stringify(overrides)).toEqual([]);
    }
  });
});
