/**
 * Review envelope schema — the inspector-side zod mirror of
 * the harness `mstar.review/v1` envelope. SSOT for the vocabulary is the
 * pinned engine (`@mstar-harness/engine` `validateMstarReviewV1` /
 * `synthesizeReview`); the publishing contract is
 * `docs/specs/architecture/github-review-comment-mapping.md`. The M1
 * review-output contract is write-retired — it survives only as
 * `.agents/adr/archived/architecture/2026-08-25-m1-review-output-contract.md`
 * and is never the write authority again.
 *
 * Vocab is imported from the engine — never re-declared:
 *   - verdict:              PR_VERDICTS   = "ship it" | "needs fixes" | "blocked" | "incomplete"
 *   - incomplete fact:      reason + unscanned (single-line, non-blank; an empty
 *     unscanned list is legal) — required exactly by the `incomplete` verdict,
 *     rejected for every other verdict, and echoed by a provided tally
 *   - findings[].mergeClass: MERGE_CLASSES = "must-fix" | "should-fix" | "may-fix" | "nit"
 * The M1 inspector vocab (verdict comment|request_changes|approve, severity
 * critical|warning|suggestion|info) is rejected on the write path: an M1
 * document fails the required `schema: "mstar.review/v1"` literal and the
 * verdict/mergeClass enums. A stray M1 `severity` KEY is REJECTED (never
 * silently stripped) before zod. The two inspector checks straddle the engine
 * gate: the top-level `severity` ban runs BEFORE `validateMstarReviewV1`, so
 * it keeps `review.inspector-vocab` instead of the engine's generic
 * unknown-key report; the engine gate itself fails findings[].severity with
 * `review.inspector-vocab`; and the unknown finding-key check
 * (`findUnknownFindingKey`) runs AFTER the gate, so it cannot mask that code
 * (mapping spec §4.2: parse/validate failure → no post, no insert).
 *
 * The engine envelope is CLOSED: `validateMstarReviewV1` refuses every
 * top-level key outside `ENVELOPE_KEYS` and every finding key outside
 * `ENVELOPE_FINDING_KEYS` (all 11 keys, including Scoring V2 `confidence` and
 * `evidence_tier`) with `review.unknown-key`. `findUnknownFindingKey` stays as
 * the Inspector-side mirror derived from `findingSchema.shape`, so a finding
 * key the zod shape does not know is never stripped silently. Scoring V2
 * tally fields (`band`, `confidence`, `dimensions`, `calibration_status`,
 * `score_version`, `caps`) are optional and preserved verbatim; legacy V1
 * envelopes without them remain valid. Required keys stay required, and
 * file_path / line_start / line_end are OPTIONAL and nullable (envelope
 * contract: a finding's location is optional). title and body are required
 * non-empty strings.
 */

import {
  CALIBRATION_STATUSES,
  DELIVERY_FACTOR_CODES,
  FINDING_CONFIDENCES,
  FINDING_EVIDENCE_TIERS,
  MERGE_CLASSES,
  PR_REVIEW_CATEGORIES,
  PR_SCORE_BANDS,
  PR_VERDICTS,
  REVIEW_CONFIDENCE_TIERS,
  SCORING_V2_CAP_CODES,
  SCORING_V2_CAPS_MAX_ITEMS,
  validateMstarReviewV1,
  type DeliveryDimensionsBreakdown,
  type MergeClass,
  type MstarReviewFinding,
  type MstarReviewV1,
  type PrIncomplete,
} from "@mstar-harness/engine/review-qc";
import { isReviewBudgetExhaustedSignal, type ReviewBudgetExhaustedSignal } from "../../packages/shared/src/budget-exhausted-wire";
import { isReviewCoverage, type ReviewCoverage } from "../../packages/shared/src/coverage-wire";
import { REDACTED } from "../../packages/shared/src/secret-shapes";
import { z } from "zod";

