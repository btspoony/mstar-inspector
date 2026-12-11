import { describe, expect, test } from "bun:test";

import { applyMigration, createTestD1, type TestD1 } from "./helpers";

const PREREQUISITES = ["0083_review_route_handoffs.sql", "0155_review_adoption_snapshot.sql"];
const MIGRATION = "0163_review_input_object_pointer.sql";

function columns(db: TestD1): string[] {
  return (db.raw.query("PRAGMA table_info(review_attempt_handoffs)").all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
}

function handoff(db: TestD1, workflowInputJson: string | null): void {
  db.raw
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, workflow_input_json)
       VALUES ('delivery:1', 'attempt-1', '{}', 'owed', 1, 1, ?)`,
    )
    .run(workflowInputJson);
}

function inline(db: TestD1): { json: string | null; pointer: string | null } {
  return db.raw
    .prepare("SELECT workflow_input_json AS json, workflow_input_key AS pointer FROM review_attempt_handoffs")
    .get() as { json: string | null; pointer: string | null };
}

describe("0163 review input object pointer", () => {
  test("adds the pointer beside the column it coexists with", () => {
    const db = createTestD1();
    applyMigration(db.raw, PREREQUISITES);
    expect(columns(db)).toEqual(expect.arrayContaining(["workflow_input_json"]));
    expect(columns(db)).not.toContain("workflow_input_key");

    applyMigration(db.raw, [MIGRATION]);

    expect(columns(db)).toEqual(expect.arrayContaining(["workflow_input_key", "workflow_input_json"]));
  });

  test("deployed legacy rows keep their exact bytes: nothing is dropped or reinterpreted", () => {
    const db = createTestD1();
    applyMigration(db.raw, PREREQUISITES);
    handoff(db, '{"version":1,"prepared":{}}');

    applyMigration(db.raw, [MIGRATION]);

    expect(inline(db)).toEqual({ json: '{"version":1,"prepared":{}}', pointer: null });
  });

  test("candidate pointer lookups are index seeks on the key", () => {
    const db = createTestD1();
    applyMigration(db.raw, PREREQUISITES);

    applyMigration(db.raw, [MIGRATION]);

    // The sweep asks "does any row point at THESE keys": the index must lead with
    // the key, or every candidate check scans the handoff table.
    const plan = db.raw
      .query(
        `EXPLAIN QUERY PLAN
         SELECT workflow_input_key FROM review_attempt_handoffs
          WHERE workflow_input_key IN ('review-input/a/1', 'review-input/b/2')`,
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((step) => step.detail).join(" | ")).toContain("idx_review_attempt_handoffs_input_key");
    // A publication claim is looked up the same way, and its primary key is the
    // index the planner must use.
    const claimPlan = db.raw
      .query(
        `EXPLAIN QUERY PLAN
         SELECT object_key FROM review_input_claims
          WHERE object_key IN ('review-input/a/1', 'review-input/b/2')`,
      )
      .all() as Array<{ detail: string }>;
    expect(claimPlan.map((step) => step.detail).join(" | ")).toContain("sqlite_autoindex_review_input_claims_1");
    // Retirement reads a bounded AGE PAGE in (created_ms, object_key) order. The
    // resume predicate must be ONE row-value comparison: a disjunction
    // (`created_ms > ? OR (created_ms = ? AND object_key > ?)`) plans as a
    // multi-index OR plus a temp sort on the same query.
    const retirementPlan = db.raw
      .query(
        `EXPLAIN QUERY PLAN
         SELECT object_key, created_ms FROM review_input_claims
          WHERE (created_ms, object_key) > (?, ?)
            AND created_ms <= ?
          ORDER BY created_ms, object_key
          LIMIT ?`,
      )
      .all(5, "", 100, 25) as Array<{ detail: string }>;
    const retirement = retirementPlan.map((step) => step.detail).join(" | ");
    const compact = retirement.replace(/\s+/g, "");
    expect(retirement).toContain("SEARCH");
    expect(retirement).toContain("idx_review_input_claims_created");
    // Composite lower bound + upper bound on the age, i.e. one ordered range.
    expect(compact).toContain("(created_ms,object_key)>(?,?)");
    expect(compact).toContain("created_ms<?");
    expect(retirement).not.toContain("MULTI-INDEX OR");
    expect(retirement).not.toContain("TEMP B-TREE");
    // A completed sweep resets the cursor to the empty string; one row only.
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_input_sweep").get()).toEqual({ n: 0 });
  });

  test("an empty table migrates to a null pointer with no inline bytes", () => {
    const db = createTestD1();
    applyMigration(db.raw, PREREQUISITES);
    handoff(db, null);

    applyMigration(db.raw, [MIGRATION]);

    expect(inline(db)).toEqual({ json: null, pointer: null });
  });
});
