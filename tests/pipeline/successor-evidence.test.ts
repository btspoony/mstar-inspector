import { describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import {
  acquireInflight,
  type AcquireInflightOptions,
  type InflightKey,
} from "../../src/store/inflight-store";
import { CHECK_NAME, attachCheckRunId, setCheckCreateState, setCheckDesired } from "../../src/store/review-checks";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withFrozenClock } from "../helpers/clock";
import { VALID_OUTPUT, createSeededTestD1 } from "../helpers/consumer-fixtures";
import { createConsumerHarness, makePayload, type ConsumerHarness } from "../helpers/consumer-harness";
import {
  CLAIM_AT,
  EXPIRED_DEADLINE,
  OFFLINE_FETCH,
  T0,
  claim,
  rawRow,
  remoteFor,
  run,
  scriptedCredentials,
  seededDb,
  type AdapterScript,
} from "../worker/helpers/check-reconcile";
import { readAttemptCheckProof } from "../../src/store/review-route-store";
import { readAttemptEvents } from "../../src/store/attempt-log-store";
import { deliveryKeyOf } from "../../src/store/review-route-store";
import { REVIEW_LEVEL_KEY } from "../../src/dashboard/runtime-config-store";

const { createReviewConsumer, priorAttemptStopEvidence } = await import("../../src/pipeline/consumer");
const { attemptSandboxId, markAttemptRevoked, readAttemptActivation, reviewAttemptSandbox } = await import(
  "../../src/pipeline/review-attempt",
);
const { SandboxV1 } = await import("../../src/pipeline/sandbox");
const { shellCommand } = await import("../../src/pipeline/shell-command");
const { recordTerminalDispatch } = await import("../../src/store/review-checks");

const KEY: InflightKey = {
  installation_id: 42,
  owner: "acme",
  repo: "widgets",
  pr_number: 7,
  workspace_id: "ws_1",
};

const SHA = "0123456789abcdef0123456789abcdef01234567";
const LATER = "2026-11-03T00:02:00Z";

function otherPr(prNumber: number): InflightKey {
  return { ...KEY, pr_number: prNumber };
}

const OPTS: AcquireInflightOptions = {
  systemCap: 32,
  workspaceCap: 16,
  attemptId: "attempt-1",
  ttlSeconds: 60,
  headSha: SHA,
  now: "2026-11-03T00:00:00Z",
};


function rowsOf(db: TestD1): string[] {
  const rows = db.raw.query("SELECT attempt_id FROM review_inflight ORDER BY rowid").all() as Array<{
    attempt_id: string;
  }>;
  return rows.map((row) => row.attempt_id);
}

