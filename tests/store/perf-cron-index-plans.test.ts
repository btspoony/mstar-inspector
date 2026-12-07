import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMigratedTestD1, execMigrationScript, seedBot, type TestD1 } from "./helpers";
import {
  listCommentClaimsForRecovery,
  listLostReplyLaunchSettlements,
  listUnpublishedLaunchSettlements,
} from "../../src/store/review-route-store";
import { listCheckReconcileBatch } from "../../src/store/review-checks";
import { previewQuotaImpact } from "../../src/admin/quota-versions";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");
const MIGRATION_0138 = "0138_perf_cron_indexes.sql";

const PAYLOAD = JSON.stringify({
  installation_id: 7001,
  owner: "acme",
  repo: "widgets",
  pr_number: 1,
  head_sha: "0123456789abcdef0123456789abcdef01234567",
  action: "opened",
  triggered_by: "pull_request",
  botRef: { appId: "bot-plan", botId: "bot-plan" },
  targetId: "target-plan",
});

function explain(db: TestD1, sql: string): string {
  const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 0);
  return (db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
}

function capturing(db: TestD1, captured: string[]): TestD1 {
  return {
    ...db,
    prepare(sql) {
      captured.push(sql);
      return db.prepare(sql);
    },
  };
}

/** The planner decides with stats, so every plan test seeds its distribution first, then analyses it. */
function analyse(db: TestD1): void {
  db.raw.run("ANALYZE");
}

function seedHandoffsAndLaunches(db: TestD1): void {
  // 200 handoffs, but only the three open rows can still be settled.
  for (let i = 0; i < 200; i += 1) {
    const open = i < 3;
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, settled_ms, settling_ms,
            settlement_dead_letter, created_ms, updated_ms, deadline_ms)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?)`,
      )
      .run(`dk-${i}`, `att-${i}`, PAYLOAD, open ? "created" : "failed", open ? null : 5, 100 + i);
  }
  // 300 terminal launches, then two launched-with-no-outcome rows the sweep owns.
  for (let i = 0; i < 302; i += 1) {
    const live = i >= 300;
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_json, result_outcome)
         VALUES (?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(`att-${i}`, live ? "launched" : "failed", 10 + i, live ? null : 20, live ? null : null, live ? null : "failed");
  }
}

function seedCommentClaims(db: TestD1): void {
  // 200 terminal claims, two consumed claims still carrying their payload.
  for (let i = 0; i < 302; i += 1) {
    const consumed = i >= 300;
    db.raw
      .prepare(
        `INSERT INTO comment_trigger_claims
           (installation_id, owner, repo, pr_number, comment_id, state, payload_json, attempts, created_ms, queued_ms, consumed_ms)
         VALUES (7001, 'acme', 'widgets', ?, ?, ?, ?, 0, 0, 0, ?)`,
      )
      .run(i, i, consumed ? "consumed" : i % 2 === 0 ? "queued" : "expired", consumed ? PAYLOAD : null, i);
  }
}

function seedCheckHistory(db: TestD1): void {
  seedBot(db, "bot-plan", 7001);
  const insert = (i: number, recoveryState: string, terminal: boolean, desired: string, observed: string): void => {
    if (terminal) {
      db.raw
        .prepare(
          `INSERT INTO review_publications
             (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
           VALUES (?, 'bot-plan', 7001, 'acme', 'widgets', ?, ?, 'review', 'confirmed', '{}', 0, 0)`,
        )
        .run(`pub-${i}`, i % 50, `sha-${i}`);
    }
    db.raw
      .prepare(
        `INSERT INTO review_checks
           (id, app_id, github_app_id, installation_id, owner, repo, pr_number, head_sha, triggered_by, action,
            attempt_key, generation, external_id, create_state, desired, observed, recovery_state, attempts,
            created_ms, updated_ms, execution_deadline_ms, terminal_ms, next_attempt_ms, publication_id)
         VALUES (?, 'bot-plan', 7001, 7001, 'acme', 'widgets', ?, ?, 'pull_request', 'opened',
                 ?, 1, ?, 'known', ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        `chk-${i}`,
        i % 50,
        `sha-${i}`,
        `ak-${i}`,
        `ext-${i}`,
        desired,
        observed,
        recoveryState,
        i,
        i,
        terminal ? 500 : null,
        terminal ? null : i,
        terminal ? `pub-${i}` : null,
      );
  };
  insert(0, "pending", false, "success", "unknown");
  insert(1, "pending", false, "success", "unknown");
  for (let i = 2; i < 5; i += 1) insert(i, "remote-unconfirmed", true, "failure", "failure");
  for (let i = 5; i < 405; i += 1) insert(i, "done", true, "success", "success");
}

