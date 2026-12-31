/**
 * The bounded, redacted attempt event store: one append path, one read path,
 * one prune primitive. Persistence is best-effort and never changes a review
 * outcome — `appendAttemptEvents` reports a refused or abandoned write, never
 * throws (spec § Persistence failure and latency, I6).
 *
 * The per-attempt budget is enforced INSIDE the write statement: one statement
 * per input event inserts the event, or its cut marker(s), or nothing, against
 * the committed row count. Because the markers ride in the same statement at
 * the rejected event's position, `(ts_ms, id)` places each cut where it
 * happened, and two concurrent writers can never both spend the same remaining
 * capacity.
 */
import {
  ATTEMPT_LOG_RETENTION_DAYS,
  ATTEMPT_MAX_CHUNKS,
  ATTEMPT_MAX_EVENTS,
  EVENT_WRITE_WAIT_MS,
  LOG_EVENT_VERSION,
  PRUNE_BATCH_ROWS,
  buildAttemptEvent,
  redactLogText,
  type AttemptEventEnvelope,
  type AttemptEventInput,
  type AttemptEventName,
  type AttemptEventOutcome,
  type AttemptEventSource,
  type AttemptPhase,
} from "../contracts/log-event";
import { writeWorkerLog } from "../observability/workers-log";
import type { FailureCode } from "../contracts/failure-codes";
import type { FailureStage } from "./failure-store";
import { readAttemptHandoffByAttempt } from "./review-route-store";
import type { D1Like, D1StatementLike } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const PERSIST_FAILED_EVENT = "attempt_log_persist_failed";
const BACKFILL_DROPPED_EVENT = "attempt_log_backfill_dropped";
const MARKER_EVENT = "log_budget_exhausted";
const MARKER_SOURCE = "log";
const FAULT_EVENT = "side_store_fault";
const FAULT_STORE = "attempt_log";
const CUT_EVENTS = "events";
const CUT_CHUNKS = "chunks";
const CUT_BACKFILL = "backfill";
/** One slot per cut kind (events, chunks, backfill, handoff); ordinary rows get the rest. */
const ORDINARY_EVENT_CAP = ATTEMPT_MAX_EVENTS - 4;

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

const COLUMNS = `(attempt_id, ts_ms, source, event, delivery_key, workflow_instance,
   phase, stage, outcome, error_code, duration_ms, data_json, content)`;

/**
 * The rows the public read returns for the owning attempt: its bound rows plus
 * the delivery key's not-yet-bound rows, budgeted together because the read
 * selects both. The handoff insert alone uses the bound-only scope: the backlog
 * it is about to bind or drop must not consume the budget it is measuring.
 */
function visibleCount(set: "ordinary" | "chunks", scope: "bound" | "delivery"): string {
  const predicate = set === "chunks" ? "e.event = 'sandbox_output'" : `e.event <> '${MARKER_EVENT}'`;
  const ownerKey = `(SELECT h.delivery_key FROM review_attempt_handoffs h WHERE h.attempt_id = src.owner)`;
  const owner =
    scope === "bound"
      ? "e.attempt_id = src.owner"
      : `(e.attempt_id = src.owner OR (e.attempt_id IS NULL AND e.delivery_key = ${ownerKey}))`;
  return `(SELECT COUNT(*) FROM review_attempt_events e WHERE ${owner} AND ${predicate})`;
}

function markerAbsent(cut: string): string {
  return `NOT EXISTS (SELECT 1 FROM review_attempt_events m
          WHERE m.attempt_id = src.owner AND m.event = '${MARKER_EVENT}'
            AND json_extract(m.data_json, '$.cut') = '${cut}')`;
}

/**
 * One input event, decided atomically at its own position: the event itself
 * when the budget allows; otherwise one marker per spent limit, attributed to
 * the owning attempt (resolved from the handoff for a delivery-key-only row).
 * A pre-admission row with no owning attempt is unbudgeted until admission.
 */