// The budget-exhausted outcome vocabulary lives in the shared wire module
// (packages/shared/src/budget-exhausted-wire.ts) — re-exported here so the
// Worker's publication surfaces import the vocabulary from the same file as
// the envelope schema it sits outside of.
export type {
  BudgetExhaustedOutcome,
  ReviewBudgetExhaustedSignal,
} from "../../packages/shared/src/budget-exhausted-wire";

export type ReviewFinding = MstarReviewFinding;
export type ReviewOutput = MstarReviewV1;

const verdictSchema = z.enum(PR_VERDICTS);

const isSingleLineFact = (value: string): boolean => value.trim() !== "" && !/[\r\n]/.test(value);

const incompleteSchema: z.ZodType<PrIncomplete> = z.object({
  reason: z.string().refine(isSingleLineFact, "reason must be a single-line non-blank string"),
  unscanned: z.array(
    z.string().refine(isSingleLineFact, "each unscanned entry must be a single-line non-blank string"),
  ),
});

const findingSchema = z.object({
  mergeClass: z.enum(MERGE_CLASSES),
  category: z.enum(PR_REVIEW_CATEGORIES).optional(),
  file_path: z.string().nullable().optional(),
  line_start: z.number().int().nullable().optional(),
  line_end: z.number().int().nullable().optional(),
  title: z.string().refine((title) => title.trim() !== "", "title must be a non-empty string"),
  body: z.string().refine((body) => body.trim() !== "", "body must be a non-empty string"),
  fix: z.string().optional(),
  fingerprint_hint: z.string().optional(),
  confidence: z.enum(FINDING_CONFIDENCES).optional(),
  evidence_tier: z.enum(FINDING_EVIDENCE_TIERS).optional(),
});

const FINDING_KEYS = new Set(Object.keys(findingSchema.shape));

function findUnknownFindingKey(doc: unknown): string | null {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const findings = (doc as Record<string, unknown>).findings;
  if (!Array.isArray(findings)) return null;
  for (const [index, finding] of findings.entries()) {
    if (typeof finding !== "object" || finding === null || Array.isArray(finding)) continue;
    const key = Object.keys(finding).find((candidate) => !FINDING_KEYS.has(candidate));
    if (key !== undefined) return `findings[${index}].${key}`;
  }
  return null;
}

const deliveryDimensionDetailSchema = z.object({
  applicable: z.boolean(),
  weight: z.number().int().min(1).max(100),
  score: z.number().int().min(0).max(100).nullable(),
  factors: z.array(z.enum(DELIVERY_FACTOR_CODES)).max(DELIVERY_FACTOR_CODES.length),
});

const deliveryDimensionsSchema: z.ZodType<DeliveryDimensionsBreakdown> = z.object({
  correctness: deliveryDimensionDetailSchema,
  security_contracts: deliveryDimensionDetailSchema,
  spec_alignment: deliveryDimensionDetailSchema,
  verification_hygiene: deliveryDimensionDetailSchema,
});

const tallySchema = z.object({
  verdict: verdictSchema,
  scorePct: z.number().int().min(0).max(100),
  tally: z.object({
    mustFix: z.number().int().min(0),
    shouldFix: z.number().int().min(0),
    mayFix: z.number().int().min(0).optional(),
    nit: z.number().int().min(0),
  }),
  chatHeader: z.string(),
  band: z.enum(PR_SCORE_BANDS).optional(),
  incomplete: incompleteSchema.optional(),
  confidence: z
    .object({
      pct: z.number().int().min(0).max(100),
      tier: z.enum(REVIEW_CONFIDENCE_TIERS),
    })
    .optional(),
  dimensions: deliveryDimensionsSchema.optional(),
  calibration_status: z.enum(CALIBRATION_STATUSES).optional(),
  score_version: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,31}$/)
    .optional(),
  caps: z.array(z.enum(SCORING_V2_CAP_CODES)).max(SCORING_V2_CAPS_MAX_ITEMS).optional(),
});

