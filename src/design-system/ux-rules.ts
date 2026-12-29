/**
 * why: The static UX grammar and drift rules (spec §4) live apart from the
 * design-system-check CLI so fixture tests can prove detection without process
 * I/O. Every helper is pure: it consumes source text, never executes code and
 * never imports the SPA, the filesystem, the network or a browser.
 */

export type RuleId =
  | "save-labels"
  | "raw-enum-options"
  | "retired-primitives"
  | "config-ownership"
  | "table-group-count"
  | "unit-in-cell"
  | "list-page-metric-band"
  | "stale-tenant-copy"
  | "single-source-sizing";

type UxFinding = {
  rule: RuleId;
  file: string;
  line: number;
  key: string;
  message: string;
};

type UxRuleReport = {
  findings: UxFinding[];
  checkedFiles: number;
};

type PageId =
  | "repositories"
  | "apps"
  | "bots"
  | "members"
  | "plan-usage"
  | "configuration";

export type DriftReport = {
  pages: Array<{ page: PageId; hard: number; soft: number; total: number }>;
  coreAdminNoise: number;
};

export type UxSourceFile = {
  readonly file: string;
  readonly text: string;
};

type UxAllowlistEntry = {
  readonly rule: RuleId;
  readonly file: string;
  readonly key: string;
  readonly expires: string;
  readonly approvedBy: string;
};

/**
 * Final allowlist is intentionally empty. A future transitional entry must be
 * keyed, expiring and PM-approved; no generic waiver exists.
 */
export const UX_ALLOWLIST: readonly UxAllowlistEntry[] = [];

const RETIRED_PRIMITIVES = ["StatGrid", "StatCard"] as const;

export const LIST_PAGE_ROOTS = [
  "src/spa/pages/BotsPage.tsx",
  "src/spa/pages/AppsPage.tsx",
  "src/spa/pages/TargetsPage.tsx",
  "src/spa/pages/MembersPage.tsx",
] as const;

/**
 * Deliberately narrow stale/contradictory phrases. Generic `Bot` in zh-CN is
 * not banned: legitimate existing keys use the token and would exceed the 20%
 * false-positive falsifier. `your own GitHub App` is narrowed to the review
 * claim so the valid create-an-App instruction stays allowed.
 */
export const BANNED_TENANT_COPY_PATTERNS = [
  "共享机器人仍在「全部」下",
  "「全部」",
  "Shared bots stay under All",
  "under All",
  "请使用本工作区拥有的 GitHub App",
  "本工作区自有的 GitHub App",
  "GitHub App this workspace owns",
  "your own GitHub Apps review",
  "由你自有的 GitHub App",
  "your own GitHub App review",
] as const;

type ConfigOwner = "platform" | "workspace" | "app";

type UxConfigOwnershipRow = {
  readonly key: string;
  readonly owner: ConfigOwner;
  readonly forbiddenFiles: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly tokens: readonly string[];
};

const TENANT_SETTINGS_FILES = [
  "src/spa/pages/WorkspaceSettingsPage.tsx",
  "src/spa/pages/SettingsPage.tsx",
] as const;

export const UX_CONFIG_OWNERSHIP: readonly UxConfigOwnershipRow[] = [
  {
    key: "review.concurrency.system",
    owner: "platform",
    forbiddenFiles: TENANT_SETTINGS_FILES,
    forbiddenPaths: ["/api/settings/concurrency"],
    tokens: [
      "review.concurrency.system",
      "SYSTEM_CONCURRENCY_KEY",
      "WorkspaceConcurrencyCard",
      "/api/settings/concurrency",
    ],
  },
  {
    key: "review.concurrency.workspace_default",
    owner: "platform",
    forbiddenFiles: TENANT_SETTINGS_FILES,
    forbiddenPaths: ["/api/settings/concurrency"],
    tokens: [
      "review.concurrency.workspace_default",
      "WORKSPACE_CONCURRENCY_KEY",
      "max_concurrent_reviews",
      "WorkspaceConcurrencyCard",
      "/api/settings/concurrency",
    ],
  },
  {
    key: "review.multi_push.strategy",
    owner: "platform",
    forbiddenFiles: TENANT_SETTINGS_FILES,
    forbiddenPaths: ["/api/settings/multi-push"],
    tokens: [
      "review.multi_push.strategy",
      "MULTI_PUSH_STRATEGY_KEY",
      "multi_push_strategy",
      "WorkspaceMultiPushCards",
      "/api/settings/multi-push",
    ],
  },
  {
    key: "review.multi_push.rapid_push_debounce_ms",
    owner: "platform",
    forbiddenFiles: TENANT_SETTINGS_FILES,
    forbiddenPaths: ["/api/settings/multi-push"],
    tokens: [
      "review.multi_push.rapid_push_debounce_ms",
      "RAPID_PUSH_DEBOUNCE_KEY",
      "rapid_push_debounce_ms",
      "WorkspaceMultiPushCards",
      "/api/settings/multi-push",
    ],
  },
  {
    key: "workspace.check_min_score",
    owner: "workspace",
    forbiddenFiles: TENANT_SETTINGS_FILES,
    forbiddenPaths: ["/api/settings/check-min-score"],
    tokens: [
      "WorkspaceCheckMinScoreCard",
      "workspace.checkMinScore",
      "check_min_score",
      "/api/settings/check-min-score",
    ],
  },
];

