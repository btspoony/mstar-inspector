# Feature: bot onboarding backend contract

## Scope

The server-side contract that removes onboarding friction for SaaS and
self-hosted workspaces: the two operator-tuned runtime settings behind the Free
shared bot, Free shared-bot eligibility and its `shared_bot_eligibility` payload,
GitHub account-age capture, immutable Free catalog version appends, the
deterministic `review_estimates` Credit projection, the 1-Paste BYOK Quick
Setup routes and the single-OAuth setup admit ticket with `setup/admit-state`
and `setup/complete`. It also records the SPA route admission of
`/dashboard/<workspaceRef>/onboarding`.

Out of scope: the tenant onboarding page and component UI (Track B2),
materializing `catalogOnly` providers, a second OAuth round trip during
installation, and any mail or payment-provider change. The existing plan,
billing and operator specs stay authoritative for their own surfaces.

## Current state

### Runtime settings and Operator Admin surface

Two platform settings in `review_runtime_settings` drive the Free shared bot.
Both are written only through their runtime store helpers with one
`platform_audit_events` row in the same batch, and are exposed by the
Operator Admin runtime API and the Runtime console page.

| Key | Domain and default | Helpers | Audit action |
|---|---|---|---|
| `platform.free_shared_bot_allowed` (`FREE_SHARED_BOT_ALLOWED_KEY`) | boolean, stored as `"1"` / `"0"`; absent row reads `true` (`FREE_SHARED_BOT_ALLOWED_DEFAULT`) | `parseFreeSharedBotAllowed`, `getFreeSharedBotAllowed`, `setFreeSharedBotAllowed` | `runtime.free_shared_bot_allowed.set` |
| `platform.free_shared_bot_min_github_age_days` (`FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY`) | integer in `0..3650` (`FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN..MAX`); absent row reads `30` (`FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT`); `0` disables the age check | `parseFreeSharedBotMinGithubAgeDays`, `getFreeSharedBotMinGithubAgeDays`, `setFreeSharedBotMinGithubAgeDays` | `runtime.free_shared_bot_min_github_age_days.set` |

- Reads answer `{ value, degraded, reason? }`. An unreadable row (DB error,
  malformed or out-of-range stored value) answers the documented default with
  `degraded: true`; an absent row answers the default with `degraded: false`.
- Writes validate the value before touching storage. A non-boolean switch value
  throws `RuntimeConfigError("invalid_value", "free_shared_bot_allowed must be a
  boolean")`; a non-integer, fractional or out-of-range age throws
  `RuntimeConfigError("invalid_value", "free_shared_bot_min_github_age_days must
  be an integer in 0..3650")`. A refused write stores no setting and appends no
  audit row.
- An accepted write stores the encoded value in `review_runtime_settings` and
  appends one `platform_audit_events` row (`target_type` `runtime`, `target_id`
  the setting key) with `detail_json` carrying `before` (the previously stored
  boolean or in-range integer, or `null`) and `after` (the accepted value) in
  one batch.
- `GET /_internal_admin/api/runtime` reports
  `freeSharedBotAllowed: { value, degraded }` and
  `freeSharedBotMinGithubAgeDays: { value, min: 0, max: 3650, degraded }`.
- `PATCH /_internal_admin/api/runtime` keeps the exactly-one-setting rule and
  accepts `{ freeSharedBotAllowed: boolean }` or
  `{ freeSharedBotMinGithubAgeDays: number }`. A wrong JSON type, a missing or
  fractional value, an out-of-range age or a body carrying both settings is
  `400` with no write; an accepted write answers the same-named scalar value.
- The Runtime console page (`RuntimePage`) renders two cards: a toggle with
  Save and a degraded-read notice with a reload action for the switch, and a
  bounded numeric input (`min`/`max` from the response) with Save for the age
  threshold. Both cards show in-flight and success/error notices (including the
  server refusal detail) and use the `admin.runtime.freeSharedBotAllowed*` and
  `admin.runtime.freeSharedBotMinGithubAgeDays*` English and Chinese dictionary
  keys. `src/spa/admin/api.ts` mirrors the response types and exposes
  `setFreeSharedBotAllowed` and `setFreeSharedBotMinGithubAgeDays`.
- Live consumption: `resolveWorkspacePlans` replaces a resolved `free` plan's
  `sharedBotAllowed` with `getFreeSharedBotAllowed(db).value` (read at most once
  per call), and `workspacePlanStatement` applies the same override for the
  single-workspace batched form, so `resolveWorkspacePlan`,
  `workspacePlanStatement`, `sharedBotAvailability` and `/api/billing/catalog`
  read the live switch. `Pro` and `unlimited` keep their catalogue row;
  `self-hosted` returns `UNLIMITED_LIMITS` before any commercial read.

### Free shared-bot eligibility

