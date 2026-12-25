/**
 * The prepared review input's byte store: private R2 objects, with D1 holding the
 * pointer that makes an object readable.
 *
 * New writes publish a content-addressed CHUNK MANIFEST: fixed-size chunks live
 * under `review-input-chunks/<sha256>` (shared by every attempt that needs the
 * same bytes) and a manifest object under a fresh
 * `review-input-manifests/<app>/<owner>/<repo>/<pr>/<head>/<attempt>/<uuid>` key
 * names their order. Legacy whole-object pointers (`review-input/<attempt>/<uuid>`)
 * remain readable and releasable; the two prefixes never overlap, so a reader
 * never has to guess which shape a pointer names.
 *
 * Chunks are immutable. Reuse is idempotent only after an existing object's size
 * and digest are verified; a conflicting object faults and is never overwritten.
 * A shared chunk is protected by per-publication claims plus a GC deletion lock.
 *
 * The bucket is private (no public bucket, no custom domain): the only readers
 * are the Worker's own bindings and the sandbox, through short-lived presigned
 * URLs.
 */
import type { R2Bucket } from "@cloudflare/workers-types";
import type { D1Like } from "./types";
import {
  REVIEW_INPUT_CHUNK_PREFIX,
  REVIEW_INPUT_MANIFEST_PREFIX,
  chunkKeyFor,
  bytesToDigest,
  parseReviewInputManifest,
  parseReviewInputManifestKey,
  planReviewInputManifest,
  reviewInputManifestKey,
  type ReviewInputManifest,
  type ReviewInputManifestIdentity,
} from "./review-input-manifest";

/** The legacy whole-object prefix. */
const OBJECT_PREFIX = "review-input/";
const OBJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Chunks read in a bounded parallel window when the Worker reassembles. */
const CHUNK_READ_CONCURRENCY = 4;
/**
 * Objects this store may delete in ONE pass. The pre-delete re-check costs a head
 * per object, so the deletion batch is kept far under the list page.
 */
const DELETE_CAP = 100;
/** D1 caps a statement at 100 bound parameters; the re-check stays under it. */
const MAX_BINDS = 90;
/** The persisted continuation cursors this store keeps. */
export type ReviewInputSweepLane =
  | "orphan"
  | "orphan-manifests"
  | "orphan-chunks"
  | "release"
  | "claim-retirement";

/** A fresh, never-before-used key for one attempt's input bytes. */
export function reviewInputKey(attemptId: string, objectId = crypto.randomUUID()): string {
  return `${OBJECT_PREFIX}${attemptId}/${objectId}`;
}

/** A stored row's pointer, decoded. `null` for anything this store never wrote. */
export type ReviewInputPointer =
  | { kind: "object"; key: string; attemptId: string; objectId: string }
  | { kind: "manifest"; key: string; attemptId: string };

/**
 * Decode a stored pointer. A legacy inline snapshot (or any other text) is not a
 * key: answering `null` keeps a body from ever being reinterpreted as one.
 */
export function parseReviewInputPointer(key: string): ReviewInputPointer | null {
  const manifest = parseReviewInputManifestKey(key);
  if (manifest !== null) return { kind: "manifest", ...manifest };
  if (!key.startsWith(OBJECT_PREFIX)) return null;
  const parts = key.slice(OBJECT_PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  const [attemptId, objectId] = parts as [string, string];
  if (attemptId === "" || !OBJECT_ID_RE.test(objectId)) return null;
  return { kind: "object", key, attemptId, objectId };
}

/**
 * Why a stored input could not be read. Each is a FAULT, never an absence: the
 * row names bytes the store cannot produce, which is a fact about the store and
 * not a licence to run something else.
 */
export type ReviewInputFault = "pointer-unreadable" | "object-missing" | "object-corrupt";

export type ReviewInputRead =
  /**
   * The bytes. `verified` answers "does this contradict the recorded decision?":
   * with an admission digest it means the bytes hash to it; with no decision yet
   * (a crash between the write and the admission) there is nothing to contradict
   * and the caller's decode is the gate. A body that FAILS the digest is still
   * handed to a caller that must reach a conclusion about the attempt, never run.
   */
  | { kind: "ok"; json: string; verified: boolean }
  /** Neither a pointer nor legacy bytes — the attempt owns no stored input. */
  | { kind: "absent" }
  | { kind: "fault"; fault: ReviewInputFault };

type HandoffInputRow = { pointer: string | null; legacy: string | null; digest: string | null };

/** The existence predicate every lane uses: inline OR object bytes. */
const HAS_INPUT_SQL = "(workflow_input_key IS NOT NULL OR workflow_input_json IS NOT NULL)";
const FINAL_SQL = "(settled_ms IS NOT NULL OR settlement_dead_letter IS NOT NULL)";

const INPUT_ROW_SQL = `SELECT workflow_input_key AS pointer,
                              workflow_input_json AS legacy,
                              json_extract(payload_json, '$.knownInputAdmission.digest') AS digest
                         FROM review_attempt_handoffs WHERE attempt_id = ?`;

async function digestOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The window that decides whether a key may be published into: an object at
 * least this old can already be selected by the orphan sweep, so a pointer must
 * never come to name one. It is the platform's retention setting, passed in —
 * never a second tunable of this module's own.
 */
export type ReviewInputFreshness = { retentionMs: number; deadlineMs?: number };
/** Puts one transfer spends before the store refuses to publish anything. */
const FRESH_ATTEMPTS = 3;

async function isFresh(bucket: R2Bucket, key: string, retentionMs: number): Promise<boolean> {
  const head = await bucket.head(key);
  return head !== null && Date.now() - head.uploaded.getTime() < retentionMs;
}

/**
 * Publish the bytes under a FRESH key, FENCED by a durable claim taken before the
 * object exists.
 *
 * The claim is the protocol, not the timestamp: a key named in
 * `review_input_claims` is never selected by the sweep, so no delete can already
 * be in flight when the pointer lands — however long the put → CAS delay is. A
 * key the store did not keep, or handed back already sweepable, is abandoned (its
 * claim ages out with the configured retention) and the next attempt uses a new
 * key, bounded by the attempt's own deadline.
 */
async function publishFreshKey(
  bucket: R2Bucket,
  db: D1Like,
  attemptId: string,
  bytes: Uint8Array,
  freshness: ReviewInputFreshness,
): Promise<string> {
  for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt += 1) {
    if (freshness.deadlineMs !== undefined && Date.now() >= freshness.deadlineMs) break;
    const key = reviewInputKey(attemptId);
    // CLAIM FIRST: the sweep excludes claimed keys, so nothing can have selected
    // this one before the object exists.
    await db
      .prepare(`INSERT INTO review_input_claims (object_key, attempt_id, created_ms) VALUES (?, ?, ?)`)
      .bind(key, attemptId, Date.now())
      .run();
    await bucket.put(key, bytes);
    if (await isFresh(bucket, key, freshness.retentionMs)) return key;
    // Abandoned: the claim stays as the fence until its retention window closes.
  }
  throw new Error("the review input object could not be published behind a fresh key");
}

