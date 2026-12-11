import { describe, expect, test } from "bun:test";
import {
  TERMINAL_FAILURE_TEXT,
  budgetExhaustedSummary,
  createCheckLifecycle,
  decideConclusion,
  terminalFailureSummary,
  type ReviewGate,
} from "../../src/pipeline/checks";
import {
  attachCheckRunId,
  CHECK_LEASE_MS,
  CHECK_NAME,
  claimAttempt,
  getCheckAttempt,
  releaseCheckClaim,
  setCheckCreateState,
  setCheckDesired,
  type CheckConclusion,
  type CheckFailureStatus,
  type Lease,
  type PublicationProof,
  type PublishedReview,
  type Scope,
} from "../../src/store/review-checks";
import { syncSplitPair, createMigratedTestD1, type TestD1 } from "../store/helpers";
import { readKnownStopForCheck, recordKnownStop, type KnownStop } from "../../src/store/review-route-store";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const GITHUB_APP_ID = 1001;
const SCOPE: Scope = { appId: APP_ID, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const T0 = 1_700_000_000_000;
const DEADLINE = T0 + CHECK_LEASE_MS;
const GATE: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };

const APPROVED: readonly CheckFailureStatus[] = [
  "paused",
  "unknown-failure",
  "budget-stop",
  "cap-stop",
  "input-refused",
];

const BUDGET_RECORD = {
  kind: "budget-exhausted" as const,
  cause: "runner-deadline" as const,
  budgetWindow: "runner" as const,
  limitedBy: "tier-ceiling" as const,
  tier: "default" as const,
  budgetMs: 600_000,
  seatsDispatched: 3,
  seatsStopped: 2,
  changedLines: 420,
};

function publication(overrides: Partial<PublicationProof> = {}): PublicationProof {
  return {
    publicationId: "publication-1",
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 1,
    commentId: 7,
    bodySha256: "a".repeat(64),
    confirmedMs: T0,
    ...overrides,
  };
}

function review(verdict: string, scorePct: number | null): PublishedReview {
  return { verdict, scorePct };
}

function seededDb(): TestD1 {
  const db = createMigratedTestD1();
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, ?, 'terminal-status', 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(APP_ID, GITHUB_APP_ID);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  return db;
}

async function claimed(db: TestD1, deliveryId?: string): Promise<{ attemptId: string; lease: Lease }> {
  const result = await claimAttempt(db, {
    scope: SCOPE,
    githubAppId: GITHUB_APP_ID,
    headSha: SHA,
    triggeredBy: "octocat",
    action: "review",
    holder: deliveryId === undefined ? "run-a" : `delivery:${deliveryId}`,
    nowMs: T0,
    executionDeadlineMs: DEADLINE,
    ...(deliveryId === undefined ? {} : { attachDeliveryId: deliveryId }),
  });
  if (result.kind !== "claimed") throw new Error(`fixture: expected a claimed attempt, got ${result.kind}`);
  return { attemptId: result.attempt.identity.attemptId, lease: result.lease };
}

