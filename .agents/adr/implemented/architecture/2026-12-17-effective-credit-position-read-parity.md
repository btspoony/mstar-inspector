# ADR: Read-only effective Credit position matches review preflight

Status: implemented — `GET /api/billing` derives the same effective Credit position preflight authorizes through `resolveEffectiveCreditPosition` and `planFreeMonthlyGrant`, without writing on read, and the low-balance warning threshold is a platform runtime setting
Date: 2026-12-17
Spec: docs/specs/architecture/billing-and-credits.md § Tenant API, docs/specs/architecture/billing-and-credits.md § Billing projection, docs/specs/architecture/billing-and-credits.md § Invariants, docs/specs/architecture/operator-admin-surface.md § 3.8 Billing settings and Credits grants, docs/specs/architecture/entitlement-and-deployment-modes.md § RP metering and the monthly ceiling

## Problem

`GET /api/billing` read Credits from `workspace_billing_projection`, which only
reflects commercial activity that has already been written. A SaaS Free
workspace that had never started a review had no projection row and no current
UTC-month `free:<workspaceId>:<YYYY-MM>` lot, so the tenant Plan & Usage page
showed `0.00 / 0.00 Credits` even though `authorizeReviewExecution` would mint
the monthly Free allowance (`ensureFreeCreditGrant`) and authorize the review.
The display read model therefore disagreed with the spendable authority in
`billing_credit_lots` and `billing_credit_holds`, and the two faces of one
Credit balance could not be reconciled by a user before their first review.

The Plan & Usage experience also lacked two pieces of the same picture: a Free
workspace whose month lot was not minted yet showed the contradictory
"no lots" state instead of its pending allowance, and a workspace with comp or
top-up Credits saw only one combined balance instead of plan-included versus
extra composition and a near-exhaustion warning. A warning threshold had to be
configurable without hardcoding a product constant in the SPA or adding a
migration.

## Decision

### One effective position, read without writing

`resolveEffectiveCreditPosition(db, workspaceId, planId, now)` in
`src/store/billing-credits.ts` returns the effective position at `now`:

- `balanceMicros` is the sum of unexpired lot remainders at `now`;
- `reservedMicros` is the sum of `active` holds;
- `includedRemainingMicros` is the unexpired remainder of `free` and
  `subscription` lots only;
- when the live plan is Free (`isFreeTierPlan`) and the current-month lot row
  does not exist, the planned allowance from `planFreeMonthlyGrant` is added to
  `balanceMicros` and `includedRemainingMicros` and surfaced as
  `pendingFreeGrant: { amountMicros, expiresAt }`; otherwise
  `pendingFreeGrant` is `null`.

`planFreeMonthlyGrant` computes the Free lot's identity
`free:<workspaceId>:<YYYY-MM>`, expiry (next UTC month start) and amount through
`planBillingCatalogSnapshot` — the same catalog planner `ensureFreeCreditGrant`
uses to mint the lot — and executes none of the planner's statements. The
tenant read (`billingReadRoute` in `src/dashboard/billing-routes.ts`) calls
`resolveEffectiveCreditPosition` on the `sessionForRead` replica and returns
`credits` from it, alongside `pendingFreeGrant` and `lowBalanceWarningPercent`.
Because preflight mints the same planned grant before reserving, the displayed
`balanceMicros - reservedMicros` equals the Credits an authorization can spend.
Sums outside the safe-integer micro-Credit domain are refused rather than
rounded. The projection remains the source only for subscription display fields
and `updatedAt`; the plan comes from the live `resolveWorkspacePlan` resolver.
Only Credits are exposed; no RP field or label appears.

The read is zero-write: no catalog version, lot, ledger entry, hold or
projection row is created by `GET /api/billing`. The month lot is still minted
only by `ensureFreeCreditGrant` when a review is actually authorized.

### Configurable low-balance threshold

`billing.low_balance_warn_percent` in `review_runtime_settings` holds an
integer threshold in `1..99`, default `80`
(`BILLING_LOW_BALANCE_WARN_PERCENT_KEY`,
`BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT`). `parseBillingLowBalanceWarnPercent`
reads an absent row as the non-degraded default and a malformed, out-of-range
or unreadable row as the default with `degraded: true`;
`getBillingLowBalanceWarnPercent` reads it for the tenant billing response, and
`setBillingLowBalanceWarnPercent` writes the value with its
`platform_audit_events` row (`runtime.billing_low_balance_warn_percent.set`)
in one batch. `PATCH /_internal_admin/api/runtime` accepts the single-setting
body `{ billingLowBalanceWarnPercent }` and `GET .../api/runtime` reports
`billingLowBalanceWarnPercent: { percent, min, max, degraded }`. The admin
Runtime page renders the control with its range and degraded-read notice.

