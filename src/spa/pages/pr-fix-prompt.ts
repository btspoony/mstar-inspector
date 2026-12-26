/** Default character budget for a copied fix prompt. */
export const DEFAULT_PR_FIX_PROMPT_MAX_CHARS = 12000;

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
};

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
): PrFixPromptFinding[] {
  return findings
    .map((finding, index) => ({ finding, index, mergeClass: mergeClassOf(finding) }))
    .filter(({ mergeClass }) => includeNit || mergeClass !== "nit")
    .sort((a, b) => {
      const rankDiff =
        (MERGE_CLASS_RANK[a.mergeClass] ?? 2.5) - (MERGE_CLASS_RANK[b.mergeClass] ?? 2.5);
      return rankDiff !== 0 ? rankDiff : a.index - b.index;
    })
    .map(({ finding }) => finding);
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
  };
}

function sliceWithoutSplittingPair(text: string, end: number): string {
  if (end <= 0) return "";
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
  const content = [
    header,
    ...items.map((item, index) => formatItem(item, index, bodyLimit)),
    PR_FIX_PROMPT_VERIFICATION_INSTRUCTION,
  ].join("\n\n");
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

export function buildPrFixPrompt(input: PrFixPromptInput): string | null {
  const budget = input.maxChars ?? DEFAULT_PR_FIX_PROMPT_MAX_CHARS;
  if (!(budget > 0)) return null;
  const ordered = orderedFindings(input.findings, input.includeNit === true);
  if (ordered.length === 0) return null;
  const headSha = cleanText(input.pr.headSha ?? input.pr.head_sha);
  const prNumber = input.pr.number ?? input.pr.prNumber ?? 0;
  const header = `Fix prompt for ${cleanText(input.pr.owner)}/${cleanText(input.pr.repo)}#${prNumber}${headSha === "" ? "" : ` (head ${headSha})`}`;
  const prepared = ordered.map(prepareFinding);

  // Drop lowest-priority tail items first; the fence length is recomputed per render.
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
