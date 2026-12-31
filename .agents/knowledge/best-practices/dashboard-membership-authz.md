---
module: dashboard / membership authz (B4)
date: 2026-08-29
last_updated: 2026-11-05
problem_type: best_practice
category: best-practices
severity: high
tags:
  - oauth
  - open-signin
  - guard-middleware
  - stateless-cookies
  - removed-logins
  - hono
related_components:
  - session.ts
  - users.ts
  - index.ts
---

# Membership authz on top of stateless OAuth sessions (Workers dashboard)

## Context

v0.5 B4 added membership control to a dashboard whose sessions are stateless HMAC cookies (`__Host-mstar-session`, payload `login/name/iat/exp` — no new claims). Authorization had to work per-request without a session store.

## Guidance

- **Sign-in precedence (current)**: user row exists → allow; **login recorded as removed → deny** (migration 0023, zero writes); otherwise create a `role = 'member'` row and allow, joined to no workspace. The deployment-level allowlist and the first-login-becomes-admin bootstrap are gone — sign-in is open unless the operator closes the `signup_open` flag, and authority is workspace-scoped. Logins compare case-insensitively (`COLLATE NOCASE` lookup); migration 0016 adds a NOCASE UNIQUE index on `users.github_login` (the 0003 UNIQUE is BINARY), so a case-variant insert conflicts at the DDL layer and the store surfaces `DuplicateLoginError`. No production route calls `createUser` at this head, so that error is only observed by tests; the invite route's own 409 for a tombstoned login is `invite.login_removed` (a `isLoginRemoved` read, not this error). The NOCASE pre-read remains the sequential-path friendly no-op; the index closes the concurrent window. Migration 0023 gives `removed_logins.github_login` the same NOCASE uniqueness, so a case-variant removal is the same removal.
- **Removal is a transaction, not a flag**: `deleteUser` (reached by `DELETE /_internal_admin/api/users/:login`) writes the tombstone, one `platform_audit_events` row (`action = 'user.removed'`, target `user`, `actor_login` = the acting operator, detail `{login, role}`), and deletes the user's `workspace_members` rows, legacy rollback-only `installation_repo_claims` rows (`claimed_by`, migration `0131`, runtime-unused since `0168`, whose FK would otherwise roll the batch back) and `users` row in ONE D1 `batch` (a transaction) with a sole-workspace-owner guard on the tombstone insert, audit insert and deletes — a removal can never be recorded without the row actually being gone, a refused (sole owner of a live workspace) removal writes nothing on any side, and the guard still does not ride a read-check-then-delete window. `createUser` clears the record in the batch with its insert (deliberate re-admission only); read it back with `isLoginRemoved` (NOCASE). `removed_by` is the acting operator's login, NULL when the caller had no actor in scope (the audit row falls back to `actor_login = 'system'`).
- **The removal check must be at the WRITE boundary, not a preceding read**: the OAuth callback reads the row and the tombstone before it inserts, so a read-then-insert window loses the race — a removal landing between those reads and the insert was undone by the insert (SEC-01, reproduced with a DB double that fires the interleaving at the tombstone read). Sign-in therefore has its own creation (`signInCreateUser`) whose single statement both tests the record and inserts: `INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM removed_logins WHERE github_login = ? COLLATE NOCASE) ON CONFLICT (github_login) DO NOTHING`. `changes === 0` is re-read to classify: an existing row (exact-case or case-variant race) is allowed, no row at all means the insert was refused → ordinary deny, zero writes, tombstone intact. `createUser` must never be reachable from the automatic path — clearing removal state there is exactly the SEC-01 bug.
- **Single guard mount**: one Hono `app.use("*", guard)` before all route definitions; exempt set is exactly the login + OAuth callback paths (loop impossibility). The guard adds only the D1 membership check on top of each route's own session handling — removed members' existing cookies fail there, no session invalidation store needed. Logout is **session-gated but not membership-gated** (a removed member must be able to burn their cookie; a data route must not).
- **Admin gates**: shared fail-closed `requireAdmin` before any membership read/write; refuse self-removal and sole-owner removal; the sole-owner guard rides every statement inside the removal `batch` next to the tombstone insert (a read-check-then-delete window is never relied on).
- **Fail closed on unbound D1**: 500, never silently treat as "no members" or "not a member".

## Why This Matters

Stateless cookies are the cheap option on Workers, but they cannot be revoked — the per-request D1 membership check is the revocation mechanism. There is no deployment-level admin bootstrap: sign-in creates a `role = 'member'` row for any GitHub-verified login that is not recorded as removed and not blocked by the `signup_open` flag, and authority is workspace-scoped. The sign-in precedence and the tombstone's write-boundary guard are the security boundary, so they are pinned by a test matrix (`signInDashboardUser precedence`), not prose.

## When to Apply

Any multi-user dashboard on stateless sessions; any tombstone-based removal that must outrun an in-flight sign-in; any Hono sub-app where middleware order (guard before routes and catch-alls) matters.

## Examples

- `src/dashboard/users.ts` (store + `signInDashboardUser`), `src/dashboard/index.ts` (guard mount + `requireAdmin` + members routes), `tests/worker/dashboard.test.ts` (`signInDashboardUser precedence`, removed-member 403 with zero-network assertion, conditional-delete matrix).


## Read-face visibility layer over membership (2026-09-18 refinement)

The membership guard answers "may this login see the dashboard at all"; a second
layer answers "how much of this App may this member see". Verified contract
(frozen spec `dashboard-app-detail-visibility`):

- **Two-tier read faces on every App surface.** `canManageApp` (creator-or-admin)
  splits each payload into an identity tier and an ops tier. Identity tier =
  exactly what the Apps-list rows expose (`webhook_path`, `github_app_id`,
  `status`, `review_enabled`, `created_by`) plus `created_at` + the public
  `github_*` profile block (including the cached `github_slug`) +
  `can_manage: false` — safe for every member. Ops tier
  (installations, deliveries, sandbox image, provider keys/chains, trigger
  runtime config, insights) rides only the manager branch.
- **Discrimination key stays `can_manage`** on one endpoint/one matcher entry;
  the client parses both faces from the same route. Never open a second data
  face for a visibility tier — it re-creates the leak the tier exists to close.
- **Insights are per-App by contract.** A cross-App aggregation face (page or
  API) has no legitimate member consumer; if it ever exists it must be
  admin-gated — the 2026-09-18 iteration removed the global face entirely
  (removal > gating: deletes the exposure root and the second face to maintain).
- Test anchor: `tests/worker/app-permission-matrix.test.ts` pins both faces'
  exact key sets (sorted-equality, so a new ops key cannot leak by accident).
