import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "./helpers";
import {
  attemptFailureStoryExists,
  containerLossRetryAttachIdOf,
  containerLossRetryIntentOf,
  deadLetterSettlement,
  deliveryKeyOf,
  successorIntentOf,
  hasSettlementAbandonment,
  listIncompleteSettlements,
  markAttemptSettled,
  markRefusalPending,
  settlementAbandonmentStatement,
  settlementRecordInsertStatement,
  LOST_REPLY_FALLBACK_ERROR,
  LOST_REPLY_FALLBACK_SHAPE,
  readAttemptCheckProof,
  readAttemptHandoff,
  readKnownStop,
  readKnownStopForCheck,
  recordKnownStop,
  recordRecheckAttribution,
  recordReviewedHead,
  reserveAttemptHandoff,
  settleAttemptIfDischarged,
  listSettledCleanups,
  claimSettlementCleanup,
  finishSettlementCleanup,
  recordForeignPublication,
} from "../../src/store/review-route-store";
import { createFailureStore, type ReviewFailureInput } from "../../src/store/failure-store";
import { APP_VERSION } from "../../src/version";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import type { ReviewJobPayload } from "../../src/contracts/review-job";

/**
 * The reviewed head's row-state write. The value travels through `json_set`, so
 * its JSON TYPE is what a later reader sees: the handoff reader keeps it only
 * when it is a string. A bare binding is JSON-text-typed on some engines — a
 * digits-only SHA would land as a NUMBER and be dropped, and the quarantining
 * has to hold on every engine, so both shapes are pinned here.
 */
const BOT_ID = "bot-reviewed-head";
const TARGET_ID = `target-${BOT_ID}`;

/** The bot + target the failure row's foreign keys need; one call per database. */
function seedTargetOnce(db: TestD1): void {
  seedBot(db, BOT_ID, 424242);
  seedTarget(db, BOT_ID, { id: TARGET_ID, name: "widgets" });
}

function payloadFor(): ReviewJobPayload {
  return {
    installation_id: 123,
    owner: "acme",
    repo: "widgets",
    pr_number: 7,
    head_sha: null,
    action: "created",
    triggered_by: "issue_comment",
    botRef: { appId: BOT_ID, botId: BOT_ID },
    targetId: TARGET_ID,
  };
}

async function seedHandoff(db: TestD1, attemptId: string): Promise<ReviewJobPayload> {
  const payload = payloadFor();
  await reserveAttemptHandoff(db, {
    deliveryKey: deliveryKeyOf(payload),
    attemptId,
    payload,
    nowMs: 1_000,
    createdMs: 1_000,
    enqueuedMs: 0,
    deadlineMs: 900_000,
  });
  return payload;
}

function storedJsonType(db: TestD1): string {
  const row = db.raw
    .prepare(`SELECT json_type(payload_json, '$.reviewedHeadSha') AS kind FROM review_attempt_handoffs`)
    .get() as { kind: string | null };
  return String(row.kind);
}

describe("settlement cleanup ownership", () => {
  test("cleanup due is selected and cleared only by its exact lease", async () => {
    const db = await createMigratedTestD1();
    seedTargetOnce(db);
    const attemptId = "attempt-cleanup-due";
    await seedHandoff(db, attemptId);
    await createFailureStore(db).record({
      id: attemptId,
      trackId: attemptId,
      target_id: TARGET_ID,
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: "",
      stage: "pipeline",
      code: "review.internal.unclassified",
      message: "test",
      error: "test",
    });
    expect(await settleAttemptIfDischarged(db, { attemptId, landed: ["failure-row"] }, 2_000)).toBe(true);
    const due = await listSettledCleanups(db, { dueBeforeMs: 2_000, limit: 10 });
    expect(due.map((row) => row.attemptId)).toEqual([attemptId]);
    expect(due[0]?.cleanupDueMs).toBe(2_000);
    expect(await claimSettlementCleanup(db, { attemptId, dueMs: 2_000, nextAttemptMs: 3_000, nowMs: 2_000 })).toBe(true);
    expect(await claimSettlementCleanup(db, { attemptId, dueMs: 2_000, nextAttemptMs: 4_000, nowMs: 2_000 })).toBe(false);
    expect(await finishSettlementCleanup(db, { attemptId, expectedDueMs: 3_000, nowMs: 4_000 })).toBe(true);
    expect(await listSettledCleanups(db, { dueBeforeMs: 10_000, limit: 10 })).toEqual([]);
  });
  test("a stale cleanup lease cannot clear the next pass's due instant", async () => {
    const db = await createMigratedTestD1();
    seedTargetOnce(db);
    const attemptId = "attempt-cleanup-unproven";
    await seedHandoff(db, attemptId);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settled_ms = 1_000, cleanup_due_ms = 2_000 WHERE attempt_id = ?")
      .run(attemptId);
    expect(await claimSettlementCleanup(db, { attemptId, dueMs: 2_000, nextAttemptMs: 3_000, nowMs: 2_000 })).toBe(true);
    expect(await finishSettlementCleanup(db, { attemptId, expectedDueMs: 2_000, nowMs: 4_000 })).toBe(false);
    const rows = await listSettledCleanups(db, { dueBeforeMs: 4_000, limit: 10 });
    expect(rows.map((row) => row.attemptId)).toEqual([attemptId]);
    expect(rows[0]?.cleanupDueMs).toBe(3_000);
  });

  test("a foreign journal winner is retained on the losing handoff", async () => {
    const db = await createMigratedTestD1();
    seedTargetOnce(db);
    const attemptId = "attempt-foreign-winner";
    await seedHandoff(db, attemptId);
    await recordForeignPublication(db, { attemptId, publicationId: "publication-winner", nowMs: 2_000 });
    const handoff = await readAttemptHandoff(db, deliveryKeyOf(payloadFor()));
    expect(handoff?.foreignPublicationId).toBe("publication-winner");
  });
});

