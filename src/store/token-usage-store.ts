import type { D1Like, D1StatementLike } from "./types";

/**
 * note: One (provider, model) bucket of a completed review attempt — the
 * payload columns of `review_token_usage` (migration 0111). Structurally
 * identical to the wire's `TokenUsageBucket`, declared here because store
 * leaves keep their "type imports from ./types only" boundary.
 */
export type TokenUsageRow = {
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  requests: number;
  costUsd: number;
};

/**
 * The attempt-keyed write set. `targetId`/`workspaceId` come from the
 * attempt's own ref/payload at the call site — never a re-query that could
 * disagree with the row the attempt was claimed under. `occurredAt` is an
 * ISO-8601 string supplied by the caller (the completion instant, so the
 * window index orders rows by when the spend was recorded).
 */
export type ReviewTokenUsageWrite = {
  attemptId: string;
  targetId: string;
  workspaceId: string;
  occurredAt: string;
  buckets: readonly TokenUsageRow[];
};

/** See `docs/specs/feature/review-lifecycle.md` § 7.8, the token-usage document. */
const DELETE_ATTEMPT_TOKEN_USAGE_SQL = `
DELETE FROM review_token_usage WHERE attempt_id = ?
`;

/** See `docs/specs/feature/review-lifecycle.md` § 7.8, the token-usage document. */
const UPSERT_TOKEN_USAGE_SQL = `
INSERT INTO review_token_usage (
  attempt_id, provider, model, target_id, workspace_id,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  total_tokens, requests, cost_usd, occurred_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (attempt_id, provider, model) DO UPDATE SET
  target_id = excluded.target_id,
  workspace_id = excluded.workspace_id,
  input_tokens = excluded.input_tokens,
  output_tokens = excluded.output_tokens,
  cache_read_tokens = excluded.cache_read_tokens,
  cache_write_tokens = excluded.cache_write_tokens,
  total_tokens = excluded.total_tokens,
  requests = excluded.requests,
  cost_usd = excluded.cost_usd,
  occurred_at = excluded.occurred_at
`;

/** An extra predicate re-proving the row these usage writes ride on. */
export type TokenUsageGuard = { sql: string; binds: readonly unknown[] };

/**
 * The statements persisting one attempt's buckets, for the caller to put in the
 * SAME D1 batch as the launch completion — so a fault rolls back both sides and a
 * successful execution is never recorded as finished without its usage rows.
 */
export function tokenUsageStatements(
  db: D1Like,
  write: ReviewTokenUsageWrite,
  guard?: TokenUsageGuard,
): D1StatementLike[] {
  const deleteGuard = guard === undefined ? "" : ` AND ${guard.sql}`;
  // SQLite needs a WHERE clause before ON CONFLICT to read it as an upsert
  // rather than a join, so the guarded INSERT selects its one row.
  const upsertSql =
    guard === undefined
      ? UPSERT_TOKEN_USAGE_SQL
      : UPSERT_TOKEN_USAGE_SQL.replace(
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          `) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
        );
  return [
    db.prepare(`${DELETE_ATTEMPT_TOKEN_USAGE_SQL}${deleteGuard}`).bind(write.attemptId, ...(guard?.binds ?? [])),
    ...write.buckets.map((bucket) =>
      db
        .prepare(upsertSql)
        .bind(
          write.attemptId,
          bucket.provider,
          bucket.model,
          write.targetId,
          write.workspaceId,
          bucket.input,
          bucket.output,
          bucket.cacheRead,
          bucket.cacheWrite,
          bucket.total,
          bucket.requests,
          bucket.costUsd,
          write.occurredAt,
          ...(guard?.binds ?? []),
        ),
    ),
  ];
}

/** The caller-built pieces of one attempt's terminal settlement batch. */
export type TerminalSettlementInput = {
  /** The caller-built review_failures INSERT (ON CONFLICT(id) DO NOTHING). */
  failureRow: D1StatementLike;
  /** The caller-built launched→failed UPDATE. */
  launchFailed: D1StatementLike;
  /** `null` when no attributable usage was readable — then no usage statement is emitted. */
  usage: ReviewTokenUsageWrite | null;
};

/** ONE transaction, in this order: the failure row, the launch transition, then the usage delete+upserts. */
export function terminalSettlementStatements(db: D1Like, input: TerminalSettlementInput): D1StatementLike[] {
  return [
    input.failureRow,
    input.launchFailed,
    ...(input.usage === null ? [] : tokenUsageStatements(db, input.usage)),
  ];
}

