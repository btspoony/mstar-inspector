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

const INPUT_ROW_SQL = `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy
                         FROM review_attempt_handoffs WHERE attempt_id = ?`;

function readInputRow(db: D1Like, attemptId: string): Promise<HandoffInputRow | null> {
  return db.prepare(INPUT_ROW_SQL).bind(attemptId).first<HandoffInputRow>();
}

async function digestOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Write the bytes at their content address ONCE. A taken address must already
 * hold exactly these bytes, otherwise a same-digest key is holding other input.
 */
async function putOnce(bucket: R2Bucket, key: string, bytes: Uint8Array, digest: string): Promise<void> {
  const written = await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
  if (written !== null) return;
  const existing = await bucket.get(key);
  const held = existing === null ? null : await digestOf(new Uint8Array(await existing.arrayBuffer()));
  if (held !== digest) {
    throw new Error("the review input object at its content address does not hold the submitted bytes");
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
  const row = await readInputRow(db, attemptId);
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
  await putOnce(bucket, key, bytes, digest);
  const cas = await db
    .prepare(
      `UPDATE review_attempt_handoffs
          SET workflow_input_key = ?, adoption_next_attempt_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND delivery_key = ?
          AND workflow_input_key IS NULL AND workflow_input_json IS NULL`,
    )
    .bind(key, input.dueMs, input.nowMs, input.attemptId, input.deliveryKey)
    .run();
  if (cas.meta.changes === 1) return "stored";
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
 * content address, then take the pointer in ONE compare-and-swap on the exact
 * inline value it was computed from. Clearing the inline column there is what
 * reclaims the D1 rows, and the CAS proves nobody rewrote the bytes in between.
 *
 * A row lost to the CAS (another host promoted or settled it) is left alone.
 */
export async function backfillReviewInputs(
  bucket: R2Bucket,
  db: D1Like,
  input: { limit: number },
): Promise<{ promoted: number; reclaimed: number; scanned: number }> {
  // A settled attempt's input is nobody's any more: reclaim the inline bytes
  // directly, without creating an object no lane could ever read.
  const reclaimed = await db
    .prepare(
      `UPDATE review_attempt_handoffs SET workflow_input_json = NULL
        WHERE workflow_input_json IS NOT NULL AND workflow_input_key IS NULL
          AND (settled_ms IS NOT NULL OR settlement_dead_letter IS NOT NULL)`,
    )
    .run();
  const rows = await db
    .prepare(
      `SELECT attempt_id, workflow_input_json AS legacy FROM review_attempt_handoffs
        WHERE workflow_input_json IS NOT NULL AND workflow_input_key IS NULL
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
          WHERE attempt_id = ? AND workflow_input_key IS NULL AND workflow_input_json = ?`,
      )
      .bind(key, row.attempt_id, row.legacy)
      .run();
    if (cas.meta.changes === 1) promoted += 1;
  }
  return { promoted, reclaimed: reclaimed.meta.changes, scanned: rows.results.length };
}

/**
 * Delete a SETTLED attempt's input object and clear its pointer. A row whose
 * settlement is not final (`settled_ms` and the dead letter both null) keeps its
 * input: an open lane may still collect it.
 *
 * Settled means settled: the deletion does not wait for, or depend on, the
 * sandbox teardown that runs beside it.
 */
export async function releaseReviewInput(bucket: R2Bucket, db: D1Like, attemptId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT workflow_input_key AS pointer, workflow_input_json AS legacy,
              settled_ms, settlement_dead_letter
         FROM review_attempt_handoffs WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .first<{
      pointer: string | null;
      legacy: string | null;
      settled_ms: number | null;
      settlement_dead_letter: string | null;
    }>();
  if (row === null) return false;
  if (row.settled_ms === null && row.settlement_dead_letter === null) return false;
  if (row.pointer === null && row.legacy === null) return false;
  if (row.pointer !== null) await bucket.delete(row.pointer);
  // Both columns: a settled attempt keeps no byte of its input anywhere.
  await db
    .prepare(
      `UPDATE review_attempt_handoffs SET workflow_input_key = NULL, workflow_input_json = NULL
        WHERE attempt_id = ?`,
    )
    .bind(attemptId)
    .run();
  return true;
}

/**
 * Delete objects no row points at, once they are older than the retention
 * window. That window is the platform's: an object still inside it may belong
 * to a writer that has not recorded its pointer yet, so age — never a single
 * pass's snapshot of the rows — decides. `limit` bounds ONE list page.
 *
 * Returns how many objects this pass deleted.
 */
export async function reapReviewInputOrphans(
  bucket: R2Bucket,
  db: D1Like,
  input: { uploadedBeforeMs: number; limit: number },
): Promise<number> {
  const listed = await bucket.list({ prefix: OBJECT_PREFIX, limit: input.limit });
  const stale = listed.objects.filter((object) => object.uploaded.getTime() <= input.uploadedBeforeMs);
  if (stale.length === 0) return 0;
  // Every live pointer, in one read: the batch bound would cap a key list at
  // D1's bind limit, and one small column is cheaper than paging it.
  const rows = await db
    .prepare(`SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE workflow_input_key IS NOT NULL`)
    .all<{ pointer: string }>();
  const referenced = new Set(rows.results.map((row) => row.pointer));
  const orphans = stale.filter((object) => !referenced.has(object.key)).map((object) => object.key);
  if (orphans.length === 0) return 0;
  await bucket.delete(orphans);
  return orphans.length;
}
