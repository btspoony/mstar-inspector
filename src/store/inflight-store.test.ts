import { describe, expect, test } from "bun:test";

import "../../tests/helpers/cloudflare-workers-mock";

import {
  acquireInflight,
  expireInflightStatement,
  priorHardStopSql,
  readPriorHardStop,
  releaseInflight,
  type AcquireInflightOptions,
  type InflightKey,
} from "./inflight-store";
import { readAttemptCheckProof } from "./review-route-store";
import { REMOTE_OBSERVED_RECOVERY_STATES, remoteObservedCheckPairSql } from "./check-pair-sql";
import type { D1Like, D1StatementLike } from "./types";
import { createMigratedTestD1, type TestD1 } from "../../tests/store/helpers";
import { claim, seededDb, T0 } from "../../tests/worker/helpers/check-reconcile";

const KEY: InflightKey = {
  installation_id: 42,
  owner: "acme",
  repo: "widgets",
  pr_number: 7,
  workspace_id: "ws_1",
};

const SHA = "0123456789abcdef0123456789abcdef01234567";

const OPTS: AcquireInflightOptions = {
  systemCap: 32,
  workspaceCap: 16,
  attemptId: "attempt-1",
  ttlSeconds: 600,
  headSha: SHA,
  now: "2026-11-03T00:00:00Z",
};

function otherPr(prNumber: number, workspaceId = KEY.workspace_id): InflightKey {
  return { ...KEY, pr_number: prNumber, workspace_id: workspaceId };
}

function freshDb(): TestD1 {
  return createMigratedTestD1();
}

const failingDb: D1Like = {
  prepare() {
    throw new Error("D1 unavailable");
  },
  async batch() {
    throw new Error("D1 unavailable");
  },
};