/** The pointer finalizes publication: the claim has done its work. */
async function releaseInputClaim(db: D1Like, key: string): Promise<void> {
  await db.prepare(`DELETE FROM review_input_claims WHERE object_key = ?`).bind(key).run();
}

/**
 * Point the row at a FRESH key holding the same bytes. Used after a pointer has
 * landed on bytes that are gone or already old enough to be swept: the OLD key is
 * never rewritten (a delete may already have selected it), so the repair is a
 * claimed new object plus one compare-and-swap of the pointer, old → new.
 *
 * The move's CAS REQUIRES the new key's claim to still exist: if the claim
 * cleanup retired it while this writer was paused, the move is refused and the
 * next attempt claims a new key — a swept key is never published.
 */
async function movePointerToFreshKey(
  bucket: R2Bucket,
  db: D1Like,
  input: { attemptId: string; from: string; bytes: Uint8Array; retentionMs: number },
): Promise<boolean> {
  for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt += 1) {
    const key = await publishFreshKey(bucket, db, input.attemptId, input.bytes, {
      retentionMs: input.retentionMs,
    });
    const moved = await db
      .prepare(
        `UPDATE review_attempt_handoffs SET workflow_input_key = ?
          WHERE attempt_id = ? AND workflow_input_key = ?
            AND EXISTS (SELECT 1 FROM review_input_claims c WHERE c.object_key = ?)`,
      )
      .bind(key, input.attemptId, input.from, key)
      .run();
    if (moved.meta.changes === 1) {
      await releaseInputClaim(db, key);
      return true;
    }
  }
  return false;
}

/** Bounded re-reads of one object: a rejected get/body is transient, not an answer. */
const OBJECT_READ_ATTEMPTS = 3;

/**
 * One object's bytes. A rejected get or body read is a TRANSIENT store fault, so
 * it is re-read a bounded number of times before the caller refuses; an absent
 * object is an ANSWER and is returned at once, never retried as transport.
 */
async function readObjectBytes(bucket: R2Bucket, key: string): Promise<Uint8Array | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const object = await bucket.get(key);
      return object === null ? null : new Uint8Array(await object.arrayBuffer());
    } catch (err) {
      if (attempt >= OBJECT_READ_ATTEMPTS) throw err;
    }
  }
}

/**
 * One manifest object, strictly parsed. A missing object is an ANSWER; a body
 * that does not parse or names another attempt contradicts the pointer.
 */
async function readManifest(
  bucket: R2Bucket,
  key: string,
  attemptId: string,
): Promise<{ kind: "ok"; manifest: ReviewInputManifest } | { kind: "missing" } | { kind: "corrupt" }> {
  const bytes = await readObjectBytes(bucket, key);
  if (bytes === null) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { kind: "corrupt" };
  }
  const manifest = parseReviewInputManifest(parsed);
  if (manifest === null || manifest.attemptId !== attemptId) return { kind: "corrupt" };
  return { kind: "ok", manifest };
}

/** Reassemble one manifest's chunks, verifying every boundary and the total. */
async function readManifestBytes(
  bucket: R2Bucket,
  manifest: ReviewInputManifest,
): Promise<{ kind: "ok"; bytes: Uint8Array } | { kind: "missing" } | { kind: "corrupt" }> {
  const assembled = new Uint8Array(manifest.bytes);
  let offset = 0;
  for (let start = 0; start < manifest.chunks.length; start += CHUNK_READ_CONCURRENCY) {
    const page = manifest.chunks.slice(start, start + CHUNK_READ_CONCURRENCY);
    const bodies = await Promise.all(page.map((chunk) => readObjectBytes(bucket, chunk.key)));
    for (let index = 0; index < page.length; index += 1) {
      const chunk = page[index]!;
      const body = bodies[index]!;
      if (body === null) return { kind: "missing" };
      if (body.byteLength !== chunk.bytes) return { kind: "corrupt" };
      if (
        bytesToDigest(
          new Uint8Array(await crypto.subtle.digest("SHA-256", body as unknown as ArrayBuffer)),
        ) !== chunk.digest
      ) {
        return { kind: "corrupt" };
      }
      assembled.set(body, offset);
      offset += chunk.bytes;
    }
  }
  if (bytesToDigest(new Uint8Array(await crypto.subtle.digest("SHA-256", assembled as unknown as ArrayBuffer))) !== manifest.digest) {
    return { kind: "corrupt" };
  }
  return { kind: "ok", bytes: assembled };
}

/**
 * Read one attempt's stored input.
 *
 * A pointer's bytes are verified against the digest D1's admission recorded, so a
 * replaced object is never confused with input. A row written before the object
 * store existed still holds its exact bytes inline; those are returned as-is
 * until the backfill promotes them, never reinterpreted — and when the row also
 * recorded a digest, those bytes must hash to it before anything may decode them.
 */
export async function readWorkflowInput(
  bucket: R2Bucket,
  db: D1Like,
  attemptId: string,
): Promise<ReviewInputRead> {
  const row = await db.prepare(INPUT_ROW_SQL).bind(attemptId).first<HandoffInputRow>();
  if (row === null) return { kind: "absent" };
  if (row.pointer === null) {
    if (row.legacy === null) return { kind: "absent" };
    // A row written before admission recorded no digest and has nothing to
    // contradict; one that did is held to it exactly like a pointer's bytes.
    return {
      kind: "ok",
      json: row.legacy,
      verified:
        row.digest === null ||
        (await digestOf(new TextEncoder().encode(row.legacy))) === row.digest,
    };
  }
  const pointer = parseReviewInputPointer(row.pointer);
  if (pointer === null || pointer.attemptId !== attemptId) return { kind: "fault", fault: "pointer-unreadable" };
  if (pointer.kind === "manifest") {
    const read = await readManifest(bucket, pointer.key, attemptId);
    if (read.kind === "missing") return { kind: "fault", fault: "object-missing" };
    if (read.kind === "corrupt") return { kind: "fault", fault: "object-corrupt" };
    const bytes = await readManifestBytes(bucket, read.manifest);
    if (bytes.kind === "missing") return { kind: "fault", fault: "object-missing" };
    if (bytes.kind === "corrupt") return { kind: "fault", fault: "object-corrupt" };
    return {
      kind: "ok",
      json: new TextDecoder().decode(bytes.bytes),
      verified: row.digest === null || (await digestOf(bytes.bytes)) === row.digest,
    };
  }
  const bytes = await readObjectBytes(bucket, pointer.key);
  if (bytes === null) return { kind: "fault", fault: "object-missing" };
  return {
    kind: "ok",
    json: new TextDecoder().decode(bytes),
    verified: row.digest === null || (await digestOf(bytes)) === row.digest,
  };
}