On the tenant side, `deriveAllowanceSummary` in
`src/spa/pages/workspace-plan-usage-model.ts` adds `includedMicros`,
`extraMicros`, `showComposition` and `warning`; `warning` is true only when the
threshold is present, total Credits are above zero, the balance is not
exhausted, and `usedFraction + reservedFraction >= percent / 100`.
`WorkspacePlanUsage` renders the pending Free row with its expiry in place of
the empty-lots message, the composition line when extra balance exists, the
low-balance notice at the threshold, and the exhausted notice for Free plans
too.

## Alternatives considered

- **Pre-mint the current-month Free lot on `GET /api/billing`.** This would
  make the projection match the display with the smallest read change, but a
  read would create catalog versions, lots, ledger entries and projection rows
  as a side effect. It breaks the read-only contract of a tenant GET, makes
  retries and bot traffic mutate commercial state, and turns a display fetch
  into a writer. Rejected.
- **Compute the pending Free allowance in the SPA from a hardcoded amount.**
  The allowance comes from the pinned catalog snapshot and quota version and
  changes with plan configuration; a client constant would drift from the
  ledger authority and expose a number the server never authorized. Rejected.
- **Ship the Phase 2 bounded completion cushion, debt or overdraft in this
  change.** A cushion adds ledger debt accounting, abuse controls and new money
  rules beyond the parity defect. Whether tail-dust refusals justify it is a
  post-release measurement question (the Phase 2 Falsifier), so the parity fix
  ships no cushion, debt or ledger schema change. Rejected here. Top-Up writers
  are a separate decision that postdates this one: a purchased, non-expiring
  `top_up` lot granted by a canonical event, not a debt instrument (billing and
  Credits § Top-Up purchase and refund).
- **Keep the warning threshold as a source constant or workspace setting.**
  A constant would require a deploy to tune and could not be audited per
  deployment; a workspace setting would add a tenant control for a platform
  presentation policy. The existing platform parameter store already provides
  absent-row defaults, writer validation and atomic audit, following
  `billing.past_due_grace_hours`. Rejected.
- **Derive Credits from the projection and only patch the empty-lots case.**
  The projection is a rebuildable read model and can lag or be absent for a
  workspace with commercial activity that has not triggered a refresh; patching
  only the zero-row case would leave the display and preflight divergent for
  other states. Reading the authoritative lots and holds at the read instant
  gives one rule for every plan. Rejected.
- **Read the threshold from the projection or cache it per request.** The
  setting is one primary-key row read and changes take effect on the next read
  without invalidation; adding a cache or projection column adds state with no
  measured cost to remove. Rejected.

## Consequences

- `GET /api/billing` now carries two additive response fields:
  `pendingFreeGrant: { amountMicros, expiresAt } | null` and
  `lowBalanceWarningPercent: number`. The SPA parser validates both and
  rejects out-of-domain or negative values; no RP field is added.
- An unactivated SaaS Free workspace displays its pending monthly allowance
  immediately, and the displayed `balanceMicros - reservedMicros` matches the
  Credits preflight authorizes. The first real review still performs the only
  write that mints the lot.
- The tenant billing read is zero-write by construction: `planFreeMonthlyGrant`
  plans the catalog snapshot without running its statements, and
  `resolveEffectiveCreditPosition` issues only `SELECT`s on `sessionForRead`.
- Operators tune the low-balance warning percentage from the admin Runtime
  page; every accepted change is audited in `platform_audit_events` with
  before/after detail, and an unreadable stored value degrades to the default
  `80` instead of failing the tenant read or the console.
- The Plan & Usage page renders pending Free allowance, included versus extra
  composition, the threshold warning and the Free exhausted notice with no
  client-side grant computation.
- Phase 2 bounded completion cushion, debt and overdraft remain out of scope
  until post-release D1 measurements clear the Falsifier. Top-Up writers exist:
  a purchase mints a non-expiring `top_up` lot through the canonical inbox, and
  the same zero-write position read (`resolveEffectiveCreditPosition`) also
  prices shared-bot admission at enqueue — spendable Credits are
  `balanceMicros - reservedMicros` whether they came from an included, comp or
  purchased lot (entitlement and deployment modes § RP metering and the monthly
  ceiling).
- Verification anchors: `tests/store/billing-credits.test.ts`,
  `tests/dashboard/billing-effective-credits.test.ts`,
  `tests/store/review-credits.test.ts`,
  `tests/dashboard/runtime-config-routes.test.ts`,
  `tests/admin/runtime-answer.test.ts`,
  `tests/spa/pages-data.test.ts`,
  `tests/spa/workspace-plan-usage-model.test.ts`,
  `tests/spa/workspace-plan-usage.test.tsx` and
  `tests/spa/runtime-billing-settings.test.tsx`.
