/**
 * The review-result signal outbox lane (architecture note
 * `review-result-monitoring-architecture` §4.5).
 *
 * One bounded sweep pass POSTs the due `review_signal_outbox` rows to the
 * monitoring consumer's `/signals` route. The row was made durable by migration 0167's
 * triggers, so this lane is the only sender: it never reads review facts, never
 * touches settlement state, and its outcome is the row's own delivery state.
 *
 * Acknowledgement is exact (§3.5): only a 2xx whose body is
 * `{ "accepted": true, "event_id": "<uuid>" }` is a delivery. A rolled-back
 * receiver answers unknown paths with the SPA `index.html` at `200`, so "any 2xx"
 * would make a signal vanish while looking delivered. A permanent 4xx fails the
 * row; everything else retries with bounded exponential backoff until the
 * attempt cap files it `exhausted` (replayable, never silently dropped).
 *
 * Warn-only: this module never throws into `runSweep`, and no token, URL or row
 * value reaches a log line.
 */
import { buildReviewSignalBody, type ReviewSignalRow } from "../contracts/review-signal";
import { redactExactSecrets, redactSecrets } from "../pipeline/redact";
import type { D1Like } from "../store/types";

/**
 * The due-row scan. Binds: `maxAttempts`, `nowMs`, `outboxCap`. Ordering is
 * `next_attempt_ms`, so a row held back by backoff lets younger rows overtake it
 * — the receiver tolerates a success arriving before the failure it recovers.
 */
export const REVIEW_SIGNAL_OUTBOX_SQL = `SELECT event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
            occurred_ms, recorded_ms, settlement, origin, attempts
       FROM review_signal_outbox
      WHERE state = 'pending' AND attempts < ? AND next_attempt_ms <= ?
      ORDER BY next_attempt_ms
      LIMIT ?`;

/** Base of the backoff `retry_ms · 2^(attempts−1)` (§4.5 default). */
export const REVIEW_SIGNAL_RETRY_DEFAULT_MS = 60_000;
/** Sender attempts before a row is filed `failed` / `exhausted` (§4.5 default). */
export const REVIEW_SIGNAL_MAX_ATTEMPTS_DEFAULT = 8;
/** Rows posted per sweep — also the per-statement backfill cap (§4.5 default). */
export const REVIEW_SIGNAL_OUTBOX_CAP_DEFAULT = 50;
/**
 * One backoff step never exceeds this. The ceiling is a sender protocol bound (it
 * keeps a poisoned receiver from parking signals for a day), not a tunable.
 */
export const REVIEW_SIGNAL_RETRY_CEILING_MS = 6 * 3_600_000;
/** Same single-line bound as `SWEEP_LOG_DETAIL_MAX`. */
const REVIEW_SIGNAL_DETAIL_MAX = 500;

/**
 * The lane's settings. I-3 supplies the stored values; until then the documented
 * defaults apply. `webhookTimeoutMs` is the sweep's existing bounded POST timeout,
 * passed through so the lane reuses one tunable instead of inventing a second.
 */
export type ReviewSignalSettings = {
  retryMs: number;
  maxAttempts: number;
  outboxCap: number;
  webhookTimeoutMs: number;
};

export const REVIEW_SIGNAL_DEFAULT_SETTINGS: ReviewSignalSettings = Object.freeze({
  retryMs: REVIEW_SIGNAL_RETRY_DEFAULT_MS,
  maxAttempts: REVIEW_SIGNAL_MAX_ATTEMPTS_DEFAULT,
  outboxCap: REVIEW_SIGNAL_OUTBOX_CAP_DEFAULT,
  webhookTimeoutMs: 3_000,
});

/** Where and with which source credential the lane posts. Both are Worker secrets. */
export type ReviewSignalDeps = {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
};

/**
 * The lane's two warn payloads: one summary per busy sweep (a quiet sweep says
 * nothing) and the redacted detail of a pass that could not complete.
 */
export type ReviewSignalLogFields =
  | { event: "review_signal_outbox"; sent: number; failed: number; exhausted: number }
  | { event: "review_signal_outbox_failed"; detail: string }
  | {
      event: "review_signal_backfill";
      settled_failures: number;
      successes: number;
      unowned_failures: number;
    };

