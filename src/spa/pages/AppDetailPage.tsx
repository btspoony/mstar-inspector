import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, ChevronRight, Search, X } from "lucide-react";
import { t } from "../../i18n";
import { tc } from "../../i18n/insights-config-copy";
import { PageHeader } from "@/components/PageHeader";
import { MetricBand, type Metric } from "@/components/MetricBand";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Button,
  FlowSection,
  InsetWell,
  InsetWellRow,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@design-system";
import {
  AppCredentialsTable,
  AppInfoSection,
  AppInstallationsSection,
  AppInstallSection,
  OpsSection,
  SettingsView,
  pendingConfirmCopy,
  postPinnedOutcome,
} from "./SettingsPage";
import { settingsErrorMessage } from "./settings-helpers";
import { AppDeliveryTab } from "./AppDeliveryTab";
import { useActivatedTabs } from "../components/use-activated-tabs";
import { fetchJson, patchJson, refreshAppMetadata } from "../api";
import type { SpaBoot } from "../boot";
import { spaClick } from "../spa-click";
import { loadUsableBots, sanitizeAppDescription } from "./AppsPage";
import { creditAmount, effectiveMultiplier } from "./credits";
import { apiBase } from "../workspace-base";
import { BREADCRUMB_LABELS_EVENT } from "../shell";
import { NoticeRegion, PageNotice, type NoticeKind, type OpNotice } from "./PageNotice";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import {
  appDetailFace,
  appDetailSearchQuery,
  appDisplayName,
  appStatusPill,
  formatCredits,
  hasTargetFacts,
  parseAppDetailFrom,
  parseAppDetailSearch,
  parseSettings,
  type AppDetailFrom,
  type AppDetailSearch,
  type AppChainEntry,
  type BlockedReason,
  type BoundInstallation,
  type SettingsPayload,
  type TargetSettingsPayload,
} from "./data";
import type { PendingAction } from "./SettingsPage";

const ContinueInstallationCta = lazy(() =>
  import("./AppInstallationFlow").then((module) => ({ default: module.ContinueInstallationCta })),
);
/** One row of the complete usable-bot inventory the add dialog filters. */
type UsableBotOption = {
  id: string;
  name: string;
  provider: string;
};
export type UsableBotsStatus = "loading" | "ok" | "error";
/**
 * Page wayfinding link back to the Apps list. The href is the page's own API
 * base, derived here so the rendered link is the real target on both the
 * legacy and the workspace-scoped path.
 */
export function BackToApps({ locale }: { locale: SpaBoot["locale"] }) {
  const href = `${apiBase()}/apps`;
  return (
    <a
      className="inline-flex items-center gap-1.5 text-sm text-(--text-muted) no-underline hover:text-(--text-primary) hover:underline"
      href={href}
      onClick={(event) => spaClick(href, event)}
    >
      <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
      {t(locale, "appDetail.backToApps")}
    </a>
  );
}
/**
 * The shell's own fragment: the page wayfinding link plus the face below it.
 * A separate component (rather than inline JSX in the stateful page) so the
 * rendered shell — link target included — is assertable without a DOM runner.
 */
export function AppDetailShell({
  locale,
  children,
}: {
  locale: SpaBoot["locale"];
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-6">
      <BackToApps locale={locale} />
      {children}
    </div>
  );
}
/**
 * One App detail read: the settings payload under the page's own base. `base`
 * is a parameter, not `apiBase()` inside, so the caller decides which
 * workspace is being read — and a test can drive the same read under two
 * pathnames.
 */
export async function loadAppDetail(base: string, appId: string): Promise<SettingsPayload | null> {
  return parseSettings(await fetchJson(`${base}/api/apps/${encodeURIComponent(appId)}`));
}
/**
 * The App detail page: `/dashboard/apps/:appId` and its workspace twin, with
 * exactly two faces — 应用设置 (the App's own configuration, the default) and
 * 已安装. The data faces (洞察, Pull requests) and the target-owned review
 * policy belong to the repository surface's detail page, so this page neither
 * renders them nor reads their payload sections.
 *
 * A non-manager keeps the D4 identity card it has always been served.
 *
 * Page wayfinding (the back link to the Apps list) is the shell's —
 * rendered as the first element on the error and ok faces.
 *
 * Data plane: the shell owns the settings read (both faces — the
 * identity-only `can_manage: false` shape parses through the D4 identity set;
 * the manager face keeps the full contract) plus the chain editors' model
 * options, and the background-reload machinery (background reloads keep the
 * card tree mounted, failures ride the page notice). The active tab is
 * URL-derived per the spa-url-state-resync contract: one []-mounted popstate
 * listener re-derives through the shared pure helper
 * (`parseAppDetailSearch`), and every in-page edit commits with
 * `replaceState` (`appDetailSearchQuery`) — never popstate, so no loop.
 */
