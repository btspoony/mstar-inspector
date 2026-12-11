import { describe, expect, test } from "bun:test";

import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";
import { createFakeReviewInputBucket, type FakeReviewInputBucket } from "../../tests/helpers/review-input-bucket";
import {
  backfillReviewInputs,
  parseReviewInputPointer,
  readInputSweepCursor,
  readWorkflowInput,
  reapReviewInputOrphans,
  releaseFinalInputs,
  releaseReviewInput,
  releaseStaleInputClaims,
  storeWorkflowInput,
  writeInputSweepCursor,
} from "./review-input-store";

const ATTEMPT = "attempt-1";
/** The retention window the platform would configure; the store only uses it. */
const RETENTION = 86_400_000;

function seedRow(db: TestD1, attemptId = ATTEMPT): void {
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, '{}', 'owed', 1, 1)`,
    )
    .run(`delivery:${attemptId}`, attemptId);
}

function rowOf(
  db: TestD1,
  attemptId = ATTEMPT,
): { pointer: string | null; legacy: string | null; due: number | null; settled: number | null } {
  return db.raw
    .prepare(
      `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy,
              adoption_next_attempt_ms AS due, settled_ms AS settled
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .get(attemptId) as { pointer: string | null; legacy: string | null; due: number | null; settled: number | null };
}

/** A row written before the object store existed: bytes inline, no pointer. */
function seedLegacyRow(db: TestD1, json: string, attemptId = ATTEMPT): void {
  seedRow(db, attemptId);
  db.raw
    .prepare("UPDATE review_attempt_handoffs SET workflow_input_json = ? WHERE attempt_id = ?")
    .run(json, attemptId);
}

/** D1's admission: the digest the store verifies a stored object against. */
function admit(db: TestD1, json: string, attemptId = ATTEMPT): void {
  db.raw
    .prepare(
      `UPDATE review_attempt_handoffs
          SET payload_json = json_set(payload_json, '$.knownInputAdmission', json(?))
        WHERE attempt_id = ?`,
    )
    .run(
      JSON.stringify({
        headSha: "abc",
        bytes: new TextEncoder().encode(json).byteLength,
        digest: sha256(json),
        providerConfigDigest: "0".repeat(64),
      }),
      attemptId,
    );
}

function sha256(text: string): string {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(text);
  return hash.digest("hex");
}

function store(db: TestD1, bucket: FakeReviewInputBucket, json: string, attemptId = ATTEMPT) {
  return storeWorkflowInput(bucket.bucket, db, {
    attemptId,
    deliveryKey: `delivery:${attemptId}`,
    json,
    dueMs: 5,
    nowMs: 7,
    retentionMs: RETENTION,
    deadlineMs: Date.now() + 3_600_000,
  });
}