export type ReviewSignalLog = {
  warn: (fields: ReviewSignalLogFields, msg?: string) => void;
};

export type ReviewSignalFlushCounts = { sent: number; failed: number; exhausted: number };

/**
 * One POST's classification. `permanent` carries the receiver's own closed
 * category token (bounded here, `unknown` when absent or unreadable) so the
 * stored `last_error` stays a fixed token, never server text.
 */
type SignalOutcome =
  | { kind: "accepted" }
  | { kind: "permanent"; status: number; category: string }
  | { kind: "retry" };

const CATEGORY = /^[a-z][a-z0-9-]{0,63}$/;

async function readCategory(response: Response): Promise<string> {
  try {
    const parsed = JSON.parse(await response.text()) as unknown;
    if (parsed === null || typeof parsed !== "object" || !("category" in parsed)) return "unknown";
    const category = parsed.category;
    return typeof category === "string" && CATEGORY.test(category) ? category : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * A 2xx is a delivery only with the exact accepted body (§3.5). Anything else —
 * including the receiver's SPA fallback at `200` — is retried.
 */
function isAcceptedBody(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object") return false;
    if (!("accepted" in parsed) || parsed.accepted !== true) return false;
    return "event_id" in parsed && typeof parsed.event_id === "string" && parsed.event_id.length > 0;
  } catch {
    return false;
  }
}

async function postSignal(
  deps: ReviewSignalDeps,
  settings: ReviewSignalSettings,
  body: object,
): Promise<SignalOutcome> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(deps.url, {
      method: "POST",
      headers: { authorization: `Bearer ${deps.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(settings.webhookTimeoutMs),
    });
  } catch {
    // Network error, timeout, DNS: not persisted anywhere — retry.
    return { kind: "retry" };
  }
  // A rejected body is permanent: the receiver never echoes the body, and no
  // retry can change the producer's own bytes. The category is optional.
  if (response.status === 400 || response.status === 413 || response.status === 422) {
    return { kind: "permanent", status: response.status, category: await readCategory(response) };
  }
  // 401, 429 and every 5xx are transient from the producer's side (a rotated
  // credential, a rate limit, a receiver deploy). So is a 2xx that is not the
  // accepted JSON.
  if (!response.ok) return { kind: "retry" };
  try {
    return isAcceptedBody(await response.text()) ? { kind: "accepted" } : { kind: "retry" };
  } catch {
    return { kind: "retry" };
  }
}

/** Exact-match both secrets, then the generic shapes, then cap the line. */
function signalDetail(error: unknown, deps: ReviewSignalDeps): string {
  const raw = error instanceof Error ? error.message : String(error);
  const detail = redactExactSecrets(redactSecrets(raw), [deps.token, deps.url]);
  return detail.length <= REVIEW_SIGNAL_DETAIL_MAX
    ? detail
    : `${detail.slice(0, REVIEW_SIGNAL_DETAIL_MAX - 1)}…`;
}

/**
 * The three bounded backfill passes (architecture §4.6). Each selects only
 * facts that are ALREADY durable in D1 and writes at most `cap` rows with
 * `INSERT OR IGNORE` on the outbox primary key, so a repeated or overlapping
 * pass cannot duplicate a signal. The version is `unknown` everywhere: nothing
 * is inferred from a deploy date.
 *
 * The column list is the §4.6 fifteen-value shape, `origin` after `settlement`.
 * `next_attempt_ms`/`created_ms` are the pass instant, so a backfilled row is
 * immediately due.
 */
const BACKFILL_COLUMNS = `(event_id, kind, cause, stage, app_version, owner, repo, pr_number, head_sha,
            occurred_ms, recorded_ms, settlement, origin, next_attempt_ms, created_ms)`;

/**
 * The settlement-record subquery, restated for a handoff alias (`h`): the
 * attempt-keyed row first, else the earliest row carrying the attempt's
 * `track_id` that is not a `<attemptId>:…` sub-row. Binds nothing; the attempt
 * id is the correlated `h.attempt_id`.
 */
const settlementRecordOf = (column: "error_code" | "stage") => `CASE
         WHEN EXISTS (SELECT 1 FROM review_failures f WHERE f.id = h.attempt_id)
         THEN (SELECT f.${column} FROM review_failures f WHERE f.id = h.attempt_id)
         ELSE (SELECT f.${column} FROM review_failures f
                WHERE f.track_id = h.attempt_id
                  AND substr(f.id, 1, length(h.attempt_id) + 1) <> h.attempt_id || ':'
                  AND f.stage NOT IN ('recheck', 'usage', 'rate-limit')
                ORDER BY f.created_at ASC LIMIT 1)
       END`;

/** The parse-failure evidence a degraded publication leaves before settling. */
const parseRowOf = (column: "error_code" | "stage" | "head_sha") =>
  `(SELECT p.${column} FROM review_failures p WHERE p.id = h.attempt_id || ':parse')`;

/**
 * The row owns a terminal failure: a landed `failure-row`, or the durable
 * `<attemptId>:parse` row a degraded publication wrote before settling. The
 * second is failure evidence with no settlement effect of its own.
 */
const HANDOFF_FAILURE_EVIDENCE = `(instr(h.settled_effects, '"failure-row"') > 0
       OR EXISTS (SELECT 1 FROM review_failures p WHERE p.id = h.attempt_id || ':parse'))`;

/** Binds: `fromMs`, `toMs`, `nowMs`, `cap`. */
export const REVIEW_SIGNAL_BACKFILL_FAILURES_SQL = `INSERT OR IGNORE INTO review_signal_outbox ${BACKFILL_COLUMNS}
  SELECT h.attempt_id, 'failure',
         COALESCE(${settlementRecordOf("error_code")}, ${parseRowOf("error_code")}),
         COALESCE(${settlementRecordOf("stage")}, ${parseRowOf("stage")}), 'unknown',
         COALESCE(lower(json_extract(h.payload_json, '$.owner')), ''),
         COALESCE(lower(json_extract(h.payload_json, '$.repo')), ''),
         COALESCE(json_extract(h.payload_json, '$.pr_number'), 0),
         COALESCE(
           (SELECT f.head_sha FROM review_failures f WHERE f.id = h.attempt_id),
           (SELECT f.head_sha FROM review_failures f
             WHERE f.track_id = h.attempt_id
               AND substr(f.id, 1, length(h.attempt_id) + 1) <> h.attempt_id || ':'
               AND f.stage NOT IN ('recheck', 'usage', 'rate-limit')
             ORDER BY f.created_at ASC LIMIT 1),
           ${parseRowOf("head_sha")}, ''),
         h.created_ms, h.settled_ms, 'settled', 'backfill', ?3, ?3
    FROM review_attempt_handoffs h
   WHERE h.settled_ms BETWEEN ?1 AND ?2
     AND ${HANDOFF_FAILURE_EVIDENCE}
     AND NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = h.attempt_id)
   ORDER BY h.settled_ms
   LIMIT ?4`;

/**
 * Only the successful reviews of pull requests that carry a BACKFILLED failure,
 * so a seven-day window does not emit one signal per successful review. Binds:
 * `fromMs`, `toMs`, `nowMs`, `cap` — and runs after the failure pass, whose rows
 * it matches.
 */
export const REVIEW_SIGNAL_BACKFILL_SUCCESSES_SQL = `INSERT OR IGNORE INTO review_signal_outbox ${BACKFILL_COLUMNS}
  SELECT h.attempt_id, 'success', NULL, NULL, 'unknown',
         COALESCE(lower(json_extract(h.payload_json, '$.owner')), ''),
         COALESCE(lower(json_extract(h.payload_json, '$.repo')), ''),
         COALESCE(json_extract(h.payload_json, '$.pr_number'), 0),
         '', h.created_ms, h.settled_ms, 'settled', 'backfill', ?3, ?3
    FROM review_attempt_handoffs h
   WHERE h.settled_ms BETWEEN ?1 AND ?2
     AND instr(h.settled_effects, '"publication"') > 0
     -- The SAME handoff must not carry failure evidence: a degraded publication
     -- settles with a publication effect but is a failure, and a later failed
     -- attempt on an already-backfilled pull request must not be stolen here.
     AND instr(h.settled_effects, '"failure-row"') = 0
     AND NOT EXISTS (SELECT 1 FROM review_failures p WHERE p.id = h.attempt_id || ':parse')
     AND EXISTS (SELECT 1 FROM review_signal_outbox o
                  WHERE o.origin = 'backfill' AND o.kind = 'failure'
                    AND o.owner = COALESCE(lower(json_extract(h.payload_json, '$.owner')), '')
                    AND o.repo = COALESCE(lower(json_extract(h.payload_json, '$.repo')), '')
                    AND o.pr_number = COALESCE(json_extract(h.payload_json, '$.pr_number'), 0))
     AND NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = h.attempt_id)
   ORDER BY h.settled_ms
   LIMIT ?4`;

/**
 * Pre-attempt failures inside the window: a `review_failures` row no handoff
 * owns. `created_at` is the `YYYY-MM-DD HH:MM:SS` UTC contract (0010), so the
 * window bounds are rendered to that shape and the created_at index serves the
 * scan. `maintenance_deferred` is excluded — it has its own lane. Binds:
 * `fromIso`, `toIso`, `nowMs`, `cap`.
 */
export const REVIEW_SIGNAL_BACKFILL_UNOWNED_SQL = `INSERT OR IGNORE INTO review_signal_outbox ${BACKFILL_COLUMNS}
  SELECT 'rf:' || f.id, 'failure', f.error_code, f.stage, 'unknown', lower(f.owner), lower(f.repo),
         f.pr_number, f.head_sha,
         CAST(ROUND((julianday(f.created_at) - 2440587.5) * 86400000) AS INTEGER),
         CAST(ROUND((julianday(f.created_at) - 2440587.5) * 86400000) AS INTEGER),
         'unowned', 'backfill', ?3, ?3
    FROM review_failures f
   WHERE f.created_at BETWEEN strftime('%Y-%m-%d %H:%M:%S', ?1)
                          AND strftime('%Y-%m-%d %H:%M:%S', ?2)
     AND f.stage <> 'maintenance_deferred'
     AND NOT EXISTS (SELECT 1 FROM review_attempt_handoffs h
                      WHERE h.attempt_id = f.id OR h.attempt_id = f.track_id)
     AND NOT EXISTS (SELECT 1 FROM review_signal_outbox o WHERE o.event_id = 'rf:' || f.id)
   LIMIT ?4`;

export type ReviewSignalBackfillCounts = {
  settled_failures: number;
  successes: number;
  unowned_failures: number;
};

/**
 * Populate the outbox from facts that are already durable inside the authorized
 * window (architecture §4.6): settled failures, the successes of pull requests
 * that carry a backfilled failure, then pre-attempt failures.
 *
 * Bounded (`cap` rows per statement), idempotent (`INSERT OR IGNORE` on the
 * outbox primary key, and the live triggers share that key), honest
 * (`app_version: 'unknown'`, `origin: 'backfill'`), and warn-only: a D1 fault
 * degrades to one redacted warn and leaves the pass for the next tick. The
 * run order matters — the success pass matches the failure rows this pass (or an
 * earlier one) wrote.
 */
export async function backfillReviewSignals(
  db: D1Like,
  deps: ReviewSignalDeps,
  input: { fromMs: number; toMs: number; cap: number },
  log: ReviewSignalLog,
): Promise<ReviewSignalBackfillCounts> {
  const counts: ReviewSignalBackfillCounts = { settled_failures: 0, successes: 0, unowned_failures: 0 };
  const nowMs = Date.now();
  try {
    const fromIso = new Date(input.fromMs).toISOString();
    const toIso = new Date(input.toMs).toISOString();
    const settled = await db
      .prepare(REVIEW_SIGNAL_BACKFILL_FAILURES_SQL)
      .bind(input.fromMs, input.toMs, nowMs, input.cap)
      .run();
    counts.settled_failures = settled.meta.changes;
    const successes = await db
      .prepare(REVIEW_SIGNAL_BACKFILL_SUCCESSES_SQL)
      .bind(input.fromMs, input.toMs, nowMs, input.cap)
      .run();
    counts.successes = successes.meta.changes;
    const unowned = await db
      .prepare(REVIEW_SIGNAL_BACKFILL_UNOWNED_SQL)
      .bind(fromIso, toIso, nowMs, input.cap)
      .run();
    counts.unowned_failures = unowned.meta.changes;
  } catch (error) {
    log.warn(
      { event: "review_signal_outbox_failed", detail: signalDetail(error, deps) },
      "review signal backfill failed — the window stays configured for the next tick",
    );
  }
  const written = counts.settled_failures + counts.successes + counts.unowned_failures;
  if (written > 0) {
    log.warn(
      {
        event: "review_signal_backfill",
        settled_failures: counts.settled_failures,
        successes: counts.successes,
        unowned_failures: counts.unowned_failures,
      },
      "review signal backfill",
    );
  }
  return counts;
}

/**
 * Post the due outbox rows, bounded by `settings.outboxCap`.
 *
 * Every row moves through exactly one transition, guarded by `state = 'pending'`
 * so an overlapping sweep cannot rewrite a row this pass already resolved:
 * accepted → `sent`; a permanent rejection or a malformed row → `failed`; anything
 * else → one bounded backoff step, then `failed` / `exhausted` at the cap.
 *
 * Never throws: a D1 fault or an unexpected defect degrades to one redacted warn
 * and leaves the rows pending for the next tick. A failure here can therefore
 * never change `runSweep` or a review outcome.
 */
export async function flushReviewSignalOutbox(
  db: D1Like,
  deps: ReviewSignalDeps,
  settings: ReviewSignalSettings,
  log: ReviewSignalLog,
): Promise<ReviewSignalFlushCounts> {
  const counts: ReviewSignalFlushCounts = { sent: 0, failed: 0, exhausted: 0 };
  const nowMs = Date.now();
  try {
    const { results: rows } = await db
      .prepare(REVIEW_SIGNAL_OUTBOX_SQL)
      .bind(settings.maxAttempts, nowMs, settings.outboxCap)
      .all<ReviewSignalRow>();

    for (const row of rows) {
      const built = buildReviewSignalBody(row);
      if ("refusal" in built) {
        await db
          .prepare(
            `UPDATE review_signal_outbox SET state = 'failed', last_error = 'invalid-row'
              WHERE event_id = ? AND state = 'pending'`,
          )
          .bind(row.event_id)
          .run();
        counts.failed += 1;
        continue;
      }

      const outcome = await postSignal(deps, settings, built.body);
      if (outcome.kind === "accepted") {
        await db
          .prepare(
            `UPDATE review_signal_outbox SET state = 'sent', sent_ms = ?
              WHERE event_id = ? AND state = 'pending'`,
          )
          .bind(nowMs, row.event_id)
          .run();
        counts.sent += 1;
        continue;
      }
      if (outcome.kind === "permanent") {
        await db
          .prepare(
            `UPDATE review_signal_outbox SET state = 'failed', last_error = ?
              WHERE event_id = ? AND state = 'pending'`,
          )
          .bind(`http ${outcome.status} ${outcome.category}`, row.event_id)
          .run();
        counts.failed += 1;
        continue;
      }

      const attempts = row.attempts + 1;
      const exhausted = attempts >= settings.maxAttempts;
      const delay = Math.min(settings.retryMs * 2 ** (attempts - 1), REVIEW_SIGNAL_RETRY_CEILING_MS);
      await db
        .prepare(
          `UPDATE review_signal_outbox
              SET attempts = ?, next_attempt_ms = ?, state = ?, last_error = ?
            WHERE event_id = ? AND state = 'pending'`,
        )
        .bind(attempts, nowMs + delay, exhausted ? "failed" : "pending", exhausted ? "exhausted" : null, row.event_id)
        .run();
      if (exhausted) counts.exhausted += 1;
    }
  } catch (error) {
    log.warn(
      { event: "review_signal_outbox_failed", detail: signalDetail(error, deps) },
      "review signal outbox sweep failed — rows stay pending for the next tick",
    );
  }
  if (counts.sent + counts.failed + counts.exhausted > 0) {
    log.warn(
      { event: "review_signal_outbox", sent: counts.sent, failed: counts.failed, exhausted: counts.exhausted },
      "review signal outbox",
    );
  }
  return counts;
}
