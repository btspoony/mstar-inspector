import { useEffect, useRef, useState } from "react";
import {
  Button,
  FlowSection,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { fetchJson, postJson } from "../api";
import { apiBase } from "../workspace-base";
import { usePathname } from "../router";
import { workspaceRefOf } from "../routes";
import {
  parseFeedbackCandidates,
  parsePromoteFeedbackResult,
  readScopeKey,
  scopedFeedbackCandidatesUrl,
  scopedFeedbackPromoteUrl,
  type CustomRuleCandidate,
  type FeedbackCandidates,
  type PathIgnoreCandidate,
  type PromotionScope,
  type ReadScope,
} from "./data";
import { PageNotice } from "./PageNotice";

type CandidateItem = CustomRuleCandidate | PathIgnoreCandidate;

function itemKey(item: CandidateItem): string {
  return `${item.kind}:${item.key}`;
}

function defaultDraft(item: CandidateItem): string {
  return item.kind === "custom_rule" ? item.draftRuleText : item.filePath;
}

function draftsFor(candidates: FeedbackCandidates): Record<string, string> {
  const drafts: Record<string, string> = {};
  for (const item of candidates.custom_rule) drafts[itemKey(item)] = item.draftRuleText;
  for (const item of candidates.path_ignore) drafts[itemKey(item)] = item.filePath;
  return drafts;
}

export function FeedbackPromotionCandidatesCard({
  locale,
  scope,
  canManage,
}: {
  locale: Locale;
  scope: ReadScope;
  canManage?: boolean;
}) {
  const [candidates, setCandidates] = useState<FeedbackCandidates | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [promoteScopes, setPromoteScopes] = useState<Record<string, PromotionScope>>({});
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const pathname = usePathname();
  const workspaceRef = workspaceRefOf(pathname);
  const scopeKey = readScopeKey(scope);
  // Workspace + scope identity; a switch invalidates in-flight promote responses.
  const scopeIdentity = `${workspaceRef ?? ""}|${scopeKey}`;
  const scopeKeyRef = useRef(scopeIdentity);
  scopeKeyRef.current = scopeIdentity;

  useEffect(() => {
    let cancelled = false;
    setCandidates(null);
    setLoadFailed(false);
    setNotice(null);
    setSubmittingKey(null);
    fetchJson(scopedFeedbackCandidatesUrl(apiBase(pathname), scope))
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseFeedbackCandidates(raw);
        if (parsed === null) {
          setLoadFailed(true);
          return;
        }
        setDrafts(draftsFor(parsed));
        setPromoteScopes({});
        setCandidates(parsed);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, workspaceRef]);

  async function promote(item: CandidateItem): Promise<void> {
    const id = itemKey(item);
    const value = drafts[id] ?? defaultDraft(item);
    const targetScope = promoteScopes[id] ?? "workspace";
    if (submittingKey !== null || value.trim() === "") return;
    const promotingScopeKey = scopeIdentity;
    setSubmittingKey(id);
    setNotice(null);
    try {
      const { status, body } = await postJson(scopedFeedbackPromoteUrl(apiBase(pathname)), {
        scope: targetScope,
        ...(targetScope === "target" && scope.kind === "target" ? { target_id: scope.targetId } : {}),
        kind: item.kind,
        value,
        feedback_ids: item.feedbackIds,
      });
      let raw: unknown = null;
      try {
        raw = JSON.parse(body);
      } catch {
        raw = null;
      }
      const result = status >= 200 && status < 300 ? parsePromoteFeedbackResult(raw) : null;
      if (result === null) throw new Error(`promote failed: ${status}`);
      if (scopeKeyRef.current !== promotingScopeKey) return;
      setCandidates((previous) =>
        previous === null
          ? previous
          : {
              custom_rule:
                item.kind === "custom_rule"
                  ? previous.custom_rule.filter((row) => row.key !== item.key)
                  : previous.custom_rule,
              path_ignore:
                item.kind === "path_ignore"
                  ? previous.path_ignore.filter((row) => row.key !== item.key)
                  : previous.path_ignore,
            },
      );
      setNotice({
        kind: "success",
        message: t(locale, "insights.quality.promotionSuccess", { count: result.feedback_updated }),
      });
    } catch {
      if (scopeKeyRef.current === promotingScopeKey) {
        setNotice({ kind: "error", message: t(locale, "insights.quality.promotionFailed") });
      }
    } finally {
      if (scopeKeyRef.current === promotingScopeKey) setSubmittingKey(null);
    }
  }

  function renderCandidate(item: CandidateItem) {
    const id = itemKey(item);
    const draft = drafts[id] ?? defaultDraft(item);
    const targetScope = promoteScopes[id] ?? "workspace";
    const busy = submittingKey === id;
    const editable = canManage !== false;
    const label =
      item.kind === "custom_rule"
        ? t(locale, "insights.quality.promotionKindCustomRule")
        : t(locale, "insights.quality.promotionKindPathIgnore");

    return (
      <div
        key={id}
        data-slot="feedback-promotion-candidate"
        data-kind={item.kind}
        data-key={item.key}
        className="flex flex-col gap-3 rounded-sm border border-(--border-subtle) bg-(--surface-card) p-3"
      >
        <div className="flex flex-wrap items-center gap-2 text-xs text-(--text-muted)">
          <span className="font-medium text-(--text-primary)">{label}</span>
          <span className="font-mono text-(--text-primary)">
            {item.kind === "custom_rule" ? item.category : item.filePath}
          </span>
          {item.kind === "custom_rule" && item.mergeClass !== null ? (
            <span>{t(locale, "insights.quality.promotionMergeClass", { value: item.mergeClass })}</span>
          ) : null}
          <span>{t(locale, "insights.quality.promotionCount", { count: item.count })}</span>
        </div>
        {item.kind === "custom_rule" && item.sampleNotes.length > 0 ? (
          <ul className="flex list-disc flex-col gap-1 pl-4 text-xs text-(--text-muted)">
            {item.sampleNotes.map((note, index) => (
              <li key={`${index}:${note}`}>{note}</li>
            ))}
          </ul>
        ) : null}
        {editable ? (
          <>
            <label className="flex flex-col gap-1 text-xs text-(--text-muted)">
              <span>
                {item.kind === "custom_rule"
                  ? t(locale, "insights.quality.promotionDraftLabel")
                  : t(locale, "insights.quality.promotionPathLabel")}
              </span>
              {item.kind === "custom_rule" ? (
                <textarea
                  rows={3}
                  value={draft}
                  data-slot="feedback-promotion-draft"
                  onChange={(event) => {
                    const next = event.target.value;
                    setDrafts((previous) => ({ ...previous, [id]: next }));
                  }}
                  className="w-full rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
                />
              ) : (
                <Input
                  value={draft}
                  data-slot="feedback-promotion-draft"
                  onChange={(event) => {
                    const next = event.target.value;
                    setDrafts((previous) => ({ ...previous, [id]: next }));
                  }}
                />
              )}
            </label>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-col gap-1 text-xs text-(--text-muted)">
                <span>{t(locale, "insights.quality.promotionScopeLabel")}</span>
                <Select
                  value={targetScope}
                  disabled={submittingKey !== null}
                  onValueChange={(next) => {
                    const chosen: PromotionScope = next === "target" && scope.kind === "target" ? "target" : "workspace";
                    setPromoteScopes((previous) => ({ ...previous, [id]: chosen }));
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={t(locale, "insights.quality.promotionScopeLabel")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="workspace">
                      {t(locale, "insights.quality.promotionScopeWorkspace")}
                    </SelectItem>
                    {scope.kind === "target" ? (
                      <SelectItem value="target">
                        {t(locale, "insights.quality.promotionScopeTarget")}
                      </SelectItem>
                    ) : null}
                  </SelectContent>
                </Select>
              </div>
              <Button
                type="button"
                size="sm"
                data-slot="feedback-promotion-submit"
                disabled={submittingKey !== null || draft.trim() === ""}
                status={busy ? "loading" : undefined}
                onClick={() => void promote(item)}
              >
                {busy
                  ? t(locale, "insights.quality.promotionSubmitting")
                  : t(locale, "insights.quality.promotionSubmit")}
              </Button>
            </div>
          </>
        ) : item.kind === "custom_rule" ? (
          <div className="flex flex-col gap-1 text-xs text-(--text-muted)">
            <span>{t(locale, "insights.quality.promotionDraftLabel")}</span>
            <p className="font-mono text-(--text-primary)">{item.draftRuleText}</p>
          </div>
        ) : null}
      </div>
    );
  }

  const items: CandidateItem[] = candidates === null ? [] : [...candidates.custom_rule, ...candidates.path_ignore];

  return (
    <div data-slot="feedback-promotion-candidates">
      <FlowSection
        title={t(locale, "insights.quality.promotionCandidatesHeading")}
        subtitle={t(locale, "insights.quality.promotionCandidatesSubtitle")}
      >
        {loadFailed ? (
          <div data-slot="feedback-promotion-load-error">
            <PageNotice kind="warn" message={t(locale, "insights.quality.promotionCandidatesLoadFailed")} />
          </div>
        ) : candidates === null ? (
          <p className="text-sm text-(--text-muted)">{t(locale, "common.loading")}</p>
        ) : items.length === 0 ? (
          <p data-slot="feedback-promotion-empty" className="text-sm text-(--text-muted)">
            {t(locale, "insights.quality.promotionCandidatesEmpty")}
          </p>
        ) : (
          <div className="flex flex-col gap-3">{items.map(renderCandidate)}</div>
        )}
        {notice !== null ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      </FlowSection>
    </div>
  );
}