describe("the approved wording set (compass D9)", () => {
  test("exactly five categories, each with its fixed approved text", () => {
    expect(Object.keys(TERMINAL_FAILURE_TEXT).sort()).toEqual([
      "cap-stop",
      "input-refused",
      "paused",
      "unknown-failure",
    ]);
    expect(APPROVED).toHaveLength(5);
    for (const status of APPROVED) {
      const text = terminalFailureSummary(status, BUDGET_RECORD);
      expect(terminalFailureSummary(status, BUDGET_RECORD)).toBe(text);
      expect(text.length).toBeGreaterThan(0);
    }
    expect(terminalFailureSummary("budget-stop", BUDGET_RECORD)).toBe(budgetExhaustedSummary(BUDGET_RECORD));
    expect(TERMINAL_FAILURE_TEXT.paused).toContain("no action is needed from you");
    expect(TERMINAL_FAILURE_TEXT["unknown-failure"]).toContain("mentioning the review bot in a PR comment");
    expect(TERMINAL_FAILURE_TEXT["cap-stop"]).toContain("maximum review duration");
    expect(TERMINAL_FAILURE_TEXT["cap-stop"]).toContain("mentioning the review bot in a PR comment");
    // The Check text covers BOTH causes (workspace input bound and the combined
    // material-plus-provider-configuration transport) without measurements and
    // never advises raising a workspace bound as the fix for a transport limit.
    const inputRefused = TERMINAL_FAILURE_TEXT["input-refused"];
    expect(inputRefused).toContain("exceeded its input bound");
    expect(inputRefused).toContain("together with its provider configuration");
    expect(inputRefused).toContain("review input transport limit");
    expect(inputRefused).not.toMatch(/\d/);
    expect(inputRefused).not.toMatch(/is larger than the review input limit/);
    expect(terminalFailureSummary("input-refused")).toBe(inputRefused);
  });

  test("the combined transport refusal uses the fixed input-refused summary, never measurements", () => {
    // The metadata-heavy path (material + provider configuration above the
    // transport) lands on this ONE fixed sentence: measurements stay in the
    // operator diagnostics, and the text never asserts a workspace change fixes
    // a transport limit.
    const text = terminalFailureSummary("input-refused");
    expect(text).toBe(TERMINAL_FAILURE_TEXT["input-refused"]);
    expect(text).not.toMatch(/\d/);
    expect(text).not.toMatch(/max_bytes|required_bytes|provider_config|sections|bytes/i);
    expect(text).toContain("only within the platform's maximum");
  });

  test("no approved text carries an error, a stack, a provider or an HTTP status", () => {
    const texts = [...Object.values(TERMINAL_FAILURE_TEXT), terminalFailureSummary("budget-stop", BUDGET_RECORD)];
    for (const text of texts) {
      expect(text).not.toMatch(/error|exception|stack|traceback/i);
      expect(text).not.toMatch(/anthropic|openai|bedrock|ollama/i);
      expect(text).not.toMatch(/\b(?:HTTP|40[0-9]|50[0-9])\b/);
      expect(text).not.toMatch(/ghp_|sk-|bearer/i);
    }
  });

  test("a budget stop without its typed record is a caller defect, named on the throw", () => {
    expect(() => terminalFailureSummary("budget-stop")).toThrow(/budgetExhaustion record/);
  });
});

