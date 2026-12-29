import type { ReviewFinding } from "../review/schema";
import { redactExactSecrets, redactSecrets } from "./redact";
import { stripInspectorMarkerSyntax } from "./review-threads";

/** GitHub issue/PR comment hard cap, in characters. */
export const GITHUB_COMMENT_MAX_CHARS = 65536;

/** Host-authored PR identity rendered into the prompt header. */
export type AgentFixPromptPr = {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
};

export type AgentFixPromptInput = {
  pr: AgentFixPromptPr;
  findings: readonly ReviewFinding[];
  includeNit?: boolean;
  secretValues?: readonly string[];
  maxChars?: number;
};

const VERIFICATION_INSTRUCTION =
  "Fix the root cause of each item, add or update targeted regression tests, and run relevant checks without weakening existing assertions.";

const SECTION_TITLE = "📋 Fix prompt for AI coding agents";
const SECTION_CLOSE = "\n\n</details>";

const LEGACY_LABEL_RE =
  /^\s*(?:[-*+]\s+)?\*\*(Evidence|Impact|Effort|Risk|Confidence|Evidence tier|Merge class|Fix sketch|Verification|Proposed diff|Suggested|Proposed fix|Recommendation|Remediation|Fix)\*\*\s*:?\s*(.*)$/i;

/**
 * Split legacy nested finding sections out of `body`: Evidence/Impact remain
 * the Why text (labels stripped), Fix sketch/fix labels move to the fix, and
 * confidence/effort/risk/merge-class metadata is dropped.
 */
export function splitLegacyFindingBody(raw: string): {
  hadLegacy: boolean;
  why: string;
  fixSketch: string;
} {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let sawLabel = false;
  let section: "why" | "fix" | "drop" | "none" = "none";
  const why: string[] = [];
  const fix: string[] = [];
  for (const line of lines) {
    const match = LEGACY_LABEL_RE.exec(line);
    if (match !== null) {
      sawLabel = true;
      const label = match[1]!.toLowerCase();
      const rest = match[2]!.trim();
      if (
        label === "fix sketch" ||
        label === "fix" ||
        label === "suggested" ||
        label === "proposed fix" ||
        label === "recommendation" ||
        label === "remediation"
      ) {
        section = "fix";
        if (rest !== "") fix.push(rest);
      } else if (label === "evidence" || label === "impact") {
        section = "why";
        if (rest !== "") why.push(rest);
      } else {
        section = "drop";
      }
      continue;
    }
    if (section === "why") why.push(line);
    else if (section === "fix") fix.push(line);
    else if (section === "drop") continue;
    else why.push(line);
  }
  if (!sawLabel) return { hadLegacy: false, why: raw, fixSketch: "" };
  return {
    hadLegacy: true,
    why: why.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    fixSketch: fix.join("\n").trim(),
  };
}

const BODY_EXCERPT_MAX = 600;

const MERGE_CLASS_RANK: Record<ReviewFinding["mergeClass"], number> = {
  "must-fix": 0,
  "should-fix": 1,
  "may-fix": 2,
  nit: 3,
};

type PreparedFinding = {
  mergeClass: ReviewFinding["mergeClass"];
  category: string;
  filePath: string;
  lineStart: number | null;
  lineEnd: number | null;
  title: string;
  body: string;
};

/** Untrusted finding text: shape redaction, exact-secret scrub, then marker strip. */
function sanitizeFindingText(text: string, secretValues: readonly string[]): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  return stripInspectorMarkerSyntax(redactExactSecrets(redactSecrets(normalized), secretValues));
}

/**
 * Host-authored PR metadata: exact-secret scrub and marker strip only.
 * Shape redaction is skipped because a 40-char head SHA matches the bare-hex pattern.
 */
function sanitizeMetadata(text: string, secretValues: readonly string[]): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  return stripInspectorMarkerSyntax(redactExactSecrets(normalized, secretValues));
}

function prepareFinding(finding: ReviewFinding, secretValues: readonly string[]): PreparedFinding {
  const legacy = splitLegacyFindingBody(finding.body);
  const why = sanitizeFindingText(legacy.hadLegacy ? legacy.why : finding.body, secretValues).trim();
  const preferredFix =
    finding.fix !== undefined && finding.fix.trim() !== "" ? finding.fix : legacy.fixSketch;
  const fix = sanitizeFindingText(preferredFix, secretValues).trim();
  return {
    mergeClass: finding.mergeClass,
    category: sanitizeFindingText(finding.category ?? "", secretValues).trim(),
    filePath: sanitizeFindingText(finding.file_path ?? "", secretValues).trim(),
    lineStart: finding.line_start ?? null,
    lineEnd: finding.line_end ?? null,
    title: sanitizeFindingText(finding.title, secretValues).trim(),
    body: fix !== "" ? fix : why,
  };
}