describe("review input objects", () => {
  test("a write stores the bytes under a fresh pointer and the row keeps only the key", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"prepared":{"headSha":"abc"}}')).toBe("stored");
    admit(db, '{"prepared":{"headSha":"abc"}}');

    const row = rowOf(db);
    expect(row.pointer).toMatch(/^review-input\/attempt-1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(row.due).toBe(5);
    expect(bucket.keys()).toEqual([row.pointer!]);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"prepared":{"headSha":"abc"}}',
      verified: true,
    });
  });

  test("keys are never content addresses: two equal payloads get two objects", async () => {
    const db = createMigratedTestD1();
    seedRow(db, "attempt-a");
    seedRow(db, "attempt-b");
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"same":true}', "attempt-a")).toBe("stored");
    expect(await store(db, bucket, '{"same":true}', "attempt-b")).toBe("stored");

    const a = rowOf(db, "attempt-a").pointer!;
    const b = rowOf(db, "attempt-b").pointer!;
    expect(a).not.toBe(b);
    const pa = parseReviewInputPointer(a);
    const pb = parseReviewInputPointer(b);
    if (pa?.kind !== "object" || pb?.kind !== "object") throw new Error("the fixtures are not legacy objects");
    expect(pa.objectId).not.toBe(pb.objectId);
    expect(bucket.keys()).toHaveLength(2);
  });

  test("an identical replay is idempotent and leaves the first pointer alone", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    const pointer = rowOf(db).pointer;

    expect(await store(db, bucket, '{"v":1}')).toBe("unchanged");

    expect(rowOf(db).pointer).toBe(pointer!);
    // The replay wrote nothing: the attempt already owns its bytes.
    expect(bucket.keys()).toEqual([pointer!]);
    expect((await readWorkflowInput(bucket.bucket, db, ATTEMPT)).kind).toBe("ok");
  });

  test("a conflicting replay is refused and the first bytes stay authoritative", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("stored");
    const pointer = rowOf(db).pointer;
    expect(await store(db, bucket, '{"v":2}')).toBe("conflict");

    expect(rowOf(db).pointer).toBe(pointer!);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toMatchObject({ kind: "ok", json: '{"v":1}' });
  });

  test("an attempt with no handoff row reports missing, never stored", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("missing");
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "absent" });
    // Nothing is written for an attempt that owns no row.
    expect(bucket.keys()).toEqual([]);
  });

  test("a row with no pointer reads as absent, not as a fault", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();

    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "absent" });
  });

  test("a pointer to no object is a missing-object fault, never absence", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    bucket.objects.delete(rowOf(db).pointer!);

    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "fault", fault: "object-missing" });
    // A definite absence is an answer: it is read once, never retried as a
    // transport fault.
    expect(bucket.getCalls).toBe(1);
  });

  test("a rejected object read is re-read a bounded number of times, then answered", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    bucket.failGetTimes = 2;

    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"v":1}',
      verified: true,
    });
    expect(bucket.getCalls).toBe(3);
  });

  test("a replay whose object is gone is object-missing, never a different-bytes conflict", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    bucket.objects.delete(rowOf(db).pointer!);

    // Bytes nobody can produce are a fault the reader classifies; a different
    // value must not be reported as if the stored bytes disagreed.
    expect(await store(db, bucket, '{"v":2}')).toBe("object-missing");
    expect(bucket.getCalls).toBe(1);
  });

  test("a replay re-reads a rejected get instead of reporting a fault", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    bucket.failGetTimes = 2;

    expect(await store(db, bucket, '{"v":1}')).toBe("unchanged");
    expect(bucket.getCalls).toBe(3);
  });

  test("an object replaced behind its pointer contradicts the recorded digest", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    await store(db, bucket, json);
    admit(db, json);
    bucket.seed(rowOf(db).pointer!, '{"v":"replaced"}');

    // Readable for a caller that must conclude about the attempt, never usable
    // as the admitted input: its bytes do not hash to the recorded digest.
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"v":"replaced"}',
      verified: false,
    });
  });

  test("with no recorded decision yet there is nothing to contradict", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');

    // The crash window between the artifact write and its admission: the bytes
    // are the input, and the caller's decode is the gate.
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"v":1}',
      verified: true,
    });
  });

  test("a legacy inline snapshot in the pointer column is unreadable, never a key", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET workflow_input_key = ? WHERE attempt_id = ?")
      .run('{"version":1,"prepared":{}}', ATTEMPT);

    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "fault", fault: "pointer-unreadable" });
    expect(parseReviewInputPointer('{"version":1,"prepared":{}}')).toBeNull();
  });
});

describe("legacy inline rows", () => {
  test("a row with no pointer reads its exact inline bytes", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1,"prepared":{}}');
    const bucket = createFakeReviewInputBucket();

    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"version":1,"prepared":{}}',
      verified: true,
    });
    expect(bucket.keys()).toEqual([]);
  });

  test("a legacy row's recorded digest still verifies its exact inline bytes", async () => {
    const db = createMigratedTestD1();
    const json = '{"version":1,"prepared":{}}';
    seedLegacyRow(db, json);
    admit(db, json);
    const bucket = createFakeReviewInputBucket();

    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "ok", json, verified: true });
  });

  test("legacy inline bytes that contradict a recorded digest are unverified, never adopted", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"v":1}');
    admit(db, '{"v":2}');
    const bucket = createFakeReviewInputBucket();

    // Readable for a caller that must conclude about the attempt; a row that
    // never recorded a digest is the pre-admission case and stays verified.
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"v":1}',
      verified: false,
    });
  });

  test("a legacy row is still written once: the same bytes idempotent, different bytes conflict", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"v":1}');
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("unchanged");
    expect(await store(db, bucket, '{"v":2}')).toBe("conflict");
    expect(rowOf(db).pointer).toBeNull();
    expect(rowOf(db).legacy).toBe('{"v":1}');
  });

  test("the backfill promotes the inline bytes to a fresh pointer and reclaims the D1 value", async () => {
    const db = createMigratedTestD1();
    const json = '{"version":1,"prepared":{}}';
    seedLegacyRow(db, json);
    const bucket = createFakeReviewInputBucket();

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toEqual({
      promoted: 1,
      reclaimed: 0,
      scanned: 1,
    });

    expect(rowOf(db).legacy).toBeNull();
    expect(rowOf(db).pointer).toMatch(/^review-input\/attempt-1\//);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "ok", json, verified: true });
  });

  test("a backfill pass touches nothing it did not promote", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db);

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toEqual({
      promoted: 0,
      reclaimed: 0,
      scanned: 0,
    });
    expect(bucket.keys()).toEqual([]);
  });
});

