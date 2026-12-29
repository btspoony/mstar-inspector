import { t, type DictionaryKey, type Locale } from "../i18n";
import { NAV_GROUPS, NAV_ITEMS, type NavGroupId } from "../i18n/nav";
import type { SpaBoot } from "./boot";
import { matchSpaRoute, workspaceRefOf, type SpaPageId } from "./routes";
import { pullRequestRefOf, type PullRequestRow } from "./pages/data";

export { BREADCRUMB_LABELS_EVENT } from "./pages/data";

export type BreadcrumbEntityLabels = {
  repoLabel?: string | null;
  botLabel?: string | null;
  appLabel?: string | null;
};

export type BreadcrumbLabelsEventDetail = {
  targetId?: string;
  repoLabel?: string | null;
  botId?: string;
  botLabel?: string | null;
  appId?: string;
  appLabel?: string | null;
};

export type ShellNavItem = { href: string; label: string; current: boolean };
export type SidebarNavGroup = { id: NavGroupId; label: string; items: ShellNavItem[] };
export type BreadcrumbSegment = { label: string; href?: string; current: boolean };

export type SidebarModel = {
  brand: string;
  brandHref: string;
  navLabel: string;
  mobileNavLabel: string;
  items: ShellNavItem[];
  groups?: SidebarNavGroup[];
  reviewingCount?: number;
  reposCount?: number;
  operatorLink?: { href: string; label: string };
};

type NavbarModel = {
  languageLabel: string;
  languageTarget: Locale;
  accountLabel: string | null;
  logoutLabel: string;
};

export function otherLocale(locale: Locale): Locale {
  return locale === "en" ? "zh_CN" : "en";
}

/** Locked chrome copy: `{name (login)}` when both differ, else login. */
export function accountDisplay(boot: Pick<SpaBoot, "login" | "name">): string | null {
  if (!boot.login) return null;
  if (boot.name && boot.name !== boot.login) return `${boot.name} (${boot.login})`;
  return boot.login;
}

/**
 * The sidebar nav is workspace-scoped throughout and grouped into Review
 * (PR queue, insights) and Configure (repositories, bots, apps, settings).
 * Members has no standalone entry (`/members` remains reachable under settings
 * and bookmarks); the dashboard root still highlights Repositories.
 */
export function isNavCurrent(href: string, pathname: string): boolean {
  const path = pathname.split("?")[0] ?? pathname;
  if (href === "/dashboard/repos" || /^\/dashboard\/[^/]+\/repos$/.test(href)) {
    return (
      path === "/dashboard" ||
      path === href ||
      path.startsWith(`${href}/`) ||
      (href === "/dashboard/repos" && (path === "/dashboard/apps" || path.startsWith("/dashboard/repos/")))
    );
  }
  return path === href || path.startsWith(`${href}/`);
}

function navHref(baseHref: string, workspaceRef: string | null): string {
  return workspaceRef === null ? baseHref : `/dashboard/${workspaceRef}${baseHref.slice("/dashboard".length)}`;
}

export function buildSidebarModel(boot: SpaBoot, pathname: string): SidebarModel {
  const path = pathname.split("?")[0] ?? pathname;
  const workspaceRef =
    workspaceRefOf(path) ?? boot.workspaceRef ?? boot.memberships?.[0]?.id ?? null;
  const restricted = boot.needsWorkspace === true || boot.supportOnly === true;
  const entries = restricted
    ? []
    : NAV_ITEMS.map((item) => {
        const href = navHref(item.href, workspaceRef);
        return {
          group: item.group,
          item: { href, label: t(boot.locale, item.labelKey), current: isNavCurrent(href, path) },
        };
      });
  const items = entries.map((entry) => entry.item);
  const groups = restricted
    ? []
    : NAV_GROUPS.map((group) => ({
        id: group.id,
        label: t(boot.locale, group.labelKey),
        items: entries.filter((entry) => entry.group === group.id).map((entry) => entry.item),
      })).filter((group) => group.items.length > 0);
  return {
    brand: t(boot.locale, "nav.brand"),
    brandHref: workspaceRef === null ? "/dashboard" : `/dashboard/${workspaceRef}/repos`,
    navLabel: t(boot.locale, "nav.primary"),
    mobileNavLabel: t(boot.locale, "nav.mobileNavigation"),
    items,
    groups,
    reviewingCount: 0,
    reposCount: 0,
    ...(boot.isOperator === true
      ? { operatorLink: { href: "/_internal_admin", label: t(boot.locale, "nav.platformOperations") } }
      : {}),
  };
}

