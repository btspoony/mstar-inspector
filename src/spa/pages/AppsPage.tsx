import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import { tc } from "../../i18n/insights-config-copy";
import styles from "../pages.module.css";
import {
  Button,
  FlowSection,
  StatusBadge,
  type StatusTone,
} from "@design-system";
import { SearchableCombobox } from "../components/SearchableCombobox";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { ApiError, saveDefaultApp } from "../api";
import { cachedApiJson } from "../query-cache";
import { settingsErrorMessage } from "./settings-helpers";
import { isFreeTierPlan } from "../../dashboard/entitlement";
import type { SpaBoot } from "../boot";
import { AppAvatar } from "../components/AppAvatar";
import { sanitizeAppDescription } from "../components/AppInstallIdentity";
import { ErrorState, errorStateMessage } from "../components/state/ErrorState";

export { sanitizeAppDescription } from "../components/AppInstallIdentity";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { deliveryOutcomeLabel } from "../delivery-outcome";
import { formatRelativeTime } from "../relative-time";
import { spaClick } from "../spa-click";
import {
  appDisplayName,
  appStatusPill,
  parseApps,
  parseDefaultApp,
  parseUsableBots,
  type AppsPayload,
  type AvailableAppCard,
  type ResolvedDefaultAppPayload,
  type UsableBotsPayload,
} from "./data";
import { NoticeRegion, type OpNotice } from "./PageNotice";
import { parseInstallIntent, withoutInstallIntent } from "./app-install-intent";
import { legacyBotsTabRedirect } from "../routes";
import { apiBase } from "../workspace-base";
import { effectiveMembership } from "../workspace-memberships";

const AppInstallationFlow = lazy(() =>
  import("./AppInstallationFlow").then((module) => ({ default: module.AppInstallationFlow })),
);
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
/**
 * Role-only management eligibility: the plan never blocks it. Creating a
 * Review Bot and installing an App stay open to a Free owner or admin;
 * only creating a GitHub App carries the plan gate.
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
export async function loadApps(
  base: string,
  options?: { force?: boolean },
): Promise<AppsPayload | null> {
  return parseApps(await cachedApiJson<unknown>(`${base}/api/apps`, options).promise);
}
/** One "Bots I can use" read — the server already serves the D18 ordering. */
export async function loadUsableBots(
  base: string,
  options?: { force?: boolean },
): Promise<UsableBotsPayload> {
  const parsed = parseUsableBots(
    await cachedApiJson<unknown>(`${base}/api/review-bots`, options).promise,
  );
  if (parsed === null) throw new Error("unreadable bot list");
  return parsed;
}
/** The warm snapshot the page may paint without a skeleton. */
export function cachedUsableBots(base: string): UsableBotsPayload | null {
  return parseUsableBots(cachedApiJson<unknown>(`${base}/api/review-bots`).snapshot);
}
function cachedApps(base: string): AppsPayload | null {
  return parseApps(cachedApiJson<unknown>(`${base}/api/apps`).snapshot);
}
/** Server list-load refusal keys resolve to their localized copy; other errors keep their classified cause copy. */
function appsLoadErrorMessage(locale: SpaBoot["locale"], err: unknown): string {
  const fallback = errorStateMessage(locale, undefined, err);
  if (!(err instanceof ApiError) || err.body === "") return fallback;
  try {
    const key = (JSON.parse(err.body) as { key?: unknown } | null)?.key;
    if (key === "apps.installation.readFailed" || key === "apps.loadFailed") return t(locale, key);
  } catch {
    // Non-JSON body keeps the classified fallback copy.
  }
  return fallback;
}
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
/**
 * Where a card's non-installed action goes: this page, carrying the App's
 * NUMERIC GitHub id as navigation intent. The install panel owns what to do
 * with it — the query grants no authority.
 *
 * The retired list-tab spelling is dropped here, so the href never depends on
 * the address having been normalised first; every other parameter (an already
 * present intent included) survives, and this card's id replaces it.
 */
