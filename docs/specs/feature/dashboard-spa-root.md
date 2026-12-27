# Dashboard SPA Root Hero

## Summary

The Inspector SPA serves a minimal Dawn Brass Atelier Hero landing page on the bare root spellings `/` and `/index.html`. It sits outside the Dashboard sidebar shell and gives visitors one clear entry into `/dashboard`.

## Route contract

- `SPA_PAGES` includes `"home"`. `matchSpaRoute("/")` and `matchSpaRoute("/index.html")` both resolve to `{ page: "home", pathname }`.
- `/dashboard` and `/dashboard/apps` stay in `DASHBOARD_ROOT_PATHS`: they are redirect spellings, never pages (`matchSpaRoute` returns `null` for them, and the client router treats them as `unknown`).
- The Worker SPA dispatch serves the same `index.html` shell for `/` and `/index.html`; `pageDocumentTitle` maps `home` to `home.documentTitle` (`Home` / `首页`).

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

- `src/spa/routes.ts` — `SPA_PAGES`, `SpaRoute`, `matchSpaRoute`, `DASHBOARD_ROOT_PATHS`
- `src/spa/document-title.ts` — `PAGE_LABELS.home`
- `src/spa/main.tsx` — unauthenticated redirect guard
- `src/spa/pages.tsx` — early-return exemptions and `case "home"`
- `src/spa/Layout.tsx` — standalone chrome for `home`
- `src/spa/pages/HomePage.tsx` — Hero markup and controls
