import type { PullRequestFinding } from "./data";

/** Default character budget for a copied fix prompt. */
export const DEFAULT_PR_FIX_PROMPT_MAX_CHARS = 12000;

/** Stable selection key across filtered/unfiltered pages and list positions. */
export function findingSelectKey(finding: PullRequestFinding, _index?: number): string {
  // shortcut: two untagged findings identical in file/line/title/severity/review_round still collide; upgrade: when the API supplies a per-row id for untagged rows.
  return finding.finding_id !== ""
    ? finding.finding_id
    : `finding-${finding.file_path}:${finding.line ?? 0}:${finding.title}:${finding.severity}:${finding.review_round ?? 0}`;
}

export const PR_FIX_PROMPT_VERIFICATION_INSTRUCTION =
  "Fix the root cause of each item, add or update targeted regression tests, and run relevant checks without weakening existing assertions.";

/** Structural finding shape: covers the SPA payload and merge-class line spans. */
export type PrFixPromptFinding = {
  merge_class?: string | null;
  mergeClass?: string | null;
  severity?: string | null;
  category?: string | null;
  file_path?: string | null;
  line?: number | null;
  line_start?: number | null;
  line_end?: number | null;
  title?: string | null;
  body?: string | null;
  fix?: string | null;
};

export type PrFixPromptScope = "all" | "must-fix" | "should-fix";
export type PrFixPromptFormat = "markdown" | "cursor" | "codex" | "checklist" | "json";

export type PrFixPromptInput = {
  pr: {
    owner: string;
    repo: string;
    number?: number;
    prNumber?: number;
    headSha?: string | null;
    head_sha?: string | null;
  };
  findings: readonly PrFixPromptFinding[];
  includeNit?: boolean;
  maxChars?: number;
  scope?: PrFixPromptScope;
  format?: PrFixPromptFormat;
};

const MERGE_CLASS_RANK: Record<string, number> = {
  "must-fix": 0,
  "should-fix": 1,
  "may-fix": 2,
  nit: 3,
};

const BODY_EXCERPT_MAX = 600;

type PreparedFinding = {
  mergeClass: string;
  category: string;
  filePath: string;
  lineStart: number | null;
  lineEnd: number | null;
  title: string;
  body: string;
  fix: string;
};

function cleanText(value: string | null | undefined): string {
  return (value ?? "").replace(/\r\n?/g, "\n").trim();
}

function mergeClassOf(finding: PrFixPromptFinding): string {
  return finding.mergeClass ?? finding.merge_class ?? finding.severity ?? "";
}

function orderedFindings(
  findings: readonly PrFixPromptFinding[],
  includeNit: boolean,
  scope: PrFixPromptScope,
): PrFixPromptFinding[] {
  const inScope = (mergeClass: string): boolean => {
    if (scope === "must-fix") return mergeClass === "must-fix";
    if (scope === "should-fix") return mergeClass === "must-fix" || mergeClass === "should-fix";
    return includeNit || mergeClass !== "nit";
  };
  return findings
    .map((finding, index) => ({ finding, index, mergeClass: mergeClassOf(finding) }))
    .filter(({ mergeClass }) => inScope(mergeClass))
    .sort((a, b) => {
      const rankDiff =
        (MERGE_CLASS_RANK[a.mergeClass] ?? 2.5) - (MERGE_CLASS_RANK[b.mergeClass] ?? 2.5);
      return rankDiff !== 0 ? rankDiff : a.index - b.index;
    })
    .map(({ finding }) => finding);
}

export function countPrFixPromptFindings(
  findings: readonly PrFixPromptFinding[],
  scope: PrFixPromptScope,
  includeNit: boolean,
): number {
  return orderedFindings(findings, includeNit, scope).length;
}

function prepareFinding(finding: PrFixPromptFinding): PreparedFinding {
  return {
    mergeClass: mergeClassOf(finding),
    category: cleanText(finding.category),
    filePath: cleanText(finding.file_path),
    lineStart: finding.line_start ?? finding.line ?? null,
    lineEnd: finding.line_end ?? null,
    title: cleanText(finding.title),
    body: cleanText(finding.body),
    fix: cleanText(finding.fix),
  };
}

function sliceWithoutSplittingPair(text: string, end: number): string {
  if (end <= 0) return "";
  const lastKept = text.charCodeAt(end - 1);
  return text.slice(0, lastKept >= 0xd800 && lastKept <= 0xdbff ? end - 1 : end);
}

function locationOf(item: PreparedFinding): string {
  if (item.filePath === "") return "";
  if (item.lineStart === null) return item.filePath;
  if (item.lineEnd === null || item.lineEnd === item.lineStart) {
    return `${item.filePath}:${item.lineStart}`;
  }
  return `${item.filePath}:${item.lineStart}-${item.lineEnd}`;
}

function excerptBody(body: string, bodyLimit: number): string {
  if (bodyLimit <= 0 || body === "") return "";
  if (body.length <= bodyLimit) return body;
  if (bodyLimit === 1) return "…";
  return `${sliceWithoutSplittingPair(body, bodyLimit - 1).trimEnd()}…`;
}

