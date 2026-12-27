/**
 * Pure review-rule validation, glob matching, unified-diff filtering, and
 * prompt helpers shared by the Worker and the runner image graph.
 *
 * No Worker- or Node-only imports: this module must stay importable from
 * `packages/runner` as well as `src/`.
 */

export const CUSTOM_RULES_MAX_CHARS = 4000;
export const REPO_BASE_RULES_MAX_CHARS = 4000;
export const REPO_BASE_RULES_PATHS = [
  ".mstar-inspector.md",
  ".github/mstar-inspector.md",
] as const;
export type RepoBaseRulesPath = (typeof REPO_BASE_RULES_PATHS)[number];
export const PATH_IGNORE_GLOBS_MAX = 50;
export const PATH_IGNORE_GLOB_MAX_CHARS = 200;
export const TARGET_BRANCHES_MAX = 30;
export const TARGET_BRANCH_MAX_CHARS = 120;

export const REVIEW_OUTPUT_LANGUAGES = [
  "auto",
  "en",
  "zh-CN",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
] as const;

export type ReviewOutputLanguage = (typeof REVIEW_OUTPUT_LANGUAGES)[number];

export type ReviewRulesValues = {
  customRules: string;
  pathIgnoreGlobs: string[];
  targetBranches: string[];
  outputLanguage: ReviewOutputLanguage;
};

/**
 * Wire shape carried through the pipeline and runner. Every field is optional
 * and omitted when empty/`auto`, so runs without rules stay byte-identical.
 */
export type ReviewPolicyInput = {
  customRules?: string;
  pathIgnoreGlobs?: string[];
  outputLanguage?: Exclude<ReviewOutputLanguage, "auto">;
  repoBaseRules?: string;
  repoBaseRulesPath?: RepoBaseRulesPath;
};

export const DEFAULT_REVIEW_RULES: ReviewRulesValues = Object.freeze({
  customRules: "",
  pathIgnoreGlobs: Object.freeze([] as string[]) as string[],
  targetBranches: Object.freeze([] as string[]) as string[],
  outputLanguage: "auto",
});

/** A validated patch; `null` restores inheritance on target rows only. */
export type ReviewRulesPatch = {
  customRules?: string | null;
  pathIgnoreGlobs?: string[] | null;
  targetBranches?: string[] | null;
  outputLanguage?: ReviewOutputLanguage | null;
};

export type ParseReviewRulesPatchResult =
  | { ok: true; patch: ReviewRulesPatch }
  | { ok: false; error: string };

const PATCH_KEYS: Record<string, true> = {
  customRules: true,
  pathIgnoreGlobs: true,
  targetBranches: true,
  outputLanguage: true,
};

export function isReviewOutputLanguage(value: unknown): value is ReviewOutputLanguage {
  return (
    typeof value === "string" &&
    (REVIEW_OUTPUT_LANGUAGES as readonly string[]).includes(value)
  );
}

/** Strip leading `./` and `/` segments and surrounding whitespace. */
export function normalizeGlobPattern(pattern: string): string {
  let out = pattern.trim();
  while (out.startsWith("./") || out.startsWith("/")) {
    out = out.startsWith("./") ? out.slice(2) : out.slice(1);
  }
  return out;
}

type GlobToken =
  | { kind: "literal"; char: string }
  | { kind: "qmark" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "gs_head" }
  | { kind: "gs_tail" };

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          // A double star followed by a slash matches zero or more whole
          // segments: gs_head is the segment boundary (can exit), gs_tail is
          // mid-segment and can only exit after consuming a slash.
          tokens.push({ kind: "gs_head" });
          tokens.push({ kind: "gs_tail" });
          i += 3;
        } else {
          tokens.push({ kind: "globstar" });
          i += 2;
        }
      } else {
        tokens.push({ kind: "star" });
        i += 1;
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
    } else {
      tokens.push({ kind: "literal", char: ch });
      i += 1;
    }
  }
  return tokens;
}

/** Epsilon closure for tokens that can match an empty run. */
function addGlobEpsilon(tokens: readonly GlobToken[], states: boolean[]): void {
  for (let i = 0; i < tokens.length; i += 1) {
    if (!states[i]) continue;
    const kind = tokens[i]!.kind;
    if (kind === "star" || kind === "globstar") {
      states[i + 1] = true;
    } else if (kind === "gs_head") {
      states[i + 2] = true;
    }
  }
}

