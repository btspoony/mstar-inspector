/**
 * Per-finding feedback and dismissal-to-rule promotion (migration 0184).
 *
 * `recordFindingFeedback` snapshots the original finding fields beside a
 * reviewer signal, upserting by `(workspace_id, review_finding_id)` while
 * preserving the original row identity (`id`, `created_by`, `created_at`).
 * `listFeedbackPromotionCandidates` groups unpromoted negative feedback into
 * deterministic path-ignore and custom-rule candidates, and
 * `promoteFindingFeedbackToRule` persists a rule through the review-rules
 * policy store before stamping the matching feedback rows.
 */

import {
  CUSTOM_RULES_MAX_CHARS,
  PATH_IGNORE_GLOB_MAX_CHARS,
  PATH_IGNORE_GLOBS_MAX,
  normalizeGlobPattern,
  type ReviewRulesPatch,
  type ReviewRulesValues,
} from "../../packages/shared/src/review-rules";
import {
  readTargetReviewRules,
  readWorkspaceReviewRules,
  setTargetReviewRules,
  setWorkspaceReviewRules,
} from "./review-rules-policy";

export const FINDING_FEEDBACK_SIGNALS = ["helpful", "false_positive", "intentional", "noisy_style"] as const;
export const FINDING_FEEDBACK_NOTE_MAX_CHARS = 500;
export const PROMOTION_KINDS = ["custom_rule", "path_ignore"] as const;
export const PROMOTION_SCOPES = ["workspace", "target"] as const;

export type FindingFeedbackSignal = (typeof FINDING_FEEDBACK_SIGNALS)[number];
export type PromotionKind = (typeof PROMOTION_KINDS)[number];
export type PromotionScope = (typeof PROMOTION_SCOPES)[number];

export type FindingFeedbackRow = {
  id: string;
  workspaceId: string;
  targetId: string;
  reviewFindingId: string;
  owner: string;
  repo: string;
  prNumber: number;
  findingId: string;
  signal: FindingFeedbackSignal;
  note: string | null;
  category: string | null;
  filePath: string | null;
  mergeClass: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  promotedAt: string | null;
  promotedKind: PromotionKind | null;
  promotedValue: string | null;
  promotedScope: PromotionScope | null;
};

export type PathIgnoreCandidate = {
  kind: "path_ignore";
  key: string;
  filePath: string;
  count: number;
  feedbackIds: string[];
  signals: FindingFeedbackSignal[];
};

export type CustomRuleCandidate = {
  kind: "custom_rule";
  key: string;
  category: string;
  mergeClass: string | null;
  count: number;
  feedbackIds: string[];
  sampleNotes: string[];
  draftRuleText: string;
};

type FindingFeedbackStatement = {
  bind(...values: unknown[]): FindingFeedbackStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
};

export type FindingFeedbackDb = {
  prepare(query: string): FindingFeedbackStatement;
};

type LiveReviewFindingRow = {
  id: string;
  target_id: string;
  owner: string;
  repo: string;
  pr_number: number;
  finding_id: string;
  original_json: string;
};

type CandidateSourceRow = {
  id: string;
  signal: FindingFeedbackSignal;
  category: string | null;
  file_path: string | null;
  merge_class: string | null;
  note: string | null;
};

const MERGE_CLASSES: Record<string, true> = {
  "must-fix": true,
  "should-fix": true,
  "may-fix": true,
  nit: true,
};
const PROMOTION_STAMP_CHUNK = 90;
const CANDIDATE_LIMIT_DEFAULT = 20;
const CANDIDATE_LIMIT_MAX = 50;

const FEEDBACK_COLUMNS = `id,
       workspace_id AS workspaceId,
       target_id AS targetId,
       review_finding_id AS reviewFindingId,
       owner,
       repo,
       pr_number AS prNumber,
       finding_id AS findingId,
       signal,
       note,
       category,
       file_path AS filePath,
       merge_class AS mergeClass,
       created_by AS createdBy,
       created_at AS createdAt,
       updated_by AS updatedBy,
       updated_at AS updatedAt,
       promoted_at AS promotedAt,
       promoted_kind AS promotedKind,
       promoted_value AS promotedValue,
       promoted_scope AS promotedScope`;

function isFindingFeedbackSignal(value: unknown): value is FindingFeedbackSignal {
  return (
    typeof value === "string" &&
    (FINDING_FEEDBACK_SIGNALS as readonly string[]).includes(value)
  );
}

function isPromotionKind(value: unknown): value is PromotionKind {
  return typeof value === "string" && (PROMOTION_KINDS as readonly string[]).includes(value);
}

