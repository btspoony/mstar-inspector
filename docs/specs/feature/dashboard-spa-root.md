# Dashboard SPA Root Hero

## Summary

The Inspector SPA serves a minimal Dawn Brass Atelier Hero landing page on the bare root spellings `/` and `/index.html`. It sits outside the Dashboard sidebar shell and gives visitors one clear entry into `/dashboard`.

## Route contract

- `SPA_PAGES` includes `"home"`. `matchSpaRoute("/")` and `matchSpaRoute("/index.html")` both resolve to `{ page: "home", pathname }`.
- `/dashboard` and `/dashboard/apps` stay in `DASHBOARD_ROOT_PATHS`: they are redirect spellings, never pages (`matchSpaRoute` returns `null` for them, and the client router treats them as `unknown`).
- `SPA_PAGES` also includes `"prs"` and `"insights"`. `matchSpaRoute("/dashboard/<ref>/prs")` resolves to `{ page: "prs", pathname, workspaceRef }` and `matchSpaRoute("/dashboard/<ref>/insights")` to `{ page: "insights", pathname, workspaceRef }`. Both segments are members of `WORKSPACE_FAMILY_SEGMENTS` (`prsHomePath(ref)` returns `/dashboard/${ref}/prs`; `reposHomePath(ref)` stays `/dashboard/${ref}/repos`), so the Worker tenant gate classifies them as workspace routes.
- Legacy workspace bookmarks remain valid routes: `/dashboard/<ref>/repos`, `/dashboard/<ref>/repos/:targetId`, `/dashboard/<ref>/repos/all`, and `/dashboard/<ref>/members` all resolve to usable pages (`members` renders `MembersPage`).
- `/dashboard/<ref>/settings` accepts `?tab=members` via `parseWorkspaceSettingsTab` alongside `plan-usage`, `billing` (SaaS non-unlimited plans only), and `configuration`. The `members` tab itself is visible to every workspace role (owner, admin, and plain member); other `tab` values fall back to `plan-usage`.
- `pageDocumentTitle` maps `prs` to `nav.prs` and `insights` to `nav.insights` (in addition to `home` → `home.documentTitle`). The Worker SPA dispatch serves the same `index.html` shell for `/` and `/index.html`.

## Workspace landing and shell navigation contract

- **Role-aware landing:** `signedInLanding` in `src/dashboard/index.ts` picks the landing workspace ref first (preferred workspace id, else the single membership, else the first membership), then routes roles that pass `canManageRole(role)` (`owner` or `admin`) to `prsHomePath(id)` (`/dashboard/<id>/prs`) and plain `member` roles to `reposHomePath(id)` (`/dashboard/<id>/repos`) so a member never lands on the manager-only PR list's 403 face. `needsWorkspace` still resolves to `/dashboard`.
- **Grouped sidebar:** `buildSidebarModel` produces `Review` (`prs` with the live reviewing count, then `insights`) and `Configure` (`repos`, `bots`, `apps`, `settings`) groups via `groups` while keeping the flat `items` projection for callers that read it. `Members` is not a separate sidebar entry; `AppSidebar` mounts inside `Layout` with the L3b `Logo` and `TopUpPill`, and `isNavCurrent` highlights `prs` on both `/prs` and `?pr=` detail URLs (and `repos` on the bare `/dashboard` root).
- **Sidebar collapse:** `Layout` owns `sidebarCollapsed` state for desktop (`AppSidebar` toggles `w-56` ↔ `w-14` via its `collapsed` prop). The top-bar toggle (`data-slot="sidebar-collapse-toggle"`, `aria-expanded`, localized `aria-label`/`title` including the `[` hint) and the `[` keyboard shortcut toggle it; `[` is ignored when focus is in an `input`, `textarea`, `select`, or `contenteditable` target, or a dialog/Sheet is open. Narrow viewports (`< md`) keep `AppSidebarSheet` (`Sheet` drawer), and crossing into desktop closes an open drawer.
- **44px quiet top bar:** `header` keeps `h-11`, `bg-(--surface-shell)`, and `border-b border-(--border-subtle)`. It preserves `WorkspaceSwitcher` with its visible-content accessible name (no generic `aria-label` override), clickable breadcrumbs (`buildBreadcrumbModel`: `PR 队列` linking to `/prs`, or `PR 队列 / #<number>` when `?pr=` names a valid `owner/repo/number` ref; `质量洞察`; `设置 / 成员` for `settings?tab=members`), theme/locale/account/logout controls, and a `data-slot="reviewing-pulse"` indicator rendered only when `canManage` and at least one row from `parsePullRequestList` has `reviewing.state === "live"` (`403`/parse failures silently keep it at `0`). `PrQueueStream` refresh dispatches `mstar:pull-requests-updated` to re-read the count.