const targetSchema = z.object({
  owner: z.string().optional(),
  repo: z.string().optional(),
  pr: z.number().optional(),
  head_sha: z.string().optional(),
});

const outputSchema: z.ZodType<ReviewOutput> = z
  .object({
    schema: z.literal("mstar.review/v1"),
    verdict: verdictSchema,
    summary_md: z.string().refine((s) => s.trim() !== "", "summary_md must be a non-empty string").optional(),
    tally: tallySchema.optional(),
    findings: z.array(findingSchema),
    target: targetSchema.optional(),
    coverage_notes: z
      .array(z.string().refine((note) => note.trim() !== "", "each coverage_notes entry must be non-empty"))
      .optional(),
    truncated_scopes: z
      .array(z.string().refine(isSingleLineFact, "each truncated_scopes entry must be a single-line non-blank string"))
      .optional(),
    incomplete: incompleteSchema.optional(),
  })
  .superRefine((output, ctx) => {
    if (output.tally !== undefined && output.tally.verdict !== output.verdict) {
      ctx.addIssue({ code: "custom", message: "tally.verdict must equal the top-level verdict" });
    }
    const top = output.incomplete;
    const echo = output.tally?.incomplete;
    if (output.tally !== undefined) {
      if (output.tally.verdict === "incomplete") {
        if (echo === undefined) {
          ctx.addIssue({
            code: "custom",
            message: 'tally.verdict "incomplete" requires the matching tally.incomplete fact (reason + unscanned)',
          });
        }
      } else if (echo !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `tally.incomplete is carried only by the "incomplete" tally verdict - tally.verdict is "${output.tally.verdict}"`,
        });
      }
    }
    if (output.verdict === "incomplete") {
      if (top === undefined) {
        ctx.addIssue({
          code: "custom",
          message: 'verdict "incomplete" requires an incomplete fact (reason + unscanned)',
        });
      }
    } else if (top !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `incomplete is carried only by the "incomplete" verdict - verdict is "${output.verdict}"`,
      });
    }
    if (
      top !== undefined &&
      echo !== undefined &&
      (top.reason !== echo.reason ||
        top.unscanned.length !== echo.unscanned.length ||
        top.unscanned.some((entry, index) => entry !== echo.unscanned[index]))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "tally.incomplete must match the top-level incomplete fact",
      });
    }
  });

/**
 * Cap on findings per review (Phase 5 B4): 50. The GitHub review body and
 * the D1 findings write both have practical limits; beyond that the
 * highest-priority findings are kept and the rest are omitted (body footer
 * notes the count). Priority: must-fix > should-fix > may-fix > nit; ties keep
 * their original order (stable sort).
 */
export const FINDINGS_MAX = 50;

const MERGE_CLASS_RANK: Record<MergeClass, number> = {
  "must-fix": 0,
  "should-fix": 1,
  "may-fix": 2,
  nit: 3,
};

/**
 * Merge-class-priority cap on a ReviewOutput's findings (stable within a
 * class). Returns the capped output plus the number of omitted findings; a
 * within-limit input is returned unchanged with omitted = 0.
 */
export function capFindings(
  output: ReviewOutput,
  limit: number = FINDINGS_MAX,
): { output: ReviewOutput; omitted: number } {
  if (output.findings.length <= limit) {
    return { output, omitted: 0 };
  }
  const findings = [...output.findings]
    .sort((a, b) => MERGE_CLASS_RANK[a.mergeClass] - MERGE_CLASS_RANK[b.mergeClass])
    .slice(0, limit);
  return { output: { ...output, findings }, omitted: output.findings.length - limit };
}

/**
 * Per-finding size budgets (qc2 F-003): title/body are non-empty only in
 * the schema — a single multi-megabyte body would blow the GitHub comment
 * limit (65536 chars) and the D1 findings write AFTER the container model
 * work is already paid. Char-based, mirroring truncateSummary: over-budget
 * text is truncated with an ellipsis at the choke point (consumer step 10,
 * before postReview/put), never rejected — a degraded finding beats a lost
 * review. The assembled comment carries its own final ceiling
 * (REVIEW_BODY_LIMIT, comment.ts).
 */
