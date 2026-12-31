---
module: dashboard / SPA URL-derived page state (router popstate contract)
date: 2026-09-07
last_updated: 2026-12-23
problem_type: best_practice
category: best-practices
severity: medium
tags:
  - spa
  - router
  - popstate
  - url-state
  - insights-page
---

# SPA URL-state re-sync on same-route navigation: the synthetic popstate contract

## Context

The dashboard SPA (`src/spa/`) has a hand-rolled router (`router.tsx`) and several pages whose state is URL-coupled (the Insights records page derives `window`/`repo` filters from `?window=`/`?repo=`). Page state initializes from `location.search` **once at mount**; the router never remounts a page on same-path navigation, and history traversal does not re-run mount code. Audit finding F-15-02: with a filter applied, clicking the sidebar link for the same route — or history back/forward — rewrote the address bar while the page kept its old filter. URL and state diverged silently.

## Guidance

**The router's contract (verified in `src/spa/router.tsx`):**

1. `navigate(href)` calls `pushState`, then **synchronously dispatches a synthetic `popstate` event**. Native back/forward fires real `popstate`. So **every URL transition the app can produce — push or history — reaches the current page as a `popstate`**.
2. `usePathname`'s `setPath` bails on `Object.is` pathname equality: a same-route navigation does **not** re-render the shell, does not remount the page, and does not re-evaluate any `key` prop on the routed element. Remount-based resync is inert without shell-wide router changes.
3. `replaceState` (used by `commitSearch` and the earlier mount-time normalize rewrite) **never fires `popstate`** — programmatic state→URL writes cannot loop with a popstate listener.

**Therefore, for any page with URL-derived state:**

- Derive initial state from the URL via a **shared module-scope pure function** (e.g. `parseAppDetailSearch`, which reads `parseInsightsSearch` and keeps `window` only when it is one of `INSIGHTS_WINDOWS`, else `"30"`) — used both as the `useState` initializer and inside the listener, so mount and re-sync cannot drift.
- Add one `[]`-mounted `popstate` listener that **re-derives state from `location`** (state := URL), with `removeEventListener` cleanup.
- Keep all state→URL writes on `replaceState` (`commitSearch`) — URL := state, loop-free by contract.
- Do **not** reach for a `key={location.search}` remount: it is inert for same-route pushes (bail-out above) and, even if wired up, trades a cheap re-derive for a full unmount/refetch flash.

Recorded semantics (ruling AD-1): after navigation, **state equals what the URL says**; after in-page edits, **the URL equals what state says**. Consistency is the invariant — a same-route click to the bare path legitimately resets both.

**Canonical query-derived tabs (Workspace Settings pattern, verified in `src/spa/pages/WorkspaceSettingsPage.tsx`):**

1. Use the same pure parser (`parseWorkspaceSettingsTab(search, allowedTabs)`) for the `useState` initializer and the `[]`-mounted `popstate` listener. Read the current allowed-tab set inside the listener through a ref (`allowedRef.current`) so the listener stays mounted once without going stale.
2. Tab clicks (`selectTab`) write with `history.replaceState` and then call `setTab`, never `navigate` or `pushState`. Because `replaceState` fires no `popstate`, state→URL updates do not synthesize another navigation event or double-set state.
3. Canonicalize only invalid or unavailable values (`canonicalizeTabSearch`): when `?tab=` is present but not in `allowedTabs` (unknown id, or a syntactically valid commercial id such as `billing` on a workspace whose plan or deployment mode hides it), rewrite `?tab=` to the selected fallback (`plan-usage`) with `replaceState`, preserving the pathname, hash and other query keys. When `tab` is absent (`!params.has("tab")`) or already equals the selected tab, leave the URL untouched: a missing `tab` stays missing and valid deep links stay byte-identical. Re-run the same canonicalization after render so a live plan or membership change that revokes the active tab also normalizes the URL.
4. Gate tab visibility on live workspace membership and plan data (`useLiveMemberships`, `workspaceMembershipForRef`, `deploymentMode !== "self-hosted"`, `planId !== "unlimited"`), never on a plan display name or a later usage response. Hide the tab trigger when disallowed, and mount panel contents lazily through `useActivatedTabs(activeTab)` (plus the allowed-set check) so a hidden commercial tab never mounts or fires its panel fetches. A configuration-only deep link (`?tab=configuration`) mounts only Configuration.
5. When switching workspaces, strip stale billing return parameters (`billing`, `code`, `session_id`, `sig` in `switchWorkspace`) while preserving the canonical `tab` parameter and hash, and navigate through `navigate(...)` (`pushState` + synthetic `popstate`). The settings page's existing `popstate` listener then re-derives the active tab from the rewritten URL against the new workspace's allowed set — no separate workspace-change listener is needed.