/**
 * NFA simulation over glob tokens: linear in `value.length * tokens.length`
 * with no backtracking, so adversarial patterns cannot blow up.
 *
 * `*` matches non-`/` chars, `**` matches any chars including `/`, a double
 * star followed by a slash matches zero or more path segments, and `?`
 * matches one non-`/` char.
 */
function matchGlobTokens(tokens: readonly GlobToken[], value: string): boolean {
  const n = tokens.length;
  let curr = new Array<boolean>(n + 1).fill(false);
  curr[0] = true;
  addGlobEpsilon(tokens, curr);
  for (let v = 0; v < value.length; v += 1) {
    const ch = value[v]!;
    const next = new Array<boolean>(n + 1).fill(false);
    for (let i = 0; i < n; i += 1) {
      if (!curr[i]) continue;
      const token = tokens[i]!;
      switch (token.kind) {
        case "literal":
          if (ch === token.char) next[i + 1] = true;
          break;
        case "qmark":
          if (ch !== "/") next[i + 1] = true;
          break;
        case "star":
          if (ch !== "/") next[i] = true;
          break;
        case "globstar":
          next[i] = true;
          break;
        case "gs_head":
          if (ch === "/") next[i] = true;
          else next[i + 1] = true;
          break;
        case "gs_tail":
          if (ch === "/") next[i - 1] = true;
          else next[i] = true;
          break;
      }
    }
    addGlobEpsilon(tokens, next);
    curr = next;
  }
  return curr[n] === true;
}

/** Match `value` against `pattern` after normalizing the pattern's leading `./` or `/` segments. */
export function matchesGlob(pattern: string, value: string): boolean {
  return matchGlobTokens(tokenizeGlob(normalizeGlobPattern(pattern)), value);
}

/** True when `filePath` matches any configured path-ignore glob. */
export function matchesAnyPathIgnoreGlob(
  globs: readonly string[],
  filePath: string,
): boolean {
  if (globs.length === 0) return false;
  const normalizedPath = normalizeGlobPattern(filePath);
  return globs.some((glob) => matchesGlob(glob, normalizedPath));
}

/**
 * True when `ref` passes the target-branch filter: an empty pattern list
 * admits everything, otherwise `ref` must be non-blank and match a pattern
 * (exact or glob, case-sensitive, not path-normalized).
 */
export function matchesTargetBranch(
  patterns: readonly string[] | null | undefined,
  ref: string | null | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return true;
  const target = typeof ref === "string" ? ref.trim() : "";
  if (target.length === 0) return false;
  return patterns.some((pattern) =>
    matchGlobTokens(tokenizeGlob(pattern.trim()), target),
  );
}

export type FilteredUnifiedDiff = {
  filteredDiff: string;
  totalFiles: number;
  keptFiles: number;
  ignoredFiles: number;
};

const DIFF_HEADER = "diff --git ";

const GIT_SIMPLE_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
};

function isHexDigit(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/**
 * Decode Git's C-style quoted path escapes (octal byte sequences, `\xNN`,
 * `\"`, `\\`, `\t`, `\n`, `\r`, `\b`, `\f`, `\v`, `\a`) into UTF-8 text.
 */
function decodeGitQuotedPath(inner: string): string {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let plainStart = 0;
  const flushPlain = (end: number): void => {
    if (end <= plainStart) return;
    for (const byte of encoder.encode(inner.slice(plainStart, end))) bytes.push(byte);
  };
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== "\\") {
      i += 1;
      continue;
    }
    flushPlain(i);
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      i += 1;
    } else if (next >= "0" && next <= "7") {
      let end = i + 1;
      while (end < inner.length && end < i + 4 && inner[end]! >= "0" && inner[end]! <= "7") {
        end += 1;
      }
      bytes.push(parseInt(inner.slice(i + 1, end), 8) & 0xff);
      i = end;
    } else if (next === "x" && isHexDigit(inner[i + 2]) && isHexDigit(inner[i + 3])) {
      bytes.push(parseInt(inner.slice(i + 2, i + 4), 16));
      i += 4;
    } else if (Object.hasOwn(GIT_SIMPLE_ESCAPES, next)) {
      bytes.push(GIT_SIMPLE_ESCAPES[next]!);
      i += 2;
    } else {
      bytes.push(0x5c);
      i += 1;
    }
    plainStart = i;
  }
  flushPlain(inner.length);
  return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
}