describe("the reserving build's version (0167)", () => {
  test("the one handoff insert binds APP_VERSION; a redelivery never rewrites it", async () => {
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    await seedHandoff(db, "attempt-version");

    const reserved = db.raw
      .prepare("SELECT app_version FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get("attempt-version") as { app_version: string | null };
    expect(reserved.app_version).toBe(APP_VERSION);

    // A pre-0167 row keeps its NULL: the redelivery's INSERT conflicts and the
    // anchor UPDATE touches the deadline only, so a later build's version never
    // claims an attempt it did not reserve.
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('legacy-key', 'legacy-attempt', '{}', 'owed', 1, 1)`,
      )
      .run();
    await reserveAttemptHandoff(db, {
      deliveryKey: "legacy-key",
      attemptId: "another-attempt",
      payload: payloadFor(),
      nowMs: 2,
      createdMs: 2,
      deadlineMs: 3,
      enqueuedMs: null,
    });
    const legacy = db.raw
      .prepare("SELECT attempt_id, deadline_ms, app_version FROM review_attempt_handoffs WHERE delivery_key = 'legacy-key'")
      .get() as { attempt_id: string; deadline_ms: number; app_version: string | null };
    expect(legacy).toEqual({ attempt_id: "legacy-attempt", deadline_ms: 3, app_version: null });
  });
});

describe("recordReviewedHead row state", () => {
  const HEX_SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  const DIGITS_SHA = "1234567890123456789012345678901234567890";

  for (const [label, sha] of [
    ["a hex SHA", HEX_SHA],
    ["a digits-only SHA", DIGITS_SHA],
  ] as const) {
    test(`${label} round-trips as a JSON string and is read back unchanged`, async () => {
      const db = createMigratedTestD1();
      const payload = await seedHandoff(db, "attempt-reviewed-head");

      expect(await recordReviewedHead(db, { attemptId: "attempt-reviewed-head", headSha: sha, nowMs: 2_000 })).toBe(
        true,
      );

      // The stored leaf is a JSON string, never a number or an object: the
      // reader's `typeof === "string"` guard is what keeps it out of the row.
      expect(storedJsonType(db)).toBe("text");

      const first = await readAttemptHandoff(db, deliveryKeyOf(payload));
      expect(typeof first?.reviewedHeadSha).toBe("string");
      expect(first?.reviewedHeadSha).toBe(sha);

      // A re-read answers the same value, and the payload the recovery lane
      // re-enqueues never carries the row-state key.
      const again = await readAttemptHandoff(db, deliveryKeyOf(payload));
      expect(again?.reviewedHeadSha).toBe(sha);
      expect(again?.payload).not.toHaveProperty("reviewedHeadSha");
    });
  }
});

/**
 * The settlement record's own guard: one record per attempt, for any build's
 * row, decided in the insert rather than by a read before it.
 */
describe("the settlement record's insert", () => {
  const ATTEMPT = "attempt-settlement-record";

  function recordInput(): ReviewFailureInput {
    return {
      target_id: TARGET_ID,
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: "a".repeat(40),
      stage: "pipeline",
      code: "review.internal.unclassified",
      trackId: ATTEMPT,
      message: "the review failed",
      error: "runner exited 1",
    };
  }

  test("a retry carrying the same attempt id cannot add a second record", async () => {
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    const input = recordInput();

    const first = await settlementRecordInsertStatement(db as never, input, ATTEMPT).run();
    const retry = await settlementRecordInsertStatement(db as never, input, ATTEMPT).run();

    expect(first.meta.changes).toBe(1);
    // The record the first attempt wrote IS the guard: a Workflow retry replaying
    // the same attempt id finds it and writes nothing.
    expect(retry.meta.changes).toBe(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 1 });
  });

  test("a new attempt id legitimately gets its own record", async () => {
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    const input = recordInput();

    await settlementRecordInsertStatement(db as never, input, ATTEMPT).run();
    const next = await settlementRecordInsertStatement(db as never, { ...input, trackId: "attempt-next" }, "attempt-next").run();

    // A retry under a NEW attempt id is a different attempt: no guard may fold
    // its record into the previous attempt's.
    expect(next.meta.changes).toBe(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 2 });
  });

  test("ids that differ only in a wildcard character each keep exactly one record", async () => {
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    // `substr(f.id, 1, length(?1) + 1) <> (?1 || ':')` compares literally, so
    // `_` in `attempt_a` never matches `attemptXa:<stage>` and no LIKE/GLOB
    // pattern limit can apply.
    const underscored = "attempt_a";
    const lookalike = "attemptXa";
    const base = recordInput();
    const subRecord = (id: string, attemptId: string) =>
      createFailureStore(db as never).record({
        id,
        target_id: TARGET_ID,
        installation_id: 123,
        owner: "acme",
        repo: "widgets",
        pr_number: 7,
        head_sha: "a".repeat(40),
        stage: "recheck",
        code: "review.internal.unclassified" as never,
        trackId: attemptId,
        message: "a sub-record",
        error: "a sub-record",
      });
    await subRecord(`${lookalike}:recheck`, lookalike);

    const first = await settlementRecordInsertStatement(
      db as never,
      { ...base, trackId: underscored },
      underscored,
    ).run();
    const second = await settlementRecordInsertStatement(db as never, { ...base, trackId: lookalike }, lookalike).run();
    const retry = await settlementRecordInsertStatement(
      db as never,
      { ...base, trackId: underscored },
      underscored,
    ).run();

    // Each attempt gets its own record exactly once; the foreign sub-record never
    // stands in for the other's.
    expect([first.meta.changes, second.meta.changes, retry.meta.changes]).toEqual([1, 1, 0]);
    for (const id of [underscored, lookalike]) {
      expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures WHERE id = ?").get(id)).toEqual({ n: 1 });
    }
  });

  test("long (>50-byte) attempt ids with wildcard characters avoid LIKE/GLOB completely", async () => {
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    const sqls: string[] = [];
    const spyingDb = {
      ...db,
      prepare(sql: string) {
        sqls.push(sql);
        return db.prepare(sql);
      },
    };
    const longId = `attempt_${"x".repeat(52)}%\\`;
    expect(Buffer.byteLength(longId, "utf8")).toBeGreaterThan(50);

    await createFailureStore(spyingDb as never).record({
      id: `${longId}:recheck`,
      target_id: TARGET_ID,
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: "a".repeat(40),
      stage: "recheck",
      code: "review.internal.unclassified" as never,
      trackId: longId,
      message: "a sub-record",
      error: "a sub-record",
    });

    const first = await settlementRecordInsertStatement(
      spyingDb as never,
      { ...recordInput(), trackId: longId },
      longId,
    ).run();
    const retry = await settlementRecordInsertStatement(
      spyingDb as never,
      { ...recordInput(), trackId: longId },
      longId,
    ).run();
    expect([first.meta.changes, retry.meta.changes]).toEqual([1, 0]);
    expect(sqls.some((sql) => /\b(LIKE|GLOB)\b/i.test(sql))).toBe(false);
  });

  test("a diagnostic sub-stage row never stands in for the attempt's record", async () => {
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    const input = recordInput();
    // Every sub-record of one attempt: two in the attempt's own id namespace
    // (`<attempt>:<stage>`) and one diagnostics row whose id is a random uuid and
    // whose only link to the attempt is `track_id`.
    const subRecords = [
      { id: `${ATTEMPT}:recheck`, stage: "recheck" },
      { id: `${ATTEMPT}:usage`, stage: "usage" },
      { id: "3f9c1a52-8b7e-4a51-9f0d-6d2b1c7e4a10", stage: "usage" },
    ];
    for (const sub of subRecords) {
      await createFailureStore(db as never).record({
        id: sub.id,
        target_id: TARGET_ID,
        installation_id: 123,
        owner: "acme",
        repo: "widgets",
        pr_number: 7,
        head_sha: "a".repeat(40),
        stage: sub.stage as never,
        code: "review.internal.unclassified" as never,
        trackId: ATTEMPT,
        message: "a sub-record",
        error: "a sub-record",
      });
    }

    // None of them is the settlement: the id namespace and the attribution stage
    // vocabulary are both required for a cross-build row to count.
    const written = await settlementRecordInsertStatement(db as never, input, ATTEMPT).run();
    expect(written.meta.changes).toBe(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 4 });
  });
});

describe("attemptFailureStoryExists", () => {
  const ATTEMPT = "attempt-story-guard";

  /** The row a recovery lane composes for this attempt: attempt-keyed (`id`). */
  async function recordRow(
    db: TestD1,
    input: { id: string; code: string; error: string; message: string },
  ): Promise<void> {
    await createFailureStore(db as never).record({
      id: input.id,
      target_id: TARGET_ID,
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: "a".repeat(40),
      stage: "pipeline",
      code: input.code as never,
      trackId: ATTEMPT,
      message: input.message,
      error: input.error,
    });
  }

  test("no row at all lets the observation through", async () => {
    const db = createMigratedTestD1();
    await seedHandoff(db, ATTEMPT);
    expect(await attemptFailureStoryExists(db, ATTEMPT)).toBe(false);
  });

  test("the lost-reply lane's placeholder is not a story", async () => {
    // Written exactly the way `settleLostReplies` writes it: attempt-keyed, the
    // lane's code, its fallback sentence and the fallback summary.
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    await seedHandoff(db, ATTEMPT);
    await recordRow(db, {
      id: ATTEMPT,
      code: LOST_REPLY_FALLBACK_SHAPE.fallbackCode,
      error: LOST_REPLY_FALLBACK_ERROR,
      message: LOST_REPLY_FALLBACK_SHAPE.fallbackMessage,
    });
    expect(await attemptFailureStoryExists(db, ATTEMPT)).toBe(false);
  });

  test("a lane-authored row refuses the observation", async () => {
    // The persisted-but-unpublished lane's own sentence: it saw the durable
    // result and the missing publication, so the phase must not replace it.
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    await seedHandoff(db, ATTEMPT);
    await recordRow(db, {
      id: ATTEMPT,
      code: "review.internal.unclassified",
      error: "publication never started: the attempt persisted its paid result but nothing was staged",
      message: "the review's result never reached the PR",
    });
    expect(await attemptFailureStoryExists(db, ATTEMPT)).toBe(true);
  });

  test("a row keyed by anything but the attempt is not the attempt's story", async () => {
    // The per-stage recheck row shares the attempt's `track_id` but is not the
    // attempt's own settlement record, so it refuses nothing — and the lookup
    // stays a primary-key hit.
    const db = createMigratedTestD1();
    seedTargetOnce(db);
    await seedHandoff(db, ATTEMPT);
    await recordRow(db, {
      id: `${ATTEMPT}:recheck`,
      code: "review.recheck.unaccounted",
      error: "the refused round was never accounted",
      message: "the review was refused before it started",
    });
    expect(await attemptFailureStoryExists(db, ATTEMPT)).toBe(false);
  });
});
/**
 * The typed stop the attempt settled on: one fact on the handoff row, written
 * once, read back through the Check pair the launch froze. A malformed or
 * foreign leaf must never name a category the stored facts do not prove.
 */
describe("knownStop row state", () => {
  const BOT = "bot-known-stop";
  const ATTEMPT = "attempt-known-stop";
  const CHECK_ID = "check-known-stop";
  const KEY = "acme/widgets#7:created:issue_comment";

  const STOP = {
    code: "review.budget.runner_spent" as const,
    limitedBy: "tier-ceiling" as const,
    budgetOutcome: {
      kind: "budget-exhausted" as const,
      cause: "runner-deadline" as const,
      budgetWindow: "runner" as const,
      limitedBy: "tier-ceiling" as const,
      tier: "default" as const,
      budgetMs: 600_000,
      seatsDispatched: 3,
      seatsStopped: 2,
      changedLines: 12,
    },
  };

  const DERIVED = {
    ...STOP,
    limitedBy: "derived-cap" as const,
    budgetOutcome: { ...STOP.budgetOutcome, limitedBy: "derived-cap" as const },
  };

  function seedCheckRow(db: TestD1, generation: number): void {
    db.raw
      .prepare(
        `INSERT INTO review_checks
           (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
            triggered_by, action, attempt_key, generation, external_id, create_state,
            execution_deadline_ms, desired, observed, recovery_state, created_ms, updated_ms)
         VALUES (?, ?, 424242, 123, 'acme', 'widgets', 7, ?, 'issue_comment', 'review', ?, ?, ?, 'known', 1000, 'in_progress', 'unknown', 'pending', 1000, 1000)`,
      )
      .run(CHECK_ID, BOT, "a".repeat(40), KEY, generation, `${CHECK_ID}:${generation}`);
  }

  function seedLaunchRow(db: TestD1, generation: number): void {
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms)
         VALUES (?, ?, ?, 'provisioned', 1000)`,
      )
      .run(ATTEMPT, KEY, generation);
  }

  test("a written stop round-trips and never enters the recovery payload", async () => {
    const db = createMigratedTestD1();
    const payload = await seedHandoff(db, ATTEMPT);

    expect(await recordKnownStop(db, { attemptId: ATTEMPT, stop: STOP, nowMs: 2_000 })).toBe(true);
    expect(await readKnownStop(db, ATTEMPT)).toEqual(STOP);

    const handoff = await readAttemptHandoff(db, deliveryKeyOf(payload));
    expect(handoff?.knownStop).toEqual(STOP);
    expect(handoff?.payload).not.toHaveProperty("knownStop");
  });

  test("the first writer wins: a replay never replaces the fact", async () => {
    const db = createMigratedTestD1();
    await seedHandoff(db, ATTEMPT);

    expect(await recordKnownStop(db, { attemptId: ATTEMPT, stop: STOP, nowMs: 2_000 })).toBe(true);
    expect(await recordKnownStop(db, { attemptId: ATTEMPT, stop: DERIVED, nowMs: 3_000 })).toBe(false);
    expect(await readKnownStop(db, ATTEMPT)).toEqual(STOP);
  });

  test("the Check pair resolves the stop; an unfrozen pair answers null", async () => {
    const db = createMigratedTestD1();
    seedBot(db, BOT, 424242);
    await seedHandoff(db, ATTEMPT);
    seedCheckRow(db, 1);
    seedLaunchRow(db, 1);
    await recordKnownStop(db, { attemptId: ATTEMPT, stop: STOP, nowMs: 2_000 });

    expect(await readKnownStopForCheck(db, CHECK_ID)).toEqual(STOP);

    // A later generation is another attempt's row, never this Check's.
    db.raw.prepare("UPDATE review_launches SET attempt_generation = 2 WHERE attempt_id = ?").run(ATTEMPT);
    expect(await readKnownStopForCheck(db, CHECK_ID)).toBeNull();
  });

  test("a malformed stored value reads as null on both faces", async () => {
    const db = createMigratedTestD1();
    const payload = await seedHandoff(db, ATTEMPT);
    await recordKnownStop(db, { attemptId: ATTEMPT, stop: STOP, nowMs: 2_000 });
    db.raw.prepare(`UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownStop', json('{"code":"review.budget.runner_spent","limitedBy":"nope","budgetOutcome":{}}'))`).run();

    expect(await readKnownStop(db, ATTEMPT)).toBeNull();
    const handoff = await readAttemptHandoff(db, deliveryKeyOf(payload));
    expect(handoff?.knownStop).toBeNull();
  });

  async function overwrite(db: TestD1, value: unknown): Promise<void> {
    db.raw
      .prepare(`UPDATE review_attempt_handoffs SET payload_json = json_set(payload_json, '$.knownStop', json(?))`)
      .run(JSON.stringify(value));
  }

  test("a fully keyed outcome with any broken value reads as null", async () => {
    const db = createMigratedTestD1();
    await seedHandoff(db, ATTEMPT);
    const { budgetMs: _omitted, ...missingBudgetMs } = STOP.budgetOutcome;
    const variants = [
      missingBudgetMs,
      { ...STOP.budgetOutcome, extra: true },
      { ...STOP.budgetOutcome, tier: "huge" },
      { ...STOP.budgetOutcome, cause: "retry" },
      { ...STOP.budgetOutcome, budgetWindow: "seat" },
      { ...STOP.budgetOutcome, budgetMs: -1 },
      { ...STOP.budgetOutcome, budgetMs: Number.POSITIVE_INFINITY },
      { ...STOP.budgetOutcome, seatsStopped: 4 },
      { ...STOP.budgetOutcome, seatsDispatched: 1.5 },
      { ...STOP.budgetOutcome, seatsDispatched: Number.MAX_SAFE_INTEGER + 1 },
      { ...STOP.budgetOutcome, changedLines: -2 },
    ];
    for (const budgetOutcome of variants) {
      await overwrite(db, { ...STOP, budgetOutcome });
      expect({ budgetOutcome, knownStop: await readKnownStop(db, ATTEMPT) }).toEqual({
        budgetOutcome,
        knownStop: null,
      });
    }
  });

  test("contradictory outer verdict or code/window pair reads as null", async () => {
    const db = createMigratedTestD1();
    await seedHandoff(db, ATTEMPT);
    const variants = [
      { ...STOP, limitedBy: "derived-cap" },
      { ...STOP, code: "review.budget.preparation_spent" },
      { ...STOP, limitedBy: "derived-cap", budgetOutcome: DERIVED.budgetOutcome, code: "review.budget.preparation_spent" },
    ];
    for (const value of variants) {
      await overwrite(db, value);
      expect({ value, knownStop: await readKnownStop(db, ATTEMPT) }).toEqual({ value, knownStop: null });
    }
  });

  test("a preparation window limited by the tier ceiling is contradictory", async () => {
    const db = createMigratedTestD1();
    await seedHandoff(db, ATTEMPT);
    // Both the outer verdict and the persisted outcome claim the tier ceiling,
    // yet a preparation stop happened before any allocation could reach it.
    await overwrite(db, {
      code: "review.budget.preparation_spent",
      limitedBy: "tier-ceiling",
      budgetOutcome: { ...STOP.budgetOutcome, budgetWindow: "preparation", limitedBy: "tier-ceiling" },
    });
    expect(await readKnownStop(db, ATTEMPT)).toBeNull();

    // The legitimate preparation pair still reads back.
    const legit = {
      code: "review.budget.preparation_spent" as const,
      limitedBy: "derived-cap" as const,
      budgetOutcome: {
        ...STOP.budgetOutcome,
        budgetWindow: "preparation" as const,
        limitedBy: "derived-cap" as const,
      },
    };
    await overwrite(db, legit);
    expect(await readKnownStop(db, ATTEMPT)).toEqual(legit);
  });

  test("a quoted-object string is not a typed stop", async () => {
    const db = createMigratedTestD1();
    await seedHandoff(db, ATTEMPT);
    // A JSON string whose content is the stop's object text: an untyped
    // `json_extract` would parse it into the object, but the type says `text`.
    await overwrite(db, JSON.stringify(STOP));
    expect(await readKnownStop(db, ATTEMPT)).toBeNull();
  });

  test("an ambiguous frozen pair reads as null instead of an arbitrary row", async () => {
    const db = createMigratedTestD1();
    seedBot(db, BOT, 424242);
    await seedHandoff(db, ATTEMPT);
    seedCheckRow(db, 1);
    seedLaunchRow(db, 1);
    await recordKnownStop(db, { attemptId: ATTEMPT, stop: STOP, nowMs: 2_000 });

    // The launch-side pair is INDEXED, not unique: a second attempt froze the
    // same (key, generation). The Check row cannot say which attempt the stop
    // belongs to, so the read must not pick one.
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms)
         VALUES ('attempt-known-stop-rival', ?, ?, 'provisioned', 1000)`,
      )
      .run(KEY, 1);
    expect(await readKnownStopForCheck(db, CHECK_ID)).toBeNull();

    // The fact itself is intact on its own attempt row.
    expect(await readKnownStop(db, ATTEMPT)).toEqual(STOP);
  });

  test("no handoff row answers false and reads null", async () => {
    const db = createMigratedTestD1();
    expect(await recordKnownStop(db, { attemptId: "attempt-absent", stop: STOP, nowMs: 2_000 })).toBe(false);
    expect(await readKnownStop(db, "attempt-absent")).toBeNull();
  });
});

describe("deadLetterSettlement", () => {
  const NOW = 5_000;
  const ATTEMPT = "attempt-dead-letter";

  /** A payload that names a head, so the claim stamp is one of its obligations. */
  function payloadWithHead(): ReviewJobPayload {
    return { ...payloadFor(), head_sha: "c".repeat(40) };
  }

  async function seedSettlement(
    db: TestD1,
    effects: string | null,
    settledMs: number | null,
    attemptId = ATTEMPT,
  ): Promise<void> {
    const payload = payloadWithHead();
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settling_ms = 2_000, settled_effects = ?, settled_ms = ?
          WHERE attempt_id = ?`,
      )
      .run(effects, settledMs, attemptId);
  }

  function settlementRow(
    db: TestD1,
    attemptId = ATTEMPT,
  ): {
    settled_ms: number | null;
    settled_effects: string | null;
    settling_ms: number | null;
    settlement_dead_letter: string | null;
  } {
    return db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE attempt_id = ?`,
      )
      .get(attemptId) as {
      settled_ms: number | null;
      settled_effects: string | null;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
  }

  test("an unowned settlement missing only the claim stamp leaves a named dead letter", async () => {
    const db = createMigratedTestD1();
    await seedSettlement(db, '["failure-row"]', null);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, NOW)).toBe(
      "claim-stamp-unowned",
    );
    expect(settlementRow(db)).toEqual({
      settled_ms: null,
      settled_effects: '["failure-row"]',
      settling_ms: null,
      settlement_dead_letter: "claim-stamp-unowned",
    });
  });

  test("an owned settlement answers null and writes nothing", async () => {
    const db = createMigratedTestD1();
    await seedSettlement(db, '["failure-row"]', null);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: true }, NOW)).toBeNull();
    expect(settlementRow(db)).toEqual({
      settled_ms: null,
      settled_effects: '["failure-row"]',
      settling_ms: 2_000,
      settlement_dead_letter: null,
    });
  });

  test("a handoff with no closed lane still owing its failure row answers null", async () => {
    const db = createMigratedTestD1();
    await seedSettlement(db, '["claim-stamp"]', null);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, NOW)).toBeNull();
    expect(settlementRow(db)).toEqual({
      settled_ms: null,
      settled_effects: '["claim-stamp"]',
      settling_ms: 2_000,
      settlement_dead_letter: null,
    });
  });

  test("a settled settlement answers null and writes nothing", async () => {
    const db = createMigratedTestD1();
    await seedSettlement(db, '["claim-stamp", "failure-row"]', 3_000);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, NOW)).toBeNull();
    expect(settlementRow(db)).toEqual({
      settled_ms: 3_000,
      settled_effects: '["claim-stamp", "failure-row"]',
      settling_ms: 2_000,
      settlement_dead_letter: null,
    });
  });

  test("a refusal marker whose duty is not recorded yet is not dead-lettered", async () => {
    const db = createMigratedTestD1();
    await seedSettlement(db, '["failure-row"]', null);
    // note: The marker was already present when the plan read it, its
    // attribution is durable, and no duty row exists yet — so the plan owes no
    // recheck effect while the accounting owner still has to register one.
    await markRefusalPending(db, ATTEMPT, NOW);
    await recordRecheckAttribution(db, ATTEMPT, NOW);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, NOW)).toBeNull();
    expect(settlementRow(db)).toEqual({
      settled_ms: null,
      settled_effects: '["failure-row"]',
      settling_ms: 2_000,
      settlement_dead_letter: null,
    });
    expect(
      (await listIncompleteSettlements(db, { settlingBeforeMs: NOW, limit: 25 })).map(
        (handoff) => handoff.attemptId,
      ),
    ).toEqual([ATTEMPT]);
  });

  test("a lost-reply row over a launched launch names the unowned stamp", async () => {
    const db = createMigratedTestD1();
    await seedSettlement(db, '["failure-row"]', null);
    // note: The lost-reply lane releases the launch row and reaches this write over it
    // while it still reads `launched`. The REPLAYER's launch term is not that lane's
    // guard, so the arm must fire; applying it there refuses the arm forever.
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
         VALUES (?, 'launched', 890, 895)`,
      )
      .run(ATTEMPT);

    // The replayer's lane keeps its own guard: the same row is not its arm.
    expect(
      await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false, replayEligible: true }, NOW),
    ).toBeNull();
    expect(settlementRow(db)).toEqual({
      settled_ms: null,
      settled_effects: '["failure-row"]',
      settling_ms: 2_000,
      settlement_dead_letter: null,
    });

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, NOW)).toBe(
      "claim-stamp-unowned",
    );
    expect(settlementRow(db)).toEqual({
      settled_ms: null,
      settled_effects: '["failure-row"]',
      settling_ms: null,
      settlement_dead_letter: "claim-stamp-unowned",
    });
  });
});

