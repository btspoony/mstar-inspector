import { describe, expect, test } from "bun:test";
import { DEFAULT_REVIEW_RULES } from "../../packages/shared/src/review-rules";
import {
  readEffectiveReviewRules,
  readTargetReviewRules,
  readWorkspaceReviewRules,
  setTargetReviewRules,
  setWorkspaceReviewRules,
  type SetTargetReviewRulesResult,
  type TargetReviewRules,
} from "../../src/store/review-rules-policy";
import { createMigratedTestD1, seedBot, seedTarget } from "./helpers";

const NOW = "2026-01-01T00:00:00.000Z";
const OPTS = { updatedBy: "owner", now: NOW };

function expectOk(result: SetTargetReviewRulesResult): TargetReviewRules {
  if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
  return result.state;
}

function seedRulesFixture() {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)",
    )
    .run(NOW);
  seedBot(db, "app-rules", 9201, { workspaceId: "default" });
  const targetId = seedTarget(db, "app-rules", {
    id: "target-rules",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "widgets",
  });
  seedBot(db, "app-other", 9202, { workspaceId: "ws-other" });
  const otherTargetId = seedTarget(db, "app-other", {
    id: "target-other",
    workspaceId: "ws-other",
    repoOwner: "other",
    repoName: "repo",
  });
  return { db, targetId, otherTargetId };
}