function cleanDiffPath(raw: string): string | null {
  let value = raw;
  if (value.endsWith("\r")) value = value.slice(0, -1);
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = decodeGitQuotedPath(value.slice(1, -1));
  } else if (value.startsWith('"')) {
    value = value.slice(1);
  }
  if (value.length === 0 || value === "/dev/null") return null;
  return value;
}

function parseDiffMarkerPath(raw: string, side: "a" | "b"): string | null {
  const prefix = `${side}/`;
  const quotedPrefix = `"${side}/`;
  if (raw.startsWith(prefix)) {
    return cleanDiffPath(raw.slice(prefix.length));
  }
  if (raw.startsWith(quotedPrefix)) {
    return cleanDiffPath(`"${raw.slice(quotedPrefix.length)}`);
  }
  return null;
}

function extractHeaderBPath(headerLine: string): string | null {
  if (!headerLine.startsWith(DIFF_HEADER)) return null;
  const rest = headerLine.slice(DIFF_HEADER.length);
  const quotedB = rest.lastIndexOf(' "b/');
  const plainB = rest.lastIndexOf(" b/");
  if (plainB >= 0 && plainB > quotedB) {
    return cleanDiffPath(rest.slice(plainB + 3));
  }
  if (quotedB >= 0) {
    return cleanDiffPath(`"${rest.slice(quotedB + 4)}`);
  }
  return null;
}

function extractHeaderAPath(headerLine: string): string | null {
  if (!headerLine.startsWith(DIFF_HEADER)) return null;
  const rest = headerLine.slice(DIFF_HEADER.length);
  if (rest.startsWith("a/")) {
    const separator = rest.lastIndexOf(" b/");
    return cleanDiffPath(separator > 0 ? rest.slice(2, separator) : rest.slice(2));
  }
  if (rest.startsWith('"a/')) {
    const separator = rest.lastIndexOf(' "b/');
    return cleanDiffPath(separator > 0 ? `"${rest.slice(3, separator)}` : `"${rest.slice(3)}`);
  }
  return null;
}

/**
 * Repo-relative path of one `diff --git` block: `+++ b/<path>` first, then
 * `--- a/<path>` for deleted files (`+++ /dev/null` never yields a path),
 * then the header sides. Spaced paths keep their spaces.
 */