function orderedFindings(findings: readonly ReviewFinding[], includeNit: boolean): ReviewFinding[] {
  const indexed = findings
    .map((finding, index) => ({ finding, index }))
    .filter(({ finding }) => includeNit || finding.mergeClass !== "nit");
  indexed.sort((a, b) => {
    const rankDiff = MERGE_CLASS_RANK[a.finding.mergeClass] - MERGE_CLASS_RANK[b.finding.mergeClass];
    return rankDiff !== 0 ? rankDiff : a.index - b.index;
  });
  return indexed.map(({ finding }) => finding);
}

function sliceWithoutSplittingPair(text: string, end: number): string {
  const lastKept = text.charCodeAt(end - 1);
  return text.slice(0, lastKept >= 0xd800 && lastKept <= 0xdbff ? end - 1 : end);
}

function formatItem(item: PreparedFinding, index: number, bodyLimit: number): string {
  let location = "";
  if (item.filePath !== "") {
    if (item.lineStart === null) location = item.filePath;
    else if (item.lineEnd === null || item.lineEnd === item.lineStart) {
      location = `${item.filePath}:${item.lineStart}`;
    } else location = `${item.filePath}:${item.lineStart}-${item.lineEnd}`;
  }
  const locationPart = location === "" ? "" : ` ${location}`;
  const categoryPart = item.category === "" ? "" : ` (${item.category})`;
  const heading = `${index + 1}. [${item.mergeClass}]${locationPart}${categoryPart} — ${item.title}`;
  let body = "";
  if (bodyLimit > 0 && item.body !== "") {
    if (item.body.length <= bodyLimit) body = item.body;
    else if (bodyLimit === 1) body = "…";
    else body = `${sliceWithoutSplittingPair(item.body, bodyLimit - 1).trimEnd()}…`;
  }
  return body === "" ? heading : `${heading}\n${body}`;
}

function renderPrompt(header: string, items: readonly PreparedFinding[], bodyLimit: number): string {
  const parts = [header];
  items.forEach((item, index) => {
    parts.push(formatItem(item, index, bodyLimit));
  });
  parts.push(VERIFICATION_INSTRUCTION);
  const content = parts.join("\n\n");
  let maxRun = 0;
  let run = 0;
  for (const ch of content) {
    if (ch === "`") {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else run = 0;
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}\n${content}\n${fence}`;
}

function renderWithinBudget(input: AgentFixPromptInput, budget: number): { prompt: string; count: number } | null {
  if (!(budget > 0)) return null;
  const secretValues = input.secretValues ?? [];
  const ordered = orderedFindings(input.findings, input.includeNit === true);
  if (ordered.length === 0) return null;
  const head = sanitizeMetadata(input.pr.headSha, secretValues).trim().slice(0, 7);
  const header = `Fix prompt for ${sanitizeMetadata(input.pr.owner, secretValues)}/${sanitizeMetadata(input.pr.repo, secretValues)}#${input.pr.prNumber} (head ${head})`;
  const prepared = ordered.map((finding) => prepareFinding(finding, secretValues));

  // Drop lowest-priority tail items first; the fence length is recomputed per render.
  for (let kept = prepared.length; kept >= 1; kept -= 1) {
    const candidate = renderPrompt(header, prepared.slice(0, kept), BODY_EXCERPT_MAX);
    if (candidate.length <= budget) return { prompt: candidate, count: kept };
  }

  const first = prepared.slice(0, 1);
  if (renderPrompt(header, first, 0).length > budget) return null;
  let low = 0;
  let high = BODY_EXCERPT_MAX;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (renderPrompt(header, first, mid).length <= budget) low = mid;
    else high = mid - 1;
  }
  return { prompt: renderPrompt(header, first, low), count: 1 };
}

export function buildAgentFixPrompt(input: AgentFixPromptInput): string | null {
  return renderWithinBudget(input, input.maxChars ?? GITHUB_COMMENT_MAX_CHARS)?.prompt ?? null;
}

export function buildAgentFixPromptSection(input: AgentFixPromptInput): string | null {
  const maxChars = input.maxChars ?? GITHUB_COMMENT_MAX_CHARS;
  const total = orderedFindings(input.findings, input.includeNit === true).length;
  if (total === 0) return null;
  const open = (count: number): string =>
    `<details><summary>${SECTION_TITLE} (${count} ${count === 1 ? "item" : "items"})</summary>\n\n`;
  // Reserve the longest heading (all items); the actual count only shortens it.
  const rendered = renderWithinBudget(input, maxChars - open(total).length - SECTION_CLOSE.length);
  if (rendered === null) return null;
  return `${open(rendered.count)}${rendered.prompt}${SECTION_CLOSE}`;
}
