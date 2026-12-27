import type { KVNamespace } from "@cloudflare/workers-types";

export type IdempotencyKey = {
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
};

/** KV TTL for idempotency keys (24h). */
export const IDEMPOTENCY_SECONDS = 86400;

/**
 * The idempotency key's VALUE vocabulary — the one state machine every writer
 * and reader shares:
 * - `IDEM_ENQUEUED` ("1") — the worker sent the job; it is queued or in flight.
 * - `IDEM_DONE` ("done") — the consumer completed the review.
 * - `IDEM_DROPPED` ("dropped") — the in-flight guard gave the job up for good.
 * - `IDEM_FAILED` ("failed") — the final delivery threw; the message is
 *   heading to the DLQ.
 * - `IDEM_PAUSED` ("paused") — the App is paused (review_enabled=0); the
 *   message was acked with no review.
 * - `IDEM_DEGRADED` ("degraded") — the model output failed validation; the
 *   run ended in a degraded notice, never a review.
 * - `IDEM_SUPERSEDED` ("superseded") — a newer commit overtook this one when
 *   the delivery was acked, so no review ran for it.
 *
 * Only the first two prove the commit has a review that ran or will run;
 * `dropped` / `failed` / `paused` / `degraded` / `superseded` all name a
 * commit that was NOT reviewed, so a redelivery must enqueue again rather
 * than be skipped. `superseded` in particular is not a tombstone: a sha can
 * become the PR head again (force-push A → B → A), and then the ledger
 * comparison — not this stale claim — is what decides whether it is a
 * leftover.
 */
export const IDEM_ENQUEUED = "1";
export const IDEM_DONE = "done";
export const IDEM_DROPPED = "dropped";
export const IDEM_FAILED = "failed";
export const IDEM_PAUSED = "paused";
export const IDEM_DEGRADED = "degraded";
export const IDEM_SUPERSEDED = "superseded";

/** Every claim that names a commit which was NOT reviewed. */
export type AbandonClaim =
  | typeof IDEM_DROPPED
  | typeof IDEM_FAILED
  | typeof IDEM_PAUSED
  | typeof IDEM_DEGRADED
  | typeof IDEM_SUPERSEDED;

/** What one abandon-claim write proved (`done` = a completed review was seen). */
type AbandonClaimWrite = "written" | "done" | "unreadable";

/**
 * Write an abandon claim without ever downgrading a completed review: `done`
 * outranks every abandon outcome because it is the durable proof that a commit
 * was reviewed, and erasing it re-reviews (and re-pays for) that commit.
 *
 * Reads first and writes only over a non-`done` claim. The answer says what was
 * PROVEN: `written` (the put resolved), `done` (the existing claim outranks it),
 * or `unreadable` (the read faulted, so nothing was written and the claim is
 * still whatever the worker left there). Callers that record the write as a
 * durable effect must treat only the first two as proof — an unreadable claim is
 * owed, not settled, or the head could never be re-triggered.
 */
export async function putAbandonClaim(
  kv: KVNamespace,
  key: string,
  value: AbandonClaim,
  ttlSeconds: number,
): Promise<AbandonClaimWrite> {
  let current: string | null;
  try {
    current = await kv.get(key);
  } catch {
    return "unreadable";
  }
  if (current === IDEM_DONE) return "done";
  await kv.put(key, value, { expirationTtl: ttlSeconds });
  return "written";
}

/**
 * The worker's enqueue pre-check: true only for a claim that a review of this
 * sha is queued or already posted — the two values that make a redelivery
 * pointless.
 *
 * Deliberately identical to `isReviewClaim` in this revision, and kept as its
 * own name because the two answer different questions at different layers:
 * the worker asks "need a job?", the consumer asks "is the newer commit's
 * review coming?". `superseded` is on the FALSE side for both: the sha was
 * skipped once, but a force-push back to it (A → B → A) makes it the head
 * again, and only the ledger comparison may then decide it is a leftover.
 */
export function isEnqueuedClaim(value: string | null): boolean {
  return value === IDEM_ENQUEUED || value === IDEM_DONE;
}

/**
 * The supersede proof: true only for a claim that a review of THIS sha is
 * queued or completed; it rejects `superseded`, since a replaced commit
 * proves nothing about the newer one.
 */
