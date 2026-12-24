# ADR: Gate the Free shared bot by a runtime switch and GitHub account age, and admit one-OAuth setup through a signed ticket

Status: implemented — two operator-tuned runtime keys drive Free shared-bot eligibility through one pure evaluator across dashboard and webhook boundaries; Free catalog capability changes append immutable `billing_catalog_versions` rows; `review_estimates` is a pure Credits projection; Quick Setup accepts only materializable providers and creates a ready Bot atomically; the single-OAuth attach callback signs a bounded `__Host-mstar-setup-admit` ticket that `setup/admit-state` and `setup/complete` verify without a second OAuth round trip.
Spec: docs/specs/feature/bot-onboarding-backend.md § Free shared-bot eligibility, docs/specs/architecture/entitlement-and-deployment-modes.md § 5. Shared-bot capability, docs/specs/architecture/billing-and-credits.md § Immutable catalog snapshots, docs/specs/architecture/operator-admin-surface.md § 3.13 Free shared-bot runtime settings

## Problem

The seeded `free` plan excluded the platform shared bot, so a Free workspace
had no way to use the shared bot without upgrading and no operator could open
that capability without editing a frozen `plans` row. Opening it wholesale
would let fresh GitHub accounts use shared capacity, and both the dashboard
and the webhook had to refuse the same ineligible workspace rather than one
face trusting a filtered list the other did not enforce. A Free workspace also
had no deterministic way to know how many reviews its Credits can buy, because
prices lived in internal RP terms, in the covering catalog version, in the
quota profile and in each Bot's multiplier. Finally, adding a BYOK Bot required
a multi-step creation flow, and installing the GitHub App plus creating targets
required a second OAuth round trip after the App was attached.

## Decision

**Operator settings are the only source of the Free shared-bot inputs.**
`platform.free_shared_bot_allowed` (boolean, stored `"1"` / `"0"`, default
`true`) and `platform.free_shared_bot_min_github_age_days` (integer `0..3650`,
default `30`, `0` disables the age check) live in `review_runtime_settings`
(`src/dashboard/runtime-config-store.ts:2537`, `src/dashboard/runtime-config-store.ts:2627`).
Their parsers degrade unreadable or malformed rows to the documented default
with `degraded: true`. Their writers validate before writing (non-boolean /
out-of-range `RuntimeConfigError("invalid_value", ...)`) and write the setting
and one `platform_audit_events` row in the same batch (`runtime.free_shared_bot_allowed.set`
at `src/dashboard/runtime-config-store.ts:2599`; 
`runtime.free_shared_bot_min_github_age_days.set` at
`src/dashboard/runtime-config-store.ts:2709`). The Operator Admin runtime API
exposes both fields on `GET /_internal_admin/api/runtime` and accepts either
single-setting body on `PATCH /_internal_admin/api/runtime`
(`src/admin/index.ts:446`, `src/admin/index.ts:1104`,
`src/admin/index.ts:1117`); the Runtime console renders a toggle card and a
bounded integer card with refusal feedback and degraded-read retry
(`src/spa/admin/RuntimePage.tsx:1150`, `src/spa/admin/RuntimePage.tsx:1916`,
`src/spa/admin/RuntimePage.tsx:1988`). `resolveWorkspacePlans` and
`workspacePlanStatement` read the switch as the live `sharedBotAllowed` for a
`free` plan only; `Pro` and `unlimited` keep their catalogue row and
`self-hosted` returns `UNLIMITED_LIMITS` before any read
(`src/dashboard/entitlement.ts:394`, `src/dashboard/entitlement.ts:319`).