SaaS `Free` only is gated by both the platform switch and the workspace owner's
GitHub account age. `resolveFreeSharedBotEligibility` is the single pure
decision table; `resolveSharedBotEligibilityForPlan` loads its live inputs and
every dashboard and webhook boundary consumes the same verdict.

**Account age capture.** Migration `0176_user_github_created_at.sql` adds
nullable `users.github_created_at TEXT` (no index). `fetchGitHubUser` reads the
existing `GET /user` profile and normalizes `created_at` through
`normalizeRfc3339`: a missing, non-string or malformed value becomes `null`, a
valid RFC3339 timestamp (including offsets and fractional seconds) becomes a
UTC ISO instant. No OAuth scope is added. `updateUserGithubCreatedAt(db, login,
createdAt)` writes with `COALESCE(?, github_created_at)` so a captured value
overwrites and a `null` preserves an earlier capture; the OAuth login callback
and the App-user OAuth callback call it after resolving the GitHub user.

**Verdict shape.**

```ts
type FreeSharedBotEligibility = {
  allowed: boolean;
  reason:
    | "eligible"
    | "disabled_by_platform"
    | "account_too_new"
    | "account_age_unverified"
    | "not_in_plan";
  minGithubAgeDays: number;
  currentAccountAgeDays: number | null;
  remainingDays: number | null;
};
```

**Rules, in order.**

| Mode / plan | Verdict |
|---|---|
| `mode === "self-hosted"` | `{ allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null }` — no setting read |
| any plan other than `free` | `allowed` is the resolved plan's `sharedBotAllowed`; `reason` is `eligible` when allowed, else `not_in_plan`; `currentAccountAgeDays` and `remainingDays` are `null`; `minGithubAgeDays` is the input (the loader supplies `30` for SaaS `Pro` / `Unlimited`) |
| SaaS `free`, platform switch off | `disabled_by_platform` (takes precedence over age, plan capability and unverified age) |
| SaaS `free`, `minGithubAgeDays <= 0` | `eligible` (age check disabled) |
| SaaS `free`, owner `github_created_at` missing/malformed | `account_age_unverified`, `currentAccountAgeDays: null`, `remainingDays: null` |
| SaaS `free`, `currentAccountAgeDays >= minGithubAgeDays` | `eligible`, `remainingDays: 0` |
| SaaS `free`, younger than the threshold | `account_too_new`, with `currentAccountAgeDays = max(0, floor((now - created) / DAY_MS))` and `remainingDays = minGithubAgeDays - currentAccountAgeDays` |

`resolveSharedBotEligibilityForPlan(db, workspaceId, plan, mode, now)` reads
the min-age setting and the owner's `github_created_at` only when
`mode === "saas" && plan.id === "free"`. The owner is the earliest workspace
member with `role = 'owner'` (`WORKSPACE_OWNER_GITHUB_CREATED_AT_SQL`). The
platform switch input is the already-resolved `plan.sharedBotAllowed`. For SaaS
`free`, `plan.sharedBotAllowed` is the live platform switch, so a separate
plan-capability `not_in_plan` verdict is unreachable.

**Rollout.** Existing Free workspaces whose owner's `users.github_created_at`
is `NULL` fail closed as `account_age_unverified` until that owner's next OAuth
sign-in captures it; this change ships no backfill.

**Boundaries.** Every boundary applies the same verdict. Gated read responses
and `shared_bot_not_in_plan` refusals carry `shared_bot_eligibility`;
capability-carrying responses also carry `shared_bot_allowed`
(`eligibility.allowed`). `own` bots are never gated; list and setup surfaces
keep shared rows visible and mark each row's `eligible` (`true` for own bots,
`eligibility.allowed` for shared rows).