type CoreAdminNoisePattern = {
  readonly id: string;
  readonly page: PageId;
  readonly file: string;
  readonly tokens: readonly string[];
};

const MEMBERS_PAGE = "src/spa/pages/MembersPage.tsx";
const WORKSPACE_SETTINGS_PAGE = "src/spa/pages/WorkspaceSettingsPage.tsx";
const SETTINGS_PAGE = "src/spa/pages/SettingsPage.tsx";
const WORKSPACE_BILLING_CARD = "src/spa/pages/WorkspaceBillingCard.tsx";
const ZH_DICTIONARY = "src/i18n/zh-CN.ts";

/** One stable id per M1–M3, Q1–Q10, C1–C9 baseline artifact (22 maximum). */
const CORE_ADMIN_NOISE_PATTERNS: readonly CoreAdminNoisePattern[] = [
  { id: "M1", page: "members", file: MEMBERS_PAGE, tokens: ["members.planLabel"] },
  { id: "M2", page: "members", file: MEMBERS_PAGE, tokens: ["members.reviewAttemptsLabel"] },
  { id: "M3", page: "members", file: MEMBERS_PAGE, tokens: ["StatGrid", "StatCard"] },
  {
    id: "Q1",
    page: "plan-usage",
    file: WORKSPACE_SETTINGS_PAGE,
    tokens: ["ReviewUsageCard", "WorkspaceBillingCard"],
  },
  { id: "Q2", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["quotaNoLimit"] },
  { id: "Q3", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["quotaSplitLabel"] },
  { id: "Q4", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["quotaVersion"] },
  { id: "Q5", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["quotaBasis"] },
  { id: "Q6", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["billingCreditsAvailable"] },
  { id: "Q7", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["billingCreditsBalance"] },
  { id: "Q8", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["billingCreditsIncluded"] },
  { id: "Q9", page: "plan-usage", file: ZH_DICTIONARY, tokens: ["billingCreditsReserved"] },
  {
    id: "Q10",
    page: "plan-usage",
    file: WORKSPACE_BILLING_CARD,
    tokens: ["billingPeriodNone", "billingManage", "billingCancel"],
  },
  {
    id: "C1",
    page: "configuration",
    file: WORKSPACE_SETTINGS_PAGE,
    tokens: ["WorkspaceConcurrencyCard"],
  },
  { id: "C2", page: "configuration", file: SETTINGS_PAGE, tokens: ["preempt", "coalesce_wait"] },
  { id: "C3", page: "configuration", file: SETTINGS_PAGE, tokens: ["rapidPushDebounceMs"] },
  {
    id: "C4",
    page: "configuration",
    file: WORKSPACE_SETTINGS_PAGE,
    tokens: ["WorkspaceCheckMinScoreCard"],
  },
  { id: "C5", page: "configuration", file: ZH_DICTIONARY, tokens: ["nameSave"] },
  { id: "C6", page: "configuration", file: ZH_DICTIONARY, tokens: ["concurrencySave"] },
  { id: "C7", page: "configuration", file: ZH_DICTIONARY, tokens: ["checkMinScoreSave"] },
  { id: "C8", page: "configuration", file: ZH_DICTIONARY, tokens: ["multiPushStrategySave"] },
  { id: "C9", page: "configuration", file: ZH_DICTIONARY, tokens: ["rapidPushDebounceSave"] },
];

type DriftPage = {
  readonly page: PageId;
  readonly label: string;
  readonly roots: readonly string[];
};

export const DRIFT_PAGES: readonly DriftPage[] = [
  { page: "repositories", label: "Repositories", roots: ["src/spa/pages/TargetsPage.tsx"] },
  { page: "apps", label: "Apps", roots: ["src/spa/pages/AppsPage.tsx"] },
  { page: "bots", label: "Bots", roots: ["src/spa/pages/BotsPage.tsx"] },
  { page: "members", label: "Members", roots: [MEMBERS_PAGE] },
  {
    page: "plan-usage",
    label: "Plan & Usage",
    roots: [WORKSPACE_SETTINGS_PAGE, "src/spa/pages/WorkspacePlanUsage.tsx"],
  },
  {
    page: "configuration",
    label: "Configuration",
    roots: [WORKSPACE_SETTINGS_PAGE, SETTINGS_PAGE],
  },
];

export const DRIFT_THRESHOLDS = {
  maxHardPerPage: 0,
  maxTotalPerPage: 1,
  maxCoreAdminNoise: 2,
  targetCoreAdminNoise: 0,
} as const;

