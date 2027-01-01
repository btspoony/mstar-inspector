/**
 * The review signal outbox on a REAL local D1 (Miniflare/workerd), not
 * bun:sqlite: this is the proof of record for architecture §4.3 / A-1.
 *
 * The triggers run inside the statement that settles a review, so D1 must
 * accept the whole body — scalar subqueries over `review_failures`,
 * `json_extract` on `payload_json`, `instr`, `julianday` arithmetic, and an
 * insert into another table — and it must not raise for any row the real
 * writers produce. `openBillingDb` is the suite's existing "fresh Miniflare D1
 * migrated by the real chain" fixture; applying the chain also proves migration
 * `0167` is accepted by D1, trigger bodies included.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Database } from "@cloudflare/workers-types";
import { REVIEW_HALT_CODES } from "../../src/contracts/failure-codes";
import { buildReviewSignalBody } from "../../src/contracts/review-signal";
import { backfillReviewSignals } from "../../src/worker/review-signals";
import {
  deadLetterSettlement,
  landAdoptionExpiryFailure,
  markAttemptSettled,
} from "../../src/store/review-route-store";
import type { D1Like } from "../../src/store/types";
import { openBillingDb } from "./peer-server";

const OWNER = "Acme";
const REPO = "Widgets";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const CREATED_MS = 1_760_000_000_000;
const SETTLED_MS = CREATED_MS + 43_000;

const PAYLOAD = JSON.stringify({
  installation_id: 123,
  owner: OWNER,
  repo: REPO,
  pr_number: 7,
  head_sha: HEAD,
  action: "created",
  triggered_by: "pull_request",
  botRef: { appId: "app", botId: "bot" },
  targetId: "target",
});

type OutboxRow = {
  event_id: string;
  kind: string;
  cause: string | null;
  stage: string | null;
  app_version: string;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  occurred_ms: number;
  recorded_ms: number;
  settlement: string;
  origin: string;
  state: string;
  created_ms: number;
  attempts: number;
};

let disposeDb: (() => Promise<void>) | null = null;

// Each test opens a fresh Miniflare D1 and replays all migrations; the 5s bun
// default is too tight when CI shards start several Miniflare instances at once.
setDefaultTimeout(30_000);

afterEach(async () => {
  const dispose = disposeDb;
  disposeDb = null;
  await dispose?.();
});

async function migratedDb(): Promise<D1Database> {
  // Release the previous Miniflare before booting the next one so a test never
  // keeps two workers alive at once.
  const previous = disposeDb;
  disposeDb = null;
  await previous?.();
  const opened = await openBillingDb();
  disposeDb = opened.dispose;
  return opened.db;
}

async function outbox(db: D1Database): Promise<OutboxRow[]> {
  const { results } = await db.prepare("SELECT * FROM review_signal_outbox ORDER BY event_id").all<OutboxRow>();
  return results;
}

/** One handoff row, as `reserveAttemptHandoff` writes it. */
async function reserve(
  db: D1Database,
  attemptId: string,
  options: { payload?: string; appVersion?: string | null } = {},
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, updated_ms, app_version)
       VALUES (?, ?, ?, 'owed', ?, ?, ?, ?, ?)`,
    )
    .bind(
      `delivery-${attemptId}`,
      attemptId,
      options.payload ?? PAYLOAD,
      CREATED_MS + 3_600_000,
      CREATED_MS,
      CREATED_MS,
      CREATED_MS,
      options.appVersion === undefined ? "1.5.1" : options.appVersion,
    )
    .run();
}

/** One `review_failures` row, as `settlementRecordInsertStatement` writes it. */
async function failureRecord(
  db: D1Database,
  id: string,
  options: { trackId?: string; stage?: string; code?: string | null; headSha?: string } = {},
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO review_failures
         (id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, app_version)
       VALUES (?, 123, ?, ?, 7, ?, ?, 'detail', ?, ?, '1.5.1')`,
    )
    .bind(
      id,
      OWNER,
      REPO,
      options.headSha ?? HEAD,
      options.stage ?? "runner",
      options.code === undefined ? "review.container.lost_after_claim" : options.code,
      options.trackId ?? id,
    )
    .run();
}

function settle(
  db: D1Database,
  attemptId: string,
  effects: string[],
  settledMs: number = SETTLED_MS,
): Promise<unknown> {
  return db
    .prepare(
      `UPDATE review_attempt_handoffs SET settled_effects = ?, settled_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND settled_ms IS NULL AND settlement_dead_letter IS NULL`,
    )
    .bind(JSON.stringify(effects), settledMs, settledMs, attemptId)
    .run();
}