describe("workspace review rules store", () => {
  test("reads defaults when the row or workspace is absent", async () => {
    const db = createMigratedTestD1();
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);
    expect(await readWorkspaceReviewRules(db, "missing")).toEqual(DEFAULT_REVIEW_RULES);
  });

  test("merges partial patches, upserts, and records the actor and timestamp", async () => {
    const { db } = seedRulesFixture();

    const first = await setWorkspaceReviewRules(
      db,
      "default",
      {
        customRules: "  Always check SQL.  ",
        pathIgnoreGlobs: ["./dist/**", "/build/*", "dist/**"],
      },
      { updatedBy: "alice", now: "2026-01-01T00:00:00.000Z" },
    );
    expect(first).toEqual({
      kind: "ok",
      rules: {
        customRules: "Always check SQL.",
        pathIgnoreGlobs: ["dist/**", "build/*"],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });
    expect(await readWorkspaceReviewRules(db, "default")).toEqual({
      customRules: "Always check SQL.",
      pathIgnoreGlobs: ["dist/**", "build/*"],
      targetBranches: [],
      outputLanguage: "auto",
    });

    const second = await setWorkspaceReviewRules(
      db,
      "default",
      { targetBranches: ["main", "release/*"], outputLanguage: "zh-CN" },
      { updatedBy: "bob", now: "2026-01-02T00:00:00.000Z" },
    );
    expect(second).toEqual({
      kind: "ok",
      rules: {
        customRules: "Always check SQL.",
        pathIgnoreGlobs: ["dist/**", "build/*"],
        targetBranches: ["main", "release/*"],
        outputLanguage: "zh-CN",
      },
    });
    const row = db.raw
      .query(
        "SELECT custom_rules, path_ignore_globs_json, target_branches_json, output_language, updated_by, updated_at FROM workspace_review_rules WHERE workspace_id = 'default'",
      )
      .get();
    expect(row).toEqual({
      custom_rules: "Always check SQL.",
      path_ignore_globs_json: '["dist/**","build/*"]',
      target_branches_json: '["main","release/*"]',
      output_language: "zh-CN",
      updated_by: "bob",
      updated_at: "2026-01-02T00:00:00.000Z",
    });

    const cleared = await setWorkspaceReviewRules(
      db,
      "default",
      { customRules: "", pathIgnoreGlobs: [], targetBranches: [], outputLanguage: "auto" },
      OPTS,
    );
    expect(cleared).toEqual({ kind: "ok", rules: DEFAULT_REVIEW_RULES });
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);
  });

  test("rejects invalid patches without writing", async () => {
    const { db } = seedRulesFixture();
    const invalidPayloads: unknown[] = [
      null,
      [],
      { unknownField: 1 },
      { customRules: null },
      { customRules: "x".repeat(4001) },
      { pathIgnoreGlobs: ["a".repeat(201)] },
      { pathIgnoreGlobs: Array.from({ length: 51 }, (_, i) => `d${i}/**`) },
      { targetBranches: [""] },
      { targetBranches: Array.from({ length: 31 }, (_, i) => `b${i}`) },
      { outputLanguage: "klingon" },
    ];
    for (const payload of invalidPayloads) {
      const result = await setWorkspaceReviewRules(db, "default", payload, OPTS);
      expect(result.kind, JSON.stringify(payload)).toBe("invalid");
      expect(result).toMatchObject({ kind: "invalid", error: expect.any(String) });
    }
    expect(
      db.raw.query("SELECT count(*) AS n FROM workspace_review_rules").get(),
    ).toEqual({ n: 0 });
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);
  });

  test("requires a live workspace for reads and writes", async () => {
    const { db } = seedRulesFixture();
    await setWorkspaceReviewRules(db, "default", { customRules: "keep" }, OPTS);

    expect(await setWorkspaceReviewRules(db, "missing", { customRules: "x" }, OPTS)).toEqual({
      kind: "not_found",
    });

    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);
    expect(await setWorkspaceReviewRules(db, "default", { customRules: "new" }, OPTS)).toEqual({
      kind: "not_found",
    });
    expect(
      db.raw
        .query("SELECT custom_rules FROM workspace_review_rules WHERE workspace_id = 'default'")
        .get(),
    ).toEqual({ custom_rules: "keep" });
  });

  test("invalid stored workspace values fall back per field", async () => {
    const { db } = seedRulesFixture();
    await setWorkspaceReviewRules(
      db,
      "default",
      {
        customRules: "ws",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "zh-CN",
      },
      OPTS,
    );

    db.raw
      .prepare(
        `UPDATE workspace_review_rules
            SET custom_rules = ?,
                path_ignore_globs_json = '{corrupt',
                target_branches_json = '[""]',
                output_language = 'klingon'
          WHERE workspace_id = 'default'`,
      )
      .run("x".repeat(4001));
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);

    db.raw
      .prepare(
        `UPDATE workspace_review_rules
            SET custom_rules = 'ws',
                path_ignore_globs_json = '{"not":"array"}',
                target_branches_json = '[]',
                output_language = 'ja'
          WHERE workspace_id = 'default'`,
      )
      .run();
    expect(await readWorkspaceReviewRules(db, "default")).toEqual({
      customRules: "ws",
      pathIgnoreGlobs: [],
      targetBranches: [],
      outputLanguage: "ja",
    });
  });
});

