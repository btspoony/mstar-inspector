import { describe, expect, test } from "bun:test";
import { buildManifest } from "../../src/dashboard/manifest";
import { findReviewThreadByCommentId } from "../../src/store/finding-lifecycle";
import { createMigratedTestD1, seedBot, seedTarget } from "../store/helpers";

const NOW = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(40);
const APP_ID = "app-inline";
const INSTALLATION_ID = 123;
const OWNER = "acme";
const REPO = "widgets";
const PR_NUMBER = 42;
const COMMENT_ID = 777001;

function seedThreadFixture() {
  const db = createMigratedTestD1();
  seedBot(db, APP_ID, 9601, { workspaceId: "default" });
  const targetId = seedTarget(db, APP_ID, {
    id: "target-inline",
    workspaceId: "default",
    repoOwner: OWNER,
    repoName: REPO,
  });
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES ('pub-inline', ?, ?, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(APP_ID, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, SHA);
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES ('row-inline', ?, ?, ?, ?, ?, 'finding-inline', '{}', 'pub-inline', 'pub-inline',
               ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(APP_ID, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, SHA, SHA, targetId);
  db.raw
    .prepare(
      `INSERT INTO review_threads
         (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
          original_sha, round, intent_json, comment_id, resolution_state, created_ms, updated_ms)
       VALUES ('thread-inline', 'row-inline', 'pub-inline', ?, ?, ?, ?, ?, ?, 1, '{}', ?, 'pending', 1000, 1000)`,
    )
    .run(APP_ID, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, SHA, COMMENT_ID);
  return { db, targetId };
}

function lookupInput(overrides: Partial<Parameters<typeof findReviewThreadByCommentId>[1]> = {}) {
  return {
    appId: APP_ID,
    installationId: INSTALLATION_ID,
    owner: OWNER,
    repo: REPO,
    prNumber: PR_NUMBER,
    commentId: COMMENT_ID,
    ...overrides,
  };
}

describe("findReviewThreadByCommentId", () => {
  test("exact hit returns the live finding, workspace and target identity", async () => {
    const { db, targetId } = seedThreadFixture();
    const found = await findReviewThreadByCommentId(db, lookupInput());
    expect(found).toEqual({
      findingRowId: "row-inline",
      findingId: "finding-inline",
      workspaceId: "default",
      targetId,
    });
  });

  test("owner and repo match case-insensitively", async () => {
    const { db } = seedThreadFixture();
    const found = await findReviewThreadByCommentId(
      db,
      lookupInput({ owner: "ACME", repo: "Widgets" }),
    );
    expect(found?.findingRowId).toBe("row-inline");
  });

  test("wrong pr_number returns null", async () => {
    const { db } = seedThreadFixture();
    expect(await findReviewThreadByCommentId(db, lookupInput({ prNumber: PR_NUMBER + 1 }))).toBeNull();
  });

  test("wrong app, installation or comment id returns null", async () => {
    const { db } = seedThreadFixture();
    expect(await findReviewThreadByCommentId(db, lookupInput({ appId: "app-other" }))).toBeNull();
    expect(
      await findReviewThreadByCommentId(db, lookupInput({ installationId: INSTALLATION_ID + 1 })),
    ).toBeNull();
    expect(
      await findReviewThreadByCommentId(db, lookupInput({ commentId: COMMENT_ID + 1 })),
    ).toBeNull();
  });

  test("soft-deleted target returns null", async () => {
    const { db, targetId } = seedThreadFixture();
    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = ?").run(NOW, targetId);
    expect(await findReviewThreadByCommentId(db, lookupInput())).toBeNull();
  });

  test("soft-deleted workspace returns null", async () => {
    const { db } = seedThreadFixture();
    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);
    expect(await findReviewThreadByCommentId(db, lookupInput())).toBeNull();
  });
});

describe("buildManifest — inline review comment event", () => {
  test("declares pull_request_review_comment and keeps the locked five-key permission set", () => {
    const manifest = buildManifest("https://example.test", "alice", "ws-1", "app-1");
    expect(manifest.default_events).toContain("pull_request_review_comment");
    expect(manifest.default_permissions).toEqual({
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
      checks: "write",
    });
  });
});
