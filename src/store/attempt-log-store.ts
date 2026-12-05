/**
 * The bounded, redacted attempt event store: one append path, one read path,
 * one prune primitive. Persistence is best-effort and never changes a review
 * outcome — `appendAttemptEvents` reports a refused or abandoned write, never
 * throws (spec § Persistence failure and latency, I6).
 *
 * The per-attempt budget is enforced INSIDE the write statements: an event
 * insert is a guarded `INSERT ... SELECT` whose guard reads the committed row
 * count, so two concurrent writers can never both spend the same remaining
 * capacity. Two slots of `ATTEMPT_MAX_EVENTS` are reserved for the cut markers,
 * which keeps every stored attempt at or under the published cap.
 */
import {
  ATTEMPT_LOG_RETENTION_DAYS,
  ATTEMPT_MAX_CHUNKS,
  ATTEMPT_MAX_EVENTS,
  EVENT_WRITE_WAIT_MS,
  LOG_EVENT_VERSION,
  PRUNE_BATCH_ROWS,
  buildAttemptEvent,
  type AttemptEventEnvelope,
  type AttemptEventInput,
  type AttemptEventName,
  type AttemptEventOutcome,
  type AttemptEventSource,
  type AttemptPhase,
} from "../contracts/log-event";
import type { FailureCode } from "../contracts/failure-codes";
import type { FailureStage } from "./failure-store";
import { readAttemptHandoffByAttempt } from "./review-route-store";
import type { D1Like, D1StatementLike } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const PERSIST_FAILED_EVENT = "attempt_log_persist_failed";
const BACKFILL_DROPPED_EVENT = "attempt_log_backfill_dropped";
const MARKER_EVENT = "log_budget_exhausted";
/** One slot for the event cut, one for the chunk cut; ordinary rows get the rest. */
const ORDINARY_EVENT_CAP = ATTEMPT_MAX_EVENTS - 2;

type EventRow = {
  id: number;
  attempt_id: string | null;
  ts_ms: number;
  source: string;
  event: string;
  delivery_key: string | null;
  workflow_instance: string | null;
  phase: string | null;
  stage: string | null;
  outcome: string | null;
  error_code: string | null;
  duration_ms: number | null;
  data_json: string;
  content: string | null;
};