function buildInsertSql(scope: "bound" | "delivery"): string {
  const ordinary = visibleCount("ordinary", scope);
  const chunks = visibleCount("chunks", scope);
  const guard = `(${ordinary} < ? AND (? <> 'sandbox_output' OR ${chunks} < ?))`;
  return `WITH src AS (
  SELECT ? AS attempt_id, ? AS delivery_key,
         COALESCE(?, (SELECT h.attempt_id FROM review_attempt_handoffs h WHERE h.delivery_key = ?)) AS owner
)
INSERT INTO review_attempt_events ${COLUMNS}
SELECT src.attempt_id, ?, ?, ?, src.delivery_key, ?, ?, ?, ?, ?, ?, ?, ?
  FROM src WHERE src.owner IS NULL OR ${guard}
UNION ALL
SELECT src.owner, ?, '${MARKER_SOURCE}', '${MARKER_EVENT}', src.delivery_key, ?,
       NULL, NULL, NULL, NULL, NULL,
       json_object('cut', '${CUT_EVENTS}', 'limit', ${ATTEMPT_MAX_EVENTS}, 'events', ${ordinary}), NULL
  FROM src
 WHERE src.owner IS NOT NULL AND NOT ${guard}
   AND ${ordinary} >= ? AND ${markerAbsent(CUT_EVENTS)}
   AND (SELECT COUNT(*) FROM review_attempt_events e WHERE e.attempt_id = src.owner) < ${ATTEMPT_MAX_EVENTS}
UNION ALL
SELECT src.owner, ?, '${MARKER_SOURCE}', '${MARKER_EVENT}', src.delivery_key, ?,
       NULL, NULL, NULL, NULL, NULL,
       json_object('cut', '${CUT_CHUNKS}', 'limit', ${ATTEMPT_MAX_CHUNKS}, 'events', ${chunks}), NULL
  FROM src
 WHERE src.owner IS NOT NULL AND NOT ${guard}
   AND ? = 'sandbox_output' AND ${chunks} >= ? AND ${markerAbsent(CUT_CHUNKS)}
   AND (SELECT COUNT(*) FROM review_attempt_events e WHERE e.attempt_id = src.owner) < ${ATTEMPT_MAX_EVENTS}`;
}

const INSERT_BOUND_SQL = buildInsertSql("bound");
const INSERT_DELIVERY_SQL = buildInsertSql("delivery");
/**
 * The same two statements with an exact receipt: `RETURNING event` names every
 * row the insert actually wrote, so a budget cut marker is never mistaken for
 * the event the caller asked to persist.
 */
const INSERT_BOUND_RECEIPT_SQL = `${INSERT_BOUND_SQL} RETURNING event`;
const INSERT_DELIVERY_RECEIPT_SQL = `${INSERT_DELIVERY_SQL} RETURNING event`;

/**
 * An explicit marker input goes through this atomic reserved-slot guard, never
 * the ordinary insert: one row per `(attempt, cut)`, and only while the
 * attempt's TOTAL rows are below the 512 cap. Reserved slots are not a licence
 * to exceed the cap, and a refused insert never removes an existing marker.
 */
const MARKER_INPUT_INSERT_SQL = `WITH src AS (
  SELECT ? AS attempt_id, ? AS delivery_key,
         COALESCE(?, (SELECT h.attempt_id FROM review_attempt_handoffs h WHERE h.delivery_key = ?)) AS owner
)
INSERT INTO review_attempt_events ${COLUMNS}
SELECT src.owner, ?, '${MARKER_SOURCE}', '${MARKER_EVENT}', src.delivery_key, ?,
       NULL, NULL, NULL, NULL, NULL, ?, NULL
  FROM src
 WHERE src.owner IS NOT NULL
   AND (SELECT COUNT(*) FROM review_attempt_events e WHERE e.attempt_id = src.owner) < ?
   AND NOT EXISTS (SELECT 1 FROM review_attempt_events m
         WHERE m.attempt_id = src.owner AND m.event = '${MARKER_EVENT}'
           AND json_extract(m.data_json, '$.cut') = ?)`;

/** The failure path's own guarded insert: one precise `side_store_fault` row, or
 * nothing. It never writes a cut marker, and `RETURNING event` proves which row
 * landed, so a spent budget cannot be mistaken for a persisted fault.
 */
const FAULT_INSERT_SQL = `WITH src AS (
  SELECT ? AS attempt_id, ? AS delivery_key,
         COALESCE(?, (SELECT h.attempt_id FROM review_attempt_handoffs h WHERE h.delivery_key = ?)) AS owner
)
INSERT INTO review_attempt_events ${COLUMNS}
SELECT src.attempt_id, ?, ?, ?, src.delivery_key, ?, ?, ?, NULL, NULL, NULL, ?, NULL
  FROM src
 WHERE src.owner IS NULL OR ${visibleCount("ordinary", "delivery")} < ?
RETURNING event`;

/** No settlement fact at all for the attempt: the fence an `unknown` result uses. */
const SETTLEMENT_ANY_ROW_ABSENT = `NOT EXISTS (
  SELECT 1 FROM review_attempt_events e
   WHERE e.attempt_id = src.owner AND e.event = 'workflow_settlement_finished')`;