export const FINDING_TITLE_MAX = 200;
export const FINDING_BODY_MAX = 2000;
export function clampFindingSizes(output: ReviewOutput): ReviewOutput {
  const oversized = output.findings.some(
    (finding) =>
      finding.title.length > FINDING_TITLE_MAX ||
      clampFindingBody(finding.body) !== finding.body ||
      (finding.fix !== undefined && clampFindingBody(finding.fix) !== finding.fix) ||
      (finding.fingerprint_hint?.length ?? 0) > FINDING_TITLE_MAX,
  );
  if (!oversized) {
    return output;
  }
  return {
    ...output,
    findings: output.findings.map((finding) => ({
      ...finding,
      title:
        finding.title.length <= FINDING_TITLE_MAX
          ? finding.title
          : `${finding.title.slice(0, FINDING_TITLE_MAX - 1)}…`,
      body: clampFindingBody(finding.body),
      ...(finding.fix === undefined ? {} : { fix: clampFindingBody(finding.fix) }),
      fingerprint_hint:
        finding.fingerprint_hint !== undefined && finding.fingerprint_hint.length > FINDING_TITLE_MAX
          ? `${finding.fingerprint_hint.slice(0, FINDING_TITLE_MAX - 1)}…`
          : finding.fingerprint_hint,
    })),
  };
}

const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line.charAt(count) === " ") count += 1;
  return count;
}

const LIST_ITEM_LINE = /^(\s*)(\d+\.|[-*+])\s/;

/** Safe non-empty body shown when a finding consists only of dropped suggestion fences. */
export const SUGGESTION_OMITTED = "(suggestion omitted)";

type FenceSpan = { start: number; end: number; closed: boolean; suggestion: boolean };

function fencedBlockSpans(text: string): FenceSpan[] {
  const spans: FenceSpan[] = [];
  let open: { start: number; ticks: number; char: string; suggestion: boolean } | null = null;
  let offset = 0;
  const lists: { contentColumn: number }[] = [];
  for (;;) {
    const newline = text.indexOf("\n", offset);
    const lineEnd = newline === -1 ? text.length : newline;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const indent = leadingSpaces(line);
    if (open === null) {
      const item = LIST_ITEM_LINE.exec(line);
      if (item !== null) {
        const itemIndent = item[1]!.length;
        while (lists.length > 0 && itemIndent < lists[lists.length - 1]!.contentColumn) lists.pop();
        lists.push({ contentColumn: itemIndent + item[2]!.length + 1 });
      } else if (line.trim() !== "") {
        while (lists.length > 0 && indent < lists[lists.length - 1]!.contentColumn) lists.pop();
      }
    }
    const frame = lists[lists.length - 1];
    const inList = frame !== undefined && indent >= frame.contentColumn;
    const candidate = inList ? line.slice(frame.contentColumn) : line;
    const fence = FENCE_LINE.exec(candidate);
    const isFence = fence !== null && !(fence[2]![0] === "`" && (fence[3] ?? "").includes("`"));
    if (isFence) {
      const ticks = fence[2]!.length;
      const char = fence[2]![0]!;
      const info = (fence[3] ?? "").trim();
      if (open === null) {
        open = { start: offset, ticks, char, suggestion: info.split(/\s+/)[0] === "suggestion" };
      } else if (char === open.char && info === "" && ticks >= open.ticks) {
        spans.push({
          start: open.start,
          end: newline === -1 ? text.length : lineEnd + 1,
          closed: true,
          suggestion: open.suggestion,
        });
        open = null;
        while (lists.length > 0 && indent < lists[lists.length - 1]!.contentColumn) lists.pop();
      }
    }
    if (newline === -1) break;
    offset = lineEnd + 1;
  }
  if (open !== null) spans.push({ start: open.start, end: text.length, closed: false, suggestion: open.suggestion });
  return spans;
}