function appsContinueHref(githubAppId: number): string {
  const params = new URLSearchParams(window.location.search);
  params.delete("tab");
  params.set("install", String(githubAppId));
  return `${window.location.pathname}?${params.toString()}${window.location.hash}`;
}
/**
 * The retired Installed/Created tab spellings still reach this address through
 * bookmarks and Back/Forward. They select nothing now, so the address is
 * rewritten in place: the tab is dropped, every other parameter and the hash
 * kept. `null` means nothing to rewrite. `?tab=bots` is NOT this
 * normalisation's business — it is a whole-surface redirect
 * (`legacyBotsTabRedirect`).
 */
export function withoutRetiredListTab(): string | null {
  const params = new URLSearchParams(window.location.search);
  const value = params.get("tab");
  if (value !== "installed" && value !== "created") return null;
  params.delete("tab");
  const query = params.toString();
  return `${window.location.pathname}${query === "" ? "" : `?${query}`}${window.location.hash}`;
}
type AppsReadState =
  | { kind: "loading" }
  | { kind: "ok"; payload: AppsPayload }
  | { kind: "error"; message?: string; error?: unknown };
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
function DefaultAppSelector({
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
  const needsOfficialDefaultSave =
    defaultApp?.official_workspace === true &&
    defaultApp.platform_app === null &&
    current.owned !== false &&
    current.scope === "shared" &&
    current.status === "active";
  // No dropdown choice to make for a single App. Offer a 1-click save button
  // only when the official workspace has a shared active App not yet stored as
  // the platform App, or when the resolved default differs from this App.
  if (options.length === 1) {
    const needsResolvedDefaultSave =
      defaultApp !== null &&
      defaultApp.bot_id !== current.bot_id &&
      current.owned !== false &&
      current.status === "active" &&
      (defaultApp.official_workspace !== true || current.scope === "shared");
    const needsExplicitSave = needsOfficialDefaultSave || needsResolvedDefaultSave;
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-slot="default-app-single">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-sm">{appDisplayName(current)}</span>
        {needsExplicitSave ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-slot="default-app-save"
            disabled={write.saving}
            onClick={() => write.onChoose(current.bot_id)}
          >
            {t(locale, "apps.defaultApp.save")}
          </Button>
        ) : null}
        {write.failure !== null ? (
          <p className="text-sm text-(--tone-warn-fg)">{write.failure}</p>
        ) : write.saved ? (
          <p className="text-sm text-muted-foreground">{t(locale, "apps.defaultApp.saved")}</p>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-slot="default-app">
      <span className="text-sm font-medium">{label}</span>
      <SearchableCombobox
        locale={locale}
        options={options.map((app) => ({ value: app.bot_id, label: appDisplayName(app) }))}
        value={current.bot_id}
        onChange={write.onChoose}
        disabled={write.saving}
        ariaLabel={label}
        className="w-56 max-w-full"
      />
      {needsOfficialDefaultSave ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-slot="default-app-save"
          disabled={write.saving}
          onClick={() => write.onChoose(current.bot_id)}
        >
          {t(locale, "apps.defaultApp.save")}
        </Button>
      ) : null}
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
  const [apps, setApps] = useState<AppsReadState>(() => {
    const snapshot = cachedApps(apiBase());
    return snapshot === null ? { kind: "loading" } : { kind: "ok", payload: snapshot };
  });
  /**
   * The panel this address asks for, read from the address itself (the router
   * tracks the pathname only, and a continuation may be reached by Back or by a
   * pasted link). The query is navigation intent: it opens the panel, and the
   * panel's own setup read decides what to say.
   */
  const [installIntent, setInstallIntent] = useState<number | null>(() =>
    parseInstallIntent(window.location.search),
  );
  const [installNotice, setInstallNotice] = useState<OpNotice | null>(null);
  // A new value on a return to the page tells the panel to re-read the setup.
  const [installReturnTick, setInstallReturnTick] = useState(0);
  const base = apiBase();
  const addressedRef = base === "/dashboard" ? null : base.slice("/dashboard/".length);
  const createBlock = appCreateBlockFor(boot, addressedRef);
  const canCreate = createBlock === null;
  // Installation is role-gated only, on the same predicate the server applies.
  const canManage = canManageWorkspaceFor(boot, addressedRef);
  // The plan fact comes from the membership this page acts for, through the
  // same predicate the server uses (no new boot field).
  const membership = effectiveMembership(boot, addressedRef);
  const defaultAppPlanFixed = membership !== undefined && isFreeTierPlan(membership.planId);
  const appsRequestRef = useRef(0);
  const [loadNotice, setLoadNotice] = useState<OpNotice | null>(null);
  const load = useCallback(
    async ({ background = false, force = background }: { background?: boolean; force?: boolean } = {}): Promise<void> => {
      const request = ++appsRequestRef.current;
      const addressed = base;
      const snapshot = cachedApps(base);
      if (snapshot !== null) setApps({ kind: "ok", payload: snapshot });
      else if (!background) setApps({ kind: "loading" });
      try {
        const parsed = await loadApps(base, { force });
        // A late read from a previous workspace must not replace this one's list.
        if (appsRequestRef.current !== request || apiBase() !== addressed) return;
        if (parsed === null) {
          const failure = new ApiError(200, "", "contract");
          const keepTree = background || snapshot !== null;
          if (keepTree) {
            setLoadNotice({ kind: "error", message: errorStateMessage(locale, undefined, failure) });
          } else {
            setApps({ kind: "error", error: failure });
          }
          return;
        }
        setApps({ kind: "ok", payload: parsed });
        setLoadNotice(null);
      } catch (err) {
        if (appsRequestRef.current !== request || apiBase() !== addressed) return;
        const message = appsLoadErrorMessage(locale, err);
        // A background failure rides the page notice; the loaded tree stays.
        if (background || snapshot !== null) {
          setLoadNotice({ kind: "error", message });
        } else {
          setApps({ kind: "error", message, error: err });
        }
      }
    },
    [base, locale],
  );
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
    setLoadNotice(null);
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
  /**
   * The two retired address spellings both land here: `?tab=bots` is a whole
   * surface redirect, an Installed/Created tab is just a dropped parameter.
   * This runs on mount AND on every history entry, because the redirect is a
   * history-handler contract — no render pass would ever re-run it. The
   * installation intent rides the same listener: Back, Forward and a pasted
   * link all re-address the panel without a remount of the page.
   */
  useEffect(() => {
    const reconcile = (): void => {
      const legacy = legacyBotsTabRedirect(window.location.pathname, window.location.search);
      if (legacy !== null) {
        window.location.replace(legacy);
        return;
      }
      const normalised = withoutRetiredListTab();
      if (normalised !== null) window.history.replaceState(null, "", normalised);
      setInstallIntent(parseInstallIntent(window.location.search));
    };
    reconcile();
    window.addEventListener("popstate", reconcile);
    return () => window.removeEventListener("popstate", reconcile);
  }, []);
  /**
   * A return to the page: a bfcache restore, a tab switch or a window focus.
   * GitHub's install page and the OAuth hand-off leave this document behind,
   * so the list and the continuation panel read the server again instead of
   * repainting the action they showed before the reader left. A return with no
   * panel open has nothing to refresh.
   */
  useEffect(() => {
    const onReturn = (event: Event): void => {
      // The initial pageshow is this document's own load, not a return to it.
      if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
      if (document.visibilityState === "hidden") return;
      if (parseInstallIntent(window.location.search) === null) return;
      setInstallReturnTick((tick) => tick + 1);
      void load({ background: true, force: true });
    };
    window.addEventListener("pageshow", onReturn);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("pageshow", onReturn);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [load]);
  /**
   * Closing the panel drops the intent and nothing else — the reader keeps the
   * rest of the address, and no confirmation is left behind: the write only
   * happens on an explicit confirm.
   */
  const closeInstallFlow = useCallback((): void => {
    const next = withoutInstallIntent(
      window.location.pathname,
      window.location.search,
      window.location.hash,
    );
    if (next !== null) window.history.replaceState(null, "", next);
    setInstallIntent(null);
  }, []);
  const installedInstallFlow = useCallback((): void => {
    closeInstallFlow();
    setInstallNotice({ kind: "success", message: t(locale, "apps.installFlow.installed") });
    // The list's installation facts moved; re-read rather than patch a guess.
    void load({ background: true });
  }, [closeInstallFlow, load, locale]);
  // A switch re-addresses the page: the previous workspace's completion is not
  // this workspace's news.
  useEffect(() => {
    setInstallNotice(null);
  }, [base]);
  if (apps.kind === "loading") {
    return <PageSkeleton locale={locale} kind="table" />;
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
      canManage={canManage}
      createBlock={createBlock}
      onRetry={() => void load()}
      defaultApp={defaultAppControl}
      installationFlow={
        <>
          <NoticeRegion notice={loadNotice ?? installNotice} />
          {installIntent === null ? null : (
            <Suspense fallback={<PageSkeleton locale={locale} kind="forms" />}>
              <AppInstallationFlow
                locale={locale}
                base={base}
                githubAppId={installIntent}
                returnTick={installReturnTick}
                onClose={closeInstallFlow}
                onInstalled={installedInstallFlow}
              />
            </Suspense>
          )}
        </>
      }
    />
  );
}
/**
 * The loaded face of the Apps page: AVAILABLE APPS above, MY CREATED below.
 * Split out of the stateful page so the rendered markup is assertable without a
 * DOM runner (the AppDetailShell precedent).
 *
 * Creation lives in the lower section only — the header states the page, not an
 * action — and the Free plan's way out is a stated instruction to the platform
 * operator, never a checkout control.
 */
export function AppsView({
  locale,
  state,
  payload,
  apps,
  canCreate,
  canManage = canCreate,
  createBlock = canCreate ? null : "role",
  onRetry,
  defaultApp,
  installationFlow,
}: {
  locale: SpaBoot["locale"];
  state?: "ok" | "error";
  payload?: AppsPayload | null;
  apps?: AppsReadState;
  canCreate: boolean;
  /** Role-only: may install the available Apps (defaults to the create gate). */
  canManage?: boolean;
  /** Which fact blocks creation — the copy arm, not a second gate. */
  createBlock?: "plan" | "role" | "workspace" | null;
  onRetry: () => void;
  /** Stateful page only; the write state it owns. */
  defaultApp?: DefaultAppWrite;
  /** The `?install=` continuation panel, when the address asks for one. */
  installationFlow?: ReactNode;
}) {
  const appsState: AppsReadState =
    apps ??
    (state === "error"
      ? { kind: "error", message: t(locale, "common.loadFailed") }
      : state === "ok" && payload
        ? { kind: "ok", payload }
        : { kind: "error", message: t(locale, "common.loadFailed") });
  const loaded = appsState.kind === "ok" ? appsState.payload : null;
  const available = loaded?.available_apps ?? [];
  const ownedApps = loaded?.apps.filter((app) => app.owned !== false) ?? [];
  const healthByApp = new Map(
    (loaded?.apps ?? []).map((app) => [app.github_app_id, app.health] as const),
  );
  // The read says which platform App this workspace resolves to; no row and no
  // platform block is a state to state, never a card to invent.
  const platformMissing = defaultAppUnavailable(loaded);
  const createForm = (
    <form
      method="post"
      action={`${apiBase()}/manifest/start`}
      data-slot="create-app-form"
    >
      <Button type="submit" size="sm">{t(locale, "apps.create")}</Button>
    </form>
  );
  const creationGate =
    createBlock === "plan" ? (
      <div
        data-slot="upgrade-notice"
        className="py-2 text-center"
      >
        <p className="text-sm text-(--text-muted)">{t(locale, "apps.createdUpgradeNotice")}</p>
      </div>
    ) : (
      <p data-slot="create-unavailable" className="text-sm text-muted-foreground">
        {createBlock === "workspace"
          ? t(locale, "apps.createUnavailable.workspace")
          : t(locale, "apps.createUnavailable.role")}
      </p>
    );
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(locale, "apps.heading")} description={t(locale, "apps.subtitle")} />
      {installationFlow}
      {appsState.kind === "error" ? (
        <ErrorState
          locale={locale}
          message={appsState.message}
          error={appsState.error}
          onRetry={onRetry}
        />
      ) : null}
      {loaded !== null ? (
        <>
          <FlowSection
            title={t(locale, "apps.availableTitle")}
            className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4 first:pt-4 last:pb-4"
          >
            {defaultApp !== undefined && loaded.viewer.role !== "member" ? (
              <DefaultAppSelector
                locale={locale}
                apps={loaded.apps}
                defaultApp={loaded.default_app}
                write={defaultApp}
              />
            ) : null}
            {available.length === 0 ? (
              platformMissing ? (
                <p data-slot="platform-unavailable" className="text-sm text-muted-foreground">
                  {t(locale, "apps.platformUnavailable")}
                </p>
              ) : (
                <p data-slot="available-empty" className="text-sm text-muted-foreground">
                  {t(locale, "apps.availableEmpty")}
                </p>
              )
            ) : (
              <ul className="flex flex-col divide-y divide-(--border-subtle)">
                {available.map((app) => (
                  <AvailableAppCardView
                    key={app.id}
                    locale={locale}
                    app={app}
                    health={healthByApp.get(app.github_app_id) ?? null}
                    canManage={canManage}
                  />
                ))}
              </ul>
            )}
          </FlowSection>
          <section
            data-slot="flow-section"
            className="flex flex-col gap-3 rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4"
          >
            <div data-slot="flow-section-header" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <div className={styles.flowActionHeaderText}>
                <h2 className={styles.flowActionTitle}>{t(locale, "apps.createdTitle")}</h2>
                {canCreate ? (
                  <p className={styles.flowActionSubtitle}>{t(locale, "apps.createFormHint")}</p>
                ) : null}
              </div>
              {canCreate ? (
                <div className="ms-auto flex flex-wrap items-center justify-end gap-2">{createForm}</div>
              ) : null}
            </div>
            {canCreate ? null : creationGate}
            {ownedApps.length === 0 ? (
              createBlock === "plan" ? null : (
                <p data-slot="created-empty" className="text-sm text-muted-foreground">
                  {t(locale, "apps.createdEmpty")}
                </p>
              )
            ) : (
              <AppsList locale={locale} payload={{ ...loaded, apps: ownedApps }} origin="created" />
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
/** No platform block, or a block naming no App row: the projected face is absent. */
function defaultAppUnavailable(loaded: AppsPayload | null): boolean {
  if (loaded === null) return false;
  return loaded.default_app === null || loaded.default_app.platform_app === null;
}
/**
 * One available App: the served identity, the one installation fact the server
 * states, and the action that fact implies. Order is the SERVER's (platform
 * first); this list never re-sorts or adds a second catalog.
 */
function AvailableAppCardView({
  locale,
  app,
  health,
  canManage,
}: {
  locale: SpaBoot["locale"];
  app: AvailableAppCard;
  health: AppsPayload["apps"][number]["health"] | null;
  canManage: boolean;
}) {
  const installation = app.installation;
  const detailHref = `${apiBase()}/apps/${app.github_app_id}?from=installed`;
  const description = sanitizeAppDescription(app.description);
  const healthParts: string[] = [];
  if (health !== null) {
    if (health.latest !== null) {
      healthParts.push(deliveryOutcomeLabel(health.latest.outcome, locale));
      if (health.latest.status_code !== null) healthParts.push(String(health.latest.status_code));
    }
    if (health.rejected24h > 0) {
      healthParts.push(tc(locale, "apps.health.rejectedRecent", { count: health.rejected24h }));
    }
  }
  const healthText =
    healthParts.length > 0
      ? healthParts.join(" · ")
      : tc(
          locale,
          installation.ready_bot_count === 1 ? "apps.health.readyBotsOne" : "apps.health.readyBots",
          { count: installation.ready_bot_count },
        );
  const facts: Record<AvailableAppCard["installation"]["state"], { label: string; tone: StatusTone }> = {
    not_installed: { label: t(locale, "apps.cardStateNotInstalled"), tone: "neutral" },
    pending: { label: t(locale, "apps.cardStatePending"), tone: "warn" },
    installed: { label: t(locale, "apps.cardStateInstalled"), tone: "success" },
  };
  const fact = facts[installation.state];
  // An unsynced App cannot start a GitHub install, but a pending App already
  // has an installation to continue.
  const installable = app.slug !== null;
  const canContinue = installation.state === "pending" || installable;
  const continueHref = appsContinueHref(app.github_app_id);
  return (
    <li
      data-slot="available-app-card"
      data-app-id={app.id}
      data-state={installation.state}
      className="flex flex-col gap-2.5 px-2 py-3.5 transition-colors hover:bg-(--surface-inset)"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-(--text-primary)">{app.name}</span>
            {app.is_platform ? (
              <span className="font-mono text-xs text-(--text-faint)">{t(locale, "apps.cardPlatform")}</span>
            ) : null}
          </span>
          {description === null ? null : (
            <span className="text-sm text-(--text-secondary)">{description}</span>
          )}
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-(--text-muted)">
            <span data-slot="app-install-status" className="inline-flex items-center gap-1.5">
              <span>{tc(locale, "apps.installStatus")}</span>
              <StatusBadge tone={fact.tone} strength="soft">{fact.label}</StatusBadge>
            </span>
            <span data-slot="app-runtime-health" className="font-mono tabular-nums">
              <span>{tc(locale, "apps.runtimeHealth")}</span> {healthText}
            </span>
          </span>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-(--text-muted) tabular-nums">
            <span>{t(locale, "apps.appId", { id: app.github_app_id })}</span>
            {app.owner_workspace_name !== null ? (
              <span>{t(locale, "apps.cardOwner", { workspace: app.owner_workspace_name })}</span>
            ) : null}
          </span>
          {installation.state === "pending" && installation.next_step === "bots" ? (
            <span className="text-xs text-(--text-muted)">{t(locale, "apps.cardNextBots")}</span>
          ) : null}
        </div>
        <span className="flex flex-wrap items-center gap-2">
          {installation.state === "installed" ? (
            <Button asChild variant="secondary" size="sm">
              <a
                data-slot="app-card-open"
                href={detailHref}
                onClick={(event) => spaClick(detailHref, event)}
              >
                {t(locale, "apps.cardOpen")}
              </a>
            </Button>
          ) : !canManage ? (
            <span className="text-xs text-(--text-muted)">{t(locale, "apps.cardManager")}</span>
          ) : canContinue ? (
            <Button asChild variant="secondary" size="sm">
              <a
                data-slot="app-card-continue"
                href={continueHref}
                onClick={(event) => spaClick(continueHref, event)}
              >
                {installation.state === "not_installed"
                  ? t(locale, "apps.cardInstall")
                  : t(locale, "apps.cardContinue")}
              </a>
            </Button>
          ) : (
            <span className="max-w-sm text-xs text-(--text-muted)">
              {t(locale, "apps.cardMetadata")}
            </span>
          )}
        </span>
      </div>
    </li>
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
              className="text-sm font-medium text-(--text-primary) no-underline hover:underline"
              href={hrefOf(app.github_app_id)}
              aria-label={t(locale, "apps.openAria", { name: appDisplayName(app) })}
              onClick={(event) => spaClick(hrefOf(app.github_app_id), event)}
            >
              {appDisplayName(app)}
            </a>
            <span className="font-mono text-xs text-(--text-muted) tabular-nums">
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
        return <StatusBadge tone={pill.tone} strength="soft">{pill.label}</StatusBadge>;
      },
    },
    {
      header: tc(locale, "apps.installStatus"),
      cell: (app) => (
        <span data-slot="app-install-status" className="text-xs text-(--text-muted)">
          {tc(locale, app.installed === true ? "apps.installState.installed" : "apps.installState.notInstalled")}
        </span>
      ),
    },
    {
      header: tc(locale, "apps.runtimeHealth"),
      cell: (app) => {
        const latest = app.health.latest;
        return (
          <span data-slot="app-runtime-health" className="font-mono text-xs text-(--text-muted) tabular-nums">
            {latest
              ? t(locale, "apps.health.delivery", { time: formatRelativeTime(latest.created_at, locale) })
              : t(locale, "apps.health.deliveryNever")}
            {latest ? ` · ${deliveryOutcomeLabel(latest.outcome, locale)}` : ""}
            {app.health.rejected24h > 0
              ? ` · ${tc(locale, "apps.health.rejectedRecent", { count: app.health.rejected24h })}`
              : ""}
          </span>
        );
      },
    },
    {
      header: t(locale, "apps.tableCreator"),
      cell: (app) => <span className="font-mono text-xs text-(--text-muted)">{app.created_by}</span>,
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