/**
 * 400 bindings spread over 50 workspaces and eight months, with three pinned
 * in the month the preview reads — the distribution the covering index is for.
 */
function seedQuotaBindings(db: TestD1): void {
  const workspace = db.raw.prepare(
    `INSERT INTO workspaces (id, slug, name, created_at, deleted_at) VALUES (?, ?, ?, 0, NULL)`,
  );
  const bind = db.raw.prepare(
    `INSERT INTO workspace_quota_binding (workspace_id, month, profile_id) VALUES (?, ?, 'quota-v1')`,
  );
  for (let i = 0; i < 50; i += 1) {
    workspace.run(`ws-perf-${i}`, `ws-perf-${i}`, `ws-perf-${i}`);
    for (let month = 1; month <= 8; month += 1) bind.run(`ws-perf-${i}`, `2026-${String(month).padStart(2, "0")}`);
  }
  bind.run("ws-perf-0", "2026-12");
  bind.run("ws-perf-1", "2026-12");
  bind.run("ws-perf-2", "2026-12");
}

describe("migrations/0138_perf_cron_indexes.sql", () => {
  const expected: Record<string, string> = {
    idx_review_launches_lost_reply: "review_launches",
    idx_review_attempt_handoffs_unpublished: "review_attempt_handoffs",
    idx_comment_claim_recovery: "comment_trigger_claims",
    idx_review_checks_open_due: "review_checks",
    idx_review_checks_late_correctable: "review_checks",
    idx_workspace_quota_binding_month: "workspace_quota_binding",
  };

  test("creates every Cron index with its partial predicate", () => {
    const db = createMigratedTestD1();
    const rows = db.raw
      .query(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
      )
      .all() as Array<{ name: string; tbl_name: string; sql: string }>;
    const byName = new Map(rows.map((row) => [row.name, row]));
    for (const [name, table] of Object.entries(expected)) {
      expect(byName.get(name)?.tbl_name, name).toBe(table);
    }

    const normalised = (name: string): string => (byName.get(name)?.sql ?? "").replace(/\s+/g, " ");
    expect(normalised("idx_review_launches_lost_reply")).toContain(
      "WHERE state = 'launched' AND result_outcome IS NULL",
    );
    expect(normalised("idx_review_attempt_handoffs_unpublished")).toContain(
      "settled_ms IS NULL AND settling_ms IS NULL AND settlement_dead_letter IS NULL",
    );
    expect(normalised("idx_comment_claim_recovery")).toContain(
      "WHERE state = 'consumed' AND payload_json IS NOT NULL",
    );
    expect(normalised("idx_review_checks_open_due")).toContain(
      "WHERE terminal_ms IS NULL AND recovery_state IN ('pending', 'remote-unconfirmed')",
    );
    expect(normalised("idx_review_checks_late_correctable")).toContain(
      "terminal_ms IS NOT NULL AND recovery_state = 'remote-unconfirmed'",
    );
  });

  test("replays cleanly after 0135–0137 and is idempotent", () => {
    const db = createMigratedTestD1();
    const script = readFileSync(join(MIGRATIONS_DIR, MIGRATION_0138), "utf8");
    execMigrationScript(db.raw, script);
    execMigrationScript(db.raw, script);

    const names = new Set(
      (
        db.raw
          .query("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    for (const name of Object.keys(expected)) expect(names.has(name), name).toBe(true);
  });

  test("unpublished handoff selection seeks the partial index in its ORDER BY", async () => {
    const db = createMigratedTestD1();
    seedHandoffsAndLaunches(db);
    analyse(db);
    const captured: string[] = [];
    await listUnpublishedLaunchSettlements(capturing(db, captured), { deadlineBeforeMs: 1_000, limit: 25 });
    const sql = captured.find((query) => query.includes("FROM review_attempt_handoffs"));
    expect(sql).toBeDefined();
    const detail = explain(db, sql!);
    expect(detail).toMatch(/SEARCH h USING INDEX idx_review_attempt_handoffs_unpublished/);
    expect(detail).not.toMatch(/^SCAN review_attempt_handoffs$/m);
    expect(detail).not.toContain("TEMP B-TREE");
  });

  test("lost-reply selection reads only the live launches through the partial index", async () => {
    const db = createMigratedTestD1();
    seedHandoffsAndLaunches(db);
    analyse(db);
    const captured: string[] = [];
    await listLostReplyLaunchSettlements(capturing(db, captured), { deadlineBeforeMs: 1_000, limit: 25 });
    const sql = captured.find((query) => query.includes("JOIN review_launches l"));
    expect(sql).toBeDefined();
    const detail = explain(db, sql!);
    expect(detail).toMatch(/USING INDEX idx_review_launches_lost_reply/);
    expect(detail).not.toMatch(/^SCAN review_launches$/m);
  });

  test("comment recovery seeks consumed claims by consumed_ms", async () => {
    const db = createMigratedTestD1();
    seedCommentClaims(db);
    analyse(db);
    const captured: string[] = [];
    await listCommentClaimsForRecovery(capturing(db, captured), { consumedBeforeMs: 1_000, limit: 25 });
    const sql = captured.find((query) => query.includes("FROM comment_trigger_claims"));
    expect(sql).toBeDefined();
    const detail = explain(db, sql!);
    expect(detail).toMatch(/SEARCH comment_trigger_claims USING INDEX idx_comment_claim_recovery/);
    expect(detail).not.toMatch(/^SCAN comment_trigger_claims$/m);
    expect(detail).not.toContain("TEMP B-TREE");
  });

  test("the Check batch seeks open due rows and late-correctable rows, never a table scan", async () => {
    const db = createMigratedTestD1();
    seedCheckHistory(db);
    analyse(db);
    const captured: string[] = [];
    await listCheckReconcileBatch(capturing(db, captured), 1_000, 3, 25);
    const sql = captured.find((query) => query.includes("SELECT * FROM review_checks"));
    expect(sql).toBeDefined();
    const detail = explain(db, sql!);
    expect(detail).toContain("MULTI-INDEX OR");
    expect(detail).toContain("idx_review_checks_open_due");
    expect(detail).toContain("idx_review_checks_late_correctable");
    expect(detail).not.toMatch(/^SCAN review_checks$/m);
  });

  test("the quota-impact preview reads pinned workspaces through the covering month index", async () => {
    const db = createMigratedTestD1();
    seedQuotaBindings(db);
    analyse(db);
    const captured: string[] = [];
    await previewQuotaImpact(
      capturing(db, captured) as never,
      { effectiveFrom: "2026-12-01T00:00:00.000Z", byokRateBps: 500, monthlyRp: {} },
      new Date("2026-12-01T00:00:00.000Z"),
    );
    const sql = captured.find((query) => query.includes("FROM workspace_quota_binding"));
    expect(sql).toBeDefined();
    const detail = explain(db, sql!);
    expect(detail).toMatch(
      /SEARCH workspace_quota_binding USING COVERING INDEX idx_workspace_quota_binding_month/,
    );
    expect(detail).not.toMatch(/^SCAN workspace_quota_binding$/m);
  });
});
