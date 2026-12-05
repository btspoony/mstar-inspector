/**
 * The bounded, redacted attempt event store: one append path, one read path,
 * one prune primitive. Persistence is best-effort and never changes a review
 * outcome — `appendAttemptEvents` reports a refused or abandoned write, never
 * throws (spec § Persistence failure and latency, I6).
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

type AttemptBudget = { events: number; chunks: number; exhausted: number };

function warnPersistFailed(detail: string): void {
  console.warn({ event: PERSIST_FAILED_EVENT, detail });
}

/** One indexed count answers every attempt's stored events, chunks and budget marker. */
async function readAttemptBudgets(
  db: D1Like,
  attemptIds: readonly string[],
): Promise<Map<string, AttemptBudget>> {
  if (attemptIds.length === 0) return new Map();
  const placeholders = attemptIds.map(() => "?").join(", ");
  const rows = await db
    .prepare(
      `SELECT attempt_id,
              COUNT(*) AS events,
              SUM(CASE WHEN event = 'sandbox_output' THEN 1 ELSE 0 END) AS chunks,
              SUM(CASE WHEN event = 'log_budget_exhausted' THEN 1 ELSE 0 END) AS exhausted
         FROM review_attempt_events
        WHERE attempt_id IN (${placeholders})
        GROUP BY attempt_id`,
    )
    .bind(...attemptIds)
    .all<{ attempt_id: string; events: number; chunks: number; exhausted: number }>();
  return new Map(
    rows.results.map((row) => [
      row.attempt_id,
      { events: row.events, chunks: row.chunks, exhausted: row.exhausted },
    ]),
  );
}

function insertStatement(db: D1Like, envelope: AttemptEventEnvelope): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO review_attempt_events
         (attempt_id, ts_ms, source, event, delivery_key, workflow_instance, phase, stage,
          outcome, error_code, duration_ms, data_json, content)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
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
    );
}

/** The attempt's handoff row names its delivery key; the same batch rebinds the key's rows. */
function backfillStatement(
  db: D1Like,
  rows: readonly AttemptEventEnvelope[],
): D1StatementLike | null {
  const source = rows.find((row) => row.attempt_id !== null && row.delivery_key !== null);
  if (source === undefined) return null;
  return db
    .prepare(
      `UPDATE review_attempt_events SET attempt_id = ? WHERE delivery_key = ? AND attempt_id IS NULL`,
    )
    .bind(source.attempt_id, source.delivery_key);
}

/** `true` when the batch settled inside `EVENT_WRITE_WAIT_MS`; the timer never keeps the runtime alive. */
function writtenWithinDeadline(batch: Promise<unknown>): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), EVENT_WRITE_WAIT_MS);
  return Promise.race([batch.then(() => true), promise]).finally(() => clearTimeout(timer));
}

/**
 * Build, bound and insert one batch. A spent per-attempt budget drops the
 * event and writes one `log_budget_exhausted` in its place (once per batch),
 * so a cut is always stated. Returns the number of rows written; a build
 * refusal, a rejected batch, an abandoned write or a faulted count returns
 * `0` after one live-tail warning.
 */
export async function appendAttemptEvents(
  db: D1Like,
  events: readonly AttemptEventInput[],
  opts: { backfillDeliveryKey?: boolean } = {},
): Promise<number> {
  const nowMs = Date.now();
  try {
    const envelopes: AttemptEventEnvelope[] = [];
    for (const input of events) {
      const envelope = buildAttemptEvent(input, nowMs);
      if (envelope !== null) envelopes.push(envelope);
    }
    if (envelopes.length === 0) return 0;

    const attemptIds = [
      ...new Set(envelopes.flatMap((envelope) => (envelope.attempt_id === null ? [] : [envelope.attempt_id]))),
    ];
    const budgets = await readAttemptBudgets(db, attemptIds);
    const rows: AttemptEventEnvelope[] = [];
    for (const envelope of envelopes) {
      if (envelope.attempt_id === null) {
        rows.push(envelope);
        continue;
      }
      const budget = budgets.get(envelope.attempt_id) ?? { events: 0, chunks: 0, exhausted: 0 };
      budgets.set(envelope.attempt_id, budget);
      const chunk = envelope.event === "sandbox_output";
      const chunksSpent = chunk && budget.chunks >= ATTEMPT_MAX_CHUNKS;
      const eventsSpent = budget.events >= ATTEMPT_MAX_EVENTS;
      if (chunksSpent || eventsSpent) {
        if (budget.exhausted === 0) {
          const chunkBound = chunksSpent && !eventsSpent;
          const marker = buildAttemptEvent(
            {
              source: "log",
              event: "log_budget_exhausted",
              attempt_id: envelope.attempt_id,
              delivery_key: envelope.delivery_key,
              workflow_instance: envelope.workflow_instance,
              data: {
                limit: chunkBound ? ATTEMPT_MAX_CHUNKS : ATTEMPT_MAX_EVENTS,
                events: chunkBound ? budget.chunks : budget.events,
              },
              ts_ms: nowMs,
            },
            nowMs,
          );
          if (marker !== null) {
            rows.push(marker);
            budget.events += 1;
          }
          budget.exhausted = 1;
        }
        continue;
      }
      rows.push(envelope);
      budget.events += 1;
      if (chunk) budget.chunks += 1;
    }
    if (rows.length === 0) return 0;

    const statements = rows.map((row) => insertStatement(db, row));
    const backfill = opts.backfillDeliveryKey ? backfillStatement(db, rows) : null;
    if (backfill !== null) statements.push(backfill);
    if (!(await writtenWithinDeadline(db.batch(statements)))) {
      warnPersistFailed("write exceeded EVENT_WRITE_WAIT_MS");
      return 0;
    }
    return rows.length;
  } catch (error) {
    warnPersistFailed(error instanceof Error ? error.message : String(error));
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
 * (I1). Never another attempt's rows; bounded by `ATTEMPT_MAX_EVENTS`.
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
