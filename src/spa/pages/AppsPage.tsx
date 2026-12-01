import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@design-system";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { MetricBand, type Metric } from "@/components/MetricBand";
import { PageHeader } from "@/components/PageHeader";
import { fetchJson, saveDefaultApp } from "../api";
import { settingsErrorMessage } from "./SettingsPage";
import { isFreeTierPlan } from "../../dashboard/entitlement";
import type { SpaBoot } from "../boot";
import { AppAvatar } from "../components/AppAvatar";
import { appInstallHref } from "../components/AppInstallIdentity";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { deliveryOutcomeLabel } from "../delivery-outcome";
import { formatRelativeTime } from "../relative-time";
import { spaClick } from "../spa-click";
import {
  appDisplayName,
  appStatusPill,
  claimModeOf,
  formatCredits,
  parseApps,
  parseDefaultApp,
  parseUsableBots,
  reviewEnabled,
  type AppsPayload,
  type PendingBindRow,
  type ResolvedDefaultAppPayload,
  type SharedAppCard,
  type SharedBotRow,
  type UsableBotsPayload,
} from "./data";
import { usageCeilingCell } from "./credits";
import { GitHubMark } from "./LoginPage";
import { postInstallationBind } from "./SettingsPage";
import { legacyBotsTabRedirect } from "../routes";
import { requestOwnership } from "../request-ownership";
import { apiBase } from "../workspace-base";
import { effectiveMembership } from "../workspace-memberships";
/**
 * Why the create entry is unavailable for the workspace the PATH addresses,
 * recomputed per render — the once-injected `boot.canCreateApp` snapshot goes
 * stale on the first switcher navigation (pushState, no new document). The
 * addressed ref matches a membership on either identifier (id or slug).
 *
 * A resolved membership answers for itself, most specific fact first: a member
 * cannot create on ANY plan, so the role outranks the plan; an owner or admin on
 * the Free tier is refused by the plan, through the same `isFreeTierPlan` the
 * server uses, against the row's plan ID (never its display name).
 *
 * Only when no membership row answers — no ref (the legacy single-workspace
 * mount) or a ref this login no longer lists — do the boot's snapshot facts
 * speak: `workspaceRequired` (multi-workspace, no target) disables creation
 * because the deployment cannot say which workspace an App would join, and
 * otherwise the snapshot's role stands. A ref-less mount therefore keeps the
 * role copy for a Free workspace — the server refusal holds either way.
 */
export function appCreateBlockFor(
  boot: SpaBoot,
  addressedRef: string | null,
): "plan" | "role" | "workspace" | null {
  if (addressedRef !== null) {
    const membership = boot.memberships?.find(
      (m) => m.id === addressedRef || m.slug === addressedRef,
    );
    if (membership !== undefined) {
      if (membership.role === "member") return "role";
      return isFreeTierPlan(membership.planId) ? "plan" : null;
    }
  }
  if (boot.workspaceRequired === true) return "workspace";
  return boot.canCreateApp === false ? "role" : null;
}
/** The boolean spelling the create controls consume: nothing blocks creation. */
export function canCreateAppFor(boot: SpaBoot, addressedRef: string | null): boolean {
  return appCreateBlockFor(boot, addressedRef) === null;
}
/**
 * Role-only management eligibility: the plan never blocks it. Creating a
 * Review Bot and browsing/installing a shared App stay open to a Free owner or
 * admin; only creating a GitHub App carries the plan gate.
 */
export function canManageWorkspaceFor(boot: SpaBoot, addressedRef: string | null): boolean {
  const block = appCreateBlockFor(boot, addressedRef);
  return block === null || block === "plan";
}
/**
 * One Apps list read under the given base. The base is a parameter, not
 * `apiBase()` inside, so the caller decides which workspace is read — the
 * page derives it per render and a test can drive both pathnames.
 */
export async function loadApps(base: string): Promise<AppsPayload | null> {
  return parseApps(await fetchJson(`${base}/api/apps`));
}
/** One "Bots I can use" read — the server already serves the D18 ordering. */
export async function loadUsableBots(base: string): Promise<UsableBotsPayload> {
  const parsed = parseUsableBots(await fetchJson(`${base}/api/review-bots`));
  if (parsed === null) throw new Error("unreadable bot list");
  return parsed;
}
export type AppsTab = "installed" | "created";
/**
 * The write's re-resolved `default_app` block — the same shape the read
 * carries, so the selector renders the server's value (fallback included) with
 * no second read. A body this face cannot read is a failed save, never a local
 * guess. The shared parser owns the shape; this reader only unwraps the answer.
 */
