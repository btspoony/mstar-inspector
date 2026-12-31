# ADR: D1 Sessions Read Replication policy and bookmark propagation

Status: implemented — shipped with the D1 session helper and allowlisted route wiring (2026-12-05)
Spec: docs/specs/architecture/insights-window-bucketing.md § Scope, docs/specs/architecture/operator-admin-surface.md § 3.1 Server flags, docs/specs/architecture/operator-admin-surface.md § 3.3 Read lists
Supersedes: ../feature/2026-09-18-per-app-insights-only.md — the per-App-only insights scope only; the global-face removal stands

## Problem

Heavy analytics, history, and reporting endpoints query large multi-row aggregations and paginated ledgers in Cloudflare D1, where single-region primary reads incur cross-region roundtrip latency for distant callers. Enabling D1 Read Replication blindly across all queries would break security and consistency invariants:

- Per-request membership revocation, maintenance-window lockdown, operator authorization, and `server_flags` checks require strong primary consistency and cannot tolerate replica lag.
- Read-your-writes after dashboard or admin mutations (`POST`, `PUT`, `PATCH`, `DELETE`) would observe stale replica state unless the caller's latest D1 bookmark is carried across requests.
- Unit-test `bun:sqlite` test doubles implement `prepare` and `batch` without `withSession`, so any wrapper must fall back without modifying those test doubles.

## Decision

### Explicit read-session allowlist gated behind primary auth and maintenance checks

`src/store/d1-session.ts` defines `sessionForRead` and `sessionForPrimary`:

- `sessionForRead` opens `db.withSession(bookmark || "first-unconstrained")` when `typeof db.withSession === "function"`, and returns `db` unchanged otherwise.
- `sessionForPrimary` opens `db.withSession("first-primary")` when `typeof db.withSession === "function"`, and returns `db` unchanged otherwise.
- `sessionBookmark` extracts `session.getBookmark?.() ?? null`.
- `first-primary` pins only the session's FIRST statement to the primary. The statements after it are sequentially consistent with that first statement, but a replica may serve them, so a mutating handler performs its authorization and ownership reads ahead of every other statement on the primary session (or on the bare binding before it opens one).

Only the following read-only analytics, history, and report handlers open `sessionForRead(db, readD1Bookmark(c))`, and only **after** primary auth, membership, target-ownership, and maintenance gates succeed:

- Dashboard (`src/dashboard/index.ts`): `targetInsightsRoute`, `workspaceInsightsRoute`, `targetTokenUsageRoute`, `workspaceTokenUsageRoute`, `targetPullRequestsRoute`, `workspacePullRequestsRoute`, `pullRequestDetailRoute`, `pullRequestRecordsRoute` (`/findings`, `/reviews`, `/failures`), `appDeliveriesRoute`, `auditListRoute`, and `reviewUsageReadRoute`.
- Operator admin (`src/admin/index.ts`): `readDurationReport`.

All security-critical and configuration reads stay primary (`db` directly or `first-primary`), never routed to a replica: `dashboardMaintenanceGate`, `getWorkspaceRequestAccess`, `getUserByLogin`, `requireMember`, `requireTargetManagerJson`, `requireWorkspaceManagerJson`, `requireAdmin`, `operatorLogin`, `isFlagEnabled` (`server_flags`), `serveSpaIndex`, all webhook handlers, and all mutating handlers.

### Read-your-writes bookmark propagation via short-lived cookie

- Mutating HTTP requests (`POST`, `PUT`, `PATCH`, `DELETE`) in `dashboardApp` (`src/dashboard/index.ts`) and `adminApp` (`src/admin/index.ts`) run their DB work on `sessionForPrimary(db)`.
- The two `GET` OAuth callbacks that write — the installation bind (`/dashboard/oauth/callback`) and the repository claim (`/dashboard/oauth/app-callback`) — open their own `sessionForPrimary(db)` because the method-based middleware cannot see them, and append the bookmark on their success path only. Their late maintenance read stays on the raw binding: `first-primary` pins only the first statement, so a session read could observe a replica that has not seen the operator close the window.
- `appendD1BookmarkCookie` reads `sessionBookmark(session)` and, when non-empty, appends `Set-Cookie: X-D1-Bookmark=<bookmark>; HttpOnly; SameSite=Lax; Path=/; Max-Age=60` (adding `; Secure` when the request URL scheme is `https:`) without overwriting existing `Set-Cookie` headers.
- `readD1Bookmark` reads `D1_BOOKMARK_COOKIE` (`"X-D1-Bookmark"`) from the request cookie (falling back to the `X-D1-Bookmark` request header), so allowlisted read routes anchor their replica session at the caller's latest write bookmark.
- Returned `D1DatabaseSession` objects implement `prepare` and `batch`, keeping compatibility with `runD1Batch` (`src/store/d1-batch.ts`) and direct `db.batch(...)` callers.

## Alternatives considered

- **Routing every `GET` request through `first-unconstrained`:** Rejected because `requireMember`, `dashboardMaintenanceGate`, `operatorLogin`, `isFlagEnabled`, and `serveSpaIndex` enforce immediate revocation, fail-closed maintenance, and live flag toggles.
- **Passing bookmarks solely in JSON bodies or custom client storage:** Rejected because `HttpOnly` cookie propagation (`X-D1-Bookmark`) works transparently across browser requests and SSR/redirect flows without client code changes.
- **Caching auth or membership in Workers KV:** Rejected because KV eventual consistency breaks immediate membership revocation and fail-closed maintenance gates.

## Consequences

- Heavy read-only analytics, pull-request, delivery, audit, usage, and duration-report endpoints benefit from nearby D1 read replicas with causal read-your-writes consistency for 60 seconds after any user or operator mutation.
- Adding a new replica-eligible read route requires an explicit allowlist change after its primary auth/membership gate; non-allowlisted routes default to primary D1 execution.
- A `GET` that writes must open its own primary session and append the bookmark on success: the method-based middleware covers only `POST`, `PUT`, `PATCH`, and `DELETE`.
- Test doubles without `withSession` continue to run unchanged through the fallback path in `sessionForRead` and `sessionForPrimary`.