describe("review signal outbox on D1", () => {
  test("the real migration chain applies and registers the three triggers", async () => {
    const db = await migratedDb();
    const { results } = await db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'review_signal_on_%' ORDER BY name`,
      )
      .all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual([
      "review_signal_on_attempt_settled",
      "review_signal_on_settlement_dead_letter",
      "review_signal_on_unowned_failure",
    ]);
  });

  test("a terminal failure settlement writes one self-contained row", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-1");
    await failureRecord(db, "attempt-1");

    await settle(db, "attempt-1", ["failure-row"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: "attempt-1",
      kind: "failure",
      cause: "review.container.lost_after_claim",
      stage: "runner",
      app_version: "1.5.1",
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: HEAD,
      occurred_ms: CREATED_MS,
      recorded_ms: SETTLED_MS,
      settlement: "settled",
      origin: "live",
      state: "pending",
      attempts: 0,
      next_attempt_ms: SETTLED_MS,
      created_ms: SETTLED_MS,
      sent_ms: null,
      last_error: null,
    });
  });

  test("a terminal success is one row with no cause and no head; a skip writes nothing", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-ok", { payload: JSON.stringify({ ...JSON.parse(PAYLOAD), head_sha: null }) });
    await reserve(db, "attempt-skip");

    await settle(db, "attempt-ok", ["publication"]);
    await settle(db, "attempt-skip", ["skip"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: "attempt-ok",
      kind: "success",
      cause: null,
      stage: null,
      head_sha: "",
      settlement: "settled",
    });
  });

  test("the settlement dead letter and the unowned failure row are two distinct shapes", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-dead", { appVersion: null });
    await failureRecord(db, "attempt-dead");
    await failureRecord(db, "quota:comment:target:41", {
      trackId: `acme/widgets#7@${HEAD}`,
      stage: "pipeline",
      code: "review.delivery.quota_exhausted",
      headSha: "",
    });

    await db
      .prepare(
        `UPDATE review_attempt_handoffs SET settlement_dead_letter = 'claim-stamp-unowned', updated_ms = ?
          WHERE attempt_id = 'attempt-dead'`,
      )
      .bind(CREATED_MS)
      .run();

    const written = await outbox(db);
    expect(written.map((row) => [row.event_id, row.settlement, row.app_version, row.cause])).toEqual([
      ["attempt-dead", "dead-lettered", "unknown", "review.container.lost_after_claim"],
      ["rf:quota:comment:target:41", "unowned", "1.5.1", "review.delivery.quota_exhausted"],
    ]);
  });

  test("an attempt-owned failure row and a maintenance_deferred row write no unowned signal", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-owned");

    // The settlement record, its `<attemptId>:recheck` sub-row, and a deferred row.
    await failureRecord(db, "attempt-owned");
    await failureRecord(db, "attempt-owned:recheck", { trackId: "attempt-owned", stage: "recheck" });
    await failureRecord(db, "deferred:comment:target:42", { stage: "maintenance_deferred" });

    expect(await outbox(db)).toEqual([]);
  });

  test("a payload with no owner/repo/pr_number writes a refused-by-sender row instead of failing", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-malformed", { payload: "{}" });

    await settle(db, "attempt-malformed", ["failure-row"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ owner: "", repo: "", pr_number: 0, head_sha: "", cause: null });
  });

  test("the triggers run inside a D1 batch: record + mark settle in one step", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-batch");

    const settled = await db.batch([
      db
        .prepare(
          `INSERT INTO review_failures
             (id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, app_version)
           VALUES ('attempt-batch', 123, ?, ?, 7, ?, 'pipeline', 'detail', 'review.output.invalid', 'attempt-batch', '1.5.1')`,
        )
        .bind(OWNER, REPO, HEAD),
      db
        .prepare(
          `UPDATE review_attempt_handoffs SET settled_effects = '["failure-row"]', settled_ms = ?, updated_ms = ?
            WHERE attempt_id = 'attempt-batch' AND settled_ms IS NULL`,
        )
        .bind(SETTLED_MS, SETTLED_MS),
    ]);

    // D1's `meta.changes` counts the trigger's insert too, so it is 2 for this
    // mark, never 1 — the durable evidence is the row, not the count.
    expect(settled[1]?.meta.changes).toBeGreaterThanOrEqual(1);
    expect((await outbox(db))[0]).toMatchObject({ event_id: "attempt-batch", cause: "review.output.invalid" });
  });
});

