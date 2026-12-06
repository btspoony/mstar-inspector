import { describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import { registerGitOpsCommands, SHA } from "../helpers/consumer-fixtures";
import { inlineWorkflowStep } from "../helpers/workflow-route";
import { makeAttemptRef, makeWorkflowDeps } from "../helpers/workflow-attempt";
import type { TestD1 } from "../store/helpers";
import type { ReviewSandbox } from "../../src/pipeline/sandbox";

// Dynamic on purpose: the workerd shim must be registered before the workflow
// and pipeline graphs are evaluated.
const { runReviewAttemptWorkflow } = await import("../../src/workflow/review");
const { cleanupAttempt } = await import("../../src/pipeline/review-attempt-execution");
const { priorAttemptStopEvidence } = await import("../../src/pipeline/consumer");
const { acquireInflight } = await import("../../src/store/inflight-store");
const { attemptSandboxId, claimReviewAttempt, readReviewLaunch } = await import("../../src/pipeline/review-attempt");

const ATTEMPT_ID = "attempt-reply-lost-0001";

function inflightRows(db: TestD1): string[] {
  const rows = db.raw.prepare("SELECT attempt_id FROM review_inflight").all() as Array<{ attempt_id: string }>;
  return rows.map((row) => row.attempt_id);
}

function failureRows(db: TestD1): unknown[] {
  return db.raw.prepare("SELECT id FROM review_failures").all() as unknown[];
}

describe("a lost paid reply stops the container before releasing the guard", () => {
  test("the workflow's cleanup destroys the child, frees the slot and admits a successor", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerError = new Error("the exec's reply was lost");
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });

    const pending: Promise<unknown>[] = [];
    deps.background = { waitUntil: (promise) => pending.push(promise) };
    // Pause the destroy itself: the guard must keep holding while the stop
    // proof is unresolved, and move only once it resolves.
    const destroyReached = Promise.withResolvers<void>();
    const destroyResolved = Promise.withResolvers<void>();
    const destroy = h.fakeSandbox.destroy;
    h.fakeSandbox.destroy = async () => {
      destroyReached.resolve();
      await destroyResolved.promise;
      await destroy();
    };

    const run = runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});
    await destroyReached.promise;

    // Mid-teardown: the container is not proven stopped, so the real successor
    // admission still refuses and names this attempt as the holder.
    expect(h.sandbox.destroyCalls).toBe(0);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: "successor-attempt-0001",
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldAttemptId: ATTEMPT_ID });

    destroyResolved.resolve();
    await run;
    await Promise.allSettled(pending);

    // One paid exec, and the destroy is the stop proof — never a second attempt.
    expect(h.sandbox.calls.filter((call) => call.cmd.includes("bun run"))).toHaveLength(1);
    expect(h.sandbox.destroyCalls).toBe(1);
    // The paid outcome stays unobservable: the recovery lane still owns its row,
    // but the slot is free only because the container is gone.
    expect(await readReviewLaunch(db as never, ATTEMPT_ID)).toMatchObject({ state: "launched" });
    expect(failureRows(db)).toHaveLength(0);
    expect(inflightRows(db)).toEqual([]);
    expect(
      h.logLines.filter((line) => line.fields.event === "sandbox_teardown_unproven"),
    ).toHaveLength(0);
    // With the stop proven, the same successor admission now lands.
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: "successor-attempt-0001",
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });
  });

  test("a destroy that cannot be proven holds the slot for the same attempt", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    h.sandbox.runnerError = new Error("the exec's reply was lost");
    h.sandbox.destroyError = new Error("destroy rpc lost");
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });

    await runReviewAttemptWorkflow(deps, ref, inlineWorkflowStep(), async () => {});

    expect(h.sandbox.destroyCalls).toBe(1);
    expect(inflightRows(db)).toEqual([ATTEMPT_ID]);
    expect(
      h.logLines.filter((line) => line.fields.event === "sandbox_teardown_unproven"),
    ).toHaveLength(1);
    // A successor is still guard-held: nothing proved the child stopped.
    const successor = await acquireInflight(db as never, ref.inflight.key, {
      systemCap: 32,
      workspaceCap: 16,
      attemptId: "successor-attempt-0002",
      ttlSeconds: 900,
      headSha: SHA,
      now: new Date().toISOString(),
    });
    expect(successor.ok).toBe(false);
    if (!successor.ok) expect(successor.reason).toBe("pr-held");
  });

  test("cleanup without the stop proof keeps the veto", async () => {
    const h = createConsumerHarness();
    const { deps, db } = await makeWorkflowDeps(h);
    const payload = makePayload();
    registerGitOpsCommands(h.sandbox, payload);
    const ref = makeAttemptRef(payload, ATTEMPT_ID);
    expect(
      await acquireInflight(db as never, ref.inflight.key, {
        systemCap: 32,
        workspaceCap: 16,
        attemptId: ATTEMPT_ID,
        ttlSeconds: 900,
        headSha: SHA,
        now: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });
    // A `launched` row proves the paid step was SENT: only the stop input may
    // destroy it, so the plain cleanup still holds capacity.
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, sandbox_id, activated_ms)
         VALUES (?, 'launched', ?, ?, ?, ?)`,
      )
      .run(ATTEMPT_ID, Date.now(), Date.now(), attemptSandboxId(ATTEMPT_ID), Date.now());

    expect(await cleanupAttempt(deps, ref, { headSha: SHA })).toEqual({ retention: "unknown" });
    expect(h.sandbox.destroyCalls).toBe(0);
    // The veto leaves the admission row exactly where it was.
    expect(inflightRows(db)).toEqual([ATTEMPT_ID]);
  });
});

describe("the guard still refuses unproven stops", () => {
  test("a running container and an unobservable one are never a release", async () => {
    const h = createConsumerHarness();
    const { db } = await makeWorkflowDeps(h);
    expect(await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null)).toBe("claimed");

    const running: (binding: unknown, id: string) => Promise<ReviewSandbox> = async () =>
      ({ revoke: async () => ({ revoked: false, running: true }) }) as unknown as ReviewSandbox;
    expect(await priorAttemptStopEvidence(db as never, running, undefined, ATTEMPT_ID)).toBe("running");

    const unavailable: (binding: unknown, id: string) => Promise<ReviewSandbox> = async () => {
      throw new Error("the container handle could not be resolved");
    };
    expect(await priorAttemptStopEvidence(db as never, unavailable, undefined, ATTEMPT_ID)).toBe("unavailable");
  });
});
