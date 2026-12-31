import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { FAILURE_SUMMARIES, REVIEW_HALT_CODES } from "../../src/contracts/failure-codes";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { settlePreemptedAttempt } from "../../src/pipeline/preempted-settlement";
import { refundPlatformFaultExecution } from "../../src/store/billing-refund";
import { readCreditBalance } from "../../src/store/billing-credits";

const ATTEMPT = "attempt-preempted-1";
const TARGET = "target-preempted";
const WORKSPACE = "workspace-preempted";
const NONCE = "preempt-launch-nonce";
const NOW_MS = 1_750_000_000_000;

const BUCKETS = [
  { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
  { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
];

const PAYLOAD: ReviewJobPayload = {
  installation_id: 123,
  owner: "acme",
  repo: "widgets",
  pr_number: 42,
  head_sha: "a".repeat(40),
  action: "opened",
  triggered_by: "pull_request",
  botRef: { appId: "bot-preempt", botId: "bot-preempt" },
  targetId: TARGET,
};

function tokenDoc(nonce: string): string {
  return JSON.stringify({ version: 1, nonce, buckets: BUCKETS });
}

function freshDb(): TestD1 {
  const db = createMigratedTestD1();
  seedBot(db, "bot-preempt", 9201);
  seedTarget(db, "bot-preempt", { id: TARGET });
  return db;
}

function seedLaunch(db: TestD1, state: "launched" | "provisioned"): void {
  db.raw
    .prepare("INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms) VALUES (?, ?, 100, ?)")
    .run(ATTEMPT, state, state === "launched" ? 200 : null);
}

function rowCount(db: TestD1, table: "review_failures" | "review_token_usage"): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | null;
  return row?.n ?? 0;
}

function countOf(db: TestD1, sql: string, ...binds: string[]): number {
  const row = db.raw.prepare(sql).get(...binds) as { n: number } | null;
  return row?.n ?? 0;
}

function seedChargedExecution(db: TestD1, executionToken: string, amountMicros: number): void {
  const at = new Date().toISOString();
  const reviewId = `review-${executionToken}`;
  const lotId = `lot-charged-${executionToken}`;
  db.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
       VALUES (?, 1, ?, 'default', ?, 10, 'shared', NULL)`,
    )
    .run(reviewId, executionToken, at);
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, 'default', 'comp', 1000000, 1000000, NULL, 1, NULL, NULL, ?)`,
    )
    .run(lotId, at);
  db.raw
    .prepare(
      `INSERT INTO billing_credit_entries (
         id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
         execution_token, created_at
       ) VALUES (?, 'default', ?, 'consume', ?, ?, 1, ?, ?)`,
    )
    .run(`consume:${executionToken}:${lotId}`, lotId, -amountMicros, reviewId, executionToken, at);
}

