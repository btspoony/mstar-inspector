import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { syncSplitPair, createMigratedTestD1, type TestD1 } from "../store/helpers";
import { DURATION_REPORT_WINDOW_DAYS, phaseBuckets } from "../../src/admin/duration-report";
import { readAttemptHandoff, reserveAttemptHandoff } from "../../src/store/review-route-store";
import type { ReviewJobPayload } from "../../src/contracts/review-job";

const SESSION_SECRET = ["test", "duration", "report", "session", "32-bytes!"].join("-");
const OPERATOR = "Support-Bot";
const OPERATOR_KEY = OPERATOR.toLowerCase();
const DAY_MS = 86_400_000;
const APP_ID = "11111111-2222-3333-4444-555555555555";
const APP_NUMERIC_ID = 1001;

const PAYLOAD: ReviewJobPayload = {
  installation_id: 1,
  owner: "acme",
  repo: "widgets",
  pr_number: 7,
  head_sha: "a".repeat(40),
  action: "opened",
  triggered_by: "pull_request",
  botRef: { appId: "bot-1", botId: "bot-1" },
  targetId: "target-1",
};

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR_KEY,
    DB: db,
  } as unknown as Env;
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)")
    .run(crypto.randomUUID(), OPERATOR, new Date().toISOString());
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, 'duration-bot', ?, 'duration-bot', 'enc', 'enc', ?, 'active', NULL,
               datetime('now'), datetime('now'))`,
    )
    .run(APP_ID, APP_NUMERIC_ID, OPERATOR);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  return db;
}

async function getReport(db: TestD1, query = "", login: string | null = OPERATOR): Promise<Response> {
  const headers: Record<string, string> = {};
  if (login !== null) headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin/api/runtime/duration-report${query}`, { headers }),
    envFor(db),
  );
}

type AttemptSeed = {
  attemptId: string;
  handoffState?: "owed" | "ambiguous" | "created" | "failed";
  headSha?: string;
  enqueuedMs: number | null;
  admittedMs: number;
  persistedMs?: number;
  failedMs?: number;
  launchedOnly?: boolean;
  settlingMs?: number | null;
  settledMs: number | null;
  settledEffects?: string[] | null;
  /** Raw `settled_effects` text, for shapes the settlement writer never emits. */
  settledEffectsJson?: string | null;
  check?: { key: string; generation: number; terminalMs: number | null; recoveryState?: string };
  omitCheckRow?: boolean;
};

function seedAttempt(db: TestD1, seed: AttemptSeed): void {
  const payload: ReviewJobPayload = { ...PAYLOAD, head_sha: seed.headSha ?? PAYLOAD.head_sha };
  const settlementRecord =
    seed.settledEffectsJson !== undefined
      ? seed.settledEffectsJson
      : seed.settledEffects === undefined
        ? seed.settledMs === null
          ? null
          : JSON.stringify(["publication"])
        : seed.settledEffects === null
          ? null
          : JSON.stringify(seed.settledEffects);
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms,
          created_ms, updated_ms, settling_ms, settled_ms, settled_effects)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      seed.attemptId,
      seed.attemptId,
      JSON.stringify(payload),
      seed.handoffState ?? "created",
      seed.enqueuedMs,
      seed.admittedMs,
      seed.admittedMs,
      seed.settlingMs ?? null,
      seed.settledMs,
      settlementRecord,
    );
  const hasLaunch =
    seed.persistedMs !== undefined ||
    seed.failedMs !== undefined ||
    seed.launchedOnly === true ||
    seed.check !== undefined;
  if (!hasLaunch) return;
  const launchState =
    seed.failedMs !== undefined ? "failed" : seed.persistedMs === undefined ? "launched" : "persisted";
  db.raw
    .prepare(
      `INSERT INTO review_launches
         (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, failed_at_ms,
          result_json, result_outcome, attempt_key, attempt_generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      seed.attemptId,
      launchState,
      seed.admittedMs,
      seed.admittedMs,
      seed.persistedMs ?? null,
      seed.failedMs ?? null,
      seed.persistedMs === undefined ? null : "{}",
      launchState === "persisted" ? "persisted" : launchState === "failed" ? "failed" : null,
      seed.check?.key ?? null,
      seed.check?.generation ?? null,
    );
  if (seed.check === undefined || seed.omitCheckRow === true) return;
  db.raw
    .prepare(
      `INSERT INTO review_checks
         (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha,
          triggered_by, action, attempt_key, generation, external_id, create_state,
          execution_deadline_ms, desired, observed, recovery_state, attempts, terminal_ms,
          created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'duration-report', 'review', ?, ?, ?, 'not-sent',
               ?, 'in_progress', 'unknown', ?, 0, ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      APP_ID,
      APP_NUMERIC_ID,
      payload.installation_id,
      payload.owner,
      payload.repo,
      payload.pr_number,
      payload.head_sha,
      seed.check.key,
      seed.check.generation,
      `ext-${seed.attemptId}`,
      seed.admittedMs + 4 * DAY_MS,
      seed.check.recoveryState ?? (seed.check.terminalMs === null ? "pending" : "done"),
      seed.check.terminalMs,
      seed.admittedMs,
      seed.check.terminalMs ?? seed.admittedMs,
    );
}

