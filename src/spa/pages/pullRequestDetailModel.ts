import { FINDING_SEVERITIES, isFindingSeverity } from "../../contracts/finding-severity";
import { t, type Locale } from "../../i18n";
import { CATCH_ALL_SEVERITY } from "./data";
import type { PullRequestCounts, PullRequestFinding } from "./data";

/** The three record families the detail face switches between. */
export type RecordFamily = "findings" | "reviews" | "failures";

const SEVERITY_PRESENTATION = {
  "must-fix": { labelKey: "pullRequests.severityMustFix", tone: "danger" },
  "should-fix": { labelKey: "pullRequests.severityShouldFix", tone: "warn" },
  "may-fix": { labelKey: "pullRequests.severityMayFix", tone: "accent" },
  nit: { labelKey: "pullRequests.severityNit", tone: "neutral" },
} as const;

export const SEVERITY_GROUPS = FINDING_SEVERITIES.map((severity) => ({
  severity,
  ...SEVERITY_PRESENTATION[severity],
}));

const OTHER_BUCKET = {
  key: CATCH_ALL_SEVERITY,
  labelKey: "pullRequests.severityOther",
  tone: "neutral",
} as const;

/**
 * The findings filter's choices: the merge-class vocabulary, then the
 * catch-all bucket. The catch-all is a filter mode of its own (the route's
 * `unclassified` flag), so offering it here never asks the route to accept a
 * fifth severity spelling.
 */
export const SEVERITY_FILTER_OPTIONS = [
  ...SEVERITY_GROUPS.map(({ severity, labelKey }) => ({ key: severity, labelKey })),
  { key: OTHER_BUCKET.key, labelKey: OTHER_BUCKET.labelKey },
];

/** A tone a severity bucket can wear. */
export type SeverityTone = "danger" | "warn" | "accent" | "neutral";

/** Parse `caps` from a string[] or a JSON-encoded/plain string into a clean list. */
export function parseCapsList(raw: unknown): string[] {
  let value = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return [];
    try {
      value = JSON.parse(trimmed);
    } catch {
      return trimmed
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
    }
  }
  if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

export type InlineSegment = { kind: "text" | "code"; value: string };
export type FindingBlock =
  | { kind: "text"; segments: InlineSegment[] }
  | { kind: "code"; code: string };

