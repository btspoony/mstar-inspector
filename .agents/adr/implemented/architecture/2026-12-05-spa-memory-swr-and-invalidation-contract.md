# ADR: In-memory stale-while-revalidate cache and mutation invalidation for the dashboard SPA

Status: implemented — retrospective: shipped with the query cache, sidebar/row prefetch and the console client router; filed after the fact
Spec: docs/specs/feature/repository-surface.md § Repository list, docs/specs/feature/app-detail-visibility.md § Data faces, docs/specs/architecture/operator-admin-surface.md § 2. Route namespace

## Problem

The dashboard and operator console read the same GET endpoints on every route revisit, tab switch and filter round-trip. That produced three visible costs:

- A revisit painted `<PageSkeleton>` again while an identical answer was already in memory.
- Two components asking for the same address at the same moment issued two identical requests.
- A successful write left previously read lists stale until the next full reload, while a global loading gate discarded the mounted tree on an op-triggered refetch.

Persisting reads in `localStorage` or IndexedDB would outlive the session, so one user's cached workspace answer could be replayed after a logout or account switch.

## Decision

### One in-memory cache owned by `src/spa/query-cache.ts`

The module exports:

- `normalizeCacheKey(url)` — canonicalizes the address by sorting `URLSearchParams`, so parameter order never fractures a hit; fragments are dropped.
- `cachedApiJson(url, options)` — returns `{ snapshot, promise }`. `snapshot` is a warm answer a page may paint before any request; `promise` starts the read only when accessed. Defaults are `maxAgeMs = 15_000` and `staleWhileRevalidateMs = 300_000`; a fresh entry resolves without a request, a stale entry serves its snapshot and revalidates, and `force: true` bypasses freshness. Concurrent identical reads share one pending promise. A new `window` clears the cache, so a document reload never inherits the previous document's data.
- Retention is bounded: at most 64 settled payloads are kept, enforced as each response lands and on access; an entry past its writing read's revalidation window is reclaimed, and above the ceiling the oldest settled entries go. In-flight reads are never reclaimed, because they are the promise another caller joins.
- `prefetchApiJson(url)` — warms a read without changing a mounted view; failures are swallowed because a prefetch is speculative. A speculative start waits 150 ms of sustained pointer intent, holds a budget of two starts per second and two in-flight reads, and `cancelPrefetchApiJson(url)` drops it when the pointer or focus leaves first. Foreground reads bypass this budget. Only a destination that reads through this cache benefits from its prefetch.
- `invalidateApiPrefix(prefix)` — drops every address under a logical API prefix.
- `clearQueryCache()` — drops the whole cache and any pending speculation on logout or workspace delete.

### Mutation-to-prefix invalidation in `src/spa/api.ts`

Successful mutations only (`2xx`) invalidate:

- a target write → `/api/targets`, `/api/insights`, `/api/pull-requests`;
- an App or default-App write → `/api/apps`, `/api/review-bots`, `/api/targets`, `/api/pull-requests`;
- a successful App metadata refresh → `/api/apps`;
- a bot write → `/api/review-bots`, `/api/apps`;
- a member write → `/api/members`;
- a settings write → `/api/settings/`;
- a workspace delete → `clearQueryCache()`.

A refused write leaves every snapshot warm. Logout clears the cache at the anchor that performs the full navigation.

### Warm snapshots replace the skeleton, not the mounted tree

Workspace list, target detail, PR tab and delivery tab seed their state from `cachedApiJson(...).snapshot` before the read resolves, so a warm hit renders without `<PageSkeleton>`. A failed revalidation keeps the snapshot mounted and reports through `<PageNotice>`; only a cold read may enter the page-level error face. Op-triggered reloads pass `{ force: true }` with their background flag.

The delivery tab's default first page keeps one read identity: the facet-bearing address its initializer seeded, reused by the first effect and by a warm remount, while later pages and filters read the facet-free variant.

A prefetch earns its request only where the destination reads through this cache. The App detail page, the bot detail page and the Members page read cold with `fetchJson`, so their rows and nav entries carry no speculative read; the sidebar still prefetches those route chunks.

### The console navigates on the same popstate contract as the dashboard

`src/spa/admin/main.tsx` intercepts `/_internal_admin/*` link clicks, pushes the address with `history.pushState` and dispatches a synthetic `PopStateEvent("popstate")`, matching `src/spa/router.tsx` semantics so URL-derived state re-syncs without a second navigation contract. The nine console screens load through `React.lazy` inside `<Suspense>`, and a route change moves focus to `#main`.

Console screens read cold: each mounted screen starts its own `useLoaded` read and none populates this cache, so the console keeps no warm snapshot and needs no mutation invalidation entry.

## Alternatives considered

- **Persist reads in `localStorage` or IndexedDB:** rejected because the data outlives the session; a shared machine could replay a previous user's workspace or operator answer after logout. The in-memory cache dies with the document.
- **A per-page `fetch` wrapper:** rejected because dedupe, key normalization and invalidation would be re-implemented and drift across pages; one owner for the cache semantics keeps the invalidation map honest.
- **A third-party data-fetching router/cache:** rejected because the SPA already owns its hand-rolled popstate router, and adopting a second routing or cache model would duplicate URL-derived state handling.
- **Server-side or edge caching of these endpoints:** rejected for this decision because authorization, maintenance and membership reads must stay primary; the cache here is client-side UI memoization, not a tenant data-layer cache.
- **Invalidating the whole cache after every write:** rejected because unrelated warm surfaces (for example the App list after a member change) would pay a needless skeleton and read.

## Consequences

- A fresh revisit of a route, tab or filter within 15 seconds paints from memory; a revisit within five minutes paints the stale snapshot and revalidates.
- A long session keeps at most 64 payloads; older ones are reclaimed and re-read on demand, and an expired payload is dropped instead of served.
- A page must ask for its snapshot before its read to benefit; a page that only awaits the promise behaves as before minus duplicate concurrent GETs.
- Adding a mutation requires adding its prefixes to `MUTATION_INVALIDATIONS`; a missing entry shows as stale data until the freshness window expires or the user forces a reload.
- Refused writes never clear snapshots. Explicit refresh and retry paths pass `force: true`; ordinary navigation keeps serving warm data.
- Console screens now arrive as separate chunks, so a console nav click paints the shell first and the screen's skeleton until its chunk resolves.
- The cache is intentionally per document: a reload, a new tab or a logout starts cold.
