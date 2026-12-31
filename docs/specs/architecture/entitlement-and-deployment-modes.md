# Architecture: entitlement and deployment modes

## Scope

Plan catalogue, nullable seat limits, membership-based free slots, and SaaS/self-hosted boundaries. It also states the boundary between RP metering and SaaS Credit authorization; the commercial design behind that authorization is in [billing and Credits](billing-and-credits.md).

## Current state
### 1. Plan catalogue

`plans` has nine columns: `id`, `name`, `monthly_price_cents`,
`included_members`, `extra_member_price_cents`, `apps_per_workspace`,
`created_at`, `shared_bot_allowed` and `sellable`. This is the schema from
`0032_unlimited_plan.sql` after `0061_plan_shared_bot_allowed.sql` adds the
capability, `0063_quota_profiles.sql` drops the two consumption columns and
`0180_pro_unlimited_members.sql` adds `sellable INTEGER NOT NULL DEFAULT 0
CHECK (sellable IN (0, 1))` and sets `pro.included_members` to NULL.
Entitlement decisions read two of those columns directly — `included_members`
and `shared_bot_allowed`. `apps_per_workspace` is the live App cap for every
plan except `free` and `pro`, whose cap is resolved elsewhere (below).
`sellable` is the commercial sale predicate, not an entitlement: `free` and
`pro` are sellable (`1`), the operator-only `unlimited` tier is not (`0`).

NULL on a nullable limit means unlimited: the `pro` and `unlimited` rows'
`included_members` and the `unlimited` row's `apps_per_workspace` are NULL.
Migration `0032_unlimited_plan.sql` makes `included_members` nullable before
inserting the `unlimited` row; migration `0180_pro_unlimited_members.sql`
sets `pro.included_members` to NULL (unlimited members) while `free` keeps
its 5-member cap. Migration `0063_quota_profiles.sql` drops
`platform_key_limit` and `reviews_included`; monthly consumption ceilings
instead live in `quota_profile_plans.monthly_rp`, where a present NULL is
unlimited and an absent plan row is a configuration error.

| id | included_members | sellable | apps_per_workspace | shared_bot_allowed | meaning |
|----|------------------|----------|--------------------|--------------------|---------|
| `free` | 5 | 1 | 1 | 0 | SaaS default for a newly created workspace; capped at five members |
| `pro` | NULL | 1 | 10 | 1 | SaaS sellable tier; unlimited members |
| `unlimited` | NULL | 0 | NULL | 1 | no seat or App cap; non-sellable, assigned to every self-hosted workspace |

`shared_bot_allowed` (migration `0061_plan_shared_bot_allowed.sql`) is a
capability, not a quota: the column is `NOT NULL DEFAULT 0`, so NULL is never
another spelling of unlimited, and the default is what keeps every plan added
later closed until someone says otherwise. The seeded `free` row stores `0`;
its live capability is the operator runtime switch `platform.free_shared_bot_allowed`
(default on; §5), not the stored column.

The App cap is resolved per tier, once, over the whole resolved map
(`resolveWorkspacePlans`), so the seeded-`free` fallback and a real subscription
row cannot disagree:

| tier | live App cap |
|------|--------------|
| `free` | `0` — Free cannot create an App; it reviews through the platform App, and Apps it owned before a downgrade stay |
| `pro` | the operator setting `platform.pro_app_limit` (integer `1..100` in the Runtime console; absent row = `5`; an unreadable stored value answers the default and is marked degraded) |
| every other plan | its own `apps_per_workspace` column, where NULL alone means no cap |

So editing a `plans` row's `apps_per_workspace` for `free` or `pro` changes no
live cap, and a stored cap outside `1..100` is never honoured.

`unlimited` is added as a catalogue row plus a code constant. It is not a
sentinel: no code may treat `-1`, `0` or `Infinity` as "unlimited".

Operator Admin changes a **workspace's** `plan_id`; it does not
edit `plans` rows.

### 2. Resolution rules

`resolveWorkspacePlan(db, workspaceId, mode)` returns:

1. `unlimited` when `mode === "self-hosted"` — before any DB read.
2. else the active subscription's plan.
3. else the seeded `free` row (throwing when that row is absent, as today).
4. A resolved `free` plan then takes `sharedBotAllowed` from the live runtime
   setting `platform.free_shared_bot_allowed` (absent row = `true`; read once
   per resolution). `pro` and `unlimited` keep their catalogue column;
   `workspacePlanStatement` applies the same `free` override in its SQL.
5. The App cap is then resolved per tier (§1): `free` → `0`, `pro` → the
   operator's `platform.pro_app_limit` (absent = `5`), every other plan → its
   own catalogue column, NULL meaning no cap.

`PlanLimits.includedMembers` is `number | null`:

- `null` → no seat cap (the seeded value for `pro` and `unlimited`). The `member-slot` verdict is always `ok`.
- `number` → existing rule: members + live pending invites `< limit`.

`PlanLimits.sharedBotAllowed` is the resolved shared-bot capability (a boolean;
§5). It rides the same read points as the seat limit — the subscription
`SELECT`, the seeded-`free` `SELECT` and the `self-hosted` constant — with the
`free` result overridden by `platform.free_shared_bot_allowed`, so the mode and
the plan cannot disagree about it.

Every seat-cap enforcement point must accept `null`, not just the UI:

- route fast-fail before an invite (`src/dashboard/index.ts`)
- write-time `SEAT_GUARD_SQL` insert in `createInvite` — guard text
  `src/dashboard/invite-store.ts`
- invite-acceptance path

The write-time guard is the trap: `SEAT_GUARD_SQL` compares against the named
`:limit` bind (`createInvite`, via `bindNamed`), and SQL `count < NULL` evaluates to
NULL — the insert would write no row and mint a spurious refusal. A null
limit therefore short-circuits BEFORE the bind: when
`includedMembers === null` the insert runs without the seat condition; the
numeric path's SQL text is unchanged.

The refusal functions in `src/dashboard/entitlement.ts` name
the plan's actual limit; for a plan with a null seat limit (`pro`, `unlimited`)
the refusal is unreachable and must not be produced.

### 3. Free-workspace slot (unchanged rule)

One free workspace per login, counted across **membership** — being invited into
someone else's free workspace consumes your slot. The rule's shape and its two
guards are unchanged where the rule applies (`saas`):

- create: `FREE_SLOT_GUARD_SQL` + `countFreeMembershipsForLogin`
- accept: `ACCEPT_FREE_SLOT_GUARD_SQL` (`src/dashboard/invite-store.ts`)

Both already treat "plan id that is not `free`" as paid, so `unlimited` members do
not consume a slot. This must stay true after the unlimited tier is used: the guards
compare against `FREE_PLAN_ID` explicitly, never against a list of non-free ids.