/**
 * The replayer's only durable claim is the DELIVERY-scoped abandonment. KV has
 * no compare-and-set, so it never writes the head-wide key: the fact cannot
 * overwrite a newer delivery's `1` or a completed `done`.
 */
describe("delivery-scoped abandonment", () => {
  const NOW = 5_000;
  const ATTEMPT = "attempt-abandonment";

  async function seedOpen(db: TestD1, withRecord = true): Promise<ReviewJobPayload> {
    const payload = { ...payloadFor(), head_sha: "e".repeat(40) };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    db.raw
      .prepare(`UPDATE review_attempt_handoffs SET settling_ms = 2_000, settled_effects = '["failure-row"]' WHERE attempt_id = ?`)
      .run(ATTEMPT);
    if (withRecord) {
      // The fact is only ever recorded once the failure row is durable.
      db.raw
        .prepare(
          `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, track_id)
           VALUES (?, ?, ?, ?, ?, ?, 'consumer', 'replay', ?)`,
        )
        .run(
          ATTEMPT,
          payload.installation_id,
          payload.owner,
          payload.repo,
          payload.pr_number,
          payload.head_sha,
          ATTEMPT,
        );
    }
    return payload;
  }

  function effects(db: TestD1): string[] {
    const row = db.raw
      .prepare("SELECT settled_effects AS effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT) as { effects: string | null };
    return JSON.parse(row.effects ?? "[]") as string[];
  }

  test("the fact belongs to one delivery, never to the head", async () => {
    const db = createMigratedTestD1();
    const payload = await seedOpen(db);
    const abandoned = await settlementAbandonmentStatement(
      db,
      { deliveryKey: deliveryKeyOf(payload), attemptId: ATTEMPT },
      NOW,
    ).run();
    expect(abandoned.meta.changes).toBe(1);
    expect(await hasSettlementAbandonment(db, deliveryKeyOf(payload))).toBe(true);
    // note: Another delivery of the SAME head is a different queue message; this
    // fact says nothing about it, which is what makes an overwrite impossible.
    expect(await hasSettlementAbandonment(db, deliveryKeyOf({ ...payload, action: "synchronize" }))).toBe(false);
  });

  test("recording is idempotent and requires the durable failure record", async () => {
    const db = createMigratedTestD1();
    const payload = await seedOpen(db, false);
    const input = { deliveryKey: deliveryKeyOf(payload), attemptId: ATTEMPT };

    expect((await settlementAbandonmentStatement(db, input, NOW).run()).meta.changes).toBe(0);
    expect(await hasSettlementAbandonment(db, input.deliveryKey)).toBe(false);

    db.raw
      .prepare(
        `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, track_id)
         VALUES (?, ?, ?, ?, ?, ?, 'consumer', 'replay', ?)`,
      )
      .run(
        ATTEMPT,
        payload.installation_id,
        payload.owner,
        payload.repo,
        payload.pr_number,
        payload.head_sha,
        ATTEMPT,
      );

    expect((await settlementAbandonmentStatement(db, input, NOW).run()).meta.changes).toBe(1);
    // A second pass records the same fact: no new row, no error.
    expect((await settlementAbandonmentStatement(db, input, NOW + 1).run()).meta.changes).toBe(0);
    expect(effects(db)).toEqual(["failure-row"]);
    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, NOW)).toBe(
      "claim-stamp-unowned",
    );
  });
});

