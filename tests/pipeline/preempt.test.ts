import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import { makeWorkflowDeps } from "../helpers/workflow-attempt";
import type { TestD1 } from "../store/helpers";
import type { TestLogLine } from "../helpers/consumer-fixtures";
import type { PreemptOutcome, ReviewSandbox } from "../../src/pipeline/sandbox";
import type { ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import { attemptMarker, claimReviewAttempt, claimReviewLaunch } from "../../src/pipeline/review-attempt";
import { preemptAttempt } from "../../src/pipeline/preempt";

const ATTEMPT = "attempt-preempt-integration";
const NONCE = "preempt-integration-nonce";
const GRACE_KEY = "review.preemption.grace_ms";

const BUCKETS = [
  { provider: "ark", model: "deepseek-v4-flash", input: 100, output: 40, cacheRead: 10, cacheWrite: 5, total: 155, requests: 3, costUsd: 0.0123 },
  { provider: "openai", model: "gpt-5.2", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, requests: 1, costUsd: 0.0004 },
];

function tokenDoc(nonce: string): string {
  return JSON.stringify({ version: 1, nonce, buckets: BUCKETS });
}

type Call = { marker: string; attemptId: string; graceMs: number };

async function setup(
  outcome: PreemptOutcome | undefined,
  opts: { grace?: string } = {},
): Promise<{
  db: TestD1;
  deps: Pick<ProcessDeps, "env" | "getSandbox" | "log">;
  calls: Call[];
  logLines: TestLogLine[];
}> {
  const h = createConsumerHarness();
  const { deps, db } = await makeWorkflowDeps(h);
  const now = Date.now();
  await claimReviewAttempt(db as never, ATTEMPT, now, null);
  expect(await claimReviewLaunch(db as never, ATTEMPT, now + 1)).toEqual({ ok: true });
  if (opts.grace !== undefined) {
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(GRACE_KEY, opts.grace, new Date(now).toISOString());
  }
  const calls: Call[] = [];
  const sandbox =
    outcome === undefined
      ? {}
      : {
          preempt: async (marker: string, attemptId: string, o: { graceMs: number }): Promise<PreemptOutcome> => {
            calls.push({ marker, attemptId, graceMs: o.graceMs });
            return outcome;
          },
        };
  return {
    db,
    deps: { env: deps.env, log: deps.log, getSandbox: async () => sandbox as unknown as ReviewSandbox },
    calls,
    logLines: h.logLines,
  };
}

function rowCount(db: TestD1, table: "review_failures" | "review_token_usage"): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | null;
  return row?.n ?? 0;
}