/** No REAL settlement fact (a recovery row carries no kind): the fence a marked outcome uses. */
const SETTLEMENT_REAL_ROW_ABSENT = `NOT EXISTS (
  SELECT 1 FROM review_attempt_events e
   WHERE e.attempt_id = src.owner AND e.event = 'workflow_settlement_finished'
     AND json_extract(e.data_json, '$.kind') IN ('ok', 'budget-exhausted'))`;

/** No recovery fact yet: one recovery row states the lost real settlement exactly once. */
const SETTLEMENT_RECOVERY_ROW_ABSENT = `NOT EXISTS (
  SELECT 1 FROM review_attempt_events e
   WHERE e.attempt_id = src.owner AND e.event = 'workflow_settlement_finished'
     AND json_extract(e.data_json, '$.kind') IS NULL)`;

/**
 * One settlement fact, decided atomically together with the handoff read that
 * supplies `landed`: the guard kind picks which existing row fences the write,
 * and `settled_effects` is embedded by the same statement. The budget is the
 * SAME visible-set ordinary count the public read uses (bound rows plus the
 * delivery key's unbound rows); when it is spent the fact is not dropped
 * silently — the reserved events-cut marker states the cut when it is absent
 * and the bound-row total still fits under the hard cap. `RETURNING event`
 * proves whether the settlement row or the marker landed.
 */
function settlementFinishedInsertSql(guard: string): string {
  const visible = visibleCount("ordinary", "delivery");
  return `WITH src AS (
  SELECT ? AS attempt_id, ? AS delivery_key,
         COALESCE(?, (SELECT h.attempt_id FROM review_attempt_handoffs h WHERE h.delivery_key = ?)) AS owner,
         (SELECT h.settled_ms FROM review_attempt_handoffs h WHERE h.attempt_id = ?) AS settled_ms,
         (SELECT h.settled_effects FROM review_attempt_handoffs h WHERE h.attempt_id = ?) AS settled_effects
)
INSERT INTO review_attempt_events ${COLUMNS}
SELECT src.owner, ?, ?, ?, src.delivery_key, ?, NULL, NULL, NULL, NULL, NULL,
       json_object('kind', json_quote(?), 'landed', json(COALESCE(src.settled_effects, '[]')),
                   'detail', json_quote(?)),
       NULL
  FROM src
 WHERE src.owner IS NOT NULL
   AND ${visible} < ?
   AND ${guard}
UNION ALL
SELECT src.owner, ?, '${MARKER_SOURCE}', '${MARKER_EVENT}', src.delivery_key, ?,
       NULL, NULL, NULL, NULL, NULL,
       json_object('cut', '${CUT_EVENTS}', 'limit', ${ATTEMPT_MAX_EVENTS}, 'events', ${visible}),
       NULL
  FROM src
 WHERE src.owner IS NOT NULL
   AND ${visible} >= ?
   AND ${guard}
   AND NOT EXISTS (SELECT 1 FROM review_attempt_events m
         WHERE m.attempt_id = src.owner AND m.event = '${MARKER_EVENT}'
           AND json_extract(m.data_json, '$.cut') = '${CUT_EVENTS}')
   AND (SELECT COUNT(*) FROM review_attempt_events e WHERE e.attempt_id = src.owner) < ${ATTEMPT_MAX_EVENTS}
RETURNING event`;
}

/**
 * Bind at most the remaining capacity of the delivery key's pre-admission rows
 * (oldest first). Already-bound events and chunks are subtracted, and excess
 * chunks are skipped rather than spending the whole remaining capacity.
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
      WHERE event <> 'sandbox_output'
         OR chunk_rank <= MAX(0, ? - (SELECT COUNT(*) FROM review_attempt_events
                                        WHERE attempt_id = ? AND event = 'sandbox_output'))
   )
    WHERE rn <= MAX(0, ? - (SELECT COUNT(*) FROM review_attempt_events
                              WHERE attempt_id = ? AND event <> '${MARKER_EVENT}'))
 )`;

/**
 * A backfill that leaves pre-admission rows unbound drops them, and the oldest
 * dropped row is converted IN PLACE into the `cut=backfill` marker: it keeps
 * that row's `(ts_ms, id)`, so an equal-timestamp retained row stays after the
 * cut. The delete then removes only the remaining excess. `events` counts every
 * pre-admission row the cut discarded, the converted one included.
 */