function textSegments(chunk: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  const pushText = (part: string): void => {
    const clean = part.replace(/`+/g, "");
    if (clean !== "") segments.push({ kind: "text", value: clean });
  };
  const re = /`([^`\n]+)`/g;
  let last = 0;
  for (const match of chunk.matchAll(re)) {
    const index = match.index ?? 0;
    pushText(chunk.slice(last, index));
    segments.push({ kind: "code", value: match[1] ?? "" });
    last = index + match[0].length;
  }
  pushText(chunk.slice(last));
  return segments;
}

/**
 * Split model finding/fix markdown into plain text (with inline-code spans)
 * and fenced code blocks so JSX renders them as text nodes without raw
 * markdown fences or a single backtick delimiter leaking into the DOM.
 */
export function parseFindingBlocks(text: string): FindingBlock[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const blocks: FindingBlock[] = [];
  const pushText = (chunk: string): void => {
    const segments = textSegments(chunk);
    if (segments.length > 0) blocks.push({ kind: "text", segments });
  };
  const lines = normalized.split("\n");
  let textLines: string[] = [];
  const flushText = (): void => {
    if (textLines.length === 0) return;
    pushText(textLines.join("\n"));
    textLines = [];
  };
  let cursor = 0;
  while (cursor < lines.length) {
    const opening = /^(`{3,})[^`]*$/.exec(lines[cursor] ?? "");
    if (opening === null) {
      textLines.push(lines[cursor] ?? "");
      cursor += 1;
      continue;
    }
    const fenceLength = opening[1]?.length ?? 3;
    const start = cursor;
    cursor += 1;
    const codeLines: string[] = [];
    let closed = false;
    while (cursor < lines.length) {
      const closing = /^(`{3,})\s*$/.exec(lines[cursor] ?? "");
      if (closing !== null && (closing[1]?.length ?? 0) >= fenceLength) {
        closed = true;
        cursor += 1;
        break;
      }
      codeLines.push(lines[cursor] ?? "");
      cursor += 1;
    }
    if (!closed) {
      textLines.push(...lines.slice(start, cursor));
      continue;
    }
    flushText();
    blocks.push({ kind: "code", code: codeLines.join("\n") });
  }
  flushText();
  return blocks;
}

type SeverityGroup = {
  key: string;
  label: string;
  tone: SeverityTone;
  items: { finding: PullRequestFinding; index: number }[];
};

/**
 * The family the face opens on. The head carries only totals, so the order is
 * the one the counts can answer: records first, history last. The findings
 * family is ensured first when it has any row, failures next, and reviews —
 * the history — only when the PR has nothing else.
 */
export function defaultFamily(counts: PullRequestCounts): RecordFamily {
  if (counts.findings > 0) return "findings";
  if (counts.failures > 0) return "failures";
  return "reviews";
}

/** Findings bucketed by severity, empty groups dropped, `other` last. */
export function severityGroups(
  locale: Locale,
  findings: readonly PullRequestFinding[],
): SeverityGroup[] {
  const indexed = findings.map((finding, index) => ({ finding, index }));
  const groups: SeverityGroup[] = SEVERITY_GROUPS.map((group) => ({
    key: group.severity,
    label: t(locale, group.labelKey),
    tone: group.tone,
    items: indexed.filter(({ finding }) => finding.severity === group.severity),
  }));
  const other = indexed.filter(({ finding }) => !isFindingSeverity(finding.severity));
  if (other.length > 0) {
    groups.push({
      key: OTHER_BUCKET.key,
      label: t(locale, OTHER_BUCKET.labelKey),
      tone: OTHER_BUCKET.tone,
      items: other,
    });
  }
  return groups.filter((group) => group.items.length > 0);
}

/** One rendered `label count` pair on a review row's second line. */
type ReviewClassCount = { key: string; label: string; count: number };

/**
 * A review round's tally as the row's second line reads it: the merge-class
 * vocabulary in `SEVERITY_GROUPS` order (non-zero only), then one `other`
 * entry summing every spelling outside the vocabulary. M1-era rounds tallied
 * `critical | warning | suggestion | info`; those keys are not in the
 * vocabulary, so without this bucket they would render no breakdown at all.
 */
export function reviewClassCounts(
  locale: Locale,
  counts: Record<string, number>,
): ReviewClassCount[] {
  const rows: ReviewClassCount[] = SEVERITY_GROUPS.map((group) => ({
    key: group.severity,
    label: t(locale, group.labelKey),
    count: counts[group.severity] ?? 0,
  })).filter(({ count }) => count > 0);
  let other = 0;
  for (const [key, count] of Object.entries(counts)) {
    if (!isFindingSeverity(key)) other += count;
  }
  if (other > 0) {
    rows.push({ key: OTHER_BUCKET.key, label: t(locale, OTHER_BUCKET.labelKey), count: other });
  }
  return rows;
}

/** A tone the timeline and the verdict surfaces can wear. */
export type ActivityTone = "danger" | "warn" | "success" | "neutral";

const VERDICT_TONES: Record<string, ActivityTone> = {
  "ship it": "success",
  approve: "success",
  pass: "success",
  "fix prompt": "warn",
  "needs fixes": "danger",
  request_changes: "danger",
  blocked: "danger",
  incomplete: "danger",
  comment: "neutral",
  info: "neutral",
};

/* Scored labels that override score bands; `fix prompt` intentionally uses the score bands. */
const SCORED_LABEL_TONES: Record<string, ActivityTone> = {
  "ship it": "success",
  approve: "success",
  pass: "success",
  "needs fixes": "danger",
  request_changes: "danger",
  blocked: "danger",
  incomplete: "danger",
  comment: "neutral",
  info: "neutral",
};

const SCORED_VERDICT_PATTERN = /^(\d+)\s*[·•]\s*(.+)$/;

export function verdictTone(verdict: string): ActivityTone {
  const normalized = verdict.trim().toLowerCase();
  const scored = SCORED_VERDICT_PATTERN.exec(normalized);
  if (scored !== null) {
    const labelTone = SCORED_LABEL_TONES[(scored[2] ?? "").trim()];
    if (labelTone !== undefined) return labelTone;
    const score = Number(scored[1]);
    if (score < 60) return "danger";
    if (score < 80) return "warn";
    return "success";
  }
  return VERDICT_TONES[normalized] ?? "neutral";
}

const SYNTHETIC_BOT_PREFIX = /^b\d+-/;

/**
 * `model · provider`, the separator dropped when the payload records no
 * provider. Takes the attribution fields alone: the paged rows and the head's
 * newest review share them, and nothing else here.
 */
export function reviewAttribution(
  locale: Locale,
  review: { model: string; provider: string },
): string {
  const model = review.model.trim().replace(SYNTHETIC_BOT_PREFIX, "");
  const provider = review.provider.trim().replace(SYNTHETIC_BOT_PREFIX, "");
  if (provider === "") return model;
  if (model === "") return provider;
  if (provider === model) return model;
  return t(locale, "pullRequests.reviewMeta", { model, provider });
}

/**
 * A round's wall clock as the row prints it: whole seconds under a minute,
 * otherwise `m`/`s`. Rounds run for minutes, not days, so no date library (and
 * no hour form) earns its place here; a sub-second run rounds to 0s.
 */
export function formatReviewDuration(locale: Locale, durationMs: number): string {
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return t(locale, "pullRequests.reviewDurationSeconds", { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  return t(locale, "pullRequests.reviewDurationMinutes", { minutes, seconds: totalSeconds % 60 });
}

const ID_LITERAL = /^[A-Za-z0-9-]$/;

/**
 * A record body's element id. The key is ENCODED rather than sanitized:
 * folding every run of other characters to one dash maps distinct keys
 * (`2026-11-01 08:00:00` and `2026-11-01-08:00:00`) onto one id, which
 * duplicates the DOM id and points `aria-controls` at another record's body.
 * An escape starts with `_`, which is never literal, so the encoding is
 * injective.
 */
export function recordId(baseId: string, key: string): string {
  let encoded = "";
  for (const char of key) {
    encoded += ID_LITERAL.test(char) ? char : `_${(char.codePointAt(0) ?? 0).toString(16)}_`;
  }
  return `${baseId}-${encoded}`;
}

/**
 * A fold control's accessible name: the action, the record it folds, and
 * the record's position. The position is the row's rendered order in its
 * group, so two records that share a title (or a verdict and sha) still read
 * as two controls, and a record with no identity text (a coerced-empty title
 * or verdict) is named by its position alone. It need not be the identity
 * the fold state is keyed by — findings key folding on the payload index
 * while announcing the rendered position.
 * The sentence's punctuation belongs to the locale keys, not to this function.
 */
export function foldLabel(
  locale: Locale,
  open: boolean,
  record: string,
  position: number,
): string {
  const action = t(locale, open ? "pullRequests.collapse" : "pullRequests.expand");
  return record === ""
    ? t(locale, "pullRequests.foldLabelBare", { action, position })
    : t(locale, "pullRequests.foldLabel", { action, record, position });
}

/** The copy action's label: its action while idle, its transient outcome after a press. */
export function copyOutcomeLabel(
  locale: Locale,
  outcome: "copied" | "failed" | undefined,
): string {
  if (outcome === "copied") return t(locale, "pullRequests.copyCopied");
  if (outcome === "failed") return t(locale, "pullRequests.copyFailed");
  return t(locale, "pullRequests.copyError");
}

/** How long the copy action's outcome stays on the button before it reverts. */
export const COPY_OUTCOME_MS = 2000;
