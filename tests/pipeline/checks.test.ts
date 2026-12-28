import { RECONCILE_DEFAULTS } from "../../src/contracts/reconcile-settings";
import { describe, expect, test } from "bun:test";
import {
  adoptReleasedCheckAttempt,
  claimAttempt,
  attachCheckRunId,
  CHECK_ATTACH_GRACE_MS,
  CHECK_ATTACH_WINDOW_MS,
  CHECK_LEASE_MS,
  CHECK_NAME,
  CHECK_RECOVERY_LEASE_MS,
  listCheckReconcileBatch,
  rollbackCheckCreateDispatch,
  readPublishedReview,
  recordTerminalizeOutcome,
  releaseCheckClaim,
  setCheckCreateState,
  setCheckDesired,
  setCheckFallbackDesired,
  setCheckExecutorBot,
  type CheckAttempt,
  type CheckConclusion,
  type CheckIdentity,
  type Lease,
  type PublicationProof,
  type Scope,
} from "../../src/store/review-checks";
import { readCheckIdentity } from "../../src/store/review-checks";
import { boundedCheckDetail } from "../../src/pipeline/redact";
import { partialSeatCoverageLine } from "../../packages/shared/src/coverage-wire";
import {
  CHECK_SUMMARIES,
  TERMINAL_FAILURE_TEXT,
  CheckRequestNotDispatched,
  attachCheckAtAcceptance,
  budgetExhaustedSummary,
  createChecksAdapter,
  createCheckBeginLatch,
  createCheckLifecycle,
  decideConclusion,
  readCheckExecutor,
  remoteBelongsTo,
  toCheckRemote,
  type CheckRunPayload,
  type ChecksCreateParams,
  type ChecksRelabelParams,
  type ChecksListPage,
  type ChecksListParams,
  type ChecksOctokit,
  type ChecksUpdateParams,
  type ReviewGate,
} from "../../src/pipeline/checks";
import { generateKeyPairSync } from "node:crypto";
import {
  createReviewCommenter,
  isNameRefusal,
  type CommenterFetch,
  REVIEW_WRITE_PERMISSIONS,
  SANDBOX_READ_PERMISSIONS,
  type AuthSeam,
} from "../../src/pipeline/comment";
import { syncSplitPair, createMigratedTestD1, mapAppToDefaultWorkspace, type TestD1, syncReviewBotColumn } from "../store/helpers";
import { PUBLIC_ORIGIN_KEY } from "../../src/dashboard/runtime-config-store";
import { isCheckMinConfidenceValue } from "../../src/contracts/review-gate";
import { evaluateReviewGate } from "../../src/pipeline/checks";
import type { PublishedReview } from "../../src/store/review-checks";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const GITHUB_APP_ID = 1001;
const SCOPE: Scope = { appId: APP_ID, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const T0 = 1_700_000_000_000;

async function seededDb(): Promise<TestD1> {
  const db = createMigratedTestD1();
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, ?, 'checks-test', 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(APP_ID, GITHUB_APP_ID);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  await mapAppToDefaultWorkspace(db, APP_ID);
  return db;
}

async function claimedAttempt(
  db: TestD1,
  overrides: Partial<Parameters<typeof claimAttempt>[1]> = {},
): Promise<{ attempt: CheckAttempt; lease: Lease }> {
  CLOCK = T0;
  const result = await claimAttempt(db, {
    scope: SCOPE,
    githubAppId: GITHUB_APP_ID,
    headSha: SHA,
    triggeredBy: "octocat",
    action: "review",
    holder: "run-a",
    nowMs: T0,
    executionDeadlineMs: T0 + CHECK_LEASE_MS,
    ...overrides,
  });
  if (result.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${result.kind}`);
  return result;
}

function runPayload(identity: CheckIdentity, overrides: Partial<CheckRunPayload> = {}): CheckRunPayload {
  return {
    id: 4242,
    name: CHECK_NAME,
    head_sha: identity.headSha,
    external_id: identity.externalId,
    status: "in_progress",
    conclusion: null,
    app: { id: identity.githubAppId },
    ...overrides,
  };
}

type CreateCall = { params: ChecksCreateParams; raw: Record<string, unknown> };
type UpdateCall = { params: ChecksRelabelParams; raw: Record<string, unknown> };

function fakeChecks(respond: Partial<{
  create: (params: ChecksCreateParams) => Promise<CheckRunPayload> | CheckRunPayload;
  update: (params: ChecksRelabelParams) => Promise<CheckRunPayload> | CheckRunPayload;
  get: (params: { owner: string; repo: string; check_run_id: number }) => CheckRunPayload;
  pages: (params: ChecksListParams, page: number) => ChecksListPage | null;
}> = {}): {
  octokit: ChecksOctokit;
  creates: CreateCall[];
  updates: UpdateCall[];
  lists: ChecksListParams[];
} {
  const creates: CreateCall[] = [];
  const updates: UpdateCall[] = [];
  const lists: ChecksListParams[] = [];
  const octokit: ChecksOctokit = {
    rest: {
      checks: {
        async create(params) {
          creates.push({ params, raw: { ...params } as unknown as Record<string, unknown> });
          if (respond.create === undefined) throw Object.assign(new Error("nope"), { status: 500 });
          return { data: await respond.create(params) };
        },
        async update(params) {
          updates.push({ params, raw: { ...params } as unknown as Record<string, unknown> });
          if (respond.update === undefined) throw Object.assign(new Error("nope"), { status: 500 });
          const payload = await respond.update(params);
          return { data: "output" in payload ? payload : { ...payload, output: params.output } };
        },
        async get(params) {
          if (respond.get === undefined) throw Object.assign(new Error("missing"), { status: 404 });
          return { data: respond.get(params) };
        },
        async listForRef(params) {
          lists.push(params);
          const page = respond.pages?.(params, params.page) ?? null;
          if (page === null) throw Object.assign(new Error("nope"), { status: 500 });
          return { data: page };
        },
      },
    },
  };
  return { octokit, creates, updates, lists };
}

let CLOCK = T0;
function adapterFor(db: TestD1, octokit: ChecksOctokit | null) {
  return createChecksAdapter({ db, nowMs: () => CLOCK, getOctokit: async () => octokit });
}

const GATE: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };

const SUCCESS: CheckConclusion = {
  desired: "success",
  title: CHECK_NAME,
  summary: CHECK_SUMMARIES.gateMet(SHA.slice(0, 7), 1, "ship it", 90, GATE, null),
};

describe("beginCheck — the create contract", () => {
  test("sends external_id, the exact name and the authoritative SHA, and NO details_url", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const identity = attempt.identity;
    const fake = fakeChecks({ create: () => runPayload(identity) });
    const result = await adapterFor(db, fake.octokit).beginCheck({ identity, lease });

    expect(result.kind).toBe("ready");
    expect(fake.creates).toHaveLength(1);
    const raw = fake.creates[0]!.raw;
    expect(raw.external_id).toBe(identity.externalId);
    expect(raw.name).toBe(CHECK_NAME);
    expect(raw.head_sha).toBe(SHA);
    expect(raw.owner).toBe("acme");
    expect(raw.repo).toBe("widgets");
    expect(raw.status).toBe("queued");
    expect("details_url" in raw).toBe(false);
    expect("id" in raw).toBe(false);
    expect("check_run_id" in raw).toBe(false);
    expect("output" in raw).toBe(false);
  });

  test("sends details_url only when the resolver returns one", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const detailsUrl =
      "https://reviews.example.com/dashboard/default/repos/target-1?tab=pull-requests&pr=acme/widgets/42";
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => fake.octokit,
      resolveDetailsUrl: async (scope) => {
        expect(scope).toEqual(attempt.identity.scope);
        return detailsUrl;
      },
    });

    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("ready");
    expect(fake.creates[0]!.raw.details_url).toBe(detailsUrl);
  });

  test("omits details_url when the resolver returns undefined", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => fake.octokit,
      resolveDetailsUrl: async () => undefined,
    });

    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("ready");
    expect("details_url" in fake.creates[0]!.raw).toBe(false);
  });

  test("a throwing details resolver fails open while creating the Check Run", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => fake.octokit,
      resolveDetailsUrl: async () => {
        throw new Error("d1 down");
      },
    });

    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("ready");
    expect(fake.creates).toHaveLength(1);
    expect("details_url" in fake.creates[0]!.raw).toBe(false);
  });

  test("`sending` is persisted BEFORE the create request leaves", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    let stateAtSend: string | undefined;
    const fake = fakeChecks({
      create: () => {
        stateAtSend = String((db.raw.prepare(`SELECT create_state FROM review_checks WHERE id = ?`).get(attempt.identity.attemptId) as { create_state: string }).create_state);
        return runPayload(attempt.identity);
      },
    });
    expect((await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease })).kind).toBe("ready");
    expect(stateAtSend).toBe("sending");
  });

  test("a create that never reached the wire leaves the row unsent", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const result = await adapterFor(db, null).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    expect(await runState(db, attempt)).toBe("not-sent");
  });

  test("a client whose create method is MISSING keeps the row unsent (no request, no sending mark)", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const partial = { rest: { checks: { update: async () => ({ data: null }) } } } as unknown as ChecksOctokit;
    const result = await adapterFor(db, partial).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    expect(await runState(db, attempt)).toBe("not-sent");
    expect((await rowOf(db, attempt)).check_run_id).toBeNull();
  });

  test("a lease that expires during client resolution blocks the create request", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => {
        CLOCK = lease.untilMs + 1;
        return fake.octokit;
      },
    });
    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);
    if (result.kind === "unavailable") expect(result.requests).toBe(0);
    expect(await runState(db, attempt)).toBe("not-sent");
  });

  test("a matching response yields the remote evidence, not an opinion", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity, { id: 987654 }) });
    const result = await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease });
    expect(result).toEqual({
      kind: "ready",
      remote: {
        id: 987654,
        name: CHECK_NAME,
        head_sha: SHA,
        external_id: attempt.identity.externalId,
        app: { id: GITHUB_APP_ID },
        status: "in_progress",
        conclusion: null,
        summary: null,
      },
    });
  });

  test("a missing Checks surface (no client) is unavailable, never a throw", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const result = await adapterFor(db, null).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") expect(result.requests).toBe(0);
    expect(await runState(db, attempt)).toBe("not-sent");
  });

  test("a surface without the checks methods (an older/foreign client) is unavailable", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const bare = { rest: {} } as unknown as ChecksOctokit;
    const result = await adapterFor(db, bare).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") expect(result.requests).toBe(0);
  });

  test("a throwing client factory is unavailable, never an exception", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => {
        throw new Error("grant mint refused");
      },
    });
    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") {
      expect(result.reason).toMatch(/grant mint refused|no review-write/i);
      expect(result.requests).toBe(0);
    }
  });

  test("403 and 404 permission rejections are unavailable with a named reason", async () => {
    for (const status of [403, 404]) {
      const db = await seededDb();
      const { attempt, lease } = await claimedAttempt(db);
      const fake = fakeChecks({
        create: () => {
          throw Object.assign(new Error("Resource not accessible by integration"), { status });
        },
      });
      const result = await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") {
        expect(result.reason).toContain(String(status));
        expect(result.reason.toLowerCase()).toContain("check create");
        expect(result.requests).toBe(1);
      }
      const row = await rowOf(db, attempt);
      expect(row.observed).toBe("unknown");
      expect(row.check_run_id).toBeNull();
    }
  });

  test("a 5xx/API failure is unavailable", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({
      create: () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    const result = await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") expect(result.reason).toMatch(/ECONNREFUSED/);
  });

  test("a response that is not our run is unavailable (never adopted)", async () => {
    for (const foreign of [
      { app: { id: 777 } },
      { external_id: "mstar-check:v1:other:1" },
      { name: "other-check" },
      { head_sha: `beef${SHA.slice(4)}` },
    ]) {
      const db = await seededDb();
      const { attempt, lease } = await claimedAttempt(db);
      const fake = fakeChecks({ create: () => runPayload(attempt.identity, foreign) });
      const result = await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease });
      expect(result.kind).toBe("unavailable");
      expect(fake.creates).toHaveLength(1);
    }
  });

  test("a response missing identity evidence (null app / non-positive id) is unavailable", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => ({ ...runPayload(attempt.identity), app: null }) });
    expect((await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease })).kind).toBe("unavailable");
    const fake2 = fakeChecks({ create: () => ({ ...runPayload(attempt.identity), id: 0 }) });
    expect((await adapterFor(db, fake2.octokit).beginCheck({ identity: attempt.identity, lease })).kind).toBe("unavailable");
  });

  test("a malformed response body is unavailable", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => null as unknown as CheckRunPayload });
    expect((await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease })).kind).toBe("unavailable");
  });

  test("an attempt that already owns a run is never created again", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const result = await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") {
      expect(result.requests).toBe(0);
      expect(result.reason).toMatch(/already owns/i);
    }
    expect(fake.creates).toHaveLength(0);
  });

  test("an ownership-read failure is unavailable with zero requests", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const failingDb = {
      ...db,
      prepare: (query: string) => {
        if (query.includes("FROM review_checks")) {
          return {
            bind: () => {
              throw new Error("d1 down");
            },
          } as never;
        }
        return db.prepare(query);
      },
    } as typeof db;
    const result = await adapterFor(failingDb, fake.octokit).beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") {
      expect(result.requests).toBe(0);
      expect(result.reason).toMatch(/ownership read failed/i);
    }
    expect(fake.creates).toHaveLength(0);
  });

  test("every unavailable lane result carries a numeric request count", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const noClient = await adapterFor(db, null).beginCheck({ identity: attempt.identity, lease });
    const bareSurface = await adapterFor(db, { rest: {} } as unknown as ChecksOctokit).beginCheck({
      identity: attempt.identity,
      lease,
    });
    const stale = await adapterFor(db, fakeChecks().octokit).beginCheck({
      identity: attempt.identity,
      lease: { holder: "run-a", epoch: 1, untilMs: T0 + CHECK_LEASE_MS + 1 },
    });
    await attachedRun(db, attempt, lease, 4242);
    const alreadyAttached = await adapterFor(db, fakeChecks().octokit).beginCheck({ identity: attempt.identity, lease });
    await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
    const unowned = await adapterFor(db, fakeChecks().octokit).completeCheck({
      identity: { ...attempt.identity, attemptId: "11111111-2222-3333-4444-666666666666" },
      lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });

    for (const lane of [noClient, bareSurface, stale, alreadyAttached, unowned]) {
      expect(lane.kind).toBe("unavailable");
      if (lane.kind === "unavailable") expect(typeof lane.requests).toBe("number");
    }
  });

  test("a stale lease sends nothing (the fence is checked immediately before the send)", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const stale: Lease = { holder: "run-a", epoch: 1, untilMs: T0 + CHECK_LEASE_MS + 1 };
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const result = await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease: stale });
    expect(result.kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);
  });

  test("a caller whose identity disagrees with the persisted row sends nothing", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const wrong = { ...attempt.identity, externalId: "mstar-check:v1:forged:9" };
    const result = await adapterFor(db, fake.octokit).beginCheck({ identity: wrong, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") expect(result.reason).toMatch(/disagrees/);
    expect(fake.creates).toHaveLength(0);
  });
});

let attempt0!: { attempt: CheckAttempt; lease: Lease };
const scopeForAttempt0 = await seededDb();
attempt0 = await claimedAttempt(scopeForAttempt0);

describe("persisted scope identity (spec §7.6 / §7.9)", () => {
  const scopeChanges: [string, Partial<CheckIdentity["scope"]>][] = [
    ["appId", { appId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }],
    ["installationId", { installationId: 999 }],
    ["owner", { owner: "other-owner" }],
    ["repo", { repo: "other-repo" }],
    ["prNumber", { prNumber: 43 }],
  ];

  for (const [label, change] of scopeChanges) {
    test(`beginCheck refuses a changed scope (${label}) and issues no request`, async () => {
      const db = await seededDb();
      const { attempt, lease } = await claimedAttempt(db);
      const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
      const result = await adapterFor(db, fake.octokit).beginCheck({
        identity: { ...attempt.identity, scope: { ...attempt.identity.scope, ...change } },
        lease,
      });
      expect(result.kind).toBe("unavailable");
      expect(fake.creates).toHaveLength(0);
    });

    test(`adoptCheckRun refuses a changed scope (${label}) and issues no request`, async () => {
      const db = await seededDb();
      const { attempt } = await claimedAttempt(db);
      const fake = fakeChecks({});
      const result = await adapterFor(db, fake.octokit).adoptCheckRun({
        identity: { ...attempt.identity, scope: { ...attempt.identity.scope, ...change } },
      });
      expect(result.kind).toBe("incomplete");
      expect(fake.lists).toHaveLength(0);
    });

    test(`fetchCheckRun refuses a changed scope (${label}) and issues no request`, async () => {
      const db = await seededDb();
      const { attempt } = await claimedAttempt(db);
      const fake = fakeChecks({ get: () => runPayload(attempt.identity, { id: 4242 }) });
      const result = await adapterFor(db, fake.octokit).fetchCheckRun({
        identity: { ...attempt.identity, scope: { ...attempt.identity.scope, ...change } },
        checkRunId: 4242,
      });
      expect(result.kind).toBe("unavailable");
    });
  }

  test("a changed generation or external id is refused too", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = adapterFor(db, fake.octokit);
    expect((await adapter.beginCheck({
      identity: { ...attempt.identity, generation: attempt.identity.generation + 1 },
      lease,
    })).kind).toBe("unavailable");
    expect((await adapter.beginCheck({
      identity: { ...attempt.identity, externalId: "mstar-check:v1:other:1" },
      lease,
    })).kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);
  });

  test("routing uses the PERSISTED scope, not a caller-supplied one", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const asked: { installationId: number; repo: string }[] = [];
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async ({ scope }) => {
        asked.push({ installationId: scope.installationId, repo: scope.repo });
        return fake.octokit;
      },
    });
    expect((await adapter.beginCheck({ identity: attempt.identity, lease })).kind).toBe("ready");
    expect(asked).toEqual([{ installationId: SCOPE.installationId, repo: SCOPE.repo }]);
  });
});

describe("the live-lease send fence (spec §7.9)", () => {
  test("an EXPIRED lease with otherwise-exact fields sends nothing and mutates nothing", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const id = attempt.identity.attemptId;
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = adapterFor(db, fake.octokit);

    CLOCK = lease.untilMs + 1;
    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);
    expect((await rowOf(db, attempt)).check_run_id).toBeNull();

    expect(await setCheckCreateState(db, id, lease, "sending", undefined, CLOCK)).toBe(false);
    expect((await rowOf(db, attempt)).create_state).toBe("not-sent");
  });

  test("an expired lease cannot complete a run it previously owned", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });

    CLOCK = lease.untilMs + 1;
    const result = await adapterFor(db, fake.octokit).completeCheck({
      identity: attempt.identity,
      lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(result.kind).toBe("unavailable");
    expect(fake.updates).toHaveLength(0);
  });
});

describe("adoptCheckRun — the adoption fences", () => {
  test("adopts ONLY the run whose external id, App id, SHA and name all match", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const identity = attempt.identity;
    const ours = runPayload(identity, { status: "completed", conclusion: "action_required" });
    const crowd = [
      runPayload(identity, { id: 1, external_id: "mstar-check:v1:other:1" }),
      runPayload(identity, { id: 2, app: { id: 999 } }),
      runPayload(identity, { id: 3, head_sha: `dead${SHA.slice(4)}` }),
      runPayload(identity, { id: 4, name: "mstar-inspector review extra" }),
      runPayload(identity, { id: 5, external_id: null }),
      ours,
    ];
    const fake = fakeChecks({ pages: (_p, page) => (page === 1 ? { total_count: crowd.length, check_runs: crowd } : null) });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity });
    expect(result).toEqual({ kind: "found", remote: toCheckRemote(ours)! });
    expect(fake.lists).toHaveLength(1);
    expect(fake.lists[0]).toMatchObject({
      owner: "acme",
      repo: "widgets",
      ref: SHA,
      check_name: CHECK_NAME,
      app_id: GITHUB_APP_ID,
      filter: "all",
      per_page: 100,
      page: 1,
    });
  });

  test("never adopts the run of ANOTHER GENERATION (different external id)", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const sibling = { ...attempt.identity, externalId: "mstar-check:v1:11111111-1111-4111-8111-111111111111:1" };
    const fake = fakeChecks({ pages: (_p, page) => (page === 1 ? { total_count: 1, check_runs: [runPayload(sibling)] } : null) });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity: attempt.identity });
    expect(result.kind).toBe("absent");
  });

  test("never adopts another PR's or another App's run even at the same SHA", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const foreign = [
      runPayload(attempt.identity, { external_id: attempt.identity.externalId.replace(":1", ":1"), head_sha: SHA, app: { id: GITHUB_APP_ID } }),
    ];
    const exact = fakeChecks({ pages: (_p, page) => (page === 1 ? { total_count: 1, check_runs: foreign } : null) });
    expect((await adapterFor(db, exact.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("found");
    for (const broken of [
      { app: { id: GITHUB_APP_ID + 1 } },
      { head_sha: `0f${SHA.slice(2)}` },
      { external_id: null },
      { name: "mstar-inspector review" + " " },
    ]) {
      const fake = fakeChecks({ pages: (_p, page) => (page === 1 ? { total_count: 1, check_runs: [runPayload(attempt.identity, broken)] } : null) });
      expect((await adapterFor(db, fake.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("absent");
    }
  });

  test("at most two pages are read, and a match is found on the second", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const filler = Array.from({ length: 100 }, (_, i) => runPayload(attempt.identity, { id: i + 1, external_id: `x${i}` }));
    const fake = fakeChecks({
      pages: (_p, page) =>
        page === 1
          ? { total_count: 101, check_runs: filler }
          : page === 2
            ? { total_count: 101, check_runs: [runPayload(attempt.identity, { id: 555 })] }
            : null,
    });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity: attempt.identity });
    expect(result.kind).toBe("found");
    expect(fake.lists.map((p) => p.page)).toEqual([1, 2]);
  });

  test("a saturated page-1 match must finish the walk: a duplicate on page 2 is ambiguous", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const identity = attempt.identity;
    const filler = Array.from({ length: 99 }, (_, i) => runPayload(identity, { id: i + 1, external_id: `x${i}` }));
    const fake = fakeChecks({
      pages: (_p, page) =>
        page === 1
          ? { total_count: 101, check_runs: [...filler, runPayload(identity, { id: 500 })] }
          : page === 2
            ? { total_count: 101, check_runs: [runPayload(identity, { id: 501 })] }
            : null,
    });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity });
    expect(result.kind).toBe("ambiguous");
    expect(fake.lists.map((p) => p.page)).toEqual([1, 2]);
  });

  test("a saturated page-1 match is confirmed by a complete page 2 (uniqueness proven)", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const identity = attempt.identity;
    const filler = Array.from({ length: 99 }, (_, i) => runPayload(identity, { id: i + 1, external_id: `x${i}` }));
    const fake = fakeChecks({
      pages: (_p, page) =>
        page === 1
          ? { total_count: 100, check_runs: [...filler, runPayload(identity, { id: 500 })] }
          : page === 2
            ? { total_count: 100, check_runs: [runPayload(identity, { id: 9, external_id: "someone-else" })] }
            : null,
    });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity });
    expect(result).toMatchObject({ kind: "found", remote: { id: 500 } });
    expect(fake.lists.map((p) => p.page)).toEqual([1, 2]);
  });

  test("a still-saturated two-page walk with one match stays incomplete, never found", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const identity = attempt.identity;
    const pageWith = (page: number, match: boolean) => {
      const fillers = Array.from({ length: match ? 99 : 100 }, (_, i) =>
        runPayload(identity, { id: page * 1000 + i, external_id: `x${page}-${i}` }),
      );
      return match ? [...fillers, runPayload(identity, { id: 500 })] : fillers;
    };
    const fake = fakeChecks({
      pages: (_p, page) =>
        page === 1
          ? { total_count: 9999, check_runs: pageWith(1, true) }
          : page === 2
            ? { total_count: 9999, check_runs: pageWith(2, false) }
            : null,
    });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity });
    expect(result.kind).toBe("incomplete");
    expect(fake.lists.map((p) => p.page)).toEqual([1, 2]);
  });

  test("a saturated 2-page walk without a match is INCOMPLETE, never absent", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const filler = (page: number) =>
      Array.from({ length: 100 }, (_, i) => runPayload(attempt.identity, { id: page * 1000 + i, external_id: `x${page}-${i}` }));
    const fake = fakeChecks({ pages: (_p, page) => (page <= 2 ? { total_count: 9999, check_runs: filler(page) } : null) });
    const result = await adapterFor(db, fake.octokit).adoptCheckRun({ identity: attempt.identity });
    expect(result.kind).toBe("incomplete");
    expect(fake.lists.map((p) => p.page)).toEqual([1, 2]);
  });

  test("a complete walk with no match is absent (and adoption writes nothing)", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const fake = fakeChecks({ pages: (_p, page) => (page === 1 ? { total_count: 0, check_runs: [] } : null) });
    expect((await adapterFor(db, fake.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("absent");
    expect((await rowOf(db, attempt)).check_run_id).toBeNull();
    expect((await rowOf(db, attempt)).create_state).toBe("not-sent");
  });

  test("two distinct matching runs are ambiguous; one malformed candidate is ambiguous", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const two = fakeChecks({
      pages: () => ({
        total_count: 2,
        check_runs: [runPayload(attempt.identity, { id: 1 }), runPayload(attempt.identity, { id: 2 })],
      }),
    });
    expect((await adapterFor(db, two.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("ambiguous");
    const broken = fakeChecks({
      pages: () => ({ total_count: 1, check_runs: [{ ...runPayload(attempt.identity), id: -1 }] }),
    });
    expect((await adapterFor(db, broken.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("ambiguous");
  });

  test("an errored or missing walk is incomplete (absence needs a complete read)", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const failing = fakeChecks({});
    expect((await adapterFor(db, failing.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("incomplete");
    expect((await adapterFor(db, null).adoptCheckRun({ identity: attempt.identity })).kind).toBe("incomplete");
  });

  test("adoption is read-only: no create and no update is issued", async () => {
    const db = await seededDb();
    const { attempt } = await claimedAttempt(db);
    const fake = fakeChecks({
      pages: () => ({ total_count: 1, check_runs: [runPayload(attempt.identity)] }),
      create: () => {
        throw new Error("beginCheck must not be called by adoption");
      },
      update: () => {
        throw new Error("completeCheck must not be called by adoption");
      },
    });
    expect((await adapterFor(db, fake.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("found");
    expect(fake.creates).toHaveLength(0);
    expect(fake.updates).toHaveLength(0);
  });
});

describe("completeCheck — the terminal send", () => {
  test("sends the frozen intent and returns the validated terminal evidence", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const fake = fakeChecks({
      update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }),
    });
    const result = await adapterFor(db, fake.octokit).completeCheck({
      identity: attempt.identity,
      lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(result.kind).toBe("completed");
    expect(fake.updates).toHaveLength(1);
    const raw = fake.updates[0]!.raw;
    expect(raw).toMatchObject({
      check_run_id: 4242,
      status: "completed",
      conclusion: "success",
      output: { title: CHECK_NAME, summary: SUCCESS.summary },
    });
    expect("title" in raw).toBe(false);
    expect("summary" in raw).toBe(false);
    expect("details_url" in raw).toBe(false);
    expect("external_id" in raw).toBe(false);
  });

  test("a lease that expires during client resolution blocks the update request", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => {
        CLOCK = lease.untilMs + 1;
        return fake.octokit;
      },
    });
    const result = await adapter.completeCheck({
      identity: attempt.identity,
      lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(result.kind).toBe("unavailable");
    expect(fake.updates).toHaveLength(0);
  });

  test("a client with no callable update method is refused before any request", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const partial = { rest: { checks: { create: async () => ({ data: null }) } } } as unknown as ChecksOctokit;
    const result = await adapterFor(db, partial).completeCheck({
      identity: attempt.identity,
      lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(result.kind).toBe("unavailable");
    expect(result.kind === "unavailable" && result.reason).toMatch(/no callable update/);
  });

  test("a run id the attempt never persisted is refused before any request", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const result = await adapterFor(db, fake.octokit).completeCheck({
      identity: attempt.identity,
      lease,
      checkRunId: 9999,
      desired: SUCCESS.desired,
    });
    expect(result.kind).toBe("unavailable");
    expect(fake.updates).toHaveLength(0);
  });

  test("an unattached attempt cannot terminalize any caller-supplied run", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    expect(
      (await adapterFor(db, fake.octokit).completeCheck({ identity: attempt.identity, lease, checkRunId: 12345, desired: SUCCESS.desired })).kind,
    ).toBe("unavailable");
    expect(fake.updates).toHaveLength(0);
  });

  test("an unpersisted intent cannot be sent (desired is frozen before the update)", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const result = await adapterFor(db, fake.octokit).completeCheck({
      identity: attempt.identity,
      lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(result.kind).toBe("unavailable");
    if (result.kind === "unavailable") expect(result.reason).toMatch(/never persisted|terminal intent/);
    expect(fake.updates).toHaveLength(0);
  });

  test("a conclusion that disagrees with the persisted intent is refused", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    await setCheckDesired(db, attempt.identity.attemptId, lease, { ...SUCCESS, desired: "neutral" }, null, T0);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    expect(
      (await adapterFor(db, fake.octokit).completeCheck({ identity: attempt.identity, lease, checkRunId: 4242, desired: SUCCESS.desired })).kind,
    ).toBe("unavailable");
    expect(fake.updates).toHaveLength(0);
  });

  test("a lost lease sends nothing, and a run whose identity moved is refused", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const taken = { ...lease, epoch: lease.epoch + 1 };
    expect(
      (await adapterFor(db, fake.octokit).completeCheck({ identity: attempt.identity, lease: taken, checkRunId: 4242, desired: SUCCESS.desired })).kind,
    ).toBe("unavailable");
    expect(fake.updates).toHaveLength(0);
  });

  test("a response that is not the intended terminal state is unavailable", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
    for (const echo of [
      runPayload(attempt.identity, { status: "in_progress", conclusion: null }),
      runPayload(attempt.identity, { status: "completed", conclusion: "failure" }),
      runPayload(attempt.identity, { status: "completed", conclusion: "success", app: { id: 777 } }),
    ]) {
      const fake = fakeChecks({ update: () => echo });
      expect(
        (await adapterFor(db, fake.octokit).completeCheck({ identity: attempt.identity, lease, checkRunId: 4242, desired: SUCCESS.desired })).kind,
      ).toBe("unavailable");
    }
  });

  test("a 403/5xx update is unavailable with a named reason (never an exception)", async () => {
    for (const status of [403, 502]) {
      const db = await seededDb();
      const { attempt, lease } = await claimedAttempt(db);
      await attachedRun(db, attempt, lease, 4242);
      await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
      const fake = fakeChecks({
        update: () => {
          throw Object.assign(new Error("blocked"), { status });
        },
      });
      const result = await adapterFor(db, fake.octokit).completeCheck({
        identity: attempt.identity,
        lease,
        checkRunId: 4242,
        desired: SUCCESS.desired,
      });
      expect(result.kind).toBe("unavailable");
      if (result.kind === "unavailable") expect(result.reason).toMatch(/check update/);
      expect((await rowOf(db, attempt)).observed).toBe("unknown");
    }
  });

  test("check update budget: a timed-out update is unavailable and the lifecycle releases the lease", async () => {
    const db = await seededDb();
    const BUDGET_MS = 20;
    const adapter = createChecksAdapter({
      db,
      nowMs: () => CLOCK,
      getOctokit: async () => fakeChecks({ update: () => new Promise<CheckRunPayload>(() => {}) }).octokit,
      updateBudgetMs: BUDGET_MS,
    });

    const first = await claimedAttempt(db);
    await attachedRun(db, first.attempt, first.lease, 4242);
    expect(await setCheckDesired(db, first.attempt.identity.attemptId, first.lease, SUCCESS, null, T0)).toBe(true);
    const startedAt = Date.now();
    const timedOut = await adapter.completeCheck({
      identity: first.attempt.identity,
      lease: first.lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(timedOut.kind).toBe("unavailable");
    if (timedOut.kind === "unavailable") {
      expect(timedOut.requests).toBe(1);
      expect(timedOut.reason).toMatch(/check update/);
    }

    const otherSha = "89abcdef0123456789abcdef0123456789abcdef";
    const second = await claimedAttempt(db, { headSha: otherSha });
    await attachedRun(db, second.attempt, second.lease, 4343);
    const lifecycle = createCheckLifecycle({ db, nowMs: () => CLOCK, getAdapter: () => adapter, getCheckGate: async () => GATE });
    await lifecycle.terminalize({
      handle: {
        attemptId: second.attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: otherSha,
        lease: second.lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
    });
    const released = await rowOf(db, second.attempt);
    expect(released.recovery_state).toBe("remote-unconfirmed");
    expect(released.holder).toBeNull();
    expect(released.lease_until_ms).toBeNull();
    expect(released.attempts).toBe(1);
    expect(released.next_attempt_ms).toBe(T0 + 60_000);
  });

  test("a reply without the frozen text is unconfirmed, never a delivery", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const first = await claimedAttempt(db);
    await attachedRun(db, first.attempt, first.lease, 4242);
    expect(await setCheckDesired(db, first.attempt.identity.attemptId, first.lease, SUCCESS, null, T0)).toBe(true);
    const textless = fakeChecks({
      update: () => runPayload(first.attempt.identity, { status: "completed", conclusion: "success", output: null }),
    });
    const unproven = await adapterFor(db, textless.octokit).completeCheck({
      identity: first.attempt.identity,
      lease: first.lease,
      checkRunId: 4242,
      desired: SUCCESS.desired,
    });
    expect(unproven.kind).toBe("unavailable");
    if (unproven.kind === "unavailable") {
      expect(unproven.reason).toMatch(/frozen text/);
      expect(unproven.requests).toBe(1);
    }

    const otherSha = "89abcdef0123456789abcdef0123456789abcdef";
    const second = await claimedAttempt(db, { headSha: otherSha });
    await attachedRun(db, second.attempt, second.lease, 4343);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () =>
        adapterFor(
          db,
          fakeChecks({
            update: () =>
              runPayload(second.attempt.identity, { status: "completed", conclusion: "failure", output: null }),
          }).octokit,
        ),
      getCheckGate: async () => GATE,
    });
    await lifecycle.terminalize({
      handle: {
        attemptId: second.attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: otherSha,
        lease: second.lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
    });
    const released = await rowOf(db, second.attempt);
    expect(released.observed).toBe("unknown");
    expect(released.terminal_ms).toBeNull();
    expect(released.desired).toBe("failure");
    expect(released.recovery_state).toBe("remote-unconfirmed");
    expect(released.holder).toBeNull();
    expect(released.attempts).toBe(1);
  });
});

describe("frozen terminal intent (spec §7.9)", () => {
  test("an oversized or multi-line intent is bounded at persistence", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const id = attempt.identity.attemptId;
    await setCheckDesired(
      db,
      id,
      lease,
      { desired: "failure", title: "t".repeat(500), summary: `line one\nline two\n${"y".repeat(4_000)}` },
      null,
      T0,
    );
    const row = await rowOf(db, attempt);
    expect((row.desired_title as string).length).toBeLessThanOrEqual(120);
    expect((row.desired_summary as string).length).toBeLessThanOrEqual(2_000);
    expect(row.desired_summary).not.toContain("\n");
  });
});

describe("terminalize — recovery ownership", () => {
  test("a recovery-owned REVIEW attempt refuses the send even when the Check row id differs", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    // The Check row id is a per-Check UUID; the settlement is keyed by the
    // REVIEW attempt id. The two must never be conflated.
    const reviewAttemptId = "review-attempt-distinct";
    expect(attempt.identity.attemptId).not.toBe(reviewAttemptId);
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES (?, ?, '{}', 'created', ?, ?)`,
      )
      .run("delivery-recovery-owned", reviewAttemptId, T0, T0);
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settle_attempt_ms = ? WHERE attempt_id = ?")
      .run(T0, reviewAttemptId);

    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        reviewAttemptId,
        scope: attempt.identity.scope,
        githubAppId: attempt.identity.githubAppId,
        headSha: SHA,
        lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
    });

    expect(fake.updates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("in_progress");
    expect(row.recovery_state).toBe("pending");
  });
});