**One eligibility evaluator, one owner-age source.** Migration
`migrations/0176_user_github_created_at.sql:9` adds nullable
`users.github_created_at`. `fetchGitHubUser` reads the existing `GET /user`
response and normalizes `created_at` to a UTC RFC3339 instant or `null`
without a new scope (`src/dashboard/oauth.ts:132`, `src/dashboard/oauth.ts:158`);
`updateUserGithubCreatedAt` persists it with `COALESCE(?, github_created_at)`
so a later missing value never clears an earlier capture
(`src/dashboard/users.ts:298`), called from both login and App-user callbacks.
`resolveFreeSharedBotEligibility` is the pure verdict table
(`src/dashboard/entitlement.ts:145`): `self-hosted` always answers
`{ allowed: true, reason: "not_in_plan", minGithubAgeDays: 0,
currentAccountAgeDays: null, remainingDays: null }`; non-`free` plans answer
`eligible` / `not_in_plan` from the resolved capability (the loader supplies
`30` for SaaS `Pro` / `Unlimited`); SaaS `Free` checks `disabled_by_platform`
(the live platform switch), a `0` threshold short-circuit,
`account_age_unverified`, `eligible`, then `account_too_new` with
`currentAccountAgeDays` and `remainingDays`; for SaaS `Free` the plan capability
is that same switch, so a separate `not_in_plan` verdict is unreachable.
Existing Free owners whose `users.github_created_at` is `NULL` are
`account_age_unverified` (fail-closed) until their next OAuth sign-in; no
backfill is shipped. `resolveSharedBotEligibilityForPlan` reads the minimum-age
setting and the earliest owner row
(`WORKSPACE_OWNER_GITHUB_CREATED_AT_SQL`, `src/dashboard/entitlement.ts:232`)
only for SaaS `Free` (`src/dashboard/entitlement.ts:271`). Dashboard responses
carry `shared_bot_eligibility` and `shared_bot_allowed` from that verdict
(`usableBotsRead`, `appInstallationSetupRoute`, `appBotRoute`, `appChainRoute`
and `setupCompleteRoute` in `src/dashboard/index.ts:2961`,
`src/dashboard/index.ts:2568`, `src/dashboard/index.ts:4223`,
`src/dashboard/index.ts:6785`, `src/dashboard/index.ts:6905`);
`reviewUsageReadRoute` also returns `shared_bot_eligibility` and
`sharedBot: "not-in-plan"` when gated (`src/dashboard/index.ts:2338`). List and
setup responses keep shared Bot rows for gated Free owners with per-row
`eligible: false` (own bots `eligible: true`) and setup returns the legacy
always-empty `retained_bots` (`src/dashboard/index.ts:2961`,
`src/dashboard/index.ts:2568`). `ReplaceInstallChainInput.sharedBotEligibility`
is required with no fail-open default (`src/dashboard/apps-store.ts:232`);
`replaceInstallChain` refuses a new non-owned shared mount while keeping
already-mounted shared bots admitted (`src/dashboard/apps-store.ts:2957`,
`src/dashboard/apps-store.ts:2971`). `selectReviewBot` applies the same
evaluator after `plan.sharedBotAllowed` and reuses the existing
`shared-bot-not-included` refusal; own bots and `self-hosted` short-circuit
before any commercial read (`src/worker/select-review-bot.ts:235`,
`src/worker/select-review-bot.ts:270`).

**Catalog changes append; historical rows never update.** When the live Free
switch differs from the covering `billing_catalog_versions` row,
`materializeFreeSharedBotAllowed` appends one immutable row copying every
commercial term from the covering row and substituting only
`shared_bot_allowed`, anchored at `now` or covering + 1 ms when the clock
equals the covering instant (`src/store/billing-catalog.ts:520`).
`billingCatalogRoute` runs it before quoting and reports the live switch for
`free` (`src/dashboard/billing-routes.ts:536`). No path updates `plans` or a
historical `billing_catalog_versions` row; `GET /api/billing` stays zero-write.

**`review_estimates` is a pure Credits projection.** `buildReviewEstimates`
computes each tier from the live quota profile weights, covering catalog
`rp_per_credit` / `byok_rate_bps`, Bot multiplier and spendable Credits using
the shared `creditPriceMicros` BigInt arithmetic
(`src/store/review-credits.ts:119`); `readReviewEstimateBasis` /
`reviewEstimatesFor` supply the live basis and `botStandardCostMicros` prices
one row (`src/dashboard/quota-faces.ts:101`, `src/dashboard/quota-faces.ts:134`,
`src/dashboard/quota-faces.ts:139`). When no covering `billing_catalog_versions`
row exists, `readReviewEstimateBasis` derives the read-only planned snapshot
terms through `planBillingCatalogSnapshot` without writing
(`src/dashboard/quota-faces.ts:113`, `src/store/billing-catalog.ts:671`); when
quota or catalog derivation cannot price the plan it fails soft to `null` with
a `dashboard_settings` failure at stage `api_review_estimates`
(`src/dashboard/quota-faces.ts:128`). `Unlimited` and `self-hosted` return
`null`; a SaaS plan without a covering snapshot uses planned terms instead.
The projection is mounted on `GET /api/review-bots` (plus per-row
`standardCostMicros`), `GET /api/apps/:appId/installation-setup`,
`GET /api/billing` and `GET /api/settings/review-usage`, and carries only
`byokRateBps`, `shared` and `byok` with `costMicros` / `reviews` — no internal
RP key.

