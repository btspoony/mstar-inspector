/**
 * why: The deploy gate's parsing seam (`scripts/assert-tenant-attribution.ts`), one
 * describe per question it asks.
 *
 * The wrangler invocation is exercised by the workflow, not here: what must
 * hold is the VERDICT — a readable `COUNT(*) AS n` of 0 passes, any bot the
 * question names fails, and an answer that cannot be read is never treated as
 * a pass. Each query itself is EXECUTED against the real migration schema, so
 * the pinned literal is checked against behaviour and not only against a copy
 * of itself.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attributionVerdict,
  TARGETLESS_BOT_SQL,
  targetlessVerdict,
  ZERO_ORPHAN_SQL,
} from "../../scripts/assert-tenant-attribution";
import { createMigratedTestD1, mapAppToDefaultWorkspace, seedBot, seedTarget, type TestD1 } from "../store/helpers";

const REPAIR_SQL = readFileSync(join(import.meta.dir, "../../scripts/workspace-backfill.sql"), "utf8");
const SCRIPT = join(import.meta.dir, "../../scripts/assert-tenant-attribution.ts");

function runGateCli(args: string[]): { code: number; out: string; calls: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "attribution-gate-"));
  try {
    const log = join(dir, "calls.log");
    const fakeBunx = join(dir, "bunx");
    writeFileSync(
      fakeBunx,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "$FAKE_BUNX_LOG"\nprintf '%s\\n' '[{"results":[{"n":0}],"success":true}]'\n`,
    );
    chmodSync(fakeBunx, 0o755);
    const proc = Bun.spawnSync(["bun", SCRIPT, ...args], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        FAKE_BUNX_LOG: log,
      },
    });
    return {
      code: proc.exitCode ?? -1,
      out: proc.stdout.toString() + proc.stderr.toString(),
      calls: existsSync(log)
        ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "")
        : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CLI --config forwarding", () => {
  test("forwards --db/--env/--config to both wrangler d1 execute questions", () => {
    const run = runGateCli([
      "--db",
      "mstar-inspector-prod-db",
      "--env",
      "production",
      "--config",
      "./wrangler.deploy.jsonc",
    ]);
    expect(run.code, run.out).toBe(0);
    expect(run.calls).toEqual([
      `wrangler d1 execute mstar-inspector-prod-db --remote --env production --config ./wrangler.deploy.jsonc --json --command ${ZERO_ORPHAN_SQL}`,
      `wrangler d1 execute mstar-inspector-prod-db --remote --env production --config ./wrangler.deploy.jsonc --json --command ${TARGETLESS_BOT_SQL}`,
    ]);
  });

  test("omits --config when not supplied and rejects a value-less --config", () => {
    const run = runGateCli(["--db", "mstar-inspector-db"]);
    expect(run.code, run.out).toBe(0);
    for (const call of run.calls) expect(call).not.toContain("--config");

    const bad = runGateCli(["--db", "mstar-inspector-db", "--config"]);
    expect(bad.code).not.toBe(0);
    expect(bad.out).toContain("--config needs a path");
  });
});

function wranglerJson(n: unknown, success = true): string {
  return JSON.stringify([{ results: [{ n }], success, meta: { changes: 0, last_row_id: 0 } }]);
}

function verdictFor(sql: string, db: TestD1) {
  return attributionVerdict(wranglerJson(countOf(sql, db)));
}

function targetlessFor(db: TestD1) {
  return targetlessVerdict(wranglerJson(countOf(TARGETLESS_BOT_SQL, db)));
}

function countOf(sql: string, db: TestD1): number {
  const row: unknown = db.raw.prepare(sql).get();
  if (typeof row !== "object" || row === null || !("n" in row) || typeof row.n !== "number") {
    throw new Error(`expected one { n: number } row, got ${JSON.stringify(row)} — from: ${sql}`);
  }
  return row.n;
}

describe("attributionVerdict", () => {
  test("n = 0 passes and reports the count", () => {
    const verdict = attributionVerdict(wranglerJson(0));
    expect(verdict).toEqual({
      ok: true,
      count: 0,
      message: "tenant attribution: 0 orphan Apps (every github_apps row has an app_workspaces row)",
    });
  });

  test("n > 0 fails with the count and the repair pointer", () => {
    const verdict = attributionVerdict(wranglerJson(3));
    expect(verdict.ok).toBe(false);
    expect(verdict.count).toBe(3);
    expect(verdict.message).toContain("3 App(s) have no app_workspaces row");
    expect(verdict.message).toContain("scripts/workspace-backfill.sql");
  });

  test("unreadable output fails — never a silent pass", () => {
    const malformed: Array<[string, string]> = [
      ["empty stdout", ""],
      ["non-JSON", "not json"],
      ["null", "null"],
      ["object, not an array", "{}"],
      ["empty array (no statement)", "[]"],
      ["two statements", '[{"results":[{"n":0}],"success":true},{"results":[{"n":0}],"success":true}]'],
      ["null statement", "[null]"],
      ["string statement", '["ok"]'],
      ["missing success", '[{"results":[{"n":0}]}]'],
      ["success: false", wranglerJson(0, false)],
      ["success: \"false\" (string)", '[{"results":[{"n":0}],"success":"false"}]'],
      ["zero rows", '[{"results":[],"success":true}]'],
      ["two result rows", '[{"results":[{"n":0},{"n":0}],"success":true}]'],
      ["results not an array", '[{"results":{"n":0},"success":true}]'],
      ["null row", '[{"results":[null],"success":true}]'],
      ["string count", '[{"results":[{"n":"0"}],"success":true}]'],
      ["negative count", '[{"results":[{"n":-1}],"success":true}]'],
      ["fractional count", '[{"results":[{"n":1.5}],"success":true}]'],
      ["missing n", '[{"results":[{"count":0}],"success":true}]'],
    ];
    for (const [shape, stdout] of malformed) {
      const verdict = attributionVerdict(stdout);
      expect(verdict.ok, shape).toBe(false);
      expect(verdict.count, shape).toBeNull();
      expect(verdict.message, shape).toContain("tenant attribution:");
    }
  });

  test("the query is the column mapping the replay file backfills — executed, not restated", () => {
    const independent = "SELECT COUNT(*) AS n FROM github_apps WHERE id NOT IN (SELECT app_id FROM app_workspaces)";
    const db = createMigratedTestD1();
    try {
      expect(verdictFor(ZERO_ORPHAN_SQL, db).ok).toBe(true);
      expect(countOf(independent, db)).toBe(0);

      seedBot(db, "app-mapped", 1);
      seedBot(db, "app-orphan", 2);
      // seedBot seeds the split pair (mapping included); this test is ABOUT the
      // orphan, so drop that row to model an unmapped App.
      db.raw.run("DELETE FROM app_workspaces WHERE app_id = 'app-orphan'");

      const orphaned = verdictFor(ZERO_ORPHAN_SQL, db);
      expect(orphaned.ok).toBe(false);
      expect(orphaned.count).toBe(1);
      expect(orphaned.count).toBe(countOf(independent, db));
      expect(orphaned.message).toContain("workspace-backfill.sql");

      db.raw.run(REPAIR_SQL);
      expect(verdictFor(ZERO_ORPHAN_SQL, db)).toEqual({
        ok: true,
        count: 0,
        message: "tenant attribution: 0 orphan Apps (every github_apps row has an app_workspaces row)",
      });
      expect(countOf(independent, db)).toBe(0);
      db.raw.prepare("UPDATE github_apps SET deleted_at = datetime('now') WHERE id = 'app-mapped'").run();
      db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = 'app-mapped'").run();
      expect(verdictFor(ZERO_ORPHAN_SQL, db).count).toBe(1);
    } finally {
      db.raw.close();
    }
  });
});

describe("targetlessVerdict", () => {
  test("a bot with no live target fails — the target-less question", () => {
    const db = createMigratedTestD1();
    try {
      seedBot(db, "bot-targetless", 1);
      const verdict = targetlessFor(db);
      expect(verdict.ok).toBe(false);
      expect(verdict.count).toBe(1);
      expect(verdict.message).toContain("1 live GitHub App(s) have no live review target");
      expect(verdict.message).toContain("0057_review_targets.sql cannot be replayed whole");
      expect(verdict.message).toContain("restore the missing target rows");
    } finally {
      db.raw.close();
    }
  });

  test("a healthy fixture passes both questions", async () => {
    const db = createMigratedTestD1();
    try {
      for (const [botId, githubAppId] of [["bot-one", 1], ["bot-two", 2]] as const) {
        seedBot(db, botId, githubAppId);
        seedTarget(db, botId, { id: `target-${botId}` });
        await mapAppToDefaultWorkspace(db, botId);
      }
      expect(verdictFor(ZERO_ORPHAN_SQL, db)).toEqual({
        ok: true,
        count: 0,
        message: "tenant attribution: 0 orphan Apps (every github_apps row has an app_workspaces row)",
      });
      expect(targetlessFor(db)).toEqual({
        ok: true,
        count: 0,
        message: "tenant attribution: 0 target-less Apps (every live github_apps row has a live review_targets row)",
      });
    } finally {
      db.raw.close();
    }
  });

  test("the two questions' reasons are distinguishable and both refuse an unreadable answer", () => {
    const orphan = attributionVerdict(wranglerJson(2));
    const targetless = targetlessVerdict(wranglerJson(2));
    expect(orphan.ok).toBe(false);
    expect(targetless.ok).toBe(false);
    expect(orphan.message).not.toBe(targetless.message);
    expect(orphan.message).toContain("have no app_workspaces row");
    expect(targetless.message).toContain("have no live review target");
    for (const stdout of ["", "not json", "[]", wranglerJson(0, false)]) {
      expect(targetlessVerdict(stdout).ok, stdout).toBe(false);
      expect(targetlessVerdict(stdout).count, stdout).toBeNull();
    }
  });

  test("the target-less query runs against the migrated schema — liveness on both sides", () => {
    const independent =
      "SELECT COUNT(*) AS n FROM github_apps WHERE deleted_at IS NULL AND id NOT IN " +
      "(SELECT app_id FROM review_targets WHERE deleted_at IS NULL)";
    const db = createMigratedTestD1();
    try {
      expect(targetlessFor(db).ok).toBe(true);
      expect(countOf(independent, db)).toBe(0);

      seedBot(db, "bot-live", 1);
      seedBot(db, "bot-gone", 2);
      db.raw.prepare("UPDATE github_apps SET deleted_at = datetime('now') WHERE id = 'bot-gone'").run();
      expect(targetlessFor(db).count).toBe(1);
      expect(targetlessFor(db).count).toBe(countOf(independent, db));

      const targetId = seedTarget(db, "bot-live", { id: "target-live" });
      expect(targetlessFor(db).ok).toBe(true);
      expect(countOf(independent, db)).toBe(0);

      db.raw.prepare("UPDATE review_targets SET deleted_at = datetime('now') WHERE id = ?").run(targetId);
      expect(targetlessFor(db).count).toBe(1);
      expect(targetlessFor(db).count).toBe(countOf(independent, db));
    } finally {
      db.raw.close();
    }
  });
});