/** The settlement replayer's take on this Check's review attempt. */
function seedRecoveryTake(db: TestD1, attempt: CheckAttempt, reviewAttemptId: string): void {
  const own = db.raw
    .prepare("SELECT attempt_key, generation FROM review_checks WHERE id = ?")
    .get(attempt.identity.attemptId) as { attempt_key: string; generation: number };
  db.raw
    .prepare(
      `INSERT INTO review_launches (attempt_id, attempt_key, attempt_generation, state, claimed_at_ms, launched_at_ms)
       VALUES (?, ?, ?, 'launched', ?, ?)`,
    )
    .run(reviewAttemptId, own.attempt_key, own.generation, T0, T0);
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
       VALUES (?, ?, '{}', 'created', ?, ?)`,
    )
    .run(`delivery-${reviewAttemptId}`, reviewAttemptId, T0, T0);
  db.raw
    .prepare("UPDATE review_attempt_handoffs SET settle_attempt_ms = ? WHERE attempt_id = ?")
    .run(T0, reviewAttemptId);
}

describe("terminal dispatch — the recovery take fences live writers", () => {
  test("a take between the early marker read and the dispatch claim sends nothing and records no dispatch", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({
      update: () => runPayload(attempt.identity, { status: "completed", conclusion: "failure" }),
    });
    const base = adapterFor(db, fake.octokit);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => ({
        ...base,
        completeCheck: async (input) => {
          // The recovery take lands AFTER the early ownership read and BEFORE
          // the dispatch claim (the ordering QC3 F-021 describes).
          seedRecoveryTake(db, attempt, "review-attempt-dispatch-race");
          return base.completeCheck(input);
        },
      }),
      getCheckGate: async () => GATE,
    });

    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: attempt.identity.scope,
        githubAppId: attempt.identity.githubAppId,
        headSha: SHA,
        lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
    });

    expect(fake.updates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.terminal_dispatch_ms).toBeNull();
    expect(row.observed).toBe("unknown");
    // A proven zero-request refusal spends no attempt and leaves the row due.
    expect(row.attempts).toBe(0);
    expect(row.last_error).toBeNull();
    expect(row.holder).toBeNull();
    expect(await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).toHaveLength(1);
  });

  test("the replayer concluding its own Check still dispatches and records the mark", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    seedRecoveryTake(db, attempt, "review-attempt-recovery-owned");
    const fake = fakeChecks({
      update: () => runPayload(attempt.identity, { status: "completed", conclusion: "failure" }),
    });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        reviewAttemptId: "review-attempt-recovery-owned",
        scope: attempt.identity.scope,
        githubAppId: attempt.identity.githubAppId,
        headSha: SHA,
        lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
      recovery: true,
    });

    expect(fake.updates).toHaveLength(1);
    // A validated response RESOLVES the dispatch mark and records the terminal
    // observation — the mark existed and cleared, which is the green sibling.
    const row = await rowOf(db, attempt);
    expect(row.observed).toBe("failure");
    expect(row.terminal_ms).not.toBeNull();
  });

  test("live intent writes are refused once recovery owns the attempt; the replayer's own write is not", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const id = attempt.identity.attemptId;
    seedRecoveryTake(db, attempt, "review-attempt-intent-owned");

    expect(await setCheckFallbackDesired(db, id, lease, SUCCESS, T0)).toBe(false);
    expect(await setCheckDesired(db, id, lease, SUCCESS, null, T0)).toBe(false);
    expect((await rowOf(db, attempt)).desired).toBe("in_progress");
    expect(await setCheckDesired(db, id, lease, SUCCESS, null, T0, { recovery: true })).toBe(true);
    expect((await rowOf(db, attempt)).desired).toBe("success");
  });
});

describe("per-call update budget (spec §7.10)", () => {
  test("a terminalize per-call bound fires on an adapter built without its own fallback", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => Promise.withResolvers<CheckRunPayload>().promise });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const startedAt = Date.now();
    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: attempt.identity.scope,
        githubAppId: attempt.identity.githubAppId,
        headSha: SHA,
        lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
      updateBudgetMs: 100,
    });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(fake.updates).toHaveLength(1);
    const row = await rowOf(db, attempt);
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.last_error).toContain("exceeded 100ms");
    expect(row.observed).toBe("unknown");
  });
});

describe("abandonment is not a conclusion (spec §7.10 / §7.9)", () => {
test("a begin budget that expires DURING the attach still releases the attempt", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const latch = createCheckBeginLatch();
    const fake = fakeChecks({
      create: (params) => ({
        id: 4242,
        name: params.name,
        head_sha: params.head_sha,
        external_id: params.external_id,
        status: "in_progress",
        conclusion: null,
        app: { id: GITHUB_APP_ID },
      }),
    });
    const base = adapterFor(db, fake.octokit);
    const dbAtAttach = Object.create(db, {
      prepare: {
        value: (sql: string) => {
          if (sql.includes("check_run_id = COALESCE")) latch.abandon();
          return db.prepare(sql);
        },
      },
    }) as typeof db;
    const lifecycle = createCheckLifecycle({
      db: dbAtAttach,
      nowMs: () => CLOCK,
      getAdapter: () => base,
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
      latch,
    });
    expect(handle).toBeNull();
    expect(fake.creates).toHaveLength(1);

    const row = (await db.prepare(`SELECT * FROM review_checks WHERE head_sha = ?`).bind(SHA).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.check_run_id).toBe(4242);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.next_attempt_ms).toBe(T0 + 60_000);
    expect(row.desired).toBe("in_progress");
    expect(row.terminal_ms).toBeNull();
    expect(row.terminalize_outcome).toBe("no-handle");
  });

  test("an abandoned begin leaves no terminal intent, only the honest recovery state", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({
      create: (params) => ({
        id: 4242,
        name: params.name,
        head_sha: params.head_sha,
        external_id: params.external_id,
        status: "in_progress",
        conclusion: null,
        app: { id: GITHUB_APP_ID },
      }),
    });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const latch = createCheckBeginLatch();
    latch.abandon();

    const handle = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
      latch,
    });
    expect(handle).toBeNull();
    expect(fake.creates).toHaveLength(1);

    const row = (await db.prepare(`SELECT * FROM review_checks WHERE head_sha = ?`).bind(SHA).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.check_run_id).toBe(4242);
    expect(row.desired).toBe("in_progress");
    expect(row.desired_title).toBeNull();
    expect(row.desired_summary).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_ms).toBe(T0 + 60_000);
  });
});

describe("fetchCheckRun — the recovery lane's read", () => {
  test("returns the run only when its identity matches this attempt", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ get: () => runPayload(attempt.identity, { id: 4242 }) });
    const found = await adapterFor(db, fake.octokit).fetchCheckRun({ identity: attempt.identity, checkRunId: 4242 });
    expect(found.kind).toBe("found");

    const foreign = fakeChecks({ get: () => runPayload({ ...attempt.identity, externalId: "mstar-check:v1:x:1" }, { id: 4242 }) });
    expect((await adapterFor(db, foreign.octokit).fetchCheckRun({ identity: attempt.identity, checkRunId: 4242 })).kind).toBe("absent");

    const gone = fakeChecks({});
    expect((await adapterFor(db, gone.octokit).fetchCheckRun({ identity: attempt.identity, checkRunId: 4242 })).kind).toBe("absent");
  });

  test("a run id that does not echo the request is unavailable (a proxy lied)", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ get: () => runPayload(attempt.identity, { id: 111 }) });
    expect((await adapterFor(db, fake.octokit).fetchCheckRun({ identity: attempt.identity, checkRunId: 4242 })).kind).toBe("unavailable");
  });
});

describe("decideConclusion — the §7.9 gate matrix from persisted proof", () => {
  const proof = (kind: "review" | "degraded"): PublicationProof => ({
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind,
    round: 3,
    commentId: 9001,
    bodySha256: "b".repeat(64),
    confirmedMs: T0,
  });
  const normal = proof("review");
  const degraded = proof("degraded");
  const gate: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };
  const review = (verdict: string, scorePct: number | null) => ({ verdict, scorePct });
  const sha7 = SHA.slice(0, 7);

  const outcomes = [
    "pre-publication-failure",
    "degraded-not-posted",
    "publication-unknown",
    "expired",
    "local-error",
    "skipped",
  ] as const;

  test("a confirmed normal publication decides from proof: success when the gate is met, whatever the terminal outcome", () => {
    for (const outcome of outcomes) {
      for (const score of [80, 100]) {
        const decided = decideConclusion({
          executor: null,
          proof: normal,
          outcome,
          gate,
          review: review("ship it", score),
        });
        expect(decided.desired).toBe("success");
        expect(decided.summary).toBe(CHECK_SUMMARIES.gateMet(sha7, normal.round, "ship it", score, gate, null));
        expect(decided.summary).toContain('verdict "ship it"');
        expect(decided.summary).toContain(`score ${score}`);
        expect(decided.summary).toContain("floor 80");
        expect(decided.title).toBe(CHECK_NAME);
      }
    }
  });

  test("a score below the floor is failure; the summary names verdict, score, floor and allowed verdicts", () => {
    const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate, review: review("ship it", 79) });
    expect(decided.desired).toBe("failure");
    expect(decided.summary).toBe(CHECK_SUMMARIES.gateMissed(sha7, "ship it", 79, gate, null));
    expect(decided.summary).toContain('"ship it"');
    expect(decided.summary).toContain("score 79");
    expect(decided.summary).toContain("floor 80");
    expect(decided.summary).toContain("allowed: ship it");
    expect(decided.title).toBe(CHECK_NAME);
  });

  test("a verdict outside the passing set is failure even at a high score", () => {
    for (const verdict of ["needs fixes", "blocked", "incomplete"]) {
      const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate, review: review(verdict, 95) });
      expect(decided.desired).toBe("failure");
      expect(decided.summary).toBe(CHECK_SUMMARIES.gateMissed(sha7, verdict, 95, gate, null));
    }
  });

  test("a missing review row or a missing tally is an execution failure, never a pass", () => {
    for (const missing of [null, review("ship it", null)]) {
      const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate, review: missing });
      expect(decided.desired).toBe("failure");
      expect(decided.failureStatus).toBe("unknown-failure");
      expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    }
  });

  test("an unreadable proof payload is the gate-unreadable failure, never an earlier passing row", async () => {
    const db = await seededDb();
    const unreadable = proof("review");
    db.raw
      .prepare(
        `INSERT INTO reviews (id, app_id, installation_id, owner, repo, pr_number, head_sha, verdict, envelope, reviewed_at)
         VALUES ('earlier-attempt', ?, ?, ?, ?, ?, ?, 'ship it', '{"tally":{"scorePct":96}}', datetime('now'))`,
      )
      .run(APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA);
  syncReviewBotColumn(db);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"artifact":null}', ?, ?)`,
      )
      .run(
        unreadable.publicationId, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo,
        SCOPE.prNumber, SHA, T0, T0,
      );

    const read = await readPublishedReview(db, {
      scope: SCOPE,
      headSha: SHA,
      publicationId: unreadable.publicationId,
    });
    expect(read).toBeNull();
    expect(await readPublishedReview(db, { scope: SCOPE, headSha: SHA })).toBeNull();

    const decided = decideConclusion({ executor: null, proof: unreadable, outcome: "expired", gate, review: read });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("an EMPTY allowed-verdict set misses every review — a saved [] gates every Check to failure", () => {
    const empty: ReviewGate = { minScore: 0, passVerdicts: [] };
    for (const verdict of ["ship it", "needs fixes", "blocked", "incomplete"]) {
      const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate: empty, review: review(verdict, 100) });
      expect(decided.desired).toBe("failure");
    }
  });

  test("a confirmed DEGRADED publication is failure for every outcome (neutral is unreachable)", () => {
    for (const outcome of outcomes) {
      const decided = decideConclusion({ executor: null, proof: degraded, outcome, gate, review: review("ship it", 100) });
      expect(decided.desired).toBe("failure");
      expect(decided.failureStatus).toBe("unknown-failure");
      expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    }
  });

  test("no proof + pre-publication failure carries the approved wording, never the reason", () => {
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "pre-publication-failure",
      gate,
      review: null,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("an execution fault carries the settlement's stage+class text after the approved sentence", () => {
    const detail = "internal error in phase review: TypeError: the input write failed (attempt attempt-1)";
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "pre-publication-failure",
      gate,
      review: null,
      failureDetail: detail,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    // The approved sentence stands FIRST; the recorded facts follow it, bounded,
    // so a red Check already says where and what.
    expect(decided.summary.startsWith(TERMINAL_FAILURE_TEXT["unknown-failure"])).toBe(true);
    expect(decided.summary).toContain("phase review");
    expect(decided.summary).toContain("TypeError");
    // Without the detail nothing changes: the approved wording alone.
    const bare = decideConclusion({ executor: null, proof: null, outcome: "pre-publication-failure", gate, review: null });
    expect(bare.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("a credential shape inside the detail never reaches the summary", () => {
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "pre-publication-failure",
      gate,
      review: null,
      failureDetail: "internal error in phase review: Error: the token ghp_abcdefghijklmnop was refused (attempt a)",
    });
    expect(decided.summary).not.toContain("ghp_abcdefghijklmnop");
  });

  test("no proof + degraded-not-posted carries the approved wording", () => {
    const decided = decideConclusion({ executor: null, proof: null, outcome: "degraded-not-posted", gate, review: null });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("no proof + skipped (nothing to review and nothing to inherit) is neutral, never a failure", () => {
    const decided = decideConclusion({ executor: null, proof: null, outcome: "skipped", gate, review: null });
    expect(decided.desired).toBe("neutral");
    expect(decided.summary).toBe(CHECK_SUMMARIES.skipped);
  });

  const base7 = "fedcba9";
  const inherited = { headSha: SHA, reviewedHeadSha: "fedcba9876543210fedcba9876543210fedcba98" };

  test("an empty increment inherits a missed baseline gate as failure", () => {
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "skipped",
      gate,
      review: review("needs fixes", 40),
      inherited,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.summary).toBe(CHECK_SUMMARIES.inheritedGateMissed(sha7, base7, "needs fixes", 40, gate, null));
    expect(decided.summary).toContain(`No new changes at ${sha7}`);
    expect(decided.summary).toContain(base7);
    expect(decided.summary).toContain('verdict "needs fixes"');
    expect(decided.summary).not.toMatch(/approve|approved|merge gate/i);
  });

  test("an empty increment inherits a met baseline gate as success", () => {
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "skipped",
      gate,
      review: review("ship it", 92),
      inherited,
    });
    expect(decided.desired).toBe("success");
    expect(decided.summary).toBe(CHECK_SUMMARIES.inheritedGateMet(sha7, base7, "ship it", 92, gate, null));
    expect(decided.summary).toContain(`No new changes at ${sha7}`);
    expect(decided.summary).toContain(`score 92`);
    expect(decided.summary).not.toMatch(/approve|approved/i);
  });

  test("an empty increment fails closed when the current gate or the inherited score is unreadable", () => {
    const unreadable: Array<{ gate: ReviewGate | null; review: { verdict: string; scorePct: number | null } }> = [
      { gate: null, review: review("ship it", 96) },
      { gate, review: review("ship it", null) },
    ];
    for (const input of unreadable) {
      const decided = decideConclusion({ executor: null, proof: null, outcome: "skipped", ...input, inherited });
      expect(decided.desired).toBe("failure");
      expect(decided.failureStatus).toBe("unknown-failure");
      expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    }
  });

  test("an empty increment whose baseline result is unreadable fails closed with the approved wording", () => {
    const decided = decideConclusion({ executor: null, proof: null, outcome: "skipped", gate, review: null, inherited });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("no proof + publication-unknown / expired is the unconfirmed execution failure", () => {
    for (const outcome of ["publication-unknown", "expired"] as const) {
      const decided = decideConclusion({ executor: null, proof: null, outcome, gate, review: null });
      expect(decided.desired).toBe("failure");
      expect(decided.failureStatus).toBe("unknown-failure");
      expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    }
  });

  test("the deadline concludes the same approved wording whatever evidence it could not read", () => {
    const decided = decideConclusion({ executor: null, proof: null, outcome: "expired", gate, review: null });
    expect(decided.desired).toBe("failure");
    expect(decided.title).toBe(CHECK_NAME);
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("no proof + local-error carries the approved wording", () => {
    const decided = decideConclusion({ executor: null, proof: null, outcome: "local-error", gate, review: null });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("an unreadable App gate is failure — no floor, no allowed list, never a default", () => {
    for (const applied of [null, review("ship it", 100)]) {
      const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate: null, review: applied });
      expect(decided.desired).toBe("failure");
      expect(decided.failureStatus).toBe("unknown-failure");
      expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
      expect(decided.summary).not.toContain("floor");
      expect(decided.summary).not.toContain("allowed:");
    }
  });

  test("Override Invariant: needs fixes never passes even when listed in passVerdicts", () => {
    const loose: ReviewGate = { minScore: 50, passVerdicts: ["ship it", "needs fixes"] };
    const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate: loose, review: review("needs fixes", 60) });
    expect(decided.desired).toBe("failure");
    expect(decided.summary).toBe(CHECK_SUMMARIES.gateMissed(sha7, "needs fixes", 60, loose, null));
  });

  test("a lower minScore 50 lets ship it at 60 pass", () => {
    const loose: ReviewGate = { minScore: 50, passVerdicts: ["ship it"] };
    const decided = decideConclusion({ executor: null, proof: normal, outcome: "expired", gate: loose, review: review("ship it", 60) });
    expect(decided.desired).toBe("success");
    expect(decided.summary).toBe(CHECK_SUMMARIES.gateMet(sha7, normal.round, "ship it", 60, loose, null));
  });

  test("every summary is bounded and carries no review-approval verbs", () => {
    for (const decided of [
      decideConclusion({ executor: null, proof: normal, outcome: "publication-unknown", gate, review: review("ship it", 96) }),
      decideConclusion({ executor: null, proof: normal, outcome: "expired", gate, review: review("needs fixes", 40) }),
      decideConclusion({ executor: null, proof: normal, outcome: "expired", gate, review: null }),
      decideConclusion({ executor: null, proof: normal, outcome: "expired", gate: null, review: review("ship it", 96) }),
      decideConclusion({ executor: null, proof: degraded, outcome: "publication-unknown", gate, review: null }),
      decideConclusion({ executor: null, proof: null, outcome: "pre-publication-failure", gate, review: null }),
      decideConclusion({ executor: null, proof: null, outcome: "publication-unknown", gate, review: null }),
      decideConclusion({ executor: null, proof: null, outcome: "degraded-not-posted", gate, review: null }),
      decideConclusion({ executor: null, proof: null, outcome: "expired", gate, review: null }),
      decideConclusion({ executor: null, proof: null, outcome: "local-error", gate, review: null }),
    ]) {
      expect(decided.summary.length).toBeLessThanOrEqual(2_000);
      expect(decided.desired).not.toBe("in_progress");
      expect(decided.desired).not.toBe("neutral");
      expect(decided.summary).not.toMatch(/approve|approved|request changes|merge gate required|blocking/i);
      expect(decided.summary).not.toMatch(/APPROVE|REQUEST_CHANGES/);
    }
  });

  test("a preempted attempt is neutral: superseded by a newer commit, which is being reviewed", () => {
    const latest = "fedcba9876543210fedcba9876543210fedcba98";
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "preempted",
      gate: null,
      review: null,
      headSha: SHA,
      supersededByHeadSha: latest,
    });
    expect(decided).toEqual({
      desired: "neutral",
      title: CHECK_NAME,
      summary: CHECK_SUMMARIES.preempted(sha7, latest.slice(0, 7)),
    });
    expect(decided.summary).toContain("superseded by a newer commit");
    expect(decided.summary).toContain("is being reviewed");
    expect(decided.summary).toContain(`(${latest.slice(0, 7)})`);
    expect(decided.failureStatus).toBeUndefined();
  });

  test("a superseded attempt is neutral with the author-friendly superseded summary", () => {
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "superseded",
      gate: null,
      review: null,
      headSha: SHA,
    });
    expect(decided).toEqual({
      desired: "neutral",
      title: CHECK_NAME,
      summary: CHECK_SUMMARIES.superseded(sha7),
    });
    expect(decided.failureStatus).toBeUndefined();
  });

  test("a preempted attempt with no newer head still names the latest commit", () => {
    for (const supersededByHeadSha of [undefined, null, ""] as const) {
      const decided = decideConclusion({
        executor: null,
        proof: null,
        outcome: "preempted",
        gate: null,
        review: null,
        headSha: SHA,
        supersededByHeadSha,
      });
      expect(decided).toEqual({ desired: "neutral", title: CHECK_NAME, summary: CHECK_SUMMARIES.preempted(sha7, null) });
      expect(decided.summary).toContain("The latest commit is being reviewed");
      expect(decided.summary).not.toContain("()");
    }
  });

  test("progress names the head and the elapsed time", () => {
    expect(CHECK_SUMMARIES.progress("abc1234", 78_000)).toBe(
      "Review in progress for abc1234 — 1m 18s elapsed; this run reports the review of this commit.",
    );
  });
});