function isPromotionScope(value: unknown): value is PromotionScope {
  return typeof value === "string" && (PROMOTION_SCOPES as readonly string[]).includes(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function normalizeNote(
  note: string | null | undefined,
): { ok: true; value: string | null } | { ok: false } {
  if (note === undefined || note === null) return { ok: true, value: null };
  if (typeof note !== "string") return { ok: false };
  const trimmed = note.trim();
  if (trimmed.length > FINDING_FEEDBACK_NOTE_MAX_CHARS) return { ok: false };
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}

function snapshotOriginalFinding(raw: string): {
  category: string | null;
  filePath: string | null;
  mergeClass: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const record =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const rawCategory = record.category;
  const category =
    typeof rawCategory === "string" && rawCategory.trim().length > 0
      ? rawCategory.trim().toLowerCase()
      : null;
  const rawFilePath = record.filePath;
  const filePath =
    typeof rawFilePath === "string" && rawFilePath.trim().length > 0
      ? rawFilePath.trim()
      : null;
  const rawMergeClass = record.mergeClass;
  const mergeClass =
    typeof rawMergeClass === "string" && MERGE_CLASSES[rawMergeClass] === true
      ? rawMergeClass
      : null;
  return { category, filePath, mergeClass };
}

function clampCandidateLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return CANDIDATE_LIMIT_DEFAULT;
  return Math.min(CANDIDATE_LIMIT_MAX, Math.max(1, Math.trunc(limit)));
}

function compareCandidates(
  a: { count: number; key: string },
  b: { count: number; key: string },
): number {
  if (a.count !== b.count) return b.count - a.count;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type RecordFindingFeedbackInput = {
  id: string;
  workspaceId: string;
  reviewFindingId: string;
  signal: string;
  note?: string | null;
  actor: string;
  now: string;
};

export type RecordFindingFeedbackResult =
  | { kind: "ok"; feedback: FindingFeedbackRow }
  | { kind: "invalid"; error: string }
  | { kind: "not_found" };

export async function recordFindingFeedback(
  db: FindingFeedbackDb,
  input: RecordFindingFeedbackInput,
): Promise<RecordFindingFeedbackResult> {
  if (!isFindingFeedbackSignal(input.signal)) {
    return {
      kind: "invalid",
      error: `signal must be one of: ${FINDING_FEEDBACK_SIGNALS.join(", ")}`,
    };
  }
  const note = normalizeNote(input.note);
  if (!note.ok) {
    return {
      kind: "invalid",
      error: `note must be at most ${FINDING_FEEDBACK_NOTE_MAX_CHARS} characters`,
    };
  }
  const finding = await db
    .prepare(
      `SELECT rf.id, rf.target_id, rf.owner, rf.repo, rf.pr_number, rf.finding_id, rf.original_json
         FROM review_findings rf
         JOIN review_targets t ON t.id = rf.target_id
         JOIN workspaces w ON w.id = t.workspace_id
        WHERE rf.id = ? AND t.workspace_id = ? AND t.deleted_at IS NULL AND w.deleted_at IS NULL`,
    )
    .bind(input.reviewFindingId, input.workspaceId)
    .first<LiveReviewFindingRow>();
  if (finding === null) return { kind: "not_found" };

  const snapshot = snapshotOriginalFinding(finding.original_json);
  await db
    .prepare(
      `INSERT INTO finding_feedback
         (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
          signal, note, category, file_path, merge_class,
          created_by, created_at, updated_by, updated_at,
          promoted_at, promoted_kind, promoted_value, promoted_scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
       ON CONFLICT(workspace_id, review_finding_id) DO UPDATE SET
         signal = excluded.signal,
         note = excluded.note,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(
      input.id,
      input.workspaceId,
      finding.target_id,
      finding.id,
      finding.owner,
      finding.repo,
      finding.pr_number,
      finding.finding_id,
      input.signal,
      note.value,
      snapshot.category,
      snapshot.filePath,
      snapshot.mergeClass,
      input.actor,
      input.now,
      input.actor,
      input.now,
    )
    .run();

  const feedback = await db
    .prepare(
      `SELECT ${FEEDBACK_COLUMNS}
         FROM finding_feedback
        WHERE workspace_id = ? AND review_finding_id = ?`,
    )
    .bind(input.workspaceId, input.reviewFindingId)
    .first<FindingFeedbackRow>();
  if (feedback === null) {
    throw new Error("finding feedback row missing after upsert");
  }
  return { kind: "ok", feedback };
}

export async function deleteFindingFeedback(
  db: FindingFeedbackDb,
  input: { workspaceId: string; reviewFindingId: string },
): Promise<{ deleted: boolean }> {
  const result = await db
    .prepare("DELETE FROM finding_feedback WHERE workspace_id = ? AND review_finding_id = ?")
    .bind(input.workspaceId, input.reviewFindingId)
    .run();
  return { deleted: result.meta.changes > 0 };
}

export async function listPullRequestFindingFeedback(
  db: FindingFeedbackDb,
  input: {
    workspaceId: string;
    targetId?: string;
    owner: string;
    repo: string;
    prNumber: number;
  },
): Promise<FindingFeedbackRow[]> {
  const binds: unknown[] = [input.workspaceId, input.owner, input.repo, input.prNumber];
  let targetClause = "";
  if (input.targetId !== undefined) {
    targetClause = " AND target_id = ?";
    binds.push(input.targetId);
  }
  const { results } = await db
    .prepare(
      `SELECT ${FEEDBACK_COLUMNS}
         FROM finding_feedback
        WHERE workspace_id = ? AND owner = ? AND repo = ? AND pr_number = ?${targetClause}
        ORDER BY created_at ASC, id ASC`,
    )
    .bind(...binds)
    .all<FindingFeedbackRow>();
  return results;
}

export async function listFeedbackPromotionCandidates(
  db: FindingFeedbackDb,
  input: { workspaceId: string; targetId?: string; limit?: number },
): Promise<{ pathIgnore: PathIgnoreCandidate[]; customRule: CustomRuleCandidate[] }> {
  const limit = clampCandidateLimit(input.limit);
  const binds: unknown[] = [input.workspaceId];
  let targetClause = "";
  if (input.targetId !== undefined) {
    targetClause = " AND target_id = ?";
    binds.push(input.targetId);
  }
  const { results } = await db
    .prepare(
      `SELECT id, signal, category, file_path, merge_class, note
         FROM finding_feedback
        WHERE workspace_id = ?
          AND promoted_at IS NULL
          AND signal IN ('false_positive','noisy_style','intentional')${targetClause}
        ORDER BY id ASC`,
    )
    .bind(...binds)
    .all<CandidateSourceRow>();

  const pathGroups = new Map<
    string,
    { filePath: string; ids: string[]; signals: Set<FindingFeedbackSignal> }
  >();
  const ruleGroups = new Map<
    string,
    {
      category: string;
      mergeClass: string | null;
      ids: string[];
      notes: Set<string>;
    }
  >();

  for (const row of results) {
    const filePath = row.file_path?.trim() ?? "";
    if (filePath.length > 0) {
      let group = pathGroups.get(filePath);
      if (group === undefined) {
        group = { filePath, ids: [], signals: new Set() };
        pathGroups.set(filePath, group);
      }
      group.ids.push(row.id);
      group.signals.add(row.signal);
    }
    const category = row.category?.trim().toLowerCase() ?? "";
    if (category.length > 0) {
      const mergeClass = row.merge_class?.trim() || null;
      const key = `${category}|${mergeClass ?? "any"}`;
      let group = ruleGroups.get(key);
      if (group === undefined) {
        group = { category, mergeClass, ids: [], notes: new Set() };
        ruleGroups.set(key, group);
      }
      group.ids.push(row.id);
      const note = row.note?.trim() ?? "";
      if (note.length > 0) group.notes.add(note);
    }
  }

  const pathIgnore: PathIgnoreCandidate[] = [...pathGroups.values()]
    .map((group) => ({
      kind: "path_ignore" as const,
      key: group.filePath,
      filePath: group.filePath,
      count: group.ids.length,
      feedbackIds: [...group.ids].sort(compareStrings),
      signals: [...group.signals].sort(compareStrings),
    }))
    .sort(compareCandidates)
    .slice(0, limit);

  const customRule: CustomRuleCandidate[] = [...ruleGroups.values()]
    .map((group) => ({
      kind: "custom_rule" as const,
      key: `${group.category}|${group.mergeClass ?? "any"}`,
      category: group.category,
      mergeClass: group.mergeClass,
      count: group.ids.length,
      feedbackIds: [...group.ids].sort(compareStrings),
      sampleNotes: [...group.notes].sort(compareStrings).slice(0, 3),
      draftRuleText: `Stop flagging "${group.category}" findings${
        group.mergeClass ? ` of merge class ${group.mergeClass}` : ""
      } unless they introduce a concrete defect.`,
    }))
    .sort(compareCandidates)
    .slice(0, limit);

  return { pathIgnore, customRule };
}

export type PromoteFindingFeedbackResult =
  | { kind: "ok"; value: string; feedbackUpdated: number; rules: ReviewRulesValues }
  | { kind: "invalid"; error: string }
  | { kind: "not_found" };

export async function promoteFindingFeedbackToRule(
  db: FindingFeedbackDb,
  input: {
    workspaceId: string;
    targetId?: string;
    scope: string;
    kind: string;
    value: string;
    feedbackIds: string[];
    updatedBy: string;
    now: string;
  },
): Promise<PromoteFindingFeedbackResult> {
  if (!isPromotionScope(input.scope)) {
    return {
      kind: "invalid",
      error: `scope must be one of: ${PROMOTION_SCOPES.join(", ")}`,
    };
  }
  if (!isPromotionKind(input.kind)) {
    return {
      kind: "invalid",
      error: `kind must be one of: ${PROMOTION_KINDS.join(", ")}`,
    };
  }
  if (!isStringArray(input.feedbackIds)) {
    return { kind: "invalid", error: "feedbackIds must be an array of strings" };
  }
  const scope = input.scope;
  const kind = input.kind;

  const workspace = await db
    .prepare("SELECT id FROM workspaces WHERE id = ? AND deleted_at IS NULL")
    .bind(input.workspaceId)
    .first<{ id: string }>();
  if (workspace === null) return { kind: "not_found" };

  let targetId: string | null = null;
  if (scope === "target") {
    if (typeof input.targetId !== "string" || input.targetId.length === 0) {
      return { kind: "not_found" };
    }
    const target = await db
      .prepare(
        "SELECT id FROM review_targets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL",
      )
      .bind(input.targetId, input.workspaceId)
      .first<{ id: string }>();
    if (target === null) return { kind: "not_found" };
    targetId = input.targetId;
  }

  let currentRules: ReviewRulesValues;
  if (scope === "workspace") {
    currentRules = await readWorkspaceReviewRules(db, input.workspaceId);
  } else {
    const targetRules = await readTargetReviewRules(db, input.workspaceId, targetId!);
    if (targetRules === null) return { kind: "not_found" };
    currentRules = targetRules.effective;
  }

  let promotedValue: string;
  let patch: ReviewRulesPatch;
  if (kind === "custom_rule") {
    const trimmed = input.value.trim();
    if (trimmed.length === 0) {
      return { kind: "invalid", error: "value must be a non-empty custom rule" };
    }
    const lines = currentRules.customRules
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const lower = trimmed.toLowerCase();
    const duplicate = lines.some((line) => line.toLowerCase() === lower);
    const existing = currentRules.customRules;
    const next = duplicate ? existing : existing.length > 0 ? `${existing}\n${trimmed}` : trimmed;
    if (next.length > CUSTOM_RULES_MAX_CHARS) {
      return {
        kind: "invalid",
        error: `customRules must be at most ${CUSTOM_RULES_MAX_CHARS} characters`,
      };
    }
    promotedValue = trimmed;
    patch = { customRules: next };
  } else {
    const normalized = normalizeGlobPattern(input.value);
    if (normalized.length === 0 || normalized.length > PATH_IGNORE_GLOB_MAX_CHARS) {
      return {
        kind: "invalid",
        error: `path ignore glob must be 1-${PATH_IGNORE_GLOB_MAX_CHARS} characters`,
      };
    }
    const globs = currentRules.pathIgnoreGlobs;
    const next = globs.includes(normalized) ? [...globs] : [...globs, normalized];
    if (next.length > PATH_IGNORE_GLOBS_MAX) {
      return {
        kind: "invalid",
        error: `pathIgnoreGlobs must contain at most ${PATH_IGNORE_GLOBS_MAX} entries`,
      };
    }
    promotedValue = normalized;
    patch = { pathIgnoreGlobs: next };
  }

  let nextRules: ReviewRulesValues;
  const options = { updatedBy: input.updatedBy, now: input.now };
  if (scope === "workspace") {
    const saved = await setWorkspaceReviewRules(db, input.workspaceId, patch, options);
    if (saved.kind === "invalid") return { kind: "invalid", error: saved.error };
    if (saved.kind === "not_found") return { kind: "not_found" };
    nextRules = saved.rules;
  } else {
    const saved = await setTargetReviewRules(db, input.workspaceId, targetId!, patch, options);
    if (saved.kind === "invalid") return { kind: "invalid", error: saved.error };
    if (saved.kind === "not_found") return { kind: "not_found" };
    nextRules = saved.state.effective;
  }

  let feedbackUpdated = 0;
  for (let offset = 0; offset < input.feedbackIds.length; offset += PROMOTION_STAMP_CHUNK) {
    const chunk = input.feedbackIds.slice(offset, offset + PROMOTION_STAMP_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const targetClause = scope === "target" ? " AND target_id = ?" : "";
    const binds: unknown[] = [
      input.now,
      kind,
      promotedValue,
      scope,
      input.updatedBy,
      input.now,
      input.workspaceId,
      ...chunk,
    ];
    if (scope === "target") binds.push(targetId);
    const result = await db
      .prepare(
        `UPDATE finding_feedback
            SET promoted_at = ?, promoted_kind = ?, promoted_value = ?, promoted_scope = ?,
                updated_by = ?, updated_at = ?
          WHERE workspace_id = ? AND id IN (${placeholders})${targetClause}`,
      )
      .bind(...binds)
      .run();
    feedbackUpdated += result.meta.changes;
  }

  return { kind: "ok", value: promotedValue, feedbackUpdated, rules: nextRules };
}
