import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import { pruneExpiredInflight } from "../../src/store/inflight-store";

const NOW = Date.UTC(2026, 0, 2, 0, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();

function seedInflight(db: TestD1, prNumber: number, attemptId: string, expiresAtMs: number): void {
  db.raw
    .prepare(
      `INSERT INTO review_inflight
         (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
       VALUES (123, 'acme', 'widgets', ?, 'ws-1', ?, '', ?, ?)`,
    )
    .run(prNumber, attemptId, iso(NOW - 60_000), iso(expiresAtMs));
}

function seedLaunch(
  db: TestD1,
  attemptId: string,
  state: "launched" | "persisted",
  revokedMs: number | null,
): void {
  const launched = state === "launched";
  db.raw
    .prepare(
      `INSERT INTO review_launches
         (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome, revoked_ms)
       VALUES (?, ?, 0, 10, ?, ?, ?, ?)`,
    )
    .run(
      attemptId,
      state,
      launched ? null : 20,
      launched ? null : "{}",
      launched ? null : "persisted",
      revokedMs,
    );
}

function inflightKeys(db: TestD1): number[] {
  return (
    db.raw.query("SELECT pr_number FROM review_inflight ORDER BY pr_number").all() as Array<{
      pr_number: number;
    }>
  ).map((row) => row.pr_number);
}

describe("pruneExpiredInflight", () => {
  test("deletes expired leases nothing holds, including one that expired exactly now", async () => {
    const db = createMigratedTestD1();
    seedInflight(db, 1, "att-1", NOW - 1);
    seedInflight(db, 2, "att-2", NOW);
    seedInflight(db, 3, "att-3", NOW + 1);

    expect(await pruneExpiredInflight(db, NOW, 10)).toBe(2);
    expect(inflightKeys(db)).toEqual([3]);
  });

  test("keeps the paid-state-unknown row and any unrevoked launch lock", async () => {
    const db = createMigratedTestD1();
    // An unobserved paid launch: the container may still be running.
    seedInflight(db, 1, "unknown", NOW - 1);
    seedLaunch(db, "unknown", "launched", null);
    // A persisted launch that was never revoked: the stop proof a successor reads.
    seedInflight(db, 2, "locked", NOW - 1);
    seedLaunch(db, "locked", "persisted", null);
    // A revoked launch holds nothing, so its expired lease goes.
    seedInflight(db, 3, "revoked", NOW - 1);
    seedLaunch(db, "revoked", "persisted", 500);
    seedInflight(db, 4, "unanchored", NOW - 1);

    expect(await pruneExpiredInflight(db, NOW, 10)).toBe(2);
    expect(inflightKeys(db)).toEqual([1, 2]);
  });

  test("deletes at most limit rows and drains the rest on the next pass", async () => {
    const db = createMigratedTestD1();
    for (let pr = 1; pr <= 3; pr += 1) seedInflight(db, pr, `att-${pr}`, NOW - pr);

    expect(await pruneExpiredInflight(db, NOW, 2)).toBe(2);
    expect(inflightKeys(db)).toHaveLength(1);
    expect(await pruneExpiredInflight(db, NOW, 2)).toBe(1);
    expect(inflightKeys(db)).toEqual([]);
  });

  test("seeks expired leases through review_inflight_expiry instead of scanning", async () => {
    const db = createMigratedTestD1();
    const captured: string[] = [];
    const capturing: TestD1 = {
      ...db,
      prepare(sql) {
        captured.push(sql);
        return db.prepare(sql);
      },
    };
    await pruneExpiredInflight(capturing, NOW, 10);
    const sql = captured.find((query) => query.includes("DELETE FROM review_inflight"));
    expect(sql).toBeDefined();
    const params = Array.from({ length: (sql!.match(/\?/g) ?? []).length }, () => 0);
    const detail = (
      db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");
    expect(detail).toContain("review_inflight_expiry");
    expect(detail).not.toMatch(/^SCAN review_inflight$/m);
  });
});