describe("empty increment inheritance (spec §7.9)", () => {
  const BASE_SHA = "fedcba9876543210fedcba9876543210fedcba98";
  const BASE7 = BASE_SHA.slice(0, 7);

  function seedBaselineReview(
    db: TestD1,
    verdict: string,
    scorePct: number | null,
    envelope = JSON.stringify(scorePct === null ? { verdict } : { verdict, tally: { scorePct } }),
    corruptEnvelope = false,
  ): void {
    if (corruptEnvelope) db.raw.run("PRAGMA ignore_check_constraints = ON");
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, envelope)
         VALUES (?, ?, ?, ?, ?, ?, ?,?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        BASE_SHA,
        verdict,
        SCOPE.appId,
        envelope,
      );
  syncReviewBotColumn(db);
  }

  test("the terminal Check carries the inherited baseline result, never an unconditional neutral", async () => {
    const cases: Array<{
      name: string;
      baseline: { verdict: string; scorePct: number | null } | null;
      envelope?: string;
      corruptEnvelope?: boolean;
      gate: ReviewGate | null;
      desired: CheckConclusion["desired"];
    }> = [
      { name: "baseline below the gate", baseline: { verdict: "needs fixes", scorePct: 40 }, gate: GATE, desired: "failure" },
      { name: "baseline meets the gate", baseline: { verdict: "ship it", scorePct: 92 }, gate: GATE, desired: "success" },
      { name: "readable baseline, unreadable gate", baseline: { verdict: "ship it", scorePct: 92 }, gate: null, desired: "failure" },
      { name: "unreadable baseline", baseline: null, gate: GATE, desired: "failure" },
      { name: "corrupt baseline envelope", baseline: null, envelope: "{not json", corruptEnvelope: true, gate: GATE, desired: "failure" },
      { name: "baseline envelope without a verdict", baseline: null, envelope: JSON.stringify({ tally: { scorePct: 90 } }), gate: GATE, desired: "failure" },
    ];

    for (const testCase of cases) {
      const db = await seededDb();
      if (testCase.baseline !== null) {
        seedBaselineReview(db, testCase.baseline.verdict, testCase.baseline.scorePct, testCase.envelope, testCase.corruptEnvelope);
      } else if (testCase.envelope !== undefined) {
        seedBaselineReview(db, "ship it", 100, testCase.envelope, testCase.corruptEnvelope);
      }
      const { attempt, lease } = await claimedAttempt(db);
      await attachedRun(db, attempt, lease, 4242);
      const fake = fakeChecks({
        update: () => runPayload(attempt.identity, { status: "completed", conclusion: testCase.desired }),
      });
      const lifecycle = createCheckLifecycle({
        db,
        nowMs: () => CLOCK,
        getAdapter: () => adapterFor(db, fake.octokit),
        getCheckGate: async () => testCase.gate,
      });

      await lifecycle.terminalize({
        handle: {
          attemptId: attempt.identity.attemptId,
          scope: SCOPE,
          githubAppId: GITHUB_APP_ID,
          headSha: SHA,
          lease,
        },
        publicationId: null,
        outcome: "skipped",
        inheritedHeadSha: BASE_SHA,
      });

      expect(fake.updates).toHaveLength(1);
      const row = await rowOf(db, attempt);
      expect({
        case: testCase.name,
        sent: fake.updates[0]!.raw.conclusion,
        desired: row.desired,
        observed: row.observed,
      }).toEqual({
        case: testCase.name,
        sent: testCase.desired,
        desired: testCase.desired,
        observed: testCase.desired,
      });
      const sentSummary = (fake.updates[0]!.params as ChecksUpdateParams).output.summary;
      if (testCase.baseline !== null && testCase.gate !== null) {
        expect(sentSummary).toContain(`No new changes at ${SHA.slice(0, 7)}`);
        expect(sentSummary).toContain(BASE7);
        expect(sentSummary).toContain(`verdict "${testCase.baseline.verdict}"`);
      } else {
        expect(sentSummary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
      }
    }
  });
});