**Quick Setup accepts only materializable providers and writes atomically.**
One gate (`quickSetupGate`, `src/dashboard/index.ts:4887`) admits builtin
`opencode`, a catalog template with `catalogOnly !== true`, or a custom
declaration using `openai-completions` / `anthropic-messages` with a valid
HTTPS base URL; explicitly `catalogOnly` entries are refused with a keyed
`400` (`settings.error.catalogOnlyUnsupported`, params `{ provider }`) before
any provider traffic. Both manager-only routes
(`src/dashboard/index.ts:5042`, `src/dashboard/index.ts:5059`) verify through
`verifyQuickSetupProviderKey` (`src/dashboard/provider-verify.ts:666`, GET
only for builtin/template via `verifyProviderKey` and custom via
`fetchDeclaredProviderModels` at `src/dashboard/provider-verify.ts:577`).
Verify picks `defaultModel` and create picks the default `modelId` as the first
model id not matching `/image|embed|audio|tts|whisper|moderation|realtime|search/i`
(falling back to `models[0]`).
Create stores the encrypted key, creates a `sandbox_image_id = 'omp'` owned
Bot, writes the `default` model chain, reads `readBotSetupReadiness` and
deletes every row on failure (`deleteQuickSetupBot` in
`src/dashboard/apps-store.ts:4608`). Readiness classifies a materialized
declaration before retired builtin ids
(`src/dashboard/bot-setup-readiness.ts:40`).

**One OAuth issues a signed admit ticket.** The attach branch of
`appUserOAuthCallback` uses the in-memory user token once for
`fetchUserInstallationRepositories` (`src/dashboard/index.ts:8233`), filters to
`admin === true`, excludes repositories occupied by another live workspace (via
`listRepoOccupancy`, `src/dashboard/apps-store.ts:2693`), marks `alreadyAdded`,
and drops the token without persisting or logging it. An unlistable
installation after the attachment persists degrades to a compact
`fallbackRequired: true` ticket with empty `adminRepoIds` / `repositories`,
preserved identity and expiry, and zero exclusion counts, then still answers
the `302` onboarding redirect — never the 413/502 "nothing was attached" error
page (`src/dashboard/index.ts:8262`). It signs the ticket with `signValue` into
`__Host-mstar-setup-admit` (`HttpOnly; Secure; SameSite=Lax; Path=/;
Max-Age=300`, `SETUP_ADMIT_MAX_COOKIE_BYTES = 4096`; over-limit payloads or a
failed listing become a compact `fallbackRequired: true` marker, never a
truncated repository list) (`src/dashboard/index.ts:6441`,
`src/dashboard/index.ts:6444`, `src/dashboard/index.ts:6491`,
`src/dashboard/index.ts:6502`, `src/dashboard/index.ts:6517`,
`src/dashboard/index.ts:8281`) and redirects `302` to
`/dashboard/<workspaceRef>/onboarding?app=<githubAppId>&installation=<installationId>`.
`onboarding` joins the SPA pages and the Worker route-family gate
(`src/spa/routes.ts:13`, `src/spa/routes.ts:63`, `src/spa/routes.ts:102`,
`src/spa/routes.ts:193`). `GET /api/setup/admit-state`
(`src/dashboard/index.ts:6862`) reports `ready` / `expired` /
`fallback_required` and counts from the verified cookie alone plus the
claimable App lookup; `POST /api/setup/complete` (`src/dashboard/index.ts:6905`)
rejects an empty `repoIds` with `400 invalid_request` and zero writes, rejects
any `repoId` outside the signed `adminRepoIds` with zero writes, creates
targets sequentially with `createAdmittedTarget({ repositoryProven: true })`
(`src/dashboard/index.ts:6988`) and, once the target loop completes without a
thrown error, runs `replaceInstallChain({ confirmInstallation: true })` with the
eligibility verdict (`src/dashboard/index.ts:7027`); non-created/refused target
outcomes are reported in `refused` and do not block the chain call, returning
the created/duplicate/refused lists and expiring the ticket on success.
Failures before chain confirmation keep the ticket cookie and leave the chain
unconfirmed; a readback failure after confirmation keeps the ticket and may
leave the chain confirmed. Retrying converges because already-created
repositories report in `duplicates`, and replaying after success with a
still-valid old ticket returns `200 { completed: true, created: [],
duplicates: [...] }` with row values unchanged though the chain phase may
rewrite identical rows.

## Alternatives considered

- **Update `plans.shared_bot_allowed` directly when the operator toggles the
  switch.** The `plans_frozen_once_snapshotted` trigger forbids the update and
  a mutable catalogue row would rewrite what historical periods were sold
  under; appending an immutable `billing_catalog_versions` row keeps history
  truthful and still lets the next request see the switch.