function readDefaultAppAnswer(body: string): ResolvedDefaultAppPayload | null {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof answer !== "object" || answer === null || !("default_app" in answer)) return null;
  return parseDefaultApp(answer.default_app) ?? null;
}
const APP_TABS: readonly AppsTab[] = ["installed", "created"];
const NO_INSTALLED_APPS: ReadonlySet<string> = new Set();
/**
 * The eligibility set both shared-App choosers filter with: the local ids of
 * the Apps this workspace already installed (an install-state row's `bot_id` is
 * the App's own id).
 */
export function installedAppIdsOf(installed: readonly { bot_id?: string }[]): ReadonlySet<string> {
  return new Set(installed.map((app) => app.bot_id).filter((id): id is string => id !== undefined));
}
/**
 * F1/D8: an App is INSTALLED when this workspace holds an installation
 * relation to it — a live target, or a bound physical installation. Ownership
 * alone is not membership; an owned-but-uninstalled App is created-only.
 */
export function installedAppsOf(payload: AppsPayload): AppsPayload["apps"] {
  return payload.apps.filter((app) => app.installed === true);
}
/** The tab the URL names; the route's default is 已安装的应用. */
export function appsTabOf(search: string): AppsTab {
  const value = new URLSearchParams(search).get("tab");
  if (value === "installed" || value === "created") return value;
  return "installed";
}
/** F2: the real default is omitted; every other tab is spelled out. */
export function appsTabQuery(tab: AppsTab, defaultTab: AppsTab): string {
  return tab === defaultTab ? "" : `?tab=${tab}`;
}
function monthSpendCell(
  locale: SpaBoot["locale"],
  month: { used_rp: number; owned: boolean; multiplier: number | null } | null,
  quotaError: boolean,
  planRp: number | null,
  rpPerCredit?: number,
): string {
  if (month === null) return t(locale, "bots.monthNone");
  const figure = month.owned
    ? usageCeilingCell(locale, month, { owned: true, quotaError: false, ceilingRp: null, rpPerCredit })
    : usageCeilingCell(locale, month, { owned: false, quotaError, ceilingRp: planRp, rpPerCredit });
  return month.multiplier === null
    ? `${figure} · ${t(locale, "apps.chain.factorUnavailable")}`
    : figure;
}
/** The list's pending-bind flow, threaded from the stateful page. */
export type PendingBindFlow = {
  binding: boolean;
  failed: boolean;
  onBind: (row: PendingBindRow) => void;
};
export type AppsReadState =
  | { kind: "loading" }
  | { kind: "ok"; payload: AppsPayload }
  | { kind: "error"; message: string };
/** The default-App write's state, owned by the stateful page. */
export type DefaultAppWrite = {
  /** Free: the control is absent and the fixed rule is stated instead. */
  planFixed: boolean;
  saving: boolean;
  saved: boolean;
  /** The refusal's resolved copy; `settingsErrorMessage` owns what it says. */
  failure: string | null;
  onChoose: (botId: string) => void;
};
/**
 * S5/S6: the workspace default App. The caller renders it only for an
 * owner/admin — never a member — and the Free plan gets the fixed rule with no
 * control. The current mark is the payload's RESOLVED default, so the server's
 * fallback reads as current with no error state (D14/S9).
 */