describe("inflight-store", () => {
  test("acquires when both caps have room", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    const rows = db.raw.query("SELECT * FROM review_inflight").all();
    expect(rows).toHaveLength(1);
  });

  test("refuses a second attempt for the same PR", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2" })).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: false,
      heldGeneration: null,
    });
  });

  test("the row carries the reviewed sha; a null sha reads back as ''", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    const rows = db.raw.query("SELECT head_sha FROM review_inflight").all() as Array<{ head_sha: string }>;
    expect(rows[0]!.head_sha).toBe(SHA);

    expect(await acquireInflight(db, otherPr(9), { ...OPTS, headSha: null })).toEqual({ ok: true });
    const commentRow = db.raw
      .query("SELECT head_sha FROM review_inflight WHERE pr_number = 9")
      .get() as { head_sha: string };
    expect(commentRow.head_sha).toBe("");
    expect(
      await acquireInflight(db, otherPr(9), { ...OPTS, attemptId: "attempt-2", headSha: "a".repeat(40) }),
    ).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: "",
      heldAttemptId: "attempt-1",
      heldExpired: false,
      heldGeneration: null,
    });
  });

  test("refuses when the system cap is reached", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, systemCap: 0 })).toEqual({
      ok: false,
      reason: "system-cap",
    });
  });

  test("refuses when the workspace cap is reached", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, workspaceCap: 0 })).toEqual({
      ok: false,
      reason: "workspace-cap",
    });
  });

  test("a cap reached by another workspace refuses only that workspace", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, otherPr(1, "ws_1"), { ...OPTS, systemCap: 2 })).toEqual({
      ok: true,
    });
    expect(await acquireInflight(db, otherPr(2, "ws_2"), { ...OPTS, systemCap: 2 })).toEqual({
      ok: true,
    });
    expect(await acquireInflight(db, otherPr(3, "ws_3"), { ...OPTS, systemCap: 2 })).toEqual({
      ok: false,
      reason: "system-cap",
    });
    expect(
      await acquireInflight(db, otherPr(4, "ws_2"), {
        ...OPTS,
        systemCap: 3,
        workspaceCap: 1,
      }),
    ).toEqual({ ok: false, reason: "workspace-cap" });
  });

  test("expiry alone never reassigns the PR — only its own attempt may re-acquire it", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 60 })).toEqual({ ok: true });
    expect(
      await acquireInflight(db, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        now: "2026-11-03T00:02:00Z",
      }),
    ).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: true,
      heldGeneration: null,
    });
    let rows = db.raw.query("SELECT * FROM review_inflight").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempt_id).toBe("attempt-1");
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 60, now: "2026-11-03T00:02:00Z" })).toEqual({
      ok: true,
    });
    rows = db.raw.query("SELECT * FROM review_inflight").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempt_id).toBe("attempt-1");
  });

  test("an expired lease stops counting once its attempt records an outcome", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 60 })).toEqual({ ok: true });
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, activated_ms, result_outcome)
         VALUES (?, 'failed', 1, 2, 3, 2, 'failed')`,
      )
      .run(OPTS.attemptId);

    expect(
      await acquireInflight(db, otherPr(8), {
        ...OPTS,
        attemptId: "attempt-8",
        systemCap: 1,
        workspaceCap: 1,
        now: "2026-11-03T00:02:00Z",
      }),
    ).toEqual({ ok: true });
  });

  test("an expired lease of an activated attempt with no outcome still holds capacity", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 60 })).toEqual({ ok: true });
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, activated_ms, sandbox_id)
         VALUES (?, 'provisioned', 1, 2, ?)`,
      )
      .run(OPTS.attemptId, `review-${OPTS.attemptId}`);

    expect(
      await acquireInflight(db, otherPr(8), {
        ...OPTS,
        attemptId: "attempt-8",
        systemCap: 1,
        workspaceCap: 1,
        now: "2026-11-03T00:02:00Z",
      }),
    ).toEqual({ ok: false, reason: "system-cap" });
  });

  test("an expired lease of a persisted attempt keeps holding its slot", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 60 })).toEqual({ ok: true });
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome, activated_ms)
         VALUES (?, 'persisted', 1, 2, 3, '{}', 'persisted', 2)`,
      )
      .run(OPTS.attemptId);

    expect(
      await acquireInflight(db, otherPr(8), {
        ...OPTS,
        attemptId: "attempt-8",
        systemCap: 1,
        workspaceCap: 1,
        now: "2026-11-03T00:02:00Z",
      }),
    ).toEqual({ ok: false, reason: "system-cap" });
  });

  test("shortening the lease returns capacity at once and keeps the PR guarded", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 600 })).toEqual({ ok: true });
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, activated_ms, result_outcome)
         VALUES (?, 'failed', 1, 2, 3, 2, 'failed')`,
      )
      .run(OPTS.attemptId);
    const now = "2026-11-03T00:01:00Z";

    expect(
      await acquireInflight(db, otherPr(8), { ...OPTS, attemptId: "attempt-8", systemCap: 1, workspaceCap: 1, now }),
    ).toEqual({ ok: false, reason: "system-cap" });

    await expireInflightStatement(db, KEY, OPTS.attemptId, Date.parse(now)).run();

    expect(
      await acquireInflight(db, otherPr(8), { ...OPTS, attemptId: "attempt-8", systemCap: 1, workspaceCap: 1, now }),
    ).toEqual({ ok: true });
    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2", now })).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: OPTS.attemptId,
      heldExpired: true,
      heldGeneration: null,
    });
  });

  test("an expired row does not count toward the caps", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: 60 })).toEqual({ ok: true });
    expect(
      await acquireInflight(db, otherPr(8), {
        ...OPTS,
        systemCap: 1,
        workspaceCap: 1,
        now: "2026-11-03T00:02:00Z",
      }),
    ).toEqual({ ok: true });
  });

  test("release is scoped to attemptId and cannot delete a newer attempt", async () => {
    const db = freshDb();
    await acquireInflight(db, KEY, OPTS);
    await releaseInflight(db, KEY, "stale-attempt");
    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2" })).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: false,
      heldGeneration: null,
    });
  });

  test("release with this attempt's id frees the PR", async () => {
    const db = freshDb();
    await acquireInflight(db, KEY, OPTS);
    await releaseInflight(db, KEY, OPTS.attemptId);
    const rows = db.raw.query("SELECT * FROM review_inflight").all();
    expect(rows).toHaveLength(0);
    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2" })).toEqual({
      ok: true,
    });
  });

  test("a raced zero-row acquire is distinguishable from a fault", async () => {
    const db = freshDb();
    const zeroRow: D1StatementLike = {
      bind: () => zeroRow,
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ results: [], meta: { changes: 0, last_row_id: 0 } }),
    };
    const racingDb: D1Like = {
      prepare: (sql: string) =>
        sql.includes("INSERT INTO review_inflight") ? zeroRow : db.prepare(sql),
      batch: (statements) => db.batch(statements),
    };
    expect(await acquireInflight(racingDb, KEY, OPTS)).toEqual({
      ok: false,
      reason: "error",
      cause: { kind: "released-between-statements" },
    });
  });

  test("a D1 error returns reason error with the fault cause and never ok", async () => {
    expect(await acquireInflight(failingDb, KEY, OPTS)).toEqual({
      ok: false,
      reason: "error",
      cause: { kind: "fault", detail: "D1 unavailable" },
    });
  });

  test("a malformed `now` or non-finite TTL answers error instead of throwing", async () => {
    const db = freshDb();
    const malformed = await acquireInflight(db, KEY, { ...OPTS, now: "not-a-date" });
    expect(malformed.ok).toBe(false);
    expect(malformed).toMatchObject({ reason: "error", cause: { kind: "fault" } });
    const badTtl = await acquireInflight(db, KEY, { ...OPTS, ttlSeconds: Number.NaN });
    expect(badTtl).toMatchObject({ reason: "error", cause: { kind: "fault" } });
    expect(db.raw.query("SELECT * FROM review_inflight").all()).toHaveLength(0);
  });

  test("a zero or negative TTL is refused, never an already-expired success", async () => {
    const db = freshDb();
    for (const ttlSeconds of [0, -1, -600]) {
      expect(await acquireInflight(db, KEY, { ...OPTS, ttlSeconds })).toMatchObject({
        ok: false,
        reason: "error",
        cause: { kind: "fault" },
      });
    }
    expect(db.raw.query("SELECT * FROM review_inflight").all()).toHaveLength(0);
  });

  test("owner/repo case does not split or evade the per-PR lock", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, { ...KEY, owner: "Acme", repo: "Widgets" }, OPTS)).toEqual({
      ok: true,
    });
    expect(
      await acquireInflight(db, { ...KEY, owner: "acme", repo: "widgets" }, { ...OPTS, attemptId: "attempt-2" }),
    ).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: false,
      heldGeneration: null,
    });
    const rows = db.raw.query("SELECT * FROM review_inflight").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.owner).toBe("acme");
    await releaseInflight(db, { ...KEY, owner: "ACME", repo: "WIDGETS" }, OPTS.attemptId);
    expect(db.raw.query("SELECT * FROM review_inflight").all()).toHaveLength(0);
  });
});

