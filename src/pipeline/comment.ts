import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import {
  REVIEW_EMOJI,
  renderReviewMarkdown,
  renderScoreBreakdown,
  renderTallyTable,
  renderVerdictHead,
  type RenderReviewMarkdownOptions,
} from "@mstar-harness/engine/review-qc";
import {
  FINDING_BODY_MAX,
  dropAllSuggestionFences,
  dropUnsafeFences,
  type ReviewFinding,
  type ReviewOutput,
} from "../review/schema";
import { redactSecrets } from "./redact";
import {
  buildAgentFixPromptSection,
  splitLegacyFindingBody,
  type AgentFixPromptPr,
} from "./fix-prompt";
import { isBudgetRefusal } from "../contracts/recovery-budget";
import type { Assessment, Coverage, Scope, Discussion } from "../../packages/shared/src/recheck-wire";
import { ASSESSMENT_TARGET_CAP } from "../../packages/shared/src/recheck-wire";
import type { ReportDoc } from "../../packages/shared/src/report-wire";
import { partialSeatCoverageLine, type ReviewCoverage } from "../../packages/shared/src/coverage-wire";
import { normalizePrivateKey } from "../../packages/shared/src/private-key";
import { claimDegradedTarget, hasUnprovenDegradedPublication, releaseDegradedTarget, type Lease, type LineIntent, type PublicationDispatchState, type VerifiedResolution } from "../store/finding-lifecycle";
import type { D1Like } from "../store/types";
import { readPublicOrigin } from "../dashboard/runtime-config-store";
import { readWorkspaceRerunBadgeSettings } from "../store/workspace-rerun-badge";
import { deploymentModeOf, type DeploymentMode } from "../worker/env";
import { listDiscussionWithOctokit, type ListDiscussionInput } from "./discussion-context";
import {
  observePublication as observeExactPublication,
  octokitPublicationPageFetcher,
  octokitPublicationTargetReader,
  type PublicationObservation,
  type PublicationOctokit,
} from "./publication-observation";
import {
  buildLineBatchMarker,
  buildLineCommentBody,
  sha256Hex,
  createReviewThreads,
  parseLineBatchMarker,
  parseLineMarker,
  stripInspectorMarkerSyntax,
  type DiscoveryResult,
  type GraphqlOctokit,
  type ResolveOutcome,
} from "./review-threads";
import { createChecksAdapter, openPublicationFence, type ChecksAdapter, type ChecksOctokit, type PublicationFence } from "./checks";
import {
  DEGRADED_MARKER_PREFIX,
  DEGRADED_MARKER_RE,
  REVIEW_MARKER_PREFIX,
  REVIEW_MARKER_RE,
} from "./review-markers";
import { classifyGithubRateLimit } from "../contracts/failure-stages";
import { DEFAULT_CI_STATUS_TIMEOUT_MS, fetchCiStatus, readCiStatusTimeoutMs, type CiStatus } from "./ci-status";

export type { ListDiscussionInput };
export type { DiscoveryResult, ResolveOutcome };

/** summary_md budget for the overall review body. */
export const SUMMARY_MD_LIMIT = 8000;

/**
 * Hard ceiling on the assembled review body (qc2 F-003 / qc3 F-304): GitHub
 * Issues comments cap the body at 65536 chars — an over-limit body would
 * fail at createComment/updateComment AFTER the container model run, and
 * every queue retry would fail again (→ DLQ). The ceiling leaves room for
 * the round marker + publication marker on top.
 */
export const REVIEW_BODY_LIMIT = 65000;

/** Inputs for the static GitHub review-comment rerun link. */
export type RerunBadge = {
  publicOrigin: string;
  workspaceRef: string;
  targetId: string;
  owner: string;
  repo: string;
  prNumber: number;
};

export function safeDeploymentMode(value: string | undefined): DeploymentMode {
  try {
    return deploymentModeOf(value);
  } catch {
    return "self-hosted";
  }
}

/**
 * Dashboard PR-detail URL. Carries no token, signature, or execution state.
 */
export function buildDashboardPrUrl(badge: RerunBadge): string {
  const workspaceRef = encodeURIComponent(badge.workspaceRef);
  const targetId = encodeURIComponent(badge.targetId);
  return (
    `${badge.publicOrigin}/dashboard/${workspaceRef}/repos/${targetId}` +
    `?tab=pull-requests&pr=${badge.owner}/${badge.repo}/${badge.prNumber}`
  );
}

/**
 * Dashboard PR-detail URL that opens the rerun confirmation. Carries no token,
 * signature, or execution state.
 */
export function buildRerunBadgeUrl(badge: RerunBadge): string {
  return `${buildDashboardPrUrl(badge)}&rerun=1`;
}

/**
 * Resolve the PR-detail URL for one authenticated scope from D1 only. Fails
 * closed on privacy when suppression is on and fails open on lookup faults.
 */
export async function resolveDashboardPrUrlForScope(
  db: D1Like,
  deploymentMode: DeploymentMode,
  scope: Scope,
): Promise<string | undefined> {
  try {
    const publicOrigin = await readPublicOrigin(db, deploymentMode);
    if (publicOrigin === null) return undefined;
    const target = await db
      .prepare(
        `SELECT * FROM review_targets
          WHERE app_id = ? AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
            AND deleted_at IS NULL
          ORDER BY created_at, id LIMIT 1`,
      )
      .bind(scope.appId, scope.owner, scope.repo)
      .first<{ id: string; workspace_id: string }>();
    if (target === null) return undefined;
    const { suppressPublicRepoBadge } = await readWorkspaceRerunBadgeSettings(db, target.workspace_id);
    if (suppressPublicRepoBadge) {
      const row = await db
        .prepare(
          `SELECT repo_private FROM pull_requests
            WHERE target_id = ? AND owner = ? COLLATE NOCASE AND repo = ? COLLATE NOCASE AND pr_number = ?`,
        )
        .bind(target.id, scope.owner, scope.repo, scope.prNumber)
        .first<{ repo_private: number | null }>();
      if (row?.repo_private !== 1) return undefined;
    }
    return buildDashboardPrUrl({
      publicOrigin,
      workspaceRef: target.workspace_id,
      targetId: target.id,
      owner: scope.owner,
      repo: scope.repo,
      prNumber: scope.prNumber,
    });
  } catch {
    return undefined;
  }
}

/** Restrained static markdown link appended after the review body. */
export function buildRerunBadgeLine(badge: RerunBadge): string {
  return `[Rerun review](${buildRerunBadgeUrl(badge)})`;
}

/** Single-line action bar shown directly after the overview/fix prompt. */
export function buildActionBarLine(badge: RerunBadge): string {
  return `[Open in Dashboard & mark feedback](${buildDashboardPrUrl(badge)}) · ${buildRerunBadgeLine(badge)}`;
}

function openFoldCount(text: string): number {
  return (text.match(/<details>/g) ?? []).length - (text.match(/<\/details>/g) ?? []).length;
}

/**
 * Truncate summary_md to the body budget (char-based; GitHub counts chars).
 * A narrative may carry its own fence or `<details>`; left open, the rest of
 * the body renders inside it, so the cut closes both and pays for them. The
 * closers count against `limit` in EVERY branch: an untouched narrative that
 * fits with its closers is returned whole, otherwise it is shortened again.
 */
export function truncateSummary(md: string, limit: number = SUMMARY_MD_LIMIT): string {
  const closers = closersFor(md);
  if (md.length + closers.length <= limit) return `${md}${closers}`;
  let head = sliceWithoutSplittingPair(md, limit - 1);
  for (;;) {
    const headClosers = closersFor(head);
    const next = sliceWithoutSplittingPair(head, Math.max(0, limit - 1 - headClosers.length));
    if (next === head) return `${head}${headClosers}…`;
    head = next;
  }
}


const FACT_LINE_BUDGET = 500;

function sliceWithoutSplittingPair(text: string, end: number): string {
  const lastKept = text.charCodeAt(end - 1);
  return text.slice(0, lastKept >= 0xd800 && lastKept <= 0xdbff ? end - 1 : end);
}

function boundFactLine(text: string): string {
  return text.length <= FACT_LINE_BUDGET ? text : `${sliceWithoutSplittingPair(text, FACT_LINE_BUDGET - 1)}…`;
}

function boundIncomplete(fact: { reason: string; unscanned: readonly string[] }): {
  reason: string;
  unscanned: string[];
} {
  const reason = boundFactLine(fact.reason);
  if (fact.unscanned.length === 0) return { reason, unscanned: [] };
  const full = fact.unscanned.join(", ");
  if (full.length <= FACT_LINE_BUDGET) return { reason, unscanned: [full] };
  const kept: string[] = [];
  for (const scope of fact.unscanned) {
    const droppedIfAdded = fact.unscanned.length - kept.length - 1;
    const candidate = [...kept, scope].join(", ");
    const marker = droppedIfAdded > 0 ? `, (+${droppedIfAdded} more)` : "";
    if (candidate.length + marker.length > FACT_LINE_BUDGET) break;
    kept.push(scope);
  }
  if (kept.length === 0) {
    kept.push(`${sliceWithoutSplittingPair(fact.unscanned[0]!, FACT_LINE_BUDGET - 12)}…`);
  }
  const dropped = fact.unscanned.length - kept.length;
  const line = kept.join(", ");
  const withCount = dropped === 0 ? line : `${line}, (+${dropped} more)`;
  return { reason, unscanned: [boundFactLine(withCount)] };
}

function closerForOpenFence(text: string): string {
  let open: { ch: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence === null) continue;
    const run = fence[1]!;
    const ch = run[0]!;
    const info = fence[2] ?? "";
    if (open === null) {
      if (ch === "~" || !info.includes("`")) open = { ch, len: run.length };
    } else if (ch === open.ch && run.length >= open.len && info.trim() === "") {
      open = null;
    }
  }
  return open === null ? "" : `\n${open.ch.repeat(open.len)}`;
}

function closersFor(text: string): string {
  return closerForOpenFence(text) + "\n\n</details>".repeat(Math.max(0, openFoldCount(text)));
}

function clampKeepingHead(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const head = sliceWithoutSplittingPair(text, Math.max(0, budget - 1));
  const closers = closersFor(head);
  const room = budget - 1 - closers.length;
  if (closers === "" || room <= 0) return `${head}…`;
  return `${sliceWithoutSplittingPair(head, room)}${closers}…`;
}

function stripFactEcho(
  narrative: string,
  raw: { reason: string; unscanned: readonly string[] },
  bounded: { reason: string; unscanned: readonly string[] },
): string {
  const echo = new Set<string>();
  for (const fact of [raw, bounded]) {
    echo.add(`cause: ${fact.reason}`);
    echo.add(fact.unscanned.length === 0 ? "unscanned: none" : `unscanned: ${fact.unscanned.join(", ")}`);
  }
  return narrative.split("\n").filter((line) => !echo.has(line)).join("\n");
}

/**
 * Assemble the overall review body: the engine's own layout, then the two
 * facts it has no vocabulary for — the omitted-findings footer (merge-class
 * cap) and the report sections — clamped to `limit` (qc2 F-003 / qc3 F-304 —
 * the API never sees an over-limit body).
 * `omittedFindings` is the count dropped by the consumer's merge-class cap
 * (B4): the footer tells readers the review is a Top-N subset.
 *
 * The omitted-findings footer and the report tail are reserved BEFORE the
 * clamp: the clamp keeps the head, so a part appended first would be the first
 * thing lost on a long body. The core is what gets shortened; the tail is only
 * degraded when it cannot fit alone. `limit` lets the prepared body pass its
 * marker-reserved ceiling, so the two clamps agree on what the tail may consume.
 */
type CardRenderOptions = RenderReviewMarkdownOptions;

export function buildReviewBody(
  output: ReviewOutput,
  omittedFindings = 0,
  reportParts?: { report: ReportDoc | null; revalidated: string },
  limit = REVIEW_BODY_LIMIT,
  seatCoverage?: ReviewCoverage | null,
  fixPrompt?: { pr: AgentFixPromptPr; includeNit?: boolean; secretValues?: readonly string[] },
  rerunBadge?: RerunBadge | null,
  renderOptions?: CardRenderOptions,
): string {
  let rendered = output;
  if (output.incomplete !== undefined) {
    const bounded = boundIncomplete(output.incomplete);
    rendered = { ...rendered, incomplete: bounded };
    if (rendered.tally !== undefined) {
      rendered = { ...rendered, tally: { ...rendered.tally, incomplete: bounded } };
    }
    if (rendered.summary_md !== undefined) {
      rendered = { ...rendered, summary_md: stripFactEcho(rendered.summary_md, output.incomplete, bounded) };
    }
  }
  rendered = {
    ...rendered,
    summary_md: rendered.summary_md === undefined ? undefined : dropAllSuggestionFences(rendered.summary_md),
    findings: rendered.findings.map((fnd) => {
      const body = dropAllSuggestionFences(fnd.body);
      const fix = fnd.fix === undefined ? undefined : dropAllSuggestionFences(fnd.fix);
      const legacy = splitLegacyFindingBody(body);
      if (!legacy.hadLegacy) {
        return { ...fnd, body: singleLineWhy(body), ...(fix === undefined ? {} : { fix }) };
      }
      const cleanedFix = fix !== undefined && fix.trim() !== "" ? fix : legacy.fixSketch;
      return {
        ...fnd,
        body: singleLineWhy(legacy.why),
        ...(cleanedFix.trim() === "" ? {} : { fix: cleanedFix }),
      };
    }),
  };
  if (rendered.summary_md !== undefined) {
    rendered = { ...rendered, summary_md: truncateSummary(rendered.summary_md) };
  }
  const emptyFindingsText =
    renderOptions?.emptyFindingsText ??
    (rendered.verdict === "ship it" &&
    rendered.findings.length === 0 &&
    typeof renderOptions?.round === "number"
      ? renderOptions.round > 1
        ? `No open findings — all Round ${renderOptions.round - 1} items are resolved.`
        : "No open findings — ready to merge."
      : undefined);
  const engineCore = renderReviewMarkdown(
    rendered,
    emptyFindingsText === undefined ? renderOptions : { ...renderOptions, emptyFindingsText },
  );
  const seatLine = partialSeatCoverageLine(seatCoverage);
  const footer = omittedFindings > 0 ? `*(+${omittedFindings} more findings omitted)*` : "";
  const tail =
    reportParts === undefined
      ? ""
      : mergeRejectedIntoFold(
          reportParts.revalidated,
          reportParts.report,
          limit - (seatLine === "" ? 0 : seatLine.length + 2) - (footer === "" ? 0 : footer.length + 2),
        );
  const reserved =
    (seatLine === "" ? 0 : seatLine.length + 2) +
    (footer === "" ? 0 : footer.length + 2) +
    (tail === "" ? 0 : tail.length + 2);
  const coreBudget = Math.max(0, limit - reserved);
  const actionBar = rerunBadge == null ? "" : buildActionBarLine(rerunBadge);
  const needsInsert =
    reportParts !== undefined || actionBar !== "" || fixPrompt !== undefined;
  const composeCore = (fixPromptSection: string): string => {
    if (!needsInsert) return engineCore;
    return insertReportFields(engineCore, reportParts?.report ?? null, rendered, renderOptions, {
      actionBar,
      fixPromptSection,
    });
  };
  const assemble = (core: string): string =>
    [clampKeepingHead(core, coreBudget), seatLine, footer, tail]
      .filter((part) => part !== "")
      .join("\n\n");
  const baseBody = assemble(composeCore(""));
  if (fixPrompt === undefined) return baseBody;
  const remaining = limit - baseBody.length - 2;
  const section = buildAgentFixPromptSection({
    pr: fixPrompt.pr,
    findings: rendered.findings,
    ...(fixPrompt.includeNit === undefined ? {} : { includeNit: fixPrompt.includeNit }),
    ...(fixPrompt.secretValues === undefined ? {} : { secretValues: fixPrompt.secretValues }),
    maxChars: remaining,
  });
  if (section === null) return baseBody;
  return assemble(composeCore(section));
}


