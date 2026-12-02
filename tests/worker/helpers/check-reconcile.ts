import { DEFAULT_CHECK_MIN_SCORE } from "../../../src/contracts/review-gate";
import { TERMINAL_FAILURE_TEXT } from "../../../src/pipeline/checks";
import type { Scope } from "../../../packages/shared/src/recheck-wire";
import {
  CHECK_NAME,
  claimAttempt,
  rollbackCheckCreateDispatch,
  setCheckCreateState,
  type CheckAttempt,
  type CheckConclusion,
  type CheckIdentity,
  type CheckRemote,
  type Lease,
  type PublicationProof,
} from "../../../src/store/review-checks";
import {
  reconcileReviewChecks,
  type CheckCredentialFactory,
  type CheckReconcileDeps,
  type CheckTransport,
} from "../../../src/worker/check-reconcile";
import { recordKnownStop, type KnownStop } from "../../../src/store/review-route-store";
import type { ChecksAdapter } from "../../../src/pipeline/checks";
import type { ScheduledEnv } from "../../../src/worker/env";
import { syncSplitPair, createMigratedTestD1, type TestD1, syncReviewBotColumn } from "../../store/helpers";

export const APP = "11111111-2222-3333-4444-555555555555";
export const APP_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
export const NUMERIC_APP = 1001;
export const NUMERIC_APP_B = 1002;
export const SCOPE: Scope = { appId: APP, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
export const SCOPE_B: Scope = { appId: APP_B, installationId: 456, owner: "other", repo: "gadgets", prNumber: 7 };
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const T0 = 1_700_000_000_000;
/** The consumer's claim happened an hour before T0; its lease died 30 min before. */
export const CLAIM_AT = T0 - 3_600_000;
export const EXPIRED_DEADLINE = T0 - 1_800_000;

export const SILENT_LOG = { warn: () => {}, info: () => {} };

/** The cron's queue binding (comment-claim outbox): these suites re-send nothing. */
export const NOOP_QUEUE = { send: async () => {} } as unknown as ScheduledEnv["REVIEW_QUEUE"];

/** The approved wording for an unconfirmed send — the product constant, never a copy. */
export const UNCONFIRMED = TERMINAL_FAILURE_TEXT["unknown-failure"];

export function asEnv(db: TestD1): ScheduledEnv {
  return { DB: db as unknown as ScheduledEnv["DB"], REVIEW_QUEUE: NOOP_QUEUE };
}

export function seedApp(
  db: TestD1,
  id: string,
  githubAppId: number,
  options: {
    install?: boolean;
    installationId?: number;
    status?: string;
    repoOwner?: string;
    repoName?: string;
  } = {},
): void {
  const {
    install = true,
    installationId = 123,
    status = "active",
    repoOwner = SCOPE.owner,
    repoName = SCOPE.repo,
  } = options;
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, review_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'enc-pem', 'enc-secret', 'tester', ?, NULL, 1, datetime('now'), datetime('now'))`,
    )
    .run(id, `checks-${id}`, githubAppId, `checks-${id}`, status);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_owner, repo_name, check_min_score,
          created_by, created_at, updated_at)
       VALUES (?, 'default', ?, ?, ?, ?, ?, 'tester', datetime('now'), datetime('now'))`,
    )
    .run(`target-${id}`, id, `checks-${id}`, repoOwner, repoName, DEFAULT_CHECK_MIN_SCORE);
  if (install) {
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at)
         VALUES (?, ?, ?, 'acme', datetime('now'))`,
      )
      .run(`inst-${id}-${installationId}`, id, installationId);
  }
}

export function seededDb(): TestD1 {
  const db = createMigratedTestD1();
  seedApp(db, APP, NUMERIC_APP);
  seedApp(db, APP_B, NUMERIC_APP_B, {
    installationId: SCOPE_B.installationId,
    repoOwner: SCOPE_B.owner,
    repoName: SCOPE_B.repo,
  });
  return db;
}


export async function claim(
  db: TestD1,
  overrides: Partial<Parameters<typeof claimAttempt>[1]> = {},
): Promise<{ attempt: CheckAttempt; lease: Lease }> {
  const result = await claimAttempt(db, {
    scope: SCOPE,
    githubAppId: NUMERIC_APP,
    headSha: SHA,
    triggeredBy: "octocat",
    action: "review",
    holder: "consumer-run",
    nowMs: CLAIM_AT,
    executionDeadlineMs: EXPIRED_DEADLINE,
    ...overrides,
  });
  if (result.kind !== "claimed") {
    throw new Error(`expected a claimed attempt, got ${result.kind}`);
  }
  return { attempt: result.attempt, lease: result.lease };
}

export function remoteFor(identity: CheckIdentity, overrides: Partial<CheckRemote> = {}): CheckRemote {
  return {
    id: overrides.id ?? 4242,
    name: overrides.name ?? CHECK_NAME,
    head_sha: overrides.head_sha ?? identity.headSha,
    external_id: overrides.external_id === undefined ? identity.externalId : overrides.external_id,
    app: overrides.app === undefined ? { id: identity.githubAppId } : overrides.app,
    status: overrides.status ?? "completed",
    conclusion: overrides.conclusion === undefined ? "success" : overrides.conclusion,
    summary: overrides.summary === undefined ? null : overrides.summary,
  };
}

/**
 * The frozen summary this attempt's row carries right now — what a run whose
 * terminal update LANDED (and whose reply was lost) reads back. The reconciler
 * freezes the intent before it fetches, so the read is the same text the send
 * would carry.
 */
export function frozenSummaryOf(db: TestD1, attemptId: string): string | null {
  const row = db.raw.query("SELECT desired_summary FROM review_checks WHERE id = ?").get(attemptId) as
    | { desired_summary: string | null }
    | null;
  return row?.desired_summary ?? null;
}

/**
 * The frozen intent this attempt's row carries — what the real adapter ships.
 * The narrowed `completeCheck` input names only `desired`; a script that
 * inspects the sent text reads the persisted row, exactly as the adapter does.
 */
export function frozenIntentOf(
  db: TestD1,
  attemptId: string,
  desired: CheckConclusion["desired"],
): CheckConclusion {
  const row = db.raw
    .query("SELECT desired_title, desired_summary, terminal_failure_status FROM review_checks WHERE id = ?")
    .get(attemptId) as {
    desired_title: string | null;
    desired_summary: string | null;
    terminal_failure_status: CheckConclusion["failureStatus"] | null;
  } | null;
  return {
    desired,
    title: row?.desired_title ?? CHECK_NAME,
    summary: row?.desired_summary ?? "",
    ...(row?.terminal_failure_status == null ? {} : { failureStatus: row.terminal_failure_status }),
  };
}

/** A self-consistent persisted publication proof for the attempt's scope/SHA. */
export function proofFor(identity: CheckIdentity, kind: "review" | "degraded" = "review"): PublicationProof {
  return {
    publicationId: `pub-${identity.attemptId}`,
    scope: identity.scope,
    headSha: identity.headSha,
    kind,
    round: 3,
    commentId: 77,
    bodySha256: "a".repeat(64),
    confirmedMs: T0 - 10_000,
  };
}

/**
 * A journal row carrying persisted proof. It is staged BEFORE `T0` by default
 * (an earlier generation's publication); pass `stagedAtMs` for a row staged
 * after an attempt was admitted — the abandoned-attempt-then-published shape.
 */
export function seedPublication(
  db: TestD1,
  scope: Scope,
  headSha: string,
  proof: PublicationProof,
  phase = "confirmed",
  payload: unknown = {},
  stagedAtMs: number = T0 - 20_000,
): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms, confirmed_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'done', ?, ?, ?)`,
    )
    .run(
      proof.publicationId,
      scope.appId,
      scope.installationId,
      scope.owner,
      scope.repo,
      scope.prNumber,
      headSha,
      proof.kind,
      phase,
      JSON.stringify(payload),
      JSON.stringify(proof),
      stagedAtMs,
      stagedAtMs + 10_000,
      stagedAtMs + 10_000,
    );
}