const ISO_T0 = new Date(T0).toISOString();
const ISO_LATER = new Date(T0 + 60_000).toISOString();

/**
 * A test-only D1 seam: it fires the concurrent Check transition AFTER a
 * positive proof read (or, for an implementation that does not read inside
 * admission, immediately before the conflict update) and records that it
 * fired. Production never sees it.
 */
function raceAdmission(db: TestD1, flip: () => void): { db: D1Like; fired: () => boolean } {
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    flip();
  };
  const read = (stmt: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => read(stmt.bind(...values)),
    first: async <T = Record<string, unknown>>() => {
      const row = await stmt.first<T>();
      if (row !== null) fire();
      return row;
    },
    all: <T = Record<string, unknown>>() => stmt.all<T>(),
    run: <T = Record<string, unknown>>() => stmt.run<T>(),
  });
  const write = (stmt: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => write(stmt.bind(...values)),
    first: <T = Record<string, unknown>>() => stmt.first<T>(),
    all: <T = Record<string, unknown>>() => stmt.all<T>(),
    run: async <T = Record<string, unknown>>() => {
      fire();
      return stmt.run<T>();
    },
  });
  return {
    db: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        // The conflict update embeds the same handoff fragment, so the write
        // must be recognised first; only a SELECT is a proof read.
        if (sql.includes("INSERT INTO review_inflight")) return write(stmt);
        if (sql.trimStart().startsWith("SELECT") && sql.includes("review_attempt_handoffs")) return read(stmt);
        return stmt;
      },
      batch: (statements) => db.batch(statements),
    },
    fired: () => fired,
  };
}

