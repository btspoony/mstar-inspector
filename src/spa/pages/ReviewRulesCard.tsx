import { useEffect, useRef, useState, type ReactNode } from "react";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { Button, StatusBadge } from "@design-system";
import { ApiError, fetchJson, putJson } from "../api";
import { SettingsRow, type SettingsRowSaveResult } from "../components/SettingsRow";
import { SearchableCombobox } from "../components/SearchableCombobox";
import { apiBase } from "../workspace-base";

// Mirror pure validation bounds/rules from packages/shared/src/review-rules.ts
// to avoid importing server modules into tsconfig.spa.json.
const CUSTOM_RULES_MAX_CHARS = 4000;
const PATH_IGNORE_GLOBS_MAX = 50;
const PATH_IGNORE_GLOB_MAX_CHARS = 200;
const TARGET_BRANCHES_MAX = 30;
const TARGET_BRANCH_MAX_CHARS = 120;
const REVIEW_OUTPUT_LANGUAGES = ["auto", "en", "zh-CN", "ja", "ko", "es", "fr", "de"] as const;

export type ReviewOutputLanguage = (typeof REVIEW_OUTPUT_LANGUAGES)[number];

export type ReviewRulesValues = {
  customRules: string;
  pathIgnoreGlobs: string[];
  targetBranches: string[];
  outputLanguage: ReviewOutputLanguage;
};

type ReviewRulesOverrides = {
  customRules: boolean;
  pathIgnoreGlobs: boolean;
  targetBranches: boolean;
  outputLanguage: boolean;
};

type RepositoryRulesPayload = {
  effective: ReviewRulesValues;
  defaults: ReviewRulesValues;
  overrides: ReviewRulesOverrides;
};

type ReviewRuleField = keyof ReviewRulesOverrides;

const FIELD_IDS: Record<ReviewRuleField, string> = {
  customRules: "custom-rules",
  pathIgnoreGlobs: "path-ignore-globs",
  targetBranches: "target-branches",
  outputLanguage: "output-language",
};

const LANGUAGE_LABEL_KEYS: Record<ReviewOutputLanguage, DictionaryKey> = {
  auto: "reviewRules.languageAuto",
  en: "reviewRules.languageEn",
  "zh-CN": "reviewRules.languageZhCN",
  ja: "reviewRules.languageJa",
  ko: "reviewRules.languageKo",
  es: "reviewRules.languageEs",
  fr: "reviewRules.languageFr",
  de: "reviewRules.languageDe",
};

type DraftIssue = {
  field: ReviewRuleField;
  key: DictionaryKey;
  params?: Record<string, number>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isOutputLanguage(value: unknown): value is ReviewOutputLanguage {
  return (
    typeof value === "string" && (REVIEW_OUTPUT_LANGUAGES as readonly string[]).includes(value)
  );
}

function parseStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    out.push(entry);
  }
  return out;
}

function parseRulesValues(value: unknown): ReviewRulesValues | null {
  const direct = asRecord(value);
  if (direct === null) return null;
  // Tolerate a repository-shaped envelope (`{ effective: ... }`) served by
  // test fixtures; the live workspace route returns the flat values object.
  const record =
    typeof direct.customRules === "string"
      ? direct
      : asRecord(direct.effective);
  if (record === null) return null;
  const pathIgnoreGlobs = parseStringList(record.pathIgnoreGlobs);
  const targetBranches = parseStringList(record.targetBranches);
  if (
    typeof record.customRules !== "string" ||
    pathIgnoreGlobs === null ||
    targetBranches === null ||
    !isOutputLanguage(record.outputLanguage)
  ) {
    return null;
  }
  return {
    customRules: record.customRules,
    pathIgnoreGlobs,
    targetBranches,
    outputLanguage: record.outputLanguage,
  };
}

function parseOverrides(value: unknown): ReviewRulesOverrides | null {
  const record = asRecord(value);
  if (record === null) return null;
  const fields: ReviewRuleField[] = [
    "customRules",
    "pathIgnoreGlobs",
    "targetBranches",
    "outputLanguage",
  ];
  for (const field of fields) {
    if (typeof record[field] !== "boolean") return null;
  }
  return {
    customRules: record.customRules as boolean,
    pathIgnoreGlobs: record.pathIgnoreGlobs as boolean,
    targetBranches: record.targetBranches as boolean,
    outputLanguage: record.outputLanguage as boolean,
  };
}