/**
 * The receipts the settlement writers return.
 *
 * D1's `meta.changes` is "the number of changes made to the database", so a
 * one-row `UPDATE` whose `AFTER UPDATE` trigger inserts one outbox row reports
 * 2 — while bun:sqlite reports 1. A function that reads an exact count
 * therefore reports a completed settlement as a miss on the engine it runs on.
 * These regressions pin the RETURNING-based receipts the three writers now use:
 * true when their guarded write landed, false when it did not.
 */
describe("settlement write receipts on D1 (0167 regression)", () => {
  const CHANGED_MS = SETTLED_MS + 60_000;

  test("markAttemptSettled answers the mark, not the trigger-inflated count", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-mark");

    expect(
      await markAttemptSettled(
        db as unknown as D1Like,
        "delivery-attempt-mark",
        ["publication"],
        ["publication"],
        SETTLED_MS,
      ),
    ).toBe(true);
    const marked = await db
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = 'attempt-mark'")
      .first<{ settled_ms: number | null }>();
    expect(marked?.settled_ms).toBe(SETTLED_MS);
    // The write point is real: the same statement fired the outbox trigger.
    expect(await outbox(db)).toHaveLength(1);

    // A replayed pass matches no open row, and an incomplete required set does
    // not complete the mark — both are false, and neither writes a second row.
    expect(
      await markAttemptSettled(
        db as unknown as D1Like,
        "delivery-attempt-mark",
        ["publication"],
        ["publication"],
        CHANGED_MS,
      ),
    ).toBe(false);
    await reserve(db, "attempt-incomplete");
    expect(
      await markAttemptSettled(
        db as unknown as D1Like,
        "delivery-attempt-incomplete",
        ["failure-row"],
        ["failure-row", "claim-stamp"],
        SETTLED_MS,
      ),
    ).toBe(false);
    expect(await outbox(db)).toHaveLength(1);
  });

  test("deadLetterSettlement returns its arm only when the guarded move landed", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-dead");
    await failureRecord(db, "attempt-dead");
    const nowMs = Date.now();

    expect(
      await deadLetterSettlement(
        db as unknown as D1Like,
        { attemptId: "attempt-dead", landed: ["failure-row"], owned: false },
        nowMs,
      ),
    ).toBe("claim-stamp-unowned");

    // The row now names its disposition, so the same guarded UPDATE cannot land
    // again: the receipt is the absent RETURNING row, not a count.
    expect(
      await deadLetterSettlement(
        db as unknown as D1Like,
        { attemptId: "attempt-dead", landed: ["failure-row"], owned: false },
        nowMs,
      ),
    ).toBeNull();
    expect(await outbox(db)).toHaveLength(1);
  });

  test("landAdoptionExpiryFailure reports its mark from the batch's RETURNING row", async () => {
    const db = await migratedDb();
    const token = CREATED_MS + 900_000;
    await reserve(db, "attempt-adoption", {
      payload: JSON.stringify({ ...JSON.parse(PAYLOAD), head_sha: null }),
    });
    await db
      .prepare(
        `UPDATE review_attempt_handoffs
            SET workflow_input_json = '{"prepared":{}}', adoption_next_attempt_ms = ?,
                adoption_fence = ?, deadline_ms = ?
          WHERE attempt_id = 'attempt-adoption'`,
      )
      .bind(token, JSON.stringify({ owner: "adoption", until: token }), CREATED_MS)
      .run();
    await db
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES ('attempt-adoption', 'persisted', 1, 2, 3, '{"run":{}}', 'persisted')`,
      )
      .run();

    const failure = {
      // No target row exists in this fixture; the column is nullable.
      target_id: null as unknown as string,
      installation_id: 123,
      owner: OWNER,
      repo: REPO,
      pr_number: 7,
      head_sha: "",
      stage: "pipeline" as const,
      code: "review.publish.deadline_spent" as const,
      message: "the adoption window closed",
      error: "the adoption window closed before a publication existed",
      id: "attempt-adoption",
      trackId: "attempt-adoption",
    };

    // A token that is not the row's claim writes nothing at all.
    expect(
      await landAdoptionExpiryFailure(db as unknown as D1Like, {
        attemptId: "attempt-adoption",
        failure,
        expectedNextAttemptMs: token + 1,
        nowMs: Date.now(),
      }),
    ).toEqual({ inserted: false, marked: false });

    // The payload carries no head, so `failure-row` is the whole required set:
    // the record lands and the settle-once mark completes — 2 changes on D1,
    // one RETURNING row.
    expect(
      await landAdoptionExpiryFailure(db as unknown as D1Like, {
        attemptId: "attempt-adoption",
        failure,
        expectedNextAttemptMs: token,
        nowMs: Date.now(),
      }),
    ).toEqual({ inserted: true, marked: true });
    const marked = await db
      .prepare("SELECT settled_ms FROM review_attempt_handoffs WHERE attempt_id = 'attempt-adoption'")
      .first<{ settled_ms: number | null }>();
    expect(marked?.settled_ms).toEqual(expect.any(Number));

    // A second pass has no receipt of its own: the record exists and the row is
    // settled, so neither the insert nor the mark can land.
    expect(
      await landAdoptionExpiryFailure(db as unknown as D1Like, {
        attemptId: "attempt-adoption",
        failure,
        expectedNextAttemptMs: token,
        nowMs: Date.now(),
      }),
    ).toEqual({ inserted: false, marked: false });
  });
});


/**
 * The review-result signal shapes on real D1: a parse-degraded publication is a
 * failure, a publication-only dead letter carries the closed fallback cause, a
 * publication-only success ignores non-fatal attribution rows, and the three
 * backfill statements run against workerd's SQLite with the same exclusions.
 * See docs/specs/architecture/review-result-signals.md.
 */
describe("review-result signal shapes on D1", () => {
  function postable(row: OutboxRow): boolean {
    return "body" in buildReviewSignalBody(row);
  }

  test("a parse-degraded publication settles as a FAILURE the sender can post", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-degraded");
    await failureRecord(db, "attempt-degraded:parse", {
      trackId: "attempt-degraded",
      stage: "parse",
      code: "review.output.invalid",
    });

    await settle(db, "attempt-degraded", ["publication"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      kind: "failure",
      cause: "review.output.invalid",
      stage: "parse",
      settlement: "settled",
    });
    expect(postable(written[0]!)).toBe(true);
  });

  test("a publication-only dead letter falls back to the closed cause and posts", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-dead-orphan");

    await db
      .prepare(
        `UPDATE review_attempt_handoffs SET settlement_dead_letter = 'claim-stamp-unowned', updated_ms = ?
          WHERE attempt_id = 'attempt-dead-orphan'`,
      )
      .bind(CREATED_MS)
      .run();

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      kind: "failure",
      cause: "review.internal.unclassified",
      stage: null,
      settlement: "dead-lettered",
    });
    expect(written[0]!.recorded_ms).toBeGreaterThanOrEqual(written[0]!.occurred_ms);
    expect(postable(written[0]!)).toBe(true);
  });

  test("a publication-only success ignores a non-fatal attribution row", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-clean");
    await failureRecord(db, "usage:1", {
      trackId: "attempt-clean",
      stage: "usage",
      code: "review.metering.unrecorded",
    });

    await settle(db, "attempt-clean", ["publication"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ kind: "success", cause: null, stage: null, head_sha: "" });
    expect(postable(written[0]!)).toBe(true);
  });

  test("the backfill runs on D1: unknown version, parse evidence as failure, success exclusion", async () => {
    const db = await migratedDb();
    const fromMs = Date.parse("2026-12-01T00:00:00.000Z");
    const toMs = Date.parse("2026-12-08T00:00:00.000Z");
    const settledAt = fromMs + 60_000;

    // Historical handoffs: settled at INSERT time, so no trigger captured them.
    const insertSettled = async (attemptId: string, effects: string[], prNumber: number): Promise<void> => {
      await db
        .prepare(
          `INSERT INTO review_attempt_handoffs
             (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, settled_ms, settled_effects)
           VALUES (?, ?, ?, 'created', ?, ?, ?, ?)`,
        )
        .bind(
          `delivery-${attemptId}`,
          attemptId,
          JSON.stringify({ ...JSON.parse(PAYLOAD), pr_number: prNumber }),
          settledAt - 60_000,
          settledAt,
          settledAt,
          JSON.stringify(effects),
        )
        .run();
    };
    await insertSettled("hist-failure", ["failure-row"], 7);
    await failureRecord(db, "hist-failure");
    await insertSettled("hist-parse", ["publication"], 7);
    await failureRecord(db, "hist-parse:parse", { trackId: "hist-parse", stage: "parse", code: "review.output.invalid" });
    await insertSettled("hist-success", ["publication"], 8);
    await insertSettled("hist-pr8-failure", ["failure-row"], 8);
    await failureRecord(db, "hist-pr8-failure");

    const counts = await backfillReviewSignals(
      db as unknown as D1Like,
      { fromMs, toMs, cap: 50 },
      { warn: () => {} },
    );

    expect(counts).toEqual({ settled_failures: 3, successes: 1, unowned_failures: 0 });
    const written = await outbox(db);
    expect(written.map((row) => [row.event_id, row.kind, row.origin, row.app_version])).toEqual([
      ["hist-failure", "failure", "backfill", "unknown"],
      ["hist-parse", "failure", "backfill", "unknown"],
      ["hist-pr8-failure", "failure", "backfill", "unknown"],
      ["hist-success", "success", "backfill", "unknown"],
    ]);
    expect(written.find((row) => row.event_id === "hist-parse")).toMatchObject({
      cause: "review.output.invalid",
      stage: "parse",
    });
  });
});

/**
 * 0171: deliberate halt codes stay out of the outbox on every write point,
 * while the durable `review_failures` rows remain visible.
 */
describe("halt-code suppression on D1 (0171)", () => {
  const MIGRATION_0171 = readFileSync(
    join(import.meta.dir, "../../migrations/0171_review_signal_outbox_halt_codes.sql"),
    "utf8",
  );
  const UPDATE_SQL = MIGRATION_0171.match(/UPDATE review_signal_outbox[\s\S]*?;/)?.[0];

  test("every halt code writes no outbox row from an unowned failure or a settled/dead-lettered attempt", async () => {
    const db = await migratedDb();
    for (const [index, code] of REVIEW_HALT_CODES.entries()) {
      await failureRecord(db, `halt-unowned-${index}`, { code });

      await reserve(db, `halt-settled-${index}`);
      await failureRecord(db, `halt-settled-${index}`, { code });
      await settle(db, `halt-settled-${index}`, ["failure-row"]);

      await reserve(db, `halt-dead-${index}`);
      await failureRecord(db, `halt-dead-${index}`, { code });
      await db
        .prepare(
          `UPDATE review_attempt_handoffs SET settlement_dead_letter = 'claim-stamp-unowned', updated_ms = ?
            WHERE attempt_id = ?`,
        )
        .bind(CREATED_MS, `halt-dead-${index}`)
        .run();
    }

    expect(await outbox(db)).toEqual([]);
    const { results } = await db
      .prepare("SELECT error_code FROM review_failures WHERE error_code IN (?, ?, ?)")
      .bind(...REVIEW_HALT_CODES)
      .all<{ error_code: string }>();
    expect(results).toHaveLength(REVIEW_HALT_CODES.length * 3);
  });

  test("a non-halt failure code still writes one unowned outbox row", async () => {
    const db = await migratedDb();
    await failureRecord(db, "control-unowned", { code: "review.delivery.quota_exhausted" });

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: "rf:control-unowned",
      kind: "failure",
      cause: "review.delivery.quota_exhausted",
      settlement: "unowned",
      state: "pending",
    });
  });

  test("0171 drains a pending halt row to failed/halt-code-suppressed without deleting it", async () => {
    expect(UPDATE_SQL).toBeDefined();
    const db = await migratedDb();
    const insert = db.prepare(
      `INSERT INTO review_signal_outbox
         (event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
          occurred_ms, recorded_ms, settlement, state, attempts, next_attempt_ms, created_ms, sent_ms, last_error)
       VALUES (?, 'failure', ?, 'pipeline', '1.5.1', 'acme', 'widgets', 7, '', 1, 2, 'unowned',
               'pending', 0, 1, 1, 999, NULL)`,
    );
    for (const [index, code] of REVIEW_HALT_CODES.entries()) {
      await insert.bind(`rf:pre-${index}`, code).run();
    }
    await insert.bind("rf:pre-control", "review.delivery.quota_exhausted").run();

    await db.prepare(UPDATE_SQL!).run();

    const { results } = await db
      .prepare("SELECT event_id, cause, state, last_error, sent_ms FROM review_signal_outbox ORDER BY event_id")
      .all<{ event_id: string; cause: string; state: string; last_error: string | null; sent_ms: number | null }>();
    const haltRows = results.filter((row) => row.cause !== "review.delivery.quota_exhausted");
    expect(haltRows).toHaveLength(REVIEW_HALT_CODES.length);
    for (const row of haltRows) {
      expect(row).toMatchObject({ state: "failed", last_error: "halt-code-suppressed", sent_ms: null });
    }
    expect(results.find((row) => row.event_id === "rf:pre-control")).toMatchObject({
      state: "pending",
      last_error: null,
      sent_ms: 999,
    });
  });
});