/**
 * What a write against an attempt that already owns bytes concluded. `"missing"`
 * is a row that owns nothing yet; `"object-missing"` is a row that POINTS at
 * bytes the store cannot produce — a store fault, never a different-bytes
 * conflict, so no caller may adopt either as input.
 */
export type ReviewInputWriteOutcome = "stored" | "unchanged" | "conflict" | "missing" | "object-missing";

/** A chunk publisher found a GC deletion lock: retry later, never write into it. */
export class ReviewInputChunkGcError extends Error {
  constructor(readonly chunkKey: string) {
    super("a review input chunk is locked for deletion — retrying the publication later");
    this.name = "ReviewInputChunkGcError";
  }
}

/** An existing content-addressed object contradicts its own digest. Never overwritten. */
export class ReviewInputChunkConflictError extends Error {
  constructor(readonly chunkKey: string) {
    super("a review input chunk contradicts its content address — refusing to overwrite it");
    this.name = "ReviewInputChunkConflictError";
  }
}

/**
 * Claim one chunk for publication, atomically refusing while a GC deletion lock
 * exists. This is the publisher half of the race: a GC that locked first makes
 * the claim insert zero rows; a publisher that claimed first is visible to the
 * GC's own claim check, which then aborts.
 */
async function claimChunk(db: D1Like, chunkKey: string, ownerKey: string): Promise<void> {
  const claimed = await db
    .prepare(
      `INSERT INTO review_input_chunk_claims (chunk_key, owner_key, created_ms)
       SELECT ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM review_input_chunk_deletions WHERE chunk_key = ?
        )
       ON CONFLICT DO NOTHING`,
    )
    .bind(chunkKey, ownerKey, Date.now(), chunkKey)
    .run();
  if (claimed.meta.changes !== 1) {
    // Re-ensuring a chunk inside the SAME publication already owns its claim;
    // only a claim this owner does not hold means the GC locked first.
    const own = await db
      .prepare(`SELECT 1 AS present FROM review_input_chunk_claims WHERE chunk_key = ? AND owner_key = ?`)
      .bind(chunkKey, ownerKey)
      .first<{ present: number }>();
    if (own === null) throw new ReviewInputChunkGcError(chunkKey);
  }
}

async function releaseChunkClaim(db: D1Like, chunkKey: string, ownerKey: string): Promise<void> {
  await db
    .prepare(`DELETE FROM review_input_chunk_claims WHERE chunk_key = ? AND owner_key = ?`)
    .bind(chunkKey, ownerKey)
    .run();
}

/**
 * Publish one immutable chunk. An existing object is reused ONLY after its size
 * and SHA-256 verify; a conflicting object faults and is never overwritten. The
 * per-publication claim is taken BEFORE the deletion-lock check, so a concurrent
 * GC that locked first is seen here and aborts this publication (and a GC that
 * looks after this claim sees it and aborts its delete).
 */
async function ensureChunk(
  bucket: R2Bucket,
  db: D1Like,
  ownerKey: string,
  chunk: { key: string; bytes: number; digest: string },
  body: Uint8Array,
): Promise<void> {
  await claimChunk(db, chunk.key, ownerKey);
  const existing = await readObjectBytes(bucket, chunk.key);
  if (existing !== null) {
    if (existing.byteLength !== chunk.bytes || (await digestOf(existing)) !== chunk.digest) {
      await releaseChunkClaim(db, chunk.key, ownerKey);
      throw new ReviewInputChunkConflictError(chunk.key);
    }
    return;
  }
  await bucket.put(chunk.key, body);
  const head = await bucket.head(chunk.key);
  if (head === null || head.size !== chunk.bytes) {
    throw new Error("a review input chunk was not stored at its content address");
  }
}

/**
 * Persist the immutable input for one attempt, ONCE, as a chunk manifest. Same
 * bytes are idempotent; a DIFFERENT value for an attempt that already stored one
 * is a refusal (`"conflict"`), because the prepared attempt is the input every
 * later adoption collects from — redefining it would change what gets published.
 *
 * Order is chunks, manifest, then the decision: a crash leaves only claimed
 * objects (the sweep's once their claims age) and never a pointer to no bytes.
 * The D1 CAS on a still-empty pointer is the write-once authority.
 */
