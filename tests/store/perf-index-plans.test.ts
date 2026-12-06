import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMigratedTestD1,
  createTestD1,
  execMigrationScript,
  migrationNumber,
  migrationsAfter,
  seedBot,
  seedTarget,
  type TestD1,
} from "./helpers";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");
const MIGRATION_0135 = "0135_perf_core_indexes.sql";

function explain(db: TestD1, sql: string, params: unknown[] = []): string {
  return (
    db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as [])) as Array<{ detail: string }>
  )
    .map((row) => row.detail)
    .join("\n");
}

function seedReviewsForPlanner(db: TestD1): string {
  seedBot(db, "bot-plan", 7001);
  const targetId = seedTarget(db, "bot-plan", { id: "target-plan" });
  for (let i = 0; i < 24; i += 1) {
    db.raw
      .prepare(
        `INSERT INTO reviews
           (id, installation_id, owner, repo, pr_number, head_sha, verdict, target_id, bot_id, app_id, envelope, reviewed_at)
         VALUES (?, 7001, 'acme', 'widgets', ?, ?, ?, ?, 'bot-plan', 'bot-plan', '{}', datetime('now', ?))`,
      )
      .run(
        `rev-plan-${i}`,
        (i % 6) + 1,
        `${String(i).padStart(4, "0")}${"a".repeat(36)}`,
        i % 2 === 0 ? "ship it" : "comment",
        targetId,
        `-${i} hours`,
      );
  }
  db.raw.run("ANALYZE");
  return targetId;
}

