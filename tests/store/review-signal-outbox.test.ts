/**
 * The review signal outbox (migration 0167, architecture note
 * `review-result-monitoring-architecture` §4.2–§4.4).
 *
 * The three triggers are the ONLY steady-state writers of a `pending` row, and
 * they run inside the statement that settles a review — so the matrix here
 * drives the REAL store writers and asserts, for every shape they produce, that
 * the parent statement succeeds and either one well-formed row or none appears.
 * A thrown constraint here would roll back a settlement or a failure record on
 * the review's critical path, which is the failure mode this file exists to
 * catch.
 */
import { describe, expect, test } from "bun:test";
import { buildReviewSignalBody } from "../../src/contracts/review-signal";
import { REVIEW_HALT_CODES } from "../../src/contracts/failure-codes";
import { APP_VERSION } from "../../src/version";
import { createFailureStore, type ReviewFailureInput } from "../../src/store/failure-store";
import {
  deadLetterSettlement,
  deliveryKeyOf,
  markAttemptSettled,
  reserveAttemptHandoff,
} from "../../src/store/review-route-store";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "./helpers";

const BOT_ID = "bot-signals";
const TARGET_ID = "target-signals";
const ATTEMPT_ID = "attempt-signals-1";
const DELIVERY_KEY = "delivery-signals-1";
const CREATED_MS = 1_760_000_000_000;
const SETTLED_MS = CREATED_MS + 43_000;
const CHANGED_MS = CREATED_MS + 60_000;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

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
  attempts: number;
  next_attempt_ms: number;
  created_ms: number;
  sent_ms: number | null;
  last_error: string | null;
};

function createSignalDb(): TestD1 {
  const db = createMigratedTestD1();
  seedBot(db, BOT_ID, 9_201);
  seedTarget(db, BOT_ID, { id: TARGET_ID, name: "widgets" });
  return db;
}

function payload(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return {
    installation_id: 123,
    owner: "Acme",
    repo: "Widgets",
    pr_number: 7,
    head_sha: HEAD,
    action: "created",
    triggered_by: "pull_request",
    botRef: { appId: BOT_ID, botId: BOT_ID },
    targetId: TARGET_ID,
    ...overrides,
  };
}

async function reserve(db: TestD1, body: ReviewJobPayload = payload()): Promise<void> {
  await reserveAttemptHandoff(db, {
    deliveryKey: DELIVERY_KEY,
    attemptId: ATTEMPT_ID,
    payload: body,
    nowMs: CREATED_MS,
    createdMs: CREATED_MS,
    deadlineMs: CREATED_MS + 3_600_000,
    enqueuedMs: CREATED_MS,
  });
}

function failureRow(overrides: Partial<ReviewFailureInput> = {}): ReviewFailureInput {
  return {
    target_id: TARGET_ID,
    installation_id: 123,
    owner: "Acme",
    repo: "Widgets",
    pr_number: 7,
    head_sha: HEAD,
    stage: "runner",
    code: "review.container.lost_after_claim",
    message: "the sandbox runner exited non-zero",
    error: "runner exited 1",
    ...overrides,
  };
}

/** The settlement record the failure lane writes beside the mark. */
async function recordSettlementRecord(db: TestD1, overrides: Partial<ReviewFailureInput> = {}): Promise<void> {
  await createFailureStore(db).record({ ...failureRow(overrides), id: ATTEMPT_ID });
}

function rows(db: TestD1): OutboxRow[] {
  return db.raw.query("SELECT * FROM review_signal_outbox ORDER BY event_id").all() as OutboxRow[];
}

