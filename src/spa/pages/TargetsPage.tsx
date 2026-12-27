import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ArrowLeft, ArrowUpRight, Check, RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
  cn,
} from "@design-system";
import { PageHeader } from "@/components/PageHeader";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { RepositoryCombobox } from "../components/repository-combobox";
import { ApiError, fetchJson, postForm, postJson } from "../api";
import { cachedApiJson, cancelPrefetchApiJson, prefetchApiJson } from "../query-cache";
import type { SpaBoot } from "../boot";
import { isFreeTierPlan } from "../../dashboard/entitlement";
import { workspaceRefOf } from "../routes";
import { useLiveMemberships } from "../workspace-memberships";
import { formatRelativeTime } from "../relative-time";
import { navigate } from "../router";
import { spaClick } from "../spa-click";
import { useActivatedTabs } from "../components/use-activated-tabs";
import { apiBase } from "../workspace-base";
import { effectiveMembership } from "../workspace-memberships";
import { appInstallHref } from "../components/AppInstallIdentity";
import { isGithubAuthorizeUrl } from "./onboarding-model";
import { AppPullRequestsTab } from "./AppPullRequestsTab";
import { PageNotice, type NoticeKind, type OpNotice } from "./PageNotice";
import { settingsErrorMessage } from "./settings-helpers";
import {
  TargetSettingsTab,
  parseTargetPolicyPayload,
  type TargetPolicyPayload,
} from "./TargetSettingsTab";
import { TargetConnectionTab } from "./TargetConnectionTab";
import {
  ADD_REPOSITORY_LIMIT,
  authorizationRedirectHref,
  parseInstallationRepositories,
  parseRepositoryApps,
  parseTargetCreate,
  parseTargetDetailTab,
  parseTargets,
  targetCreateRefusal,
  targetDetailTabQuery,
  type AppDetailSearch,
  type InstallationRepository,
  type ReadScope,
  type RepositoryAppOption,
  type ResolvedDefaultAppPayload,
  type TargetDetailTab,
  type TargetListRow,
} from "./data";
import {
  parseWorkspaceDefaults,
  WorkspaceDefaultsTab,
  type WorkspaceDefaultsPayload,
} from "./WorkspaceDefaultsTab";

const AppInsightsTab = lazy(() =>
  import("./AppInsightsTab").then((module) => ({ default: module.AppInsightsTab })),
);
/**
 * The page wayfinding link back to the list, derived from the page's own API
 * base so the rendered href is the real target under any workspace ref. ONE
 * spelling for the detail's faces: the loaded face carries it in `PageHeader`'s
 * back-link slot, the loading and not-found faces in {@link TargetDetailShell}.
 */
export function TargetDetailBackLink({ locale }: { locale: SpaBoot["locale"] }) {
  const href = `${apiBase()}/repos`;
  return (
    <a
      className="inline-flex items-center gap-1.5 text-sm text-muted-foreground no-underline hover:text-foreground hover:underline"
      href={href}
      onClick={(event) => spaClick(href, event)}
    >
      <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
      {t(locale, "targets.backToList")}
    </a>
  );
}
/** The faces with no payload of their own: the skeleton and the not-found card. */
export function TargetDetailShell({
  locale,
  children,
}: {
  locale: SpaBoot["locale"];
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-6">
      <TargetDetailBackLink locale={locale} />
      {children}
    </div>
  );
}
/** One repository target read under the given base (the caller owns the workspace). */
export async function loadTargets(
  base: string,
  options?: { force?: boolean },
): Promise<TargetListRow[] | null> {
  return parseTargets(await cachedApiJson<unknown>(`${base}/api/targets`, options).promise);
}
/**
 * The `GET /api/apps` face the dialog reads. A present-but-unreadable
 * `default_app` block fails the whole read (null): no plan/App fact may be
 * assumed, so the dialog opens with nothing to choose and no submit.
 */
export type RepositoryAppsRead = {
  apps: RepositoryAppOption[];
  defaultApp: ResolvedDefaultAppPayload | null;
};
/** The App list the dialog's cards are built from — the same `GET /api/apps` face. */
export async function loadRepositoryApps(base: string): Promise<RepositoryAppsRead | null> {
  return parseRepositoryApps(await fetchJson(`${base}/api/apps`));
}
/** The fixed first row's count pill. */
export function repositoryCountLabel(locale: SpaBoot["locale"], count: number): string {
  return count === 1
    ? t(locale, "targets.repositoryCountOne")
    : count === 0
      ? t(locale, "targets.repositoryCount")
      : t(locale, "targets.repositoryCountMany", { count });
}
/** A target's status pill: awaiting its first delivery, paused, blocked, or reviewable. */
export function targetStatusPill(
  locale: SpaBoot["locale"],
  target: TargetListRow,
): { tone: "warn" | "neutral" | "success" | "danger"; label: string } {
  if (target.repo_id === null) return { tone: "warn", label: t(locale, "targets.status.uninstalled") };
  if (target.review_enabled === 0) return { tone: "neutral", label: t(locale, "targets.status.paused") };
  if (target.blocked) return { tone: "danger", label: t(locale, "targets.status.blocked") };
  return { tone: "success", label: t(locale, "targets.status.reviewable") };
}
type RepositoryIdentity = { repo_owner: string | null; repo_name: string | null };
/** `owner/name`, or "" when the row names no repository at all. */
export function targetRepositoryName(target: RepositoryIdentity): string {
  if (target.repo_owner === null || target.repo_name === null) return "";
  return `${target.repo_owner}/${target.repo_name}`;
}
type RepositoryTableRow =
  | { kind: "all" }
  | { kind: "target"; target: TargetListRow };
/**
 * The loaded face of the list — exported so SSR pins the fixed first row, the
 * per-repository rows, the count pill and the empty state without a DOM runner.
 *
 * The table speaks the Apps list's vocabulary (name composite cell, status
 * badge, right-aligned figures). Its ORDER is the server's: review-descending
 * with never-reviewed rows last, so the filter only ever hides rows and never
 * reorders the ones it keeps.
 */
/** Indirection point so non-browser harnesses can intercept same-tab OAuth navigation. */
export const targetsNavigation = {
  assign(href: string): void {
    window.location.assign(href);
  },
};

