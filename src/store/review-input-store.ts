/**
 * The prepared review input's byte store: private R2 objects addressed by
 * content, with D1 holding the pointer that makes an object admitted.
 *
 * The key IS the pointer (`review-input/<attemptId>/<sha256>`), so an object's
 * identity is the bytes it holds and the attempt they belong to. D1 stays the
 * decision authority: an object alone proves neither admission nor payment, and
 * only the row's `workflow_input_key` makes one readable.
 *
 * The bucket is private (no public bucket, no custom domain): the only readers
 * are the Worker's own bindings.
 */
import type { R2Bucket } from "@cloudflare/workers-types";
import type { D1Like } from "./types";

/** Every object this store owns lives under this prefix. */
const OBJECT_PREFIX = "review-input/";
const DIGEST_RE = /^[0-9a-f]{64}$/;
/**
 * Objects this store may delete in ONE pass. The re-check below costs a head per
 * object, so the deletion batch is kept far under the list page.
 */
const DELETE_CAP = 100;
/** D1 caps a statement at 100 bound parameters; the re-check stays under it. */
const MAX_BINDS = 90;

/** The immutable key of one attempt's input bytes. */
export function reviewInputKey(attemptId: string, digest: string): string {
  return `${OBJECT_PREFIX}${attemptId}/${digest}`;
}

/** A stored row's pointer, decoded. `null` for anything this store never wrote. */
export type ReviewInputPointer = { key: string; attemptId: string; digest: string };

/**
 * Decode a stored pointer. A legacy inline snapshot (or any other text) is not
 * a key: answering `null` keeps a body from ever being reinterpreted as one.
 */