| Surface | Behaviour |
|---|---|
| `GET /api/review-bots` (`usableBotsRead`) | Keeps shared Bot rows for a gated Free owner with per-row `eligible: false` (own bots `eligible: true`); `shared_bot_allowed` is `eligibility.allowed`. Returns top-level `shared_bot_eligibility` and `review_estimates`; each bot row carries `standardCostMicros`. |
| `GET /api/apps/:appId/installation-setup` (`appInstallationSetupRoute`) | Keeps shared Bot rows with per-row `eligible: false` for a gated Free owner (own bots `eligible: true`); `retained_bots` is a legacy always-empty compatibility field. Returns `shared_bot_allowed`, `shared_bot_eligibility`, `review_estimates` and `spendable_credit_micros`. |
| `GET /api/review-bots/:botId/bot` (`appBotRoute`) | Evaluates the same verdict from the batched plan, min-age and owner reads. A non-owned shared bot when ineligible answers `404 { error: "unknown app" }`; an owned bot is always readable. |
| `PATCH /api/apps/:appId/chain` (`appChainRoute`) and `replaceInstallChain` | Passes `sharedBotEligibility` to the store; `ReplaceInstallChainInput.sharedBotEligibility` is required (no fail-open default). `replaceInstallChain` uses its `allowed` as `sharedBotAllowed`; a new non-owned shared bot mount is refused with `shared_bot_not_in_plan` both before the batch and inside the in-batch `unadmitted` predicate, while an already-mounted shared bot stays admitted. An ineligible request answers `400 { error: "shared_bot_not_in_plan", key: "apps.installation.sharedBotNotInPlan", shared_bot_allowed: false, shared_bot_eligibility }`. A successful save returns both fields. |
| `POST /api/setup/complete` (`setupCompleteRoute`) | Rejects an empty `repoIds` with `400 { error: "invalid_request" }` and zero writes. Resolves the same eligibility, creates targets sequentially first with `createAdmittedTarget({ repositoryProven: true })`, and calls `replaceInstallChain({ confirmInstallation: true })` once the target loop completes without a thrown error (non-created/refused target outcomes are reported and do not block); failures before chain confirmation retain the ticket cookie and leave the chain unconfirmed, a readback failure after confirmation may leave the chain confirmed, and a refused shared bot answers `400 { error: "shared_bot_not_in_plan", shared_bot_allowed, shared_bot_eligibility }`. Retry converges via `duplicates`; replay after success with a still-valid old ticket answers `200 { completed: true, created: [], duplicates: [...] }` with row values unchanged though the chain phase may rewrite identical rows. |
| `GET /api/settings/review-usage` (`reviewUsageReadRoute`) | Returns `shared_bot_eligibility` and `review_estimates`; `sharedBot` is `not-in-plan` when gated, otherwise `sharedBotAvailability(plan, ...)`. |
| Webhook `selectReviewBot` | Selects an own bot or a `self-hosted` shared bot before any commercial read. For a non-own shared bot it checks `plan.sharedBotAllowed` and then `resolveSharedBotEligibilityForPlan`. A plan lacking the capability sets `capabilityBlocked` (`shared-bot-not-included`), while an ineligible SaaS Free verdict is carried as `{ kind: "refused", refusal: { kind: "shared-bot-ineligible", reason: SharedBotIneligibleReason } }` where `SharedBotIneligibleReason = "account_too_new" | "account_age_unverified" | "disabled_by_platform"` (`ineligibleReasonOf`); a SaaS Free plan whose live shared-bot switch is off records `disabled_by_platform`. Refusal precedence is `quota-plan` → `quota-bot` → `shared-bot-ineligible` → `shared-bot-not-included` → `no-review-bot`. `deliveryRefusalReason` / `deliveryRefusalCode` map `shared-bot-ineligible` to `review.delivery.shared_bot_platform_disabled` (`disabled_by_platform`, skip reason `SHARED_BOT_PLATFORM_DISABLED_SKIP_REASON`) or `review.delivery.shared_bot_account_age` (`account_too_new` / `account_age_unverified`, skip reasons `SHARED_BOT_ACCOUNT_TOO_NEW_SKIP_REASON` / `SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON`), and `shared-bot-not-included` to `review.delivery.deferred` (`SHARED_BOT_ENTITLEMENT_SKIP_REASON`). `Pro` and `Unlimited` pass the evaluator and continue to credit admission unchanged. |
| Repository target creation (`POST /api/targets`, `addRepositories`) | Keeps the existing `checkEntitlement({ kind: "shared-bot" })` gate over the resolved plan's `sharedBotAllowed` (the live Free switch); own-bot chains short-circuit and no age input is read here. |

### Immutable billing catalog append

`billing_catalog_versions` is append-only and `plans` is frozen once any
snapshot for that plan exists (existing triggers). The Free shared-bot runtime
switch does not edit either historical row or a `plans` column; a changed
switch is carried as a new snapshot.

- `materializeFreeSharedBotAllowed(db, sharedBotAllowed, now)` reads the
  covering `billing_catalog_versions` row for `free` at `now`.
  - No covering snapshot: `no-snapshot`, zero writes.
  - The covering row's `shared_bot_allowed` already equals the requested
    boolean: `unchanged`, reporting the covering row's `id` and
    `effective_from`.
  - Otherwise it appends one new immutable row at
    `effective_from = nowIso` when that instant is later than the covering
    row's `effective_from`, or at covering + 1 ms when the write clock equals
    the covering instant. Every commercial term is copied from the covering
    row (`price_cents`, `included_members`, `apps_per_workspace`,
    `included_credit_micros`, `credits_unlimited`, `rp_per_credit`,
    `byok_rate_bps`) and only `shared_bot_allowed` is the live switch. The
    insert is paired with its same-key fence in one batch; the outcome is
    `appended` when a row changed.
