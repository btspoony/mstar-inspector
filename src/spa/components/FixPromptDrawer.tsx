import { useEffect, useMemo, useRef, useState } from "react";
import { Copy } from "lucide-react";
import {
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  cn,
} from "@design-system";
import { t } from "../../i18n";
import { fetchJson } from "../api";
import type { SpaBoot } from "../boot";
import {
  parseRecordPage,
  readScopeKey,
  scopedPullRequestRecordsUrl,
  type PullRequestFinding,
  type ReadScope,
} from "../pages/data";
import {
  buildPrFixPrompt,
  countPrFixPromptFindings,
  findingSelectKey,
  type PrFixPromptFormat,
  type PrFixPromptScope,
} from "../pages/pr-fix-prompt";
import { COPY_OUTCOME_MS, isFindingOpen } from "../pages/pullRequestDetailModel";
import { apiBase } from "../workspace-base";

const WORKSPACE_SCOPE: ReadScope = { kind: "workspace" };
const FINDINGS_PAGE_LIMIT = 50;
const MAX_FINDINGS_PAGES = 40;
const MAX_FIX_PROMPT_FINDINGS = 2000;

export type FixPromptDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  locale: SpaBoot["locale"];
  pr: { owner: string; repo: string; number: number; headSha?: string | null };
  scope?: ReadScope;
  selectedFindings?: readonly PullRequestFinding[];
  selectionOverrides?: Readonly<Record<string, boolean>>;
  /** Handoff with zero selected findings: every open finding on all pages joins the prompt. */
  autoSelectOpen?: boolean;
};

type CopyOutcome = "copied" | "failed" | "selected";