describe("every terminal path persists a category (or deliberately none)", () => {
  const verdictMissed = decideConclusion({ executor: null, proof: publication(), outcome: "expired", gate: GATE, review: review("needs fixes", 40) });
  const verdictMet = decideConclusion({ executor: null, proof: publication(), outcome: "expired", gate: GATE, review: review("ship it", 90) });

  const paths: ReadonlyArray<{ path: string; decided: CheckConclusion; status: CheckFailureStatus | null }> = [
    { path: "pre-publication-failure", decided: decideConclusion({ executor: null, proof: null, outcome: "pre-publication-failure", gate: GATE, review: null }), status: "unknown-failure" },
    { path: "input-refused", decided: decideConclusion({ executor: null, proof: null, outcome: "input-refused", gate: GATE, review: null }), status: "input-refused" },
    { path: "degraded-not-posted", decided: decideConclusion({ executor: null, proof: null, outcome: "degraded-not-posted", gate: GATE, review: null }), status: "unknown-failure" },
    { path: "publication-unknown", decided: decideConclusion({ executor: null, proof: null, outcome: "publication-unknown", gate: GATE, review: null }), status: "unknown-failure" },
    { path: "expired-without-proof", decided: decideConclusion({ executor: null, proof: null, outcome: "expired", gate: GATE, review: null }), status: "unknown-failure" },
    { path: "local-error", decided: decideConclusion({ executor: null, proof: null, outcome: "local-error", gate: GATE, review: null }), status: "unknown-failure" },
    { path: "degraded-publication", decided: decideConclusion({ executor: null, proof: publication({ kind: "degraded" }), outcome: "expired", gate: GATE, review: null }), status: "unknown-failure" },
    { path: "unreadable-gate", decided: decideConclusion({ executor: null, proof: publication(), outcome: "expired", gate: null, review: review("ship it", 90) }), status: "unknown-failure" },
    { path: "unreadable-tally", decided: decideConclusion({ executor: null, proof: publication(), outcome: "expired", gate: GATE, review: review("ship it", null) }), status: "unknown-failure" },
    {
      path: "inherited-unreadable-baseline",
      decided: decideConclusion({
        executor: null,
        proof: null,
        outcome: "skipped",
        gate: GATE,
        review: null,
        inherited: { headSha: SHA, reviewedHeadSha: "fedcba9876543210fedcba9876543210fedcba98" },
      }),
      status: "unknown-failure",
    },
    {
      path: "budget-stop: runner window, runner-deadline",
      decided: decideConclusion({ executor: null, proof: null, outcome: "budget-exhausted", gate: null, review: null, budgetExhaustion: { ...BUDGET_RECORD, cause: "runner-deadline" } }),
      status: "budget-stop",
    },
    {
      path: "budget-stop: runner window, sandbox-kill",
      decided: decideConclusion({ executor: null, proof: null, outcome: "budget-exhausted", gate: null, review: null, budgetExhaustion: { ...BUDGET_RECORD, cause: "sandbox-kill" } }),
      status: "budget-stop",
    },
    {
      path: "budget-stop: runner window, consumer-deadline",
      decided: decideConclusion({ executor: null, proof: null, outcome: "budget-exhausted", gate: null, review: null, budgetExhaustion: { ...BUDGET_RECORD, cause: "consumer-deadline" } }),
      status: "budget-stop",
    },
    {
      path: "cap-stop: preparation window",
      decided: decideConclusion({
        executor: null,
        proof: null,
        outcome: "budget-exhausted",
        gate: null,
        review: null,
        budgetExhaustion: { ...BUDGET_RECORD, cause: "consumer-deadline", budgetWindow: "preparation", limitedBy: "derived-cap" },
      }),
      status: "cap-stop",
    },
    {
      path: "cap-stop: runner window capped by the derived limit",
      decided: decideConclusion({
        executor: null,
        proof: null,
        outcome: "budget-exhausted",
        gate: null,
        review: null,
        budgetExhaustion: { ...BUDGET_RECORD, budgetWindow: "runner", limitedBy: "derived-cap" },
      }),
      status: "cap-stop",
    },
    { path: "gate-missed verdict", decided: verdictMissed, status: null },
    { path: "gate-met", decided: verdictMet, status: null },
    { path: "superseded", decided: decideConclusion({ executor: null, proof: null, outcome: "superseded", gate: GATE, review: null, headSha: SHA }), status: null },
    { path: "skipped-neutral", decided: decideConclusion({ executor: null, proof: null, outcome: "skipped", gate: GATE, review: null }), status: null },
  ];

  test("each terminal path carries the approved category, or none by design", () => {
    for (const { path, decided, status } of paths) {
      expect({ path, status: decided.failureStatus ?? null }).toEqual({ path, status });
      if (status !== null) {
        expect({ path, summary: decided.summary }).toEqual({
          path,
          summary: terminalFailureSummary(status, BUDGET_RECORD),
        });
        expect(decided.desired).toBe("failure");
      }
    }
  });

  test("a category is only ever written with a terminal conclusion", () => {
    for (const { decided } of paths) {
      expect(decided.desired).not.toBe("in_progress");
    }
  });

  test("the cap and the tier budget are never collapsed into one category", () => {
    const cap = paths.find((entry) => entry.path.startsWith("cap-stop"))!;
    const tier = paths.find((entry) => entry.path.startsWith("budget-stop"))!;
    expect(cap.status).not.toBe(tier.status);
    expect(cap.decided.summary).not.toBe(tier.decided.summary);
  });

  test("one spent instant maps to one category, whoever observed it", () => {
    // The category is a property of the LIMITING CLOCK alone: every cause is
    // exercised under both verdicts, and the window is deliberately crossed so
    // the two facts are never read as one.
    const causes = ["runner-deadline", "sandbox-kill", "consumer-deadline"] as const;
    const windows = ["runner", "preparation"] as const;
    for (const limitedBy of ["tier-ceiling", "derived-cap"] as const) {
      for (const cause of causes) {
        for (const window of windows) {
          const record = { ...BUDGET_RECORD, cause, budgetWindow: window, limitedBy };
          const decided = decideConclusion({
            executor: null,
            proof: null,
            outcome: "budget-exhausted",
            gate: null,
            review: null,
            budgetExhaustion: record,
          });
          const status: CheckFailureStatus = limitedBy === "tier-ceiling" ? "budget-stop" : "cap-stop";
          expect({ limitedBy, cause, window, status: decided.failureStatus }).toEqual({
            limitedBy,
            cause,
            window,
            status,
          });
          expect({ limitedBy, cause, window, summary: decided.summary }).toEqual({
            limitedBy,
            cause,
            window,
            summary: terminalFailureSummary(status, record),
          });
        }
      }
    }
  });
});