describe("settlePreemptedAttempt", () => {
  test("a preempted attempt with a valid document settles the halt code, the failed transition and the usage rows", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: tokenDoc(NONCE),
        launchNonce: NONCE,
        mode: "exec-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "settled", usageRows: 2 });
    expect(db.raw.query("SELECT * FROM review_failures WHERE id = ?").get(ATTEMPT)).toMatchObject({
      id: ATTEMPT,
      target_id: TARGET,
      installation_id: PAYLOAD.installation_id,
      owner: PAYLOAD.owner,
      repo: PAYLOAD.repo,
      pr_number: PAYLOAD.pr_number,
      head_sha: PAYLOAD.head_sha,
      stage: "pipeline",
      error: "preempted: exec-kill",
      error_code: "review.superseded.preempted",
      track_id: ATTEMPT,
      message: FAILURE_SUMMARIES["review.superseded.preempted"],
    });
    expect(
      db.raw
        .query("SELECT state, failed_at_ms, result_outcome FROM review_launches WHERE attempt_id = ?")
        .get(ATTEMPT),
    ).toEqual({ state: "failed", failed_at_ms: NOW_MS, result_outcome: "failed" });
    const rows = db.raw
      .query(
        "SELECT provider, model, target_id, workspace_id, total_tokens, occurred_at FROM review_token_usage WHERE attempt_id = ? ORDER BY provider, model",
      )
      .all(ATTEMPT) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      provider: "ark",
      model: "deepseek-v4-flash",
      target_id: TARGET,
      workspace_id: WORKSPACE,
      total_tokens: 155,
      occurred_at: new Date(NOW_MS).toISOString(),
    });
    expect(rows[1]).toMatchObject({ provider: "openai", model: "gpt-5.2", total_tokens: 10 });
  });

  test("the settled failure row carries the payload head and is readable through listPullRequestFailures", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");
    db.raw
      .prepare(
        `INSERT INTO pull_requests
           (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at)
         VALUES ('pr-42', 'bot-preempt', ?, ?, ?, ?, 'PR', 'open', ?, datetime('now'), datetime('now'))`,
      )
      .run(TARGET, PAYLOAD.owner, PAYLOAD.repo, PAYLOAD.pr_number, PAYLOAD.head_sha);

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: tokenDoc(NONCE),
        launchNonce: NONCE,
        mode: "exec-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "settled", usageRows: 2 });
    const store = createReviewBotsStore(db);
    const scope = { kind: "workspace" as const, workspaceId: "default" };
    const page = await store.listPullRequestFailures(scope, PAYLOAD.owner, PAYLOAD.repo, PAYLOAD.pr_number, {
      offset: 0,
      limit: 10,
    });
    expect(page?.total).toBe(1);
    expect(page?.items[0]).toMatchObject({
      stage: "pipeline",
      error: "preempted: exec-kill",
      error_code: "review.superseded.preempted",
    });
    const history = await store.listPullRequestFailures(scope, PAYLOAD.owner, PAYLOAD.repo, PAYLOAD.pr_number, {
      offset: 0,
      limit: 10,
      history: true,
    });
    expect(history?.total).toBe(1);
  });

  test("with no document it writes the failure row and the transition and no usage row", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "pgid-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "settled", usageRows: 0 });
    expect(rowCount(db, "review_failures")).toBe(1);
    expect(
      db.raw.query("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "failed", result_outcome: "failed" });
    expect(rowCount(db, "review_token_usage")).toBe(0);
  });

  test("a launchNonce mismatch is refused as unusable-document with zero writes", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: tokenDoc("a-foreign-run"),
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "refused", reason: "unusable-document" });
    expect(rowCount(db, "review_failures")).toBe(0);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    expect(
      db.raw.query("SELECT state, failed_at_ms FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "launched", failed_at_ms: null });
  });

  test("an unparseable document is refused as unusable-document with zero writes", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: "{not json",
        launchNonce: NONCE,
        mode: "exec-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "refused", reason: "unusable-document" });
    expect(rowCount(db, "review_failures")).toBe(0);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    expect(
      db.raw.query("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "launched" });
  });

  test("a row not in launched is refused as not-launched with zero writes", async () => {
    for (const state of ["provisioned", "absent"] as const) {
      const db = freshDb();
      if (state !== "absent") seedLaunch(db, state);

      const result = await settlePreemptedAttempt(
        db,
        {
          attemptId: ATTEMPT,
          payload: PAYLOAD,
          workspaceId: WORKSPACE,
          tokenUsage: tokenDoc(NONCE),
          launchNonce: NONCE,
          mode: "exec-kill",
          code: "review.superseded.preempted",
        },
        NOW_MS,
      );

      expect(result).toEqual({ kind: "refused", reason: "not-launched" });
      expect(rowCount(db, "review_failures")).toBe(0);
      expect(rowCount(db, "review_token_usage")).toBe(0);
      if (state !== "absent") {
        expect(
          db.raw.query("SELECT state, failed_at_ms FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
        ).toEqual({ state: "provisioned", failed_at_ms: null });
      }
    }
  });

  test("a null launch nonce settles the failure row and no usage row", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: tokenDoc("unbound-run"),
        launchNonce: null,
        mode: "exec-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    // A document that cannot be bound to THIS launch writes nothing.
    expect(result).toEqual({ kind: "settled", usageRows: 0 });
    expect(rowCount(db, "review_failures")).toBe(1);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    expect(
      db.raw.query("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "failed", result_outcome: "failed" });
  });

  test("code review.runner.unresponsive writes that error_code and the unresponsive line, and is not a halt code", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.runner.unresponsive",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "settled", usageRows: 0 });
    expect(db.raw.query("SELECT error_code, error, message FROM review_failures WHERE id = ?").get(ATTEMPT)).toEqual({
      error_code: "review.runner.unresponsive",
      error: "unresponsive: forced-kill",
      message: FAILURE_SUMMARIES["review.runner.unresponsive"],
    });
    // A watchdog stop is an infrastructure failure: the sweep keeps counting it.
    expect(REVIEW_HALT_CODES).not.toContain("review.runner.unresponsive");
  });

  test("code review.superseded.preempted writes that error_code and the preempted line", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");

    await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(db.raw.query("SELECT error_code, error, message FROM review_failures WHERE id = ?").get(ATTEMPT)).toEqual({
      error_code: "review.superseded.preempted",
      error: "preempted: forced-kill",
      message: FAILURE_SUMMARIES["review.superseded.preempted"],
    });
    expect(REVIEW_HALT_CODES).toContain("review.superseded.preempted");
  });

  test("a charged watchdog stop refunds its consumed Credits exactly once", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");
    const executionToken = `usage-attempt:${ATTEMPT}`;
    seedChargedExecution(db, executionToken, 25_000);

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.runner.unresponsive",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "settled", usageRows: 0 });
    const lotId = `refund:${executionToken}`;
    expect(
      db.raw
        .query(
          `SELECT workspace_id, source, granted_micros, remaining_micros, expires_at
             FROM billing_credit_lots WHERE id = ?`,
        )
        .get(lotId),
    ).toEqual({
      workspace_id: "default",
      source: "comp",
      granted_micros: 25_000,
      remaining_micros: 25_000,
      expires_at: null,
    });
    expect(
      db.raw
        .query(`SELECT workspace_id, lot_id, kind, amount_micros FROM billing_credit_entries WHERE id = ?`)
        .get(lotId),
    ).toEqual({
      workspace_id: "default",
      lot_id: lotId,
      kind: "grant",
      amount_micros: 25_000,
    });
    expect((await readCreditBalance(db, "default", new Date())).availableMicros).toBe(1_000_000);

    // A recovery pass or duplicate settlement call is at-most-once.
    expect(
      await refundPlatformFaultExecution(db, {
        attemptId: ATTEMPT,
        failureCode: "review.runner.unresponsive",
      }),
    ).toEqual({ kind: "noop", reason: "already-refunded" });
    expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_entries WHERE id = ?`, lotId)).toBe(1);
    expect(countOf(db, `SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`, lotId)).toBe(1);
  });

  test("a replay uses the stored failure code, not the incoming one", async () => {
    function seedExistingFailure(db: TestD1, code: string): void {
      db.raw
        .prepare(
          `INSERT INTO review_failures (
             id, target_id, installation_id, owner, repo, pr_number, head_sha,
             stage, error, error_code, track_id, message
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pipeline', 'existing', ?, ?, 'existing')`,
        )
        .run(
          ATTEMPT,
          TARGET,
          PAYLOAD.installation_id,
          PAYLOAD.owner,
          PAYLOAD.repo,
          PAYLOAD.pr_number,
          PAYLOAD.head_sha,
          code,
          ATTEMPT,
        );
    }

    const supersededDb = freshDb();
    seedLaunch(supersededDb, "launched");
    seedChargedExecution(supersededDb, `usage-attempt:${ATTEMPT}`, 25_000);
    seedExistingFailure(supersededDb, "review.superseded.preempted");
    const supersededResult = await settlePreemptedAttempt(
      supersededDb,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.runner.unresponsive",
      },
      NOW_MS,
    );
    expect(supersededResult).toEqual({ kind: "settled", usageRows: 0 });
    expect(countOf(supersededDb, `SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`, `refund:usage-attempt:${ATTEMPT}`)).toBe(0);
    expect((await readCreditBalance(supersededDb, "default", new Date())).availableMicros).toBe(975_000);

    const closedDb = freshDb();
    seedLaunch(closedDb, "launched");
    seedChargedExecution(closedDb, `usage-attempt:${ATTEMPT}`, 25_000);
    seedExistingFailure(closedDb, "review.output.invalid");
    const closedResult = await settlePreemptedAttempt(
      closedDb,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );
    expect(closedResult).toEqual({ kind: "settled", usageRows: 0 });
    expect(
      closedDb.raw
        .query(`SELECT kind, amount_micros FROM billing_credit_entries WHERE id = ?`)
        .get(`refund:usage-attempt:${ATTEMPT}`),
    ).toEqual({ kind: "grant", amount_micros: 25_000 });
    expect(countOf(closedDb, `SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`, `refund:usage-attempt:${ATTEMPT}`)).toBe(1);
  });

  test("a charged supersession is not auto-refunded", async () => {
    const db = freshDb();
    seedLaunch(db, "launched");
    const executionToken = `usage-attempt:${ATTEMPT}`;
    seedChargedExecution(db, executionToken, 25_000);

    const result = await settlePreemptedAttempt(
      db,
      {
        attemptId: ATTEMPT,
        payload: PAYLOAD,
        workspaceId: WORKSPACE,
        tokenUsage: null,
        launchNonce: NONCE,
        mode: "forced-kill",
        code: "review.superseded.preempted",
      },
      NOW_MS,
    );

    expect(result).toEqual({ kind: "settled", usageRows: 0 });
    expect(
      db.raw.query(`SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?`).get(`refund:${executionToken}`),
    ).toEqual({ n: 0 });
    expect((await readCreditBalance(db, "default", new Date())).availableMicros).toBe(975_000);
  });
});
