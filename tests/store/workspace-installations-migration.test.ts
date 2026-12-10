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

// migrations/0158_workspace_installations.sql — the workspace-to-installation
// fact, materialised from the two relations that already mean "this workspace
// installed this App". Before it, a claim-only workspace lost its install state
// and chain once its last repository was removed.

const MIGRATION = "0158_workspace_installations.sql";
const SCRIPT = readFileSync(join(import.meta.dir, "../../migrations", MIGRATION), "utf8");
const BEFORE = migrationsAfter(2).filter((name) => migrationNumber(name) < migrationNumber(MIGRATION));

/** The world 0158 applies over: every migration before it, on a fresh DB. */
function preMigrationDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, BEFORE);
  return db;
}

function applyFile(db: TestD1): void {
  applyMigration(db.raw, [MIGRATION]);
}

const TS = "2026-01-01T00:00:00.000Z";

function seedWorkspace(db: TestD1, id: string, opts: { retired?: boolean } = {}): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, id, id, TS, opts.retired ? "2026-02-01T00:00:00.000Z" : null);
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

function seedUser(db: TestD1, login: string): string {
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at) VALUES (?, ?, 'member', ?)")
    .run(login, login, TS);
  return login;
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
  const claimedBy = seedUser(db, `claimer-${row.repoId}`);
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES (?, ?, ?, ?, 'acme', ?, ?, ?)`,
    )
    .run(row.appId, row.installationId, row.repoId, row.workspaceId, `repo-${row.repoId}`, claimedBy, TS);
}

const facts = (db: TestD1): Array<{ app_id: string; installation_id: number; workspace_id: string }> =>
  db.raw
    .query(
      `SELECT app_id, installation_id, workspace_id FROM workspace_installations
        ORDER BY app_id, installation_id, workspace_id`,
    )
    .all() as Array<{ app_id: string; installation_id: number; workspace_id: string }>;

describe(`migrations/${MIGRATION}`, () => {
  test("creates the installation fact with its composite key and workspace index", () => {
    const db = preMigrationDb();
    applyFile(db);

    const columns = db.raw.query("PRAGMA table_info(workspace_installations)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>;
    expect(columns.map((column) => [column.name, column.type, column.notnull])).toEqual([
      ["app_id", "TEXT", 1],
      ["installation_id", "INTEGER", 1],
      ["workspace_id", "TEXT", 1],
      ["installed_at", "TEXT", 1],
    ]);
    // The primary key is the (App, installation, workspace) triple: one
    // installation is a global fact, and the same workspace cannot hold it twice.
    expect(columns.filter((column) => column.pk > 0).map((column) => column.name)).toEqual([
      "app_id",
      "installation_id",
      "workspace_id",
    ]);
    const index = (
      db.raw.query("PRAGMA index_list(workspace_installations)").all() as Array<{ name: string; origin: string }>
    ).find((row) => row.name === "idx_workspace_installations_workspace_app");
    expect(index).toBeDefined();
    expect(
      (db.raw.query("PRAGMA index_info(idx_workspace_installations_workspace_app)").all() as Array<{
        name: string;
      }>).map((column) => column.name),
    ).toEqual(["workspace_id", "app_id"]);
  });

  test("backfills every distinct claim triple of a live claimant whose installation is not known-removed", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-a");
    seedWorkspace(db, "ws-b");
    seedWorkspace(db, "ws-retired", { retired: true });
    seedApp(db, "app-1", 501);
    // Two claims of one installation: one fact. A claim whose installation row
    // never landed (the OAuth race) still counts. A known-removed installation
    // contributes nothing — its repository list is gone — and a retired
    // claimant contributes nothing either, with or without an installation row:
    // the fact must not preserve a retired workspace's installer authority.
    seedInstallation(db, { id: "i-live", appId: "app-1", installationId: 11 });
    seedInstallation(db, { id: "i-gone", appId: "app-1", installationId: 12, removed: true });
    seedInstallation(db, { id: "i-retired", appId: "app-1", installationId: 14 });
    seedClaim(db, { appId: "app-1", installationId: 11, repoId: 71, workspaceId: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 11, repoId: 72, workspaceId: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 12, repoId: 73, workspaceId: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 13, repoId: 74, workspaceId: "ws-b" });
    seedClaim(db, { appId: "app-1", installationId: 14, repoId: 75, workspaceId: "ws-retired" });
    seedClaim(db, { appId: "app-1", installationId: 15, repoId: 76, workspaceId: "ws-retired" });

    applyFile(db);

    expect(facts(db)).toEqual([
      { app_id: "app-1", installation_id: 11, workspace_id: "ws-a" },
      { app_id: "app-1", installation_id: 13, workspace_id: "ws-b" },
    ]);
  });

  test("backfills a live legacy binding only, and only for a live bound workspace", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-live");
    seedWorkspace(db, "ws-retired", { retired: true });
    seedApp(db, "app-1", 502);
    seedInstallation(db, { id: "i-bound", appId: "app-1", installationId: 21, boundTo: "ws-live" });
    seedInstallation(db, { id: "i-unbound", appId: "app-1", installationId: 22 });
    seedInstallation(db, { id: "i-retired", appId: "app-1", installationId: 23, boundTo: "ws-retired" });
    seedInstallation(db, { id: "i-removed", appId: "app-1", installationId: 24, boundTo: "ws-live", removed: true });

    applyFile(db);

    expect(facts(db)).toEqual([{ app_id: "app-1", installation_id: 21, workspace_id: "ws-live" }]);
  });

  test("a replayed migration file adds no row and keeps the original stamp", () => {
    const db = preMigrationDb();
    seedWorkspace(db, "ws-a");
    seedApp(db, "app-1", 503);
    seedInstallation(db, { id: "i-live", appId: "app-1", installationId: 31 });
    seedInstallation(db, { id: "i-bound", appId: "app-1", installationId: 32, boundTo: "ws-a" });
    seedClaim(db, { appId: "app-1", installationId: 31, repoId: 81, workspaceId: "ws-a" });

    applyFile(db);
    const before = db.raw
      .query("SELECT app_id, installation_id, workspace_id, installed_at FROM workspace_installations ORDER BY 2")
      .all() as Array<Record<string, unknown>>;
    expect(before.map((row) => row.installation_id)).toEqual([31, 32]);

    // The WHOLE file replays: its DDL is `IF NOT EXISTS` and both backfills
    // deduplicate against the key.
    for (let run = 0; run < 2; run++) execMigrationScript(db.raw, SCRIPT);
    expect(
      db.raw
        .query("SELECT app_id, installation_id, workspace_id, installed_at FROM workspace_installations ORDER BY 2")
        .all(),
    ).toEqual(before);
  });
});
