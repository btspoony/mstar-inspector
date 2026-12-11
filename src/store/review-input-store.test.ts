import { describe, expect, test } from "bun:test";

import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";
import { createFakeReviewInputBucket, type FakeReviewInputBucket } from "../../tests/helpers/review-input-bucket";
import {
  backfillReviewInputs,
  parseReviewInputPointer,
  readInputSweepCursor,
  releaseFinalInputs,
  readWorkflowInput,
  reapReviewInputOrphans,
  releaseReviewInput,
  storeWorkflowInput,
  writeInputSweepCursor,
} from "./review-input-store";

const ATTEMPT = "attempt-1";
const DELIVERY = `delivery:${ATTEMPT}`;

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

function store(db: TestD1, bucket: FakeReviewInputBucket, json: string) {
  return storeWorkflowInput(bucket.bucket, db, {
    attemptId: ATTEMPT,
    deliveryKey: DELIVERY,
    json,
    dueMs: 5,
    nowMs: 7,
  });
}

describe("review input objects", () => {
  test("first write stores the bytes at their content address and the pointer on the row", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"prepared":{"headSha":"abc"}}')).toBe("stored");

    const row = rowOf(db);
    expect(row.pointer).toMatch(/^review-input\/attempt-1\/[0-9a-f]{64}$/);
    expect(row.due).toBe(5);
    expect(bucket.keys()).toEqual([row.pointer!]);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"prepared":{"headSha":"abc"}}',
      verified: true,
    });
  });

  test("the object key is deterministic: the same bytes names the same object", async () => {
    const db = createMigratedTestD1();
    seedRow(db, "attempt-a");
    seedRow(db, "attempt-b");
    const bucket = createFakeReviewInputBucket();

    await storeWorkflowInput(bucket.bucket, db, {
      attemptId: "attempt-a",
      deliveryKey: "delivery:attempt-a",
      json: '{"same":true}',
      dueMs: 1,
      nowMs: 1,
    });
    await storeWorkflowInput(bucket.bucket, db, {
      attemptId: "attempt-b",
      deliveryKey: "delivery:attempt-b",
      json: '{"same":true}',
      dueMs: 1,
      nowMs: 1,
    });

    const a = parseReviewInputPointer(rowOf(db, "attempt-a").pointer!)!;
    const b = parseReviewInputPointer(rowOf(db, "attempt-b").pointer!)!;
    expect(a.digest).toBe(b.digest);
    expect(bucket.keys()).toHaveLength(2);
  });

  test("an identical replay is idempotent and writes no second object", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("stored");
    expect(await store(db, bucket, '{"v":1}')).toBe("unchanged");
    expect(bucket.keys()).toHaveLength(1);
    expect(rowOf(db).pointer).toBe(bucket.keys()[0]!);
  });

  test("a conflicting replay is refused and the first bytes stay authoritative", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("stored");
    const pointer = rowOf(db).pointer;
    expect(await store(db, bucket, '{"v":2}')).toBe("conflict");

    expect(rowOf(db).pointer).toBe(pointer!);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "ok", json: '{"v":1}', verified: true });
    // The loser's bytes are an orphan the retention sweep reclaims, never read.
    expect(bucket.keys()).toHaveLength(2);
  });

  test("an attempt with no handoff row reports missing, never stored", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("missing");
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({ kind: "absent" });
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
  });

  test("an object replaced at the same key is never verified input", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    bucket.seed(rowOf(db).pointer!, '{"v":"replaced"}');

    // Readable for a caller that must conclude about the attempt, never usable
    // as the admitted input: its bytes do not hash to its own address.
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"v":"replaced"}',
      verified: false,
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

  test("a legacy row is still written once: the same bytes idempotent, different bytes conflict", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"v":1}');
    const bucket = createFakeReviewInputBucket();

    expect(await store(db, bucket, '{"v":1}')).toBe("unchanged");
    expect(await store(db, bucket, '{"v":2}')).toBe("conflict");
    expect(rowOf(db).pointer).toBeNull();
    expect(rowOf(db).legacy).toBe('{"v":1}');
  });

  test("the backfill promotes the inline bytes to a pointer and reclaims the D1 value", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1,"prepared":{}}');
    const bucket = createFakeReviewInputBucket();

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10 })).toEqual({
      promoted: 1,
      reclaimed: 0,
      scanned: 1,
    });

    expect(rowOf(db).legacy).toBeNull();
    expect(rowOf(db).pointer).toBe(bucket.keys()[0]!);
    expect(await readWorkflowInput(bucket.bucket, db, ATTEMPT)).toEqual({
      kind: "ok",
      json: '{"version":1,"prepared":{}}',
      verified: true,
    });
  });

  test("a backfill pass touches nothing it did not promote", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db);

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10 })).toEqual({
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

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10 })).toEqual({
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

describe("review input orphan retention", () => {
  const DAY = 86_400_000;
  const now = 10 * DAY;

  test("only objects no row points at, past the retention window, are deleted", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    const referenced = rowOf(db).pointer!;
    bucket.objects.get(referenced)!.uploaded = new Date(now - 2 * DAY);
    bucket.seed("review-input/attempt-loser/deadbeef", "{}", new Date(now - 2 * DAY));
    bucket.seed("review-input/attempt-loser/young", "{}", new Date(now - 1_000));

    expect((await reapReviewInputOrphans(bucket.bucket, db, { uploadedBeforeMs: now - DAY, limit: 100 })).deleted).toBe(1);

    expect(bucket.keys()).toEqual([referenced, "review-input/attempt-loser/young"]);
  });

  test("an object inside the window is never collected, even with no pointer", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    bucket.seed("review-input/attempt-1/fresh", "{}", new Date(now - 1_000));

    expect((await reapReviewInputOrphans(bucket.bucket, db, { uploadedBeforeMs: now - DAY, limit: 100 })).deleted).toBe(0);
    expect(bucket.keys()).toHaveLength(1);
  });
});