describe("terminalize reads only this attempt's own publication (spec §7.9)", () => {
  test("a prior generation's applied proof does not decide this attempt's Check", async () => {
    const db = await seededDb();
    const priorId = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms,
            confirmed_ms, applied_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'applied', ?, ?, 1, 'done', ?, ?, ?, ?)`,
      )
      .run(
        priorId, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA,
        JSON.stringify({ version: 1, artifact: { payload: { verdict: "ship it", tally: { scorePct: 90 } } } }),
        JSON.stringify({
          publicationId: priorId,
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 1,
          commentId: 9001,
          bodySha256: "b".repeat(64),
          confirmedMs: T0 - 10_000,
        } satisfies PublicationProof),
        T0 - 20_000, T0 - 10_000, T0 - 10_000, T0 - 5_000,
      );

    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({
      update: () => runPayload(attempt.identity, { status: "completed", conclusion: "failure" }),
    });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
      },
      publicationId: null,
      outcome: "publication-unknown",
    });

    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.raw.conclusion).toBe("failure");
    expect((fake.updates[0]!.raw.output as { summary: string }).summary).toBe(
      TERMINAL_FAILURE_TEXT["unknown-failure"],
    );
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("failure");
    expect(row.publication_id).toBeNull();
  });

  test("a linked publication with no readable proof is UNPROVEN, never a prior generation's verdict", async () => {
    const db = await seededDb();
    const priorId = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms,
            confirmed_ms, applied_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'applied', ?, ?, 1, 'done', ?, ?, ?, ?)`,
      )
      .run(
        priorId, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA,
        JSON.stringify({ version: 1, artifact: { payload: { verdict: "ship it", tally: { scorePct: 90 } } } }),
        JSON.stringify({
          publicationId: priorId,
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 1,
          commentId: 9001,
          bodySha256: "b".repeat(64),
          confirmedMs: T0 - 10_000,
        } satisfies PublicationProof),
        T0 - 20_000, T0 - 10_000, T0 - 10_000, T0 - 5_000,
      );
    const ownId = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'degraded', 'sending', '{}', NULL, 1, 'pending', ?, ?)`,
      )
      .run(ownId, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, T0, T0);

    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({
      update: () => runPayload(attempt.identity, { status: "completed", conclusion: "failure" }),
    });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
      },
      publicationId: ownId,
      outcome: "publication-unknown",
    });

    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.raw.conclusion).toBe("failure");
    expect((fake.updates[0]!.params as ChecksUpdateParams).output.summary).toBe(
      TERMINAL_FAILURE_TEXT["unknown-failure"],
    );
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("failure");
    expect(row.publication_id).toBe(ownId);
  });
  test("a budget-exhausted rerun never adopts a prior same-head publication's verdict", async () => {
    const db = await seededDb();
    const priorId = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms,
            confirmed_ms, applied_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'applied', ?, ?, 1, 'done', ?, ?, ?, ?)`,
      )
      .run(
        priorId, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA,
        JSON.stringify({ version: 1, artifact: { payload: { verdict: "ship it", tally: { scorePct: 90 } } } }),
        JSON.stringify({
          publicationId: priorId,
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 1,
          commentId: 9001,
          bodySha256: "b".repeat(64),
          confirmedMs: T0 - 10_000,
        } satisfies PublicationProof),
        T0 - 20_000, T0 - 10_000, T0 - 10_000, T0 - 5_000,
      );

    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({
      update: () => runPayload(attempt.identity, { status: "completed", conclusion: "failure" }),
    });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const outcome = {
      kind: "budget-exhausted" as const,
      cause: "runner-deadline" as const,
      budgetWindow: "runner" as const,
      limitedBy: "tier-ceiling" as const,
      tier: "default" as const,
      budgetMs: 600_000,
      seatsDispatched: 5,
      seatsStopped: 3,
      changedLines: 402,
    };
    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
      },
      publicationId: null,
      outcome: "budget-exhausted",
      inheritedHeadSha: "f".repeat(40),
      budgetExhaustion: outcome,
    });

    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.raw.conclusion).toBe("failure");
    expect((fake.updates[0]!.raw.output as { summary: string }).summary).toBe(
      budgetExhaustedSummary(outcome),
    );
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("failure");
    expect(row.publication_id).toBeNull();
  });

});

describe("identity helpers", () => {
  test("toCheckRemote keeps the evidence fields and rejects a payload that cannot carry identity", () => {
    const identity = attempt0.attempt.identity;
    const ok = toCheckRemote(runPayload(identity));
    expect(ok).toEqual({
      id: 4242,
      name: CHECK_NAME,
      head_sha: SHA,
      external_id: identity.externalId,
      app: { id: GITHUB_APP_ID },
      status: "in_progress",
      conclusion: null,
      summary: null,
    });
    expect(toCheckRemote({ ...runPayload(identity), output: { title: "t", summary: "approved text" } })?.summary).toBe(
      "approved text",
    );
    expect(toCheckRemote({ ...runPayload(identity), output: null })?.summary).toBeNull();
    expect(toCheckRemote(null)).toBeNull();
    expect(toCheckRemote(undefined)).toBeNull();
    expect(toCheckRemote({ ...runPayload(identity), id: "not-a-number" as unknown as number })).toBeNull();
    expect(toCheckRemote({ ...runPayload(identity), external_id: 42 as unknown as string })).toBeNull();
    expect(toCheckRemote({ ...runPayload(identity), app: { id: "abc" } as unknown as { id: number } })).toBeNull();
    expect(toCheckRemote({ ...runPayload(identity), id: 4242n as unknown as number })?.id).toBe(4242);
    expect(toCheckRemote({ ...runPayload(identity), app: { id: 1001n as unknown as number } })?.app).toEqual({ id: 1001 });
  });

  test("remoteBelongsTo needs all four fields (never name alone, never PR association)", () => {
    const identity = attempt0.attempt.identity;
    expect(remoteBelongsTo(runPayload(attempt0.attempt.identity) as never, identity)).toBe(true);
    for (const broken of [
      { app: { id: 999 } },
      { external_id: "other" },
      { head_sha: "other" },
      { name: "other" },
      { app: null },
    ]) {
      expect(remoteBelongsTo(runPayload(identity, broken) as never, identity)).toBe(false);
    }
  });
});

describe("credential boundary (spec §7.6 / §7.9)", () => {
  test("a REAL Checks operation rides the commenter's one review-write mint", async () => {
    const db = await seededDb();
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2_048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const seam: AuthSeam = { constructed: [], minted: [] };
    const requests: { method: string; url: string; body: string }[] = [];
    const fetchImpl: CommenterFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ method, url, body });
      if (url.includes("/access_tokens")) {
        return new Response(
          JSON.stringify({
            token: "ghs_controlled",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write", checks: "write" },
            repository_selection: "selected",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 4242,
          name: CHECK_NAME,
          head_sha: SHA,
          external_id: expected,
          status: "in_progress",
          conclusion: null,
          app: { id: GITHUB_APP_ID },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    };

    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_owner, repo_name, check_min_score,
            created_by, created_at, updated_at)
         VALUES (?, 'default', ?, 'checks-test', ?, ?, 80, 'tester', datetime('now'), datetime('now'))`,
      )
      .run("target-details", APP_ID, SCOPE.owner, SCOPE.repo);
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES (?, 'https://reviews.example.com', '2026-12-27T00:00:00.000Z', 'operator')`,
      )
      .run(PUBLIC_ORIGIN_KEY);
    const CLOCK_T = T0;
    const attempt = await claimedAttempt(db);
    const expected = attempt.attempt.identity.externalId;
    const commenter = createReviewCommenter(
      { APP_ID: String(GITHUB_APP_ID), PRIVATE_KEY: privateKey },
      { db, nowMs: () => CLOCK_T, fetchImpl, authSeam: seam },
    );
    expect(commenter.checks).toBeDefined();

    const result = await commenter.checks!.beginCheck({ identity: attempt.attempt.identity, lease: attempt.lease });
    expect(result.kind).toBe("ready");

    const checksCall = requests.find((r) => r.url.includes("/check-runs"));
    expect(checksCall?.method).toBe("POST");
    expect(checksCall?.url).toBe("https://api.github.com/repos/acme/widgets/check-runs");
    expect(checksCall?.body).toContain(expected);
    expect(checksCall?.body).not.toContain("details_url");

    expect(seam.constructed).toHaveLength(1);
    const write = seam.minted.find((m) => m.purpose === "review-write");
    expect(write).toBeDefined();
    expect(write?.repo).toBe("widgets");
    expect(write?.installationId).toBe(SCOPE.installationId);
    expect(write?.permissions.checks).toBe("write");
    expect(write?.permissions.contents).toBe("write");
    expect(requests.findIndex((r) => r.url.includes("/access_tokens"))).toBeLessThan(
      requests.findIndex((r) => r.url.includes("/check-runs")),
    );

    await commenter
      .getInstallationToken({ scope: SCOPE, purpose: "sandbox-read" })
      .catch(() => undefined);
    const sandbox = seam.minted.find((m) => m.purpose === "sandbox-read");
    expect(sandbox?.permissions.contents).toBe("read");
    expect(sandbox?.permissions).not.toHaveProperty("checks");
    expect(seam.constructed).toHaveLength(1);
  });

  test("a renamed repository mints installation-wide instead of failing the Checks lane", async () => {
    const db = await seededDb();
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2_048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const seam: AuthSeam = { constructed: [], minted: [] };
    const mintBodies: string[] = [];
    const refusalStatus = 422;
    const fetchImpl: CommenterFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/access_tokens")) {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      mintBodies.push(typeof init?.body === "string" ? init.body : "");
      if (mintBodies.length === 1) {
        return new Response(JSON.stringify({ message: "Repository not found" }), {
          status: refusalStatus,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          token: "ghs_wide",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write", checks: "write" },
          repository_selection: "all",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    };
    const commenter = createReviewCommenter(
      { APP_ID: String(GITHUB_APP_ID), PRIVATE_KEY: privateKey },
      { db, nowMs: () => T0, fetchImpl, authSeam: seam },
    );

    const grant = await commenter.getInstallationToken({ scope: SCOPE, purpose: "review-write" });
    expect(grant.token).toBe("ghs_wide");
    expect(mintBodies).toHaveLength(2);
    expect(mintBodies[0]).toContain('"repositories"');
    expect(mintBodies[1]).not.toContain('"repositories"');
    const writeMints = seam.minted.filter((m) => m.purpose === "review-write");
    expect(writeMints).toHaveLength(2);
    expect(writeMints[0]?.installationWide).toBeUndefined();
    expect(writeMints[1]?.installationWide).toBe(true);
    expect(writeMints[1]?.permissions.checks).toBe("write");
  });

  test("the rename refusal is recognised on the error, its response, or only its message", () => {
    expect(isNameRefusal(Object.assign(new Error("boom"), { status: 404 }))).toBe(true);
    expect(isNameRefusal(Object.assign(new Error("boom"), { status: 422 }))).toBe(true);
    expect(isNameRefusal({ message: "x", response: { status: 404 } })).toBe(true);
    expect(isNameRefusal({ message: "Repository not found" })).toBe(true);
    expect(isNameRefusal(new Error("Not Found"))).toBe(true);
    expect(isNameRefusal(Object.assign(new Error("nope"), { cause: { status: 422 } }))).toBe(true);
    expect(isNameRefusal(Object.assign(new Error("boom"), { status: 500 }))).toBe(false);
    expect(isNameRefusal(new Error("rate limited"))).toBe(false);
    expect(isNameRefusal(null)).toBe(false);
    expect(isNameRefusal("plain string")).toBe(false);
  });

  test("a typed pre-dispatch refusal reports zero requests, an unknown failure stays conservative", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const notDispatched = fakeChecks({
      create: () => {
        throw new CheckRequestNotDispatched("budget exhausted — request not dispatched");
      },
    });
    const zero = await adapterFor(db, notDispatched.octokit).beginCheck({ identity: attempt.identity, lease });
    expect(zero.kind).toBe("unavailable");
    if (zero.kind === "unavailable") expect(zero.requests).toBe(0);
    expect(await runState(db, attempt)).toBe("not-sent");

    const second = await claimedAttempt(db, { headSha: SHA.replace("0", "e") });
    const wrapped = fakeChecks({
      create: () => {
        throw Object.assign(new Error("RequestError"), { cause: new CheckRequestNotDispatched("refused before dispatch") });
      },
    });
    const viaCause = await adapterFor(db, wrapped.octokit).beginCheck({ identity: second.attempt.identity, lease: second.lease });
    expect(viaCause.kind).toBe("unavailable");
    if (viaCause.kind === "unavailable") expect(viaCause.requests).toBe(0);

    const third = await claimedAttempt(db, { headSha: SHA.replace("0", "d") });
    const unknown = fakeChecks({
      create: () => {
        throw new Error("socket hangup");
      },
    });
    const conservative = await adapterFor(db, unknown.octokit).beginCheck({ identity: third.attempt.identity, lease: third.lease });
    expect(conservative.kind).toBe("unavailable");
    if (conservative.kind === "unavailable") expect(conservative.requests).toBe(1);
    expect(await runState(db, third.attempt)).toBe("sending");
  });

  test("a client whose checks surface is absent fails soft, without throwing", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const partial = { rest: { checks: { create: undefined } } } as unknown as ChecksOctokit;
    expect((await adapterFor(db, partial).beginCheck({ identity: attempt.identity, lease })).kind).toBe("unavailable");
    expect((await adapterFor(db, partial).adoptCheckRun({ identity: attempt.identity })).kind).toBe("incomplete");
    expect(
      (await adapterFor(db, partial).completeCheck({ identity: attempt.identity, lease, checkRunId: 1, desired: SUCCESS.desired })).kind,
    ).toBe("unavailable");
  });

  test("an unowned attempt produces no request even when a client is present", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0);
    expect(await setCheckCreateState(db, attempt.identity.attemptId, lease, "sending", undefined, T0)).toBe(true);
    const fake = fakeChecks({
      create: () => {
        throw new Error("must not send");
      },
      update: () => {
        throw new Error("must not send");
      },
    });
    const takeover: Lease = { holder: "reconciler", epoch: lease.epoch + 1, untilMs: lease.untilMs };
    expect((await adapterFor(db, fake.octokit).beginCheck({ identity: attempt.identity, lease: takeover })).kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);
    expect(fake.updates).toHaveLength(0);
  });
});

describe("the review-write permission set (spec §7.12)", () => {
  test("checks:write rides the one existing review-write set — no second credential", () => {
    expect(REVIEW_WRITE_PERMISSIONS.checks).toBe("write");
    expect(REVIEW_WRITE_PERMISSIONS.contents).toBe("write");
    expect(REVIEW_WRITE_PERMISSIONS.metadata).toBe("read");
    expect(REVIEW_WRITE_PERMISSIONS.pull_requests).toBe("write");
    expect(REVIEW_WRITE_PERMISSIONS.issues).toBe("write");
    expect(SANDBOX_READ_PERMISSIONS).not.toHaveProperty("checks");
  });
});

describe("the remote non-idempotency boundary (RL-12)", () => {
  test("a create whose response was lost is never blindly re-created", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const id = attempt.identity.attemptId;
    expect(await setCheckCreateState(db, id, lease, "sending", undefined, T0)).toBe(true);
    const fake = fakeChecks({ create: () => runPayload(attempt.identity) });
    const adapter = adapterFor(db, fake.octokit);

    const result = await adapter.beginCheck({ identity: attempt.identity, lease });
    expect(result.kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);

    expect(await setCheckCreateState(db, id, lease, "not-sent", undefined, T0)).toBe(false);
    expect((await adapter.beginCheck({ identity: attempt.identity, lease })).kind).toBe("unavailable");
    expect(fake.creates).toHaveLength(0);

    const row = await rowOf(db, attempt);
    expect(row.check_run_id).toBeNull();
    expect(row.create_state).toBe("sending");
    expect(row.observed).toBe("unknown");

    const adopt = fakeChecks({});
    expect((await adapterFor(db, adopt.octokit).adoptCheckRun({ identity: attempt.identity })).kind).toBe("incomplete");
    expect(adopt.creates).toHaveLength(0);
  });
});


const ATTACH_INPUT = {
  scope: SCOPE,
  githubAppId: GITHUB_APP_ID,
  headSha: SHA,
  triggeredBy: "octocat",
  action: "review",
  deliveryId: "fixture-delivery",
} as const;

function echoCreate(params: ChecksCreateParams): CheckRunPayload {
  return {
    id: 4242,
    name: CHECK_NAME,
    head_sha: params.head_sha,
    external_id: params.external_id,
    status: "in_progress",
    conclusion: null,
    app: { id: GITHUB_APP_ID },
  };
}

function countingAdoptions(
  db: TestD1,
  before?: (n: number) => void,
): { db: TestD1; adoptions: () => number } {
  let n = 0;
  const wrapped = {
    raw: db.raw,
    batch: db.batch.bind(db),
    prepare(query: string) {
      if (query.includes("lease_epoch = lease_epoch + 1") && query.includes("execution_deadline_ms = ?")) {
        n += 1;
        before?.(n);
      }
      return db.prepare(query);
    },
  } as unknown as TestD1;
  return { db: wrapped, adoptions: () => n };
}

async function attachRow(db: TestD1): Promise<Record<string, string | number | null>> {
  return (await db.prepare("SELECT * FROM review_checks ORDER BY created_ms, id LIMIT 1").first()) as Record<
    string,
    string | number | null
  >;
}

describe("attach on delivery acceptance (spec §7.7 step 4)", () => {
  test("creates exactly one run and leaves the row adoptable for the consumer", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });

    const attached = await attachCheckAtAcceptance(
      { db, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK },
      ATTACH_INPUT,
    );

    expect(attached.kind).toBe("attached");
    expect(fake.creates).toHaveLength(1);
    const row = await attachRow(db);
    expect(row.create_state).toBe("known");
    expect(row.check_run_id).toBe(4242);
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.recovery_state).toBe("pending");
    expect(row.desired).toBe("in_progress");
    expect(row.attempts).toBe(0);
    expect(row.execution_deadline_ms).toBe(T0 + CHECK_ATTACH_WINDOW_MS);
    expect(row.next_attempt_ms).toBe(T0 + CHECK_ATTACH_GRACE_MS);
  });

  test("a duplicate delivery for the same head mints no second run", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });
    const deps = { db, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK };

    expect((await attachCheckAtAcceptance(deps, ATTACH_INPUT)).kind).toBe("attached");
    const duplicate = await attachCheckAtAcceptance(deps, ATTACH_INPUT);
    expect(duplicate).toEqual({ kind: "skipped", reason: "busy" });
    expect(fake.creates).toHaveLength(1);
    const rows = (await db.prepare("SELECT COUNT(*) AS n FROM review_checks").first()) as { n: number };
    expect(rows.n).toBe(1);
  });

  test("a failing create never throws: the row goes to the recovery lane as possibly-sent", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({});

    const attached = await attachCheckAtAcceptance(
      { db, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK },
      ATTACH_INPUT,
    );

    expect(attached.kind).toBe("failed");
    expect(fake.creates).toHaveLength(1);
    const row = await attachRow(db);
    expect(row.holder).toBeNull();
    expect(row.recovery_state).toBe("remote-unconfirmed");
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_ms).toBe(T0 + 60_000);
    expect(row.check_run_id).toBeNull();
  });

  test("an unavailable Checks surface is a FAILURE, not a skip: the caller owes one warn", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const result = await attachCheckAtAcceptance({ db, adapter: adapterFor(db, null), nowMs: () => CLOCK }, ATTACH_INPUT);

    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.reason).toMatch(/no review-write Checks client/);
    const row = await attachRow(db);
    expect(row.holder).toBeNull();
    expect(row.create_state).toBe("not-sent");
    expect(row.recovery_state).toBe("pending");
    expect(row.next_attempt_ms).toBe(T0 + 60_000);
  });
});