describe("the phase buckets", () => {
  test("are disjoint and sum to the end-to-end interval", () => {
    const buckets = phaseBuckets({
      enqueuedMs: 1_000,
      admittedMs: 4_000,
      executionEndMs: 34_000,
      settledMs: 40_000,
    });
    expect(buckets).toEqual({
      queueWaitMs: 3_000,
      executionMs: 30_000,
      publicationMs: 6_000,
      totalMs: 39_000,
    });
    expect(buckets!.queueWaitMs + buckets!.executionMs + buckets!.publicationMs).toBe(buckets!.totalMs);
  });

  test("answer a missing or out-of-order boundary with null, never a zero", () => {
    expect(
      phaseBuckets({ enqueuedMs: null, admittedMs: 4_000, executionEndMs: 34_000, settledMs: 40_000 }),
    ).toBeNull();
    expect(
      phaseBuckets({ enqueuedMs: 1_000, admittedMs: 4_000, executionEndMs: null, settledMs: 40_000 }),
    ).toBeNull();
    expect(
      phaseBuckets({ enqueuedMs: 1_000, admittedMs: 4_000, executionEndMs: 34_000, settledMs: null }),
    ).toBeNull();
    expect(
      phaseBuckets({ enqueuedMs: 1_000, admittedMs: 4_000, executionEndMs: 3_000, settledMs: 40_000 }),
    ).toBeNull();
  });
});