function inflightAttemptIds(db: TestD1): string[] {
  return (
    db.raw.query("SELECT attempt_id FROM review_inflight ORDER BY rowid").all() as Array<{ attempt_id: string }>
  ).map((row) => row.attempt_id);
}

/**
 * The post-deadline fixture: one prior attempt with a frozen deadline, a
 * `launched` row on that attempt's Check pair, a terminal Check, and a live
 * guard row the prior attempt holds.
 */
async function seedHardStopFixture(
  db: TestD1,
  {
    deadlineMs = T0 - 60_000,
    terminalMs = T0,
    recoveryState = "done",
    revoked = true,
  }: {
    deadlineMs?: number | null;
    terminalMs?: number | null;
    recoveryState?: string;
    revoked?: boolean;
  } = {},
): Promise<{ attemptId: string }> {
  const { attempt } = await claim(db);
  const attemptId = attempt.identity.attemptId;
  const identity = db.raw
    .query("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
    .get(attemptId) as { attempt_key: string; generation: number };
  db.raw
    .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = ? WHERE id = ?")
    .run(terminalMs, recoveryState, attemptId);
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, deadline_ms)
       VALUES (?, ?, '{}', 'created', ?, ?, ?)`,
    )
    .run(`prior-${attemptId}`, attemptId, T0 - 1000, T0 - 1000, deadlineMs);
  db.raw
    .prepare(
      `INSERT INTO review_launches
         (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms, sandbox_id, activated_ms, revoked_ms)
       VALUES (?, ?, ?, 'launched', ?, ?, ?, ?, ?)`,
    )
    .run(
      attemptId,
      identity.attempt_key,
      identity.generation,
      T0 - 1000,
      T0 - 900,
      `review-${attemptId}`,
      T0 - 800,
      revoked ? T0 - 700 : null,
    );
  expect(await acquireInflight(db, KEY, { ...OPTS, attemptId, ttlSeconds: 600, now: ISO_T0 })).toEqual({ ok: true });
  return { attemptId };
}

async function acquireSuccessor(db: D1Like, attemptId: string, now = ISO_LATER) {
  return acquireInflight(db, KEY, {
    ...OPTS,
    attemptId: "attempt-successor",
    ttlSeconds: 60,
    now,
    priorStopped: { attemptId },
  });
}

function seedHolderHandoff(db: TestD1, attemptId: string, payload: Record<string, unknown>): void {
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, ?, 'created', ?, ?)`,
    )
    .run(`delivery-${attemptId}`, attemptId, JSON.stringify(payload), T0, T0);
}