describe("adoption of a released attach row (spec §7.9)", () => {
  test("the consumer adopts the attached run and terminalizes it inline", async () => {
    const db = await seededDb();
    CLOCK = T0;
    let externalId = "";
    const fake = fakeChecks({
      create: (params) => {
        externalId = params.external_id;
        return echoCreate(params);
      },
      update: (params) => ({
        id: params.check_run_id,
        name: CHECK_NAME,
        head_sha: SHA,
        external_id: externalId,
        status: "completed",
        conclusion: (params as ChecksUpdateParams).conclusion,
        app: { id: GITHUB_APP_ID },
      }),
    });
    const adapter = adapterFor(db, fake.octokit);
    expect((await attachCheckAtAcceptance({ db, adapter, nowMs: () => CLOCK }, ATTACH_INPUT)).kind).toBe("attached");
    const row = await attachRow(db);
    const attemptId = row.id as string;

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapter,
      getCheckGate: async () => GATE,
    });
    const handle = await lifecycle.begin({
      ...ATTACH_INPUT,
      executionDeadlineMs: CLOCK + CHECK_LEASE_MS,
    });

    expect(handle).not.toBeNull();
    expect(handle!.attemptId).toBe(attemptId);
    expect(fake.creates).toHaveLength(1);
    const adopted = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(adopted.holder).toBe(handle!.lease.holder);
    expect(adopted.lease_epoch).toBe(handle!.lease.epoch);
    expect(adopted.execution_deadline_ms).toBe(CLOCK + CHECK_LEASE_MS);

    await lifecycle.terminalize({ handle: handle!, publicationId: null, outcome: "publication-unknown" });
    expect(fake.updates).toHaveLength(1);
    const terminal = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(terminal.desired).toBe("failure");
    expect(terminal.observed).toBe("failure");
    expect(terminal.terminal_ms).not.toBeNull();
    await recordTerminalizeOutcome(db, attemptId, "completed", 5);
    const recorded = (await db.prepare("SELECT terminalize_outcome FROM review_checks WHERE id = ?").bind(attemptId).first()) as {
      terminalize_outcome: string;
    };
    expect(recorded.terminalize_outcome).toBe("completed");
  });

  test("a rerun adopts the Check its own delivery attached — the rerun key never mints a second run", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });
    const adapter = adapterFor(db, fake.octokit);
    const rerun = { triggeredBy: "check_run", action: "rerequested", rerunCheckRunId: 4242 } as const;
    expect(
      (
        await attachCheckAtAcceptance(
          { db, adapter, nowMs: () => CLOCK },
          { ...ATTACH_INPUT, ...rerun, deliveryId: "rerun-delivery" },
        )
      ).kind,
    ).toBe("attached");
    const attemptId = (await attachRow(db)).id as string;

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapter,
      getCheckGate: async () => GATE,
    });
    const handle = await lifecycle.begin({
      ...ATTACH_INPUT,
      ...rerun,
      executionDeadlineMs: CLOCK + CHECK_LEASE_MS,
    });

    // The consumer's own claim must land on the attach's key: a plain-key
    // claim would create a second Check nobody asked for and orphan the first.
    expect(handle).not.toBeNull();
    expect(handle!.attemptId).toBe(attemptId);
    expect(fake.creates).toHaveLength(1);
  });

  test("a row a live holder owns is not adopted, so the review proceeds without a handle", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db, { holder: "run-a" });
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ create: echoCreate });

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });

    expect(handle).toBeNull();
    expect(fake.creates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.holder).toBe("run-a");
    expect(row.lease_epoch).toBe(1);
  });

  test("a live, fresh delivery holder is not taken over: the consumer proceeds without a handle", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db, { holder: "delivery:attach-in-flight" });
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ create: echoCreate });

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });

    expect(handle).toBeNull();
    expect(fake.creates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.holder).toBe("delivery:attach-in-flight");
    expect(row.lease_epoch).toBe(1);
  });

  test("a stalled delivery holder is taken over, and its late write is refused by the epoch fence", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease: deliveryLease } = await claimedAttempt(db, { holder: "delivery:stalled" });
    await attachedRun(db, attempt, deliveryLease, 4242);
    await db
      .prepare("UPDATE review_checks SET updated_ms = ? WHERE id = ?")
      .bind(T0 - 6_000, attempt.identity.attemptId)
      .run();
    const fake = fakeChecks({ create: echoCreate });

    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });

    expect(handle).not.toBeNull();
    expect(handle!.attemptId).toBe(attempt.identity.attemptId);
    const adopted = await rowOf(db, attempt);
    expect(adopted.holder).toBe(handle!.lease.holder);
    expect(adopted.lease_epoch).toBe(2);
    expect(adopted.execution_deadline_ms).toBe(CLOCK + CHECK_LEASE_MS);
    expect(await releaseCheckClaim(db, attempt.identity.attemptId, deliveryLease, CLOCK)).toBe(false);
    expect((await rowOf(db, attempt)).holder).toBe(handle!.lease.holder);
  });

  test("an attach that releases between the two adoption attempts is adopted by the retry", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease: deliveryLease } = await claimedAttempt(db, {
      holder: "delivery:attach-in-flight",
      executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS,
    });
    await attachedRun(db, attempt, deliveryLease, 4242);
    const counting = countingAdoptions(db, (n) => {
      if (n !== 2) return;
      db.raw
        .prepare(
          `UPDATE review_checks
              SET holder = NULL, lease_until_ms = NULL, next_attempt_ms = ?
            WHERE id = ? AND holder = ? AND lease_epoch = ?`,
        )
        .run(T0 + CHECK_ATTACH_GRACE_MS, attempt.identity.attemptId, "delivery:attach-in-flight", 1);
    });
    const fake = fakeChecks({ create: echoCreate });
    const lifecycle = createCheckLifecycle({
      db: counting.db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });

    expect(counting.adoptions()).toBe(2);
    expect(handle).not.toBeNull();
    expect(handle!.attemptId).toBe(attempt.identity.attemptId);
    expect(handle!.lease.untilMs).toBeGreaterThan(CLOCK);
    expect(fake.creates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.holder).toBe(handle!.lease.holder);
    expect(row.lease_epoch).toBe(2);
    expect(row.execution_deadline_ms).toBe(CLOCK + CHECK_LEASE_MS);
  });

  test("the retry never waits on a consumer holder", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db, { holder: "consumer:another-run" });
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ create: echoCreate });
    const counting = countingAdoptions(db);
    const lifecycle = createCheckLifecycle({
      db: counting.db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });

    expect(handle).toBeNull();
    expect(counting.adoptions()).toBe(1);
    const row = await rowOf(db, attempt);
    expect(row.holder).toBe("consumer:another-run");
    expect(row.lease_epoch).toBe(1);
  });

  test("the retry never waits on a frozen intent", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db, {
      holder: "delivery:attach",
      executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS,
    });
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const fake = fakeChecks({ create: echoCreate });
    const counting = countingAdoptions(db);
    const lifecycle = createCheckLifecycle({
      db: counting.db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });

    expect(handle).toBeNull();
    expect(counting.adoptions()).toBe(1);
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("success");
    expect(row.holder).toBe("delivery:attach");
    expect(row.lease_epoch).toBe(1);
  });

  test("an adoption that lands after the begin budget releases the row instead of returning a handle", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });
    expect((await attachCheckAtAcceptance({ db, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK }, ATTACH_INPUT)).kind).toBe(
      "attached",
    );
    const row = await attachRow(db);
    const attemptId = row.id as string;
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const latch = createCheckBeginLatch();
    latch.abandon();

    const handle = await lifecycle.begin({
      ...ATTACH_INPUT,
      executionDeadlineMs: CLOCK + CHECK_LEASE_MS,
      latch,
    });

    expect(handle).toBeNull();
    const released = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(released.holder).toBeNull();
    expect(released.lease_until_ms).toBeNull();
    expect(released.recovery_state).toBe("remote-unconfirmed");
    expect(released.attempts).toBe(1);
    expect(released.terminalize_outcome).toBe("no-handle");
    expect(released.check_run_id).toBe(4242);
  });

  test("a terminal row is never adopted", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });
    expect(
      (await attachCheckAtAcceptance({ db, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK }, ATTACH_INPUT)).kind,
    ).toBe("attached");
    const row = await attachRow(db);
    const attemptId = row.id as string;
    await db.prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?").bind(T0, attemptId).run();

    expect(
      await adoptReleasedCheckAttempt(db, {
        attemptId,
        githubAppId: GITHUB_APP_ID,
        holder: "consumer:late",
        executionDeadlineMs: CLOCK + CHECK_LEASE_MS,
        nowMs: CLOCK,
      }),
    ).toBeNull();
  });
});

describe("consumer holder fallback (spec §7.9)", () => {
  test("begin without a review attempt id mints a random consumer:<uuid> holder and claims the row", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });

    expect(handle).not.toBeNull();
    expect(handle!.lease.holder).toMatch(/^consumer:[0-9a-f-]{36}$/);
    expect(handle!.lease.holder.startsWith("consumer:attempt:")).toBe(false);
    const row = (await db
      .prepare("SELECT * FROM review_checks WHERE id = ?")
      .bind(handle!.attemptId)
      .first()) as Record<string, string | number | null>;
    expect(row.holder).toBe(handle!.lease.holder);
    expect(row.lease_epoch).toBe(handle!.lease.epoch);
    expect(row.desired).toBe("in_progress");
    expect(fake.creates).toHaveLength(1);
  });
});