export function parseReviewInputPointer(key: string): ReviewInputPointer | null {
  if (!key.startsWith(OBJECT_PREFIX)) return null;
  const parts = key.slice(OBJECT_PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  const [attemptId, digest] = parts as [string, string];
  if (attemptId === "" || !DIGEST_RE.test(digest)) return null;
  return { key, attemptId, digest };
}

/**
 * Why a stored input could not be read. Each is a FAULT, never an absence: the
 * row names bytes the store cannot produce, which is a fact about the store and
 * not a licence to run something else.
 */
export type ReviewInputFault = "pointer-unreadable" | "object-missing";

export type ReviewInputRead =
  /**
   * The bytes. `verified` is their integrity against the content address: a
   * body that no longer hashes to its own key is read for a caller that must
   * REACH A CONCLUSION about it (the admission comparison is the authority),
   * never run as the admitted input.
   */
  | { kind: "ok"; json: string; verified: boolean }
  /** Neither a pointer nor legacy bytes — the attempt owns no stored input. */
  | { kind: "absent" }
  | { kind: "fault"; fault: ReviewInputFault };

type HandoffInputRow = { pointer: string | null; legacy: string | null };

/** The existence predicate every lane uses: inline OR object bytes. */
const HAS_INPUT_SQL = "(workflow_input_key IS NOT NULL OR workflow_input_json IS NOT NULL)";
const FINAL_SQL = "(settled_ms IS NOT NULL OR settlement_dead_letter IS NOT NULL)";


async function digestOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Write the bytes at their content address ONCE, and report whether the address
 * was already taken.
 *
 * A taken address must already hold exactly these bytes, otherwise a same-digest
 * key is holding other input. It is then REWRITTEN unconditionally: its upload
 * time is what the orphan sweep ages, so a writer about to reference an object
 * left by an earlier crash must not inherit that crash's age.
 */
async function putOnce(
  bucket: R2Bucket,
  key: string,
  bytes: Uint8Array,
  digest: string,
): Promise<{ reused: boolean }> {
  const written = await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
  if (written !== null) return { reused: false };
  const existing = await bucket.get(key);
  const held = existing === null ? null : await digestOf(new Uint8Array(await existing.arrayBuffer()));
  if (held !== digest) {
    throw new Error("the review input object at its content address does not hold the submitted bytes");
  }
  await bucket.put(key, bytes);
  return { reused: true };
}

/**
 * Prove the object is readable after a reused address was referenced, and put it
 * back if a concurrent sweep deleted it between the reference and this read. The
 * rewrite also refreshes the age, so the object then sits inside the retention
 * window for every later pass.
 */
async function ensureReferenced(bucket: R2Bucket, key: string, bytes: Uint8Array): Promise<void> {
  if ((await bucket.head(key)) !== null) return;
  await bucket.put(key, bytes);
  if ((await bucket.head(key)) === null) {
    throw new Error("the review input object could not be kept readable at its content address");
  }
}

/**
 * Read one attempt's stored input.
 *
 * A pointer is authoritative and its bytes carry their integrity against the
 * digest the key names, so a replaced object is never confused with input. A row
 * written before the object store existed still holds its exact bytes inline;
 * those are returned as-is until the backfill promotes them, never reinterpreted.
 */
export async function readWorkflowInput(
  bucket: R2Bucket,
  db: D1Like,
  attemptId: string,
): Promise<ReviewInputRead> {
  const row = await db
    .prepare(
      `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<HandoffInputRow>();
  if (row === null) return { kind: "absent" };
  if (row.pointer === null) {
    return row.legacy === null ? { kind: "absent" } : { kind: "ok", json: row.legacy, verified: true };
  }
  const pointer = parseReviewInputPointer(row.pointer);
  if (pointer === null || pointer.attemptId !== attemptId) return { kind: "fault", fault: "pointer-unreadable" };
  const object = await bucket.get(pointer.key);
  if (object === null) return { kind: "fault", fault: "object-missing" };
  const bytes = new Uint8Array(await object.arrayBuffer());
  return { kind: "ok", json: new TextDecoder().decode(bytes), verified: (await digestOf(bytes)) === pointer.digest };
}

export type ReviewInputWriteOutcome = "stored" | "unchanged" | "conflict" | "missing";

/**
 * Persist the immutable input for one attempt, ONCE. Same bytes are idempotent;
 * a DIFFERENT value for an attempt that already stored one is a refusal
 * (`"conflict"`), because the prepared attempt is the input every later
 * adoption collects from — redefining it would change what gets published.
 *
 * Order is object FIRST, then the decision: a crash in between leaves an
 * unreferenced object (the orphan sweep's) and never a pointer to no bytes.
 * A row that still holds legacy inline bytes is claimed by NEITHER write path:
 * its value is the input, so an identical submission is idempotent and a
 * different one conflicts, exactly as it did before the object store existed.
 */
export async function storeWorkflowInput(
  bucket: R2Bucket,
  db: D1Like,
  input: { attemptId: string; deliveryKey: string; json: string; dueMs: number; nowMs: number },
): Promise<ReviewInputWriteOutcome> {
  const bytes = new TextEncoder().encode(input.json);
  const digest = await digestOf(bytes);
  const key = reviewInputKey(input.attemptId, digest);
  const { reused } = await putOnce(bucket, key, bytes, digest);
  const cas = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET workflow_input_key = ?, adoption_next_attempt_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND delivery_key = ?
          AND workflow_input_key IS NULL AND workflow_input_json IS NULL`,
    )
    .bind(key, input.dueMs, input.nowMs, input.attemptId, input.deliveryKey)
    .run();
  if (cas.meta.changes === 1) {
    // A reused address may be swept between its put and this reference; the
    // reference is only real once the bytes are readable behind it.
    if (reused) await ensureReferenced(bucket, key, bytes);
    return "stored";
  }
  const row = await db
    .prepare(
      `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy FROM review_attempt_handoffs
        WHERE attempt_id = ? AND delivery_key = ?`,
    )
    .bind(input.attemptId, input.deliveryKey)
    .first<HandoffInputRow>();
  if (row === null) return "missing";
  if (row.pointer !== null) return row.pointer === key ? "unchanged" : "conflict";
  if (row.legacy !== null) return row.legacy === input.json ? "unchanged" : "conflict";
  return "missing";
}

/**
 * Promote legacy inline bytes into the object store: put the object at its
 * content address, then take the pointer in ONE compare-and-swap that also
 * proves the row is still non-final and still holds the exact inline value the
 * pointer was computed from.
 *
 * A row that became final while the object write was in flight LOSES the CAS, so
 * promotion can never make a settled attempt reference input again. The object
 * that write left behind is unreferenced, and therefore the orphan sweep's once
 * it ages — the one bounded cost of losing that race.
 */
export async function backfillReviewInputs(
  bucket: R2Bucket,
  db: D1Like,
  input: { limit: number },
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
    const digest = await digestOf(bytes);
    const key = reviewInputKey(row.attempt_id, digest);
    await putOnce(bucket, key, bytes, digest);
    const cas = await db
      .prepare(
        `UPDATE review_attempt_handoffs
            SET workflow_input_key = ?, workflow_input_json = NULL
          WHERE attempt_id = ? AND workflow_input_key IS NULL AND workflow_input_json = ?
            AND NOT ${FINAL_SQL}`,
      )
      .bind(key, row.attempt_id, row.legacy)
      .run();
    if (cas.meta.changes === 1) promoted += 1;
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
 * The clear runs only after the delete returned, so a failed delete cannot be
 * recorded as discharged.
 */
export async function releaseFinalInputs(
  bucket: R2Bucket,
  db: D1Like,
  input: { limit: number },
): Promise<{ released: number; pending: number; faults: number }> {
  const rows = await db
    .prepare(
      `SELECT attempt_id, workflow_input_key AS pointer FROM review_attempt_handoffs
        WHERE ${FINAL_SQL} AND ${HAS_INPUT_SQL}
        ORDER BY attempt_id
        LIMIT ?`,
    )
    .bind(input.limit)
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
      // The rows stays due: the next pass retries it, teardown notwithstanding.
      faults += 1;
    }
  }
  return { released, pending: rows.results.length - released, faults };
}