describe("§7.9 the successor transition", () => {
  test("expiry alone refuses: the lapsed lease is a fence, not a stopped executor", async () => {
    const db = createMigratedTestD1();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    expect(await acquireInflight(db, KEY, { ...OPTS, attemptId: "attempt-2", now: LATER })).toEqual({
      ok: false,
      reason: "pr-held",
      heldHeadSha: SHA,
      heldAttemptId: "attempt-1",
      heldExpired: true,
    });
    expect(rowsOf(db)).toEqual(["attempt-1"]);
  });

  test("a confirmed stop plus the expired fence reassigns the PR and the slot", async () => {
    const db = createMigratedTestD1();
    seedPaidAttempt(db, "attempt-1");
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    const newerSha = "fedcba9876543210fedcba9876543210fedcba98";
    expect(await markAttemptRevoked(db, "attempt-1", 5)).toBe(true);
    expect(
      await acquireInflight(db, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        headSha: newerSha,
        now: LATER,
        priorStopped: { attemptId: "attempt-1" },
      }),
    ).toEqual({ ok: true });
    expect(rowsOf(db)).toEqual(["attempt-2"]);
    const [row] = db.raw
      .query("SELECT head_sha FROM review_inflight")
      .all() as Array<{ head_sha: string }>;
    expect(row!.head_sha).toBe(newerSha);
    expect(revokedAtOf(db, "attempt-1")).not.toBeNull();
  });

  test("an observation taken for another attempt never replaces this one", async () => {
    const db = createMigratedTestD1();
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    expect(
      await acquireInflight(db, KEY, {
        ...OPTS,
        attemptId: "attempt-2",
        now: LATER,
        priorStopped: { attemptId: "attempt-0" },
      }),
    ).toMatchObject({ ok: false, reason: "pr-held", heldAttemptId: "attempt-1" });
    expect(rowsOf(db)).toEqual(["attempt-1"]);
  });

  test("the successor's two facts: win the activation claim, or that container answers not-running", async () => {
    const asked: string[] = [];
    const getSandboxDouble = (answer: (() => Promise<{ revoked: boolean; running: boolean }>) | undefined) =>
      async (_binding: unknown, id: string) => {
        asked.push(id);
        const sandbox: Record<string, unknown> = {
          runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          claimMarker: async () => "written",
          runMarked: async () => ({ kind: "unknown" }),
          destroyMarked: async () => "unknown",
          destroy: async () => {},
        };
        if (answer !== undefined) sandbox.revoke = answer;
        return sandbox as never;
      };

    const empty = createMigratedTestD1();
    expect(await priorAttemptStopEvidence(empty, getSandboxDouble(async () => ({ revoked: true, running: false })), {}, "attempt-1")).toBe(
      "no-container",
    );
    expect(asked).toEqual([]);
    expect(await readAttemptActivation(empty, "attempt-1")).toEqual({
      sandboxId: attemptSandboxId("attempt-1"),
      activated: false,
      revoked: true,
    });

    const db = createMigratedTestD1();
    seedUnactivatedAttempt(db, "attempt-2");
    expect(await priorAttemptStopEvidence(db, getSandboxDouble(async () => ({ revoked: true, running: false })), {}, "attempt-2")).toBe(
      "no-container",
    );

    seedProvisionedAttempt(db, "attempt-1", "review-minted-by-the-claim");
    expect(await priorAttemptStopEvidence(db, getSandboxDouble(async () => ({ revoked: true, running: false })), {}, "attempt-1")).toBe("revoked");
    expect(asked).toEqual(["review-minted-by-the-claim"]);
    expect((await readAttemptActivation(db, "attempt-1"))?.revoked).toBe(true);

    seedProvisionedAttempt(db, "attempt-3");
    expect(await priorAttemptStopEvidence(db, getSandboxDouble(async () => ({ revoked: false, running: true })), {}, "attempt-3")).toBe(
      "running",
    );
    expect((await readAttemptActivation(db, "attempt-3"))?.revoked).toBe(false);

    seedProvisionedAttempt(db, "attempt-4");
    expect(
      await priorAttemptStopEvidence(
        db,
        getSandboxDouble(async () => {
          throw new Error("the revocation write failed");
        }),
        {},
        "attempt-4",
      ),
    ).toBe("unavailable");
    expect(await priorAttemptStopEvidence(db, getSandboxDouble(undefined), {}, "attempt-4")).toBe("unavailable");
    db.raw.prepare("UPDATE review_launches SET sandbox_id = NULL WHERE attempt_id = ?").run("attempt-4");
    expect(
      await priorAttemptStopEvidence(db, getSandboxDouble(async () => ({ revoked: true, running: false })), {}, "attempt-4"),
    ).toBe("unavailable");
  });

  test("no start path can obtain a handle without winning the activation", async () => {
    const addressed: string[] = [];
    const getSandbox = async (_binding: unknown, id: string) => {
      addressed.push(id);
      return { revoke: async () => ({ revoked: true, running: false }) } as never;
    };
    const db = createMigratedTestD1();
    const deps = { env: { SANDBOX: {}, DB: db }, getSandbox };

    await expect(reviewAttemptSandbox(deps, "attempt-1")).rejects.toThrow(/activation/);
    expect(addressed).toEqual([]);

    seedUnactivatedAttempt(db, "attempt-2");
    await expect(reviewAttemptSandbox(deps, "attempt-2")).rejects.toThrow(/activation/);

    seedProvisionedAttempt(db, "attempt-3");
    await claimUnactivatedAttemptFor(db, "attempt-3");
    await expect(reviewAttemptSandbox(deps, "attempt-3")).rejects.toThrow(/revoked/);

    seedProvisionedAttempt(db, "attempt-4", "review-minted-by-the-claim");
    await reviewAttemptSandbox(deps, "attempt-4");
    expect(addressed).toEqual(["review-minted-by-the-claim"]);
  });

  test("a provisioned, unobserved attempt holds its slot — `provisioned` is not free", async () => {
    const db = createMigratedTestD1();
    seedProvisionedAttempt(db, "attempt-1");
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    expect(
      await acquireInflight(db, otherPr(8), { ...OPTS, attemptId: "attempt-2", systemCap: 1, now: LATER }),
    ).toEqual({ ok: false, reason: "system-cap" });
    db.raw.prepare("UPDATE review_launches SET revoked_ms = ? WHERE attempt_id = ?").run(T0, "attempt-1");
    expect(
      await acquireInflight(db, otherPr(8), { ...OPTS, attemptId: "attempt-2", systemCap: 1, now: LATER }),
    ).toEqual({ ok: true });
  });

  test("capacity counts what may still run: a paid, unrevoked attempt holds its slot", async () => {
    const db = createMigratedTestD1();
    seedPaidAttempt(db, "attempt-1");
    expect(await acquireInflight(db, KEY, OPTS)).toEqual({ ok: true });
    expect(
      await acquireInflight(db, otherPr(8), { ...OPTS, attemptId: "attempt-2", systemCap: 1, now: LATER }),
    ).toEqual({ ok: false, reason: "system-cap" });
    db.raw.prepare("UPDATE review_launches SET revoked_ms = ? WHERE attempt_id = ?").run(T0, "attempt-1");
    expect(
      await acquireInflight(db, otherPr(8), { ...OPTS, attemptId: "attempt-2", systemCap: 1, now: LATER }),
    ).toEqual({ ok: true });
  });

  test("a live container is left alone; a stopped one is revoked and can never start again", async () => {
    const contexts: Array<{ started: unknown[] }> = [];
    const container = (running: boolean) => {
      const state = { running };
      const started: unknown[] = [];
      contexts.push({ started });
      return {
        get running() {
          return state.running;
        },
        images: { sandbox: "img" },
        start: (opts: unknown) => {
          started.push(opts);
          state.running = true;
        },
        setInactivityTimeout: async () => {},
        exec: async () => {
          throw new Error("no exec in this double");
        },
        destroy: async () => {
          state.running = false;
        },
      };
    };
    const sandboxFor = (running: boolean) => {
      const durable = new Map<string, unknown>();
      const ctx = {
        container: container(running),
        storage: {
          get: async (key: string) => durable.get(key),
          put: async (key: string, value: unknown) => void durable.set(key, value),
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => await fn(),
      };
      return new (SandboxV1 as unknown as new (ctx: unknown, env: unknown) => {
        revoke: () => Promise<{ revoked: boolean; running: boolean }>;
        runCommand: (cmd: unknown) => Promise<unknown>;
      })(ctx, {});
    };

    expect(await sandboxFor(true).revoke()).toEqual({ revoked: false, running: true });

    const sandbox = sandboxFor(false);
    expect(await sandbox.revoke()).toEqual({ revoked: true, running: false });
    await expect(sandbox.runCommand(shellCommand("true"))).rejects.toThrow(/revoked/);
    expect(contexts.at(-1)!.started).toHaveLength(0);
  });
});