Enforcement domain: the free-slot rule binds
`saas` only. Both guards are row-based SQL baked into write batches and never
see the resolver, while `self-hosted` keeps writing `active free` rows — so
`createWorkspace` and `acceptInvite` receive the mode and the guard condition
is inert in `self-hosted` (§4's "always allowed"). Normative rule: a membership
consumes a free slot only when its workspace RESOLVES to `free` — in `saas`
that is exactly today's row-based predicate (an admin-assigned `unlimited`
row is already treated as paid); in `self-hosted` nothing resolves to `free`,
so both guards are inert and the `saas` SQL texts stay byte-identical.

New workspaces are always created on `free` in SaaS mode. Upgrade happens only
through Operator Admin.

### 4. Deployment modes

`DEPLOYMENT_MODE` (`src/worker/env.ts`) is the only mode
switch. Invalid or unset values throw — do not add a default.

| Surface | `saas` | `self-hosted` |
|---------|--------|---------------|
| Members seat chip | accepted-member count; `memberCount / memberLimit` when `/api/members` reports a positive integer limit | accepted-member count only, no ratio and no plan badge |
| Top-bar plan pills (`WorkspaceSwitcher`) | the trigger chip names the current workspace's plan, and each option in its menu carries a pill with that workspace's own plan (`workspace-plan-pill`, from its `boot.memberships` row; no pill when no row matches) | suppressed — no trigger chip and no option pill |
| Plan & Usage tab (`plan-usage`) | adaptive commercial view (`Free`, metered, or `Unlimited`) decided by the live membership `planId` and `/api/settings/review-usage`; a Free or metered plan always adds `/api/billing`, and `/api/billing/catalog` only when that read reports `billingConfigured` true. Renders the plan hero/status, allowance, shared/own breakdown and the subscription controls, and no lots and no ledger; Unlimited renders no Credits amount, allowance, period or subscription control | titled `审查用量` / `Review usage`; shows the own-bot published-review count only; no plan hero/pill, billing, Credits, ledger, subscription or shared-bot row |
| Billing tab (`billing`) | present for `free` and every metered plan; hidden for `unlimited` and for a missing membership. Lazy — mounted on first selection only, then `GET /api/billing`, `GET /api/billing/lots` and `GET /api/billing/ledger` ([billing and Credits](billing-and-credits.md)) | absent; zero `/api/billing*` requests |
| Configuration tab (`configuration`) | present | present |
| Seat cap | plan-driven | unlimited (all workspaces `unlimited`) |
| Invite refusal for seat cap | possible | unreachable |
| "New workspace" menu item | disabled at the free-slot cap, or when the `workspace_creation_open` flag is off ([operator admin](operator-admin-surface.md), server flags); the reason under the label names which | always allowed |
| Operator Admin (menu + routes) | present for a listed operator | absent; routes not registered |
| `GET /api/members` `plan` field | present | still present in the payload (single data model), never rendered on Members; the top-bar `WorkspaceSwitcher` owns the plan pill |

Workspace settings tabs. `WorkspaceSettingsPage` (`src/spa/pages/WorkspaceSettingsPage.tsx`)
owns one tab set, `WorkspaceSettingsTab = "plan-usage" | "billing" | "review-policy" | "mcp" | "members" | "configuration"`.
The allowed set follows the live membership, never the plan display name or a
usage payload: `plan-usage`, `review-policy`, `members` and `configuration` are
always allowed; `billing` is allowed exactly when the deployment is not
`self-hosted`, the addressed membership resolves and its `planId` is not
`unlimited`; `mcp` is allowed when `isMcpAllowedForPlan(membership.planId, deploymentMode)`.
`WorkspaceReviewPolicyPanel` mounts on `?tab=review-policy` (workspace defaults
plus the Bot-PR policy and rerun-badge rows), `WorkspaceMcpTokensRow` mounts on
`?tab=mcp` inside the `canManage` gate, `members` renders the embedded
`MembersPage` (visible to every role, read-only for plain members), and
`?tab=configuration` holds only the workspace name and delete cards for
owner/admin. The active
tab lives in the URL: `parseWorkspaceSettingsTab` reads `?tab=` on mount and on
every `popstate`, accepts only a value inside the allowed set and falls back to
`plan-usage` otherwise. Selecting a tab rewrites `?tab=` with
`history.replaceState`, keeping the pathname, the hash and every other query
key. The page applies the same rewrite to an invalid or unavailable value — on
mount, on every `popstate` and after a plan or workspace change makes the
current tab unavailable — so `?tab=` is rewritten to the fallback that was
selected, while an address with no `tab` key keeps it missing; a valid deep
link, a back/forward return and a shared address still open the same tab. Tabs
are lazy through `useActivatedTabs`: a tab mounts the first time it
is selected and stays mounted afterwards, so opening the page runs none of the
unvisited tabs' reads. Which `/api/billing*` requests leave therefore follows
the mounted tabs: on SaaS, a Free or metered Plan & Usage mount always reads
`GET /api/billing`, so opening Settings on that default tab issues it, and
reads `GET /api/billing/catalog` only when that read reports
`billingConfigured` true (the mode table above); only the Billing tab's
`GET /api/billing/lots` and `GET /api/billing/ledger` wait for the first
Billing selection; a `?tab=configuration` deep link mounts Configuration alone
and sends no `/api/billing*` request at all; self-hosted sends none.

Rationale for keeping the payload field: the same endpoint and the same
`WorkspaceSummary` shape serve both modes; branching the wire shape would double
the contract for zero user-visible gain. The mode decides rendering, not the
data model.

Self-hosted resolves `unlimited` **at read time**; no data backfill is written and
no subscription row is rewritten. The resolution order is the one in §2 (mode
first, before any DB read) — §4 adds only why that ordering is load-bearing:

Step 1 must come first because every workspace created today already carries an
`active free` subscription row (`src/dashboard/workspace-store.ts`). Conditioning
`unlimited` on "no active subscription" would leave all existing self-hosted
workspaces capped at five — the exact requirement failure this rule exists to
avoid.

Mode-switch behavior:

- No migration mutates subscription rows. A SQL migration cannot read
  `DEPLOYMENT_MODE`, and a shared backfill would silently grant unlimited seats to
  SaaS workspaces that currently resolve to the implicit `free` default.
- The stored rows stay truthful to what was last assigned in SaaS; switching a
  deployment from `self-hosted` back to `saas` restores each workspace's own row
  (usually `free`) instead of leaving it upgraded.
- Self-hosted cannot change a plan through Admin (the admin surface is absent in
  that mode), so mode and row never disagree in a way a user could edit.
- Switching a deployment from `self-hosted` back to `saas` also re-activates
  the free-slot guards against the stored rows (§3): a login holding several
  free-row workspaces created while self-hosted must drop to one before
  creating another. The rows stay truthful; the guards key on them again.

### 5. Shared-bot capability