describe("the category is frozen with the intent (migration 0087)", () => {
  test("a failure writes its category in the same statement as the intent", async () => {
    const db = seededDb();
    const { attemptId, lease } = await claimed(db);
    expect((await getCheckAttempt(db, attemptId))!.terminalFailureStatus).toBeNull();

    const conclusion: CheckConclusion = {
      desired: "failure",
      title: CHECK_NAME,
      summary: TERMINAL_FAILURE_TEXT["unknown-failure"],
      failureStatus: "unknown-failure",
    };
    expect(await setCheckDesired(db, attemptId, lease, conclusion, null, T0)).toBe(true);

    const row = (await getCheckAttempt(db, attemptId))!;
    expect(row.desired).toBe("failure");
    expect(row.terminalFailureStatus).toBe("unknown-failure");
    const stored = (await db
      .prepare("SELECT desired_summary FROM review_checks WHERE id = ?")
      .bind(attemptId)
      .first()) as { desired_summary: string };
    expect(stored.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("a paused skip settles neutral WITH the paused category", async () => {
    const db = seededDb();
    const deliveryId = "delivery-paused";
    const { attemptId, lease } = await claimed(db, deliveryId);
    expect(await setCheckCreateState(db, attemptId, lease, "sending", undefined, T0)).toBe(true);
    expect(await attachCheckRunId(db, attemptId, lease, 4242, T0)).toBe(true);
    db.raw.prepare("UPDATE review_checks SET holder = NULL, lease_until_ms = NULL WHERE id = ?").run(attemptId);

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => T0,
      getAdapter: () => null,
      getCheckGate: async () => null,
    });
    expect(
      await lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "review paused",
        paused: true,
      }),
    ).toBe(true);

    const row = (await getCheckAttempt(db, attemptId))!;
    expect(row.desired).toBe("neutral");
    expect(row.terminalFailureStatus).toBe("paused");
  });

  test("a proof correction to success clears the category", async () => {
    const db = seededDb();
    const { attemptId, lease } = await claimed(db);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms)
         VALUES ('correction-proof', ?, ?, ?, ?, ?, ?, 'review', 'prepared', '{}', ?, ?)`,
      )
      .run(APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, T0, T0);
    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        { desired: "failure", title: CHECK_NAME, summary: TERMINAL_FAILURE_TEXT["unknown-failure"], failureStatus: "unknown-failure" },
        null,
        T0,
      ),
    ).toBe(true);
    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        { desired: "success", title: CHECK_NAME, summary: "Review gate met." },
        "correction-proof",
        T0,
      ),
    ).toBe(true);

    const row = (await getCheckAttempt(db, attemptId))!;
    expect(row.desired).toBe("success");
    expect(row.terminalFailureStatus).toBeNull();
  });

  test("a proof never rewrites a frozen stop category", async () => {
    for (const status of ["cap-stop", "budget-stop"] as const) {
      const db = seededDb();
      const { attemptId, lease } = await claimed(db);
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
              payload_json, created_ms, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'prepared', '{}', ?, ?)`,
        )
        .run(`proof-${status}`, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, T0, T0);
      const summary =
        status === "budget-stop" ? terminalFailureSummary("budget-stop", BUDGET_RECORD) : TERMINAL_FAILURE_TEXT["cap-stop"];
      expect(
        await setCheckDesired(
          db,
          attemptId,
          lease,
          { desired: "failure", title: CHECK_NAME, summary, failureStatus: status },
          null,
          T0,
        ),
      ).toBe(true);
      expect(await setCheckDesired(
        db,
        attemptId,
        lease,
        { desired: "success", title: CHECK_NAME, summary: "Review gate met." },
        `proof-${status}`,
        T0,
      )).toBe(false);

      const row = (await getCheckAttempt(db, attemptId))!;
      expect(row.desired).toBe("failure");
      expect(row.terminalFailureStatus).toBe(status);
      const stored = (await db
        .prepare("SELECT desired_summary FROM review_checks WHERE id = ?")
        .bind(attemptId)
        .first()) as { desired_summary: string };
      expect(stored.desired_summary).toBe(summary);
    }
  });

  test("a give-up before the intent freezes the inherited baselines verdict, never a generic fault", async () => {
    const db = seededDb();
    const { attemptId, lease } = await claimed(db);
    const baseline = "fedcba9876543210fedcba9876543210fedcba98";
    db.raw
      .prepare(
        `INSERT INTO reviews (id, app_id, installation_id, owner, repo, pr_number, head_sha, verdict, envelope)
         VALUES ('review-baseline', ?, ?, ?, ?, ?, ?, 'needs fixes', ?)`,
      )
      .run(
        APP_ID,
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        baseline,
        JSON.stringify({ verdict: "needs fixes", tally: { scorePct: 40 } }),
      );

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => T0,
      getAdapter: () => null,
      getCheckGate: async () => GATE,
    });
    expect(
      await lifecycle.abandonTerminalize({
        handle: { attemptId, scope: SCOPE, githubAppId: GITHUB_APP_ID, headSha: SHA, lease },
        outcome: "skipped",
        inheritedHeadSha: baseline,
        reason: "terminalize hook threw: adapter exploded",
      }),
    ).toBe(true);

    const stored = (await db
      .prepare("SELECT desired, desired_summary, terminal_failure_status FROM review_checks WHERE id = ?")
      .bind(attemptId)
      .first()) as { desired: string; desired_summary: string; terminal_failure_status: string | null };
    // An inherited missed gate is a VERDICT: failure, the baseline's own text,
    // and no failure category (which would claim a fault that never happened).
    expect(stored.desired).toBe("failure");
    expect(stored.desired_summary).toContain("was missed");
    expect(stored.desired_summary).toContain(baseline.slice(0, 7));
    expect(stored.terminal_failure_status).toBeNull();
  });

  test("the schema refuses a category outside the approved five", async () => {
    const db = seededDb();
    const { attemptId } = await claimed(db);
    expect(() =>
      db.raw.prepare("UPDATE review_checks SET terminal_failure_status = 'runner-timeout' WHERE id = ?").run(attemptId),
    ).toThrow(/CHECK constraint failed/i);
  });

  test("a same-failure replay leaves the frozen wording and category byte-identical", async () => {
    const db = seededDb();
    const { attemptId, lease } = await claimed(db);
    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        {
          desired: "failure",
          title: CHECK_NAME,
          summary: TERMINAL_FAILURE_TEXT["unknown-failure"],
          failureStatus: "unknown-failure",
        },
        null,
        T0,
      ),
    ).toBe(true);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms)
         VALUES ('replay-proof', ?, ?, ?, ?, ?, ?, 'review', 'prepared', '{}', ?, ?)`,
      )
      .run(APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, T0, T0);

    expect(
      await setCheckDesired(
        db,
        attemptId,
        lease,
        { desired: "failure", title: "another title", summary: TERMINAL_FAILURE_TEXT["cap-stop"], failureStatus: "cap-stop" },
        "replay-proof",
        T0,
      ),
    ).toBe(true);

    const row = (await getCheckAttempt(db, attemptId))!;
    expect(row.terminalFailureStatus).toBe("unknown-failure");
    expect(row.publicationId).toBe("replay-proof");
    const stored = (await db
      .prepare("SELECT desired_title, desired_summary FROM review_checks WHERE id = ?")
      .bind(attemptId)
      .first()) as { desired_title: string; desired_summary: string };
    expect(stored.desired_title).toBe(CHECK_NAME);
    expect(stored.desired_summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("an expired lease leaves the stop fact on the handoff row for the reconciler", async () => {
    const db = seededDb();
    const { attemptId, lease } = await claimed(db);
    const pair = db.raw
      .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
      .get(attemptId) as { attempt_key: string; generation: number };
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, attempt_key, attempt_generation)
         VALUES (?, 'provisioned', ?, ?, ?)`,
      )
      .run(attemptId, T0, pair.attempt_key, pair.generation);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES ('delivery-stop-fact', ?, '{}', 'created', ?, ?)`,
      )
      .run(attemptId, T0, T0);
    const stop: KnownStop = {
      code: "review.budget.runner_spent",
      limitedBy: "tier-ceiling",
      budgetOutcome: BUDGET_RECORD,
    };
    expect(await recordKnownStop(db, { attemptId, stop, nowMs: T0 })).toBe(true);

    expect(await releaseCheckClaim(db, attemptId, lease, T0 + 1)).toBe(true);

    expect(await readKnownStopForCheck(db, attemptId)).toEqual(stop);
    expect((await getCheckAttempt(db, attemptId))!.desired).toBe("in_progress");
  });
});