describe("§7.9 an already-issued request is reconciled, never resent", () => {
  test("a fresh claim reads the owned run back and sends no second terminal update", async () => {
    const db = seededDb();
    const { attempt, lease } = await claim(db);
    const attemptId = attempt.identity.attemptId;
    await setCheckCreateState(db, attemptId, lease, "sending", undefined, CLAIM_AT);
    expect(await attachCheckRunId(db, attemptId, lease, 4242, CLAIM_AT)).toBe(true);
    const frozenText = "the frozen failure text";
    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        { desired: "failure", title: CHECK_NAME, summary: frozenText },
        null,
        CLAIM_AT,
      ),
    ).toBe(true);
    expect(await recordTerminalDispatch(db, attemptId, lease, CLAIM_AT)).toBe(true);

    const sent: string[] = [];
    const script: AdapterScript = {
      fetch: async (identity) => ({
        kind: "found",
        remote: remoteFor(identity, { id: 4242, status: "completed", conclusion: "failure", summary: frozenText }),
      }),
      complete: async () => {
        sent.push("update");
        return { kind: "unavailable", reason: "a second terminal update was sent", requests: 1 };
      },
    };
    const summary = await run(db, {
      now: () => T0,
      credentials: scriptedCredentials(db, script),
      fetchImpl: OFFLINE_FETCH,
    });

    expect(sent).toHaveLength(0);
    expect(summary.completed).toBe(1);
    const row = await rawRow(db, attemptId);
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
    expect(row.holder).toBe("check-reconcile");
    expect(Number(row.lease_epoch)).toBe(lease.epoch + 1);
    expect(EXPIRED_DEADLINE).toBeLessThan(T0);
  });
});