A workspace may attach a review target to a bot the platform shares only when
its resolved plan includes that bot and, for SaaS `free`, the workspace also
passes the Free shared-bot eligibility rule below. `checkEntitlement({kind:
"shared-bot", …})` in `src/dashboard/entitlement.ts` answers the capability
question, as the `shared-bot` branch of the one function every plan verdict
comes from: `ok: true` = allowed, `ok: false` with a refusal carrying the
resolved plan id = refused. `assertSharedBotAllowed` survives only as that
branch's internal body, so it has no caller outside the module. Exactly two
surfaces ask the capability question, and neither re-derives the rule:

- creating a target on a shared bot: `targetCreateRoute`
  (`src/dashboard/index.ts`) asks once per request, before its create loop, for
  the workspace the target is written into, and reads the resolved App's
  install chain to decide `botScope` — a chain that mounts a bot the workspace
  owns is admitted on ownership, exactly as the relay admits it, so the plan is
  read only for a chain that can execute solely through a shared bot. A refusal
  answers a keyed `400` body naming the key
  `targets.addDialog.sharedBotNotInPlan` and carrying the resolved plan in its
  `params`, and writes nothing: no target, no audit row;
- enqueueing a review for a target on a shared bot: the webhook route decides
  ONCE, before the enqueue, from the TARGET's workspace (the bot's workspace is
  another fact). `handleReviewJob` then takes no KV claim and writes no comment
  claim, records one terminal `entitlement` failure row and sends nothing. The
  Check rides the same delivery best-effort: the attach and its settlement are
  each caught, and neither can change the 2xx GitHub is owed. On a fresh
  head with no prior evidence the settlement freezes the `neutral` skip
  intent and releases the claim, and the minute reconciler performs the
  single remote update when the Check is attached, a usable credential is
  available and the request succeeds — because the refusal lane owns no
  adapter, and a queued run is never read as concluded on the strength of
  the persisted intent. Unreadable evidence that has no fallback path is left
  to the recovery lane (the delivery does not assert its completion), and
  evidence that already exists — a publication or an inherited review —
  decides the conclusion; a parse failure of the persisted evidence is caught
  and may still settle the `neutral` skip intent, so the persisted intent is
  never read as a remote conclusion.

The gate reads the bot's scope first: only a bot the platform SHARES consults
the plan. A workspace's own bot never does — a Free workspace keeps reviewing
with its own App exactly as before, and the `own` branch mints `ok` without
looking at the capability column.

`self-hosted` answers before any read: `resolveWorkspacePlans` returns the
unlimited constant, so that mode never touches the column. Every other mode
reads the plan on each attempt, so an Operator Admin plan change — in either
direction — applies to the next attempt with no restart and no cache.

Deploy order is migration first, then the Worker
(`migrations/0061_plan_shared_bot_allowed.sql` before the code that reads it).
A Worker that lands first reads a column that does not exist and every plan read
throws — fail-closed, but a 500 on the webhook and dashboard faces rather than
the refusal this gate exists to give.

The creation check is the early, human-facing refusal; the enqueue check is what
makes the rule durable. A target created before the rule existed, a workspace
moved to a plan without the capability, and a bot unshared after the fact are
all closed on the next delivery. The capability's other inputs can change after
creation (`plans.shared_bot_allowed`, `review_bots.scope`, the workspace's
plan); a target's `bot_id` cannot — it is written once by an INSERT
([repository target model](../feature/repository-target-model.md) § Invariants), so the next
writer of that column must consult this same function rather than add a second
guard.

**Free shared-bot eligibility.** SaaS `free` additionally requires
`resolveFreeSharedBotEligibility` (`src/dashboard/entitlement.ts`) to allow the
workspace; `resolveSharedBotEligibilityForPlan` loads the live
`platform.free_shared_bot_min_github_age_days` setting (default `30`, `0`
disables the age check) and the earliest workspace owner's
`users.github_created_at` (captured from `GET /user` `created_at` at OAuth
login). The verdict is `{ allowed, reason, minGithubAgeDays,
currentAccountAgeDays, remainingDays }` with reasons `eligible`,
`disabled_by_platform`, `not_in_plan`, `account_age_unverified` and
`account_too_new`; `disabled_by_platform` precedes the age check. `Pro`,
`unlimited` and own bots are never age-blocked, and `self-hosted` always answers
`{ allowed: true, reason: "not_in_plan", minGithubAgeDays: 0,
currentAccountAgeDays: null, remainingDays: null }` without reading the
settings. Every boundary applies the same verdict: gated read responses and
`shared_bot_not_in_plan` refusals carry `shared_bot_eligibility` (the full
verdict), capability-carrying responses also carry `shared_bot_allowed`
(`eligibility.allowed`), and `reviewUsageReadRoute` reports
`sharedBot: "not-in-plan"` when gated. The webhook enqueue gate applies the
same verdict after the capability: a plan without the capability returns
`shared-bot-not-included`, while a denied Free eligibility verdict returns
`{ kind: "refused", refusal: { kind: "shared-bot-ineligible", reason } }` with
`SharedBotIneligibleReason` = `disabled_by_platform` | `account_too_new` |
`account_age_unverified` (`src/worker/select-review-bot.ts`). The delivery
refusal maps to the closed failure codes
`review.delivery.shared_bot_platform_disabled` (`disabled_by_platform`) and
`review.delivery.shared_bot_account_age` (`account_too_new` /
`account_age_unverified`), each with its own Check skip reason, while
`shared-bot-not-included` stays `review.delivery.deferred`.

The same resolved capability and Free eligibility verdict gate the dashboard's
shared-bot reads and mounts, with no second plan check:

- **List and setup.** `usableBotsRead` (`GET /api/review-bots`) and
  `appInstallationSetupRoute` (`GET /api/apps/:appId/installation-setup`) resolve
  the plan and eligibility with the request mode and keep shared Bot rows
  visible for a gated Free owner, marking each row `eligible: false` (own bots
  are `eligible: true`). The list response carries `shared_bot_allowed` and
  `shared_bot_eligibility`, which the SPA parser requires; the setup response
  carries the same keys plus `review_estimates`, with `retained_bots` kept as a
  legacy always-empty compatibility field. A workspace's own bots stay listed
  either way.
- **Bot detail.** `appBotRoute` (`GET /api/review-bots/:botId/bot`) answers the
  same `404 { error: "unknown app" }` as an absent bot for a non-owned
  `scope = 'shared'` bot when the verdict is not allowed; an owned bot is never
  gated.
- **Chain writes.** `appChainRoute` passes the eligibility verdict into
  `replaceInstallChain` (`sharedBotEligibility`); the input is required with no
  fail-open default. A NEW non-owned shared bot
  mount is refused with `400 { error: "shared_bot_not_in_plan", key:
  "apps.installation.sharedBotNotInPlan", shared_bot_allowed: false,
  shared_bot_eligibility }`, checked by a pre-batch refusal and by the in-batch
  `unadmitted` predicate so a concurrent write cannot bypass the verdict. An
  already-mounted shared bot (mounted before a downgrade or before the age gate)
  stays admitted in both, so the chain can still be read, kept or reduced to
  remove it; owned bots keep their existing rules.