/**
 * Attach a publication to the attempt — the link the attempt's OWN intent write
 * records in `review_checks.publication_id`. Only a linked publication's proof
 * can decide that attempt's Check (spec §7.9): another generation's publication
 * for the same head proves nothing about this attempt.
 */
export function linkPublication(db: TestD1, attemptId: string, publicationId: string): void {
  db.raw.prepare(`UPDATE review_checks SET publication_id = ? WHERE id = ?`).run(publicationId, attemptId);
}

/**
 * An in-flight (or given-phase) publication-journal row for the exact
 * scope/head with NO persisted proof — the journal hand-off state. It is
 * staged by default AFTER an attempt claimed at `T0`, as production does (the
 * message that publishes stages the row itself); pass `stagedAtMs` to place it
 * elsewhere, e.g. before an attempt's admission for a previous generation.
 */
export function seedJournal(
  db: TestD1,
  scope: Scope,
  headSha: string,
  phase: string,
  stagedAtMs: number = T0 + 1_000,
): string {
  const id = `journal-${phase}`;
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'review', ?, '{}', NULL, 0, 'pending', ?, ?)`,
    )
    .run(
      id,
      scope.appId,
      scope.installationId,
      scope.owner,
      scope.repo,
      scope.prNumber,
      headSha,
      phase,
      stagedAtMs,
      stagedAtMs,
    );
  return id;
}

/** An `mstar.review/v1` envelope with the given verdict and tally score. */
export function reviewEnvelope(verdict: string, scorePct: number | null): Record<string, unknown> {
  return {
    schema: "mstar.review/v1",
    verdict,
    findings: [],
    ...(scorePct === null
      ? {}
      : { tally: { verdict, scorePct, tally: { mustFix: 0, shouldFix: 0, nit: 0 }, chatHeader: "h" } }),
  };
}

/**
 * A staged `kind: "review"` publication payload carrying its own envelope —
 * the second attempt's journal row, distinct from any `reviews` row.
 */
export function reviewPayload(scope: Scope, headSha: string, verdict: string, scorePct: number): unknown {
  return {
    version: 1,
    scope,
    headSha,
    kind: "review",
    round: 3,
    targetCommentId: null,
    body: `## Review\n\n${verdict}`,
    bodySha256: "a".repeat(64),
    artifact: {
      kind: "review",
      key: {
        installation_id: scope.installationId,
        owner: scope.owner,
        repo: scope.repo,
        pr_number: scope.prNumber,
        head_sha: headSha,
      },
      schema: "mstar.review/v1",
      payload: reviewEnvelope(verdict, scorePct),
      appId: scope.appId,
      model: null,
      provider: null,
    },
    lifecycle: null,
    lineIntents: [],
  };
}