export async function storeWorkflowInput(
  bucket: R2Bucket,
  db: D1Like,
  input: {
    attemptId: string;
    deliveryKey: string;
    json: string;
    dueMs: number;
    nowMs: number;
    /** The platform retention window: a key this old is never published into. */
    retentionMs: number;
    /** The attempt's frozen deadline bounds the fresh-key retries. */
    deadlineMs?: number;
    /** Absent keeps the legacy whole-object shape (old rows and fixtures). */
    identity?: ReviewInputManifestIdentity;
  },
): Promise<ReviewInputWriteOutcome> {
  if (input.identity === undefined) return storeLegacyWorkflowInput(bucket, db, input);
  const bytes = new TextEncoder().encode(input.json);
  const submitted = await digestOf(bytes);
  const plans = await planReviewInputManifest({
    attemptId: input.attemptId,
    headSha: input.identity.headSha,
    bytes,
  });
  if (plans.manifest.digest !== submitted) throw new Error("the review input manifest digest contradicts its bytes");
  const readRow = () =>
    db
      .prepare(
        `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy
           FROM review_attempt_handoffs WHERE attempt_id = ? AND delivery_key = ?`,
      )
      .bind(input.attemptId, input.deliveryKey)
      .first<HandoffInputRow>();
  /** Classify an attempt that already owns bytes: only THEIR content decides. */
  const existingOutcome = async (row: HandoffInputRow | null): Promise<ReviewInputWriteOutcome> => {
    if (row === null) return "missing";
    if (row.pointer !== null) {
      const pointer = parseReviewInputPointer(row.pointer);
      if (pointer === null) return "object-missing";
      const read = await readWorkflowInput(bucket, db, input.attemptId);
      if (read.kind !== "ok") return "object-missing";
      return read.verified && (await digestOf(new TextEncoder().encode(read.json))) === submitted
        ? "unchanged"
        : "conflict";
    }
    if (row.legacy !== null) return row.legacy === input.json ? "unchanged" : "conflict";
    return "missing";
  };

  const before = await readRow();
  if (before === null || before.pointer !== null || before.legacy !== null) return existingOutcome(before);

  const ownerKey = `publish:${input.attemptId}:${crypto.randomUUID()}`;
  const uniqueChunks = new Map(plans.manifest.chunks.map((chunk, index) => [chunk.key, { chunk, body: plans.bodies[index]! }]));
  const claimed: string[] = [];
  try {
    for (const { chunk, body } of uniqueChunks.values()) {
      await ensureChunk(bucket, db, ownerKey, chunk, body);
      claimed.push(chunk.key);
    }
    for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt += 1) {
      // Re-ensure every chunk on each attempt: a retired claim may have let the
      // GC remove a chunk while this publisher was paused, and the pointer CAS
      // below re-proves each claim before it can reference them.
      for (const { chunk, body } of uniqueChunks.values()) await ensureChunk(bucket, db, ownerKey, chunk, body);
      const key = reviewInputManifestKey(input.identity);
      await db
        .prepare(`INSERT INTO review_input_claims (object_key, attempt_id, created_ms) VALUES (?, ?, ?)`)
        .bind(key, input.attemptId, Date.now())
        .run();
      await bucket.put(key, plans.json);
      const manifestBytes = await readObjectBytes(bucket, key);
      if (manifestBytes === null || (await digestOf(manifestBytes)) !== (await digestOf(new TextEncoder().encode(plans.json)))) {
        throw new Error("the review input manifest was not stored at its fresh key");
      }
      const guardedPointer = `EXISTS (SELECT 1 FROM review_attempt_handoffs h
                                        WHERE h.attempt_id = ? AND h.delivery_key = ? AND h.workflow_input_key = ?)`;
      const uniqueChunkKeys = Array.from(uniqueChunks.keys());
      // Guard D1's 100-parameter ceiling: 6 base binds + 2 per unique chunk (max 86).
      if (uniqueChunkKeys.length > 40) {
        throw new Error("storeWorkflowInput: unique chunk count exceeds D1 single-statement bind ceiling");
      }
      // Correctness first: the pointer may name these chunks only while THIS
      // publication still owns a claim on every one of them. A 1 MiB chunking
      // keeps a maximal admitted manifest at eight keys, far under the
      // statement's bind limit.
      const chunkClaimGuard = uniqueChunkKeys
        .map(
          () =>
            `AND EXISTS (SELECT 1 FROM review_input_chunk_claims cc
                          WHERE cc.chunk_key = ? AND cc.owner_key = ?)`,
        )
        .join("\n                ");
      const statements = [
        db
          .prepare(
            `UPDATE review_attempt_handoffs
                SET workflow_input_key = ?, adoption_next_attempt_ms = ?, updated_ms = ?
              WHERE attempt_id = ? AND delivery_key = ?
                AND workflow_input_key IS NULL AND workflow_input_json IS NULL
                AND EXISTS (SELECT 1 FROM review_input_claims c WHERE c.object_key = ?)
                ${chunkClaimGuard}`,
          )
          .bind(
            key,
            input.dueMs,
            input.nowMs,
            input.attemptId,
            input.deliveryKey,
            key,
            ...uniqueChunkKeys.flatMap((chunkKey) => [chunkKey, ownerKey]),
          ),
        ...plans.manifest.chunks.map((chunk, ordinal) =>
          db
            .prepare(
              `INSERT INTO review_input_manifest_chunks (manifest_key, chunk_key, ordinal)
               SELECT ?, ?, ? WHERE ${guardedPointer}`,
            )
            .bind(key, chunk.key, ordinal, input.attemptId, input.deliveryKey, key),
        ),
        ...Array.from(uniqueChunks.values()).map(({ chunk }) =>
          db
            .prepare(
              `INSERT OR IGNORE INTO review_input_chunks (object_key, attempt_id, bytes, created_ms)
               SELECT ?, ?, ?, ? WHERE ${guardedPointer}`,
            )
            .bind(chunk.key, input.attemptId, chunk.bytes, Date.now(), input.attemptId, input.deliveryKey, key),
        ),
      ];
      const [cas] = await db.batch(statements);
      await releaseInputClaim(db, key);
      // The CAS is the first statement: a lost CAS inserted no reference rows.
      if (cas?.meta.changes === 1) return "stored";
      const row = await readRow();
      if (row === null || row.pointer !== null || row.legacy !== null) return existingOutcome(row);
    }
    throw new Error("the review input manifest could not be published behind a fresh claim");
  } finally {
    for (const chunkKey of claimed) await releaseChunkClaim(db, chunkKey, ownerKey);
  }
}

/** The legacy whole-object write: one fresh key, no manifest. */
async function storeLegacyWorkflowInput(
  bucket: R2Bucket,
  db: D1Like,
  input: {
    attemptId: string;
    deliveryKey: string;
    json: string;
    dueMs: number;
    nowMs: number;
    retentionMs: number;
    deadlineMs?: number;
  },
): Promise<ReviewInputWriteOutcome> {
  const bytes = new TextEncoder().encode(input.json);
  const submitted = await digestOf(bytes);
  const readRow = () =>
    db
      .prepare(
        `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy
           FROM review_attempt_handoffs WHERE attempt_id = ? AND delivery_key = ?`,
      )
      .bind(input.attemptId, input.deliveryKey)
      .first<HandoffInputRow>();
  const existingOutcome = async (row: HandoffInputRow | null): Promise<ReviewInputWriteOutcome> => {
    if (row === null) return "missing";
    if (row.pointer !== null) {
      const read = await readWorkflowInput(bucket, db, input.attemptId);
      if (read.kind !== "ok") return "object-missing";
      return read.verified && (await digestOf(new TextEncoder().encode(read.json))) === submitted
        ? "unchanged"
        : "conflict";
    }
    if (row.legacy !== null) return row.legacy === input.json ? "unchanged" : "conflict";
    return "missing";
  };
  const before = await readRow();
  if (before === null || before.pointer !== null || before.legacy !== null) return existingOutcome(before);
  for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt += 1) {
    const key = await publishFreshKey(bucket, db, input.attemptId, bytes, {
      retentionMs: input.retentionMs,
      deadlineMs: input.deadlineMs,
    });
    const cas = await db
      .prepare(
        `UPDATE review_attempt_handoffs
            SET workflow_input_key = ?, adoption_next_attempt_ms = ?, updated_ms = ?
          WHERE attempt_id = ? AND delivery_key = ?
            AND workflow_input_key IS NULL AND workflow_input_json IS NULL
            AND EXISTS (SELECT 1 FROM review_input_claims c WHERE c.object_key = ?)`,
      )
      .bind(key, input.dueMs, input.nowMs, input.attemptId, input.deliveryKey, key)
      .run();
    if (cas.meta.changes === 1) {
      if (await isFresh(bucket, key, input.retentionMs)) {
        await releaseInputClaim(db, key);
      } else if (
        !(await movePointerToFreshKey(bucket, db, {
          attemptId: input.attemptId,
          from: key,
          bytes,
          retentionMs: input.retentionMs,
        }))
      ) {
        throw new Error("the review input object could not be repaired behind its pointer");
      }
      return "stored";
    }
    await releaseInputClaim(db, key);
    const row = await readRow();
    if (row === null || row.pointer !== null || row.legacy !== null) return existingOutcome(row);
  }
  throw new Error("the review input object could not be published behind a fresh claim");
}