- **SPA.** The server list/setup endpoints keep shared rows visible and marked
  `eligible: false` for a gated Free owner; `BotsPage` renders that shared
  section whenever the payload carries `shared_bot_allowed` or the
  `shared_bot_eligibility` verdict (self-hosted omits the shared group
  entirely). Each ineligible non-owned row stays listed but is non-navigable and
  shows `sharedLockBadge` — `lockedTooNew` / `lockedReverify` / `lockedPaused` /
  `lockedGeneric` keyed from `shared_bot_eligibility.reason` or the row's
  `eligible: false` — while own bots stay `eligible: true` and navigable. Only a
  legacy payload without the eligibility verdict hides shared rows behind the
  zero-row section notice (`shared-free-notice`). The installation flow's Bots
  step renders a `role="note"` callout (`install-free-callout`) above the step
  body and the App detail add-bot dialog renders a footer note
  (`add-bot-free-note`); each states that Free excludes platform-provided shared
  bots while own BYOK bots stay usable and the installation can finish without
  upgrading. A workspace manager gets an in-place `Upgrade to Pro` link to the
  addressed workspace's `settings?tab=plan-usage`; a member gets the hint that
  an owner or admin upgrades the plan. None of the three blocks Bot selection,
  creation or install confirmation, and chain save, bot detail and the webhook
  stay fail-closed. The record and its amendment live in
  `.agents/adr/implemented/feature/2026-12-17-shared-bot-visibility-and-credits-format.md`.
- **Platform Apps stay independent.** `github_apps.scope = 'shared'` platform
  Apps are not review bots and are never filtered or hidden by this gate: a Free
  workspace still sees and installs them through `appListResponse` /
  `listSharedApps`.

The Plan & Usage view's shared-bot row reads the capability through the same
resolution: `resolveWorkspacePlan` answers `sharedBotAllowed`, and
`sharedBotAvailability` turns that answer plus "does any live `shared` bot
exist" into one of three states. `available` = the plan grants the capability
and a `shared` bot is designated. `not-in-plan` = the resolved plan excludes it,
so the reader can still act: use an own App, or move plans. `not-designated` =
the capability is granted but no operator has shared a bot yet, so the reader
waits for a platform operator and has nothing to buy. The two unavailable
states never share copy because they differ in who can fix them. A plan change
or a designation therefore moves the view on the next read with no cache,
exactly as both move `checkEntitlement`'s `shared-bot` branch; `self-hosted` renders no
shared-bot row at all, because the console that designates one is not
registered in that mode — the absence is a property of the deployment, not a
fourth state of the workspace. The view's commercial face is derived first
from `boot.deploymentMode` and then from the live membership `planId` — a
missing `planId` renders the non-commercial review-usage face, `unlimited` its
own face, `isFreeTierPlan` the Free face and anything else the metered face —
never from the plan display name or the usage payload. `GET /api/settings/review-usage`
  still adds `plan: { id, name }` and `usageBreakdown: { sharedCreditsMicros,
  ownCreditsMicros }`, the sum of actual `billing_credit_entries.consume` debits in
  the UTC review window attributed by target bot scope (non-negative safe-integer
  micro-Credits, never count × illustrative rate). It also carries
  `review_estimates`: the pure Credits projection defined in
  [bot onboarding backend](../feature/bot-onboarding-backend.md), `null` for
  `unlimited` and `self-hosted`; `readReviewEstimateBasis` uses the covering
  catalog row or, when absent, the read-only planned snapshot terms, and fails
  soft to `null` with `api_review_estimates` logging when the plan cannot be
  priced. The payload also carries `shared_bot_eligibility`; legacy `quota`,
  counts and `sharedBot` fields stay on the payload for compatibility, with
  `sharedBot: "not-in-plan"` when the Free verdict is gated. The tenant view
  never renders the RP `quota` block, and self-hosted returns a zero breakdown
  without reading billing data.

`entitlement` stays outside both `ATTRIBUTION_EXCLUDED_STAGES` and
`PAGING_EXCLUDED_STAGES`: its rows remain visible on the dashboard and count
toward the global infrastructure alert. `quota` stays visible too, but joins
only the paging exclusion set: one tenant's exhausted month is not a platform
incident. That exclusion is conditional on its premise: when the same trailing
window refuses `quota` in more than one workspace, the published ceiling itself
is wrong and those rows re-enter the paging total (`QUOTA_SPREAD_SQL` in
`src/worker/sweep.ts`). The sweep reads one grouped statement over the configured
trailing window (24 hours by default);
the returned stage counts supply both the infrastructure total and its
breakdown, so they describe the same read. Paging requires counted failures
strictly greater than the platform's `platform.sweep.failure_threshold`, which
defaults to `QUEUE_MAX_ATTEMPTS + 1`.

Recovery reconciler budgets are platform-global settings in `review_runtime_settings`
under `platform.reconcile.lifecycle.*` and `platform.reconcile.check.*`. Only
platform operators may save them through Admin → Runtime. Each run reads one
snapshot; unavailable or invalid settings use the documented defaults without
stopping recovery. See [deployment operations](../../deploy.md) for defaults,
ranges and recovery instructions.

## RP metering and the monthly ceiling

Every started review records an integer RP cost on its `usage_events` row
(`usage_events.rp`, migration `0064_usage_events_rp.sql`) and the bot that
executed it (`usage_events.bot_id`, migration `0117_usage_events_bot_id.sql`),
written in the SAME statement that mints the row's `seq`, so the attempt
ordinal, its charge and its bot can never disagree.

Two paths produce that row. The **RP-only path** has no Credit authorization:
`self-hosted`, the operator-assigned `unlimited` tier, and any charge that
carries no authorization. The **commercial SaaS path** settles against a pinned
Credit authorization. The bullets below state which path their month-binding
and failure rules govern; where they do not say otherwise, the pricing fact is
common to both.

- **The price.** `rp = max(1, ceil(base(level) × multiplier))`. `base` is the
  judging profile's weight for the review level — 50 / 100 / 300 RP for
  Quick / Standard / Deep (`quota_profiles.base_quick`, `base_standard`,
  `base_deep`) — and `multiplier` is the EXECUTING bot's own decimal
  (`review_bots.multiplier`, `REAL NOT NULL CHECK (multiplier > 0)`). It is not
  a profile column and not a function of whose keys paid: the profile keeps the
  level weights and `rp_per_credit`, with `1 credit = 1000 RP`, so the display
  ratio is configuration, not code. The product is `> 0` for every legal
  profile and bot, and the `max(1, …)` floor makes the charge at least 1 RP —
  which is what makes "at the ceiling, every review is refused" exact. The
  metering batch spells the same rule in SQL as
  `CAST(x AS INTEGER) + CASE WHEN x > CAST(x AS INTEGER) THEN 1 ELSE 0 END`
  rather than `ceil()`, so the charge does not depend on a driver offering that
  function; the spelling is exact for positive products. The base-weight column
  is chosen from a fixed allow-list (`base_quick` / `base_standard` /
  `base_deep`), never from caller input.
