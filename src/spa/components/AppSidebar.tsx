import type { MouseEvent } from "react";
import { Bot, ChartLine, FolderGit2, GitPullRequest, LayoutGrid, Settings, ShieldCheck } from "lucide-react";
import { t } from "../../i18n";
import { formatCreditMicros } from "../pages/data";
import { deriveAllowanceSummary } from "../pages/workspace-plan-usage-model";
import { useOptionalWorkspaceBilling } from "../workspace-billing";
import { apiBase } from "../workspace-base";
import {
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@design-system";
import type { SidebarModel } from "../shell";
import { prefetchApiJson } from "../query-cache";
import { spaClick } from "../spa-click";
import styles from "./logo.module.css";

const NAV_ICONS = {
  prs: GitPullRequest,
  insights: ChartLine,
  repos: FolderGit2,
  apps: LayoutGrid,
  bots: Bot,
  settings: Settings,
} as const;

/** The reads each nav destination opens with; hover warms only reads that resolve through the cache. */
const NAV_DATA: Record<string, readonly string[]> = {
  repos: ["/api/targets"],
  apps: ["/api/apps", "/api/review-bots"],
  bots: ["/api/review-bots"],
};

const PAGE_CHUNKS: Record<string, () => Promise<unknown>> = {
  prs: () => import("../pages/AppPullRequestsTab"),
  insights: () => import("../pages/AppInsightsTab"),
  repos: () => import("../pages/TargetsPage"),
  apps: () => import("../pages/AppsPage"),
  bots: () => import("../pages/BotsPage"),
  settings: () => import("../pages/WorkspaceSettingsPage"),
};

function prefetchDestination(href: string): void {
  const segment = href.split("/").filter(Boolean).pop() ?? "";
  const base = href.slice(0, href.lastIndexOf("/"));
  for (const path of NAV_DATA[segment] ?? []) prefetchApiJson(`${base}${path}`);
  void PAGE_CHUNKS[segment]?.().catch(() => {});
}

/**
 * Brand mark: the sidebar wordmark mark is the single source —
 * the login face's wordmark echo imports this same silhouette instead of
 * duplicating it. Fills ride semantic brand-mark and accent tokens; default size is 24px.
 */
export function Logo() {
  return (
    <svg viewBox="0 0 512 512" width="24" height="24" aria-hidden="true" className="size-6 shrink-0">
      <rect width="512" height="512" rx="112" fill="var(--brand-mark-navy)" />
      <rect x="6" y="6" width="500" height="500" rx="106" fill="none" stroke="var(--border-default)" strokeWidth="6" strokeOpacity="0.68" />
      <polygon className={styles.facetHi} points="54,256 174,136 192,136 116,256" />
      <polygon className={styles.facetLo} points="54,256 116,256 192,376 174,376" />
      <polygon className={styles.facetHi} points="458,256 338,136 320,136 396,256" />
      <polygon className={styles.facetLo} points="458,256 396,256 320,376 338,376" />
      <path fill="var(--brand-mark-gold)" d="M256 104L286 224L374 256L286 288L256 408L226 288L138 256L226 224Z" />
    </svg>
  );
}

function closeOnNavigate(event: MouseEvent, onNavigate?: () => void): void {
  if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    onNavigate?.();
  }
}

type BalanceTier = "healthy" | "low" | "exhausted";
type TopUpPillModel = {
  tier: BalanceTier;
  label: string;
  remainingPercent: number;
  actionLabel: string | null;
  onActivate: () => void;
};

const PILL_TONE: Record<BalanceTier, { box: string; dot: string }> = {
  healthy: {
    box: "border border-(--border-subtle) bg-(--surface-recessed) text-(--text-secondary) hover:text-(--text-primary)",
    dot: "bg-(--brand-mark-gold)",
  },
  low: {
    box: "border border-(--tone-warn-border) bg-(--surface-recessed) text-(--text-secondary) hover:text-(--text-primary)",
    dot: "bg-(--tone-warn-solid)",
  },
  exhausted: {
    box: "border border-(--tone-danger-border) bg-(--surface-recessed) text-(--text-secondary) hover:text-(--text-primary)",
    dot: "bg-(--tone-danger-solid)",
  },
};