describe("review_signal_outbox triggers", () => {
  test("a terminal failure settlement writes one row snapshotted from the durable facts", async () => {
    const db = createSignalDb();
    await reserve(db);
    await recordSettlementRecord(db);

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["failure-row"], ["failure-row"], SETTLED_MS)).toBe(true);

    expect(rows(db)).toEqual([
      {
        event_id: ATTEMPT_ID,
        kind: "failure",
        cause: "review.container.lost_after_claim",
        stage: "runner",
        app_version: APP_VERSION,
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
      },
    ]);
  });

  test("a halt-code failure settles without a signal row", async () => {
    for (const code of REVIEW_HALT_CODES) {
      const db = createSignalDb();
      await reserve(db);
      await recordSettlementRecord(db, { code });

      expect(await markAttemptSettled(db, DELIVERY_KEY, ["failure-row"], ["failure-row"], SETTLED_MS)).toBe(true);

      expect(rows(db), code).toEqual([]);
      const failures = db.raw.query("SELECT COUNT(*) AS n FROM review_failures WHERE error_code = ?").get(code) as {
        n: number;
      };
      expect(failures.n, code).toBe(1);
    }
  });

  test("a terminal success writes one success row with no cause, no stage and no head", async () => {
    const db = createSignalDb();
    await reserve(db, payload({ head_sha: null }));

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["publication"], ["publication"], SETTLED_MS)).toBe(true);

    const [row] = rows(db);
    expect(row).toMatchObject({
      event_id: ATTEMPT_ID,
      kind: "success",
      cause: null,
      stage: null,
      settlement: "settled",
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: "",
      occurred_ms: CREATED_MS,
      recorded_ms: SETTLED_MS,
      app_version: APP_VERSION,
    });
  });

  test("a degraded publication (failure-row + publication) is one FAILURE row", async () => {
    const db = createSignalDb();
    await reserve(db);
    await recordSettlementRecord(db);

    expect(
      await markAttemptSettled(
        db,
        DELIVERY_KEY,
        ["failure-row", "publication"],
        ["failure-row"],
        SETTLED_MS,
      ),
    ).toBe(true);

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      kind: "failure",
      cause: "review.container.lost_after_claim",
      settlement: "settled",
    });
  });

  test("a skip-only settlement writes nothing — the successor delivery owns the outcome", async () => {
    const db = createSignalDb();
    await reserve(db);

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["skip"], ["skip"], SETTLED_MS)).toBe(true);

    expect(rows(db)).toEqual([]);
  });

  test("a settlement dead letter writes one dead-lettered row and never throws for the writer path", async () => {
    const db = createSignalDb();
    await reserve(db);
    await recordSettlementRecord(db);
    const nowMs = Date.now();

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT_ID, landed: ["failure-row"], owned: false }, nowMs)).toBe(
      "claim-stamp-unowned",
    );

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: ATTEMPT_ID,
      kind: "failure",
      cause: "review.container.lost_after_claim",
      stage: "runner",
      settlement: "dead-lettered",
      occurred_ms: CREATED_MS,
      app_version: APP_VERSION,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
    });
    // `recorded_ms` is the dead-letter stamp taken by the statement, not the
    // attempt's creation instant.
    expect(written[0]!.recorded_ms).toBeGreaterThanOrEqual(nowMs);
    expect(written[0]!.recorded_ms).toBeLessThanOrEqual(Date.now());
  });

  test("a pre-attempt failure row is unowned: `rf:<id>`, live version, unowned settlement", async () => {
    const db = createSignalDb();
    const store = createFailureStore(db);

    await store.record(failureRow({ stage: "quota", code: "review.delivery.quota_exhausted" }));

    const written = rows(db);
    expect(written).toHaveLength(1);
    const stored = db.raw.query("SELECT id FROM review_failures").get() as { id: string };
    expect(written[0]).toMatchObject({
      event_id: `rf:${stored.id}`,
      kind: "failure",
      cause: "review.delivery.quota_exhausted",
      stage: "quota",
      app_version: APP_VERSION,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: HEAD,
      settlement: "unowned",
      origin: "live",
    });
  });

  test("a pre-attempt failure row keeps its real id shape (`<cause>:<identity>`) as the event id", async () => {
    const db = createSignalDb();
    const store = createFailureStore(db);

    await store.record(
      failureRow({
        id: "quota:comment:target-signals:41",
        stage: "pipeline",
        code: "review.delivery.quota_exhausted",
        trackId: "acme/widgets#7@0123456789abcdef0123456789abcdef01234567",
      }),
    );

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: "rf:quota:comment:target-signals:41",
      settlement: "unowned",
      cause: "review.delivery.quota_exhausted",
    });
  });

  test("a failure row owned by an attempt writes no unowned row, and its settlement writes exactly one", async () => {
    const db = createSignalDb();
    await reserve(db);

    await recordSettlementRecord(db);
    expect(rows(db)).toEqual([]);

    await markAttemptSettled(db, DELIVERY_KEY, ["failure-row"], ["failure-row"], SETTLED_MS);
    expect(rows(db)).toHaveLength(1);
  });

  test("the `<attemptId>:recheck` sub-row belongs to its attempt, not to the unowned lane", async () => {
    const db = createSignalDb();
    await reserve(db);

    await createFailureStore(db).record(
      failureRow({ id: `${ATTEMPT_ID}:recheck`, stage: "recheck", code: "review.recheck.unaccounted", trackId: ATTEMPT_ID }),
    );

    expect(rows(db)).toEqual([]);
  });

  test("a failure row whose track_id is the attempt id belongs to that attempt", async () => {
    const db = createSignalDb();
    await reserve(db);

    await createSignalDbRowWithTrack(db, "guard-drop:42", ATTEMPT_ID);

    expect(rows(db)).toEqual([]);
  });

  test("a maintenance_deferred row writes nothing — it has its own lane", async () => {
    const db = createSignalDb();

    await createFailureStore(db).record(failureRow({ stage: "maintenance_deferred", code: "review.delivery.deferred" }));

    expect(rows(db)).toEqual([]);
  });

  test("a NULL error_code still produces a well-formed row with a NULL cause", async () => {
    const db = createSignalDb();

    await createFailureStore(db).record(failureRow({ code: undefined }));

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ kind: "failure", cause: null, settlement: "unowned" });
  });

  test("a handoff reserved before this migration (app_version NULL) reports unknown", async () => {
    const db = createSignalDb();
    insertLegacyHandoff(db, JSON.stringify(payload()));

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["publication"], ["publication"], SETTLED_MS)).toBe(true);

    expect(rows(db)[0]).toMatchObject({ kind: "success", app_version: "unknown" });
  });

  test("a payload without owner/repo/pr_number yields a refused-by-sender row, not a failed settlement", async () => {
    const db = createSignalDb();
    insertLegacyHandoff(db, "{}");

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["failure-row"], ["failure-row"], SETTLED_MS)).toBe(true);

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ owner: "", repo: "", pr_number: 0, head_sha: "", kind: "failure", cause: null });
  });

  test("an empty head_sha on the settlement record stays empty (never a fabricated sha)", async () => {
    const db = createSignalDb();
    await reserve(db, payload({ head_sha: null }));
    await recordSettlementRecord(db, { head_sha: "" });

    await markAttemptSettled(db, DELIVERY_KEY, ["failure-row"], ["failure-row"], SETTLED_MS);

    expect(rows(db)[0]).toMatchObject({ head_sha: "" });
  });

  test("a replayed settlement pass writes no second row", async () => {
    const db = createSignalDb();
    await reserve(db);

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["publication"], ["publication"], SETTLED_MS)).toBe(true);
    expect(await markAttemptSettled(db, DELIVERY_KEY, ["publication"], ["publication"], CHANGED_MS)).toBe(false);

    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]!.recorded_ms).toBe(SETTLED_MS);
  });

  test("a publication-only success stays a success when non-fatal attribution rows exist", async () => {
    const db = createSignalDb();
    await reserve(db);
    const store = createFailureStore(db);
    // Visible on the dashboard, but not the attempt's terminal story (the same
    // stages `SETTLEMENT_RECORD_EXISTS` excludes).
    await store.record(failureRow({ id: "usage:1", stage: "usage", code: "review.metering.unrecorded", trackId: ATTEMPT_ID }));
    await store.record(
      failureRow({ id: "rate-limit:1", stage: "rate-limit", code: "review.github.rate_limited", trackId: ATTEMPT_ID }),
    );
    await store.record(
      failureRow({ id: `${ATTEMPT_ID}:recheck`, stage: "recheck", code: "review.recheck.unaccounted", trackId: ATTEMPT_ID }),
    );

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["publication"], ["publication"], SETTLED_MS)).toBe(true);

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ kind: "success", cause: null, stage: null, head_sha: "" });
    // Postable as-is: the sender would never file it invalid-row.
    expect("body" in buildReviewSignalBody(written[0]!)).toBe(true);
  });

  test("a parse-failure degraded publication emits a failure snapshot, never a success", async () => {
    const db = createSignalDb();
    await reserve(db);
    const store = createFailureStore(db);
    // The row the degrade path writes BEFORE it publishes.
    await store.record(
      failureRow({ id: `${ATTEMPT_ID}:parse`, stage: "parse", code: "review.output.invalid", trackId: ATTEMPT_ID }),
    );

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["publication"], ["publication"], SETTLED_MS)).toBe(true);

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      kind: "failure",
      cause: "review.output.invalid",
      stage: "parse",
      settlement: "settled",
      head_sha: HEAD,
    });
    expect("body" in buildReviewSignalBody(written[0]!)).toBe(true);

    // The later reclassify updates the failure row, never the snapshotted signal.
    await store.reclassify({
      id: `${ATTEMPT_ID}:parse`,
      code: "review.output.degraded_published",
      message: "the review was published in degraded form",
    });
    expect(rows(db)[0]).toMatchObject({ cause: "review.output.invalid" });
  });

  test("a failure settlement's cause comes from its own record, not a non-fatal row", async () => {
    const db = createSignalDb();
    await reserve(db);
    await recordSettlementRecord(db);
    await createFailureStore(db).record(
      failureRow({ id: "usage:1", stage: "usage", code: "review.metering.unrecorded", trackId: ATTEMPT_ID }),
    );

    expect(await markAttemptSettled(db, DELIVERY_KEY, ["failure-row"], ["failure-row"], SETTLED_MS)).toBe(true);

    expect(rows(db)[0]).toMatchObject({
      kind: "failure",
      cause: "review.container.lost_after_claim",
      stage: "runner",
    });
  });

  test("an unattributable dead letter falls back to the closed unclassified cause", async () => {
    const db = createSignalDb();
    await reserve(db);
    const nowMs = Date.now();

    // No failure row at all: a publication-only dead letter.
    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT_ID, landed: ["failure-row"], owned: false }, nowMs)).toBe(
      "claim-stamp-unowned",
    );

    const written = rows(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      kind: "failure",
      cause: "review.internal.unclassified",
      stage: null,
      settlement: "dead-lettered",
      head_sha: "",
    });
    expect("body" in buildReviewSignalBody(written[0]!)).toBe(true);
  });

  test("a dead letter never records before the attempt it describes", async () => {
    const db = createSignalDb();
    const futureMs = Date.now() + 5_000;
    insertLegacyHandoff(db, JSON.stringify(payload()), futureMs);

    expect(await deadLetterSettlement(db, { attemptId: ATTEMPT_ID, landed: ["failure-row"], owned: false }, Date.now())).toBe(
      "claim-stamp-unowned",
    );

    const written = rows(db)[0]!;
    expect(written.occurred_ms).toBe(futureMs);
    expect(written.recorded_ms).toBeGreaterThanOrEqual(written.occurred_ms);
    expect(written.created_ms).toBeGreaterThanOrEqual(written.occurred_ms);
    expect(written.next_attempt_ms).toBeGreaterThanOrEqual(written.occurred_ms);
  });

  test("the delivery key and the attempt id stay the two independent identities they were", async () => {
    const db = createSignalDb();
    const body = payload();
    await reserve(db, body);

    expect(deliveryKeyOf(body)).not.toBe(ATTEMPT_ID);
    expect(db.raw.query("SELECT app_version FROM review_attempt_handoffs").get()).toEqual({ app_version: APP_VERSION });
  });
});

/** A failure row carrying an arbitrary id/track pair, written through the store. */
async function createSignalDbRowWithTrack(db: TestD1, id: string, trackId: string): Promise<void> {
  await createFailureStore(db).record(
    failureRow({ id, trackId, stage: "pipeline", code: "review.internal.unclassified" }),
  );
}

/** A handoff row as a pre-0167 binary wrote it: no app_version. */
function insertLegacyHandoff(db: TestD1, payloadJson: string, createdMs = CREATED_MS): void {
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, updated_ms)
       VALUES (?, ?, ?, 'owed', ?, ?, ?, ?)`,
    )
    .run(DELIVERY_KEY, ATTEMPT_ID, payloadJson, createdMs + 3_600_000, createdMs, createdMs, createdMs);
}