function extractDiffBlockPath(block: string): string | null {
  const firstLineEnd = block.indexOf("\n");
  const headerLine = firstLineEnd === -1 ? block : block.slice(0, firstLineEnd);
  let plusPath: string | null = null;
  let minusPath: string | null = null;
  let pos = firstLineEnd === -1 ? block.length : firstLineEnd + 1;
  while (pos < block.length) {
    const nl = block.indexOf("\n", pos);
    const end = nl === -1 ? block.length : nl;
    const line = block.slice(pos, end);
    if (line.startsWith("@@")) break;
    if (plusPath === null && line.startsWith("+++ ")) {
      plusPath = parseDiffMarkerPath(line.slice(4), "b");
    } else if (minusPath === null && line.startsWith("--- ")) {
      minusPath = parseDiffMarkerPath(line.slice(4), "a");
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (plusPath !== null) return plusPath;
  if (minusPath !== null) return minusPath;
  return extractHeaderBPath(headerLine) ?? extractHeaderAPath(headerLine);
}

/**
 * Split a unified diff into `diff --git` blocks, drop blocks whose
 * repo-relative path matches any ignore glob, and keep the remaining blocks
 * byte-for-byte (including the original trailing newline shape).
 */
export function filterUnifiedDiffByGlobs(
  diffText: string,
  globs: readonly string[],
): FilteredUnifiedDiff {
  if (diffText.length === 0) {
    return { filteredDiff: "", totalFiles: 0, keptFiles: 0, ignoredFiles: 0 };
  }
  const starts: number[] = [];
  let lineStart = 0;
  while (lineStart < diffText.length) {
    if (diffText.startsWith(DIFF_HEADER, lineStart)) starts.push(lineStart);
    const nl = diffText.indexOf("\n", lineStart);
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  if (starts.length === 0) {
    return { filteredDiff: diffText, totalFiles: 0, keptFiles: 0, ignoredFiles: 0 };
  }
  let filteredDiff = starts[0]! > 0 ? diffText.slice(0, starts[0]!) : "";
  let keptFiles = 0;
  for (let b = 0; b < starts.length; b += 1) {
    const start = starts[b]!;
    const end = b + 1 < starts.length ? starts[b + 1]! : diffText.length;
    const block = diffText.slice(start, end);
    const filePath = extractDiffBlockPath(block);
    if (
      filePath !== null &&
      globs.length > 0 &&
      matchesAnyPathIgnoreGlob(globs, filePath)
    ) {
      continue;
    }
    filteredDiff += block;
    keptFiles += 1;
  }
  const totalFiles = starts.length;
  return {
    filteredDiff,
    totalFiles,
    keptFiles,
    ignoredFiles: totalFiles - keptFiles,
  };
}

/**
 * Build the optional wire payload: `undefined` when every field is empty or
 * `auto`, otherwise only the non-empty fields.
 */
export function buildReviewPolicyInput(
  values: ReviewRulesValues,
): ReviewPolicyInput | undefined {
  const hasRules = values.customRules.length > 0;
  const hasGlobs = values.pathIgnoreGlobs.length > 0;
  const hasLanguage = values.outputLanguage !== "auto";
  if (!hasRules && !hasGlobs && !hasLanguage) return undefined;
  const input: ReviewPolicyInput = {};
  if (hasRules) input.customRules = values.customRules;
  if (hasGlobs) input.pathIgnoreGlobs = [...values.pathIgnoreGlobs];
  if (hasLanguage) {
    input.outputLanguage = values.outputLanguage as Exclude<ReviewOutputLanguage, "auto">;
  }
  return input;
}

function asciiLowerChar(ch: string): string {
  const code = ch.charCodeAt(0);
  return code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : ch;
}

const WORKSPACE_RULES_TAG_NAME = "workspace_review_rules";
const REPO_BASE_RULES_TAG_NAME = "repo_base_review_rules";

function matchesTagNameAt(input: string, start: number, tagName: string): boolean {
  if (start + tagName.length > input.length) return false;
  for (let k = 0; k < tagName.length; k += 1) {
    if (asciiLowerChar(input[start + k]!) !== tagName[k]) return false;
  }
  return true;
}

/**
 * Replace the `<` of any case-insensitive `<tag` or `</tag` occurrence (with
 * optional spaces/tabs/newlines before the tag name) for each listed tag so
 * content cannot close or nest the prompt fence.
 */
function neutralizeTagBreakouts(input: string, tagNames: readonly string[]): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] === "<") {
      let j = i + 1;
      if (input[j] === "/") j += 1;
      while (j < input.length) {
        const ch = input[j]!;
        if (ch !== " " && ch !== "\t" && ch !== "\n") break;
        j += 1;
      }
      if (tagNames.some((tagName) => matchesTagNameAt(input, j, tagName))) {
        out += "[";
        i += 1;
        continue;
      }
    }
    out += input[i]!;
    i += 1;
  }
  return out;
}

function stripControlCharsExceptTabNewline(input: string): string {
  let stripped = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) continue;
    stripped += input[i]!;
  }
  return stripped;
}

function truncateWithoutSplittingSurrogatePair(input: string, max: number): string {
  if (input.length <= max) return input;
  const prev = input.charCodeAt(max - 1);
  const next = input.charCodeAt(max);
  const splitsPair =
    prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return input.slice(0, splitsPair ? max - 1 : max);
}

/**
 * Sanitize owner-authored custom rules for a prompt fence: strip C0 control
 * chars except `\n`/`\t`, neutralize `<workspace_review_rules` breakout
 * attempts, and bound the result to `CUSTOM_RULES_MAX_CHARS`.
 */
export function sanitizeCustomRulesForPrompt(customRules: string): string {
  const stripped = stripControlCharsExceptTabNewline(customRules);
  const neutralized = neutralizeTagBreakouts(stripped, [WORKSPACE_RULES_TAG_NAME]);
  return neutralized.length > CUSTOM_RULES_MAX_CHARS
    ? neutralized.slice(0, CUSTOM_RULES_MAX_CHARS)
    : neutralized;
}

/**
 * Sanitize repo-base review rules for a prompt fence: strip C0 control chars
 * except `\n`/`\t`, neutralize `<repo_base_review_rules` and
 * `<workspace_review_rules` breakout attempts, then bound the result to
 * `REPO_BASE_RULES_MAX_CHARS` without splitting a surrogate pair.
 */