function useTopUpPillModel(onAfter?: () => void): TopUpPillModel | null {
  const billing = useOptionalWorkspaceBilling();
  if (
    billing === null ||
    !billing.usageEnabled ||
    billing.deploymentMode === "self-hosted" ||
    billing.billing === null ||
    billing.usage === null
  ) {
    return null;
  }
  const allowance = deriveAllowanceSummary(billing.usage, billing.billing);
  const tier: BalanceTier = allowance.exhausted ? "exhausted" : allowance.warning ? "low" : "healthy";
  const actionLabel =
    tier === "exhausted"
      ? billing.canManage
        ? t(billing.locale, "workspace.topUpPillTopUpAction")
        : null
      : tier === "low"
        ? t(billing.locale, "workspace.topUpPillLowAction")
        : null;
  return {
    tier,
    label: formatCreditMicros(allowance.availableMicros),
    remainingPercent:
      allowance.totalMicros > 0
        ? Math.max(0, Math.min(100, (allowance.availableMicros / allowance.totalMicros) * 100))
        : 0,
    actionLabel,
    onActivate: () => {
      onAfter?.();
      if (tier === "exhausted" && billing.canManage) {
        billing.openModal();
        return;
      }
      const href = `${apiBase()}/settings?tab=plan-usage`;
      window.history.pushState(null, "", href);
      window.dispatchEvent(new window.PopStateEvent("popstate"));
    },
  };
}

