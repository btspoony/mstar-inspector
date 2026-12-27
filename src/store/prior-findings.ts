/**
 * Tenant-isolated, prioritized read of this PR's prior findings for prompt
 * injection. Read or parse errors warn and return an empty list so a store
 * fault can never block a review round (fail-open).
 */

import {
  PRIOR_FINDINGS_MAX_ITEMS,
  PRIOR_FINDING_FEEDBACK_SIGNALS,
  PRIOR_FINDING_MERGE_CLASSES,
  PRIOR_FINDING_NOTE_MAX_CHARS,
  PRIOR_FINDING_TITLE_MAX_CHARS,
  type PriorFinding,
  type PriorFindingFeedbackSignal,
  type PriorFindingMergeClass,
} from "../../packages/shared/src/prior-findings-wire";

const READ_FAILED_EVENT = "prior_findings_read_failed";

type PriorFindingsStatement = {
  bind(...values: unknown[]): PriorFindingsStatement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
};

export type PriorFindingsDb = {
  prepare(query: string): PriorFindingsStatement;
};

export type ListPriorFindingsInput = {
  workspaceId: string;
  targetId: string;
  owner: string;
  repo: string;
  prNumber: number;
  limit?: number;
};

type PriorFindingRow = {
  id: string;
  state: string;
  original_json: string;
  feedback_signal: string | null;
  feedback_note: string | null;
};

const NEGATIVE_SIGNALS: ReadonlySet<string> = new Set(PRIOR_FINDING_FEEDBACK_SIGNALS);
const MERGE_CLASSES: ReadonlySet<string> = new Set(PRIOR_FINDING_MERGE_CLASSES);

const PRIOR_FINDINGS_SQL = `SELECT rf.id AS id,
       rf.state AS state,
       rf.original_json AS original_json,
       ff.signal AS feedback_signal,
       ff.note AS feedback_note
  FROM review_findings rf
  JOIN review_targets rt
    ON rt.id = rf.target_id
   AND rt.id = ?
   AND rt.workspace_id = ?
   AND rt.deleted_at IS NULL
  JOIN workspaces w
    ON w.id = rt.workspace_id
   AND w.id = ?
   AND w.deleted_at IS NULL
  LEFT JOIN finding_feedback ff
    ON ff.workspace_id = rt.workspace_id
   AND ff.review_finding_id = rf.id
 WHERE rf.target_id = ?
   AND rf.owner = ? COLLATE NOCASE
   AND rf.repo = ? COLLATE NOCASE
   AND rf.pr_number = ?
   AND (
     rf.state IN ('open', 'dismissed')
     OR ff.signal IN ('false_positive', 'intentional', 'noisy_style')
   )
 ORDER BY
   CASE
     WHEN ff.signal IN ('false_positive', 'intentional', 'noisy_style') THEN 0
     WHEN rf.state = 'dismissed' THEN 1
     ELSE 2
   END,
   rf.updated_ms DESC,
   rf.id ASC
 LIMIT ?`;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return PRIOR_FINDINGS_MAX_ITEMS;
  return Math.min(PRIOR_FINDINGS_MAX_ITEMS, Math.max(1, Math.trunc(limit)));
}

/** Truncate on a code-point boundary without splitting a surrogate pair. */
function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

type ParsedOriginal = {
  title: string;
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  mergeClass?: PriorFindingMergeClass;
  category?: string;
};

/**
 * Parse the stored `OriginalFinding` JSON defensively. A JSON syntax error
 * throws to the fail-open boundary; any other malformed shape yields null so
 * one unusable row is skipped. The raw `body` is never read into the result.
 */
function parseOriginal(raw: string): ParsedOriginal | null {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.title !== "string") return null;
  const title = capText(record.title.trim(), PRIOR_FINDING_TITLE_MAX_CHARS);
  if (title === "") return null;
  const original: ParsedOriginal = { title };
  if (typeof record.filePath === "string" && record.filePath.trim() !== "") {
    original.filePath = record.filePath.trim();
  }
  const lineStart = positiveInt(record.lineStart);
  const lineEnd = positiveInt(record.lineEnd);
  if (lineStart !== null) original.lineStart = lineStart;
  if (lineEnd !== null && (lineStart === null || lineEnd >= lineStart)) {
    original.lineEnd = lineEnd;
  }
  if (typeof record.mergeClass === "string" && MERGE_CLASSES.has(record.mergeClass)) {
    original.mergeClass = record.mergeClass as PriorFindingMergeClass;
  }
  if (typeof record.category === "string" && record.category.trim() !== "") {
    original.category = record.category.trim();
  }
  return original;
}

function mapRow(row: PriorFindingRow): PriorFinding | null {
  const original = parseOriginal(row.original_json);
  if (original === null) return null;
  // Addressed rows only enter via negative feedback; the wire state vocabulary
  // has no `addressed`, so a non-open row is represented as closed/dismissed.
  const finding: PriorFinding = {
    state: row.state === "open" ? "open" : "dismissed",
    ...original,
  };
  if (typeof row.feedback_signal === "string" && NEGATIVE_SIGNALS.has(row.feedback_signal)) {
    finding.feedbackSignal = row.feedback_signal as PriorFindingFeedbackSignal;
    if (typeof row.feedback_note === "string") {
      const note = capText(row.feedback_note.trim(), PRIOR_FINDING_NOTE_MAX_CHARS);
      if (note !== "") finding.feedbackNote = note;
    }
  }
  return finding;
}

/**
 * List prior findings for one `(workspaceId, targetId, owner, repo, prNumber)`
 * scope, ordered negative feedback > dismissed > open, newest first within a
 * tier (`updated_ms DESC`, then `id ASC`). Returns at most
 * `PRIOR_FINDINGS_MAX_ITEMS` entries; never throws.
 */
export async function listPriorFindingsForPrompt(
  db: PriorFindingsDb,
  input: ListPriorFindingsInput,
): Promise<PriorFinding[]> {
  const limit = clampLimit(input.limit);
  try {
    const { results } = await db
      .prepare(PRIOR_FINDINGS_SQL)
      .bind(
        input.targetId,
        input.workspaceId,
        input.workspaceId,
        input.targetId,
        input.owner,
        input.repo,
        input.prNumber,
        limit,
      )
      .all<PriorFindingRow>();
    const findings: PriorFinding[] = [];
    for (const row of results) {
      const finding = mapRow(row);
      if (finding === null) continue;
      findings.push(finding);
      if (findings.length >= limit) break;
    }
    return findings;
  } catch (error) {
    console.warn({
      event: READ_FAILED_EVENT,
      detail: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
