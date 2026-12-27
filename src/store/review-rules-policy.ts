/**
 * Workspace default review rules and per-target overrides (migration 0182).
 *
 * Workspace rows always hold concrete values (empty/`auto` defaults when
 * absent or unreadable). Target rows use `NULL = inherit`: a non-NULL column
 * overrides the workspace value, and explicit `""`, `"[]"`, or `"auto"` are
 * real overrides. Reads verify live workspace/target rows (`deleted_at IS
 * NULL`) and fall back safely on invalid stored values.
 */

import {
  CUSTOM_RULES_MAX_CHARS,
  PATH_IGNORE_GLOB_MAX_CHARS,
  PATH_IGNORE_GLOBS_MAX,
  TARGET_BRANCH_MAX_CHARS,
  TARGET_BRANCHES_MAX,
  isReviewOutputLanguage,
  normalizeGlobPattern,
  parseReviewRulesPatch,
  type ReviewOutputLanguage,
  type ReviewRulesPatch,
  type ReviewRulesValues,
} from "../../packages/shared/src/review-rules";

export type { ReviewRulesPatch };

export type ReviewRulesOverrides = {
  customRules: boolean;
  pathIgnoreGlobs: boolean;
  targetBranches: boolean;
  outputLanguage: boolean;
};

export type TargetReviewRules = {
  effective: ReviewRulesValues;
  defaults: ReviewRulesValues;
  overrides: ReviewRulesOverrides;
  target: {
    target_id: string;
    workspace_id: string;
    repo_owner: string | null;
    repo_name: string | null;
  };
};

type ReviewRulesStatement = {
  bind(...values: unknown[]): ReviewRulesStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
};

export type ReviewRulesDb = {
  prepare(query: string): ReviewRulesStatement;
};

type StoredReviewRulesRow = {
  custom_rules: string | null;
  path_ignore_globs_json: string | null;
  target_branches_json: string | null;
  output_language: string | null;
};

type StoredTargetReviewRulesRow = StoredReviewRulesRow & {
  workspace_id: string;
};

type LiveTargetRow = {
  id: string;
  workspace_id: string;
  repo_owner: string | null;
  repo_name: string | null;
};

function freshDefaultRules(): ReviewRulesValues {
  return { customRules: "", pathIgnoreGlobs: [], targetBranches: [], outputLanguage: "auto" };
}

function parseStoredCustomRules(raw: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length > CUSTOM_RULES_MAX_CHARS) return null;
  return trimmed;
}

function parseStoredGlobs(raw: string | null): string[] | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > PATH_IGNORE_GLOBS_MAX) return null;
  const globs: string[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== "string") return null;
    const normalized = normalizeGlobPattern(entry);
    if (normalized.length === 0 || normalized.length > PATH_IGNORE_GLOB_MAX_CHARS) {
      return null;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      globs.push(normalized);
    }
  }
  return globs;
}

function parseStoredBranches(raw: string | null): string[] | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > TARGET_BRANCHES_MAX) return null;
  const branches: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || trimmed.length > TARGET_BRANCH_MAX_CHARS) return null;
    branches.push(trimmed);
  }
  return branches;
}

function parseStoredLanguage(raw: string | null): ReviewOutputLanguage | null {
  if (typeof raw !== "string") return null;
  return isReviewOutputLanguage(raw) ? raw : null;
}

function parseStoredWorkspaceRow(row: StoredReviewRulesRow | null): ReviewRulesValues {
  if (row === null) return freshDefaultRules();
  return {
    customRules: parseStoredCustomRules(row.custom_rules) ?? "",
    pathIgnoreGlobs: parseStoredGlobs(row.path_ignore_globs_json) ?? [],
    targetBranches: parseStoredBranches(row.target_branches_json) ?? [],
    outputLanguage: parseStoredLanguage(row.output_language) ?? "auto",
  };
}

function applyWorkspacePatch(
  current: ReviewRulesValues,
  patch: ReviewRulesPatch,
): ReviewRulesValues {
  return {
    customRules: typeof patch.customRules === "string" ? patch.customRules : current.customRules,
    pathIgnoreGlobs: Array.isArray(patch.pathIgnoreGlobs)
      ? patch.pathIgnoreGlobs
      : current.pathIgnoreGlobs,
    targetBranches: Array.isArray(patch.targetBranches)
      ? patch.targetBranches
      : current.targetBranches,
    outputLanguage:
      typeof patch.outputLanguage === "string" ? patch.outputLanguage : current.outputLanguage,
  };
}