- **One price, two spellings.** `rpFor` (pure) answers the enqueue verdict and
  every face. The RP-only metering batch spells the same rule in SQL and binds
  the month's profile, because the binding, the price and the row must commit
  together. A commercial SaaS settlement prices RP from the authorization's
  pinned profile in the same batch as its hold, Credit entries and usage row,
  and writes no binding. Nothing carries a price
  on the queue message, so the charge always describes what actually ran. The
  strength is the target's `review_level` (`parseTargetReviewLevel`, falling
  back to the operator default only when the row states none — the same read
  the pipeline makes).
- **The RP domain is enforced at the charge, for every path.** Own-bot and
  `self-hosted` included: the relay is not the only writer whose stored factors
  reach the metering batch, so the batch admits a price only when the month's
  base weight is a WHOLE positive number and the computed product is inside the
  domain `src/contracts/rp-limits.ts` owns, and otherwise appends nothing and
  reports `price-out-of-domain`. The base weight is deliberately NOT re-bounded
  by `QUOTA_BASE_MAX` there: that bound is what a new version may be published
  with, and a version bound before it existed must still record the spend of
  every review it governs — refusing it would lose a legal charge silently.
  What stays refused is a weight that cannot price a review at all: the column
  is declared INTEGER but the engine's affinity stores a REAL, so a stored
  `1.5` would otherwise bind the month and price a charge no ceiling could
  bound. A REPLAY is the exception: a token that already paid is benign even if
  its bot's row has since left the domain, and reporting a refusal would raise a
  failure row for a run that was charged correctly.
- **Credit admission first, then the bot ceiling.** On the commercial SaaS
  path a shared bot is admitted by spendable Credits, not by the plan month:
  the relay compares `balanceMicros - reservedMicros` from the zero-write
  `resolveEffectiveCreditPosition` read with the candidate's Credit price
  `roundHalfUp(rpFor(level, multiplier, profile) × 1_000_000 ÷
  coveringCatalogVersion.rp_per_credit)`, where the rate is the workspace
  plan's covering `billing_catalog_versions` row at the delivery instant
  (`listCoveringCatalogVersions`), never the live quota profile's. That
  delivery-time rate is deliberately not the rate the review is later charged
  at: `authorizeReviewExecution` and settlement price from the subscription
  period's pinned `catalog_version_id` (for a Free workspace, its lot's
  version, else its covering snapshot), and the hold keeps that price. A rate
  published between the two instants is therefore read differently by each —
  admission may refuse a review the pinned rate would have afforded, and a
  review admitted at the delivery-time rate may fail closed at preflight when
  the pinned rate prices it above the spendable Credits. Both outcomes are
  intentional: admission is a zero-write estimate at the delivery instant,
  preflight is the financial authority, and neither shares the other's
  snapshot. Spendable Credits equal to the price are admitted; anything below
  is refused. The plan month (`quota_profile_plans.monthly_rp`) does not gate
  enqueue — it stays a configuration-presence check (`planMonthlyRp` refuses a
  profile that omits the plan's ceiling) and its `usage_events` rows stay
  metering. On top
  of Credit admission sits the bot's own ceiling, still in RP:
  `bot_quota_overrides.monthly_rp` for that workspace when present, else
  `review_bots.monthly_rp`, else none. `null` is unlimited at that level.
- **The month binding is an RP-only fact.** On a charge with no Credit
  authorization, a workspace's month is pinned to one profile by
  `workspace_quota_binding (workspace_id, month, profile_id)`, primary key
  `(workspace_id, month)`. The RP-only metering batch is its ONE writer: the
  same batch that appends a workspace's first usage row of a month inserts the
  binding for the profile in force at that instant, `INSERT OR IGNORE`, so two
  racing first meterings converge on one row. Every reader resolves through
  `resolveWorkspaceQuotaProfile` and never writes — a binding answers, and with
  no binding the answer is the profile in force now. So a workspace created
  today uses the latest version at its first review, a workspace already
  metering this month keeps that month's version across a mid-month publish,
  and the first metering of the next month binds again.
  `0119_workspace_quota_binding.sql` pinned every `(workspace, month)` that
  already held usage to the profile covering that month's first day, so no month
  in progress was repriced. A ceiling compares against `SUM(rp)` over the UTC
  calendar month of `usage_events.occurred_at`, in a half-open window from
  `quotaMonth`.
- **A commercial settlement pins its profile instead.** `authorizeReviewExecution`
  resolves the profile governing the workspace-month at the authorization
  instant, pins it on the hold, and `chargeUsage` prices RP from that pin. The
  commercial batch neither reads nor writes `workspace_quota_binding`: a
  month's binding cannot override the authorization, and an authorization
  cannot pin a month for later reviews.
- **An own bot is metered but never refused at enqueue, once the relay reaches
  it.** A bot whose `workspace_id` is the consuming workspace's bypasses Credit
  admission and the bot ceiling: when the walk arrives at it the relay selects
  it by ownership alone, BEFORE any profile, Credit or catalog read, month sum,
  ceiling read or capability check on its account. The zero-read guarantee is
  per arrival, not per chain — a shared bot earlier in the chain may already
  have read the plan, the covering catalog rate and the Credit position. Its RP
  is still recorded per bot, for display. Metered is not exempt, and a shared
  bot stays fully metered and admitted by its Credit price and bot ceiling.
  This exemption is about the enqueue gate only: a commercial own-bot review
  still needs its Credit authorization and can be refused for insufficient
  Credits.
- **`0` is the pre-metering sentinel.** `rpFor` is `>= 1` by construction, so no
  metered row can hold 0: rows written before the column default to 0 and
  contribute nothing to any ceiling, and the column stays non-nullable with no
  `COALESCE` at the read.
- **Whose month it is.** The ledger row is charged to the TARGET's workspace
  (`review_targets.workspace_id`) — the tenant that asked for the review — which
  is also the workspace every ceiling check reads. It is deliberately
  NOT the bot's owning workspace: for an OWNED bot the two are equal, but a
  shared bot belongs to another workspace while the target is written into the
  tenant's, so charging the bot's owner would bill one workspace for every
  tenant's spend and leave each tenant's own month at zero. The bot's workspace
  stays the CONCURRENCY key, which is a bot-scoped fact and unrelated to who
  pays.
- **The refusal.** A delivery whose chain yields no admissible bot is refused
  AT ENQUEUE, in the shared-bot gate's shape: the Check is still attached and
  settles `neutral` on that gate's skip success path (the same one, and the same
  conditional boundary, § 5 above), one terminal failure row is recorded — under
  the `quota` stage for either refusal (`QUOTA_STAGE`, in
  `PAGING_EXCLUDED_STAGES` but not `ATTRIBUTION_EXCLUDED_STAGES`: visible on the
  dashboard, excluded from infrastructure paging), the `entitlement` stage for a
  capability refusal, an unreadable gate or an empty chain — and nothing is
  sent, claimed or started. Credit admission refuses when spendable Credits
  fall below the candidate's price and admits exact equality; the bot ceiling
  compares `used + cost > limit`, so a review whose cost exactly fills the
  remaining headroom is admitted and everything above it is refused — and a bot
  already AT its ceiling refuses every review, because the cheapest one costs
  1 RP. Credit admission writes nothing: no hold is opened and no lot, entry or
  binding row is touched; the pre-sandbox `authorizeReviewExecution` remains the
  only writer of a reservation.