const PRIOR_KEY: InflightKey = {
  installation_id: 123,
  owner: "acme",
  repo: "widgets",
  pr_number: 42,
  workspace_id: "default",
};

function seedProvisionedAttempt(db: TestD1, attemptId: string, sandboxId = attemptSandboxId(attemptId)): void {
  db.raw
    .prepare(
      `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, sandbox_id, activated_ms)
       VALUES (?, 'provisioned', ?, ?, ?)`,
    )
    .run(attemptId, 1, sandboxId, 2);
}

function seedUnactivatedAttempt(db: TestD1, attemptId: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, abandoned_at_ms, sandbox_id)
       VALUES (?, 'abandoned', 1, 2, ?)`,
    )
    .run(attemptId, attemptSandboxId(attemptId));
}

async function claimUnactivatedAttemptFor(db: TestD1, attemptId: string): Promise<void> {
  db.raw.prepare("UPDATE review_launches SET revoked_ms = 3 WHERE attempt_id = ?").run(attemptId);
}

function seedPaidAttempt(db: TestD1, attemptId: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_launches
         (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome, sandbox_id, activated_ms)
       VALUES (?, 'persisted', ?, ?, ?, '{}', 'persisted', ?, ?)`,
    )
    .run(attemptId, 1, 2, 3, attemptSandboxId(attemptId), 1);
}

function revokedAtOf(db: TestD1, attemptId: string): number | null {
  const row = db.raw
    .prepare("SELECT revoked_ms FROM review_launches WHERE attempt_id = ?")
    .get(attemptId) as { revoked_ms: number | null } | undefined;
  return row?.revoked_ms ?? null;
}

async function seedPriorRow(db: TestD1, { activated = true }: { activated?: boolean } = {}): Promise<void> {
  if (activated) seedProvisionedAttempt(db, "attempt-prior");
  expect(
    await acquireInflight(db, PRIOR_KEY, {
      systemCap: 32,
      workspaceCap: 16,
      attemptId: "attempt-prior",
      ttlSeconds: 60,
      headSha: null,
      now: "2020-01-01T00:00:00.000Z",
    }),
  ).toEqual({ ok: true });
}

describe("§7.9 admission is the successor's one gate", () => {
  test("a successor that loses to an activation leaves the PR with its holder", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    await seedPriorRow(db);
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox: async () => ({ ...h.fakeSandbox, revoke: async () => ({ revoked: false, running: true }) }),
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(rowsOf(db)).toEqual(["attempt-prior"]);
    expect(h.sandbox.calls).toHaveLength(0);
    expect(h.commenterCalls).toHaveLength(0);
    expect(h.messageRetryCalls).toEqual([{ attempts: 1, delaySeconds: 60 }]);
    const refusal = h.logLines.find((line) => line.fields.event === "review_succession_refused");
    expect(refusal?.fields.prior_attempt_id).toBe("attempt-prior");
    expect(refusal?.fields.succession).toBe("running");
    expect(revokedAtOf(db, "attempt-prior")).toBeNull();
  });

  test("a successor that wins the claim takes over an attempt that never activated", async () => {
    const h = createConsumerHarness();
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    await seedPriorRow(db, { activated: false });
    const addressed: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox: async (_binding: unknown, id: string) => {
        addressed.push(id);
        if (id === attemptSandboxId("attempt-prior")) throw new Error("that attempt never activated");
        return h.fakeSandbox;
      },
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(addressed).not.toContain(attemptSandboxId("attempt-prior"));
    expect(h.commenterCalls.length).toBeGreaterThan(0);
    expect(h.messageRetryCalls).toHaveLength(0);
    const row = db.raw
      .prepare("SELECT state, activated_ms, revoked_ms FROM review_launches WHERE attempt_id = ?")
      .get("attempt-prior") as { state: string; activated_ms: number | null; revoked_ms: number | null };
    expect(row.state).toBe("abandoned");
    expect(row.activated_ms).toBeNull();
    expect(row.revoked_ms).not.toBeNull();
  });

  test("a failed revoke does not proceed: the PR stays with its holder", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    await seedPriorRow(db);
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox: async () => ({
        ...h.fakeSandbox,
        revoke: async () => {
          throw new Error("the revocation write failed");
        },
      }),
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(rowsOf(db)).toEqual(["attempt-prior"]);
    expect(revokedAtOf(db, "attempt-prior")).toBeNull();
    expect(h.sandbox.calls).toHaveLength(0);
    const refusal = h.logLines.find((line) => line.fields.event === "review_succession_refused");
    expect(refusal?.fields.succession).toBe("unavailable");
  });

  test("the prior attempt's stopped sandbox admits the successor and the review runs", async () => {
    const h = createConsumerHarness();
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const db = await createSeededTestD1();
    await seedPriorRow(db);
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox: async () => ({ ...h.fakeSandbox, revoke: async () => ({ revoked: true, running: false }) }),
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(h.sandbox.calls.length).toBeGreaterThan(0);
    expect(h.commenterCalls.length).toBeGreaterThan(0);
    expect(h.messageRetryCalls).toHaveLength(0);
    expect(h.logLines.some((line) => line.fields.event === "review_succession_refused")).toBe(false);
    expect(revokedAtOf(db, "attempt-prior")).not.toBeNull();
  });
});