export function TargetsView({
  locale,
  state,
  targets,
  onRetry,
  addControl,
  onAdd,
  onboarding,
  deploymentMode = "saas",
}: {
  locale: SpaBoot["locale"];
  state: "ok" | "error";
  targets: TargetListRow[] | null;
  onRetry: () => void;
  addControl?: ReactNode;
  onAdd?: () => void;
  onboarding?: {
    installHref: string | null;
    installLoading?: boolean;
    canManage: boolean;
    installationState?: "not_installed" | "pending" | "installed" | null;
    appGithubId?: number | null;
    connectAvailable?: boolean;
    connectBusy?: boolean;
    connectError?: boolean;
    onConnectExisting?: () => void;
  };
  deploymentMode?: SpaBoot["deploymentMode"];
}) {
  const all = targets ?? [];
  const base = apiBase();
  const allHref = `${base}/repos/all`;
  const appsHref = `${base}/apps`;
  const isSelfHosted = deploymentMode === "self-hosted";
  const onboardingInstallHref = onboarding?.installHref ?? null;
  const onboardingInstallLoading = onboarding?.installLoading ?? false;
  const onboardingCanManage = onboarding?.canManage ?? true;
  const onboardingInstallationState = onboarding?.installationState ?? null;
  const onboardingAppGithubId = onboarding?.appGithubId ?? null;
  const onboardingConnectAvailable = onboarding?.connectAvailable === true;
  const onboardingConnectBusy = onboarding?.connectBusy === true;
  const onboardingConnectError = onboarding?.connectError === true;
  const onboardingOnConnectExisting = onboarding?.onConnectExisting;
  const showNotInstalledActions =
    !isSelfHosted &&
    onboardingCanManage &&
    !onboardingInstallLoading &&
    (onboardingInstallationState === "not_installed" || onboardingInstallationState === null);
  const showConnectExisting =
    showNotInstalledActions &&
    onboardingConnectAvailable &&
    onboardingOnConnectExisting !== undefined;
  const continueSetupHref =
    onboardingAppGithubId !== null ? `${base}/apps?install=${onboardingAppGithubId}` : null;
  const [uninstalledOnly, setUninstalledOnly] = useState(false);
  const uninstalledCount = all.filter((target) => target.repo_id === null).length;
  useEffect(() => {
    if (uninstalledCount === 0 && uninstalledOnly) setUninstalledOnly(false);
  }, [uninstalledCount, uninstalledOnly]);
  const showUninstalled = uninstalledOnly && uninstalledCount > 0;
  const rows = showUninstalled
    ? all.filter((target) => target.repo_id === null)
    : all.filter((target) => target.repo_id !== null);
  const reviewsTotal = all.reduce((sum, target) => sum + target.reviews_total, 0);
  const reviews7d = all.reduce((sum, target) => sum + target.reviews_7d, 0);
  const latestReview = all.reduce<string | null>(
    (latest, target) =>
      target.last_reviewed_at !== null && (latest === null || target.last_reviewed_at > latest)
        ? target.last_reviewed_at
        : latest,
    null,
  );
  const columns: DataTableColumn<RepositoryTableRow>[] = [
    {
      header: t(locale, "targets.columnRepository"),
      cell: (row) => {
        if (row.kind === "all") {
          return (
            <a
              className="font-mono text-sm font-medium text-(--text-primary) no-underline hover:underline"
              href={allHref}
              onClick={(event) => spaClick(allHref, event)}
              onMouseEnter={() => prefetchApiJson(`${base}/api/targets/all`)}
              onFocus={() => prefetchApiJson(`${base}/api/targets/all`)}
              onBlur={() => cancelPrefetchApiJson(`${base}/api/targets/all`)}
            >
              {t(locale, "targets.allRepositories")}
            </a>
          );
        }
        const href = `${base}/repos/${row.target.target_id}`;
        return (
          <a
            className="font-mono text-sm font-medium text-(--text-primary) no-underline hover:underline"
            href={href}
            onClick={(event) => spaClick(href, event)}
            onMouseEnter={() =>
              prefetchApiJson(`${base}/api/targets/${encodeURIComponent(row.target.target_id)}`)
            }
            onFocus={() =>
              prefetchApiJson(`${base}/api/targets/${encodeURIComponent(row.target.target_id)}`)
            }
            onBlur={() =>
              cancelPrefetchApiJson(`${base}/api/targets/${encodeURIComponent(row.target.target_id)}`)
            }
          >
            {targetRepositoryName(row.target) || "—"}
          </a>
        );
      },
      meta: (row) =>
        row.kind === "all" ? t(locale, "targets.allRepositoriesMeta") : row.target.app_name,
    },
    {
      header: t(locale, "targets.columnState"),
      cell: (row) => {
        if (row.kind === "all") {
          return (
            <span className="font-mono text-xs text-(--text-muted) tabular-nums">
              {repositoryCountLabel(locale, all.length)}
            </span>
          );
        }
        const pill = targetStatusPill(locale, row.target);
        return <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>;
      },
    },
    {
      header: t(locale, "targets.columnReviews"),
      align: "right",
      cell: (row) => (
        <span className="font-mono text-(--text-primary) tabular-nums">
          {row.kind === "all" ? reviewsTotal : row.target.reviews_total}
        </span>
      ),
    },
    {
      header: t(locale, "targets.columnReviews7d"),
      align: "right",
      cell: (row) => (
        <span className="font-mono text-(--text-primary) tabular-nums">
          {row.kind === "all" ? reviews7d : row.target.reviews_7d}
        </span>
      ),
    },
    {
      header: t(locale, "targets.columnLastReview"),
      cell: (row) => (
        <span className="font-mono text-xs text-(--text-muted) tabular-nums">
          {formatRelativeTime(row.kind === "all" ? latestReview : row.target.last_reviewed_at, locale)}
        </span>
      ),
    },
  ];
  const tableRows: RepositoryTableRow[] = [
    { kind: "all" },
    ...rows.map((target): RepositoryTableRow => ({ kind: "target", target })),
  ];
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(locale, "targets.heading")} actions={addControl} />
      {state === "error" ? <ErrorState locale={locale} onRetry={onRetry} /> : null}
      {state === "ok" ? (
        <div className="flex flex-col gap-4">
          {uninstalledCount > 0 ? (
            <div className="flex justify-end">
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={showUninstalled ? "uninstalled" : "available"}
                onValueChange={(next) => {
                  if (next !== "") setUninstalledOnly(next === "uninstalled");
                }}
                aria-label={t(locale, "targets.filterLabel")}
              >
                <ToggleGroupItem value="available">{t(locale, "targets.filterAvailable")}</ToggleGroupItem>
                <ToggleGroupItem value="uninstalled">
                  {t(locale, "targets.filterUninstalled", { count: uninstalledCount })}
                </ToggleGroupItem>
              </ToggleGroup>
            </div>
          ) : null}
          <DataTable
            columns={columns}
            rows={tableRows}
            rowKey={(row) => (row.kind === "all" ? "all" : row.target.target_id)}
            rowProps={(row) => {
              const href = row.kind === "all" ? allHref : `${base}/repos/${row.target.target_id}`;
              const read =
                row.kind === "all"
                  ? `${base}/api/targets/all`
                  : `${base}/api/targets/${encodeURIComponent(row.target.target_id)}`;
              return {
                className: "cursor-pointer",
                onClick: (event) => spaClick(href, event),
                onMouseEnter: () => prefetchApiJson(read),
                // Leaving before the intent delay must not spend the read.
                onMouseLeave: () => cancelPrefetchApiJson(read),
              };
            }}
          />
          {all.length === 0 ? (
            <>
              <EmptyState
                title={t(locale, "targets.emptyTitle")}
                description={t(locale, "targets.emptyDescription")}
                action={
                  onAdd === undefined ? undefined : (
                    <Button type="button" onClick={onAdd}>
                      {t(locale, "targets.add")}
                    </Button>
                  )
                }
              />
              <section
                data-slot="repos-onboarding-card"
                className="flex flex-col gap-4 border-y border-(--border-subtle) py-5"
              >
                <div
                  role="group"
                  aria-label={t(locale, "targets.emptyOnboarding.stepGroupLabel")}
                  className="flex flex-wrap items-center gap-2 text-sm font-medium"
                >
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-flex size-5 items-center justify-center rounded-full border border-(--tone-accent-border) bg-(--tone-accent-bg) text-xs font-semibold text-(--tone-accent-fg) tabular-nums">
                      1
                    </span>
                    <span>{t(locale, "targets.emptyOnboarding.stepInstall")}</span>
                  </span>
                  <span aria-hidden="true" className="text-muted-foreground">→</span>
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-flex size-5 items-center justify-center rounded-full border border-(--border-subtle) bg-(--surface-inset) text-xs font-semibold text-muted-foreground tabular-nums">
                      2
                    </span>
                    <span>{t(locale, "targets.emptyOnboarding.stepConfigure")}</span>
                  </span>
                  {!isSelfHosted ? (
                    <span
                      data-slot="repos-onboarding-pill"
                      className="ml-auto inline-flex items-center rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) px-2 py-0.5 text-xs font-medium text-(--tone-accent-fg)"
                    >
                      {t(locale, "targets.emptyOnboarding.pill")}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-col gap-1">
                  <h2 className="text-(length:--typo-heading-16-size) leading-(--typo-heading-16-line) tracking-(--typo-heading-16-tracking) font-(weight:--typo-heading-16-weight) text-(--text-primary)">
                    {t(locale, isSelfHosted ? "targets.emptyOnboarding.selfHostedTitle" : "targets.emptyOnboarding.title")}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {t(
                      locale,
                      isSelfHosted
                        ? "targets.emptyOnboarding.selfHostedDescription"
                        : "targets.emptyOnboarding.description",
                    )}
                  </p>
                </div>
                {onboardingCanManage ? null : (
                  <p role="note" className="text-sm text-muted-foreground">
                    {t(locale, "targets.emptyOnboarding.readOnly")}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  {isSelfHosted && onboardingCanManage ? (
                    <Button asChild>
                      <a
                        data-slot="repos-onboarding-primary"
                        href={appsHref}
                        onClick={(event) => spaClick(appsHref, event)}
                      >
                        {t(locale, "targets.emptyOnboarding.selfHostedPrimary")}
                      </a>
                    </Button>
                  ) : !isSelfHosted &&
                    onboardingCanManage &&
                    !onboardingInstallLoading &&
                    onboardingInstallationState === "pending" &&
                    continueSetupHref !== null ? (
                    <Button asChild>
                      <a
                        data-slot="repos-onboarding-primary"
                        href={continueSetupHref}
                        onClick={(event) => spaClick(continueSetupHref, event)}
                      >
                        {t(locale, "targets.emptyOnboarding.continueSetup")}
                      </a>
                    </Button>
                  ) : !isSelfHosted &&
                    onboardingCanManage &&
                    !onboardingInstallLoading &&
                    onboardingInstallationState === "installed" &&
                    onAdd !== undefined ? (
                    <Button
                      type="button"
                      data-slot="repos-onboarding-primary"
                      onClick={onAdd}
                    >
                      {t(locale, "targets.add")}
                    </Button>
                  ) : showNotInstalledActions &&
                    onboardingInstallHref !== null ? (
                    <Button asChild>
                      <a data-slot="repos-onboarding-primary" href={onboardingInstallHref}>
                        {t(locale, "targets.emptyOnboarding.primary")}
                      </a>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      data-slot="repos-onboarding-primary"
                      disabled={!onboardingCanManage || (!isSelfHosted && onboardingInstallLoading)}
                      aria-busy={!isSelfHosted && onboardingCanManage && onboardingInstallLoading ? true : undefined}
                      onClick={(event) => {
                        if (onboardingCanManage && (isSelfHosted || !onboardingInstallLoading)) {
                          spaClick(appsHref, event);
                        }
                      }}
                    >
                      {t(locale, isSelfHosted ? "targets.emptyOnboarding.selfHostedPrimary" : "targets.emptyOnboarding.primary")}
                    </Button>
                  )}
                  {showConnectExisting ? (
                    <Button
                      type="button"
                      variant="outline"
                      data-slot="repos-onboarding-connect"
                      disabled={onboardingConnectBusy}
                      aria-busy={onboardingConnectBusy ? true : undefined}
                      onClick={onboardingOnConnectExisting}
                    >
                      {t(
                        locale,
                        onboardingConnectBusy
                          ? "targets.emptyOnboarding.connecting"
                          : "targets.emptyOnboarding.connectExisting",
                      )}
                    </Button>
                  ) : null}
                  <a
                    data-slot="repos-onboarding-manage"
                    href={appsHref}
                    onClick={(event) => spaClick(appsHref, event)}
                    className="text-sm text-muted-foreground no-underline hover:text-foreground hover:underline"
                  >
                    {t(locale, "targets.emptyOnboarding.manage")}
                  </a>
                </div>
                {showNotInstalledActions && onboardingConnectError ? (
                  <PageNotice
                    kind="error"
                    message={t(locale, "targets.emptyOnboarding.connectFailed")}
                  />
                ) : null}
              </section>
            </>
          ) : null}
          {all.length > 0 && rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t(locale, "targets.filterEmptyAvailable")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
export { REPOSITORY_LIST_CAP } from "../components/repository-combobox";
/** The dialog's repository read: idle (no App), loading, failed, or loaded. */
export type RepositoryOptionsState =
  | { state: "loading" }
  | { state: "error" }
  | { state: "ok"; repositories: InstallationRepository[]; degraded: boolean };

/**
 * Stable installed-first partition preserving incoming payload order within
 * each partition (installed cards first, then pending / not_installed).
 */
export function orderRepositoryApps(apps: readonly RepositoryAppOption[]): RepositoryAppOption[] {
  const installed: RepositoryAppOption[] = [];
  const rest: RepositoryAppOption[] = [];
  for (const app of apps) {
    if (app.installation.state === "installed") installed.push(app);
    else rest.push(app);
  }
  return [...installed, ...rest];
}

function jumpInApp(href: string, event: ReactMouseEvent, closeDialog?: () => void): void {
  spaClick(href, event);
  if (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  ) {
    event.preventDefault();
    navigate(href);
  }
  if (event.defaultPrevented) closeDialog?.();
}

function StepTitle({ label, disabled = false }: { label: string; disabled?: boolean }) {
  const separatorIndex = label.indexOf(" · ");
  if (separatorIndex === -1) {
    return <span className="text-sm font-medium text-(--text-primary)">{label}</span>;
  }
  const num = label.slice(0, separatorIndex);
  const text = label.slice(separatorIndex + 3);
  return (
    <span className="inline-flex items-center gap-2">
      <span
        className={cn(
          "inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
          disabled
            ? "border border-(--border-default) bg-(--surface-inset) text-(--text-faint)"
            : "border border-(--tone-accent-border) bg-(--tone-accent-bg) text-(--tone-accent-fg)",
        )}
      >
        {num}
      </span>
      <span className="sr-only">{" · "}</span>
      <span className="text-sm font-medium text-(--text-primary)">{text}</span>
    </span>
  );
}

function AppCardMeta({
  locale,
  app,
  isSelected,
  repositories,
}: {
  locale: SpaBoot["locale"];
  app: RepositoryAppOption;
  isSelected: boolean;
  repositories: RepositoryOptionsState;
}) {
  if (app.installation.state === "pending") {
    return (
      <span className="truncate text-xs text-(--text-muted)">
        {t(locale, "targets.addDialog.cardMetaPending")}
      </span>
    );
  }
  if (app.installation.state === "not_installed") {
    return (
      <span className="truncate text-xs text-(--text-muted)">
        {t(locale, "targets.addDialog.cardMetaNotInstalled")}
      </span>
    );
  }
  if (isSelected && repositories.state === "ok" && app.account_logins.length > 0) {
    return (
      <span className="truncate text-xs text-(--text-muted)">
        {t(locale, "targets.addDialog.cardMetaAccountRepos", {
          account: app.account_logins.join(", "),
          count: repositories.repositories.length,
        })}
      </span>
    );
  }
  if (app.account_logins.length > 0) {
    return <span className="truncate text-xs text-(--text-muted)">{app.account_logins.join(", ")}</span>;
  }
  if (app.description !== null && app.description !== "") {
    return <span className="truncate text-xs text-(--text-muted)">{app.description}</span>;
  }
  if (app.owner_workspace_name !== null && app.owner_workspace_name !== "") {
    return (
      <span className="truncate text-xs text-(--text-muted)">
        {t(locale, "apps.cardOwner", { workspace: app.owner_workspace_name })}
      </span>
    );
  }
  return null;
}

/**
 * The add-repository dialog's BODY — every state as props, so SSR can pin the
 * zero-app, one-app, multi-app, none-installed, Free-locked and duplicate faces
 * without a runner. The stateful {@link AddRepositoryDialog} owns the fetches.
 */
export function AddRepositoryDialogBody({
  locale,
  apps,
  appsLoading = false,
  appsFailed = false,
  appId,
  platformApp,
  locked,
  appChoiceUnavailable = false,
  defaultAppId,
  repositories,
  existingRepoIds,
  selectedRepoIds,
  notice,
  busy,
  onSelectApp,
  onToggleRepo,
  onRetryRepositories,
  onRefreshRepositories,
  onRetryApps,
  onSubmit,
  onCancel,
}: {
  locale: SpaBoot["locale"];
  apps: readonly RepositoryAppOption[];
  appsLoading?: boolean;
  appsFailed?: boolean;
  appId: string;
  /** `default_app.platform_app`: null when no platform App is resolvable. */
  platformApp: {
    id?: string;
    github_app_id?: number;
    name?: string;
    slug: string | null;
    installed: boolean;
  } | null;
  /** Free: the platform App decides the App of every repository added here. */
  locked: boolean;
  /** No membership resolves: no plan fact, so neither a selector nor a lock. */
  appChoiceUnavailable?: boolean;
  /** `default_app.github_app_id`, the App a locked dialog is fixed to. */
  defaultAppId: number | null;
  repositories: RepositoryOptionsState;
  existingRepoIds: ReadonlySet<number>;
  selectedRepoIds: ReadonlySet<number>;
  notice: { kind: NoticeKind; message: string } | null;
  busy: boolean;
  onRetryApps?: () => void;
  onSelectApp?: (next: string) => void;
  onToggleRepo?: (repoId: number) => void;
  onRetryRepositories?: () => void;
  /** Forces the server to walk GitHub again instead of its 30s cache. */
  onRefreshRepositories?: () => void;
  onSubmit?: () => void;
  onCancel?: () => void;
}) {
  const base = apiBase();
  const appsHref = `${base}/apps`;
  const orderedApps = useMemo(() => orderRepositoryApps(apps), [apps]);
  const pinnedId = defaultAppId ?? platformApp?.github_app_id ?? null;
  const pinnedCard =
    pinnedId === null
      ? (orderedApps.find((app) => app.is_platform) ?? null)
      : (orderedApps.find((app) => app.app_id === pinnedId) ?? null);

  // Contract A8: Free-plan fail-closed checks. An unresolvable platform App,
  // a platform App absent from the loaded list while marked installed, or an
  // uninstalled/setup-incomplete platform App with no install destination
  // fails closed with `platformUnavailable` while Step 2 and Confirm stay disabled.
  const pinnedMissing =
    locked && platformApp !== null && platformApp.installed && pinnedCard === null;
  const platformNotReady =
    platformApp !== null &&
    (!platformApp.installed ||
      (pinnedCard !== null && pinnedCard.installation.state !== "installed"));
  const hasInstallDestination =
    platformApp !== null &&
    (pinnedCard !== null
      ? pinnedCard.slug !== null
      : platformApp.slug !== null && typeof platformApp.github_app_id === "number");
  const platformUnavailable =
    platformApp === null || (platformNotReady && !hasInstallDestination);
  const platformFailClosed = locked && (platformUnavailable || pinnedMissing);
  const platformInstallRequired = locked && !platformFailClosed && platformNotReady;

  const visibleApps: RepositoryAppOption[] = (() => {
    if (platformFailClosed) return [];
    if (platformInstallRequired) {
      if (pinnedCard !== null) {
        return [
          pinnedCard.installation.state === "installed"
            ? {
                ...pinnedCard,
                installation: {
                  state: "not_installed",
                  next_step: "github",
                  confirmed: false,
                  ready_bot_count: 0,
                },
              }
            : pinnedCard,
        ];
      }
      if (platformApp !== null && typeof platformApp.github_app_id === "number") {
        return [
          {
            app_id: platformApp.github_app_id,
            bot_id: platformApp.id ?? String(platformApp.github_app_id),
            name: platformApp.name ?? platformApp.slug ?? String(platformApp.github_app_id),
            slug: platformApp.slug,
            avatar_url: null,
            description: null,
            owner_workspace_name: null,
            owned: false,
            is_platform: true,
            installation: {
              state: "not_installed",
              next_step: "github",
              confirmed: false,
              ready_bot_count: 0,
            },
            account_logins: [],
          },
        ];
      }
      return [];
    }
    if (locked) {
      return pinnedCard === null ? [] : [pinnedCard];
    }
    return orderedApps;
  })();

  const selectedApp = appChoiceUnavailable
    ? null
    : locked
      ? platformFailClosed || platformInstallRequired
        ? null
        : pinnedCard
      : (orderedApps.find(
          (app) => String(app.app_id) === appId && app.installation.state === "installed",
        ) ?? null);

  const hasInstalledApp = orderedApps.some((app) => app.installation.state === "installed");
  const step2Enabled =
    !appChoiceUnavailable &&
    !platformFailClosed &&
    !platformInstallRequired &&
    selectedApp !== null &&
    selectedApp.installation.state === "installed";

  const confirmDisabled =
    !step2Enabled ||
    repositories.state !== "ok" ||
    selectedRepoIds.size === 0 ||
    busy;

  const step1Banner = (() => {
    if (platformFailClosed) return t(locale, "targets.addDialog.platformUnavailable");
    if (platformInstallRequired) return t(locale, "targets.addDialog.platformInstallRequired");
    if (locked) return t(locale, "targets.addDialog.platformFixed");
    if (orderedApps.length > 0 && !hasInstalledApp) {
      return t(locale, "targets.addDialog.noneInstalledHint");
    }
    return null;
  })();

  return (
    <div className="flex flex-col gap-4" data-slot="add-repository-body">
      {/*
        The read failure and its retry answer to the App step, so they render
        above the plan/membership branches: a locked Free dialog or an
        unresolved membership must never hide the only actionable recovery.
      */}
      {appsFailed ? (
        <div
          role="alert"
          data-slot="add-apps-read-failed"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-(--tone-warn-border) bg-(--tone-warn-bg) p-4"
        >
          <span className="text-sm text-(--tone-warn-fg)">{t(locale, "targets.appsReadFailed")}</span>
          {onRetryApps === undefined ? null : (
            <Button type="button" variant="secondary" size="sm" onClick={onRetryApps}>
              {t(locale, "common.retry")}
            </Button>
          )}
        </div>
      ) : null}
      {appChoiceUnavailable ? (
        <p className="text-sm text-muted-foreground">{t(locale, "targets.addDialog.workspaceUnknown")}</p>
      ) : (
        <>
          <section className="flex flex-col gap-2" data-slot="add-step-app">
            <div className="flex items-center justify-between gap-2">
              <StepTitle label={t(locale, "targets.addDialog.stepApp")} />
              <a
                data-slot="add-manage-apps"
                href={appsHref}
                className="inline-flex items-center gap-1 text-xs text-(--text-muted) no-underline hover:text-(--text-primary) hover:underline"
                onClick={(event) => jumpInApp(appsHref, event, onCancel)}
              >
                {t(locale, "targets.addDialog.manageApps")}
                <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
              </a>
            </div>

            {step1Banner !== null ? (
              <div
                data-slot="add-step1-banner"
                className="rounded-sm border border-(--border-subtle) bg-(--surface-inset) px-3 py-2 text-xs text-(--text-muted)"
              >
                {step1Banner}
              </div>
            ) : null}

            {!locked && appsLoading ? (
              <p role="status" className="p-4 text-sm text-muted-foreground">
                {t(locale, "common.loading")}
              </p>
            ) : !locked && !appsFailed && orderedApps.length === 0 ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-(--border-default) bg-(--surface-inset) p-4">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-medium text-(--text-primary)">
                    {t(locale, "targets.addDialog.noApps")}
                  </span>
                  <span className="text-xs text-(--text-muted)">
                    {t(locale, "targets.addDialog.noAppsDescription")}
                  </span>
                </div>
                <Button asChild variant="secondary" size="sm">
                  <a href={appsHref} onClick={(event) => jumpInApp(appsHref, event, onCancel)}>
                    {t(locale, "targets.addDialog.goToApps")}
                  </a>
                </Button>
              </div>
            ) : visibleApps.length > 0 ? (
              <div
                className="flex max-h-52 flex-col divide-y divide-(--border-subtle) overflow-y-auto"
                role="group"
                aria-label={t(locale, "targets.addDialog.appLabel")}
              >
                {visibleApps.map((app) => {
                  const isInstalled = app.installation.state === "installed";
                  const isSelected = isInstalled && selectedApp?.app_id === app.app_id;
                  const stateBadge =
                    app.installation.state === "installed"
                      ? { tone: "success" as const, label: t(locale, "apps.cardStateInstalled") }
                      : app.installation.state === "pending"
                        ? { tone: "warn" as const, label: t(locale, "apps.cardStatePending") }
                        : { tone: "neutral" as const, label: t(locale, "apps.cardStateNotInstalled") };
                  const avatarInitial = (app.name.trim()[0] ?? "?").toUpperCase();
                  const cardBody = (
                    <>
                      <span className="flex min-w-0 items-center gap-2.5">
                        {app.avatar_url !== null ? (
                          <img
                            src={app.avatar_url}
                            alt=""
                            className="size-8 shrink-0 rounded-full border border-(--border-default) object-cover"
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            className={cn(
                              "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                              app.is_platform
                                ? "border border-(--tone-accent-border) bg-(--tone-accent-bg) text-(--tone-accent-fg)"
                                : "border border-(--tone-neutral-border) bg-(--tone-neutral-bg) text-(--tone-neutral-fg)",
                            )}
                          >
                            {avatarInitial}
                          </span>
                        )}
                        <span className="flex min-w-0 flex-col">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-(--text-primary)">
                              {app.name}
                            </span>
                            {app.is_platform ? (
                              <span className="text-xs text-(--text-muted)">
                                {t(locale, "apps.cardPlatform")}
                              </span>
                            ) : null}
                            <StatusBadge tone={stateBadge.tone}>{stateBadge.label}</StatusBadge>
                          </span>
                          <AppCardMeta
                            locale={locale}
                            app={app}
                            isSelected={isSelected}
                            repositories={repositories}
                          />
                        </span>
                      </span>
                      {isInstalled ? (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "inline-flex size-4 shrink-0 items-center justify-center rounded-full",
                            isSelected
                              ? "border border-(--tone-accent-solid) bg-(--tone-accent-solid) text-(--on-brand)"
                              : "border border-(--border-strong) bg-transparent",
                          )}
                        >
                          {isSelected ? <Check className="size-2.5" strokeWidth={3} /> : null}
                        </span>
                      ) : (
                        <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-(--tone-accent-fg)">
                          {app.installation.state === "pending"
                            ? t(locale, "targets.addDialog.cardContinue")
                            : t(locale, "targets.addDialog.cardInstall")}
                          <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
                        </span>
                      )}
                    </>
                  );

                  if (!isInstalled) {
                    const installHref =
                      app.slug !== null ? `${base}/apps?install=${app.app_id}` : appsHref;
                    return (
                      <a
                        key={app.app_id}
                        href={installHref}
                        data-slot="add-app-card"
                        data-app-id={String(app.app_id)}
                        data-state={app.installation.state}
                        data-selected="false"
                        data-installable="true"
                        className="flex w-full cursor-pointer items-center justify-between gap-2 border-l-2 border-l-transparent px-3 py-2.5 text-left no-underline transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-(--surface-inset)"
                        onClick={(event) => jumpInApp(installHref, event, onCancel)}
                      >
                        {cardBody}
                      </a>
                    );
                  }

                  return (
                    <button
                      key={app.app_id}
                      type="button"
                      disabled={busy}
                      data-slot="add-app-card"
                      data-app-id={String(app.app_id)}
                      data-state={app.installation.state}
                      data-selected={String(isSelected)}
                      data-installable="false"
                      aria-pressed={isSelected}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 border-l-2 px-3 py-2.5 text-left transition-colors duration-(--duration-fast) ease-(--ease-out) disabled:cursor-not-allowed disabled:opacity-60",
                        locked ? "cursor-default" : "cursor-pointer",
                        isSelected
                          ? "border-l-(--tone-accent-fg) bg-(--surface-inset)"
                          : "border-l-transparent hover:bg-(--surface-inset)",
                      )}
                      onClick={() => {
                        if (!locked && !isSelected && !busy) onSelectApp?.(String(app.app_id));
                      }}
                    >
                      {cardBody}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </section>

          <div className="h-px bg-(--border-subtle)" />

          <section
            className={cn("flex flex-col gap-2", !step2Enabled && "opacity-55")}
            data-slot="add-step-repositories"
            data-disabled={String(!step2Enabled)}
          >
            <div className="flex items-center justify-between gap-2">
              <StepTitle label={t(locale, "targets.addDialog.stepRepos")} disabled={!step2Enabled} />
              <div className="flex items-center gap-2">
                {!step2Enabled ? (
                  <span className="text-xs text-(--text-muted)">
                    {t(locale, "targets.addDialog.waitingForApp")}
                  </span>
                ) : selectedRepoIds.size > 0 ? (
                  <span className="text-xs text-(--text-muted) tabular-nums">
                    {t(locale, "targets.addDialog.selectedCount", { count: selectedRepoIds.size })}
                  </span>
                ) : null}
                {step2Enabled ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t(locale, "targets.addDialog.refreshRepos")}
                    disabled={repositories.state === "loading"}
                    onClick={onRefreshRepositories}
                  >
                    <RefreshCw aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            </div>

            {!step2Enabled ? (
              <RepositoryCombobox
                locale={locale}
                repositories={[]}
                existingRepoIds={existingRepoIds}
                selectedRepoIds={selectedRepoIds}
                disabled
              />
            ) : repositories.state === "loading" ? (
              <p className="text-sm text-muted-foreground">{t(locale, "targets.addDialog.loadingRepos")}</p>
            ) : repositories.state === "error" ? (
              <ErrorState
                locale={locale}
                message={t(locale, "targets.addDialog.loadReposFailed")}
                onRetry={onRetryRepositories}
              />
            ) : repositories.repositories.length === 0 ? (
              <div className="flex flex-col gap-1.5">
                <p className="text-sm text-muted-foreground">
                  {t(locale, "targets.addDialog.noInstallationRepos")}
                </p>
                {selectedApp === null ? null : (
                  <a
                    className="text-sm text-(--focus-ring) underline-offset-4 hover:underline"
                    href={`${base}/apps/${selectedApp.app_id}?tab=installations`}
                    onClick={(event) =>
                      jumpInApp(`${base}/apps/${selectedApp.app_id}?tab=installations`, event, onCancel)
                    }
                  >
                    {t(locale, "targets.addDialog.goToInstalled")}
                  </a>
                )}
              </div>
            ) : (
              <>
                {repositories.degraded ? (
                  <p className="text-sm text-(--tone-warn-fg)">{t(locale, "targets.addDialog.degraded")}</p>
                ) : null}
                <RepositoryCombobox
                  key={appId}
                  locale={locale}
                  repositories={repositories.repositories}
                  existingRepoIds={existingRepoIds}
                  selectedRepoIds={selectedRepoIds}
                  busy={busy}
                  onToggleRepo={onToggleRepo}
                />
                <p className="text-xs text-muted-foreground" data-slot="add-limit-hint">
                  {t(locale, "targets.addDialog.limitHint", { limit: ADD_REPOSITORY_LIMIT })}
                </p>
              </>
            )}
          </section>
        </>
      )}
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      <DialogFooter className="border-t border-(--border-subtle) pt-3 sm:items-center sm:justify-between">
        <span className="text-xs text-(--text-faint)">{t(locale, "targets.addDialog.footerHint")}</span>
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onCancel?.()}>
            {t(locale, "common.cancel")}
          </Button>
          <Button type="button" size="sm" disabled={confirmDisabled} onClick={() => onSubmit?.()}>
            {selectedRepoIds.size > 0
              ? t(locale, "targets.addDialog.confirmCount", { count: selectedRepoIds.size })
              : t(locale, "targets.addDialog.confirm")}
          </Button>
        </div>
      </DialogFooter>
    </div>
  );
}
/**
 * The stateful add-repository dialog: it owns the App choice, the repository
 * read (per App, refetched on switch), the selection and the POST.
 *
 * A duplicate refusal is the SERVER's partial outcome: rows created in the same
 * batch stay written, the dialog stays open and names what already existed —
 * never a rollback, never a closed dialog that hides what landed.
 */
export function AddRepositoryDialog({
  locale,
  open,
  onClose,
  apps,
  appsLoading = false,
  appsFailed = false,
  defaultApp,
  locked,
  appChoiceUnavailable = false,
  existingRepoIds,
  onAdded,
  onRetryApps,
}: {
  locale: SpaBoot["locale"];
  open: boolean;
  onClose: () => void;
  apps: readonly RepositoryAppOption[];
  appsLoading?: boolean;
  appsFailed?: boolean;
  defaultApp: ResolvedDefaultAppPayload | null;
  /** Free: the platform App is the only App this dialog may add through. */
  locked: boolean;
  /** No membership resolves: the body offers neither a selector nor a lock. */
  appChoiceUnavailable?: boolean;
  existingRepoIds: ReadonlySet<number>;
  onAdded: () => void;
  onRetryApps?: () => void;
}) {
  const base = apiBase();
  const [pickedAppId, setPickedAppId] = useState<number | null>(null);
  const orderedApps = useMemo(() => orderRepositoryApps(apps), [apps]);
  const installedApps = useMemo(
    () => orderedApps.filter((app) => app.installation.state === "installed"),
    [orderedApps],
  );
  const platformApp = defaultApp?.platform_app ?? null;
  // Contract A7 & A8: preselect the resolved default when it is installed;
  // unlocked falls through to the first installed card (or null when none are
  // installed). A locked Free dialog pins to the installed platform App only.
  const selectedApp = appChoiceUnavailable
    ? null
    : locked
      ? platformApp !== null && platformApp.installed
        ? (installedApps.find(
            (app) => app.app_id === (defaultApp?.github_app_id ?? platformApp.github_app_id),
          ) ?? null)
        : null
      : (installedApps.find((app) => app.app_id === pickedAppId) ??
          installedApps.find((app) => app.app_id === defaultApp?.github_app_id) ??
          installedApps[0] ??
          null);
  const appId = selectedApp === null ? "" : String(selectedApp.app_id);
  const [repositories, setRepositories] = useState<RepositoryOptionsState>({ state: "loading" });
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  // Rows this dialog settled, keyed by the App they were submitted under: a
  // server duplicate is App-scoped, so App A's lock must not disable the same
  // repo id under App B. Committed rows stay locked even when the list refresh
  // after a partial refusal fails.
  const [lockedRepos, setLockedRepos] = useState<ReadonlyMap<number, ReadonlySet<number>>>(
    new Map(),
  );
  const [notice, setNotice] = useState<{ kind: NoticeKind; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const resetDialog = useCallback((): void => {
    // Reopening starts from the resolved default again, not the last pick.
    setPickedAppId(null);
    setSelected(new Set());
    setLockedRepos(new Map());
    setNotice(null);
  }, []);
  const requestRef = useRef(0);
  // A submit's ownership: closing/unmounting bumps it, so a late
  // `authorization_required` answer can never navigate after the dialog closed.
  const submitRef = useRef(0);
  const loadRepositories = useCallback(
    async (targetAppId: string, refresh = false): Promise<void> => {
      const request = ++requestRef.current;
      if (targetAppId === "") {
        setRepositories({ state: "loading" });
        return;
      }
      setRepositories({ state: "loading" });
      try {
        const parsed = parseInstallationRepositories(
          await fetchJson(
            `${base}/api/apps/${targetAppId}/installation-repositories${refresh ? "?refresh=1" : ""}`,
          ),
        );
        if (requestRef.current !== request) return;
        if (parsed === null) {
          setRepositories({ state: "error" });
          return;
        }
        // An access refresh can revoke a granted repository without warning;
        // the selection follows the returned list so the shown count and the
        // submit payload can never name different repositories.
        const available = new Set(parsed.repositories.map((repository) => repository.repo_id));
        setSelected((current) => {
          if ([...current].every((repoId) => available.has(repoId))) return current;
          return new Set([...current].filter((repoId) => available.has(repoId)));
        });
        setRepositories({ state: "ok", repositories: parsed.repositories, degraded: parsed.degraded });
      } catch {
        if (requestRef.current === request) setRepositories({ state: "error" });
      }
    },
    [base],
  );
  useEffect(() => {
    if (!open) return;
    if (appId === "") {
      setRepositories({ state: "loading" });
      return;
    }
    void loadRepositories(appId);
    return () => {
      requestRef.current += 1;
    };
  }, [open, appId, loadRepositories]);
  // Unmounting (or the page navigating away) revokes any in-flight submit's
  // ownership, so its late authorization answer cannot navigate afterwards.
  useEffect(
    () => () => {
      submitRef.current += 1;
    },
    [],
  );
  if (!open) return null;
  const submit = async (): Promise<void> => {
    const app = selectedApp;
    if (app === null || selected.size === 0) return;
    const chosen =
      repositories.state === "ok"
        ? repositories.repositories.filter((repository) => selected.has(repository.repo_id))
        : [];
    if (chosen.length === 0) return;
    const run = ++submitRef.current;
    setBusy(true);
    setNotice(null);
    try {
      const { status, body } = await postJson(`${base}/api/targets`, {
        bot_id: app.bot_id,
        repositories: chosen.map((repository) => ({
          repo_id: repository.repo_id,
          owner: repository.owner,
          name: repository.name,
        })),
      });
      if (submitRef.current !== run) return;
      const parsed = parseTargetCreate(body);
      if (parsed === null) {
        setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
        return;
      }
      // A batch of repositories this workspace has not added answered with a
      // GitHub authorization handoff and zero writes: this workspace's base
      // and GitHub's own endpoint are the only navigations allowed, then the
      // page leaves for GitHub.
      if (parsed.authorization !== null) {
        if (submitRef.current !== run) return;
        const href = authorizationRedirectHref(base, parsed.authorization.authorizeUrl);
        if (href === null) {
          setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
          return;
        }
        window.location.assign(href);
        return;
      }
      // The plan/platform refusal is the rule the dialog already states; the
      // plain server code is never rendered as prose. Anything else the dialog
      // cannot map — including the keyed shared-bot capability refusal — goes
      // through the one resolver with this write's fallback.
      const refusalKey =
        parsed.error === "platform_app_unavailable"
          ? "targets.addDialog.platformUnavailable"
          : parsed.error === "platform_app_not_installed"
            ? "targets.addDialog.platformInstallRequired"
              : parsed.error === "platform_app_required"
              ? "targets.addDialog.platformFixed"
              : parsed.error === "too_many_repositories"
                ? "targets.addDialog.tooManyRepositories"
                : parsed.error === "legacy_ambiguous"
                  ? "targets.addDialog.legacyAmbiguous"
                  : null;
      const refusalMessage =
        refusalKey === null
          ? settingsErrorMessage(locale, body, "common.saveFailed")
          : t(
              locale,
              refusalKey,
              refusalKey === "targets.addDialog.tooManyRepositories"
                ? { limit: ADD_REPOSITORY_LIMIT }
                : undefined,
            );
      // A refusal is a refusal whatever status carried it: a body with no
      // `created` list and a token or key names a rule that stopped the write,
      // so a 2xx on such a body must never read as an empty success.
      if (status >= 400 || parsed.refusal) {
        // Rows committed before the refusal stay written. Lock them locally
        // under the App they were submitted as, so a failed refresh never
        // leaves a committed repository selectable again; duplicates are
        // settled the same way (App-scoped, exactly like the server's test).
        const settledIds = [
          ...parsed.created.map((row) => row.repo_id),
          ...parsed.duplicates.map((row) => row.repo_id),
        ];
        if (settledIds.length > 0) {
          setLockedRepos((current) => {
            const next = new Map(current);
            next.set(app.app_id, new Set([...(current.get(app.app_id) ?? []), ...settledIds]));
            return next;
          });
          const settled = new Set(settledIds);
          setSelected((current) => new Set([...current].filter((id) => !settled.has(id))));
        }
        if (parsed.unclaimedRepoIds.length > 0 || parsed.refused.length > 0) {
          // The admission gate's two refusal shapes: the repositories this
          // workspace has not added and the not-installed ones render their
          // names from the refused rows and the walked list (the ids alone are
          // noise), and confirm stays usable for the admitted rest.
          const refusal = targetCreateRefusal(parsed, (repoId) => {
            const row =
              repositories.state === "ok"
                ? repositories.repositories.find((candidate) => candidate.repo_id === repoId)
                : undefined;
            return row ? `${row.owner}/${row.name}` : null;
          });
          if (refusal !== null) {
            if (parsed.created.length > 0) {
              onAdded();
              setNotice({
                kind: "warn",
                message: t(locale, `targets.addDialog.${refusal.key}`, { names: refusal.names }),
              });
              return;
            }
            setNotice({
              kind: "error",
              message: t(locale, `targets.addDialog.${refusal.key}`, { names: refusal.names }),
            });
            return;
          }
        }
        if (parsed.created.length > 0) {
          onAdded();
          setNotice({ kind: "warn", message: refusalMessage });
          return;
        }
        setNotice({ kind: "error", message: refusalMessage });
        return;
      }
      setSelected(new Set(parsed.duplicates.map((repository) => repository.repo_id)));
      if (parsed.duplicates.length > 0) {
        setNotice({
          kind: "warn",
          message: t(locale, "targets.addDialog.duplicates", {
            names: parsed.duplicates.map((repository) => `${repository.owner}/${repository.name}`).join(", "),
          }),
        });
        onAdded();
        return;
      }
      resetDialog();
      onAdded();
      onClose();
    } catch {
      if (submitRef.current === run) {
        setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
      }
    } finally {
      if (submitRef.current === run) setBusy(false);
    }
  };
  const lockedForSelectedApp =
    selectedApp === null ? undefined : lockedRepos.get(selectedApp.app_id);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        if (busy) return;
        submitRef.current += 1;
        resetDialog();
        onClose();
      }}
    >
      <DialogContent
        onEscapeKeyDown={(event) => {
          if (document.querySelector('[data-slot="repo-combobox-popover"]') !== null) {
            event.preventDefault();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(locale, "targets.addDialog.title")}</DialogTitle>
          <DialogDescription>{t(locale, "targets.addDialog.description")}</DialogDescription>
        </DialogHeader>
        <AddRepositoryDialogBody
          locale={locale}
          apps={orderedApps}
          appsLoading={appsLoading}
          appsFailed={appsFailed}
          onRetryApps={onRetryApps}
          appId={appId}
          platformApp={platformApp}
          locked={locked}
          appChoiceUnavailable={appChoiceUnavailable}
          defaultAppId={defaultApp?.github_app_id ?? null}
          repositories={repositories}
          existingRepoIds={new Set([...existingRepoIds, ...(lockedForSelectedApp ?? [])])}
          selectedRepoIds={selected}
          notice={notice}
          busy={busy}
          onSelectApp={(next) => {
            if (busy) return;
            setPickedAppId(Number(next));
            setSelected(new Set());
            setNotice(null);
          }}
          onToggleRepo={(repoId) => {
            if (busy) return;
            setSelected((current) => {
              if (!current.has(repoId) && current.size >= ADD_REPOSITORY_LIMIT) return current;
              const next = new Set(current);
              if (next.has(repoId)) next.delete(repoId);
              else next.add(repoId);
              return next;
            });
          }}
          onRetryRepositories={() => void loadRepositories(appId)}
          onRefreshRepositories={() => void loadRepositories(appId, true)}
          onSubmit={() => void submit()}
          onCancel={() => {
            if (busy) return;
            submitRef.current += 1;
            resetDialog();
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
function canManageHere(boot: SpaBoot): boolean {
  const ref = boot.workspaceRef;
  const membership = (boot.memberships ?? []).find((row) => row.id === ref || row.slug === ref);
  return membership === undefined ? true : membership.role === "owner" || membership.role === "admin";
}
export function TargetsPage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const base = apiBase();
  const [targets, setTargets] = useState<TargetListRow[] | null>(() =>
    parseTargets(cachedApiJson<unknown>(`${base}/api/targets`).snapshot),
  );
  const [apps, setApps] = useState<RepositoryAppOption[]>([]);
  const [defaultApp, setDefaultApp] = useState<ResolvedDefaultAppPayload | null>(null);
  const [appsFailed, setAppsFailed] = useState(false);
  const [appsLoading, setAppsLoading] = useState(false);
  const [appsResolvedBase, setAppsResolvedBase] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">(
    targets === null ? "loading" : "ok",
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState(false);
  const requestRef = useRef(0);
  const appsRequestRef = useRef(0);
  const connectRequestRef = useRef(0);
  const connectInFlightRef = useRef(false);
  useEffect(() => {
    connectRequestRef.current += 1;
    connectInFlightRef.current = false;
    setConnectBusy(false);
    setConnectError(false);
    const onPageShow = (event: Event) => {
      if ((event as PageTransitionEvent).persisted) {
        connectRequestRef.current += 1;
        connectInFlightRef.current = false;
        setConnectBusy(false);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
      connectRequestRef.current += 1;
      connectInFlightRef.current = false;
    };
  }, [base]);
  const startConnectExisting = useCallback(
    async (githubAppId: number): Promise<void> => {
      if (connectInFlightRef.current) return;
      const stamp = ++connectRequestRef.current;
      connectInFlightRef.current = true;
      setConnectBusy(true);
      setConnectError(false);
      let navigating = false;
      try {
        const { status, body } = await postForm(
          `${base}/api/apps/${githubAppId}/connect-installations`,
          {},
        );
        if (connectRequestRef.current !== stamp) return;
        let href: string | null = null;
        try {
          const parsed = JSON.parse(body) as { authorize_url?: unknown };
          if (isGithubAuthorizeUrl(parsed.authorize_url)) {
            href = parsed.authorize_url;
          }
        } catch {
          href = null;
        }
        if (status === 200 && href !== null) {
          navigating = true;
          targetsNavigation.assign(href);
          return;
        }
        setConnectError(true);
      } catch {
        navigating = false;
        if (connectRequestRef.current === stamp) setConnectError(true);
      } finally {
        if (!navigating && connectRequestRef.current === stamp) {
          connectInFlightRef.current = false;
          setConnectBusy(false);
        }
      }
    },
    [base],
  );
  const load = useCallback(async ({ background = false, force = background }: { background?: boolean; force?: boolean } = {}): Promise<void> => {
    const stamp = ++requestRef.current;
    const snapshot = parseTargets(cachedApiJson<unknown>(`${base}/api/targets`).snapshot);
    if (snapshot !== null) {
      setTargets(snapshot);
      setState("ok");
    } else if (!background) {
      setState("loading");
    }
    let loaded: TargetListRow[] | null;
    try {
      loaded = await loadTargets(base, { force });
    } catch {
      if (stamp !== requestRef.current) return;
      if (!background && snapshot === null) setState("error");
      else setNotice(t(locale, "common.loadFailed"));
      return;
    }
    if (stamp !== requestRef.current) return;
    if (loaded === null) {
      if (!background && snapshot === null) setState("error");
      else setNotice(t(locale, "common.loadFailed"));
      return;
    }
    setTargets(loaded);
    setState("ok");
    setNotice(null);
  }, [base, locale]);
  /**
   * The App options feed the add dialog (read on open) and the empty state's
   * install CTA (read once on the zero-target face), never non-empty mount.
   */
  const appsInFlightRef = useRef<{ base: string; task: Promise<void> } | null>(null);
  const loadApps = useCallback(async (): Promise<void> => {
    // Share one in-flight read per workspace base: the empty-state card and a
    // dialog opened while that read is pending must not consume the same response
    // twice, while switching workspaces starts a fresh read for the new base.
    if (appsInFlightRef.current !== null && appsInFlightRef.current.base === base) {
      return appsInFlightRef.current.task;
    }
    const task = (async () => {
      const stamp = ++appsRequestRef.current;
      setAppsLoading(true);
      try {
        const loadedApps = await loadRepositoryApps(base);
        if (stamp !== appsRequestRef.current) return;
        setApps(loadedApps?.apps ?? []);
        setDefaultApp(loadedApps?.defaultApp ?? null);
        setAppsFailed(loadedApps === null);
        setAppsResolvedBase(base);
      } catch {
        if (stamp !== appsRequestRef.current) return;
        setApps([]);
        setDefaultApp(null);
        setAppsFailed(true);
        setAppsResolvedBase(base);
      } finally {
        if (stamp === appsRequestRef.current) setAppsLoading(false);
      }
    })();
    appsInFlightRef.current = { base, task };
    try {
      await task;
    } finally {
      if (appsInFlightRef.current?.task === task) appsInFlightRef.current = null;
    }
  }, [base]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (dialogOpen) void loadApps();
  }, [dialogOpen, loadApps]);
  // The empty face's install CTA needs the default App's slug, so the zero-target
  // list reads /api/apps once per workspace base. Non-empty lists never read it here.
  const emptyAppsBaseRef = useRef<string | null>(null);
  useEffect(() => {
    if (state !== "ok" || targets === null || targets.length > 0 || emptyAppsBaseRef.current === base) return;
    emptyAppsBaseRef.current = base;
    void loadApps();
  }, [state, targets, loadApps, base]);
  const existingRepoIds = useMemo(
    () => new Set((targets ?? []).map((target) => target.repo_id).filter((id): id is number => id !== null)),
    [targets],
  );
  if (state === "loading") {
    return <PageSkeleton locale={locale} kind="table" />;
  }
  const canManage = state === "ok" && canManageHere(boot);
  const isEmptyTargets = state === "ok" && targets !== null && targets.length === 0;
  const emptyAppsReady = isEmptyTargets && appsResolvedBase === base;
  const platformAppCard = emptyAppsReady
    ? (apps.find(
        (app) =>
          (defaultApp?.platform_app?.id !== undefined && app.bot_id === defaultApp.platform_app.id) ||
          (defaultApp?.platform_app?.github_app_id !== undefined &&
            app.app_id === defaultApp.platform_app.github_app_id),
      ) ??
      apps.find((app) => app.is_platform) ??
      null)
    : null;
  const onboardingAppGithubId =
    platformAppCard?.app_id ?? defaultApp?.platform_app?.github_app_id ?? null;
  const onboardingInstallationState = platformAppCard?.installation.state ?? null;
  const onboardingConnectAvailable =
    platformAppCard !== null &&
    platformAppCard.installation.state === "not_installed" &&
    platformAppCard.connect_available === true;
  // The plan fact must answer for THIS request's workspace. An unresolved
  // membership means no plan knowledge: the dialog offers neither a selector
  // nor a Free lock, and the server remains authoritative.
  const addressedRef = base === "/dashboard" ? null : base.slice("/dashboard/".length);
  const membership = effectiveMembership(boot, addressedRef);
  return (
    <>
      {notice === null ? null : <PageNotice kind="error" message={notice} />}
      <TargetsView
        locale={locale}
        state={state}
        targets={targets}
        deploymentMode={boot.deploymentMode}
        onRetry={() => void load()}
        onAdd={canManage ? () => setDialogOpen(true) : undefined}
        onboarding={{
          installHref: emptyAppsReady
            ? appInstallHref(defaultApp?.platform_app?.slug ?? platformAppCard?.slug ?? null)
            : null,
          installLoading: isEmptyTargets && (appsLoading || appsResolvedBase !== base),
          canManage: canManageHere(boot),
          installationState: onboardingInstallationState,
          appGithubId: onboardingAppGithubId,
          connectAvailable: onboardingConnectAvailable,
          connectBusy,
          connectError,
          onConnectExisting:
            onboardingConnectAvailable && onboardingAppGithubId !== null
              ? () => void startConnectExisting(onboardingAppGithubId)
              : undefined,
        }}
        addControl={
          canManage ? (
            <div className="flex flex-col items-end gap-2">
              <Button type="button" onClick={() => setDialogOpen(true)}>
                {t(locale, "targets.add")}
              </Button>
              {appsFailed ? (
                <div className="flex items-center gap-2">
                  <p className="text-sm text-(--tone-warn-fg)">{t(locale, "targets.appsReadFailed")}</p>
                  <Button type="button" variant="outline" onClick={() => void loadApps()}>
                    {t(locale, "common.retry")}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : undefined
        }
      />
      {canManage ? (
        <AddRepositoryDialog
          locale={locale}
          open={dialogOpen}
          onClose={() => setDialogOpen(false)}
          apps={apps}
          appsLoading={appsLoading}
          appsFailed={appsFailed}
          defaultApp={defaultApp}
          // An absent block means this read knows no platform fact; the POST is
          // still refused, so the dialog is left exactly as it was.
          locked={membership !== undefined && defaultApp !== null && isFreeTierPlan(membership.planId)}
          appChoiceUnavailable={membership === undefined}
          existingRepoIds={existingRepoIds}
          onAdded={() => void load({ background: true })}
          onRetryApps={() => void loadApps()}
        />
      ) : null}
    </>
  );
}
/** One repository target's policy read: what it runs with plus the workspace defaults. */
export async function loadTargetDetail(
  base: string,
  targetId: string,
  options?: { force?: boolean },
): Promise<TargetPolicyPayload | null> {
  return parseTargetPolicyPayload(
    await cachedApiJson<unknown>(`${base}/api/targets/${encodeURIComponent(targetId)}`, options).promise,
  );
}
/** The 所有仓库 entry's read: the workspace defaults themselves plus the live count. */
export async function loadWorkspaceDefaults(
  base: string,
  options?: { force?: boolean },
): Promise<WorkspaceDefaultsPayload | null> {
  return parseWorkspaceDefaults(
    await cachedApiJson<unknown>(`${base}/api/targets/all`, options).promise,
  );
}
type TargetDetailData =
  | { kind: "target"; payload: TargetPolicyPayload }
  | { kind: "all"; payload: WorkspaceDefaultsPayload };
function cachedTargetDetail(base: string, targetId: string, all: boolean): TargetDetailData | null {
  const url = all
    ? `${base}/api/targets/all`
    : `${base}/api/targets/${encodeURIComponent(targetId)}`;
  const raw = cachedApiJson<unknown>(url).snapshot;
  if (all) {
    const payload = parseWorkspaceDefaults(raw);
    return payload === null ? null : { kind: "all", payload };
  }
  const payload = parseTargetPolicyPayload(raw);
  return payload === null ? null : { kind: "target", payload };
}
const ALL_TARGETS = "all";
/**
 * The repository detail page, one component for BOTH variants:
 * - `/dashboard/<ref>/repos/<uuid>` — one target's per-setting policy
 *   overrides and effective values, read from `GET /api/targets/<uuid>`;
 * - `/dashboard/<ref>/repos/all` — the fixed 所有仓库 row: the workspace
 *   defaults (which every inheriting target runs with) and the live count,
 *   read from `GET /api/targets/all`, with no inheritance switch or pause.
 *
 * The individual variant carries one tab the 所有仓库 row does not: 仓库配置
 * (`?tab=connection`) — the bound App identity and the destructive detach,
 * which need a target of their own. The other tabs are the same on both,
 * and the active one lives in the address bar (`?tab=insights|settings|
 * connection`; the bare path is 拉取请求), so a reload keeps the operator
 * where they were.
 *
 * Data plane: the page owns the read and the background reload. A background
 * failure rides the page notice so the loaded tab tree never unmounts under a
 * save, which would destroy the gate's typed draft.
 */
export function TargetDetailPage({ boot, targetId }: { boot: SpaBoot; targetId: string }) {
  const locale = boot.locale;
  const base = apiBase();
  const liveMemberships = useLiveMemberships(boot) ?? [];
  const all = targetId === ALL_TARGETS;
  const [data, setData] = useState<TargetDetailData | null>(() =>
    cachedTargetDetail(base, targetId, all),
  );
  const [state, setState] = useState<"loading" | "ok" | "missing" | "error">(
    data === null ? "loading" : "ok",
  );
  const [notice, setNotice] = useState<OpNotice | null>(null);
  const requestKey = `${base}\u0000${all ? "all" : targetId}`;
  // Warm data belongs to the address that produced it; a target switch must not
  // present A's payload as B's.
  const loaded = useRef<{ key: string; data: TargetDetailData } | null>(
    data === null ? null : { key: requestKey, data },
  );
  const [tab, setTab] = useState<TargetDetailTab>(() =>
    parseTargetDetailTab(window.location.search),
  );
  const isActivated = useActivatedTabs(tab);
  const [search, setSearch] = useState<AppDetailSearch>({
    tab: "settings",
    window: "30",
    repo: "",
    pr: "",
  });
  const requestRef = useRef(0);
  const load = useCallback(
    async ({ background = false, force = background }: { background?: boolean; force?: boolean } = {}): Promise<boolean> => {
      const stamp = ++requestRef.current;
      const snapshot = cachedTargetDetail(base, targetId, all);
      if (snapshot !== null) {
        loaded.current = { key: requestKey, data: snapshot };
        setData(snapshot);
        setState("ok");
      } else if (!background) {
        setNotice(null);
        setState("loading");
      }
      try {
        const next: TargetDetailData | null = all
          ? await loadWorkspaceDefaults(base, { force }).then((payload) =>
              payload === null ? null : { kind: "all" as const, payload },
            )
          : await loadTargetDetail(base, targetId, { force }).then((payload) =>
              payload === null ? null : { kind: "target" as const, payload },
            );
        if (stamp !== requestRef.current) return false;
        if (next === null) {
          if (background || snapshot !== null || loaded.current?.key === requestKey) {
            setNotice({ kind: "error", message: t(locale, "common.loadFailed") });
          } else setState("error");
          return false;
        }
        loaded.current = { key: requestKey, data: next };
        setData(next);
        setState("ok");
        setNotice(null);
        return true;
      } catch (error) {
        if (stamp !== requestRef.current) return false;
        const warm = snapshot !== null || loaded.current?.key === requestKey;
        if (!background && !all && error instanceof ApiError && error.status === 404 && !warm) {
          setState("missing");
        } else if (background || warm) {
          setNotice({ kind: "error", message: t(locale, "common.loadFailed") });
        } else {
          setState("error");
        }
        return false;
      }
    },
    [base, targetId, all, locale, requestKey],
  );
  useEffect(() => {
    void load();
    setTab(parseTargetDetailTab(window.location.search));
  }, [load]);
  useEffect(() => {
    const onPop = () => setTab(parseTargetDetailTab(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  function commitTab(next: string): void {
    const resolved = parseTargetDetailTab(`?tab=${next}`);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${targetDetailTabQuery(resolved)}`,
    );
    setTab(resolved);
  }
  if (state === "missing") {
    return (
      <TargetDetailShell locale={locale}>
        <EmptyState title={t(locale, "common.error.notFoundTitle")} />
      </TargetDetailShell>
    );
  }
  if (state === "error") {
    return (
      <TargetDetailShell locale={locale}>
        <ErrorState locale={locale} onRetry={() => void load()} />
      </TargetDetailShell>
    );
  }
  const warmData = loaded.current?.key === requestKey ? data : null;
  if (state === "loading" || warmData === null) {
    return (
      <TargetDetailShell locale={locale}>
        {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
        <PageSkeleton locale={locale} kind="forms" />
      </TargetDetailShell>
    );
  }
  let title: string;
  let description: string | undefined;
  if (warmData.kind === "all") {
    title = t(locale, "targets.allRepositories");
    description = repositoryCountLabel(locale, warmData.payload.target_count);
  } else {
    const { target } = warmData.payload;
    const name = targetRepositoryName(target);
    title = name === "" ? t(locale, "targets.status.uninstalled") : name;
    description = target.app_name ?? undefined;
  }
  const scope: ReadScope =
    warmData.kind === "all"
      ? { kind: "workspace" }
      : { kind: "target", targetId: warmData.payload.target.target_id };
  const canManage = canManageHere(boot);
  const addressedRef = workspaceRefOf(window.location.pathname) ?? boot.workspaceRef;
  const billingMembership =
    addressedRef == null
      ? undefined
      : liveMemberships.find((row) => row.id === addressedRef || row.slug === addressedRef);
  const billingCanManage =
    billingMembership !== undefined &&
    (billingMembership.role === "owner" || billingMembership.role === "admin");
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={title}
        description={description}
        backLink={<TargetDetailBackLink locale={locale} />}
      />
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      <Tabs value={tab} onValueChange={commitTab} className="gap-(--spacing-4)">
        <div className="relative w-full min-w-0">
          <TabsList
            variant="line"
            className="group-data-[orientation=horizontal]/tabs:h-10 w-full min-w-0 justify-start gap-4 overflow-x-auto border-b border-(--border-subtle) p-0"
          >
            <TabsTrigger value="pull-requests">{t(locale, "targets.tabPullRequests")}</TabsTrigger>
            <TabsTrigger value="insights">{t(locale, "targets.tabInsights")}</TabsTrigger>
            <TabsTrigger value="settings">{t(locale, "targets.settings.heading")}</TabsTrigger>
            {all ? null : (
              <TabsTrigger value="connection">{t(locale, "targets.connection.heading")}</TabsTrigger>
            )}
          </TabsList>
          <div
            data-slot="tabs-scroll-cue"
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-(--spacing-8) bg-linear-to-r from-transparent to-(--surface-page) sm:hidden"
          />
        </div>
        <TabsContent value="pull-requests" forceMount>
          {isActivated("pull-requests") ? (
            <AppPullRequestsTab
              locale={locale}
              scope={scope}
              search={search}
              onSearch={setSearch}
              deploymentMode={boot.deploymentMode}
              planId={billingMembership?.planId ?? null}
              canManage={billingCanManage}
            />
          ) : null}
        </TabsContent>
        <TabsContent value="insights" forceMount>
          {isActivated("insights") ? (
            <Suspense fallback={<PageSkeleton locale={locale} kind="forms" />}>
              <AppInsightsTab locale={locale} scope={scope} search={search} onSearch={setSearch} />
            </Suspense>
          ) : null}
        </TabsContent>
        <TabsContent value="settings" forceMount>
          {warmData.kind === "all" ? (
            <WorkspaceDefaultsTab
              locale={locale}
              payload={warmData.payload}
              canManage={canManage}
              onReload={load}
            />
          ) : (
            <TargetSettingsTab
              locale={locale}
              payload={warmData.payload}
              canManage={canManage}
              onReload={load}
            />
          )}
        </TabsContent>
        {warmData.kind === "target" ? (
          <TabsContent value="connection" forceMount>
            {tab === "connection" ? (
              <TargetConnectionTab
                locale={locale}
                payload={warmData.payload}
                canManage={canManage}
                onNotice={setNotice}
                onRemoved={() => navigate(`${apiBase()}/repos`)}
              />
            ) : null}
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  );
}