- **One refusal per delivery, plan before bot before capability.**
  `selectReviewBot` walks the install's chain in position order, takes the first
  bot that passes, and remembers why the rest did not: `quota-plan` outranks
  `quota-bot` (which names the lowest-position blocked bot), which outranks
  `shared-bot-not-included`; an empty chain refuses `no-review-bot`. A bot whose
  owner stopped sharing is SKIPPED before any read rather than refused, which is
  what keeps an own bot further down the chain reachable. Every skip works that
  way: a missing capability, spendable Credits below the price and a bot at its
  ceiling each move the walk on to the next bot, so an own bot behind them still
  executes. An unreadable workspace is not a skip — a commercial workspace with
  no covering catalog snapshot, an out-of-domain stored `rp_per_credit` or an
  unrepresentable price ends the walk at the shared bot that found it with
  `entitlement-unreadable`, and the delivery fails closed without reaching a
  later own bot. The two quota refusals carry different author-facing
  sentences, because the author's next step differs: `quota-plan` carries the
  neutral `QUOTA_PLAN_SKIP_REASON` —
  "the workspace's Credits are exhausted; a workspace admin can top up Credits
  or manage billing in Mstar Inspector" — which names no workspace, plan,
  balance figure or plan tier because the Check is public; `quota-bot` names
  the bot's own month allowance for this workspace.
- **A gate that cannot answer refuses, and says so.** Any fault in the enqueue
  decision — a store error, an empty `quota_profiles`, or a plan with no ceiling
  row in the judging profile — is a REFUSAL, not a failed request: the delivery
  is skipped on the `entitlement` stage with the
  `ENTITLEMENT_UNREADABLE_SKIP_REASON` sentence, the route still answers 200,
  and one structured warn carries the cause. The relay returns the same
  `entitlement-unreadable` refusal, as an ordinary verdict rather than a fault
  and so without a warn, when a commercial workspace has no covering catalog
  snapshot, when its stored `rp_per_credit` is outside the safe-integer
  domain, or when the candidate price cannot be represented; each refuses
  before any billing write and ends the walk where it is, so a later own bot is
  not reached — only the capability, Credit-shortage and bot-ceiling skips move
  on. The ceiling case is the only one an
  operator can cause and cannot see on the affected surface, so
  `GET /_internal_admin/api/quota-versions` reports `uncoveredPlanIds` — the
  plan ids the version in force states no ceiling for — and the console's quota
  versions page renders it as a notice naming the plans. **Publishing a version
  that covers the plan is the only repair**: no setting, no per-workspace
  override and no mode check adds the missing `quota_profile_plans` row. A
  workspace already bound to an older version keeps its month, so the repair
  reaches it at its next month's first metering. The report covers the version
  in force — the one an unbound workspace gets — so a gap inside a version some
  workspace is bound to is not reported there, and a gap in a version that
  neither judges now nor binds a workspace refuses nothing.
- **RP-only metering never refuses.** On a charge with no Credit
  authorization, the consume-time charge is inside the same error boundary as
  its insert: when the profile cannot be read there, the review still runs to
  completion (no retry, no DLQ) and one `usage` failure row records the
  attempt's token, the charged workspace and the source, so the lost charge is
  reconcilable. This is the module's own rule — count, never refuse — and it
  matters most on `self-hosted`, where no enqueue gate exists to have caught
  the fault first. A commercial SaaS settlement is not in this rule: its
  preflight, entitlement check and final debit are financial and fail-closed,
  so a metering or settlement fault ends the attempt (see below).
- **`self-hosted` meters, but never refuses for quota.** Started reviews use
  the same profile-based pricing and the same `usage_events` write as SaaS,
  including the charge-time `source` (`byok` or `shared`, migration
  `0065_usage_events_source.sql`). Metering faults follow the non-blocking
  boundary above. Separately, the mode resolves the unlimited plan constant
  before any plan read, and the relay admits a shared bot without touching a
  profile or a ceiling; no monthly ceiling is consulted to admit a self-hosted
  review.

The App cap (a plan capability, not consumption) is enforced at App creation
only, against the RESOLVED cap rather than the catalogue column. A pre-check
(`checkEntitlement` `app-count`) gives an early refusal; the Free cap is zero, so
`free` refuses every new creation without counting anything (`count` is `0`
because nothing was counted) and the write-time guard's `count < 0` can never
hold. A Free workspace that owned Apps before a downgrade keeps them — the cap
refuses creation and deletes nothing. The
authoritative guard is inside the App insert, counting the workspace's live Apps
(`app_workspaces` joined live `github_apps`, so a soft-deleted App frees its
slot). The ownership insert is conditional on that App existing in the same
batch, so concurrent cap refusals leave neither row and retain the
existing `app_cap_reached` outcome. Both manifest handlers in
`src/dashboard/index.ts` map that outcome to an HTTP 409 HTML error page.
`self-hosted` never reads the limit — the mode resolves the unlimited constant
before its first read. An operator's `platform.pro_app_limit` change therefore
reaches the next creation with no deploy, and a malformed stored value degrades
to `5` rather than refusing App creation.

## SaaS Credit authorization is separate from RP metering

RP metering and commercial Credit authorization answer different questions and
must not share a failure boundary. Metering records what an execution used;
Credit authorization decides whether a SaaS review may start and what it costs.

- **RP metering is usage accounting.** On the RP-only path, the enqueue ceiling
  and the consume-time charge count and record. A metering fault after the
  review started is logged and one `usage` failure row records the lost charge;
  it never stops a review that is already running. This remains true on
  `self-hosted` and on the operator-assigned `unlimited` tier, where no Credit
  authorization exists.
- **SaaS Credit authorization is financial.** A commercial execution must win
  `authorizeReviewExecution` before its sandbox is provisioned, and its Credit
  debit commits in the same batch as its `usage_events` row. An insufficient
  balance, an unconfigured paid period, an unpriceable charge or an unproven
  debit ends the attempt before a runner starts; it is never reported as a
  degraded metering outcome. Those refusals land on the `quota` or `entitlement`
  failure stage, not the non-blocking `usage` catch.