/**
 * A completed settlement is immutable: `settled_ms` certifies the effects it
 * records, so no later statement may merge an effect in or strip one out.
 */
describe("a completed settlement", () => {
  const ATTEMPT = "attempt-settled-immutable";

  test("a later settlement statement cannot rewrite its stored effects", async () => {
    const db = createMigratedTestD1();
    const payload = { ...payloadFor(), head_sha: "c".repeat(40) };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    // note: A row settled by an earlier build whose stored `check` no current
    // proof backs. The statement below re-derives `check` from the proof and
    // would strip it — but the completed row must not be written at all.
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settling_ms = 2_000, settled_effects = '["check","claim-stamp","failure-row"]',
                settled_ms = 3_000
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT);

    expect(
      await markAttemptSettled(db, deliveryKeyOf(payload), [], ["failure-row", "claim-stamp"], 4_000),
    ).toBe(false);
    const row = db.raw
      .prepare("SELECT settled_ms, settled_effects FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT);
    expect(row).toEqual({
      settled_ms: 3_000,
      settled_effects: '["check","claim-stamp","failure-row"]',
    });
  });
});

/**
 * The recovery take (`settle_attempt_ms`) is ownership: a live settlement that
 * lost the row may not certify an effect or complete the row.
 */
describe("recovery ownership marker", () => {
  const ATTEMPT = "attempt-recovery-owned";

  test("a live publication settlement cannot certify a recovery-owned row", async () => {
    const db = createMigratedTestD1();
    const payload = { ...payloadFor(), head_sha: "c".repeat(40) };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settling_ms = 2_000, settle_attempt_ms = 2_500
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT);

    expect(await settleAttemptIfDischarged(db, { attemptId: ATTEMPT, landed: ["publication"] }, 4_000)).toBe(false);
    const row = db.raw
      .prepare("SELECT settled_ms, settled_effects, settle_attempt_ms FROM review_attempt_handoffs WHERE attempt_id = ?")
      .get(ATTEMPT);
    expect(row).toEqual({ settled_ms: null, settled_effects: null, settle_attempt_ms: 2_500 });
  });
});