/**
 * §7.10: at most this many selected prior rows are shown; the rest is a count.
 * The third face of the round's one row budget (`recheck-wire.ts`): the table
 * can only display rows the seat was sent, so the display cap IS the selection
 * cap rather than a second literal.
 */
export const CLOSURE_MAX_ROWS = ASSESSMENT_TARGET_CAP;

/** One closure table row (§7.10 columns: finding, disposition, evidence, thread). */
export type ClosureRow = {
  title: string;
  disposition: Assessment["disposition"];
  reason: Assessment["reason"];
  evidenceKind: string | null;
  thread: string;
};

export type ClosureCoverage = {
  totalOpen: number;
  selected: number;
  assessed: number;
  invalidOutput: number;
  omitted: number;
  capped: number;
  contextCoverage: Coverage;
};

/** Human-readable wording for one prior-assessment reason (no internal jargon). */
function humanPriorReason(reason: Assessment["reason"], evidenceKind: string | null): string {
  switch (reason) {
    case "verified-fix":
      return evidenceKind === "current-code" || evidenceKind === "removed-code" || evidenceKind === "replaced-code"
        ? "fixed in diff, checked against current code"
        : "fixed in diff";
    case "non-fix-dismissal":
      return "not a real issue";
    case "conflict":
      return "conflicts with another assessment";
    case "identity-drift":
      return "the finding no longer matches the code";
    case "no-evidence":
      return "no supporting evidence found";
    case "omitted":
      return "not assessed this round";
    case "invalid-output":
      return "could not be assessed from the model output";
    case "budget":
      return "left out for review budget";
    case "context-incomplete":
      return "review context was incomplete";
    case "stale-head":
      return "the reviewed head moved";
  }
}

const FINDINGS_HEADING = "### Findings";
const REVALIDATED_TITLE = "Revalidated findings & rejected leads";

/** Collapse plain multi-line Why prose into one bullet line; keep fenced blocks intact. */
function singleLineWhy(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  if (lines.some((line) => /^ {0,3}(`{3,}|~{3,})/.test(line))) return body;
  return lines
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
}

/** Plain-text fold body lines for prior findings; no internal labels leak. */
function buildRevalidatedFoldBody(coverage: ClosureCoverage, rows: ClosureRow[]): {
  summary: string;
  body: string;
} {
  const shown = rows.slice(0, CLOSURE_MAX_ROWS);
  const lines: string[] = [];
  let resolved = 0;
  let dismissed = 0;
  const hasUnassessed =
    coverage.invalidOutput > 0 || coverage.omitted > 0 || coverage.capped > 0 || coverage.assessed < coverage.selected;
  if ((coverage.selected > 0 || coverage.totalOpen > 0) && (coverage.contextCoverage !== "complete" || hasUnassessed)) {
    const context =
      coverage.contextCoverage === "complete"
        ? ""
        : coverage.contextCoverage === "truncated"
          ? " Review context was truncated."
          : " Review context was unavailable.";
    lines.push(
      `- **Coverage**: assessed ${coverage.assessed} of ${coverage.selected} prior finding(s) this round; ` +
        `${coverage.invalidOutput} could not be assessed, ${coverage.omitted} not assessed, ` +
        `${coverage.capped} left out of this round.${context}`,
    );
  }
  if (shown.length === 0) {
    lines.push(
      coverage.totalOpen === 0
        ? "- **Prior rounds**: None — this is the first review round on this PR."
        : `- **Prior rounds**: ${coverage.totalOpen} earlier finding${coverage.totalOpen === 1 ? "" : "s"} not shown this round.`,
    );
  } else {
    for (const row of shown) {
      const title = neutralizeReportText(row.title).replace(/\n/g, " ");
      const detail = humanPriorReason(row.reason, row.evidenceKind);
      const thread = row.thread === "-" || row.thread === "" ? "" : `, ${row.thread}`;
      if (row.disposition === "addressed") {
        resolved += 1;
        lines.push(`- **Resolved**: ${title} — ${detail}${thread}.`);
      } else if (row.disposition === "dismissed") {
        dismissed += 1;
        lines.push(`- **Dismissed**: ${title} — ${detail}${thread}.`);
      } else {
        lines.push(`- **Unverifiable**: ${title} — ${detail}${thread}.`);
      }
    }
  }
  if (rows.length > shown.length) {
    lines.push(`- **Prior rounds**: ${rows.length - shown.length} more earlier finding(s) not shown.`);
  }
  const priorCount = rows.length > 0 ? rows.length : coverage.totalOpen;
  const parts = [resolved > 0 ? `${resolved} resolved` : `${priorCount} prior`];
  if (dismissed > 0) parts.push(`${dismissed} dismissed`);
  return { summary: parts.join(" · "), body: lines.join("\n") };
}

/**
 * The body's ONE prior-findings rendering: a COLLAPSED `<details>` block (the
 * section sits after `### Findings`, so an expanded table would push the
 * current findings down). Rejected leads from the report are merged into the
 * same fold by `mergeRejectedIntoFold`.
 */
export function buildRevalidatedSection(coverage: ClosureCoverage, rows: ClosureRow[]): string {
  const { summary, body } = buildRevalidatedFoldBody(coverage, rows);
  return `<details><summary>${REVALIDATED_TITLE} (${summary})</summary>\n\n${body}\n\n</details>`;
}



const REPORT_STRUCTURE_LINE =
  /^( {0,3})(#{1,6}(?:\s|$)|(?=[^\n]*\|)(?=[^\n]*-)[-|: \t]*$|(?:[-*_][ \t]*){3,}$|(?:=+|-+)[ \t]*$|`{3,}|~{3,}|\||>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))/;

const REPORT_BULLET_LINE = /^- (.*)$/;

function escapeStructureLine(line: string): string {
  const match = REPORT_STRUCTURE_LINE.exec(line);
  if (match === null) return line;
  const marker = match[2]!;
  const at = match[1]!.length + (/^\d/.test(marker) ? marker.length - 1 : 0);
  return `${line.slice(0, at)}\\${line.slice(at)}`;
}

/**
 * Neutralize a raw report field so markdown reads it as text, not structure.
 *
 * `&` then `<` are escaped, in that order so the `&lt;` this produces is not
 * re-escaped. Raw HTML is one structure channel: an unclosed `<details>` routes
 * everything after it on the comment into a collapsed block.
 *
 * The other channel is the line itself: one backslash in front of the marker
 * makes the line text and stops it reshaping the lines under it. After up to
 * three leading spaces (kept), the line is neutralized when it starts a
 *
 * - heading — ATX `#`…`###### `, or a setext underline of `=`/`-`;
 * - thematic break — a whole line of three or more `-`/`*`/`_`, spaced or not;
 * - code fence — three or more backticks or tildes, which left open runs to
 *   the end of the comment;
 * - table — a line starting `|`, the `|---|` delimiter row included;
 * - quote — a line starting `>`;
 * - list item — bullet `-`/`*`/`+`, or ordered `1.`/`1)`, followed by a space
 *   or the line end.
 *
 * Line endings are normalized first (`\r\n` and a lone `\r` → `\n`): a CR is a
 * line break to markdown too, and left in place it is the line's last
 * character, so every end-anchored form above misses and `---\r` still opens a
 * thematic break.
 *
 * The escape goes before the marker character, except on an ordered item whose
 * digits take no escape: there the `.`/`)` is escaped instead. `### Findings`
 * therefore renders literally and is no longer an insertion anchor, a stray
 * `~~~` cannot swallow the sections after it, and a quote, list or table
 * cannot absorb the lines below it.
 *
 * Deliberate trade-off: `<https://…>` autolinks, and every other `<…>`, render
 * as literal text. That is the smaller risk: unescaped, `<` opens raw HTML and
 * a structure line re-heads the comment, and neither is recoverable once the
 * comment is published, while a literal URL still reads. Column-0 `- ` bullets
 * stay list items; indented bullets, quotes and other structure markers render
 * as literal text.
 */
function neutralizeReportText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .split("\n")
    .map((line) => {
      const bullet = REPORT_BULLET_LINE.exec(line);
      const thematicBreak = /^ {0,3}(?:-[ \t]*){3,}$/.test(line);
      if (bullet !== null && !thematicBreak && bullet[1]!.trim() !== "") {
        return `- ${escapeStructureLine(bullet[1]!)}`;
      }
      // Only column-0 `- ` bullets are preserved; indented bullets fall through to inert text.
      return escapeStructureLine(line);
    })
    .join("\n");
}

function reportFieldText(value: string | undefined): string {
  if (value === undefined || value.trim() === "" || value.trim().toLowerCase() === "none") return "";
  return neutralizeReportText(value);
}

function reportBulletLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.replace(/^[-*+]\s+/, ""))
    .filter((line) => line !== "");
}

type AcStatus = "met" | "partial" | "unmet" | "unknown";

const AC_DISQUALIFIER_RE =
  /\b(?:not|never|no|without|pending|unverified|missing|failed|blocked|skipped)\b/i;
const AC_SEPARATOR_RE = /—|–| - |: /;
const AC_TRIM_RE = /^[\p{P}\p{S}\p{M}\s]+|[\p{P}\p{S}\p{M}\s]+$/gu;
const AC_STATUS_REASON_RE = /^(met|unmet|cut|partial|partially|partly)\s*[;,]/;
const AC_PURE_STATUS: Record<string, AcStatus> = {
  met: "met",
  "not met": "unmet",
  "not fully met": "unmet",
  "not completely met": "unmet",
  "not yet met": "unmet",
  "never met": "unmet",
  "no met": "unmet",
  unmet: "unmet",
  cut: "partial",
  partial: "partial",
  partially: "partial",
  partly: "partial",
  "in part": "partial",
  "partly met": "partial",
  "partially met": "partial",
  "met in part": "partial",
};

function classifyAcSegment(segment: string): AcStatus {
  const clean = segment.replace(AC_TRIM_RE, "").replace(/\s+/g, " ").toLowerCase();
  if (clean === "") return "unknown";
  const pure = AC_PURE_STATUS[clean];
  if (pure !== undefined) return pure;
  const reason = AC_STATUS_REASON_RE.exec(clean);
  if (reason !== null) {
    const word = reason[1];
    return word === "met" ? "met" : word === "unmet" ? "unmet" : "partial";
  }
  if (AC_DISQUALIFIER_RE.test(clean) && /\bmet\b/.test(clean)) return "unmet";
  return "unknown";
}

/**
 * Scan left to right and return the first explicit status segment (`;` never
 * splits). Criterion prose and reasons are skipped, so no explicit status
 * segment means unknown, never met.
 */
function acLineStatus(line: string): AcStatus {
  for (const segment of line.split(AC_SEPARATOR_RE)) {
    const status = classifyAcSegment(segment);
    if (status !== "unknown") return status;
  }
  return "unknown";
}

function decorateAcLine(line: string): string {
  const bare = line.replace(/^(?:✅|❌|⚠️?)\s*/u, "");
  const status = acLineStatus(bare);
  if (status === "met") return `✅ ${bare}`;
  if (status === "partial") return `⚠️ ${bare}`;
  return `❌ ${bare}`;
}

/** Linked-issue AC Alert plus the Verified checks fold, rendered above the overview. */
function buildLinkedIssueBlocks(report: ReportDoc | null, review: ReviewOutput): string[] {
  if (report === null) return [];
  const blocks: string[] = [];
  const verifiedText = reportFieldText(report.verified);
  const checkCount = verifiedText === "" ? 0 : reportBulletLines(verifiedText).length;
  const checksLabel = `${checkCount} check${checkCount === 1 ? "" : "s"}`;
  const verifiedBlock =
    verifiedText === ""
      ? ""
      : `<details><summary>Verified checks (${checksLabel})</summary>\n\n${verifiedText}\n\n</details>`;
  const acText = reportFieldText(report.linkedIssueAc);
  if (acText === "") {
    if (verifiedBlock !== "") blocks.push(verifiedBlock);
    return blocks;
  }
  const acLines = reportBulletLines(acText);
  let met = 0;
  let unmet = 0;
  let cut = 0;
  for (const line of acLines) {
    const status = acLineStatus(line);
    if (status === "unmet") unmet += 1;
    else if (status === "partial") cut += 1;
    else if (status === "met") met += 1;
  }
  const total = acLines.length;
  const passed = met;
  const clean =
    review.verdict === "ship it" &&
    review.findings.length === 0 &&
    unmet === 0 &&
    cut === 0 &&
    total > 0 &&
    met === total;
  const decorated = acLines.map(decorateAcLine);
  if (clean) {
    const tip = [
      "> [!TIP]",
      `> **✅ All ${total} / ${total} linked-issue ACs verified** — ready to merge with 0 open findings.`,
      ">",
      ...decorated.map((line) => `> - ${line}`),
    ].join("\n");
    blocks.push(tip);
    if (verifiedBlock !== "") blocks.push(verifiedBlock);
    return blocks;
  }
  const remaining = Math.max(0, total - passed);
  const warningTail =
    remaining > 0
      ? `${remaining} item${remaining === 1 ? "" : "s"} need${remaining === 1 ? "s" : ""} fixes before merge.`
      : `${review.findings.length} open finding${review.findings.length === 1 ? "" : "s"} remain${review.findings.length === 1 ? "s" : ""}.`;
  const warningLine =
    total > 0
      ? `> **Linked-issue AC: ${passed} / ${total} passed** — ${warningTail}`
      : "> **Linked-issue AC: review required** — linked acceptance criteria need attention before merge.";
  const checklist = decorated.map((line) => `- ${line}`).join("\n");
  const scopeSummary =
    total > 0
      ? `${total} AC${total === 1 ? "" : "s"}${checkCount > 0 ? ` · ${checksLabel}` : ""}`
      : `${checksLabel}`;
  const foldBody = [
    checklist,
    ...(verifiedText === "" ? [] : ["", "**Verified checks:**", verifiedText]),
  ]
    .join("\n")
    .trim();
  const block = [
    "> [!WARNING]",
    warningLine,
    "",
    `<details><summary>AC checklist & verified scope (${scopeSummary})</summary>`,
    "",
    foldBody,
    "",
    "</details>",
  ].join("\n");
  blocks.push(block);
  return blocks;
}

function insertReportFields(
  rendered: string,
  report: ReportDoc | null,
  review: ReviewOutput,
  options: RenderReviewMarkdownOptions | undefined,
  extras: { actionBar: string; fixPromptSection: string },
): string {
  let body = rendered;
  const sections: string[] = [...buildLinkedIssueBlocks(report, review)];
  if (report !== null) sections.push(`**What this PR does**: ${neutralizeReportText(report.overview)}`);
  if (extras.fixPromptSection !== "") sections.push(extras.fixPromptSection);
  if (extras.actionBar !== "") sections.push(extras.actionBar);
  if (sections.length > 0) {
    // Gate Card V1.1: insert directly after the Score breakdown (tally fallback)
    // and before summary_md / Findings.
    const head = renderVerdictHead(review, options);
    const tally = renderTallyTable(review.tally);
    let end = -1;
    if (body.startsWith(head)) {
      if (tally !== "") {
        const at = body.indexOf(tally, head.length - 1);
        if (at >= 0) end = at + tally.length;
      }
      if (end >= 0 && options?.scoreBreakdown !== false) {
        const breakdown = renderScoreBreakdown(review.tally);
        if (breakdown !== "") {
          const at = body.indexOf(breakdown, end);
          if (at >= 0) end = at + breakdown.length;
        }
      }
      if (end < 0) {
        end = head.length;
        if (review.incomplete !== undefined && body.startsWith("\n\n", head.length)) {
          const next = body.indexOf("\n\n", head.length + 2);
          end = next < 0 ? body.length : next;
        }
      }
    }
    if (end < 0) {
      const findingsAt = body.indexOf(FINDINGS_HEADING);
      end = findingsAt < 0 ? body.length : findingsAt;
    }
    const tail = body.slice(end).replace(/^\n+/, "");
    const inserted = sections.join("\n\n");
    body = tail === "" ? `${body}\n\n${inserted}` : `${body.slice(0, end)}\n\n${inserted}\n\n${tail}`;
  }
  if (body.split("\n").includes(FINDINGS_HEADING)) return body;
  return `${body}\n\n${FINDINGS_HEADING}\n\nnone`;
}

/** What a section body becomes when the tail cannot afford its text. */
export const TRUNCATION_MARKER = "[... truncated to fit the comment limit ...]";

const MERGED_FOLD_RE = new RegExp(
  `^<details><summary>${REVALIDATED_TITLE} \\(([^)]*)\\)</summary>\\n\\n([\\s\\S]*?)\\n\\n</details>$`,
);

function rejectedLeadLines(value: string | undefined): string[] {
  const neutral = reportFieldText(value);
  if (neutral === "") return [];
  return neutral
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => `- **Dismissed lead**: ${line.replace(/^[-*+]\s+/, "")}`);
}