describe("skip settlement (spec §7.9 / RL-10)", () => {
  async function attachedAttempt(
    db: TestD1,
    fake: ReturnType<typeof fakeChecks>,
  ): Promise<{ attemptId: string; deliveryId: string }> {
    const result = await attachCheckAtAcceptance(
      { db, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK },
      ATTACH_INPUT,
    );
    if (result.kind !== "attached") throw new Error(`fixture: expected attached, got ${result.kind}`);
    return { attemptId: (await attachRow(db)).id as string, deliveryId: result.deliveryId };
  }

  function settlingFake(): ReturnType<typeof fakeChecks> {
    let externalId = "";
    return fakeChecks({
      create: (params) => {
        externalId = params.external_id;
        return echoCreate(params);
      },
      update: (params) => ({
        id: params.check_run_id,
        name: CHECK_NAME,
        head_sha: SHA,
        external_id: externalId,
        status: "completed",
        conclusion: (params as ChecksUpdateParams).conclusion,
        app: { id: GITHUB_APP_ID },
      }),
    });
  }

  function seedHeadReview(db: TestD1, verdict: string, scorePct: number | null): void {
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, envelope)
         VALUES (?, ?, ?, ?, ?, ?, ?,?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        SHA,
        verdict,
        SCOPE.appId,
        JSON.stringify(scorePct === null ? { verdict } : { verdict, tally: { scorePct } }),
      );
  syncReviewBotColumn(db);
  }

  async function skipHead(
    db: TestD1,
    fake: ReturnType<typeof fakeChecks>,
    gate: ReviewGate | null = GATE,
  ): Promise<{ attemptId: string; row: Record<string, string | number | null> }> {
    const { attemptId, deliveryId } = await attachedAttempt(db, fake);
    const admitted = (await db
      .prepare("SELECT execution_deadline_ms FROM review_checks WHERE id = ?")
      .bind(attemptId)
      .first()) as { execution_deadline_ms: number };
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => gate,
    });
    expect(
      await lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "already reviewed for this head",
      }),
    ).toBe(true);
    const row = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.execution_deadline_ms).toBe(admitted.execution_deadline_ms);
    return { attemptId, row };
  }

  test("a skip inherits a passing head review — success, never a neutral that masks it", async () => {
    const db = await seededDb();
    CLOCK = T0;
    seedHeadReview(db, "ship it", 92);
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("success");
    expect(fake.updates[0]!.params.output.summary).toBe(
      CHECK_SUMMARIES.sameHeadInheritedGateMet(SHA.slice(0, 7), "ship it", 92, GATE, null),
    );
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("success");
  });

  test("a skip inherits a head review below the floor — failure, never neutral", async () => {
    const db = await seededDb();
    CLOCK = T0;
    seedHeadReview(db, "ship it", 70);
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(
      CHECK_SUMMARIES.sameHeadInheritedGateMissed(SHA.slice(0, 7), "ship it", 70, GATE, null),
    );
    expect(row.desired).toBe("failure");
    expect(row.observed).toBe("failure");
  });

  test("a skip inherits a disallowed verdict above the floor — failure, never neutral", async () => {
    const db = await seededDb();
    CLOCK = T0;
    seedHeadReview(db, "needs fixes", 95);
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(
      CHECK_SUMMARIES.sameHeadInheritedGateMissed(SHA.slice(0, 7), "needs fixes", 95, GATE, null),
    );
    expect(row.desired).toBe("failure");
  });

  test("a malformed proof falls back to the reviews projection — one warning, never a throw", async () => {
    const db = await seededDb();
    CLOCK = T0;
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('broken-proof', ?, ?, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"artifact":null}', '{not json', 1, 'done', ?, ?)`,
      )
      .run(APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA, T0, T0);
    seedHeadReview(db, "needs fixes", 40);
    const fake = settlingFake();
    const { attemptId, deliveryId } = await attachedAttempt(db, fake);
    const warnings: string[] = [];
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    expect(
      await lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "already reviewed for this head",
        warn: (detail) => warnings.push(detail),
      }),
    ).toBe(true);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(
      CHECK_SUMMARIES.sameHeadInheritedGateMissed(SHA.slice(0, 7), "needs fixes", 40, GATE, null),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("publication proof unreadable");
    const row = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.desired).toBe("failure");
  });

  test("a proof read fault settles nothing — no intent frozen, one warning", async () => {
    const db = await seededDb();
    CLOCK = T0;
    seedHeadReview(db, "needs fixes", 40);
    const fake = settlingFake();
    const { attemptId, deliveryId } = await attachedAttempt(db, fake);
    const failingDb = {
      prepare: (sql: string) => {
        if (sql.includes("review_publications")) throw new Error("D1 unavailable");
        return db.prepare(sql);
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    };
    const warnings: string[] = [];
    const lifecycle = createCheckLifecycle({
      db: failingDb as never,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    expect(
      await lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "already reviewed for this head",
        warn: (detail) => warnings.push(detail),
      }),
    ).toBe(false);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("publication proof read failed");
    expect(fake.updates).toHaveLength(0);
    const row = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.desired).toBe("in_progress");
    expect(row.desired_summary).toBeNull();
    expect(row.desired_title).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect(row.holder).not.toBeNull();
  });

  test("a confirmed publication without a reviews row still settles the gate result", async () => {
    const db = await seededDb();
    CLOCK = T0;
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms,
            confirmed_ms, applied_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'confirmed', ?, ?, 1, 'done', ?, ?, ?, NULL)`,
      )
      .run(
        "confirmed-proof",
        APP_ID,
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        SHA,
        JSON.stringify({ version: 1, artifact: { payload: { verdict: "needs fixes", tally: { scorePct: 40 } } } }),
        JSON.stringify({
          publicationId: "confirmed-proof",
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 1,
          commentId: 7,
          bodySha256: "b".repeat(64),
          confirmedMs: T0,
        }),
        T0,
        T0,
        T0,
      );
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(
      CHECK_SUMMARIES.sameHeadInheritedGateMissed(SHA.slice(0, 7), "needs fixes", 40, GATE, null),
    );
    expect(row.desired).toBe("failure");
    expect(row.observed).toBe("failure");
  });

  test("a confirmed publication with no readable payload fails closed, never neutral", async () => {
    const db = await seededDb();
    CLOCK = T0;
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms, confirmed_ms)
         VALUES ('no-payload', ?, ?, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"artifact":null}', ?, 1, 'done', ?, ?, ?)`,
      )
      .run(
        APP_ID,
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        SHA,
        JSON.stringify({
          publicationId: "no-payload",
          scope: SCOPE,
          headSha: SHA,
          kind: "review",
          round: 1,
          commentId: 7,
          bodySha256: "b".repeat(64),
          confirmedMs: T0,
        }),
        T0,
        T0,
        T0,
      );
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    expect(row.desired).toBe("failure");
    expect(row.observed).toBe("failure");
  });

  test("an absent gate defers the settlement — nothing frozen, one warning", async () => {
    const db = await seededDb();
    CLOCK = T0;
    seedHeadReview(db, "needs fixes", 40);
    const fake = settlingFake();
    const { attemptId, deliveryId } = await attachedAttempt(db, fake);
    const warnings: string[] = [];
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => null,
    });

    expect(
      await lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "already reviewed for this head",
        warn: (detail) => warnings.push(detail),
      }),
    ).toBe(false);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("gate is unreadable from this lane");
    expect(fake.updates).toHaveLength(0);
    const row = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.desired).toBe("in_progress");
    expect(row.desired_summary).toBeNull();
    expect(row.terminal_ms).toBeNull();
  });

  test("a head review without a readable score fails closed, never neutral", async () => {
    const db = await seededDb();
    CLOCK = T0;
    seedHeadReview(db, "ship it", null);
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    expect(row.desired).toBe("failure");
  });

  test("a degraded publication settles failure from its own summary, not the projection", async () => {
    const db = await seededDb();
    CLOCK = T0;
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms)
         VALUES ('degraded-proof', ?, ?, ?, ?, ?, ?, 'degraded', 'confirmed', '{"version":1,"artifact":null}', ?, 1, 'done', ?, ?)`,
      )
      .run(
        APP_ID,
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        SHA,
        JSON.stringify({
          publicationId: "degraded-proof",
          scope: SCOPE,
          headSha: SHA,
          kind: "degraded",
          round: 1,
          commentId: 7,
          bodySha256: "b".repeat(64),
          confirmedMs: T0,
        }),
        T0,
        T0,
      );
    seedHeadReview(db, "ship it", 92);
    const fake = settlingFake();
    const { row } = await skipHead(db, fake);

    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("failure");
    expect(fake.updates[0]!.params.output.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    expect(row.desired).toBe("failure");
  });

  test("a skip with no published review settles the attached run neutral with the reason", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = settlingFake();
    const { attemptId, deliveryId } = await attachedAttempt(db, fake);
    const admitted = (await db
      .prepare("SELECT execution_deadline_ms FROM review_checks WHERE id = ?")
      .bind(attemptId)
      .first()) as { execution_deadline_ms: number };
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const settled = await lifecycle.settleSkipped({
      scope: SCOPE,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      attachDeliveryId: deliveryId,
      reason: "already reviewed for this head",
    });

    expect(settled).toBe(true);
    expect(fake.updates).toHaveLength(1);
    expect((fake.updates[0]!.params as ChecksUpdateParams).conclusion).toBe("neutral");
    expect(fake.updates[0]!.params.output.summary).toContain("already reviewed for this head");
    const row = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.desired).toBe("neutral");
    expect(row.observed).toBe("neutral");
    expect(row.terminal_ms).not.toBeNull();
    expect(row.recovery_state).toBe("done");
    expect(row.execution_deadline_ms).toBe(admitted.execution_deadline_ms);
  });

  test("without a Checks surface the skip freezes the neutral intent for the reconciler", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = settlingFake();
    const { attemptId, deliveryId } = await attachedAttempt(db, fake);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => null,
      getCheckGate: async () => GATE,
    });

    const settled = await lifecycle.settleSkipped({
      scope: SCOPE,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      attachDeliveryId: deliveryId,
      reason: "review paused",
    });

    expect(settled).toBe(true);
    expect(fake.updates).toHaveLength(0);
    const row = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(row.desired).toBe("neutral");
    expect(row.observed).toBe("unknown");
    expect(row.holder).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.next_attempt_ms).toBeNull();
    expect(row.terminal_ms).toBeNull();
    expect((await listCheckReconcileBatch(db, T0, RECONCILE_DEFAULTS.checkMaxAttempts, RECONCILE_DEFAULTS.checkSelectLimit)).map((candidate) => candidate.identity.attemptId)).toEqual([attemptId]);
  });
  test("a retry after a neutral settlement claims a new generation and its own run", async () => {
    const db = await seededDb();
    CLOCK = T0;
    let runSeq = 5000;
    const externalByRun = new Map<number, string>();
    const fake = fakeChecks({
      create: (params) => {
        runSeq += 1;
        externalByRun.set(runSeq, params.external_id);
        return { ...echoCreate(params), id: runSeq };
      },
      update: (params) => ({
        id: params.check_run_id,
        name: CHECK_NAME,
        head_sha: SHA,
        external_id: externalByRun.get(params.check_run_id) ?? "",
        status: "completed",
        conclusion: (params as ChecksUpdateParams).conclusion,
        app: { id: GITHUB_APP_ID },
      }),
    });
    const adapter = adapterFor(db, fake.octokit);
    const { attemptId: firstId, deliveryId } = await attachedAttempt(db, fake);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapter,
      getCheckGate: async () => GATE,
    });

    expect(
      await lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "review admission refused: pr-held",
      }),
    ).toBe(true);
    const settled = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(firstId).first()) as Record<
      string,
      string | number | null
    >;
    expect(settled.observed).toBe("neutral");
    expect(settled.terminal_ms).not.toBeNull();
    const settledRunId = settled.check_run_id as number;

    CLOCK = T0 + 60_000;
    const handle = await lifecycle.begin({ ...ATTACH_INPUT, executionDeadlineMs: CLOCK + CHECK_LEASE_MS });
    expect(handle).not.toBeNull();
    expect(handle!.attemptId).not.toBe(firstId);
    expect(fake.creates).toHaveLength(2);
    const retryRow = (await db.prepare("SELECT * FROM review_checks WHERE id = ?").bind(handle!.attemptId).first()) as Record<
      string,
      string | number | null
    >;
    expect(retryRow.generation).toBe(2);
    expect(retryRow.check_run_id).not.toBe(settledRunId);
    expect(retryRow.check_run_id).not.toBeNull();
    expect(retryRow.observed).toBe("unknown");
    expect(retryRow.terminal_ms).toBeNull();
  });
  test("a duplicate skip is a no-op: the row is already terminal", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = settlingFake();
    const { deliveryId } = await attachedAttempt(db, fake);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const settle = () =>
      lifecycle.settleSkipped({
        scope: SCOPE,
        headSha: SHA,
        triggeredBy: "octocat",
        action: "review",
        attachDeliveryId: deliveryId,
        reason: "already reviewed for this head",
      });

    expect(await settle()).toBe(true);
    expect(await settle()).toBe(false);
    expect(fake.updates).toHaveLength(1);
  });

  test("a skip never takes a live consumer holder", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db, { holder: "consumer:running" });
    await attachedRun(db, attempt, lease, 4242);
    const deliveryId = "own-delivery";
    const fake = settlingFake();
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const settled = await lifecycle.settleSkipped({
      scope: SCOPE,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      attachDeliveryId: deliveryId,
      reason: "review paused",
    });

    expect(settled).toBe(false);
    expect(fake.updates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.holder).toBe("consumer:running");
    expect(row.lease_epoch).toBe(1);
    expect(row.desired).toBe("in_progress");
    expect(row.terminal_ms).toBeNull();
  });

  test("a skip never takes a frozen intent", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const { attempt, lease } = await claimedAttempt(db, {
      holder: "delivery:attach",
      executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS,
    });
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const deliveryId = "attach";
    const fake = settlingFake();
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const settled = await lifecycle.settleSkipped({
      scope: SCOPE,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      attachDeliveryId: deliveryId,
      reason: "review paused",
    });

    expect(settled).toBe(false);
    expect(fake.updates).toHaveLength(0);
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("unknown");
  });

  test("a release fenced out by an adopting consumer is a skip, not an attach failure", async () => {
    const db = await seededDb();
    CLOCK = T0;
    const fake = fakeChecks({ create: echoCreate });
    const wrapped = {
      raw: db.raw,
      batch: db.batch.bind(db),
      prepare(query: string) {
        if (query.includes("holder = NULL") && query.includes("next_attempt_ms = ?")) {
          db.raw
            .prepare(
              `UPDATE review_checks
                  SET holder = 'consumer:winner', lease_epoch = lease_epoch + 1,
                      lease_until_ms = ?, execution_deadline_ms = ?, updated_ms = ?
                WHERE holder LIKE 'delivery:%'`,
            )
            .run(T0 + CHECK_LEASE_MS, T0 + CHECK_LEASE_MS, T0);
        }
        return db.prepare(query);
      },
    } as unknown as TestD1;

    const result = await attachCheckAtAcceptance(
      { db: wrapped, adapter: adapterFor(db, fake.octokit), nowMs: () => CLOCK },
      ATTACH_INPUT,
    );

    expect(result).toEqual({ kind: "skipped", reason: "adopted" });
  });
});


async function attachedRun(db: TestD1, attempt: CheckAttempt, lease: Lease, runId: number, now = T0): Promise<void> {
  expect(await setCheckCreateState(db, attempt.identity.attemptId, lease, "sending", undefined, now)).toBe(true);
  expect(await attachCheckRunId(db, attempt.identity.attemptId, lease, runId, now)).toBe(true);
}

async function rowOf(db: TestD1, attempt: CheckAttempt): Promise<Record<string, string | number | null>> {
  return (await db.prepare(`SELECT * FROM review_checks WHERE id = ?`).bind(attempt.identity.attemptId).first()) as Record<
    string,
    string | number | null
  >;
}

async function runState(db: TestD1, attempt: CheckAttempt): Promise<string | null> {
  return ((await rowOf(db, attempt)).create_state as string | null) ?? null;
}


describe("zero-dispatch create refusal rolls the sending mark back", () => {
  test("a lease that expires after the sending mark restores not-sent with no request", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const identity = attempt.identity;
    const fake = fakeChecks({ create: () => runPayload(identity) });
    let calls = 0;
    const adapter = createChecksAdapter({
      db,
      nowMs: () => {
        calls += 1;
        return calls >= 2 ? lease.untilMs + 1 : CLOCK;
      },
      getOctokit: async () => fake.octokit,
    });

    const result = await adapter.beginCheck({ identity, lease });
    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("unreachable");
    expect(result.requests).toBe(0);
    expect(fake.creates).toHaveLength(0);

    const row = await rowOf(db, attempt);
    expect(row.create_state).toBe("not-sent");
    expect(row.check_run_id).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.next_attempt_ms).toBeNull();
    expect(row.last_error).toBeNull();
    expect(row.external_id).toBe(identity.externalId);
    expect(row.generation).toBe(identity.generation);
    expect(row.terminal_ms).toBeNull();
    expect(row.holder).toBe(lease.holder);
    expect(row.lease_epoch).toBe(lease.epoch);
  });

  test("a pre-existing error survives the mark and the rollback untouched", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const identity = attempt.identity;
    const PRIOR = "check get failed: 502 bad gateway";
    await db
      .prepare(`UPDATE review_checks SET last_error = ? WHERE id = ?`)
      .bind(PRIOR, identity.attemptId)
      .run();

    const fake = fakeChecks({ create: () => runPayload(identity) });
    let calls = 0;
    const adapter = createChecksAdapter({
      db,
      nowMs: () => {
        calls += 1;
        return calls >= 2 ? lease.untilMs + 1 : CLOCK;
      },
      getOctokit: async () => fake.octokit,
    });

    const result = await adapter.beginCheck({ identity, lease });
    expect(result.kind).toBe("unavailable");
    const row = await rowOf(db, attempt);
    expect(row.create_state).toBe("not-sent");
    expect(row.last_error).toBe(PRIOR);
  });

  test("a stale epoch defeats the rollback: a newer holder's state is untouched", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await db
      .prepare(`UPDATE review_checks SET holder = 'other-run', lease_epoch = ?, lease_until_ms = ? WHERE id = ?`)
      .bind(lease.epoch + 1, T0 + CHECK_RECOVERY_LEASE_MS, attempt.identity.attemptId)
      .run();

    expect(
      await rollbackCheckCreateDispatch(db, attempt.identity.attemptId, lease, T0),
    ).toBe(false);
    const row = await rowOf(db, attempt);
    expect(row.holder).toBe("other-run");
    expect(row.lease_epoch).toBe(lease.epoch + 1);
    expect(row.check_run_id).toBeNull();
  });

  test("a known remote id is never disguised as unsent", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);

    expect(await rollbackCheckCreateDispatch(db, attempt.identity.attemptId, lease, T0)).toBe(false);
    const row = await rowOf(db, attempt);
    expect(row.check_run_id).toBe(4242);
    expect(row.create_state).toBe("known");
  });

  test("the rollback moves only create_state: no attempt, backoff, error or identity change", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await setCheckCreateState(db, attempt.identity.attemptId, lease, "sending", undefined, T0);
    const before = await rowOf(db, attempt);

    expect(await rollbackCheckCreateDispatch(db, attempt.identity.attemptId, lease, T0 + 1)).toBe(true);
    const after = await rowOf(db, attempt);
    expect(after.create_state).toBe("not-sent");
    for (const key of [
      "attempts", "next_attempt_ms", "last_error", "desired", "observed",
      "external_id", "generation", "check_run_id", "publication_id", "terminal_ms",
      "holder", "lease_epoch", "lease_until_ms", "bot_id", "owner", "repo", "head_sha",
    ]) {
      expect([key, after[key]]).toEqual([key, before[key]]);
    }
  });
});

describe("markQueuedBehindInflight — the held-check relabel is bounded", () => {
  const RELABEL_KEY = { headSha: SHA, triggeredBy: "octocat", action: "review", attachDeliveryId: "delivery-relabel" };

  async function relabelableRow(db: TestD1): Promise<void> {
    const result = await claimAttempt(db, {
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      triggeredBy: RELABEL_KEY.triggeredBy,
      action: RELABEL_KEY.action,
      attachDeliveryId: RELABEL_KEY.attachDeliveryId,
      holder: `delivery:${RELABEL_KEY.attachDeliveryId}`,
      nowMs: T0,
      executionDeadlineMs: T0 + CHECK_ATTACH_WINDOW_MS,
    });
    if (result.kind !== "claimed") throw new Error(`fixture: expected claimed, got ${result.kind}`);
    await attachedRun(db, result.attempt, result.lease, 4242);
    expect(await releaseCheckClaim(db, result.attempt.identity.attemptId, result.lease, T0)).toBe(true);
  }

  const relabel = (adapter: ReturnType<typeof adapterFor>, warns: string[], updateBudgetMs = 1_000) =>
    adapter.markQueuedBehindInflight!({
      scope: SCOPE,
      ...RELABEL_KEY,
      checkRunId: 4242,
      summary: "Queued behind the review in flight for this pull request.",
      updateBudgetMs,
      warn: (detail) => warns.push(detail),
    });

  test("a rejected send is ONE warn and false — it never reaches the caller as a throw", async () => {
    const db = await seededDb();
    await relabelableRow(db);
    const fake = fakeChecks({
      update: () => {
        throw Object.assign(new Error("boom"), { status: 500 });
      },
    });
    const warns: string[] = [];

    expect(await relabel(adapterFor(db, fake.octokit), warns)).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("held check relabel failed: boom");
    expect(fake.updates).toHaveLength(1);
  });

  test("a send that never answers returns false inside the budget, so the retry is never held", async () => {
    const db = await seededDb();
    await relabelableRow(db);
    const fake = fakeChecks({ update: () => new Promise<CheckRunPayload>(() => {}) });
    const warns: string[] = [];
    const started = Date.now();

    expect(await relabel(adapterFor(db, fake.octokit), warns, 25)).toBe(false);

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("exceeded 25ms");
  });

  test("no Checks surface is a silent false: nothing to send, nothing to warn about", async () => {
    const db = await seededDb();
    const warns: string[] = [];

    expect(await relabel(adapterFor(db, null), warns)).toBe(false);
    expect(warns).toHaveLength(0);
  });
});

describe("markInProgress — the queued → in_progress promotion (spec §7.9)", () => {
  const promote = (
    adapter: ReturnType<typeof adapterFor>,
    identity: CheckIdentity,
    lease: Lease,
    warns: string[] = [],
    updateBudgetMs = 1_000,
  ) =>
    adapter.markInProgress!({
      identity,
      lease,
      summary: "Review started for 0123456 — this run reports the review of this commit.",
      updateBudgetMs,
      warn: (detail) => warns.push(detail),
    });

  test("sends in_progress on the PERSISTED run id, carrying only the one summary", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    const warns: string[] = [];

    expect(await promote(adapterFor(db, fake.octokit), attempt.identity, lease, warns)).toEqual({
      kind: "settled",
      promoted: true,
    });

    expect(warns).toHaveLength(0);
    expect(fake.updates).toHaveLength(1);
    const raw = fake.updates[0]!.raw;
    expect(raw.status).toBe("in_progress");
    expect(raw.check_run_id).toBe(4242);
    expect(raw.output).toEqual({
      title: CHECK_NAME,
      summary: "Review started for 0123456 — this run reports the review of this commit.",
    });
    expect("conclusion" in raw).toBe(false);
  });

  test("an attempt with no attached run is refused without a send", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    const warns: string[] = [];

    expect(await promote(adapterFor(db, fake.octokit), attempt.identity, lease, warns)).toEqual({
      kind: "settled",
      promoted: false,
    });

    expect(fake.updates).toHaveLength(0);
    expect(warns).toHaveLength(0);
  });

  test("a lease that is no longer live refuses the send", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    CLOCK = lease.untilMs + 1;

    expect(await promote(adapterFor(db, fake.octokit), attempt.identity, lease)).toEqual({
      kind: "settled",
      promoted: false,
    });
    expect(fake.updates).toHaveLength(0);
  });

  test("a rejected send is ONE warn and false — it never reaches the caller as a throw", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({
      update: () => {
        throw Object.assign(new Error("boom"), { status: 500 });
      },
    });
    const warns: string[] = [];

    expect(await promote(adapterFor(db, fake.octokit), attempt.identity, lease, warns)).toEqual({
      kind: "settled",
      promoted: false,
    });

    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("check in-progress failed: boom");
    expect(fake.updates).toHaveLength(1);
  });

  test("a send that never answers ends at its per-call budget", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => new Promise<CheckRunPayload>(() => {}) });
    const warns: string[] = [];
    const started = Date.now();

    expect(await promote(adapterFor(db, fake.octokit), attempt.identity, lease, warns, 25)).toEqual({
      kind: "abandoned",
    });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("exceeded 25ms");
  });

  test("the lifecycle refuses a TERMINAL attempt before it consults the adapter", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    db.raw
      .prepare("UPDATE review_checks SET terminal_ms = ? WHERE id = ?")
      .run(T0, attempt.identity.attemptId);
    let adapterCalls = 0;
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () =>
        ({
          beginCheck: async () => ({ kind: "unavailable" as const, requests: 0, reason: "unused" }),
          adoptCheckRun: async () => ({ kind: "absent" as const }),
          completeCheck: async () => ({ kind: "unavailable" as const, requests: 0, reason: "unused" }),
          fetchCheckRun: async () => ({ kind: "absent" as const }),
          markInProgress: async () => {
            adapterCalls += 1;
            return { kind: "settled" as const, promoted: true };
          },
        }),
      getCheckGate: async () => GATE,
    });

    const answer = await lifecycle.markInProgress({
      handle: { attemptId: attempt.identity.attemptId, scope: SCOPE, githubAppId: GITHUB_APP_ID, headSha: SHA, lease },
      summary: "Review started for 0123456 — this run reports the review of this commit.",
      updateBudgetMs: 1_000,
      warn: () => {},
    });

    expect(answer).toEqual({ kind: "settled", promoted: false });
    expect(adapterCalls).toBe(0);
    expect((await rowOf(db, attempt)).observed).toBe("unknown");
  });

  test("the adapter refuses an attempt whose terminal intent is already frozen", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckDesired(db, attempt.identity.attemptId, lease, SUCCESS, null, T0)).toBe(true);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    const warns: string[] = [];

    const answer = await promote(adapterFor(db, fake.octokit), attempt.identity, lease, warns);

    expect(answer).toEqual({ kind: "settled", promoted: false });
    expect(fake.updates).toHaveLength(0);
    expect(warns).toHaveLength(0);
  });

  test("the lifecycle promotes the handle's owned run, and a handle with no run promotes nothing", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const handle = {
      attemptId: attempt.identity.attemptId,
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      lease,
    };
    const warns: string[] = [];
    const summary = "Review started for 0123456 — this run reports the review of this commit.";

    expect(await lifecycle.markInProgress({ handle, summary, updateBudgetMs: 1_000, warn: (d) => warns.push(d) })).toEqual({
      kind: "settled",
      promoted: false,
    });
    expect(fake.updates).toHaveLength(0);

    await attachedRun(db, attempt, lease, 4242);
    expect(await lifecycle.markInProgress({ handle, summary, updateBudgetMs: 1_000, warn: (d) => warns.push(d) })).toEqual({
      kind: "settled",
      promoted: true,
    });
    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.params.output).toEqual({ title: CHECK_NAME, summary });
    expect(warns).toHaveLength(0);
  });
});

describe("markProgress — the periodic in-progress relabel", () => {
  const summary = CHECK_SUMMARIES.progress(SHA.slice(0, 7), 45_000);

  test("markProgress relabels the attached run of the delivery with the summary and returns true, false when no run is owned", async () => {
    const db = await seededDb();
    const { attempt, lease } = await claimedAttempt(db, { attachDeliveryId: "delivery-progress" });
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity) });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });
    const warns: string[] = [];
    const progress = (attachDeliveryId: string | undefined) =>
      lifecycle.markProgress!({
        scope: SCOPE,
        headSha: SHA,
        attachDeliveryId,
        summary,
        updateBudgetMs: 1_000,
        warn: (detail) => warns.push(detail),
      });

    expect(await progress("delivery-progress")).toBe(true);
    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.params.check_run_id).toBe(4242);
    expect(fake.updates[0]!.raw.status).toBe("in_progress");
    expect(fake.updates[0]!.params.output).toEqual({ title: CHECK_NAME, summary });
    expect(warns).toHaveLength(0);
    expect((await rowOf(db, attempt)).desired).toBe("in_progress");

    expect(await progress("no-such-delivery")).toBe(false);
    expect(await progress(undefined)).toBe(false);
    expect(fake.updates).toHaveLength(1);
  });
});

describe("budget-exhausted Check vocabulary", () => {
  const TAIL =
    " — a time-budget failure, not a verdict on the PR; shrink the diff or use a tier whose ceiling covers it.";

  test("full form states tier, seconds, both seat counts and the changed lines", () => {
    const summary = budgetExhaustedSummary({
      kind: "budget-exhausted",
      cause: "runner-deadline",
      budgetWindow: "runner",
      limitedBy: "tier-ceiling" as const,
      tier: "default",
      budgetMs: 600_000,
      seatsDispatched: 5,
      seatsStopped: 3,
      changedLines: 402,
    });
    expect(summary).toBe(
      `Review budget exhausted: default review stopped at 600s with 3/5 seats stopped before finishing (402 changed lines)${TAIL}`,
    );
  });

  test("short form appends only the observed counters, in order", () => {
    const summary = budgetExhaustedSummary({
      kind: "budget-exhausted",
      cause: "consumer-deadline",
      budgetWindow: "preparation",
      limitedBy: "derived-cap" as const,
      tier: "quick",
      budgetMs: 12_500,
      seatsDispatched: 0,
      seatsStopped: 0,
      changedLines: null,
    });
    expect(summary).toBe(
      `Review budget exhausted: quick review reached its 12.5s preparation budget (consumer deadline reached); 0/0 seats stopped before finishing${TAIL}`,
    );
  });
  test("a non-positive or non-integral budget never names an impossible window", () => {
    for (const budgetMs of [-46_000, 0]) {
      const summary = budgetExhaustedSummary({
        kind: "budget-exhausted",
        cause: "consumer-deadline",
        budgetWindow: "preparation",
        limitedBy: "derived-cap" as const,
        tier: "quick",
        budgetMs,
        seatsDispatched: null,
        seatsStopped: null,
        changedLines: null,
      });
      expect(summary).toBe(
        `Review budget exhausted: quick review reached its 0s preparation budget (consumer deadline reached)${TAIL}`,
      );
    }
    const fractional = budgetExhaustedSummary({
      kind: "budget-exhausted",
      cause: "consumer-deadline",
      budgetWindow: "preparation",
      limitedBy: "derived-cap" as const,
      tier: "quick",
      budgetMs: 46_500,
      seatsDispatched: null,
      seatsStopped: null,
      changedLines: null,
    });
    expect(fractional).toBe(
      `Review budget exhausted: quick review reached its 46.5s preparation budget (consumer deadline reached)${TAIL}`,
    );
  });

  test("a killed exec with no seat evidence states the budget and omits the counters", () => {
    const summary = budgetExhaustedSummary({
      kind: "budget-exhausted",
      cause: "sandbox-kill",
      budgetWindow: "runner",
      limitedBy: "tier-ceiling" as const,
      tier: "deep",
      budgetMs: 900_000,
      seatsDispatched: null,
      seatsStopped: null,
      changedLines: 17,
    });
    expect(summary).toBe(
      `Review budget exhausted: deep review reached its 900s runner budget (sandbox execution killed at its deadline); 17 changed lines${TAIL}`,
    );
  });

  test("decideConclusion publishes one failure with that summary and no pass", () => {
    const outcome = {
      kind: "budget-exhausted" as const,
      cause: "runner-deadline" as const,
      budgetWindow: "runner" as const,
      limitedBy: "tier-ceiling" as const,
      tier: "default" as const,
      budgetMs: 600_000,
      seatsDispatched: 5,
      seatsStopped: 3,
      changedLines: 402,
    };
    const conclusion = decideConclusion({
      executor: null,
      proof: null,
      outcome: "budget-exhausted",
      gate: null,
      review: null,
      headSha: "a".repeat(40),
      budgetExhaustion: outcome,
    });
    expect(conclusion.desired).toBe("failure");
    expect(conclusion.title).toBe(CHECK_NAME);
    expect(conclusion.summary).toBe(budgetExhaustedSummary(outcome));
  });
  test("a same-head proof never outranks the typed stop — the outcome wins over a passing verdict", () => {
    const exhaustion = {
      kind: "budget-exhausted" as const,
      cause: "runner-deadline" as const,
      budgetWindow: "runner" as const,
      limitedBy: "tier-ceiling" as const,
      tier: "default" as const,
      budgetMs: 600_000,
      seatsDispatched: 5,
      seatsStopped: 3,
      changedLines: 402,
    };
    const conclusion = decideConclusion({
      executor: null,
      proof: {
        publicationId: "prior",
        scope: SCOPE,
        headSha: SHA,
        kind: "review",
        round: 1,
        commentId: 9001,
        bodySha256: "b".repeat(64),
        confirmedMs: T0 - 10_000,
      },
      outcome: "budget-exhausted",
      gate: GATE,
      review: { verdict: "ship it", scorePct: 90 },
      headSha: SHA,
      budgetExhaustion: exhaustion,
    });
    expect(conclusion.desired).toBe("failure");
    expect(conclusion.summary).toBe(budgetExhaustedSummary(exhaustion));
  });

  test("a missing record is a named refusal, never a bare TypeError", () => {
    expect(() =>
      decideConclusion({
        executor: null,
        proof: null,
        outcome: "budget-exhausted",
        gate: null,
        review: null,
        headSha: SHA,
      }),
    ).toThrow(/requires the resolved budgetExhaustion record/);
  });

});

describe("a resumed settlement acts only on the frozen generation", () => {
  function lifecycleFor(db: TestD1, onRemoteCall: () => void) {
    return createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () =>
        ({
          beginCheck: async () => {
            onRemoteCall();
            return { kind: "unavailable", reason: "must not be reached", requests: 0 };
          },
        }) as never,
      getCheckGate: async () => GATE,
    });
  }

  test("a frozen generation that has ended is never re-minted by a resumed claim", async () => {
    const db = await seededDb();
    const first = await claimedAttempt(db);
    const frozen = await readCheckIdentity(db, first.attempt.identity.attemptId);
    if (frozen === null) throw new Error("fixture: the claim wrote no identity");
    await db
      .prepare("UPDATE review_checks SET terminal_ms = ?, holder = NULL, lease_until_ms = NULL WHERE id = ?")
      .bind(T0, first.attempt.identity.attemptId)
      .run();

    let remoteCalls = 0;
    const lifecycle = lifecycleFor(db, () => {
      remoteCalls += 1;
    });
    const adopted = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: CLOCK + CHECK_LEASE_MS,
      expect: frozen,
    });

    expect(adopted).toBeNull();
    expect(remoteCalls).toBe(0);
    const rows = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_checks WHERE attempt_key = ?")
      .get(frozen.key) as { n: number };
    expect(rows.n).toBe(1);
  });

  test("a frozen pair whose row is still open is not refused by the identity check", async () => {
    const db = await seededDb();
    const attempt = await claimedAttempt(db);
    const frozen = await readCheckIdentity(db, attempt.attempt.identity.attemptId);
    if (frozen === null) throw new Error("fixture: the claim wrote no identity");

    let began = 0;
    const adapter = {
      beginCheck: async () => {
        began += 1;
        return { kind: "unavailable", reason: "test surface", requests: 0 };
      },
    } as never;
    const lifecycle = createCheckLifecycle({ db, nowMs: () => CLOCK, getAdapter: () => adapter, getCheckGate: async () => GATE });
    const adopted = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: SHA,
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: CLOCK + CHECK_LEASE_MS,
      expect: frozen,
    });

    expect(adopted).toBeNull();
    expect(began).toBe(0);
    const rows = db.raw
      .prepare("SELECT COUNT(*) AS n FROM review_checks WHERE attempt_key = ?")
      .get(frozen.key) as { n: number };
    expect(rows.n).toBe(1);
  });
});

describe("the Check excerpt of a recorded detail", () => {
  test("a long detail keeps the attempt reference and marks truncation", () => {
    const longMessage = `internal error in phase review (stage runner): Error: ${"x".repeat(600)}`;
    const detail = `${longMessage} (attempt attempt-4b-0001)`;
    const decided = decideConclusion({
      executor: null,
      proof: null,
      outcome: "pre-publication-failure",
      gate: { minScore: 80, passVerdicts: ["ship it"] },
      review: null,
      failureDetail: detail,
    });
    expect(decided.summary).toContain("(attempt attempt-4b-0001)");
    expect(decided.summary).toContain("…");
    expect(decided.summary.length).toBeLessThan(500);
  });
});

describe("boundedCheckDetail honours its cap", () => {
  test("a parenthesised token mid-text cannot inflate the tail past the cap", () => {
    // QC's repro: `[^)]+` used to cross the second `(`, so the tail swallowed
    // 262 characters and the output exceeded the cap.
    const input = `phase (attempt ${"x".repeat(241)} (attempt a)`;
    const out = boundedCheckDetail(input);
    expect(out.length).toBeLessThanOrEqual(240);
    expect(out).toContain("…");
    // A legitimate composed detail keeps its attempt reference under truncation.
    const legit = `internal error in phase review (stage runner): Error: ${"x".repeat(500)} (attempt attempt-4b-0001)`;
    const legitOut = boundedCheckDetail(legit);
    expect(legitOut.length).toBeLessThanOrEqual(240);
    expect(legitOut).toContain("(attempt attempt-4b-0001)");
    expect(legitOut).toContain("…");
  });
});

describe("the completed review's Check names its executor (migration 0126)", () => {
  const gate: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };
  const review = { verdict: "ship it", scorePct: 93 };
  const proof: PublicationProof = {
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 1,
    commentId: 9001,
    bodySha256: "c".repeat(64),
    confirmedMs: T0,
  };
  const sha7 = SHA.slice(0, 7);

  test("two Bots on one head produce different summaries, each naming its own Bot and the publishing App", () => {
    const first = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review,
      executor: { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" },
    });
    const second = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review,
      executor: { appId: APP_ID, appName: "acme-bot", botId: "bot-b", botName: "nightly-review" },
    });

    expect(first.summary).toBe(
      `${CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null)} Executed by review bot "infra-review"; published as GitHub App "acme-bot".`,
    );
    expect(first.summary).not.toBe(second.summary);
    expect(second.summary).toContain('Executed by review bot "nightly-review"');
    // The same head, the same publishing identity: only the executing Bot moved.
    expect(first.summary).toContain('published as GitHub App "acme-bot"');
    expect(second.summary).toContain('published as GitHub App "acme-bot"');
    expect(first.summary).toContain(`Review gate met for ${sha7}`);
    expect(second.summary).toContain(`Review gate met for ${sha7}`);
  });

  test("a red Check names its Bot exactly as a green one does", () => {
    const missed = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review: { verdict: "needs fixes", scorePct: 40 },
      executor: { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" },
    });
    expect(missed.desired).toBe("failure");
    expect(missed.summary).toBe(
      `${CHECK_SUMMARIES.gateMissed(sha7, "needs fixes", 40, gate, null)} Executed by review bot "infra-review"; published as GitHub App "acme-bot".`,
    );
  });

  test("an unreadable NAME renders as the id the caller already holds", () => {
    const unreadable = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review,
      executor: { appId: APP_ID, appName: null, botId: "bot-7f3a", botName: null },
    });
    expect(unreadable.summary).toContain('Executed by review bot "bot-7f3a"');
    expect(unreadable.summary).toContain(`published as GitHub App "${APP_ID}"`);
  });

  test("through the REAL read path: a nameless recorded id prints it, a missing record omits the sentence", async () => {
    const db = await seededDb();
    // A recorded id (`0126` wrote it) whose Bot row names it — then the Bot is
    // deleted, which is the shape that yields a null name for a live id.
    db.raw.prepare(`UPDATE review_bots SET name = 'infra-review' WHERE id = ?`).run(APP_ID);
    db.raw.prepare(`UPDATE review_bots SET deleted_at = datetime('now') WHERE id = ?`).run(APP_ID);

    const named = await readCheckExecutor(db, SCOPE, APP_ID);
    expect(named).toMatchObject({ botId: APP_ID, botName: null });
    expect(named).not.toBeNull();
    // A recorded id with no readable name falls back to the ID it holds.
    const recorded = decideConclusion({ proof, outcome: "expired", gate, review, executor: named });
    expect(recorded.summary).toContain(`Executed by review bot "${APP_ID}"`);
    expect(recorded.summary).toMatch(/published as GitHub App "checks-test"\.$/);

    // A missing record: the read answers null and the sentence is absent.
    const absent = await readCheckExecutor(db, SCOPE, null);
    expect(absent).toBeNull();
    const bare = decideConclusion({ proof, outcome: "expired", gate, review, executor: absent });
    expect(bare.summary).toBe(CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null));
    expect(bare.summary).not.toContain("Executed by");
  });

  test("a caller with no recorded executor states executor: null and every summary stays byte-identical", () => {
    const bare = decideConclusion({ executor: null, proof, outcome: "expired", gate, review });
    expect(bare.summary).toBe(CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null));
    expect(bare.summary).not.toContain("Executed by");

    // The failure and inheritance branches never print the line either: that
    // attempt produced no completed review of its own.
    for (const decided of [
      decideConclusion({ proof: null, outcome: "expired", gate, review: null, executor: { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" } }),
      decideConclusion({ proof: null, outcome: "skipped", gate, review: null, executor: { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" } }),
    ]) {
      expect(decided.summary).not.toContain("Executed by");
    }
  });

  test("the line is composed INTO the frozen text, so the send and the row agree verbatim", async () => {
    const db = await seededDb();
    const publicationId = crypto.randomUUID();
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms,
            confirmed_ms, applied_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'applied', ?, ?, 1, 'done', ?, ?, ?, ?)`,
      )
      .run(
        publicationId, APP_ID, SCOPE.installationId, SCOPE.owner, SCOPE.repo, SCOPE.prNumber, SHA,
        JSON.stringify({ version: 1, artifact: { payload: { verdict: "ship it", tally: { scorePct: 93 } } } }),
        JSON.stringify({ ...proof, publicationId } satisfies PublicationProof),
        T0 - 20_000, T0 - 10_000, T0 - 10_000, T0 - 5_000,
      );
    db.raw.prepare(`UPDATE review_bots SET name = 'infra-review' WHERE id = ?`).run(APP_ID);
    db.raw.prepare(`UPDATE github_apps SET github_name = 'acme-bot' WHERE id = ?`).run(APP_ID);

    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckExecutorBot(db, attempt.identity.attemptId, lease, APP_ID, T0)).toBe(APP_ID);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => gate,
    });

    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
        executorBotId: APP_ID,
      },
      publicationId,
      outcome: "expired",
    });

    const expected =
      `${CHECK_SUMMARIES.gateMet(sha7, 1, "ship it", 93, gate, null)} ` +
      `Executed by review bot "infra-review"; published as GitHub App "acme-bot".`;
    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("success");
    expect(row.desired_summary).toBe(expected);
    expect(fake.updates).toHaveLength(1);
    expect((fake.updates[0]!.params as ChecksUpdateParams).output.summary).toBe(expected);
  });
});

