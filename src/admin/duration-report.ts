/** Review-duration distribution: see
 * `docs/specs/architecture/operator-admin-surface.md` § 3.3. */
import type { D1Like } from "../store/types";

export const DURATION_REPORT_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;

/** One attempt's four durable boundaries, any of which may be missing. */
export type DurationInterval = {
  enqueuedMs: number | null;
  admittedMs: number;
  executionEndMs: number | null;
  settledMs: number | null;
};

export type DurationBuckets = {
  queueWaitMs: number;
  executionMs: number;
  publicationMs: number;
  totalMs: number;
};

export type DurationPercentiles = { p50Ms: number; p90Ms: number; maxMs: number };

/**
 * Why an admitted attempt is not in the cohort. The reasons are fixed by the
 * plan's §7.9a ruling, and each names a fact this module reads:
 *
 * - `check-open-at-settle` — the attempt froze a Check pair whose row is
 *   missing, still open, or concluded AFTER the instant it claims to have
 *   settled: its end boundary is not proven.
 * - `no-settlement-record` — the attempt settled before migration 0085 added
 *   `settled_effects`, or its record is unreadable, so nothing states what that
 *   settlement discharged. Excluded BY RULE: the delivery-time idempotency key
 *   says what the transporter did, is unobservable after its TTL, and is never
 *   used as a completion witness.
 * - `no-boundary` — no usable start or end instant: no launch row, a pre-0087
 *   row without its queue stamp, no durable result (the settlement's start is
 *   not an outcome), or boundaries that do not run forwards.
 * - `unsettled` — the record itself is not closed: no settlement instant, or a
 *   launch row whose state says no outcome was ever confirmed.
 * - `pre-prepare` — a definite create rejection: the attempt never reached
 *   prepare, so it never had an attempt boundary to measure.
 */
export type DurationExclusionReason =
  | "check-open-at-settle"
  | "no-settlement-record"
  | "no-boundary"
  | "unsettled"
  | "pre-prepare";

/** Every reason, so a caller renders all five counts and never one total. */
export type DurationReportExclusions = Record<DurationExclusionReason, number>;

export type DurationReportCutoff = {
  capMs: number;
  over: number;
  share: number | null;
  crossed: { queueWait: number; execution: number; publication: number };
};

export type DurationReport = {
  window: { days: number; startMs: number; endMs: number };
  sampleSize: number;
  total: DurationPercentiles | null;
  phases: {
    queueWait: DurationPercentiles | null;
    execution: DurationPercentiles | null;
    publication: DurationPercentiles | null;
  };
  excluded: DurationReportExclusions;
  cutoff: DurationReportCutoff | null;
};

/**
 * The three disjoint phases and their sum. `null` when a boundary is missing or
 * the boundaries do not run forwards: the report counts that attempt as
 * excluded instead of inventing a zero for the unmeasured phase.
 */
export function phaseBuckets(interval: DurationInterval): DurationBuckets | null {
  const { enqueuedMs, admittedMs, executionEndMs, settledMs } = interval;
  if (enqueuedMs === null || executionEndMs === null || settledMs === null) return null;
  const queueWaitMs = admittedMs - enqueuedMs;
  const executionMs = executionEndMs - admittedMs;
  const publicationMs = settledMs - executionEndMs;
  if (queueWaitMs < 0 || executionMs < 0 || publicationMs < 0) return null;
  return { queueWaitMs, executionMs, publicationMs, totalMs: settledMs - enqueuedMs };
}

function percentiles(values: readonly number[]): DurationPercentiles | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (percent: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1))]!;
  return { p50Ms: at(50), p90Ms: at(90), maxMs: sorted[sorted.length - 1]! };
}

function cutoffOf(buckets: readonly DurationBuckets[], capMs: number): DurationReportCutoff {
  const crossed = { queueWait: 0, execution: 0, publication: 0 };
  let over = 0;
  for (const bucket of buckets) {
    if (bucket.totalMs <= capMs) continue;
    over += 1;
    if (bucket.queueWaitMs > capMs) crossed.queueWait += 1;
    else if (bucket.queueWaitMs + bucket.executionMs > capMs) crossed.execution += 1;
    else crossed.publication += 1;
  }
  return { capMs, over, share: buckets.length === 0 ? null : over / buckets.length, crossed };
}

type DurationRow = {
  handoff_state: string;
  enqueued_ms: number | null;
  created_ms: number;
  settling_ms: number | null;
  settled_ms: number | null;
  has_settlement_record: number;
  persisted_at_ms: number | null;
  launch_state: string | null;
  check_key: string | null;
  check_terminal_ms: number | null;
  check_recovery_state: string | null;
};

