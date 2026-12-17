import { Fragment, useCallback, useEffect, useState } from "react";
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
import type { SpaBoot } from "../boot";
import type { DataTableColumn } from "@/components/DataTable";
import { MetricBand, type Metric } from "@/components/MetricBand";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { PageNotice } from "./PageNotice";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { cachedUsableBots, canManageWorkspaceFor, loadUsableBots } from "./AppsPage";
import { effectiveMultiplier, usageCeilingDisplay } from "./credits";
import type { UsableBotRow, UsableBotsPayload } from "./data";
export type BotsReadState =
  | { kind: "loading" }
  | { kind: "ok"; payload: UsableBotsPayload }
  | { kind: "error"; message: string };
export function BotsPage({ boot }: { boot: SpaBoot }) {
  const { locale } = boot;
  const base = apiBase();
  const [state, setState] = useState<BotsReadState>(() => {
    const snapshot = cachedUsableBots(base);
    return snapshot === null ? { kind: "loading" } : { kind: "ok", payload: snapshot };
  });
  const [notice, setNotice] = useState<string | null>(null);
  // Bot creation is role-gated: Free managers may create one to mount.
  const canCreate = canManageWorkspaceFor(boot, base === "/dashboard" ? null : base.slice("/dashboard/".length));
  const load = useCallback(
    async ({ background = false, force = background }: { background?: boolean; force?: boolean } = {}): Promise<void> => {
      const snapshot = cachedUsableBots(base);
      if (snapshot !== null) setState({ kind: "ok", payload: snapshot });
      else if (!background) setState({ kind: "loading" });
      try {
        setState({ kind: "ok", payload: await loadUsableBots(base, { force }) });
        setNotice(null);
      } catch (err) {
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
  notice,
  onRetry,
  onCreated,
}: {
  locale: SpaBoot["locale"];
  base: string;
  state: BotsReadState;
  canCreate: boolean;
  notice?: string | null;
  onRetry?: () => void;
  onCreated: () => void;
}) {
  const metrics: Metric[] =
    state.kind === "ok" ? botMetrics(locale, state.payload) : [];
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "bots.list.title")}
        description={t(locale, "bots.list.description")}
        actions={
          state.kind === "ok" && canCreate ? (
            <CreateBotDialog locale={locale} base={base} onCreated={onCreated} />
          ) : undefined
        }
        metrics={<MetricBand metrics={metrics} />}
      />
      {notice ? <PageNotice kind="error" message={notice} /> : null}
      {state.kind === "loading" ? <PageSkeleton locale={locale} kind="table" /> : null}
      {state.kind === "error" ? (
        <ErrorState locale={locale} message={state.message} onRetry={onRetry} />
      ) : null}
      {state.kind === "ok" ? (
        <BotsSections locale={locale} base={base} payload={state.payload} />
      ) : null}
    </div>
  );
}
/** The list figures: every usable bot, the workspace's own, and the rest when shared bots are allowed. */
function botMetrics(locale: SpaBoot["locale"], payload: UsableBotsPayload): Metric[] {
  const owned = payload.bots.filter((bot) => bot.owned).length;
  const metrics: Metric[] = [
    { key: t(locale, "bots.list.metricBots"), value: payload.bots.length },
    { key: t(locale, "bots.list.metricOwned"), value: owned },
  ];
  if (payload.shared_bot_allowed) {
    metrics.push({ key: t(locale, "bots.list.metricShared"), value: payload.bots.length - owned });
  }
  return metrics;
}
function BotsSections({
  locale,
  base,
  payload,
}: {
  locale: SpaBoot["locale"];
  base: string;
  payload: UsableBotsPayload;
}) {
  const columns = botColumns(locale, base, payload);
  const groups = [
    {
      key: "owned",
      title: t(locale, "bots.list.ownedSection"),
      hint: t(locale, "bots.list.ownedHint"),
      emptyTitle: t(locale, "apps.bots.emptyMineTitle"),
      emptyDescription: t(locale, "apps.bots.emptyMineDescription"),
      rows: payload.bots.filter((bot) => bot.owned),
    },
    ...(payload.shared_bot_allowed
      ? [
          {
            key: "shared",
            title: t(locale, "bots.list.sharedSection"),
            hint: t(locale, "bots.list.sharedHint"),
            emptyTitle: t(locale, "apps.bots.emptySharedTitle"),
            emptyDescription: t(locale, "apps.bots.emptySharedDescription"),
            rows: payload.bots.filter((bot) => !bot.owned),
          },
        ]
      : []),
  ];
  return (
    <div className="overflow-hidden rounded-md border border-(--border-default)">
      <Table>
        <TableHeader className="bg-(--surface-raised)">
          <TableRow className="h-(--row-h-compact) hover:bg-inherit">
            {columns.map((column, index) => (
              <TableHead
                key={index}
                className={`h-full text-xs tracking-(--typo-label-12-tracking)${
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
              <TableRow className="hover:bg-inherit">
                <TableCell
                  colSpan={columns.length}
                  className="border-b border-(--border-subtle) bg-(--surface-shell) whitespace-normal"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-semibold text-(--text-secondary)">{group.title}</span>
                      <span className="text-xs text-(--text-muted)">{group.hint}</span>
                    </div>
                    <span className="text-xs tabular-nums text-(--text-muted)">
                      {group.rows.length}
                    </span>
                  </div>
                </TableCell>
              </TableRow>
              {group.rows.length === 0 ? (
                <TableRow className="hover:bg-inherit">
                  <TableCell
                    colSpan={columns.length}
                    className="py-(--spacing-10) text-center whitespace-normal"
                  >
                    <p className="text-sm font-medium text-(--text-secondary)">{group.emptyTitle}</p>
                    <p className="mt-1 text-xs text-(--text-faint)">{group.emptyDescription}</p>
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
function botColumns(
  locale: SpaBoot["locale"],
  base: string,
  payload: UsableBotsPayload,
): DataTableColumn<UsableBotRow>[] {
  const hrefOf = (botId: string): string => `${base}/bots/${encodeURIComponent(botId)}`;
  return [
    {
      header: t(locale, "bots.fieldName"),
      cell: (bot) => (
        <a
          className={
            bot.archived
              ? "text-sm font-semibold text-muted-foreground no-underline hover:underline"
              : "text-sm font-semibold text-foreground no-underline hover:underline"
          }
          href={hrefOf(bot.id)}
          onClick={(event) => spaClick(hrefOf(bot.id), event)}
        >
          {bot.name}
        </a>
      ),
      meta: (bot) => bot.description,
    },
    {
      header: t(locale, "apps.bots.columnOwner"),
      cell: (bot) => <span className="text-muted-foreground">{bot.workspace_name}</span>,
    },
    {
      header: t(locale, "bots.fieldSharing"),
      cell: (bot) =>
        bot.archived ? (
          <StatusBadge tone="neutral">{t(locale, "bots.list.archived")}</StatusBadge>
        ) : (
          <StatusBadge tone={bot.scope === "shared" ? "accent" : "neutral"}>
            {t(locale, bot.scope === "shared" ? "bots.stateShared" : "bots.stateOwn")}
          </StatusBadge>
        ),
    },
    {
      header: t(locale, "bots.fieldMultiplier"),
      cell: (bot) => (
        <span className="tabular-nums">×{effectiveMultiplier(bot.owned, bot.scope, bot.multiplier)}</span>
      ),
    },
    {
      header: t(locale, "credits.usedThisMonth"),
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
                <InfinityIcon aria-hidden="true" className="inline-block size-3.5 align-text-bottom" /> Credits
                <span className="sr-only">{display.label}</span>
              </span>
            )}
          </span>
        );
      },
    },
  ];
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
  onCreateStart,
  onCreated,
}: {
  locale: SpaBoot["locale"];
  base: string;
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
        <Button>{t(locale, "bots.create.open")}</Button>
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
