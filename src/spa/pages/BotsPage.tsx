import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Infinity as InfinityIcon } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@design-system";
import { t } from "../../i18n";
import { postJson } from "../api";
import { readBoot, type SpaBoot } from "../boot";
import type { DataTableColumn } from "@/components/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { TableGroupRow } from "@/components/TableGroupRow";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { PageNotice } from "./PageNotice";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { usePathname } from "../router";
import { cachedUsableBots, canManageWorkspaceFor, loadUsableBots } from "./AppsPage";
import { effectiveMembership } from "../workspace-memberships";
import { effectiveMultiplier, usageCeilingDisplay } from "./credits";
import { type SharedBotEligibility, type UsableBotRow, type UsableBotsPayload } from "./data";
import { creditPerReview } from "./onboarding-model";
export type BotsReadState =
  | { kind: "loading" }
  | { kind: "ok"; payload: UsableBotsPayload }
  | { kind: "error"; message: string };
export function BotsPage({ boot }: { boot: SpaBoot }) {
  const { locale } = boot;
  const pathname = usePathname();
  const base = apiBase(pathname);
  const [state, setState] = useState<BotsReadState>(() => {
    const snapshot = cachedUsableBots(base);
    return snapshot === null ? { kind: "loading" } : { kind: "ok", payload: snapshot };
  });
  const [notice, setNotice] = useState<string | null>(null);
  const loadSeq = useRef(0);
  // Bot creation is role-gated: Free managers may create one to mount.
  const workspaceRef = base === "/dashboard" ? null : base.slice("/dashboard/".length);
  const canCreate = canManageWorkspaceFor(boot, workspaceRef);
  const planId = effectiveMembership(boot, workspaceRef)?.planId ?? null;
  const load = useCallback(
    async ({ background = false, force = background }: { background?: boolean; force?: boolean } = {}): Promise<void> => {
      const seq = ++loadSeq.current;
      const snapshot = cachedUsableBots(base);
      if (snapshot !== null) setState({ kind: "ok", payload: snapshot });
      else if (!background) setState({ kind: "loading" });
      try {
        const payload = await loadUsableBots(base, { force });
        if (seq !== loadSeq.current) return;
        setState({ kind: "ok", payload });
        setNotice(null);
      } catch (err) {
        if (seq !== loadSeq.current) return;
        const message =
          err instanceof Error && err.message !== "" ? err.message : t(locale, "common.loadFailed");
        // A warm snapshot or background read keeps the loaded table.
        if (background || snapshot !== null) setNotice(message);
        else setState({ kind: "error", message });
      }
    },
    [base, locale],
  );
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <BotsView
      locale={locale}
      base={base}
      state={state}
      canCreate={canCreate}
      deploymentMode={boot.deploymentMode}
      planId={planId}
      notice={notice}
      onRetry={() => void load()}
      onCreated={() => void load({ background: true })}
    />
  );
}
export function BotsView({
  locale,
  base,
  state,
  canCreate,
  deploymentMode,
  planId,
  notice,
  onRetry,
  onCreated,
}: {
  locale: SpaBoot["locale"];
  base: string;
  state: BotsReadState;
  canCreate: boolean;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  notice?: string | null;
  onRetry?: () => void;
  onCreated: () => void;
}) {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "bots.list.title")}
        description={t(locale, "bots.list.subtitle")}
        actions={
          state.kind === "ok" && canCreate ? (
            <CreateBotDialog locale={locale} base={base} onCreated={onCreated} />
          ) : undefined
        }
      />
      {notice ? <PageNotice kind="error" message={notice} /> : null}
      {state.kind === "loading" ? <PageSkeleton locale={locale} kind="table" /> : null}
      {state.kind === "error" ? (
        <ErrorState locale={locale} message={state.message} onRetry={onRetry} />
      ) : null}
      {state.kind === "ok" ? (
        <BotsSections
          locale={locale}
          base={base}
          payload={state.payload}
          canCreate={canCreate}
          deploymentMode={deploymentMode}
          planId={planId}
        />
      ) : null}
    </div>
  );
}
function BotsSections({
  locale,
  base,
  payload,
  canCreate,
  deploymentMode = readBoot().deploymentMode,
  planId = null,
}: {
  locale: SpaBoot["locale"];
  base: string;
  payload: UsableBotsPayload;
  canCreate: boolean;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
}) {
  const columns = botColumns(locale, base, payload);
  // With the B1 eligibility contract the server still lists shared rows when
  // locked (shared_bot_allowed false); only legacy payloads hide them. Self-hosted
  // omits the shared group entirely (owned Bots only, matching the install flow).
  const isSelfHosted = deploymentMode === "self-hosted";
  const showSharedRows =
    !isSelfHosted && (payload.shared_bot_allowed || payload.shared_bot_eligibility !== undefined);
  const groups = [
    {
      key: "owned",
      title: t(locale, "bots.list.ownedSection"),
      emptyTitle: t(locale, "apps.bots.emptyMineTitle"),
      rows: payload.bots.filter((bot) => bot.owned && (!isSelfHosted || bot.scope !== "shared")),
    },
    ...(!isSelfHosted
      ? [
          {
            key: "shared",
            title: t(locale, "bots.list.sharedSection"),
            emptyTitle: t(locale, "apps.bots.emptySharedTitle"),
            rows: showSharedRows ? payload.bots.filter((bot) => !bot.owned) : [],
          },
        ]
      : []),
  ];
  return (
    <div className="overflow-hidden rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card)">
      <Table>
        <TableHeader className="bg-(--surface-card) [&_tr]:border-(--border-subtle)">
          <TableRow className="h-(--row-h-compact) hover:bg-inherit">
            {columns.map((column, index) => (
              <TableHead
                key={index}
                className={`h-full text-(--text-faint)${
                  column.align === "right" ? " text-right" : ""
                }`}
              >
                {column.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {groups.map((group) => (
            <Fragment key={group.key}>
              <TableGroupRow colSpan={columns.length} title={group.title} count={group.rows.length} />
              {group.key === "shared" &&
              !payload.shared_bot_allowed &&
              payload.shared_bot_eligibility === undefined &&
              deploymentMode !== "self-hosted" &&
              planId !== "unlimited" &&
              payload.review_estimates !== null ? (
                <TableRow data-slot="shared-free-notice" className="hover:bg-inherit">
                  <TableCell colSpan={columns.length} className="py-3 whitespace-normal">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className="text-sm text-muted-foreground">
                        {t(locale, "bots.sharedFree.upgradeBody")}
                      </span>
                      {canCreate ? (
                        <a
                          href={`${base}/settings?tab=plan-usage`}
                          onClick={(event) => spaClick(`${base}/settings?tab=plan-usage`, event)}
                          className="text-sm font-medium text-(--focus-ring) hover:underline mobile:inline-flex mobile:items-center mobile:min-h-11"
                        >
                          {t(locale, "bots.sharedFree.upgradeAction")}
                        </a>
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          {t(locale, "bots.sharedFree.memberHint")}
                        </span>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ) : group.rows.length === 0 ? (
                <TableRow className="hover:bg-inherit">
                  <TableCell
                    colSpan={columns.length}
                    className="py-(--spacing-10) text-center whitespace-normal"
                  >
                    <p className="text-sm font-medium text-(--text-secondary)">{group.emptyTitle}</p>
                  </TableCell>
                </TableRow>
              ) : (
                group.rows.map((bot) => (
                  <TableRow
                    key={`${group.key}-${bot.id}`}
                    className={`h-(--row-h-comfort) border-b border-(--border-subtle) hover:bg-(--surface-inset)${
                      bot.archived ? " text-muted-foreground" : ""
                    }`}
                  >
                    {columns.map((column, index) => (
                      <TableCell key={index} className={column.align === "right" ? "text-right" : undefined}>
                        {column.meta === undefined ? (
                          column.cell(bot)
                        ) : (
                          <div data-slot="cell-composite" className="flex flex-col gap-0.5">
                            <span data-slot="cell-primary">{column.cell(bot)}</span>
                            <span
                              data-slot="cell-meta"
                              className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)"
                            >
                              {column.meta(bot)}
                            </span>
                          </div>
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              )}
            </Fragment>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
function sharedLockBadge(
  locale: SpaBoot["locale"],
  bot: UsableBotRow,
  eligibility: SharedBotEligibility | undefined,
): { reason: string; label: string } | null {
  if (bot.owned) return null;
  const reason =
    eligibility?.allowed === false
      ? eligibility.reason
      : bot.eligible === false
        ? (eligibility?.reason ?? "not_in_plan")
        : null;
  if (reason === null) return null;
  if (reason === "account_too_new") {
    const days = eligibility?.remainingDays ?? "—";
    return { reason, label: t(locale, "bots.list.lockedTooNew", { days }) };
  }
  if (reason === "account_age_unverified") {
    return { reason, label: t(locale, "bots.list.lockedReverify") };
  }
  if (reason === "disabled_by_platform") {
    return { reason, label: t(locale, "bots.list.lockedPaused") };
  }
  return { reason, label: t(locale, "bots.list.lockedGeneric") };
}
function botColumns(
  locale: SpaBoot["locale"],
  base: string,
  payload: UsableBotsPayload,
): DataTableColumn<UsableBotRow>[] {
  const hrefOf = (botId: string): string => `${base}/bots/${encodeURIComponent(botId)}`;
  const columns: DataTableColumn<UsableBotRow>[] = [
    {
      header: t(locale, "bots.fieldName"),
      cell: (bot) => {
        const lock = sharedLockBadge(locale, bot, payload.shared_bot_eligibility);
        const nameNode =
          lock !== null ? (
            <span className="text-sm font-semibold text-muted-foreground">{bot.name}</span>
          ) : (
            <a
              className={
                bot.archived
                  ? "text-sm font-semibold text-muted-foreground no-underline hover:underline mobile:inline-flex mobile:items-center mobile:min-h-11"
                  : "text-sm font-semibold text-foreground no-underline hover:underline mobile:inline-flex mobile:items-center mobile:min-h-11"
              }
              href={hrefOf(bot.id)}
              onClick={(event) => spaClick(hrefOf(bot.id), event)}
            >
              {bot.name}
            </a>
          );
        return (
          <span className="flex flex-wrap items-center gap-1.5">
            {nameNode}
            {bot.archived ? (
              <StatusBadge tone="neutral">{t(locale, "bots.list.archived")}</StatusBadge>
            ) : null}
            {bot.scope === "shared" ? (
              <StatusBadge tone="accent" strength="soft">
                {t(locale, "bots.stateShared")}
              </StatusBadge>
            ) : null}
            {lock !== null ? (
              <StatusBadge
                tone={
                  lock.reason === "account_too_new"
                    ? "danger"
                    : lock.reason === "account_age_unverified"
                      ? "warn"
                      : "neutral"
                }
                data-locked="true"
                data-reason={lock.reason}
              >
                {lock.label}
              </StatusBadge>
            ) : null}
          </span>
        );
      },
      meta: (bot) => bot.description,
    },
    {
      header: t(locale, "apps.bots.columnOwner"),
      cell: (bot) => <span className="text-muted-foreground">{bot.workspace_name}</span>,
    },
    {
      header: t(locale, "bots.fieldMultiplier"),
      cell: (bot) => (
        <span className="tabular-nums">×{effectiveMultiplier(bot.scope, bot.multiplier)}</span>
      ),
    },
    {
      header: t(locale, "credits.usedThisMonthColumn"),
      align: "right",
      cell: (bot) => {
        const display = usageCeilingDisplay(locale, { used_rp: bot.month_used_rp }, {
          owned: bot.owned,
          quotaError: payload.quota_error === true,
          ceilingRp: bot.effective_ceiling,
          rpPerCredit: payload.rp_per_credit,
        });
        return (
          <span className="text-muted-foreground tabular-nums">
            {display.kind === "text" ? (
              display.text
            ) : (
              <span title={display.label}>
                {display.used} /{" "}
                <InfinityIcon aria-hidden="true" className="inline-block size-3.5 align-text-bottom" />
                <span className="sr-only">{display.label}</span>
              </span>
            )}
          </span>
        );
      },
    },
  ];
  if (payload.review_estimates !== undefined && payload.review_estimates !== null) {
    const estimates = payload.review_estimates;
    columns.splice(
      3,
      0,
      {
        header: t(locale, "bots.list.costStandardColumn"),
        align: "right",
        cell: (bot) => (
          <span data-slot="bot-cost-standard" className="text-muted-foreground tabular-nums">
            {bot.standardCostMicros !== undefined && bot.standardCostMicros !== null
              ? creditPerReview(bot.standardCostMicros) + " " + t(locale, "credits.unit")
              : "—"}
          </span>
        ),
      },
      {
        header: t(locale, "bots.list.estReviewsColumn"),
        align: "right",
        cell: (bot) => (
          <span data-slot="bot-reviews-standard" className="text-muted-foreground tabular-nums">
            ≈ {bot.owned ? estimates.byok.standard.reviews : estimates.shared.standard.reviews}
          </span>
        ),
      },
    );
  }
  return columns;
}
/**
 * The created Bot's id, as the 201 body states it. A body without a usable id
 * is not a creation the caller can act on — an embedded caller would have
 * nothing to configure — so it is a failure, never a silent success.
 */
function createdBotId(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { id?: unknown };
    return typeof parsed.id === "string" && parsed.id.trim() !== "" ? parsed.id : null;
  } catch {
    return null;
  }
}
/** 创建机器人: name required, description optional; a 201 hands back the new Bot's id. */
export function CreateBotDialog({
  locale,
  base,
  disabled = false,
  onCreateStart,
  onCreated,
}: {
  locale: SpaBoot["locale"];
  base: string;
  disabled?: boolean;
  /**
   * Fired as the submit leaves, before the write is sent. A caller holding an
   * ownership token opens its request here, so the answer is later judged
   * against the address that asked — not against whichever one renders when
   * the 201 finally arrives.
   */
  onCreateStart?: () => void;
  onCreated: (botId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  function handleOpenChange(next: boolean): void {
    if (busy) return;
    setError(null);
    if (!next) {
      setName("");
      setDescription("");
    }
    setOpen(next);
  }
  async function onCreate(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setError(t(locale, "bots.create.nameRequired"));
      return;
    }
    setError(null);
    setBusy(true);
    onCreateStart?.();
    try {
      const trimmedDescription = description.trim();
      const { status, body } = await postJson(`${base}/api/review-bots`, {
        name: trimmed,
        ...(trimmedDescription === "" ? {} : { description: trimmedDescription }),
      });
      const created = status === 201 ? createdBotId(body) : null;
      if (created === null) {
        setError(t(locale, "bots.create.failed"));
        return;
      }
      setName("");
      setDescription("");
      setOpen(false);
      onCreated(created);
    } catch {
      setError(t(locale, "bots.create.failed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm" className="orbit-capsule mobile:min-h-11" disabled={disabled}>
          {t(locale, "bots.create.open")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(locale, "bots.create.title")}</DialogTitle>
          <DialogDescription>{t(locale, "bots.create.hint")}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={(event) => void onCreate(event)}>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium" htmlFor="create-bot-name">
              {t(locale, "bots.create.nameLabel")}
            </label>
            <Input
              id="create-bot-name"
              autoComplete="off"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium" htmlFor="create-bot-description">
              {t(locale, "bots.create.descriptionLabel")}
            </label>
            <Input
              id="create-bot-description"
              autoComplete="off"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          {error === null ? null : <PageNotice kind="error" message={error} />}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => handleOpenChange(false)}>
              {t(locale, "common.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {t(locale, "bots.create.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