- **Enqueue Credit admission is a read, not a reservation.** The relay's
  shared-bot admission (`selectReviewBot` in `src/worker/select-review-bot.ts`)
  compares spendable Credits with the candidate's price and writes nothing; it
  runs on the webhook delivery, before any queue claim, and its refusal lands
  on the `quota` stage with no hold, lot, entry or binding row, at the
  delivery-time covering catalog rate rather than the period-pinned rate
  preflight charges at (RP metering and the monthly ceiling). The operator
  `unlimited` tier skips it and reads no Credit table; `self-hosted` never
  reaches it; an own bot, once the walk reaches it, never reads it. A Top-Up or
  comp lot therefore admits a shared bot exactly like an included one, because
  admission looks only at the spendable total.
- **The tiers stay distinct.** `self-hosted` is non-commercial: it performs no
  billing read and debits no Credits. The operator `unlimited` tier is the same
  non-commercial answer inside SaaS. A sold plan, including one whose review
  uses the workspace's own bot, is commercial and consumes Credits.
- **One RP fact, one Credit entry.** `usage_events.rp` remains the internal
  review-level fact. A Credit consumption references that row through
  `(review_id, seq)` and its `execution_token`; no token count or provider
  usage payload enters either ledger. The commercial ledger, FEFO order,
  refunds and grace are specified in
  [billing and Credits](billing-and-credits.md).

## Invariants

- Free slots count memberships, not ownership.
- `usage_events.rp` is the bot ceiling's input: the ledger is metering AND the
  evidence the per-bot ceiling at enqueue is judged on. A commercial
  workspace's plan month is metering only. A row's `rp` is written by the same
  statement as its `seq`, and 0 marks a row that predates the column.
- On the RP-only path, `workspace_quota_binding` has ONE writer: the metering
  batch that appends a workspace's first usage row of the month, which binds
  that row's profile in the same batch. A second metering in that month writes
  no binding even when a newer version was published in between, and no reader
  writes one — a workspace that only opens a quota face holds no binding row.
  A commercial SaaS settlement neither reads nor writes the binding; its
  profile is the one pinned on the Credit authorization.
- Month resolution never writes. A binding answers first; with no binding the
  answer is the profile in force at the instant the deciding caller passes
  (`resolveWorkspaceQuotaProfile`, `resolveWorkspaceMonthlyQuota` and
  `workspaceQuotaProfileWithPlansStatement` apply that shared precedence). The
  RP-only metering batch instead joins the binding it writes, and a commercial
  settlement uses the authorization's pin and neither reads nor writes the
  binding.
- The price is the executing bot's: `max(1, ceil(base(level) × multiplier))`,
  with the bot's own `multiplier` and the profile's level weights and
  `rp_per_credit` — the month's bound profile on the RP-only path, the
  authorization's pinned profile on a commercial settlement. No profile column
  and no key source scales a charge.
- A workspace's own bot is metered but never refused at enqueue: once the walk
  reaches it the relay admits an own bot before any quota, Credit or catalog
  read. The skips that keep it reachable are the capability, Credit-shortage
  and bot-ceiling skips; an unreadable workspace is not a skip and fails the
  delivery closed. Commercial Credit authorization is a separate gate: a SaaS
  own-bot review still needs its Credits and is refused when the balance is
  insufficient.
- A commercial shared bot is admitted by spendable Credits against the covering
  catalog version's `rp_per_credit`, never by the plan month and never by a
  live quota profile's rate; the admission is zero-write.
- SaaS `free` shared-bot capability is the live `platform.free_shared_bot_allowed`
  switch (default on), and the dashboard shared-bot boundaries and the webhook
  also require `resolveFreeSharedBotEligibility` (owner GitHub account age
  against `platform.free_shared_bot_min_github_age_days`, default `30`, `0`
  disables). `Pro`, `unlimited`, `self-hosted` and own bots are never
  age-blocked; `self-hosted` answers `{ allowed: true, reason: "not_in_plan",
  minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null }`
  without a commercial read; gated read responses and `shared_bot_not_in_plan`
  refusals carry `shared_bot_eligibility`, capability-carrying responses also
  carry `shared_bot_allowed`, and list/setup rows carry per-row `eligible`
  (`true` for own bots, `eligibility.allowed` for shared rows).
- Workspace soft deletion and `PLATFORM_OPERATORS` / `isPlatformOperator` parsing are unchanged.
- Unlimited means `null`, never a numeric sentinel.
- Every plan verdict is minted by `checkEntitlement` in
  `src/dashboard/entitlement.ts`; `memberSlotAvailable`, `freeSlotAvailable` and
  `assertSharedBotAllowed` are its internals and have no caller outside that
  module. A second decision spelling in a route, a store or the SPA is a defect.
  `resolveWorkspacePlan` keeps its display and audit readers (switcher plan
  pills, Plan & Usage tab, review-usage plan, operator audit detail) — the
  invariant is one decision site, not one caller. The SPA renders copy from
  that answer and decides nothing from it: the settings tab set, the
  `derivePlanUsageView` face and every Free shared-bot note read the same
  `planId` / `shared_bot_allowed` the server resolved.

## Where it lives