describe("decideConclusion's executor key is required (§7.9 sentence contract)", () => {
  const gate: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };
  const met = { verdict: "ship it", scorePct: 93 };
  const missed = { verdict: "needs fixes", scorePct: 40 };
  const proof: PublicationProof = {
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 2,
    commentId: 9001,
    bodySha256: "d".repeat(64),
    confirmedMs: T0,
  };
  const sha7 = SHA.slice(0, 7);
  const base = "fedcba9876543210fedcba9876543210fedcba98";
  const executor = { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" };
  const sentence = ` Executed by review bot "infra-review"; published as GitHub App "acme-bot".`;
  const ownHead = { headSha: SHA, reviewedHeadSha: SHA };
  const baseline = { headSha: SHA, reviewedHeadSha: base };

  test("every verdict-bearing class ends with the Bot/App sentence", () => {
    const verdictBearing: CheckConclusion[] = [
      decideConclusion({ proof, outcome: "expired", gate, review: met, executor }),
      decideConclusion({ proof, outcome: "expired", gate, review: missed, executor }),
      decideConclusion({ proof: null, outcome: "skipped", gate, review: met, inherited: baseline, executor }),
      decideConclusion({ proof: null, outcome: "skipped", gate, review: missed, inherited: baseline, executor }),
      decideConclusion({ proof: null, outcome: "skipped", gate, review: met, inherited: ownHead, executor }),
      decideConclusion({ proof: null, outcome: "skipped", gate, review: missed, inherited: ownHead, executor }),
    ];
    for (const decided of verdictBearing) {
      expect(decided.summary.endsWith(sentence)).toBe(true);
    }
  });

  test("executor: null is the documented omission — it compiles and drops the sentence", () => {
    const decided = decideConclusion({ proof, outcome: "expired", gate, review: met, executor: null });
    expect(decided.summary).toBe(CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null));
    expect(decided.summary).not.toContain("Executed by");
  });

  test("a cause-bearing class keeps its frozen wording and omits the sentence even with a known executor", () => {
    const failure = decideConclusion({ proof: null, outcome: "pre-publication-failure", gate, review: null, executor });
    expect(failure.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
    const budget = decideConclusion({
      proof: null,
      outcome: "budget-exhausted",
      gate: null,
      review: null,
      budgetExhaustion: {
        kind: "budget-exhausted",
        cause: "runner-deadline",
        budgetWindow: "runner",
        limitedBy: "tier-ceiling" as const,
        tier: "default",
        budgetMs: 600_000,
        seatsDispatched: 5,
        seatsStopped: 3,
        changedLines: 402,
      },
      executor,
    });
    expect(budget.summary).toBe(budgetExhaustedSummary({
      kind: "budget-exhausted",
      cause: "runner-deadline",
      budgetWindow: "runner",
      limitedBy: "tier-ceiling" as const,
      tier: "default",
      budgetMs: 600_000,
      seatsDispatched: 5,
      seatsStopped: 3,
      changedLines: 402,
    }));
    for (const decided of [failure, budget, decideConclusion({ proof: null, outcome: "skipped", gate, review: null, executor })]) {
      expect(decided.summary).not.toContain("Executed by");
    }
  });

  // Type-level pin, enforced by `bun run typecheck` rather than by this runner:
  // omitting the key must not compile. If `executor` ever becomes optional the
  // directive goes unused and the build fails.
  const omittingExecutorMustNotCompile = (): CheckConclusion =>
    // @ts-expect-error — `executor` is a required key; a new caller must state it.
    decideConclusion({ proof: null, outcome: "skipped", gate: null, review: null });
  void omittingExecutorMustNotCompile;
});

describe("the settlement path names the row's recorded executor", () => {
  const BASE_SHA = "fedcba9876543210fedcba9876543210fedcba98";
  const BASE7 = BASE_SHA.slice(0, 7);

  function seedBaseline(db: TestD1, verdict: string, scorePct: number): void {
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, envelope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        SCOPE.installationId,
        SCOPE.owner,
        SCOPE.repo,
        SCOPE.prNumber,
        BASE_SHA,
        verdict,
        SCOPE.appId,
        JSON.stringify({ verdict, tally: { scorePct } }),
      );
    syncReviewBotColumn(db);
  }

  test("an inherited verdict settled by the row's recorded Bot ends with the executor sentence", async () => {
    const db = await seededDb();
    seedBaseline(db, "ship it", 92);
    db.raw.prepare(`UPDATE review_bots SET name = 'infra-review' WHERE id = ?`).run(APP_ID);
    db.raw.prepare(`UPDATE github_apps SET github_name = 'acme-bot' WHERE id = ?`).run(APP_ID);
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    expect(await setCheckExecutorBot(db, attempt.identity.attemptId, lease, APP_ID, T0)).toBe(APP_ID);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    // An empty increment: no proof of its own, a readable baseline, and a
    // recorded executor on the attach row.
    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
        executorBotId: APP_ID,
      },
      publicationId: null,
      outcome: "skipped",
      inheritedHeadSha: BASE_SHA,
    });

    expect(fake.updates).toHaveLength(1);
    const sent = (fake.updates[0]!.params as ChecksUpdateParams).output.summary;
    expect(sent).toBe(
      `${CHECK_SUMMARIES.inheritedGateMet(SHA.slice(0, 7), BASE7, "ship it", 92, GATE, null)}` +
        ` Executed by review bot "infra-review"; published as GitHub App "acme-bot".`,
    );
    expect(sent.endsWith('Executed by review bot "infra-review"; published as GitHub App "acme-bot".')).toBe(true);
    expect((await rowOf(db, attempt)).desired_summary).toBe(sent);
  });

  test("the same inherited verdict on a row with NO recorded Bot omits the sentence", async () => {
    const db = await seededDb();
    seedBaseline(db, "ship it", 92);
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const fake = fakeChecks({ update: () => runPayload(attempt.identity, { status: "completed", conclusion: "success" }) });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    await lifecycle.terminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
        executorBotId: null,
      },
      publicationId: null,
      outcome: "skipped",
      inheritedHeadSha: BASE_SHA,
    });

    const sent = (fake.updates[0]!.params as ChecksUpdateParams).output.summary;
    expect(sent).toBe(CHECK_SUMMARIES.inheritedGateMet(SHA.slice(0, 7), BASE7, "ship it", 92, GATE, null));
    expect(sent).not.toContain("Executed by");
  });

  test("abandonTerminalize with a NULL recorded id omits the sentence on the inherited verdict", async () => {
    const db = await seededDb();
    seedBaseline(db, "ship it", 92);
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fakeChecks({}).octokit),
      getCheckGate: async () => GATE,
    });

    // The handle's `executorBotId` explicitly permits null: that IS the
    // documented no-recorded-executor case, so the fallback must not print
    // `"unknown"` on a verdict it inherits.
    expect(
      await lifecycle.abandonTerminalize({
        handle: {
          attemptId: attempt.identity.attemptId,
          scope: SCOPE,
          githubAppId: GITHUB_APP_ID,
          headSha: SHA,
          lease,
          executorBotId: null,
        },
        reason: "terminalize budget exceeded (100ms)",
        outcome: "skipped",
        inheritedHeadSha: BASE_SHA,
      }),
    ).toBe(true);

    const row = await rowOf(db, attempt);
    expect(row.desired).toBe("success");
    expect(row.desired_summary).toBe(
      CHECK_SUMMARIES.inheritedGateMet(SHA.slice(0, 7), BASE7, "ship it", 92, GATE, null),
    );
    expect(row.desired_summary).not.toContain("Executed by");
  });

  test("abandonTerminalize with a RECORDED id names it on the inherited verdict", async () => {
    const db = await seededDb();
    seedBaseline(db, "ship it", 92);
    db.raw.prepare(`UPDATE review_bots SET name = 'infra-review' WHERE id = ?`).run(APP_ID);
    db.raw.prepare(`UPDATE github_apps SET github_name = 'acme-bot' WHERE id = ?`).run(APP_ID);
    const { attempt, lease } = await claimedAttempt(db);
    await attachedRun(db, attempt, lease, 4242);
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fakeChecks({}).octokit),
      getCheckGate: async () => GATE,
    });

    await lifecycle.abandonTerminalize({
      handle: {
        attemptId: attempt.identity.attemptId,
        scope: SCOPE,
        githubAppId: GITHUB_APP_ID,
        headSha: SHA,
        lease,
        executorBotId: APP_ID,
      },
      reason: "terminalize budget exceeded (100ms)",
      outcome: "skipped",
      inheritedHeadSha: BASE_SHA,
    });

    const row = await rowOf(db, attempt);
    expect(row.desired_summary).toBe(
      `${CHECK_SUMMARIES.inheritedGateMet(SHA.slice(0, 7), BASE7, "ship it", 92, GATE, null)}` +
        ` Executed by review bot "infra-review"; published as GitHub App "acme-bot".`,
    );
  });
});