## Workspace PR queue, insights and settings members contract

- `/dashboard/<ref>/prs` (`PrQueuePage`) renders `AppPullRequestsTab` with `scope={{ kind: "workspace" }}` and URL-synced `AppDetailSearch` (`replaceState` on change, `popstate` listener to restore). The list branch renders `PrQueueStream` in three non-empty groups in fixed order:
  - `Reviewing` — `row.reviewing.state === "live"`, with a pulsing accent track and status dot;
  - `Needs attention` — not Reviewing and (`latest_review.verdict` lowercased contains `blocked` / `needs fixes` / `needs-fixes`, or `failure_count > 0`);
  - `Ready / Completed` — every remaining row.
  Only real `PullRequestRow` fields are rendered: `round` renders `R{round}` when present, `severity_counts` renders `must`/`should`/`nit` counts when present, and missing optional fields fall back to `verdict` and `failure_count` without rejecting the row. Toolbar controls are state filter pills (`all`/`reviewing`/`attention`/`ready` with live counts over the repo-filtered rows), a repository `Select`, keyword `Input` (case-insensitive match on `#number`, `title`, or `owner/repo`), and refresh `Button`. `j`/`k` move `data-active`/`aria-selected` row highlight, move DOM focus to the active row (stable `id` per row), and `Enter` opens the focused/active row via `onOpen` (while `Enter` on a button/link is left to native activation so it never double-opens), all ignored on editing targets or when a dialog/sheet is open. Below `xl` the column header and the `reviewing`/`round`/`verdict`/`lastSeen` cells are hidden; rows stack into exactly two lines (`queue-line-1` identity/title, `queue-line-2` state, optional unknown-reviewing cue, severity, failures) without horizontal overflow, and switch at `xl` to the aligned single-line 8-column layout; numeric columns use `font-mono tabular-nums`. `?pr=<owner>/<repo>/<number>` mounts `PullRequestDetail` in place of the list; opening a row writes `?pr=` with `replaceState`. `AppPullRequestsTab` and `PullRequestsListView` exports stay compatible.
- `/dashboard/<ref>/insights` (`InsightsPage`) renders `AppInsightsTab` with `scope={{ kind: "workspace" }}` and workspace-scoped `window`/`repo` search params from `AppDetailSearch`.
- `/dashboard/<ref>/settings?tab=members` mounts `<MembersPage embedded />` inside the `members` `TabsContent` (`MembersPage` defaults `embedded = false` so `/dashboard/<ref>/members` keeps its standalone `PageHeader`; `embedded` suppresses the duplicate heading). `members` is in `allowedTabs` for every workspace role and never issues plan-usage or billing reads on its own (only the shared shell `WorkspaceBillingProvider` reads run). The API role policy is `GET /api/members` = `read` (any workspace member) and `/api/members/invites*` = `write` (owner/admin only): a plain member sees a read-only embedded member list (no invite form, no row action menus, no pending-invites table, no error face) and issues no `/api/members/invites` requests, whereas owner/admin also see the invite form, row action menus, and pending-invites table. Existing `plan-usage`, `billing` permission/plan gating, and `configuration` content are unchanged. The settings `TabsList` uses `min-w-0 overflow-x-auto` (same class contract as `TargetsPage`) so four tabs at `375px` scroll inside the tab strip instead of overflowing the page container.
- All new/modified `src/spa/**` source obeys the Dawn Brass v0.7 semantic token rules: no hex literals, no palette utilities, no arbitrary geometry outside documented measures, no `prefers-color-scheme`, and no authored `dark:` variants (enforced by `tests/spa/visual-discipline.test.ts`).