/**
 * Promote legacy inline bytes into the object store under a FRESH key, then take
 * the pointer in ONE compare-and-swap that also proves the row is still non-final
 * and still holds the exact inline value the key was written for.
 *
 * A row that became final while the object write was in flight LOSES the CAS, so
 * promotion can never make a settled attempt reference input again. The object
 * that write left behind is unreferenced, and therefore the orphan sweep's once
 * it ages — the one bounded cost of losing that race. A key the store does not
 * return fresh is abandoned for a new one, never repaired in place.
 */
export async function backfillReviewInputs(
  bucket: R2Bucket,
  db: D1Like,
  input: { limit: number; retentionMs: number },
): Promise<{ promoted: number; reclaimed: number; scanned: number }> {
  // A final attempt's input is nobody's any more: reclaim the inline bytes
  // directly, without creating an object no lane could ever read.
  const reclaimed = await db
    .prepare(
      `UPDATE review_attempt_handoffs SET workflow_input_json = NULL
        WHERE workflow_input_json IS NOT NULL AND workflow_input_key IS NULL AND ${FINAL_SQL}`,
    )
    .run();
  const rows = await db
    .prepare(
      `SELECT attempt_id, workflow_input_json AS legacy FROM review_attempt_handoffs
        WHERE workflow_input_json IS NOT NULL AND workflow_input_key IS NULL AND NOT ${FINAL_SQL}
        ORDER BY created_ms, delivery_key
        LIMIT ?`,
    )
    .bind(input.limit)
    .all<{ attempt_id: string; legacy: string }>();
  let promoted = 0;
  for (const row of rows.results) {
    const bytes = new TextEncoder().encode(row.legacy);
    // Same rule as the live path: the promoted key must be provably fresh, and a
    // key that is not is abandoned for a new one.
    const key = await publishFreshKey(bucket, db, row.attempt_id, bytes, { retentionMs: input.retentionMs });
    const cas = await db
      .prepare(
        `UPDATE review_attempt_handoffs
            SET workflow_input_key = ?, workflow_input_json = NULL
          WHERE attempt_id = ? AND workflow_input_key IS NULL AND workflow_input_json = ?
            AND NOT ${FINAL_SQL}
            AND EXISTS (SELECT 1 FROM review_input_claims c WHERE c.object_key = ?)`,
      )
      .bind(key, row.attempt_id, row.legacy, key)
      .run();
    if (cas.meta.changes !== 1) continue;
    if (await isFresh(bucket, key, input.retentionMs)) {
      await releaseInputClaim(db, key);
    } else if (
      !(await movePointerToFreshKey(bucket, db, {
        attemptId: row.attempt_id,
        from: key,
        bytes,
        retentionMs: input.retentionMs,
      }))
    ) {
      // The CAS above already cleared the inline bytes: an unrepairable pointer
      // would take them with it. Hand them back under the pointer this pass
      // installed, so the row stays promotable, then refuse to count it.
      await db
        .prepare(
          `UPDATE review_attempt_handoffs
              SET workflow_input_key = NULL, workflow_input_json = ?
            WHERE attempt_id = ? AND workflow_input_key = ? AND workflow_input_json IS NULL`,
        )
        .bind(row.legacy, row.attempt_id, key)
        .run();
      throw new Error("the review input object could not be repaired behind its pointer");
    }
    promoted += 1;
  }
  return { promoted, reclaimed: reclaimed.meta.changes, scanned: rows.results.length };
}

/**
 * Delete a FINAL attempt's input and clear both columns. A row whose settlement
 * is not final keeps its input: an open lane may still collect it.
 *
 * Settled means settled: the deletion does not wait for, or depend on, the
 * sandbox teardown that runs beside it. This is the fast path; the durable duty
 * that retries a failed deletion is {@link releaseFinalInputs}.
 */
/** Every chunk key one manifest references, in ordinal order. */
async function manifestChunkKeys(db: D1Like, manifestKey: string): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT chunk_key FROM review_input_manifest_chunks
        WHERE manifest_key = ? ORDER BY ordinal`,
    )
    .bind(manifestKey)
    .all<{ chunk_key: string }>();
  return rows.results.map((row) => row.chunk_key);
}

/**
 * Delete one chunk only while it is unreferenced AND unclaimed. The deletion lock
 * is the mutual exclusion with publishers; a failed R2 delete keeps the lock so
 * a bounded retirement pass, not a second racing delete, owns the retry.
 */
async function deleteUnreferencedChunk(bucket: R2Bucket, db: D1Like, chunkKey: string): Promise<boolean> {
  const locked = await db
    .prepare(
      `INSERT INTO review_input_chunk_deletions (chunk_key, created_ms) VALUES (?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .bind(chunkKey, Date.now())
    .run();
  if (locked.meta.changes !== 1) return false;
  const referenced = await db
    .prepare(`SELECT 1 AS present FROM review_input_manifest_chunks WHERE chunk_key = ? LIMIT 1`)
    .bind(chunkKey)
    .first<{ present: number }>();
  const claimed = await db
    .prepare(`SELECT 1 AS present FROM review_input_chunk_claims WHERE chunk_key = ? LIMIT 1`)
    .bind(chunkKey)
    .first<{ present: number }>();
  if (referenced !== null || claimed !== null) {
    await db.prepare(`DELETE FROM review_input_chunk_deletions WHERE chunk_key = ?`).bind(chunkKey).run();
    return false;
  }
  try {
    await bucket.delete(chunkKey);
  } catch {
    return false;
  }
  await db.batch([
    db.prepare(`DELETE FROM review_input_chunk_deletions WHERE chunk_key = ?`).bind(chunkKey),
    db.prepare(`DELETE FROM review_input_chunks WHERE object_key = ?`).bind(chunkKey),
  ]);
  return true;
}

