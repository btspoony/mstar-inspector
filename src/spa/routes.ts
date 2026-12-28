/**
 * Enumerated SPA pages (the `SPA_PAGES` interface; the four workspace
 * surfaces — repositories, apps, members, settings — the App detail and login).
 *
 * The repository overview is the dashboard default. `/dashboard` and the
 * retired `/dashboard/apps` spelling are not pages: both answer one redirect to
 * `/dashboard/<workspaceRef>/repos`, whose ref the Worker's landing policy
 * names. Under `strict` the same pages live under the workspace prefix
 * (`/dashboard/<workspaceRef>/apps…`) — the Worker's tenant gate admits those
 * paths and this matcher serves their shell. History fallback is this matcher,
 * not wrangler `not_found_handling`.
 */
export const SPA_PAGES = [
  "home",
  "repos",
  "apps",
  "members",
  "settings",
  "login",
  "app-detail",
  "bot-detail",
  "bots",
  "onboarding",
  "prs",
  "insights",
] as const;
export type SpaPageId = (typeof SPA_PAGES)[number];
/**
 * `workspaceRef` is the workspace segment — an id or a slug — and is present
 * exactly on a workspace-scoped route: the legacy App paths carry no prefix and
 * therefore no field.
 */
export type SpaRoute =
  | { page: "home"; pathname: string }
  | { page: "repos"; pathname: string; workspaceRef: string; targetId?: string }
  | { page: "prs"; pathname: string; workspaceRef: string }
  | { page: "insights"; pathname: string; workspaceRef: string }
  | { page: "apps"; pathname: string; workspaceRef: string }
  | { page: "members"; pathname: string; workspaceRef: string }
  | { page: "settings"; pathname: string; workspaceRef: string }
  | { page: "login"; pathname: "/dashboard/login" }
  | { page: "app-detail"; pathname: string; appId: string; workspaceRef?: string }
  | { page: "bot-detail"; pathname: string; botId: string; workspaceRef: string }
  | { page: "bots"; pathname: string; workspaceRef: string }
  | { page: "onboarding"; pathname: string; workspaceRef: string };
/**
 * First path segments that can never name a workspace (today's routes). ONE
 * set for the SPA matcher and the Worker's route-family gate
 * (`src/dashboard/index.ts`), so a reserved word can never be captured as a
 * workspace on either side of the bundle boundary.
 *
 * Reserved words occupy the FIRST segment after the mount; the route family
 * below is the SECOND. The Worker admits only `apps`, `members` and `api` —
 * `repos` and `settings` are SPA page paths with no Worker route under
 * `/<ref>/` — so the two lists are not interchangeable; only the reserved set
 * is shared verbatim.
 */
export const RESERVED_WORKSPACE_SLUGS: ReadonlySet<string> = new Set([
  "apps",
  "api",
  "oauth",
  "members",
  "login",
  "logout",
  "manifest",
  "locale",
  "healthz",
]);
export const WORKSPACE_FAMILY_SEGMENTS = [
  "repos",
  "apps",
  "members",
  "settings",
  "api",
  "review-bots",
  "bots",
  "onboarding",
  "prs",
  "insights",
] as const;
const WORKSPACE_REF_PATH = new RegExp(
  `^/dashboard/([^/]+)/(?:${WORKSPACE_FAMILY_SEGMENTS.join("|")})(?:/|$)`,
);
export function workspaceRefOf(pathname: string): string | null {
  const ref = WORKSPACE_REF_PATH.exec(pathname)?.[1];
  return ref !== undefined && !RESERVED_WORKSPACE_SLUGS.has(ref) ? ref : null;
}
/**
 * The same path with its workspace segment replaced — every other segment and
 * the query are preserved, so a renamed workspace lands on the SAME page under
 * its new ref. A retired `targets` path is rewritten to its live `repos`
 * spelling FIRST, so a switch from a bookmark lands on the page it names rather
 * than the unknown-path stub. Null when the pathname carries no workspace
 * segment (a deployment-level page has nothing to rewrite).
 */
