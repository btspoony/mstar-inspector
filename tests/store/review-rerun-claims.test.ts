import { describe, expect, test } from "bun:test";
import {
  claimManualRerun,
  deleteUnenqueuedManualRerunClaim,
  findReviewRerunClaim,
  reconcileOrphanedManualRerunClaims,
  releaseManualRerunClaim,
  type ManualRerunClaimInput,
} from "../../src/store/review-rerun-claims";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "./helpers";

const HEAD_SHA = "a".repeat(40);
const NOW_MS = 1_000_000;

function seededDb(): { db: TestD1; targetId: string } {
  const db = createMigratedTestD1();
  seedBot(db, "app-1", 1001);
  const targetId = seedTarget(db, "app-1", { id: "target-1" });
  return { db, targetId };
}

function claimInput(targetId: string, overrides: Partial<ManualRerunClaimInput> = {}): ManualRerunClaimInput {
  return {
    id: "claim-1",
    appId: "app-1",
    targetId,
    workspaceId: "default",
    installationId: 123,
    owner: "Acme",
    repo: "Widgets",
    prNumber: 42,
    headSha: HEAD_SHA,
    requestedBy: "user-1",
    nowMs: NOW_MS,
    expiresMs: NOW_MS + 60_000,
    ...overrides,
  };
}