function TopUpPillInner({ model }: { model: TopUpPillModel }) {
  return (
    <>
      <span className="inline-flex min-w-0 items-center gap-(--spacing-2)">
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-(--radius-pill) ${PILL_TONE[model.tier].dot}`} />
        <span className="truncate tabular-nums">{model.label}</span>
      </span>
      {model.actionLabel !== null ? (
        <span className="shrink-0 font-semibold">{model.actionLabel}</span>
      ) : null}
    </>
  );
}

/** Mobile balance strip rendered directly after the shell `<header>`. */
export function MobileTopUpStrip() {
  const model = useTopUpPillModel();
  if (model === null) return null;
  return (
    <button
      type="button"
      data-slot="mobile-top-up-strip"
      data-balance-tier={model.tier}
      aria-label={model.actionLabel !== null ? `${model.label} · ${model.actionLabel}` : model.label}
      onClick={model.onActivate}
      className="flex w-full shrink-0 border-b border-(--border-subtle) bg-(--surface-shell) px-(--spacing-3) py-(--spacing-2) outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--focus-ring) md:hidden"
    >
      <span
        className={`flex w-full items-center justify-between gap-(--spacing-2) rounded-(--radius-control) px-2.5 py-1.5 text-left text-(length:--typo-label-12-size) font-medium ${PILL_TONE[model.tier].box}`}
      >
        <TopUpPillInner model={model} />
      </span>
    </button>
  );
}

function SidebarNavBody({
  model,
  onNavigate,
  collapsed = false,
}: {
  model: SidebarModel;
  onNavigate?: () => void;
  collapsed?: boolean;
}) {
  const pillModel = useTopUpPillModel(onNavigate);
  const groups: Array<{ id: string; label: string | null; items: SidebarModel["items"] }> =
    model.groups ?? [{ id: "all", label: null, items: model.items }];
  const brandWords = model.brand.trim().split(/\s+/);
  const brandTitle = brandWords.length > 1 ? brandWords.slice(0, -1).join(" ") : model.brand;
  const brandSub = brandWords.length > 1 ? brandWords[brandWords.length - 1] : "";
  return (
    <>
      <SidebarHeader className={`border-b border-sidebar-border ${collapsed ? "p-2" : "p-3"}`}>
        <a
          className={`flex items-center gap-2 rounded-sm px-2 py-1 text-sidebar-foreground no-underline outline-none transition-[color,background-color] duration-(--duration-base) ease-(--ease-in-out) hover:bg-sidebar-accent/40 hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring ${collapsed ? "justify-center px-0" : ""}`}
          href={model.brandHref}
          title={collapsed ? model.brand : undefined}
          onClick={(event) => {
            closeOnNavigate(event, onNavigate);
            spaClick(model.brandHref, event);
          }}
          onMouseEnter={() => prefetchDestination(model.brandHref)}
          onFocus={() => prefetchDestination(model.brandHref)}
        >
          <Logo />
          <span className={collapsed ? "sr-only" : "flex min-w-0 flex-col leading-tight"}>
            <span className="truncate text-sm font-semibold tracking-tight">{brandTitle}</span>
            {brandSub !== "" ? (
              <span className="truncate text-(length:--typo-label-12-size) tracking-(--typo-label-12-tracking) text-(--text-faint) uppercase">
                {brandSub}
              </span>
            ) : null}
          </span>
        </a>
      </SidebarHeader>
      <SidebarContent>
        {groups.map((group) => (
          <SidebarGroup key={group.id} className={collapsed ? "px-1 py-2" : "p-2"}>
            {group.label !== null ? (
              <SidebarGroupLabel className={collapsed ? "sr-only" : "text-xs text-(--text-muted)"}>
                {group.label}
              </SidebarGroupLabel>
            ) : null}
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => {
                  const Icon = NAV_ICONS[item.href.split("/").pop() as keyof typeof NAV_ICONS];
                  const reviewingCount = model.reviewingCount ?? 0;
                  const showReviewingCount = item.href.endsWith("/prs") && reviewingCount > 0;
                  const reposCount = model.reposCount ?? 0;
                  const showReposCount = item.href.endsWith("/repos") && reposCount > 0;
                  return (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        asChild
                        isActive={item.current}
                        tooltip={item.label}
                        className={`relative data-[active=true]:before:absolute data-[active=true]:before:-left-2 data-[active=true]:before:top-1.5 data-[active=true]:before:bottom-1.5 data-[active=true]:before:w-0.5 data-[active=true]:before:rounded-full data-[active=true]:before:bg-(--brand-mark-gold) data-[active=true]:bg-(--surface-raised) data-[active=true]:text-(--text-primary) data-[active=true]:shadow-[inset_0_0_0_1px_var(--border-default)] ${collapsed ? "justify-center" : ""}`}
                      >
                        <a
                          href={item.href}
                          aria-current={item.current ? "page" : undefined}
                          onClick={(event) => {
                            closeOnNavigate(event, onNavigate);
                            spaClick(item.href, event);
                          }}
                          onMouseEnter={() => prefetchDestination(item.href)}
                          onFocus={() => prefetchDestination(item.href)}
                        >
                          {Icon ? <Icon /> : null}
                          <span className={collapsed ? "sr-only" : undefined}>{item.label}</span>
                          {showReviewingCount ? (
                            <span
                              data-slot="nav-reviewing-count"
                              className={
                                collapsed
                                  ? "absolute top-0.5 right-0.5 inline-flex min-w-4 items-center justify-center rounded-(--radius-pill) bg-(--tone-accent-solid) px-1 font-mono text-xs leading-tight text-(--on-brand) tabular-nums"
                                  : "ml-auto font-mono text-xs tabular-nums text-(--text-muted)"
                              }
                            >
                              {reviewingCount}
                            </span>
                          ) : showReposCount ? (
                            <span
                              data-slot="nav-repos-count"
                              className={
                                collapsed
                                  ? "absolute top-0.5 right-0.5 inline-flex min-w-4 items-center justify-center rounded-(--radius-pill) bg-(--surface-inset) px-1 font-mono text-xs leading-tight text-(--text-secondary) tabular-nums"
                                  : "ml-auto font-mono text-xs tabular-nums text-(--text-muted)"
                              }
                            >
                              {reposCount}
                            </span>
                          ) : null}
                        </a>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      {pillModel !== null || model.operatorLink ? (
        <SidebarFooter className={`border-t border-sidebar-border ${collapsed ? "p-2" : "p-3"}`}>
          {pillModel !== null ? (
            <button
              type="button"
              data-slot="top-up-pill"
              data-balance-tier={pillModel.tier}
              aria-label={
                pillModel.actionLabel !== null
                  ? `${pillModel.label} · ${pillModel.actionLabel}`
                  : pillModel.label
              }
              onClick={pillModel.onActivate}
              className={`flex w-full items-center justify-between gap-(--spacing-2) rounded-(--radius-control) px-2.5 py-2 text-left text-(length:--typo-label-12-size) outline-none transition-colors duration-(--duration-base) ease-(--ease-in-out) focus-visible:ring-2 focus-visible:ring-(--focus-ring) ${collapsed ? "justify-center px-0" : ""} ${PILL_TONE[pillModel.tier].box}`}
            >
              {collapsed ? (
                <span aria-hidden="true" className={`size-2 shrink-0 rounded-(--radius-pill) ${PILL_TONE[pillModel.tier].dot}`} />
              ) : (
                <span className="w-full min-w-0">
                  <span className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-xs text-(--text-muted)">Credits</span>
                    <span className="truncate font-semibold text-(--text-primary) tabular-nums">{pillModel.label}</span>
                    {pillModel.actionLabel !== null ? (
                      <span className="shrink-0 font-semibold text-(--text-muted)">{pillModel.actionLabel}</span>
                    ) : null}
                  </span>
                  <span aria-hidden="true" className="mt-1.5 block h-1 w-full overflow-hidden rounded-full bg-(--surface-inset)">
                    <span
                      className="block h-full rounded-full bg-(--brand-mark-gold)"
                      style={{ width: `${pillModel.remainingPercent}%` }}
                    />
                  </span>
                </span>
              )}
            </button>
          ) : null}
          {model.operatorLink ? (
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  asChild
                  tooltip={model.operatorLink.label}
                  className={collapsed ? "justify-center" : undefined}
                >
                  <a
                    href={model.operatorLink.href}
                    onClick={(event) => closeOnNavigate(event, onNavigate)}
                  >
                    <ShieldCheck />
                    <span className={collapsed ? "sr-only" : undefined}>{model.operatorLink.label}</span>
                  </a>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          ) : null}
        </SidebarFooter>
      ) : null}
    </>
  );
}

export function AppSidebar({ model, collapsed = false }: { model: SidebarModel; collapsed?: boolean }) {
  return (
    <Sidebar
      collapsible="none"
      data-collapsed={collapsed ? "true" : "false"}
      data-state={collapsed ? "collapsed" : "expanded"}
      className={`h-full max-md:hidden shrink-0 overflow-hidden transition-[width] duration-(--duration-base) ease-(--ease-in-out) ${collapsed ? "w-14" : ""}`}
      role="navigation"
      aria-label={model.navLabel}
    >
      <SidebarNavBody model={model} collapsed={collapsed} />
    </Sidebar>
  );
}

/**
 * Narrow-screen (< md) navigation drawer content. Rendered inside the shell's
 * Sheet root so the header's SheetTrigger owns open/close focus return.
 */
export function AppSidebarSheet({
  model,
  onNavigate,
  onCloseAutoFocus,
}: {
  model: SidebarModel;
  onNavigate: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <SheetContent
      side="left"
      className="w-72 max-w-[85vw] gap-0 bg-sidebar p-0 text-sidebar-foreground md:hidden"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <SheetHeader className="sr-only">
        <SheetTitle>{model.brand}</SheetTitle>
        <SheetDescription>{model.navLabel}</SheetDescription>
      </SheetHeader>
      <nav className="flex h-full min-h-0 flex-col" aria-label={model.mobileNavLabel}>
        <SidebarNavBody model={model} onNavigate={onNavigate} />
      </nav>
    </SheetContent>
  );
}