- `billingCatalogRoute` (`GET /dashboard/:workspaceRef/api/billing/catalog`)
  reads the live switch, calls `materializeFreeSharedBotAllowed` before
  quoting, and quotes at the later of `now` and the materialized
  `effective_from`. Its plan row reports `sharedBotAllowed` as the live switch
  for `free` and as the quoted catalog version's column for every other plan.
  A catalog read can therefore append one immutable Free version when the
  switch changed; it never updates `plans`.
- `GET /dashboard/:workspaceRef/api/billing` stays zero-write and does not
  call this materializer. Inbound snapshots (`applyBillingCatalogSnapshot`) and
  quota materialization (`planCatalogMaterializationForQuota`) keep their own
  append-only behavior. A same-key insert fenced by differing terms is a
  conflict handled by the existing snapshot fence.

### Review estimates

`buildReviewEstimates` in `src/store/review-credits.ts` is the pure Credit
projection; `readReviewEstimateBasis` / `reviewEstimatesFor` in
`src/dashboard/quota-faces.ts` supply live inputs.

```ts
type ReviewEstimateTier = { costMicros: number; reviews: number };
type ReviewEstimates = {
  byokRateBps: number;
  shared: Record<"quick" | "standard" | "deep", ReviewEstimateTier>;
  byok: Record<"quick" | "standard" | "deep", ReviewEstimateTier>;
};
```

- Inputs: `planId`, the quota profile `base` weights, `terms`
  (`rpPerCredit`, `byokRateBps`), the bot `multiplier`, `spendableMicros`
  (`number | null`) and `includedCreditMicros` (`number | null`).
- `planId === "unlimited"` returns `null`. An invalid multiplier or unsafe
  budget returns `null`. The budget is `spendableMicros ?? includedCreditMicros
  ?? 0`, clamped at zero.
- Each tier maps `quick` → level `quick`, `standard` → level `default`,
  `deep` → level `deep`. Prices reuse `creditPriceMicros` with BigInt
  round-half-up:
  - shared: `roundHalfUp(rpFor(level, multiplier, profile) × 1_000_000 ÷ rpPerCredit)`;
  - BYOK: `roundHalfUp(base[level] × 1_000_000 × byokRateBps ÷ (10_000 × rpPerCredit))`.
  `reviews = costMicros > 0 ? floor(spendable / costMicros) : 0`. Any invalid
  term or weight returns `null`.
- Live basis: only `mode === "saas"` and a non-`unlimited` plan has a basis.
  `readReviewEstimateBasis` uses the plan's covering `billing_catalog_versions`
  row at `now`; when no covering row exists it derives the read-only planned
  snapshot terms through `planBillingCatalogSnapshot` without writing. It reads
  the live monthly quota profile (`resolveWorkspaceMonthlyQuota`), the effective
  Credit position (`resolveEffectiveCreditPosition`, with `spendableMicros =
  balanceMicros - reservedMicros`) and the designated shared bot's multiplier
  (`1` for the workspace's own bot, otherwise `review_bots.multiplier`; `1`
  when no shared bot exists). Its terms and `includedCreditMicros` come from the
  covering or planned snapshot. The read is fail-soft: when quota or catalog
  derivation cannot price the plan it returns `null` and logs a
  `dashboard_settings` failure at stage `api_review_estimates`.