describe("GET /_internal_admin/api/runtime/duration-report", () => {
  test("reports the stated window, the sample size and the tail percentiles", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "attempt-a",
      enqueuedMs: t0,
      admittedMs: t0 + 2_000,
      persistedMs: t0 + 32_000,
      settledMs: t0 + 40_000,
    });
    seedAttempt(db, {
      attemptId: "attempt-b",
      enqueuedMs: t0 - 5_000,
      admittedMs: t0,
      persistedMs: t0 + 10_000,
      settledMs: t0 + 25_000,
    });
    seedAttempt(db, {
      attemptId: "attempt-c",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 21_000,
    });

    const res = await getReport(db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      window: { days: number; startMs: number; endMs: number };
      sampleSize: number;
      total: unknown;
      phases: { queueWait: unknown; execution: unknown; publication: unknown };
      excluded: Record<string, number>;
      cutoff: unknown;
    };
    expect(body.window.days).toBe(DURATION_REPORT_WINDOW_DAYS);
    expect(body.window.endMs - body.window.startMs).toBe(DURATION_REPORT_WINDOW_DAYS * DAY_MS);
    expect(body.sampleSize).toBe(3);
    expect(body.total).toEqual({ p50Ms: 30_000, p90Ms: 40_000, maxMs: 40_000 });
    expect(body.phases.queueWait).toEqual({ p50Ms: 2_000, p90Ms: 5_000, maxMs: 5_000 });
    expect(body.phases.execution).toEqual({ p50Ms: 20_000, p90Ms: 30_000, maxMs: 30_000 });
    expect(body.phases.publication).toEqual({ p50Ms: 8_000, p90Ms: 15_000, maxMs: 15_000 });
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
    expect(body.cutoff).toBeNull();
  });

  test("a candidate cap reports the observed cutoff and which phase crossed it", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "attempt-a",
      enqueuedMs: t0,
      admittedMs: t0 + 2_000,
      persistedMs: t0 + 32_000,
      settledMs: t0 + 40_000,
    });
    seedAttempt(db, {
      attemptId: "attempt-b",
      enqueuedMs: t0,
      admittedMs: t0 + 5_000,
      persistedMs: t0 + 15_000,
      settledMs: t0 + 30_000,
    });
    seedAttempt(db, {
      attemptId: "attempt-c",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 21_000,
    });

    const wide = (await (await getReport(db, "?capMs=28000")).json()) as {
      cutoff: {
        capMs: number;
        over: number;
        share: number | null;
        crossed: { queueWait: number; execution: number; publication: number };
      };
    };
    expect(wide.cutoff.capMs).toBe(28_000);
    expect(wide.cutoff.over).toBe(2);
    expect(wide.cutoff.share).toBeCloseTo(2 / 3);
    expect(wide.cutoff.crossed).toEqual({ queueWait: 0, execution: 1, publication: 1 });

    const narrow = (await (await getReport(db, "?capMs=3000")).json()) as typeof wide;
    expect(narrow.cutoff.over).toBe(3);
    expect(narrow.cutoff.crossed).toEqual({ queueWait: 1, execution: 2, publication: 0 });
  });

  test("counts every unusable boundary as no-boundary instead of a zero", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "complete",
      enqueuedMs: t0,
      admittedMs: t0 + 2_000,
      persistedMs: t0 + 32_000,
      settledMs: t0 + 40_000,
    });
    seedAttempt(db, {
      attemptId: "no-queue-stamp",
      enqueuedMs: null,
      admittedMs: t0,
      persistedMs: t0 + 10_000,
      settledMs: t0 + 20_000,
    });
    seedAttempt(db, { attemptId: "no-launch", enqueuedMs: t0, admittedMs: t0, settledMs: t0 + 5_000 });
    seedAttempt(db, {
      attemptId: "out-of-order",
      enqueuedMs: t0,
      admittedMs: t0 + 5_000,
      persistedMs: t0 + 2_000,
      settledMs: t0 + 9_000,
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: { p50Ms: number; p90Ms: number; maxMs: number } | null;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(1);
    expect(body.total).toEqual({ p50Ms: 40_000, p90Ms: 40_000, maxMs: 40_000 });
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 3,
      unsettled: 0,
      "pre-prepare": 0,
    });
  });

  test("a settled attempt with no durable result is not measured: the settling start is not a boundary", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "outcome-unconfirmed",
      enqueuedMs: t0,
      admittedMs: t0,
      launchedOnly: true,
      settlingMs: t0 + 20_000,
      settledMs: t0 + 30_000,
    });
    seedAttempt(db, {
      attemptId: "confirmed-failure",
      enqueuedMs: t0,
      admittedMs: t0,
      failedMs: t0 + 20_000,
      settlingMs: t0 + 25_000,
      settledMs: t0 + 30_000,
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 1,
      unsettled: 1,
      "pre-prepare": 0,
    });
  });

  test("unsettled: an admitted attempt with no settlement instant is counted, not zeroed", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "running",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 10_000,
      settledMs: null,
    });
    seedAttempt(db, { attemptId: "admitted", enqueuedMs: t0, admittedMs: t0, settledMs: null });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 2,
      "pre-prepare": 0,
    });
  });

  test("pre-prepare: a definite create rejection is named, not merged with no-boundary", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, { attemptId: "create-rejected", handoffState: "failed", enqueuedMs: t0, admittedMs: t0, settledMs: null });
    seedAttempt(db, { attemptId: "settled-without-launch", enqueuedMs: t0, admittedMs: t0, settledMs: t0 + 5_000 });

    const body = (await (await getReport(db)).json()) as { excluded: Record<string, number> };
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 1,
      unsettled: 0,
      "pre-prepare": 1,
    });
  });

  test("check-open-at-settle: a Check not proven closed at the settle instant is not measured", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "check-late",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 30_000,
      settledMs: t0 + 40_000,
      check: { key: "check-late", generation: 1, terminalMs: t0 + 55_000 },
    });
    seedAttempt(db, {
      attemptId: "check-open",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 30_000,
      settledMs: t0 + 40_000,
      check: { key: "check-open", generation: 1, terminalMs: null },
    });
    seedAttempt(db, {
      attemptId: "check-missing",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 30_000,
      settledMs: t0 + 40_000,
      check: { key: "check-missing", generation: 1, terminalMs: null },
      omitCheckRow: true,
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.excluded).toEqual({
      "check-open-at-settle": 3,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
  });

  test("check-open-at-settle: a locally abandoned Check is not a conclusion at the settle instant", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    // note: `terminal_ms` is set, but a local error is not a delivered conclusion:
    // the same proof rule the settlement applies refuses to measure this row.
    seedAttempt(db, {
      attemptId: "check-local-error",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 30_000,
      settledMs: t0 + 40_000,
      check: { key: "check-local-error", generation: 1, terminalMs: t0 + 30_000, recoveryState: "local-error" },
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.excluded).toEqual({
      "check-open-at-settle": 1,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
  });

  test("a dead-lettered settlement counts under unsettled, never as a bucket", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "dead-lettered",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: null,
      settledEffects: ["failure-row"],
      check: { key: "dead-lettered", generation: 1, terminalMs: t0 + 30_000, recoveryState: "local-error" },
    });
    // note: The settlement left the incomplete lane by name and never certified a
    // mark; the report counts it as unsettled, exactly like any owed settlement.
    db.raw
      .prepare("UPDATE review_attempt_handoffs SET settlement_dead_letter = 'check-local-abandoned' WHERE attempt_id = ?")
      .run("dead-lettered");

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 1,
      "pre-prepare": 0,
    });
  });

  test("a Check concluded at or before the settle instant keeps its interval", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "check-early",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 40_000,
      check: { key: "check-early", generation: 1, terminalMs: t0 + 30_000 },
    });
    seedAttempt(db, {
      attemptId: "check-at-settle",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 40_000,
      check: { key: "check-at-settle", generation: 1, terminalMs: t0 + 40_000 },
    });
    seedAttempt(db, {
      attemptId: "no-check",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 40_000,
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(3);
    expect(body.total).toEqual({ p50Ms: 40_000, p90Ms: 40_000, maxMs: 40_000 });
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
  });

  test("no-settlement-record: a settlement without its completion record is excluded by rule", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "legacy-a",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 30_000,
      settledEffects: null,
    });
    seedAttempt(db, {
      attemptId: "legacy-b",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 40_000,
      settledEffects: null,
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      total: unknown;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 2,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
  });

  test("the settlement record is a top-level JSON array — every other shape is excluded, never a 500", async () => {
    const cases: Array<{ label: string; json: string | null; measured: boolean }> = [
      { label: "an empty array still records the settlement", json: "[]", measured: true },
      { label: "an array of landed effects", json: '["publication"]', measured: true },
      { label: "an array of arrays is still an array", json: '[["publication"]]', measured: true },
      { label: "an object is not the record", json: '{"effects":["publication"]}', measured: false },
      { label: "a scalar string is not the record", json: '"publication"', measured: false },
      { label: "JSON null is not the record", json: "null", measured: false },
      { label: "malformed text is not the record and does not fail the read", json: '{"effects":', measured: false },
      { label: "NULL is no record", json: null, measured: false },
    ];
    for (const entry of cases) {
      const db = fixture();
      const t0 = Date.now() - 3_600_000;
      seedAttempt(db, {
        attemptId: "settlement-shape",
        enqueuedMs: t0,
        admittedMs: t0,
        persistedMs: t0 + 20_000,
        settledMs: t0 + 30_000,
        settledEffectsJson: entry.json,
      });
      const res = await getReport(db);
      expect(res.status, entry.label).toBe(200);
      const body = (await res.json()) as {
        sampleSize: number;
        excluded: Record<string, number>;
      };
      expect(body.sampleSize, entry.label).toBe(entry.measured ? 1 : 0);
      expect(body.excluded["no-settlement-record"], entry.label).toBe(entry.measured ? 0 : 1);
    }
  });

  test("the completion record is the discharge, for either lane", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "success-lane",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 30_000,
      settledEffects: ["publication"],
    });
    seedAttempt(db, {
      attemptId: "failed-lane",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 30_000,
      settledEffects: ["failure-row", "claim-stamp"],
    });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      excluded: Record<string, number>;
    };
    expect(body.sampleSize).toBe(2);
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
  });

  test("the five reasons account for every admitted attempt, one row at a time", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "measured",
      headSha: "e".repeat(40),
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 30_000,
      settledEffects: ["publication"],
    });
    seedAttempt(db, {
      attemptId: "check-open",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 30_000,
      check: { key: "check-open", generation: 1, terminalMs: null },
    });
    seedAttempt(db, {
      attemptId: "no-settlement-record",
      headSha: "b".repeat(40),
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 20_000,
      settledMs: t0 + 30_000,
      settledEffects: null,
    });
    seedAttempt(db, { attemptId: "queueless", enqueuedMs: null, admittedMs: t0, persistedMs: t0 + 20_000, settledMs: t0 + 30_000 });
    seedAttempt(db, { attemptId: "running", enqueuedMs: t0, admittedMs: t0, persistedMs: t0 + 10_000, settledMs: null });
    seedAttempt(db, { attemptId: "create-rejected", handoffState: "failed", enqueuedMs: t0, admittedMs: t0, settledMs: null });

    const body = (await (await getReport(db)).json()) as {
      sampleSize: number;
      excluded: Record<string, number>;
    };
    const excluded = body.excluded;
    expect(excluded).toEqual({
      "check-open-at-settle": 1,
      "no-settlement-record": 1,
      "no-boundary": 1,
      unsettled: 1,
      "pre-prepare": 1,
    });
    expect(body.sampleSize + Object.values(excluded).reduce((sum, n) => sum + n, 0)).toBe(6);
  });

  test("an empty window reads as an empty sample, not as zeroes", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "too-old",
      enqueuedMs: t0 - DURATION_REPORT_WINDOW_DAYS * DAY_MS,
      admittedMs: t0 - DURATION_REPORT_WINDOW_DAYS * DAY_MS + 1_000,
      persistedMs: t0 - DURATION_REPORT_WINDOW_DAYS * DAY_MS + 2_000,
      settledMs: t0 - DURATION_REPORT_WINDOW_DAYS * DAY_MS + 3_000,
    });

    const body = (await (await getReport(db, "?capMs=1200000")).json()) as {
      sampleSize: number;
      total: unknown;
      phases: { queueWait: unknown; execution: unknown; publication: unknown };
      excluded: Record<string, number>;
      cutoff: { over: number; share: number | null };
    };
    expect(body.sampleSize).toBe(0);
    expect(body.total).toBeNull();
    expect(body.phases).toEqual({ queueWait: null, execution: null, publication: null });
    expect(body.excluded).toEqual({
      "check-open-at-settle": 0,
      "no-settlement-record": 0,
      "no-boundary": 0,
      unsettled: 0,
      "pre-prepare": 0,
    });
    expect(body.cutoff.over).toBe(0);
    expect(body.cutoff.share).toBeNull();
  });

  test("the publication bucket runs to settlement, past an early durable result", async () => {
    const db = fixture();
    const t0 = Date.now() - 3_600_000;
    seedAttempt(db, {
      attemptId: "recovered",
      enqueuedMs: t0,
      admittedMs: t0,
      persistedMs: t0 + 10_000,
      settlingMs: t0 + 30_000,
      settledMs: t0 + 70_000,
    });

    const body = (await (await getReport(db)).json()) as {
      phases: {
        execution: { p50Ms: number; p90Ms: number; maxMs: number };
        publication: { p50Ms: number; p90Ms: number; maxMs: number };
      };
    };
    expect(body.phases.execution).toEqual({ p50Ms: 10_000, p90Ms: 10_000, maxMs: 10_000 });
    expect(body.phases.publication).toEqual({ p50Ms: 60_000, p90Ms: 60_000, maxMs: 60_000 });
  });

  test("refuses an invalid candidate cap, and an unauthenticated caller sees the 404", async () => {
    const db = fixture();
    for (const query of ["?capMs=abc", "?capMs=0", "?capMs=-5", "?capMs=90000000"]) {
      expect((await getReport(db, query)).status, query).toBe(400);
    }
    expect((await getReport(db, "", null)).status).toBe(404);
    expect((await getReport(db, "", "not-an-operator")).status).toBe(404);
  });
});