export function replaceWorkspaceRef(pathname: string, nextRef: string): string | null {
  const live = targetsFamilyRedirect(pathname) ?? pathname;
  const match = /^\/dashboard\/([^/]+)(\/.*)?$/.exec(live);
  if (!match || match[1] === undefined || RESERVED_WORKSPACE_SLUGS.has(match[1])) return null;
  return `/dashboard/${nextRef}${match[2] ?? ""}`;
}
const APP_DETAIL_PATH = /^\/dashboard\/apps\/([^/]+)$/;
const WORKSPACE_REPOS_PATH = /^\/dashboard\/([^/]+)\/repos$/;
const WORKSPACE_PRS_PATH = /^\/dashboard\/([^/]+)\/prs$/;
const WORKSPACE_INSIGHTS_PATH = /^\/dashboard\/([^/]+)\/insights$/;
const WORKSPACE_REPOS_DETAIL_PATH = /^\/dashboard\/([^/]+)\/repos\/([^/]+)$/;
const WORKSPACE_APPS_PATH = /^\/dashboard\/([^/]+)\/apps$/;
const WORKSPACE_BOTS_PATH = /^\/dashboard\/([^/]+)\/bots$/;
const WORKSPACE_BOT_DETAIL_PATH = /^\/dashboard\/([^/]+)\/bots\/([^/]+)$/;
const WORKSPACE_MEMBERS_PATH = /^\/dashboard\/([^/]+)\/members$/;
const WORKSPACE_SETTINGS_PATH = /^\/dashboard\/([^/]+)\/settings$/;
const WORKSPACE_ONBOARDING_PATH = /^\/dashboard\/([^/]+)\/onboarding$/;
const WORKSPACE_APP_DETAIL_PATH = /^\/dashboard\/([^/]+)\/apps\/([^/]+)$/;
const WORKSPACE_APP_SETTINGS_PATH = /^\/dashboard\/([^/]+)\/apps\/([^/]+)\/settings$/;
const WORKSPACE_APP_BOT_PATH = /^\/dashboard\/([^/]+)\/apps\/([^/]+)\/bot$/;
/**
 * The two dashboard root spellings — `/dashboard` and the retired
 * `/dashboard/apps` page. Neither is a page: the overview is workspace-scoped,
 * so both answer one redirect to the addressed workspace's repository
 * overview. Only the Worker can name that ref (it reads the session's sole
 * workspace, else the login's first membership), so the target is
 * {@link reposHomePath} of a ref it resolves — never something this matcher
 * could decide.
 */
export const DASHBOARD_ROOT_PATHS: ReadonlySet<string> = new Set(["/dashboard", "/dashboard/apps"]);
/** The repository overview of `ref` — `reposHomePath` stays the plain-member landing. */
export function reposHomePath(ref: string): string {
  return `/dashboard/${ref}/repos`;
}
/** The workspace PR queue of `ref` — the manager landing. */
export function prsHomePath(ref: string): string {
  return `/dashboard/${ref}/prs`;
}
const RETIRED_TARGETS_LIST_PATH = /^\/dashboard\/([^/]+)\/targets$/;
const RETIRED_TARGETS_DETAIL_PATH = /^\/dashboard\/([^/]+)\/targets\/([^/]+)$/;
/**
 * The repository address a retired `targets` path resolves to, or null for any
 * other path. The family was renamed to `repos`; a bookmark from before the
 * rename would otherwise reach no page at all, so both spellings answer ONE 302
 * with their target segment carried over — the SAME repository, never the
 * overview when the path named one.
 *
 * The ref's own validity is not judged here: an unknown or foreign ref lands on
 * a page whose read answers the outsider 404, exactly as the live spelling does.
 */
export function targetsFamilyRedirect(pathname: string): string | null {
  const [, listRef] = RETIRED_TARGETS_LIST_PATH.exec(pathname) ?? [];
  if (listRef !== undefined) return reposHomePath(listRef);
  const [, detailRef, targetId] = RETIRED_TARGETS_DETAIL_PATH.exec(pathname) ?? [];
  if (detailRef !== undefined && targetId !== undefined) {
    return `${reposHomePath(detailRef)}/${targetId}`;
  }
  return null;
}
/**
 * The bot-directory address the legacy Apps `?tab=bots` spelling resolves to,
 * or null for any other path or tab. The bots tab retired into `/bots` when
 * the directory split; a bookmark from before the split answers ONE 302 to
 * the same workspace's `/bots` rather than falling back to the Apps default.
 */