- Mounting: `GET /api/review-bots` returns top-level `review_estimates` and a
  per-row `standardCostMicros` (`botStandardCostMicros` uses source `shared`
  for a shared bot and `byok` otherwise, with multiplier `1` for an own bot and
  the bot's multiplier otherwise). `GET /api/apps/:appId/installation-setup`,
  `GET /api/billing` and `GET /api/settings/review-usage` each carry
  `review_estimates`; `GET /api/apps/:appId/installation-setup` also carries
  `spendable_credit_micros` (`spendableCreditMicrosFor`: `max(0,
  spendableMicros ?? includedCreditMicros ?? 0)` when a basis exists, `null`
  otherwise). `Unlimited` and `self-hosted` resolve the basis to `null`
  and report `review_estimates: null`. The projection contains only the keys
  above — no `rp`, `rp_per_credit` or `base_*` key appears in a tenant
  `review_estimates` payload.

### Quick Setup

Two manager-only write routes share one provider gate and one verification
path:

- `POST /api/review-bots/quick-setup/verify` (`quickSetupVerifyRoute`) accepts
  `{ providerId, apiKey, custom?: { api?, baseUrl? } }` and answers
  `{ ok: true, models: string[], defaultModel: string }` or
  `{ ok: false, reason: VerifyFailureReason }`.
- `POST /api/review-bots/quick-setup` (`quickSetupCreateRoute`) accepts
  `{ name?, providerId, apiKey, modelId?, custom?: { api?, baseUrl? } }` and
  answers `201 { id, name, readiness, defaultChain }`.

Both require a workspace manager (`requireMember` + `canManageRole`, else `403
{ error: "forbidden" }`) and are registered in `APP_ROUTES` with
`access: "write"`. A non-object JSON body is `400`.

**Materializable provider allowlist.** `quickSetupGate` refuses any provider
outside this set with a keyed `400` before any provider request or write:

| Provider | Allowed when |
|---|---|
| builtin | `providerId` is a builtin runtime id (`PROVIDER_IDS`, i.e. `opencode`); its declared protocol/base URL/models are used through `verifyProviderKey` |
| catalog template | `PROVIDER_META[providerId].tier === "template"` and `catalogOnly !== true`; its protocol(s) and base URL come from the template (optionally narrowed/overridden by `custom.api` / `custom.baseUrl`), must be a supported custom API (`openai-completions` or `anthropic-messages`), an un-templated valid HTTPS URL within the length limit, and carry catalog models |
| custom declaration | `custom.api` is `openai-completions` or `anthropic-messages`, `custom.baseUrl` is a valid HTTPS URL, and `providerId` matches `CUSTOM_PROVIDER_ID_PATTERN`, is not builtin, and is not a runtime id |
| explicitly `catalogOnly` | Always refused with a keyed `400` `settings.error.catalogOnlyUnsupported` (params `{ provider }`), including `google`, `openrouter`, `cloudflare-ai-gateway`, `liquid`, `ollama-cloud` and `azure` |

Additional body validation: `providerId` must be non-empty after trimming;
`apiKey` must be non-empty, within `MAX_PROVIDER_KEY_LENGTH` and not a command
config prefix; a non-string `name`/`modelId`, malformed `custom`, unsupported
protocol, missing/invalid base URL or missing template models is `400` before
provider traffic or writes. The gate returns the resolved
`QuickSetupVerifyTarget` (`builtin`, `template` or `custom`).

**Verification.** `verifyQuickSetupProviderKey` calls `verifyProviderKey` for a
builtin or template target and `fetchDeclaredProviderModels` for a custom
target (listing models from the provider's models URL, filtering to the declared
protocol). All provider traffic is `GET` only; the API key is never persisted
or logged by verification. Failure reasons are the existing
`VerifyFailureReason` union: `invalid_key`, `quota_exhausted`, `rate_limited`,
`unreachable`, `unexpected_response`, `unsupported_provider`. The verify route
answers `{ ok: false, reason }` with no model list when verification fails, and
`defaultModel` is the first returned model whose id does not match
`/image|embed|audio|tts|whisper|moderation|realtime|search/i`, falling back to
`models[0]`.

**Atomic create.** The create route verifies the key again through the same
target gate. It chooses `modelId` from the request when supplied (and requires
it to be among the verified models, else `400` with
`settings.membership.not_in_verified_models`) or the first chat-capable
verified model (same non-chat pattern as `defaultModel`, falling back to
`models[0]`).
`defaultChain` is `<providerId>/<modelId>`. It then creates the workspace-owned
bot with `createReviewBotsStore.createBot` (stored `sandbox_image_id = 'omp'`,
`scope = 'owned'`, multiplier `1`), stores the key/materialized provider through
`createAppConfigStore` (`saveVerifiedKey` for a builtin; `upsertCustomProvider`
for a template/custom declaration, encrypted with the dashboard secretbox and
existing AAD), writes the `default` model chain with `setModelChain`, and reads
`readBotSetupReadiness`. Only `{ ready: true }` answers `201 { id, name,
readiness, defaultChain }`; an unready bot or any error discards every row the
attempt created (`deleteQuickSetupBot` in `src/dashboard/apps-store.ts` deletes
`bot_provider_models`, `bot_provider_keys`, `bot_custom_provider_keys`,
`bot_custom_providers`, `bot_model_chains`, `bot_model_chain_seats` and the
`review_bots` row) before answering `500`/`400`, so a failed create leaves no
orphan bot or key row. A
custom/template declaration owns its provider id in readiness classification
even when that id matches a retired builtin.

### Single-OAuth setup admission

**Attach and single-installation connect callbacks.** In
`appUserOAuthCallback`'s `attach` branch, after `proveInstallationVisible` and
`attachInstallations`, the callback calls the shared `mintSetupAdmitCookie`
helper with the still-in-memory `userToken`. The `connect` branch keeps its
discovery (`fetchUserInstallations`), legacy `bound_workspace_id` exclusion
(`listInstallationsBoundElsewhere`), per-installation visibility proof,
maintenance check, `attachInstallations` and refusal handling unchanged; when
`outcome.attached.length === 1`, it calls the same `mintSetupAdmitCookie`
helper, invalidates the installation-repositories cache, appends the D1
bookmark and `__Host-mstar-setup-admit` cookies, and answers `302` to
`/dashboard/<workspaceId>/onboarding?app=<githubAppId>&installation=<installationId>`.
When `approved.length === 0` (with no visibility refusal) or
`outcome.attached.length > 1`, `connect` keeps the `302` redirect to
`/dashboard/<workspaceId>/apps?install=<githubAppId>` with no admit cookie;
when `approved.length > 0 && outcome.attached.length === 0`, it returns the
corresponding refusal error (`not_manager`, `removed`, `legacy_bound`,
`app_unavailable`). `mintSetupAdmitCookie` calls
`fetchUserInstallationRepositories(token, installationId)` once, after which
the token is dropped — never persisted, logged or echoed. A listing failure
does not fail the attach: after the attachment persists, the callback signs a
compact `fallbackRequired: true` ticket with empty `adminRepoIds` and
`repositories`, preserved identity and expiry, and zero exclusion counts, then
answers the same `302` onboarding redirect — never the 413/502 "nothing was
attached" error page. An occupancy lookup failure (`listRepoOccupancy`)
likewise logs `setup_admit_occupancy` and degrades cleanly to the same compact
`fallbackRequired: true` ticket with empty `repositories` / `adminRepoIds` and
zero exclusion counts instead of returning HTTP 500 after attachment commits. When the
listing succeeds, using `listRepoOccupancy`, the callback keeps repositories
where `admin === true`: non-admin rows count toward `excludedNonAdminCount`;
repositories already admitted to this workspace are marked `alreadyAdded` and
kept; repositories occupied by another live workspace count toward
`excludedOtherWorkspaceCount` and are omitted.

**Admit ticket cookie.** The callback signs the ticket into
`__Host-mstar-setup-admit` (`SETUP_ADMIT_COOKIE`) and answers `302` to
`/dashboard/<workspaceId>/onboarding?app=<githubAppId>&installation=<installationId>`.
The cookie is serialized as `HttpOnly; Secure; SameSite=Lax; Path=/;
Max-Age=300` (`SETUP_ADMIT_MAX_AGE_SEC`); its value is
`base64url(JSON).base64url(HMAC-SHA256)` via `signValue` with the dashboard
session secret. The signed payload is `{ kind: "setup-admit", login,
workspaceId, appId, githubAppId, installationId, exp, adminRepoIds,
repositories, excludedNonAdminCount, excludedOtherWorkspaceCount,
fallbackRequired }`, with each repository `{ repo_id, owner, name,
alreadyAdded }` and `exp` in epoch seconds. If the serialized cookie exceeds
`SETUP_ADMIT_MAX_COOKIE_BYTES` (4096 bytes), or the attach listing failed, the
callback writes a compact signed ticket with `fallbackRequired: true`, empty
`adminRepoIds` and `repositories`, and preserved identity, expiry and exclusion
counts — it never truncates a repository list. `readSetupAdmitTicket` verifies the signature and
validates every field and uniqueness constraint; it returns `invalid`,
`expired` (expiry `<= floor(now/1000)`) or `valid` with the ticket.

**SPA admission.** `onboarding` joins `SPA_PAGES`, `WORKSPACE_FAMILY_SEGMENTS`
(the Worker tenant route-family gate) and `WORKSPACE_ONBOARDING_PATH`;
`matchSpaRoute` returns `{ page: "onboarding", pathname, workspaceRef }` for
`/dashboard/<workspaceRef>/onboarding`, and `document-title` labels the page via
`manifest.onboarding.title`. No onboarding page component is added here.

**`GET /dashboard/:workspaceRef/api/setup/admit-state`**
(`setupAdmitStateRoute`, manager-only) sets `Cache-Control: private, no-store`.
Query `app` (GitHub App id) and `installation` (positive integer) are required,
else `400 invalid_request`. It relies on the signed cookie and the claimable
App lookup; an invalid, missing or tampered cookie answers `401
invalid_setup_ticket`, a login or workspace mismatch answers `403
invalid_setup_ticket`, a `githubAppId`/`installationId` mismatch answers `400
invalid_setup_ticket`, and an App not claimable for the workspace answers `403
invalid_setup_ticket`. It answers `{ status: "ready" | "expired" |
"fallback_required", repositories, excludedNonAdminCount,
excludedOtherWorkspaceCount, precheckDefault: repositories.length <= 5 }`,
with `expired` taking precedence over `fallback_required` and `ready`
otherwise.

**`POST /dashboard/:workspaceRef/api/setup/complete`** (`setupCompleteRoute`,
manager-only) sets `Cache-Control: private, no-store` and accepts `{ githubAppId,
installationId, botIds, repoIds }`: positive safe integers for both ids,
non-empty unique non-blank `botIds`, and a non-empty array of unique positive
safe integers in `repoIds`; malformed input — including empty `repoIds` — is
`400 { error: "invalid_request" }` with zero writes and the ticket retained. It
verifies the same signed ticket (invalid `401`, login/workspace mismatch `403`,
id mismatch `400`, expired `400 setup_ticket_expired`, `fallbackRequired` `409
setup_fallback_required`). Every `repoId` must be both in the ticket's
`adminRepoIds` and in its `repositories`; otherwise `403 repo_not_admitted`
with zero writes. The claimable App lookup failing answers `404 unknown app`.
It resolves the plan and `shared_bot_eligibility`, then creates targets
sequentially first with `createAdmittedTarget({ ..., mode,
recheckAppClaimability: true, repositoryProven: true })` and collects `created`,
`duplicates` and `refused` outcomes (a thrown target write answers `500
complete_failed`; manager/app failures abort with the mapped error). Once the
target loop completes without a thrown error, it calls `replaceInstallChain({
appId, workspaceId, botIds, sharedBotEligibility, confirmInstallation: true,
actorUserId })`; non-created/refused target outcomes are reported in `refused`
and do not block the chain call. Chain refusals map to `403 forbidden`, `404
unknown_app`, `409 not_connected`, `400 invalid_selection`, `409 bot_not_ready`,
`400 chain_too_large`, `400 shared_bot_not_in_plan` (with `shared_bot_allowed`
and `shared_bot_eligibility`) or `500 complete_failed`. Failures before chain
confirmation retain the ticket cookie and leave the chain unconfirmed (any
targets already created stay in place). On success it reads back the
installation projection, expires the ticket cookie (`Max-Age=0`), and answers
`200 { completed: true, installation, created, duplicates, refused }`; a
readback failure answers `500 complete_failed`, retains the ticket, and may
leave the chain confirmed. Retrying the same signed request converges:
already-created repositories report in `duplicates` and the chain replace
confirms; a replay after success with a still-valid old ticket answers `200 {
completed: true, created: [], duplicates: [...] }` with row values unchanged
though the chain phase may rewrite identical rows.

## Invariants

- The two runtime keys are the only source of the Free shared-bot switch and
  minimum GitHub account age; no code path hardcodes either value, and an
  invalid value is refused with no setting row and no audit row.
- Every accepted runtime setting write has exactly one
  `platform_audit_events` row in the same batch; list/GET reads never audit.
- `resolveFreeSharedBotEligibility` is the only eligibility decision; dashboard
  routes and the webhook never re-derive age or threshold arithmetic.
- `self-hosted` never reads the commercial switch or the age setting and its
  `shared_bot_eligibility` is always `{ allowed: true, reason: "not_in_plan",
  minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null }`.
- `Pro`, `Unlimited`, `self-hosted` and `own` bots are never blocked by Free
  shared-bot eligibility; `disabled_by_platform` precedes the age check on
  `Free`.
- `billing_catalog_versions` and `plans` historical rows are never updated;
  runtime switch changes append immutable catalog versions.
- Tenant `review_estimates` payloads contain only Credits-domain fields
  (`byokRateBps`, `shared`, `byok`, `costMicros`, `reviews`) and never `rp`,
  `rp_per_credit` or `base_*`; `Unlimited` and `self-hosted` return `null`, a
  SaaS plan without a covering snapshot uses read-only planned terms, and an
  unpriceable plan fails soft to `null` with `api_review_estimates` logging.
- List and setup responses keep shared Bot rows for a gated Free owner with
  per-row `eligible: false` (own bots `eligible: true`); chain save, bot detail
  and the webhook still refuse non-owned shared bots.
- Quick Setup provider requests are `GET` only; the API key is never logged or
  persisted by verification, and a failed create leaves zero bot/key/chain rows.
- `permissions.admin === true` is never weakened; the attach callback's
  in-memory user token is dropped after the single repository listing and never
  persisted or logged; a >4096-byte ticket degrades to `fallbackRequired:
  true` rather than truncating repositories.
- `setup/complete` verifies the signed ticket, login, workspace, App,
  installation, expiry and every `repoId` before writing, and refuses forged,
  expired, cross-user and non-admin repository ids with zero writes.
- `POST /api/setup/complete` uses `confirmInstallation: true` and
  `repositoryProven: true`; it never creates a target from an unproven
  repository selection.

## Where it lives

- `src/dashboard/runtime-config-store.ts`: `FREE_SHARED_BOT_ALLOWED_KEY`,
  `FREE_SHARED_BOT_ALLOWED_DEFAULT`, `parseFreeSharedBotAllowed`,
  `getFreeSharedBotAllowed`, `setFreeSharedBotAllowed`;
  `FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY`,
  `FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT`,
  `FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN`,
  `FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX`,
  `parseFreeSharedBotMinGithubAgeDays`, `getFreeSharedBotMinGithubAgeDays`,
  `setFreeSharedBotMinGithubAgeDays`; the two audit SQL statements.
- `src/admin/index.ts`: the runtime GET fields and PATCH branches for both
  settings (`readRuntime`, `setRuntime`).
- `src/spa/admin/api.ts` and `src/spa/admin/RuntimePage.tsx`: runtime response
  parsing, `setFreeSharedBotAllowed`, `setFreeSharedBotMinGithubAgeDays` and the
  two Runtime cards.
- `src/i18n/admin/en.ts`, `src/i18n/admin/zh-CN.ts`: the admin dictionary keys
  for both cards.
- `src/dashboard/entitlement.ts`: `FreeSharedBotEligibility`,
  `resolveFreeSharedBotEligibility`, `WORKSPACE_OWNER_GITHUB_CREATED_AT_SQL`,
  `readWorkspaceOwnerGithubCreatedAt`, `parseMinGithubAgeDaysRow`,
  `parseOwnerGithubCreatedAtRow`, `resolveSharedBotEligibilityForPlan`; the Free
  override in `resolveWorkspacePlans` and `workspacePlanStatement`.
- `src/dashboard/oauth.ts`: `GitHubUser.githubCreatedAt`, `fetchGitHubUser`.
- `src/dashboard/users.ts`: `updateUserGithubCreatedAt`.
- `migrations/0176_user_github_created_at.sql`: the nullable
  `users.github_created_at` column.
- `src/store/billing-catalog.ts`: `materializeFreeSharedBotAllowed`,
  `FreeSharedBotCatalogOutcome` and the existing snapshot insert/fence helpers.
- `src/dashboard/billing-routes.ts`: `billingCatalogRoute` (live Free switch
  materialization and `sharedBotAllowed` override) and `billingReadRoute`
  (`review_estimates`).
- `src/store/review-credits.ts`: `ReviewEstimateTier`, `ReviewEstimates`,
  `BuildReviewEstimatesInput`, `buildReviewEstimates`, `creditPriceMicros`.
- `src/dashboard/quota-faces.ts`: `ReviewEstimateBasis`,
  `readReviewEstimateBasis`, `reviewEstimatesFor`, `spendableCreditMicrosFor`,
  `botStandardCostMicros`.
- `src/dashboard/index.ts`: `usableBotsRead`, `appInstallationSetupRoute`,
  `appBotRoute`, `appChainRoute`, `reviewUsageReadRoute` (estimates,
  `spendable_credit_micros` and eligibility fields); `quickSetupGate`,
  `parseQuickSetupCustom`,
  `readQuickSetupBody`, `quickSetupVerifyRoute`, `quickSetupCreateRoute`,
  `QUICK_SETUP_CUSTOM_APIS`; `SETUP_ADMIT_COOKIE`,
  `SETUP_ADMIT_MAX_AGE_SEC`, `SETUP_ADMIT_MAX_COOKIE_BYTES`,
  `encodeSetupAdmitCookie`, `readSetupAdmitTicket`, `setupAdmitStateRoute`,
  `setupCompleteRoute`, `mintSetupAdmitCookie`; the `attach` and single-attached
  `connect` branches of `appUserOAuthCallback`.
- `src/dashboard/provider-verify.ts`: `QuickSetupVerifyTarget`,
  `verifyQuickSetupProviderKey`, `fetchDeclaredProviderModels`.
- `src/dashboard/apps-store.ts`: `listRepoOccupancy`, `deleteQuickSetupBot`,
  `QUICK_SETUP_BOT_TABLES`, `ReplaceInstallChainInput.sharedBotEligibility`
  (required, no fail-open default) and the `replaceInstallChain` shared-bot
  guard.
- `src/dashboard/bot-setup-readiness.ts`: declaration-first custom/template
  provider validation in `classifyBotSetupReadiness`.
- `src/worker/select-review-bot.ts`: the shared-bot eligibility check in
  `selectReviewBot` before credit reads.
- `src/spa/routes.ts` and `src/spa/document-title.ts`: `onboarding` in
  `SPA_PAGES` / `WORKSPACE_FAMILY_SEGMENTS`, `WORKSPACE_ONBOARDING_PATH`,
  `matchSpaRoute` and the page title mapping.

## Change obligations

Update this page and the linked
`.agents/adr/implemented/feature/2026-12-24-free-shared-bot-eligibility-and-setup-admit.md`
when a runtime key, default, range, validation message or audit action changes;
when the eligibility reason table, owner lookup, age arithmetic or a gated
boundary changes; when the catalog materialization anchor or copy fields change;
when the `review_estimates` field set, formula or mounted endpoint changes; when
the Quick Setup allowlist, verification transport, readiness or rollback
changes; or when the admit ticket payload, cookie attributes, expiry,
`fallbackRequired` threshold or attach listing-failure fallback, `admit-state`
/ `complete` request or response, or onboarding SPA admission changes. Billing
and catalog rules also update
`docs/specs/architecture/billing-and-credits.md`; plan resolution, shared-bot
capability and deployment-mode behavior also update
`docs/specs/architecture/entitlement-and-deployment-modes.md`; operator
settings, audit actions and the Runtime console update
`docs/specs/architecture/operator-admin-surface.md`.