describe("target review rules store", () => {
  test("scopes reads and writes to a live target in a live workspace", async () => {
    const { db, targetId, otherTargetId } = seedRulesFixture();

    expect(await readTargetReviewRules(db, "default", "missing")).toBeNull();
    expect(await readTargetReviewRules(db, "default", otherTargetId)).toBeNull();
    expect(
      await setTargetReviewRules(db, "default", otherTargetId, { customRules: "x" }, OPTS),
    ).toEqual({ kind: "not_found" });
    expect(
      await setTargetReviewRules(db, "default", "missing", { customRules: "x" }, OPTS),
    ).toEqual({ kind: "not_found" });

    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = ?").run(NOW, targetId);
    expect(await readTargetReviewRules(db, "default", targetId)).toBeNull();
    expect(
      await setTargetReviewRules(db, "default", targetId, { customRules: "x" }, OPTS),
    ).toEqual({ kind: "not_found" });

    const fresh = seedRulesFixture();
    fresh.db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);
    expect(await readTargetReviewRules(fresh.db, "default", fresh.targetId)).toBeNull();
    expect(
      await setTargetReviewRules(fresh.db, "default", fresh.targetId, { customRules: "x" }, OPTS),
    ).toEqual({ kind: "not_found" });
    expect(await readEffectiveReviewRules(fresh.db, "default", fresh.targetId)).toEqual(
      DEFAULT_REVIEW_RULES,
    );
  });

  test("inherits workspace defaults and reports the target identity", async () => {
    const { db, targetId } = seedRulesFixture();
    const workspaceRules = {
      customRules: "Workspace rule",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: ["main"],
      outputLanguage: "zh-CN" as const,
    };
    await setWorkspaceReviewRules(db, "default", workspaceRules, OPTS);

    expect(await readTargetReviewRules(db, "default", targetId)).toEqual({
      effective: workspaceRules,
      defaults: workspaceRules,
      overrides: {
        customRules: false,
        pathIgnoreGlobs: false,
        targetBranches: false,
        outputLanguage: false,
      },
      target: {
        target_id: targetId,
        workspace_id: "default",
        repo_owner: "acme",
        repo_name: "widgets",
      },
    });
  });

  test("overrides each field independently, keeps explicit empty values, and restores with null", async () => {
    const { db, targetId } = seedRulesFixture();
    const workspaceRules = {
      customRules: "Workspace rule",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: ["main"],
      outputLanguage: "zh-CN" as const,
    };
    await setWorkspaceReviewRules(db, "default", workspaceRules, OPTS);

    const first = expectOk(
      await setTargetReviewRules(db, "default", targetId, { customRules: "Repo rule" }, OPTS),
    );
    expect(first.overrides).toEqual({
      customRules: true,
      pathIgnoreGlobs: false,
      targetBranches: false,
      outputLanguage: false,
    });
    expect(first.effective).toEqual({ ...workspaceRules, customRules: "Repo rule" });
    expect(first.target.workspace_id).toBe("default");

    // Omitted fields stay unchanged.
    const second = expectOk(
      await setTargetReviewRules(db, "default", targetId, { targetBranches: ["release/*"] }, OPTS),
    );
    expect(second.overrides).toEqual({
      customRules: true,
      pathIgnoreGlobs: false,
      targetBranches: true,
      outputLanguage: false,
    });
    expect(second.effective).toEqual({
      customRules: "Repo rule",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: ["release/*"],
      outputLanguage: "zh-CN",
    });

    // Explicit "", "[]", and "auto" are overrides, not inherits.
    const explicit = expectOk(
      await setTargetReviewRules(
        db,
        "default",
        targetId,
        {
          customRules: "",
          pathIgnoreGlobs: [],
          targetBranches: ["release/*"],
          outputLanguage: "auto",
        },
        OPTS,
      ),
    );
    expect(explicit.overrides).toEqual({
      customRules: true,
      pathIgnoreGlobs: true,
      targetBranches: true,
      outputLanguage: true,
    });
    expect(explicit.effective).toEqual({
      customRules: "",
      pathIgnoreGlobs: [],
      targetBranches: ["release/*"],
      outputLanguage: "auto",
    });
    expect(explicit.defaults).toEqual(workspaceRules);
    expect(
      db.raw
        .query(
          "SELECT workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language FROM target_review_rules WHERE target_id = ?",
        )
        .get(targetId),
    ).toEqual({
      workspace_id: "default",
      custom_rules: "",
      path_ignore_globs_json: "[]",
      target_branches_json: '["release/*"]',
      output_language: "auto",
    });

    // Restore one field; other overrides stay in place.
    const restoredOne = expectOk(
      await setTargetReviewRules(db, "default", targetId, { customRules: null }, OPTS),
    );
    expect(restoredOne.overrides).toEqual({
      customRules: false,
      pathIgnoreGlobs: true,
      targetBranches: true,
      outputLanguage: true,
    });
    expect(restoredOne.effective).toEqual({
      customRules: "Workspace rule",
      pathIgnoreGlobs: [],
      targetBranches: ["release/*"],
      outputLanguage: "auto",
    });

    // Restore the rest; effective returns to workspace defaults and columns to NULL.
    const restoredAll = expectOk(
      await setTargetReviewRules(
        db,
        "default",
        targetId,
        { pathIgnoreGlobs: null, targetBranches: null, outputLanguage: null },
        OPTS,
      ),
    );
    expect(restoredAll.overrides).toEqual({
      customRules: false,
      pathIgnoreGlobs: false,
      targetBranches: false,
      outputLanguage: false,
    });
    expect(restoredAll.effective).toEqual(workspaceRules);
    expect(
      db.raw
        .query(
          "SELECT custom_rules, path_ignore_globs_json, target_branches_json, output_language FROM target_review_rules WHERE target_id = ?",
        )
        .get(targetId),
    ).toEqual({
      custom_rules: null,
      path_ignore_globs_json: null,
      target_branches_json: null,
      output_language: null,
    });
  });

  test("rejects invalid target patches without writing", async () => {
    const { db, targetId } = seedRulesFixture();
    for (const payload of [
      null,
      { outputLanguage: "klingon" },
      { pathIgnoreGlobs: "dist/**" },
      { customRules: "x".repeat(4001) },
      { unknownField: null },
    ]) {
      const result = await setTargetReviewRules(db, "default", targetId, payload, OPTS);
      expect(result.kind, JSON.stringify(payload)).toBe("invalid");
    }
    expect(
      db.raw.query("SELECT count(*) AS n FROM target_review_rules").get(),
    ).toEqual({ n: 0 });
  });

  test("invalid stored override values fall back to inherit per field", async () => {
    const { db, targetId } = seedRulesFixture();
    await setWorkspaceReviewRules(
      db,
      "default",
      {
        customRules: "ws",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "zh-CN",
      },
      OPTS,
    );
    db.raw
      .prepare(
        `INSERT INTO target_review_rules
           (target_id, workspace_id, custom_rules, path_ignore_globs_json,
            target_branches_json, output_language, updated_by, updated_at)
         VALUES (?, 'default', ?, '{corrupt', '[""]', 'klingon', 'owner', ?)`,
      )
      .run(targetId, "y".repeat(4001), NOW);

    const state = await readTargetReviewRules(db, "default", targetId);
    expect(state?.overrides).toEqual({
      customRules: false,
      pathIgnoreGlobs: false,
      targetBranches: false,
      outputLanguage: false,
    });
    expect(state?.effective).toEqual({
      customRules: "ws",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: ["main"],
      outputLanguage: "zh-CN",
    });

    // A later valid override replaces the corrupt value cleanly.
    const fixed = expectOk(
      await setTargetReviewRules(db, "default", targetId, { outputLanguage: "ja" }, OPTS),
    );
    expect(fixed.overrides.outputLanguage).toBe(true);
    expect(fixed.effective.outputLanguage).toBe("ja");
  });
});

describe("readEffectiveReviewRules", () => {
  test("resolves target overrides and falls back to workspace defaults", async () => {
    const { db, targetId, otherTargetId } = seedRulesFixture();
    await setWorkspaceReviewRules(
      db,
      "default",
      { customRules: "ws", pathIgnoreGlobs: ["dist/**"] },
      OPTS,
    );
    await setTargetReviewRules(db, "default", targetId, { customRules: "repo" }, OPTS);

    expect(await readEffectiveReviewRules(db, "default", targetId)).toEqual({
      customRules: "repo",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: [],
      outputLanguage: "auto",
    });
    expect(await readEffectiveReviewRules(db, "default", "missing")).toEqual({
      customRules: "ws",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: [],
      outputLanguage: "auto",
    });
    // A target in another workspace is not visible from this one.
    expect(await readEffectiveReviewRules(db, "default", otherTargetId)).toEqual({
      customRules: "ws",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: [],
      outputLanguage: "auto",
    });
    expect(await readEffectiveReviewRules(db, "ws-other", otherTargetId)).toEqual(
      DEFAULT_REVIEW_RULES,
    );
  });
});
