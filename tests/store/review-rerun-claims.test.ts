import { describe, expect, test } from "bun:test";
import {
  claimManualRerun,
  deleteUnenqueuedManualRerunClaim,
  findReviewRerunClaim,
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
