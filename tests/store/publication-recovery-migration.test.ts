import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigration,
  createTestD1,
  execMigrationScript,
  migrationNumber,
  migrationsAfter,
  seedBot,
  type TestD1,
} from "./helpers";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");
const ALL_MIGRATIONS = migrationsAfter(0);
const RECOVERY_MIGRATION = ALL_MIGRATIONS.find((name) => migrationNumber(name) === 148);

if (RECOVERY_MIGRATION === undefined) {
  throw new Error("0148 publication-recovery migration is missing");
}

/** The schema immediately before the recovery action lands. */
function preActionDb(): TestD1 {
  const db = createTestD1();
  applyMigration(db.raw, ALL_MIGRATIONS.filter((name) => migrationNumber(name) > 2 && migrationNumber(name) < 148));
  seedBot(db, "app-1", 1001);
  return db;
}

function applyRecoveryMigration(db: TestD1): void {
  execMigrationScript(db.raw, readFileSync(join(MIGRATIONS_DIR, RECOVERY_MIGRATION!), "utf8"));
}

type LegacyRow = {
  id: string;
  phase: string;
  recoveryState: string;
  proofJson?: string;
};

function insertLegacyRow(db: TestD1, row: LegacyRow): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, proof_json, holder, lease_epoch, lease_until_ms, attempts,
          recovery_state, last_error, created_ms, updated_ms)
       VALUES (?, 'app-1', 123, 'acme', 'widgets', 42, ?, 'review', ?,
               '{"version":1,"round":1}', ?, 'legacy-holder', 7, 999, 5, ?, 'legacy', 111, 222)`,
    )
    .run(row.id, `sha-${row.id}`, row.phase, row.proofJson ?? null, row.recoveryState);
}

function preMigrationSnapshot(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .prepare(
      `SELECT id, payload_json, proof_json, lease_epoch, attempts, created_ms
         FROM review_publications ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
}

function legacyRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .prepare(
      `SELECT id, publication_evidence, recovery_action, action_reason,
              payload_json, proof_json, lease_epoch, attempts, created_ms
         FROM review_publications ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
}

describe("0148 publication recovery action migration", () => {
  test("backfills conservatively: proof alone is published, legacy exhaustion is blocked, never absent", () => {
    const db = preActionDb();
    insertLegacyRow(db, { id: "pub-unknown-local", phase: "unknown", recoveryState: "local-error" });
    insertLegacyRow(db, { id: "pub-prepared-local", phase: "prepared", recoveryState: "local-error" });
    insertLegacyRow(db, {
      id: "pub-confirmed-proof",
      phase: "confirmed",
      recoveryState: "local-error",
      proofJson: '{"publicationId":"pub-confirmed-proof","commentId":7}',
    });
    insertLegacyRow(db, { id: "pub-failed", phase: "failed", recoveryState: "pending" });
    insertLegacyRow(db, { id: "pub-superseded", phase: "superseded", recoveryState: "done" });
    insertLegacyRow(db, { id: "pub-prepared-pending", phase: "prepared", recoveryState: "pending" });

    const before = new Map(preMigrationSnapshot(db).map((row) => [row.id, row]));
    applyRecoveryMigration(db);

    const after = legacyRows(db);
    expect(after).toHaveLength(6);
    for (const row of after) {
      const prior = before.get(row.id)!;
      // The journal identity is untouched: payload, proof, epochs, attempts and creation time.
      expect(row.payload_json).toBe(prior.payload_json);
      expect(row.proof_json).toBe(prior.proof_json);
      expect(row.lease_epoch).toBe(prior.lease_epoch);
      expect(row.attempts).toBe(prior.attempts);
      expect(row.created_ms).toBe(prior.created_ms);
      expect(row.publication_evidence).not.toBe("confirmed-absent");
    }

    const byId = new Map(after.map((row) => [row.id, row]));
    expect(byId.get("pub-unknown-local")).toMatchObject({
      publication_evidence: "unconfirmable", recovery_action: "blocked", action_reason: "legacy-exhausted",
    });
    expect(byId.get("pub-prepared-local")).toMatchObject({
      publication_evidence: "unconfirmable", recovery_action: "blocked", action_reason: "legacy-exhausted",
    });
    expect(byId.get("pub-confirmed-proof")).toMatchObject({
      publication_evidence: "published", recovery_action: "blocked", action_reason: "legacy-exhausted",
    });
    expect(byId.get("pub-failed")).toMatchObject({
      publication_evidence: "unconfirmable", recovery_action: "idle", action_reason: null,
    });
    expect(byId.get("pub-superseded")).toMatchObject({
      publication_evidence: "unconfirmable", recovery_action: "idle", action_reason: null,
    });
    expect(byId.get("pub-prepared-pending")).toMatchObject({
      publication_evidence: "unconfirmable", recovery_action: "idle", action_reason: null,
    });
  });

  test("new rows default to idle/unknown, and the evidence and action vocabularies are closed", () => {
    const db = preActionDb();
    applyRecoveryMigration(db);

    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms)
         VALUES ('pub-new', 'app-1', 123, 'acme', 'widgets', 42, 'sha-new', 'review', 'prepared',
                 '{"version":1}', 10, 10)`,
      )
      .run();

    expect(
      db.raw
        .prepare(
          `SELECT publication_evidence, recovery_action, action_generation, action_success,
                  dispatch_state, trigger_attempts, trigger_max_attempts, trigger_action_armed,
                  trigger_current_id, trigger_last_started_ms, trigger_next_ms
             FROM review_publications WHERE id = 'pub-new'`,
        )
        .get(),
    ).toEqual({
      publication_evidence: null,
      recovery_action: "idle",
      action_generation: 0,
      action_success: null,
      dispatch_state: "unknown",
      trigger_attempts: 0,
      trigger_max_attempts: null,
      trigger_action_armed: 0,
      trigger_current_id: null,
      trigger_last_started_ms: null,
      trigger_next_ms: null,
    });

    expect(() =>
      db.raw.prepare("UPDATE review_publications SET publication_evidence = 'absent' WHERE id = 'pub-new'").run(),
    ).toThrow();
    expect(() =>
      db.raw.prepare("UPDATE review_publications SET recovery_action = 'recovering' WHERE id = 'pub-new'").run(),
    ).toThrow();
    expect(() =>
      db.raw.prepare("UPDATE review_publications SET dispatch_state = 'maybe' WHERE id = 'pub-new'").run(),
    ).toThrow();
    expect(() =>
      db.raw.prepare("UPDATE review_publications SET action_success = 'failed' WHERE id = 'pub-new'").run(),
    ).toThrow();
  });

  test("the trigger audit is an append-only, one-row-per-trigger ledger keyed to the publication", () => {
    const db = preActionDb();
    applyRecoveryMigration(db);
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, created_ms, updated_ms)
         VALUES ('pub-new', 'app-1', 123, 'acme', 'widgets', 42, 'sha-new', 'review', 'prepared',
                 '{"version":1}', 10, 10)`,
      )
      .run();

    const insert = db.raw.prepare(
      `INSERT INTO review_publication_trigger_actions
         (id, publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
          prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms)
       VALUES (?, 'pub-new', ?, 'user-1', 'unconfirmable', 'local-error', 'blocked',
               'ambiguous evidence', 3, ?, 'cooldown', 65000, 5000)`,
    );
    insert.run("audit-1", "trigger-1", "armed");
    expect(() => insert.run("audit-2", "trigger-1", "coalesced")).toThrow();
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO review_publication_trigger_actions
             (id, publication_id, trigger_id, prior_recovery_state, prior_action,
              action_generation, outcome, created_ms)
           VALUES ('audit-3', 'missing-publication', 'trigger-2', 'local-error', 'blocked', 1, 'refused', 6000)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO review_publication_trigger_actions
             (id, publication_id, trigger_id, prior_recovery_state, prior_action,
              action_generation, outcome, created_ms)
           VALUES ('audit-4', 'pub-new', 'trigger-3', 'local-error', 'blocked', 1, 'retrying', 7000)`,
        )
        .run(),
    ).toThrow();

    expect(
      db.raw
        .prepare(
          `SELECT publication_id, trigger_id, actor, prior_evidence, prior_recovery_state,
                  prior_action, prior_reason, action_generation, outcome, reason, next_ms, created_ms
             FROM review_publication_trigger_actions`,
        )
        .all(),
    ).toEqual([
      {
        publication_id: "pub-new",
        trigger_id: "trigger-1",
        actor: "user-1",
        prior_evidence: "unconfirmable",
        prior_recovery_state: "local-error",
        prior_action: "blocked",
        prior_reason: "ambiguous evidence",
        action_generation: 3,
        outcome: "armed",
        reason: "cooldown",
        next_ms: 65000,
        created_ms: 5000,
      },
    ]);
  });
});