function executionEndOf(row: DurationRow): number | null {
  if (row.persisted_at_ms === null) return null;
  if (row.settling_ms === null) return row.persisted_at_ms;
  return Math.min(row.persisted_at_ms, row.settling_ms);
}

function checkClosedAt(row: DurationRow, settledMs: number): boolean {
  if (row.check_key === null) return true;
  // The settlement's Check proof, read from the same facts: a locally abandoned
  // row carries `terminal_ms` but was never concluded remotely.
  return (
    row.check_terminal_ms !== null &&
    row.check_recovery_state !== null &&
    (row.check_recovery_state === "done" || row.check_recovery_state === "remote-unconfirmed") &&
    row.check_terminal_ms <= settledMs
  );
}

/**
 * Read the report. `capMs` is the operator's candidate (analysis only — this
 * module never writes configuration and owns no key). The joins cannot multiply
 * a handoff row: `review_launches.attempt_id` is a primary key and `review_checks`
 * is UNIQUE on `(attempt_key, generation)`, and the pair joined is the one the
 * attempt FROZE, never the owed-settlement columns beside it.
 */
export async function readReviewDurationReport(
  db: D1Like,
  input: { nowMs: number; capMs: number | null },
): Promise<DurationReport> {
  const startMs = input.nowMs - DURATION_REPORT_WINDOW_DAYS * DAY_MS;
  // The settlement record is judged by a subquery over its own JSON tree: only a
  // TOP-LEVEL array is that record, so an empty `[]` still counts while an
  // object, a scalar or malformed text answers 0 instead of failing the read.
  const rows = await db
    .prepare(
      `SELECT h.state AS handoff_state, h.enqueued_ms, h.created_ms, h.settling_ms, h.settled_ms,
              CASE WHEN json_valid(h.settled_effects)
                   THEN EXISTS (
                     SELECT 1 FROM json_tree(h.settled_effects) AS settlement
                      WHERE settlement.parent IS NULL AND settlement.type = 'array'
                   )
                   ELSE 0 END AS has_settlement_record,
              l.state AS launch_state, l.persisted_at_ms, l.attempt_key AS check_key,
              c.terminal_ms AS check_terminal_ms, c.recovery_state AS check_recovery_state
         FROM review_attempt_handoffs h
         LEFT JOIN review_launches l ON l.attempt_id = h.attempt_id
         LEFT JOIN review_checks c
           ON c.attempt_key = l.attempt_key AND c.generation = l.attempt_generation
        WHERE h.created_ms >= ?1 AND h.created_ms < ?2`,
    )
    .bind(startMs, input.nowMs)
    .all<DurationRow>();

  const excluded: DurationReportExclusions = {
    "check-open-at-settle": 0,
    "no-settlement-record": 0,
    "no-boundary": 0,
    unsettled: 0,
    "pre-prepare": 0,
  };
  const buckets: DurationBuckets[] = [];
  for (const row of rows.results) {
    if (row.launch_state === null) {
      if (row.handoff_state === "failed") excluded["pre-prepare"] += 1;
      else if (row.settled_ms === null) excluded.unsettled += 1;
      else excluded["no-boundary"] += 1;
      continue;
    }
    if (row.settled_ms === null) {
      excluded.unsettled += 1;
      continue;
    }
    if (!checkClosedAt(row, row.settled_ms)) {
      excluded["check-open-at-settle"] += 1;
      continue;
    }
    const executionEndMs = executionEndOf(row);
    if (executionEndMs === null) {
      if (row.launch_state === "launched") excluded.unsettled += 1;
      else excluded["no-boundary"] += 1;
      continue;
    }
    const bucket =
      row.enqueued_ms === null
        ? null
        : phaseBuckets({
            enqueuedMs: row.enqueued_ms,
            admittedMs: row.created_ms,
            executionEndMs,
            settledMs: row.settled_ms,
          });
    if (bucket === null) {
      excluded["no-boundary"] += 1;
      continue;
    }
    if (row.has_settlement_record !== 1) {
      excluded["no-settlement-record"] += 1;
      continue;
    }
    buckets.push(bucket);
  }

  return {
    window: { days: DURATION_REPORT_WINDOW_DAYS, startMs, endMs: input.nowMs },
    sampleSize: buckets.length,
    total: percentiles(buckets.map((bucket) => bucket.totalMs)),
    phases: {
      queueWait: percentiles(buckets.map((bucket) => bucket.queueWaitMs)),
      execution: percentiles(buckets.map((bucket) => bucket.executionMs)),
      publication: percentiles(buckets.map((bucket) => bucket.publicationMs)),
    },
    excluded,
    cutoff: input.capMs === null ? null : cutoffOf(buckets, input.capMs),
  };
}