/** Fenced `suggestion` blocks only (the drop/neutralize callers). */
export function suggestionFenceSpans(text: string): { start: number; end: number; closed: boolean }[] {
  return fencedBlockSpans(text)
    .filter((span) => span.suggestion)
    .map(({ start, end, closed }) => ({ start, end, closed }));
}

/**
 * Drop whole fenced blocks (suggestion OR an ordinary/neutralized one) that
 * cannot be published safely: one the `max` boundary would cut in half (so no
 * partial fence survives a later truncation), and one whose closing fence never
 * arrives at ANY length (it would swallow the trusted marker appended after the
 * body). The surrounding prose is kept. Shared by the schema clamp and the
 * line-comment renderer so the two cannot drift.
 *
 * An unclosed block is dropped wholesale: when the structure is ambiguous the
 * safe direction is content loss, never a credential.
 */
export function dropUnsafeFences(text: string, max: number): {
  text: string;
  dropped: boolean;
} {
  let out = text;
  let dropped = false;
  for (;;) {
    const fence = fencedBlockSpans(out).find(
      ({ start, end, closed }) => !closed || (out.length > max && start < max && max <= end),
    );
    if (fence === undefined) return { text: out, dropped };
    out = out.slice(0, fence.start) + out.slice(fence.end);
    dropped = true;
  }
}

/** Drop every fenced `suggestion` block (closed or not); the surrounding prose is kept, or the safe fallback when nothing survives. */
export function dropAllSuggestionFences(text: string): string {
  const spans = suggestionFenceSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const { start, end } of spans) {
    out += text.slice(cursor, start);
    cursor = end;
  }
  out += text.slice(cursor);
  return out.trim() === "" ? SUGGESTION_OMITTED : out;
}

/**
 * Drop every fenced `suggestion` block whose body carries the redaction marker:
 * GitHub must never offer a one-click apply of `[REDACTED]`. The surrounding
 * prose is kept, or the safe omission notice when nothing survives.
 */
export function dropRedactedSuggestions(text: string): string {
  const spans = suggestionFenceSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  let dropped = false;
  for (const { start, end } of spans) {
    if (!text.slice(start, end).includes(REDACTED)) continue;
    out += text.slice(cursor, start);
    cursor = end;
    dropped = true;
  }
  if (!dropped) return text;
  out += text.slice(cursor);
  return out.trim() === "" ? SUGGESTION_OMITTED : out;
}

function clampFindingBody(body: string): string {
  let { text } = dropUnsafeFences(body, FINDING_BODY_MAX);
  if (text.trim() === "") text = SUGGESTION_OMITTED;
  return text.length <= FINDING_BODY_MAX ? text : text.slice(0, FINDING_BODY_MAX - 1) + "…";
}

function extractJsonFence(text: string): string | null {
  const match = text.match(/```json\s*([\s\S]*?)```/);
  return match ? match[1]!.trim() : null;
}

function extractBareFence(text: string): string | null {
  const match = text.match(/```(?![A-Za-z0-9])\s*([\s\S]*?)```/);
  return match ? match[1]!.trim() : null;
}

function extractFenced(text: string): string | null {
  const json = extractJsonFence(text);
  if (json !== null) return json;
  return extractBareFence(text);
}