export const PULL_REQUESTS_UPDATED_EVENT = "mstar:pull-requests-updated";
export const LOCATION_UPDATED_EVENT = "mstar:location-updated";

export function countLiveReviewing(rows: readonly Pick<PullRequestRow, "reviewing">[]): number {
  return rows.filter((row) => row.reviewing.state === "live").length;
}

const BREADCRUMB_LABELS: Record<SpaPageId, DictionaryKey> = {
  home: "home.documentTitle",
  repos: "nav.targets",
  prs: "nav.prs",
  insights: "nav.insights",
  apps: "nav.apps",
  bots: "nav.bots",
  members: "nav.members",
  settings: "nav.settings",
  login: "login.heading",
  "app-detail": "appDetail.documentPage",
  "bot-detail": "bots.overviewTitle",
  onboarding: "manifest.onboarding.title",
};

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Internal opaque ids (`tgt_*`, `app_*`/`bot-*`/`bot_*` slugs, UUIDs) never render raw in the topbar breadcrumb. */
function isOpaqueEntityId(value: string): boolean {
  return /^tgt_/i.test(value) || /^bot[-_]/i.test(value) || /^app_/i.test(value) || UUID_LIKE.test(value);
}

export function buildBreadcrumbModel(
  locale: Locale,
  pathname: string,
  search = "",
  entityLabels: BreadcrumbEntityLabels = {},
): BreadcrumbSegment[] {
  const route = matchSpaRoute(pathname);
  const params = new URLSearchParams(search);
  const wsRef = workspaceRefOf(pathname);
  if (route?.page === "prs") {
    const href = wsRef === null ? "/dashboard/prs" : `/dashboard/${wsRef}/prs`;
    const rawPr = params.get("pr");
    const ref = rawPr === null ? null : pullRequestRefOf(rawPr);
    const label = t(locale, "nav.prs");
    if (ref === null) return [{ label, current: true }];
    return [
      { label, href, current: false },
      { label: `#${ref.number}`, current: true },
    ];
  }
  // `/repos/all` only lives to redirect into workspace destinations; never label it.
  if (route?.page === "repos" && route.targetId !== undefined && route.targetId !== "all") {
    const listLabel = t(locale, "nav.targets");
    const repoParam = params.get("repo");
    const repoLabel =
      repoParam !== null && repoParam !== "" && !isOpaqueEntityId(repoParam)
        ? repoParam
        : entityLabels?.repoLabel != null && entityLabels.repoLabel !== "" && !isOpaqueEntityId(entityLabels.repoLabel)
          ? entityLabels.repoLabel
          : isOpaqueEntityId(route.targetId)
            ? null
            : route.targetId;
    if (repoLabel === null) return [{ label: listLabel, current: true }];
    const rawPr = params.get("pr");
    const prRef = rawPr === null ? null : pullRequestRefOf(rawPr);
    if (prRef !== null) {
      return [
        { label: listLabel, href: navHref("/dashboard/repos", wsRef), current: false },
        {
          label: repoLabel,
          href: navHref(`/dashboard/repos/${encodeURIComponent(route.targetId)}`, wsRef),
          current: false,
        },
        { label: `#${prRef.number}`, current: true },
      ];
    }
    return [
      { label: listLabel, href: navHref("/dashboard/repos", wsRef), current: false },
      { label: repoLabel, current: true },
    ];
  }
  if (route?.page === "bot-detail") {
    const botLabel =
      entityLabels?.botLabel != null &&
      entityLabels.botLabel !== "" &&
      !isOpaqueEntityId(entityLabels.botLabel)
        ? entityLabels.botLabel
        : isOpaqueEntityId(route.botId)
          ? t(locale, "nav.botDetailFallback")
          : route.botId;
    return [
      { label: t(locale, "nav.bots"), href: navHref("/dashboard/bots", wsRef), current: false },
      { label: botLabel, current: true },
    ];
  }
  if (route?.page === "app-detail") {
    const listLabel = t(locale, "nav.apps");
    const appLabel =
      entityLabels?.appLabel != null && entityLabels.appLabel !== "" && !isOpaqueEntityId(entityLabels.appLabel)
        ? entityLabels.appLabel
        : isOpaqueEntityId(route.appId)
          ? null
          : route.appId;
    if (appLabel === null) return [{ label: listLabel, current: true }];
    return [
      { label: listLabel, href: navHref("/dashboard/apps", wsRef), current: false },
      { label: appLabel, current: true },
    ];
  }
  if (route?.page === "settings") {
    return [{ label: t(locale, "nav.settings"), current: true }];
  }
  const key = route === null ? null : BREADCRUMB_LABELS[route.page];
  return [{ label: key === null ? t(locale, "nav.brand") : t(locale, key), current: true }];
}