const ROUTE_FILE = "src/dashboard/index.ts";
const SAVE_KEY_PATTERN = /(?:save|Save)/;
const ALLOWED_SAVE_VALUES: Record<string, true> = {
  "保存": true,
  "保存中…": true,
  Save: true,
  "Saving…": true,
};
// `Saved.` is status copy, not a save button label; a save label starts with
// the standalone verb "Save" or with 保存.
const SAVE_LABEL_START = /^(?:保存|Save(?![A-Za-z]))/;
const SELECT_ITEM = /<SelectItem(?=[\s/>])/g;
const SELECT_ITEM_CLOSE = "</SelectItem>";
const HEADING_TAG = /<h[1-6]\b[^>]*\bclassName\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/g;
const RAW_HEADING_WEIGHT = /^font-(?:medium|semibold|bold)$/;
const RAW_HEADING_SIZE = /^text-(?:base|lg|xl|[2-6]xl)$/;
const TABLE_CELL_OPEN = /<TableCell\b/g;
const TABLE_CELL_CLOSE = "</TableCell>";
const JUSTIFY_BETWEEN = /\bjustify-between\b/;
const GROUP_COUNT = /\b(?:[A-Za-z_$][\w$]*\.)*rows\.length\b|\bcount\b/;
const METRIC_BAND_JSX = /<MetricBand(?=[\s/>])/g;
const CREDIT_FORMATTER = /\b(?:formatCredits|formatCreditMicros|formatSignedCreditMicros)\s*\(/g;
const CHAINED_SUFFIX =
  /^\.slice\(\s*0\s*,\s*-\s*" Credits"\.length\s*\)|^\.replace\(\s*\/ Credits\$\s*\/\s*,\s*""\s*\)/;
const ROW_CELL_TAGS = ["li", "tr", "td", "dd", "TableCell", "TableRow"] as const;
const CONTAINER_TAGS = ["table", "tbody", "dl", "ul", "ol", "details", "Table", "TableBody"] as const;
const RENDER_ITEM = /\brenderItem\s*=\s*\{/g;
const ROW_SLOT_TAG = /<(div|li|tr)\b/g;
const TOP_LEVEL_DICTIONARY = /^src\/i18n\/[^/]+\.ts$/;

function normalizePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function sourceMap(files: readonly UxSourceFile[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const source of files) {
    const file = normalizePath(source.file);
    if (!map.has(file)) map.set(file, source.text);
  }
  return map;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Token match: identifier edges get boundaries so `nameSave` misses `nameSaved`. */
function tokenPattern(token: string): RegExp {
  const leading = /^[A-Za-z0-9_$]/.test(token) ? "\\b" : "";
  const trailing = /[A-Za-z0-9_$]$/.test(token) ? "\\b" : "";
  return new RegExp(`${leading}${escapeRegExp(token)}${trailing}`);
}

function findToken(text: string, token: string): { index: number; token: string } | null {
  const match = tokenPattern(token).exec(text);
  return match === null ? null : { index: match.index, token };
}

function findAnyToken(
  text: string,
  tokens: readonly string[],
): { index: number; token: string } | null {
  let best: { index: number; token: string } | null = null;
  for (const token of tokens) {
    const found = findToken(text, token);
    if (found !== null && (best === null || found.index < best.index)) best = found;
  }
  return best;
}

function stripBlockComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[ \t])\/\/[^\n]*/gm, (comment, lead: string) =>
      `${lead}${" ".repeat(comment.length - lead.length)}`,
    );
}

/** Comment stripper for `.ts` dictionaries; preserves offsets and newlines. */
function stripTsComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < text.length) {
        const inner = text[i] ?? "";
        out += inner;
        i += 1;
        if (inner === "\\" && i < text.length) {
          out += text[i] ?? "";
          i += 1;
          continue;
        }
        if (inner === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out += text[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < text.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/.test(text[i] ?? "")) i += 1;
  return i;
}

type ParsedString = { value: string; end: number };

function readString(text: string, index: number): ParsedString | null {
  const quote = text[index];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let i = index + 1;
  let value = "";
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      const escaped = text[i + 1] ?? "";
      if (escaped === "n") value += "\n";
      else if (escaped === "t") value += "\t";
      else value += escaped;
      i += 2;
      continue;
    }
    if (ch === quote) return { value, end: i + 1 };
    value += ch;
    i += 1;
  }
  return null;
}

function skipBalanced(text: string, index: number, open: string, close: string): number {
  let depth = 0;
  let i = index;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const read = readString(text, i);
      if (read === null) return text.length;
      i = read.end;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

function skipExpression(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const read = readString(text, i);
      if (read === null) return text.length;
      i = read.end;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") {
      const close = ch === "{" ? "}" : ch === "[" ? "]" : ")";
      i = skipBalanced(text, i, ch, close);
      continue;
    }
    if (ch === "," || ch === "}") return i;
    i += 1;
  }
  return i;
}

type DictionaryEntry = { key: string; value: string; line: number };

function parseObjectEntries(
  text: string,
  openIndex: number,
  path: readonly string[],
  out: DictionaryEntry[],
): number {
  let i = openIndex + 1;
  while (i < text.length) {
    i = skipWhitespace(text, i);
    const current = text[i] ?? "";
    if (current === "}") return i + 1;
    if (current === ",") {
      i += 1;
      continue;
    }
    let key: string;
    const keyIndex = i;
    if (current === '"' || current === "'" || current === "`") {
      const read = readString(text, i);
      if (read === null) return text.length;
      key = read.value;
      i = read.end;
    } else {
      const match = /^[A-Za-z0-9_$-]+/.exec(text.slice(i));
      if (match === null) {
        i = skipExpression(text, i) + 1;
        continue;
      }
      key = match[0];
      i += key.length;
    }
    i = skipWhitespace(text, i);
    if (text[i] !== ":") {
      i = skipExpression(text, i) + 1;
      continue;
    }
    i = skipWhitespace(text, i + 1);
    const valueChar = text[i] ?? "";
    if (valueChar === '"' || valueChar === "'" || valueChar === "`") {
      const read = readString(text, i);
      if (read === null) return text.length;
      out.push({ key: [...path, key].join("."), value: read.value, line: lineAt(text, keyIndex) });
      i = read.end;
      continue;
    }
    if (valueChar === "{") {
      i = parseObjectEntries(text, i, [...path, key], out);
      continue;
    }
    if (valueChar === "[") {
      i = skipBalanced(text, i, "[", "]");
      continue;
    }
    i = skipExpression(text, i);
  }
  return i;
}