describe("generation takeover", () => {
  test("a newer generation takes the row over from an older holder", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    seedHolderHandoff(db, "attempt-1", { generation: 1 });

    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2", generation: 2 })).toEqual({
      ok: true,
    });
    expect(inflightAttemptIds(db)).toEqual(["attempt-2"]);
  });

  test("an older generation is refused pr-held with the holder's generation", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    seedHolderHandoff(db, "attempt-1", { generation: 2 });

    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2", generation: 1 })).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: false,
      heldGeneration: 2,
    });
    expect(inflightAttemptIds(db)).toEqual(["attempt-1"]);
  });

  test("a holder whose handoff carries no integer generation keeps the stop-proof rule", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    seedHolderHandoff(db, "attempt-1", {});

    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2", generation: 2 })).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: false,
      heldGeneration: null,
    });
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET payload_json = ? WHERE attempt_id = ?")
      .run(JSON.stringify({ generation: "2" }), "attempt-1");
    expect(
      await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2", generation: 2 }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldGeneration: null });

    expect(
      await acquireInflight(db, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        generation: 2,
        now: "2026-11-03T00:12:00Z",
      }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldExpired: true, heldGeneration: null });
    expect(inflightAttemptIds(db)).toEqual(["attempt-1"]);
  });

  test("workspaceCushion admits an older-generation takeover at the workspace cap", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, KEY, { ...OPTS, workspaceCap: 1 })).toEqual({ ok: true });
    seedHolderHandoff(db, "attempt-1", { generation: 1 });

    expect(
      await acquireInflight(db, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        workspaceCap: 1,
        generation: 2,
        workspaceCushion: 1,
      }),
    ).toEqual({ ok: true });
    expect(inflightAttemptIds(db)).toEqual(["attempt-2"]);

    const noCushion = freshDb();
    expect(await acquireInflight(noCushion, KEY, { ...OPTS, workspaceCap: 1 })).toEqual({ ok: true });
    seedHolderHandoff(noCushion, "attempt-1", { generation: 1 });
    expect(
      await acquireInflight(noCushion, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        workspaceCap: 1,
        generation: 2,
      }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldGeneration: 1 });
    expect(inflightAttemptIds(noCushion)).toEqual(["attempt-1"]);
  });

  test("workspaceCushion never admits when the holder is not an older generation", async () => {
    const db = freshDb();
    expect(await acquireInflight(db, otherPr(8), { ...OPTS, workspaceCap: 1 })).toEqual({ ok: true });
    seedHolderHandoff(db, "attempt-1", { generation: 1 });

    expect(
      await acquireInflight(db, KEY, {
        ...OPTS,
        attemptId: "attempt-9",
        workspaceCap: 1,
        generation: 2,
        workspaceCushion: 1,
      }),
    ).toEqual({ ok: false, reason: "workspace-cap" });

    const sameGeneration = freshDb();
    expect(await acquireInflight(sameGeneration, KEY, { ...OPTS, workspaceCap: 1 })).toEqual({ ok: true });
    seedHolderHandoff(sameGeneration, "attempt-1", { generation: 2 });
    expect(
      await acquireInflight(sameGeneration, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        workspaceCap: 1,
        generation: 2,
        workspaceCushion: 1,
      }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldGeneration: 2 });
  });
});