## Visual harness contract

`tests/spa/atelier-u1-visual.html` and `tests/spa/atelier-u1-visual.tsx` mount `Layout` (with `AppSidebar`), `PrQueueStream`, `PrQueuePage`, `WorkspaceSettingsPage`, and `MembersPage` unmodified with synthetic in-memory fetch fixtures and `data-overflow-probe` containers. Query parameters: `view=queue|queue-detail|sidebar-collapsed|settings-members|legacy-members`, `theme=dark|light`, `locale=en|zh_CN`, `viewport=1440x900|375x812`, and optional `scenario=default|fallback-fields|member-readonly`. `window.__ATELIER_U1_HARNESS__.measure()` returns `{ documentOverflow, containerOverflows: [{ slot, overflow }], reviewingCount }` in pixels of horizontal overflow; the HTML comment documents the `configFile: false` Vite serve command.

## Hero page behavior

- `Layout` renders `home` through standalone chrome, just like `login`: no sidebar, no `WorkspaceMembershipsProvider`, no `WorkspaceBillingProvider`, no `SidebarProvider`, and no `TopUpCreditsModal`. Zero billing API reads are issued from this face.
- `pages.tsx` exempts `home` from the `needsWorkspace` and `supportOnly` early returns (same as `login`), so workspace setup and support-grant faces never replace the Hero.
- `HomePage` (`src/spa/pages/HomePage.tsx`) renders:
  - `data-slot="home-hero"` on its root element;
  - a decorative Dawn Brass Atelier Hero preview (`data-slot="home-hero-preview"`, `aria-hidden="true"`): a semantic-token optical delivery-score card combining card and shell surfaces, hairline borders, a `tone-accent-fg` score track, a `brand-mark-gold` accent star, and status-tone badges, rendered entirely in Tailwind utilities and inline SVG with no raster artwork asset;
  - the brand `Logo` plus the `nav.brand` wordmark;
  - one concise localized subtitle (`home.subtitle`, English and Chinese variants);
  - one primary CTA `<a href="/dashboard">` labeled `Enter Dashboard →` (`en`) or `进入 Dashboard →` (`zh_CN`);
  - a Dark/Light theme toggle that updates `document.documentElement.dataset.theme` and persists `light` | `dark` under the primary key `localStorage["mstar-theme"]` while mirroring the legacy `localStorage["mstar.dashboard.theme"]` key, plus a ZH/EN locale toggle posting `locale` to `/dashboard/locale` and writing `localStorage["mstar-locale"]` (`"zh"` | `"en"`).
- Styling uses semantic design tokens (`--surface-page`, `--text-primary`, `--text-secondary`, `--border-subtle`) and standard Tailwind classes only; `dark:` variants, literal hex colors, and arbitrary pixel geometry are disallowed.

## Cross-surface theme, locale and brand assets