- `src/dashboard/entitlement.ts`: `checkEntitlement` (the one decision: `member-slot`, `free-workspace-slot`, `shared-bot`, `app-count`), `resolveWorkspacePlan`, `resolveWorkspacePlans`, `sharedBotAvailability`; `FreeSharedBotEligibility`, `resolveFreeSharedBotEligibility`, `resolveSharedBotEligibilityForPlan`, `WORKSPACE_OWNER_GITHUB_CREATED_AT_SQL`, `parseMinGithubAgeDaysRow`, `parseOwnerGithubCreatedAtRow` and the `free` runtime-switch override in `resolveWorkspacePlans` / `workspacePlanStatement`.
- `src/dashboard/review-usage-store.ts`: `readReviewUsage` (the counts the Plan & Usage view and the console's usage page read) and `readReviewUsageBreakdown` (the UTC window's actual consumed Credits by target bot scope).
- `src/dashboard/runtime-config-store.ts`: `getProAppLimit` / `setProAppLimit` (the `platform.pro_app_limit` setting behind the Pro App cap, audited as `runtime.pro_app_limit.set`); `FREE_SHARED_BOT_ALLOWED_KEY`, `parseFreeSharedBotAllowed`, `getFreeSharedBotAllowed`, `setFreeSharedBotAllowed`, `FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY`, `parseFreeSharedBotMinGithubAgeDays`, `getFreeSharedBotMinGithubAgeDays`, `setFreeSharedBotMinGithubAgeDays`; and the Runtime console's forms over them (`src/spa/admin/RuntimePage.tsx`).
- `src/worker/index.ts` + `src/worker/handlers.ts`: the enqueue refusal (`deliveryOutcomeFromWebhook`, `handleReviewJob`, `DeliveryRefusal`).
- `src/dashboard/invite-store.ts`: `createInvite`, `acceptInvite`, seat/free-slot SQL guards.
- `src/dashboard/workspace-store.ts`: `createWorkspace` and subscription writes.
- `src/dashboard/index.ts`: members/invite routes, the target creation refusal (`targetCreateRoute`) and plan rendering; the shared-bot eligibility boundaries (`usableBotsRead`, `appInstallationSetupRoute`, `appBotRoute`, `appChainRoute`, `setupCompleteRoute`), `review_estimates` mounting (`reviewUsageReadRoute`, `usableBotsRead`, `appInstallationSetupRoute`), Quick Setup (`quickSetupGate`, `quickSetupVerifyRoute`, `quickSetupCreateRoute`) and single-OAuth admission (`encodeSetupAdmitCookie`, `readSetupAdmitTicket`, `setupAdmitStateRoute`, `setupCompleteRoute`).
- `src/spa/pages/WorkspacePlanUsage.tsx` and `src/spa/pages/workspace-plan-usage-model.ts`: the adaptive Plan & Usage tab (plan hero, allowance, usage breakdown, subscription controls and the workspace-targeted `billingActionLabels` / `deriveBillingReturnNotice`) and its pure commercial-state discriminator `derivePlanUsageView`.
- `src/spa/pages/WorkspaceSettingsPage.tsx`: the URL-synced tab matrix (`WorkspaceSettingsTab`, `parseWorkspaceSettingsTab`).
- `src/spa/components/SettingsRow.tsx` and `src/spa/pages/WorkspaceSettingsPage.tsx`: the shared inline-edit configuration row, the read-only default-policy row, and the separate danger section.
- `src/spa/components/WorkspaceSwitcher.tsx`: the top-bar plan chip and the per-workspace option pills; `switchWorkspace` drops the billing return keys on a switch and keeps `tab`.
- `src/spa/pages/BotsPage.tsx`, `src/spa/pages/AppInstallationFlow.tsx` and `src/spa/pages/AppDetailPage.tsx`: the Free shared-bot explanatory notes (`bots.sharedFree.*`) over the list/setup payloads and `shared_bot_allowed`.
- `src/worker/env.ts`: `deploymentModeOf`.
- `src/store/usage-store.ts`: `chargeUsage` (the one batch: the month's binding plus the priced row), `sumMonthlyRp` (a month's RP, whole or per bot), `readMonthlyRp` and `readMonthlyRpByWorkspace` (the month aggregate and its shared/own split).
- `src/store/review-credits.ts`: `authorizeReviewExecution` (the pre-start commercial reservation), `releaseCreditAuthorization` and the pure `buildReviewEstimates` / `ReviewEstimates` projection.
- `src/pipeline/review-attempt-execution.ts`: `preflightPrepareCredit`, `InsufficientCreditsError` and `BillingAuthorizationError` (the financial split from the non-blocking metering boundary).
- `src/store/quota-store.ts`: `resolveQuotaProfile` (the profile in force), `resolveWorkspaceQuotaProfile` (THE resolver over the binding), `resolveWorkspaceMonthlyQuota`, `readBotMultiplier`, `rpFor`, `quotaMonth`, `quotaSpent`, `quotaStartsOn`.
- `src/worker/select-review-bot.ts`: `selectReviewBot` (the relay: chain order, the own-bot zero-read shortcut, then for a shared bot the plan capability, `resolveSharedBotEligibilityForPlan`, Credit admission by the covering catalog rate against spendable Credits, and the bot month), `readChain`, `RelayRefusal`, `RelayOutcome`.
- `src/dashboard/quota-faces.ts`: the tenant quota face's read of the same resolver; `readReviewEstimateBasis` (covering or read-only planned snapshot terms; fail-soft `null` with `api_review_estimates` logging), `reviewEstimatesFor` and `botStandardCostMicros` for the `review_estimates` projection.
- `src/admin/quota-versions.ts`: the version list, `uncoveredPlanIds`, `previewQuotaImpact` (which counts only unbound workspaces).
- `migrations/0031_plans_usage.sql`, `migrations/0032_unlimited_plan.sql`, `migrations/0061_plan_shared_bot_allowed.sql`: catalogue, nullable column, capability.
- `migrations/0176_user_github_created_at.sql`: nullable `users.github_created_at`; `src/dashboard/oauth.ts` `fetchGitHubUser` captures it and `src/dashboard/users.ts` `updateUserGithubCreatedAt` persists it with `COALESCE`.
- `migrations/0063_quota_profiles.sql`, `migrations/0064_usage_events_rp.sql`: the profile tables, the `apps_per_workspace` seed (the live cap for plans other than `free`/`pro` — §1), and the metered ledger column.
- `migrations/0117_usage_events_bot_id.sql`, `migrations/0119_workspace_quota_binding.sql`, `migrations/0120_quota_profile_source_drop.sql`, `migrations/0121_quota_base_large.sql`, `migrations/0122_bot_quota_overrides.sql`, `migrations/0123_review_failures_quota_scope.sql`: bot attribution, the per-workspace month binding and its backfill, the dropped source multipliers, the large base and 1000-RP credit, the per-workspace bot ceiling, and the quota refusal's `quota_scope`/`quota_bot_id`.
- `migrations/0065_usage_events_source.sql`: the charge-time source; older NULL sources remain unattributed in the monthly split.
- `src/dashboard/apps-store.ts`: `createApp` write-time App cap and conditional ownership insert; `deleteQuickSetupBot` / `QUICK_SETUP_BOT_TABLES` for failed Quick Setup cleanup; `listRepoOccupancy`, `ReplaceInstallChainInput.sharedBotEligibility` (required) and the `replaceInstallChain` shared-bot guard.
- `src/contracts/failure-stages.ts` + `src/worker/sweep.ts`: separate dashboard/paging exclusions and the grouped infrastructure failure read.

## Change obligations

Update this page with any catalogue, resolution, guard, wire or mode-rendering change — including the workspace settings tab set, its `?tab=` handling, the per-workspace plan pills, the Free shared-bot explanatory notes, the Free runtime switch (`platform.free_shared_bot_allowed`), the minimum GitHub account age (`platform.free_shared_bot_min_github_age_days`) or the `shared_bot_eligibility` verdict shape, and the `review_estimates` tenant projection. Shared-bot visibility surfaces read the capability only through `resolveWorkspacePlan(...).sharedBotAllowed` plus the Free eligibility verdict and keep `github_apps.scope = 'shared'` platform Apps outside the gate. Numeric guard SQL must retain its semantics; every nullable-limit consumer and its tests must change together. Any change to the metering-versus-Credit boundary — which failures block, which are logged, which tiers are non-commercial, or the shared-bot Credit admission rule (its price source, the spendable definition or its refusal stage) — updates this page and [billing and Credits](billing-and-credits.md) together.