function SegControl<T extends string>({
  label,
  slot,
  value,
  options,
  onChange,
}: {
  label: string;
  slot: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-slot={slot}
      className="inline-flex max-w-full flex-wrap overflow-hidden rounded-(--radius-control) border border-(--border-default) bg-(--surface-recessed)"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            data-value={option.value}
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "border-r border-(--border-subtle) px-2.5 py-1.5 text-xs whitespace-nowrap transition-colors last:border-r-0 mobile:min-h-11 mobile:min-w-11",
              active
                ? "bg-(--surface-raised) font-medium text-(--text-primary)"
                : "text-(--text-muted) hover:text-(--text-primary)",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function FixPromptDrawer({
  open,
  onOpenChange,
  locale,
  pr,
  scope,
  selectedFindings,
  selectionOverrides,
  autoSelectOpen = false,
}: FixPromptDrawerProps) {
  const effectiveScope = scope ?? WORKSPACE_SCOPE;
  const scopeKey = readScopeKey(effectiveScope);
  const scopeRef = useRef(effectiveScope);
  scopeRef.current = effectiveScope;

  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [findings, setFindings] = useState<readonly PullRequestFinding[]>([]);
  const [retryNonce, setRetryNonce] = useState(0);
  const [fixScope, setFixScope] = useState<PrFixPromptScope>("all");
  const [fixFormat, setFixFormat] = useState<PrFixPromptFormat>("markdown");
  const [copyOutcome, setCopyOutcome] = useState<CopyOutcome | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    if (!autoSelectOpen && selectedFindings !== undefined && selectionOverrides === undefined) {
      setFindings(selectedFindings);
      setStatus("ready");
      setCopyOutcome(null);
      return;
    }
    let cancelled = false;
    setStatus("loading");
    setFindings([]);
    setCopyOutcome(null);
    const ref = { owner: pr.owner, repo: pr.repo, number: pr.number };
    const run = async (): Promise<void> => {
      try {
        const all: PullRequestFinding[] = [];
        let offset = 0;
        for (
          let pagesRead = 0;
          pagesRead < MAX_FINDINGS_PAGES && all.length < MAX_FIX_PROMPT_FINDINGS;
          pagesRead += 1
        ) {
          if (cancelled || !mountedRef.current) return;
          const raw = await fetchJson(
            scopedPullRequestRecordsUrl(apiBase(), scopeRef.current, ref, "findings", {
              offset,
              limit: FINDINGS_PAGE_LIMIT,
            }),
          );
          const page = parseRecordPage("findings", raw);
          if (page === null) throw new Error("invalid findings page");
          all.push(...page.items);
          offset += page.items.length;
          if (page.items.length === 0 || all.length >= page.total) break;
        }
        if (cancelled || !mountedRef.current) return;
        setFindings(
          autoSelectOpen
            ? all.filter(isFindingOpen)
            : selectionOverrides === undefined
              ? all
              : all.filter(
                  (finding) =>
                    isFindingOpen(finding) &&
                    selectionOverrides[findingSelectKey(finding)] === true,
                ),
        );
        setStatus("ready");
      } catch {
        if (!cancelled && mountedRef.current) setStatus("error");
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    retryNonce,
    pr.owner,
    pr.repo,
    pr.number,
    scopeKey,
    selectedFindings,
    selectionOverrides,
    autoSelectOpen,
  ]);

  const includeNit =
    (autoSelectOpen || selectedFindings !== undefined || selectionOverrides !== undefined) &&
    fixScope === "all";
  const prompt = useMemo(
    () =>
      status === "ready"
        ? buildPrFixPrompt({
            pr: { owner: pr.owner, repo: pr.repo, number: pr.number, headSha: pr.headSha ?? undefined },
            findings,
            scope: fixScope,
            includeNit,
            format: fixFormat,
          })
        : null,
    [status, findings, fixScope, includeNit, fixFormat, pr.owner, pr.repo, pr.number, pr.headSha],
  );
  const promptCount = useMemo(
    () =>
      status === "ready"
        ? countPrFixPromptFindings(findings, fixScope, includeNit)
        : findings.length,
    [status, findings, fixScope, includeNit],
  );

  const announceOutcome = (outcome: CopyOutcome): void => {
    if (!mountedRef.current) return;
    setCopyOutcome(outcome);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      if (mountedRef.current) setCopyOutcome(null);
    }, COPY_OUTCOME_MS);
  };

  const resetFeedback = (): void => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setCopyOutcome(null);
  };

  const focusAndSelect = (): void => {
    const el = textareaRef.current;
    if (el === null) return;
    el.focus();
    el.select();
  };

  const selectAll = (): void => {
    focusAndSelect();
    announceOutcome("selected");
  };

  const copyPrompt = async (): Promise<void> => {
    if (prompt === null) return;
    try {
      const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (clipboard === undefined || typeof clipboard.writeText !== "function") {
        throw new Error("clipboard unavailable");
      }
      await clipboard.writeText(prompt);
      announceOutcome("copied");
    } catch {
      focusAndSelect();
      announceOutcome("failed");
    }
  };

  const formatOptions: ReadonlyArray<{ value: PrFixPromptFormat; label: string }> = [
    { value: "markdown", label: t(locale, "pullRequests.fixPrompt.formatMarkdown") },
    { value: "cursor", label: t(locale, "pullRequests.fixPrompt.formatCursor") },
    { value: "codex", label: t(locale, "pullRequests.fixPrompt.formatCodex") },
    { value: "json", label: t(locale, "pullRequests.fixPrompt.formatJson") },
    { value: "checklist", label: t(locale, "pullRequests.fixPrompt.formatChecklist") },
  ];
  const scopeOptions: ReadonlyArray<{ value: PrFixPromptScope; label: string }> = [
    { value: "all", label: t(locale, "pullRequests.fixPrompt.scopeAll") },
    { value: "must-fix", label: t(locale, "pullRequests.fixPrompt.scopeMustFix") },
    { value: "should-fix", label: t(locale, "pullRequests.fixPrompt.scopeShouldFix") },
  ];

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        data-slot="fix-prompt-drawer"
        className="w-full gap-0 bg-(--surface-shell) sm:max-w-md"
      >
        <SheetHeader className="border-b border-(--border-subtle) pr-10">
          <SheetTitle className="text-sm font-semibold text-(--text-primary)">
            {t(locale, "pullRequests.fixPrompt.drawerTitleCount", { count: promptCount })}
          </SheetTitle>
          <SheetDescription className="text-xs text-(--text-muted)">
            {t(locale, "pullRequests.fixPrompt.drawerDescription")}
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-(--text-muted)">
              {t(locale, "pullRequests.fixPrompt.formatLabel")}
            </span>
            <SegControl
              label={t(locale, "pullRequests.fixPrompt.formatLabel")}
              slot="fix-prompt-format-seg"
              value={fixFormat}
              options={formatOptions}
              onChange={(next) => {
                setFixFormat(next);
                resetFeedback();
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-(--text-muted)">
              {t(locale, "pullRequests.fixPrompt.scopeLabel")}
            </span>
            <SegControl
              label={t(locale, "pullRequests.fixPrompt.scopeLabel")}
              slot="fix-prompt-scope-seg"
              value={fixScope}
              options={scopeOptions}
              onChange={(next) => {
                setFixScope(next);
                resetFeedback();
              }}
            />
          </div>
          {status === "loading" ? (
            <p role="status" className="text-sm text-(--text-muted)">
              {t(locale, "common.loading")}
            </p>
          ) : null}
          {status === "error" ? (
            <div
              data-slot="fix-prompt-error"
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-3 text-sm text-(--text-primary)"
            >
              <span>{t(locale, "pullRequests.fixPrompt.loadFailed")}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRetryNonce((value) => value + 1)}
              >
                {t(locale, "common.retry")}
              </Button>
            </div>
          ) : null}
          {status === "ready" && prompt === null ? (
            <div
              data-slot="fix-prompt-empty"
              role="status"
              className="rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-3 text-sm text-(--text-muted)"
            >
              {t(locale, "pullRequests.fixPrompt.emptyScope")}
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            readOnly
            value={prompt ?? ""}
            data-slot="fix-prompt-textarea"
            aria-label={t(locale, "pullRequests.fixPrompt.previewLabel")}
            className="min-h-64 w-full flex-1 resize-none rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-3 font-mono text-xs leading-relaxed text-(--text-secondary)"
          />
        </div>
        <SheetFooter className="border-t border-(--border-subtle) bg-(--surface-shell)">
          {copyOutcome === null ? null : (
            <span
              data-slot="fix-prompt-feedback"
              role="status"
              aria-live="polite"
              data-outcome={copyOutcome}
              className={cn(
                "text-(length:--typo-label-12-size) leading-(--typo-label-12-line)",
                copyOutcome === "copied"
                  ? "text-(--tone-success-fg)"
                  : copyOutcome === "failed"
                    ? "text-(--tone-danger-fg)"
                    : "text-(--text-secondary)",
              )}
            >
              {copyOutcome === "copied"
                ? t(locale, "pullRequests.fixPrompt.copied")
                : copyOutcome === "failed"
                  ? t(locale, "pullRequests.fixPrompt.selectFallback")
                  : t(locale, "pullRequests.fixPrompt.selectAllHint")}
            </span>
          )}
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onOpenChange(false)}
              >
                {t(locale, "pullRequests.fixPrompt.closeAction")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={status !== "ready" || prompt === null}
                onClick={selectAll}
              >
                {t(locale, "pullRequests.fixPrompt.selectAllAction")}
              </Button>
            </div>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={status !== "ready" || prompt === null}
              onClick={() => void copyPrompt()}
            >
              <Copy aria-hidden="true" />
              {t(locale, "pullRequests.fixPrompt.copyAction")}
            </Button>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