export function AppDetailPage({ boot, appId }: { boot: SpaBoot; appId: string }) {
  const locale = boot.locale;
  const deploymentMode = boot.deploymentMode;
  const base = apiBase();
  const [payload, setPayload] = useState<SettingsPayload | null>(null);
  const loadSequence = useRef(0);
  const [usableBots, setUsableBots] = useState<UsableBotOption[]>([]);
  const [usableBotsStatus, setUsableBotsStatus] = useState<UsableBotsStatus>("loading");
  const [sharedBotAllowed, setSharedBotAllowed] = useState(true);
  const usableBotsSequence = useRef(0);
  const loadUsableInventory = useCallback(async (force = false): Promise<void> => {
    const sequence = ++usableBotsSequence.current;
    setUsableBotsStatus("loading");
    try {
      const loaded = await loadUsableBots(base, force ? { force: true } : undefined);
      if (sequence !== usableBotsSequence.current) return;
      setSharedBotAllowed(loaded.shared_bot_allowed);
      setUsableBots(
        loaded.bots
          .filter(
            (bot) =>
              !bot.archived &&
              (deploymentMode !== "self-hosted" || (bot.owned && bot.scope !== "shared")),
          )
          .map((bot) => ({
            id: bot.id,
            name: bot.name,
            provider: bot.workspace_name,
          })),
      );
      setUsableBotsStatus("ok");
    } catch {
      if (sequence === usableBotsSequence.current) setUsableBotsStatus("error");
    }
  }, [base, deploymentMode]);
  const retryUsableBots = useCallback(() => {
    void loadUsableInventory(true);
  }, [loadUsableInventory]);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [notice, setNotice] = useState<{ kind: NoticeKind; message: string } | null>(null);
  const cancelledRef = useRef(false);
  const [search, setSearch] = useState<AppDetailSearch>(() =>
    parseAppDetailSearch(window.location.search),
  );
  const [from, setFrom] = useState<AppDetailFrom | null>(() =>
    parseAppDetailFrom(window.location.search),
  );
  const load = useCallback(
    async ({ background = false }: { background?: boolean } = {}): Promise<boolean> => {
      const sequence = ++loadSequence.current;
      if (!background) setState("loading");
      try {
        const loaded = await loadAppDetail(base, appId);
        if (cancelledRef.current || sequence !== loadSequence.current) return false;
        if (!loaded) {
          if (background) setNotice({ kind: "error", message: t(locale, "common.loadFailed") });
          else setState("error");
          return false;
        }
        setPayload(loaded);
        setState("ok");
        setNotice(null);
        return true;
      } catch {
        if (!cancelledRef.current && sequence === loadSequence.current) {
          if (background) setNotice({ kind: "error", message: t(locale, "common.loadFailed") });
          else setState("error");
        }
        return false;
      }
    },
    [base, appId, locale],
  );
  const refreshedRef = useRef(false);
  // The usable-bot inventory exists for the installed face's add dialog, so the
  // read waits for that face instead of running on every App detail mount.
  const installedFace =
    payload !== null && appDetailFace(payload.viewer_relation, from) === "installed";
  useEffect(() => {
    if (!installedFace) {
      usableBotsSequence.current += 1;
      setUsableBots([]);
      setUsableBotsStatus("loading");
      setSharedBotAllowed(true);
      return;
    }
    void loadUsableInventory();
    return () => {
      usableBotsSequence.current += 1;
    };
  }, [installedFace, loadUsableInventory]);
  useEffect(() => {
    cancelledRef.current = false;
    void load();
    setSearch(parseAppDetailSearch(window.location.search));
    setFrom(parseAppDetailFrom(window.location.search));
    return () => {
      cancelledRef.current = true;
    };
  }, [load]);
  useEffect(() => {
    if (payload === null) return;
    const label = appDisplayName(payload.app);
    if (label === "" || label === appId) return;
    window.dispatchEvent(
      new window.CustomEvent(BREADCRUMB_LABELS_EVENT, {
        detail: { appId, appLabel: label },
      }),
    );
  }, [payload, appId]);
  useEffect(() => {
    if (refreshedRef.current) return;
    if (payload === null || payload.can_manage !== true || payload.blocked) return;
    if (appDetailFace(payload.viewer_relation, from) === "installed") return;
    const meta = payload.app as { github_metadata_synced_at?: string | null };
    if (meta.github_metadata_synced_at !== null && meta.github_metadata_synced_at !== undefined) return;
    if (payload.app.github_app_id === null) return;
    refreshedRef.current = true;
    void refreshAppMetadata(apiBase(), payload.app.github_app_id);
  }, [payload, from]);
  useEffect(() => {
    const onPop = () => {
      setSearch(parseAppDetailSearch(window.location.search));
      setFrom(parseAppDetailFrom(window.location.search));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  function commitSearch(next: AppDetailSearch): void {
    const query = appDetailSearchQuery(next);
    const suffix = from === null ? query : `${query === "" ? "?" : `${query}&`}from=${from}`;
    window.history.replaceState(null, "", `${window.location.pathname}${suffix}`);
    setSearch(next);
  }
  if (state === "loading") {
    return (
      <AppDetailShell locale={locale}>
        <PageSkeleton locale={locale} kind="forms" />
      </AppDetailShell>
    );
  }
  return (
    <AppDetailShell locale={locale}>
      {state === "error" ? <ErrorState locale={locale} onRetry={() => void load()} /> : null}
      {state === "ok" && payload ? (
        <AppDetailView
          locale={locale}
          appId={appId}
          deploymentMode={deploymentMode}
          payload={payload}
          notice={notice}
          search={search}
          from={from}
          usableBots={usableBots}
          usableBotsStatus={usableBotsStatus}
          sharedBotAllowed={sharedBotAllowed}
          onRetryUsableBots={retryUsableBots}
          onReload={load}
          onSearch={commitSearch}
        />
      ) : null}
    </AppDetailShell>
  );
}
function mountedBotCount(chain: readonly AppChainEntry[]): number {
  return chain.length;
}
function useChainOrderEditor(
  locale: SpaBoot["locale"],
  appId: string,
  chain: readonly AppChainEntry[],
  visibleChain: readonly AppChainEntry[],
  onReordered: () => Promise<unknown>,
) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  async function save(order: readonly string[]): Promise<void> {
    setBusy(true);
    try {
      const { status } = await patchJson(`${apiBase()}/api/apps/${encodeURIComponent(appId)}/chain`, {
        botIds: order,
      });
      if (status < 200 || status >= 300) {
        setNotice({ kind: "error", message: t(locale, "apps.chain.reorderFailed") });
      } else {
        setNotice(null);
        await onReordered();
      }
    } catch {
      setNotice({ kind: "error", message: t(locale, "apps.chain.reorderFailed") });
    } finally {
      setBusy(false);
    }
  }
  function move(from: number, to: number): void {
    if (to < 0 || to >= visibleChain.length) return;
    const visibleOrder = visibleChain.map((row) => row.bot_id);
    const [moved] = visibleOrder.splice(from, 1);
    if (moved === undefined) return;
    visibleOrder.splice(to, 0, moved);
    // Refill only the visible slots so hidden rows keep their full-chain positions.
    const visibleIds = new Set(visibleChain.map((row) => row.bot_id));
    let next = 0;
    const order = chain.map((row) => (visibleIds.has(row.bot_id) ? visibleOrder[next++]! : row.bot_id));
    void save(order);
  }
  function remove(botId: string): void {
    void save(chain.map((row) => row.bot_id).filter((id) => id !== botId));
  }
  function add(botId: string): void {
    void save([...chain.map((row) => row.bot_id), botId]);
  }
  return { busy, notice, move, remove, add };
}
/**
 * The installed face's chain section — ONE control surface: the row reorder/remove
 * controls live in the table's actions column and 添加机器人 sits in the
 * section header. A member (`can_edit_chain` false) gets the same rows with the
 * controls ABSENT, not disabled. The creator face carries no chain at all —
 * the chain is what the App mounts, a fact of the install state.
 */
export function InstalledChainSection({
  locale,
  appId,
  chain,
  canEditChain,
  usableBots,
  usableBotsStatus = "ok",
  sharedBotAllowed = true,
  canManage = canEditChain,
  onRetryUsableBots,
  rpPerCredit,
  deploymentMode = "saas",
  onReordered,
}: {
  locale: SpaBoot["locale"];
  appId: string;
  chain: readonly AppChainEntry[];
  canEditChain: boolean;
  usableBots: readonly UsableBotOption[];
  usableBotsStatus?: UsableBotsStatus;
  sharedBotAllowed?: boolean;
  canManage?: boolean;
  onRetryUsableBots?: () => void;
  rpPerCredit?: number;
  deploymentMode?: SpaBoot["deploymentMode"];
  onReordered: () => Promise<unknown>;
}) {
  const isSelfHosted = deploymentMode === "self-hosted";
  const visibleChain = isSelfHosted ? chain.filter((row) => row.owned && row.scope !== "shared") : chain;
  const { busy, notice, move, remove, add } = useChainOrderEditor(locale, appId, chain, visibleChain, onReordered);
  const [addOpen, setAddOpen] = useState(false);
  const [removalId, setRemovalId] = useState<string | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const sectionTitleRef = useRef<HTMLHeadingElement>(null);
  const removalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const removalConfirmedRef = useRef(false);
  const mountedIds = new Set(chain.map((row) => row.bot_id));
  const removal = removalId === null ? null : (visibleChain.find((row) => row.bot_id === removalId) ?? null);
  const rowGrid = canEditChain
    ? isSelfHosted
      ? "grid min-w-[30rem] grid-cols-[minmax(0,1fr)_9rem_auto]"
      : "grid min-w-[30rem] grid-cols-[minmax(0,1fr)_9rem_7rem_auto]"
    : isSelfHosted
      ? "grid min-w-[30rem] grid-cols-[minmax(0,1fr)_9rem]"
      : "grid min-w-[30rem] grid-cols-[minmax(0,1fr)_9rem_7rem]";
  return (
    <section
      data-slot="installed-chain"
      className="flex flex-col gap-3 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4"
    >
      <div className="relative flex flex-wrap items-start justify-between gap-x-3.5 gap-y-2">
        <div className="flex flex-col gap-1">
          <h2
            ref={sectionTitleRef}
            tabIndex={-1}
            className="text-(length:--typo-heading-16-size) leading-(--typo-heading-16-line) tracking-(--typo-heading-16-tracking) font-(weight:--typo-heading-16-weight) text-(--text-primary) focus:outline-none"
          >
            {t(locale, "appDetail.installed.chainTitle")}
          </h2>
          <p className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
            {t(locale, "apps.chain.copy")}
          </p>
        </div>
        {canEditChain ? (
          <div className="ml-auto flex justify-end">
            <Button
              ref={addButtonRef}
              data-slot="app-chain-add"
              type="button"
              disabled={busy}
              onClick={() => {
                if (busy) return;
                setAddOpen(true);
              }}
            >
              {t(locale, "appDetail.installed.addBot")}
            </Button>
          </div>
        ) : null}
      </div>
      <NoticeRegion notice={notice} />
      {visibleChain.length === 0 ? (
        <div>
          <StatusBadge tone="warn" strength="soft">{t(locale, "apps.chain.empty")}</StatusBadge>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <div
            data-slot="installed-chain-header"
            className={`grid ${rowGrid} items-center gap-3 border-b border-(--border-subtle) px-3 py-2 font-mono text-xs text-(--text-muted)`}
          >
            <span>{t(locale, "apps.chain.columnBot")}</span>
            <span>{t(locale, "apps.chain.columnProvider")}</span>
            {!isSelfHosted ? (
              <span className="text-right">{t(locale, "credits.usedThisMonthColumn")}</span>
            ) : null}
            {canEditChain ? <span aria-hidden="true" /> : null}
          </div>
          <ul>
            {visibleChain.map((row, index) => {
              const href = `${apiBase()}/bots/${encodeURIComponent(row.bot_id)}`;
              const multiplier = !row.available ? 1 : effectiveMultiplier(row.scope, row.multiplier);
              const ceiling = row.owned
                ? t(locale, "credits.unboundedOwn")
                : row.effective_monthly_rp === null
                  ? t(locale, "credits.unbounded")
                  : creditAmount(row.effective_monthly_rp, rpPerCredit);
              return (
                <li key={`${row.position}:${row.bot_id}`} className="min-w-[30rem] border-b border-(--border-subtle) last:border-b-0">
                  <details className="group">
                    <summary
                      className={`grid ${rowGrid} cursor-pointer list-none items-center gap-3 px-3 py-2.5 transition-colors hover:bg-(--surface-inset) [&::-webkit-details-marker]:hidden`}
                    >
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <ChevronRight
                          aria-hidden="true"
                          className="size-4 shrink-0 text-(--text-faint) transition-transform group-open:rotate-90"
                        />
                        <a
                          className="text-sm font-medium text-(--text-primary) no-underline hover:underline"
                          href={href}
                          onClick={(event) => spaClick(href, event)}
                        >
                          {row.name}
                        </a>
                        {row.archived ? (
                          <span className="text-xs text-(--tone-warn-fg)">{t(locale, "appDetail.installed.archivedSkipped")}</span>
                        ) : row.available ? null : (
                          <span className="text-xs text-(--tone-warn-fg)">{t(locale, "apps.chain.rowUnavailable")}</span>
                        )}
                      </span>
                      <span className="truncate text-xs text-(--text-muted)">{row.provider_workspace}</span>
                      {!isSelfHosted ? (
                        <span className="text-right font-mono text-xs text-(--text-primary) tabular-nums">
                          {creditAmount(row.month_used_rp, rpPerCredit)}
                          <span className="sr-only"> {t(locale, "credits.unit")}</span>
                        </span>
                      ) : null}
                      {canEditChain ? (
                        <span className="flex items-center gap-1" onClick={(event) => event.preventDefault()}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={busy || index === 0}
                            aria-label={t(locale, "apps.chain.moveUp", { bot: row.name })}
                            onClick={() => move(index, index - 1)}
                          >
                            <ArrowUp aria-hidden="true" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={busy || index === visibleChain.length - 1}
                            aria-label={t(locale, "apps.chain.moveDown", { bot: row.name })}
                            onClick={() => move(index, index + 1)}
                          >
                            <ArrowDown aria-hidden="true" />
                          </Button>
                          <Button
                            type="button"
                            variant="destructive"
                            size="icon-xs"
                            disabled={busy}
                            aria-label={t(locale, "apps.chain.removeBot", { bot: row.name })}
                            onClick={(event) => {
                              if (busy) return;
                              removalTriggerRef.current = event.currentTarget;
                              removalConfirmedRef.current = false;
                              setRemovalId(row.bot_id);
                            }}
                          >
                            <X aria-hidden="true" />
                          </Button>
                        </span>
                      ) : null}
                    </summary>
                    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 border-t border-(--border-subtle) px-3 pt-2.5 pb-3 pl-9 text-xs">
                      <dt className="text-(--text-muted)">{t(locale, "apps.chain.columnPosition")}</dt>
                      <dd className="font-mono tabular-nums">{row.position}</dd>
                      <dt className="text-(--text-muted)">{t(locale, "apps.chain.detailBotId")}</dt>
                      <dd className="break-all font-mono text-(--text-muted)">{row.bot_id}</dd>
                      {row.description === null || row.description === "" ? null : (
                        <>
                          <dt className="text-(--text-muted)">{t(locale, "apps.chain.detailDescription")}</dt>
                          <dd className="text-(--text-secondary)">{row.description}</dd>
                        </>
                      )}
                      <dt className="text-(--text-muted)">{t(locale, "apps.chain.detailOrigin")}</dt>
                      <dd>{t(locale, row.owned ? "apps.chain.tagMine" : "apps.chain.tagShared")}</dd>
                      <dt className="text-(--text-muted)">{t(locale, "settings.defaultChain")}</dt>
                      <dd className="font-mono text-(--text-muted)">{row.default_chain ?? "—"}</dd>
                      <dt className="text-(--text-muted)">{t(locale, "apps.chain.columnMultiplier")}</dt>
                      <dd className="font-mono tabular-nums">×{multiplier}</dd>
                      {!isSelfHosted ? (
                        <>
                          <dt className="text-(--text-muted)">{t(locale, "apps.chain.detailCeiling")}</dt>
                          <dd className="font-mono tabular-nums">{ceiling}</dd>
                        </>
                      ) : null}
                    </dl>
                  </details>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {canEditChain ? (
        <>
          <AddBotDialog
            locale={locale}
            open={addOpen}
            onOpenChange={setAddOpen}
            bots={usableBots}
            mountedIds={mountedIds}
            status={usableBotsStatus}
            sharedBotAllowed={isSelfHosted || sharedBotAllowed}
            canManage={canManage}
            busy={busy}
            returnFocusRef={addButtonRef}
            returnFallbackRef={sectionTitleRef}
            onRetry={onRetryUsableBots}
            onAdd={add}
          />
          <Dialog
            open={removal !== null}
            onOpenChange={(open) => {
              if (!open) setRemovalId(null);
            }}
          >
            <DialogContent
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                const trigger = removalTriggerRef.current;
                const unwritten =
                  !removalConfirmedRef.current &&
                  trigger !== null &&
                  trigger.isConnected &&
                  !trigger.disabled;
                // An unwritten dismissal returns to the row control; a confirmed
                // removal (or a vanished/disabled trigger) falls back to the
                // stable section title.
                if (unwritten) trigger.focus();
                else sectionTitleRef.current?.focus();
                removalTriggerRef.current = null;
                removalConfirmedRef.current = false;
              }}
            >
              {removal === null ? null : (
                <>
                  <DialogHeader>
                    <DialogTitle>{t(locale, "appDetail.installed.removeTitle")}</DialogTitle>
                    <DialogDescription>
                      {t(locale, "appDetail.installed.removeBody", { bot: removal.name })}
                      {chain.length === 1 ? (
                        <span className="mt-2 flex items-start gap-2 text-(--tone-warn-fg)">
                          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                          <span>{t(locale, "appDetail.installed.removeWarn")}</span>
                        </span>
                      ) : null}
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline" disabled={busy}>
                        {t(locale, "common.cancel")}
                      </Button>
                    </DialogClose>
                    <Button
                      variant="destructive"
                      disabled={busy}
                      onClick={() => {
                        if (busy) return;
                        const botId = removal.bot_id;
                        removalConfirmedRef.current = true;
                        setRemovalId(null);
                        remove(botId);
                      }}
                    >
                      {t(locale, "appDetail.installed.removeConfirm")}
                    </Button>
                  </DialogFooter>
                </>
              )}
            </DialogContent>
          </Dialog>
        </>
      ) : null}
    </section>
  );
}
/**
 * The page-local add-bot dialog: the fixed-App variant of the Add Repository
 * dialog. The search/list sits in the dialog flow (not a floating layer), and
 * the complete usable inventory marks already-mounted rows disabled.
 */
function AddBotDialog({
  locale,
  open,
  onOpenChange,
  bots,
  mountedIds,
  status,
  sharedBotAllowed,
  canManage,
  busy,
  returnFocusRef,
  returnFallbackRef,
  onRetry,
  onAdd,
}: {
  locale: SpaBoot["locale"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: readonly UsableBotOption[];
  mountedIds: ReadonlySet<string>;
  status: UsableBotsStatus;
  sharedBotAllowed: boolean;
  canManage: boolean;
  busy: boolean;
  returnFocusRef: { current: HTMLButtonElement | null };
  returnFallbackRef: { current: HTMLHeadingElement | null };
  onRetry?: () => void;
  onAdd: (botId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [listOpen, setListOpen] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedId(null);
    setActiveIndex(-1);
    setListOpen(true);
  }, [open]);

  // A pointer-down outside the combobox collapses the list, exactly like the
  // add-repository popover; the footer and close affordances end the dialog.
  useEffect(() => {
    if (!open || !listOpen) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Element | null;
      if (rootRef.current?.contains(target)) return;
      if (target?.closest('[data-slot="dialog-footer"], [data-slot="dialog-close"]')) return;
      setListOpen(false);
      setActiveIndex(-1);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, listOpen]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return bots;
    return bots.filter((bot) =>
      `${bot.name} ${bot.provider} ${bot.id}`.toLowerCase().includes(needle),
    );
  }, [bots, query]);
  const enabled = matches.filter((bot) => !mountedIds.has(bot.id));
  const activeBotId = activeIndex >= 0 ? enabled[activeIndex]?.id : undefined;
  const mountedCount = bots.filter((bot) => mountedIds.has(bot.id)).length;
  const selectedBot = selectedId === null ? undefined : enabled.find((bot) => bot.id === selectedId);

  // A query that hides the selected bot drops the selection: Add can never
  // submit a row the user cannot see.
  useEffect(() => {
    if (selectedId !== null && !matches.some((bot) => bot.id === selectedId)) setSelectedId(null);
  }, [matches, selectedId]);

  useEffect(() => {
    if (!listOpen || activeBotId === undefined) return;
    document.getElementById(`${listId}-option-${activeBotId}`)?.scrollIntoView({ block: "nearest" });
  }, [activeBotId, listId, listOpen]);

  const head =
    status === "ok"
      ? query.trim() === ""
        ? t(locale, "appDetail.installed.listCount", { count: matches.length, mounted: mountedCount })
        : t(locale, "appDetail.installed.listMatch", { count: matches.length })
      : t(locale, "appDetail.installed.listLabel");

  function toggleList(button: HTMLButtonElement): void {
    const next = !listOpen;
    setListOpen(next);
    if (next) inputRef.current?.focus();
    else button.focus();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="overflow-y-auto"
        style={{ maxHeight: "calc(100svh - var(--spacing-8))" }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (!listOpen) return;
          event.preventDefault();
          setListOpen(false);
          setActiveIndex(-1);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // A confirmed add starts a chain PATCH that disables its own
          // trigger; the section title stays a usable target.
          const trigger = returnFocusRef.current;
          if (trigger !== null && !trigger.disabled) trigger.focus();
          else returnFallbackRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(locale, "appDetail.installed.addDialogTitle")}</DialogTitle>
          <DialogDescription>{t(locale, "appDetail.installed.addDialogDescription")}</DialogDescription>
        </DialogHeader>
        <div ref={rootRef} className="flex flex-col gap-2" data-slot="bot-combobox">
          <div className="flex h-(--field-height) items-center gap-2 rounded-sm border border-(--field-border) bg-(--field-bg) px-3 focus-within:border-(--focus-ring) focus-within:ring-2 focus-within:ring-(--focus-ring)">
            <Search className="size-4 shrink-0 text-(--text-faint)" aria-hidden="true" />
            <input
              ref={inputRef}
              data-slot="bot-search"
              type="text"
              autoComplete="off"
              role="combobox"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={listOpen}
              aria-controls={listOpen ? listId : undefined}
              aria-activedescendant={
                listOpen && activeBotId !== undefined ? `${listId}-option-${activeBotId}` : undefined
              }
              aria-label={t(locale, "appDetail.installed.searchLabel")}
              placeholder={t(locale, "appDetail.installed.searchPlaceholder")}
              value={query}
              className="min-w-0 flex-1 border-0 bg-transparent text-sm text-(--field-fg) outline-none placeholder:text-(--field-placeholder)"
              onFocus={() => setListOpen(true)}
              onClick={() => setListOpen(true)}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(-1);
                setListOpen(true);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setListOpen(true);
                  if (enabled.length === 0) return;
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  setActiveIndex((index) =>
                    index < 0
                      ? step === 1
                        ? 0
                        : enabled.length - 1
                      : (index + step + enabled.length) % enabled.length,
                  );
                  return;
                }
                if (event.key !== "Enter") return;
                if (!listOpen) {
                  event.preventDefault();
                  setListOpen(true);
                  return;
                }
                if (busy) return;
                const bot = enabled[activeIndex];
                if (bot === undefined) return;
                event.preventDefault();
                setSelectedId(bot.id);
                setActiveIndex(-1);
              }}
            />
            {query.length === 0 ? null : (
              <button
                type="button"
                aria-label={t(locale, "appDetail.installed.clearSearch")}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm bg-(--surface-inset) text-(--text-muted) hover:text-(--text-primary)"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setQuery("");
                  setActiveIndex(-1);
                  setListOpen(true);
                  inputRef.current?.focus();
                }}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
            {/* Native button activation supplies Enter/Space; a hand-written
                key handler would toggle again on long-press key auto-repeat. */}
            <button
              type="button"
              aria-label={t(locale, "appDetail.installed.toggleList")}
              aria-expanded={listOpen}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm bg-transparent text-(--text-muted) hover:text-(--text-primary)"
              onClick={(event) => toggleList(event.currentTarget)}
            >
              <ChevronDown
                className={`size-3.5 transition-transform duration-(--duration-fast) ease-(--ease-out) ${listOpen ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            </button>
          </div>

          {listOpen ? (
            <div
              id={listId}
              data-slot="bot-combobox-popover"
              role="listbox"
              aria-label={t(locale, "appDetail.installed.listLabel")}
              className="flex max-h-[19rem] flex-col overflow-hidden rounded-sm border border-(--border-default) bg-(--surface-raised) shadow-(--shadow-pop)"
            >
              <div className="flex items-center justify-between gap-2 border-b border-(--border-subtle) px-3 py-2 text-xs text-(--text-muted)">
                <span className="tabular-nums">{head}</span>
                <span>{t(locale, "appDetail.installed.listHint")}</span>
              </div>
              <div className="overflow-y-auto p-1" aria-busy={status === "loading"}>
                {status === "loading" ? (
                  <p className="p-4 text-sm text-muted-foreground">{t(locale, "common.loading")}</p>
                ) : status === "error" ? (
                  <div className="flex flex-col items-start gap-2 p-4">
                    <p className="text-sm text-muted-foreground">
                      {t(locale, "appDetail.installed.mountableFailed")}
                    </p>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        inputRef.current?.focus();
                        onRetry?.();
                      }}
                    >
                      {t(locale, "common.retry")}
                    </Button>
                  </div>
                ) : bots.length === 0 ? (
                  <p className="p-4 text-sm text-muted-foreground">
                    {t(locale, "appDetail.installed.noMountable")}
                  </p>
                ) : matches.length === 0 ? (
                  <p className="p-4 text-sm text-muted-foreground">
                    {t(locale, "appDetail.installed.noResult", { query: query.trim() })}
                  </p>
                ) : (
                  matches.map((bot) => {
                    const mounted = mountedIds.has(bot.id);
                    const selected = selectedId === bot.id;
                    return (
                      <button
                        key={bot.id}
                        id={`${listId}-option-${bot.id}`}
                        type="button"
                        role="option"
                        data-slot="bot-option"
                        data-bot-id={bot.id}
                        data-mounted={String(mounted)}
                        aria-selected={selected}
                        aria-disabled={mounted || busy || undefined}
                        disabled={mounted || busy}
                        className={`flex w-full items-center justify-between gap-2 rounded-sm px-3 py-2 text-left transition-colors duration-(--duration-fast) ease-(--ease-out) disabled:cursor-not-allowed disabled:opacity-60 ${
                          selected
                            ? "border border-(--tone-accent-border) bg-(--tone-accent-bg)"
                            : activeBotId === bot.id
                              ? "border border-(--border-strong) bg-(--surface-inset)"
                              : "border border-transparent bg-transparent hover:bg-(--surface-inset)"
                        }`}
                        onClick={() => {
                          if (mounted || busy) return;
                          setSelectedId(bot.id);
                          setActiveIndex(-1);
                        }}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span className="text-sm font-medium text-(--text-primary) [overflow-wrap:anywhere]">
                            {bot.name}
                          </span>
                          <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {t(locale, "apps.chain.columnProvider")} · {bot.provider}
                          </span>
                          <span className="font-mono text-xs break-all text-muted-foreground">
                            {bot.id}
                          </span>
                        </span>
                        {mounted ? (
                          <StatusBadge tone="neutral" strength="soft">{t(locale, "appDetail.installed.mounted")}</StatusBadge>
                        ) : (
                          <span
                            aria-hidden="true"
                            className={`inline-flex size-4 shrink-0 items-center justify-center rounded-full ${
                              selected
                                ? "border border-(--tone-accent-solid) bg-(--tone-accent-solid) text-(--on-brand)"
                                : "border border-(--border-strong) bg-transparent"
                            }`}
                          >
                            {selected ? <Check className="size-2.5" strokeWidth={3} /> : null}
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}
        </div>
        {sharedBotAllowed ? null : (
          <div
            data-slot="add-bot-free-note"
            role="note"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-(--tone-neutral-border) bg-(--tone-neutral-bg) px-3 py-2"
          >
            <span className="text-xs text-muted-foreground">
              {t(locale, "bots.sharedFree.upgradeBody")}
            </span>
            {canManage ? (
              <a
                href={`${apiBase()}/settings?tab=plan-usage`}
                onClick={(event) => spaClick(`${apiBase()}/settings?tab=plan-usage`, event)}
                className="text-xs font-medium text-(--focus-ring) hover:underline"
              >
                {t(locale, "bots.sharedFree.upgradeAction")}
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">
                {t(locale, "bots.sharedFree.memberHint")}
              </span>
            )}
          </div>
        )}
        <DialogFooter className="border-t border-(--border-subtle) pt-3">
          <DialogClose asChild>
            <Button variant="outline" size="sm">
              {t(locale, "common.cancel")}
            </Button>
          </DialogClose>
          <Button
            size="sm"
            disabled={selectedBot === undefined || status !== "ok" || busy}
            onClick={() => {
              if (selectedBot === undefined || busy) return;
              onAdd(selectedBot.id);
              onOpenChange(false);
            }}
          >
            {t(locale, "appDetail.installed.confirmAdd")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
/**
 * The installed face: an App opened from 已安装的应用 is a mount, not a
 * creation. Read-only identity header (name, creator, GitHub App ID — each
 * once), the mount metric band, the install/bind block and the workspace's
 * chain with ONE control surface. No credentials, no share, no delete, no
 * metadata refresh, no delivery, no tab bar, and no installation roster — the
 * table and its cross-workspace count stay on the creator face. A member gets
 * the same rows with every control absent.
 */
export function InstalledAppFace({
  locale,
  appId,
  payload,
  notice,
  usableBots = [],
  usableBotsStatus = "ok",
  sharedBotAllowed = true,
  onRetryUsableBots,
  deploymentMode = "saas",
  onReload,
}: {
  locale: SpaBoot["locale"];
  appId: string;
  payload: SettingsPayload;
  notice: { kind: NoticeKind; message: string } | null;
  usableBots?: UsableBotOption[];
  usableBotsStatus?: UsableBotsStatus;
  sharedBotAllowed?: boolean;
  onRetryUsableBots?: () => void;
  deploymentMode?: SpaBoot["deploymentMode"];
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
}) {
  const pill = appStatusPill(locale, payload.app);
  const chain = payload.chain ?? [];
  const isSelfHosted = deploymentMode === "self-hosted";
  const visibleChain = isSelfHosted ? chain.filter((row) => row.owned && row.scope !== "shared") : chain;
  const installations = payload.installations ?? [];
  const description = sanitizeAppDescription(payload.app.github_description);
  const monthSpendRp = visibleChain.reduce((sum, row) => sum + row.month_used_rp, 0);
  const monthValue =
    visibleChain.length === 0
      ? t(locale, "bots.monthNone")
      : formatCredits(monthSpendRp, payload.rp_per_credit);
  const metrics: Metric[] = [
    { key: t(locale, "appDetail.installed.metricMounted"), value: visibleChain.length },
    ...(isSelfHosted
      ? []
      : [
          {
            key: t(locale, "appDetail.installed.metricSpend"),
            value: monthValue,
          },
        ]),
  ];
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={appDisplayName(payload.app)}
        description={
          <>
            {t(locale, "apps.by", { login: payload.app.created_by ?? "—" })}
            {payload.app.github_app_id === null ? null : (
              <>
                {" · "}
                {t(locale, "appDetail.credentialsAppId")}{" "}
                <span className="font-mono tabular-nums">{payload.app.github_app_id}</span>
              </>
            )}
            {description === null ? null : (
              <span className="mt-1 block text-sm text-(--text-secondary)">{description}</span>
            )}
          </>
        }
        actions={
          <span className="flex items-center gap-2">
            <span className="font-mono text-xs text-(--text-faint)">{t(locale, "apps.origin.installed")}</span>
            <StatusBadge tone={pill.tone} strength="soft">{pill.label}</StatusBadge>
          </span>
        }
        metrics={<MetricBand metrics={metrics} />}
      />
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      {payload.blocked && payload.blocked_reason ? (
        <PageNotice kind="warn" message={t(locale, BLOCKED_REASON_KEYS[payload.blocked_reason])} />
      ) : null}
      <AppInstallHealthSlots
        locale={locale}
        installation={"installation" in payload ? payload.installation : null}
        status={payload.app.status}
        reviewEnabled={"review_enabled" in payload.app ? payload.app.review_enabled ?? true : true}
        mountedCount={visibleChain.length}
      />
      {payload.can_manage && !payload.blocked && payload.installation !== null &&
      payload.app.github_app_id !== null ? (
        // A bound installation is not a confirmed one: the setup read decides
        // whether this CTA appears, and a failed read offers only a retry.
        <Suspense fallback={<PageSkeleton locale={locale} kind="forms" />}>
          <ContinueInstallationCta
            locale={locale}
            base={apiBase()}
            githubAppId={payload.app.github_app_id}
          />
        </Suspense>
      ) : null}
      {payload.can_manage && !payload.blocked ? (
        <div className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-2 [&>section]:border-b-0">
          <AppInstallSection
            locale={locale}
            app={payload.app}
            installation={payload.installation}
            blocked={payload.blocked}
            showIdentity={false}
          />
        </div>
      ) : null}
      {installations.length > 0 ? (
        // The consumer's own attached accounts: this workspace's roster, never
        // another workspace's name or id.
        <FlowSection
          title={t(locale, "settings.installations")}
          subtitle={t(
            locale,
            installations.length === 1
              ? "settings.installationsCountOne"
              : "settings.installationsCount",
            { count: installations.length },
          )}
          className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4 first:pt-4 last:pb-4"
        >
          <InsetWell as="ul" variant="list" data-slot="installed-roster">
            {installations.map((row) => (
              <InsetWellRow
                as="li"
                density="compact"
                key={row.installation_id}
                data-installation-id={String(row.installation_id)}
                className="flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <span className="font-medium text-(--text-primary)">{row.account_login ?? t(locale, "common.time.unknown")}</span>
                <span className="font-mono text-xs text-(--text-muted) tabular-nums">
                  {row.installation_id}
                </span>
              </InsetWellRow>
            ))}
          </InsetWell>
        </FlowSection>
      ) : null}
      <InstalledChainSection
        locale={locale}
        appId={appId}
        chain={chain}
        canEditChain={payload.can_edit_chain}
        usableBots={usableBots}
        usableBotsStatus={usableBotsStatus}
        sharedBotAllowed={sharedBotAllowed}
        canManage={payload.can_manage}
        onRetryUsableBots={onRetryUsableBots}
        rpPerCredit={payload.rp_per_credit}
        deploymentMode={deploymentMode}
        onReordered={() => onReload({ background: true })}
      />
    </div>
  );
}
const BLOCKED_REASON_KEYS = {
  bot_not_shared: "appDetail.blockedBotNotShared",
} as const satisfies Record<BlockedReason, string>;
/**
 * Installation status (the bound installation fact the payload carries) and
 * runtime health (App status plus the mounted chain) are separate slots so the
 * two facts never read as one badge.
 */
function AppInstallHealthSlots({
  locale,
  installation,
  status,
  reviewEnabled,
  mountedCount,
}: {
  locale: SpaBoot["locale"];
  installation: BoundInstallation | null;
  status: string | null;
  reviewEnabled?: boolean | number;
  mountedCount: number;
}) {
  const installLabel = !installation
    ? tc(locale, "apps.installState.notInstalled")
    : installation.removed
      ? tc(locale, "apps.installState.removed")
      : tc(locale, "apps.installState.installed");
  const healthLabel = [
    appStatusPill(locale, { status, review_enabled: reviewEnabled }).label,
    tc(locale, mountedCount === 1 ? "apps.health.mountedBotsOne" : "apps.health.mountedBots", {
      count: mountedCount,
    }),
  ].join(" · ");
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <section
        data-slot="app-install-status"
        className="flex min-w-0 flex-col gap-1 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4"
      >
        <h2 className="text-xs font-medium text-(--text-faint)">{tc(locale, "apps.installStatus")}</h2>
        <p className="text-sm font-medium text-(--text-primary)">{installLabel}</p>
      </section>
      <section
        data-slot="app-runtime-health"
        className="flex min-w-0 flex-col gap-1 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4"
      >
        <h2 className="text-xs font-medium text-(--text-faint)">{tc(locale, "apps.runtimeHealth")}</h2>
        <p className="font-mono text-xs text-(--text-secondary) tabular-nums">{healthLabel}</p>
      </section>
    </div>
  );
}
/**
 * The identity header both detail pages render: the GitHub display name (D6
 * fallback chain), the creator, the status pill and the four figures the
 * manager payload proves. The route `appId` stays the address, never the
 * visible identity.
 */
export function TargetHeader({
  locale,
  payload,
  deploymentMode = "saas",
}: {
  locale: SpaBoot["locale"];
  appId: string;
  payload: SettingsPayload;
  deploymentMode?: SpaBoot["deploymentMode"];
}) {
  const pill = appStatusPill(locale, payload.app);
  const blockedMessage =
    payload.blocked && payload.blocked_reason
      ? t(locale, BLOCKED_REASON_KEYS[payload.blocked_reason])
      : null;
  const chain = payload.chain ?? [];
  const visibleChain = deploymentMode === "self-hosted" ? chain.filter((row) => row.owned && row.scope !== "shared") : chain;
  const metrics: Metric[] = payload.can_manage && !payload.blocked
    ? [
        { key: t(locale, "settings.installations"), value: payload.installations.length },
        { key: t(locale, "appDetail.metricMountedBots"), value: mountedBotCount(visibleChain) },
      ]
    : [];
  return (
    <>
      <PageHeader
        title={appDisplayName(payload.app)}
        description={t(locale, "apps.by", { login: payload.app.created_by ?? "—" })}
        actions={<StatusBadge tone={pill.tone} strength="soft">{pill.label}</StatusBadge>}
        metrics={<MetricBand metrics={metrics} />}
      />
      {blockedMessage ? <PageNotice kind="warn" message={blockedMessage} /> : null}
      <AppInstallHealthSlots
        locale={locale}
        installation={"installation" in payload ? payload.installation : null}
        status={payload.app.status}
        reviewEnabled={"review_enabled" in payload.app ? payload.app.review_enabled ?? true : true}
        mountedCount={mountedBotCount(visibleChain)}
      />
    </>
  );
}
function TargetOpsZone({
  locale,
  payload,
  onReload,
}: {
  locale: SpaBoot["locale"];
  payload: TargetSettingsPayload;
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
}) {
  const appPath = `${apiBase()}/apps/${payload.app.github_app_id}`;
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  async function onConfirm(): Promise<void> {
    if (!pending || busy) return;
    const action = pending;
    setBusy(true);
    try {
      setNotice(
        action.kind === "delete"
          ? await postPinnedOutcome(`${appPath}/delete`, {}, locale, () => onReload({ background: true }), {
              successMessage: t(locale, "settings.deleteSuccess"),
              refetch: false,
            })
          : await postPinnedOutcome(`${appPath}/${action.kind}`, {}, locale, () =>
              onReload({ background: true }),
            ),
      );
    } finally {
      setBusy(false);
      setPending(null);
    }
  }
  const confirmCopy = pendingConfirmCopy(locale, appDisplayName(payload.app), pending);
  return (
    <>
      <OpsSection
        locale={locale}
        payload={payload}
        onPending={setPending}
        notice={notice}
        botWritable={!payload.blocked && payload.can_configure_bot === true}
        targetOwned={false}
      />
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
      >
        <DialogContent>
          {pending && confirmCopy ? (
            <>
              <DialogHeader>
                <DialogTitle>{confirmCopy.title}</DialogTitle>
                <DialogDescription>{confirmCopy.body}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline" disabled={busy}>
                    {t(locale, "common.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  variant={confirmCopy.destructive ? "destructive" : "default"}
                  disabled={busy}
                  onClick={() => void onConfirm()}
                >
                  {confirmCopy.action}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
/**
 * The App detail face — pure `t()` + data rendering, no window/router access,
 * so tests can static-render it. A valid `from` param wins over the served
 * `viewer_relation`; the installed face (a mount: read-only identity, metric
 * band, install/bind, one chain control surface, no tab bar) renders for every
 * role, with controls absent for members. Otherwise a non-manager gets the D4
 * identity card and a manager gets the creator face: 应用设置 (the merged
 * GitHub App + credentials section, the ops block, the share switch),
 * 投递状态 and 已安装 — no bots tab, no repository block, no 24h figure.
 */
export function AppDetailView({
  locale,
  appId,
  payload,
  notice,
  search,
  from = null,
  usableBots = [],
  usableBotsStatus = "ok",
  sharedBotAllowed = true,
  onRetryUsableBots,
  deploymentMode = "saas",
  onReload,
  onSearch,
}: {
  locale: SpaBoot["locale"];
  appId: string;
  payload: SettingsPayload;
  notice: { kind: NoticeKind; message: string } | null;
  search: AppDetailSearch;
  from?: AppDetailFrom | null;
  usableBots?: UsableBotOption[];
  usableBotsStatus?: UsableBotsStatus;
  sharedBotAllowed?: boolean;
  onRetryUsableBots?: () => void;
  deploymentMode?: SpaBoot["deploymentMode"];
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
  onSearch: (next: AppDetailSearch) => void;
}) {
  const isActivated = useActivatedTabs(search.tab);
  if (appDetailFace(payload.viewer_relation, from) === "installed") {
    return (
      <InstalledAppFace
        locale={locale}
        appId={appId}
        payload={payload}
        notice={notice}
        usableBots={usableBots}
        usableBotsStatus={usableBotsStatus}
        sharedBotAllowed={sharedBotAllowed}
        onRetryUsableBots={onRetryUsableBots}
        deploymentMode={deploymentMode}
        onReload={onReload}
      />
    );
  }
  if (!payload.can_manage) {
    return (
      <div className="flex flex-col gap-6">
        <TargetHeader
          locale={locale}
          appId={appId}
          payload={payload}
          deploymentMode={deploymentMode}
        />
        {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
        <SettingsView locale={locale} payload={payload} />
      </div>
    );
  }
  const opsPayload = payload.blocked ? (hasTargetFacts(payload) ? payload : null) : payload;
  const bot = payload.blocked ? null : payload;
  function onTabChange(next: string): void {
    if (next !== "settings" && next !== "delivery" && next !== "installations") return;
    onSearch({ ...search, tab: next });
  }
  return (
    <div className="flex flex-col gap-6">
      <TargetHeader
        locale={locale}
        appId={appId}
        payload={payload}
        deploymentMode={deploymentMode}
      />
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      <Tabs value={search.tab} onValueChange={onTabChange} className="gap-(--spacing-4)">
        <div className="relative w-full min-w-0">
          <TabsList
            variant="line"
            className="group-data-[orientation=horizontal]/tabs:h-(--tab-h) w-full min-w-0 justify-start gap-4 overflow-x-auto border-b border-(--border-subtle) p-0"
          >
            <TabsTrigger value="settings">{t(locale, "appDetail.tabSettings")}</TabsTrigger>
            <TabsTrigger value="delivery">{t(locale, "appDetail.tabDelivery")}</TabsTrigger>
            <TabsTrigger value="installations">{t(locale, "appDetail.tabInstallations")}</TabsTrigger>
          </TabsList>
          <div
            data-slot="tabs-scroll-cue"
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-(--spacing-8) bg-linear-to-r from-transparent to-(--surface-page) sm:hidden"
          />
        </div>
        <TabsContent value="settings" forceMount>
          <div className="flex flex-col gap-4">
            {payload.blocked ? null : (
              <div className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-2 [&>section]:border-b-0 [&_section]:border-b-0">
                <AppInfoSection
                  locale={locale}
                  app={{
                    ...payload.app,
                    github_description: sanitizeAppDescription(payload.app.github_description),
                  }}
                  workspaceId={payload.workspace_id}
                  canManage={true}
                  onReload={onReload}
                  credentialsSlot={
                    <AppCredentialsTable
                      locale={locale}
                      githubAppId={payload.client_secret_github_app_id ?? payload.app.github_app_id}
                      configured={payload.client_secret_configured === true}
                      settable={payload.client_secret_settable === true}
                      onReload={onReload}
                    />
                  }
                />
              </div>
            )}
            {opsPayload === null ? null : (
              <div className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-2 [&>section]:border-b-0">
                <TargetOpsZone locale={locale} payload={opsPayload as TargetSettingsPayload} onReload={onReload} />
              </div>
            )}
            {bot === null || bot.can_manage !== true ? null : bot.official_workspace === true ? (
              <AppShareSection locale={locale} appId={appId} app={payload.app} onReload={onReload} />
            ) : (
              <p className="py-3 text-sm text-muted-foreground" data-slot="app-share-readonly">
                {t(locale, bot.app.scope === "shared" ? "apps.shareAppOn" : "apps.shareAppOff")}
              </p>
            )}
          </div>
        </TabsContent>
        <TabsContent value="delivery" forceMount>
          {isActivated("delivery") ? (
            <div className="flex flex-col">
              {bot === null ? (
                <p className="py-3 text-sm text-muted-foreground">{t(locale, "appDetail.delivery.unavailable")}</p>
              ) : (
                <AppDeliveryTab
                  locale={locale}
                  appId={appId}
                  summary={{
                    last_webhook_at: bot.app.last_webhook_at,
                  }}
                />
              )}
            </div>
          ) : null}
        </TabsContent>
        <TabsContent value="installations" forceMount>
          {isActivated("installations") ? (
            <div className="flex flex-col gap-4">
              <div className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-2 [&>section]:border-b-0">
                <AppInstallSection
                  locale={locale}
                  app={payload.app}
                  installation={payload.installation}
                  blocked={payload.blocked}
                  showIdentity={false}
                />
              </div>
              {bot === null ? null : (
                <div className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-4 py-2 [&>section]:border-b-0">
                  <AppInstallationsSection locale={locale} installations={bot.installations} />
                </div>
              )}
            </div>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}
/**
 * "Share this app" (Task 5's second block): the one App-owned mutating
 * control the detail keeps, PATCHing `/api/apps/:appId/scope`. Sharing is an
 * App property — a shared App is installable by any workspace — never a bot
 * property, so the control lives here and nowhere on the bot page.
 *
 * The control is a switch and is non-destructive in both states: turning
 * sharing on only adds installability, so it writes at once, while turning it
 * off revokes every other workspace's installability and confirms first. The
 * one destructive-variant button in the section is that dialog's action.
 */
export function AppShareSection({
  locale,
  appId,
  app,
  onReload,
}: {
  locale: SpaBoot["locale"];
  appId: string;
  app: { scope: "owned" | "shared" };
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
}) {
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  // The warn a landed write leaves behind until a read has seen it. It is the
  // lock as well as the copy: while it is set the switch keeps its pre-write
  // direction and refuses to act on it.
  const [stale, setStale] = useState<OpNotice | null>(null);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  // A landing — a re-read that replaced the payload — is what releases the
  // switch, and it releases it even when the landed scope reads the same,
  // because the lock means "no read has seen this write yet", not "the scope
  // changed". `appRef` is the identity read at await time: the page's reload
  // answers false both when it failed and when a newer reload superseded it, so
  // only a landing that arrives after this section's own reload started can
  // stand in for the read it did not get.
  const appRef = useRef(app);
  appRef.current = app;
  useEffect(() => setStale(null), [app]);
  async function submitScope(scope: "owned" | "shared"): Promise<void> {
    setBusy(true);
    try {
      const { status, body } = await patchJson(
        `${apiBase()}/api/apps/${encodeURIComponent(appId)}/scope`,
        { scope, ...(scope === "owned" ? { confirm: true } : {}) },
      );
      if (status < 200 || status >= 300) {
        // This route's 404/409 refusals still carry English prose and no key,
        // so the resolver's write fallback is the only copy they can render —
        // recorded in docs/specs/feature/bot-scope-and-claiming.md § Known
        // limitations.
        setNotice({ kind: "error", message: settingsErrorMessage(locale, body, "common.saveFailed") });
        return;
      }
      const saved = t(locale, scope === "shared" ? "apps.shareAppSaved" : "apps.unshareAppSaved");
      // The write landed, so the rendered state must come from a re-read: the
      // old scope is now a lie in both directions, and acting on it would send
      // the wrong transition (a second share-on instead of the revoke). The
      // baseline is taken here, after the PATCH and before this section's own
      // reload: a read that landed during the write predates it and cannot
      // vouch for it, while one that lands from here on supersedes the reload
      // and carries the post-write truth.
      const beforeRead = appRef.current;
      if (!(await onReload({ background: true }))) {
        // No landing since this read started: the reload genuinely failed, so
        // the switch keeps its pre-write direction and stays locked.
        if (appRef.current === beforeRead) {
          setStale({ kind: "warn", message: `${saved} ${t(locale, "bots.staleAfterSave")}` });
          return;
        }
      }
      setNotice({ kind: "success", message: saved });
    } catch {
      setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
    } finally {
      setBusy(false);
      setPending(false);
    }
  }
  const sharing = app.scope === "shared";
  return (
    <FlowSection
      title={t(locale, "bots.fieldSharing")}
      className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4 first:pt-4 last:pb-4"
    >
      <div className="flex flex-col gap-2" data-slot="app-share">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <StatusBadge tone={sharing ? "accent" : "neutral"} strength="soft">
              {t(locale, sharing ? "apps.shareAppStateOn" : "apps.shareAppStateOff")}
            </StatusBadge>
            <span className="text-sm text-(--text-muted)">
              {t(locale, sharing ? "apps.shareAppOnBody" : "apps.shareAppOffBody")}
            </span>
          </div>
          <Button
            type="button"
            role="switch"
            aria-checked={sharing}
            variant={sharing ? "destructive" : "secondary"}
            disabled={busy || stale !== null}
            onClick={() => {
              if (busy || stale !== null) return;
              if (sharing) setPending(true);
              else void submitScope("shared");
            }}
          >
            {t(locale, sharing ? "apps.shareAppStop" : "apps.shareAppSwitch")}
          </Button>
        </div>
        <NoticeRegion notice={stale ?? notice} />
      </div>
      {pending ? (
        <Dialog open onOpenChange={(open) => { if (!open) setPending(false); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t(locale, "apps.shareAppStop")}</DialogTitle>
              <DialogDescription>{t(locale, "apps.shareAppConfirmOff")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  {t(locale, "common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void submitScope("owned")}
              >
                {t(locale, "apps.shareAppStop")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </FlowSection>
  );
}