function parseRepositoryPayload(value: unknown): RepositoryRulesPayload | null {
  const record = asRecord(value);
  if (record === null) return null;
  const effective = parseRulesValues(record.effective);
  const defaults = parseRulesValues(record.defaults);
  const overrides = parseOverrides(record.overrides);
  if (effective === null || defaults === null || overrides === null) return null;
  return { effective, defaults, overrides };
}

function normalizeGlobPattern(pattern: string): string {
  let out = pattern.trim();
  while (out.startsWith("./") || out.startsWith("/")) {
    out = out.startsWith("./") ? out.slice(2) : out.slice(1);
  }
  return out;
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseDraft(
  customRulesText: string,
  globsText: string,
  branchesText: string,
  outputLanguage: ReviewOutputLanguage,
): { values: ReviewRulesValues; issues: DraftIssue[] } {
  const issues: DraftIssue[] = [];
  const customRules = customRulesText.trim();
  if (customRules.length > CUSTOM_RULES_MAX_CHARS) {
    issues.push({
      field: "customRules",
      key: "reviewRules.customRulesInvalid",
      params: { max: CUSTOM_RULES_MAX_CHARS },
    });
  }

  const globLines = splitLines(globsText);
  const pathIgnoreGlobs: string[] = [];
  if (globLines.length > PATH_IGNORE_GLOBS_MAX) {
    issues.push({
      field: "pathIgnoreGlobs",
      key: "reviewRules.pathIgnoreGlobsTooMany",
      params: { max: PATH_IGNORE_GLOBS_MAX },
    });
  } else {
    const seen = new Set<string>();
    let invalid = false;
    for (const line of globLines) {
      const normalized = normalizeGlobPattern(line);
      if (normalized.length === 0 || normalized.length > PATH_IGNORE_GLOB_MAX_CHARS) {
        invalid = true;
        break;
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        pathIgnoreGlobs.push(normalized);
      }
    }
    if (invalid) {
      issues.push({
        field: "pathIgnoreGlobs",
        key: "reviewRules.pathIgnoreGlobsInvalid",
        params: { maxLen: PATH_IGNORE_GLOB_MAX_CHARS },
      });
    }
  }

  const branchLines = splitLines(branchesText);
  const targetBranches: string[] = [];
  if (branchLines.length > TARGET_BRANCHES_MAX) {
    issues.push({
      field: "targetBranches",
      key: "reviewRules.targetBranchesTooMany",
      params: { max: TARGET_BRANCHES_MAX },
    });
  } else {
    let invalid = false;
    for (const line of branchLines) {
      if (line.length === 0 || line.length > TARGET_BRANCH_MAX_CHARS) {
        invalid = true;
        break;
      }
      targetBranches.push(line);
    }
    if (invalid) {
      issues.push({
        field: "targetBranches",
        key: "reviewRules.targetBranchesInvalid",
        params: { maxLen: TARGET_BRANCH_MAX_CHARS },
      });
    }
  }

  return {
    values: { customRules, pathIgnoreGlobs, targetBranches, outputLanguage },
    issues,
  };
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isFieldDirty(
  field: ReviewRuleField,
  draft: ReviewRulesValues,
  baseline: ReviewRulesValues,
): boolean {
  if (field === "customRules") return draft.customRules !== baseline.customRules;
  if (field === "pathIgnoreGlobs") return !sameStringList(draft.pathIgnoreGlobs, baseline.pathIgnoreGlobs);
  if (field === "targetBranches") return !sameStringList(draft.targetBranches, baseline.targetBranches);
  return draft.outputLanguage !== baseline.outputLanguage;
}

function parseJsonText(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readServerError(raw: unknown): string | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const value = record.error;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isRedirectApiError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    ((err.status >= 300 && err.status < 400) || (err.cause === "unauthorized" && err.status === 0))
  );
}

const FIELD_LABEL_KEYS: Record<ReviewRuleField, DictionaryKey> = {
  customRules: "reviewRules.customRulesLabel",
  pathIgnoreGlobs: "reviewRules.pathIgnoreGlobsLabel",
  targetBranches: "reviewRules.targetBranchesLabel",
  outputLanguage: "reviewRules.outputLanguageLabel",
};

const FIELD_DESC_KEYS: Record<ReviewRuleField, DictionaryKey> = {
  customRules: "reviewRules.customRulesDescription",
  pathIgnoreGlobs: "reviewRules.globsDescription",
  targetBranches: "reviewRules.branchesDescription",
  outputLanguage: "reviewRules.languageDescription",
};

export function ReviewRulesCard({
  locale,
  mode,
  targetId,
  canManage,
  onReload,
}: {
  locale: Locale;
  mode: "workspace" | "repository";
  targetId?: string;
  canManage: boolean;
  onReload?: (options?: { background?: boolean }) => Promise<boolean>;
}) {
  const idPrefix = mode === "workspace" ? "review-rules-workspace" : "review-rules-repository";
  const base = apiBase();
  const url =
    mode === "workspace"
      ? `${base}/api/settings/review-rules`
      : `${base}/api/targets/${encodeURIComponent(targetId ?? "")}/review-rules`;

  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [baseline, setBaseline] = useState<ReviewRulesValues | null>(null);
  const [overrides, setOverrides] = useState<ReviewRulesOverrides | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [customRulesText, setCustomRulesText] = useState("");
  const [globsText, setGlobsText] = useState("");
  const [branchesText, setBranchesText] = useState("");
  const [language, setLanguage] = useState<ReviewOutputLanguage>("auto");

  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState<ReviewRuleField | null>(null);
  const [restoreFeedback, setRestoreFeedback] = useState<
    { field: ReviewRuleField; kind: "restored" } | { field: ReviewRuleField; kind: "error"; message: string } | null
  >(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  function applyDraft(values: ReviewRulesValues): void {
    setCustomRulesText(values.customRules);
    setGlobsText(values.pathIgnoreGlobs.join("\n"));
    setBranchesText(values.targetBranches.join("\n"));
    setLanguage(values.outputLanguage);
  }

  function applyFieldDraft(field: ReviewRuleField, values: ReviewRulesValues): void {
    if (field === "customRules") setCustomRulesText(values.customRules);
    if (field === "pathIgnoreGlobs") setGlobsText(values.pathIgnoreGlobs.join("\n"));
    if (field === "targetBranches") setBranchesText(values.targetBranches.join("\n"));
    if (field === "outputLanguage") setLanguage(values.outputLanguage);
  }

  useEffect(() => {
    if (!canManage) return;
    let alive = true;
    setPhase("loading");
    setBaseline(null);
    setOverrides(null);
    setSaving(false);
    setRestoring(null);
    setRestoreFeedback(null);
    void (async () => {
      try {
        const raw = await fetchJson(url);
        if (!alive) return;
        if (mode === "workspace") {
          const parsed = parseRulesValues(raw);
          if (parsed === null) {
            setPhase("error");
            return;
          }
          setBaseline(parsed);
          setOverrides(null);
          applyDraft(parsed);
          setPhase("ready");
          return;
        }
        const parsed = parseRepositoryPayload(raw);
        if (parsed === null) {
          setPhase("error");
          return;
        }
        setBaseline(parsed.effective);
        setOverrides(parsed.overrides);
        applyDraft(parsed.effective);
        setPhase("ready");
      } catch (err) {
        if (!alive || isRedirectApiError(err)) return;
        setPhase("error");
      }
    })();
    return () => {
      alive = false;
    };
  }, [url, reloadTick, mode, canManage]);

  const parsedDraft = parseDraft(customRulesText, globsText, branchesText, language);
  const issueByField = new Map<ReviewRuleField, DraftIssue>();
  for (const issue of parsedDraft.issues) {
    if (!issueByField.has(issue.field)) issueByField.set(issue.field, issue);
  }
  const fieldError = (field: ReviewRuleField): string | null => {
    const issue = issueByField.get(field);
    return issue === undefined ? null : t(locale, issue.key, issue.params);
  };

  const fieldSaveDisabled = (field: ReviewRuleField): boolean =>
    !canManage ||
    saving ||
    restoring !== null ||
    phase !== "ready" ||
    baseline === null ||
    fieldError(field) !== null ||
    !isFieldDirty(field, parsedDraft.values, baseline);

  async function handleSaveField(field: ReviewRuleField): Promise<SettingsRowSaveResult> {
    if (fieldSaveDisabled(field) || baseline === null) {
      return { ok: false, message: fieldError(field) ?? t(locale, "reviewRules.saveFailed") };
    }
    const value = parsedDraft.values;
    const body: Record<string, unknown> =
      field === "customRules"
        ? { customRules: value.customRules }
        : field === "pathIgnoreGlobs"
          ? { pathIgnoreGlobs: value.pathIgnoreGlobs }
          : field === "targetBranches"
            ? { targetBranches: value.targetBranches }
            : { outputLanguage: value.outputLanguage };

    setSaving(true);
    setRestoreFeedback(null);
    try {
      const { status, body: rawText } = await putJson(url, body);
      if (!aliveRef.current) return { ok: false, message: "" };
      const responseBody = parseJsonText(rawText);
      if (status < 200 || status >= 300) {
        return {
          ok: false,
          message: readServerError(responseBody) ?? t(locale, "reviewRules.saveFailed"),
        };
      }
      if (mode === "workspace") {
        const parsed = parseRulesValues(responseBody);
        if (parsed === null) {
          return { ok: false, message: t(locale, "reviewRules.saveFailed") };
        }
        setBaseline(parsed);
        applyFieldDraft(field, parsed);
      } else {
        const parsed = parseRepositoryPayload(responseBody);
        if (parsed === null) {
          return { ok: false, message: t(locale, "reviewRules.saveFailed") };
        }
        setBaseline(parsed.effective);
        setOverrides(parsed.overrides);
        applyFieldDraft(field, parsed.effective);
      }
      if (mode === "workspace" && onReload !== undefined) {
        void onReload({ background: true }).catch(() => {});
      }
      return { ok: true, message: t(locale, "reviewRules.saved") };
    } catch (err) {
      if (isRedirectApiError(err)) {
        return { ok: false, message: t(locale, "reviewRules.saveFailed") };
      }
      return { ok: false, message: t(locale, "reviewRules.saveFailed") };
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  }

  async function handleRestore(field: ReviewRuleField): Promise<void> {
    if (mode !== "repository" || !canManage || saving || restoring !== null || phase !== "ready") return;
    if (overrides === null || !overrides[field]) return;
    setRestoring(field);
    setRestoreFeedback(null);
    try {
      const { status, body: rawText } = await putJson(url, { [field]: null });
      if (!aliveRef.current) return;
      const responseBody = parseJsonText(rawText);
      if (status < 200 || status >= 300) {
        setRestoreFeedback({
          field,
          kind: "error",
          message: readServerError(responseBody) ?? t(locale, "reviewRules.restoreFailed"),
        });
        return;
      }
      const parsed = parseRepositoryPayload(responseBody);
      if (parsed === null) {
        setRestoreFeedback({
          field,
          kind: "error",
          message: t(locale, "reviewRules.restoreFailed"),
        });
        return;
      }
      setBaseline(parsed.effective);
      setOverrides(parsed.overrides);
      applyFieldDraft(field, parsed.effective);
      setRestoreFeedback({ field, kind: "restored" });
    } catch (err) {
      if (!aliveRef.current || isRedirectApiError(err)) return;
      setRestoreFeedback({
        field,
        kind: "error",
        message: t(locale, "reviewRules.restoreFailed"),
      });
    } finally {
      if (aliveRef.current) setRestoring(null);
    }
  }

  function summaryFor(field: ReviewRuleField, values: ReviewRulesValues): ReactNode {
    if (field === "customRules") {
      const text = values.customRules.trim();
      if (text.length === 0) {
        return <span className="font-normal text-(--text-muted)">{t(locale, "reviewRules.customRulesEmpty")}</span>;
      }
      const firstLine = text.split(/\r?\n/)[0] ?? text;
      return (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="line-clamp-1 break-words">{firstLine}</span>
          <span className="text-xs font-normal text-(--text-muted)">
            {t(locale, "reviewRules.customRulesSummaryChars", { count: text.length })}
          </span>
        </div>
      );
    }
    if (field === "pathIgnoreGlobs") {
      if (values.pathIgnoreGlobs.length === 0) {
        return <span className="font-normal text-(--text-muted)">{t(locale, "reviewRules.globsEmpty")}</span>;
      }
      const preview = values.pathIgnoreGlobs.slice(0, 3).join(", ");
      return (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="break-words font-mono text-xs">{preview}</span>
          <span className="text-xs font-normal text-(--text-muted)">
            {t(locale, "reviewRules.globsCount", { count: values.pathIgnoreGlobs.length })}
          </span>
        </div>
      );
    }
    if (field === "targetBranches") {
      if (values.targetBranches.length === 0) {
        return <span className="font-normal text-(--text-muted)">{t(locale, "reviewRules.branchesAll")}</span>;
      }
      const preview = values.targetBranches.slice(0, 3).join(", ");
      return (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="break-words font-mono text-xs">{preview}</span>
          <span className="text-xs font-normal text-(--text-muted)">
            {t(locale, "reviewRules.branchesCount", { count: values.targetBranches.length })}
          </span>
        </div>
      );
    }
    return t(locale, LANGUAGE_LABEL_KEYS[values.outputLanguage]);
  }

  function renderEditor(
    field: ReviewRuleField,
    busy: boolean,
  ): ReactNode {
    const controlId = `${idPrefix}-${FIELD_IDS[field]}`;
    const errorMessage = fieldError(field);
    const inputDisabled = !canManage || busy || restoring !== null;
    const hint =
      field === "customRules"
        ? t(locale, "reviewRules.customRulesHint", { max: CUSTOM_RULES_MAX_CHARS })
        : field === "pathIgnoreGlobs"
          ? t(locale, "reviewRules.pathIgnoreGlobsHint", {
              max: PATH_IGNORE_GLOBS_MAX,
              maxLen: PATH_IGNORE_GLOB_MAX_CHARS,
            })
          : field === "targetBranches"
            ? t(locale, "reviewRules.targetBranchesHint", {
                max: TARGET_BRANCHES_MAX,
                maxLen: TARGET_BRANCH_MAX_CHARS,
              })
            : t(locale, "reviewRules.outputLanguageHint");
    return (
      <div className="flex flex-col gap-1.5">
        <label htmlFor={controlId} className="text-xs font-medium text-(--text-secondary)">
          {t(locale, FIELD_LABEL_KEYS[field])}
        </label>
        {field === "customRules" ? (
          <textarea
            id={controlId}
            value={customRulesText}
            disabled={inputDisabled}
            aria-invalid={errorMessage !== null ? true : undefined}
            aria-describedby={errorMessage !== null ? `${controlId}-error` : undefined}
            placeholder={t(locale, "reviewRules.customRulesPlaceholder")}
            onChange={(event) => {
              setCustomRulesText(event.target.value);
              setRestoreFeedback(null);
            }}
            className="min-h-24 w-full max-w-2xl rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
          />
        ) : null}
        {field === "pathIgnoreGlobs" ? (
          <textarea
            id={controlId}
            value={globsText}
            disabled={inputDisabled}
            aria-invalid={errorMessage !== null ? true : undefined}
            aria-describedby={errorMessage !== null ? `${controlId}-error` : undefined}
            placeholder={t(locale, "reviewRules.pathIgnoreGlobsPlaceholder")}
            onChange={(event) => {
              setGlobsText(event.target.value);
              setRestoreFeedback(null);
            }}
            className="min-h-20 w-full max-w-2xl rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
          />
        ) : null}
        {field === "targetBranches" ? (
          <textarea
            id={controlId}
            value={branchesText}
            disabled={inputDisabled}
            aria-invalid={errorMessage !== null ? true : undefined}
            aria-describedby={errorMessage !== null ? `${controlId}-error` : undefined}
            placeholder={t(locale, "reviewRules.targetBranchesPlaceholder")}
            onChange={(event) => {
              setBranchesText(event.target.value);
              setRestoreFeedback(null);
            }}
            className="min-h-20 w-full max-w-2xl rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
          />
        ) : null}
        {field === "outputLanguage" ? (
          <SearchableCombobox
            inputId={controlId}
            locale={locale}
            options={REVIEW_OUTPUT_LANGUAGES.map((code) => ({
              value: code,
              label: t(locale, LANGUAGE_LABEL_KEYS[code]),
            }))}
            value={language}
            onChange={(next) => {
              if (isOutputLanguage(next)) setLanguage(next);
              setRestoreFeedback(null);
            }}
            ariaLabel={t(locale, "reviewRules.outputLanguageLabel")}
            disabled={inputDisabled}
            className="max-w-xs"
          />
        ) : null}
        <p className="text-xs text-(--text-muted)">{hint}</p>
      </div>
    );
  }

  const fields: ReviewRuleField[] = [
    "customRules",
    "pathIgnoreGlobs",
    "targetBranches",
    "outputLanguage",
  ];

  return (
    <section
      data-slot="review-rules-card"
      data-mode={mode}
      aria-labelledby={`${idPrefix}-heading`}
      className="flex flex-col gap-3 border-b border-(--border-subtle) pt-3 pb-0"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2
          id={`${idPrefix}-heading`}
          className="text-sm font-semibold text-(--text-primary)"
        >
          {t(locale, "reviewRules.heading")}
        </h2>
        <p className="max-w-2xl text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) text-(--text-muted)">
          {t(
            locale,
            mode === "workspace"
              ? "reviewRules.descriptionWorkspace"
              : "reviewRules.descriptionRepository",
          )}
        </p>
      </div>
      {!canManage ? (
        <p className="rounded-sm border border-(--tone-warn-border) bg-(--tone-warn-bg) px-4 py-3 text-sm text-(--tone-warn-fg)">
          {t(locale, "reviewRules.readOnlyNotice")}
        </p>
      ) : null}
      {!canManage ? null : phase === "loading" ? (
        <p role="status" className="text-xs text-(--text-muted)">
          {t(locale, "reviewRules.loading")}
        </p>
      ) : phase === "error" ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-xs text-(--tone-danger-fg)">
            {t(locale, "reviewRules.loadFailed")}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            {t(locale, "reviewRules.retry")}
          </Button>
        </div>
      ) : baseline !== null ? (
        <div className="flex flex-col">
          {fields.map((field) => {
            const overridden = mode === "repository" && overrides !== null && overrides[field];
            const label = t(locale, FIELD_LABEL_KEYS[field]);
            const restoreMessage =
              restoreFeedback?.field === field && restoreFeedback.kind === "error"
                ? restoreFeedback.message
                : null;
            return (
              <div
                key={field}
                data-review-field={field}
                className="border-b border-(--border-subtle) last:border-b-0"
              >
                <SettingsRow
                  locale={locale}
                  id={`${idPrefix}-${FIELD_IDS[field]}`}
                  className="border-b-0"
                  title={label}
                  description={t(locale, FIELD_DESC_KEYS[field])}
                  value={summaryFor(field, baseline)}
                  badge={
                    mode === "repository" ? (
                      <StatusBadge tone={overridden ? "warn" : "neutral"} strength="quiet">
                        {t(
                          locale,
                          overridden ? "reviewRules.overriddenBadge" : "reviewRules.inheritedBadge",
                        )}
                      </StatusBadge>
                    ) : undefined
                  }
                  editor={({ busy }) => renderEditor(field, busy)}
                  onEditorSave={() => handleSaveField(field)}
                  saveDisabled={fieldSaveDisabled(field)}
                  error={fieldError(field) ?? restoreMessage}
                  statusMessage={
                    restoreFeedback?.field === field && restoreFeedback.kind === "restored"
                      ? t(locale, "reviewRules.restored")
                      : null
                  }
                  disabled={!canManage || restoring !== null}
                  onEdit={() => {
                    applyFieldDraft(field, baseline);
                    setRestoreFeedback(null);
                  }}
                  onCancel={() => {
                    applyFieldDraft(field, baseline);
                    setRestoreFeedback(null);
                  }}
                  onRestore={
                    mode === "repository" && overridden
                      ? () => void handleRestore(field)
                      : undefined
                  }
                  restoreLabel={
                    restoring === field
                      ? t(locale, "reviewRules.restoring")
                      : t(locale, "reviewRules.restoreAction")
                  }
                  restoreAriaLabel={t(locale, "reviewRules.restoreFieldAria", { field: label })}
                />
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
