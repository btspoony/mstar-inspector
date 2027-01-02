import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Copy, ExternalLink, RotateCcw } from "lucide-react";
import { MUST_FIX_SEVERITY } from "../../contracts/finding-severity";
import { QUOTA_BOT_SKIP_REASON, QUOTA_STAGE } from "../../contracts/failure-stages";
import { t } from "../../i18n";
import {
  Button,
  cn,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@design-system";
import { ApiError, deleteJson, fetchJson, postJson } from "../api";
import { cachedApiJson, invalidateApiPrefix } from "../query-cache";
import { readBoot, type SpaBoot } from "../boot";
import { formatRelativeTime } from "../relative-time";
import { apiBase } from "../workspace-base";
import { DecisionBrief } from "../components/DecisionBrief";
import { FixPromptDrawer } from "../components/FixPromptDrawer";
import { LongListPagination } from "../components/LongListPagination";
import { RoundConvergenceMatrix } from "../components/RoundConvergenceMatrix";
import { ScoreEvidenceStrip } from "../components/ScoreEvidenceStrip";
import { ErrorState } from "../components/state/ErrorState";
import { useOptionalWorkspaceBilling } from "../workspace-billing";
import { PageNotice, type NoticeKind } from "./PageNotice";
import { ReviewingBadge } from "./ReviewingBadge";
import {
  formatCredits,
  githubCommitUrl,
  githubPullRequestUrl,
  parseFindingFeedback,
  parseFindingFeedbackList,
  parsePromoteFeedbackResult,
  parsePullRequestDetail,
  parseRecordPage,
  pullRequestStatePill,
  readScopeKey,
  scopedFeedbackPromoteUrl,
  scopedFindingFeedbackUrl,
  scopedPullRequestDetailUrl,
  scopedPullRequestFeedbackUrl,
  scopedPullRequestRecordsUrl,
  type FindingFeedback,
  type FindingFeedbackSignal,
  type PendingUnknownSettlement,
  type PromotionKind,
  type PromotionScope,
  type PullRequestDetail,
  type PullRequestFinding,
  type PullRequestRef,
  type ReadScope,
  type RecordPage,
  type RecordPageItems,
  type RecordSection,
} from "./data";
import { findingSelectKey } from "./pr-fix-prompt";
import {
  COPY_OUTCOME_MS,
  copyOutcomeLabel,
  defaultFamily,
  formatReviewDuration,
  isFindingOpen,
  recordId,
  reviewAttribution,
  reviewClassCounts,
  SEVERITY_FILTER_OPTIONS,
  severityGroups,
  verdictTone,
  parseFindingBlocks,
  type RecordFamily,
  type SeverityTone,
} from "./pullRequestDetailModel";
/**
 * One detail read, stamped with the pr it belongs to (S2/N1). A read whose
 * stamp mismatches the ACTIVE pr is a different PR's result — view, error
 * or loading — and derives to null, so a transition frame renders the
 * loading face, never the previous PR's data or its error.
 */
export type DetailRead =
  | { pr: string; kind: "ok"; data: PullRequestDetail }
  | { pr: string; kind: "error" }
  | { pr: string; kind: "loading" };
/** The convergence matrix's own unfiltered findings read, kept apart from the findings tab. */
export type ConvergenceFindingsState = {
  status: "loading" | "ready" | "error";
  items: readonly PullRequestFinding[];
};
/** The read for the active pr — null when the stamp mismatches or nothing was read. */
export function currentDetailRead(read: DetailRead | null, pr: string): DetailRead | null {
  return read !== null && read.pr === pr ? read : null;
}
function commentTriggerHint(raw: unknown): boolean | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || !("can_use_comment_trigger" in value)) return null;
  const flag = value.can_use_comment_trigger;
  return typeof flag === "boolean" ? flag : null;
}
/**
 * Epoch ms as the ledger's own UTC stamp (`YYYY-MM-DD HH:MM:SS`) — the shape
 * every other row's timestamp carries, and the one `formatRelativeTime` parses.
 * The schedule facts here are UTC on purpose: a local rendering would read
 * differently on the operator's machine than in the row it describes.
 */
function formatInstant(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}
const RECORD_PAGE_SIZE = 10;
const CONVERGENCE_PAGE_SIZE = 50;
const CONVERGENCE_MAX_PAGES = 20;
const SEVERITY_ALL = "all";
type SectionStatus = "idle" | "loading" | "ok" | "error";
/** One section's read state: the requested window, the filter, the failures
 * scope (head vs all history — meaningful only on the failures section) and
 * the loaded page. */
export type SectionState<K extends RecordSection> = {
  offset: number;
  severity: string;
  history?: boolean;
  status: SectionStatus;
  page: RecordPage<RecordPageItems[K]> | null;
  newest: RecordPage<RecordPageItems[K]> | null;
  /** The failures route's pending unknown settlements; absent on the other families. */
  pending?: PendingUnknownSettlement[];
};
/** Every section's state, keyed by family. */
export type RecordSections = { [K in RecordSection]: SectionState<K> };
type PageRequest = { offset: number; severity: string; history?: boolean };
function requestKey(request: PageRequest): string {
  return `${request.offset}\u0000${request.severity}\u0000${request.history === true ? 1 : 0}`;
}
function useRecordSection<K extends RecordSection>(
  section: K,
  endpoint: (page: { offset: number; limit: number; severity?: string; history?: boolean }) => string,
): [SectionState<K>, (request: PageRequest) => void, (request: PageRequest) => void] {
  const [state, setState] = useState<SectionState<K>>({
    offset: 0,
    severity: "",
    status: "idle",
    page: null,
    newest: null,
  });
  const ticket = useRef(0);
  const inFlight = useRef<string | null>(null);
  // The last request that answered SUCCESSFULLY. It is set by the request's own
  // completion (before any render), so a caller that runs between completion and
  // the section state's commit still sees the answer and does not re-request it.
  const settled = useRef<string | null>(null);
  const load = (request: PageRequest): void => {
    const key = requestKey(request);
    if (inFlight.current === key) return;
    inFlight.current = key;
    const mine = (ticket.current += 1);
    setState((previous) => ({ ...previous, status: "loading" }));
    fetchJson(
      endpoint({
        offset: request.offset,
        limit: RECORD_PAGE_SIZE,
        severity: request.severity,
        history: request.history,
      }),
    )
      .then((raw) => {
        if (mine !== ticket.current) return;
        const page = parseRecordPage(section, raw);
        settled.current = page === null ? null : key;
        setState((previous) => ({
          ...previous,
          offset: request.offset,
          severity: request.severity,
          history: request.history === true,
          status: page === null ? "error" : "ok",
          page: page ?? previous.page,
          pending: page === null ? previous.pending : (page.pending ?? []),
          newest:
            previous.newest !== null ||
            page === null ||
            request.offset !== 0 ||
            request.severity !== "" ||
            request.history === true
              ? previous.newest
              : page,
        }));
      })
      .catch(() => {
        if (mine !== ticket.current) return;
        settled.current = null;
        setState((previous) => ({
          ...previous,
          offset: request.offset,
          severity: request.severity,
          history: request.history === true,
          status: "error",
        }));
      })
      .finally(() => {
        if (mine === ticket.current) inFlight.current = null;
      });
  };
  const ensure = (request: PageRequest): void => {
    const key = requestKey(request);
    if (inFlight.current === key || settled.current === key) return;
    load(request);
  };
  return [state, load, ensure];
}
function DroppedNote({
  locale,
  page,
}: {
  locale: SpaBoot["locale"];
  page: { dropped: number } | null;
}) {
  if (page === null || page.dropped === 0) return null;
  return (
    <span
      data-slot="pager-dropped"
      className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--tone-danger-fg)"
    >
      {t(locale, "pullRequests.pageDropped", { count: page.dropped })}
    </span>
  );
}

type FeedbackToggleHandler = (reviewFindingId: string, signal: FindingFeedbackSignal) => void;
type FeedbackPromoteInput = {
  scope: PromotionScope;
  kind: PromotionKind;
  value: string;
  targetId?: string;
};
type FeedbackPromoteHandler = (
  feedback: FindingFeedback,
  input: FeedbackPromoteInput,
) => Promise<boolean> | boolean | void;

const FEEDBACK_SIGNAL_OPTIONS = [
  { signal: "helpful", labelKey: "pullRequests.feedback.helpful" },
  { signal: "false_positive", labelKey: "pullRequests.feedback.falsePositive" },
  { signal: "intentional", labelKey: "pullRequests.feedback.intentional" },
  { signal: "noisy_style", labelKey: "pullRequests.feedback.noisy" },
] as const;

function promoteDraftValue(kind: PromotionKind, feedback: FindingFeedback, fallbackFilePath: string): string {
  if (kind === "path_ignore") return feedback.filePath ?? fallbackFilePath;
  return `Stop flagging "${feedback.category ?? ""}" findings unless they introduce a concrete defect.`;
}