function dictionaryEntries(text: string): DictionaryEntry[] {
  const source = stripTsComments(text);
  const entries: DictionaryEntry[] = [];
  const declaration = /\b(?:(?:export\s+)?const\s+[A-Za-z0-9_$]+[^=]*=\s*\{|export\s+default\s*\{)/g;
  for (let match = declaration.exec(source); match !== null; match = declaration.exec(source)) {
    const open = match.index + match[0].length - 1;
    const end = parseObjectEntries(source, open, [], entries);
    declaration.lastIndex = Math.max(declaration.lastIndex, end);
  }
  return entries;
}

function dedupeAndSort(findings: readonly UxFinding[]): UxFinding[] {
  const sorted = [...findings].sort((a, b) => {
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    if (a.message !== b.message) return a.message < b.message ? -1 : 1;
    return 0;
  });
  const seen = new Set<string>();
  const deduped: UxFinding[] = [];
  for (const finding of sorted) {
    const identity = `${finding.rule}\u0000${finding.file}\u0000${finding.key}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    deduped.push(finding);
  }
  return deduped;
}

function reportOf(findings: UxFinding[], checkedFiles: number): UxRuleReport {
  return { findings: dedupeAndSort(findings), checkedFiles };
}

/** Rule 1: save-button dictionary values matching `/(?:save|Save)/`. */
export function scanSaveLabels(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, text] of map) {
    if (!file.startsWith("src/i18n/") || !file.endsWith(".ts")) continue;
    checkedFiles += 1;
    for (const entry of dictionaryEntries(text)) {
      if (!SAVE_KEY_PATTERN.test(entry.key)) continue;
      if (!SAVE_LABEL_START.test(entry.value)) continue;
      if (ALLOWED_SAVE_VALUES[entry.value] === true) continue;
      findings.push({
        rule: "save-labels",
        file,
        line: entry.line,
        key: entry.key,
        message: `save label ${JSON.stringify(entry.value)} must be one of 保存, 保存中…, Save, Saving…`,
      });
    }
  }
  return reportOf(findings, checkedFiles);
}

type OpenTagScan = { openEnd: number; selfClosing: boolean } | null;

function scanOpeningTag(text: string, start: number): OpenTagScan {
  let i = start;
  let braces = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      braces += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braces -= 1;
      i += 1;
      continue;
    }
    if (ch === ">" && braces === 0) {
      let back = i - 1;
      while (back >= start && /\s/.test(text[back] ?? "")) back -= 1;
      return { openEnd: i + 1, selfClosing: text[back] === "/" };
    }
    i += 1;
  }
  return null;
}

/** Rule 2: non-empty literal `<SelectItem>` bodies must be `{...}` wrapped. */
export function scanRawEnumOptions(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, raw] of map) {
    if (!file.startsWith("src/spa/") || !file.endsWith(".tsx")) continue;
    checkedFiles += 1;
    const text = stripBlockComments(raw);
    SELECT_ITEM.lastIndex = 0;
    for (let match = SELECT_ITEM.exec(text); match !== null; match = SELECT_ITEM.exec(text)) {
      const tagStart = match.index + "<SelectItem".length;
      const tag = scanOpeningTag(text, tagStart);
      if (tag === null || tag.selfClosing) continue;
      const closeIndex = text.indexOf(SELECT_ITEM_CLOSE, tag.openEnd);
      if (closeIndex === -1) continue;
      let i = tag.openEnd;
      let depth = 0;
      let textStart = i;
      const pushDirectText = (end: number): void => {
        if (depth !== 0) return;
        const raw = text.slice(textStart, end);
        const trimmed = raw.trim();
        if (trimmed.length === 0) return;
        const leading = raw.length - raw.trimStart().length;
        const key = trimmed.replace(/\s+/g, " ");
        findings.push({
          rule: "raw-enum-options",
          file,
          line: lineAt(text, textStart + leading),
          key,
          message: `<SelectItem> renders raw literal ${JSON.stringify(key)}; render localized copy through t(...)`,
        });
      };
      while (i < closeIndex) {
        const ch = text[i] ?? "";
        if (ch === "<") {
          pushDirectText(i);
          if (text[i + 1] === "/") {
            const close = text.indexOf(">", i + 2);
            i = close === -1 ? closeIndex : close + 1;
            if (depth > 0) depth -= 1;
          } else {
            const nested = scanOpeningTag(text, i + 1);
            if (nested === null) {
              i = closeIndex;
              break;
            }
            if (!nested.selfClosing) depth += 1;
            i = nested.openEnd;
          }
          textStart = i;
          continue;
        }
        if (ch === "{") {
          pushDirectText(i);
          i = skipBalanced(text, i, "{", "}");
          textStart = i;
          continue;
        }
        i += 1;
      }
      pushDirectText(closeIndex);
    }
  }
  return reportOf(findings, checkedFiles);
}

/** Rule 3: retired primitive imports/JSX uses in tenant page TSX files. */
export function scanRetiredPrimitives(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, raw] of map) {
    if (!file.startsWith("src/spa/pages/") || !file.endsWith(".tsx")) continue;
    checkedFiles += 1;
    const text = stripBlockComments(raw);
    for (const primitive of RETIRED_PRIMITIVES) {
      const found = findToken(text, primitive);
      if (found === null) continue;
      findings.push({
        rule: "retired-primitives",
        file,
        line: lineAt(text, found.index),
        key: primitive,
        message: `retired primitive ${primitive} is not allowed in pages; use the current primitives/patterns`,
      });
    }
  }
  return reportOf(findings, checkedFiles);
}

/**
 * Rule 4: platform-owned keys/identifiers in forbidden tenant files and
 * removed tenant route literals in the dashboard route table.
 */
export function scanConfigOwnership(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  const checked = new Set<string>();
  for (const row of UX_CONFIG_OWNERSHIP) {
    for (const forbidden of row.forbiddenFiles) {
      const file = normalizePath(forbidden);
      const raw = map.get(file);
      if (raw === undefined) continue;
      checked.add(file);
      const text = file.endsWith(".tsx") ? stripBlockComments(raw) : stripTsComments(raw);
      const found = findAnyToken(text, row.tokens);
      if (found === null) continue;
      findings.push({
        rule: "config-ownership",
        file,
        line: lineAt(text, found.index),
        key: row.key,
        message: `${row.owner}-owned setting ${row.key} must not appear in this tenant file (${found.token})`,
      });
    }
    const routeRaw = map.get(ROUTE_FILE);
    if (routeRaw === undefined) continue;
    checked.add(ROUTE_FILE);
    const routeText = stripTsComments(routeRaw);
    const foundPath = findAnyToken(routeText, row.forbiddenPaths);
    if (foundPath === null) continue;
    findings.push({
      rule: "config-ownership",
      file: ROUTE_FILE,
      line: lineAt(routeText, foundPath.index),
      key: row.key,
      message: `removed tenant route ${foundPath.token} must not be registered (${row.key})`,
    });
  }
  return reportOf(findings, checked.size);
}

type CoreAdminNoiseMatch = {
  readonly id: string;
  readonly page: PageId;
  readonly file: string;
  readonly line: number;
  readonly token: string;
};

/** One finding per matched baseline pattern/file/key; maximum 22 on baseline. */
export function matchCoreAdminNoise(files: readonly UxSourceFile[]): CoreAdminNoiseMatch[] {
  const map = sourceMap(files);
  const matches: CoreAdminNoiseMatch[] = [];
  for (const pattern of CORE_ADMIN_NOISE_PATTERNS) {
    const file = normalizePath(pattern.file);
    const raw = map.get(file);
    if (raw === undefined) continue;
    const text = stripBlockComments(raw);
    const found = findAnyToken(text, pattern.tokens);
    if (found === null) continue;
    matches.push({
      id: pattern.id,
      page: pattern.page,
      file,
      line: lineAt(text, found.index),
      token: found.token,
    });
  }
  return matches;
}

type SoftDriftFinding = {
  readonly page: PageId;
  readonly file: string;
  readonly line: number;
  readonly pattern: "hand-spelled-heading" | "noncanonical-stat-panel";
  readonly detail: string;
};

/** Soft page drift: hand-spelled heading typography or a noncanonical stat panel. */
export function scanSoftDrift(files: readonly UxSourceFile[]): SoftDriftFinding[] {
  const map = sourceMap(files);
  const findings: SoftDriftFinding[] = [];
  for (const page of DRIFT_PAGES) {
    for (const root of page.roots) {
      const file = normalizePath(root);
      const raw = map.get(file);
      if (raw === undefined) continue;
      const text = stripBlockComments(raw);
      HEADING_TAG.lastIndex = 0;
      for (let match = HEADING_TAG.exec(text); match !== null; match = HEADING_TAG.exec(text)) {
        const className = match[1] ?? match[2] ?? "";
        const classes = className.split(/\s+/).filter(Boolean);
        const rawWeight = classes.some((name) => RAW_HEADING_WEIGHT.test(name));
        const rawSize = classes.some((name) => RAW_HEADING_SIZE.test(name));
        if (!rawWeight || !rawSize) continue;
        findings.push({
          page: page.page,
          file,
          line: lineAt(text, match.index),
          pattern: "hand-spelled-heading",
          detail: className,
        });
      }
      const stat = findAnyToken(text, ["StatGrid", "StatCard"]);
      if (stat !== null) {
        findings.push({
          page: page.page,
          file,
          line: lineAt(text, stat.index),
          pattern: "noncanonical-stat-panel",
          detail: stat.token,
        });
      }
    }
  }
  return findings;
}

function hasPageHeader(files: Map<string, string>, roots: readonly string[]): boolean {
  for (const root of roots) {
    const raw = files.get(normalizePath(root));
    if (raw === undefined) continue;
    if (/<PageHeader(?=[\s/>])/.test(stripBlockComments(raw))) return true;
  }
  return false;
}

/** Rule 5: colSpan group headers that trail a count with justify-between. */
export function scanTableGroupCounts(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, raw] of map) {
    if (!file.startsWith("src/spa/") || !file.endsWith(".tsx")) continue;
    checkedFiles += 1;
    const text = stripBlockComments(raw);
    TABLE_CELL_OPEN.lastIndex = 0;
    for (let match = TABLE_CELL_OPEN.exec(text); match !== null; match = TABLE_CELL_OPEN.exec(text)) {
      const tag = scanOpeningTag(text, match.index + "<TableCell".length);
      if (tag === null || tag.selfClosing) continue;
      if (!/\bcolSpan\s*=/.test(text.slice(match.index, tag.openEnd))) continue;
      const closeIndex = text.indexOf(TABLE_CELL_CLOSE, tag.openEnd);
      if (closeIndex === -1) continue;
      const body = text.slice(tag.openEnd, closeIndex);
      if (!JUSTIFY_BETWEEN.test(body)) continue;
      const count = GROUP_COUNT.exec(body);
      if (count === null) continue;
      const countExpr = count[0];
      findings.push({
        rule: "table-group-count",
        file,
        line: lineAt(text, match.index),
        key: countExpr,
        message: `colSpan group header uses justify-between with count ${countExpr}; inline the count beside the title with TableGroupRow`,
      });
    }
  }
  return reportOf(findings, checkedFiles);
}

function quotedIndices(text: string, value: string): number[] {
  const pattern = new RegExp(`["'\`]${escapeRegExp(value)}["'\`]`, "g");
  const indices: number[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    indices.push(match.index);
  }
  return indices;
}

function closingTagIndex(text: string, tag: string, contentStart: number): number {
  const pattern = new RegExp(`<${tag}\\b|</${tag}>`, "g");
  pattern.lastIndex = contentStart;
  let depth = 1;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) return match.index;
      continue;
    }
    const scanned = scanOpeningTag(text, match.index + 1 + tag.length);
    if (scanned !== null && !scanned.selfClosing) depth += 1;
  }
  return -1;
}

type ScopeKind = "container" | "row";

type ContainerRange = {
  readonly open: number;
  readonly contentStart: number;
  readonly close: number;
  readonly kind: ScopeKind;
};

type HeadingScope = {
  readonly containerStart: number;
  readonly formatterFloor: number;
  readonly end: number;
  readonly requireRow: boolean;
};

function containerRanges(text: string): ContainerRange[] {
  const ranges: ContainerRange[] = [];
  for (const tag of CONTAINER_TAGS) {
    const open = new RegExp(`<${tag}\\b`, "g");
    for (let match = open.exec(text); match !== null; match = open.exec(text)) {
      const scanned = scanOpeningTag(text, match.index + 1 + tag.length);
      if (scanned === null || scanned.selfClosing) continue;
      const close = closingTagIndex(text, tag, scanned.openEnd);
      if (close === -1) continue;
      ranges.push({ open: match.index, contentStart: scanned.openEnd, close, kind: "container" });
    }
  }
  return ranges.sort((a, b) => a.open - b.open || b.close - a.close);
}

function rowRanges(text: string): ContainerRange[] {
  const ranges: ContainerRange[] = [];
  RENDER_ITEM.lastIndex = 0;
  for (let match = RENDER_ITEM.exec(text); match !== null; match = RENDER_ITEM.exec(text)) {
    const brace = match.index + match[0].length - 1;
    const close = skipBalanced(text, brace, "{", "}");
    if (close > brace + 1) {
      ranges.push({ open: match.index, contentStart: brace + 1, close: close - 1, kind: "row" });
    }
  }
  ROW_SLOT_TAG.lastIndex = 0;
  for (let match = ROW_SLOT_TAG.exec(text); match !== null; match = ROW_SLOT_TAG.exec(text)) {
    const tag = match[1] ?? "div";
    const scanned = scanOpeningTag(text, match.index + 1 + tag.length);
    if (scanned === null || scanned.selfClosing) continue;
    const openTag = text.slice(match.index, scanned.openEnd);
    const slot = /\bdata-slot\s*=\s*["'`]([^"'`]*)["'`]/.exec(openTag);
    if (slot === null || !/\brows?\b/.test(slot[1] ?? "")) continue;
    const close = closingTagIndex(text, tag, scanned.openEnd);
    if (close === -1) continue;
    ranges.push({ open: match.index, contentStart: scanned.openEnd, close, kind: "row" });
  }
  return ranges.sort((a, b) => a.open - b.open || b.close - a.close);
}

function enclosingObjectBrace(text: string, index: number): number {
  let candidate = text.lastIndexOf("{", index);
  while (candidate !== -1) {
    if (skipBalanced(text, candidate, "{", "}") > index) return candidate;
    candidate = text.lastIndexOf("{", candidate - 1);
  }
  return -1;
}

function columnScopeFor(text: string, keyIndex: number): HeadingScope | null {
  const local = text.slice(Math.max(0, keyIndex - 200), keyIndex);
  if (!/\bheader\s*:\s*t\s*\([^()]*$/.test(local)) return null;
  const brace = enclosingObjectBrace(text, keyIndex);
  if (brace === -1) return null;
  if (!/\bheader\s*:\s*t\s*\([^()]*$/.test(text.slice(brace, keyIndex))) return null;
  const close = skipBalanced(text, brace, "{", "}");
  const cell = /\bcell\s*:\s*/.exec(text.slice(keyIndex, close));
  if (cell === null) return null;
  const start = keyIndex + cell.index + cell[0].length;
  return { containerStart: start, formatterFloor: start, end: close, requireRow: false };
}

function scopeForHeading(ranges: readonly ContainerRange[], keyIndex: number): HeadingScope | null {
  let enclosing: ContainerRange | null = null;
  for (const range of ranges) {
    if (keyIndex < range.contentStart || keyIndex >= range.close) continue;
    if (
      enclosing === null ||
      range.open > enclosing.open ||
      (range.open === enclosing.open && range.close < enclosing.close)
    ) {
      enclosing = range;
    }
  }
  if (enclosing !== null) {
    return {
      containerStart: enclosing.contentStart,
      formatterFloor: keyIndex,
      end: enclosing.close,
      requireRow: enclosing.kind === "container",
    };
  }
  let following: ContainerRange | null = null;
  for (const range of ranges) {
    if (range.open <= keyIndex) continue;
    if (following === null || range.open < following.open) following = range;
  }
  if (following === null) return null;
  return {
    containerStart: following.contentStart,
    formatterFloor: following.contentStart,
    end: following.close,
    requireRow: following.kind === "container",
  };
}

function insideRowOrCell(text: string, index: number, containerStart: number, end: number): boolean {
  for (const tag of ROW_CELL_TAGS) {
    const open = new RegExp(`<${tag}\\b`, "g");
    open.lastIndex = containerStart;
    for (let match = open.exec(text); match !== null; match = open.exec(text)) {
      if (match.index >= index || match.index >= end) break;
      const scanned = scanOpeningTag(text, match.index + 1 + tag.length);
      if (scanned === null || scanned.selfClosing) continue;
      if (scanned.openEnd >= end) continue;
      const close = closingTagIndex(text, tag, scanned.openEnd);
      if (close === -1 || close > end) continue;
      if (index >= scanned.openEnd && index < close) return true;
    }
  }
  return false;
}

function isUnitStripped(text: string, callStart: number, callEnd: number): boolean {
  const chainedAt = skipWhitespace(text, callEnd);
  if (CHAINED_SUFFIX.test(text.slice(chainedAt, chainedAt + 80))) return true;
  const before = text.slice(Math.max(0, callStart - 160), callStart);
  const assignment = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*$/.exec(before);
  if (assignment === null) return false;
  const ident = assignment[1] ?? "";
  const statementEnd = text.indexOf(";", callEnd);
  if (statementEnd === -1) return false;
  const tail = text.slice(statementEnd + 1, statementEnd + 1 + 240);
  const variableStrip = new RegExp(
    `\\b${escapeRegExp(ident)}\\.(?:slice\\(\\s*0\\s*,\\s*-\\s*" Credits"\\.length\\s*\\)|replace\\(\\s*\\/ Credits\\$\\/\\s*,\\s*""\\s*\\))`,
  );
  return variableStrip.test(tail);
}

function unitHeadedKeys(files: readonly UxSourceFile[]): string[] {
  const keys = new Set<string>();
  for (const [file, text] of sourceMap(files)) {
    if (!TOP_LEVEL_DICTIONARY.test(file)) continue;
    for (const entry of dictionaryEntries(text)) {
      if (entry.value.includes("(Credits)")) keys.add(entry.key);
    }
  }
  return [...keys].sort();
}

/**
 * Rule 6: a heading that already says `(Credits)` must not render a
 * Credits-suffixed formatter in its row/cell body. Summary figures and
 * unit-stripped formatter results are deliberately outside the rule.
 */
export function scanUnitInCells(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const keys = unitHeadedKeys(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, raw] of map) {
    if (!file.startsWith("src/spa/") || !file.endsWith(".tsx")) continue;
    checkedFiles += 1;
    if (keys.length === 0) continue;
    const text = stripBlockComments(raw);
    const ranges = [...containerRanges(text), ...rowRanges(text)].sort(
      (a, b) => a.open - b.open || b.close - a.close,
    );
    for (const key of keys) {
      let flagged = false;
      for (const keyIndex of quotedIndices(text, key)) {
        const scope = columnScopeFor(text, keyIndex) ?? scopeForHeading(ranges, keyIndex);
        if (scope === null) continue;
        CREDIT_FORMATTER.lastIndex = scope.formatterFloor;
        for (let match = CREDIT_FORMATTER.exec(text); match !== null; match = CREDIT_FORMATTER.exec(text)) {
          if (match.index >= scope.end) break;
          const openParen = text.indexOf("(", match.index);
          if (openParen === -1 || openParen >= scope.end) break;
          const closeParen = skipBalanced(text, openParen, "(", ")");
          if (isUnitStripped(text, match.index, closeParen)) continue;
          if (scope.requireRow && !insideRowOrCell(text, match.index, scope.containerStart, scope.end)) continue;
          const formatter = match[0].replace(/\s*\($/, "");
          findings.push({
            rule: "unit-in-cell",
            file,
            line: lineAt(text, match.index),
            key,
            message: `unit-headed heading ${key} renders ${formatter} with its Credits suffix; render a pure numeric cell and keep the unit in the heading`,
          });
          flagged = true;
          break;
        }
        if (flagged) break;
      }
    }
  }
  return reportOf(findings, checkedFiles);
}

/** Rule 7: list pages carry an inline table count, never a MetricBand. */
export function scanListPageMetricBand(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const root of LIST_PAGE_ROOTS) {
    const raw = map.get(root);
    if (raw === undefined) continue;
    checkedFiles += 1;
    const text = stripBlockComments(raw);
    METRIC_BAND_JSX.lastIndex = 0;
    const match = METRIC_BAND_JSX.exec(text);
    if (match === null) continue;
    findings.push({
      rule: "list-page-metric-band",
      file: root,
      line: lineAt(text, match.index),
      key: "MetricBand",
      message: "list pages surface rows with inline counts; remove the MetricBand stat band",
    });
  }
  return reportOf(findings, checkedFiles);
}

/** Rule 8: narrow stale/contradictory tenant copy in top-level dictionaries. */
export function scanStaleTenantCopy(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, text] of map) {
    if (!TOP_LEVEL_DICTIONARY.test(file)) continue;
    checkedFiles += 1;
    for (const entry of dictionaryEntries(text)) {
      const pattern = BANNED_TENANT_COPY_PATTERNS.find((candidate) => entry.value.includes(candidate));
      if (pattern === undefined) continue;
      findings.push({
        rule: "stale-tenant-copy",
        file,
        line: entry.line,
        key: entry.key,
        message: `stale tenant copy ${JSON.stringify(entry.value)} matches banned pattern ${JSON.stringify(pattern)}`,
      });
    }
  }
  return reportOf(findings, checkedFiles);
}

const SIZING_SCAN_FILE = /^src\/(?:spa|design-system)\/.*\.(?:tsx?|jsx?)$/;
// The F5 core-primitive list. Sidebar nav row heights (h-7/h-8/h-12) are
// structural navigation layout, not page-level control overrides, so they
// stay outside this gate; sidebar typography still consumes the label tokens.
const CORE_SIZING_PRIMITIVES: Readonly<Record<string, true>> = {
  "src/design-system/primitives/button.tsx": true,
  "src/design-system/primitives/input.tsx": true,
  "src/design-system/primitives/select.tsx": true,
  "src/design-system/primitives/tabs.tsx": true,
  "src/design-system/primitives/table.tsx": true,
  "src/design-system/patterns/status-badge.tsx": true,
};
const H_7_5_TOKEN = /(?:^|[\s"'`])((?:[^\s"'`]*:)*h-7\.5!?)(?=[\s"'`]|$)/g;
const HARDCODED_CONTROL_TOKEN = /(?:^|[\s"'`])((?:[^\s"'`]*:)*(?:h-9|h-10|text-sm)!?)(?=[\s"'`]|$)/g;

/**
 * Rule 9: density and control sizing stay on the single-source tokens.
 * Flags `h-7.5` page overrides anywhere in `src/spa` / `src/design-system`,
 * and hardcoded `h-9` / `h-10` / `text-sm` inside the core DS primitives
 * (`file:` pseudo-element classes stay legal).
 */
export function scanSingleSourceSizing(files: readonly UxSourceFile[]): UxRuleReport {
  const map = sourceMap(files);
  const findings: UxFinding[] = [];
  let checkedFiles = 0;
  for (const [file, raw] of map) {
    if (!SIZING_SCAN_FILE.test(file)) continue;
    checkedFiles += 1;
    const text = stripBlockComments(raw);
    const core = CORE_SIZING_PRIMITIVES[file] === true;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      for (const match of line.matchAll(H_7_5_TOKEN)) {
        findings.push({
          rule: "single-source-sizing",
          file,
          line: index + 1,
          key: match[1] as string,
          message: `${match[1]} overrides the single-source control height; consume the control token instead`,
        });
      }
      if (!core) continue;
      for (const match of line.matchAll(HARDCODED_CONTROL_TOKEN)) {
        const token = match[1] as string;
        if (token.includes("file:")) continue;
        findings.push({
          rule: "single-source-sizing",
          file,
          line: index + 1,
          key: token,
          message: `core primitive hardcodes ${token}; consume the semantic token instead`,
        });
      }
    }
  }
  return reportOf(findings, checkedFiles);
}

/** Six-page drift counts plus the reproducible core admin noise count. */
export function buildDriftReport(files: readonly UxSourceFile[]): DriftReport {
  const map = sourceMap(files);
  const gateFindings = [
    ...scanSaveLabels(files).findings,
    ...scanRawEnumOptions(files).findings,
    ...scanRetiredPrimitives(files).findings,
    ...scanConfigOwnership(files).findings,
    ...scanTableGroupCounts(files).findings,
    ...scanUnitInCells(files).findings,
    ...scanListPageMetricBand(files).findings,
    ...scanStaleTenantCopy(files).findings,
    ...scanSingleSourceSizing(files).findings,
  ];
  const soft = scanSoftDrift(files);
  const pages = DRIFT_PAGES.map((page) => {
    const roots = new Set(page.roots.map(normalizePath));
    const ruleHard = gateFindings.filter((finding) => roots.has(finding.file)).length;
    const missingHeader = hasPageHeader(map, page.roots) ? 0 : 1;
    const hard = ruleHard + missingHeader;
    const softCount = soft.filter((finding) => finding.page === page.page).length;
    return { page: page.page, hard, soft: softCount, total: hard + softCount };
  });
  return { pages, coreAdminNoise: matchCoreAdminNoise(files).length };
}

export function driftThresholdViolations(report: DriftReport): string[] {
  const violations: string[] = [];
  for (const page of report.pages) {
    if (page.hard > DRIFT_THRESHOLDS.maxHardPerPage) {
      violations.push(`${page.page}: hard findings ${page.hard} > ${DRIFT_THRESHOLDS.maxHardPerPage}`);
    }
    if (page.total > DRIFT_THRESHOLDS.maxTotalPerPage) {
      violations.push(
        `${page.page}: total drift ${page.total} > ${DRIFT_THRESHOLDS.maxTotalPerPage}`,
      );
    }
  }
  if (report.coreAdminNoise > DRIFT_THRESHOLDS.maxCoreAdminNoise) {
    violations.push(
      `core admin noise ${report.coreAdminNoise} > ${DRIFT_THRESHOLDS.maxCoreAdminNoise}`,
    );
  }
  return violations;
}