describe("preemptAttempt", () => {
  test("a preempted outcome with a valid document settles the halt code, the failed transition and the usage rows", async () => {
    const payload = makePayload();
    const { db, deps, calls } = await setup({
      kind: "preempted",
      mode: "exec-kill",
      exitCode: 143,
      launchNonce: NONCE,
      tokenUsage: tokenDoc(NONCE),
    });

    const result = await preemptAttempt(deps, {
      attemptId: ATTEMPT,
      payload,
      usageWorkspaceId: "default",
    }, { reason: "generation" });

    expect(result).toEqual({ kind: "settled", mode: "exec-kill", exitCode: 143, usageRows: 2 });
    expect(calls).toEqual([{ marker: attemptMarker(ATTEMPT), attemptId: ATTEMPT, graceMs: 5_000 }]);
    expect(db.raw.query("SELECT error_code, error FROM review_failures WHERE id = ?").get(ATTEMPT)).toEqual({
      error_code: "review.superseded.preempted",
      error: "preempted: exec-kill",
    });
    expect(
      db.raw.query("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "failed", result_outcome: "failed" });
    const rows = db.raw
      .query("SELECT provider, model, target_id, workspace_id, total_tokens FROM review_token_usage WHERE attempt_id = ? ORDER BY provider, model")
      .all(ATTEMPT) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ provider: "ark", model: "deepseek-v4-flash", target_id: payload.targetId, workspace_id: "default", total_tokens: 155 });
    expect(rows[1]).toMatchObject({ provider: "openai", model: "gpt-5.2", total_tokens: 10 });
  });

  test("a preempted outcome with no document settles the halt code and no usage row", async () => {
    const payload = makePayload();
    const { db, deps } = await setup({
      kind: "preempted",
      mode: "pgid-kill",
      exitCode: null,
      launchNonce: NONCE,
      tokenUsage: null,
    });

    const result = await preemptAttempt(deps, { attemptId: ATTEMPT, payload }, { reason: "generation" });

    expect(result).toEqual({ kind: "settled", mode: "pgid-kill", exitCode: null, usageRows: 0 });
    expect(rowCount(db, "review_failures")).toBe(1);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    expect(
      db.raw.query("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "failed", result_outcome: "failed" });
  });

  test("a foreign marker answers not-preempted and writes nothing", async () => {
    const payload = makePayload();
    const { db, deps } = await setup({ kind: "marker-mismatch" });

    expect(await preemptAttempt(deps, { attemptId: ATTEMPT, payload }, { reason: "generation" })).toEqual({
      kind: "not-preempted",
      reason: "marker-mismatch",
    });
    expect(rowCount(db, "review_failures")).toBe(0);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    expect(
      db.raw.query("SELECT state, result_outcome FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "launched", result_outcome: null });
  });

  test("an absent preempt method answers not-preempted/unavailable and writes nothing", async () => {
    const payload = makePayload();
    const { db, deps } = await setup(undefined);

    expect(await preemptAttempt(deps, { attemptId: ATTEMPT, payload }, { reason: "generation" })).toEqual({
      kind: "not-preempted",
      reason: "unavailable",
    });
    expect(rowCount(db, "review_failures")).toBe(0);
  });

  test("the grace comes from review.preemption.grace_ms (absent row → 5000)", async () => {
    const payload = makePayload();
    const absent = await setup({
      kind: "preempted",
      mode: "pgid-kill",
      exitCode: null,
      launchNonce: NONCE,
      tokenUsage: null,
    });
    await preemptAttempt(absent.deps, { attemptId: ATTEMPT, payload }, { reason: "generation" });
    expect(absent.calls[0]?.graceMs).toBe(5_000);

    const stored = await setup(
      {
        kind: "preempted",
        mode: "pgid-kill",
        exitCode: null,
        launchNonce: NONCE,
        tokenUsage: null,
      },
      { grace: "2500" },
    );
    await preemptAttempt(stored.deps, { attemptId: ATTEMPT, payload }, { reason: "generation" });
    expect(stored.calls[0]?.graceMs).toBe(2_500);
  });

  test("a stopped container whose document cannot settle answers stopped-unusable with one refusal log and zero writes", async () => {
    const payload = makePayload();
    const { db, deps, logLines } = await setup({
      kind: "preempted",
      mode: "forced-kill",
      exitCode: null,
      launchNonce: NONCE,
      tokenUsage: tokenDoc("foreign-nonce"),
    });

    expect(await preemptAttempt(deps, { attemptId: ATTEMPT, payload, usageWorkspaceId: "default" }, { reason: "generation" })).toEqual({
      kind: "stopped-unusable",
      mode: "forced-kill",
      exitCode: null,
    });
    expect(rowCount(db, "review_failures")).toBe(0);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    // The refusal is a typed event: no cast is needed to read its fields.
    const refusals = logLines.filter((line) => line.fields.event === "review_preempt_refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.fields.reason).toBe("unusable-document");
    expect(
      db.raw.query("SELECT state FROM review_launches WHERE attempt_id = ?").get(ATTEMPT),
    ).toEqual({ state: "launched" });
  });

  test("a stop the launch row cannot vouch for is refused as not-launched through the typed event and writes nothing", async () => {
    const payload = makePayload();
    const { db, deps, logLines } = await setup({
      kind: "preempted",
      mode: "exec-kill",
      exitCode: 143,
      launchNonce: NONCE,
      tokenUsage: tokenDoc(NONCE),
    });
    db.raw
      .prepare("UPDATE review_launches SET state = 'provisioned', launched_at_ms = NULL WHERE attempt_id = ?")
      .run(ATTEMPT);

    expect(await preemptAttempt(deps, { attemptId: ATTEMPT, payload }, { reason: "generation" })).toEqual({
      kind: "stopped-unusable",
      mode: "exec-kill",
      exitCode: 143,
    });
    expect(rowCount(db, "review_failures")).toBe(0);
    expect(rowCount(db, "review_token_usage")).toBe(0);
    const refusals = logLines.filter((line) => line.fields.event === "review_preempt_refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.fields.reason).toBe("not-launched");
  });

  test("a degraded grace read is logged as the typed review_preemption_grace_degraded event with its reason", async () => {
    const payload = makePayload();
    const { deps, logLines } = await setup(
      {
        kind: "preempted",
        mode: "pgid-kill",
        exitCode: null,
        launchNonce: NONCE,
        tokenUsage: null,
      },
      { grace: "not-a-number" },
    );

    await preemptAttempt(deps, { attemptId: ATTEMPT, payload }, { reason: "generation" });

    const degraded = logLines.filter((line) => line.fields.event === "review_preemption_grace_degraded");
    expect(degraded).toHaveLength(1);
    expect(degraded[0]?.fields.reason).toBe("untrusted");
    expect(degraded[0]?.msg).toBe("review_preemption_grace_degraded: untrusted");
  });

  test("a watchdog preemption settles the failure row as review.runner.unresponsive", async () => {
    const payload = makePayload();
    const { db, deps } = await setup({
      kind: "preempted",
      mode: "exec-kill",
      exitCode: 143,
      launchNonce: NONCE,
      tokenUsage: null,
    });

    expect(await preemptAttempt(deps, { attemptId: ATTEMPT, payload }, { reason: "watchdog" })).toEqual({
      kind: "settled",
      mode: "exec-kill",
      exitCode: 143,
      usageRows: 0,
    });
    expect(db.raw.query("SELECT error_code, error FROM review_failures WHERE id = ?").get(ATTEMPT)).toEqual({
      error_code: "review.runner.unresponsive",
      error: "unresponsive: exec-kill",
    });
  });
});