/**
 * The Check proof the settlement's in-statement guard rests on: only a
 * remotely observed conclusion may land `check`. `terminal_ms` alone is not
 * proof — two local paths set it while the conclusion was never delivered.
 */
describe("Check proof", () => {
  const ATTEMPT = "attempt-check-proof";
  const KEY = "check-proof-key";

  function seedFrozenPair(db: TestD1): void {
    seedBot(db, BOT_ID, 424242);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome)
         VALUES (?, ?, 1, 'failed', 900, 950, 990, 'failed')`,
      )
      .run(ATTEMPT, KEY);
  }

  function seedCheck(db: TestD1, label: string, terminalMs: number | null, recoveryState: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_checks
           (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
            triggered_by, action, attempt_key, generation, external_id, create_state,
            execution_deadline_ms, desired, observed, recovery_state, attempts, terminal_ms,
            created_ms, updated_ms)
         VALUES (?, ?, 424242, 123, 'acme', 'widgets', 7, ?, 'proof', 'review', ?, 1, ?, 'not-sent',
                 900_000, 'in_progress', 'unknown', ?, 0, ?, 1_000, 1_000)`,
      )
      .run(`check-${label}`, BOT_ID, "a".repeat(40), KEY, `ext-check-${label}`, recoveryState, terminalMs);
  }

  const cases = [
    ["remote-observed", 2_000, "done"],
    ["remote-observed", 2_000, "remote-unconfirmed"],
    ["local-abandoned", 2_000, "local-error"],
    ["absent", null, "pending"],
    ["absent", null, "local-error"],
  ] as const;

  for (const [expected, terminalMs, recoveryState] of cases) {
    test(`answers ${expected} for terminal_ms ${terminalMs ?? "NULL"} + ${recoveryState}`, async () => {
      const db = createMigratedTestD1();
      seedFrozenPair(db);
      seedCheck(db, `${expected}-${recoveryState}-${String(terminalMs)}`, terminalMs, recoveryState);

      expect(await readAttemptCheckProof(db, ATTEMPT)).toBe(expected);
    });
  }

  test("answers absent when the attempt froze no pair", async () => {
    const db = createMigratedTestD1();

    expect(await readAttemptCheckProof(db, ATTEMPT)).toBe("absent");
  });

  test("a stored check the current proof does not back is missing, not landed", async () => {
    const db = createMigratedTestD1();
    seedFrozenPair(db);
    seedCheck(db, "stored-local-error", 2_000, "local-error");
    const payload: ReviewJobPayload = { ...payloadFor(), head_sha: "c".repeat(40) };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    // note: An EARLIER settlement write landed `check`; the Check was parked
    // locally afterwards, so that stored value proves nothing about now.
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settling_ms = 2_000, settled_effects = '["check","claim-stamp","failure-row"]'
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT, landed: [], owned: false }, 5_000)).toBe(
      "check-local-abandoned",
    );
    // bun:sqlite raw read of the row the call just wrote.
    const row = db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE attempt_id = ?`,
      )
      .get(ATTEMPT) as {
      settled_ms: number | null;
      settled_effects: string;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
    expect(row).toEqual({
      settled_ms: null,
      settled_effects: '["check","claim-stamp","failure-row"]',
      settling_ms: null,
      settlement_dead_letter: "check-local-abandoned",
    });
  });

  /**
   * The check arm's guarded write: the proof read may go stale before the
   * UPDATE, so the statement re-evaluates `local-abandoned` itself.
   */
  function checkFlipsAfterTheProofRead(db: TestD1, recoveryState: string): D1Like {
    let flipped = false;
    const flip = (): void => {
      if (flipped) return;
      flipped = true;
      db.raw
        .prepare("UPDATE review_checks SET recovery_state = ? WHERE attempt_key IS NOT NULL")
        .run(recoveryState);
    };
    const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: async <T = Record<string, unknown>>() => {
        const row = await statement.first<T>();
        if (sql.includes("END AS proof")) flip();
        return row;
      },
      all: async <T = Record<string, unknown>>() => {
        const rows = await statement.all<T>();
        if (sql.includes("END AS proof")) flip();
        return rows;
      },
      run: () => statement.run(),
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
      raw: db.raw,
    } as unknown as D1Like;
  }

  test("a Check that concludes between the proof read and the dead letter writes nothing", async () => {
    const db = createMigratedTestD1();
    seedFrozenPair(db);
    seedCheck(db, "concludes-after-read", 2_000, "local-error");
    const payload: ReviewJobPayload = { ...payloadFor(), head_sha: "c".repeat(40) };
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(payload),
      attemptId: ATTEMPT,
      payload,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 900_000,
    });
    db.raw
      .prepare(
        `UPDATE review_attempt_handoffs
            SET settling_ms = 2_000, settled_effects = '["check","claim-stamp","failure-row"]'
          WHERE attempt_id = ?`,
      )
      .run(ATTEMPT);

    // note: The proof read sees `local-abandoned`; the write runs after the Check
    // became remotely observed, so `check` is no longer missing.
    expect(
      await deadLetterSettlement(
        checkFlipsAfterTheProofRead(db, "remote-unconfirmed"),
        { attemptId: ATTEMPT, landed: [], owned: false },
        5_000,
      ),
    ).toBeNull();
    const row = db.raw
      .prepare(
        `SELECT settled_ms, settled_effects, settling_ms, settlement_dead_letter
           FROM review_attempt_handoffs WHERE attempt_id = ?`,
      )
      .get(ATTEMPT) as {
      settled_ms: number | null;
      settled_effects: string;
      settling_ms: number | null;
      settlement_dead_letter: string | null;
    };
    expect(row).toEqual({
      settled_ms: null,
      settled_effects: '["check","claim-stamp","failure-row"]',
      settling_ms: 2_000,
      settlement_dead_letter: null,
    });
  });
});

describe("pre-paid container-loss replacement delivery identity", () => {
  const HEAD = "d".repeat(40);

  function basePayload(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
    return { ...payloadFor(), ...overrides };
  }

  test("deliveryKeyOf is byte-identical for existing payloads and tags a replacement delivery", () => {
    const plain = basePayload();
    expect(deliveryKeyOf(plain)).toBe(
      JSON.stringify([123, "acme", "widgets", 7, null, null, null, null, null, BOT_ID, TARGET_ID, "created", "issue_comment"]),
    );

    const manual = basePayload({ rerun_request_id: "req-1" });
    expect(deliveryKeyOf(manual)).toBe(
      JSON.stringify([123, "acme", "widgets", 7, null, null, null, null, null, BOT_ID, TARGET_ID, "created", "issue_comment", "req-1"]),
    );

    const replacement = basePayload({ container_loss_retry_of: "attempt-lost-1" });
    expect(deliveryKeyOf(replacement)).toBe(
      JSON.stringify([
        123,
        "acme",
        "widgets",
        7,
        null,
        null,
        null,
        null,
        null,
        BOT_ID,
        TARGET_ID,
        "created",
        "issue_comment",
        ["container_loss_retry_of", "attempt-lost-1"],
      ]),
    );
    expect(deliveryKeyOf({ ...replacement, rerun_request_id: "req-1" })).toBe(
      JSON.stringify([
        123,
        "acme",
        "widgets",
        7,
        null,
        null,
        null,
        null,
        null,
        BOT_ID,
        TARGET_ID,
        "created",
        "issue_comment",
        "req-1",
        ["container_loss_retry_of", "attempt-lost-1"],
      ]),
    );
  });

  test("containerLossRetryIntentOf enforces the one-retry cap and requires a head SHA", () => {
    const attempt = "attempt-lost-1";
    expect(containerLossRetryIntentOf(basePayload({ container_loss_retry_of: "prior-attempt" }), attempt, HEAD)).toBeNull();
    expect(containerLossRetryIntentOf(basePayload({ head_sha: null }), attempt, null)).toBeNull();
    expect(containerLossRetryIntentOf(basePayload({ head_sha: null }), attempt, HEAD)).not.toBeNull();
  });

  test("containerLossRetryIntentOf builds a deterministic key and fresh delivery identity, preserving fields", () => {
    const attempt = "attempt-lost-1";
    const original = basePayload({
      head_sha: null,
      action: "synchronize",
      rerun_check_run_id: 88,
      rerun_request_id: "req-1",
      attachDeliveryId: "original-attach",
    });
    const intent = containerLossRetryIntentOf(original, attempt, HEAD)!;
    const again = containerLossRetryIntentOf({ ...original }, attempt, HEAD)!;

    expect(intent.dedupeKey).toBe(again.dedupeKey);
    expect(JSON.parse(intent.dedupeKey)).toEqual([
      "container-loss-retry",
      BOT_ID,
      TARGET_ID,
      123,
      "acme",
      "widgets",
      7,
      HEAD,
      attempt,
    ]);
    expect(intent.dedupeKey).not.toBe(successorIntentOf(original, HEAD)!.dedupeKey);
    expect(containerLossRetryIntentOf(original, "attempt-lost-2", HEAD)!.dedupeKey).not.toBe(intent.dedupeKey);

    expect(intent.payload).toMatchObject({
      installation_id: 123,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      action: "synchronize",
      triggered_by: "issue_comment",
      rerun_check_run_id: 88,
      rerun_request_id: "req-1",
      botRef: original.botRef,
      targetId: TARGET_ID,
      head_sha: HEAD,
      container_loss_retry_of: attempt,
    });
    expect(intent.payload.head_at).toBeUndefined();
    expect(intent.payload.attachDeliveryId).toBe(containerLossRetryAttachIdOf(intent.dedupeKey));
    expect(intent.payload.attachDeliveryId).not.toBe("original-attach");
    expect(deliveryKeyOf(intent.payload)).not.toBe(deliveryKeyOf(original));
  });

  test("containerLossRetryIntentOf keeps head_at when the observed head matches the payload head", () => {
    const attempt = "attempt-lost-1";
    const same = basePayload({ head_sha: HEAD, head_at: "2000-01-01T00:00:00.000Z" });
    expect(containerLossRetryIntentOf(same, attempt, HEAD)!.payload.head_at).toBe("2000-01-01T00:00:00.000Z");
    expect(containerLossRetryIntentOf(same, attempt, "e".repeat(40))!.payload.head_at).toBeUndefined();
  });
});