function mergeRejectedIntoFold(revalidated: string, report: ReportDoc | null, limit: number): string {
  const leads = rejectedLeadLines(report?.rejected);
  const match = MERGED_FOLD_RE.exec(revalidated.trim());
  let summary: string;
  let body: string;
  if (match !== null) {
    summary = match[1]!;
    body = match[2]!;
  } else {
    const stripped = revalidated
      .replace(/^<details><summary>[^<]*<\/summary>\n\n?/, "")
      .replace(/\n\n<\/details>$/, "")
      .trim();
    const resolved = (stripped.match(/^- \*\*Resolved\*\*:/gm) ?? []).length;
    const dismissed = (stripped.match(/^- \*\*Dismissed\*\*:/gm) ?? []).length;
    const summaryParts = [resolved > 0 ? `${resolved} resolved` : "0 prior"];
    if (dismissed > 0) summaryParts.push(`${dismissed} dismissed`);
    summary = summaryParts.join(" · ");
    body = stripped === "" || stripped === "none" ? "- **Prior rounds**: None — this is the first review round on this PR." : stripped;
  }
  if (leads.length > 0) {
    body = `${body}\n${leads.join("\n")}`;
    const dismissedMatch = /(\d+) dismissed/.exec(summary);
    if (dismissedMatch !== null) {
      const total = Number(dismissedMatch[1]) + leads.length;
      summary = summary.replace(/\d+ dismissed/, `${total} dismissed`);
    } else {
      summary = `${summary} · ${leads.length} dismissed`;
    }
  }
  const render = (foldBody: string): string =>
    `<details><summary>${REVALIDATED_TITLE} (${summary})</summary>\n\n${foldBody}\n\n</details>`;
  const tail = render(body);
  if (tail.length + 2 <= limit) return tail;
  const degraded = render(TRUNCATION_MARKER);
  return degraded.length + 2 <= limit ? degraded : "";
}



/**
 * The trusted publication identity marker appended to every prepared
 * publication body (spec §7.7: preserve the existing round marker and append
 * `<!-- mstar-inspector:publication:v1 id=<uuid> sha=<sha> kind=... -->`).
 */
export function buildPublicationMarker(input: { publicationId: string; headSha: string; kind: "review" | "degraded" }): string {
  return `<!-- mstar-inspector:publication:v1 id=${input.publicationId} sha=${input.headSha} kind=${input.kind} -->`;
}

const PUBLICATION_MARKER_RE = /<!-- mstar-inspector:publication:v1 id=(\S+) sha=(\S+) kind=(review|degraded) -->/;

export const PUBLICATION_MARKER_PREFIX = "<!-- mstar-inspector:publication:v1";

export type PublicationMarker = { publicationId: string; headSha: string; kind: "review" | "degraded" };

/**
 * Parse the trusted publication identity marker. Recovery compares these
 * claims against the staged row; the marker alone never proves App ownership,
 * so callers must pair it with exact App provenance and body equality.
 */
export function parsePublicationMarker(body: string | null | undefined): PublicationMarker | null {
  const match = PUBLICATION_MARKER_RE.exec(body ?? "");
  if (match === null) return null;
  return { publicationId: match[1]!, headSha: match[2]!, kind: match[3] as "review" | "degraded" };
}

/**
 * Assemble the prepared REVIEW publication body (spec §7.7): the round
 * marker line, the marker-stripped review body (model text can never forge an
 * Inspector marker), then the publication marker. Clamped so both trusted
 * markers survive the body limit. The round marker stays FIRST:
 * `parseReviewRound` is `^`-anchored and the comment-identity scan depends on it.
 */
export function buildPreparedReviewBody(input: {
  output: ReviewOutput;
  omittedFindings: number;
  round: number;
  headSha: string;
  publicationMarker: string;
  sinceSha?: string;
  reportParts?: { report: ReportDoc | null; revalidated: string };
  seatCoverage?: ReviewCoverage | null;
  pr?: { owner: string; repo: string; prNumber: number };
  fixPrompt?: { includeNit?: boolean; secretValues?: readonly string[] };
  rerunBadge?: RerunBadge | null;
  gateFloor?: number;
  gatePassed?: boolean;
  emptyFindingsText?: string;
}): string {
  const roundMarker = `<!-- mstar-inspector:review:v1 round=${input.round} -->`;
  const reserve = roundMarker.length + input.publicationMarker.length + 4;
  const budget = REVIEW_BODY_LIMIT - reserve;
  const fixPromptContext =
    input.pr === undefined
      ? undefined
      : {
          pr: { ...input.pr, headSha: input.headSha },
          ...(input.fixPrompt?.includeNit === undefined ? {} : { includeNit: input.fixPrompt.includeNit }),
          ...(input.fixPrompt?.secretValues === undefined ? {} : { secretValues: input.fixPrompt.secretValues }),
        };
  const renderOptions: CardRenderOptions = {
    round: input.round,
    headSha: input.headSha,
    ...(input.gateFloor === undefined ? {} : { gateFloor: input.gateFloor }),
    ...(input.gatePassed === undefined ? {} : { gatePassed: input.gatePassed }),
    ...(input.emptyFindingsText === undefined ? {} : { emptyFindingsText: input.emptyFindingsText }),
    ...(input.sinceSha === undefined ? {} : { sinceSha: input.sinceSha }),
  };
  const core = stripInspectorMarkerSyntax(
    buildReviewBody(
      input.output,
      input.omittedFindings,
      input.reportParts,
      budget,
      input.seatCoverage,
      fixPromptContext,
      input.rerunBadge,
      renderOptions,
    ),
  );
  return `${roundMarker}\n\n${clampKeepingHead(core, budget)}\n\n${input.publicationMarker}`;
}

/**
 * Assemble the prepared DEGRADED publication body (spec §7.7 degraded
 * payload): the degraded chain body (own redaction choke point), stripped of
 * Inspector marker syntax and clamped so the trusted publication marker
 * stays intact.
 */
export function buildPreparedDegradedBody(input: {
  error: string;
  rawOutput: string;
  round: number;
  publicationMarker: string;
}): string {
  const roundMarker = `${DEGRADED_MARKER_PREFIX} round=${input.round} -->`;
  const core = stripInspectorMarkerSyntax(
    buildDegradedBody({ error: input.error, rawOutput: input.rawOutput, round: input.round }),
  );
  const reserve = roundMarker.length + input.publicationMarker.length + 4;
  const budget = REVIEW_BODY_LIMIT - reserve;
  return `${roundMarker}\n${clampKeepingHead(core, budget)}\n${input.publicationMarker}`;
}

/**
 * Parse the round number from a review comment body. Returns null when the
 * body does not start with a well-formed marker (malformed → treated as a
 * miss by planUpsert).
 */
export function parseReviewRound(body: string): number | null {
  const match = REVIEW_MARKER_RE.exec(body);
  return match ? Number(match[1]) : null;
}

/**
 * Minimal issues.listComments item shape the upsert scan needs. `user.type`
 * is how GitHub distinguishes app-authored comments ("Bot" — the identity
 * our installation posts as) from human ones ("User").
 */
export type ReviewComment = {
  id: number;
  body?: string | null;
  user?: { type?: string; login?: string } | null;
  /** The provider's `performed_via_github_app.id`, normalized from the raw REST
   *  response. It is the ONLY exact App fact GitHub states per comment; a login
   *  claim cannot override it. */
  performedViaGithubAppId?: number | null;
};

/**
 * Normalize one raw `issues.listComments` item. REST states the authoring App
 * as the snake_case `performed_via_github_app.id`; keeping it (instead of
 * dropping the field) is what lets an adoption prove the EXACT App rather than
 * trusting a bot login that another App can share.
 */
function normalizedComment(raw: ReviewComment | { performed_via_github_app?: { id?: unknown } | null }): ReviewComment {
  const stated = "performed_via_github_app" in raw ? raw.performed_via_github_app?.id : undefined;
  const comment = raw as ReviewComment;
  const appId = typeof stated === "number" ? stated : comment.performedViaGithubAppId;
  return {
    id: comment.id,
    body: comment.body,
    user: comment.user,
    ...(appId === undefined ? {} : { performedViaGithubAppId: appId }),
  };
}

/**
 * Find OUR review comment in an issues.listComments response (qc2 F-002):
 * the first BOT-AUTHORED comment whose body starts with the marker prefix.
 * Any PR participant can plant the marker text on a human account, and
 * GitHub refuses issues.updateComment on a foreign author's comment (403)
 * — so a marker comment is only a match when a bot account wrote it.
 * `excludeIds` skips comments already known dead (403/404 recovery replan).
 * Returns null when no eligible comment carries the marker.
 */
export function findReviewComment(
  comments: ReviewComment[],
  excludeIds?: ReadonlySet<number>,
): { id: number; body: string } | null {
  for (const comment of comments) {
    if (excludeIds?.has(comment.id)) continue;
    if (comment.user?.type !== "Bot") continue;
    if (comment.body?.startsWith(REVIEW_MARKER_PREFIX)) {
      return { id: comment.id, body: comment.body };
    }
  }
  return null;
}

export type UpsertPlan =
  | { action: "create"; round: 1 }
  | { action: "update"; commentId: number; round: number };

/**
 * Decide create vs update for the review comment (qc2 F-002):
 *   - no bot-authored marker comment → create with round=1;
 *   - bot marker comment with a well-formed round N → update that comment
 *     with round = N + 1;
 *   - marker comment with a MALFORMED round → treated as a miss: create a
 *     new comment with round=1;
 *   - `excludeIds` removes dead comments from the scan (recovery replan).
 */
export function planUpsert(comments: ReviewComment[], excludeIds?: ReadonlySet<number>): UpsertPlan {
  const existing = findReviewComment(comments, excludeIds);
  if (existing === null) return { action: "create", round: 1 };
  const round = parseReviewRound(existing.body);
  if (round === null) return { action: "create", round: 1 };
  return { action: "update", commentId: existing.id, round: round + 1 };
}


/**
 * Parse the round number from a degraded comment body. Returns null when the
 * body does not start with a well-formed degraded marker (malformed →
 * treated as a miss by planDegradedUpsert).
 */
export function parseDegradedRound(body: string): number | null {
  const match = DEGRADED_MARKER_RE.exec(body);
  return match ? Number(match[1]) : null;
}

/**
 * Find OUR degraded comment in an issues.listComments response: the first
 * BOT-AUTHORED comment whose body starts with the degraded marker prefix.
 * Same bot-authorship gate as findReviewComment (qc2 F-002) — a
 * human-planted marker is a miss. Real review-chain markers (`review:v1`)
 * are NOT matched: the chains never cross.
 */
export function findDegradedComment(
  comments: ReviewComment[],
  excludeIds?: ReadonlySet<number>,
): { id: number; body: string } | null {
  for (const comment of comments) {
    if (excludeIds?.has(comment.id)) continue;
    if (comment.user?.type !== "Bot") continue;
    if (comment.body?.startsWith(DEGRADED_MARKER_PREFIX)) {
      return { id: comment.id, body: comment.body };
    }
  }
  return null;
}

/**
 * Collect ALL bot-authored `review-degraded:v1` matches in an
 * issues.listComments response (Bugbot round-2 fix): the delete path must
 * clean every stale marker, not just the first — after a 403/404
 * miss-and-replan recovery the PR can carry TWO bot markers (a foreign
 * App's and ours). Same bot-authorship gate + prefix restriction as
 * findDegradedComment; real review-chain markers (`review:v1`) never match.
 */
export function findDegradedComments(
  comments: ReviewComment[],
  excludeIds?: ReadonlySet<number>,
): Array<{ id: number; body: string }> {
  const matches: Array<{ id: number; body: string }> = [];
  for (const comment of comments) {
    if (excludeIds?.has(comment.id)) continue;
    if (comment.user?.type !== "Bot") continue;
    if (comment.body?.startsWith(DEGRADED_MARKER_PREFIX)) {
      matches.push({ id: comment.id, body: comment.body });
    }
  }
  return matches;
}

/**
 * planUpsert-equivalent for the degraded chain, restricted to bodies
 * starting with the degraded prefix: create with round=1 on a miss (or a
 * malformed marker), update with round=N+1 on a hit.
 */
export function planDegradedUpsert(comments: ReviewComment[], excludeIds?: ReadonlySet<number>): UpsertPlan {
  const existing = findDegradedComment(comments, excludeIds);
  if (existing === null) return { action: "create", round: 1 };
  const round = parseDegradedRound(existing.body);
  if (round === null) return { action: "create", round: 1 };
  return { action: "update", commentId: existing.id, round: round + 1 };
}

/** Raw-excerpt budget for the degraded body (AL-1: ≤1000 chars, redacted). */
export const DEGRADED_EXCERPT_LIMIT = 1000;

export type DegradedBodyInput = {
  error: string;
  rawOutput: string;
  round: number;
};

/**
 * Assemble the degraded body (AL-1): hidden marker line (degraded round),
 * the fixed "Review degraded" headline, the parse error line, then the raw
 * excerpt behind a details collapse. BOTH the error line and the excerpt
 * are REDACTED FIRST (redactSecrets — the raw-string face, redact.ts) and
 * truncated AFTER, so a secret straddling the 1000-char cut is already gone
 * before the slice (a truncated-before-redact secret could evade the
 * patterns and leak a partial token). The code fence is sized past the
 * excerpt's longest backtick run — runner output routinely prints fenced
 * ```json blocks.
 */