- **Put the switch or threshold in a Worker var / code constant.** Neither is
  runtime-configurable or audited, violates the operator-configuration rule,
  and would require a deploy for each change; `review_runtime_settings` with a
  same-batch audit row is the existing platform pattern.
- **Store the GitHub age only when the account is first seen or trust a
  malformed value.** A missing capture must fail closed for SaaS `Free`; a
  malformed `created_at` is treated as unverified, while `COALESCE` preserves
  a previously valid capture instead of clearing it.
- **Keep target creation and the webhook on separate eligibility logic.**
  Duplicating the rule lets the two boundaries drift; the dashboard boundaries
  and `selectReviewBot` share `resolveFreeSharedBotEligibility` and the loader.
- **Emit a new age-specific webhook refusal kind.** Reusing
  `shared-bot-not-included` keeps the relay's existing settlement path and
  operator messaging; the refusal is still caused by the shared-bot
  entitlement, and no new delivery protocol is invented.
- **Hardcode review prices or probe with an inference call.** Prices must
  follow live quota profiles, covering catalog rates, Bot multiplier and
  spendable Credits; a hardcoded count drifts and an inference call would
  charge or expose the key.
- **Allow `catalogOnly` providers in Quick Setup or truncate oversized
  tickets.** `catalogOnly` providers lack a materializable custom protocol and
  are refused with a keyed 400 before any provider call; truncating a ticket
  would silently lose repositories, so >4096 bytes degrades to
  `fallbackRequired: true` with empty lists.
- **Require a second OAuth for repository listing or persist the user token.**
  A second round trip is the friction this work removes; persisting or logging
  the token would create a credential at rest, so it stays in memory for the
  single listing and is discarded immediately.

## Consequences

- Operators can open or close the Free shared bot and tune the GitHub account
  age threshold from the runtime API or Runtime console; every write is
  audited and invalid values are refused with zero writes. Absent or corrupt
  stored rows read their safe defaults and report `degraded`.
- Free workspaces with an eligible owner see the shared bot; too-new,
  unverified or platform-disabled workspaces see their own bots and shared bots
  marked per-row `eligible: false` on list and installation setup, get
  `unknown app` for a non-owned shared bot detail, are refused
  `shared-bot-not-included` by the webhook, and cannot mount a new non-owned
  shared bot through chain save or `setup/complete`. `Pro`, `Unlimited`,
  `self-hosted` and own bots keep their previous access.
- Existing Free owners whose `users.github_created_at` is `NULL` are
  `account_age_unverified` (fail-closed) until their next OAuth sign-in; no
  backfill is shipped in this change.
- `billing_catalog_versions` gains append-only Free rows when the switch
  changes; `plans` rows and historical snapshots stay untouched, and a catalog
  read can materialize a version before quoting.
- Tenant responses gain `shared_bot_eligibility` and `review_estimates` (with
  per-row `standardCostMicros` on the bot list); `review_estimates` falls back
  to read-only planned snapshot terms when no covering catalog row exists, fails
  soft to `null` with `api_review_estimates` logging when the plan cannot be
  priced, and `Unlimited` / `self-hosted` report `null`; no RP-shaped key enters
  the projection. `retained_bots` stays as an always-empty compatibility field.
- Quick Setup writes only materializable providers, verifies with GET-only
  traffic, and either returns a ready `omp` Bot with its default chain or
  leaves no Bot, key, provider or chain rows behind.
- The attach callback issues one signed ticket and redirects to the workspace
  onboarding path; a listing failure after attachment persists degrades to a
  compact `fallbackRequired: true` ticket and the same `302` redirect, never a
  413/502 "nothing was attached" page. `setup/admit-state` reports
  `fallback_required` and `setup/complete` refuses it with `409
  setup_fallback_required`; both read no OAuth token and refuse forged, expired,
  cross-user or non-admin repository mutations without writing. `setup/complete`
  creates targets sequentially first and confirms the chain once the target loop
  completes without a thrown error (refused target outcomes are reported and do
  not block); failures before confirmation keep the ticket cookie with the chain
  unconfirmed, a readback failure after confirmation keeps the ticket though the
  chain may already be confirmed, and a retry converges, reporting
  already-created repositories as `duplicates`. A replay after success with a
  still-valid old ticket answers `200 { completed: true, created: [],
  duplicates: [...] }` with row values unchanged though the chain phase may
  rewrite identical rows.
  SPA onboarding admission is wired for Track B2's page.
- Migration `0176_user_github_created_at.sql` must land before the Worker that
  reads `users.github_created_at`; the column is nullable for rows that never
  completed OAuth, and no backfill populates it, so the unverified-owner window
  remains until each owner signs in again.