export function isReviewClaim(value: string | null): boolean {
  return value === IDEM_ENQUEUED || value === IDEM_DONE;
}

/**
 * Build the KV idempotency key: `idem:{installation_id}:{owner}/{repo}:{pr_number}:{head_sha}`.
 * Throws on empty head_sha — a null/empty sha must never become a KV key
 * (compass contracts B: a comment mention has no sha → enqueue without KV
 * write). This string is also the `reviews` primary key via
 * `parseIdemKey`'s strict five-part shape — it never gains a suffix; a
 * rerun delivery keys its KV claims through {@link rerunIdemKey} instead.
 */
export function idemKey(key: IdempotencyKey): string {
  if (!key.head_sha) {
    throw new Error("idemKey: head_sha must be a non-empty string");
  }
  return `idem:${key.installation_id}:${key.owner}/${key.repo}:${key.pr_number}:${key.head_sha}`;
}

/**
 * The KV-only sibling key for a `check_run.rerequested` delivery:
 * `{idemKey(key)}:rerun:{checkRunId}`. A rerun's claims never collide with
 * the ordinary trigger's `done` on the same head (which would otherwise
 * skip it at acceptance), and a redelivery of the same rerequested event
 * enqueues exactly once. KV claims only — `reviews.id` /
 * `parseIdemKey` keep the strict five-part shape above.
 */
export function rerunIdemKey(key: IdempotencyKey, checkRunId: number): string {
  if (!Number.isInteger(checkRunId) || checkRunId <= 0) {
    throw new Error(`rerunIdemKey: check_run_id must be a positive integer, got ${String(checkRunId)}`);
  }
  return `${idemKey(key)}:rerun:${checkRunId}`;
}

/**
 * The KV-only sibling key for a manual rerun request:
 * `{idemKey(key)}:manual:{rerunRequestId}`. A manual rerun's claims never
 * collide with the ordinary trigger's `done` on the same head, a redelivery
 * of the same request dedupes on one key, and a new request id starts a new
 * round on the same head. KV claims only — `parseIdemKey` keeps the strict
 * five-part shape.
 */
export function manualRerunIdemKey(key: IdempotencyKey, rerunRequestId: string): string {
  if (typeof rerunRequestId !== "string" || rerunRequestId.length === 0) {
    throw new Error("manualRerunIdemKey: rerunRequestId must be a non-empty string");
  }
  return `${idemKey(key)}:manual:${rerunRequestId}`;
}

/**
 * The KV claim key for one review job: a manual rerun delivery keys through
 * {@link manualRerunIdemKey} (taking precedence over any check-run id), a
 * `check_run.rerequested` delivery keys through {@link rerunIdemKey} — its
 * claims must never collide with the ordinary trigger's `done` on the same
 * head — everything else keeps {@link idemKey}'s five-part shape. The ONLY
 * claim-key policy: every KV read/write of a delivery claim routes here,
 * while D1 lookups and the `reviews` primary key use the five-tuple directly.
 */
export function kvClaimKey(
  payload: {
    installation_id: number;
    owner: string;
    repo: string;
    pr_number: number;
    rerun_check_run_id?: number;
    rerun_request_id?: string;
  },
  headSha: string,
): string {
  const key: IdempotencyKey = {
    installation_id: payload.installation_id,
    owner: payload.owner,
    repo: payload.repo,
    pr_number: payload.pr_number,
    head_sha: headSha,
  };
  if (payload.rerun_request_id !== undefined) {
    return manualRerunIdemKey(key, payload.rerun_request_id);
  }
  return payload.rerun_check_run_id === undefined
    ? idemKey(key)
    : rerunIdemKey(key, payload.rerun_check_run_id);
}

/** The comment-trigger sibling of `IdempotencyKey` — a comment id, no sha. */
type IdempotencyCommentKey = {
  installation_id: number;
  owner: string;
  repo: string;
  pr_number: number;
  comment_id: number;
};

/**
 * Build the KV key for a bot-mention comment:
 * `idemc:{installation_id}:{owner}/{repo}:{pr_number}:{comment_id}`.
 * The `idemc:` prefix keeps a comment claim from ever reading as — or
 * colliding with — a commit claim.
 */
export function idemCommentKey(key: IdempotencyCommentKey): string {
  return `idemc:${key.installation_id}:${key.owner}/${key.repo}:${key.pr_number}:${key.comment_id}`;
}