/**
 * Release one row's stored input. The D1 batch clears the pointer AND (for a
 * manifest) its reference rows together — a live pointer never loses its refs.
 * R2 deletion comes after and is best-effort: a failed manifest delete is the
 * manifest orphan sweep's, a failed chunk delete keeps its deletion lock until
 * the bounded retirement pass.
 */
async function releaseStoredInput(
  bucket: R2Bucket,
  db: D1Like,
  attemptId: string,
  pointer: string | null,
): Promise<boolean> {
  if (pointer === null) {
    const cleared = await db
      .prepare(
        `UPDATE review_attempt_handoffs SET workflow_input_key = NULL, workflow_input_json = NULL
          WHERE attempt_id = ? AND ${FINAL_SQL}`,
      )
      .bind(attemptId)
      .run();
    return cleared.meta.changes === 1;
  }
  const parsed = parseReviewInputPointer(pointer);
  if (parsed === null) return false;
  // Read the ordered refs BEFORE the batch deletes them: immediate chunk GC
  // after a successful clear only knows the keys captured here.
  const chunkKeys = parsed.kind === "manifest" ? await manifestChunkKeys(db, pointer) : [];
  const statements = [
    db
      .prepare(
        `UPDATE review_attempt_handoffs SET workflow_input_key = NULL, workflow_input_json = NULL
          WHERE attempt_id = ? AND ${FINAL_SQL} AND workflow_input_key = ?`,
      )
      .bind(attemptId, pointer),
    ...(parsed.kind === "manifest"
      ? [db.prepare(`DELETE FROM review_input_manifest_chunks WHERE manifest_key = ?`).bind(pointer)]
      : []),
  ];
  const [cleared] = await db.batch(statements);
  if (cleared?.meta.changes !== 1) return false;
  try {
    await bucket.delete(pointer);
  } catch {
    // The manifest/object orphan sweep retries after the retention window.
  }
  for (const chunkKey of chunkKeys) {
    await deleteUnreferencedChunk(bucket, db, chunkKey);
  }
  return true;
}

/**
 * Delete a FINAL attempt's input and clear both columns. A row whose settlement
 * is not final keeps its input: an open lane may still collect it.
 */
export async function releaseReviewInput(bucket: R2Bucket, db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy,
              settled_ms, settlement_dead_letter
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<HandoffInputRow & { settled_ms: number | null; settlement_dead_letter: string | null }>();
  if (row === null) return false;
  if (row.settled_ms === null && row.settlement_dead_letter === null) return false;
  if (row.pointer === null && row.legacy === null) return false;
  return releaseStoredInput(bucket, db, attemptId, row.pointer);
}

/**
 * The durable deletion duty: every FINAL row that still names input is released
 * and retried on the next pass until the object is gone and both columns are
 * cleared. A dead letter, a corrupt object and a failed R2 delete are all the
 * same duty — the ROW's finality decides, never a lane's success elsewhere.
 *
 * Work is keyset-paged from a persisted cursor, so rows whose deletes keep
 * failing cannot starve the rows behind them: a pass that fills its limit
 * resumes after its last attempt id, and one that does not fill it restarts from
 * the beginning (everything still listed is retried).
 *
 * The clear runs only after the delete returned, so a failed delete cannot be
 * recorded as discharged.
 */
export async function releaseFinalInputs(
  bucket: R2Bucket,
  db: D1Like,
  input: { limit: number; after?: string | null },
): Promise<{ released: number; pending: number; faults: number; next: string | null }> {
  const rows = await db
    .prepare(
      `SELECT attempt_id, workflow_input_key AS pointer FROM review_attempt_handoffs
        WHERE ${FINAL_SQL} AND ${HAS_INPUT_SQL} AND attempt_id > ?
        ORDER BY attempt_id
        LIMIT ?`,
    )
    .bind(input.after ?? "", input.limit)
    .all<{ attempt_id: string; pointer: string | null }>();
  let released = 0;
  let faults = 0;
  for (const row of rows.results) {
    try {
      if (await releaseStoredInput(bucket, db, row.attempt_id, row.pointer)) released += 1;
    } catch {
      // The row stays due: the next pass retries it, teardown notwithstanding.
      faults += 1;
    }
  }
  const next = rows.results.length < input.limit ? null : (rows.results.at(-1)?.attempt_id ?? null);
  return { released, pending: rows.results.length - released, faults, next };
}

/** Where one lane's last pass stopped. A completed pass resets to the start. */
export async function readInputSweepCursor(db: D1Like, lane: ReviewInputSweepLane): Promise<string | null> {
  const row = await db
    .prepare(`SELECT after_key FROM review_input_sweep WHERE id = ?`)
    .bind(lane)
    .first<{ after_key: string }>();
  return row?.after_key === undefined || row.after_key === "" ? null : row.after_key;
}