/** The applied review the gate reads (verdict + envelope tally); `scorePct` null = no tally. */
export function seedReview(db: TestD1, scope: Scope, headSha: string, verdict: string, scorePct: number | null): void {
  db.raw
    .prepare(
      `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, envelope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      scope.installationId,
      scope.owner,
      scope.repo,
      scope.prNumber,
      headSha,
      verdict,
      JSON.stringify(reviewEnvelope(verdict, scorePct)),
    );
  syncReviewBotColumn(db);
}

export async function rawRow(db: TestD1, id: string): Promise<Record<string, string | number | null>> {
  return (await db.prepare(`SELECT * FROM review_checks WHERE id = ?`).bind(id).first()) as Record<
    string,
    string | number | null
  >;
}


export type AdoptOutcome = { kind: "found"; remote: CheckRemote } | { kind: "absent" | "incomplete" | "ambiguous" };
export type BeginOutcome =
  | { kind: "ready"; remote: CheckRemote }
  | { kind: "unavailable"; reason: string; requests?: number };
export type FetchOutcome =
  | { kind: "found"; remote: CheckRemote }
  | { kind: "absent" }
  | { kind: "unavailable"; reason: string; requests?: number };
export type CompleteOutcome =
  | { kind: "completed"; remote: CheckRemote }
  | { kind: "unavailable"; reason: string; requests?: number };

export type AdapterScript = {
  requestsPerCall?: number;
  adopt?: (identity: CheckIdentity) => Promise<AdoptOutcome>;
  begin?: (identity: CheckIdentity) => Promise<BeginOutcome>;
  fetch?: (identity: CheckIdentity, checkRunId: number) => Promise<FetchOutcome>;
  complete?: (identity: CheckIdentity, checkRunId: number, conclusion: CheckConclusion) => Promise<CompleteOutcome>;
};

/** Counts real dispatches — the transport is the only path to `fetch`. */
export function stubFetch(): { urls: string[]; restore: () => void } {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return {
    urls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/**
 * The injected credential factory: one purpose-scoped "adapter" per App pair
 * whose operations issue real requests through the run's own transport, so
 * every assertion about budgets counts genuine dispatches rather than
 * simulated ones. `scopeFor` is the one pair the script serves; every other
 * pair resolves `unavailable`, exactly like a routing miss.
 *
 * `beginCheck` deliberately writes the durable `sending` transition through
 * the REAL store, because that is what the live adapter does before it lets a
 * create request leave — a double that skipped it would make the row's
 * `not-sent` state contradict the run it just created.
 */
export function scriptedCredentials(
  db: TestD1,
  script: AdapterScript = {},
  capture?: { transport?: CheckTransport },
  scopeFor: Scope = SCOPE,
  paused = false,
): CheckCredentialFactory {
  return async ({ scope, transport }) => {
    if (capture !== undefined) capture.transport = transport;
    if (scope.appId !== scopeFor.appId || scope.installationId !== scopeFor.installationId) {
      return { kind: "unavailable", reason: "missing" };
    }
    return { kind: "ok", paused, adapter: scriptedAdapter(db, script, transport) };
  };
}

/**
 * The adapter double itself, for tests that need to serve an ARBITRARY scope
 * (a run-budget case spread over many pairs) rather than one pinned pair. Each
 * operation issues its scripted real requests through the run's transport, so
 * every budget assertion counts genuine dispatches.
 *
 * `beginCheck` deliberately writes the durable `sending` transition through
 * the REAL store, because that is what the live adapter does before it lets a
 * create request leave — a double that skipped it would make the row's
 * `not-sent` state contradict the run it just created.
 */
export function scriptedAdapter(db: TestD1, script: AdapterScript, transport: CheckTransport): ChecksAdapter {
  const perCall = script.requestsPerCall ?? 1;
  const spend = async (): Promise<boolean> => {
    for (let i = 0; i < perCall; i += 1) {
      try {
        await transport.fetchImpl("https://api.github.com/checks");
      } catch {
        return false;
      }
    }
    return true;
  };
  return {
    adoptCheckRun: async ({ identity }) => {
      if (!(await spend())) return { kind: "incomplete" };
      return script.adopt === undefined ? { kind: "absent" } : script.adopt(identity);
    },
    beginCheck: async ({ identity, lease }) => {
      const markedAt = lease.untilMs - 1;
      await setCheckCreateState(db, identity.attemptId, lease, "sending", undefined, markedAt);
      if (!(await spend())) {
        return { kind: "unavailable", reason: "request budget refused before dispatch", requests: 0 };
      }
      if (script.begin === undefined) return { kind: "unavailable", reason: "no create scripted", requests: 1 };
      const begun = await script.begin(identity);
      if (begun.kind !== "unavailable") return begun;
      const requests = begun.requests ?? 1;
      if (requests === 0) {
        await rollbackCheckCreateDispatch(db, identity.attemptId, lease, markedAt);
      }
      return { ...begun, requests };
    },
    fetchCheckRun: async ({ identity, checkRunId }) => {
      if (!(await spend())) {
        return { kind: "unavailable", reason: "request budget refused before dispatch", requests: 0 };
      }
      if (script.fetch === undefined) {
        return { kind: "unavailable", reason: "no fetch scripted", requests: 1 };
      }
      const fetched = await script.fetch(identity, checkRunId);
      if (fetched.kind !== "unavailable") return fetched;
      return { ...fetched, requests: fetched.requests ?? 1 };
    },
    completeCheck: async ({ identity, checkRunId, desired }) => {
      if (!(await spend())) {
        return { kind: "unavailable", reason: "request budget refused before dispatch", requests: 0 };
      }
      if (script.complete === undefined) return { kind: "unavailable", reason: "no complete scripted", requests: 1 };
      const completed = await script.complete(identity, checkRunId, frozenIntentOf(db, identity.attemptId, desired));
      if (completed.kind !== "unavailable") return completed;
      return { ...completed, requests: completed.requests ?? 1 };
    },
  };
}

/**
 * The ordinary healthy flow: nothing is observable yet, the create lands, and
 * the run then reads back terminal and in agreement with the frozen intent —
 * including its TEXT, which is what makes the read a delivery rather than a
 * conclusion-only match (spec §7.9). The reconciler freezes the intent before
 * it fetches, so the row's frozen summary is the text that landed.
 */
export function agreeingScript(
  db: TestD1,
  conclusion: CheckConclusion["desired"] = "failure",
  checkRunId = 4242,
): AdapterScript {
  return {
    adopt: async () => ({ kind: "absent" }),
    begin: async (identity) => ({
      kind: "ready",
      remote: remoteFor(identity, { id: checkRunId, status: "in_progress", conclusion: null }),
    }),
    fetch: async (identity) => ({
      kind: "found",
      remote: remoteFor(identity, {
        id: checkRunId,
        status: "completed",
        conclusion,
        summary: frozenSummaryOf(db, identity.attemptId),
      }),
    }),
  };
}

/**
 * Stands in for the global fetch on every reconciler pass in these tests.
 *
 * `buildTransport` bounds each request with a real 5 s `AbortSignal.timeout`, so
 * a live request makes the suite's runtime depend on GitHub's latency — the
 * adapters below only need the call to reach the transport (they meter it and
 * ignore the payload), and one slow response reds an unrelated test on bun's own
 * 5 s default. Answering immediately keeps every budget assertion genuine while
 * proving nothing left the process.
 */
export const OFFLINE_FETCH = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;

export function run(db: TestD1, deps: CheckReconcileDeps = {}) {
  return reconcileReviewChecks(asEnv(db), {
    log: SILENT_LOG,
    ...deps,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
  });
}

/**
 * The same database with the SELECTs matching `matcher` throwing, i.e. a
 * persistent read failure on exactly those statements (everything else —
 * including the durable writes and `raw` assertions — still works).
 */
export function withFailingReads(db: TestD1, matcher: RegExp): TestD1 {
  return {
    prepare(sql: string) {
      if (matcher.test(sql)) throw new Error("d1 read failed");
      return db.prepare(sql);
    },
    batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    raw: db.raw,
  } as TestD1;
}

/** The one evidence statement: launch cardinality, lossless leaf and its type. */
function isStopEvidenceSql(sql: string): boolean {
  return sql.includes("AS launches") && sql.includes("AS leaf_type");
}

/**
 * Deterministic interleaving for the evidence-derived intent: the FIRST stop
 * evidence SELECT computes its answer, then commits `stop` before handing that
 * answer back. The recovery pass decides from the evidence it read and races
 * the committed one only at its intent freeze. `failReread` makes every later
 * evidence statement throw, so the guard-refusal re-read is unreadable.
 */
export function withStopCommittedOnRead(
  db: TestD1,
  attemptId: string,
  stop: KnownStop,
  nowMs: number,
  options: { failReread?: boolean } = {},
): TestD1 {
  let reads = 0;
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (!isStopEvidenceSql(sql)) return statement;
      reads += 1;
      const thisRead = reads;
      if (thisRead > 1 && options.failReread === true) throw new Error("d1 read failed");
      return {
        bind: (...values: [string]) => {
          const bound = statement.bind(...values);
          return {
            first: async () => {
              const answer = await bound.first();
              if (thisRead === 1) await recordKnownStop(db, { attemptId, stop, nowMs });
              return answer;
            },
            all: () => bound.all(),
            run: () => bound.run(),
          };
        },
      };
    },
    batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    raw: db.raw,
  } as TestD1;
}

/**
 * The unique-to-ambiguous race: the FIRST evidence statement observes one
 * launch, and a rival launch freezing the same pair is committed before its
 * answer is handed back. The evidence decision was consistent when read; the
 * guard must see the changed cardinality so the stop is never attributed.
 */
export function withRivalCommittedOnEvidenceRead(db: TestD1, rivalAttemptId: string): TestD1 {
  let armed = true;
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (!armed || !isStopEvidenceSql(sql)) return statement;
      return {
        bind: (...values: [string]) => {
          const bound = statement.bind(...values);
          return {
            first: async () => {
              const answer = await bound.first();
              if (armed) {
                armed = false;
                db.raw
                  .prepare(
                    `INSERT INTO review_launches (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms)
                     SELECT ?, attempt_key, generation, 'provisioned', 1000
                       FROM review_checks WHERE id = ?`,
                  )
                  .run(rivalAttemptId, values[0]);
              }
              return answer;
            },
            all: () => bound.all(),
            run: () => bound.run(),
          };
        },
      };
    },
    batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    raw: db.raw,
  } as TestD1;
}