export function buildDegradedBody(input: DegradedBodyInput): string {
  const marker = `${DEGRADED_MARKER_PREFIX} round=${input.round} -->`;
  const error = truncateSummary(redactSecrets(input.error));
  const redacted = redactSecrets(input.rawOutput);
  const excerpt =
    redacted.length <= DEGRADED_EXCERPT_LIMIT
      ? redacted
      : `${redacted.slice(0, DEGRADED_EXCERPT_LIMIT - 1)}…`;
  const longestRun = Math.max(0, ...[...excerpt.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${marker}
**Review degraded: output failed schema validation**

${error}

<details>
<summary>Raw output excerpt (redacted, ≤${DEGRADED_EXCERPT_LIMIT} chars)</summary>

${fence}
${excerpt}
${fence}

</details>`;
}

export type CommenterEnv = { APP_ID: string; PRIVATE_KEY: string };

/**
 * The transport shape the bounded-fetch seam accepts. Deliberately narrower
 * than `typeof fetch`: bun's global also declares a `preconnect` property,
 * and a runner-supplied wrapper is a plain callable. The runtime global
 * fetch satisfies this shape, so callers pass it unchanged.
 */
export type CommenterFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Construction options for `createReviewCommenter`. `fetchImpl` is the
 * per-request transport seam (spec §7.11.1): the caller wraps every request
 * with its own abort/timeout bound and the instance routes ALL traffic
 * through it. The connection is threaded explicitly rather than left to a
 * mutation of the global fetch, because a Worker isolates one module-level
 * binding per isolate — module state is not a safe place for per-run state.
 */
export type ReviewCommenterOptions = {
  db?: D1Like;
  nowMs?: () => number;
  fetchImpl?: CommenterFetch;
  authSeam?: AuthSeam;
  checksUpdateBudgetMs?: number;
  deploymentMode?: DeploymentMode;
};

/** One `createAppAuth` construction, as observed through `authSeam`. */
export type AuthConstruction = { appId: string };
/**
 * Whether a mint failure says the requested repository NAME is not this
 * installation's any more (a rename). GitHub answers 404 or 422 depending on
 * the endpoint's validation path, and the status can sit on the error, on its
 * `response`, or only in the message once a transport re-wraps it — all three
 * are read, because a guard that recognises only one of them silently disables
 * the fallback (the failure mode this helper exists to end).
 */
export function isNameRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== "object" || current === null) return false;
    for (const holder of [current, "response" in current ? current.response : undefined]) {
      if (typeof holder !== "object" || holder === null || !("status" in holder)) continue;
      if (holder.status === 404 || holder.status === 422) return true;
    }
    if ("message" in current && typeof current.message === "string" && /repository not found|\bnot found\b/i.test(current.message)) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/** One minted installation grant, as observed through `authSeam`. */
export type AuthMint = {
  installationId: number;
  repo: string;
  purpose: TokenPurpose;
  permissions: Record<string, string>;
  installationWide?: boolean;
};
/** Records the credential construction/mint seam (test-only; see `authSeam`). */
export type AuthSeam = { constructed: AuthConstruction[]; minted: AuthMint[] };


export type TokenPurpose = "sandbox-read" | "review-write";

export type InstallationTokenGrant = {
  token: string;
  permissions: Record<string, string>;
  repositoryIds?: number[];
  repositoryNames?: string[];
  repositorySelection?: string;
};

export type TokenInput = { scope: Scope; purpose: TokenPurpose };

/**
 * Explicit requested permission set for the sandbox read grant (spec §7.6,
 * QC P67-QC-001): `contents` + `metadata` for the clone, and
 * `pull_requests: read` because the shipped §7.7 step-2 diff step runs
 * `gh pr diff` with EXACTLY this token and that endpoint is authorized by
 * the pull-requests permission. Read-only and repository-scoped as before —
 * no write capability is added, and `assertSandboxGrant` still rejects any
 * returned value that is not `read`.
 */
export const SANDBOX_READ_PERMISSIONS: Record<string, string> = {
  contents: "read",
  metadata: "read",
  pull_requests: "read",
};
/**
 * Explicit requested permission set for Worker review writes. Adds
 * `checks: "write"` here (spec §7.6/§7.12): Check runs ride the SAME
 * purpose-scoped, repository-scoped credential as the comment, degraded and
 * line-comment chains, so the pipeline keeps exactly one `createAppAuth`
 * construction point, one mint path and one token client. auth-app's cache is
 * keyed by installation/repository/permissions, so this widened set simply
 * becomes a distinct cache entry from the sandbox read grant — the two purpose
 * families still never cross-reuse a token.
 */
export const REVIEW_WRITE_PERMISSIONS: Record<string, string> = {
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  issues: "write",
  checks: "write",
};

function permissionsFor(purpose: TokenPurpose): Record<string, string> {
  return purpose === "sandbox-read" ? { ...SANDBOX_READ_PERMISSIONS } : { ...REVIEW_WRITE_PERMISSIONS };
}

/**
 * Returned-capability assertion for the sandbox read grant (spec §7.6 /
 * RL-6): nonempty token, contents+metadata+pull_requests read (the three the
 * sandbox path actually exercises — clone and `gh pr diff`), EVERY other
 * returned permission read-only, `repositorySelection === "selected"`, and
 * exactly one returned repository equal to the requested one. A missing
 * repository list/selection or any broader grant fails closed — throws, so
 * a token that could not run the shipped diff step is rejected HERE rather
 * than failing later inside the container.
 */
export function assertSandboxGrant(grant: InstallationTokenGrant, expectedRepo: string): void {
  if (typeof grant.token !== "string" || grant.token.length === 0) {
    throw new Error("sandbox grant rejected: empty token");
  }
  const permissions = grant.permissions ?? {};
  if (
    permissions.contents !== "read" ||
    permissions.metadata !== "read" ||
    permissions.pull_requests !== "read"
  ) {
    throw new Error("sandbox grant rejected: contents/metadata/pull_requests must be returned read");
  }
  for (const [name, value] of Object.entries(permissions)) {
    if (name === "contents" || name === "metadata") continue;
    if (value !== "read") {
      throw new Error(`sandbox grant rejected: returned permission ${name} is not read-only`);
    }
  }
  if (grant.repositorySelection !== "selected") {
    throw new Error(`sandbox grant rejected: repositorySelection must be "selected", got ${JSON.stringify(grant.repositorySelection ?? null)}`);
  }
  const names = grant.repositoryNames ?? [];
  if (names.length !== 1 || names[0] !== expectedRepo) {
    throw new Error(`sandbox grant rejected: exactly one returned repository equal to ${JSON.stringify(expectedRepo)} is required, got ${JSON.stringify(names)}`);
  }
}

/** Coordinates for one PR's marker-comment scans (plan faces + prepared sends). */
export type CommenterTargetInput = {
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
};

/**
 * The recovery send's certificate binding (§5 steps 4–6): the head, target
 * shape and the ONE operation this send may perform. Absent on an ordinary
 * first send, whose pre-send rules are unchanged.
 */
export type AuthorizedDispatch = {
  operation: "create" | "update";
  /** The certificate's evidence digest; the send's fence re-checks it. */
  evidenceDigest: string;
  /** SHA-256 of the target body the certificate observed (null: absent). */
  targetBodySha256: string | null;
};

/**
 * Prepared-publication send input (§7.7 step 8): the EXACT body was
 * durably staged before this call; `targetCommentId`/`round` come from the
 * pre-staging plan. The send validates the target's expected previous version
 * (or an already-matching exact body) and publishes the prepared body
 * verbatim — a newer publication is never overwritten.
 */
export type PostPreparedReviewInput = CommenterTargetInput & {
  headSha: string;
  round: number;
  targetCommentId: number | null;
  body: string;
  publicationId: string;
  notAfterMs?: number;
  attemptId?: string;
  journalClaim?: Lease;
  /** Exact App identity of the sender, for verifying a no-mutation adoption. */
  githubAppId?: number;
  appLogin?: string;
  /** Recovery sends bind the certified operation and re-verify head/target. */
  authorizedDispatch?: AuthorizedDispatch;
};

export type PostPreparedDegradedInput = CommenterTargetInput & {
  appId: string;
  headSha: string;
  round: number;
  targetCommentId: number | null;
  body: string;
  publicationId: string;
  notAfterMs?: number;
  attemptId?: string;
  journalClaim?: Lease;
  /** Exact App identity of the sender, for verifying a no-mutation adoption. */
  githubAppId?: number;
  appLogin?: string;
  /** Recovery sends bind the certified operation and re-verify head/target. */
  authorizedDispatch?: AuthorizedDispatch;
};

/**
 * Exact-publication observation request (recovery architecture §5 step 3):
 * the whole identity comes from the durable payload, so the caller can never
 * substitute a fresh body or a different target.
 */
export type ObservePublicationInput = CommenterTargetInput & {
  githubAppId: number;
  publicationId: string;
  headSha: string;
  kind: "review" | "degraded";
  round: number;
  targetCommentId: number | null;
  body: string;
  bodySha256: string;
  deadlineMs?: number;
  /**
   * A certificate authorized a CREATE for this publication: its unique exact
   * body at a NEW comment id is the authorized publication, not a conflict.
   */
  authorizedCreate?: boolean;
};

export type ReviewCommenter = {
  getInstallationToken(input: TokenInput): Promise<InstallationTokenGrant>;
  planReviewUpsert(input: CommenterTargetInput): Promise<UpsertPlan>;
  planDegradedUpsert(input: CommenterTargetInput): Promise<UpsertPlan>;
  postPreparedReview(input: PostPreparedReviewInput): Promise<{ commentId: number }>;
  postPreparedDegraded(input: PostPreparedDegradedInput): Promise<{ posted: boolean; commentId: number | null }>;
  recoverLineComments(input: PostPreparedLineCommentsInput): Promise<PostedLineComments>;
  deleteDegradedComment(input: PostDegradedInput): Promise<DegradedDeleteOutcome>;
  postLineComments(input: PostPreparedLineCommentsInput): Promise<PostedLineComments>;
  listDiscussion(input: ListDiscussionInput): Promise<Discussion>;
  observePublication?(input: ObservePublicationInput): Promise<PublicationObservation>;
  discoverThread?(input: { scope: Scope; intent: LineIntent; reviewId: number | null }): Promise<DiscoveryResult>;
  resolveFindingThread?(input: {
    scope: Scope;
    associationId: string;
    verified: VerifiedResolution;
  }): Promise<ResolveOutcome>;
  checks?: ChecksAdapter;
  getAppIdentity?(): Promise<{ githubAppId: number; slug: string } | null>;
  getCiStatus?(input: {
    scope: Scope;
    headSha: string;
    githubAppId?: number;
    timeoutMs?: number;
  }): Promise<CiStatus>;
};
/**
 * Structural auth surface for the createAppAuth strategy. `AuthInterface` is
 * not exported by @octokit/auth-app, so the surface is named here; the real
 * strategy is assignable (same pattern as the deleted worker/diff.ts
 * AppAuth). With a factory the call resolves to the factory's
 * return (the octokit); without one it resolves to the installation access
 * grant — auth-app 8.3.0 maps the response's `permissions`,
 * `repository_selection` and `repositories[].id/name` into `permissions`,
 * `repositorySelection`, `repositoryIds`/`repositoryNames` (spec §7.6), and
 * its token cache is keyed by installation/repository/permissions.
 */
export type AppAuthStrategy = {
  (options: { type: "app" }): Promise<{ token: string }>;
  (options: {
    type: "installation";
    installationId: number;
    repositoryNames?: string[];
    permissions?: Record<string, string>;
  }): Promise<InstallationTokenGrant>;
  <T>(options: { type: "installation"; installationId: number; factory: (options: unknown) => T }): Promise<T>;
};

/**
 * Minimal octokit surface `postReview` consumes: `paginate` (from
 * plugin-paginate-rest, bundled with @octokit/rest) plus the three Issues
 * comments methods. The real Octokit satisfies this structurally at
 * runtime; the cast at the call site bridges plugin-paginate-rest's
 * overloaded types to this minimal interface (SG-001 mock seam).
 */
export type PostOctokit = {
  paginate: (route: unknown, parameters: Record<string, unknown>) => Promise<ReviewComment[]>;
  rest: {
    issues: {
      listComments: (parameters: Record<string, unknown>) => Promise<{ data: ReviewComment[] }>;
      getComment?: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      updateComment: (parameters: Record<string, unknown>) => Promise<unknown>;
      createComment: (parameters: Record<string, unknown>) => Promise<unknown>;
      deleteComment?: (parameters: Record<string, unknown>) => Promise<unknown>;
    };
    pulls?: {
      get?: (parameters: Record<string, unknown>) => Promise<{ data?: { head?: { sha?: unknown } } }>;
      createReview?: (parameters: Record<string, unknown>) => Promise<unknown>;
      listReviews?: (parameters: Record<string, unknown>) => Promise<unknown>;
      listCommentsForReview?: (
        parameters: Record<string, unknown>,
      ) => Promise<{ data: Array<{ id?: unknown; path?: unknown; line?: unknown }> }>;
    };
  };
};

type CommentTarget = { owner: string; repo: string; prNumber: number };

async function scanCommentsWithOctokit(octokit: PostOctokit, target: CommentTarget, surface: "review" | "degraded"): Promise<ReviewComment[]> {
  const issues = octokit.rest?.issues;
  if (!issues?.listComments || !issues?.updateComment || !issues?.createComment || typeof octokit.paginate !== "function") {
    throw new Error(
      `octokit is missing rest.issues comment methods / paginate — cannot upsert the ${surface} comment; check the injected auth surface`,
    );
  }
  const comments = await octokit.paginate(issues.listComments, {
    owner: target.owner,
    repo: target.repo,
    issue_number: target.prNumber,
    per_page: 100,
  });
  return comments.map(normalizedComment);
}

/**
 * Pre-staging plan read against a caller-provided octokit (§7.7):
 * the same bot-marker scan the upsert used, exported for the consumer to
 * compute round/targetCommentId BEFORE staging the exact prepared body.
 * Read-only — no mutation.
 */
export async function planReviewUpsertWithOctokit(octokit: PostOctokit, input: CommenterTargetInput): Promise<UpsertPlan> {
  const comments = await scanCommentsWithOctokit(octokit, input, "review");
  return planUpsert(comments);
}

/** planReviewUpsertWithOctokit for the degraded chain (independent marker family). */
export async function planDegradedUpsertWithOctokit(octokit: PostOctokit, input: CommenterTargetInput): Promise<UpsertPlan> {
  const comments = await scanCommentsWithOctokit(octokit, input, "degraded");
  return planDegradedUpsert(comments);
}

/**
 * A definitive rejection BEFORE any request left the Worker (spec §7.7
 * "A known definitive rejection before any successful/unknown send is
 * failed, not published"). Thrown by the prepared-send surfaces when the
 * target no longer shows its expected previous version, a foreign marker
 * appeared after the plan, the client surface cannot publish at all, or the
 * action's PUBLICATION lease is held by another holder or lapsed at dispatch
 * (§7.9) — cases where the honest durable state is `failed`, NOT the
 * post-attempt `unknown`. Any error that may have reached GitHub (transport
 * throw, a create response without an id) deliberately stays a plain Error so
 * it keeps mapping to `unknown`.
 */
export class PreparedSendRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreparedSendRejected";
  }
}

/**
 * The attempt's frozen deadline passed BEFORE a GitHub mutation started. No
 * request left the Worker, so this is a typed wall-clock stop — never the
 * post-attempt `unknown` of a lost reply (the caller maps it accordingly).
 */
export class PublicationDeadlineSpent extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicationDeadlineSpent";
  }
}

function guardMutations<T extends { createComment: unknown; updateComment: unknown }>(
  issues: T,
  notAfterMs: number | undefined,
  fence: PublicationFence | undefined,
): T {
  if (notAfterMs === undefined && fence === undefined) return issues;
  const atDispatch = async (verb: string): Promise<void> => {
    if (fence !== undefined && !(await fence.verify())) {
      throw new PublicationAuthorityUnavailable(
        `${verb}: the publication lease ${fence.actionKey} is no longer held by this sender — nothing was sent`,
      );
    }
    if (notAfterMs !== undefined) {
      const lateMs = Date.now() - notAfterMs;
      if (lateMs >= 0) {
        throw new PublicationDeadlineSpent(
          `${verb}: the attempt's frozen deadline passed ${lateMs}ms ago — nothing was sent`,
        );
      }
    }
  };
  return {
    ...issues,
    createComment: async (...args: never[]) => {
      await atDispatch("create comment");
      return (issues.createComment as (...inner: never[]) => unknown)(...args);
    },
    updateComment: async (...args: never[]) => {
      await atDispatch("update comment");
      return (issues.updateComment as (...inner: never[]) => unknown)(...args);
    },
  } as T;
}