describe("settled legacy rows", () => {
  test("a settled row's inline bytes are reclaimed without creating an object", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1,"prepared":{}}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);
    const bucket = createFakeReviewInputBucket();

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toEqual({
      promoted: 0,
      reclaimed: 1,
      scanned: 0,
    });
    expect(rowOf(db).legacy).toBeNull();
    expect(rowOf(db).pointer).toBeNull();
    expect(bucket.keys()).toEqual([]);
  });

  test("release clears an inline-only row's bytes too", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1,"prepared":{}}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);
    const bucket = createFakeReviewInputBucket();

    expect(await releaseReviewInput(bucket.bucket, db, ATTEMPT)).toBe(true);
    expect(rowOf(db).legacy).toBeNull();
  });
});

describe("review input release", () => {
  test("a settled attempt's object is deleted and its pointer cleared", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);

    expect(await releaseReviewInput(bucket.bucket, db, ATTEMPT)).toBe(true);
    expect(bucket.keys()).toEqual([]);
    expect(rowOf(db).pointer).toBeNull();
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "absent" });
  });

  test("an open attempt keeps its input for the lane that may still collect it", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');

    expect(await releaseReviewInput(bucket.bucket, db, ATTEMPT)).toBe(false);
    expect(bucket.keys()).toHaveLength(1);
    expect(rowOf(db).pointer).not.toBeNull();
  });

  test("a dead-lettered attempt's input is released", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settlement_dead_letter = 'claim-stamp-unowned' WHERE attempt_id = ?")
      .run(ATTEMPT);

    expect(await releaseReviewInput(bucket.bucket, db, ATTEMPT)).toBe(true);
    expect(bucket.keys()).toEqual([]);
  });
});

describe("final-row input deletion is a durable duty", () => {
  test("D1 clears first and a failed R2 delete becomes the orphan sweep's", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);

    // The pointer is cleared in the release batch; a failed object delete can no
    // longer strand the row (and a live pointer never loses its refs).
    bucket.failDelete = true;
    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({
      released: 1,
      pending: 0,
      faults: 0,
      next: null,
    });
    expect(rowOf(db).pointer).toBeNull();
    expect(bucket.keys()).toHaveLength(1);

    bucket.failDelete = false;
    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({
      released: 0,
      pending: 0,
      faults: 0,
      next: null,
    });
    // The object is unreferenced now: the orphan lane deletes it after retention.
    expect(bucket.keys()).toHaveLength(1);
  });

  test("a corrupt final input is released without decoding it", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    bucket.seed(rowOf(db).pointer!, "{not json");
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);

    expect((await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).released).toBe(1);
    expect(bucket.keys()).toEqual([]);
    expect(rowOf(db).pointer).toBeNull();
  });

  test("a dead-lettered row is released like a settled one", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settlement_dead_letter = 'claim-stamp-unowned' WHERE attempt_id = ?")
      .run(ATTEMPT);

    expect((await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).released).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });

  test("an open row is never a release candidate", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');

    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({
      released: 0,
      pending: 0,
      faults: 0,
      next: null,
    });
    expect(bucket.keys()).toHaveLength(1);
  });

  test("a legacy inline-only final row is reclaimed without touching the bucket", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);
    const bucket = createFakeReviewInputBucket();

    expect((await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).released).toBe(1);
    expect(rowOf(db).legacy).toBeNull();
  });

  test("a stuck batch cannot starve the rows behind it", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    const ids = Array.from({ length: 30 }, (_, index) => `attempt-${String(index).padStart(2, "0")}`);
    for (const attemptId of ids) {
      seedRow(db, attemptId);
      await store(db, bucket, `{"v":"${attemptId}"}`, attemptId);
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?")
        .run(attemptId);
    }
    const stuck = new Set(ids.slice(0, 25).map((attemptId) => rowOf(db, attemptId).pointer!));
    for (const key of stuck) bucket.failDeleteKeys.add(key);

    // A failed object delete never strands the row: D1 clears first, and the
    // page that fills its limit resumes AFTER its last key.
    const first = await releaseFinalInputs(bucket.bucket, db, { limit: 25 });
    expect(first).toMatchObject({ released: 25, faults: 0, next: ids[24]! });
    await writeInputSweepCursor(db, "release", first.next);

    const second = await releaseFinalInputs(bucket.bucket, db, {
      limit: 25,
      after: await readInputSweepCursor(db, "release"),
    });
    expect(second.released).toBe(5);
    expect(second.next).toBeNull();

    for (const attemptId of ids) expect(rowOf(db, attemptId).pointer).toBeNull();
  });
});