## Why This Matters

Without the listener, every URL-coupled page silently diverges from the address bar on the most common operator action (clicking the sidebar link for the page they're on). The bug is invisible in tests that only mount-and-assert; it needs a popstate-path pin. The dispatch-site census matters too: exactly one synthetic dispatch exists (`router.tsx`), so the listener cannot double-fire from app code.

On tabbed settings surfaces, non-canonical query handling and eager tab mounting compound the drift: a hidden `?tab=billing` link that only clamps React state leaves a misleading URL that re-breaks on reload or share, and an eagerly mounted hidden panel spends reads (or leaks privileged-surface requests) for a tab the operator cannot see. Pairing canonical `replaceState` cleanup with lazy activation and `switchWorkspace` return-parameter stripping keeps reloads, back/forward, plan downgrades and workspace switches on one URL-truth contract.

## When to Apply

- Any `src/spa/pages/*` component that reads `location.search`/`location.hash` into state.
- Any future page added to `pages.tsx`: if it parses the query at mount, it needs the popstate re-derive.
- When reviewing: check for the listener + cleanup + shared-derivation trio, and for pins covering **both** the same-route-click path (synthetic popstate) and the history path (native popstate) — see `tests/spa/repository-insights-url.test.tsx` (deep link, selection, reload and popstate parity) and `tests/spa/workspace-settings-tabs.test.tsx` (same-route synthetic and native popstate).
- Any tabbed page whose allowed tab set depends on workspace plan, role or deployment mode: also pin invalid-tab fallback with canonical URL rewrite, missing-`tab` preservation, valid deep-link no-op, hidden-tab non-mount/no-fetch, plan-change canonicalization and workspace-switch query stripping.

## Examples

- `src/spa/pages/InsightsPage.tsx` — `insightsSearchFromLocation()` + `[]`-effect popstate listener (commit `3b7796a`).
- Negative precedent (audit F-15-02 / earlier QC F-002 tension): mount-time `normalizeWindowSearch` `replaceState` rewrite stayed byte-identical — the resync must not rewrite the URL on mount, only read it.
- Rejected alternative on record: `pages.tsx` remount-key (AD-1 ruling; inert per bail-out #2, and a refetch/flash regression even if fixed).
- `src/spa/pages/WorkspaceSettingsPage.tsx` — `parseWorkspaceSettingsTab` shared by `useState` initializer and the `popstate` listener (reading `allowedRef.current`); `canonicalizeTabSearch` rewrites only a present-but-wrong `?tab=` to `activeTab` via `replaceState` and early-returns when `tab` is absent or already matching; `selectTab` writes with `replaceState` + `setTab`. Live `allowedTabs` comes from `useLiveMemberships` and `deploymentMode`, and `useActivatedTabs` (`src/spa/components/use-activated-tabs.ts`) mounts `billing` only once selected.
- `src/spa/components/WorkspaceSwitcher.tsx` — `switchWorkspace` deletes `billing`, `code`, `session_id` and `sig`, keeps `tab` and the hash, and calls `navigate` so the synthetic `popstate` re-derives the tab on the target workspace. Related return-query allowlist cleanup for the usage surface itself lives in `rewriteReturnQuery` (`src/spa/pages/WorkspacePlanUsage.tsx`), which also writes via `replaceState` and preserves `pathname` and `hash`.