export async function writeInputSweepCursor(
  db: D1Like,
  lane: ReviewInputSweepLane,
  after: string | null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO review_input_sweep (id, after_key) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET after_key = excluded.after_key`,
    )
    .bind(lane, after ?? "")
    .run();
}

/**
 * Delete objects no row points at, once they are older than the retention
 * window, ONE list page per pass and starting where the last pass stopped — so a
 * page full of retained objects can never hide the pages behind it.
 *
 * `after` is this pass's start; the answer's `next` is where the next pass
 * resumes (`null` once the sweep reached the end, which restarts it).
 *
 * Only the page's own keys are looked up in D1 (in bounded chunks), so database
 * work and memory follow the page, never the table.
 *
 * A key is excluded when a row points at it OR a publication claim names it, and
 * the claim is what makes an in-flight publication safe: it is written BEFORE the
 * object exists, so no delete can already have selected that key — however long
 * the put → pointer-CAS delay is.
 *
 * `beforeDelete` runs after the candidate set is chosen and before anything is
 * deleted: it is the point at which a concurrent writer must already be visible,
 * so the re-check below is what decides. Every candidate is re-read for a live
 * pointer or claim and re-headed for its age, so an object that was referenced,
 * claimed or refreshed in the meantime is not deleted.
 *
 * One candidate's fault never pins the page: a failed head is skipped and a
 * rejected batch delete falls back to per-key deletes whose failures are
 * skipped too. The returned `next` is this page's own progress, so the keys that
 * did fail are retried after the sweep wraps instead of starving the pages
 * behind them.
 */
export async function reapReviewInputOrphans(
  bucket: R2Bucket,
  db: D1Like,
  input: {
    lane?: "orphan" | "orphan-manifests" | "orphan-chunks";
    uploadedBeforeMs: number;
    limit: number;
    after?: string | null;
    beforeDelete?: () => void | Promise<void>;
  },
): Promise<{ deleted: number; scanned: number; next: string | null }> {
  const lane = input.lane ?? "orphan";
  const prefix =
    lane === "orphan-manifests"
      ? REVIEW_INPUT_MANIFEST_PREFIX
      : lane === "orphan-chunks"
        ? REVIEW_INPUT_CHUNK_PREFIX
        : OBJECT_PREFIX;
  const listed = await bucket.list({
    prefix,
    limit: input.limit,
    ...(input.after == null ? {} : { startAfter: input.after }),
  });
  const last = listed.objects.at(-1)?.key ?? null;
  const next = listed.truncated ? last : null;
  const scanned = listed.objects.length;
  const stale = listed.objects.filter((object) => object.uploaded.getTime() <= input.uploadedBeforeMs);
  if (stale.length === 0) return { deleted: 0, scanned, next };

  const staleKeys = stale.map((object) => object.key);
  const fenced = new Set([
    ...(await livePointers(db, staleKeys)),
    ...(await claimedKeys(db, staleKeys)),
    ...(lane === "orphan-chunks" ? await liveChunkReferences(db, staleKeys) : []),
  ]);
  const candidates = staleKeys.filter((key) => !fenced.has(key)).slice(0, DELETE_CAP);
  if (candidates.length === 0) return { deleted: 0, scanned, next };

  await input.beforeDelete?.();

  if (lane === "orphan-chunks") {
    // The locked delete re-checks references and claims under the exclusion, so
    // a manifest that lands between the selection and this call keeps its chunk.
    let deleted = 0;
    for (const key of candidates) {
      try {
        const head = await bucket.head(key);
        if (head === null || head.uploaded.getTime() > input.uploadedBeforeMs) continue;
        if (await deleteUnreferencedChunk(bucket, db, key)) deleted += 1;
      } catch {
        // Retried after the sweep wraps.
      }
    }
    return { deleted, scanned, next };
  }

  // The re-check: a pointer or a publication claim that appeared, or an object
  // that was refreshed after its put, is no longer an orphan.
  const nowFenced = new Set([...(await livePointers(db, candidates)), ...(await claimedKeys(db, candidates))]);
  const deletable: string[] = [];
  for (const key of candidates) {
    if (nowFenced.has(key)) continue;
    try {
      const head = await bucket.head(key);
      if (head === null || head.uploaded.getTime() > input.uploadedBeforeMs) continue;
      deletable.push(key);
    } catch {
      // Unreadable this pass: it comes back after the sweep wraps.
    }
  }
  if (deletable.length === 0) return { deleted: 0, scanned, next };
  try {
    await bucket.delete(deletable);
    return { deleted: deletable.length, scanned, next };
  } catch {
    // A batch carrying a failed key must not stop the page: delete the rest one
    // by one and let the failures return after the wrap.
    let deleted = 0;
    for (const key of deletable) {
      try {
        await bucket.delete(key);
        deleted += 1;
      } catch {
        // Retried after the wrap.
      }
    }
    return { deleted, scanned, next };
  }
}

/** The keys a publication claim fences, asked in bounded chunks (primary key). */
async function claimedKeys(db: D1Like, keys: readonly string[]): Promise<Set<string>> {
  const claimed = new Set<string>();
  for (let index = 0; index < keys.length; index += MAX_BINDS) {
    const chunk = keys.slice(index, index + MAX_BINDS);
    const rows = await db
      .prepare(
        `SELECT object_key FROM review_input_claims
          WHERE object_key IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(...chunk)
      .all<{ object_key: string }>();
    for (const row of rows.results) claimed.add(row.object_key);
  }
  return claimed;
}

/**
 * Retire claims whose publication never finalized, once they are past the same
 * retention window the sweep uses.
 *
 * Work is a bounded AGE PAGE, not a filtered scan: the page reads at most `limit`
 * claims in `(created_ms, object_key)` order through the claims index — no
 * reference test in the selector, so a long run of published keys cannot make a
 * pass examine them all. The resume bound is a row-value comparison (one ordered
 * index SEARCH); the null cursor is the sentinel tuple below every real row. Only that page is checked against the pointers, and the
 * pass resumes after the LAST EXAMINED candidate whether or not any of them could
 * be retired. A full page therefore always advances; a short one means the range
 * is exhausted and the next pass starts over.
 *
 * The delete re-proves BOTH the exact candidate identity and pointer absence, so a
 * pointer that appears mid-pass keeps its claim.
 */
export async function releaseStaleInputClaims(
  db: D1Like,
  input: { createdBeforeMs: number; limit: number; after?: string | null },
): Promise<{ retired: number; scanned: number; next: string | null }> {
  const after = parseClaimCursor(input.after ?? null);
  const rows = await db
    .prepare(
      // ONE row-value lower bound, not a disjunction: SQLite then plans a single
      // ordered range SEARCH on the composite index, where `a > ? OR (a = ? AND b > ?)`
      // can degrade to a multi-index OR plus a temp sort.
      `SELECT object_key, created_ms FROM review_input_claims
        WHERE (created_ms, object_key) > (?, ?)
          AND created_ms <= ?
        ORDER BY created_ms, object_key
        LIMIT ?`,
    )
    .bind(
      after?.createdMs ?? -1,
      after?.objectKey ?? "",
      input.createdBeforeMs,
      input.limit,
    )
    .all<{ object_key: string; created_ms: number }>();
  const page = rows.results;
  if (page.length === 0) return { retired: 0, scanned: 0, next: null };

  const referenced = await livePointers(db, page.map((row) => row.object_key));
  let retired = 0;
  for (const row of page) {
    if (referenced.has(row.object_key)) continue;
    const deleted = await db
      .prepare(
        `DELETE FROM review_input_claims AS c
          WHERE c.object_key = ? AND c.created_ms = ?
            AND NOT EXISTS (
              SELECT 1 FROM review_attempt_handoffs h WHERE h.workflow_input_key = c.object_key
            )`,
      )
      .bind(row.object_key, row.created_ms)
      .run();
    retired += deleted.meta.changes;
  }
  const last = page.at(-1)!;
  return {
    retired,
    scanned: page.length,
    next: page.length < input.limit ? null : encodeClaimCursor({ createdMs: last.created_ms, objectKey: last.object_key }),
  };
}