function extractBraces(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

/**
 * Parse raw runner stdout into a validated `mstar.review/v1` envelope.
 *
 * Algorithm (unchanged transport decoding): trim → JSON.parse whole → fall
 * back to the fenced ```json / ``` block → fall back to first `{` … last `}`
 * → validate. Fallback extraction only runs when JSON.parse throws; the
 * FIRST successful parse is validated once and that result is returned — a
 * parsed non-object root (e.g. an array) is rejected without inner-object
 * recovery. Checks run in this order, and the first failure wins: the
 * top-level M1 `severity` ban → the engine `validateMstarReviewV1` gate →
 * `findUnknownFindingKey` → zod (int line numbers, tally consistency,
 * incomplete presence/agreement). The severity ban runs BEFORE the gate so a
 * top-level M1 key keeps `review.inspector-vocab` instead of the engine's
 * generic unknown-key report; the gate itself fails findings[].severity with
 * that same vocab code and refuses unknown envelope/tally keys with
 * `review.unknown-key`; the finding-key check runs AFTER the gate so it
 * cannot mask that code, and refuses unknown finding keys with the same code
 * instead of dropping them silently.
 * Any failure returns `{ ok: false, error }` and never throws. An
 * M1-shaped document (no `schema` literal, M1 verdict/severity vocab) fails
 * here — it is never posted or persisted.
 * `output` carries the validated envelope and `coverage` the seat-coverage
 * block read off the SAME candidate that produced it (capture-before-strip,
 * below): the two never come from different scans of the text, so a coverage
 * block can never be claimed for — or lost from — a document the envelope
 * was not validated against.
 *
 */
export function parseReviewOutput(
  raw: string,
): { ok: true; output: ReviewOutput; coverage: ReviewCoverage | null } | { ok: false; error: string } {
  const text = raw.trim();
  if (text === "") return { ok: false, error: "empty input" };

  const candidates: string[] = [text];
  const fenced = extractFenced(text);
  if (fenced !== null) candidates.push(fenced);
  const braces = extractBraces(text);
  if (braces !== null) candidates.push(braces);
  let lastError = "not valid ReviewOutput JSON";
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    let candidateCoverage: ReviewCoverage | null = null;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      if ((parsed as Record<string, unknown>).severity !== undefined) {
        return {
          ok: false,
          error:
            'review.inspector-vocab: review document carries inspector M1 field "severity" - ' +
            `harness merge classes are ${JSON.stringify(MERGE_CLASSES)}; use verdict + findings[].mergeClass`,
        };
      }
      if (Object.hasOwn(parsed, "coverage")) {
        const { coverage, ...envelopeOnly } = parsed as Record<string, unknown>;
        candidateCoverage = isReviewCoverage(coverage) ? coverage : null;
        parsed = envelopeOnly;
      }
    }
    const gate = validateMstarReviewV1(parsed);
    if (!gate.ok) {
      return {
        ok: false,
        error: gate.violations.map((v) => `${v.code}: ${v.message}`).join("; "),
      };
    }
    const unknownFindingKey = findUnknownFindingKey(parsed);
    if (unknownFindingKey !== null) {
      return {
        ok: false,
        error:
          `review.unknown-key: unknown key "${unknownFindingKey}" is not part of a review finding - ` +
          `accepted keys: ${[...FINDING_KEYS].join(", ")}`,
      };
    }
    const result = outputSchema.safeParse(parsed);
    return result.success
      ? { ok: true, output: result.data, coverage: candidateCoverage }
      : { ok: false, error: result.error.message };
  }
  return { ok: false, error: lastError };
}


/**
 * Parse raw runner stdout into the `mstar.review-budget-exhausted/v1`
 * signal — the runner's exit-0 alternative to an envelope when its own
 * deadline evidence stopped the review (packages/shared/src/budget-exhausted-wire.ts).
 *
 * Deliberately NOT the envelope transport: the runner prints this document
 * whole, so the whole text must parse and validate — no fenced/brace
 * fallback, which is how a model-authored block stays impossible here (the
 * signal is produced by runner code at the stdout boundary, never a yield).
 * `{ ok: false }` means the stdout is NOT this signal — the caller then runs
 * the envelope parse; a document that claims the literal but breaks the
 * shape (exact keys, safe-integer counts, `0 <= stopped <= dispatched`) is
 * not a runner fact and never parses as one.
 */
export function parseBudgetExhaustedSignal(
  raw: string,
): { ok: true; signal: ReviewBudgetExhaustedSignal } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { ok: false };
  }
  return isReviewBudgetExhaustedSignal(parsed) ? { ok: true, signal: parsed } : { ok: false };
}