const BACKFILL_MARKER_SQL = `UPDATE review_attempt_events
   SET attempt_id = ?, source = '${MARKER_SOURCE}', event = '${MARKER_EVENT}',
       workflow_instance = ?, content = NULL, phase = NULL, stage = NULL,
       outcome = NULL, error_code = NULL, duration_ms = NULL,
       data_json = json_object('cut', '${CUT_BACKFILL}', 'limit', ${ATTEMPT_MAX_EVENTS}, 'events',
         (SELECT COUNT(*) FROM review_attempt_events
           WHERE delivery_key = ? AND attempt_id IS NULL))
 WHERE id = (SELECT id FROM review_attempt_events
              WHERE delivery_key = ? AND attempt_id IS NULL
              ORDER BY ts_ms, id LIMIT 1)
   AND NOT EXISTS (SELECT 1 FROM review_attempt_events m
                    WHERE m.attempt_id = ? AND m.event = '${MARKER_EVENT}'
                      AND json_extract(m.data_json, '$.cut') = '${CUT_BACKFILL}')
   AND (SELECT COUNT(*) FROM review_attempt_events e WHERE e.attempt_id = ?) < ${ATTEMPT_MAX_EVENTS}`;

/** Whatever the bind could not take is excess for this delivery: it never bonds to an attempt. */
const BACKFILL_DROP_SQL = `DELETE FROM review_attempt_events WHERE delivery_key = ? AND attempt_id IS NULL`;

function insertStatement(
  db: D1Like,
  envelope: AttemptEventEnvelope,
  scope: "bound" | "delivery" = "delivery",
  receipt = false,
): D1StatementLike {
  const sql = receipt
    ? scope === "bound"
      ? INSERT_BOUND_RECEIPT_SQL
      : INSERT_DELIVERY_RECEIPT_SQL
    : scope === "bound"
      ? INSERT_BOUND_SQL
      : INSERT_DELIVERY_SQL;
  return db
    .prepare(sql)
    .bind(
      envelope.attempt_id,
      envelope.delivery_key,
      envelope.attempt_id,
      envelope.delivery_key,
      Date.parse(envelope.ts),
      envelope.source,
      envelope.event,
      envelope.workflow_instance,
      envelope.phase,
      envelope.stage,
      envelope.outcome,
      envelope.error_code,
      envelope.duration_ms,
      JSON.stringify(envelope.data),
      envelope.content ?? null,
      ORDINARY_EVENT_CAP,
      envelope.event,
      ATTEMPT_MAX_CHUNKS,
      Date.parse(envelope.ts),
      envelope.workflow_instance,
      ORDINARY_EVENT_CAP,
      envelope.event,
      ATTEMPT_MAX_CHUNKS,
      ORDINARY_EVENT_CAP,
      Date.parse(envelope.ts),
      envelope.workflow_instance,
      ORDINARY_EVENT_CAP,
      envelope.event,
      ATTEMPT_MAX_CHUNKS,
      envelope.event,
      ATTEMPT_MAX_CHUNKS,
    );
}