/**
 * One retirement page's cursor. The `(created_ms, object_key)` pair is the order
 * the age index returns, so the next pass resumes exactly where this one stopped
 * even when every candidate on the page was referenced.
 */
type ClaimCursor = { createdMs: number; objectKey: string };

function encodeClaimCursor(cursor: ClaimCursor): string {
  // A key never contains `|`; the separator keeps one text cursor per lane.
  return `${cursor.createdMs}|${cursor.objectKey}`;
}

function parseClaimCursor(raw: string | null): ClaimCursor | null {
  if (raw === null || raw === "") return null;
  const separator = raw.indexOf("|");
  if (separator <= 0) return null;
  const createdMs = Number(raw.slice(0, separator));
  if (!Number.isSafeInteger(createdMs)) return null;
  return { createdMs, objectKey: raw.slice(separator + 1) };
}

/** Whether any installed manifest still references these chunk keys. */
async function liveChunkReferences(db: D1Like, keys: readonly string[]): Promise<Set<string>> {
  const referenced = new Set<string>();
  for (let index = 0; index < keys.length; index += MAX_BINDS) {
    const chunk = keys.slice(index, index + MAX_BINDS);
    const rows = await db
      .prepare(
        `SELECT DISTINCT chunk_key FROM review_input_manifest_chunks
          WHERE chunk_key IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(...chunk)
      .all<{ chunk_key: string }>();
    for (const row of rows.results) referenced.add(row.chunk_key);
  }
  return referenced;
}

/**
 * Retire chunk claims whose publication never finalized. A claim protects only
 * the publication window; once it is older than the retention window the chunk's
 * reference rows (or the orphan lane) are the authority.
 */
export async function releaseStaleChunkClaims(
  db: D1Like,
  input: { createdBeforeMs: number; limit: number },
): Promise<{ retired: number }> {
  const retired = await db
    .prepare(
      `DELETE FROM review_input_chunk_claims WHERE rowid IN (
         SELECT rowid FROM review_input_chunk_claims WHERE created_ms <= ? ORDER BY created_ms LIMIT ?
       )`,
    )
    .bind(input.createdBeforeMs, input.limit)
    .run();
  return { retired: retired.meta.changes };
}

/**
 * Retire deletion locks left by a failed R2 delete, so a later publisher or GC
 * pass may retry. The object's own absence is what the retry proves.
 */
export async function releaseStaleChunkDeletions(
  db: D1Like,
  input: { createdBeforeMs: number },
): Promise<{ retired: number }> {
  const retired = await db
    .prepare(`DELETE FROM review_input_chunk_deletions WHERE created_ms <= ?`)
    .bind(input.createdBeforeMs)
    .run();
  return { retired: retired.meta.changes };
}

/** What the sandbox must download: the manifest's ordered chunks, or one legacy object. */
export type StoredReviewInputDescriptor =
  | { kind: "object"; key: string }
  | { kind: "manifest"; key: string; chunks: Array<{ key: string; bytes: number; digest: string }> };

/**
 * Read only the small routing facts the descriptor needs: the pointer shape and,
 * for a manifest, its ordered chunk keys and sizes. Never the full bytes.
 */
export async function describeStoredReviewInput(
  db: D1Like,
  attemptId: string,
): Promise<StoredReviewInputDescriptor | null> {
  const row = await db
    .prepare(`SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ pointer: string | null }>();
  if (row === null || row.pointer === null) return null;
  const pointer = parseReviewInputPointer(row.pointer);
  if (pointer === null || pointer.attemptId !== attemptId) return null;
  if (pointer.kind === "object") return { kind: "object", key: pointer.key };
  const rows = await db
    .prepare(
      `SELECT mc.chunk_key AS key, mc.ordinal, c.bytes AS bytes
         FROM review_input_manifest_chunks mc
         LEFT JOIN review_input_chunks c ON c.object_key = mc.chunk_key
        WHERE mc.manifest_key = ? ORDER BY mc.ordinal`,
    )
    .bind(pointer.key)
    .all<{ key: string; ordinal: number; bytes: number | null }>();
  const chunks: Array<{ key: string; bytes: number; digest: string }> = [];
  for (const chunk of rows.results) {
    if (!Number.isSafeInteger(chunk.bytes) || (chunk.bytes as number) <= 0) {
      throw new Error("a review input manifest names a chunk with no recorded size");
    }
    const digest = chunk.key.slice(REVIEW_INPUT_CHUNK_PREFIX.length);
    if (chunkKeyFor(digest) !== chunk.key) throw new Error("a review input manifest names a malformed chunk key");
    chunks.push({ key: chunk.key, bytes: chunk.bytes as number, digest });
  }
  return { kind: "manifest", key: pointer.key, chunks };
}

/**
 * Prove the exact stored input is producible BEFORE the paid step, without
 * loading it: the pointer's manifest/object and every chunk it names exist at
 * the recorded size. A missing or short object is a store fault, never a run.
 */
export async function assertStoredReviewInputPresent(
  bucket: R2Bucket,
  db: D1Like,
  attemptId: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?`)
    .bind(attemptId)
    .first<{ pointer: string | null }>();
  if (row === null || row.pointer === null) return false;
  const pointer = parseReviewInputPointer(row.pointer);
  if (pointer === null || pointer.attemptId !== attemptId) return false;
  if (pointer.kind === "object") return (await bucket.head(pointer.key)) !== null;
  const manifestBytes = await readObjectBytes(bucket, pointer.key);
  if (manifestBytes === null) return false;
  let manifest: ReviewInputManifest | null;
  try {
    manifest = parseReviewInputManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
  } catch {
    return false;
  }
  if (manifest === null || manifest.attemptId !== attemptId) return false;
  for (const chunk of manifest.chunks) {
    const head = await bucket.head(chunk.key);
    if (head === null || head.size !== chunk.bytes) return false;
  }
  return true;
}

/** Whether any row points at these keys, asked in bounded chunks. */
async function livePointers(db: D1Like, keys: readonly string[]): Promise<Set<string>> {
  const referenced = new Set<string>();
  for (let index = 0; index < keys.length; index += MAX_BINDS) {
    const chunk = keys.slice(index, index + MAX_BINDS);
    const rows = await db
      .prepare(
        `SELECT workflow_input_key AS pointer FROM review_attempt_handoffs
          WHERE workflow_input_key IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(...chunk)
      .all<{ pointer: string }>();
    for (const row of rows.results) referenced.add(row.pointer);
  }
  return referenced;
}
