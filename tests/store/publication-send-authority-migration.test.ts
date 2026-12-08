import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { stagePublication, type PublicationPayload } from "../../src/store/finding-lifecycle";
import { createMigratedTestD1, seedTarget, syncSplitPair, type TestD1 } from "./helpers";

const MIGRATION = readFileSync(
  new URL("../../migrations/0151_publication_send_authority.sql", import.meta.url),
  "utf8",
);
/** Only the data statements: the ALTERs already ran with the fixture. */
const BACKFILL: readonly string[] = MIGRATION.match(/UPDATE[\s\S]*?;/g) ?? [];

const APP_ID = "11111111-2222-3333-4444-555555555555";
const SCOPE = { appId: APP_ID, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 };
const SHA = "0123456789abcdef0123456789abcdef01234567";

function payload(headSha = SHA): PublicationPayload {
  return {
    version: 1,
    scope: SCOPE,
    headSha,
    kind: "review",
    round: 1,
    targetCommentId: null,
    body: "review body",
    bodySha256: "b".repeat(64),
    artifact: null,
    lifecycle: null,
    lineIntents: [],
  };
}

function seedApp(db: TestD1): void {
  if (db.raw.prepare("SELECT id FROM github_apps WHERE id = ?").get(APP_ID) !== null) return;
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by, status, deleted_at, created_at, updated_at)
       VALUES (?, 1001, 'legacy-0151', 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(APP_ID);
  syncSplitPair(db);
  seedTarget(db, APP_ID, { id: "11111111-2222-3333-4444-777777777777" });
}

async function seedLegacyRow(
  db: TestD1,
  id: string,
  input: { actionSuccess: string; proof: boolean; certificate: boolean },
): Promise<void> {
  seedApp(db);
  // One logical publication per (PR, head, kind, round): give each row its own head.
  const headSha = id.length.toString(16).padStart(2, "0").repeat(20);
  await stagePublication(db, { id, payload: payload(headSha), nowMs: 1000 });
  // The single-column era shape: no send_authorized_ms / adoption_candidate_ms.
  db.raw
    .prepare(
      `UPDATE review_publications
          SET phase = 'unknown', action_success = ?, proof_json = ?, action_ms = 7000,
              action_evidence_json = ?, action_evidence_digest = ?, action_evidence_ms = 3000,
              holder = NULL, lease_until_ms = NULL,
              send_authorized_ms = NULL, adoption_candidate_ms = NULL
        WHERE id = ?`,
    )
    .run(
      input.actionSuccess,
      input.proof ? JSON.stringify({ commentId: 1 }) : null,
      input.certificate ? JSON.stringify({ publicationId: id, evidenceDigest: "d".repeat(64) }) : null,
      input.certificate ? "d".repeat(64) : null,
      id,
    );
}

function backfilled(db: TestD1, id: string): { send_authorized_ms: number | null; adoption_candidate_ms: number | null } {
  return db.raw
    .prepare("SELECT send_authorized_ms, adoption_candidate_ms FROM review_publications WHERE id = ?")
    .get(id) as { send_authorized_ms: number | null; adoption_candidate_ms: number | null };
}

describe("0151 publication send authority backfill", () => {
  test("only a provable authorization is reconstructed; an adopted outcome never becomes one", async () => {
    const db = createMigratedTestD1();
    // The single-column era shapes this migration may meet.
    await seedLegacyRow(db, "republished-no-proof", { actionSuccess: "republished", proof: false, certificate: true });
    await seedLegacyRow(db, "republished-no-cert", { actionSuccess: "republished", proof: false, certificate: false });
    await seedLegacyRow(db, "republished-proved", { actionSuccess: "republished", proof: true, certificate: true });
    await seedLegacyRow(db, "adopted-no-proof", { actionSuccess: "adopted", proof: false, certificate: true });

    expect(BACKFILL.length).toBeGreaterThan(0);
    for (const statement of BACKFILL) db.raw.run(statement);

    // `republished` + no proof + a stored certificate is exactly the pre-send
    // authorization: the row keeps its claim.
    expect(backfilled(db, "republished-no-proof")).toEqual({ send_authorized_ms: 7000, adoption_candidate_ms: null });
    // Everything else must re-earn it from a fresh certificate.
    expect(backfilled(db, "republished-no-cert")).toEqual({ send_authorized_ms: null, adoption_candidate_ms: null });
    expect(backfilled(db, "republished-proved")).toEqual({ send_authorized_ms: null, adoption_candidate_ms: null });
    // An 'adopted' outcome is the candidate, never a send authorization.
    expect(backfilled(db, "adopted-no-proof")).toEqual({ send_authorized_ms: null, adoption_candidate_ms: 7000 });
  });

  test("re-running the backfill never overwrites a recorded authorization", async () => {
    const db = createMigratedTestD1();
    await seedLegacyRow(db, "legacy", { actionSuccess: "republished", proof: false, certificate: true });
    for (const statement of BACKFILL) db.raw.run(statement);
    db.raw.prepare("UPDATE review_publications SET send_authorized_ms = 9000 WHERE id = 'legacy'").run();
    for (const statement of BACKFILL) db.raw.run(statement);
    expect(backfilled(db, "legacy").send_authorized_ms).toBe(9000);
  });
});