/** Read a live workspace's default review rules; absent/invalid values fall back per field. */
export async function readWorkspaceReviewRules(
  db: ReviewRulesDb,
  workspaceId: string,
): Promise<ReviewRulesValues> {
  const row = await db
    .prepare(
      `SELECT r.custom_rules,
              r.path_ignore_globs_json,
              r.target_branches_json,
              r.output_language
         FROM workspace_review_rules r
         JOIN workspaces w ON w.id = r.workspace_id AND w.deleted_at IS NULL
        WHERE r.workspace_id = ?`,
    )
    .bind(workspaceId)
    .first<StoredReviewRulesRow>();
  return parseStoredWorkspaceRow(row);
}

export type SetWorkspaceReviewRulesOptions = { updatedBy: string; now: string };

export type SetWorkspaceReviewRulesResult =
  | { kind: "ok"; rules: ReviewRulesValues }
  | { kind: "invalid"; error: string }
  | { kind: "not_found" };

/** Validate, merge with existing defaults, and upsert a live workspace's review rules. */
export async function setWorkspaceReviewRules(
  db: ReviewRulesDb,
  workspaceId: string,
  patch: unknown,
  options: SetWorkspaceReviewRulesOptions,
): Promise<SetWorkspaceReviewRulesResult> {
  const parsed = parseReviewRulesPatch(patch, { allowNull: false });
  if (!parsed.ok) return { kind: "invalid", error: parsed.error };
  const live = await db
    .prepare("SELECT id FROM workspaces WHERE id = ? AND deleted_at IS NULL")
    .bind(workspaceId)
    .first<{ id: string }>();
  if (live === null) return { kind: "not_found" };
  const current = await readWorkspaceReviewRules(db, workspaceId);
  const next = applyWorkspacePatch(current, parsed.patch);
  await db
    .prepare(
      `INSERT INTO workspace_review_rules
         (workspace_id, custom_rules, path_ignore_globs_json, target_branches_json,
          output_language, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         custom_rules = excluded.custom_rules,
         path_ignore_globs_json = excluded.path_ignore_globs_json,
         target_branches_json = excluded.target_branches_json,
         output_language = excluded.output_language,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(
      workspaceId,
      next.customRules,
      JSON.stringify(next.pathIgnoreGlobs),
      JSON.stringify(next.targetBranches),
      next.outputLanguage,
      options.updatedBy,
      options.now,
    )
    .run();
  return { kind: "ok", rules: next };
}

/**
 * Read a live target's review rules in its live workspace, or `null` when the
 * target is absent, deleted, or belongs to another workspace. Target columns
 * that are NULL or hold invalid stored values inherit the workspace default.
 */
export async function readTargetReviewRules(
  db: ReviewRulesDb,
  workspaceId: string,
  targetId: string,
): Promise<TargetReviewRules | null> {
  const target = await db
    .prepare(
      `SELECT t.id, t.workspace_id, t.repo_owner, t.repo_name
         FROM review_targets t
         JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
        WHERE t.id = ? AND t.workspace_id = ? AND t.deleted_at IS NULL`,
    )
    .bind(targetId, workspaceId)
    .first<LiveTargetRow>();
  if (target === null) return null;
  const defaults = await readWorkspaceReviewRules(db, workspaceId);
  const row = await db
    .prepare(
      `SELECT workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language
         FROM target_review_rules
        WHERE target_id = ? AND workspace_id = ?`,
    )
    .bind(targetId, workspaceId)
    .first<StoredTargetReviewRulesRow>();
  const overrides: ReviewRulesOverrides = {
    customRules: false,
    pathIgnoreGlobs: false,
    targetBranches: false,
    outputLanguage: false,
  };
  const effective: ReviewRulesValues = {
    customRules: defaults.customRules,
    pathIgnoreGlobs: [...defaults.pathIgnoreGlobs],
    targetBranches: [...defaults.targetBranches],
    outputLanguage: defaults.outputLanguage,
  };
  if (row !== null) {
    const customRules = parseStoredCustomRules(row.custom_rules);
    if (customRules !== null) {
      overrides.customRules = true;
      effective.customRules = customRules;
    }
    const globs = parseStoredGlobs(row.path_ignore_globs_json);
    if (globs !== null) {
      overrides.pathIgnoreGlobs = true;
      effective.pathIgnoreGlobs = globs;
    }
    const branches = parseStoredBranches(row.target_branches_json);
    if (branches !== null) {
      overrides.targetBranches = true;
      effective.targetBranches = branches;
    }
    const language = parseStoredLanguage(row.output_language);
    if (language !== null) {
      overrides.outputLanguage = true;
      effective.outputLanguage = language;
    }
  }
  return {
    effective,
    defaults,
    overrides,
    target: {
      target_id: target.id,
      workspace_id: target.workspace_id,
      repo_owner: target.repo_owner,
      repo_name: target.repo_name,
    },
  };
}

export type SetTargetReviewRulesOptions = { updatedBy: string; now: string };

export type SetTargetReviewRulesResult =
  | { kind: "ok"; state: TargetReviewRules }
  | { kind: "invalid"; error: string }
  | { kind: "not_found" };

/**
 * Validate and upsert a live target's overrides in its workspace. `null`
 * restores inheritance for a field, omitted fields stay unchanged, and the
 * returned state re-reads the effective values.
 */
export async function setTargetReviewRules(
  db: ReviewRulesDb,
  workspaceId: string,
  targetId: string,
  patch: unknown,
  options: SetTargetReviewRulesOptions,
): Promise<SetTargetReviewRulesResult> {
  const parsed = parseReviewRulesPatch(patch, { allowNull: true });
  if (!parsed.ok) return { kind: "invalid", error: parsed.error };
  const live = await db
    .prepare(
      `SELECT t.id
         FROM review_targets t
         JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
        WHERE t.id = ? AND t.workspace_id = ? AND t.deleted_at IS NULL`,
    )
    .bind(targetId, workspaceId)
    .first<{ id: string }>();
  if (live === null) return { kind: "not_found" };
  const existing = await db
    .prepare(
      `SELECT workspace_id, custom_rules, path_ignore_globs_json, target_branches_json, output_language
         FROM target_review_rules
        WHERE target_id = ? AND workspace_id = ?`,
    )
    .bind(targetId, workspaceId)
    .first<StoredTargetReviewRulesRow>();
  let customRules = existing?.custom_rules ?? null;
  let globsJson = existing?.path_ignore_globs_json ?? null;
  let branchesJson = existing?.target_branches_json ?? null;
  let outputLanguage = existing?.output_language ?? null;
  if (Object.prototype.hasOwnProperty.call(parsed.patch, "customRules")) {
    customRules = parsed.patch.customRules ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(parsed.patch, "pathIgnoreGlobs")) {
    const value = parsed.patch.pathIgnoreGlobs;
    globsJson = value === null || value === undefined ? null : JSON.stringify(value);
  }
  if (Object.prototype.hasOwnProperty.call(parsed.patch, "targetBranches")) {
    const value = parsed.patch.targetBranches;
    branchesJson = value === null || value === undefined ? null : JSON.stringify(value);
  }
  if (Object.prototype.hasOwnProperty.call(parsed.patch, "outputLanguage")) {
    outputLanguage = parsed.patch.outputLanguage ?? null;
  }
  await db
    .prepare(
      `INSERT INTO target_review_rules
         (target_id, workspace_id, custom_rules, path_ignore_globs_json,
          target_branches_json, output_language, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_id) DO UPDATE SET
         workspace_id = excluded.workspace_id,
         custom_rules = excluded.custom_rules,
         path_ignore_globs_json = excluded.path_ignore_globs_json,
         target_branches_json = excluded.target_branches_json,
         output_language = excluded.output_language,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(
      targetId,
      workspaceId,
      customRules,
      globsJson,
      branchesJson,
      outputLanguage,
      options.updatedBy,
      options.now,
    )
    .run();
  const state = await readTargetReviewRules(db, workspaceId, targetId);
  if (state === null) return { kind: "not_found" };
  return { kind: "ok", state };
}

/** Effective rules for a live target, or the workspace defaults otherwise. */
export async function readEffectiveReviewRules(
  db: ReviewRulesDb,
  workspaceId: string,
  targetId: string,
): Promise<ReviewRulesValues> {
  const target = await readTargetReviewRules(db, workspaceId, targetId);
  return target === null ? readWorkspaceReviewRules(db, workspaceId) : target.effective;
}
