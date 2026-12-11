/**
 * The prepared review input's byte store: private R2 objects, with D1 holding the
 * pointer that makes an object readable.
 *
 * A pointer names a UNIQUE object (`review-input/<attemptId>/<uuid>`), never a
 * content address: no writer can ever publish into a key an earlier writer left
 * behind, so a sweep deleting an old orphan can never remove bytes a later
 * publication depends on. The bytes' identity is D1's: the admission records the
 * digest, and a read verifies the object against it.
 *
 * The bucket is private (no public bucket, no custom domain): the only readers
 * are the Worker's own bindings.
 */
import type { R2Bucket } from "@cloudflare/workers-types";
import type { D1Like } from "./types";

/** Every object this store owns lives under this prefix. */
const OBJECT_PREFIX = "review-input/";
const OBJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Objects this store may delete in ONE pass. The pre-delete re-check costs a head
 * per object, so the deletion batch is kept far under the list page.
 */
const DELETE_CAP = 100;
/** D1 caps a statement at 100 bound parameters; the re-check stays under it. */
const MAX_BINDS = 90;
/** The two persisted continuation cursors this store keeps. */
export type ReviewInputSweepLane = "orphan" | "release" | "claim-retirement";

/** A fresh, never-before-used key for one attempt's input bytes. */
export function reviewInputKey(attemptId: string, objectId = crypto.randomUUID()): string {
  return `${OBJECT_PREFIX}${attemptId}/${objectId}`;
}

/** A stored row's pointer, decoded. `null` for anything this store never wrote. */
export type ReviewInputPointer = { key: string; attemptId: string; objectId: string };

/**
 * Decode a stored pointer. A legacy inline snapshot (or any other text) is not a
 * key: answering `null` keeps a body from ever being reinterpreted as one.
 */
export function parseReviewInputPointer(key: string): ReviewInputPointer | null {
  if (!key.startsWith(OBJECT_PREFIX)) return null;
  const parts = key.slice(OBJECT_PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  const [attemptId, objectId] = parts as [string, string];
  if (attemptId === "" || !OBJECT_ID_RE.test(objectId)) return null;
  return { key, attemptId, objectId };
}

/**
 * Why a stored input could not be read. Each is a FAULT, never an absence: the
 * row names bytes the store cannot produce, which is a fact about the store and
 * not a licence to run something else.
 */
export type ReviewInputFault = "pointer-unreadable" | "object-missing";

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

/**
 * Persist the immutable input for one attempt, ONCE, under a FRESH key. Same
 * bytes are idempotent; a DIFFERENT value for an attempt that already stored one
 * is a refusal (`"conflict"`), because the prepared attempt is the input every
 * later adoption collects from — redefining it would change what gets published.
 *
 * Order is object FIRST, then the decision: a crash in between leaves an
 * unreferenced object (the orphan sweep's) and never a pointer to no bytes. The
 * D1 CAS on a still-empty pointer is the write-once authority: two writers can
 * never share a key, so the loser's bytes are simply their own orphan.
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
  /** Classify an attempt that already owns bytes: only THEIR content decides. */
  const existingOutcome = async (row: HandoffInputRow | null): Promise<ReviewInputWriteOutcome> => {
    if (row === null) return "missing";
    if (row.pointer !== null) {
      const existing = await readObjectBytes(bucket, row.pointer);
      // Bytes nobody can produce cannot be proved equal: a fault the reader
      // classifies, never a different-bytes conflict to adopt.
      if (existing === null) return "object-missing";
      const stored = await digestOf(existing);
      return stored === submitted ? "unchanged" : "conflict";
    }
    if (row.legacy !== null) return row.legacy === input.json ? "unchanged" : "conflict";
    return "missing";
  };

  const before = await readRow();
  if (before === null || before.pointer !== null || before.legacy !== null) return existingOutcome(before);

  for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt += 1) {
    // Object FIRST, then the decision: a crash in between leaves a CLAIMED object
    // (never selectable, then aged out by the claim retention) and never a pointer
    // to no bytes.
    const key = await publishFreshKey(bucket, db, input.attemptId, bytes, {
      retentionMs: input.retentionMs,
      deadlineMs: input.deadlineMs,
    });
    // The CAS REQUIRES the claim that fenced this key: if the claim cleanup
    // retired it while this writer was paused, nothing may be published into it.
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
      // The pointer landed: the claim is finalized. Only genuine storage loss can
      // leave the bytes unreadable here (the claim fenced every delete), and that
      // repair goes to a FRESH claimed key.
      if (await isFresh(bucket, key, input.retentionMs)) {
        await releaseInputClaim(db, key);
      } else if (!(await movePointerToFreshKey(bucket, db, {
        attemptId: input.attemptId,
        from: key,
        bytes,
        retentionMs: input.retentionMs,
      }))) {
        throw new Error("the review input object could not be repaired behind its pointer");
      }
      return "stored";
    }
    const row = await readRow();
    // A row that now owns bytes is settled: this submission lost to them.
    if (row === null || row.pointer !== null || row.legacy !== null) return existingOutcome(row);
    // The claim was retired (or a blank row was re-taken): claim a new key and try
    // again, never the key that is no longer fenced.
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
  if (row.pointer !== null) await bucket.delete(row.pointer);
  // Both columns: a settled attempt keeps no byte of its input anywhere.
  await db
    .prepare(
      `UPDATE review_attempt_handoffs SET workflow_input_key = NULL, workflow_input_json = NULL
        WHERE attempt_id = ? AND ${FINAL_SQL}`,
    )
    .bind(attemptId)
    .run();
  return true;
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
      if (row.pointer !== null) await bucket.delete(row.pointer);
      const cleared = await db
        .prepare(
          `UPDATE review_attempt_handoffs SET workflow_input_key = NULL, workflow_input_json = NULL
            WHERE attempt_id = ? AND ${FINAL_SQL}`,
        )
        .bind(row.attempt_id)
        .run();
      if (cleared.meta.changes === 1) released += 1;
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
    uploadedBeforeMs: number;
    limit: number;
    after?: string | null;
    beforeDelete?: () => void | Promise<void>;
  },
): Promise<{ deleted: number; scanned: number; next: string | null }> {
  const listed = await bucket.list({
    prefix: OBJECT_PREFIX,
    limit: input.limit,
    ...(input.after == null ? {} : { startAfter: input.after }),
  });
  const last = listed.objects.at(-1)?.key ?? null;
  const next = listed.truncated ? last : null;
  const scanned = listed.objects.length;
  const stale = listed.objects.filter((object) => object.uploaded.getTime() <= input.uploadedBeforeMs);
  if (stale.length === 0) return { deleted: 0, scanned, next };

  const staleKeys = stale.map((object) => object.key);
  const fenced = new Set([...(await livePointers(db, staleKeys)), ...(await claimedKeys(db, staleKeys))]);
  const candidates = staleKeys.filter((key) => !fenced.has(key)).slice(0, DELETE_CAP);
  if (candidates.length === 0) return { deleted: 0, scanned, next };

  await input.beforeDelete?.();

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