type PostDeadlinePrior = { attemptId: string; sandboxId: string };

/**
 * One attempt with a frozen deadline, a terminal Check on its frozen pair, and
 * the activation row the probe reads. `activated: false` models an attempt that
 * never created a container.
 */
async function seedHardStopAttempt(
  db: TestD1,
  { deadlineMs, activated = true }: { deadlineMs: number | null; activated?: boolean },
): Promise<PostDeadlinePrior> {
  const { attempt } = await claim(db);
  const attemptId = attempt.identity.attemptId;
  const identity = db.raw
    .query("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
    .get(attemptId) as { attempt_key: string; generation: number };
  db.raw
    .prepare("UPDATE review_checks SET terminal_ms = ?, recovery_state = 'done' WHERE id = ?")
    .run(T0, attemptId);
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, deadline_ms)
       VALUES (?, ?, '{}', 'created', ?, ?, ?)`,
    )
    .run(`prior-${attemptId}`, attemptId, T0 - 1000, T0 - 1000, deadlineMs);
  const sandboxId = attemptSandboxId(attemptId);
  db.raw
    .prepare(
      `INSERT INTO review_launches
         (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms, sandbox_id, activated_ms)
       VALUES (?, ?, ?, 'launched', ?, ?, ?, ?)`,
    )
    .run(
      attemptId,
      identity.attempt_key,
      identity.generation,
      T0 - 1000,
      T0 - 900,
      sandboxId,
      activated ? T0 - 800 : null,
    );
  return { attemptId, sandboxId };
}

/**
 * The post-deadline fixture: a hard-stopped attempt plus the live guard row it
 * still holds, so only the hard-stop proof can make the probe due.
 */
async function seedPostDeadlinePrior(
  db: TestD1,
  { deadlineMs, activated }: { deadlineMs: number | null; activated?: boolean },
): Promise<PostDeadlinePrior> {
  const prior = await seedHardStopAttempt(db, { deadlineMs, activated });
  expect(
    await acquireInflight(db, PRIOR_KEY, {
      systemCap: 32,
      workspaceCap: 16,
      attemptId: prior.attemptId,
      ttlSeconds: 1_320,
      headSha: SHA,
      now: new Date().toISOString(),
    }),
  ).toEqual({ ok: true });
  expect(await readAttemptCheckProof(db, prior.attemptId)).toBe("remote-observed");
  return prior;
}

function probeDouble(
  h: ConsumerHarness,
  revoke: () => Promise<{ revoked: boolean; running: boolean }>,
) {
  const addressed: string[] = [];
  const getSandbox = async (_binding: unknown, id: string) => {
    addressed.push(id);
    return { ...h.fakeSandbox, revoke } as never;
  };
  return { addressed, getSandbox };
}

/**
 * Advance the frozen clock once the INITIAL admission write completes, so a
 * deadline that passes inside that round trip is deterministic.
 */
function dbCrossingDeadlineOnAdmission(db: TestD1, advance: () => void): D1Like {
  let armed = true;
  const handle: D1Like = {
    batch: (statements) => db.batch(statements),
    prepare(query: string) {
      const statement = db.prepare(query);
      if (!armed || !query.includes("INSERT INTO review_inflight")) return statement;
      const wrapped: D1StatementLike = {
        ...statement,
        async run<T = Record<string, unknown>>() {
          armed = false;
          const result = await statement.run<T>();
          advance();
          return result;
        },
      };
      return wrapped;
    },
  };
  return handle;
}

describe("§7.9 a paid unknown attempt is probed after its frozen deadline", () => {
  test("the container proves the stop: a fresh attempt is started and the inflight row names it", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    const prior = await seedPostDeadlinePrior(db, { deadlineMs: Date.now() - 60_000 });
    const { addressed, getSandbox } = probeDouble(h, async () => ({ revoked: true, running: false }));
    const started: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox,
      startAttempt: async (_deps, ref) => {
        started.push(ref.attemptId);
        return "created";
      },
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(addressed).toEqual([prior.sandboxId]);
    expect(started).toHaveLength(1);
    expect(rowsOf(db)).toEqual([started[0]!]);
    expect(revokedAtOf(db, prior.attemptId)).not.toBeNull();
    expect(h.messageRetryCalls).toHaveLength(0);
  });

  test("a running container keeps the PR, its row and one delayed retry", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    const prior = await seedPostDeadlinePrior(db, { deadlineMs: Date.now() - 60_000 });
    const { addressed, getSandbox } = probeDouble(h, async () => ({ revoked: false, running: true }));
    const started: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox,
      startAttempt: async (_deps, ref) => {
        started.push(ref.attemptId);
        return "created";
      },
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(addressed).toEqual([prior.sandboxId]);
    expect(started).toHaveLength(0);
    expect(rowsOf(db)).toEqual([prior.attemptId]);
    expect(revokedAtOf(db, prior.attemptId)).toBeNull();
    expect(h.messageRetryCalls).toEqual([{ attempts: 1, delaySeconds: 60 }]);
    const refusal = h.logLines.find((line) => line.fields.event === "review_succession_refused");
    expect(refusal?.fields.prior_attempt_id).toBe(prior.attemptId);
    expect(refusal?.fields.succession).toBe("running");
    const probe = db.raw
      .query("SELECT attempt_id, delivery_key, data_json FROM review_attempt_events WHERE event = 'consumer_succession_probed'")
      .get() as { attempt_id: string | null; delivery_key: string; data_json: string };
    expect(probe.attempt_id).toBeNull();
    expect(probe.delivery_key).toBe(deliveryKeyOf(makePayload()));
    expect(JSON.parse(probe.data_json)).toEqual({
      prior_attempt_id: prior.attemptId,
      evidence: "running",
      probe_due: "hard_stop",
    });
  });

  test("a thrown revoke keeps the PR and its row", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    const prior = await seedPostDeadlinePrior(db, { deadlineMs: Date.now() - 60_000 });
    const { addressed, getSandbox } = probeDouble(h, async () => {
      throw new Error("the revocation write failed");
    });
    const started: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox,
      startAttempt: async (_deps, ref) => {
        started.push(ref.attemptId);
        return "created";
      },
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(addressed).toEqual([prior.sandboxId]);
    expect(started).toHaveLength(0);
    expect(rowsOf(db)).toEqual([prior.attemptId]);
    expect(revokedAtOf(db, prior.attemptId)).toBeNull();
    expect(h.messageRetryCalls).toEqual([{ attempts: 1, delaySeconds: 60 }]);
    const refusal = h.logLines.find((line) => line.fields.event === "review_succession_refused");
    expect(refusal?.fields.succession).toBe("unavailable");
  });

  test("a delivery before the frozen deadline probes nothing", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    const prior = await seedPostDeadlinePrior(db, { deadlineMs: Date.now() + 3_600_000 });
    // Another attempt's elapsed deadline must never authorize this attempt's
    // probe: a shadowed handoff alias would make that read answer true.
    await seedHardStopAttempt(db, { deadlineMs: Date.now() - 3_600_000 });
    const { addressed, getSandbox } = probeDouble(h, async () => {
      throw new Error("a pre-deadline delivery must not address the container");
    });
    const started: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox,
      startAttempt: async (_deps, ref) => {
        started.push(ref.attemptId);
        return "created";
      },
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(addressed).toEqual([]);
    expect(started).toHaveLength(0);
    expect(rowsOf(db)).toEqual([prior.attemptId]);
    expect(h.messageRetryCalls).toEqual([{ attempts: 1, delaySeconds: 60 }]);
    expect(h.logLines.some((line) => line.fields.event === "review_succession_refused")).toBe(false);
  });

  test("an attempt that never activated is claimed without addressing a container", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    const prior = await seedPostDeadlinePrior(db, { deadlineMs: Date.now() - 60_000, activated: false });
    const { addressed, getSandbox } = probeDouble(h, async () => {
      throw new Error("that attempt never activated a container");
    });
    const started: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      getSandbox,
      startAttempt: async (_deps, ref) => {
        started.push(ref.attemptId);
        return "created";
      },
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    expect(addressed).toEqual([]);
    expect(started).toHaveLength(1);
    expect(rowsOf(db)).toEqual([started[0]!]);
    expect(revokedAtOf(db, prior.attemptId)).not.toBeNull();
    expect(h.messageRetryCalls).toHaveLength(0);
  });

  test("a deadline crossed during the initial admission still takes over in that delivery", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();

    await withFrozenClock(async (clock) => {
      // The deadline is 1ms out at admission and elapsed by the probe: the
      // write must reuse the probe's sample, not the pre-admission one.
      const prior = await seedPostDeadlinePrior(db, { deadlineMs: clock.now + 1 });
      const { addressed, getSandbox } = probeDouble(h, async () => ({ revoked: true, running: false }));
      const started: string[] = [];
      const consumer = createReviewConsumer(
        await h.makeEnv({
          DB: dbCrossingDeadlineOnAdmission(db, () => {
            clock.now += 1;
          }) as never,
        }),
        h.testLog,
        {
          ...h.overrides,
          getSandbox,
          startAttempt: async (_deps, ref) => {
            started.push(ref.attemptId);
            return "created";
          },
        },
      );

      await consumer(h.makeBatch(makePayload()));

      expect(addressed).toEqual([prior.sandboxId]);
      expect(started).toHaveLength(1);
      expect(rowsOf(db)).toEqual([started[0]!]);
      expect(revokedAtOf(db, prior.attemptId)).not.toBeNull();
      expect(h.messageRetryCalls).toHaveLength(0);
    });
  });
});

describe("attempt-correlated delivery events", () => {
  test("a handoff binds the delivery's earlier events to the attempt and its final outcome follows it", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    const payload = makePayload();
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      startAttempt: async () => {},
    });

    await withFrozenClock(() => consumer(h.makeBatch(payload)));

    expect(h.messageAckCalls).toHaveLength(1);
    const handoff = db.raw
      .query("SELECT attempt_id FROM review_attempt_handoffs WHERE delivery_key = ?")
      .get(deliveryKeyOf(payload)) as { attempt_id: string } | undefined;
    expect(handoff).toBeDefined();
    const events = await readAttemptEvents(db, handoff!.attempt_id);
    const eventsOf = (name: string) => events.filter((event) => event.event === name);

    expect(eventsOf("consumer_handoff_created")).toHaveLength(1);
    expect(eventsOf("consumer_handoff_created")[0]!.attempt_id).toBe(handoff!.attempt_id);
    // Written before the handoff, bound to the attempt by its backfill.
    expect(eventsOf("consumer_admission_decided")).toHaveLength(1);
    expect(eventsOf("consumer_admission_decided")[0]!.attempt_id).toBe(handoff!.attempt_id);
    expect(eventsOf("consumer_workflow_create")[0]!.data.outcome).toBe("created");
    const finished = eventsOf("consumer_delivery_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.data.kind).toBe("routed");
    expect(finished[0]!.attempt_id).toBeNull();
    expect(finished[0]!.delivery_key).toBe(deliveryKeyOf(payload));
  });

  test("a degraded operator default stores one consumer_settings_degraded", async () => {
    const h = createConsumerHarness();
    const db = await createSeededTestD1();
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, ?, datetime('now'), 'tester')",
      )
      .run(REVIEW_LEVEL_KEY, "sideways");
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      startAttempt: async () => {},
    });

    await withFrozenClock(() => consumer(h.makeBatch(makePayload())));

    const rows = db.raw
      .query("SELECT data_json FROM review_attempt_events WHERE event = 'consumer_settings_degraded'")
      .all() as Array<{ data_json: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.data_json)).toEqual({
      setting: "default_review_level",
      fallback: "default",
    });
  });
});