/** One explicit marker input, guarded atomically by uniqueness and the total cap. */
function markerInputStatement(db: D1Like, envelope: AttemptEventEnvelope): D1StatementLike {
  const cut = typeof envelope.data.cut === "string" ? envelope.data.cut : CUT_EVENTS;
  return db
    .prepare(MARKER_INPUT_INSERT_SQL)
    .bind(
      envelope.attempt_id,
      envelope.delivery_key,
      envelope.attempt_id,
      envelope.delivery_key,
      Date.parse(envelope.ts),
      envelope.workflow_instance,
      JSON.stringify(envelope.data),
      ATTEMPT_MAX_EVENTS,
      cut,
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

/** Race the remaining async phases against the budget left after preparation. */
function withinDeadline<T>(work: Promise<T>, budgetMs: number): Promise<T | null> {
  const { promise, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), Math.max(0, budgetMs));
  return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

/**
 * A write that could not land is a `side_store_fault` on the log store; the
 * live tail is the fallback when even that cannot be persisted in the budget
 * left, when the fault row is refused by a spent budget, or when the database
 * detail and the caller's exact secrets cannot be redacted first.
 */
async function persistFault(
  db: D1Like,
  source: AttemptEventEnvelope | undefined,
  detail: string,
  secrets: readonly string[],
  startedAt: number,
  report: (detail: string) => void,
): Promise<void> {
  const safeDetail = redactLogText(detail, secrets);
  const remaining = EVENT_WRITE_WAIT_MS - (Date.now() - startedAt);
  if (source === undefined || remaining <= 0) {
    report(safeDetail);
    return;
  }
  const nowMs = Date.now();
  const fault = buildAttemptEvent(
    {
      source: source.source,
      event: FAULT_EVENT,
      attempt_id: source.attempt_id,
      delivery_key: source.delivery_key,
      workflow_instance: source.workflow_instance,
      phase: source.phase,
      stage: source.stage,
      data: { store: FAULT_STORE, op: "write", detail: safeDetail },
      secrets,
      ts_ms: nowMs,
    },
    nowMs,
  );
  if (fault === null) {
    report(safeDetail);
    return;
  }
  try {
    const result = await withinDeadline(
      db.batch([
        db
          .prepare(FAULT_INSERT_SQL)
          .bind(
            fault.attempt_id,
            fault.delivery_key,
            fault.attempt_id,
            fault.delivery_key,
            Date.parse(fault.ts),
            fault.source,
            fault.event,
            fault.workflow_instance,
            fault.phase,
            fault.stage,
            JSON.stringify(fault.data),
            ORDINARY_EVENT_CAP,
          ),
      ]),
      remaining,
    );
    // Only the fault row itself proves the fault landed; a refused insert is no row at all.
    const inserted = result?.[0]?.results?.[0] as { event?: string } | undefined;
    if (inserted?.event === FAULT_EVENT) return;
  } catch {
    // fall through to the live tail
  }
  report(safeDetail);
}

/** Project an identifier through shape-then-exact-secret redaction; D1 keeps the canonical value. */
function projectIdentifier(value: string | null, secrets: readonly string[]): string | null {
  return value === null ? null : redactLogText(value, secrets);
}

/**
 * Best-effort Workers Logs projection: compact, already-redacted envelope
 * metadata only. D1 stays canonical; the mirror never carries data/content.
 * Teardown is the ONE event whose disclosure allowlist adds three fields: the
 * disposition an operator needs (result, retention, inflight_released) and
 * nothing about the process evidence itself.
 */
function mirrorAttemptEvent(envelope: AttemptEventEnvelope, secrets: readonly string[]): void {
  writeWorkerLog("info", {
    log_type: "review_attempt_event",
    attempt_id: projectIdentifier(envelope.attempt_id, secrets),
    delivery_key: projectIdentifier(envelope.delivery_key, secrets),
    workflow_instance: projectIdentifier(envelope.workflow_instance, secrets),
    ts: envelope.ts,
    source: envelope.source,
    event: envelope.event,
    phase: envelope.phase,
    stage: envelope.stage,
    outcome: envelope.outcome,
    error_code: envelope.error_code,
    duration_ms: envelope.duration_ms,
    ...(envelope.event === "sandbox_teardown"
      ? {
          result: envelope.data.result,
          retention: envelope.data.retention,
          inflight_released: envelope.data.inflight_released,
        }
      : {}),
  });
}

/**
 * Build, bound and insert one batch. A spent per-attempt budget drops the
 * event and writes a cut marker in the reserved slot — the chunk cut and the
 * event cut are tracked separately, so one never masks the other. Returns the
 * number of rows written; a build refusal, a rejected batch, an abandoned
 * write or a fault returns `0`.
 *
 * `require` answers a narrower question for a caller whose ONE row matters: did
 * THAT event land? The cut marker (and a backfill's own rows) still count as
 * rows written, so a positive count is not proof; the receipt reads the rows
 * the insert returned by name.
 */
export async function appendAttemptEvents(
  db: D1Like,
  events: readonly AttemptEventInput[],
  opts: { backfillDeliveryKey?: boolean; require?: AttemptEventName } = {},
): Promise<number> {
  const startedAt = Date.now();
  const report = reportOnce();
  const exactSecrets = [...new Set(events.flatMap((event) => event.secrets ?? []))];
  let faultSource: AttemptEventEnvelope | undefined;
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
    faultSource = envelopes[0];

    const backfillSource = opts.backfillDeliveryKey
      ? envelopes.find((row) => row.attempt_id !== null && row.delivery_key !== null)
      : undefined;
    const receiptIndex =
      opts.require === undefined ? -1 : envelopes.findIndex((row) => row.event === opts.require);
    const statements = envelopes.map((envelope, index) =>
      envelope.event === MARKER_EVENT
        ? markerInputStatement(db, envelope)
        : insertStatement(
            db,
            envelope,
            envelope === backfillSource ? "bound" : "delivery",
            index === receiptIndex,
          ),
    );
    const backfillIndex = statements.length;
    if (backfillSource !== undefined) {
      const attemptId = backfillSource.attempt_id;
      const deliveryKey = backfillSource.delivery_key;
      statements.push(
        db
          .prepare(BACKFILL_BIND_SQL)
          .bind(attemptId, deliveryKey, ATTEMPT_MAX_CHUNKS, attemptId, ORDINARY_EVENT_CAP, attemptId),
        db
          .prepare(BACKFILL_MARKER_SQL)
          .bind(
            attemptId,
            backfillSource.workflow_instance,
            deliveryKey,
            deliveryKey,
            attemptId,
            attemptId,
          ),
        db.prepare(BACKFILL_DROP_SQL).bind(deliveryKey),
      );
    }

    const remaining = EVENT_WRITE_WAIT_MS - (Date.now() - startedAt);
    if (remaining <= 0) {
      await persistFault(
        db,
        faultSource,
        "preparation exceeded EVENT_WRITE_WAIT_MS",
        exactSecrets,
        startedAt,
        report,
      );
      return 0;
    }
    // Dispatch the write BEFORE the diagnostic projection: a slow mirror sink
    // must never suppress the write attempt, and the mirror spends the SAME
    // function-entry budget.
    const write = db.batch(statements);
    for (const envelope of envelopes) mirrorAttemptEvent(envelope, exactSecrets);
    const results = await withinDeadline(write, EVENT_WRITE_WAIT_MS - (Date.now() - startedAt));
    if (results === null) {
      await persistFault(
        db,
        faultSource,
        "write exceeded EVENT_WRITE_WAIT_MS",
        exactSecrets,
        startedAt,
        report,
      );
      return 0;
    }
    let written = 0;
    let receiptLanded = false;
    for (const [index, result] of results.entries()) {
      if (index === backfillIndex && backfillSource !== undefined) break;
      written += result.meta.changes;
      if (index === receiptIndex) {
        receiptLanded = result.results.some(
          (row) => typeof row === "object" && row !== null && "event" in row && row.event === opts.require,
        );
      }
    }
    if (backfillSource !== undefined) {
      // The oldest excess row became the marker; the delete removed the rest.
      const converted = results[backfillIndex + 1]?.meta.changes ?? 0;
      const deleted = results[backfillIndex + 2]?.meta.changes ?? 0;
      const lost = converted + deleted;
      if (lost > 0) {
        console.warn({
          event: BACKFILL_DROPPED_EVENT,
          attempt_id: backfillSource.attempt_id,
          dropped: lost,
        });
      }
    }
    if (opts.require !== undefined) return receiptLanded ? 1 : 0;
    return written;
  } catch (error) {
    await persistFault(
      db,
      faultSource,
      error instanceof Error ? error.message : String(error),
      exactSecrets,
      startedAt,
      report,
    );
    return 0;
  }
}

/**
 * The ONE classified fact an attempt cannot lose to the ordinary event budget:
 * the input refusal's measurement. The attempt's handoff row is the AUTHORITATIVE
 * carrier of the refusal; this row is the required catalog diagnostic, so it must
 * exist too.
 *
 * It is inserted WITHOUT the ordinary count guard (that budget may already be
 * spent when the refusal is decided) and depends instead on a partial UNIQUE
 * index over `(attempt_id, event, data.class) = adoption_input_overflow`
 * (migration 0161). `ON CONFLICT DO NOTHING` makes the write atomically
 * once-per-attempt even when a first attempt's insert is still pending when the
 * retry starts, so no read-then-insert window exists and a lost reply cannot
 * double the row — and a CONFLICT is a successful no-op, because the attempt
 * already holds exactly this fact.
 *
 * Every other outcome is a fault, never a quiet false: an invalid envelope and a
 * failed write both THROW, so the caller retries the step instead of settling
 * without the diagnostic.
 */
export function requiredClassifiedEventStatement(
  db: D1Like,
  input: AttemptEventInput,
  /**
   * Insert only while NO usage row exists for this execution token. Paired with a
   * carrier guarded the same way, a refusal that races a charge leaves neither
   * half behind.
   */
  options?: { onlyIfUnchargedToken?: string },
): D1StatementLike {
  const envelope = buildAttemptEvent(input, Date.now());
  if (envelope === null) {
    throw new Error("the required classified event was refused by the envelope validator");
  }
  const guard =
    options?.onlyIfUnchargedToken === undefined
      ? ""
      : ` WHERE NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.execution_token = ?)
               AND NOT EXISTS (SELECT 1 FROM review_launches l
                                WHERE l.attempt_id = ? AND l.state IN ('launched', 'persisted', 'failed'))`;
  return db
    .prepare(
      `INSERT INTO review_attempt_events ${COLUMNS}
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${guard}
       ON CONFLICT DO NOTHING
       RETURNING id`,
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
      ...(options?.onlyIfUnchargedToken === undefined
        ? []
        : [options.onlyIfUnchargedToken, envelope.attempt_id]),
    );
}

/**
 * Record one settlement fact with an atomic self-guard, so overlapping resumed
 * invocations cannot insert the same fact twice and a lost real settlement can
 * still be recovered later. The matrix:
 *
 * - `kind: "unknown"` — inserts only while the attempt has NO settlement row.
 * - `kind: "ok" | "budget-exhausted"` — inserts only while no REAL row exists,
 *   so a recorded `unknown` never suppresses the later marked outcome.
 * - `kind: null` — replay recovery: inserts only while no real row and no
 *   recovery row exists AND the handoff is marked settled, supplying the
 *   effects that never landed (one recovery per lost settlement).
 *
 * `landed` is the handoff's `settled_effects`, read by the same statement.
 * Returns whether this call inserted the row; a fenced, refused or failed
 * write is `false` and never throws.
 */
export async function appendSettlementFinished(
  db: D1Like,
  event: AttemptEventInput,
): Promise<boolean> {
  const startedAt = Date.now();
  const report = reportOnce();
  const exactSecrets = event.secrets ?? [];
  if (event.source !== "workflow" || event.event !== "workflow_settlement_finished") {
    report(`settlement store refused ${event.source}/${event.event}`);
    return false;
  }
  const rawKind = event.data?.kind;
  const kind: "unknown" | "ok" | "budget-exhausted" | null =
    rawKind === "unknown" || rawKind === "ok" || rawKind === "budget-exhausted" ? rawKind : null;
  if (rawKind !== undefined && rawKind !== null && kind === null) {
    report("settlement event carries an unknown kind");
    return false;
  }
  const guard =
    kind === "unknown"
      ? SETTLEMENT_ANY_ROW_ABSENT
      : kind === null
        ? `${SETTLEMENT_REAL_ROW_ABSENT} AND ${SETTLEMENT_RECOVERY_ROW_ABSENT} AND src.settled_ms IS NOT NULL`
        : SETTLEMENT_REAL_ROW_ABSENT;
  const detail = typeof event.data?.detail === "string" ? event.data.detail : undefined;
  const envelope = buildAttemptEvent(
    {
      ...event,
      data: { kind, ...(detail === undefined ? {} : { detail }) },
    },
    Date.now(),
  );
  if (envelope === null) {
    report("settlement event refused by the envelope validator");
    return false;
  }
  const storedDetail = typeof envelope.data.detail === "string" ? envelope.data.detail : null;
  try {
    const statement = db
      .prepare(settlementFinishedInsertSql(guard))
      .bind(
        envelope.attempt_id,
        envelope.delivery_key,
        envelope.attempt_id,
        envelope.delivery_key,
        envelope.attempt_id,
        envelope.attempt_id,
        Date.parse(envelope.ts),
        envelope.source,
        envelope.event,
        envelope.workflow_instance,
        kind,
        storedDetail,
        ORDINARY_EVENT_CAP,
        Date.parse(envelope.ts),
        envelope.workflow_instance,
        ORDINARY_EVENT_CAP,
      );
    const remaining = EVENT_WRITE_WAIT_MS - (Date.now() - startedAt);
    if (remaining <= 0) {
      await persistFault(
        db,
        envelope,
        "preparation exceeded EVENT_WRITE_WAIT_MS",
        exactSecrets,
        startedAt,
        report,
      );
      return false;
    }
    // Dispatch the fenced statement BEFORE the diagnostic projection: a slow
    // mirror sink must never suppress the write attempt, and the mirror spends
    // the SAME function-entry budget.
    const write = db.batch([statement]);
    mirrorAttemptEvent(envelope, exactSecrets);
    const results = await withinDeadline(write, EVENT_WRITE_WAIT_MS - (Date.now() - startedAt));
    if (results === null) {
      await persistFault(
        db,
        envelope,
        "write exceeded EVENT_WRITE_WAIT_MS",
        exactSecrets,
        startedAt,
        report,
      );
      return false;
    }
    const inserted = results[0]?.results?.[0] as { event?: string } | undefined;
    return inserted?.event === "workflow_settlement_finished";
  } catch (error) {
    await persistFault(
      db,
      envelope,
      error instanceof Error ? error.message : String(error),
      exactSecrets,
      startedAt,
      report,
    );
    return false;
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

const EVENT_COLUMNS = `id, attempt_id, ts_ms, source, event, delivery_key, workflow_instance, phase,
              stage, outcome, error_code, duration_ms, data_json, content`;

/**
 * The ONE required fact outside the ordinary event budget: the input refusal's
 * classified event. It is written after the budget may already be spent, so the
 * bounded readers must never hide it behind the cap.
 */
const REQUIRED_EVENT_SQL = `(event = 'workflow_review_classified'
    AND json_extract(data_json, '$.class') = 'adoption_input_overflow')`;

/**
 * At most `ATTEMPT_MAX_EVENTS` rows for one owner. With no required event the
 * read is the ORIGINAL oldest-first cap, unchanged. When a required event
 * exists, EVERY required event is reserved a slot and the remaining slots take
 * the NEWEST ordinary rows — so a late required fact is never the one dropped —
 * and the answer is still returned in time order under the same total bound.
 */
async function readBoundedEvents(
  db: D1Like,
  where: string,
  binds: readonly unknown[],
): Promise<AttemptEventEnvelope[]> {
  const required = await db
    .prepare(
      `SELECT ${EVENT_COLUMNS} FROM review_attempt_events
        WHERE ${where} AND ${REQUIRED_EVENT_SQL}
        ORDER BY ts_ms, id`,
    )
    .bind(...binds)
    .all<EventRow>();
  if (required.results.length === 0) {
    // No required fact to protect: the reader keeps its original shape exactly —
    // the OLDEST rows up to the cap, in time order.
    const rows = await db
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM review_attempt_events
          WHERE ${where}
          ORDER BY ts_ms, id
          LIMIT ?`,
      )
      .bind(...binds, ATTEMPT_MAX_EVENTS)
      .all<EventRow>();
    return rows.results.map(toEnvelope);
  }
  const remaining = ATTEMPT_MAX_EVENTS - required.results.length;
  const ordinary =
    remaining <= 0
      ? []
      : (
          await db
            .prepare(
              `SELECT ${EVENT_COLUMNS} FROM review_attempt_events
                WHERE ${where} AND NOT ${REQUIRED_EVENT_SQL}
                ORDER BY ts_ms DESC, id DESC
                LIMIT ?`,
            )
            .bind(...binds, remaining)
            .all<EventRow>()
        ).results;
  return [...required.results, ...ordinary]
    .sort((a, b) => a.ts_ms - b.ts_ms || a.id - b.id)
    .map(toEnvelope);
}

/**
 * Every event of one attempt: its `attempt_id` rows plus the rows a later
 * delivery-key write left unbound, which the handoff row's key still resolves
 * (I1). Never another attempt's rows; bounded by `ATTEMPT_MAX_EVENTS`, which
 * the write path never exceeds for ordinary events — and the required refusal
 * fact is always included, at the cost of the oldest ordinary rows.
 */
export async function readAttemptEvents(
  db: D1Like,
  attemptId: string,
): Promise<AttemptEventEnvelope[]> {
  const handoff = await readAttemptHandoffByAttempt(db, attemptId);
  const deliveryKey = handoff?.deliveryKey ?? null;
  return readBoundedEvents(
    db,
    "(attempt_id = ? OR (attempt_id IS NULL AND delivery_key = ?))",
    [attemptId, deliveryKey],
  );
}

/**
 * Every event a delivery key holds, whether or not an attempt id is bound yet
 * (I1). The guard-held second delivery has no attempt, so its
 * `consumer_admission_decided` row is readable only here. The same
 * required-event rule applies.
 */
export async function readDeliveryEvents(
  db: D1Like,
  deliveryKey: string,
): Promise<AttemptEventEnvelope[]> {
  return readBoundedEvents(db, "delivery_key = ?", [deliveryKey]);
}

const ATTEMPT_LOG_RETENTION_KEY = "platform.sweep.attempt_log_retention_days";
const ATTEMPT_LOG_RETENTION_MIN_DAYS = 1;
const ATTEMPT_LOG_RETENTION_MAX_DAYS = 365;

async function readAttemptLogRetentionDays(db: D1Like): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT value FROM review_runtime_settings WHERE key = ?1")
      .bind(ATTEMPT_LOG_RETENTION_KEY)
      .first<{ value?: unknown }>();
    if (row === null) return ATTEMPT_LOG_RETENTION_DAYS;
    const stored = row.value;
    const parsed = typeof stored === "number" ? stored : typeof stored === "string" ? Number(stored) : Number.NaN;
    return Number.isInteger(parsed) &&
      parsed >= ATTEMPT_LOG_RETENTION_MIN_DAYS &&
      parsed <= ATTEMPT_LOG_RETENTION_MAX_DAYS
      ? parsed
      : ATTEMPT_LOG_RETENTION_DAYS;
  } catch {
    return ATTEMPT_LOG_RETENTION_DAYS;
  }
}

/** The cron lane's only bound on table growth: one batch of expired rows per pass. */
export async function pruneAttemptEvents(db: D1Like, nowMs: number): Promise<number> {
  const retentionDays = await readAttemptLogRetentionDays(db);
  const cutoff = nowMs - retentionDays * DAY_MS;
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