export function sanitizeRepoBaseRulesForPrompt(rules: string): string {
  const stripped = stripControlCharsExceptTabNewline(rules);
  const neutralized = neutralizeTagBreakouts(stripped, [
    REPO_BASE_RULES_TAG_NAME,
    WORKSPACE_RULES_TAG_NAME,
  ]);
  return truncateWithoutSplittingSurrogatePair(neutralized, REPO_BASE_RULES_MAX_CHARS);
}

const LANGUAGE_NAMES: Record<Exclude<ReviewOutputLanguage, "auto">, string> = {
  en: "English",
  "zh-CN": "Simplified Chinese",
  ja: "Japanese",
  ko: "Korean",
  es: "Spanish",
  fr: "French",
  de: "German",
};

/**
 * Prompt guidance for a non-`auto` output language; `auto` returns `""`.
 * Prose (titles, bodies, summaries, report narrative) follows the language
 * while enum values, identifiers, paths, and symbols stay exact.
 */
export function reviewOutputLanguagePrompt(language: ReviewOutputLanguage): string {
  if (language === "auto") return "";
  const name = LANGUAGE_NAMES[language];
  return `Write all human-readable prose (finding titles and bodies, the review summary, and report narrative sections) in ${name}. Keep enum values (verdict, severity, mergeClass, category, schema), code identifiers, file paths, and symbol names exactly as they are.`;
}

type FieldResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseCustomRulesField(value: unknown, allowNull: boolean): FieldResult<string | null> {
  if (value === null) {
    return allowNull
      ? { ok: true, value: null }
      : { ok: false, error: "customRules cannot be null" };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "customRules must be a string" };
  }
  const trimmed = value.trim();
  if (trimmed.length > CUSTOM_RULES_MAX_CHARS) {
    return {
      ok: false,
      error: `customRules must be at most ${CUSTOM_RULES_MAX_CHARS} characters`,
    };
  }
  return { ok: true, value: trimmed };
}

function parsePathIgnoreGlobsField(
  value: unknown,
  allowNull: boolean,
): FieldResult<string[] | null> {
  if (value === null) {
    return allowNull
      ? { ok: true, value: null }
      : { ok: false, error: "pathIgnoreGlobs cannot be null" };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: "pathIgnoreGlobs must be an array of glob strings" };
  }
  if (value.length > PATH_IGNORE_GLOBS_MAX) {
    return {
      ok: false,
      error: `pathIgnoreGlobs must contain at most ${PATH_IGNORE_GLOBS_MAX} entries`,
    };
  }
  const globs: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") {
      return { ok: false, error: "pathIgnoreGlobs entries must be strings" };
    }
    const normalized = normalizeGlobPattern(entry);
    if (normalized.length === 0 || normalized.length > PATH_IGNORE_GLOB_MAX_CHARS) {
      return {
        ok: false,
        error: `each pathIgnoreGlobs entry must be 1-${PATH_IGNORE_GLOB_MAX_CHARS} characters`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      globs.push(normalized);
    }
  }
  return { ok: true, value: globs };
}

function parseTargetBranchesField(
  value: unknown,
  allowNull: boolean,
): FieldResult<string[] | null> {
  if (value === null) {
    return allowNull
      ? { ok: true, value: null }
      : { ok: false, error: "targetBranches cannot be null" };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: "targetBranches must be an array of branch strings" };
  }
  if (value.length > TARGET_BRANCHES_MAX) {
    return {
      ok: false,
      error: `targetBranches must contain at most ${TARGET_BRANCHES_MAX} entries`,
    };
  }
  const branches: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return { ok: false, error: "targetBranches entries must be strings" };
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0 || trimmed.length > TARGET_BRANCH_MAX_CHARS) {
      return {
        ok: false,
        error: `each targetBranches entry must be 1-${TARGET_BRANCH_MAX_CHARS} characters`,
      };
    }
    branches.push(trimmed);
  }
  return { ok: true, value: branches };
}

function parseOutputLanguageField(
  value: unknown,
  allowNull: boolean,
): FieldResult<ReviewOutputLanguage | null> {
  if (value === null) {
    return allowNull
      ? { ok: true, value: null }
      : { ok: false, error: "outputLanguage cannot be null" };
  }
  if (!isReviewOutputLanguage(value)) {
    return {
      ok: false,
      error: `outputLanguage must be one of: ${REVIEW_OUTPUT_LANGUAGES.join(", ")}`,
    };
  }
  return { ok: true, value };
}

