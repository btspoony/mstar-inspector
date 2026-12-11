import { describe, expect, test } from "bun:test";

import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";
import { createFakeReviewInputBucket, type FakeReviewInputBucket } from "../../tests/helpers/review-input-bucket";
import {
  ReviewInputChunkConflictError,
  ReviewInputChunkGcError,
  readWorkflowInput,
  reapReviewInputOrphans,
  releaseReviewInput,
  storeWorkflowInput,
} from "./review-input-store";
import {
  REVIEW_INPUT_CHUNK_BYTES,
  chunkKeyFor,
  parseReviewInputManifest,
  parseReviewInputManifestKey,
  planReviewInputManifest,
  reviewInputManifestKey,
} from "./review-input-manifest";

const RETENTION = 86_400_000;

function seedRow(db: TestD1, attemptId: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, '{}', 'owed', 1, 1)`,
    )
    .run(`delivery:${attemptId}`, attemptId);
}

function pointerOf(db: TestD1, attemptId: string): string | null {
  const row = db.raw
    .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
    .get(attemptId) as { pointer: string | null } | null;
  return row?.pointer ?? null;
}

function sha256(text: string | Uint8Array): string {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(text);
  return hash.digest("hex");
}

function identity(attemptId: string, json: string) {
  return {
    appId: "app-1",
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    headSha: "a".repeat(40),
    attemptId,
    _digest: sha256(json),
  };
}

function store(
  db: TestD1,
  bucket: FakeReviewInputBucket,
  json: string,
  attemptId: string,
  headSha = "a".repeat(40),
) {
  const { _digest, ...rest } = identity(attemptId, json);
  void _digest;
  return storeWorkflowInput(bucket.bucket, db, {
    attemptId,
    deliveryKey: `delivery:${attemptId}`,
    json,
    dueMs: 1,
    nowMs: 1,
    retentionMs: RETENTION,
    deadlineMs: Date.now() + 60_000,
    identity: { ...rest, headSha },
  });
}

/** A manifest's chunks are content-addressed and 1 MiB at a time. */
function chunkKeysOf(json: string): string[] {
  const bytes = new TextEncoder().encode(json);
  const keys: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += REVIEW_INPUT_CHUNK_BYTES) {
    keys.push(chunkKeyFor(sha256(bytes.subarray(offset, offset + REVIEW_INPUT_CHUNK_BYTES))));
  }
  return keys;
}

describe("review input manifest arithmetic", () => {
  test("planning is deterministic and repeated identical chunks stay repeated", async () => {
    const body = "x".repeat(REVIEW_INPUT_CHUNK_BYTES);
    const json = `${body}${body}`; // two identical full chunks
    const before = new TextEncoder().encode(json);
    const plan = await planReviewInputManifest({ attemptId: "a", headSha: "b".repeat(40), bytes: before });
    expect(plan.manifest.bytes).toBe(before.byteLength);
    expect(plan.manifest.chunks).toHaveLength(2);
    expect(plan.manifest.chunks[0]!.key).toBe(plan.manifest.chunks[1]!.key);
    expect(parseReviewInputManifest(JSON.parse(plan.json))).toEqual(plan.manifest);
  });

  test("manifest keys validate every path component and reject separators", () => {
    const key = reviewInputManifestKey({
      appId: "app",
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
      headSha: "a".repeat(40),
      attemptId: "attempt-1",
    });
    expect(parseReviewInputManifestKey(key)).toEqual({
      key,
      attemptId: "attempt-1",
    });
    expect(() =>
      reviewInputManifestKey({
        appId: "app/evil",
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        headSha: "a".repeat(40),
        attemptId: "attempt-1",
      }),
    ).toThrow(/safe path component/);
  });
});

describe("chunk publication and reuse", () => {
  test("two attempts with identical bytes share chunks but not manifests", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    seedRow(db, "attempt-b");
    const json = '{"same":true}';

    expect(await store(db, bucket, json, "attempt-a")).toBe("stored");
    expect(await store(db, bucket, json, "attempt-b")).toBe("stored");

    const a = pointerOf(db, "attempt-a")!;
    const b = pointerOf(db, "attempt-b")!;
    expect(a).not.toBe(b);
    expect(a.startsWith("review-input-manifests/")).toBe(true);
    expect(bucket.keys().filter((key) => key.startsWith("review-input-chunks/"))).toHaveLength(
      chunkKeysOf(json).length,
    );

    const read = await readWorkflowInput(bucket.bucket, db, "attempt-a");
    expect(read).toEqual({ kind: "ok", json, verified: true });
  });

  test("a conflicting chunk object is never overwritten", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    const json = '{"conflict":true}';
    const chunkKey = chunkKeysOf(json)[0]!;
    bucket.seed(chunkKey, "not the content this address names");

    await expect(store(db, bucket, json, "attempt-a")).rejects.toBeInstanceOf(ReviewInputChunkConflictError);
    expect(new TextDecoder().decode(bucket.objects.get(chunkKey)!.bytes)).toBe(
      "not the content this address names",
    );
    expect(pointerOf(db, "attempt-a")).toBeNull();
  });

  test("a deletion lock first blocks publication with no pointer", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    const json = '{"locked":true}';
    const chunkKey = chunkKeysOf(json)[0]!;
    db.raw.prepare("INSERT INTO review_input_chunk_deletions (chunk_key, created_ms) VALUES (?, ?)").run(chunkKey, 1);

    await expect(store(db, bucket, json, "attempt-a")).rejects.toBeInstanceOf(ReviewInputChunkGcError);
    expect(pointerOf(db, "attempt-a")).toBeNull();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_manifest_chunks").get()).toEqual({ n: 0 });
  });

  test("a publication claim first makes the chunk sweep leave the object", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    const json = '{"claimed":true}';
    await store(db, bucket, json, "attempt-a");
    const chunkKey = chunkKeysOf(json)[0]!;
    db.raw
      .prepare("INSERT INTO review_input_chunk_claims (chunk_key, owner_key, created_ms) VALUES (?, ?, ?)")
      .run(chunkKey, "publisher-owner", 1);

    const pass = await reapReviewInputOrphans(bucket.bucket, db, {
      lane: "orphan-chunks",
      uploadedBeforeMs: Date.now() + 1_000,
      limit: 10,
    });
    expect(pass.deleted).toBe(0);
    expect(bucket.objects.has(chunkKey)).toBe(true);
  });
});

describe("manifest reads and release", () => {
  test("a missing or corrupt chunk is a fault, never a shorter input", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    const json = '{"read":true}';
    await store(db, bucket, json, "attempt-a");
    const chunkKey = chunkKeysOf(json)[0]!;

    bucket.objects.delete(chunkKey);
    expect(await readWorkflowInput(bucket.bucket, db, "attempt-a")).toEqual({
      kind: "fault",
      fault: "object-missing",
    });

    bucket.seed(chunkKey, "corrupt");
    expect(await readWorkflowInput(bucket.bucket, db, "attempt-a")).toEqual({
      kind: "fault",
      fault: "object-corrupt",
    });
  });

  test("release clears refs before deleting chunks and preserves a shared chunk", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    seedRow(db, "attempt-b");
    const shared = `{"shared":true,"pad":"${"z".repeat(1_200_000)}"}`;
    await store(db, bucket, shared, "attempt-a");
    await store(db, bucket, shared, "attempt-b");
    const chunks = chunkKeysOf(shared);
    expect(chunks.length).toBeGreaterThan(1);

    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 9 WHERE attempt_id = 'attempt-a'").run();
    expect(await releaseReviewInput(bucket.bucket, db, "attempt-a")).toBe(true);
    expect(pointerOf(db, "attempt-a")).toBeNull();
    for (const key of chunks) expect(bucket.objects.has(key)).toBe(true);

    db.raw.prepare("UPDATE review_attempt_handoffs SET settled_ms = 9 WHERE attempt_id = 'attempt-b'").run();
    expect(await releaseReviewInput(bucket.bucket, db, "attempt-b")).toBe(true);
    for (const key of chunks) expect(bucket.objects.has(key)).toBe(false);
  });

  test("a lost chunk claim at the pointer CAS publishes no dangling refs", async () => {
    const db = createMigratedTestD1();
    const bucket = createFakeReviewInputBucket();
    seedRow(db, "attempt-a");
    const json = '{"cas":true}';
    const original = db.raw;
    const racing: TestD1 = {
      ...db,
      prepare(sql: string) {
        return original.prepare(sql);
      },
      batch(statements: unknown[]) {
        // The retirement lane runs between put and CAS: drop every claim first,
        // on every attempt, so no pointer CAS can ever satisfy its guards.
        if (statements.length > 1) original.prepare("DELETE FROM review_input_chunk_claims").run();
        return db.batch(statements as never);
      },
    } as unknown as TestD1;

    await expect(store(racing, bucket, json, "attempt-a")).rejects.toThrow();
    expect(pointerOf(db, "attempt-a")).toBeNull();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM review_input_manifest_chunks").get()).toEqual({ n: 0 });
  });
});