describe("post-deadline succession", () => {
  test("a revoked launch with the hard-stop proof is replaced before the guard expires", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db);
    expect(await readAttemptCheckProof(db, attemptId)).toBe("remote-observed");

    expect(await acquireSuccessor(db, attemptId)).toEqual({ ok: true });
    expect(inflightAttemptIds(db)).toEqual(["attempt-successor"]);
  });

  test("no handoff row leaves the unexpired row guarded", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db);
    db.raw.prepare("DELETE FROM review_attempt_handoffs WHERE attempt_id = ?").run(attemptId);

    expect(await acquireSuccessor(db, attemptId)).toMatchObject({
      ok: false,
      reason: "pr-held",
      heldAttemptId: attemptId,
      heldExpired: false,
      heldGeneration: null,
    });
    expect(inflightAttemptIds(db)).toEqual([attemptId]);
  });

  test("an unanchored deadline leaves the row guarded", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db, { deadlineMs: null });

    expect(await acquireSuccessor(db, attemptId)).toMatchObject({ ok: false, reason: "pr-held", heldExpired: false });
    expect(inflightAttemptIds(db)).toEqual([attemptId]);
  });

  test("a non-terminal Check leaves the row guarded", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db, { terminalMs: null });

    expect(await readAttemptCheckProof(db, attemptId)).toBe("absent");
    expect(await acquireSuccessor(db, attemptId)).toMatchObject({ ok: false, reason: "pr-held", heldExpired: false });
    expect(inflightAttemptIds(db)).toEqual([attemptId]);
  });

  test("a locally abandoned Check leaves the row guarded", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db, { recoveryState: "local-error" });

    expect(await readAttemptCheckProof(db, attemptId)).toBe("local-abandoned");
    expect(await acquireSuccessor(db, attemptId)).toMatchObject({ ok: false, reason: "pr-held", heldExpired: false });
    expect(inflightAttemptIds(db)).toEqual([attemptId]);
  });

  test("the proof is re-read at the write: a Check moving to pending after a positive read refuses the takeover", async () => {
    const control = seededDb();
    const controlPrior = await seedHardStopFixture(control);
    expect(await readAttemptCheckProof(control, controlPrior.attemptId)).toBe("remote-observed");
    expect(await acquireSuccessor(control, controlPrior.attemptId)).toEqual({ ok: true });

    const raced = seededDb();
    const { attemptId } = await seedHardStopFixture(raced);
    expect(await readAttemptCheckProof(raced, attemptId)).toBe("remote-observed");
    let flips = 0;
    const seam = raceAdmission(raced, () => {
      flips += 1;
      raced.raw.prepare("UPDATE review_checks SET recovery_state = 'pending' WHERE id = ?").run(attemptId);
    });

    expect(await acquireSuccessor(seam.db, attemptId)).toMatchObject({
      ok: false,
      reason: "pr-held",
      heldAttemptId: attemptId,
      heldExpired: false,
    });
    expect(seam.fired()).toBe(true);
    expect(flips).toBe(1);
    expect(inflightAttemptIds(raced)).toEqual([attemptId]);
  });

  test("the proof is re-read at the write: a deadline moving to the future refuses the takeover", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db);
    let flips = 0;
    const seam = raceAdmission(db, () => {
      flips += 1;
      db.raw
        .prepare("UPDATE review_attempt_handoffs SET deadline_ms = ? WHERE attempt_id = ?")
        .run(T0 + 3_600_000, attemptId);
    });

    expect(await readPriorHardStop(seam.db, attemptId, T0 + 60_000)).toBe(true);
    expect(seam.fired()).toBe(true);
    expect(await acquireSuccessor(seam.db, attemptId)).toMatchObject({
      ok: false,
      reason: "pr-held",
      heldAttemptId: attemptId,
      heldExpired: false,
    });
    expect(flips).toBe(1);
    expect(inflightAttemptIds(db)).toEqual([attemptId]);
  });

  test("settlement and succession accept exactly the same Check states (I-000888)", async () => {
    // A proof-policy change must reach BOTH readers or neither: the succession
    // fragment is the settlement fragment with the outer alias substituted, and
    // the classifier accepts the same recovery-state set. Asserted over every
    // state the column admits, so a one-sided edit turns this red.
    const allStates = ["pending", "done", "remote-unconfirmed", "local-error", "suspended"];
    const succession = priorHardStopSql("r", "?2");
    const settlement = remoteObservedCheckPairSql("review_attempt_handoffs");
    // The succession fragment is exactly the settlement one under its own alias.
    expect(succession).toContain(settlement.replaceAll("review_attempt_handoffs", "r"));
    const accepted: readonly string[] = REMOTE_OBSERVED_RECOVERY_STATES;
    for (const state of allStates) {
      expect(settlement.includes(`'${state}'`), state).toBe(accepted.includes(state));
    }

    // The classifier is the third reader of the same set: drive a real row
    // through each state, with a terminal Check, and compare its answer.
    for (const state of allStates) {
      const db = seededDb();
      const { attemptId } = await seedHardStopFixture(db, { recoveryState: state });
      const proof = await readAttemptCheckProof(db, attemptId);
      expect(proof === "remote-observed", state).toBe(accepted.includes(state));
    }
  });

  test("an expired guard does not admit on a future deadline", async () => {
    const db = seededDb();
    const { attemptId } = await seedHardStopFixture(db, { deadlineMs: T0 + 3_600_000 });
    expect(await readPriorHardStop(db, attemptId, T0 + 700_000)).toBe(false);

    expect(await acquireSuccessor(db, attemptId, new Date(T0 + 700_000).toISOString())).toMatchObject({
      ok: false,
      reason: "pr-held",
      heldAttemptId: attemptId,
      heldExpired: true,
    });
    expect(inflightAttemptIds(db)).toEqual([attemptId]);
  });
});