function seedInflight(
  db: TestD1,
  opts: { headSha?: string; expiresAt: string; attemptId?: string },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_inflight
         (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
       VALUES (123, 'acme', 'widgets', 42, 'default', ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
    )
    .run(opts.attemptId ?? "attempt-1", opts.headSha ?? HEAD_SHA, opts.expiresAt);
}

function seedReview(db: TestD1, id: string, rerunRequestId: string): void {
  db.raw
    .prepare(
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, verdict, rerun_request_id)
       VALUES (?, 123, 'Acme', 'Widgets', 42, ?, 'ship it', ?)`,
    )
    .run(id, HEAD_SHA, rerunRequestId);
}

function seedCheck(
  db: TestD1,
  opts: {
    id?: string;
    desired?: string;
    terminalMs?: number | null;
    attemptKey?: string;
    installationId?: number;
    owner?: string;
    repo?: string;
    prNumber?: number;
    headSha?: string;
    triggeredBy?: string;
    recoveryState?: string;
  } = {},
): void {
  const id = opts.id ?? "check-1";
  const desired = opts.desired ?? "success";
  db.raw
    .prepare(
      `INSERT INTO review_checks
         (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
          triggered_by, action, attempt_key, generation, external_id, create_state,
          execution_deadline_ms, desired, observed, recovery_state, terminal_ms,
          created_ms, updated_ms)
       VALUES (?, 'app-1', 1001, ?, ?, ?, ?, ?, ?, 'review', ?, 1, ?, 'known',
              ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.installationId ?? 123,
      opts.owner ?? "Acme",
      opts.repo ?? "Widgets",
      opts.prNumber ?? 42,
      opts.headSha ?? HEAD_SHA,
      opts.triggeredBy ?? "manual_rerun",
      opts.attemptKey ?? "attempt-key#manual:claim-1",
      `external-${id}`,
      NOW_MS + 60_000,
      desired,
      desired,
      opts.recoveryState ?? "done",
      opts.terminalMs === undefined ? NOW_MS + 100 : opts.terminalMs,
      NOW_MS,
      NOW_MS,
    );
}

function seedFailure(
  db: TestD1,
  id: string,
  opts: {
    targetId: string;
    createdAt: string;
    headSha?: string;
    owner?: string;
    repo?: string;
    prNumber?: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_failures
         (id, target_id, installation_id, owner, repo, pr_number, head_sha, stage, error, created_at)
       VALUES (?, ?, 123, ?, ?, ?, ?, 'runner', 'boom', ?)`,
    )
    .run(
      id,
      opts.targetId,
      opts.owner ?? "Acme",
      opts.repo ?? "Widgets",
      opts.prNumber ?? 42,
      opts.headSha ?? HEAD_SHA,
      opts.createdAt,
    );
}

describe("store/review-rerun-claims", () => {
  test("claims a head once and reports the row with lowercased owner/repo", async () => {
    const { db, targetId } = seededDb();

    const outcome = await claimManualRerun(db, claimInput(targetId));
    expect(outcome).toEqual({ kind: "claimed", id: "claim-1" });

    expect(await findReviewRerunClaim(db, "claim-1")).toEqual({
      id: "claim-1",
      appId: "app-1",
      targetId,
      workspaceId: "default",
      installationId: 123,
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
      headSha: HEAD_SHA,
      state: "active",
      requestedBy: "user-1",
      createdMs: NOW_MS,
      updatedMs: NOW_MS,
      expiresMs: NOW_MS + 60_000,
    });
  });

  test("a second claim on the same head answers already_running and writes no second row", async () => {
    const { db, targetId } = seededDb();

    expect(await claimManualRerun(db, claimInput(targetId))).toEqual({ kind: "claimed", id: "claim-1" });
    expect(await claimManualRerun(db, claimInput(targetId, { id: "claim-2" }))).toEqual({
      kind: "already_running",
    });

    const count = db.raw.query("SELECT COUNT(*) AS n FROM review_rerun_claims").get() as { n: number };
    expect(count.n).toBe(1);
    expect(await findReviewRerunClaim(db, "claim-2")).toBeNull();
  });

  test("concurrent claims for one head admit exactly one winner", async () => {
    const { db, targetId } = seededDb();

    const outcomes = await Promise.all([
      claimManualRerun(db, claimInput(targetId, { id: "claim-a" })),
      claimManualRerun(db, claimInput(targetId, { id: "claim-b" })),
    ]);
    expect(outcomes.filter((outcome) => outcome.kind === "claimed")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.kind === "already_running")).toHaveLength(1);
    const count = db.raw.query("SELECT COUNT(*) AS n FROM review_rerun_claims WHERE state = 'active'").get() as {
      n: number;
    };
    expect(count.n).toBe(1);
  });

  test("other heads and other PRs claim independently", async () => {
    const { db, targetId } = seededDb();

    expect(await claimManualRerun(db, claimInput(targetId))).toEqual({ kind: "claimed", id: "claim-1" });
    expect(
      await claimManualRerun(db, claimInput(targetId, { id: "claim-other-head", headSha: "b".repeat(40) })),
    ).toEqual({ kind: "claimed", id: "claim-other-head" });
    expect(
      await claimManualRerun(db, claimInput(targetId, { id: "claim-other-pr", prNumber: 43 })),
    ).toEqual({ kind: "claimed", id: "claim-other-pr" });
  });

  test("a stale active claim is superseded on the next claim for the same head", async () => {
    const { db, targetId } = seededDb();

    expect(await claimManualRerun(db, claimInput(targetId, { expiresMs: NOW_MS + 1000 }))).toEqual({
      kind: "claimed",
      id: "claim-1",
    });

    const laterMs = NOW_MS + 1000;
    expect(
      await claimManualRerun(db, claimInput(targetId, { id: "claim-2", nowMs: laterMs, expiresMs: laterMs + 60_000 })),
    ).toEqual({ kind: "claimed", id: "claim-2" });

    const stale = await findReviewRerunClaim(db, "claim-1");
    expect(stale?.state).toBe("superseded");
    expect(stale?.updatedMs).toBe(laterMs);
    expect((await findReviewRerunClaim(db, "claim-2"))?.state).toBe("active");
  });

  test("an unexpired active claim is not superseded before its expiry", async () => {
    const { db, targetId } = seededDb();

    await claimManualRerun(db, claimInput(targetId, { expiresMs: NOW_MS + 1000 }));
    expect(
      await claimManualRerun(db, claimInput(targetId, { id: "claim-2", nowMs: NOW_MS + 999, expiresMs: NOW_MS + 2000 })),
    ).toEqual({ kind: "already_running" });
    expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("active");
  });

  test("claimTtlMs derives expires_ms when expiresMs is absent", async () => {
    const { db, targetId } = seededDb();

    const { expiresMs: _unused, ...base } = claimInput(targetId);
    expect(await claimManualRerun(db, { ...base, claimTtlMs: 30_000 })).toEqual({
      kind: "claimed",
      id: "claim-1",
    });
    expect((await findReviewRerunClaim(db, "claim-1"))?.expiresMs).toBe(NOW_MS + 30_000);
  });

  test("rejects a claim without a positive expiry", async () => {
    const { db, targetId } = seededDb();

    const { expiresMs: _unused, ...base } = claimInput(targetId);
    await expect(claimManualRerun(db, base)).rejects.toThrow(/expiresMs or a positive claimTtlMs/);
    await expect(claimManualRerun(db, { ...base, claimTtlMs: 0 })).rejects.toThrow(
      /expiresMs or a positive claimTtlMs/,
    );
    await expect(claimManualRerun(db, { ...base, expiresMs: NOW_MS })).rejects.toThrow(
      /expiresMs or a positive claimTtlMs/,
    );
  });

  test("a live review_inflight row for the same head blocks the claim", async () => {
    const { db, targetId } = seededDb();
    seedInflight(db, { expiresAt: new Date(NOW_MS + 1000).toISOString() });

    expect(await claimManualRerun(db, claimInput(targetId))).toEqual({ kind: "already_running" });
    expect(await findReviewRerunClaim(db, "claim-1")).toBeNull();
  });

  test("an expired review_inflight row or a different head does not block the claim", async () => {
    const { db, targetId } = seededDb();
    seedInflight(db, { expiresAt: new Date(NOW_MS).toISOString() });
    expect(await claimManualRerun(db, claimInput(targetId))).toEqual({ kind: "claimed", id: "claim-1" });

    const other = seededDb();
    seedInflight(other.db, { headSha: "c".repeat(40), expiresAt: new Date(NOW_MS + 1000).toISOString() });
    expect(await claimManualRerun(other.db, claimInput(other.targetId))).toEqual({
      kind: "claimed",
      id: "claim-1",
    });
  });

  test("release transitions active claims to completed, failed or superseded", async () => {
    const { db, targetId } = seededDb();

    for (const [index, state] of (["completed", "failed", "superseded"] as const).entries()) {
      const id = `claim-${state}`;
      const headSha = `${index + 1}`.repeat(40);
      expect(await claimManualRerun(db, claimInput(targetId, { id, headSha }))).toEqual({
        kind: "claimed",
        id,
      });
      expect(await releaseManualRerunClaim(db, { id, state, nowMs: NOW_MS + 500 })).toBe(true);
      const row = await findReviewRerunClaim(db, id);
      expect(row?.state).toBe(state);
      expect(row?.updatedMs).toBe(NOW_MS + 500);
      // A terminal claim cannot be released again.
      expect(await releaseManualRerunClaim(db, { id, state: "completed", nowMs: NOW_MS + 900 })).toBe(false);
      expect((await findReviewRerunClaim(db, id))?.state).toBe(state);
    }
  });

  test("releasing an active claim frees the head for a new claim", async () => {
    const { db, targetId } = seededDb();

    await claimManualRerun(db, claimInput(targetId));
    await releaseManualRerunClaim(db, { id: "claim-1", state: "completed", nowMs: NOW_MS + 1 });
    expect(await claimManualRerun(db, claimInput(targetId, { id: "claim-2" }))).toEqual({
      kind: "claimed",
      id: "claim-2",
    });
  });

  test("release reports false for an unknown id", async () => {
    const { db } = seededDb();
    expect(await releaseManualRerunClaim(db, { id: "missing", state: "failed", nowMs: NOW_MS })).toBe(false);
  });

  test("deleteUnenqueuedManualRerunClaim removes only an active claim", async () => {
    const { db, targetId } = seededDb();

    await claimManualRerun(db, claimInput(targetId, { id: "claim-active" }));
    expect(await deleteUnenqueuedManualRerunClaim(db, "claim-active")).toBe(true);
    expect(await findReviewRerunClaim(db, "claim-active")).toBeNull();
    expect(await deleteUnenqueuedManualRerunClaim(db, "claim-active")).toBe(false);

    await claimManualRerun(db, claimInput(targetId, { id: "claim-done" }));
    await releaseManualRerunClaim(db, { id: "claim-done", state: "completed", nowMs: NOW_MS + 1 });
    expect(await deleteUnenqueuedManualRerunClaim(db, "claim-done")).toBe(false);
    expect((await findReviewRerunClaim(db, "claim-done"))?.state).toBe("completed");
  });

  test("deleting an unenqueued claim frees the head for another claim", async () => {
    const { db, targetId } = seededDb();

    await claimManualRerun(db, claimInput(targetId, { id: "claim-1" }));
    expect(await claimManualRerun(db, claimInput(targetId, { id: "claim-2" }))).toEqual({
      kind: "already_running",
    });
    await deleteUnenqueuedManualRerunClaim(db, "claim-1");
    expect(await claimManualRerun(db, claimInput(targetId, { id: "claim-2" }))).toEqual({
      kind: "claimed",
      id: "claim-2",
    });
  });
});

describe("reconcileOrphanedManualRerunClaims", () => {
  test("supersedes an expired active claim", async () => {
    const { db, targetId } = seededDb();
    await claimManualRerun(db, claimInput(targetId));

    const summary = await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 60_000 });

    expect(summary).toEqual({ examined: 1, released: 1 });
    const row = await findReviewRerunClaim(db, "claim-1");
    expect(row?.state).toBe("superseded");
    expect(row?.updatedMs).toBe(NOW_MS + 60_000);
  });

  test("completes an active claim when a reviews row records its rerun_request_id", async () => {
    const { db, targetId } = seededDb();
    await claimManualRerun(db, claimInput(targetId));
    seedReview(db, "review-1", "claim-1");

    const summary = await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 });

    expect(summary).toEqual({ examined: 1, released: 1 });
    expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("completed");
  });

  test("maps a terminal manual review_checks row to its matching claim state", async () => {
    const cases = [
      ["success", "completed"],
      ["failure", "failed"],
      ["neutral", "superseded"],
    ] as const;
    for (const [desired, expected] of cases) {
      const { db, targetId } = seededDb();
      await claimManualRerun(db, claimInput(targetId));
      seedCheck(db, { desired, attemptKey: `manual-key#manual:claim-1` });

      await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 });

      expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe(expected);
    }
  });

  test("ignores terminal local-error manual review_checks rows and accepts remote-observed ones", async () => {
    const localOnly = seededDb();
    await claimManualRerun(localOnly.db, claimInput(localOnly.targetId));
    seedCheck(localOnly.db, { desired: "success", recoveryState: "local-error" });

    const summary = await reconcileOrphanedManualRerunClaims(localOnly.db, { nowMs: NOW_MS + 1_000 });

    expect(summary).toEqual({ examined: 1, released: 0 });
    expect((await findReviewRerunClaim(localOnly.db, "claim-1"))?.state).toBe("active");

    for (const recoveryState of ["done", "remote-unconfirmed"] as const) {
      const { db, targetId } = seededDb();
      await claimManualRerun(db, claimInput(targetId));
      seedCheck(db, { desired: "success", recoveryState });

      const observed = await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 });

      expect(observed).toEqual({ examined: 1, released: 1 });
      expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("completed");
    }
  });

  test("ignores non-terminal, mismatched, non-manual and other-head review_checks rows", async () => {
    const variants = [
      { terminalMs: null },
      { attemptKey: "manual-key#manual:other-claim" },
      { triggeredBy: "pull_request" },
      { headSha: "b".repeat(40) },
      { installationId: 456 },
      { prNumber: 43 },
      { repo: "other-repo" },
    ];
    for (const [index, variant] of variants.entries()) {
      const { db, targetId } = seededDb();
      await claimManualRerun(db, claimInput(targetId));
      seedCheck(db, { id: `check-${index}`, ...variant });

      const summary = await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 });

      expect(summary).toEqual({ examined: 1, released: 0 });
      expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("active");
    }
  });

  test("fails an active claim from a post-claim review_failures row when no live inflight exists", async () => {
    const createdAts = [
      "1970-01-01 00:16:40",
      new Date(NOW_MS + 500).toISOString(),
    ];
    for (const [index, createdAt] of createdAts.entries()) {
      const { db, targetId } = seededDb();
      await claimManualRerun(db, claimInput(targetId));
      seedFailure(db, `failure-${index}`, { targetId, createdAt });

      const summary = await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 });

      expect(summary).toEqual({ examined: 1, released: 1 });
      expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("failed");
    }
  });

  test("fails a claim from a same-second whole-second review_failures timestamp when created_ms has milliseconds", async () => {
    const { db, targetId } = seededDb();
    const claimMs = NOW_MS + 500;
    await claimManualRerun(db, claimInput(targetId, { nowMs: claimMs, expiresMs: claimMs + 60_000 }));
    seedFailure(db, "failure-1", { targetId, createdAt: "1970-01-01 00:16:40" });

    const summary = await reconcileOrphanedManualRerunClaims(db, { nowMs: claimMs + 1_000 });

    expect(summary).toEqual({ examined: 1, released: 1 });
    expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("failed");
  });

  test("ignores review_failures rows recorded before the claim or for another target/head", async () => {
    const variants = [
      { createdAt: new Date(NOW_MS - 1).toISOString(), targetId: "target-1" },
      { createdAt: new Date(NOW_MS + 500).toISOString(), targetId: "target-2" },
      { createdAt: new Date(NOW_MS + 500).toISOString(), targetId: "target-1", headSha: "b".repeat(40) },
      { createdAt: "not-a-timestamp", targetId: "target-1" },
    ];
    for (const [index, variant] of variants.entries()) {
      const { db, targetId } = seededDb();
      seedTarget(db, "app-1", { id: "target-2" });
      await claimManualRerun(db, claimInput(targetId));
      seedFailure(db, `failure-${index}`, variant);

      const summary = await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 });

      expect(summary).toEqual({ examined: 1, released: 0 });
      expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("active");
    }
  });

  test("a live review_inflight row blocks the review_failures transition until it expires", async () => {
    const { db, targetId } = seededDb();
    await claimManualRerun(db, claimInput(targetId));
    seedFailure(db, "failure-1", { targetId, createdAt: new Date(NOW_MS + 500).toISOString() });
    seedInflight(db, { expiresAt: new Date(NOW_MS + 30_000).toISOString() });

    expect(await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 1_000 })).toEqual({
      examined: 1,
      released: 0,
    });
    expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("active");

    expect(await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 30_000 })).toEqual({
      examined: 1,
      released: 1,
    });
    expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("failed");
  });

  test("respects the requested limit and defaults to 50 active claims per pass", async () => {
    const { db, targetId } = seededDb();
    for (let index = 0; index < 55; index += 1) {
      const headSha = index.toString(16).padStart(40, "0");
      expect(
        await claimManualRerun(db, claimInput(targetId, { id: `claim-${index}`, headSha })),
      ).toEqual({ kind: "claimed", id: `claim-${index}` });
    }
    const activeCount = (): number => {
      const row = db.raw
        .query("SELECT COUNT(*) AS n FROM review_rerun_claims WHERE state = 'active'")
        .get() as { n: number };
      return row.n;
    };

    expect(await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 60_000, limit: 3 })).toEqual({
      examined: 3,
      released: 3,
    });
    expect(activeCount()).toBe(52);

    expect(await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 60_000 })).toEqual({
      examined: 50,
      released: 50,
    });
    expect(activeCount()).toBe(2);

    expect(await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 60_000 })).toEqual({
      examined: 2,
      released: 2,
    });
    expect(activeCount()).toBe(0);
  });

  test("caps the page size, skips a spent deadline, and stops mid-pass at the deadline", async () => {
    const { db, targetId } = seededDb();
    for (let index = 0; index < 55; index += 1) {
      const headSha = index.toString(16).padStart(40, "0");
      await claimManualRerun(db, claimInput(targetId, { id: `claim-${index}`, headSha }));
    }
    const activeCount = (): number => {
      const row = db.raw
        .query("SELECT COUNT(*) AS n FROM review_rerun_claims WHERE state = 'active'")
        .get() as { n: number };
      return row.n;
    };

    // A caller cannot widen one pass beyond the default bound.
    expect(
      await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS + 60_000, limit: 1000 }),
    ).toEqual({ examined: 50, released: 50 });
    expect(activeCount()).toBe(5);

    // An already-spent wall-clock budget performs zero claim work.
    expect(
      await reconcileOrphanedManualRerunClaims(db, {
        nowMs: NOW_MS + 60_000,
        deadlineMs: NOW_MS + 60_000,
        clockMs: () => NOW_MS + 60_000,
      }),
    ).toEqual({ examined: 0, released: 0 });
    expect(activeCount()).toBe(5);

    // A deadline crossing mid-loop leaves the unseen claims for the next pass.
    let tick = 0;
    const summary = await reconcileOrphanedManualRerunClaims(db, {
      nowMs: NOW_MS + 60_000,
      deadlineMs: NOW_MS + 25,
      clockMs: () => {
        tick += 1;
        return NOW_MS + tick * 10;
      },
    });
    expect(summary).toEqual({ examined: 1, released: 1 });
    expect(activeCount()).toBe(4);
  });

  test("does not select active claims created after the pass instant", async () => {
    const { db, targetId } = seededDb();
    await claimManualRerun(db, claimInput(targetId));

    expect(
      await reconcileOrphanedManualRerunClaims(db, { nowMs: NOW_MS - 1_000 }),
    ).toEqual({ examined: 0, released: 0 });
    expect((await findReviewRerunClaim(db, "claim-1"))?.state).toBe("active");
  });
});