const PLAIN_INSERT_SQL = `INSERT INTO review_attempt_events
  (attempt_id, ts_ms, source, event, delivery_key, workflow_instance,
   phase, stage, outcome, error_code, duration_ms, data_json, content)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * The atomic budget boundary: the guard is evaluated inside the write, against
 * committed rows, so no read-then-write window exists. A null attempt id is
 * pre-admission and unbudgeted; a chunk additionally needs chunk capacity.
 */
const GUARDED_INSERT_SQL = `INSERT INTO review_attempt_events
  (attempt_id, ts_ms, source, event, delivery_key, workflow_instance,
   phase, stage, outcome, error_code, duration_ms, data_json, content)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
 WHERE (SELECT COUNT(*) FROM review_attempt_events
         WHERE attempt_id = ? AND event <> 'log_budget_exhausted') < ?
   AND (? <> 'sandbox_output'
        OR (SELECT COUNT(*) FROM review_attempt_events
             WHERE attempt_id = ? AND event = 'sandbox_output') < ?)`;

/**
 * Bind at most the remaining capacity of the delivery key's pre-admission rows
 * (oldest first) to the attempt. Rows already bound to the attempt are counted
 * first; excess chunks are skipped rather than spending the whole remaining
 * capacity, so later non-chunk facts still bind.
 */
const BACKFILL_BIND_SQL = `UPDATE review_attempt_events SET attempt_id = ?
 WHERE id IN (
   SELECT id FROM (
     SELECT id, ROW_NUMBER() OVER (ORDER BY ts_ms, id) AS rn
       FROM (
         SELECT id, ts_ms, event,
                SUM(CASE WHEN event = 'sandbox_output' THEN 1 ELSE 0 END)
                  OVER (ORDER BY ts_ms, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS chunk_rank
           FROM review_attempt_events
          WHERE delivery_key = ? AND attempt_id IS NULL
       )
      WHERE event <> 'sandbox_output' OR chunk_rank <= ?
   )
    WHERE rn <= MAX(0, ? - (SELECT COUNT(*) FROM review_attempt_events
                              WHERE attempt_id = ? AND event <> 'log_budget_exhausted'))
 )`;

/** Whatever the bind could not take is excess for this delivery: it never bonds to an attempt. */
const BACKFILL_DROP_SQL = `DELETE FROM review_attempt_events WHERE delivery_key = ? AND attempt_id IS NULL`;

const EVENT_MARKER_SQL = markerSql(`event <> 'log_budget_exhausted'`);
const CHUNK_MARKER_SQL = markerSql(`event = 'sandbox_output'`);

/**
 * One cut marker, idempotent per `(attempt_id, limit)`: the guard re-checks the
 * spent budget and the absence of that marker inside the same statement. `events`
 * is the count at the cut, computed by SQL at insert time.
 */
function markerSql(countPredicate: string): string {
  return `INSERT INTO review_attempt_events
  (attempt_id, ts_ms, source, event, delivery_key, workflow_instance, data_json)
SELECT ?, ?, 'log', '${MARKER_EVENT}', ?, ?,
       json_object('limit', ?, 'events',
         (SELECT COUNT(*) FROM review_attempt_events WHERE attempt_id = ? AND ${countPredicate}))
 WHERE (SELECT COUNT(*) FROM review_attempt_events WHERE attempt_id = ? AND ${countPredicate}) >= ?
   AND NOT EXISTS (SELECT 1 FROM review_attempt_events
                    WHERE attempt_id = ? AND event = '${MARKER_EVENT}'
                      AND json_extract(data_json, '$.limit') = ?)`;
}

function insertStatement(db: D1Like, envelope: AttemptEventEnvelope): D1StatementLike {
  const values = [
    envelope.attempt_id,
    Date.parse(envelope.ts),
    envelope.source,
    envelope.event,
    envelope.delivery_key,
    envelope.workflow_instance,
    envelope.phase,
    envelope.stage,
    envelope.outcome,
    envelope.error_code,
    envelope.duration_ms,
    JSON.stringify(envelope.data),
    envelope.content ?? null,
  ] as const;
  if (envelope.attempt_id === null) {
    return db.prepare(PLAIN_INSERT_SQL).bind(...values);
  }
  return db
    .prepare(GUARDED_INSERT_SQL)
    .bind(...values, envelope.attempt_id, ORDINARY_EVENT_CAP, envelope.event, envelope.attempt_id, ATTEMPT_MAX_CHUNKS);
}

function markerStatement(
  db: D1Like,
  sql: string,
  source: AttemptEventEnvelope,
  limit: number,
  threshold: number,
): D1StatementLike {
  return db
    .prepare(sql)
    .bind(
      source.attempt_id,
      Date.parse(source.ts),
      source.delivery_key,
      source.workflow_instance,
      limit,
      source.attempt_id,
      source.attempt_id,
      threshold,
      source.attempt_id,
      limit,
    );
}

function reportOnce(): (detail: string) => void {
  let warned = false;
  return (detail: string) => {
    if (warned) return;
    warned = true;
    console.warn({ event: PERSIST_FAILED_EVENT, detail });
  };
}

/** One deadline for the WHOLE write chain: first batch, markers included. */
function withinDeadline<T>(work: Promise<T>): Promise<T | null> {
  const { promise, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), EVENT_WRITE_WAIT_MS);
  return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

/**
 * Build, bound and insert one batch. A spent per-attempt budget drops the
 * event and writes a cut marker in the reserved slot — the chunk cut and the
 * event cut are tracked separately, so one never masks the other. Returns the
 * number of rows written; a build refusal, a rejected batch, an abandoned
 * write or a fault returns `0` after one live-tail warning.
 */
export async function appendAttemptEvents(
  db: D1Like,
  events: readonly AttemptEventInput[],
  opts: { backfillDeliveryKey?: boolean } = {},
): Promise<number> {
  const report = reportOnce();
  try {
    const nowMs = Date.now();
    const envelopes: AttemptEventEnvelope[] = [];
    let rejectedBuilds = 0;
    for (const input of events) {
      const envelope = buildAttemptEvent(input, nowMs);
      if (envelope === null) rejectedBuilds += 1;
      else envelopes.push(envelope);
    }
    if (rejectedBuilds > 0) {
      report(`${rejectedBuilds} event(s) refused by the envelope validator`);
    }
    if (envelopes.length === 0) return 0;

    const backfillSource = opts.backfillDeliveryKey
      ? envelopes.find((row) => row.attempt_id !== null && row.delivery_key !== null)
      : undefined;
    const statements = envelopes.map((envelope) => insertStatement(db, envelope));
    if (backfillSource !== undefined) {
      statements.push(
        db
          .prepare(BACKFILL_BIND_SQL)
          .bind(
            backfillSource.attempt_id,
            backfillSource.delivery_key,
            ATTEMPT_MAX_CHUNKS,
            ORDINARY_EVENT_CAP,
            backfillSource.attempt_id,
          ),
        db.prepare(BACKFILL_DROP_SQL).bind(backfillSource.delivery_key),
      );
    }

    const written = await withinDeadline(
      (async (): Promise<number> => {
        const results = await db.batch(statements);
        let rows = 0;
        const refused: AttemptEventEnvelope[] = [];
        for (const [index, envelope] of envelopes.entries()) {
          if ((results[index]?.meta.changes ?? 0) > 0) rows += 1;
          else refused.push(envelope);
        }
        if (backfillSource !== undefined) {
          const dropped = results[envelopes.length + 1]?.meta.changes ?? 0;
          if (dropped > 0) {
            console.warn({
              event: BACKFILL_DROPPED_EVENT,
              attempt_id: backfillSource.attempt_id,
              dropped,
            });
          }
        }
        if (refused.length > 0) {
          const source = refused[0];
          if (source !== undefined) {
            const markers = [markerStatement(db, EVENT_MARKER_SQL, source, ATTEMPT_MAX_EVENTS, ORDINARY_EVENT_CAP)];
            // A refused chunk may have spent either budget; its own guard decides.
            if (refused.some((row) => row.event === "sandbox_output")) {
              markers.unshift(
                markerStatement(db, CHUNK_MARKER_SQL, source, ATTEMPT_MAX_CHUNKS, ATTEMPT_MAX_CHUNKS),
              );
            }
            const writtenMarkers = await db.batch(markers);
            for (const marker of writtenMarkers) {
              if (marker.meta.changes > 0) rows += 1;
            }
          }
        }
        return rows;
      })(),
    );
    if (written === null) {
      report("write exceeded EVENT_WRITE_WAIT_MS");
      return 0;
    }
    return written;
  } catch (error) {
    report(error instanceof Error ? error.message : String(error));
    return 0;
  }
}

function toEnvelope(row: EventRow): AttemptEventEnvelope {
  const envelope: AttemptEventEnvelope = {
    v: LOG_EVENT_VERSION,
    ts: new Date(row.ts_ms).toISOString(),
    source: row.source as AttemptEventSource,
    event: row.event as AttemptEventName,
    attempt_id: row.attempt_id,
    delivery_key: row.delivery_key,
    workflow_instance: row.workflow_instance,
    phase: row.phase as AttemptPhase | null,
    stage: row.stage as FailureStage | null,
    outcome: row.outcome as AttemptEventOutcome | null,
    error_code: row.error_code as FailureCode | null,
    duration_ms: row.duration_ms,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  };
  if (row.content !== null) envelope.content = row.content;
  return envelope;
}

/**
 * Every event of one attempt: its `attempt_id` rows plus the rows a later
 * delivery-key write left unbound, which the handoff row's key still resolves
 * (I1). Never another attempt's rows; bounded by `ATTEMPT_MAX_EVENTS`, which
 * the write path never exceeds, so a cut marker is always in the answer.
 */
export async function readAttemptEvents(
  db: D1Like,
  attemptId: string,
): Promise<AttemptEventEnvelope[]> {
  const handoff = await readAttemptHandoffByAttempt(db, attemptId);
  const deliveryKey = handoff?.deliveryKey ?? null;
  const rows = await db
    .prepare(
      `SELECT id, attempt_id, ts_ms, source, event, delivery_key, workflow_instance, phase,
              stage, outcome, error_code, duration_ms, data_json, content
         FROM review_attempt_events
        WHERE attempt_id = ? OR (attempt_id IS NULL AND delivery_key = ?)
        ORDER BY ts_ms, id
        LIMIT ?`,
    )
    .bind(attemptId, deliveryKey, ATTEMPT_MAX_EVENTS)
    .all<EventRow>();
  return rows.results.map(toEnvelope);
}

/** The cron lane's only bound on table growth: one batch of expired rows per pass. */
export async function pruneAttemptEvents(db: D1Like, nowMs: number): Promise<number> {
  const cutoff = nowMs - ATTEMPT_LOG_RETENTION_DAYS * DAY_MS;
  const deleted = await db
    .prepare(
      `DELETE FROM review_attempt_events
        WHERE id IN (
          SELECT id FROM review_attempt_events WHERE ts_ms < ? ORDER BY ts_ms, id LIMIT ?
        )`,
    )
    .bind(cutoff, PRUNE_BATCH_ROWS)
    .run();
  return deleted.meta.changes;
}