function FindingFeedbackPromotePanel({
  locale,
  feedback,
  fallbackFilePath,
  readScope,
  onPromote,
  onClose,
}: {
  locale: SpaBoot["locale"];
  feedback: FindingFeedback;
  fallbackFilePath: string;
  readScope?: ReadScope;
  onPromote?: FeedbackPromoteHandler;
  onClose: () => void;
}) {
  const defaultKind: PromotionKind =
    feedback.category !== null && feedback.category !== "" ? "custom_rule" : "path_ignore";
  const promoteTargetId =
    feedback.targetId ?? (readScope?.kind === "target" ? readScope.targetId : undefined);
  const hasTarget = promoteTargetId !== undefined && promoteTargetId !== "";
  const [kind, setKind] = useState<PromotionKind>(defaultKind);
  const [value, setValue] = useState<string>(() =>
    promoteDraftValue(defaultKind, feedback, fallbackFilePath),
  );
  const [promoteScope, setPromoteScope] = useState<PromotionScope>(
    readScope?.kind === "target" && hasTarget ? "target" : "workspace",
  );
  const [submitting, setSubmitting] = useState(false);
  const canSubmit =
    !submitting && value.trim() !== "" && (promoteScope !== "target" || hasTarget);

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const ok = await onPromote?.(feedback, {
        scope: promoteScope,
        ...(promoteScope === "target" && hasTarget ? { targetId: promoteTargetId } : {}),
        kind,
        value,
      });
      if (ok !== false) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-slot="finding-feedback-promote-panel"
      className="flex flex-col gap-3 rounded-sm border border-(--border-subtle) bg-(--surface-inset) p-3"
    >
      <h4 className="text-xs font-medium text-(--text-primary)">
        {t(locale, "pullRequests.feedback.promotePanelTitle")}
      </h4>
      <div className="flex flex-wrap gap-3">
        <div className="flex flex-col gap-1 text-xs text-(--text-muted)">
          <span>{t(locale, "pullRequests.feedback.promoteKind")}</span>
          <Select
            value={kind}
            onValueChange={(next) => {
              const nextKind = next === "path_ignore" ? "path_ignore" : "custom_rule";
              setKind(nextKind);
              setValue(promoteDraftValue(nextKind, feedback, fallbackFilePath));
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={t(locale, "pullRequests.feedback.promoteKind")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="custom_rule">
                {t(locale, "pullRequests.feedback.promoteKindCustomRule")}
              </SelectItem>
              <SelectItem value="path_ignore">
                {t(locale, "pullRequests.feedback.promoteKindPathIgnore")}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1 text-xs text-(--text-muted)">
          <span>{t(locale, "pullRequests.feedback.promoteScope")}</span>
          <Select
            value={promoteScope}
            onValueChange={(next) => setPromoteScope(next === "target" ? "target" : "workspace")}
          >
            <SelectTrigger
              size="sm"
              aria-label={t(locale, "pullRequests.feedback.promoteScope")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="workspace">
                {t(locale, "pullRequests.feedback.promoteScopeWorkspace")}
              </SelectItem>
              {hasTarget ? (
                <SelectItem value="target">
                  {t(locale, "pullRequests.feedback.promoteScopeTarget")}
                </SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        </div>
      </div>
      <label className="flex flex-col gap-1 text-xs text-(--text-muted)">
        <span>{t(locale, "pullRequests.feedback.promoteValue")}</span>
        {kind === "custom_rule" ? (
          <textarea
            rows={3}
            value={value}
            data-slot="finding-feedback-promote-value"
            onChange={(event) => setValue(event.target.value)}
            className="w-full rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
          />
        ) : (
          <Input
            value={value}
            data-slot="finding-feedback-promote-value"
            className="mobile:min-h-11"
            onChange={(event) => setValue(event.target.value)}
          />
        )}
      </label>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!canSubmit}
          status={submitting ? "loading" : undefined}
          onClick={() => void submit()}
        >
          {t(locale, "pullRequests.feedback.promoteSubmit")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={submitting}
          onClick={onClose}
        >
          {t(locale, "pullRequests.feedback.promoteCancel")}
        </Button>
      </div>
    </div>
  );
}

function FindingFeedbackControls({
  locale,
  reviewFindingId,
  filePath,
  feedback,
  busy,
  canManage,
  readScope,
  onToggle,
  onPromote,
}: {
  locale: SpaBoot["locale"];
  reviewFindingId: string;
  filePath: string;
  feedback?: FindingFeedback;
  busy: boolean;
  canManage: boolean;
  readScope?: ReadScope;
  onToggle?: FeedbackToggleHandler;
  onPromote?: FeedbackPromoteHandler;
}) {
  const [panelOpen, setPanelOpen] = useState(false);
  const activeSignal = feedback?.signal;
  const negativeActive =
    activeSignal === "false_positive" ||
    activeSignal === "intentional" ||
    activeSignal === "noisy_style";
  return (
    <div data-slot="finding-feedback" className="flex w-full flex-col gap-2 pt-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {FEEDBACK_SIGNAL_OPTIONS.map((option) => {
          const active = activeSignal === option.signal;
          return (
            <Button
              key={option.signal}
              type="button"
              variant={active ? "outline" : "ghost"}
              size="xs"
              className="mobile:min-h-11 mobile:min-w-11"
              data-slot="finding-feedback-signal"
              data-signal={option.signal}
              aria-pressed={active}
              disabled={busy || !canManage}
              onClick={() => onToggle?.(reviewFindingId, option.signal)}
            >
              {t(locale, option.labelKey)}
            </Button>
          );
        })}
        {canManage === false ? (
          <span data-slot="finding-feedback-readonly" className="ml-1 inline-flex">
            <StatusBadge tone="neutral" strength="quiet">
              {t(locale, "pullRequests.feedback.readonly")}
            </StatusBadge>
          </span>
        ) : null}
        {canManage && negativeActive ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="ml-1 mobile:min-h-11 mobile:min-w-11"
            data-slot="finding-feedback-promote"
            aria-expanded={panelOpen}
            onClick={() => setPanelOpen((open) => !open)}
          >
            {t(locale, "pullRequests.feedback.promote")}
          </Button>
        ) : null}
        {feedback?.promotedAt != null ? (
          <span data-slot="finding-feedback-promoted" className="ml-1 inline-flex">
            <StatusBadge tone="accent" strength="quiet">
              {t(locale, "pullRequests.feedback.promoted")}
            </StatusBadge>
          </span>
        ) : null}
      </div>
      {panelOpen && feedback !== undefined ? (
        <FindingFeedbackPromotePanel
          locale={locale}
          feedback={feedback}
          fallbackFilePath={filePath}
          readScope={readScope}
          onPromote={onPromote}
          onClose={() => setPanelOpen(false)}
        />
      ) : null}
    </div>
  );
}
/**
 * The in-place detail face. Its read state lives HERE rather than in the tab,
 * so unmounting discards it: the tab renders this node only while a pr is
 * open, which makes reopening a PR a remount with a clean read instead of a
 * repaint of the previous visit's error. An effect cannot do that job — it
 * runs after paint, and the retained frame IS the frame the operator sees.
 *
 * The tab also keys this node on the scope and the pr address, so switching
 * PRs or scopes is a remount rather than a stamp comparison and no retained
 * face — head or section page — survives a transition at all.
 */
export function PullRequestDetail({
  locale,
  scope,
  prKey,
  prRef,
  onBack,
  deploymentMode,
  planId,
  canManage,
  onOpenTopUp,
}: {
  locale: SpaBoot["locale"];
  scope: ReadScope;
  prKey: string;
  prRef: PullRequestRef;
  onBack: () => void;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  canManage?: boolean;
  onOpenTopUp?: (options?: { returnPath?: string }) => void;
}) {
  const { owner, repo, number } = prRef;
  const scopeKey = readScopeKey(scope);
  const [read, setRead] = useState<DetailRead | null>(() => {
    const snapshot = parsePullRequestDetail(
      cachedApiJson<unknown>(
        scopedPullRequestDetailUrl(apiBase(), scope, { owner, repo, number }),
      ).snapshot,
    );
    return snapshot === null ? null : { pr: prKey, kind: "ok", data: snapshot };
  });
  const [nonce, setNonce] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [rerunPrompt, setRerunPrompt] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("rerun") === "1",
  );
  const [rerunConfirmOpen, setRerunConfirmOpen] = useState(false);
  const [commentTrigger, setCommentTrigger] = useState<boolean>(() => {
    const login = readBoot().login;
    return login !== null && login.toLowerCase() === prRef.owner.toLowerCase();
  });
  const [rerunBusy, setRerunBusy] = useState(false);
  const [rerunNotice, setRerunNotice] = useState<{ kind: NoticeKind; message: string } | null>(null);
  const rerunInFlight = useRef(false);
  const [feedback, setFeedback] = useState<FindingFeedback[]>([]);
  const [feedbackBusy, setFeedbackBusy] = useState<Readonly<Record<string, boolean>>>({});
  const [feedbackNotice, setFeedbackNotice] = useState<{ kind: NoticeKind; message: string } | null>(null);
  const feedbackRef = useRef<FindingFeedback[]>(feedback);
  feedbackRef.current = feedback;
  const feedbackInFlight = useRef<Set<string>>(new Set());
  const promoteInFlight = useRef<Set<string>>(new Set());
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    // Bubble phase: popup handlers (Select/listbox/Sheet) get Esc first, and
    // an open popup keeps detail mounted even when it does not preventDefault.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [data-slot="sheet-content"], [role="listbox"], [data-slot="select-content"]',
        ) !== null
      ) {
        return;
      }
      event.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack]);
  const current = currentDetailRead(read, prKey);
  const [findings, loadFindings, ensureFindings] = useRecordSection("findings", (page) => {
    const url = scopedPullRequestRecordsUrl(apiBase(), scope, prRef, "findings", page);
    return `${url}&include_resolved=1`;
  });
  // The convergence matrix needs the whole PR family: every page, no severity
  // filter, resolved rows included. Kept apart from the paginated findings tab.
  const detailFindingsCount =
    current !== null && current.kind === "ok" ? current.data.counts.findings : null;
  const [convergence, setConvergence] = useState<ConvergenceFindingsState>({
    status: "loading",
    items: [],
  });
  const [convergenceRetry, setConvergenceRetry] = useState(0);
  const convergenceIdentityRef = useRef(`${scopeKey}\u0000${prKey}`);
  useEffect(() => {
    const identity = `${scopeKey}\u0000${prKey}`;
    const identityChanged = convergenceIdentityRef.current !== identity;
    convergenceIdentityRef.current = identity;
    if (identityChanged) setConvergence({ status: "loading", items: [] });
    if (!identityChanged && convergence.status !== "loading") return;
    const page = findings.page;
    const unfilteredFirst =
      findings.status === "ok" && page !== null && findings.severity === "" && findings.offset === 0
        ? page
        : null;
    if (unfilteredFirst !== null && unfilteredFirst.total <= unfilteredFirst.items.length) {
      setConvergence({ status: "ready", items: unfilteredFirst.items });
      return;
    }
    if (detailFindingsCount === null && unfilteredFirst === null) return;
    if (unfilteredFirst === null && (findings.status === "idle" || findings.status === "loading")) {
      if (findings.status === "idle" && findings.page === null) {
        ensureFindings({ offset: 0, severity: "" });
      }
      return;
    }
    let cancelled = false;
    const run = async (): Promise<void> => {
      const items: PullRequestFinding[] = [];
      let offset = 0;
      for (let pagesRead = 0; pagesRead < CONVERGENCE_MAX_PAGES; pagesRead += 1) {
        let pageResult: RecordPage<PullRequestFinding> | null;
        try {
          const url = scopedPullRequestRecordsUrl(apiBase(), scope, prRef, "findings", {
            offset,
            limit: CONVERGENCE_PAGE_SIZE,
          });
          pageResult = parseRecordPage("findings", await fetchJson(`${url}&include_resolved=1`));
        } catch {
          if (!cancelled) setConvergence({ status: "error", items: [] });
          return;
        }
        if (cancelled) return;
        if (pageResult === null) {
          setConvergence({ status: "error", items: [] });
          return;
        }
        items.push(...pageResult.items);
        offset += CONVERGENCE_PAGE_SIZE;
        if (offset >= pageResult.total) break;
      }
      if (!cancelled) setConvergence({ status: "ready", items });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [
    scopeKey,
    prKey,
    owner,
    repo,
    number,
    convergence.status,
    convergenceRetry,
    detailFindingsCount,
    findings.status,
    findings.page,
    findings.severity,
    findings.offset,
  ]);
  const retryConvergence = (): void => {
    setConvergence({ status: "loading", items: [] });
    setConvergenceRetry((value) => value + 1);
  };
  const [reviews, loadReviews, ensureReviews] = useRecordSection("reviews", (page) =>
    scopedPullRequestRecordsUrl(apiBase(), scope, prRef, "reviews", page),
  );
  const [failures, loadFailures, ensureFailures] = useRecordSection("failures", (page) => {
    const url = scopedPullRequestRecordsUrl(apiBase(), scope, prRef, "failures", page);
    return page.history === true ? `${url}&scope=all` : url;
  });
  const records: RecordSections = { findings, reviews, failures };
  // The head callback and the pagers read the CURRENT section state, never the
  // state of the render that created them: a speculative family that landed (or
  // is in flight) must not be requested a second time when the head picks it.
  const latestRecords = useRef<RecordSections>(records);
  latestRecords.current = records;
  const loadPage = (section: RecordSection, page: Partial<PageRequest>): void => {
    const state = latestRecords.current[section];
    if (section === "findings") {
      loadFindings({ offset: page.offset ?? state.offset, severity: page.severity ?? state.severity });
    } else if (section === "reviews") {
      loadReviews({ offset: page.offset ?? state.offset, severity: page.severity ?? state.severity });
    } else {
      loadFailures({
        offset: page.offset ?? state.offset,
        severity: page.severity ?? state.severity,
        history: page.history ?? (state.history === true),
      });
    }
  };
  const ensureSection = (section: RecordSection): void => {
    const state = latestRecords.current[section];
    if (state.page !== null || state.status === "loading") return;
    if (section === "findings") {
      ensureFindings({ offset: state.offset, severity: state.severity });
    } else if (section === "reviews") {
      ensureReviews({ offset: state.offset, severity: state.severity });
    } else {
      ensureFailures({
        offset: state.offset,
        severity: state.severity,
        history: state.history === true,
      });
    }
  };
  useEffect(() => {
    let cancelled = false;
    // The reviews and failures families answer without the head read's counts,
    // so they start alongside it; only the default family waits for the counts.
    ensureSection("reviews");
    ensureSection("failures");
    const cached = cachedApiJson<unknown>(
      scopedPullRequestDetailUrl(apiBase(), scope, { owner, repo, number }),
    );
    const snapshot = cached.snapshot === null ? null : parsePullRequestDetail(cached.snapshot);
    const warm = snapshot !== null || currentDetailRead(read, prKey)?.kind === "ok";
    if (snapshot === null) setRead({ pr: prKey, kind: "loading" });
    else {
      setRead({ pr: prKey, kind: "ok", data: snapshot });
      ensureSection(defaultFamily(snapshot.counts));
    }
    cached.promise
      .then((raw) => {
        if (cancelled) return;
        const parsed = parsePullRequestDetail(raw);
        if (parsed === null) {
          if (warm) setNotice(t(locale, "common.loadFailed"));
          else setRead({ pr: prKey, kind: "error" });
          return;
        }
        setRead({ pr: prKey, kind: "ok", data: parsed });
        setNotice(null);
        const hint = commentTriggerHint(raw);
        if (hint !== null) setCommentTrigger(hint);
        ensureSection(defaultFamily(parsed.counts));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 403) {
          const hint = commentTriggerHint(error.body);
          if (hint !== null) setCommentTrigger(hint);
        }
        if (warm) setNotice(t(locale, "common.loadFailed"));
        else setRead({ pr: prKey, kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, prKey, owner, repo, number, nonce, locale]);
  useEffect(() => {
    let cancelled = false;
    setFeedback([]);
    fetchJson(scopedPullRequestFeedbackUrl(apiBase(), scope, { owner, repo, number }))
      .then((raw) => {
        if (cancelled) return;
        const items = parseFindingFeedbackList(raw);
        if (items !== null) setFeedback(items);
      })
      .catch(() => {
        // Feedback is additive; a failed read never blocks the PR detail page.
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, prKey, owner, repo, number]);
  const toggleFeedback = async (reviewFindingId: string, signal: FindingFeedbackSignal): Promise<void> => {
    if (feedbackInFlight.current.has(reviewFindingId)) return;
    const active = feedbackRef.current.some(
      (item) => item.reviewFindingId === reviewFindingId && item.signal === signal,
    );
    feedbackInFlight.current.add(reviewFindingId);
    setFeedbackBusy((previous) => ({ ...previous, [reviewFindingId]: true }));
    setFeedbackNotice(null);
    const url = scopedFindingFeedbackUrl(apiBase(), reviewFindingId);
    try {
      if (active) {
        const { status } = await deleteJson(url);
        if (status < 200 || status >= 300) throw new Error(`feedback delete failed: ${status}`);
        if (aliveRef.current) {
          setFeedback((previous) => previous.filter((item) => item.reviewFindingId !== reviewFindingId));
        }
      } else {
        const { status, body } = await postJson(url, { signal });
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
        const row =
          status >= 200 && status < 300 && typeof parsed === "object" && parsed !== null
            ? parseFindingFeedback((parsed as Record<string, unknown>).feedback)
            : null;
        if (row === null) throw new Error(`feedback post failed: ${status}`);
        if (aliveRef.current) {
          setFeedback((previous) => [
            ...previous.filter((item) => item.reviewFindingId !== row.reviewFindingId),
            row,
          ]);
        }
      }
    } catch {
      if (aliveRef.current) {
        setFeedbackNotice({ kind: "error", message: t(locale, "pullRequests.feedback.recordFailed") });
      }
    } finally {
      feedbackInFlight.current.delete(reviewFindingId);
      if (aliveRef.current) {
        setFeedbackBusy((previous) => {
          const next = { ...previous };
          delete next[reviewFindingId];
          return next;
        });
      }
    }
  };
  const promoteFeedback = async (
    row: FindingFeedback,
    input: FeedbackPromoteInput,
  ): Promise<boolean> => {
    if (promoteInFlight.current.has(row.id)) return false;
    promoteInFlight.current.add(row.id);
    try {
      const { status, body } = await postJson(scopedFeedbackPromoteUrl(apiBase()), {
        scope: input.scope,
        ...(input.scope === "target" && input.targetId !== undefined ? { target_id: input.targetId } : {}),
        kind: input.kind,
        value: input.value,
        feedback_ids: [row.id],
      });
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      const result =
        status >= 200 && status < 300 ? parsePromoteFeedbackResult(parsed) : null;
      if (result === null) throw new Error(`feedback promote failed: ${status}`);
      if (aliveRef.current) {
        const now = new Date().toISOString();
        setFeedback((previous) =>
          previous.map((item) =>
            item.id === row.id
              ? {
                  ...item,
                  promotedAt: now,
                  promotedKind: input.kind,
                  promotedValue: result.value,
                  promotedScope: input.scope,
                  updatedAt: now,
                }
              : item,
          ),
        );
        setFeedbackNotice({ kind: "success", message: t(locale, "pullRequests.feedback.promoteSuccess") });
      }
      return true;
    } catch {
      if (aliveRef.current) {
        setFeedbackNotice({ kind: "error", message: t(locale, "pullRequests.feedback.promoteFailed") });
      }
      return false;
    } finally {
      promoteInFlight.current.delete(row.id);
    }
  };
  const retry = (): void => {
    setRead({ pr: prKey, kind: "loading" });
    setNonce((value) => value + 1);
  };
  const rerunDetailUrl = scopedPullRequestDetailUrl(apiBase(), scope, { owner, repo, number });
  const runRerun = async (): Promise<void> => {
    if (rerunInFlight.current) return;
    rerunInFlight.current = true;
    setRerunBusy(true);
    setRerunNotice(null);
    try {
      const { status, body } = await postJson(`${rerunDetailUrl}/rerun`, {});
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      const record =
        typeof parsed === "object" && parsed !== null
          ? (parsed as Record<string, unknown>)
          : null;
      if (!aliveRef.current) return;
      if (status === 202 && record?.status === "starting") {
        if (typeof window !== "undefined") {
          const params = new URLSearchParams(window.location.search);
          params.delete("rerun");
          const query = params.toString();
          window.history.replaceState(
            window.history.state,
            "",
            `${window.location.pathname}${query === "" ? "" : `?${query}`}${window.location.hash}`,
          );
        }
        setRerunPrompt(false);
        setRerunConfirmOpen(false);
        invalidateApiPrefix(rerunDetailUrl);
        setNonce((value) => value + 1);
        setRerunNotice({ kind: "success", message: t(locale, "pullRequests.rerunStarting") });
      } else if (status === 409 && record?.status === "already_running") {
        setRerunNotice({ kind: "warn", message: t(locale, "pullRequests.rerunAlreadyRunning") });
      } else if (status === 403) {
        const serverHint = record?.can_use_comment_trigger;
        const canComment = typeof serverHint === "boolean" ? serverHint : commentTrigger;
        if (typeof serverHint === "boolean") setCommentTrigger(serverHint);
        setRerunNotice({
          kind: "error",
          message: t(locale, canComment ? "pullRequests.rerunRefusedComment" : "pullRequests.rerunRefused"),
        });
      } else {
        setRerunNotice({ kind: "error", message: t(locale, "pullRequests.rerunFailed") });
      }
    } catch {
      if (aliveRef.current) {
        setRerunNotice({ kind: "error", message: t(locale, "pullRequests.rerunFailed") });
      }
    } finally {
      rerunInFlight.current = false;
      if (aliveRef.current) setRerunBusy(false);
    }
  };
  const headSha = current !== null && current.kind === "ok" ? current.data.pull_request.head_sha : "";
  const rerunNoticeNode =
    rerunNotice === null ? null : <PageNotice kind={rerunNotice.kind} message={rerunNotice.message} />;
  // Normal mode keeps a single compact Rerun button in the header; the billing
  // disclosure moves into the confirmation prompt after clicking Rerun.
  const rerunPanel = rerunPrompt ? (
    <section
      data-slot="pr-rerun-panel"
      className="flex flex-col gap-3 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4"
    >
      {canManage === false ? (
        <div data-slot="rerun-refusal-banner" className="flex flex-col gap-2">
          {headSha === "" ? null : (
            <p className="text-xs text-(--text-muted)">
              {t(locale, "pullRequests.headSha")}{" "}
              <code className="font-mono text-(--text-primary)" data-slot="rerun-head-sha">
                {headSha}
              </code>
            </p>
          )}
          <PageNotice
            kind="warn"
            message={t(locale, commentTrigger ? "pullRequests.rerunRefusedComment" : "pullRequests.rerunRefused")}
          />
        </div>
      ) : (
        <div data-slot="rerun-confirmation-banner" className="flex flex-col gap-3">
          <h3 className="text-sm font-medium text-(--text-primary)">
            {t(locale, "pullRequests.rerunBannerTitle")}
          </h3>
          {headSha === "" ? null : (
            <p className="text-xs text-(--text-muted)">
              {t(locale, "pullRequests.headSha")}{" "}
              <code className="font-mono text-(--text-primary)" data-slot="rerun-head-sha">
                {headSha}
              </code>
            </p>
          )}
          <p className="m-0 text-xs leading-relaxed text-(--text-muted)">
            {t(locale, "pullRequests.rerunBillingDisclosure")}
          </p>
          <div>
            <Button
              type="button"
              size="sm"
              onClick={() => void runRerun()}
              disabled={rerunBusy}
              status={rerunBusy ? "loading" : undefined}
            >
              {t(locale, "pullRequests.rerunConfirmButton")}
            </Button>
          </div>
        </div>
      )}
      {rerunNoticeNode}
    </section>
  ) : (
    <div data-slot="pr-rerun-panel" className="flex min-w-0 items-center">
      <div data-slot="pr-rerun-action" className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={rerunConfirmOpen}
          onClick={() => setRerunConfirmOpen((open) => !open)}
          disabled={rerunBusy}
        >
          <RotateCcw aria-hidden="true" />
          {rerunBusy ? t(locale, "pullRequests.rerunStarting") : t(locale, "pullRequests.rerunAction")}
        </Button>
      </div>
    </div>
  );
  const normalRerunBanners = rerunPrompt ? undefined : (
    <div className="mt-3 flex flex-col gap-2.5">
      {rerunConfirmOpen ? (
        <section
          data-slot="rerun-confirm-inline"
          className="flex flex-col gap-3 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-3.5"
        >
          <p className="m-0 text-xs leading-relaxed text-(--text-muted)">
            {t(locale, "pullRequests.rerunBillingDisclosure")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => void runRerun()}
              disabled={rerunBusy}
              status={rerunBusy ? "loading" : undefined}
            >
              {t(locale, "pullRequests.rerunConfirmButton")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={rerunBusy}
              onClick={() => setRerunConfirmOpen(false)}
            >
              {t(locale, "common.cancel")}
            </Button>
          </div>
        </section>
      ) : null}
      {rerunNoticeNode}
    </div>
  );
  return (
    <div className="flex flex-col gap-4">
      {notice === null ? null : <PageNotice kind="error" message={notice} />}
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1.5 self-start text-xs text-(--text-muted) hover:text-(--text-primary) mobile:min-h-11"
      >
        <ArrowLeft aria-hidden="true" className="size-3.5" />
        {t(locale, "pullRequests.backToList")}
      </button>
      {current !== null && current.kind === "ok" ? null : rerunPrompt ? rerunPanel : null}
      <div aria-busy={current === null || current.kind === "loading"}>
        {current !== null && current.kind === "ok" ? (
          <PullRequestDetailView
            locale={locale}
            detail={current.data}
            scope={scope}
            records={records}
            convergenceFindings={convergence}
            onRetryConvergence={retryConvergence}
            onEnsureSection={ensureSection}
            onLoadPage={loadPage}
            deploymentMode={deploymentMode}
            planId={planId}
            canManage={canManage}
            onOpenTopUp={onOpenTopUp}
            feedback={feedback}
            feedbackBusy={feedbackBusy}
            onToggleFeedback={(reviewFindingId, signal) => void toggleFeedback(reviewFindingId, signal)}
            onPromoteFeedback={promoteFeedback}
            feedbackNotice={feedbackNotice}
            actionSlot={rerunPrompt ? undefined : rerunPanel}
            bannerSlot={rerunPrompt ? rerunPanel : normalRerunBanners}
          />
        ) : current !== null && current.kind === "error" ? (
          <ErrorState locale={locale} onRetry={retry} />
        ) : (
          <div data-slot="pr-detail-skeleton" role="status" className="flex flex-col gap-3">
            <span className="sr-only">{t(locale, "common.loading")}</span>
            <div aria-hidden="true" className="flex flex-col gap-3">
              <Skeleton className="h-7 w-2/3" />
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-24 w-full rounded-md" />
              <Skeleton className="h-40 w-full rounded-md" />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const SEVERITY_PILL: Record<SeverityTone, string> = {
  danger:
    "inline-flex shrink-0 items-center rounded-full border border-(--tone-danger-border) bg-(--tone-danger-bg) px-2 py-0.5 text-xs font-medium text-(--tone-danger-fg)",
  warn:
    "inline-flex shrink-0 items-center rounded-full border border-(--tone-warn-border) bg-(--tone-warn-bg) px-2 py-0.5 text-xs font-medium text-(--tone-warn-fg)",
  accent:
    "inline-flex shrink-0 items-center rounded-full border border-(--tone-accent-border) bg-(--tone-accent-bg) px-2 py-0.5 text-xs font-medium text-(--tone-accent-fg)",
  neutral:
    "inline-flex shrink-0 items-center rounded-full border border-(--border-default) bg-(--surface-inset) px-2 py-0.5 text-xs font-medium text-(--text-secondary)",
};
const RESOLVED_PILL =
  "inline-flex shrink-0 items-center rounded-full border border-(--tone-success-border) bg-(--tone-success-bg) px-2 py-0.5 text-xs font-medium text-(--tone-success-fg)";
const ROUND_CHIP =
  "font-mono text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)";

function FindingRichText({ text }: { text: string }) {
  const blocks = useMemo(() => parseFindingBlocks(text), [text]);
  return (
    <div className="flex flex-col gap-2">
      {blocks.map((block, index) =>
        block.kind === "code" ? (
          <pre
            key={index}
            data-slot="finding-code"
            className="m-0 overflow-x-auto rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-page) p-2.5 font-mono text-xs leading-relaxed text-(--text-secondary)"
          >
            <code>{block.code}</code>
          </pre>
        ) : (
          <p
            key={index}
            className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-(--text-secondary)"
          >
            {block.segments.map((segment, segIndex) =>
              segment.kind === "code" ? (
                <code
                  key={segIndex}
                  className="rounded border border-(--border-subtle) bg-(--surface-inset) px-1 py-0.5 font-mono text-xs text-(--text-primary)"
                >
                  {segment.value}
                </code>
              ) : (
                <Fragment key={segIndex}>{segment.value}</Fragment>
              ),
            )}
          </p>
        ),
      )}
    </div>
  );
}
/**
 * The detail face — pure `t()` + data rendering, no window/router access.
 *
 * One bounded first screen instead of one expanding column: the PR's address
 * and aggregates on top, one record family at a time behind the underline
 * line tabs, long text folded, and the PR's own facts and activity in the
 * aside. Everything shown is a payload field; `severity` is grouped as the free
 * string it is. Review summaries, finding bodies and failure output are
 * model/runtime text and render as TEXT, never as HTML.
 */
export function PullRequestDetailView({
  locale,
  detail,
  scope,
  records,
  convergenceFindings,
  onRetryConvergence,
  onEnsureSection,
  onLoadPage,
  deploymentMode,
  planId,
  canManage,
  onOpenTopUp,
  feedback,
  feedbackBusy,
  onToggleFeedback,
  onPromoteFeedback,
  feedbackNotice,
  actionSlot,
  bannerSlot,
}: {
  locale: SpaBoot["locale"];
  detail: PullRequestDetail;
  scope?: ReadScope;
  records: RecordSections;
  convergenceFindings?: ConvergenceFindingsState;
  onRetryConvergence?: () => void;
  onEnsureSection: (section: RecordSection) => void;
  onLoadPage: (section: RecordSection, page: Partial<PageRequest>) => void;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  canManage?: boolean;
  onOpenTopUp?: (options?: { returnPath?: string }) => void;
  feedback?: FindingFeedback[];
  feedbackBusy?: Readonly<Record<string, boolean>>;
  onToggleFeedback?: FeedbackToggleHandler;
  onPromoteFeedback?: FeedbackPromoteHandler;
  feedbackNotice?: { kind: NoticeKind; message: string } | null;
  actionSlot?: ReactNode;
  bannerSlot?: ReactNode;
}) {
  const billingContext = useOptionalWorkspaceBilling();
  const rescueDeploymentMode = deploymentMode ?? billingContext?.deploymentMode;
  const rescuePlanId = planId !== undefined ? planId : (billingContext?.billing?.plan.id ?? null);
  const rescueCanManage = canManage ?? billingContext?.canManage ?? false;
  const openTopUpModal = onOpenTopUp ?? billingContext?.openModal;
  const pr = detail.pull_request;
  const counts = detail.counts;
  const pill = pullRequestStatePill(locale, pr.state);
  const [family, setFamily] = useState<RecordFamily>(() => defaultFamily(counts));
  const [openFindings, setOpenFindings] = useState<Readonly<Record<string, boolean>>>({});
  const [selectionOverrides, setSelectionOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const [fixDrawerAutoSelect, setFixDrawerAutoSelect] = useState(false);
  const baseId = useId();
  const findingsPage = records.findings.page;
  const findingsItems = findingsPage?.items;
  // Open findings start unchecked: selected = overrides[key] === true, kept by
  // stable key so selections survive pagination and severity filters.
  const seenFindingsRef = useRef(new Map<string, PullRequestFinding>());
  useMemo(() => {
    (findingsItems ?? []).forEach((finding) => {
      if (!isFindingOpen(finding)) return;
      seenFindingsRef.current.set(findingSelectKey(finding), finding);
    });
  }, [findingsItems]);
  const selectedFindings = useMemo(
    () =>
      [...seenFindingsRef.current].flatMap(([key, finding]) =>
        selectionOverrides[key] === true && isFindingOpen(finding) ? [finding] : [],
      ),
    [selectionOverrides, findingsItems],
  );
  const reviewsPage = records.reviews.page;
  const failuresPage = records.failures.page;
  const pendingSettlements = records.failures.pending ?? [];
  const activeSeverity = records.findings.severity;
  const severityOption = SEVERITY_FILTER_OPTIONS.find((option) => option.key === activeSeverity);
  const emptyFindingsCopy =
    activeSeverity === ""
      ? t(locale, "pullRequests.noFindings")
      : t(locale, "pullRequests.noFindingsForSeverity", {
          severity: severityOption === undefined ? activeSeverity : t(locale, severityOption.labelKey),
        });
  const latestReview = detail.latest_review;
  const latestRound =
    typeof latestReview?.round === "number" && latestReview.round > 0 ? latestReview.round : null;
  const [copyOutcome, setCopyOutcome] = useState<Readonly<Record<string, "copied" | "failed">>>({});
  const copyTimers = useRef<Record<string, ReturnType<typeof setTimeout> | undefined>>({});
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const timer of Object.values(copyTimers.current)) clearTimeout(timer);
    };
  }, []);
  const announceCopy = (key: string, outcome: "copied" | "failed"): void => {
    if (!mounted.current) return;
    setCopyOutcome((previous) => ({ ...previous, [key]: outcome }));
    clearTimeout(copyTimers.current[key]);
    copyTimers.current[key] = setTimeout(() => {
      delete copyTimers.current[key];
      setCopyOutcome((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }, COPY_OUTCOME_MS);
  };
  const [fixDrawerOpen, setFixDrawerOpen] = useState(false);
  const selectFamily = (next: string): void => {
    if (next !== "findings" && next !== "reviews" && next !== "failures") return;
    setFamily(next);
    onEnsureSection(next);
  };
  const authorLogin =
    typeof pr.author_login === "string" && pr.author_login.trim() !== "" ? pr.author_login.trim() : null;
  const allPageFindings = findingsPage?.items ?? [];
  const openPageFindings = allPageFindings.filter(isFindingOpen);
  const resolvedPageFindings = allPageFindings.filter((finding) => !isFindingOpen(finding));
  const fixablePageCount = openPageFindings.filter(
    (finding) => finding.severity === MUST_FIX_SEVERITY || finding.severity === "should-fix",
  ).length;
  const groups = severityGroups(locale, openPageFindings);
  const applyPageSelection = (nextSelected: boolean): void => {
    setSelectionOverrides((previous) => {
      const next = { ...previous };
      for (const item of openPageFindings) {
        next[findingSelectKey(item)] = nextSelected;
      }
      return next;
    });
  };
  const openFixPrompt = (): void => {
    const selectedCount = selectedFindings.length;
    if (selectedCount === 0) {
      // Handoff with nothing checked: auto-select every visited open finding,
      // and let the drawer gather all open findings across every page.
      const next: Record<string, boolean> = {};
      for (const [key, finding] of seenFindingsRef.current) {
        if (isFindingOpen(finding)) next[key] = true;
      }
      setSelectionOverrides((previous) => ({ ...previous, ...next }));
    }
    setFixDrawerAutoSelect(selectedCount === 0);
    setFixDrawerOpen(true);
  };
  const renderFindingRow = (
    finding: PullRequestFinding,
    findingKey: string,
    position: number,
    resolved: boolean,
    group: { tone: SeverityTone; label: string } | null,
  ) => {
    const selectKey = findingSelectKey(finding);
    const selected = !resolved && selectionOverrides[selectKey] === true;
    const open =
      openFindings[findingKey] ?? (!resolved && finding.severity === MUST_FIX_SEVERITY);
    const location =
      finding.file_path === ""
        ? ""
        : `${finding.file_path}${finding.line === null ? "" : `:${finding.line}`}`;
    const id = recordId(baseId, findingKey);
    const rowFeedback =
      finding.review_finding_id !== undefined && finding.review_finding_id !== ""
        ? feedback?.find((item) => item.reviewFindingId === finding.review_finding_id)
        : undefined;
    const ratedLabel =
      rowFeedback?.signal === undefined
        ? rowFeedback?.promotedAt != null
          ? t(locale, "pullRequests.feedback.promoted")
          : null
        : (() => {
            const option = FEEDBACK_SIGNAL_OPTIONS.find(
              (item) => item.signal === rowFeedback.signal,
            );
            return option === undefined ? null : t(locale, option.labelKey);
          })();
    const resolvedLabel = (() => {
      const resolvedRound = finding.last_seen_round ?? finding.review_round;
      return resolvedRound === null
        ? t(locale, "pullRequests.resolvedNoRound")
        : t(locale, "pullRequests.resolvedInRound", { round: resolvedRound });
    })();
    return (
      <li
        key={findingKey}
        data-slot="finding"
        data-severity={finding.severity}
        data-resolved={resolved ? "true" : undefined}
        className={cn(
          "overflow-hidden rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card)",
          selected && "border-(--tone-accent-border)",
        )}
      >
        <div data-slot="finding-header" className="flex items-start gap-2.5 px-3.5 py-3">
          {resolved ? null : (
            <label className="mt-0.5 inline-flex shrink-0 items-center justify-center mobile:min-h-11 mobile:min-w-11">
              <input
                type="checkbox"
                data-slot="finding-select"
                checked={selected}
                aria-label={t(locale, "pullRequests.fixPrompt.selectFinding", { title: finding.title })}
                className="size-3.5 shrink-0 accent-(--tone-accent-fg)"
                onChange={() =>
                  setSelectionOverrides((previous) => ({
                    ...previous,
                    [selectKey]: !(previous[selectKey] === true),
                  }))
                }
              />
            </label>
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span
              data-slot="finding-title"
              className="break-words text-sm font-medium text-(--text-primary)"
            >
              {finding.title}
            </span>
            <div data-slot="finding-meta" className="flex flex-wrap items-center gap-1.5">
              <span
                data-slot="finding-severity"
                className={
                  resolved
                    ? RESOLVED_PILL
                    : SEVERITY_PILL[(group?.tone ?? "neutral") as SeverityTone]
                }
              >
                {resolved ? resolvedLabel : (group?.label ?? finding.severity)}
              </span>
              {location === "" ? null : (
                <span
                  data-slot="finding-location"
                  className="max-w-full rounded border border-(--border-subtle) bg-(--surface-recessed) px-1.5 py-0.5 font-mono text-xs whitespace-normal break-all text-(--text-secondary)"
                  title={location}
                >
                  {location}
                </span>
              )}
              {!open && ratedLabel !== null ? (
                <span data-slot="finding-rated-badge">
                  <StatusBadge tone="accent" strength="quiet">
                    {ratedLabel}
                  </StatusBadge>
                </span>
              ) : null}
            </div>
            <div data-slot="finding-actions" className="mt-0.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="self-start text-xs font-medium text-(--tone-accent-fg) hover:underline mobile:inline-flex mobile:min-h-11 mobile:min-w-11 mobile:items-center"
                aria-expanded={open}
                aria-controls={id}
                aria-label={`${t(locale, open ? "pullRequests.hideDetails" : "pullRequests.showWhyFix")} — ${finding.title === "" ? `#${position + 1}` : `${finding.title} · #${position + 1}`}`}
                onClick={() => setOpenFindings((previous) => ({ ...previous, [findingKey]: !open }))}
              >
                {t(locale, open ? "pullRequests.hideDetails" : "pullRequests.showWhyFix")}
              </button>
              {finding.review_round === null ? null : (
                <span data-slot="finding-round" className={cn(ROUND_CHIP, "ml-auto")}>
                  {t(locale, "pullRequests.reviewRound", { round: finding.review_round })}
                </span>
              )}
            </div>
          </div>
        </div>
        <div
          id={id}
          data-slot="finding-detail"
          hidden={!open}
          className={cn(
            "flex-col gap-3 border-t border-(--border-subtle) bg-(--surface-recessed) px-3.5 pt-3 pb-3.5 sm:pl-10",
            open ? "flex" : "hidden",
          )}
        >
          {resolved &&
          finding.resolution_summary != null &&
          finding.resolution_summary !== "" ? (
            <div data-slot="finding-resolution" className="text-xs text-(--text-secondary)">
              <FindingRichText text={finding.resolution_summary} />
            </div>
          ) : null}
          {finding.body === "" ? null : (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold tracking-wide text-(--text-faint) uppercase">
                {t(locale, "pullRequests.whyLabel")}
              </span>
              <FindingRichText text={finding.body} />
            </div>
          )}
          {finding.fix === undefined || finding.fix === "" ? null : (
            <div data-slot="finding-fix" className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold tracking-wide text-(--text-faint) uppercase">
                {t(locale, "pullRequests.fixLabel")}
              </span>
              <FindingRichText text={finding.fix} />
            </div>
          )}
          {finding.review_finding_id === undefined || finding.review_finding_id === "" ? null : (
            <FindingFeedbackControls
              locale={locale}
              reviewFindingId={finding.review_finding_id}
              filePath={finding.file_path}
              feedback={rowFeedback}
              busy={feedbackBusy?.[finding.review_finding_id] === true}
              canManage={rescueCanManage}
              readScope={scope}
              onToggle={onToggleFeedback}
              onPromote={onPromoteFeedback}
            />
          )}
        </div>
      </li>
    );
  };
  return (
    <div className="flex flex-col">
      {feedbackNotice == null ? null : <PageNotice kind={feedbackNotice.kind} message={feedbackNotice.message} />}
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-xl font-semibold tracking-tight text-(--text-primary)">
            <span className="mr-2 font-mono text-sm font-normal text-(--text-faint)">#{pr.number}</span>{" "}
            {pr.title}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-(--text-muted)">
            <a
              href={githubPullRequestUrl(pr.owner, pr.repo, pr.number)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t(locale, "pullRequests.openOnGithub", {
                owner: pr.owner,
                repo: pr.repo,
                number: pr.number,
              })}
              className="inline-flex items-center gap-1 font-mono text-xs text-(--text-secondary) tabular-nums underline-offset-2 hover:underline mobile:min-h-11"
            >
              {pr.owner}/{pr.repo}
              <ExternalLink aria-hidden="true" className="size-3" />
            </a>
            {pr.head_sha === "" ? null : (
              <>
                <span aria-hidden="true" className="text-(--text-faint)">·</span>
                <code
                  data-slot="head-sha"
                  className="font-mono text-xs text-(--text-muted)"
                  title={t(locale, "pullRequests.headSha")}
                >
                  {pr.head_sha.slice(0, 7)}
                </code>
              </>
            )}
            {authorLogin === null ? null : (
              <>
                <span aria-hidden="true" className="text-(--text-faint)">·</span>
                <span data-slot="pr-author" className="text-(--text-muted)">@{authorLogin}</span>
              </>
            )}
            <span aria-hidden="true" className="text-(--text-faint)">·</span>
            <span data-slot="pr-updated" className="text-(--text-muted)" title={pr.last_seen_at}>
              {formatRelativeTime(pr.last_seen_at, locale)}
            </span>
            {latestRound === null ? null : (
              <>
                <span aria-hidden="true" className="text-(--text-faint)">·</span>
                <span
                  data-slot="pr-round"
                  className="font-mono text-xs tabular-nums text-(--text-muted)"
                >
                  R{latestRound}
                </span>
              </>
            )}
            <StatusBadge tone={pill.tone} strength="soft">{pill.label}</StatusBadge>
            <ReviewingBadge locale={locale} reviewing={pr.reviewing} />
          </div>
        </div>
      </header>
      {bannerSlot === undefined ? null : (
        <div data-slot="pr-rerun-banner-slot">{bannerSlot}</div>
      )}
      <div data-slot="detail-brief-stack" className="mt-4 mb-4 flex flex-col gap-3">
        <DecisionBrief
          locale={locale}
          review={latestReview}
          counts={counts}
          gateMinScore={pr.check_min_score ?? undefined}
          actionSlot={actionSlot}
          onCopyFixPrompt={openFixPrompt}
        />
        {convergenceFindings === undefined ? (
          <RoundConvergenceMatrix
            locale={locale}
            reviews={reviewsPage?.items ?? []}
            findings={findingsItems ?? []}
            latestRound={latestReview?.round}
          />
        ) : convergenceFindings.status === "ready" ? (
          <RoundConvergenceMatrix
            locale={locale}
            reviews={reviewsPage?.items ?? []}
            findings={convergenceFindings.items}
            latestRound={latestReview?.round}
          />
        ) : convergenceFindings.status === "error" ? (
          <section
            data-slot="convergence-unavailable"
            className="flex flex-wrap items-center justify-between gap-2 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-3.5 py-2.5 text-xs text-(--text-muted)"
          >
            <span>
              {t(locale, "pullRequests.convergenceTitle")}: {t(locale, "common.loadFailed")}
            </span>
            {onRetryConvergence === undefined ? null : (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-slot="convergence-retry"
                onClick={onRetryConvergence}
              >
                {t(locale, "common.retry")}
              </Button>
            )}
          </section>
        ) : (
          <div data-slot="convergence-loading" role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t(locale, "common.loading")}</span>
            <div aria-hidden="true" className="flex flex-col gap-2">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-16 w-full rounded-md" />
            </div>
          </div>
        )}
        <ScoreEvidenceStrip
          locale={locale}
          review={latestReview}
          gateMinScore={pr.check_min_score ?? undefined}
        />
      </div>
      <Tabs value={family} onValueChange={selectFamily} className="gap-0">
        <div data-slot="record-layout" className="flex flex-col">
        <div data-slot="record-main" className="flex min-w-0 flex-1 flex-col gap-4">
        <div
          data-slot="record-toolbar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-subtle)"
        >
          <TabsList variant="line" aria-label={t(locale, "pullRequests.recordsLabel")} className="min-w-0 max-w-full overflow-x-auto border-b-0">
          <TabsTrigger
            value="findings"
            aria-label={t(locale, "pullRequests.familyTabName", {
              label: t(locale, "pullRequests.findings"),
              count: counts.findings,
            })}
          >
            {t(locale, "pullRequests.findings")}
            <span className="text-xs tabular-nums text-(--text-faint)">{counts.findings}</span>
            {counts.must_fix > 0 ? (
              <span
                data-slot="family-dot"
                data-tone="danger"
                aria-hidden="true"
                className="size-1.5 rounded-full bg-(--tone-danger-fg)"
              />
            ) : null}
          </TabsTrigger>
          <TabsTrigger
            value="reviews"
            aria-label={t(locale, "pullRequests.familyTabName", {
              label: t(locale, "pullRequests.reviews"),
              count: counts.reviews,
            })}
          >
            {t(locale, "pullRequests.reviews")}
            <span className="text-xs tabular-nums text-(--text-faint)">{counts.reviews}</span>
          </TabsTrigger>
          <TabsTrigger
            value="failures"
            aria-label={t(locale, "pullRequests.familyTabName", {
              label: t(locale, "pullRequests.failures"),
              count: counts.failures,
            })}
          >
            {t(locale, "pullRequests.failures")}
            <span className="text-xs tabular-nums text-(--text-faint)">{counts.failures}</span>
            {counts.failures > 0 ? (
              <span
                data-slot="family-dot"
                data-tone="danger"
                aria-hidden="true"
                className="size-1.5 rounded-full bg-(--tone-danger-fg)"
              />
            ) : null}
          </TabsTrigger>
        </TabsList>
          <div className="flex flex-wrap items-center gap-3 pb-1.5">
          {family === "findings" && allPageFindings.length > 0 ? (
            <div data-slot="findings-selection-bar" className="flex flex-wrap items-center gap-2 text-xs">
              <span data-slot="findings-legend" className="tabular-nums text-(--text-muted)">
                {t(locale, "pullRequests.findingsLegend", {
                  unresolved: openPageFindings.length,
                  selectable: fixablePageCount,
                  resolved: resolvedPageFindings.length,
                })}
              </span>
              {openPageFindings.length > 0 ? (
                <>
                  <button
                    type="button"
                    data-slot="findings-select-all"
                    onClick={() => applyPageSelection(true)}
                    className="font-medium text-(--tone-accent-fg) hover:underline mobile:inline-flex mobile:min-h-11 mobile:min-w-11 mobile:items-center"
                  >
                    {t(locale, "pullRequests.selectionSelectAll")}
                  </button>
                  <button
                    type="button"
                    data-slot="findings-clear"
                    onClick={() => applyPageSelection(false)}
                    className="text-(--text-muted) hover:text-(--text-primary) mobile:inline-flex mobile:min-h-11 mobile:min-w-11 mobile:items-center"
                  >
                    {t(locale, "pullRequests.selectionClear")}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {family === "findings" && counts.findings > 0 ? (
            <div data-slot="severity-filter" className="flex items-center gap-2">
              <Select
                value={records.findings.severity === "" ? SEVERITY_ALL : records.findings.severity}
                disabled={records.findings.status === "loading"}
                onValueChange={(next) =>
                  onLoadPage("findings", { offset: 0, severity: next === SEVERITY_ALL ? "" : next })
                }
              >
                <SelectTrigger
                  size="sm"
                  className="h-7 min-w-32 shrink-0"
                  aria-label={t(locale, "pullRequests.filterSeverity")}
                >
                  <SelectValue placeholder={t(locale, "pullRequests.filterAll")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SEVERITY_ALL}>{t(locale, "pullRequests.filterAll")}</SelectItem>
                  {SEVERITY_FILTER_OPTIONS.map((option) => (
                    <SelectItem key={option.key} value={option.key}>
                      {t(locale, option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          </div>
        </div>
          <div data-slot="record-list" className="min-w-0 flex-1">
            <TabsContent value="findings">
              <DroppedNote locale={locale} page={findingsPage} />
              <LongListPagination
                mode="paged"
                items={
                  findingsPage !== null && (findingsPage.items.length > 0 || findingsPage.dropped > 0)
                    ? [findingsPage]
                    : []
                }
                getItemKey={() => "findings-page"}
                renderItem={() => (
                  <div className="flex flex-col gap-4">
                    {groups.map((group) => (
                      <section
                        key={group.key}
                        data-slot="severity-group"
                        data-severity={group.key}
                        className="flex flex-col gap-2"
                      >
                        <h3 className="flex items-baseline gap-2 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) uppercase text-(--text-faint)">
                          <span>{group.label}</span>
                          <span className="tabular-nums text-(--text-muted)">
                            {t(locale, "pullRequests.groupPageCount", { count: group.items.length })}
                          </span>
                          <span aria-hidden="true" className="h-px flex-1 self-center bg-(--border-subtle)" />
                        </h3>
                        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
                          {group.items.map(({ finding, index }, position) =>
                            renderFindingRow(
                              finding,
                              `${finding.finding_id || "finding"}-${index}`,
                              position,
                              false,
                              group,
                            ),
                          )}
                        </ul>
                      </section>
                    ))}
                    {resolvedPageFindings.length === 0 ? null : (
                      <details data-slot="resolved-findings" className="flex flex-col gap-2">
                        <summary className="flex cursor-pointer items-center gap-2 text-xs font-medium text-(--text-muted) mobile:min-h-11">
                          {t(locale, "pullRequests.resolvedGroup", {
                            count: resolvedPageFindings.length,
                          })}
                        </summary>
                        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
                          {resolvedPageFindings.map((finding, index) =>
                            renderFindingRow(
                              finding,
                              `resolved-${finding.finding_id || "finding"}-${index}`,
                              index,
                              true,
                              null,
                            ),
                          )}
                        </ul>
                      </details>
                    )}
                  </div>
                )}
                loading={records.findings.status === "loading"}
                error={records.findings.status === "error" ? t(locale, "common.loadFailed") : null}
                onRetry={() =>
                  onLoadPage("findings", {
                    offset: records.findings.offset,
                    severity: records.findings.severity,
                  })
                }
                emptyState={<p className="text-sm text-(--text-muted)">{emptyFindingsCopy}</p>}
                ariaLabel={t(locale, "common.longList.navLabel")}
                loadedCount={findingsPage?.items.length ?? 0}
                page={
                  Math.floor(records.findings.offset / (findingsPage?.limit ?? RECORD_PAGE_SIZE)) + 1
                }
                pageSize={findingsPage?.limit ?? RECORD_PAGE_SIZE}
                total={findingsPage?.total ?? 0}
                onPageChange={(next) =>
                  onLoadPage("findings", {
                    offset: (next - 1) * (findingsPage?.limit ?? RECORD_PAGE_SIZE),
                    severity: records.findings.severity,
                  })
                }
              />
            </TabsContent>
            <TabsContent value="reviews">
              <DroppedNote locale={locale} page={reviewsPage} />
              <LongListPagination
                mode="paged"
                items={
                  reviewsPage !== null && (reviewsPage.items.length > 0 || reviewsPage.dropped > 0)
                    ? [reviewsPage]
                    : []
                }
                getItemKey={() => "reviews-page"}
                renderItem={(reviewPage) => (
                  <ul className="m-0 flex list-none flex-col overflow-hidden rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-0">
                    {reviewPage.items.map((review, index) => {
                      const attribution = reviewAttribution(locale, review);
                      const durationLabel = t(locale, "pullRequests.reviewDurationLabel");
                      const counts = reviewClassCounts(locale, review.severity_counts);
                      const hasCounts = review.verdict !== "" || counts.length > 0;
                      const hasMeta =
                        review.head_sha !== "" || attribution !== "" || review.duration_ms !== null;
                      const score =
                        typeof review.score === "number" && Number.isFinite(review.score) ? review.score : null;
                      const scoreTone =
                        score === null ? null : score >= 80 ? "success" : score >= 60 ? "warn" : "danger";
                      return (
                        <li
                          key={`${review.reviewed_at}-${review.head_sha}-${index}`}
                          className="flex flex-wrap items-center gap-(--spacing-4) border-b border-(--border-subtle) px-4 py-3.5 last:border-b-0 max-sm:flex-col max-sm:items-start max-sm:gap-2.5"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                            <div
                              data-slot="review-head"
                              className="flex flex-wrap items-center gap-x-2 gap-y-1 text-(length:--typo-label-12-size) leading-(--typo-label-12-line)"
                            >
                              {review.round === null ? null : (
                                <span data-slot="review-round" className={ROUND_CHIP}>
                                  {t(locale, "pullRequests.reviewRound", { round: review.round })}
                                </span>
                              )}
                              {hasCounts ? (
                                <div
                                  data-slot="review-counts"
                                  className="flex flex-wrap items-center gap-x-2 gap-y-1 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) max-sm:basis-full"
                                >
                                  {review.verdict === "" ? null : (
                                    <StatusBadge tone={verdictTone(review.verdict)}>
                                      {review.verdict}
                                    </StatusBadge>
                                  )}
                                  {counts.map((group, position) => (
                                    <Fragment key={group.key}>
                                      {review.verdict !== "" || position > 0 ? " " : null}
                                      <span
                                        data-slot="review-class-count"
                                        data-severity={group.key}
                                        className="text-(--text-muted)"
                                      >
                                        {group.label}{" "}
                                        <span className="font-mono tabular-nums text-(--text-secondary)">
                                          {group.count}
                                        </span>
                                      </span>
                                    </Fragment>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                            {hasMeta ? (
                              <div
                                data-slot="review-meta"
                                className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
                              >
                                {review.head_sha === "" ? null : (
                                  <a
                                    data-slot="head-sha"
                                    href={githubCommitUrl(pr.owner, pr.repo, review.head_sha)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={t(locale, "pullRequests.openCommitOnGithub", {
                                      sha: review.head_sha.slice(0, 7),
                                    })}
                                    className="inline-flex items-center gap-1 font-mono text-(--text-muted) underline-offset-2 hover:underline mobile:min-h-11"
                                  >
                                    {review.head_sha.slice(0, 7)}
                                    <ExternalLink aria-hidden="true" className="size-3" />
                                  </a>
                                )}
                                {review.head_sha !== "" && (attribution !== "" || review.duration_ms !== null) ? (
                                  <span aria-hidden="true">·</span>
                                ) : null}
                                {attribution === "" ? null : <span>{attribution}</span>}
                                {attribution !== "" && review.duration_ms !== null ? (
                                  <span aria-hidden="true">·</span>
                                ) : null}
                                {review.duration_ms === null ? null : (
                                  <span data-slot="review-duration" className="tabular-nums">
                                    <span className="sr-only">{durationLabel}{" "}</span>
                                    {formatReviewDuration(locale, review.duration_ms)}
                                  </span>
                                )}
                              </div>
                            ) : null}
                          </div>
                          <div className="flex shrink-0 items-center gap-3 max-sm:w-full max-sm:justify-between">
                            {score === null || scoreTone === null ? null : (
                              <div
                                data-slot="review-scores"
                                className="flex shrink-0 flex-wrap items-center justify-end gap-1.5"
                              >
                                <span
                                  data-slot="review-score"
                                  data-tone={scoreTone}
                                  title={t(locale, "pullRequests.scoreLabel")}
                                  className={
                                    scoreTone === "success"
                                      ? "inline-flex min-w-8 items-center justify-center rounded-md border border-(--tone-success-border) bg-(--tone-success-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-success-fg) tabular-nums"
                                      : scoreTone === "warn"
                                        ? "inline-flex min-w-8 items-center justify-center rounded-md border border-(--tone-warn-border) bg-(--tone-warn-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-warn-fg) tabular-nums"
                                        : "inline-flex min-w-8 items-center justify-center rounded-md border border-(--tone-danger-border) bg-(--tone-danger-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-danger-fg) tabular-nums"
                                  }
                                >
                                  {score}
                                </span>
                              </div>
                            )}
                            <div
                              data-slot="review-time"
                              className="min-w-12 text-right tabular-nums text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-faint)"
                              title={review.reviewed_at}
                            >
                              {formatRelativeTime(review.reviewed_at, locale)}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                loading={records.reviews.status === "loading"}
                error={records.reviews.status === "error" ? t(locale, "common.loadFailed") : null}
                onRetry={() =>
                  onLoadPage("reviews", {
                    offset: records.reviews.offset,
                    severity: records.reviews.severity,
                  })
                }
                emptyState={
                  <p className="text-sm text-(--text-muted)">{t(locale, "pullRequests.noReviews")}</p>
                }
                ariaLabel={t(locale, "common.longList.navLabel")}
                loadedCount={reviewsPage?.items.length ?? 0}
                page={
                  Math.floor(records.reviews.offset / (reviewsPage?.limit ?? RECORD_PAGE_SIZE)) + 1
                }
                pageSize={reviewsPage?.limit ?? RECORD_PAGE_SIZE}
                total={reviewsPage?.total ?? 0}
                onPageChange={(next) =>
                  onLoadPage("reviews", {
                    offset: (next - 1) * (reviewsPage?.limit ?? RECORD_PAGE_SIZE),
                    severity: records.reviews.severity,
                  })
                }
              />
            </TabsContent>
            <TabsContent value="failures">
              {records.failures.status !== "ok" || pendingSettlements.length === 0 ? null : (
                <section
                  data-slot="pending-settlements"
                  aria-label={t(locale, "pullRequests.pendingSettlementsTitle")}
                  className="mb-(--spacing-4) flex flex-col gap-2 rounded-(--radius-container) border border-(--tone-warn-border) bg-(--tone-warn-bg) px-3.5 py-3"
                >
                  <h3 className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) uppercase text-(--tone-warn-fg)">
                    {t(locale, "pullRequests.pendingSettlementsTitle")}
                  </h3>
                  <p
                    data-slot="pending-settlements-cadence"
                    className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-secondary)"
                  >
                    {t(locale, "pullRequests.pendingSettlementsCadence")}
                  </p>
                  <ul className="flex flex-col gap-2">
                    {pendingSettlements.map((settlement) => {
                      const settlementKey = settlement.attempt_id;
                      const outcome = copyOutcome[settlementKey];
                      const held = settlement.capacity_held;
                      const utc = t(locale, "pullRequests.pendingSettlementUtcLabel");
                      const launched =
                        settlement.launched_at_ms === null
                          ? t(locale, "common.time.unknown")
                          : `${formatInstant(settlement.launched_at_ms)} ${utc}`;
                      const deadline =
                        settlement.deadline_ms === null
                          ? t(locale, "common.time.unknown")
                          : `${formatInstant(settlement.deadline_ms)} ${utc}`;
                      const eligible = settlement.settlement_eligible_at_ms;
                      const eligibleTime =
                        eligible === null ? null : `${formatInstant(eligible)} ${utc}`;
                      const eligibleLabel =
                        eligible === null || eligibleTime === null
                          ? t(locale, "pullRequests.pendingSettlementClockUnknown")
                          : t(
                              locale,
                              eligible > Date.now()
                                ? "pullRequests.pendingSettlementEligibleAt"
                                : "pullRequests.pendingSettlementEligibleSince",
                              { time: eligibleTime },
                            );
                      const writeSettlement = (): void => {
                        const clipboard: Clipboard | undefined =
                          typeof navigator === "undefined" ? undefined : navigator.clipboard;
                        const written = [
                          settlement.observation_code,
                          settlement.attempt_id,
                          settlement.observation_message,
                        ]
                          .filter((part) => part !== "")
                          .join("\n");
                        if (clipboard === undefined || typeof clipboard.writeText !== "function") {
                          announceCopy(settlementKey, "failed");
                          return;
                        }
                        let write: Promise<void>;
                        try {
                          write = clipboard.writeText(written);
                        } catch {
                          announceCopy(settlementKey, "failed");
                          return;
                        }
                        write.then(
                          () => announceCopy(settlementKey, "copied"),
                          () => announceCopy(settlementKey, "failed"),
                        );
                      };
                      return (
                        <li
                          key={settlementKey}
                          data-slot="pending-settlement"
                          className="flex flex-col gap-1.5"
                        >
                          <p
                            data-slot="pending-settlement-hint"
                            className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-secondary)"
                          >
                            {t(
                              locale,
                              held
                                ? "pullRequests.pendingSettlementsHintHeld"
                                : "pullRequests.pendingSettlementsHintUnheld",
                            )}
                          </p>
                          <div className="flex flex-wrap items-center gap-2 text-(length:--typo-label-12-size) leading-(--typo-label-12-line)">
                            {settlement.observation_code === "" ? null : (
                              <span
                                data-slot="pending-settlement-code"
                                className="rounded-(--radius-control) border border-(--tone-warn-border) px-1.5 py-0.5 font-mono text-(--tone-warn-fg)"
                              >
                                {settlement.observation_code}
                              </span>
                            )}
                            {settlement.observation_cause === null ? null : (
                              <span
                                data-slot="pending-settlement-cause"
                                className="font-mono text-(--text-faint)"
                              >
                                {settlement.observation_cause}
                              </span>
                            )}
                            <span
                              data-slot="pending-settlement-attempt"
                              className="break-all font-mono text-(--text-secondary)"
                            >
                              {settlement.attempt_id}
                            </span>
                            <Button
                              data-slot="copy-pending"
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="ml-auto shrink-0 text-(--text-secondary) mobile:min-h-11"
                              onClick={writeSettlement}
                            >
                              <Copy aria-hidden="true" />
                              {copyOutcomeLabel(locale, outcome)}
                            </Button>
                          </div>
                          {settlement.observation_message === "" ? null : (
                            <p className="whitespace-pre-wrap break-words text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-secondary)">
                              {settlement.observation_message}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-faint)">
                            <span data-slot="pending-settlement-launched">
                              {t(locale, "pullRequests.pendingSettlementLaunchedLabel")} {launched}
                            </span>
                            <span data-slot="pending-settlement-deadline">
                              {t(locale, "pullRequests.pendingSettlementDeadlineLabel")} {deadline}
                            </span>
                            <span data-slot="pending-settlement-eligible">{eligibleLabel}</span>
                            {settlement.settle_degraded ? (
                              <span
                                data-slot="pending-settlement-estimate"
                                className="text-(--tone-warn-fg)"
                              >
                                {t(locale, "pullRequests.pendingSettlementEstimate")}
                              </span>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              <div className="mb-(--spacing-4) flex justify-end">
                <div data-slot="failure-scope" className="flex items-center gap-2">
                  <Select
                    value={records.failures.history === true ? "all" : "head"}
                    disabled={records.failures.status === "loading"}
                    onValueChange={(next) =>
                      onLoadPage("failures", { offset: 0, history: next === "all" })
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="min-w-40 shrink-0"
                      aria-label={t(locale, "pullRequests.failureScope")}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="head">{t(locale, "pullRequests.failureScopeHead")}</SelectItem>
                      <SelectItem value="all">{t(locale, "pullRequests.failureScopeAll")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <DroppedNote locale={locale} page={failuresPage} />
              <LongListPagination
                mode="paged"
                items={
                  failuresPage !== null && (failuresPage.items.length > 0 || failuresPage.dropped > 0)
                    ? [failuresPage]
                    : []
                }
                getItemKey={() => "failures-page"}
                renderItem={(failurePage) => (
                  <div
                    data-slot="failures-list-container"
                    className="overflow-hidden rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card)"
                  >
                  <ul className="flex flex-col">
                    {failurePage.items.map((failure, index) => {
                      const lines = failure.error.replace(/(\r?\n)+$/, "").split(/\r?\n/);
                      const summary = failure.message ?? lines[0] ?? "";
                      const code = failure.error_code;
                      const track = failure.track_id;
                      const firstLine =
                        code === null || track === null
                          ? summary
                          : t(locale, "pullRequests.failureFirstLine", {
                              summary,
                              code,
                              track: t(locale, "pullRequests.failureTrackLabel", { track: track.slice(0, 8) }),
                            });
                      const failureKey = `${failure.created_at}-${index}`;
                      const outcome = copyOutcome[failureKey];
                      const preempted = code === "review.superseded.preempted";
                      const hasUsage = failure.token_total !== null;
                      return (
                        <li
                          key={failureKey}
                          data-tone="danger"
                          className="flex flex-col gap-2 border-b border-(--border-subtle) px-4 py-3.5 last:border-b-0"
                        >
                          <div className="flex flex-wrap items-center gap-2 text-(length:--typo-label-12-size) leading-(--typo-label-12-line)">
                            {failure.stage === "" ? null : (
                              <span
                                data-slot="failure-stage"
                                className="font-mono text-(--tone-danger-fg)"
                              >
                                {failure.stage}
                              </span>
                            )}
                            {preempted ? (
                              <span
                                data-slot="failure-outcome"
                                className="text-(--tone-warn-fg)"
                              >
                                {t(locale, "pullRequests.failurePreempted")}
                              </span>
                            ) : null}
                            <span className="ml-auto font-mono text-(--text-faint) tabular-nums" title={failure.created_at}>
                              {formatRelativeTime(failure.created_at, locale)}
                            </span>
                          </div>
                          {firstLine === "" ? null : (
                            <p className="whitespace-pre-wrap break-words font-mono text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--tone-danger-fg)">
                              {firstLine}
                            </p>
                          )}
                          {hasUsage ? (
                            <div
                              data-slot="failure-usage"
                              className="tabular-nums text-(length:--typo-label-12-size) text-(--text-secondary)"
                            >
                              {t(locale, "pullRequests.failureUsage", {
                                tokens: failure.token_total === null ? "—" : String(failure.token_total),
                                cost: failure.cost_usd === null ? "—" : failure.cost_usd.toFixed(4),
                                credits: failure.rp === null ? "—" : formatCredits(failure.rp),
                              })}
                            </div>
                          ) : null}
                          {lines.length > 1 || failure.message !== null ? (
                            <details>
                              <summary className="cursor-pointer text-(length:--typo-label-12-size) text-(--text-secondary) mobile:min-h-11 mobile:min-w-11">
                                {t(locale, "pullRequests.failureRemainingOutput")}
                              </summary>
                              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-inset) p-2.5 font-mono text-(length:--typo-label-12-size) leading-relaxed text-(--text-secondary)">
                                {failure.message === null ? lines.slice(1).join("\n") : failure.error}
                              </pre>
                            </details>
                          ) : null}
                          <div className="flex items-center gap-2">
                            <Button
                              data-slot="copy-error"
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="self-start text-(--text-secondary) mobile:min-h-11"
                              onClick={() => {
                                const clipboard: Clipboard | undefined =
                                  typeof navigator === "undefined" ? undefined : navigator.clipboard;
                                if (clipboard === undefined || typeof clipboard.writeText !== "function") {
                                  announceCopy(failureKey, "failed");
                                  return;
                                }
                                let write: Promise<void>;
                                try {
                                  write = clipboard.writeText(
                                    code === null || track === null
                                      ? failure.error
                                      : `${code}\n${track}\n${failure.error}`,
                                  );
                                } catch {
                                  announceCopy(failureKey, "failed");
                                  return;
                                }
                                write.then(
                                  () => announceCopy(failureKey, "copied"),
                                  () => announceCopy(failureKey, "failed"),
                                );
                              }}
                            >
                              <Copy aria-hidden="true" />
                              {copyOutcomeLabel(locale, outcome)}
                            </Button>
                          </div>
                          {failure.stage === QUOTA_STAGE &&
                          !failure.error.includes(QUOTA_BOT_SKIP_REASON) &&
                          rescueDeploymentMode === "saas" &&
                          rescuePlanId !== null &&
                          rescuePlanId !== "" &&
                          rescuePlanId !== "unlimited" ? (
                            <div
                              data-slot="quota-rescue-card"
                              className="flex flex-wrap items-center justify-between gap-(--spacing-3) rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card) p-(--spacing-3)"
                            >
                              <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
                                <p className="m-0 text-sm font-medium text-(--text-primary)">
                                  {t(locale, "pullRequests.quotaRescueTitle")}
                                </p>
                                <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-secondary)">
                                  {t(
                                    locale,
                                    rescueCanManage
                                      ? "pullRequests.quotaRescueAdminBody"
                                      : "pullRequests.quotaRescueMemberBody",
                                  )}
                                </p>
                              </div>
                              {rescueCanManage ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  onClick={() => {
                                    const prPath = `${window.location.pathname}${window.location.search}`;
                                    openTopUpModal?.({
                                      returnPath: `${apiBase()}/settings?tab=plan-usage&from=${encodeURIComponent(prPath)}`,
                                    });
                                  }}
                                >
                                  {t(locale, "workspace.topUpCta")}
                                </Button>
                              ) : null}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                  </div>
                )}
                loading={records.failures.status === "loading"}
                error={records.failures.status === "error" ? t(locale, "common.loadFailed") : null}
                onRetry={() =>
                  onLoadPage("failures", {
                    offset: records.failures.offset,
                    severity: records.failures.severity,
                  })
                }
                emptyState={
                  <p className="text-sm text-(--text-muted)">{t(locale, "pullRequests.noFailures")}</p>
                }
                ariaLabel={t(locale, "common.longList.navLabel")}
                loadedCount={failuresPage?.items.length ?? 0}
                page={
                  Math.floor(records.failures.offset / (failuresPage?.limit ?? RECORD_PAGE_SIZE)) + 1
                }
                pageSize={failuresPage?.limit ?? RECORD_PAGE_SIZE}
                total={failuresPage?.total ?? 0}
                onPageChange={(next) =>
                  onLoadPage("failures", {
                    offset: (next - 1) * (failuresPage?.limit ?? RECORD_PAGE_SIZE),
                    severity: records.failures.severity,
                  })
                }
              />
            </TabsContent>
          </div>
        </div>
        </div>
      </Tabs>
      <FixPromptDrawer
        open={fixDrawerOpen}
        onOpenChange={setFixDrawerOpen}
        locale={locale}
        pr={{ owner: pr.owner, repo: pr.repo, number: pr.number, headSha: pr.head_sha }}
        scope={scope}
        selectedFindings={
          findingsPage !== null && !fixDrawerAutoSelect ? selectedFindings : undefined
        }
        selectionOverrides={
          findingsPage !== null && !fixDrawerAutoSelect ? selectionOverrides : undefined
        }
        autoSelectOpen={fixDrawerAutoSelect}
      />
    </div>
  );
}