/**
 * Validate and normalize an untrusted review-rules patch. Omitted fields stay
 * absent; `null` restores inheritance when `allowNull` is true and is
 * rejected otherwise.
 */
export function parseReviewRulesPatch(
  raw: unknown,
  options: { allowNull: boolean },
): ParseReviewRulesPatchResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "review rules patch must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (PATCH_KEYS[key] !== true) {
      return { ok: false, error: `unknown review rules field: ${key}` };
    }
  }
  const patch: ReviewRulesPatch = {};
  if (Object.prototype.hasOwnProperty.call(record, "customRules")) {
    const parsed = parseCustomRulesField(record.customRules, options.allowNull);
    if (!parsed.ok) return parsed;
    patch.customRules = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(record, "pathIgnoreGlobs")) {
    const parsed = parsePathIgnoreGlobsField(record.pathIgnoreGlobs, options.allowNull);
    if (!parsed.ok) return parsed;
    patch.pathIgnoreGlobs = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(record, "targetBranches")) {
    const parsed = parseTargetBranchesField(record.targetBranches, options.allowNull);
    if (!parsed.ok) return parsed;
    patch.targetBranches = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(record, "outputLanguage")) {
    const parsed = parseOutputLanguageField(record.outputLanguage, options.allowNull);
    if (!parsed.ok) return parsed;
    patch.outputLanguage = parsed.value;
  }
  return { ok: true, patch };
}

const POLICY_KEYS: Record<string, true> = {
  customRules: true,
  pathIgnoreGlobs: true,
  outputLanguage: true,
  repoBaseRules: true,
  repoBaseRulesPath: true,
};

export type ParseReviewPolicyInputResult =
  | { ok: true; value: ReviewPolicyInput }
  | { ok: false; error: string };

/**
 * Validate an optional wire review-policy object carried through the pipeline
 * and runner input. Unknown keys, nulls, out-of-bounds values, and the `auto`
 * output language are rejected; present fields are normalized like a patch.
 */
export function parseReviewPolicyInput(raw: unknown): ParseReviewPolicyInputResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "reviewPolicy must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (POLICY_KEYS[key] !== true) {
      return { ok: false, error: `unknown reviewPolicy field: ${key}` };
    }
  }
  const value: ReviewPolicyInput = {};
  if (Object.prototype.hasOwnProperty.call(record, "customRules")) {
    const parsed = parseCustomRulesField(record.customRules, false);
    if (!parsed.ok) return parsed;
    if (parsed.value === null) return { ok: false, error: "customRules cannot be null" };
    value.customRules = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(record, "pathIgnoreGlobs")) {
    const parsed = parsePathIgnoreGlobsField(record.pathIgnoreGlobs, false);
    if (!parsed.ok) return parsed;
    if (parsed.value === null) return { ok: false, error: "pathIgnoreGlobs cannot be null" };
    value.pathIgnoreGlobs = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(record, "outputLanguage")) {
    const parsed = parseOutputLanguageField(record.outputLanguage, false);
    if (!parsed.ok) return parsed;
    if (parsed.value === null || parsed.value === "auto") {
      return { ok: false, error: 'outputLanguage must be a non-"auto" review output language' };
    }
    value.outputLanguage = parsed.value;
  }
  if (Object.prototype.hasOwnProperty.call(record, "repoBaseRules")) {
    const rawRules = record.repoBaseRules;
    if (typeof rawRules !== "string") {
      return { ok: false, error: "repoBaseRules must be a string" };
    }
    const trimmed = rawRules.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: "repoBaseRules must not be empty" };
    }
    if (trimmed.length > REPO_BASE_RULES_MAX_CHARS) {
      return {
        ok: false,
        error: `repoBaseRules must be at most ${REPO_BASE_RULES_MAX_CHARS} characters`,
      };
    }
    value.repoBaseRules = trimmed;
  }
  if (Object.prototype.hasOwnProperty.call(record, "repoBaseRulesPath")) {
    const rawPath = record.repoBaseRulesPath;
    if (
      typeof rawPath !== "string" ||
      !(REPO_BASE_RULES_PATHS as readonly string[]).includes(rawPath)
    ) {
      return {
        ok: false,
        error: `repoBaseRulesPath must be one of: ${REPO_BASE_RULES_PATHS.join(", ")}`,
      };
    }
    value.repoBaseRulesPath = rawPath as RepoBaseRulesPath;
  }
  return { ok: true, value };
}