describe("orphan reaping against concurrent writers", () => {
  const now = 10 * 86_400_000;
  const DAY = 86_400_000;

  test("a publication that lands after the reaper's selection is never deleted", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    // An old object nobody points at: the reaper's candidate.
    const stale = `review-input/${ATTEMPT}/00000000-0000-4000-8000-000000000000`;
    bucket.seed(stale, json, new Date(now - 2 * DAY));

    // The publication happens AFTER the candidate was chosen AND after the
    // pre-delete re-check, i.e. as the delete is about to land.
    bucket.onDelete = async () => {
      expect(await store(db, bucket, json)).toBe("stored");
    };
    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 100,
    });
    bucket.onDelete = undefined;

    // The old key is gone, and the pointer names a key this pass never selected.
    expect(pass.deleted).toBe(1);
    expect(bucket.objects.has(stale)).toBe(false);
    const pointer = rowOf(db).pointer!;
    expect(pointer).not.toBe(stale);
    expect(bucket.objects.has(pointer)).toBe(true);
    expect((await readWorkflowInput(bucket.bucket, db, ATTEMPT)).kind).toBe("ok");
  });

  test("an object referenced between selection and deletion is not deleted", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    // A previous crash left the object; nobody points at it any more and it is
    // older than the retention window.
    await store(db, bucket, json);
    const stored = rowOf(db).pointer!;
    db.raw.prepare("UPDATE review_attempt_handoffs SET workflow_input_key = NULL WHERE attempt_id = ?").run(ATTEMPT);
    bucket.objects.get(stored)!.uploaded = new Date(now - 2 * DAY);

    // Between selection and deletion a writer re-takes that pointer.
    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 100,
      beforeDelete: async () => {
        db.raw
          .prepare("UPDATE review_attempt_handoffs SET workflow_input_key = ? WHERE attempt_id = ?")
          .run(stored, ATTEMPT);
      },
    });

    expect(pass.deleted).toBe(0);
    expect(bucket.objects.has(stored)).toBe(true);
    expect(rowOf(db).pointer).toBe(stored);
  });

  test("an object refreshed after its put is not collected", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    const stale = `review-input/${ATTEMPT}/11111111-1111-4111-8111-111111111111`;
    bucket.seed(stale, "{}", new Date(now - 2 * DAY));

    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 100,
      beforeDelete: () => {
        bucket.objects.get(stale)!.uploaded = new Date(now - 1_000);
      },
    });

    expect(pass.deleted).toBe(0);
    expect(bucket.objects.has(stale)).toBe(true);
  });
});

