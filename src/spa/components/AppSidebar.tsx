import { Bot, FolderGit2, LayoutGrid, Settings, ShieldCheck, Users } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@design-system";
import type { SidebarModel } from "../shell";
import { prefetchApiJson } from "../query-cache";
import { spaClick } from "../spa-click";

const NAV_ICONS = { repos: FolderGit2, apps: LayoutGrid, bots: Bot, members: Users, settings: Settings } as const;

/** The reads each nav destination opens with; hover warms them before the click. */
const NAV_DATA: Record<string, readonly string[]> = {
  repos: ["/api/targets"],
  apps: ["/api/apps", "/api/review-bots"],
  bots: ["/api/review-bots"],
  members: ["/api/members"],
};

const PAGE_CHUNKS: Record<string, () => Promise<unknown>> = {
  repos: () => import("../pages/TargetsPage"),
  apps: () => import("../pages/AppsPage"),
  bots: () => import("../pages/BotsPage"),
  members: () => import("../pages/MembersPage"),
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
 * duplicating it. Color rides `currentColor` (`text-primary` = brand-700
 * through the shadcn bridge); size is set at the usage site.
 */
export function Logo() {
  return (
    <svg className="size-6 shrink-0 text-primary" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M12 4 L13.2 10.2 L20 12 L13.2 13.8 L12 20 L10.8 13.8 L4 12 L10.8 10.2 Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function AppSidebar({ model }: { model: SidebarModel }) {
  return (
    <Sidebar collapsible="none" className="h-full" role="navigation" aria-label={model.navLabel}>
      <SidebarHeader className="border-b border-sidebar-border p-3">
        <a
          className="flex items-center gap-2 rounded-sm px-2 py-1 text-sidebar-foreground no-underline outline-none transition-[color,background-color] duration-(--duration-base) ease-(--ease-in-out) hover:bg-sidebar-accent/40 hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          href={model.brandHref}
          onClick={(event) => spaClick(model.brandHref, event)}
          onMouseEnter={() => prefetchDestination(model.brandHref)}
          onFocus={() => prefetchDestination(model.brandHref)}
        >
          <Logo />
          <span className="truncate text-sm font-semibold tracking-tight">{model.brand}</span>
        </a>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="p-3">
          <SidebarGroupContent>
            <SidebarMenu>
              {model.items.map((item) => {
                const Icon = NAV_ICONS[item.href.split("/").pop() as keyof typeof NAV_ICONS];
                return (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton asChild isActive={item.current} tooltip={item.label}>
                      <a
                        href={item.href}
                        aria-current={item.current ? "page" : undefined}
                        onClick={(event) => spaClick(item.href, event)}
                        onMouseEnter={() => prefetchDestination(item.href)}
                        onFocus={() => prefetchDestination(item.href)}
                      >
                        {Icon ? <Icon /> : null}
                        <span>{item.label}</span>
                      </a>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      {model.operatorLink ? (
        <SidebarFooter className="border-t border-sidebar-border p-3">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild tooltip={model.operatorLink.label}>
                <a href={model.operatorLink.href}>
                  <ShieldCheck />
                  <span>{model.operatorLink.label}</span>
                </a>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      ) : null}
    </Sidebar>
  );
}
