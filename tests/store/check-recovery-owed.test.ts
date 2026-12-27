import { describe, expect, test } from "bun:test";
import { createMigratedTestD1 } from "./helpers";
import {
  bindCheckRecoveryOwedCheckAttempt,
  checkRecoveryOwedId,
  listCheckRecoveryOwed,
  manualRerunRequestIdFromTrigger,
  markCheckRecoveryOwedAttempt,
  readCheckRecoveryOwed,
  recordCheckRecoveryOwed,
  resolveCheckRecoveryOwed,
  upgradeCheckRecoveryOwedTarget,
} from "../../src/store/check-recovery-owed";

const APP = "11111111-2222-3333-4444-555555555555";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const T0 = 1_700_000_000_000;

function seeded() {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, 1001, 'owed-test', 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(APP);
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms, recovery_state)
       VALUES ('pub-1', ?, 123, 'acme', 'widgets', 42, ?, 'review', 'unknown', '{}', 1, 1, 'local-error')`,
    )
    .run(APP, SHA);
  return db;
}

function owedInput(overrides: Record<string, unknown> = {}) {
  return {
    publicationId: "pub-1",
    triggerId: "comment:9001",
    appId: APP,
    installationId: 123,
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    headSha: SHA,
    triggeredBy: "issue_comment",
    action: "opened",
    cause: "no-adapter" as const,
    createState: "not-sent" as const,
    checkAttemptId: null,
    alert: "no Check could be created",
    nowMs: T0,
    nextAttemptMs: T0 + 60_000,
    ...overrides,
  };
}

describe("0149 check_recovery_owed", () => {
  test("a redelivered trigger upserts ONE obligation and keeps a known Check", async () => {
    const db = seeded();
    expect(await recordCheckRecoveryOwed(db, owedInput())).toBe(true);
    expect(await recordCheckRecoveryOwed(db, owedInput({ cause: "coalesced", createState: "known", checkAttemptId: "check-1" }))).toBe(true);
    expect(await recordCheckRecoveryOwed(db, owedInput({ cause: "store-fault", createState: "not-sent" }))).toBe(true);
    const row = await readCheckRecoveryOwed(db, "pub-1", "comment:9001");
    expect(row).toMatchObject({
      cause: "store-fault",
      createState: "known",
      checkAttemptId: "check-1",
      attempts: 0,
    });
    const count = db.raw.prepare("SELECT COUNT(*) AS c FROM check_recovery_owed").get();
    expect(count).toEqual({ c: 1 });
  });

  test("only unresolved due rows are listed, and one resolution is terminal", async () => {
    const db = seeded();
    await recordCheckRecoveryOwed(db, owedInput());
    await recordCheckRecoveryOwed(db, owedInput({ triggerId: "comment:9002", nextAttemptMs: T0 + 10_000_000 }));
    expect((await listCheckRecoveryOwed(db, T0 + 60_000, 10)).map((row) => row.triggerId)).toEqual(["comment:9001"]);
    expect(await resolveCheckRecoveryOwed(db, checkRecoveryOwedId(APP, "comment:9001"), "check-9", T0 + 61_000)).toBe(true);
    expect(await resolveCheckRecoveryOwed(db, checkRecoveryOwedId(APP, "comment:9001"), null, T0 + 62_000)).toBe(false);
    expect(await listCheckRecoveryOwed(db, T0 + 60_000, 10)).toEqual([]);
  });

  test("an attempt bump never rewrites a known create state or resolves the row", async () => {
    const db = seeded();
    await recordCheckRecoveryOwed(db, owedInput({ createState: "known", checkAttemptId: "check-2" }));
    expect(
      await markCheckRecoveryOwedAttempt(db, checkRecoveryOwedId(APP, "comment:9001"), {
        createState: "unknown",
        alert: "attempt faulted",
        nextAttemptMs: T0 + 120_000,
        nowMs: T0 + 1_000,
      }),
    ).toBe(true);
    expect(await readCheckRecoveryOwed(db, "pub-1", "comment:9001")).toMatchObject({
      createState: "known",
      checkAttemptId: "check-2",
      attempts: 1,
      alert: "attempt faulted",
    });
  });

  test("a null-head obligation upgrades its exact target and keeps its Check identity", async () => {
    const db = seeded();
    expect(
      await recordCheckRecoveryOwed(
        db,
        owedInput({ publicationId: null, headSha: null, cause: "head-unresolved" }),
      ),
    ).toBe(true);
    expect(await readCheckRecoveryOwed(db, null, "comment:9001")).toMatchObject({
      publicationId: null,
      headSha: null,
      cause: "head-unresolved",
      createState: "not-sent",
    });
    expect(
      await upgradeCheckRecoveryOwedTarget(db, checkRecoveryOwedId(APP, "comment:9001"), {
        publicationId: "pub-1",
        headSha: SHA,
        nowMs: T0 + 1,
      }),
    ).toBe(true);
    expect(
      await bindCheckRecoveryOwedCheckAttempt(db, checkRecoveryOwedId(APP, "comment:9001"), {
        checkAttemptId: "check-7",
        nowMs: T0 + 2,
      }),
    ).toBe(true);
    expect(await readCheckRecoveryOwed(db, "pub-1", "comment:9001")).toMatchObject({
      checkAttemptId: "check-7",
      createState: "sending",
      headSha: SHA,
    });
    // A redelivered null-target report never erases the exact target.
    await recordCheckRecoveryOwed(
      db,
      owedInput({ publicationId: null, headSha: null, cause: "head-unresolved" }),
    );
    expect(await readCheckRecoveryOwed(db, "pub-1", "comment:9001")).toMatchObject({
      publicationId: "pub-1",
      headSha: SHA,
    });
  });
});

describe("manualRerunRequestIdFromTrigger", () => {
  test("returns the suffix after manual: for an explicit manual rerun trigger", () => {
    expect(manualRerunRequestIdFromTrigger("manual_rerun", "manual:req-1")).toBe("req-1");
  });

  test("returns undefined for a non-manual triggeredBy", () => {
    expect(manualRerunRequestIdFromTrigger("issue_comment", "manual:req-1")).toBeUndefined();
    expect(manualRerunRequestIdFromTrigger("pull_request", "comment:9001")).toBeUndefined();
  });

  test("returns undefined for a non-manual triggerId", () => {
    expect(manualRerunRequestIdFromTrigger("manual_rerun", "comment:9001")).toBeUndefined();
    expect(manualRerunRequestIdFromTrigger("manual_rerun", "req-1")).toBeUndefined();
  });

  test("returns undefined for an empty suffix", () => {
    expect(manualRerunRequestIdFromTrigger("manual_rerun", "manual:")).toBeUndefined();
  });

  test("returns undefined for an undefined suffix", () => {
    expect(manualRerunRequestIdFromTrigger("manual_rerun", "manual:undefined")).toBeUndefined();
  });
});