describe("coverage and the executor sentence are composed, not searched for", () => {
  const gate: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };
  const coverage = {
    seatsTotal: 2,
    seatsCompleted: 1,
    stoppedReason: "cap" as const,
    unreviewed: [{ seat: "correctness", scope: ["src/a.ts"], reason: "cap" }],
  };
  const seatLine = partialSeatCoverageLine(coverage);
  const proof: PublicationProof = {
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 2,
    commentId: 9001,
    bodySha256: "f".repeat(64),
    confirmedMs: T0,
  };
  const sha7 = SHA.slice(0, 7);

  test("a Bot name carrying the sentence marker cannot corrupt the insertion point", () => {
    const hostile = {
      appId: APP_ID,
      appName: "acme-bot",
      botId: "bot-a",
      botName: ` Executed by review bot "x`,
    };
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review: { verdict: "ship it", scorePct: 93, seatCoverage: coverage },
      executor: hostile,
    });
    // Facts, then coverage, then ONE sentence that is last — the marker inside
    // the name is data, never a boundary.
    expect(decided.summary).toBe(
      `${CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null)} ${seatLine}` +
        ` Executed by review bot " Executed by review bot "x"; published as GitHub App "acme-bot".`,
    );
    expect(decided.summary.endsWith('published as GitHub App "acme-bot".')).toBe(true);
    expect(decided.summary.split("Executed by review bot").length).toBe(3);
  });

  test("with executor: null a marker inside the verdict text cannot cause an insertion", () => {
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review: {
        verdict: `ship it Executed by review bot "nope`,
        scorePct: 40,
        seatCoverage: coverage,
      },
      executor: null,
    });
    // Nothing follows the coverage line: the verdict text is just data. The
    // marker survives inside it once and is never treated as a boundary.
    expect(decided.summary.endsWith(seatLine)).toBe(true);
    expect(decided.summary.split("Executed by review bot").length).toBe(2);
    expect(decided.summary).not.toContain('published as GitHub App');
  });
});

describe("partial seat coverage rides before the executor sentence", () => {
  const gate: ReviewGate = { minScore: 80, passVerdicts: ["ship it"] };
  const executor = { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" };
  const sentence = ` Executed by review bot "infra-review"; published as GitHub App "acme-bot".`;
  const coverage = {
    seatsTotal: 2,
    seatsCompleted: 1,
    stoppedReason: "cap" as const,
    unreviewed: [{ seat: "correctness", scope: ["src/a.ts"], reason: "cap" }],
  };
  const seatLine = partialSeatCoverageLine(coverage);
  const proof: PublicationProof = {
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 2,
    commentId: 9001,
    bodySha256: "e".repeat(64),
    confirmedMs: T0,
  };
  const sha7 = SHA.slice(0, 7);
  const base = "fedcba9876543210fedcba9876543210fedcba98";
  const base7 = base.slice(0, 7);

  test("the coverage text is preserved AND the sentence is final — ordinary verdicts", () => {
    for (const [review, format] of [
      [{ verdict: "ship it", scorePct: 93, seatCoverage: coverage }, () => CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null)],
      [{ verdict: "needs fixes", scorePct: 40, seatCoverage: coverage }, () => CHECK_SUMMARIES.gateMissed(sha7, "needs fixes", 40, gate, null)],
    ] as const) {
      const decided = decideConclusion({ proof, outcome: "expired", gate, review, executor });
      expect(decided.summary).toBe(`${format()} ${seatLine}${sentence}`);
      expect(decided.summary.endsWith(sentence)).toBe(true);
      expect(decided.summary).toContain(seatLine);
    }
  });

  test("the coverage text is preserved AND the sentence is final — inherited verdicts", () => {
    for (const [review, format] of [
      [
        { verdict: "ship it", scorePct: 92, seatCoverage: coverage },
        () => CHECK_SUMMARIES.inheritedGateMet(sha7, base7, "ship it", 92, gate, null),
      ],
      [
        { verdict: "needs fixes", scorePct: 40, seatCoverage: coverage },
        () => CHECK_SUMMARIES.inheritedGateMissed(sha7, base7, "needs fixes", 40, gate, null),
      ],
      [
        { verdict: "ship it", scorePct: 92, seatCoverage: coverage },
        () => CHECK_SUMMARIES.sameHeadInheritedGateMet(sha7, "ship it", 92, gate, null),
      ],
      [
        { verdict: "needs fixes", scorePct: 40, seatCoverage: coverage },
        () => CHECK_SUMMARIES.sameHeadInheritedGateMissed(sha7, "needs fixes", 40, gate, null),
      ],
    ] as const) {
      const sameHead = format().includes("since the reviewed head");
      const decided = decideConclusion({
        proof: null,
        outcome: "skipped",
        gate,
        review,
        inherited: { headSha: SHA, reviewedHeadSha: sameHead ? SHA : base },
        executor,
      });
      expect(decided.summary).toBe(`${format()} ${seatLine}${sentence}`);
      expect(decided.summary.endsWith(sentence)).toBe(true);
      expect(decided.summary).toContain(seatLine);
    }
  });

  test("a pathological coverage line gives way to the required sentence inside the 2,000-char cap", () => {
    // Three missing seats x three maximal paths: far past the remaining budget
    // once the facts and the sentence are paid for.
    const longPath = (n: number) => `src/${String(n).padStart(4, "0")}-${"a".repeat(240)}.ts`;
    const huge = {
      seatsTotal: 9,
      seatsCompleted: 1,
      stoppedReason: "cap" as const,
      unreviewed: [0, 1, 2].map((i) => ({
        seat: `seat-${i}`,
        scope: [longPath(i * 3), longPath(i * 3 + 1), longPath(i * 3 + 2)],
        reason: "cap",
      })),
    };
    const hugeLine = partialSeatCoverageLine(huge);
    // The raw line alone would swallow the sentence.
    expect(hugeLine.length).toBeGreaterThan(1_500);

    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review: { verdict: "ship it", scorePct: 93, seatCoverage: huge },
      executor,
    });
    expect(decided.summary.length).toBeLessThanOrEqual(2_000);
    expect(decided.summary.endsWith(sentence)).toBe(true);
    // The sentence is intact, not a truncated tail.
    expect(decided.summary).toContain('published as GitHub App "acme-bot".');
    // Coverage yields from its own end, keeping its headline.
    expect(decided.summary).toContain(hugeLine.slice(0, 40));
  });

  test("the same boundary holds for an inherited verdict", () => {
    const longPath = (n: number) => `src/${String(n).padStart(4, "0")}-${"b".repeat(240)}.ts`;
    const huge = {
      seatsTotal: 9,
      seatsCompleted: 1,
      stoppedReason: "cap" as const,
      unreviewed: [0, 1, 2].map((i) => ({
        seat: `seat-${i}`,
        scope: [longPath(i * 3), longPath(i * 3 + 1), longPath(i * 3 + 2)],
        reason: "cap",
      })),
    };
    const decided = decideConclusion({
      proof: null,
      outcome: "skipped",
      gate,
      review: { verdict: "ship it", scorePct: 92, seatCoverage: huge },
      inherited: { headSha: SHA, reviewedHeadSha: base },
      executor,
    });
    expect(decided.summary.length).toBeLessThanOrEqual(2_000);
    expect(decided.summary.endsWith(sentence)).toBe(true);
    expect(decided.summary).toContain('published as GitHub App "acme-bot".');
  });

  test("with no executor the coverage text still renders and nothing follows it", () => {
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate,
      review: { verdict: "ship it", scorePct: 93, seatCoverage: coverage },
      executor: null,
    });
    expect(decided.summary).toBe(`${CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 93, gate, null)} ${seatLine}`);
  });
});

describe("begin stamps the executing Bot (migration 0126)", () => {
  test("a claimed row carries the payload's Bot, on the row and on the handle", async () => {
    const db = await seededDb();
    const fake = fakeChecks({ create: echoCreate });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: "a".repeat(40),
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
      botId: APP_ID,
    });
    expect(handle?.executorBotId).toBe(APP_ID);
    const row = db.raw.query(`SELECT executor_bot_id FROM review_checks WHERE id = ?`).get(handle!.attemptId) as {
      executor_bot_id: string | null;
    };
    expect(row.executor_bot_id).toBe(APP_ID);
  });

  test("a begin that names no Bot leaves the column null — the summary then says \"unknown\"", async () => {
    const db = await seededDb();
    const fake = fakeChecks({ create: echoCreate });
    const lifecycle = createCheckLifecycle({
      db,
      nowMs: () => CLOCK,
      getAdapter: () => adapterFor(db, fake.octokit),
      getCheckGate: async () => GATE,
    });

    const handle = await lifecycle.begin({
      scope: SCOPE,
      githubAppId: GITHUB_APP_ID,
      headSha: "b".repeat(40),
      triggeredBy: "octocat",
      action: "review",
      executionDeadlineMs: T0 + CHECK_LEASE_MS,
    });
    expect(handle?.executorBotId).toBeNull();
  });
});

describe("review-gate minConfidence domain (contract §4.1)", () => {
  test("isCheckMinConfidenceValue admits only integer 0..100 and preserves 0", () => {
    expect(isCheckMinConfidenceValue(0)).toBe(true);
    expect(isCheckMinConfidenceValue(100)).toBe(true);
    expect(isCheckMinConfidenceValue(70)).toBe(true);
    for (const value of [-1, 101, 50.5, null, undefined, "80", NaN, Infinity, true, {}]) {
      expect(isCheckMinConfidenceValue(value)).toBe(false);
    }
  });
});

describe("evaluateReviewGate — Scoring V2 confidence truth table (contract §4.3/§4.5)", () => {
  const g = (minScore: number, minConfidence?: number | null, passVerdicts = ["ship it"]): ReviewGate => ({
    minScore,
    passVerdicts,
    ...(minConfidence === undefined ? {} : { minConfidence }),
  });
  const r = (verdict: string, scorePct: number | null, confidence?: PublishedReview["confidence"]): PublishedReview => ({
    verdict,
    scorePct,
    ...(confidence === undefined ? {} : { confidence }),
  });

  test("disabled minConfidence reports valid confidence and ignores a missing one", () => {
    for (const minConfidence of [undefined, null]) {
      const gate = g(80, minConfidence);
      const met = evaluateReviewGate(gate, r("ship it", 80, { pct: 84, tier: "high" }));
      expect(met.pass).toBe(true);
      expect(met.reasons).toEqual([]);
      expect(met.confidenceNote).toBe(", confidence 84% (high)");

      const legacy = evaluateReviewGate(gate, r("ship it", 85));
      expect(legacy.pass).toBe(true);
      expect(legacy.confidenceNote).toBe("");
    }
  });

  test("scorePct 0 is non-null and evaluated numerically; scorePct null fails", () => {
    const low = evaluateReviewGate(g(80), r("ship it", 0));
    expect(low.pass).toBe(false);
    expect(low.reasons).toContain("score 0 is below minScore 80");
    const zeroFloor = evaluateReviewGate(g(0, 0), r("ship it", 0, { pct: 0, tier: "low" }));
    expect(zeroFloor.pass).toBe(true);
    expect(zeroFloor.confidenceNote).toBe(", confidence 0% (low)");
    const missing = evaluateReviewGate(g(0, 0), r("ship it", 90));
    expect(missing.pass).toBe(false);
    expect(missing.confidenceNote).toBe(", confidence missing (min 0)");
    for (const scorePct of [null]) {
      const unreadable = evaluateReviewGate(g(80), r("ship it", scorePct, { pct: 90, tier: "high" }));
      expect(unreadable.pass).toBe(false);
      expect(unreadable.reasons).toContain("score is missing (no integer tally.scorePct)");
    }
  });

  test("minConfidence boundary is inclusive and below-boundary carries the readable note", () => {
    const gate = g(80, 70);
    const atBoundary = evaluateReviewGate(gate, r("ship it", 95, { pct: 70, tier: "medium" }));
    expect(atBoundary.pass).toBe(true);
    expect(atBoundary.confidenceNote).toBe(", confidence 70% (medium)");
    const below = evaluateReviewGate(gate, r("ship it", 95, { pct: 69, tier: "medium" }));
    expect(below.pass).toBe(false);
    expect(below.reasons.some((line) => line.includes("below minConfidence 70"))).toBe(true);
    expect(below.confidenceNote).toBe(", confidence 69% (medium) below min 70");
    expect(below.confidenceNote.length).toBeLessThanOrEqual(45);
    expect(/^[\x20-\x7e]*$/.test(below.confidenceNote)).toBe(true);
  });

  test("missing or malformed confidence fails closed when minConfidence is enabled", () => {
    const gate = g(80, 70);
    for (const confidence of [undefined, null, { pct: null, tier: "high" }, { pct: 90, tier: "High" }, { pct: 80, tier: "low" }] as unknown[]) {
      const decision = evaluateReviewGate(gate, r("ship it", 95, confidence as PublishedReview["confidence"]));
      expect(decision.pass).toBe(false);
      expect(decision.confidenceNote).toBe(", confidence missing (min 70)");
      expect(decision.reasons).toContain("confidence is missing on the envelope (minConfidence 70 requires confidence.pct)");
    }
  });

  test("Override Invariant: needs fixes, blocked and incomplete never pass regardless of passVerdicts", () => {
    for (const verdict of ["needs fixes", "blocked", "incomplete"]) {
      const gate = g(0, 0, ["ship it", verdict]);
      const decision = evaluateReviewGate(gate, r(verdict, 100, { pct: 100, tier: "high" }));
      expect(decision.pass).toBe(false);
      expect(decision.reasons).toContain(`verdict "${verdict}" cannot pass the review gate (override invariant)`);
    }
  });

  test("invalid runtime minConfidence fails closed", () => {
    for (const invalid of [120, 50.5, -1, "80"] as unknown[]) {
      const decision = evaluateReviewGate(g(80, invalid as number), r("ship it", 95, { pct: 95, tier: "high" }));
      expect(decision.pass).toBe(false);
      expect(decision.confidenceNote).toBe(", invalid minConfidence gate");
      expect(decision.confidenceNote.length).toBeLessThanOrEqual(45);
    }
  });

  test("an unreadable review returns the unreadable reason", () => {
    expect(evaluateReviewGate(g(80), null)).toEqual({
      pass: false,
      reasons: ["review is unreadable"],
      confidenceNote: "",
    });
  });
});

describe("decideConclusion — minConfidence and confidenceNote wiring (contract §4.4/§4.5)", () => {
  const sha7 = SHA.slice(0, 7);
  const proof: PublicationProof = {
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 2,
    commentId: 9001,
    bodySha256: "b".repeat(64),
    confirmedMs: T0,
  };
  const gate = (minScore: number, minConfidence?: number | null, passVerdicts = ["ship it"]): ReviewGate => ({
    minScore,
    passVerdicts,
    ...(minConfidence === undefined ? {} : { minConfidence }),
  });

  test("a miss caused by missing confidence stays failure, names the min, and keeps the executor sentence last", () => {
    const executor = { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" };
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: gate(80, 70),
      review: { verdict: "ship it", scorePct: 95 },
      executor,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.summary).toContain("confidence missing (min 70).");
    expect(decided.summary.endsWith('published as GitHub App "acme-bot".')).toBe(true);
  });

  test("a pass with disabled minConfidence on a V2 envelope reports confidence in the summary", () => {
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: gate(80),
      review: { verdict: "ship it", scorePct: 97, confidence: { pct: 90, tier: "high" } },
      executor: null,
    });
    expect(decided.desired).toBe("success");
    expect(decided.summary).toBe(
      CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 97, gate(80), null, undefined, ", confidence 90% (high)"),
    );
    expect(decided.summary).toContain(", confidence 90% (high).");
  });

  test("legacy summaries without confidenceNote stay byte-identical", () => {
    const legacyGate = gate(80);
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: legacyGate,
      review: { verdict: "ship it", scorePct: 85 },
      executor: null,
    });
    expect(decided.summary).toBe(CHECK_SUMMARIES.gateMet(sha7, proof.round, "ship it", 85, legacyGate, null));
  });

  test("inherited branch applies the same minConfidence floor", () => {
    const base = "fedcba9876543210fedcba9876543210fedcba98";
    const decided = decideConclusion({
      proof: null,
      outcome: "skipped",
      gate: gate(80, 70),
      review: { verdict: "ship it", scorePct: 85, confidence: { pct: 60, tier: "medium" } },
      inherited: { headSha: SHA, reviewedHeadSha: base },
      executor: null,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.summary).toContain(", confidence 60% (medium) below min 70.");
    expect(CHECK_SUMMARIES.inheritedGateMissed(sha7, base.slice(0, 7), "ship it", 85, gate(80, 70), null, undefined, ", confidence 60% (medium) below min 70")).toBe(decided.summary);
  });

  test("scorePct null stays the terminal unknown-failure even with high confidence", () => {
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: gate(80, 70),
      review: { verdict: "ship it", scorePct: null, confidence: { pct: 90, tier: "high" } },
      executor: null,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.failureStatus).toBe("unknown-failure");
    expect(decided.summary).toBe(TERMINAL_FAILURE_TEXT["unknown-failure"]);
  });

  test("invalid runtime minConfidence fails closed through decideConclusion", () => {
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: gate(80, 120),
      review: { verdict: "ship it", scorePct: 95, confidence: { pct: 95, tier: "high" } },
      executor: null,
    });
    expect(decided.desired).toBe("failure");
    expect(decided.summary).toContain(", invalid minConfidence gate.");
  });
});

describe("verdictSummary budget priority (contract §4.4)", () => {
  const proof: PublicationProof = {
    publicationId: crypto.randomUUID(),
    scope: SCOPE,
    headSha: SHA,
    kind: "review",
    round: 2,
    commentId: 9001,
    bodySha256: "e".repeat(64),
    confirmedMs: T0,
  };
  const executor = { appId: APP_ID, appName: "acme-bot", botId: "bot-a", botName: "infra-review" };
  const sentence = ` Executed by review bot "infra-review"; published as GitHub App "acme-bot".`;
  const huge = (prefix: string) => {
    const longPath = (n: number) => `src/${prefix}-${String(n).padStart(4, "0")}-${"a".repeat(240)}.ts`;
    return {
      seatsTotal: 9,
      seatsCompleted: 1,
      stoppedReason: "cap" as const,
      unreviewed: [0, 1, 2].map((i) => ({
        seat: `seat-${i}`,
        scope: [longPath(i * 3), longPath(i * 3 + 1), longPath(i * 3 + 2)],
        reason: "cap",
      })),
    };
  };

  test("a moderate coverage line keeps facts, coverage, confidence note and sentence intact", () => {
    const coverage = {
      seatsTotal: 2,
      seatsCompleted: 1,
      stoppedReason: "cap" as const,
      unreviewed: [{ seat: "correctness", scope: ["src/a.ts"], reason: "cap" }],
    };
    const seatLine = partialSeatCoverageLine(coverage);
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: { minScore: 80, passVerdicts: ["ship it"] },
      review: { verdict: "ship it", scorePct: 93, seatCoverage: coverage, confidence: { pct: 84, tier: "high" } },
      executor,
    });
    expect(decided.summary).toContain(", confidence 84% (high).");
    expect(decided.summary).toContain(seatLine);
    expect(decided.summary.endsWith(sentence)).toBe(true);
    expect(decided.summary.length).toBeLessThanOrEqual(2_000);
  });

  test("a pathological coverage line yields before the sentence and keeps the cap <= 2_000", () => {
    const decided = decideConclusion({
      proof,
      outcome: "expired",
      gate: { minScore: 80, passVerdicts: ["ship it"] },
      review: {
        verdict: "ship it",
        scorePct: 93,
        seatCoverage: huge("c"),
        confidence: { pct: 84, tier: "high" },
      },
      executor,
    });
    expect(decided.summary.length).toBeLessThanOrEqual(2_000);
    expect(decided.summary.endsWith(sentence)).toBe(true);
    expect(decided.summary).toContain('published as GitHub App "acme-bot".');
    // Facts and the sentence survive; the confidence note is allocated before coverage yields.
    expect(decided.summary.startsWith("Review gate met for ")).toBe(true);
  });

  test("legacy (no confidence) summaries remain byte-identical to the pre-change contract", () => {
    const gate = { minScore: 80, passVerdicts: ["ship it"] };
    const sha7 = SHA.slice(0, 7);
    expect(CHECK_SUMMARIES.gateMet(sha7, 2, "ship it", 90, gate, executor, undefined, "")).toBe(
      `Review gate met for ${sha7} (round 2): verdict "ship it", score 90 (floor 80; allowed: ship it). Executed by review bot "infra-review"; published as GitHub App "acme-bot".`,
    );
    expect(CHECK_SUMMARIES.gateMissed(sha7, "needs fixes", 40, gate, executor, undefined, "")).toBe(
      `Review gate missed for ${sha7}: verdict "needs fixes", score 40 (floor 80; allowed: ship it). Executed by review bot "infra-review"; published as GitHub App "acme-bot".`,
    );
  });
});