export function DefaultAppSelector({
  locale,
  apps,
  defaultApp,
  write,
}: {
  locale: SpaBoot["locale"];
  apps: AppsPayload["apps"];
  defaultApp: ResolvedDefaultAppPayload | null;
  write: DefaultAppWrite;
}) {
  if (write.planFixed) {
    return (
      <p className="text-sm text-muted-foreground" data-slot="default-app-plan-fixed">
        {t(locale, "apps.defaultApp.planFixed")}
      </p>
    );
  }
  // A row the write cannot name (no App row id) is not choosable.
  const options = apps.filter(
    (app): app is AppsPayload["apps"][number] & { bot_id: string } => typeof app.bot_id === "string",
  );
  if (options.length === 0) return null;
  const first = options[0];
  if (first === undefined) return null;
  const current = options.find((app) => app.bot_id === defaultApp?.bot_id) ?? first;
  const label = t(locale, "apps.defaultApp.label");
  // No choice to make: a select with one option preselects it, so choosing it
  // never fires the write. State the rule instead of offering a dead control.
  if (options.length === 1) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-slot="default-app-single">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-sm">{appDisplayName(current)}</span>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-slot="default-app">
      <span className="text-sm font-medium">{label}</span>
      <Select value={current.bot_id} onValueChange={write.onChoose} disabled={write.saving}>
        <SelectTrigger className="min-w-56" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((app) => (
            <SelectItem key={app.bot_id} value={app.bot_id}>
              {appDisplayName(app)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {write.failure !== null ? (
        <p className="text-sm text-(--tone-warn-fg)">{write.failure}</p>
      ) : write.saved ? (
        <p className="text-sm text-muted-foreground">{t(locale, "apps.defaultApp.saved")}</p>
      ) : null}
    </div>
  );
}
export function AppsPage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const [apps, setApps] = useState<AppsReadState>({ kind: "loading" });
  const [tab, setTab] = useState<AppsTab>(() => appsTabOf(window.location.search));
  const base = apiBase();
  const addressedRef = base === "/dashboard" ? null : base.slice("/dashboard/".length);
  const createBlock = appCreateBlockFor(boot, addressedRef);
  // The plan fact comes from the membership this page acts for, through the
  // same predicate the server uses (no new boot field).
  const membership = effectiveMembership(boot, addressedRef);
  const defaultAppPlanFixed = membership !== undefined && isFreeTierPlan(membership.planId);
  const canCreate = createBlock === null;
  // Shared-App browsing/installing is role-gated only: a Free manager still
  // enters the shared catalog, just without the manifest action.
  const canBrowseShared = canManageWorkspaceFor(boot, addressedRef);
  const unavailableReason =
    createBlock === "plan"
      ? t(locale, "apps.createUnavailable.plan")
      : createBlock === "workspace"
        ? t(locale, "apps.createUnavailable.workspace")
        : t(locale, "apps.createUnavailable.role");
  const appsRequestRef = useRef(0);
  const load = useCallback(async (): Promise<void> => {
    const request = ++appsRequestRef.current;
    const addressed = base;
    setApps({ kind: "loading" });
    try {
      const parsed = await loadApps(base);
      // A late read from a previous workspace must not replace this one's list.
      if (appsRequestRef.current !== request || apiBase() !== addressed) return;
      setApps(
        parsed === null
          ? { kind: "error", message: t(locale, "common.loadFailed") }
          : { kind: "ok", payload: parsed },
      );
    } catch (err) {
      if (appsRequestRef.current !== request || apiBase() !== addressed) return;
      setApps({
        kind: "error",
        message: err instanceof Error && err.message !== "" ? err.message : t(locale, "common.loadFailed"),
      });
    }
  }, [base, locale]);
  useEffect(() => {
    void load();
  }, [load]);
  const [defaultWrite, setDefaultWrite] = useState<{ saving: boolean; saved: boolean; failure: string | null }>({
    saving: false,
    saved: false,
    failure: null,
  });
  // Monotonic request id: only the LATEST default-App write may render. A base
  // comparison alone cannot reject an A→B→A response that lands after a newer
  // A write (both were addressed to A).
  const defaultAppRequestRef = useRef(0);
  // A switch re-addresses the page: the previous workspace's feedback is not
  // this workspace's state, and any answer already in flight is stale.
  useEffect(() => {
    defaultAppRequestRef.current += 1;
    setDefaultWrite({ saving: false, saved: false, failure: null });
  }, [base]);
  const chooseDefaultApp = useCallback(
    async (botId: string): Promise<void> => {
      const request = ++defaultAppRequestRef.current;
      setDefaultWrite({ saving: true, saved: false, failure: null });
      const current = (): boolean => defaultAppRequestRef.current === request && apiBase() === base;
      try {
        const answer = await saveDefaultApp(base, botId);
        if (!current()) return;
        const resolvedDefault = answer.status === 200 ? readDefaultAppAnswer(answer.body) : null;
        if (resolvedDefault === null) {
          setDefaultWrite({
            saving: false,
            saved: false,
            failure: settingsErrorMessage(locale, answer.body, "common.saveFailed"),
          });
          return;
        }
        // The write answers the RE-RESOLVED block, fallback included: render it
        // as the server returned it instead of guessing from the chosen row.
        setApps((current) =>
          current.kind === "ok"
            ? { kind: "ok", payload: { ...current.payload, default_app: resolvedDefault } }
            : current,
        );
        setDefaultWrite({ saving: false, saved: true, failure: null });
      } catch {
        if (!current()) return;
        setDefaultWrite({ saving: false, saved: false, failure: t(locale, "common.saveFailed") });
      }
    },
    [base, locale],
  );
  const [binding, setBinding] = useState<number | null>(null);
  const [bindFailed, setBindFailed] = useState(false);
  // Monotonic bind request id, like the default-App write: an A→B→A switch
  // leaves the first A bind stale even though its base matches again.
  const [bindOwnership] = useState(requestOwnership);
  useEffect(() => {
    bindOwnership.retire();
    setBinding(null);
    setBindFailed(false);
  }, [base, bindOwnership]);
  const bindPendingInstallation = useCallback(
    async (row: PendingBindRow): Promise<void> => {
      const request = bindOwnership.begin();
      const addressed = base;
      const isCurrent = (): boolean => bindOwnership.owns(request) && apiBase() === addressed;
      setBinding(row.installation_id);
      setBindFailed(false);
      try {
        const outcome = await postInstallationBind(
          base,
          row.app_github_app_id,
          row.installation_id,
          isCurrent,
        );
        // A bind that completes after a workspace switch belongs to the
        // workspace left behind: it must not refresh (or blank) this page.
        if (!isCurrent()) return;
        if (outcome === "failed") {
          setBindFailed(true);
          return;
        }
        // "setup" and "authorize" have already navigated the caller.
        if (outcome === "bound") await load();
      } finally {
        // Only the owning request may clear busy: a stale one landing after a
        // newer bind started would re-enable the row the newer one owns.
        if (isCurrent()) setBinding(null);
      }
    },
    [base, load, bindOwnership],
  );
  const defaultTab: AppsTab = "installed";
  useEffect(() => {
    if (apps.kind !== "ok") return;
    if (legacyBotsTabRedirect(window.location.pathname, window.location.search) !== null) return;
    const raw = new URLSearchParams(window.location.search).get("tab");
    if (raw !== null && APP_TABS.includes(raw as AppsTab)) {
      setTab(raw as AppsTab);
      return;
    }
    setTab(defaultTab);
    if (raw !== null) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [apps.kind]);
  useEffect(() => {
    const onPop = () => {
      const legacy = legacyBotsTabRedirect(window.location.pathname, window.location.search);
      if (legacy !== null) {
        window.location.replace(legacy);
        return;
      }
      setTab(appsTabOf(window.location.search));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const legacyBots = legacyBotsTabRedirect(window.location.pathname, window.location.search);
  useEffect(() => {
    if (legacyBots !== null) window.location.replace(legacyBots);
  }, [legacyBots]);
  if (legacyBots !== null || apps.kind === "loading") {
    return <PageSkeleton locale={locale} kind="table" />;
  }
  function onTabChange(next: string): void {
    if (!APP_TABS.includes(next as AppsTab)) return;
    const target = next as AppsTab;
    window.history.pushState(
      null,
      "",
      `${window.location.pathname}${appsTabQuery(target, defaultTab)}`,
    );
    setTab(target);
  }
  // Fail closed only when no membership resolves at all (a boot with no
  // membership rows): the page cannot name a plan, so it offers no writable
  // control and the server refusal stays the backstop. A resolved Free row
  // states the fixed rule; a resolved paid row gets the selector.
  const defaultAppControl: DefaultAppWrite | undefined =
    membership === undefined
      ? undefined
      : {
          planFixed: defaultAppPlanFixed,
          saving: defaultWrite.saving,
          saved: defaultWrite.saved,
          failure: defaultWrite.failure,
          onChoose: (botId) => void chooseDefaultApp(botId),
        };
  return (
    <AppsView
      locale={locale}
      apps={apps}
      canCreate={canCreate}
      canBrowseShared={canBrowseShared}
      unavailableReason={unavailableReason}
      tab={tab}
      onTabChange={onTabChange}
      onRetry={() => void load()}
      defaultApp={defaultAppControl}
      pendingBind={{
        binding: binding !== null,
        failed: bindFailed,
        onBind: (row) => void bindPendingInstallation(row),
      }}
    />
  );
}
/**
 * The loaded face of the Apps page, split out of the stateful page so the
 * rendered markup — the Create action included — is assertable without a DOM
 * runner (the AppDetailShell precedent).
 */
export function AppsView({
  locale,
  state,
  payload,
  apps,
  canCreate,
  canBrowseShared = canCreate,
  unavailableReason,
  tab,
  onTabChange,
  onRetry,
  pendingBind,
  defaultApp,
}: {
  locale: SpaBoot["locale"];
  state?: "ok" | "error";
  payload?: AppsPayload | null;
  apps?: AppsReadState;
  canCreate: boolean;
  /** Role-only: may browse/install shared Apps (defaults to the create gate). */
  canBrowseShared?: boolean;
  unavailableReason: string;
  tab?: AppsTab;
  onTabChange?: (tab: string) => void;
  onRetry: () => void;
  pendingBind?: PendingBindFlow;
  /** Stateful page only; the write state it owns. */
  defaultApp?: DefaultAppWrite;
}) {
  const appsState: AppsReadState =
    apps ?? (state === "error" ? { kind: "error", message: t(locale, "common.loadFailed") } : state === "ok" && payload ? { kind: "ok", payload } : { kind: "error", message: t(locale, "common.loadFailed") });
  const loaded = appsState.kind === "ok" ? appsState.payload : null;
  const installed = loaded ? installedAppsOf(loaded) : [];
  const ownedApps = loaded?.apps.filter((app) => app.owned !== false) ?? [];
  const hasCreated = ownedApps.length > 0;
  const activeTab: AppsTab = tab ?? "installed";
  const installedAppIds: ReadonlySet<string> = installedAppIdsOf(installed);
  const createAction = (
    <CreateAppChooser
      locale={locale}
      canCreate={canCreate}
      canBrowseShared={canBrowseShared}
      reason={unavailableReason}
      sharedApps={loaded?.shared_apps ?? []}
      installedAppIds={installedAppIds}
    />
  );
  const metrics: Metric[] = loaded
    ? [
        { key: t(locale, "apps.metricApps"), value: loaded.apps.length },
        {
          key: t(locale, "apps.metricEnabled"),
          value: loaded.apps.filter((app) => app.status !== "disabled").length,
        },
        {
          key: t(locale, "apps.metricReviewOff"),
          value: loaded.apps.filter((app) => !reviewEnabled(app)).length,
        },
      ]
    : [];
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "apps.heading")}
        description={t(locale, "apps.headingDescription")}
        actions={createAction}
        metrics={<MetricBand metrics={metrics} />}
      />
      {appsState.kind === "error" ? (
        <ErrorState locale={locale} message={appsState.message} onRetry={onRetry} />
      ) : null}
      {appsState.kind === "ok" && loaded ? (
        <>
          {defaultApp !== undefined && loaded.viewer.role !== "member" ? (
            <DefaultAppSelector
              locale={locale}
              apps={loaded.apps}
              defaultApp={loaded.default_app}
              write={defaultApp}
            />
          ) : null}
          <Tabs value={activeTab} onValueChange={(next) => onTabChange?.(next)}>
            <TabsList
              variant="line"
              className="group-data-[orientation=horizontal]/tabs:h-10 w-full justify-start gap-4 border-b border-border p-0"
            >
              <TabsTrigger value="installed">{t(locale, "apps.tabInstalled")}</TabsTrigger>
              <TabsTrigger value="created">{t(locale, "apps.tabCreated")}</TabsTrigger>
            </TabsList>
            <TabsContent value="installed">
              <InstalledTab
                locale={locale}
                payload={loaded}
                installed={installed}
                quotaError={loaded.quota_error === true}
                canBrowseShared={canBrowseShared}
                pendingBind={pendingBind}
              />
            </TabsContent>
            <TabsContent value="created">
              {hasCreated ? (
                <AppsList locale={locale} payload={{ ...loaded, apps: ownedApps }} origin="created" />
              ) : (
                <EmptyState
                  icon={<GitHubMark />}
                  title={t(locale, "apps.emptyTitle")}
                  description={canCreate ? t(locale, "apps.emptyDescription") : t(locale, "apps.installed.emptyTitle")}
                />
              )}
            </TabsContent>
          </Tabs>
        </>
      ) : null}
    </div>
  );
}
function InstalledTab({
  locale,
  payload,
  installed,
  quotaError,
  canBrowseShared,
  pendingBind,
}: {
  locale: SpaBoot["locale"];
  payload: AppsPayload;
  installed: AppsPayload["apps"];
  quotaError: boolean;
  canBrowseShared: boolean;
  pendingBind?: PendingBindFlow;
}) {
  const pending = payload.pending_installations ?? [];
  if (installed.length === 0 && pending.length === 0) {
    return (
      <EmptyState
        icon={<GitHubMark />}
        title={t(locale, "apps.installed.emptyTitle")}
        description={t(locale, "apps.installed.emptyDescription")}
        action={
          canBrowseShared ? (
            <SharedAppsDialog
              locale={locale}
              sharedApps={payload.shared_apps ?? []}
              installedAppIds={NO_INSTALLED_APPS}
              trigger={<Button variant="secondary">{t(locale, "apps.installed.browseShared")}</Button>}
            />
          ) : undefined
        }
      />
    );
  }
  return (
    <InstalledTable
      locale={locale}
      payload={payload}
      installed={installed}
      quotaError={quotaError}
      pending={pending}
      pendingBind={pendingBind}
    />
  );
}
type InstalledRow =
  | { kind: "app"; app: AppsPayload["apps"][number]; pending: PendingBindRow[] }
  | { kind: "pending"; appName: string; appGithubAppId: number; pending: PendingBindRow[] };
function groupPendingByApp(pending: readonly PendingBindRow[]): InstalledRow[] {
  const groups = new Map<number, InstalledRow & { kind: "pending" }>();
  for (const row of pending) {
    const existing = groups.get(row.app_github_app_id);
    if (existing === undefined) {
      groups.set(row.app_github_app_id, {
        kind: "pending",
        appName: row.app_name,
        appGithubAppId: row.app_github_app_id,
        pending: [row],
      });
    } else {
      existing.pending.push(row);
    }
  }
  return [...groups.values()];
}
function InstalledTable({
  locale,
  payload,
  installed,
  quotaError,
  pending,
  pendingBind,
}: {
  locale: SpaBoot["locale"];
  payload: AppsPayload;
  installed: AppsPayload["apps"];
  quotaError: boolean;
  pending: PendingBindRow[];
  pendingBind?: PendingBindFlow;
}) {
  const planRp = payload.month_plan_rp ?? null;
  const hrefOf = (appId: number): string => `${apiBase()}/apps/${appId}?from=installed`;
  const installedIds = new Set(installed.map((app) => app.github_app_id));
  const rows: InstalledRow[] = [
    ...installed.map((app) => ({
      kind: "app" as const,
      app,
      pending: pending.filter((row) => row.app_github_app_id === app.github_app_id),
    })),
    ...groupPendingByApp(pending.filter((row) => !installedIds.has(row.app_github_app_id))),
  ];
  const dash = <span className="text-muted-foreground">{t(locale, "bots.monthNone")}</span>;
  const columns: DataTableColumn<InstalledRow>[] = [
    {
      header: t(locale, "apps.tableName"),
      cell: (row) => (
        <div className="flex flex-col gap-2">
          {row.kind === "app" ? (
            <span className="flex items-center gap-3">
              <AppAvatar
                src={row.app.github_avatar_url}
                appId={row.app.github_app_id}
                className="h-9 w-9 shrink-0 rounded-full border border-(--border-default) object-cover"
              />
              <a
                className="text-sm font-semibold text-foreground no-underline hover:underline"
                href={hrefOf(row.app.github_app_id)}
                onClick={(event) => spaClick(hrefOf(row.app.github_app_id), event)}
              >
                {appDisplayName(row.app)}
              </a>
            </span>
          ) : (
            <span className="text-sm font-semibold">{row.appName}</span>
          )}
          {row.pending.map((entry) => (
            <PendingInstallationLine key={entry.installation_id} locale={locale} pending={entry} pendingBind={pendingBind} />
          ))}
        </div>
      ),
    },
    {
      header: t(locale, "apps.tableStatus"),
      cell: (row) => {
        if (row.kind === "pending") return dash;
        const pill = appStatusPill(locale, row.app);
        return <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>;
      },
    },
    {
      header: t(locale, "apps.tableCreator"),
      cell: (row) =>
        row.kind === "app" ? <span className="text-muted-foreground">{row.app.created_by}</span> : dash,
    },
    {
      header: t(locale, "credits.usedThisMonth"),
      cell: (row) =>
        row.kind === "pending" ? (
          dash
        ) : (
          <span className="text-muted-foreground tabular-nums">
            {monthSpendCell(locale, row.app.month ?? null, quotaError, planRp, payload.rp_per_credit)}
          </span>
        ),
    },
  ];
  return (
    <div className="flex flex-col gap-4">
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => (row.kind === "app" ? `app-${row.app.github_app_id}` : `pending-${row.appGithubAppId}`)}
        rowProps={(row) =>
          row.kind === "app"
            ? {
                className: "cursor-pointer",
                onClick: (event) => spaClick(hrefOf(row.app.github_app_id), event),
              }
            : {}
        }
      />
      {pendingBind?.failed ? (
        <p role="status" className="text-sm text-(--tone-warn-fg)">
          {t(locale, "settings.installBindFailed")}
        </p>
      ) : null}
    </div>
  );
}
function PendingInstallationLine({
  locale,
  pending,
  pendingBind,
}: {
  locale: SpaBoot["locale"];
  pending: PendingBindRow;
  pendingBind?: PendingBindFlow;
}) {
  return (
    <span
      data-slot="pending-installation"
      className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
    >
      <span>
        {pending.account_login ??
          t(locale, "settings.installPendingUnknownAccount", { id: pending.installation_id })}
      </span>
      <StatusBadge tone="warn">{t(locale, "settings.installPending")}</StatusBadge>
      {claimModeOf(pending) === "repo" ? (
        <>
          <span>{t(locale, "settings.claimRepoEligibility")}</span>
          <span>{t(locale, "settings.claimRepoNote")}</span>
        </>
      ) : (
        <>
          <span>{t(locale, "settings.claimExclusive")}</span>
          <span>{t(locale, "settings.claimConflict")}</span>
        </>
      )}
      <span>{t(locale, "settings.claimIrreversible")}</span>
      <span>{t(locale, "apps.installReturnHint")}</span>
      {pending.can_bind ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={pendingBind?.binding === true}
          onClick={(event) => {
            event.stopPropagation();
            pendingBind?.onBind(pending);
          }}
        >
          {t(locale, "settings.claimAction")}
        </Button>
      ) : null}
    </span>
  );
}
/**
 * The ONE eligibility rule both shared-App entrypoints apply: an App this
 * workspace already installed is never offered for install again — no card, no
 * install action, no bind-after-install hint.
 */
