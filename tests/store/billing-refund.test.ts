import { describe, expect, test } from "bun:test";
import {
  AUTO_REFUND_FAILURE_CODES,
  FAILURE_SUMMARIES,
  isAutoRefundFailureCode,
} from "../../src/contracts/failure-codes";
import {
  autoRefundEntryId,
  autoRefundLotId,
  refundPlatformFaultExecution,
} from "../../src/store/billing-refund";
import { readCreditBalance } from "../../src/store/billing-credits";
import {
  readWorkspaceBillingProjection,
  rebuildWorkspaceBillingProjection,
} from "../../src/store/billing-projection";
import { authorizeReviewExecution } from "../../src/store/review-credits";
import { chargeUsage } from "../../src/store/usage-store";
import type { D1Like } from "../../src/store/types";
import { createMigratedTestD1, seedBot, type TestD1 } from "./helpers";

const WORKSPACE = "default";

function seedProfile(db: TestD1, now: Date, byokRateBps = 500): void {
  const effective = new Date(now.getTime() - 1_000).toISOString();
  db.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES (
         'quota-refund', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
         ?, 10, 20, 60, 20, ?, 'fixture', ?, 'test')`,
    )
    .run(effective, byokRateBps, now.toISOString());
  db.raw
    .prepare(
      `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
         ('quota-refund', 'free', 2000), ('quota-refund', 'pro', 20000)`,
    )
    .run();
}

async function chargedAttempt(
  options: { attemptId?: string; byokRateBps?: number } = {},
): Promise<{ db: TestD1; attemptId: string; executionToken: string; consumedMicros: number; now: Date }> {
  const db = createMigratedTestD1();
  seedBot(db, "bot-refund", 9901);
  const now = new Date();
  seedProfile(db, now, options.byokRateBps);
  const attemptId = options.attemptId ?? "attempt-refund-1";
  const reviewId = `review-${attemptId}`;
  const executionToken = `usage-attempt:${attemptId}`;
  const authorization = await authorizeReviewExecution(db, {
    mode: "saas",
    workspaceId: WORKSPACE,
    reviewId,
    executionToken,
    level: "quick",
    source: "byok",
    multiplier: 1,
    now,
  });
  expect(authorization.kind).toBe("authorized");
  if (authorization.kind !== "authorized") throw new Error("expected an authorized charge");
  const charged = await chargeUsage(db, {
    reviewId,
    executionToken,
    workspaceId: WORKSPACE,
    occurredAt: now.toISOString(),
    month: now.toISOString().slice(0, 7),
    level: "quick",
    multiplier: 1,
    source: "byok",
    botId: "bot-refund",
    creditAuthorization: authorization,
  });
  expect(charged).toEqual({ charged: true });
  const row = db.raw
    .query(
      `SELECT CAST(COALESCE(SUM(-amount_micros), 0) AS TEXT) AS consumed
         FROM billing_credit_entries
        WHERE execution_token = ? AND kind = 'consume'`,
    )
    .get(executionToken) as { consumed: string };
  return { db, attemptId, executionToken, consumedMicros: Number(row.consumed), now };
}

function refundRows(db: TestD1, executionToken: string): {
  lots: Array<Record<string, unknown>>;
  entries: Array<Record<string, unknown>>;
} {
  const lots = db.raw
    .query(`SELECT * FROM billing_credit_lots WHERE id = ?`)
    .all(autoRefundLotId(executionToken)) as Array<Record<string, unknown>>;
  const entries = db.raw
    .query(`SELECT * FROM billing_credit_entries WHERE execution_token = ? AND kind = 'grant' ORDER BY id`)
    .all(executionToken) as Array<Record<string, unknown>>;
  return { lots, entries };
}

function seedPublication(
  db: TestD1,
  attemptId: string,
  phase: string,
  payload: Record<string, string>,
  options: { dispatchState?: string; proofJson?: string | null } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications (
         id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
         payload_json, proof_json, dispatch_state, created_ms, updated_ms
       ) VALUES (?, 'bot-refund', 123, 'acme', 'widgets', 42, ?, 'review', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `pub-${attemptId}-${phase}-${options.dispatchState ?? "default"}`,
      "a".repeat(40),
      phase,
      JSON.stringify(payload),
      options.proofJson ?? null,
      options.dispatchState ?? "unknown",
      Date.now(),
      Date.now(),
    );
}

describe("auto-refund closed set", () => {
  test("the set is exactly the eight platform-fault codes", () => {
    expect([...AUTO_REFUND_FAILURE_CODES].map(String).sort()).toEqual(
      [
        "review.runner.unresponsive",
        "review.output.invalid",
        "review.publish.deadline_spent",
        "review.github.rate_limited",
        "review.paid.reply_lost",
        "review.budget.runner_spent",
        "review.internal.unclassified",
        "review.input.config_changed",
      ].sort(),
    );
    for (const excluded of [
      "review.superseded.preempted",
      "review.output.degraded_published",
      "review.github.cleanup_limited",
    ]) {
      expect(isAutoRefundFailureCode(excluded)).toBe(false);
    }
  });

  for (const code of AUTO_REFUND_FAILURE_CODES) {
    test(`${code} refunds a charged attempt exactly once and stays balanced`, async () => {
      const fixture = await chargedAttempt({ attemptId: `attempt-${code.replaceAll(".", "-")}` });
      const { db, attemptId, executionToken, consumedMicros, now } = fixture;
      expect(consumedMicros).toBeGreaterThan(0);
      const before = await readCreditBalance(db, WORKSPACE, now);

      const refundAt = new Date(now.getTime() + 1_000);
      const first = await refundPlatformFaultExecution(db, {
        attemptId,
        failureCode: code,
        now: refundAt,
      });
      expect(first).toEqual({
        kind: "refunded",
        workspaceId: WORKSPACE,
        amountMicros: consumedMicros,
        lotId: autoRefundLotId(executionToken),
        entryId: autoRefundEntryId(executionToken),
      });

      const rows = refundRows(db, executionToken);
      expect(rows.lots).toHaveLength(1);
      expect(rows.lots[0]).toMatchObject({
        id: autoRefundLotId(executionToken),
        workspace_id: WORKSPACE,
        source: "comp",
        granted_micros: consumedMicros,
        remaining_micros: consumedMicros,
        expires_at: null,
        source_ref: executionToken,
      });
      expect(rows.entries).toHaveLength(1);
      expect(rows.entries[0]).toMatchObject({
        id: autoRefundEntryId(executionToken),
        workspace_id: WORKSPACE,
        lot_id: autoRefundLotId(executionToken),
        kind: "grant",
        amount_micros: consumedMicros,
        execution_token: executionToken,
      });

      const after = await readCreditBalance(db, WORKSPACE, now);
      expect(after.availableMicros).toBe(before.availableMicros + consumedMicros);
      expect(after.reservedMicros).toBe(before.reservedMicros);

      const projection = await readWorkspaceBillingProjection(db, WORKSPACE);
      expect(projection?.balanceMicros).toBe(after.availableMicros);
      const rebuilt = await rebuildWorkspaceBillingProjection(db, WORKSPACE, refundAt);
      expect(rebuilt.balanceMicros).toBe(after.availableMicros);

      // A replay, retry or reconciliation pass appends nothing and keeps the
      // projection instant untouched.
      const updatedAt = projection?.updatedAt;
      const replay = await refundPlatformFaultExecution(db, {
        attemptId,
        failureCode: code,
        now: new Date(now.getTime() + 60_000),
      });
      expect(replay).toEqual({ kind: "noop", reason: "already-refunded" });
      expect(refundRows(db, executionToken).entries).toHaveLength(1);
      expect((await readCreditBalance(db, WORKSPACE, now)).availableMicros).toBe(after.availableMicros);
      expect((await readWorkspaceBillingProjection(db, WORKSPACE))?.updatedAt).toBe(updatedAt);
    });
  }

  for (const code of [
    "review.superseded.preempted",
    "review.output.degraded_published",
    "review.github.cleanup_limited",
    "review.delivery.quota_exhausted",
  ]) {
    test(`${code} never auto-refunds`, async () => {
      const { db, attemptId, executionToken, now } = await chargedAttempt({
        attemptId: `attempt-excluded-${code.replaceAll(".", "-")}`,
      });
      const before = await readCreditBalance(db, WORKSPACE, now);
      const result = await refundPlatformFaultExecution(db, {
        attemptId,
        failureCode: code,
        now,
      });
      expect(result).toEqual({ kind: "noop", reason: "code-not-refundable" });
      expect(refundRows(db, executionToken)).toEqual({ lots: [], entries: [] });
      expect(await readCreditBalance(db, WORKSPACE, now)).toEqual(before);
    });
  }

  test("an attempt with a durable or still-sendable publication is not refunded", async () => {
    const scenarios: Array<{
      phase: string;
      payload: Record<string, string>;
      dispatchState: string;
      proofJson?: string;
    }> = [
      { phase: "confirmed", payload: { admittedAttemptId: "attempt-published" }, dispatchState: "completed" },
      { phase: "applied", payload: { attemptId: "attempt-published" }, dispatchState: "completed" },
      { phase: "prepared", payload: { admittedAttemptId: "attempt-published" }, dispatchState: "unknown" },
      { phase: "sending", payload: { admittedAttemptId: "attempt-published" }, dispatchState: "possibly-sent" },
      { phase: "unknown", payload: { admittedAttemptId: "attempt-published" }, dispatchState: "timeout" },
      {
        phase: "failed",
        payload: { admittedAttemptId: "attempt-published" },
        dispatchState: "unknown",
        proofJson: '{"publicationId":"pub-proof"}',
      },
    ];
    for (const scenario of scenarios) {
      const { db, attemptId, executionToken, now } = await chargedAttempt({
        attemptId: "attempt-published",
      });
      seedPublication(db, attemptId, scenario.phase, scenario.payload, {
        dispatchState: scenario.dispatchState,
        proofJson: scenario.proofJson ?? null,
      });
      const before = await readCreditBalance(db, WORKSPACE, now);
      const result = await refundPlatformFaultExecution(db, {
        attemptId,
        failureCode: "review.output.invalid",
        now,
      });
      expect(result).toEqual({ kind: "noop", reason: "publication-exists" });
      expect(refundRows(db, executionToken)).toEqual({ lots: [], entries: [] });
      expect(await readCreditBalance(db, WORKSPACE, now)).toEqual(before);
    }
  });

  test("a failed, superseded or proven zero-dispatch publication row does not block a refund", async () => {
    const scenarios = [
      { phase: "failed", dispatchState: "zero-dispatch" },
      { phase: "failed", dispatchState: "unknown" },
      { phase: "superseded", dispatchState: "unknown" },
      { phase: "prepared", dispatchState: "zero-dispatch" },
      { phase: "sending", dispatchState: "zero-dispatch" },
    ];
    for (const scenario of scenarios) {
      const { db, attemptId, executionToken, consumedMicros, now } = await chargedAttempt({
        attemptId: "attempt-non-durable",
      });
      seedPublication(
        db,
        attemptId,
        scenario.phase,
        { admittedAttemptId: attemptId },
        { dispatchState: scenario.dispatchState },
      );
      const result = await refundPlatformFaultExecution(db, {
        attemptId,
        failureCode: "review.output.invalid",
        now,
      });
      expect(result).toMatchObject({ kind: "refunded", amountMicros: consumedMicros });
      expect(refundRows(db, executionToken).entries).toHaveLength(1);
    }
  });

  test("a publication committed after the pre-read blocks the refund inside the write batch", async () => {
    const { db, attemptId, executionToken, now } = await chargedAttempt({
      attemptId: "attempt-race-publication",
    });
    const before = await readCreditBalance(db, WORKSPACE, now);
    const racing: D1Like = {
      prepare: (query) => db.prepare(query),
      batch: async (statements) => {
        // The publication commits between the standalone pre-read and the
        // refund write batch; the in-batch guard must block the lot and entry.
        seedPublication(
          db,
          attemptId,
          "confirmed",
          { admittedAttemptId: attemptId },
          { dispatchState: "completed", proofJson: '{"publicationId":"pub-raced"}' },
        );
        return db.batch(statements);
      },
    };
    const result = await refundPlatformFaultExecution(racing, {
      attemptId,
      failureCode: "review.output.invalid",
      now,
    });
    expect(result).toEqual({ kind: "noop", reason: "publication-exists" });
    expect(refundRows(db, executionToken)).toEqual({ lots: [], entries: [] });
    expect(await readCreditBalance(db, WORKSPACE, now)).toEqual(before);
  });

  test("concurrent duplicate refund calls append exactly one refund", async () => {
    const { db, attemptId, executionToken, consumedMicros, now } = await chargedAttempt({
      attemptId: "attempt-concurrent",
    });
    const before = await readCreditBalance(db, WORKSPACE, now);
    const results = await Promise.all([
      refundPlatformFaultExecution(db, { attemptId, failureCode: "review.runner.unresponsive", now }),
      refundPlatformFaultExecution(db, { attemptId, failureCode: "review.runner.unresponsive", now }),
    ]);
    expect(results.map((result) => result.kind).sort()).toEqual(["noop", "refunded"]);
    expect(refundRows(db, executionToken).lots).toHaveLength(1);
    expect(refundRows(db, executionToken).entries).toHaveLength(1);
    expect((await readCreditBalance(db, WORKSPACE, now)).availableMicros).toBe(
      before.availableMicros + consumedMicros,
    );
    expect(refundRows(db, executionToken).lots[0]).toMatchObject({
      granted_micros: consumedMicros,
      remaining_micros: consumedMicros,
    });
  });

  test("an uncharged attempt and a zero-rate charge write no refund lot", async () => {
    const db = createMigratedTestD1();
    const uncharged = await refundPlatformFaultExecution(db, {
      attemptId: "attempt-uncharged",
      failureCode: "review.runner.unresponsive",
    });
    expect(uncharged).toEqual({ kind: "noop", reason: "not-charged" });

    const zero = await chargedAttempt({ attemptId: "attempt-zero", byokRateBps: 0 });
    expect(zero.consumedMicros).toBe(0);
    const result = await refundPlatformFaultExecution(zero.db, {
      attemptId: zero.attemptId,
      failureCode: "review.output.invalid",
      now: zero.now,
    });
    expect(result).toEqual({ kind: "noop", reason: "nothing-to-refund" });
    expect(refundRows(zero.db, zero.executionToken)).toEqual({ lots: [], entries: [] });
  });

  test("an original lot that expired after the charge still refunds into a non-expiring lot", async () => {
    const { db, attemptId, executionToken, consumedMicros, now } = await chargedAttempt({
      attemptId: "attempt-expired",
    });
    const original = db.raw
      .query(`SELECT id FROM billing_credit_lots WHERE source = 'free' ORDER BY sequence DESC LIMIT 1`)
      .get() as { id: string };
    db.raw
      .prepare(`UPDATE billing_credit_lots SET expires_at = ? WHERE id = ?`)
      .run("2000-01-01T00:00:00.000Z", original.id);

    const refundAt = new Date(now.getTime() + 1_000);
    const result = await refundPlatformFaultExecution(db, {
      attemptId,
      failureCode: "review.publish.deadline_spent",
      now: refundAt,
    });
    expect(result).toMatchObject({ kind: "refunded", amountMicros: consumedMicros });
    expect(refundRows(db, executionToken).lots[0]).toMatchObject({ expires_at: null });

    // The expired original lot disappears from the spendable balance, while the
    // refund remains spendable and the projection mirrors the rebuild.
    const balance = await readCreditBalance(db, WORKSPACE, refundAt);
    expect(balance.availableMicros).toBe(consumedMicros);
    const projection = await readWorkspaceBillingProjection(db, WORKSPACE);
    expect(projection).toMatchObject({ balanceMicros: consumedMicros, includedRemainingMicros: 0 });
    const rebuilt = await rebuildWorkspaceBillingProjection(db, WORKSPACE, refundAt);
    expect(rebuilt.balanceMicros).toBe(consumedMicros);
    expect(rebuilt.includedRemainingMicros).toBe(0);
  });

  test("a charge consumed across multiple lots is refunded once in one lot", async () => {
    const db = createMigratedTestD1();
    const attemptId = "attempt-multi-lot";
    const executionToken = `usage-attempt:${attemptId}`;
    const now = new Date();
    const at = now.toISOString();
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id)
         VALUES ('review-multi', 1, ?, ?, ?, 10, 'shared', NULL)`,
      )
      .run(executionToken, WORKSPACE, at);
    for (const [id, micros, sequence] of [
      ["lot-first", 30_000, 1],
      ["lot-second", 1_000_000, 2],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO billing_credit_lots (
             id, workspace_id, source, granted_micros, remaining_micros, expires_at,
             sequence, catalog_version_id, source_ref, created_at
           ) VALUES (?, ?, 'comp', ?, ?, NULL, ?, NULL, NULL, ?)`,
        )
        .run(id, WORKSPACE, micros, micros, sequence, at);
    }
    for (const [lotId, amount] of [
      ["lot-first", -30_000],
      ["lot-second", -20_000],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO billing_credit_entries (
             id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
             execution_token, created_at
           ) VALUES (?, ?, ?, 'consume', ?, 'review-multi', 1, ?, ?)`,
        )
        .run(`consume:${executionToken}:${lotId}`, WORKSPACE, lotId, amount, executionToken, at);
    }

    const before = await readCreditBalance(db, WORKSPACE, now);
    const result = await refundPlatformFaultExecution(db, {
      attemptId,
      failureCode: "review.github.rate_limited",
      now,
    });
    expect(result).toMatchObject({ kind: "refunded", amountMicros: 50_000 });
    const rows = refundRows(db, executionToken);
    expect(rows.lots).toHaveLength(1);
    expect(rows.lots[0]).toMatchObject({ granted_micros: 50_000, remaining_micros: 50_000 });
    expect(rows.entries).toHaveLength(1);
    expect(rows.entries[0]).toMatchObject({ amount_micros: 50_000 });
    expect((await readCreditBalance(db, WORKSPACE, now)).availableMicros).toBe(
      before.availableMicros + 50_000,
    );
  });

  test("the eight failure summaries state the automatic, non-expiring refund", () => {
    for (const code of AUTO_REFUND_FAILURE_CODES) {
      const summary = FAILURE_SUMMARIES[code];
      expect(summary).toContain("automatically returned");
      expect(summary).toContain("do not expire");
      expect(summary).toMatch(/charged|published/);
    }
    for (const excluded of [
      "review.superseded.preempted",
      "review.output.degraded_published",
      "review.github.cleanup_limited",
    ] as const) {
      expect(FAILURE_SUMMARIES[excluded]).not.toContain("automatically returned");
    }
  });
});