/**
 * The publication authority of one comment send (spec §7.9/§7.7), bound to the
 * store the send proves it against. Two shapes, because an App with no Checks
 * surface has no `review_checks` row to key a per-action lease on:
 *
 *   - `lease`: the send takes the publication lease of its ACTION for the Check
 *     attempt, and releases it on settlement;
 *   - `journal`: the caller's §7.7 journal claim (`review_publications`) is the
 *     fence — verified at dispatch, never released here (the caller persists
 *     the proof and releases).
 *
 * There is no third shape. A send that cannot present one is refused.
 */
export type PublicationSendGuard =
  | { kind: "lease"; db: D1Like; nowMs: () => number; attemptId: string }
  | {
      kind: "journal";
      db: D1Like;
      nowMs: () => number;
      publicationId: string;
      claim: Lease;
      /** Recovery sends: the certificate whose live authorization this fence re-checks. */
      evidenceDigest?: string;
    };

/**
 * NO authority was available for this send: another holder owns the action, or
 * the lease could not be read. Nothing was sent, and nothing is known to be
 * wrong with the prepared target either — so a recovery lane must leave the
 * publication due (never record a definitive failure) and a caller that hands
 * the send to another lane must not commit its own outcome.
 */
export class PublicationAuthorityUnavailable extends PreparedSendRejected {}

/**
 * The authorized recovery send found state its certificate no longer
 * describes: the PR head moved, the target appeared or vanished since
 * certification, or the update was refused 403/404. The operation is never
 * swapped under the same certificate (no create fallback for a certified
 * update), so the caller returns the row to discovery, which re-observes
 * before any new send is authorized.
 */
export class PublicationDispatchDrift extends PreparedSendRejected {
  /**
   * Whether a request reached GitHub before the drift was proven. A refused
   * update (403/404) did; a head/target/operation check did not, so its
   * dispatch fact is `zero-dispatch`, never `possibly-sent`.
   */
  readonly dispatched: boolean;

  /**
   * The HTTP status that refused the dispatch, or undefined for a drift proven
   * before any request left the Worker. Carried so the generic dispatch-fact
   * classifier reads the completed exchange off the error itself.
   */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "PublicationDispatchDrift";
    this.status = status;
    this.dispatched = status !== undefined;
  }
}