describe("migrations/0135_perf_core_indexes.sql", () => {
  test("creates all core indexes and drops both redundant prefix indexes", () => {
    const db = createMigratedTestD1();
    const indexRows = db.raw
      .query("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
      .all() as Array<{ name: string; tbl_name: string }>;
    const byName = new Map(indexRows.map((row) => [row.name, row.tbl_name]));

    const expected: Record<string, string> = {
      idx_workspace_members_user: "workspace_members",
      idx_app_install_bots_workspace: "app_install_bots",
      idx_app_install_bots_ws_bot: "app_install_bots",
      idx_github_app_installations_ws_live: "github_app_installations",
      idx_github_app_installations_pending: "github_app_installations",
      idx_review_bots_workspace: "review_bots",
      idx_review_bots_shared: "review_bots",
      idx_github_apps_shared: "github_apps",
      idx_reviews_target_pr_reviewed: "reviews",
      idx_reviews_insights_v1: "reviews",
      idx_pull_requests_target_seen: "pull_requests",
      idx_review_targets_ws_live: "review_targets",
      idx_usage_events_ws_occurred_cover: "usage_events",
      idx_review_findings_target_open: "review_findings",
      idx_audit_events_ws_created_id: "audit_events",
    };

    for (const [name, table] of Object.entries(expected)) {
      expect(byName.get(name), name).toBe(table);
    }

    expect(byName.has("idx_reviews_target_id")).toBe(false);
    expect(byName.has("idx_review_targets_app_id")).toBe(false);
  });

  test("applies cleanly over 0134 and is idempotent on replay", () => {
    const db = createTestD1();
    for (const name of migrationsAfter("0002_mstar_review_v1.sql").filter(
      (migration) => migrationNumber(migration) < 135,
    )) {
      execMigrationScript(db.raw, readFileSync(join(MIGRATIONS_DIR, name), "utf8"));
    }
    const script = readFileSync(join(MIGRATIONS_DIR, MIGRATION_0135), "utf8");
    execMigrationScript(db.raw, script);
    execMigrationScript(db.raw, script);

    const names = new Set(
      (
        db.raw
          .query("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    expect(names.has("idx_workspace_members_user")).toBe(true);
    expect(names.has("idx_reviews_target_id")).toBe(false);
    expect(names.has("idx_review_targets_app_id")).toBe(false);
  });

  test("workspace_members user lookup avoids full scan of workspaces (SCAN w)", () => {
    const db = createMigratedTestD1();

    const membershipsPlan = explain(
      db,
      `SELECT w.id AS id, w.slug AS slug, w.name AS name, wm.role AS role
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         JOIN workspaces w ON w.id = wm.workspace_id
        WHERE u.github_login = ? COLLATE NOCASE AND w.deleted_at IS NULL
        ORDER BY w.name ASC, w.id ASC`,
      ["alice"],
    );
    expect(membershipsPlan).toContain("USING INDEX idx_workspace_members_user");
    expect(membershipsPlan).not.toMatch(/\bSCAN w\b/);

    const freeSlotsPlan = explain(
      db,
      `SELECT COUNT(*) AS n
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         JOIN workspaces w ON w.id = wm.workspace_id
         LEFT JOIN workspace_subscriptions s ON s.workspace_id = w.id AND s.status = 'active'
        WHERE u.github_login = ? COLLATE NOCASE AND w.deleted_at IS NULL
          AND (s.plan_id IS NULL OR s.plan_id = ?)`,
      ["alice", "free"],
    );
    expect(freeSlotsPlan).toContain("USING COVERING INDEX idx_workspace_members_user");
    expect(freeSlotsPlan).not.toMatch(/\bSCAN w\b/);
  });

  test("app_install_bots workspace and bot lookups avoid scans and temp B-tree sorts", () => {
    const db = createMigratedTestD1();

    const workspacePlan = explain(
      db,
      `SELECT github_app_id, bot_id FROM app_install_bots
        WHERE workspace_id = ?1 ORDER BY github_app_id, position`,
      ["default"],
    );
    expect(workspacePlan).toContain("USING INDEX idx_app_install_bots_workspace");
    expect(workspacePlan).not.toContain("TEMP B-TREE");

    const wsBotPlan = explain(
      db,
      `SELECT DISTINCT ib.github_app_id FROM app_install_bots ib
         JOIN github_apps g ON g.id = ib.github_app_id AND g.deleted_at IS NULL
        WHERE ib.bot_id = ?1 AND ib.workspace_id = ?2`,
      ["bot-1", "default"],
    );
    expect(wsBotPlan).toContain("USING COVERING INDEX idx_app_install_bots_ws_bot");
    expect(wsBotPlan).not.toMatch(/\bSCAN ib\b/);
  });

  test("github_app_installations bound and pending lookups use partial indexes without sort", () => {
    const db = createMigratedTestD1();

    const boundPlan = explain(
      db,
      `SELECT i.app_id, i.installation_id, i.account_login, i.seen_at
         FROM github_app_installations i
        WHERE i.bound_workspace_id = ?1 AND i.removed_at IS NULL
        ORDER BY i.app_id, i.seen_at DESC`,
      ["default"],
    );
    expect(boundPlan).toContain("USING INDEX idx_github_app_installations_ws_live");
    expect(boundPlan).not.toContain("TEMP B-TREE");

    const pendingPlan = explain(
      db,
      `SELECT i.installation_id, i.account_login, i.seen_at
         FROM github_app_installations i
        WHERE i.removed_at IS NULL AND i.bound_workspace_id IS NULL
        ORDER BY i.seen_at DESC, i.installation_id`,
    );
    expect(pendingPlan).toContain("USING INDEX idx_github_app_installations_pending");
    expect(pendingPlan).not.toContain("TEMP B-TREE");
  });

  test("review_bots and github_apps workspace/shared lookups avoid full table scans (SCAN r / SCAN g)", () => {
    const db = createMigratedTestD1();

    const botsWsPlan = explain(
      db,
      `SELECT id, name FROM review_bots WHERE workspace_id = ?1 AND deleted_at IS NULL`,
      ["default"],
    );
    expect(botsWsPlan).toContain("USING INDEX idx_review_bots_workspace");
    expect(botsWsPlan).not.toMatch(/\bSCAN review_bots\b/);

    const botsSharedPlan = explain(
      db,
      `SELECT r.id, b.github_slug, r.name
         FROM review_bots r
         JOIN github_apps b ON b.id = r.id AND b.deleted_at IS NULL
        WHERE r.scope = 'shared' AND r.deleted_at IS NULL`,
    );
    expect(botsSharedPlan).toContain("USING INDEX idx_review_bots_shared");
    expect(botsSharedPlan).not.toMatch(/\bSCAN r\b/);

    const appsSharedPlan = explain(
      db,
      `SELECT g.id FROM github_apps g WHERE g.scope = 'shared' AND g.deleted_at IS NULL`,
    );
    expect(appsSharedPlan).toContain("USING INDEX idx_github_apps_shared");
    expect(appsSharedPlan).not.toMatch(/\bSCAN g\b/);
  });

  test("reviews PR head lookup and insights window use targeted partial/composite indexes", () => {
    const db = createMigratedTestD1();
    const targetId = seedReviewsForPlanner(db);

    const prHeadPlan = explain(
      db,
      `SELECT verdict, model, provider, reviewed_at, head_sha
         FROM reviews r
        WHERE r.target_id = ? AND r.owner = ? AND r.repo = ? AND r.pr_number = ?
        ORDER BY reviewed_at DESC LIMIT 1`,
      [targetId, "acme", "widgets", 1],
    );
    expect(prHeadPlan).toContain("USING INDEX idx_reviews_target_pr_reviewed");
    expect(prHeadPlan).not.toContain("TEMP B-TREE");

    const insightsPlan = explain(
      db,
      `SELECT r.verdict AS verdict, COUNT(*) AS count
         FROM reviews r
        WHERE r.target_id = ?
          AND r.reviewed_at >= datetime('now', '-' || ? || ' days')
          AND r.envelope IS NOT NULL
        GROUP BY r.verdict`,
      [targetId, 30],
    );
    expect(insightsPlan).toContain("USING INDEX idx_reviews_insights_v1");
    expect(insightsPlan).not.toMatch(/\bSCAN r\b/);
  });

  test("pull_requests, review_targets, usage_events, review_findings, and audit_events queries use indexed plans", () => {
    const db = createMigratedTestD1();

    const prsPlan = explain(
      db,
      `SELECT owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at
         FROM pull_requests
        WHERE target_id = ?
        ORDER BY last_seen_at DESC, pr_number DESC LIMIT ?`,
      ["target-1", 50],
    );
    expect(prsPlan).toContain("USING INDEX idx_pull_requests_target_seen");
    expect(prsPlan).not.toContain("TEMP B-TREE");

    const targetsPlan = explain(
      db,
      `SELECT t.id FROM review_targets t WHERE t.workspace_id = ? AND t.deleted_at IS NULL`,
      ["default"],
    );
    expect(targetsPlan).toMatch(/USING (COVERING )?INDEX idx_review_targets_ws_live/);

    const usagePlan = explain(
      db,
      `SELECT workspace_id AS workspaceId,
              COALESCE(SUM(rp), 0) AS total,
              COALESCE(SUM(CASE WHEN source = 'shared' THEN rp ELSE 0 END), 0) AS sharedRp
         FROM usage_events
        WHERE workspace_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3
        GROUP BY workspace_id`,
      ["default", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z"],
    );
    expect(usagePlan).toContain("USING COVERING INDEX idx_usage_events_ws_occurred_cover");

    const findingsPlan = explain(
      db,
      `SELECT COUNT(*) AS n
         FROM review_findings rf
        WHERE rf.target_id = ? AND rf.owner = ? AND rf.repo = ? AND rf.pr_number = ? AND rf.state = 'open'`,
      ["target-1", "acme", "widgets", 42],
    );
    expect(findingsPlan).toContain("USING COVERING INDEX idx_review_findings_target_open");

    const auditPlan = explain(
      db,
      `SELECT id, workspace_id, actor_login, action, created_at
         FROM audit_events
        WHERE workspace_id = ?
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      ["default", 50],
    );
    expect(auditPlan).toContain("USING INDEX idx_audit_events_ws_created_id");
    expect(auditPlan).not.toContain("TEMP B-TREE");
  });
});