describe("admission records the Queue send stamp once", () => {
  test("the first writer's enqueued_ms is kept for a redelivery, and an absent stamp stays absent", async () => {
    const db = createMigratedTestD1();
    const key = "delivery-duration";
    await reserveAttemptHandoff(db as never, {
      deliveryKey: key,
      attemptId: "attempt-1",
      payload: PAYLOAD,
      nowMs: 5_000,
      createdMs: 5_000,
      deadlineMs: 905_000,
      enqueuedMs: 1_234,
    });
    expect((await readAttemptHandoff(db as never, key))?.enqueuedMs).toBe(1_234);

    const replay = await reserveAttemptHandoff(db as never, {
      deliveryKey: key,
      attemptId: "attempt-2",
      payload: PAYLOAD,
      nowMs: 6_000,
      createdMs: 6_000,
      deadlineMs: 906_000,
      enqueuedMs: 4_321,
    });
    expect(replay.attemptId).toBe("attempt-1");
    expect(replay.enqueuedMs).toBe(1_234);

    const unstamped = await reserveAttemptHandoff(db as never, {
      deliveryKey: "delivery-duration-unstamped",
      attemptId: "attempt-3",
      payload: PAYLOAD,
      nowMs: 7_000,
      createdMs: 7_000,
      deadlineMs: 907_000,
      enqueuedMs: null,
    });
    expect(unstamped.enqueuedMs).toBeNull();
  });
});

