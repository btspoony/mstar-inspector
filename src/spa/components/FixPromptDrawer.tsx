import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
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
  type PrFixPromptFormat,
  type PrFixPromptScope,
} from "../pages/pr-fix-prompt";
import { COPY_OUTCOME_MS } from "../pages/pullRequestDetailModel";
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
};

type CopyOutcome = "copied" | "failed" | "selected";

export function FixPromptDrawer({
  open,
  onOpenChange,
  locale,
  pr,
  scope,
  selectedFindings,
  selectionOverrides,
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
    if (selectedFindings !== undefined && selectionOverrides === undefined) {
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
          selectionOverrides === undefined
            ? all
            : all.filter((finding, index) => {
                const key = finding.finding_id !== "" ? finding.finding_id : `finding-${index}`;
                return selectionOverrides[key] ?? true;
              }),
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
  }, [open, retryNonce, pr.owner, pr.repo, pr.number, scopeKey, selectedFindings, selectionOverrides]);

  const prompt = useMemo(
    () =>
      status === "ready"
        ? buildPrFixPrompt({
            pr: { owner: pr.owner, repo: pr.repo, number: pr.number, headSha: pr.headSha ?? undefined },
            findings,
            scope: fixScope,
            includeNit: (selectedFindings !== undefined || selectionOverrides !== undefined) && fixScope === "all",
            format: fixFormat,
          })
        : null,
    [status, findings, fixScope, fixFormat, selectedFindings, selectionOverrides, pr.owner, pr.repo, pr.number, pr.headSha],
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

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" data-slot="fix-prompt-drawer" className="w-full gap-0 sm:max-w-xl">
        <SheetHeader className="border-b border-(--border-subtle) pr-10">
          <SheetTitle>{t(locale, "pullRequests.fixPrompt.drawerTitle", { number: pr.number })}</SheetTitle>
          <SheetDescription>{t(locale, "pullRequests.fixPrompt.drawerDescription")}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-(--spacing-4) overflow-y-auto p-4">
          <div className="flex flex-wrap items-center gap-(--spacing-3)">
            <Select
              value={fixScope}
              onValueChange={(next) => {
                setFixScope(next === "must-fix" || next === "should-fix" ? next : "all");
                resetFeedback();
              }}
            >
              <SelectTrigger
                size="sm"
                className="min-w-40"
                aria-label={t(locale, "pullRequests.fixPrompt.scopeLabel")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t(locale, "pullRequests.fixPrompt.scopeAll")}</SelectItem>
                <SelectItem value="must-fix">{t(locale, "pullRequests.fixPrompt.scopeMustFix")}</SelectItem>
                <SelectItem value="should-fix">{t(locale, "pullRequests.fixPrompt.scopeShouldFix")}</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={fixFormat}
              onValueChange={(next) => {
                setFixFormat(next === "checklist" || next === "json" ? next : "markdown");
                resetFeedback();
              }}
            >
              <SelectTrigger
                size="sm"
                className="min-w-40"
                aria-label={t(locale, "pullRequests.fixPrompt.formatLabel")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="markdown">{t(locale, "pullRequests.fixPrompt.formatMarkdown")}</SelectItem>
                <SelectItem value="checklist">{t(locale, "pullRequests.fixPrompt.formatChecklist")}</SelectItem>
                <SelectItem value="json">{t(locale, "pullRequests.fixPrompt.formatJson")}</SelectItem>
              </SelectContent>
            </Select>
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
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-(--border-subtle) bg-(--surface-inset) p-3 text-sm text-(--text-primary)"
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
              className="rounded-md border border-(--border-subtle) bg-(--surface-inset) p-3 text-sm text-(--text-muted)"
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
            className="min-h-72 w-full flex-1 resize-none rounded-md border border-(--border-subtle) bg-(--surface-inset) p-3 font-mono text-xs leading-relaxed text-(--text-primary)"
          />
        </div>
        <SheetFooter className="border-t border-(--border-subtle)">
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
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={status !== "ready" || prompt === null}
              onClick={selectAll}
            >
              {t(locale, "pullRequests.fixPrompt.selectAllAction")}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={status !== "ready" || prompt === null}
              onClick={() => void copyPrompt()}
            >
              {t(locale, "pullRequests.fixPrompt.copyAction")}
            </Button>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
