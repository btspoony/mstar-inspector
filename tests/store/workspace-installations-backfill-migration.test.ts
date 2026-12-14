import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createTestD1,
  execMigrationScript,
  migrationNumber,
  migrationsAfter,
  type TestD1,
} from "./helpers";

// migrations/0168_backfill_workspace_installations.sql — close the gap 0158
// left open. 0158 backfilled once, while claims were still written and legacy
// bindings were still the runtime connection branch; every claim and binding
// added since has no installation fact. The cutover retires the claim table to
// rollback-only, so those facts must exist before the runtime stops reading it.

const MIGRATION = "0168_backfill_workspace_installations.sql";
const SCRIPT = readFileSync(join(import.meta.dir, "../../migrations", MIGRATION), "utf8");
const BEFORE = migrationsAfter(2).filter((name) => migrationNumber(name) < migrationNumber(MIGRATION));

/** The world 0168 applies over: every migration before it, on a fresh DB. */
function preMigrationDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, BEFORE);
  return db;
}

const TS = "2026-01-01T00:00:00.000Z";

function seedWorkspace(db: TestD1, id: string, opts: { deleted?: boolean } = {}): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, id, id, TS, opts.deleted ? "2026-02-01T00:00:00.000Z" : null);
}

function seedApp(db: TestD1, id: string, githubAppId: number): void {
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'k', 'w', 'fixture', 'active', ?, ?)`,
    )
    .run(id, githubAppId, id, TS, TS);
}

function seedInstallation(
  db: TestD1,
  row: { id: string; appId: string; installationId: number; boundTo?: string | null; removed?: boolean },
): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
       VALUES (?, ?, ?, 'acme', ?, ?, ?)`,
    )
    .run(row.id, row.appId, row.installationId, TS, row.boundTo ?? null, row.removed ? "2026-03-01T00:00:00.000Z" : null);
}

function seedClaim(db: TestD1, row: { appId: string; installationId: number; repoId: number; workspaceId: string }): void {
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at) VALUES (?, ?, 'member', ?)")
    .run(`claimer-${row.repoId}`, `claimer-${row.repoId}`, TS);
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES (?, ?, ?, ?, 'acme', ?, ?, ?)`,
    )
    .run(row.appId, row.installationId, row.repoId, row.workspaceId, `repo-${row.repoId}`, `claimer-${row.repoId}`, TS);
}

type Fact = { app_id: string; installation_id: number; workspace_id: string; installed_at: string };

const facts = (db: TestD1): Fact[] =>
  db.raw
    .query(
      `SELECT app_id, installation_id, workspace_id, installed_at FROM workspace_installations
        ORDER BY app_id, installation_id, workspace_id`,
    )
    .all() as Fact[];

describe(`migrations/${MIGRATION}`, () => {
  test("backfills the claim-only shape: distinct claim triples, absent installation rows included", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-a");
    seedWorkspace(db, "ws-b");
    seedApp(db, "app-1", 601);
    // Installation 41 has never been written by the webhook: the claim outran
    // it, and the fact must still exist. Two claims of one installation are one
    // fact. A retired claimant contributes nothing, with or without a row.
    seedInstallation(db, { id: "i-42", appId: "app-1", installationId: 42 });
    seedWorkspace(db, "ws-gone", { deleted: true });
    seedClaim(db, { appId: "app-1", installationId: 41, repoId: 91, workspaceId: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 41, repoId: 92, workspaceId: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 42, repoId: 93, workspaceId: "ws-b" });
    seedClaim(db, { appId: "app-1", installationId: 43, repoId: 94, workspaceId: "ws-gone" });

    applyMigration(db.raw, [MIGRATION]);

    expect(facts(db).map(({ app_id, installation_id, workspace_id }) => ({ app_id, installation_id, workspace_id })))
      .toEqual([
        { app_id: "app-1", installation_id: 41, workspace_id: "ws-a" },
        { app_id: "app-1", installation_id: 42, workspace_id: "ws-b" },
      ]);
    db.raw.close();
  });

  test("backfills a live legacy binding only, for a live bound workspace on a live installation", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-live");
    seedWorkspace(db, "ws-gone", { deleted: true });
    seedApp(db, "app-1", 602);
    seedInstallation(db, { id: "i-bound", appId: "app-1", installationId: 51, boundTo: "ws-live" });
    seedInstallation(db, { id: "i-unbound", appId: "app-1", installationId: 52 });
    seedInstallation(db, { id: "i-gone", appId: "app-1", installationId: 53, boundTo: "ws-gone" });
    seedInstallation(db, { id: "i-removed", appId: "app-1", installationId: 54, boundTo: "ws-live", removed: true });

    applyMigration(db.raw, [MIGRATION]);

    expect(facts(db).map(({ installation_id, workspace_id }) => ({ installation_id, workspace_id }))).toEqual([
      { installation_id: 51, workspace_id: "ws-live" },
    ]);
    db.raw.close();
  });

  test("a removed installation's claims contribute no fact", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-a");
    seedApp(db, "app-1", 603);
    seedInstallation(db, { id: "i-gone", appId: "app-1", installationId: 61, removed: true });
    seedClaim(db, { appId: "app-1", installationId: 61, repoId: 95, workspaceId: "ws-a" });

    applyMigration(db.raw, [MIGRATION]);

    expect(facts(db)).toEqual([]);
    db.raw.close();
  });

  test("an existing fact keeps its original stamp and is not duplicated", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-a");
    seedApp(db, "app-1", 604);
    seedInstallation(db, { id: "i-71", appId: "app-1", installationId: 71, boundTo: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 71, repoId: 96, workspaceId: "ws-a" });
    // A fact attached before this file ran: both sources name it, and neither
    // may restamp it.
    db.raw
      .prepare("INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, ?, ?)")
      .run("app-1", 71, "ws-a", "2025-12-01T00:00:00.000Z");

    applyMigration(db.raw, [MIGRATION]);

    expect(facts(db)).toEqual([
      { app_id: "app-1", installation_id: 71, workspace_id: "ws-a", installed_at: "2025-12-01T00:00:00.000Z" },
    ]);
    db.raw.close();
  });

  test("a replayed file leaves the fact table and the rollback claim table byte-equivalent", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-a");
    seedApp(db, "app-1", 605);
    seedInstallation(db, { id: "i-81", appId: "app-1", installationId: 81 });
    seedInstallation(db, { id: "i-82", appId: "app-1", installationId: 82, boundTo: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 81, repoId: 97, workspaceId: "ws-a" });
    const claimsBefore = db.raw
      .query("SELECT app_id, installation_id, repo_id, workspace_id, claimed_by, claimed_at FROM installation_repo_claims ORDER BY repo_id")
      .all();

    applyMigration(db.raw, [MIGRATION]);
    const once = facts(db);
    expect(once.map(({ installation_id }) => installation_id)).toEqual([81, 82]);

    for (let run = 0; run < 2; run += 1) execMigrationScript(db.raw, SCRIPT);

    expect(facts(db)).toEqual(once);
    expect(
      db.raw
        .query("SELECT app_id, installation_id, repo_id, workspace_id, claimed_by, claimed_at FROM installation_repo_claims ORDER BY repo_id")
        .all(),
    ).toEqual(claimsBefore);
    db.raw.close();
  });
});