- **Theme storage:** `src/spa/theme.ts` is the single SPA read/write path (`storedTheme`, `effectiveTheme`, `persistTheme`). Reads prefer `localStorage["mstar-theme"]` and fall back to `localStorage["mstar.dashboard.theme"]`; writes mirror both keys. The pre-paint scripts in `index.html`, `admin.html` and the SSR pages read `mstar-theme` first, then `mstar.dashboard.theme`, and leave `documentElement.dataset.theme` unset when neither value is valid, so the default is deterministic dark with no `prefers-color-scheme` fallback.
- **Locale sync:** the SPA keeps `localStorage["mstar-locale"]` (`"zh"` | `"en"`) aligned with the `mstar_locale` cookie (`en` | `zh_CN`). An explicit valid `mstar_locale` cookie wins: the SPA boot carries `localeExplicit: true` and the client mirrors the cookie value back into `mstar-locale` without posting. A localStorage-only preference that differs from the served locale triggers one guarded `POST /dashboard/locale` (guarded by `sessionStorage["mstar.locale.synced"]`) followed by a single reload; storage errors degrade silently. Locale forms on Dashboard, Home and Admin write `mstar-locale` on submit alongside the existing `/dashboard/locale` post.
- **MCP OAuth pages:** the `/mcp/oauth/authorize` workspace picker and error pages resolve their locale via `resolveLocale` (explicit cookie, then first `Accept-Language` tag, then English) and render `mcpOAuth.*` copy in English or Chinese.
- **L3b brand mark and SSR assets:** the favicon, the SPA `Logo` in `AppSidebar.tsx`, and the SSR `AUTH_MARK` share the sharp faceted-blade L3b geometry — a `brand-mark-navy` tile with a hairline inner stroke, two-tone lavender blade facets, and a `brand-mark-gold` four-point star. Facets paint from theme-aware semantic tokens (`tone-accent-fg` on dark; `tone-accent-bg` / `tone-accent-border` on light) with no literal hex in `src/spa/**` component/style source files. The static `src/spa/icon.svg` / `src/spa/icon.png` assets intentionally keep the L3b design hex values; the zero-hex rule applies to component/style source files scanned by `visual-discipline`. SSR `page()` links `<link rel="icon" type="image/svg+xml" href="/app-assets/favicon-l3b.svg">` and leads with an Outfit `@font-face` served from `/app-assets/outfit-latin-variable.woff2` (Latin `unicode-range`, no CJK override); the Vite `writeBundle` hook copies both files into `dist/spa/app-assets/` with zero CSP relaxation.

## Authentication and redirect behavior

- An unauthenticated visitor to `/` or `/index.html` receives the SPA boot with `login: null` and sees the Hero. The client-side guard in `src/spa/main.tsx` redirects unauthenticated visitors to `/dashboard/login` only when the route is neither `login` nor `home`, so bare `/` never auto-redirects to login.
- The unauthenticated redirect for protected Dashboard pages is unchanged: `/dashboard` and other non-login Dashboard routes still send an unauthenticated session to `/dashboard/login`.
- Clicking the CTA performs a full navigation to `/dashboard` (no client-side push), letting the server resolve workspace landing and session policy.

## Production vs staging/self-hosted routing boundary

- **Production (`inspector.mstar.page`):** the marketing Worker owns `inspector.mstar.page/*`, including bare `https://inspector.mstar.page/`. The Inspector production Worker deliberately does not route bare `/`; its `env.production.routes` patterns (such as `/dashboard*` and `/index.html`) continue to claim only their listed paths. `env.production.routes` and `containers` are unchanged by the root Hero feature.
- **Staging and self-hosted:** deployments served by the Inspector Worker itself answer bare `/` (and `/index.html`) through `spaDispatch` with this SPA Hero. Signed-in `/` requests may still be sent to the caller's workspace landing by existing server policy; `/index.html` serves the SPA shell directly.

## Code map

- `src/spa/routes.ts` — `SPA_PAGES`, `SpaRoute`, `matchSpaRoute`, `DASHBOARD_ROOT_PATHS`, `WORKSPACE_FAMILY_SEGMENTS`, `prsHomePath`/`reposHomePath`
- `src/spa/document-title.ts` — `PAGE_LABELS.home`
- `src/spa/main.tsx` — unauthenticated redirect guard
- `src/spa/pages.tsx` — early-return exemptions and `case "home"`
- `src/spa/Layout.tsx` — standalone chrome for `home`; grouped collapsible sidebar, top-bar breadcrumbs and reviewing pulse on Dashboard routes
- `src/spa/pages/HomePage.tsx` — Hero markup and controls
- `src/spa/shell.ts` / `src/dashboard/index.ts` — `buildSidebarModel` groups, `buildBreadcrumbModel`, and role-aware `signedInLanding` targets
- `src/spa/components/PrQueueStream.tsx` / `src/spa/pages/PrQueuePage.tsx` / `src/spa/pages/InsightsPage.tsx` — workspace PR queue stream and page, workspace insights page
- `src/spa/pages/WorkspaceSettingsPage.tsx` / `src/spa/pages/MembersPage.tsx` — `members` settings tab and `embedded` member management
- `tests/spa/atelier-u1-visual.html` / `tests/spa/atelier-u1-visual.tsx` — Atelier U1 visual fixture harness