export function legacyBotsTabRedirect(pathname: string, search: string): string | null {
  if (new URLSearchParams(search).get("tab") !== "bots") return null;
  const match = /^\/dashboard\/([^/]+)\/apps$/.exec(pathname);
  if (match === null || match[1] === undefined) return null;
  if (RESERVED_WORKSPACE_SLUGS.has(match[1])) return null;
  return `/dashboard/${match[1]}/bots`;
}
/**
 * The app-detail address a retired path spelling resolves to, or null for any
 * other path. Both spellings of the settings face — `…/apps/:appId/settings`
 * and the bot page's `…/apps/:appId/bot` — answer ONE redirect to the tab's own
 * query address and never render a page. That query spelling is the canonical
 * address, so `search` no longer decides the answer — the parameter stays for
 * the dispatch call site's shape. Only the workspace-scoped family can match:
 * the legacy `/dashboard/apps…` family is a 404 before SPA dispatch.
 */
export function settingsTabRedirect(pathname: string, _search: string): string | null {
  const [, ref, appId] = WORKSPACE_APP_SETTINGS_PATH.exec(pathname) ?? [];
  if (ref !== undefined && appId !== undefined) return `/dashboard/${ref}/apps/${appId}?tab=settings`;
  const [, botRef, botAppId] = WORKSPACE_APP_BOT_PATH.exec(pathname) ?? [];
  if (botRef !== undefined && botAppId !== undefined) {
    return `/dashboard/${botRef}/apps/${botAppId}?tab=settings`;
  }
  return null;
}
/**
 * ONE matcher entry / page id serves `/dashboard/apps/:appId` and its
 * workspace twin `/dashboard/<workspaceRef>/apps/:appId` — the App detail,
 * whose tabs are query-derived (`?tab=settings|installations`). The retired
 * `/settings` and `/bot` sub-paths are redirects, not pages, so a sub-path
 * never matches here.
 *
 * The repository overview is `/dashboard/<workspaceRef>/repos`, and one
 * repository is `…/repos/:targetId` — a target UUID, or the legacy `all`
 * compatibility address (matched here, redirected client-side by
 * `TargetDetailPage`). The two dashboard roots are redirects
 * ({@link DASHBOARD_ROOT_PATHS}), never pages.
 */
export function matchSpaRoute(pathname: string): SpaRoute | null {
  if (pathname === "/" || pathname === "/index.html") return { page: "home", pathname };
  if (pathname === "/dashboard/login") return { page: "login", pathname };
  const workspaceRef = workspaceRefOf(pathname);
  if (workspaceRef !== null) {
    if (WORKSPACE_REPOS_PATH.test(pathname)) return { page: "repos", pathname, workspaceRef };
    if (WORKSPACE_PRS_PATH.test(pathname)) return { page: "prs", pathname, workspaceRef };
    if (WORKSPACE_INSIGHTS_PATH.test(pathname)) return { page: "insights", pathname, workspaceRef };
    if (WORKSPACE_APPS_PATH.test(pathname)) return { page: "apps", pathname, workspaceRef };
    if (WORKSPACE_BOTS_PATH.test(pathname)) return { page: "bots", pathname, workspaceRef };
    if (WORKSPACE_MEMBERS_PATH.test(pathname)) return { page: "members", pathname, workspaceRef };
    if (WORKSPACE_SETTINGS_PATH.test(pathname)) return { page: "settings", pathname, workspaceRef };
    if (WORKSPACE_ONBOARDING_PATH.test(pathname)) return { page: "onboarding", pathname, workspaceRef };
    const targetId = WORKSPACE_REPOS_DETAIL_PATH.exec(pathname)?.[2];
    if (targetId) return { page: "repos", pathname, workspaceRef, targetId };
    const botId = WORKSPACE_BOT_DETAIL_PATH.exec(pathname)?.[2];
    if (botId) return { page: "bot-detail", pathname, botId, workspaceRef };
    const appId = WORKSPACE_APP_DETAIL_PATH.exec(pathname)?.[2];
    if (appId) return { page: "app-detail", pathname, appId, workspaceRef };
    return null;
  }
  const legacyAppId = APP_DETAIL_PATH.exec(pathname)?.[1];
  if (!legacyAppId) return null;
  return { page: "app-detail", pathname, appId: legacyAppId };
}
/**
 * HTML navigation vs API/test clients. Default Request Accept is star/star
 * (legacy tests, curl) and must NOT take the SPA path.
 */
export function wantsHtml(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  return acceptHeader.split(",").some((part) => part.trim().toLowerCase().startsWith("text/html"));
}
export function isSpaAssetPath(pathname: string): boolean {
  return pathname.startsWith("/app-assets/");
}
/**
 * Hashed bundle files never change under their own URL. `vite.config.ts`
 * writes the same rule into `dist/spa/_headers` for the edge, and spa-dispatch
 * applies it when the Worker answers the request.
 */
export const APP_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
