import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { Button, StatusBadge } from "@design-system";
import { ApiError, fetchJson, putJson } from "../api";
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
  const record = asRecord(value);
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

function sameRules(a: ReviewRulesValues, b: ReviewRulesValues): boolean {
  return (
    a.customRules === b.customRules &&
    a.outputLanguage === b.outputLanguage &&
    sameStringList(a.pathIgnoreGlobs, b.pathIgnoreGlobs) &&
    sameStringList(a.targetBranches, b.targetBranches)
  );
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

function RulesFieldHeader({
  locale,
  mode,
  field,
  labelKey,
  idPrefix,
  overridden,
  canManage,
  busy,
  restoring,
  onRestore,
}: {
  locale: Locale;
  mode: "workspace" | "repository";
  field: ReviewRuleField;
  labelKey: DictionaryKey;
  idPrefix: string;
  overridden: boolean;
  canManage: boolean;
  busy: boolean;
  restoring: ReviewRuleField | null;
  onRestore: () => void;
}) {
  const label = t(locale, labelKey);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <label
          htmlFor={`${idPrefix}-${FIELD_IDS[field]}`}
          className="text-xs font-medium text-(--text-secondary)"
        >
          {label}
        </label>
        {mode === "repository" ? (
          <StatusBadge tone={overridden ? "warn" : "neutral"} strength="quiet">
            {t(locale, overridden ? "reviewRules.overriddenBadge" : "reviewRules.inheritedBadge")}
          </StatusBadge>
        ) : null}
      </div>
      {mode === "repository" && overridden ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={!canManage || busy || restoring !== null}
          aria-label={t(locale, "reviewRules.restoreFieldAria", { field: label })}
          onClick={onRestore}
        >
          {restoring === field
            ? t(locale, "reviewRules.restoring")
            : t(locale, "reviewRules.restoreAction")}
        </Button>
      ) : null}
    </div>
  );
}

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
  const [mutationError, setMutationError] = useState<{
    kind: "save" | "restore";
    message: string | null;
  } | null>(null);
  const [savedCopy, setSavedCopy] = useState<"saved" | "restored" | null>(null);
  const aliveRef = useRef(true);
  const draftRevisionRef = useRef(0);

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

  function clearFeedback(): void {
    setMutationError(null);
    setSavedCopy(null);
  }

  useEffect(() => {
    if (!canManage) return;
    let alive = true;
    setPhase("loading");
    setBaseline(null);
    setOverrides(null);
    setSaving(false);
    setRestoring(null);
    setMutationError(null);
    setSavedCopy(null);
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
  const draftValues = parsedDraft.issues.length === 0 ? parsedDraft.values : null;
  const issueByField = new Map<ReviewRuleField, DraftIssue>();
  for (const issue of parsedDraft.issues) {
    if (!issueByField.has(issue.field)) issueByField.set(issue.field, issue);
  }
  const fieldError = (field: ReviewRuleField): string | null => {
    const issue = issueByField.get(field);
    return issue === undefined ? null : t(locale, issue.key, issue.params);
  };

  const busy = saving || restoring !== null;
  const dirty =
    baseline !== null && draftValues !== null && !sameRules(baseline, draftValues);
  const saveDisabled =
    !canManage ||
    phase !== "ready" ||
    busy ||
    baseline === null ||
    draftValues === null ||
    !dirty;

  function applyRestoredField(field: ReviewRuleField, effective: ReviewRulesValues): void {
    if (field === "customRules") setCustomRulesText(effective.customRules);
    if (field === "pathIgnoreGlobs") setGlobsText(effective.pathIgnoreGlobs.join("\n"));
    if (field === "targetBranches") setBranchesText(effective.targetBranches.join("\n"));
    if (field === "outputLanguage") setLanguage(effective.outputLanguage);
  }

  async function handleSave(): Promise<void> {
    if (saveDisabled || baseline === null || draftValues === null) return;
    let body: Record<string, unknown>;
    if (mode === "workspace") {
      body = {
        customRules: draftValues.customRules,
        pathIgnoreGlobs: draftValues.pathIgnoreGlobs,
        targetBranches: draftValues.targetBranches,
        outputLanguage: draftValues.outputLanguage,
      };
    } else {
      body = {};
      if (draftValues.customRules !== baseline.customRules) {
        body.customRules = draftValues.customRules;
      }
      if (!sameStringList(draftValues.pathIgnoreGlobs, baseline.pathIgnoreGlobs)) {
        body.pathIgnoreGlobs = draftValues.pathIgnoreGlobs;
      }
      if (!sameStringList(draftValues.targetBranches, baseline.targetBranches)) {
        body.targetBranches = draftValues.targetBranches;
      }
      if (draftValues.outputLanguage !== baseline.outputLanguage) {
        body.outputLanguage = draftValues.outputLanguage;
      }
      if (Object.keys(body).length === 0) return;
    }
    const requestRevision = draftRevisionRef.current;
    setSaving(true);
    setMutationError(null);
    setSavedCopy(null);
    try {
      const { status, body: rawText } = await putJson(url, body);
      if (!aliveRef.current) return;
      const responseBody = parseJsonText(rawText);
      if (status < 200 || status >= 300) {
        setMutationError({ kind: "save", message: readServerError(responseBody) });
        return;
      }
      if (mode === "workspace") {
        const parsed = parseRulesValues(responseBody);
        if (parsed === null) {
          setMutationError({ kind: "save", message: null });
          return;
        }
        setBaseline(parsed);
        if (draftRevisionRef.current === requestRevision) applyDraft(parsed);
      } else {
        const parsed = parseRepositoryPayload(responseBody);
        if (parsed === null) {
          setMutationError({ kind: "save", message: null });
          return;
        }
        setBaseline(parsed.effective);
        setOverrides(parsed.overrides);
        if (draftRevisionRef.current === requestRevision) applyDraft(parsed.effective);
      }
      setSavedCopy("saved");
      if (mode === "workspace" && onReload !== undefined) {
        void onReload({ background: true }).catch(() => {});
      }
    } catch (err) {
      if (!aliveRef.current || isRedirectApiError(err)) return;
      setMutationError({ kind: "save", message: null });
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  }

  async function handleRestore(field: ReviewRuleField): Promise<void> {
    if (mode !== "repository" || !canManage || busy || phase !== "ready") return;
    if (overrides === null || !overrides[field]) return;
    const requestRevision = draftRevisionRef.current;
    setRestoring(field);
    setMutationError(null);
    setSavedCopy(null);
    try {
      const { status, body: rawText } = await putJson(url, { [field]: null });
      if (!aliveRef.current) return;
      const responseBody = parseJsonText(rawText);
      if (status < 200 || status >= 300) {
        setMutationError({ kind: "restore", message: readServerError(responseBody) });
        return;
      }
      const parsed = parseRepositoryPayload(responseBody);
      if (parsed === null) {
        setMutationError({ kind: "restore", message: null });
        return;
      }
      setBaseline(parsed.effective);
      setOverrides(parsed.overrides);
      if (draftRevisionRef.current === requestRevision) {
        applyRestoredField(field, parsed.effective);
      }
      setSavedCopy("restored");
    } catch (err) {
      if (!aliveRef.current || isRedirectApiError(err)) return;
      setMutationError({ kind: "restore", message: null });
    } finally {
      if (aliveRef.current) setRestoring(null);
    }
  }

  const customRulesError = fieldError("customRules");
  const globsError = fieldError("pathIgnoreGlobs");
  const branchesError = fieldError("targetBranches");
  const overriddenFor = (field: ReviewRuleField): boolean =>
    mode === "repository" && overrides !== null && overrides[field];
  const inputsDisabled = !canManage || busy;
  const mutationMessage =
    mutationError === null
      ? null
      : (mutationError.message ??
        t(
          locale,
          mutationError.kind === "restore" ? "reviewRules.restoreFailed" : "reviewRules.saveFailed",
        ));

  return (
    <section
      data-slot="review-rules-card"
      data-mode={mode}
      aria-labelledby={`${idPrefix}-heading`}
      className="flex flex-col gap-4 border-b border-(--border-subtle) py-5"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={`${idPrefix}-heading`} className="text-sm font-semibold text-(--text-primary)">
          {t(locale, "reviewRules.heading")}
        </h2>
        <p className="max-w-2xl text-xs leading-relaxed text-(--text-muted)">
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
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <div data-review-field="customRules" className="flex flex-col gap-1.5">
            <RulesFieldHeader
              locale={locale}
              mode={mode}
              field="customRules"
              labelKey="reviewRules.customRulesLabel"
              idPrefix={idPrefix}
              overridden={overriddenFor("customRules")}
              canManage={canManage}
              busy={busy}
              restoring={restoring}
              onRestore={() => void handleRestore("customRules")}
            />
            <textarea
              id={`${idPrefix}-${FIELD_IDS.customRules}`}
              value={customRulesText}
              disabled={inputsDisabled}
              aria-invalid={customRulesError !== null ? true : undefined}
              aria-describedby={
                customRulesError !== null ? `${idPrefix}-custom-rules-error` : undefined
              }
              placeholder={t(locale, "reviewRules.customRulesPlaceholder")}
              onChange={(event) => {
                draftRevisionRef.current += 1;
                setCustomRulesText(event.target.value);
                clearFeedback();
              }}
              className="min-h-24 w-full max-w-2xl rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
            />
            <p className="text-xs text-(--text-muted)">
              {t(locale, "reviewRules.customRulesHint", { max: CUSTOM_RULES_MAX_CHARS })}
            </p>
            {customRulesError !== null ? (
              <p
                id={`${idPrefix}-custom-rules-error`}
                role="alert"
                className="text-xs text-(--tone-danger-fg)"
              >
                {customRulesError}
              </p>
            ) : null}
          </div>

          <div data-review-field="pathIgnoreGlobs" className="flex flex-col gap-1.5">
            <RulesFieldHeader
              locale={locale}
              mode={mode}
              field="pathIgnoreGlobs"
              labelKey="reviewRules.pathIgnoreGlobsLabel"
              idPrefix={idPrefix}
              overridden={overriddenFor("pathIgnoreGlobs")}
              canManage={canManage}
              busy={busy}
              restoring={restoring}
              onRestore={() => void handleRestore("pathIgnoreGlobs")}
            />
            <textarea
              id={`${idPrefix}-${FIELD_IDS.pathIgnoreGlobs}`}
              value={globsText}
              disabled={inputsDisabled}
              aria-invalid={globsError !== null ? true : undefined}
              aria-describedby={globsError !== null ? `${idPrefix}-path-ignore-globs-error` : undefined}
              placeholder={t(locale, "reviewRules.pathIgnoreGlobsPlaceholder")}
              onChange={(event) => {
                draftRevisionRef.current += 1;
                setGlobsText(event.target.value);
                clearFeedback();
              }}
              className="min-h-20 w-full max-w-2xl rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
            />
            <p className="text-xs text-(--text-muted)">
              {t(locale, "reviewRules.pathIgnoreGlobsHint", {
                max: PATH_IGNORE_GLOBS_MAX,
                maxLen: PATH_IGNORE_GLOB_MAX_CHARS,
              })}
            </p>
            {globsError !== null ? (
              <p
                id={`${idPrefix}-path-ignore-globs-error`}
                role="alert"
                className="text-xs text-(--tone-danger-fg)"
              >
                {globsError}
              </p>
            ) : null}
          </div>

          <div data-review-field="targetBranches" className="flex flex-col gap-1.5">
            <RulesFieldHeader
              locale={locale}
              mode={mode}
              field="targetBranches"
              labelKey="reviewRules.targetBranchesLabel"
              idPrefix={idPrefix}
              overridden={overriddenFor("targetBranches")}
              canManage={canManage}
              busy={busy}
              restoring={restoring}
              onRestore={() => void handleRestore("targetBranches")}
            />
            <textarea
              id={`${idPrefix}-${FIELD_IDS.targetBranches}`}
              value={branchesText}
              disabled={inputsDisabled}
              aria-invalid={branchesError !== null ? true : undefined}
              aria-describedby={
                branchesError !== null ? `${idPrefix}-target-branches-error` : undefined
              }
              placeholder={t(locale, "reviewRules.targetBranchesPlaceholder")}
              onChange={(event) => {
                draftRevisionRef.current += 1;
                setBranchesText(event.target.value);
                clearFeedback();
              }}
              className="min-h-20 w-full max-w-2xl rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
            />
            <p className="text-xs text-(--text-muted)">
              {t(locale, "reviewRules.targetBranchesHint", {
                max: TARGET_BRANCHES_MAX,
                maxLen: TARGET_BRANCH_MAX_CHARS,
              })}
            </p>
            {branchesError !== null ? (
              <p
                id={`${idPrefix}-target-branches-error`}
                role="alert"
                className="text-xs text-(--tone-danger-fg)"
              >
                {branchesError}
              </p>
            ) : null}
          </div>

          <div data-review-field="outputLanguage" className="flex flex-col gap-1.5">
            <RulesFieldHeader
              locale={locale}
              mode={mode}
              field="outputLanguage"
              labelKey="reviewRules.outputLanguageLabel"
              idPrefix={idPrefix}
              overridden={overriddenFor("outputLanguage")}
              canManage={canManage}
              busy={busy}
              restoring={restoring}
              onRestore={() => void handleRestore("outputLanguage")}
            />
            <select
              id={`${idPrefix}-${FIELD_IDS.outputLanguage}`}
              value={language}
              disabled={inputsDisabled}
              onChange={(event) => {
                const next = event.target.value;
                if (isOutputLanguage(next)) {
                  draftRevisionRef.current += 1;
                  setLanguage(next);
                }
                clearFeedback();
              }}
              className="h-(--control-h-md) w-full max-w-xs rounded-sm border border-(--border-default) bg-(--surface-card) px-3 text-xs text-(--text-primary) outline-none focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
            >
              {REVIEW_OUTPUT_LANGUAGES.map((code) => (
                <option key={code} value={code}>
                  {t(locale, LANGUAGE_LABEL_KEYS[code])}
                </option>
              ))}
            </select>
            <p className="text-xs text-(--text-muted)">
              {t(locale, "reviewRules.outputLanguageHint")}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              size="sm"
              disabled={saveDisabled}
              status={saving ? "loading" : undefined}
            >
              {t(locale, "common.save")}
            </Button>
            {saving ? (
              <span role="status" className="sr-only">
                {t(locale, "common.saving")}
              </span>
            ) : null}
            {savedCopy !== null ? (
              <p role="status" className="text-xs text-(--tone-success-fg)">
                {t(locale, savedCopy === "saved" ? "reviewRules.saved" : "reviewRules.restored")}
              </p>
            ) : null}
          </div>
          {mutationMessage !== null ? (
            <p role="alert" className="text-xs text-(--tone-danger-fg)">
              {mutationMessage}
            </p>
          ) : null}
        </form>
      )}
    </section>
  );
}