describe("orphan reaping advances across pages", () => {
  const now = 10 * 86_400_000;
  const DAY = 86_400_000;

  test("a later page is reached through the persisted cursor", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    // Two retained objects fill the first page; the orphan sorts behind them.
    const first = `review-input/aaa/11111111-1111-4111-8111-111111111111`;
    const second = `review-input/aab/22222222-2222-4222-8222-222222222222`;
    bucket.seed(first, "{}", new Date(now - 2 * DAY));
    bucket.seed(second, "{}", new Date(now - 2 * DAY));
    bucket.seed(`review-input/zzz/33333333-3333-4333-8333-333333333333`, "{}", new Date(now - 2 * DAY));
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, workflow_input_key)
         VALUES ('delivery:a', 'aaa', '{}', 'owed', 1, 1, ?), ('delivery:b', 'aab', '{}', 'owed', 1, 1, ?)`,
      )
      .run(first, second);

    const pageOne = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 2,
      after: await readInputSweepCursor(db, "orphan"),
    });
    expect(pageOne.scanned).toBe(2);
    expect(pageOne.deleted).toBe(0);
    expect(pageOne.next).toBe(second);
    await writeInputSweepCursor(db, "orphan", pageOne.next);

    const pageTwo = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 2,
      after: await readInputSweepCursor(db, "orphan"),
    });
    expect(pageTwo.deleted).toBe(1);
    expect(pageTwo.next).toBeNull();
    await writeInputSweepCursor(db, "orphan", pageTwo.next);

    expect(bucket.keys()).toEqual([first, second]);
    expect(await readInputSweepCursor(db, "orphan")).toBeNull();
  });

  test("a first-page candidate fault still advances the cursor and reaches the later page", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    const stuck = `review-input/aaa/11111111-1111-4111-8111-111111111111`;
    const healthy = `review-input/aab/22222222-2222-4222-8222-222222222222`;
    const later = `review-input/zzz/33333333-3333-4333-8333-333333333333`;
    bucket.seed(stuck, "{}", new Date(now - 2 * DAY));
    bucket.seed(healthy, "{}", new Date(now - 2 * DAY));
    bucket.seed(later, "{}", new Date(now - 2 * DAY));
    // One candidate's HEAD keeps rejecting: the page still reports its progress.
    bucket.failHeadKeys.add(stuck);

    const pageOne = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 2,
    });
    expect(pageOne.deleted).toBe(1);
    expect(pageOne.next).toBe(healthy);
    await writeInputSweepCursor(db, "orphan", pageOne.next);

    // The later page is reached through the persisted cursor; the failed key is
    // retried after the sweep wraps.
    const pageTwo = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 2,
      after: await readInputSweepCursor(db, "orphan"),
    });
    expect(pageTwo.deleted).toBe(1);
    expect(pageTwo.next).toBeNull();
    expect(bucket.keys()).toEqual([stuck]);
  });

  test("a rejected batch delete isolates the failing key instead of pinning the page", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    const stuck = `review-input/aaa/11111111-1111-4111-8111-111111111111`;
    const healthy = `review-input/aab/22222222-2222-4222-8222-222222222222`;
    bucket.seed(stuck, "{}", new Date(now - 2 * DAY));
    bucket.seed(healthy, "{}", new Date(now - 2 * DAY));
    bucket.failDeleteKeys.add(stuck);

    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 100,
    });
    expect(pass.deleted).toBe(1);
    expect(pass.next).toBeNull();
    expect(bucket.keys()).toEqual([stuck]);
  });

  test("pointer lookups are bounded by the page, never a whole-table read", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    const seeded = `review-input/${ATTEMPT}/44444444-4444-4444-8444-444444444444`;
    bucket.seed(seeded, "{}", new Date(now - 2 * DAY));
    // A pointer far outside the page must not be consulted at all.
    seedRow(db, "zzz-unrelated");
    await storeWorkflowInput(bucket.bucket, db, {
      attemptId: "zzz-unrelated",
      deliveryKey: "delivery:zzz-unrelated",
      json: "{}",
      dueMs: 1,
      nowMs: 1,
      retentionMs: RETENTION,
    });
    const statements: Array<{ sql: string; binds: number }> = [];
    const recording = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return {
          bind: (...values: unknown[]) => {
            statements.push({ sql, binds: values.length });
            return statement.bind(...values);
          },
          first: () => statement.first(),
          all: () => statement.all(),
          run: () => statement.run(),
        };
      },
      batch: (list: never) => db.batch(list),
    };

    const pass = await reapReviewInputOrphans(bucket.bucket, recording as never, {
      uploadedBeforeMs: now - DAY,
      limit: 100,
    });

    expect(pass.deleted).toBe(1);
    // Every pointer read names the page's keys explicitly and stays under D1's
    // bind cap: database work and memory follow the page, never the table.
    const pointerReads = statements.filter((statement) => statement.sql.includes("workflow_input_key IN ("));
    expect(pointerReads.length).toBeGreaterThan(0);
    for (const statement of pointerReads) {
      expect(statement.binds).toBeGreaterThan(0);
      expect(statement.binds).toBeLessThanOrEqual(90);
    }
  });
});

describe("promotion loses to settlement", () => {
  test("a row that becomes final mid-promotion keeps no object reference and the object is reapable", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1,"prepared":{}}');
    const bucket = createFakeReviewInputBucket();
    bucket.onPut = () => {
      db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);
    };

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toEqual({
      promoted: 0,
      reclaimed: 0,
      scanned: 1,
    });
    expect(rowOf(db).pointer).toBeNull();
    expect(bucket.keys()).toHaveLength(1);

    // The next pass reclaims the final row's inline bytes, and the object the
    // lost CAS left behind is unreferenced, so the sweep owns it.
    bucket.onPut = undefined;
    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toEqual({
      promoted: 0,
      reclaimed: 1,
      scanned: 0,
    });
    expect(rowOf(db).legacy).toBeNull();
    const orphan = bucket.keys()[0]!;
    bucket.objects.get(orphan)!.uploaded = new Date(0);
    // The lost promotion's claim is what keeps that object alive until it ages.
    expect((await releaseStaleInputClaims(db, { createdBeforeMs: Date.now(), limit: 100 })).retired).toBe(1);
    expect(
      (await reapReviewInputOrphans(bucket.bucket, db, { uploadedBeforeMs: Date.now(), limit: 100 })).deleted,
    ).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });
});

describe("no publication into a key the sweep could have selected", () => {
  const DAY = 86_400_000;

  test("a key the store returns already old enough is abandoned for a fresh one", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const written: string[] = [];
    const json = '{"v":1}';
    bucket.onPut = (key) => {
      written.push(key);
      // The store handed this key back already older than the retention window.
      if (written.length === 1) bucket.objects.get(key)!.uploaded = new Date(0);
    };

    expect(await store(db, bucket, json)).toBe("stored");

    const pointer = rowOf(db).pointer!;
    expect(written).toHaveLength(2);
    expect(pointer).toBe(written[1]!);
    expect(pointer).not.toBe(written[0]!);
    expect(bucket.objects.has(pointer)).toBe(true);
    expect((await readWorkflowInput(bucket.bucket, db, ATTEMPT)).kind).toBe("ok");
  });

  test("bytes swept just after the CAS are repaired by MOVING the pointer to a fresh key", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const written: string[] = [];
    const json = '{"v":1}';
    // The reaper's delete, paused before this pass, lands between the pre-CAS
    // freshness proof and the post-CAS read of the same key.
    let heads = 0;
    bucket.onPut = (key) => {
      written.push(key);
      // The repair's own claim is retired before ITS cas: the move must retry
      // under a further fresh key, not publish the retired one.
      if (written.length === 2) db.raw.prepare("DELETE FROM review_input_claims").run();
    };
    bucket.onHead = (key) => {
      heads += 1;
      if (heads === 2) bucket.objects.delete(key);
    };

    expect(await store(db, bucket, json)).toBe("stored");
    bucket.onHead = undefined;
    bucket.onPut = undefined;

    const pointer = rowOf(db).pointer!;
    expect(pointer).not.toBe(written[0]!);
    expect(pointer).not.toBe(written[1]!);
    expect(pointer).toBe(written[2]!);
    expect(bucket.objects.has(pointer)).toBe(true);
    expect((await readWorkflowInput(bucket.bucket, db, ATTEMPT)).kind).toBe("ok");
  });

  test("a failed promotion repair is loud, not counted, and leaves the bytes promotable", async () => {
    const db = createMigratedTestD1();
    const json = '{"version":1,"prepared":{}}';
    seedLegacyRow(db, json);
    const bucket = createFakeReviewInputBucket();
    // The promoted key is swept between the promotion CAS and the read that
    // proves it fresh, so the pass enters repair.
    let heads = 0;
    bucket.onHead = (key) => {
      heads += 1;
      if (heads === 2) bucket.objects.delete(key);
    };
    // Every repair attempt's own claim is retired before ITS cas: the move
    // exhausts its attempts and cannot publish any key.
    let puts = 0;
    bucket.onPut = () => {
      puts += 1;
      if (puts > 1) db.raw.prepare("DELETE FROM review_input_claims").run();
    };

    await expect(backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).rejects.toThrow(
      /could not be repaired behind its pointer/,
    );
    // The CAS had cleared the inline bytes; the failed repair hands them back
    // instead of leaving the row pointing at bytes nothing may publish.
    expect(rowOf(db)).toMatchObject({ pointer: null, legacy: json });

    bucket.onHead = undefined;
    bucket.onPut = undefined;
    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toEqual({
      promoted: 1,
      reclaimed: 0,
      scanned: 1,
    });
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "ok", json, verified: true });
  });

  test("a delayed promotion CAS publishes a fresh key, never the one the reaper selected", async () => {
    const db = createMigratedTestD1();
    const json = '{"version":1,"prepared":{}}';
    seedLegacyRow(db, json);
    const bucket = createFakeReviewInputBucket();
    const written: string[] = [];
    // The first key comes back already sweepable: promotion must abandon it.
    bucket.onPut = (key) => {
      written.push(key);
      if (written.length === 1) bucket.objects.get(key)!.uploaded = new Date(0);
    };

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10, retentionMs: RETENTION })).toMatchObject({
      promoted: 1,
    });

    const pointer = rowOf(db).pointer!;
    expect(pointer).toBe(written[1]!);
    expect(pointer).not.toBe(written[0]!);
    // The abandoned key's claim is what keeps it alive until it ages; once
    // retired, only that key is sweepable — the published one is fresh.
    expect((await releaseStaleInputClaims(db, { createdBeforeMs: Date.now(), limit: 100 })).retired).toBe(1);
    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: Date.now() - 1_000,
      limit: 100,
    });
    expect(pass.deleted).toBe(1);
    expect(bucket.objects.has(pointer)).toBe(true);
    expect((await readWorkflowInput(bucket.bucket, db, ATTEMPT)).kind).toBe("ok");
    expect(DAY).toBe(RETENTION);
  });
});

describe("publication claims fence keys before their objects exist", () => {
  test("a paused reaper selects nothing between the claim+put and the pointer CAS", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    let published = "";
    let reaped: Awaited<ReturnType<typeof reapReviewInputOrphans>> | null = null;
    bucket.onPut = async (key) => {
      published = key;
      // The object exists and the CAS has NOT run. By time it is already
      // sweepable (cutoff = now); only the claim fences it.
      reaped = await reapReviewInputOrphans(bucket.bucket, db, {
        uploadedBeforeMs: Date.now(),
        limit: 100,
      });
    };

    expect(await store(db, bucket, json)).toBe("stored");
    bucket.onPut = undefined;

    expect(reaped).toMatchObject({ scanned: 1, deleted: 0 });
    const pointer = rowOf(db).pointer!;
    expect(pointer).toBe(published);
    expect(bucket.objects.has(pointer)).toBe(true);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "ok", json, verified: true });
    // The pointer finalizes publication: no claim is left behind.
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims").get()).toEqual({ n: 0 });
  });

  test("an abandoned claim ages out with the retention window and releases its object", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    // A writer claimed a key and died before its pointer landed.
    const key = `review-input/${ATTEMPT}/55555555-5555-4555-8555-555555555555`;
    bucket.seed(key, "{}", new Date(0));
    db.raw
      .prepare("INSERT INTO review_input_claims (object_key, attempt_id, created_ms) VALUES (?, ?, ?)")
      .run(key, ATTEMPT, Date.now());

    // Inside the window: fenced, never selected, never retired.
    expect((await reapReviewInputOrphans(bucket.bucket, db, { uploadedBeforeMs: Date.now(), limit: 100 })).deleted).toBe(0);
    expect((await releaseStaleInputClaims(db, { createdBeforeMs: Date.now() - RETENTION, limit: 100 })).retired).toBe(0);

    // Past the window the claim retires, and only then is the object the sweep's.
    expect((await releaseStaleInputClaims(db, { createdBeforeMs: Date.now(), limit: 100 })).retired).toBe(1);
    expect((await reapReviewInputOrphans(bucket.bucket, db, { uploadedBeforeMs: Date.now(), limit: 100 })).deleted).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });

  test("a claim whose pointer exists is never retired", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    const pointer = rowOf(db).pointer!;
    db.raw
      .prepare("INSERT INTO review_input_claims (object_key, attempt_id, created_ms) VALUES (?, ?, ?)")
      .run(pointer, ATTEMPT, 1);

    expect((await releaseStaleInputClaims(db, { createdBeforeMs: Date.now(), limit: 100 })).retired).toBe(0);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims").get()).toEqual({ n: 1 });
    expect(bucket.objects.has(pointer)).toBe(true);
  });
});

describe("claim retirement is a bounded progressing page", () => {
  test("a 1000-key referenced prefix is walked page by page, then the abandoned claim retires and the cursor wraps", async () => {
    const db = createMigratedTestD1();
    const abandoned = `review-input/${ATTEMPT}/99999999-9999-4999-8999-999999999999`;
    const claim = db.raw.prepare(
      "INSERT INTO review_input_claims (object_key, attempt_id, created_ms) VALUES (?, ?, ?)",
    );
    const published = db.raw.prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, workflow_input_key)
       VALUES (?, ?, '{}', 'owed', 1, 1, ?)`,
    );
    db.raw.transaction(() => {
      for (let index = 0; index < 1_000; index += 1) {
        const id = `attempt-${String(index).padStart(4, "0")}`;
        const key = `review-input/${id}/00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
        claim.run(key, id, 1);
        published.run(`delivery:${id}`, id, key);
      }
      claim.run(abandoned, "attempt-abandoned", 2);
    })();

    let cursor: string | null = null;
    let retired = 0;
    let passes = 0;
    do {
      const pass = await releaseStaleInputClaims(db, {
        createdBeforeMs: Date.now(),
        limit: 25,
        after: cursor,
      });
      // Every pass is bounded: no page ever exceeds its limit.
      expect(pass.scanned).toBeLessThanOrEqual(25);
      retired += pass.retired;
      passes += 1;
      cursor = pass.next;
    } while (cursor !== null && passes < 100);

    // 1001 candidates at 25 a page: the walk needs 41 passes, and the abandoned
    // claim behind the whole referenced prefix is finally reached.
    expect(passes).toBe(41);
    expect(retired).toBe(1);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims WHERE object_key = ?").get(abandoned),
    ).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims").get()).toEqual({ n: 1_000 });

    // Wraparound: an exhausted range restarts, and the referenced claims stay.
    const wrapped = await releaseStaleInputClaims(db, { createdBeforeMs: Date.now(), limit: 25 });
    expect(wrapped.retired).toBe(0);
    expect(wrapped.scanned).toBe(25);
    expect(wrapped.next).not.toBeNull();
  });
});

describe("a retired claim cannot be published into", () => {
  test("a claim retired while the writer is paused before its CAS forces a fresh key", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    const written: string[] = [];
    let retired = 0;
    bucket.onPut = (key) => {
      written.push(key);
      // The cleanup ages the claim out between the put and the CAS — exactly the
      // window a timestamp-only fence cannot cover.
      if (written.length === 1) retired += db.raw.prepare("DELETE FROM review_input_claims").run().changes;
    };

    expect(await store(db, bucket, json)).toBe("stored");
    bucket.onPut = undefined;

    expect(retired).toBe(1);
    const pointer = rowOf(db).pointer!;
    // The swept key is never published: the retry claimed a NEW key.
    expect(pointer).toBe(written[1]!);
    expect(pointer).not.toBe(written[0]!);
    expect(bucket.objects.has(pointer)).toBe(true);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "ok", json, verified: true });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_claims").get()).toEqual({ n: 0 });
  });
});