function formatItem(item: PreparedFinding, index: number, bodyLimit: number): string {
  const location = locationOf(item);
  const locationPart = location === "" ? "" : ` ${location}`;
  const categoryPart = item.category === "" ? "" : ` (${item.category})`;
  const heading = `${index + 1}. [${item.mergeClass}]${locationPart}${categoryPart} — ${item.title}`;
  const body = excerptBody(item.body, bodyLimit);
  const fix = excerptBody(item.fix, bodyLimit);
  const lines = [heading];
  if (body !== "") lines.push(body);
  if (fix !== "") lines.push(fix.includes("\n") ? `Fix:\n${fix}` : `Fix: ${fix}`);
  return lines.join("\n");
}

function renderPrompt(header: string, items: readonly PreparedFinding[], bodyLimit: number): string {
  return [
    header,
    ...items.map((item, index) => formatItem(item, index, bodyLimit)),
    PR_FIX_PROMPT_VERIFICATION_INSTRUCTION,
  ].join("\n\n");
}

function renderChecklist(items: readonly PreparedFinding[]): string[] {
  return items.map((item) => {
    const location = locationOf(item);
    const locationPart = location === "" ? "" : `\`${location}\` `;
    const title = item.title.replace(/\s+/g, " ").trim();
    const fix = item.fix.replace(/\s+/g, " ").trim();
    return `- [ ] ${locationPart}(${item.mergeClass}): ${title}${fix === "" ? "" : ` — Fix: ${fix}`}`;
  });
}

function buildChecklist(items: readonly PreparedFinding[], budget: number): string | null {
  const lines = renderChecklist(items);
  for (let kept = lines.length; kept >= 1; kept -= 1) {
    const candidate = lines.slice(0, kept).join("\n");
    if (candidate.length <= budget) return candidate;
  }
  const single = sliceWithoutSplittingPair(lines[0] ?? "", budget).trimEnd();
  return single === "" ? null : single;
}

function renderJson(
  prNumber: number,
  headSha: string,
  items: readonly PreparedFinding[],
  bodyLimit: number,
): string {
  // Whitelisted public fields only; never spread raw finding payloads (internal ids/RP fields).
  return JSON.stringify(
    {
      pr: prNumber,
      head_sha: headSha,
      findings: items.map((item) => ({
        merge_class: item.mergeClass,
        category: item.category,
        file_path: item.filePath,
        line_start: item.lineStart,
        line_end: item.lineEnd,
        title: item.title,
        body: excerptBody(item.body, bodyLimit),
        fix: excerptBody(item.fix, bodyLimit),
      })),
    },
    null,
    2,
  );
}

function buildJson(
  prNumber: number,
  headSha: string,
  items: readonly PreparedFinding[],
  budget: number,
): string | null {
  for (let kept = items.length; kept >= 1; kept -= 1) {
    const candidate = renderJson(prNumber, headSha, items.slice(0, kept), BODY_EXCERPT_MAX);
    if (candidate.length <= budget) return candidate;
  }
  const first = items.slice(0, 1);
  if (renderJson(prNumber, headSha, first, 0).length > budget) return null;
  let low = 0;
  let high = BODY_EXCERPT_MAX;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (renderJson(prNumber, headSha, first, mid).length <= budget) low = mid;
    else high = mid - 1;
  }
  return renderJson(prNumber, headSha, first, low);
}

export function buildPrFixPrompt(input: PrFixPromptInput): string | null {
  const budget = input.maxChars ?? DEFAULT_PR_FIX_PROMPT_MAX_CHARS;
  if (!(budget > 0)) return null;
  const scope = input.scope ?? "all";
  const format = input.format ?? "markdown";
  const ordered = orderedFindings(input.findings, input.includeNit === true, scope);
  if (ordered.length === 0) return null;
  const headSha = cleanText(input.pr.headSha ?? input.pr.head_sha);
  const prNumber = input.pr.number ?? input.pr.prNumber ?? 0;
  const prepared = ordered.map(prepareFinding);
  if (format === "checklist") return buildChecklist(prepared, budget);
  if (format === "json") return buildJson(prNumber, headSha, prepared, budget);

  const target = `${cleanText(input.pr.owner)}/${cleanText(input.pr.repo)}#${prNumber}`;
  const suffix = headSha === "" ? "" : ` (head ${headSha})`;
  const header =
    format === "cursor"
      ? `@${cleanText(input.pr.repo)} Fix ${target}${suffix}:`
      : format === "codex"
        ? `Patch ${target}${headSha === "" ? "" : ` at ${headSha}`}:`
        : `Fix prompt for ${target}${suffix}`;

  // Drop lowest-priority tail items first until the prompt fits the budget.
  for (let kept = prepared.length; kept >= 1; kept -= 1) {
    const candidate = renderPrompt(header, prepared.slice(0, kept), BODY_EXCERPT_MAX);
    if (candidate.length <= budget) return candidate;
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
  return renderPrompt(header, first, low);
}