/**
 * The switcher's list: the login's workspace memberships (the boot's
 * server-resolved rows, patched in place by an in-page rename) with the CURRENT
 * path's workspace marked.
 *
 * A path segment addresses a workspace by EITHER identifier — the stable `id`
 * or the readable `slug` (they are equal until a platform operator sets one) —
 * so the current row matches on both while the value shown and navigated to is
 * always the `id` (a switch target never depends on a value someone can change).
 * Null only when the login belongs to no workspace at all: an empty list is not
 * a choice.
 *
 * `target` is how a pick moves: `replace` rewrites the current path's workspace
 * segment, so the page stays the same page under another workspace. A path with
 * no workspace segment (the dashboard root, `/index.html`) has nothing to
 * rewrite — there the control is a NAVIGATOR and a pick opens that workspace's
 * repository overview, the dashboard default.
 *
 * `currentRef` is the `id` of the membership the pathname names, else null:
 * the path can carry an identifier this login no longer lists (a renamed slug,
 * a revoked membership), or name no workspace at all. Then the control
 * marks NO row — a wrong current row is worse than none, so there is no
 * fallback to the first membership.
 *
 * `currentPlan` is that same membership row's plan NAME: the URL decides which
 * workspace the shell is scoped to, so the plan chip has to follow the URL, not
 * the document's boot-time workspace. Absent when no row is current, and on
 * `self-hosted`, whose rows carry no plan (no chip there).
 */
export type WorkspaceSwitcherModel = {
  label: string;
  currentRef: string | null;
  currentPlan?: string;
  target: "replace" | "repos";
  options: Array<{ ref: string; name: string }>;
};

export function buildWorkspaceSwitcherModel(
  boot: SpaBoot,
  pathname: string,
): WorkspaceSwitcherModel | null {
  const memberships = boot.memberships ?? [];
  if (memberships.length === 0) return null;
  const options = memberships.map(({ id, name }) => ({ ref: id, name }));
  const label = t(boot.locale, "nav.workspaceSwitcher");
  const pathRef = workspaceRefOf(pathname);
  const current =
    pathRef === null ? undefined : memberships.find((m) => pathRef === m.id || pathRef === m.slug);
  return {
    label,
    currentRef: current?.id ?? null,
    currentPlan: current?.plan,
    target: pathRef === null ? "repos" : "replace",
    options,
  };
}

/**
 * The live membership row a path ref names, or null when this login lists no
 * such workspace. A segment may address the workspace by EITHER identifier
 * (the stable `id` or the readable `slug`), which is why every caller that
 * needs the row's role resolves it here.
 */
export function workspaceMembershipForRef(
  boot: SpaBoot,
  ref: string | null,
): NonNullable<SpaBoot["memberships"]>[number] | null {
  if (ref === null) return null;
  return (boot.memberships ?? []).find((m) => ref === m.id || ref === m.slug) ?? null;
}

export function buildNavbarModel(boot: SpaBoot): NavbarModel {
  return {
    languageLabel: t(boot.locale, "nav.language"),
    languageTarget: otherLocale(boot.locale),
    accountLabel: accountDisplay(boot),
    logoutLabel: t(boot.locale, "nav.logout"),
  };
}