/** Where the last orphan pass stopped. A complete sweep resets to the start. */
export async function readInputSweepCursor(db: D1Like): Promise<string | null> {
  const row = await db
    .prepare(`SELECT after_key FROM review_input_sweep WHERE id = 1`)
    .first<{ after_key: string }>();
  return row?.after_key === undefined || row.after_key === "" ? null : row.after_key;
}

export async function writeInputSweepCursor(db: D1Like, after: string | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO review_input_sweep (id, after_key) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET after_key = excluded.after_key`,
    )
    .bind(after ?? "")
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
 * `beforeDelete` runs after the candidate set is chosen and before anything is
 * deleted: it is the point at which a concurrent writer must already be visible,
 * so the re-check below is what decides. Every candidate is re-read for a live
 * pointer and re-headed for its age, so an object that was referenced or
 * refreshed in the meantime is not deleted.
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

  const referenced = await livePointers(db);
  const candidates = stale
    .filter((object) => !referenced.has(object.key))
    .slice(0, DELETE_CAP)
    .map((object) => object.key);
  if (candidates.length === 0) return { deleted: 0, scanned, next };

  await input.beforeDelete?.();

  // The re-check: a pointer that appeared, or an object that was refreshed
  // after its put, is no longer an orphan.
  const nowReferenced = await livePointers(db, candidates);
  const deletable: string[] = [];
  for (const key of candidates) {
    if (nowReferenced.has(key)) continue;
    const head = await bucket.head(key);
    if (head === null || head.uploaded.getTime() > input.uploadedBeforeMs) continue;
    deletable.push(key);
  }
  if (deletable.length === 0) return { deleted: 0, scanned, next };
  await bucket.delete(deletable);
  return { deleted: deletable.length, scanned, next };
}

/** Every live pointer, or the subset naming `keys` when given. */
async function livePointers(db: D1Like, keys?: readonly string[]): Promise<Set<string>> {
  if (keys === undefined) {
    // One read: a key list would hit D1's bind cap, and this column is tiny.
    const rows = await db
      .prepare(`SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE workflow_input_key IS NOT NULL`)
      .all<{ pointer: string }>();
    return new Set(rows.results.map((row) => row.pointer));
  }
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