describe("final-row input deletion is a durable duty", () => {
  test("a failed R2 delete keeps the obligation and the next pass discharges it", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);
    const pointer = rowOf(db).pointer;

    // The teardown path may already have "succeeded" — this duty does not care.
    bucket.failDelete = true;
    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({ released: 0, pending: 1, faults: 1 });
    expect(rowOf(db).pointer).toBe(pointer);
    expect(bucket.keys()).toHaveLength(1);

    bucket.failDelete = false;
    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({ released: 1, pending: 0, faults: 0 });
    expect(rowOf(db).pointer).toBeNull();
    expect(bucket.keys()).toEqual([]);
  });

  test("a corrupt final input is released without decoding it", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');
    const pointer = rowOf(db).pointer!;
    bucket.seed(pointer, "{not json");
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);

    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({ released: 1, pending: 0, faults: 0 });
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

    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({ released: 1, pending: 0, faults: 0 });
    expect(bucket.keys()).toEqual([]);
  });

  test("an open row is never a release candidate", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    await store(db, bucket, '{"v":1}');

    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({ released: 0, pending: 0, faults: 0 });
    expect(bucket.keys()).toHaveLength(1);
  });

  test("a legacy inline-only final row is reclaimed without touching the bucket", async () => {
    const db = createMigratedTestD1();
    seedLegacyRow(db, '{"version":1}');
    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 99 WHERE attempt_id = ?").run(ATTEMPT);
    const bucket = createFakeReviewInputBucket();

    expect(await releaseFinalInputs(bucket.bucket, db, { limit: 10 })).toEqual({ released: 1, pending: 0, faults: 0 });
    expect(rowOf(db).legacy).toBeNull();
  });
});

