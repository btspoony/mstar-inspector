import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1, syncReviewBotColumn } from "../store/helpers";
import {
  readEffectiveTargetSettings,
  type ReviewTargetRow,
} from "../../src/dashboard/targets-store";
import { ledgerTargetAlignment } from "../../src/admin/data-upgrades/ledger-target-alignment";
import {
  DATA_UPGRADES,
  resetDataUpgrade,
  stepDataUpgrade,
  verifyDataUpgrade,
  type RepoLookup,
  type UpgradeBatch,
  type UpgradeCursor,
} from "../../src/admin/data-upgrades";

const BOT = "bot-1";
const OPERATOR = "Support-Bot";
const RUN_START = "2026-11-18T00:00:00.000Z";

function seedBotWorkspace(db: TestD1, botId: string, workspaceId = "default"): void {
  db.raw
    .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
    .run(botId, workspaceId);
}

function seedInstallation(
  db: TestD1,
  botId: string,
  installationId: number,
  accountLogin: string,
  removedAt: string | null = null,
): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
       VALUES (?, ?, ?, ?, '2026-08-01T00:00:00.000Z', ?)`,
    )
    .run(`inst-${botId}-${installationId}`, botId, installationId, accountLogin, removedAt);
}

function seedPr(
  db: TestD1,
  id: string,
  owner: string,
  repo: string,
  targetId: string,
  prNumber = 1,
  botId = BOT,
): void {
  db.raw
    .prepare(
      `INSERT INTO pull_requests
         (id, app_id, owner, repo, pr_number, state, last_seen_at, target_id)
       VALUES (?, ?, ?, ?, ?, 'open', '2026-08-27T00:00:00.000Z', ?)`,
    )
    .run(id, botId, owner, repo, prNumber, targetId);
}

function seedReview(db: TestD1, id: string, owner: string, repo: string, targetId: string): void {
  db.raw
    .prepare(
      `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, app_id, target_id)
       VALUES (?, 1, ?, ?, 1, ?, '2026-08-27T00:00:00.000Z', 'ship it', ?, ?)`,
    )
    .run(id, owner, repo, `sha-${id}`, BOT, targetId);
  syncReviewBotColumn(db);
}

function targetOf(db: TestD1, table: string, id: string): string | null {
  const row = db.raw.prepare(`SELECT target_id FROM ${table} WHERE id = ?`).get(id) as {
    target_id: string | null;
  };
  return row.target_id;
}

function targetRow(
  db: TestD1,
  id: string,
): { id: string; app_id: string; repo_owner: string | null; repo_name: string | null; repo_id: number | null } {
  return db.raw
    .prepare("SELECT id, app_id, repo_owner, repo_name, repo_id FROM review_targets WHERE id = ?")
    .get(id) as never;
}

async function drain(db: TestD1, lookup?: RepoLookup): Promise<UpgradeBatch[]> {
  const batches: UpgradeBatch[] = [];
  for (let cursor: UpgradeCursor | null = null; ; ) {
    const batch = await ledgerTargetAlignment.runBatch(db, cursor, OPERATOR, { repoLookup: lookup });
    batches.push(batch);
    if (batch.done) return batches;
    cursor = batch.cursor;
  }
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  seedBot(db, BOT, 7001);
  seedBotWorkspace(db, BOT);
  seedInstallation(db, BOT, 170871484, "octo-owner");
  seedTarget(db, BOT, { id: "target-harness", repoOwner: "octo-owner", repoName: "mstar-harness" });
  seedTarget(db, BOT, { id: "target-inspector", repoOwner: "octo-owner", repoName: "mstar-inspector" });
  return db;
}

describe("ledger-target-alignment item", () => {
  test("it is registered after orphan attribution, without downtime", () => {
    expect(DATA_UPGRADES.map((item) => item.id)).toContain("ledger-target-alignment");
    expect(ledgerTargetAlignment.requiresDowntime).toBe(false);
    expect(ledgerTargetAlignment.order).toBeGreaterThan(
      DATA_UPGRADES.find((item) => item.id === "orphan-ledger-attribution")!.order,
    );
    expect(ledgerTargetAlignment.impact).toContain("Never deletes a ledger row");
  });

  test("a mismatched row moves onto its own repository's target", async () => {
    const db = fixture();
    seedPr(db, "pr-inspector", "octo-owner", "mstar-inspector", "target-harness");
    seedReview(db, "rv-inspector", "octo-owner", "mstar-inspector", "target-harness");

    expect(await ledgerTargetAlignment.preflight(db)).toMatchObject({
      misaligned_rows: 2,
      groups: 1,
      groups_with_target: 1,
      groups_needing_target: 0,
    });

    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(batch).toMatchObject({ processed: 2, done: true });
    expect(batch.log).toMatchObject({ groups: 1, aligned: 1, created: 0 });
    expect(targetOf(db, "pull_requests", "pr-inspector")).toBe("target-inspector");
    expect(targetOf(db, "reviews", "rv-inspector")).toBe("target-inspector");
    expect(targetRow(db, "target-harness")).toMatchObject({ repo_name: "mstar-harness" });
  });

  test("a row already on its own target is not written", async () => {
    const db = fixture();
    seedPr(db, "pr-own", "octo-owner", "mstar-inspector", "target-inspector");
    seedPr(db, "pr-other", "octo-owner", "mstar-harness", "target-harness");

    expect(await ledgerTargetAlignment.preflight(db)).toMatchObject({ misaligned_rows: 0, groups: 0 });
    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(batch).toMatchObject({ processed: 0, done: true });
    expect(batch.log).toMatchObject({ groups: 0, aligned: 0 });
    expect(targetOf(db, "pull_requests", "pr-own")).toBe("target-inspector");
  });

  test("a repository with no target gets one, in the bot's workspace", async () => {
    const db = fixture();
    seedPr(db, "pr-nexus", "42ch-dev", "nexus", "target-harness", 7);

    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(batch).toMatchObject({ processed: 1, done: true });
    expect(batch.log).toMatchObject({ created: 1, aligned: 1 });

    const created = targetOf(db, "pull_requests", "pr-nexus")!;
    expect(created).not.toBe("target-harness");
    expect(targetRow(db, created)).toEqual({
      id: created,
      app_id: BOT,
      repo_owner: "42ch-dev",
      repo_name: "nexus",
      repo_id: null,
    });
  });

  test("a created target inherits the workspace's review defaults", async () => {
    const db = fixture();
    db.raw
      .prepare(
        `UPDATE workspaces SET default_review_trigger_mode = 'manual',
                               default_review_level = 'deep',
                               check_min_score = 90,
                               default_check_pass_verdicts = '["ship it","needs fixes"]'
          WHERE id = 'default'`,
      )
      .run();
    seedPr(db, "pr-nexus", "42ch-dev", "nexus", "target-harness", 7);
    await ledgerTargetAlignment.runBatch(db, null, OPERATOR);

    const created = db.raw
      .prepare("SELECT * FROM review_targets WHERE repo_name = 'nexus'")
      .get() as ReviewTargetRow;
    expect(created.follow_workspace_defaults).toBe(1);
    expect(await readEffectiveTargetSettings(db, created)).toMatchObject({
      triggerMode: "manual",
      level: "deep",
      checkMinScore: 90,
      checkPassVerdicts: ["ship it", "needs fixes"],
    });

    db.raw
      .prepare("UPDATE workspaces SET default_review_trigger_mode = 'open' WHERE id = 'default'")
      .run();
    expect((await readEffectiveTargetSettings(db, created)).triggerMode).toBe("open");
  });

  test("running twice changes nothing the second time", async () => {
    const db = fixture();
    seedPr(db, "pr-inspector", "octo-owner", "mstar-inspector", "target-harness");
    seedPr(db, "pr-nexus", "42ch-dev", "nexus", "target-harness", 2);

    const first = await drain(db);
    expect(first.reduce((sum, batch) => sum + batch.processed, 0)).toBe(2);
    const aligned = db.raw
      .prepare("SELECT id, target_id FROM pull_requests ORDER BY id")
      .all() as Array<{ id: string; target_id: string }>;

    const second = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(second).toMatchObject({ processed: 0, done: true, cursor: null });
    expect(second.log).toMatchObject({ aligned: 0, created: 0 });
    expect(db.raw.prepare("SELECT id, target_id FROM pull_requests ORDER BY id").all()).toEqual(aligned);
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM review_targets WHERE repo_name = 'nexus'").get(),
    ).toEqual({ n: 1 });
  });

  test("two live targets naming the repository leave the group untouched and count as ambiguous", async () => {
    const db = fixture();
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
            check_min_score, created_by, created_at, updated_at)
         VALUES ('target-inspector-2', 'default', ?, 'octo-owner/mstar-inspector', NULL,
                 'octo-owner', 'mstar-inspector', 80, 'fixture',
                 '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`,
      )
      .run(BOT);
    seedPr(db, "pr-inspector", "octo-owner", "mstar-inspector", "target-harness");

    expect(await ledgerTargetAlignment.preflight(db)).toMatchObject({
      groups: 1,
      ambiguous_groups: 1,
    });
    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(batch).toMatchObject({ processed: 0, done: true });
    expect(batch.log).toMatchObject({ ambiguous: 1, aligned: 0 });
    expect(targetOf(db, "pull_requests", "pr-inspector")).toBe("target-harness");
    expect(await ledgerTargetAlignment.verify(db, { runStartedAt: null })).toMatchObject({
      misaligned_ledger_rows: 0,
      ambiguous_groups: 1,
    });
  });

  test("a live installation binds repo_id; a removed one leaves the group unbound", async () => {
    const db = fixture();
    seedInstallation(db, BOT, 177552922, "42ch-dev", "2026-09-01T00:00:00.000Z");
    seedPr(db, "pr-todo", "octo-owner", "todo-bots", "target-harness", 3);
    seedPr(db, "pr-nexus", "42ch-dev", "nexus", "target-harness", 4);

    const calls: number[] = [];
    const lookup: RepoLookup = async (_bot, installationId, owner, repo) => {
      calls.push(installationId);
      if (installationId !== 170871484) return { kind: "failed" };
      return owner === "octo-owner" && repo === "todo-bots"
        ? { kind: "found", repoId: 901 }
        : { kind: "absent" };
    };

    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR, { repoLookup: lookup });
    expect(batch.log).toMatchObject({ bound: 1, unbound: 1, binding_failed: 0, created: 2 });
    expect(calls).toEqual([170871484]);

    const todo = targetRow(db, targetOf(db, "pull_requests", "pr-todo")!);
    expect(todo).toMatchObject({ repo_owner: "octo-owner", repo_name: "todo-bots", repo_id: 901 });
    const nexus = targetRow(db, targetOf(db, "pull_requests", "pr-nexus")!);
    expect(nexus).toMatchObject({ repo_owner: "42ch-dev", repo_name: "nexus", repo_id: null });

    seedPr(db, "pr-todo-2", "octo-owner", "todo-bots", "target-harness", 8);
    const again: number[] = [];
    const second = await ledgerTargetAlignment.runBatch(db, null, OPERATOR, {
      repoLookup: async (...args) => {
        again.push(args[1]);
        return { kind: "failed" };
      },
    });
    expect(second).toMatchObject({ processed: 1, done: true });
    expect(second.log).toMatchObject({ groups: 1, bound: 0, binding_failed: 0 });
    expect(again).toEqual([]);
    expect(targetOf(db, "pull_requests", "pr-todo-2")).toBe(todo.id);
  });

  test("a GitHub failure leaves the target unbound without failing the batch", async () => {
    const db = fixture();
    seedPr(db, "pr-todo", "octo-owner", "todo-bots", "target-harness", 5);

    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR, {
      repoLookup: async () => ({ kind: "failed" }),
    });
    expect(batch).toMatchObject({ processed: 1, done: true });
    expect(batch.log).toMatchObject({ created: 1, aligned: 1, binding_failed: 1, bound: 0 });
    const created = targetRow(db, targetOf(db, "pull_requests", "pr-todo")!);
    expect(created).toMatchObject({ repo_name: "todo-bots", repo_id: null });
    expect(await ledgerTargetAlignment.verify(db, { runStartedAt: null })).toMatchObject({
      misaligned_ledger_rows: 0,
    });
  });

  test("a PR the destination already holds is left alone and reported, never a failed batch", async () => {
    const db = fixture();
    seedPr(db, "pr-dupe", "octo-owner", "mstar-inspector", "target-harness", 42);
    db.raw
      .prepare(
        `INSERT INTO pull_requests
           (id, app_id, owner, repo, pr_number, state, last_seen_at, target_id)
         VALUES ('pr-held', ?, 'octo-owner', 'mstar-inspector', 42, 'open',
                 '2026-08-27T00:00:00.000Z', 'target-inspector')`,
      )
      .run(BOT);

    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(batch).toMatchObject({ processed: 0, done: true });
    expect(targetOf(db, "pull_requests", "pr-dupe")).toBe("target-harness");
    expect(targetOf(db, "pull_requests", "pr-held")).toBe("target-inspector");
    expect(await ledgerTargetAlignment.verify(db, { runStartedAt: null })).toMatchObject({
      misaligned_ledger_rows: 0,
      conflicting_ledger_rows: 1,
    });
  });

  test("the runner completes the item and verify reads zero mismatches", async () => {
    const db = fixture();
    seedPr(db, "pr-inspector", "octo-owner", "mstar-inspector", "target-harness");
    seedPr(db, "pr-nexus", "42ch-dev", "nexus", "target-harness", 2);
    seedReview(db, "rv-nexus", "42ch-dev", "nexus", "target-harness");

    expect((await ledgerTargetAlignment.verify(db, { runStartedAt: null })).misaligned_ledger_rows).toBe(
      3,
    );

    for (let step = 0; step < 5; step += 1) {
      const outcome = await stepDataUpgrade(db, ledgerTargetAlignment, OPERATOR, RUN_START);
      expect(outcome.kind).toBe("ok");
    }
    const verified = await verifyDataUpgrade(
      db,
      ledgerTargetAlignment,
      OPERATOR,
      "2026-11-18T00:05:00.000Z",
    );
    expect(verified.kind).toBe("ok");
    if (verified.kind !== "ok") return;
    expect(verified.state.status).toBe("completed");
    expect(verified.checks).toEqual({
      misaligned_ledger_rows: 0,
      ambiguous_groups: 0,
      unattributable_groups: 0,
      conflicting_ledger_rows: 0,
    });
  });

  test("a batch stops at GROUPS_PER_BATCH groups and resumes from the cursor", async () => {
    const db = createMigratedTestD1();
    seedBot(db, BOT, 7001);
    seedBotWorkspace(db, BOT);
    seedTarget(db, BOT, { id: "target-harness", repoOwner: "octo-owner", repoName: "mstar-harness" });
    for (let index = 0; index < 21; index += 1) {
      seedPr(db, `pr-${index}`, "acme", `repo-${String(index).padStart(2, "0")}`, "target-harness", index);
    }

    const first = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(first.processed).toBe(20);
    expect(first.done).toBe(false);
    expect(first.log).toMatchObject({ groups: 20 });

    const second = await ledgerTargetAlignment.runBatch(db, first.cursor, OPERATOR);
    expect(second).toMatchObject({ processed: 1, done: true });
    expect(second.log).toMatchObject({ groups: 1 });
    expect(await ledgerTargetAlignment.verify(db, { runStartedAt: null })).toMatchObject({
      misaligned_ledger_rows: 0,
    });
  });

  test("a group whose rows name different bots is left alone and counted", async () => {
    const db = fixture();
    seedBot(db, "bot-2", 7002);
    seedTarget(db, "bot-2", { id: "target-other", repoOwner: "acme", repoName: "elsewhere" });
    seedPr(db, "pr-beta", "acme", "beta", "target-other", 6, "bot-2");
    seedReview(db, "rv-beta", "acme", "beta", "target-harness");

    expect(await ledgerTargetAlignment.preflight(db)).toMatchObject({
      groups: 1,
      unattributable_groups: 1,
    });
    const batch = await ledgerTargetAlignment.runBatch(db, null, OPERATOR);
    expect(batch).toMatchObject({ processed: 0, done: true });
    expect(batch.log).toMatchObject({ unattributable: 1, aligned: 0 });
    expect(targetOf(db, "pull_requests", "pr-beta")).toBe("target-other");
    expect(targetOf(db, "reviews", "rv-beta")).toBe("target-harness");
  });

  test("a completed item refuses a step and a reset re-walks the worklist", async () => {
    const db = fixture();
    seedPr(db, "pr-inspector", "octo-owner", "mstar-inspector", "target-harness");
    expect((await stepDataUpgrade(db, ledgerTargetAlignment, OPERATOR, RUN_START)).kind).toBe("ok");
    const done = await verifyDataUpgrade(db, ledgerTargetAlignment, OPERATOR, RUN_START);
    expect(done.kind === "ok" && done.state.status).toBe("completed");

    expect((await stepDataUpgrade(db, ledgerTargetAlignment, OPERATOR, RUN_START)).kind).toBe(
      "refused",
    );
    expect((await resetDataUpgrade(db, ledgerTargetAlignment, OPERATOR, RUN_START)).kind).toBe("ok");

    seedPr(db, "pr-late", "octo-owner", "mstar-inspector", "target-harness", 9);
    expect((await stepDataUpgrade(db, ledgerTargetAlignment, OPERATOR, RUN_START)).kind).toBe("ok");
    expect(targetOf(db, "pull_requests", "pr-late")).toBe("target-inspector");
  });
});