/** The HTTP status carried by `error`, its `response`, or its `cause` chain. */
function httpStatusOfError(error: unknown): number | null {
  let status: number | null = null;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && status === null; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    for (const holder of [current, "response" in current ? current.response : undefined]) {
      if (typeof holder !== "object" || holder === null || !("status" in holder)) continue;
      const value: unknown = holder.status;
      if (typeof value === "number") {
        status = value;
        break;
      }
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return status;
}

/**
 * A completed HTTP 422 from `pulls.createReview` is GitHub's atomic validation
 * rejection: no review (and therefore no line comment) was created, so the
 * whole batch is deterministically refused rather than possibly-sent.
 */
export function isDeterministicReviewValidationRejection(error: unknown): boolean {
  return httpStatusOfError(error) === 422;
}

/**
 * Whether a line-comment send failure is a definitive refusal (typed pre-send
 * stop or deterministic 422) rather than an ambiguous unknown send. Callers
 * classify `outcome = "refused"` on true; only the deterministic 422 path also
 * retires the batch terminally.
 */
export function isLineCommentSendRefusal(error: unknown): boolean {
  return (
    error instanceof PreparedSendRejected ||
    error instanceof PublicationDeadlineSpent ||
    isDeterministicReviewValidationRejection(error)
  );
}

/**
 * The dispatch fact one send attempt durably proved (recovery architecture
 * §3.2). Only a response the Worker RECEIVED (any status, a 502 included)
 * proves a completed exchange: quiescent, but still no statement about whether
 * the comment exists. Every other failure is `possibly-sent`. An error NAME is
 * not an explicit per-request termination proof, so no failed send is
 * classified `timeout` (that state is reserved for a future transport-level
 * proof bound to the request); guessing here would re-open blind resends.
 */
export function dispatchFactOfSendFailure(
  error: unknown,
): { state: PublicationDispatchState; evidence: string } {
  const message = error instanceof Error ? error.message : String(error);
  const status = httpStatusOfError(error);
  if (status !== null) return { state: "completed", evidence: `HTTP ${status}: ${message}` };
  return { state: "possibly-sent", evidence: `no completed exchange observed: ${message}` };
}

/**
 * Build a send's authority from what the caller presents (spec §7.9/§7.7).
 * THE rule every prepared send uses, exported so a test drives the real one:
 * a named Check attempt wins (its per-action lease), else the caller's journal
 * claim, else a refusal — absence of a Check handle is not authority.
 */
/** A no-mutation adoption that cannot be attributed: nothing is sent and the
 *  caller must rediscover rather than record a proof. */
function adoptionUnverifiable(publicationId: string): PublicationAuthorityUnavailable {
  return new PublicationAuthorityUnavailable(
    `an existing comment already carries this publication body but its exact App/marker/target identity cannot be verified — nothing was sent; rediscovery is required (publication ${publicationId})`,
  );
}

export function publicationSendGuard(
  db: D1Like | undefined,
  nowMs: () => number,
  input: {
    publicationId: string;
    attemptId?: string;
    journalClaim?: Lease;
    authorizedDispatch?: AuthorizedDispatch;
  },
): PublicationSendGuard {
  if (db === undefined) {
    throw new PreparedSendRejected(
      `the publication authority of ${input.publicationId} cannot be read — this commenter was built without the journal store; nothing was sent`,
    );
  }
  if (input.attemptId !== undefined) {
    return { kind: "lease", db, nowMs, attemptId: input.attemptId };
  }
  if (input.journalClaim !== undefined) {
    const evidenceDigest = input.authorizedDispatch?.evidenceDigest;
    return {
      kind: "journal",
      db,
      nowMs,
      publicationId: input.publicationId,
      claim: input.journalClaim,
      ...(evidenceDigest === undefined ? {} : { evidenceDigest }),
    };
  }
  throw new PreparedSendRejected(
    `no publication authority for ${input.publicationId}: neither a Check attempt nor a journal claim was supplied — nothing was sent`,
  );
}

function journalClaimFence(
  guard: Extract<PublicationSendGuard, { kind: "journal" }>,
  actionKey: string,
): PublicationFence {
  return {
    actionKey,
    async verify() {
      try {
        const row = await guard.db
          .prepare(
            `SELECT holder, lease_epoch, lease_until_ms, recovery_action, action_evidence_digest
               FROM review_publications WHERE id = ?`,
          )
          .bind(guard.publicationId)
          .first<{
            holder: string | null;
            lease_epoch: number;
            lease_until_ms: number | null;
            recovery_action: string;
            action_evidence_digest: string | null;
          }>();
        return (
          row !== null &&
          row.holder === guard.claim.holder &&
          row.lease_epoch === guard.claim.epoch &&
          row.lease_until_ms === guard.claim.untilMs &&
          guard.nowMs() < guard.claim.untilMs &&
          // A recovery send is authorized by its certificate, not by the lease
          // alone: a refund, a drift rediscovery or a rollback that moved the
          // action must stop the dispatch here.
          (guard.evidenceDigest === undefined ||
            (row.recovery_action === "sending" && row.action_evidence_digest === guard.evidenceDigest))
        );
      } catch {
        return false;
      }
    },
    async release() {
      return false;
    },
  };
}

async function underPublicationFence<T>(
  guard: PublicationSendGuard | undefined,
  actionKey: string,
  run: (fence: PublicationFence | undefined) => Promise<T>,
): Promise<T> {
  if (guard === undefined) return run(undefined);
  if (guard.kind === "journal") return run(journalClaimFence(guard, actionKey));
  const opened = await openPublicationFence(
    { db: guard.db, nowMs: guard.nowMs },
    { attemptId: guard.attemptId, actionKey, holder: `send:${actionKey}` },
  );
  if ("reason" in opened) throw new PublicationAuthorityUnavailable(`${opened.reason} — nothing was sent`);
  try {
    return await run(opened.fence);
  } finally {
    await opened.fence.release();
  }
}

/**
 * Whether an existing comment that already carries the EXACT prepared body may
 * be ADOPTED without a mutation (§5 step 5: "the existing adapter may adopt an
 * already-exact body and return its id without mutation"). Adoption is a
 * publication claim, so it needs the exact App provenance, the publication
 * marker's identity, the staged target and the byte-identical body. Only when
 * every one verifies is the id trustworthy; an unverifiable match is refused so
 * the caller returns to discovery instead of recording a proof it cannot
 * attribute.
 */
function adoptionIsVerifiable(
  comment: ReviewComment,
  input: {
    body: string;
    publicationId: string;
    headSha: string;
    kind: "review" | "degraded";
    /** The staged target, or null for a create plan (no target to match). */
    targetCommentId: number | null;
    githubAppId?: number | undefined;
    appLogin?: string | undefined;
  },
): boolean {
  if (comment.body !== input.body) return false;
  if (input.targetCommentId !== null && comment.id !== input.targetCommentId) return false;
  const marker = parsePublicationMarker(comment.body);
  if (
    marker === null ||
    marker.publicationId !== input.publicationId ||
    marker.headSha !== input.headSha ||
    marker.kind !== input.kind
  ) {
    return false;
  }
  const statedAppId = comment.performedViaGithubAppId;
  if (typeof statedAppId === "number") {
    // The provider stated the authoring App: a matching login never rescues a
    // different App id (another App can share a bot login pattern).
    return input.githubAppId !== undefined && statedAppId === input.githubAppId;
  }
  const login = comment.user?.login;
  if (input.appLogin !== undefined && typeof login === "string") return login === input.appLogin;
  // Neither an App id nor the App login is known for this comment: the body may
  // have been copied by a human or another App, so it is not this publication.
  return false;
}

/**
 * Publish the EXACT prepared review body against a caller-provided octokit
 * (§7.7 step 8). Before sending, the target is RE-READ and must
 * show its expected previous version — or an already-matching exact
 * marker/body (the response-lost replay case, adopted without mutation):
 *   - update plan: the target comment must still be bot-authored with the
 *     expected round (= prepared round - 1). Deleted → create fallback with
 *     the SAME prepared body (the round never increments on retry). Changed
 *     (newer round / replaced body) → definitive rejection (`PreparedSendRejected`)
 *     — a newer publication is never overwritten by an older send.
 *   - create plan: a bot review-marker comment appearing between plan and
 *     send is adopted only when it already carries the exact prepared body;
 *     any other marker is a definitive rejection.
 * The send publishes the prepared body VERBATIM; a create response without
 * an id is an unprovable publication and throws a plain Error (a request
 * WAS sent — the caller must treat it as unknown, never as not-sent).
 */
export async function postPreparedReviewWithOctokit(
  octokit: PostOctokit,
  input: PostPreparedReviewInput,
  guard?: PublicationSendGuard,
): Promise<{ commentId: number }> {
  return underPublicationFence(guard, `comment:${input.publicationId}`, (fence) =>
    publishPreparedReview(octokit, input, fence),
  );
}

/**
 * Re-read the PR head immediately before an AUTHORIZED recovery dispatch
 * (§5 step 6). A send certified for one head must never land on another: a
 * moved head is drift, and an unreadable head cannot prove agreement.
 */
async function verifyAuthorizedHead(
  octokit: PostOctokit,
  input: { owner: string; repo: string; prNumber: number; headSha: string; publicationId: string },
): Promise<void> {
  const read = octokit.rest?.pulls?.get;
  const unverifiable = `the PR head of ${input.owner}/${input.repo}#${input.prNumber} cannot be re-read — a recovery send is never dispatched without it (publication ${input.publicationId}); nothing was sent`;
  if (read === undefined) throw new PublicationDispatchDrift(unverifiable);
  let head: unknown;
  try {
    const { data } = await read({ owner: input.owner, repo: input.repo, pull_number: input.prNumber });
    head = data?.head?.sha;
  } catch {
    throw new PublicationDispatchDrift(unverifiable);
  }
  if (head !== input.headSha) {
    throw new PublicationDispatchDrift(
      `the PR head moved since publication ${input.publicationId} was certified (${typeof head === "string" ? head : "unreadable"} != ${input.headSha}) — nothing was sent; rediscovery is required`,
    );
  }
}

/**
 * Classification of EVERY comment the sender just scanned, before any claim
 * (recovery §5 step 6, mirroring the observer's own candidate facts): the
 * exact-body copies, the conflicts the certificate promised absent (this
 * publication id at another id, or a newer round — from ANY author, so a
 * copied marker is not filtered out by `user.type`), and the other family
 * markers that the first-send spec refuses.
 */
export type PreparedCandidateSet = {
  exact: ReviewComment[];
  conflicts: ReviewComment[];
  foreignMarkers: ReviewComment[];
};

export function classifyPreparedCandidates(
  comments: ReviewComment[],
  input: {
    body: string;
    publicationId: string;
    round: number;
    roundOf: (body: string | null | undefined) => number | null;
  },
): PreparedCandidateSet {
  const family = comments.filter((comment) => input.roundOf(comment.body) !== null);
  const exact = comments.filter((comment) => comment.body === input.body);
  const conflicts = comments.filter((comment) => {
    if (comment.body === input.body) return false;
    const marker = parsePublicationMarker(comment.body);
    return marker?.publicationId === input.publicationId || (input.roundOf(comment.body) ?? 0) > input.round;
  });
  const conflicting = new Set(conflicts.map((comment) => comment.id));
  const exactIds = new Set(exact.map((comment) => comment.id));
  const foreignMarkers = family.filter(
    (comment) => comment.user?.type === "Bot" && !conflicting.has(comment.id) && !exactIds.has(comment.id),
  );
  return { exact, conflicts, foreignMarkers };
}

async function publishPreparedReview(
  octokit: PostOctokit,
  input: PostPreparedReviewInput,
  fence: PublicationFence | undefined,
): Promise<{ commentId: number }> {
  const surface = octokit.rest?.issues;
  if (!surface?.listComments || !surface?.updateComment || !surface?.createComment || typeof octokit.paginate !== "function") {
    throw new PreparedSendRejected(
      "octokit is missing rest.issues comment methods / paginate — cannot publish the prepared review; check the injected auth surface",
    );
  }
  const authorized = input.authorizedDispatch;
  const comments = await scanCommentsWithOctokit(octokit, input, "review");
  // The head is re-read AFTER the scan: the certificate must still describe the
  // PR the scan just saw, not the PR it described a moment earlier.
  if (authorized !== undefined) await verifyAuthorizedHead(octokit, input);
  const issues = guardMutations(surface, input.notAfterMs, fence);
  const parsedRound = (body: string | null | undefined): number | null =>
    body ? parseReviewRound(body) : null;
  // A2: classify EVERY candidate before the target branch runs, so the exact
  // branch, the update branch and the create branch all claim under the same
  // uniqueness/conflict decision. A1: any author counts, never only `Bot`.
  const candidates = classifyPreparedCandidates(comments, {
    body: input.body,
    publicationId: input.publicationId,
    round: input.round,
    roundOf: parsedRound,
  });
  const target = input.targetCommentId === null ? undefined : comments.find((c) => c.id === input.targetCommentId);
  // A certified conflict is DRIFT (rediscovery under a fresh certificate), not
  // a definitive rejection of the publication itself.
  const refuse = (message: string): never => {
    throw authorized === undefined ? new PreparedSendRejected(message) : new PublicationDispatchDrift(message);
  };
  if (candidates.exact.length > 1) {
    refuse(
      `comments ${candidates.exact.map((c) => c.id).join(", ")} all carry this exact prepared body — refusing to claim one of a duplicate publication (publication ${input.publicationId})`,
    );
  }
  if (target !== undefined && candidates.exact.length === 1 && candidates.exact[0]!.id !== target.id) {
    refuse(
      `comment ${candidates.exact[0]!.id} already carries this exact prepared body while target ${target.id} differs — refusing to claim either (publication ${input.publicationId})`,
    );
  }
  if (candidates.conflicts.length > 0) {
    refuse(
      `comment ${candidates.conflicts[0]!.id} carries this publication id or a newer round than ${input.round} — refusing to publish over it (publication ${input.publicationId})`,
    );
  }
  // The first-send spec refuses ANY other family marker; a certified send only
  // refuses the conflicts the certificate itself promised absent.
  const createOrAdopt = async (): Promise<{ commentId: number }> => {
    if (authorized === undefined && candidates.foreignMarkers.length > 0) {
      refuse(
        `a bot review marker (comment ${candidates.foreignMarkers[0]!.id}) appeared after the pre-staging plan — refusing to create a second publication (spec §7.7)`,
      );
    }
    if (candidates.exact.length === 1) {
      const marker = candidates.exact[0]!;
      if (!adoptionIsVerifiable(marker, { ...input, kind: "review", targetCommentId: null })) {
        throw adoptionUnverifiable(input.publicationId);
      }
      return { commentId: marker.id };
    }
    return createPreparedComment(issues, input);
  };

  if (target !== undefined) {
    if (target.body === input.body) {
      if (!adoptionIsVerifiable(target, { ...input, kind: "review" })) throw adoptionUnverifiable(input.publicationId);
      return { commentId: target.id };
    }
    if (authorized?.operation === "create") {
      throw new PublicationDispatchDrift(
        `certified create found comment ${target.id} at the target since certification (publication ${input.publicationId}) — the certified state moved; nothing was sent`,
      );
    }
    if (target.user?.type !== "Bot" || parsedRound(target.body) !== input.round - 1) {
      throw new PreparedSendRejected(
        `prepared review target ${input.targetCommentId} no longer shows its expected previous version (round ${input.round - 1}) — refusing to overwrite (spec §7.7)`,
      );
    }
    if (authorized !== undefined) {
      // A1: the certificate binds the target's App, content and the marker set
      // it certified. A same-round rewrite, a foreign App at the target or a
      // conflicting marker since then means this send would write over a state
      // nobody certified.
      const statedAppId = target.performedViaGithubAppId;
      const ours =
        typeof statedAppId === "number"
          ? input.githubAppId !== undefined && statedAppId === input.githubAppId
          : typeof target.user?.login === "string" && input.appLogin !== undefined && target.user.login === input.appLogin;
      if (!ours) {
        throw new PublicationDispatchDrift(
          `certified update target ${target.id} is not provably authored by this App (publication ${input.publicationId}) — nothing was sent; rediscovery is required`,
        );
      }
      const expectedTarget = authorized.targetBodySha256;
      if (typeof expectedTarget !== "string" || (await sha256Hex(target.body ?? "")) !== expectedTarget) {
        throw new PublicationDispatchDrift(
          `certified update target ${target.id} carries a different body than the one the certificate observed (publication ${input.publicationId}) — nothing was sent; rediscovery is required`,
        );
      }
    }
    try {
      await issues.updateComment({
        owner: input.owner,
        repo: input.repo,
        comment_id: target.id,
        body: input.body,
      });
      return { commentId: target.id };
    } catch (err) {
      if (classifyGithubRateLimit(err) !== null) throw err;
      const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
      if (status === 404 || status === 403) {
        // A certified update may never become a create: the refusal proves the
        // target changed or left our control after certification.
        if (authorized?.operation === "update") {
          throw new PublicationDispatchDrift(
            `certified update of comment ${target.id} was refused (HTTP ${status}) — a recovery certificate never falls back to a create (publication ${input.publicationId}); nothing was written`,
            status,
          );
        }
        return createPreparedComment(issues, input);
      }
      throw err;
    }
  }
  if (authorized?.operation === "update") {
    throw new PublicationDispatchDrift(
      `certified update target ${input.targetCommentId} is gone from the PR — the certificate authorized an update, never a create (publication ${input.publicationId}); nothing was sent`,
    );
  }
  return createOrAdopt();
}

async function createPreparedComment(
  issues: NonNullable<PostOctokit["rest"]>["issues"],
  input: PostPreparedReviewInput,
): Promise<{ commentId: number }> {
  const created = (await issues.createComment({
    owner: input.owner,
    repo: input.repo,
    issue_number: input.prNumber,
    body: input.body,
  })) as { data?: { id?: unknown } } | undefined;
  const id = created?.data?.id;
  if (typeof id !== "number") {
    throw new Error(
      "review comment create response carries no comment id — refusing to claim an unprovable publication (spec §7.7 step 8)",
    );
  }
  return { commentId: id };
}

/**
 * Publish the EXACT prepared degraded body (§7.7 degraded payload).
 * Same target-version mechanics as the review chain; the degraded chain is
 * best-effort at the consumer, so a missing create-response id degrades to
 * `commentId: null` instead of throwing.
 */
export async function postPreparedDegradedWithOctokit(
  octokit: PostOctokit,
  input: PostPreparedDegradedInput,
  guard?: PublicationSendGuard,
): Promise<{ posted: boolean; commentId: number | null }> {
  return underPublicationFence(guard, `comment:${input.publicationId}`, (fence) =>
    publishPreparedDegraded(octokit, input, fence),
  );
}

async function publishPreparedDegraded(
  octokit: PostOctokit,
  input: PostPreparedDegradedInput,
  fence: PublicationFence | undefined,
): Promise<{ posted: boolean; commentId: number | null }> {
  const surface = octokit.rest?.issues;
  if (!surface?.listComments || !surface?.updateComment || !surface?.createComment || typeof octokit.paginate !== "function") {
    throw new PreparedSendRejected(
      "octokit is missing rest.issues comment methods / paginate — cannot publish the prepared degraded comment; check the injected auth surface",
    );
  }
  const authorized = input.authorizedDispatch;
  const comments = await scanCommentsWithOctokit(octokit, input, "degraded");
  if (authorized !== undefined) await verifyAuthorizedHead(octokit, input);
  const issues = guardMutations(surface, input.notAfterMs, fence);
  const degradedRoundOf = (body: string | null | undefined): number | null => {
    if (!body || !body.startsWith(DEGRADED_MARKER_PREFIX)) return null;
    return parseDegradedRound(body);
  };
  // Same full classification as the review chain: every author, before any claim.
  const candidates = classifyPreparedCandidates(comments, {
    body: input.body,
    publicationId: input.publicationId,
    round: input.round,
    roundOf: degradedRoundOf,
  });
  const target = input.targetCommentId === null ? undefined : comments.find((c) => c.id === input.targetCommentId);
  const refuse = (message: string): never => {
    throw authorized === undefined ? new PreparedSendRejected(message) : new PublicationDispatchDrift(message);
  };
  if (candidates.exact.length > 1) {
    refuse(
      `comments ${candidates.exact.map((c) => c.id).join(", ")} all carry this exact prepared body — refusing to claim one of a duplicate publication (publication ${input.publicationId})`,
    );
  }
  if (target !== undefined && candidates.exact.length === 1 && candidates.exact[0]!.id !== target.id) {
    refuse(
      `comment ${candidates.exact[0]!.id} already carries this exact prepared body while target ${target.id} differs — refusing to claim either (publication ${input.publicationId})`,
    );
  }
  if (candidates.conflicts.length > 0) {
    refuse(
      `comment ${candidates.conflicts[0]!.id} carries this publication id or a newer round than ${input.round} — refusing to publish over it (publication ${input.publicationId})`,
    );
  }
  const createPreparedDegraded = async (): Promise<{ posted: boolean; commentId: number | null }> => {
    const created = (await issues.createComment({
      owner: input.owner,
      repo: input.repo,
      issue_number: input.prNumber,
      body: input.body,
    })) as { data?: { id?: unknown } } | undefined;
    const id = created?.data?.id;
    return { posted: true, commentId: typeof id === "number" ? id : null };
  };
  const createOrAdopt = async (): Promise<{ posted: boolean; commentId: number | null }> => {
    if (authorized === undefined && candidates.foreignMarkers.length > 0) {
      refuse(
        `a bot degraded marker (comment ${candidates.foreignMarkers[0]!.id}) appeared after the pre-staging plan — refusing to create a second publication (spec §7.7)`,
      );
    }
    if (candidates.exact.length === 1) {
      const marker = candidates.exact[0]!;
      if (!adoptionIsVerifiable(marker, { ...input, kind: "degraded", targetCommentId: null })) {
        throw adoptionUnverifiable(input.publicationId);
      }
      return { posted: true, commentId: marker.id };
    }
    return createPreparedDegraded();
  };

  if (target !== undefined) {
    if (target.body === input.body) {
      if (!adoptionIsVerifiable(target, { ...input, kind: "degraded" })) throw adoptionUnverifiable(input.publicationId);
      return { posted: true, commentId: target.id };
    }
    if (authorized?.operation === "create") {
      throw new PublicationDispatchDrift(
        `certified degraded create found comment ${target.id} at the target since certification (publication ${input.publicationId}) — the certified state moved; nothing was sent`,
      );
    }
    if (target.user?.type !== "Bot" || degradedRoundOf(target.body) !== input.round - 1) {
      throw new PreparedSendRejected(
        `prepared degraded target ${input.targetCommentId} no longer shows its expected previous version (round ${input.round - 1}) — refusing to overwrite (spec §7.7)`,
      );
    }
    if (authorized !== undefined) {
      const statedAppId = target.performedViaGithubAppId;
      const ours =
        typeof statedAppId === "number"
          ? input.githubAppId !== undefined && statedAppId === input.githubAppId
          : typeof target.user?.login === "string" && input.appLogin !== undefined && target.user.login === input.appLogin;
      if (!ours) {
        throw new PublicationDispatchDrift(
          `certified degraded update target ${target.id} is not provably authored by this App (publication ${input.publicationId}) — nothing was sent; rediscovery is required`,
        );
      }
      const expectedTarget = authorized.targetBodySha256;
      if (typeof expectedTarget !== "string" || (await sha256Hex(target.body ?? "")) !== expectedTarget) {
        throw new PublicationDispatchDrift(
          `certified degraded update target ${target.id} carries a different body than the one the certificate observed (publication ${input.publicationId}) — nothing was sent; rediscovery is required`,
        );
      }
    }
    try {
      await issues.updateComment({
        owner: input.owner,
        repo: input.repo,
        comment_id: target.id,
        body: input.body,
      });
      return { posted: true, commentId: target.id };
    } catch (err) {
      if (classifyGithubRateLimit(err) !== null) throw err;
      const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
      if (status === 404 || status === 403) {
        if (authorized?.operation === "update") {
          throw new PublicationDispatchDrift(
            `certified degraded update of comment ${target.id} was refused (HTTP ${status}) — a recovery certificate never falls back to a create (publication ${input.publicationId}); nothing was written`,
            status,
          );
        }
        return createPreparedDegraded();
      }
      throw err;
    }
  }
  if (authorized?.operation === "update") {
    throw new PublicationDispatchDrift(
      `certified degraded update target ${input.targetCommentId} is gone from the PR — the certificate authorized an update, never a create (publication ${input.publicationId}); nothing was sent`,
    );
  }
  return createOrAdopt();
}

export type PostDegradedInput = {
  appId: string;
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  error: string;
  rawOutput: string;
};

/**
 * §7.9a condition 3's guard. `preserve` answers "does a NEWER unproven
 * degraded publication for this exact target still need the scanned comment as
 * its evidence?"; `claimTarget` takes the writer exclusion for that exact
 * comment so staging/recovery cannot reuse it while this delete is in flight.
 * Both are re-run at the delete verb, after the body re-read.
 */
export type DegradedCleanupGuard = {
  preserve: (match: { id: number; body: string }) => Promise<boolean>;
  claimTarget?: (commentId: number) => Promise<DegradedTargetLock | null>;
};

/** The target exclusion a cleanup holds across one DELETE. The delete's
 *  UNRESOLVED intent was recorded when the lock was acquired, before the
 *  request — so a crash leaves it durable. */
export type DegradedTargetLock = {
  release: (keep: boolean) => Promise<void>;
};

/** Degraded-comment delete outcome (Bugbot round-2 fix): the consumer logs
 * this instead of catching — the delete step is best-effort and never
 * throws. `skipped` counts 403/404 (foreign App's marker or already gone)
 * and any other per-match error; `errors` carries the non-403/404
 * messages so the warn line stays actionable; `rateLimited` counts the
 * matches a GitHub rate limit rejected, split by kind — the sweep was
 * throttled, not the marker dead, so the consumer persists that as a
 * continuation event instead of a review failure, and a primary `429` never
 * reaches the secondary-limit metric.
 */
export type DegradedDeleteOutcome = {
  deleted: number;
  skipped: number;
  errors: string[];
  rateLimited: { primary: number; secondary: number };
};

function guardDeletes(
  issues: NonNullable<PostOctokit["rest"]>["issues"],
  unchanged: () => Promise<boolean>,
  preserve?: () => Promise<boolean>,
): NonNullable<PostOctokit["rest"]>["issues"] {
  return {
    ...issues,
    deleteComment: async (params) => {
      if (!(await unchanged())) {
        throw new PreparedSendRejected(
          "degraded marker: the comment no longer carries the body that was scanned — nothing was deleted",
        );
      }
      if (preserve !== undefined && (await preserve())) {
        throw new PreparedSendRejected(
          "degraded marker: a newer unproven degraded publication still needs this comment as evidence — nothing was deleted",
        );
      }
      return (issues.deleteComment as (inner: Record<string, unknown>) => Promise<unknown>)(params);
    },
  };
}

/**
 * Delete stale bot-authored `review-degraded:v1` comments (Bugbot finding —
 * degraded-comment lifecycle, round-2 fix): scan the FULL comment list
 * (same WF-001 pagination as the upsert — the marker can sit beyond page 1
 * on a busy PR), collect EVERY bot-authored degraded marker (after a
 * 403/404 miss-and-replan recovery the PR can carry TWO — a foreign App's
 * and ours), and DELETE each via the Issues comments API. The successful
 * review supersedes the degradation, so stale "Review degraded" comments
 * must not outlive it. App-authored only (findDegradedComments' bot-
 * authorship gate) — a human-planted marker is never touched. No degraded
 * comment → no API call. NEVER throws: 403/404 on a match (foreign or
 * already gone) → skip and continue; any other error → skip that match and
 * surface the message in the outcome, still attempting the remaining
 * deletes. The consumer logs the outcome (warn-only, best-effort).
 */
export async function deleteDegradedCommentWithOctokit(
  octokit: PostOctokit,
  input: PostDegradedInput,
  guard?: DegradedCleanupGuard,
): Promise<DegradedDeleteOutcome> {
  const issues = octokit.rest?.issues;
  if (
    !issues?.listComments ||
    !issues?.deleteComment ||
    typeof octokit.paginate !== "function"
  ) {
    return {
      deleted: 0,
      skipped: 0,
      errors: [
        "octokit is missing rest.issues.listComments/deleteComment / paginate — cannot delete the degraded comment; check the injected auth surface",
      ],
      rateLimited: { primary: 0, secondary: 0 },
    };
  }
  const comments = await scanCommentsWithOctokit(octokit, input, "degraded");
  const matches = findDegradedComments(comments);
  const outcome: DegradedDeleteOutcome = {
    deleted: 0,
    skipped: 0,
    errors: [],
    rateLimited: { primary: 0, secondary: 0 },
  };
  for (const match of matches) {
    const lock = guard?.claimTarget === undefined ? null : await guard.claimTarget(match.id);
    if (guard?.claimTarget !== undefined && lock === null) {
      outcome.skipped += 1;
      continue;
    }
    let keepLock = false;
    try {
      const deleting = guardDeletes(
        issues,
        async () => {
          const atDelete = await scanCommentsWithOctokit(octokit, input, "degraded");
          return atDelete.some((c) => c.id === match.id && c.body === match.body);
        },
        guard === undefined ? undefined : () => guard.preserve({ id: match.id, body: match.body }),
      );
      await deleting.deleteComment!({
        owner: input.owner,
        repo: input.repo,
        comment_id: match.id,
      });
      outcome.deleted += 1;
    } catch (err) {
      if (err instanceof PreparedSendRejected) {
        outcome.skipped += 1;
        continue;
      }
      const limited = classifyGithubRateLimit(err);
      if (limited !== null) {
        outcome.rateLimited[limited] += 1;
        continue;
      }
      const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
      if (status === 403 || status === 404) {
        outcome.skipped += 1;
        continue;
      }
      keepLock = true;
      outcome.skipped += 1;
      outcome.errors.push(err instanceof Error ? err.message : String(err));
    } finally {
      if (lock !== null) await lock.release(keepLock);
    }
  }
  return outcome;
}


const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function bSidePath(target: string): string | null {
  if (target === "/dev/null") return null;
  let path = target.startsWith("b/") ? target.slice(2) : target;
  if (path.startsWith('"') && path.endsWith('"')) {
    try {
      path = JSON.parse(path) as string;
    } catch {
    }
  }
  return path;
}

/**
 * Parse a unified diff into right-side (b-side / new-file) line ranges per
 * path: for every `@@ -a,b +c,d @@` hunk the covered new-file range is
 * `[c, c + d - 1]` (d omitted → 1). Multi-file diffs, renames (the `+++ b/…`
 * header carries the NEW path), and multiple hunks per file are all
 * supported; binary files (no hunks) and deleted files (`+++ /dev/null`)
 * end up with no ranges → excluded by the filter.
 *
 * Hunk bodies are consumed by COUNT (old-side and new-side line tallies
 * from the header), not by prefix guessing — an added content line starting
 * with `++ ` can otherwise masquerade as a `+++ ` file header. A hunk's range
 * is recorded ONLY once its body counts reach zero: a bounded overflow prefix
 * truncated mid-hunk proves nothing about that incomplete trailing hunk.
 */
export function parseDiffHunkRanges(diff: string): Map<string, Array<[number, number]>> {
  const rangesByPath = new Map<string, Array<[number, number]>>();
  let current: Array<[number, number]> | null = null;
  let pending: { ranges: Array<[number, number]>; range: [number, number] } | null = null;
  let remainingOld = 0;
  let remainingNew = 0;
  for (const line of diff.split("\n")) {
    if (remainingOld > 0 || remainingNew > 0) {
      const marker = line.charAt(0);
      if (marker === " " || marker === "-") remainingOld -= 1;
      if (marker === " " || marker === "+") remainingNew -= 1;
      if (remainingOld <= 0 && remainingNew <= 0 && pending !== null) {
        pending.ranges.push(pending.range);
        pending = null;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      current = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = bSidePath(line.slice(4).trim());
      if (path === null) {
        current = null;
        continue;
      }
      let ranges = rangesByPath.get(path);
      if (ranges === undefined) {
        ranges = [];
        rangesByPath.set(path, ranges);
      }
      current = ranges;
      continue;
    }
    if (current === null) continue;
    const hunk = HUNK_HEADER_RE.exec(line);
    if (hunk !== null) {
      const newStart = Number(hunk[3]);
      const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
      remainingOld = hunk[2] === undefined ? 1 : Number(hunk[2]);
      remainingNew = newCount;
      const range: [number, number] = [newStart, newStart + newCount - 1];
      if (remainingOld <= 0 && remainingNew <= 0) {
        current.push(range);
      } else {
        pending = { ranges: current, range };
      }
    }
  }
  return rangesByPath;
}

/**
 * Layered qualifying filter (AL-3):
 *   - base layer (always): `file_path` non-empty AND `line_end` an integer
 *     ≥ 1 (runtime check: `typeof line_end === "number" && line_end >= 1`;
 *     the integer guarantee comes from the schema's `z.number().int()`
 *     upstream) — findings without a position can never anchor;
 *   - hunk layer (only when the prefetched diff is available): the b-side
 *     path must exact-match a diff file AND `line_end` must fall inside one
 *     of its right-side hunk ranges (binary/deleted files have no right
 *     hunks → excluded);
 *   - range layer (during the hunk pass): the published range start is
 *     `line_start` ONLY when it is a positive line strictly before `line_end`
 *     AND inside that SAME hunk; anything else yields `lineStart: null` so
 *     the poster never invents a multi-line anchor.
 * With `diff` undefined (prefetch failed) no diff can prove any coordinate,
 * so the filter fails closed and returns no anchors: an unverified line
 * number would reject the whole atomic `createReview` batch with a 422.
 *
 * Each result pairs the finding with the range start it may publish, and the
 * finding object is returned UNTOUCHED: the consumer keys its row ids by the
 * finding's fingerprint (which covers `line_start`), so rewriting the field
 * here would silently drop the anchor it is meant to qualify.
 */
export type LineCommentAnchor = {
  finding: ReviewFinding;
  lineStart: number | null;
};

export function filterLineCommentFindings(
  findings: ReviewFinding[],
  diff?: string,
): LineCommentAnchor[] {
  if (diff === undefined) return [];
  const base = findings.filter(
    (finding) =>
      typeof finding.file_path === "string" &&
      finding.file_path !== "" &&
      typeof finding.line_end === "number" &&
      finding.line_end >= 1,
  );
  const hunksByPath = parseDiffHunkRanges(diff);
  const qualified: LineCommentAnchor[] = [];
  for (const finding of base) {
    const ranges = hunksByPath.get(finding.file_path ?? "");
    if (ranges === undefined) continue;
    const line = finding.line_end ?? 0;
    const hunk = ranges.find(([start, end]) => line >= start && line <= end);
    if (hunk === undefined) continue;
    const start = finding.line_start;
    qualified.push({
      finding,
      lineStart: typeof start === "number" && start >= hunk[0] && start < line ? start : null,
    });
  }
  return qualified;
}

/**
 * The marker-LESS per-finding comment text (title + merge-class tag +
 * finding body, clamped to the FINDING_BODY_MAX budget). This is the
 * `LineIntent.body` payload — the TRUSTED thread marker is appended later by
 * the §7.5 `buildLineCommentBody` at send time (the legacy
 * marker-less posting path is replaced by the intent-driven path, so thread
 * discovery has a marker to pin).
 *
 * A fence (suggestion or plain) the clamp would cut in half is dropped whole (the
 * surrounding prose survives); a body left with no prose falls back to the
 * title/tag line. Text without a suggestion fence clamps exactly as before.
 */
export function renderLineCommentText(finding: ReviewFinding): string {
  const tag = `${REVIEW_EMOJI[finding.mergeClass]} ${finding.mergeClass}`;
  const head = `**${finding.title}** · ${tag}\n\n`;
  const { text, dropped } = dropUnsafeFences(`${head}${finding.body}`, FINDING_BODY_MAX);
  if (dropped && text.slice(head.length).trim() === "") return head.trimEnd();
  return text.length <= FINDING_BODY_MAX ? text : `${text.slice(0, FINDING_BODY_MAX - 1)}…`;
}

/**
 * Why a read-only discovery readback captured nothing (§7.9a condition 2):
 * `marker-missing` — no review carries this publication's batch marker;
 * `ambiguous` — more than one does; `comment-gone` — the batch review is ours
 * but an intent's comment is not in it; `readback-scope` — a read, or the
 * authenticated identity a read needs, was unavailable, so nothing could be
 * observed; `capture-failed` — the ids were observed but could not be
 * persisted; `budget-refused` — the run's request allowance refused the read
 * before dispatch, so nothing was observed and no attempt is spent. It is the
 * last observation the recovery lane can record as the batch's stop reason,
 * never a guess about what happened on GitHub.
 */
export type LineDiscoveryFailure =
  | "marker-missing"
  | "ambiguous"
  | "comment-gone"
  | "readback-scope"
  | "capture-failed"
  | "budget-refused";

/**
 * §7.7 line-comment capture result: the returned review
 * comments mapped back to the posted intents. `posted[].associationId` is
 * the intent's association id (every posted comment carries a trusted
 * thread marker now). `ambiguous` lists `path:line` descriptors that could
 * not be uniquely matched to a returned comment; `captured` is true only
 * when the response carried the created comments and every intent mapped.
 * `reviewId` is the created review's REST id (null when not returned) — the
 * value `discoverThread` pins discovery to.
 */
export type PostedLineComments = {
  posted: { associationId: string; commentId: number; path: string; line: number }[];
  ambiguous: string[];
  captured: boolean;
  reviewId: number | null;
  failure?: LineDiscoveryFailure;
};

export type PostPreparedLineCommentsInput = {
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  round: number;
  publicationId: string;
  intents: LineIntent[];
  attemptId?: string;
  journalClaim?: Lease;
};

function publishedRangeStart(intent: LineIntent): number | null {
  const start = intent.lineStart;
  return typeof start === "number" && start >= 1 && start < intent.line ? start : null;
}

/**
 * Post the INTENT-prepared line-comments review against a caller-provided
 * octokit (§7.7 step 10 / §7.5): ONE pulls.createReview,
 * `event: "COMMENT"` (D4 permanent event lock — never APPROVE/
 * REQUEST_CHANGES), `commit_id` pinned to the review's head sha, the
 * REQUIRED top-level body carrying the trusted line-batch marker
 * (`mstar-inspector:line-batch:v1`), and per-intent comments whose bodies
 * come from the §7.5 `buildLineCommentBody` — untrusted intent text stripped
 * of Inspector marker syntax, trusted thread marker appended. A comment
 * carries `start_line` + `start_side: "RIGHT"` only when the intent holds a
 * real range; otherwise it keeps the single-line `{path, side, line}` shape.
 * The intents' bodies/digests were durably staged before any mutation (§7.7 step 7).
 *
 * Returns the §7.7 capture result: returned comment ids matched back to the
 * intents by their trusted thread marker, with the row anchor as the fallback
 * for a comment that carries none; a non-unique match lands in `ambiguous`
 * and is never fabricated. Empty intent set → zero API calls.
 */
export async function postLineCommentsWithOctokit(
  octokit: PostOctokit,
  input: PostPreparedLineCommentsInput,
  guard?: PublicationSendGuard,
): Promise<PostedLineComments> {
  if (input.intents.length === 0) {
    return { posted: [], ambiguous: [], captured: true, reviewId: null };
  }
  return underPublicationFence(guard, `line-comments:${input.publicationId}`, (fence) =>
    publishLineComments(octokit, input, fence),
  );
}

async function publishLineComments(
  octokit: PostOctokit,
  input: PostPreparedLineCommentsInput,
  fence: PublicationFence | undefined,
): Promise<PostedLineComments> {
  const createReview = octokit.rest?.pulls?.createReview;
  if (!createReview) {
    throw new Error(
      "octokit is missing rest.pulls.createReview — cannot post line comments; check the injected auth surface",
    );
  }
  if (fence !== undefined && !(await fence.verify())) {
    throw new PreparedSendRejected(
      `line-comment batch: the publication lease ${fence.actionKey} is no longer held by this sender — nothing was sent`,
    );
  }
  const response = (await createReview({
    owner: input.owner,
    repo: input.repo,
    pull_number: input.prNumber,
    commit_id: input.headSha,
    event: "COMMENT",
    body: `mstar-inspector line comments · round ${input.round} · ${input.headSha.slice(0, 7)}\n${buildLineBatchMarker(input.publicationId)}`,
    comments: input.intents.map((intent) => {
      const start = publishedRangeStart(intent);
      return {
        path: intent.path,
        side: "RIGHT",
        line: intent.line,
        ...(start === null ? {} : { start_line: start, start_side: "RIGHT" }),
        body: buildLineCommentBody({
          body: intent.body,
          publicationId: intent.publicationId,
          associationId: intent.associationId,
        }),
      };
    }),
  })) as {
    data?: {
      id?: unknown;
      comments?: Array<{
        id?: unknown;
        path?: unknown;
        line?: unknown;
        original_line?: unknown;
        body?: unknown;
      }> | null;
    };
  } | undefined;

  const echoed = Array.isArray(response?.data?.comments) ? response!.data!.comments! : null;
  const reviewIdRaw = response?.data?.id;
  const reviewId = typeof reviewIdRaw === "number" ? reviewIdRaw : null;
  let returned = echoed;
  const listCommentsForReview = octokit.rest?.pulls?.listCommentsForReview;
  if (returned === null && reviewId !== null && listCommentsForReview !== undefined) {
    try {
      const listed = await listCommentsForReview({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.prNumber,
        review_id: reviewId,
        per_page: 100,
      });
      returned = Array.isArray(listed?.data) ? listed.data : null;
    } catch {
      returned = null;
    }
  }
  if (returned === null) {
    return { posted: [], ambiguous: [], captured: false, reviewId };
  }
  return captureLineCommentsOf(input.intents, returned, reviewId);
}

function captureLineCommentsOf(
  intents: readonly LineIntent[],
  returned: Array<{
    id?: unknown;
    path?: unknown;
    line?: unknown;
    original_line?: unknown;
    body?: unknown;
    user?: { login?: unknown } | null;
  }>,
  reviewId: number | null,
  verify?: { publicationId: string; login: string },
): PostedLineComments {
  const posted: PostedLineComments["posted"] = [];
  const ambiguous: string[] = [];
  const markers = returned.map((c) => (typeof c.body === "string" ? parseLineMarker(c.body) : null));
  const associations = markers.map((marker) => marker?.associationId ?? null);
  for (const intent of intents) {
    const byMarker = returned.filter(
      (c, i) =>
        typeof c.id === "number" &&
        associations[i] === intent.associationId &&
        (verify === undefined ||
          (markers[i]?.publicationId === verify.publicationId && c.user?.login === verify.login)),
    );
    const matches =
      byMarker.length > 0
        ? byMarker
        : verify !== undefined
          ? []
          : returned.filter(
              (c, i) =>
                typeof c.id === "number" &&
                associations[i] === null &&
                c.path === intent.path &&
                (c.line ?? c.original_line) === intent.line,
            );
    if (matches.length === 1) {
      posted.push({
        associationId: intent.associationId,
        commentId: matches[0]!.id as number,
        path: intent.path,
        line: intent.line,
      });
    } else {
      ambiguous.push(`${intent.path}:${intent.line}`);
    }
  }
  return { posted, ambiguous, captured: ambiguous.length === 0 && posted.length === intents.length, reviewId };
}

function isBatchReviewOf(
  candidate: unknown,
  input: { publicationId: string; headSha: string; login: string },
): candidate is { id: number; body: string } {
  if (typeof candidate !== "object" || candidate === null) return false;
  if (!("id" in candidate) || !("body" in candidate) || !("user" in candidate) || !("commit_id" in candidate)) {
    return false;
  }
  if (typeof candidate.id !== "number" || typeof candidate.body !== "string") return false;
  if (candidate.commit_id !== input.headSha) return false;
  const user = candidate.user;
  if (typeof user !== "object" || user === null || !("login" in user) || user.login !== input.login) return false;
  return parseLineBatchMarker(candidate.body)?.publicationId === input.publicationId;
}

function asComments(rows: unknown[]): Array<{
  id?: unknown;
  path?: unknown;
  line?: unknown;
  original_line?: unknown;
  body?: unknown;
  user?: { login?: unknown } | null;
}> {
  return rows as Array<{
    id?: unknown;
    path?: unknown;
    line?: unknown;
    original_line?: unknown;
    body?: unknown;
    user?: { login?: unknown } | null;
  }>;
}

export async function recoverLineCommentsWithOctokit(
  octokit: PostOctokit,
  input: PostPreparedLineCommentsInput,
  expectedLogin: string | null,
): Promise<PostedLineComments> {
  const unread = (failure: LineDiscoveryFailure): PostedLineComments => ({
    posted: [],
    ambiguous: [],
    captured: false,
    reviewId: null,
    failure,
  });
  if (input.intents.length === 0) return { posted: [], ambiguous: [], captured: true, reviewId: null };
  if (expectedLogin === null) return unread("readback-scope");
  const pulls = octokit.rest?.pulls;
  if (pulls?.listReviews === undefined || pulls.listCommentsForReview === undefined || typeof octokit.paginate !== "function") {
    return unread("readback-scope");
  }
  let reviews: unknown;
  try {
    reviews = await octokit.paginate(pulls.listReviews, {
      owner: input.owner,
      repo: input.repo,
      pull_number: input.prNumber,
      per_page: 100,
    });
  } catch (error) {
    return unread(isBudgetRefusal(error) ? "budget-refused" : "readback-scope");
  }
  const candidates = (Array.isArray(reviews) ? reviews : []).filter((candidate: unknown) =>
    isBatchReviewOf(candidate, { publicationId: input.publicationId, headSha: input.headSha, login: expectedLogin }),
  );
  if (candidates.length !== 1) return unread(candidates.length === 0 ? "marker-missing" : "ambiguous");
  const review = candidates[0]!;
  let returned: ReturnType<typeof asComments> | null;
  let refused = false;
  try {
    const listed = await octokit.paginate(pulls.listCommentsForReview, {
      owner: input.owner,
      repo: input.repo,
      pull_number: input.prNumber,
      review_id: review.id,
      per_page: 100,
    });
    returned = Array.isArray(listed) ? asComments(listed) : null;
  } catch (error) {
    refused = isBudgetRefusal(error);
    returned = null;
  }
  if (returned === null) return unread(refused ? "budget-refused" : "readback-scope");
  const captured = captureLineCommentsOf(input.intents, returned, review.id, {
    publicationId: input.publicationId,
    login: expectedLogin,
  });
  return captured.captured ? captured : { ...captured, failure: "comment-gone" };
}

/**
 * Production commenter: createAppAuth (APP_ID + normalized PRIVATE_KEY) —
 * the ONLY createAppAuth construction point in the pipeline (architect lock
 * L4): every credential enters through the `CommenterEnv`
 * parameter — every per-App instance (consumer-side bot resolution,
 * src/pipeline/consumer.ts) is built here, one instance per credential so
 * each App keeps its own installation-token cache. Octokit construction
 * stays inside this module; call sites never duplicate it.
 *
 * Purpose-scoped clients (§7.6): every octokit is built from a
 * minted grant — `auth({type:"installation", repositoryNames:[repo],
 * permissions})` through the memoized auth object, then a token-
 * authenticated `Octokit({auth: grant.token})` for that exact
 * purpose/repository. The old unrestricted factory auto-auth
 * (`factory: (options) => new Octokit({authStrategy: createAppAuth, …})`)
 * is deleted — no client refreshes or widens its own grant, and a token
 * client never leaves the Worker. auth-app's cache is keyed by
 * installation/repository/permissions, so the two purpose families never
 * cross-reuse tokens.
 */
/**
 * `@octokit/rest` bundles `@octokit/plugin-request-log`, whose default logger
 * emits raw `console.error` request-failure lines
 * (`<METHOD> <path> - <status> with id <requestId> in <ms>ms`) on every HTTP
 * 4xx/5xx — including expected or recovered 422s during line fallback —
 * bypassing structured logging and redaction and triggering false error-log
 * alerts. Callers receive every thrown error directly.
 */
const OCTOKIT_SILENT_LOG = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as const;

export function createReviewCommenter(env: CommenterEnv, options?: ReviewCommenterOptions): ReviewCommenter {
  const boundedFetch = options?.fetchImpl;
  const requestOptions: {
    log: typeof OCTOKIT_SILENT_LOG;
    request?: { fetch?: CommenterFetch };
  } =
    boundedFetch === undefined
      ? { log: OCTOKIT_SILENT_LOG }
      : { log: OCTOKIT_SILENT_LOG, request: { fetch: boundedFetch } };
  const httpOptions = (
    auth?: string,
  ): {
    auth?: string;
    log: typeof OCTOKIT_SILENT_LOG;
    request?: { fetch?: CommenterFetch };
  } => (auth === undefined ? { ...requestOptions } : { auth, ...requestOptions });

  let appAuth: AppAuthStrategy | null = null;
  async function getAppAuth(): Promise<AppAuthStrategy> {
    let auth = appAuth;
    if (auth === null) {
      const authRequest = boundedFetch === undefined ? null : new Octokit(requestOptions).request;
      auth = createAppAuth({
        appId: env.APP_ID,
        privateKey: normalizePrivateKey(env.PRIVATE_KEY),
        ...(authRequest === null ? {} : { request: authRequest as never }),
      }) as unknown as AppAuthStrategy;
      appAuth = auth;
      options?.authSeam?.constructed.push({ appId: env.APP_ID });
    }
    return auth;
  }

  async function mintGrant(input: { installationId: number; repo: string; purpose: TokenPurpose }): Promise<InstallationTokenGrant> {
    const auth = await getAppAuth();
    const permissions = permissionsFor(input.purpose);
    options?.authSeam?.minted.push({
      installationId: input.installationId,
      repo: input.repo,
      purpose: input.purpose,
      permissions: { ...permissions },
    });
    try {
      return await auth({
        type: "installation",
        installationId: input.installationId,
        repositoryNames: [input.repo],
        permissions,
      });
    } catch (error) {
      if (!isNameRefusal(error) || input.purpose !== "review-write") throw error;
      options?.authSeam?.minted.push({
        installationId: input.installationId,
        repo: input.repo,
        purpose: input.purpose,
        permissions: { ...permissions },
        installationWide: true,
      });
      return auth({ type: "installation", installationId: input.installationId, permissions });
    }
  }

  async function getOctokit(input: { installationId: number; repo: string }): Promise<PostOctokit> {
    const grant = await mintGrant({ ...input, purpose: "review-write" });
    return new Octokit(httpOptions(grant.token)) as unknown as PostOctokit;
  }

  let cachedIdentity: { githubAppId: number; slug: string } | null | undefined;
  async function getAppIdentity(): Promise<{ githubAppId: number; slug: string } | null> {
    if (cachedIdentity !== undefined) return cachedIdentity;
    try {
      const auth = await getAppAuth();
      const { token } = await auth({ type: "app" });
      const octokit = new Octokit(httpOptions(token));
      const { data } = await octokit.rest.apps.getAuthenticated();
      cachedIdentity =
        typeof data?.id === "number" && typeof data?.slug === "string" && data.slug.length > 0
          ? { githubAppId: data.id, slug: data.slug }
          : null;
    } catch {
      cachedIdentity = null;
    }
    return cachedIdentity;
  }

  async function getGraphqlOctokit(input: { installationId: number; repo: string }): Promise<GraphqlOctokit> {
    return (await getOctokit(input)) as unknown as GraphqlOctokit;
  }

  async function getChecksOctokit(scope: Scope): Promise<ChecksOctokit> {
    return (await getOctokit({ installationId: scope.installationId, repo: scope.repo })) as unknown as ChecksOctokit;
  }

  const db = options?.db;
  const deploymentMode = options?.deploymentMode;
  const checksAdapter = db
    ? createChecksAdapter({
        db,
        nowMs: options.nowMs ?? (() => Date.now()),
        getOctokit: async ({ scope }) => getChecksOctokit(scope),
        updateBudgetMs: options.checksUpdateBudgetMs,
        ...(deploymentMode === undefined
          ? {}
          : {
              resolveDetailsUrl: (scope: Scope) =>
                resolveDashboardPrUrlForScope(db, deploymentMode, scope),
            }),
      })
    : null;

  const threadSurface = options?.db
    ? createReviewThreads({
        db: options.db,
        nowMs: options.nowMs ?? (() => Date.now()),
        getAppIdentity: async () => getAppIdentity(),
        getOctokit: async ({ installationId, repo }) => getGraphqlOctokit({ installationId, repo }),
      })
    : null;

  const clock = options?.nowMs ?? (() => Date.now());
  return {
    getAppIdentity,
    ...(threadSurface
      ? {
          discoverThread: (input: { scope: Scope; intent: LineIntent; reviewId: number | null }) =>
            threadSurface.discoverThread(input),
          resolveFindingThread: (input: { scope: Scope; associationId: string; verified: VerifiedResolution }) =>
            threadSurface.resolveFindingThread(input),
        }
      : {}),
    ...(checksAdapter ? { checks: checksAdapter } : {}),
    async getInstallationToken(input) {
      return mintGrant({
        installationId: input.scope.installationId,
        repo: input.scope.repo,
        purpose: input.purpose,
      });
    },
    async planReviewUpsert(input) {
      return planReviewUpsertWithOctokit(await getOctokit({ installationId: input.installationId, repo: input.repo }), input);
    },
    async planDegradedUpsert(input) {
      return planDegradedUpsertWithOctokit(await getOctokit({ installationId: input.installationId, repo: input.repo }), input);
    },
    async postPreparedReview(input) {
      const guard = publicationSendGuard(options?.db, clock, input);
      return postPreparedReviewWithOctokit(
        await getOctokit({ installationId: input.installationId, repo: input.repo }),
        input,
        guard,
      );
    },
    async postPreparedDegraded(input) {
      const guard = publicationSendGuard(options?.db, clock, input);
      return postPreparedDegradedWithOctokit(
        await getOctokit({ installationId: input.installationId, repo: input.repo }),
        input,
        guard,
      );
    },
    async deleteDegradedComment(input) {
      const db = options?.db;
      const scope = {
        appId: input.appId,
        installationId: input.installationId,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
      };
      return deleteDegradedCommentWithOctokit(
        await getOctokit({ installationId: input.installationId, repo: input.repo }),
        input,
        {
          preserve: db === undefined ? async () => true : () => hasUnprovenDegradedPublication(db, scope),
          ...(db === undefined
            ? {}
            : {
                claimTarget: async (commentId: number) => {
                  const lease = await claimDegradedTarget(db, {
                    scope,
                    commentId,
                    holder: `cleanup:${input.installationId}:${commentId}`,
                    nowMs: clock(),
                    deleting: true,
                  });
                  if (lease === null) return null;
                  return {
                    release: async (keep: boolean) => {
                      await releaseDegradedTarget(db, { scope, commentId, lease, nowMs: clock(), keep });
                    },
                  };
                },

              }),
        },
      );
    },
    async postLineComments(input) {
      const guard = publicationSendGuard(options?.db, clock, input);
      return postLineCommentsWithOctokit(
        await getOctokit({ installationId: input.installationId, repo: input.repo }),
        input,
        guard,
      );
    },
    async recoverLineComments(input) {
      const identity = await getAppIdentity();
      return recoverLineCommentsWithOctokit(
        await getOctokit({ installationId: input.installationId, repo: input.repo }),
        input,
        identity === null ? null : `${identity.slug}[bot]`,
      );
    },
    async listDiscussion(input) {
      const octokit = await getOctokit({ installationId: input.installationId, repo: input.repo });
      return listDiscussionWithOctokit(octokit as unknown as GraphqlOctokit, input);
    },
    async getCiStatus(input) {
      const timeoutMs =
        input.timeoutMs ??
        (options?.db === undefined
          ? DEFAULT_CI_STATUS_TIMEOUT_MS
          : await readCiStatusTimeoutMs(options.db));
      if (timeoutMs <= 0) return "none";
      const { promise: timeout, resolve } = Promise.withResolvers<CiStatus>();
      const timer = setTimeout(() => resolve("none"), timeoutMs);
      const work = (async (): Promise<CiStatus> => {
        try {
          const grant = await mintGrant({
            installationId: input.scope.installationId,
            repo: input.scope.repo,
            purpose: "review-write",
          });
          return await fetchCiStatus({
            owner: input.scope.owner,
            repo: input.scope.repo,
            headSha: input.headSha,
            token: grant.token,
            ...(input.githubAppId === undefined ? {} : { githubAppId: input.githubAppId }),
            ...(boundedFetch === undefined ? {} : { fetchImpl: boundedFetch }),
            timeoutMs,
          });
        } catch {
          return "none";
        }
      })();
      try {
        return await Promise.race([work, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    /**
     * Exact observation over the same purpose-scoped client (recovery §5.3).
     * The PR head is re-read from the provider for the stability check; an
     * unreadable head yields `null`, which the classifier treats as
     * `head-unverified` — never as agreement.
     */
    async observePublication(input) {
      const octokit = await getOctokit({ installationId: input.installationId, repo: input.repo });
      const surface = octokit as unknown as PublicationOctokit;
      const pulls = octokit.rest?.pulls;
      return observeExactPublication(
        {
          publicationId: input.publicationId,
          githubAppId: input.githubAppId,
          appLogin: `${(await getAppIdentity())?.slug ?? ""}[bot]`,
          owner: input.owner,
          repo: input.repo,
          prNumber: input.prNumber,
          headSha: input.headSha,
          kind: input.kind,
          round: input.round,
          targetCommentId: input.targetCommentId,
          body: input.body,
          bodySha256: input.bodySha256,
          ...(input.authorizedCreate === undefined ? {} : { authorizedCreate: input.authorizedCreate }),
        },
        {
          fetchPage: octokitPublicationPageFetcher(surface),
          readHeadSha: async () => {
            if (pulls?.get === undefined) return null;
            try {
              const { data } = await pulls.get({
                owner: input.owner,
                repo: input.repo,
                pull_number: input.prNumber,
              });
              const sha = data?.head?.sha;
              return typeof sha === "string" ? sha : null;
            } catch {
              return null;
            }
          },
          readTargetComment: octokitPublicationTargetReader(surface),
          // The observer's budget must be read on the run's own clock, not
          // the wall clock, or a frozen/lagging invocation expires instantly.
          nowMs: clock,
          ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
        },
      );
    },
  };
}