export function choosableSharedApps(
  sharedApps: readonly SharedAppCard[],
  installedAppIds: ReadonlySet<string>,
): SharedAppCard[] {
  return sharedApps.filter((app) => !installedAppIds.has(app.id));
}
/**
 * F9: the ONE shared-App card list (D22) — the App's own name, description,
 * owner and capability summary plus a GitHub Install action that opens in a
 * new tab, so the dialog stays open and the reader can come back and bind. Its
 * cards are **GitHub Apps** with `scope = 'shared'`; it never selects by bot id,
 * so a shared App without a bot still appears and a private App with a same-id
 * bot does not.
 */
export function SharedAppCardList({
  locale,
  apps,
  emptyCopy,
}: {
  locale: SpaBoot["locale"];
  apps: readonly SharedAppCard[];
  emptyCopy: string;
}) {
  if (apps.length === 0) return <p className="text-sm text-muted-foreground">{emptyCopy}</p>;
  return (
    <ul className="flex flex-col gap-3" data-slot="shared-apps">
      {apps.map((app) => {
        const installHref = appInstallHref(app.github_slug);
        return (
          <li key={app.id} className="flex flex-col gap-1 rounded-md border border-border p-3">
            <span className="text-sm font-semibold">{app.name}</span>
            {app.github_description ? (
              <span className="text-sm text-muted-foreground">{app.github_description}</span>
            ) : null}
            {app.owner_workspace_name ? (
              <span className="text-xs text-muted-foreground">
                {t(locale, "apps.cardOwner", { workspace: app.owner_workspace_name })}
              </span>
            ) : null}
            {app.capability ? (
              <span className="text-xs text-muted-foreground">{app.capability}</span>
            ) : null}
            <span className="flex flex-wrap items-center gap-2 pt-1">
              {installHref === null ? (
                <span className="text-xs text-muted-foreground">{t(locale, "settings.installNoSlug")}</span>
              ) : (
                <Button asChild variant="secondary" size="sm">
                  <a href={installHref} target="_blank" rel="noreferrer noopener">
                    {t(locale, "apps.cardInstall")}
                  </a>
                </Button>
              )}
              <span className="text-xs text-muted-foreground">{t(locale, "apps.installReturnHint")}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
/**
 * F9: the installed empty state's browse-shared chooser. Same card list and
 * same eligibility rule as the header's create dialog; this branch renders only
 * where nothing is installed, so the rule excludes nothing here.
 */
export function SharedAppsDialog({
  locale,
  sharedApps,
  installedAppIds,
  trigger,
}: {
  locale: SpaBoot["locale"];
  sharedApps: SharedAppCard[];
  installedAppIds: ReadonlySet<string>;
  trigger: ReactNode;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(locale, "apps.sharedApps.title")}</DialogTitle>
          <DialogDescription>{t(locale, "apps.sharedApps.copy")}</DialogDescription>
        </DialogHeader>
        <SharedAppCardList
          locale={locale}
          apps={choosableSharedApps(sharedApps, installedAppIds)}
          emptyCopy={t(locale, "apps.sharedApps.empty")}
        />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{t(locale, "common.cancel")}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
function CreateAppChooser({
  locale,
  canCreate,
  canBrowseShared,
  reason,
  sharedApps,
  installedAppIds,
}: {
  locale: SpaBoot["locale"];
  canCreate: boolean;
  canBrowseShared: boolean;
  reason: string;
  sharedApps: SharedAppCard[];
  installedAppIds: ReadonlySet<string>;
}) {
  // The plan gates only the manifest action; the same dialog is the Free
  // manager's way into the shared catalog, so it stays open for browsing.
  return (
    <div className="flex flex-wrap items-center gap-2" data-slot="create-app-chooser">
      <Dialog>
        <DialogTrigger asChild>
          <Button disabled={!canCreate && !canBrowseShared}>
            {canCreate || !canBrowseShared
              ? t(locale, "apps.create")
              : t(locale, "apps.installed.browseShared")}
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t(locale, canCreate ? "apps.createDialog.githubTitle" : "apps.sharedApps.title")}
            </DialogTitle>
            <DialogDescription>
              {t(locale, canCreate ? "apps.createDialog.description" : "apps.sharedApps.copy")}
            </DialogDescription>
          </DialogHeader>
          {canCreate ? (
            <form method="post" action={`${apiBase()}/manifest/start`}>
              <Button type="submit">{t(locale, "apps.createDialog.selfHostedSubmit")}</Button>
            </form>
          ) : (
            <p className="text-sm text-muted-foreground">{reason}</p>
          )}
          <div className="flex flex-col gap-3 border-t border-border pt-3">
            {canCreate ? (
              <h3 className="text-sm font-semibold">{t(locale, "apps.createDialog.shared")}</h3>
            ) : null}
            <SharedAppCardList
              locale={locale}
              apps={choosableSharedApps(sharedApps, installedAppIds)}
              emptyCopy={t(locale, "apps.createDialog.noSharedBots")}
            />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">{t(locale, "common.cancel")}</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {canCreate ? null : <p className="text-sm text-muted-foreground">{reason}</p>}
    </div>
  );
}
/**
 * One App row — exported so its links are asserted on rendered markup.
 * `detailSegment` picks the surface a row opens: the App detail (`apps`) on
 * the Apps page, the target detail (`targets`) on the review-target surface.
 */
export function AppsList({
  locale,
  payload,
  detailSegment = "apps",
  origin,
}: {
  locale: SpaBoot["locale"];
  payload: AppsPayload;
  detailSegment?: "apps" | "targets";
  origin?: "installed" | "created";
}) {
  const hrefOf = (appId: number): string =>
    `${apiBase()}/${detailSegment}/${appId}${origin === undefined ? "" : `?from=${origin}`}`;
  const columns: DataTableColumn<AppsPayload["apps"][number]>[] = [
    {
      header: t(locale, "apps.tableName"),
      cell: (app) => (
        <div className="flex items-center gap-3">
          <AppAvatar
            src={app.github_avatar_url}
            appId={app.github_app_id}
            className="h-9 w-9 shrink-0 rounded-full border border-(--border-default) object-cover"
          />
          <div className="flex flex-col gap-0.5">
            <a
              className="text-sm font-semibold text-foreground no-underline hover:underline"
              href={hrefOf(app.github_app_id)}
              aria-label={t(locale, "apps.openAria", { name: appDisplayName(app) })}
              onClick={(event) => spaClick(hrefOf(app.github_app_id), event)}
            >
              {appDisplayName(app)}
            </a>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t(locale, "apps.appId", { id: app.github_app_id })}
            </span>
          </div>
        </div>
      ),
    },
    {
      header: t(locale, "apps.tableStatus"),
      cell: (app) => {
        const pill = appStatusPill(locale, app);
        return <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>;
      },
    },
    {
      header: t(locale, "apps.tableHealth"),
      cell: (app) => {
        const latest = app.health.latest;
        return (
          <span className="text-muted-foreground tabular-nums">
            {latest
              ? t(locale, "apps.health.delivery", { time: formatRelativeTime(latest.created_at, locale) })
              : t(locale, "apps.health.deliveryNever")}
            {latest ? ` · ${deliveryOutcomeLabel(latest.outcome, locale)}` : ""}
          </span>
        );
      },
    },
    {
      header: t(locale, "apps.tableCreator"),
      cell: (app) => <span className="text-muted-foreground">{app.created_by}</span>,
    },
  ];
  return (
    <DataTable
      columns={columns}
      rows={payload.apps}
      rowKey={(app) => String(app.github_app_id)}
      rowProps={(app) => ({
        className: "cursor-pointer",
        onClick: (event) => spaClick(hrefOf(app.github_app_id), event),
      })}
    />
  );
}