describe("orphan reaping against concurrent writers", () => {
  const now = 10 * 86_400_000;

  test("an object referenced between selection and deletion is not deleted", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    // A previous crash left the object at its content address; nobody points at
    // it any more and it is older than the retention window.
    await storeWorkflowInput(bucket.bucket, db, { attemptId: ATTEMPT, deliveryKey: DELIVERY, json, dueMs: 1, nowMs: 1 });
    const stored = rowOf(db).pointer!;
    db.raw.prepare("UPDATE review_attempt_handoffs SET workflow_input_key = NULL WHERE attempt_id = ?").run(ATTEMPT);
    bucket.objects.get(stored)!.uploaded = new Date(now - 2 * 86_400_000);

    // Between selection and deletion the writer re-takes the address and commits
    // its pointer: the re-check must see both.
    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - 86_400_000,
      limit: 100,
      beforeDelete: async () => {
        await storeWorkflowInput(bucket.bucket, db, { attemptId: ATTEMPT, deliveryKey: DELIVERY, json, dueMs: 1, nowMs: 1 });
      },
    });

    expect(pass.deleted).toBe(0);
    expect(rowOf(db).pointer).toBe(stored);
    expect(bucket.objects.has(stored)).toBe(true);
  });

  test("a reused object is rewritten young, so a stale age cannot reach it", async () => {
    const db = createMigratedTestD1();
    seedRow(db);
    const bucket = createFakeReviewInputBucket();
    const json = '{"v":1}';
    await storeWorkflowInput(bucket.bucket, db, { attemptId: ATTEMPT, deliveryKey: DELIVERY, json, dueMs: 1, nowMs: 1 });
    const key = rowOf(db).pointer!;
    bucket.objects.get(key)!.uploaded = new Date(0);

    // A replay reuses the same address: the rewrite refreshes its age.
    expect(await store(db, bucket, json)).toBe("unchanged");
    expect(bucket.objects.get(key)!.uploaded.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("orphan reaping advances across pages", () => {
  const now = 10 * 86_400_000;
  const DAY = 86_400_000;

  test("a later page is reached through the persisted cursor", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    // Two retained objects fill the first page; the orphan sorts behind them.
    bucket.seed(`review-input/aaa/${"1".repeat(64)}`, "{}", new Date(now - 2 * DAY));
    bucket.seed(`review-input/aab/${"2".repeat(64)}`, "{}", new Date(now - 2 * DAY));
    bucket.seed(`review-input/zzz/${"3".repeat(64)}`, "{}", new Date(now - 2 * DAY));
    const first = `review-input/aaa/${"1".repeat(64)}`;
    const second = `review-input/aab/${"2".repeat(64)}`;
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
      after: await readInputSweepCursor(db),
    });
    expect(pageOne.scanned).toBe(2);
    expect(pageOne.deleted).toBe(0);
    expect(pageOne.next).toBe(second);
    await writeInputSweepCursor(db, pageOne.next);

    const pageTwo = await reapReviewInputOrphans(bucket.bucket, db, {
      uploadedBeforeMs: now - DAY,
      limit: 2,
      after: await readInputSweepCursor(db),
    });
    expect(pageTwo.deleted).toBe(1);
    expect(pageTwo.next).toBeNull();
    await writeInputSweepCursor(db, pageTwo.next);

    expect(bucket.keys()).toEqual([first, second]);
    expect(await readInputSweepCursor(db)).toBeNull();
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

    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10 })).toEqual({
      promoted: 0,
      reclaimed: 0,
      scanned: 1,
    });
    expect(rowOf(db).pointer).toBeNull();
    expect(bucket.keys()).toHaveLength(1);

    // The next pass reclaims the final row's inline bytes, and the object the
    // lost CAS left behind is unreferenced, so the sweep owns it.
    bucket.onPut = undefined;
    expect(await backfillReviewInputs(bucket.bucket, db, { limit: 10 })).toEqual({
      promoted: 0,
      reclaimed: 1,
      scanned: 0,
    });
    expect(rowOf(db).legacy).toBeNull();
    const orphan = bucket.keys()[0]!;
    bucket.objects.get(orphan)!.uploaded = new Date(0);
    expect(
      (await reapReviewInputOrphans(bucket.bucket, db, { uploadedBeforeMs: Date.now(), limit: 100 })).deleted,
    ).toBe(1);
    expect(bucket.keys()).toEqual([]);
  });
});
