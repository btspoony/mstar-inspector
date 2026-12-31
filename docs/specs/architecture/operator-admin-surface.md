# Architecture: operator admin surface

## Scope

The SaaS-only `/_internal_admin` authorization boundary, flags, plan assignment, quota versions, bot scope, scheduling and platform runtime settings, billing grace, Credits grants and Top-Up pack configuration, read lists, support grants and audit ledgers — and the signed SaaS Ops commercial control plane (§ 3.10) that reads quota and catalogue state, publishes quota versions and upserts Top-Up packs without a browser session.

## Current state
### 1. Identity and authorization

- Identity source: `PLATFORM_OPERATORS` (`src/worker/env.ts`), comma
  separated GitHub logins, case-insensitive, parsed by `parseLoginList`
  (`src/dashboard/users.ts`) and evaluated through `isPlatformOperator`
  (`src/dashboard/index.ts`). Unset or empty means nobody is an operator.
- Authorization is checked **per request inside every handler**, via the existing
  `isPlatformOperator` (`src/dashboard/index.ts`). It is not inherited from
  an upstream middleware, a workspace role, or a support grant.
- A non-operator receives **404**, identical to any unknown path. The surface does
  not confirm its own existence.
- `self-hosted` mode registers no admin routes and renders no entry point. This is
  enforced at registration time, not by a runtime flag inside each handler.

### 2. Route namespace

`/_internal_admin` and `/_internal_admin/api/*`, mounted on the same Hono worker
(`src/worker/index.ts`), **outside** `dashboardApp` and therefore outside the
`/dashboard` tenant gate, workspace principal classifier and
`isOperatorReadPath` ceiling (`src/dashboard/index.ts`).

Reason: `isOperatorReadPath` matches by `path.endsWith(route.path)`; placing admin
paths in `APP_ROUTES` with `access: "read"` would silently widen the operator
read ceiling for workspace routes. The admin namespace must not join that
table — page routes AND `api/*` routes alike; the ceiling rule has no
exception for API paths. Admin route declarations live ONLY in the sub-app's
own local table inside `src/admin/index.ts`, mounted beside the dashboard app
(`app.route("/_internal_admin", adminApp)` next to
`app.route("/dashboard", dashboardApp)`, `src/worker/index.ts` — disjoint
prefixes, so no dispatch-order coupling exists).

Session: reuse the existing signed-cookie session. An admin request without a
valid session is a 404 (not a redirect to login, which would confirm the path).

A handler fault answers `500 { "error": "internal_error", "detail": … }` rather
than Hono's bare text: `detail` is the error's redacted `name: message`, because
this surface is where a deployment gets diagnosed and a provider or GitHub
message can carry a token verbatim.

`/api/ops/commercial/*` is a second, session-less operator surface (§ 3.10): a
signed machine boundary mounted on the same Worker
(`app.route("/", opsCommercialApp)`, `src/worker/index.ts`) before the SPA
dispatch. It never joins the `/_internal_admin` sub-app, never reads the
session cookie and never widens `isOperatorReadPath`; its admission is an HMAC
signature verified against every active row of `ops_control_plane_keys` (§ 3.10,
lifecycle in § 3.11), not `PLATFORM_OPERATORS`.

### 3. Surfaces

### 3.1 Server flags

Table `server_flags (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)`.

Initial keys and their exact consumer:

| key | consumer | semantics when disabled |
|-----|----------|-------------------------|
| `review_global` | enqueue decision in `src/worker/index.ts`, beside the per-App `review_enabled` pause gate | webhook still answers 2xx, nothing is enqueued. Already-queued reviews are **not** cancelled — the UI states this |
| `signup_open` | OAuth callback's first-sign-in branch (`src/dashboard/index.ts` region) | an unknown login cannot create a `users` row; existing rows are unaffected |
| `workspace_creation_open` | `POST /dashboard/api/workspaces` and the dashboard "new workspace" menu item | 409 with a named refusal; the menu item is disabled with the reason |
| `billing_checkout_open` | the tenant subscription checkout and Top-Up checkout commands (`billingCheckoutRoute`, `billingTopupCheckoutRoute`) | 403 `billing_checkout_closed`; no command row is written. The catalog read still answers and reports the effective value as `checkoutOpen` |

Flag routes (operator session required; non-operator 404):

| Route | Contract |
|---|---|
| `GET /_internal_admin/api/flags` | `200 { flags }` from `listFlags` (`key`, `enabled`, `updatedAt`, `updatedBy`); read-only and unaudited. Rendered by the `flags` console page (`FlagsPage.tsx`). |
| `PATCH /_internal_admin/api/flags` | Body `{ key, enabled }`; an unknown key (`isServerFlagKey`) or non-boolean `enabled` is `400 { error: "body must be { key: <server flag key>, enabled: <boolean> }" }` writing nothing. Accepts and writes the flag and one `platform_audit_events` row (`action = 'flag.set'`, target `flag`, before/after booleans) in one batch; answers `200 { key, enabled }`. |

Read pattern: one prepared `SELECT enabled FROM server_flags WHERE key = ?` per decision
site, no caching layer, no KV. Absent row = enabled (fail-open to current
behaviour) so a missing row never breaks the platform.

Read cost: the per-request prepared point read
is accepted; no request-scoped memo is required. Each consumer reads its flag
exactly once per request, and the `review_global` site rides a webhook path
that already executes several D1 statements per verified delivery
(`recordDelivery`, `touchLastWebhook` — `src/worker/index.ts`) plus a
KV idempotency check and the queue send; one PK point read is marginal.
Absent rows remain enabled; read exceptions on the job path instead fail closed
(`review_global_read_failed`), preserving webhook response and diagnostic writes
while suppressing enqueue. Non-job deliveries and already-paused Apps skip the read. A request-scoped memo becomes REQUIRED only if a future consumer
reads the same flag twice within one request; cross-request caching stays
forbidden.

### 3.2 Workspace plan assignment

`PATCH /_internal_admin/api/workspaces/:id/plan` with `{ planId }`.

- Validates `planId` against the `plans` catalogue (unknown id → 400).
- Writes one audited `operator.plan_override` canonical event (`workspace.plan.set`)
  through `applyOperatorPlanOverride` instead of updating `workspace_subscriptions`
  directly; the override clears the paid period, pinned catalog and prior
  subscription allowance, so a paid plan then refuses commercial review
  authorization until a canonical `subscription.started` or `subscription.renewed`
  event pins a period (§3.8).
- Downgrading below the current live member count is allowed: it blocks **new**
  invites, never removes members.
- Writes one platform audit row.
- Never edits `plans` rows.

### 3.3 Read lists

- `GET /_internal_admin/api/workspaces` — id, name, slug, owner login, live
  member count, pending invite count, `planId`, `createdAt`.
- `GET /_internal_admin/api/users` — login, first-seen (`users.created_at`),
  workspace count, `isOperator` (from the env list), active support-grant count.
- `DELETE /_internal_admin/api/users/:login` — deployment-operator account
  removal: records the login in `removed_logins` (`removed_by` = the acting
  operator), writes one `platform_audit_events` row (`action = 'user.removed'`,
  target `user`, `actor_login` = the acting operator, detail `{login, role}`),
  and deletes the user's workspace memberships, legacy rollback-only
  `installation_repo_claims` rows (`claimed_by`) and `users` row in one `batch`.
  Unknown login → `404 user_not_found`; removing oneself →
  `400 self_removal_forbidden`; a sole owner of any live workspace →
  `409 user_removal_refused` with zero writes.
- `GET /_internal_admin/api/bots` — bot id, name, GitHub App id, workspace,
  `scope`, `sharedAt`, `deletedAt` for every non-deleted bot (§ 3.5).

Both workspace and user reads are single-statement reads with the counts
resolved in SQL, not N+1; the bot read is a single name-ordered join.

- `GET /_internal_admin/api/runtime` answers the console snapshot: the
  maintenance window as read once per request (the card's answer and its
  `maintenance` block name the same read), the sweep and reconcile settings with
  their bounds, the attempt cap, the lost-reply grace, the seat settings with
  theirs (the same PATCH's `seatSettings` body owns those writes), the platform
  scheduling groups `workspaceConcurrency` and `multiPush` (§ 3.9), the paused-App
  count, an `appsHref`, and the shared review-run derivation its card renders —
  `unreadableSource` names which read failed. `pausedApps` counts live Apps with
  `review_enabled = 0`; a per-repository pause lives on the target and is not
  folded in. `appsHref` needs a workspace segment — the unscoped `/dashboard/apps`
  is a redirect root — so it prefers the first membership whose role is `owner`
  or `admin`, then a sole-workspace boot, then the first membership by name, and
  is null with no membership at all. `admissionDrops24h` counts the last 24
  hours of `review_failures` `pipeline` rows grouped by the refusal reason
  carried in the error prefix (`pr-held`, `system-cap`, `workspace-cap`,
  `error`). The reason is not a column and never a stage value, so the count
  derives it — and it matches with a prefix `substr` plus `instr`, never `LIKE`:
  a wildcard pattern over a long stored `error` makes D1 answer `LIKE or GLOB
  pattern too complex: SQLITE_ERROR`, which turns the whole runtime read into a
  500. A new drop format extends those predicates in the same change.
- `GET /_internal_admin/api/runtime/bot-multipliers` answers the per-Bot
  multiplier distribution (`BotMultipliersReport`: `{ groups: [{ multiplier,
  count, bots: [{ botId, name, workspaceId }] }] }`, groups ordered by ascending
  multiplier, `count` always the length of `bots`, empty when no live Bot
  exists). The route (`readBotMultipliers`, `readBotMultiplierDistribution` in
  `src/admin/bot-multipliers.ts`) holds the operator gate and returns the report;
  the SQL grouping lives in `createReviewBotsStore(db).readMultiplierDistribution()`
  (`src/dashboard/apps-store.ts`), the only `review_bots` reader outside the
  maintenance allowlist, because the view needs a Bot's name and owning workspace
  and a maintenance read may project neither. It is read-only — no write, no
  audit action, no configuration key — and unaudited, like every list read.

- `GET /_internal_admin/api/runtime/duration-report?capMs=` answers the review-duration
  distribution over a 30-day window: a sample size, nearest-rank percentiles (each an
  observed duration, never an average), three half-open phase buckets — queue wait
  `[enqueued_ms, created_ms)`, execution `[created_ms, min(persisted_at_ms, settling_ms))`,
  publication `[min(persisted_at_ms, settling_ms), settled_ms)` — and the share of complete
  intervals over the caller's candidate cap with the phase whose cumulative boundary first
  crossed it. An attempt is in the cohort only when `settled_ms` is written, the settlement's
  own completion record is present, and a frozen Check pair reads terminal at or before that
  instant; everything else counts under one of five named exclusions (`check-open-at-settle`,
  `no-settlement-record`, `no-boundary`, `unsettled`, `pre-prepare`) and is never supplied as
  zero, because "not measured" and "took no time" are different answers. The record states only
  that this settlement considered the publication obligation discharged — not that every
  obligation closed, and nothing about the delivery idempotency key, which is a transporter
  fact. `capMs` is analysis only: the route writes no configuration.

### 3.4 Support grants

- `GET /_internal_admin/api/support-grants` — active grants across workspaces.
- `POST /_internal_admin/api/support-grants` — `{ workspaceId, operatorLogin,
  reason, ttlHours }`; reuses `insertSupportGrantWithAudit` and its validation.
- `DELETE /_internal_admin/api/support-grants/:id` — deletes the row; a grant is a
  time-boxed access aid, not history, so removal is a delete, not a tombstone.
- Grant writes append to the existing `audit_events` table with the target
  `workspace_id` (that table requires one).

### 3.5 Bot scope and platform settings

A review bot carries a scope: `owned` serves its own workspace, `shared` is
offered platform-wide. Only a bot inside the platform's official workspace may
be shared, and the designation is global platform state — not a tenant column
and not a boolean flag.

`PATCH /_internal_admin/api/official-workspace` with `{ workspaceId }`:

- The value is the one row `review_runtime_settings["platform.official_workspace_id"]`.
  `src/dashboard/runtime-config-store.ts` is its only parser and writer; no
  handler, route or SPA code queries that row.
- An id must name a live (`deleted_at IS NULL`) workspace. An unknown, retired
  or malformed id is `400 {"error":"workspace not found"}` with no write and no
  audit row.
- `null` clears the row — a DELETE of the key, never an insert of an empty
  value — and is idempotent: an absent row still answers `200` with no audit
  row. An empty string is a body-shape error, never "clear".
- Success is `200 {"workspaceId":<id>|null}`; the value and its audit row land
  in ONE `batch`.
- An absent row means "no official workspace". It disables new shares and
  nothing else: it does not revoke an existing share and does not disturb a
  bound installation.
- The read degrades rather than refusing: an id naming a soft-deleted workspace
  reads as "none", so a tenant retired after the write cannot keep platform-wide
  sharing enabled through a stale value. Only the write refuses.

`PATCH /_internal_admin/api/bots/:botId/scope` with `{ scope, confirm }`:

| From → to | Conditions | Writes |
|-----------|------------|--------|
| `owned → owned`, `shared → shared` | bot live | none: `200` with the current row, no audit row |
| `owned → shared` | bot live, official workspace set, and the bot's `app_workspaces.workspace_id` is that id | `scope='shared'`, `shared_at` = now |
| `shared → owned` | bot live, `confirm: true` | `scope='owned'`, `shared_at = NULL` |

- Refusals, with their exact bodies: invalid scope is
  `400 {"error":"body must be { scope: \"owned\" | \"shared\" }"}`; an unknown or
  soft-deleted bot is `404 {"error":"bot not found"}`; a share outside the
  official workspace (or with none designated) is
  `409 {"error":"bot is outside the official workspace"}`; a revoke without
  `confirm: true` is `400 {"error":"unsharing requires confirm: true"}`. A
  refused write appends no audit row.
- Every condition is re-checked inside the write's own `batch`, so the
  designation a share is authorized by is the one in force when the row is
  written: clearing or re-pointing it between the console's read and its write
  refuses the share instead of letting it land against a stale value. The FROM
  scope is guarded the same way, so two identical transitions land once — the
  loser reports the state the winner persisted, with no second audit row.
- Unsharing is deliberately NOT gated on the official workspace (`setBotScope`'s
  unshare statement carries no such guard), so the bot's owning workspace can
  always revoke a stale share — see the member-side route below.
- The designation itself stays a platform authorization: no workspace can write
  `platform.official_workspace_id`, and no API key or per-bot/per-workspace
  operator scope writes `scope`. The one bot-scope exception is the owning
  workspace itself: `PATCH /dashboard/:workspaceRef/api/apps/:appId/bot/scope`
  (`appBotScopeRoute`, `src/dashboard/index.ts`, declared in `APP_ROUTES` with
  `access: "write"`) lets that workspace's owner/admin reach `setBotScope` —
  a share still requires the official-workspace guard, an unshare does not.
  A bot shared before a designation change therefore stays revocable through
  that route; the bot page's UI may hide the control, the API path stays open.
- Success is `200 {"botId","scope","sharedAt"}`; the row and its audit row land
  in ONE `batch`, and a re-share stamps a new `shared_at` — the earlier instant
  survives only in the audit ledger.

`GET /_internal_admin/api/bots` lists every bot with `deleted_at IS NULL`,
ordered by `name, id`, as
`{"bots":[{"botId","name","githubAppId","workspaceId","scope","sharedAt","deletedAt"}]}`;
the console read is unaudited. `GET /_internal_admin/api/runtime` additionally
states `officialWorkspaceId: string | null`.

The two console faces that carry this section (§3.5), registered against
`ADMIN_PAGES` (`src/spa/admin/pages.ts`) — the Worker serves one document per
page id (`src/admin/index.ts`) and the admin entry routes the same ids
client-side (`src/spa/admin/main.tsx`):

- **Workspaces page card** (`src/spa/admin/WorkspacesPage.tsx`): above the
  tenant table, the official-workspace card reads its current value from
  `GET /api/runtime` (`readRuntime`, `src/spa/admin/api.ts`) and writes
  `PATCH /api/official-workspace` (`setOfficialWorkspace`) — the wire clear is
  `{"workspaceId": null}`, never an empty string (a bare `null` body is a 400).
- **Bots page** (`src/spa/admin/BotsPage.tsx`): reads `GET /api/bots` — the
  `readBots` handler (`src/admin/index.ts`, SPA client in `src/spa/admin/api.ts`)
  backed by `listBotScopes` (`src/dashboard/apps-store.ts`), one statement
  whose `is_official` column joins the stored id to a live workspace, so a
  designation pointing at a soft-deleted workspace reads as none — and writes
  `PATCH /api/bots/:botId/scope` (`assignBotScope`). An unshare requires the
  `confirm: true` body, mirrored by the page's own confirmation dialog.

Both writes append their `platform_audit_events` row through the store —
`runtime.official_workspace.set` (`runtime-config-store.ts`) and
`runtime.bot_scope.set` (`apps-store.ts`) — never from the SPA.

**Standalone Review Bot scope (`PATCH /_internal_admin/api/review-bots/:botId/scope`).**
`GET /_internal_admin/api/bots` includes standalone `review_bots` rows (bots with no
matching `github_apps` row) and preserves both App and Review Bot scope fields
(`botScope`, `botSharedAt`), so the console can manage either kind. The Review Bot
scope route (`assignReviewBotScope`, `assignScopeSwitch("bot")`) takes the same
`{ scope: "owned" | "shared", confirm? }` body and applies `setReviewBotScope`
against the bot's owning workspace: `owned → shared` requires the bot's owning
workspace to be the designated official workspace; `shared → owned` requires
`confirm: true`; an archived bot answers `409 { error: "bot is archived — restore it
before changing its scope" }`, sharing outside the official workspace
`409 { error: "bot is outside the official workspace" }`, and the exact
`400`/`404` bodies match `PATCH /api/bots/:botId/scope` above. Success is
`200 { botId, scope, sharedAt }` with one `runtime.bot_scope.set` audit row in the
same batch. The Bots page (`BotsPage.tsx`) edits both App and Review Bot scope from
this response shape, preserving `botScope`/`botSharedAt` instead of dropping them.

Table reuse, deliberate: `review_runtime_settings` is the **platform's parameter
store**, whose keys group by domain prefix — `review.*` for review behaviour,
`platform.*` for platform state, `billing.*` and `dashboard.*` — and every
writer in `runtime-config-store.ts` binds one of that module's exported
constant keys rather than an arbitrary string, so an unregistered key has no
write path.
A fourth settings table would buy a migration, a second audit wiring and a
second parser while duplicating three rules this table already provides (absent
row = default, an invalid value fails loud at the writer, write + audit in one
batch). The table's name is the honest cost; renaming it later is a mechanical
migration, not a behaviour change.

The encryption master key is not platform state and no settings route here
reads it: `DASHBOARD_ENCRYPTION_KEY` is a deploy-time Worker secret
(`docs/deploy.md` § Multi-App go-live → *Set DASHBOARD_ENCRYPTION_KEY*). The
only routes that touch it are the ops-key writes (§ 3.11), which hand it to
`secretbox` as the encryption key and never store, return or log it. That
section also states the pre-deploy gate that refuses a malformed key, so an
operator console whose settings writes answer 500 is debugged against the
deploy, not against this surface.

### 3.6 Provider sizes and the add-key refusal

Two operator-facing rules on the bot settings page, both presentation-only —
neither changes a route, a payload or a stored column.

**An unstated provider size is a normal answer.** The per-model size set
(`contextWindow`, `maxTokens`) is stored only as far as the operator states it.
`parseCustomProviderModelsMeta` (`src/dashboard/index.ts`) skips an absent field
before any shape check, so a partial set saves as-is and a model that states no
size stores no override at all — the runtime's own default applies. A stated
value must still be a positive whole number, and the refusal names the model and
the field. The dialog therefore pre-fills only a catalog-supplied number, posts
no value the operator left untouched, and never disables the save for a blank
size. A provider with **no** catalog row has unknown sizes, not zero sizes: it
states that case instead of naming a snapshot it cannot have.

**One refusal per status.** `verifyRefusalMessage` resolves STATUS first, body
second. 400 keeps the route's per-reason faces; 403 separates a `shared` bot
(the keyed `settings.error.botReadOnly` body) from the non-manager forbidden
page; 404, 409 and 429 name their own cause; 500 splits by body shape, because
the Worker already answers a missing `DASHBOARD_ENCRYPTION_KEY` in plain text
and a rejected write as JSON. A body this page cannot read falls back to that
family's copy, and the one shared "unexpected response" sentence survives only
for a 400 naming a reason the page does not know. No face echoes the submitted
key, the response body or the status code.

### 3.7 Quota versions

Quota pricing and monthly ceilings are append-only versions in `quota_profiles`
and `quota_profile_plans`; they do not edit the `plans` catalogue. A profile's
end is derived from its successor's `effective_from`. Each plan must have a
ceiling row: `monthly_rp = NULL` means unlimited, not missing.

| Route | Contract |
|-------|----------|
| `GET /_internal_admin/api/quota-versions` | Returns `judgingVersion`, `nextVersion`, `plans`, `versions` and `uncoveredPlanIds`. Each version includes its derived interval, `past`/`current`/`scheduled` state, pricing factors (including `byokRateBps`), notes and per-plan ceilings. |
| `POST /_internal_admin/api/quota-versions/preview` | Accepts `{ effectiveFrom, monthlyRp, byokRateBps }`; reads current UTC-month usage and returns `{ count, total, startsOn, byokRateBps }` without writing. This is today's usage against the candidate ceilings, not a prediction of next month's spend. |
| `POST /_internal_admin/api/quota-versions` | Accepts the candidate plus `base`, `source`, `rpPerCredit`, `byokRateBps`, optional `notes` and the preview's `impact: { count, total, startsOn, byokRateBps }`. Appends the profile, all per-plan ceilings and one audit row in a single batch, together with the immutable catalogue rows an immediate publish materializes (below); returns `201 { version, startsOn, materializedPlans }`. |

The GET uses two SELECTs in one batch: ordered profiles joined to their plan
ceilings, and the plan catalogue. The judging profile, intervals, next ordinal
and missing-plan notice are derived from that same snapshot. A present NULL
ceiling is covered. The judging profile covers the month's first UTC instant,
falling back to the earliest profile if none has started; an empty profile
table throws rather than inventing an unlimited version. The console READ is
the exception: an empty table is a fresh deployment, not a read failure, so it
answers an empty version list and the operator still gets the form that
publishes the first version. Its `current` marker names the version a workspace
with NO binding gets — the profile in force at this instant, not the one
covering the month's 1st — because a bound workspace may sit on an older version
and the binding is the point.

Publication requires `effectiveFrom` (a UTC `YYYY-MM-DD` date) on or after the
current month's first day — a date equal to the month start is accepted and
applies immediately, an earlier date is 400 because the month in progress keeps
the version that covered its 1st — a ceiling for every catalogue plan, positive integer pricing
factors and positive integer or NULL ceilings. The rate divides every amount on
every face, so the writer applies the bounded WRITE domain
(`isRpPerCredit`): a rate above it would scale every real spend to `0.00`.
Missing/invalid input or preview is 400. The handler recomputes impact: a
changed result is 409 and requires a new preview. An already-used effective date
is also 409. `version` is derived inside the insert as `MAX(version) + 1`, with
unique constraints on version and effective date. Existing profiles are never
rewritten.

Both operator surfaces run the same commands. `runQuotaPreview` and
`runQuotaPublish` (`src/admin/quota-versions.ts`) hold the parsers, the
month-start guard, the impact recomputation, the duplicate mapping and the
`createQuotaVersion` store path; the admin handlers and the Ops routes (§ 3.10)
are thin adapters that differ only in actor and response status. A publish
must echo the preview its operator decided on: `impact: { count, total,
startsOn, byokRateBps }` is required, a moved impact or a changed rate is 409,
and neither error names a surface-specific route.

Publishing also appends the catalogue rows the new quota terms need, in the
same batch. When the staged `effectiveFrom` is later than the active profile's
and not later than now, `createQuotaVersion` plans the immutable
`billing_catalog_versions` rows from the staged input and appends their
insert/fence statements to the profile, ceiling and audit batch, so
`quoteBillingCatalog` and `quoteBillingPlan` quote the new terms at once and a
catalog fence conflict rolls the whole publish back. `materializedPlans` in the
response lists only the `{ planId, catalogVersionId, effectiveFrom }` rows
whose insert changed state. Staged terms the catalogue cannot express — a
monthly RP ceiling that is not a positive whole number of micro-Credits at the
version's `rpPerCredit` — are a deterministic 400 carrying the calculator's
message, with no profile, ceiling, audit or catalog write. A future or
non-active staged version materializes on the scheduled lane instead; the
billing page states the timestamp policy (billing and Credits § Automatic quota
materialization).

The console (`QuotaVersionsPage`, `src/spa/admin/QuotaVersionsPage.tsx`) is
Credits-first. Monthly allowances are entered as whole Credits and converted
client-side with exactly `monthlyRp = credits × rpPerCredit`; the result must
pass `isRpCeiling`, so a fractional, zero, unsafe or out-of-domain value is an
inline error that disables preview and publish. The wire shape is unchanged —
`monthlyRp` is still what preview and publish carry — and RP appears only as
the secondary helper text under each input and in a version's details. A blank
ceiling is an explicit unlimited (`null`) for a plan the judging version covers;
a plan absent from the judging version is an uncovered error, never unlimited.
A stored RP ceiling that is not whole Credits at its rate is shown as an
explicit unrepresentable line and seeds an empty draft carrying the stored
value, so it is never rounded, replaced or read as unlimited.

An `effectiveFrom` of today or earlier applies immediately to new Free
workspaces and to new or renewed paid quotes, because the catalogue is
materialized at publish. A workspace already bound to a quota version for the
current UTC month keeps that binding and adopts the new version at the next
UTC month boundary; the form hint and the preview's `startsOn` copy say so in
both locales.

`byokRateBps` is an additive, versioned pricing factor. It is a whole number of
basis points in the inclusive range `0..1500` (`isByokRateBps`), where `0` is a
free own-key review and `1500` is `0.15`; fractions, negatives, `NaN` and values
past the bound are 400 and append nothing. A publish body that omits it is also
400 — the client never relies on the column default. The migration default
`500` (`0.05`) applies only to rows written before the column existed, so an
existing version keeps its historical rate without a rewrite. The preview
fingerprint carries the rate: publishing an impact whose `byokRateBps` no longer
matches the fresh preview is 409 and requires a new preview, because the
rate changes what every own-key review costs even when no ceiling moved.

The write's audit action is `quota.profile.create`, with `target_type`
`quota_profile`, the new profile id as `target_id`, and the candidate pricing,
ceilings, effective date and notes in `detail_json`. The actor is the
signed-in operator here and the exact audit actor `ops-console:<actor>` on
the Ops surface (§ 3.10),
and is stored as the profile's `created_by` too. GET and preview append no
audit rows.

### 3.8 Billing settings and Credits grants

The operator controls sit on the existing platform settings and audit surfaces. None reads or writes a payment provider.

`PATCH /_internal_admin/api/runtime` accepts the single-setting body
`{ billingPastDueGraceHours: number }` alongside its other single-setting
bodies. The value is an integer in `1..720`; a missing, fractional,
zero or out-of-range value is 400 and writes nothing. The stored key is
`billing.past_due_grace_hours` in `review_runtime_settings`, written with its
audit row in the same batch. `GET .../api/runtime` reports
`billingPastDueGraceHours: { hours, min, max, degraded }`: an absent row reads
`72`, and a malformed or out-of-range stored value reads the default and is
marked degraded rather than refusing the console. The setting is read when a
canonical `subscription.past_due` event is applied, which then pins that
event's `grace_until`; a later setting change affects future events only.

`PATCH /_internal_admin/api/runtime` also accepts the single-setting body
`{ billingLowBalanceWarnPercent: number }`, an integer in `1..99`
(`BILLING_LOW_BALANCE_WARN_PERCENT_MIN..MAX`); a missing, non-number,
fractional or out-of-range value is 400 and writes nothing. The stored key is
`billing.low_balance_warn_percent` (`BILLING_LOW_BALANCE_WARN_PERCENT_KEY`) in
`review_runtime_settings`, written with its audit row in the same batch: action
`runtime.billing_low_balance_warn_percent.set`, `target_type` `runtime`,
`target_id` `billing.low_balance_warn_percent` and `detail_json`
`{"before":<stored|null>,"after":<value>}`. `GET .../api/runtime` reports
`billingLowBalanceWarnPercent: { percent, min, max, degraded }` from
`parseBillingLowBalanceWarnPercent`: an absent row reads the default `80`
(`BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT`) with `degraded: false`, while a
malformed, out-of-range or unreadable row reads `80` with `degraded: true`
rather than refusing the console. `getBillingLowBalanceWarnPercent` reads the
same key for the tenant `GET /api/billing` response field
`lowBalanceWarningPercent`; the Plan & Usage view warns when the used plus
reserved share of total Credits is at or above that percentage and available
Credits are still positive. The Runtime page (`src/spa/admin/RuntimePage.tsx`)
renders a low-balance warning card with the accepted range, a degraded-read
notice, the numeric input, one save action, and success/error feedback. A later
threshold change applies to subsequent reads and never rewrites a stored lot,
ledger row or billing response in flight.

`POST /_internal_admin/api/workspaces/:id/credit-grants` accepts
`{ amountMicros, expiresAt?, reason, intentKey? }`. The amount is a positive safe
integer of micro-Credits, `expiresAt` when present is a future RFC3339 instant, and
the reason must be non-empty. `intentKey` is optional; when present it must match
`^[A-Za-z0-9._:-]{8,128}$` (otherwise `400 invalid credit grant: intentKey must be
8-128 letters, digits, dot, colon, underscore or hyphen`) and is passed to
`applyOperatorCreditGrant` so a retried request with the same intent replays the
same grant instead of appending another. The handler applies one audited
`credit.comp_granted` event: a `comp` lot, its grant entry, the projection
refresh and a `platform_audit_events` row
(`workspace.credit.grant`) in one batch, and answers
`201 { grantId, workspaceId, amountMicros, expiresAt }`. An invalid payload is
400; an unknown workspace is 404 before the store, or 409 if the store refuses
it. This route can never create a `top_up` lot, so it cannot stand in for a
paid top-up product; Top-Up Credits reach a workspace only through the
canonical purchase event of a pack configured under § 3.12.

Workspace plan assignment now writes one audited `operator.plan_override`
event (`workspace.plan.set`) instead of updating `workspace_subscriptions`
directly. The override clears the paid period, pinned catalog and prior
subscription allowance; a paid plan then refuses commercial review
authorization until a canonical `subscription.started` or `subscription.renewed`
event pins a period. The route keeps its existing response and validation.

`GET /_internal_admin/api/workspaces/:id/billing` is the operator billing
troubleshooting read (`readWorkspaceBilling` in `src/admin/index.ts`,
`readWorkspaceBillingTroubleshooting` in `src/admin/workspace-billing.ts`).
`operatorLogin` runs first: a missing session or non-operator receives `404`
before query validation or billing reads. An unknown or soft-deleted workspace
also returns `404` (`{ error: "workspace not found" }`), and an invalid query
returns `400 { error }` before any billing list read. The handler is strictly
read-only: it issues only `SELECT` statements and writes neither billing state
nor `platform_audit_events` rows.

Bounded query parameters on that GET:
- `limit`: optional, default `50` (`WORKSPACE_BILLING_VIEW_LIMIT`), integer in
  `1..100` (`WORKSPACE_BILLING_VIEW_LIMIT_MAX`). One shared `limit` bounds each
  list page in the response.
- `lotsPage`, `ledgerPage`, `inboxPage`: optional, default `1`, positive safe
  integers. The computed offset `(page - 1) * limit` must also be a safe integer
  for every section, or the route answers `400` naming the offending field.
- `inboxOutcome`: optional; when present must be exactly `applied`,
  `ignored_stale`, or `deferred` (an empty value is `400`). Omitted for `All` / `全部`.
- `inboxQuery`: optional, trimmed by the route and the SPA fetcher, omitted when
  empty; longer than `ADMIN_LIST_Q_MAX` (200 characters) answers `400` naming
  `inboxQuery` before any billing list read. It filters inbox rows by case-insensitive substring across `type`,
  `source`, `source_event_id`, and textual `sequence` (`CAST(sequence AS TEXT)`)
  using `instr(lower(column), lower(?)) > 0`, never `LIKE`. It applies to the
  inbox list and its total, never to `deferred`.

The response keeps `workspace`, `plan`, `subscription`, `projection`, `lots`,
`ledger`, `inbox`, and `deferred` and adds `pagination` and `totals`:
- `pagination.lots`, `pagination.ledger`, `pagination.inbox` each carry
  `{ page, limit, total, pageCount }` with `pageCount = Math.ceil(total / limit)`.
- `totals` carries `{ lots, ledger, inbox, deferred }`. `totals.lots` and
  `totals.ledger` are the unfiltered workspace section totals; `totals.inbox`
  and `pagination.inbox.total` are the inbox count matching the current
  `inboxOutcome` and `inboxQuery`.
- Every paginated list query is bounded with `LIMIT ? OFFSET ?` and a deterministic order:
  lots `sequence DESC`, ledger `created_at DESC, id DESC`, inbox `received_at DESC,
  source, source_event_id`. `inbox` rows expose `source`, `sourceEventId`,
  `sequence`, `type`, `occurredAt`, `effectiveAt`, `outcome`, and `receivedAt`.
- `deferred` is pinned independently of `inboxPage`, `inboxOutcome`, and
  `inboxQuery`, ordered `due_at ASC, source, source_event_id` and capped with `LIMIT`
  only (no `OFFSET`) at `WORKSPACE_BILLING_VIEW_LIMIT` (50) rows, with `{ source,
  sourceEventId, dueAt, appliedAt, supersededAt }` per row. `totals.deferred` always
  counts every deferred row for the workspace even when the `deferred` array is
  capped at 50.

Workspaces table, standalone Credit grant, and wide billing Sheet UX:
- On `WorkspacesPage`, line 1 shows the workspace name plus one mono slug
  (`slug === id` deduplicates it; raw `id` is shown only in the tooltip when
  `slug !== id`) and line 2 shows only `编辑 slug` / `Edit slug`, `账单` / `Billing`,
  and `额度赠予` / `Grant Credits`.
- `额度赠予` opens the standalone `WorkspaceCreditGrantDialog` (`sm:max-w-lg`)
  showing name, slug, and raw id. It issues zero `GET .../billing` requests on
  open, parses up to six decimal Credit places, requires a non-empty reason, and
  preserves the draft and `intentKey` across failures so retrying unchanged
  facts reuses the idempotency key. Success closes the dialog, surfaces a saved
  notice, and refreshes the workspace list; the only write is the audited
  `POST /_internal_admin/api/workspaces/:id/credit-grants` above.
- `账单` opens `WorkspaceBillingSheet` (`src/spa/admin/WorkspaceBillingSheet.tsx`)
  as a wide right-side `Sheet` (`side="right"`, `w-full sm:max-w-4xl`, `aria-modal="true"`)
  without resetting the table's search text, page, deferred query, or scroll
  position on open or on close-button/Escape dismissal. The header shows the
  workspace name, mono `slug`, copyable full `id` (`title` tooltip), a quick
  `额度赠予` button that opens the same standalone grant dialog over the Sheet
  with zero extra history reads (a completed grant re-reads the Sheet's current
  pages), and a close button. A five-cell summary strip shows plan, subscription
  status, payment/grace, current period, and projection balance/reserved/included
  remaining.
- Three `Tabs` (`lots`, `ledger`, `inbox`) label their triggers with live
  `view.totals` counts; inactive `TabsContent` panels stay natively `hidden`
  (never `forceMount`). Each tab owns independent `lotsPage` / `ledgerPage` /
  `inboxPage` state with `limit = 10` and `LongListPagination mode="paged"`, and
  renders a scrollable `DataTable` with mono truncated ids (`title` full value
  plus copy button) and UTC `<time>` timestamps. The inbox tab (`计费事件收件箱` /
  `Billing event inbox`) has five columns — event type, outcome `StatusBadge`,
  `source · #sequence`, single-line truncated mono `sourceEventId` with full
  `title` and localized copy button, and received UTC — plus a `role="group"`
  outcome filter (`全部` / `All`, `applied`, `ignored_stale`, `deferred`) and a
  `type="search"` input. Changing the outcome filter or the search text resets
  `inboxPage` to `1` and passes `inboxOutcome` (when not All) and trimmed
  `inboxQuery` (when non-empty) through `readWorkspaceBilling`.
- Inside the inbox tab, when `view.deferred` is non-empty a pinned deferred
  panel renders above the inbox table, independent of inbox page, outcome, and
  search changes. When `deferred.length < totals.deferred`, the panel states
  explicitly that it is showing only the first `{shown}` (50) of `{total}`
  deferred events rather than implying the capped list is complete; no deferred
  panel renders when `deferred` is empty.
- After an initial successful load, a failed page or filter read never clears
  `view`: previously loaded rows and the pinned deferred panel stay mounted.
  The only post-load error and Retry surface is the persistent
  `billing-refresh-error` banner (`PageNotice` plus Retry) rendered outside the
  scroll body above the tabs; each `LongListPagination` receives `error={null}`
  and renders no inline `long-list-error`. Every pager keeps naming the loaded
  page from `view.pagination.*.page` and receives `loading={loading}` plus
  `navigationDisabled` when its tab's active error is non-null, so prev/next
  stay disabled while that tab's read is failed without forcing `aria-busy`,
  Loading status, or list loading state (a same-facts failure disables all
  three pagers because banner Retry is the single recovery action). Focus moves
  once to the banner Retry button when the active tab's error transitions from
  null to non-null unless the active element is an input, textarea, or select
  or sits inside another `[role="dialog"]` outside the sheet. Moving focus
  remembers the prior element and restores focus on recovery banner unmount if
  that element is still connected and focus has not moved elsewhere; banner Retry
  re-issues the identical
  `{ lotsPage, ledgerPage, inboxPage, limit: 10, inboxOutcome, inboxQuery }`
  request, clearing the banner and re-enabling valid navigation on success. A
  tab-specific page or filter failure stays scoped to the tab whose facts differ
  from the loaded view; a whole-response refresh failure whose request facts
  equal the loaded request (for example a grant-triggered reload or retry of
  identical facts) renders on every tab while `view` stays stale. Initial-load
  failure renders `PageNotice` plus Retry inside the body instead; Retry
  is disabled and shows the loading label while the retry is in flight. Stale
  responses from superseded requests are ignored. The inbox search input routes
  its value through `useDeferredValue` before the request effect.

### 3.9 Scheduling runtime settings

Concurrency admission and multi-push scheduling are platform-owned runtime
settings in `review_runtime_settings`, not workspace settings. The four keys are
`review.concurrency.system` (default `256`, integer `1..256`),
`review.concurrency.workspace_default` (default `32`, integer `1..32`),
`review.multi_push.strategy` (default `preempt`, `preempt` | `coalesce_wait`) and
`review.multi_push.rapid_push_debounce_ms` (default `8000`, integer
`0..60000`). Admission applies `min(system, workspace_default)`
(`getEffectiveConcurrency`); `readWorkspaceMultiPush` reads the two multi-push
keys. `readReviewConcurrency` and `readMultiPushSettings` keep their arguments
and log payloads but the workspace id resolves no value.

`GET /_internal_admin/api/runtime` adds `workspaceConcurrency: { value, min: 1,
max: 32, degraded }` and `multiPush: { strategy, debounceMs, strategies:
["preempt", "coalesce_wait"], debounceMin: 0, debounceMax: 60000, degraded }`.
An invalid `review.concurrency.workspace_default` fails closed to `1` with
`degraded: true` while a readable system cap is kept; an invalid multi-push key
answers the documented default with `degraded: true`; absent rows read their
defaults silently. The existing system-cap behavior and its
`review.concurrency.system` reader are unchanged.

`PATCH /_internal_admin/api/runtime` keeps the exactly-one-group rule and adds
`{ workspaceConcurrency: { value } }` and `{ multiPush: { strategy, debounceMs } }`.
A wrong group count, wrong JSON type, non-integer or out-of-range value, or an
unknown strategy is `400` before any write. A successful write returns the same
group shape as GET. Each accepted write appends one `platform_audit_events` row
and upserts its `review_runtime_settings` row(s) in one batch: actions
`runtime.concurrency.workspace_default.set` and `runtime.multi_push.set`, both
with `target_type: "runtime"` and `target_id` equal to the setting key or group
(`review.concurrency.workspace_default` and `review.multi_push`). Both GET and
PATCH keep the operator authorization and `adminMutationDb`; there is no tenant
fallback.

The Runtime page (`src/spa/admin/RuntimePage.tsx`) renders one workspace-default
concurrency card and one multi-push card with localized strategy labels, dirty
state, single primary save, cancel, and validation/error feedback. The existing
system-cap card is unchanged.

The workspace columns `max_concurrent_reviews`, `multi_push_strategy` and
`rapid_push_debounce_ms` remain read/write-dead historical schema (migrations
`0040`, `0043`, `0162`, `0164`, `0169` and table rebuilds reproduce them); there
is no backfill, dual read or compatibility copy. The tenant routes
`GET`/`PUT /api/settings/concurrency`, `/api/settings/multi-push` and
`/api/settings/check-min-score`, their handlers/client helpers and cards are
removed; `/api/targets/defaults`, `/repos/all?tab=settings` and
`/api/settings/review-usage` remain. Decision record:
[platform scheduling runtime](../../../.agents/adr/implemented/architecture/2026-12-17-platform-scheduling-runtime.md).

### 3.9a Runtime key roster and lifted platform constants

The complete operator-tunable key roster — every `review_runtime_settings` key,
its default, range, GET/PATCH shape and audit action — is owned by
`docs/runtime-configuration.md`; this page documents the Admin API and console
over that roster and does not restate the full key list.

`GET /_internal_admin/api/runtime` returns the full snapshot, including the
`reconcile` group (16 `RECONCILE_FIELDS`), the `sweep` group (11 sub-fields:
`failureThreshold`, `windowHours`, `webhookTimeoutMs`, `retentionDays`,
`retentionCap`, `inviteLapseCap`, `pullRequestRetentionDays`,
`pullRequestRetentionCap`, `inflightPruneCap`, `attemptLogRetentionDays`,
`gateSecretsRetentionCap`), `reviewLevel`, `ciStatusTimeout`, `llmProxyEnabled`,
`llmProxyPolicy`, `publicOrigin`, `admissionDrops24h`, `githubRateLimited24h`,
`queue`, `reviewsRunning` and `maintenance`. `RuntimePage.tsx` renders every group;
the reconcile/sweep fields are generated from `RECONCILE_FIELDS` / `SWEEP_FIELDS`,
and the page adds the `reviewLevel` card (H2), the bot-multiplier distribution
from `GET /api/runtime/bot-multipliers`, and the maintenance-deferred replay /
lifecycle retry operator recovery controls.

Three platform constants that previously violated the configuration-surface rule
are lifted to `review_runtime_settings` (Track B M4):

| Key | Default | Range | GET group | PATCH body |
|---|---|---|---|---|
| `platform.sweep.attempt_log_retention_days` | 30 | 1..365 | `runtime.sweep.values.attemptLogRetentionDays` | `{ sweep: { ..., attemptLogRetentionDays } }` |
| `platform.sweep.gate_secrets_retention_cap` | 500 | 1..500 | `runtime.sweep.values.gateSecretsRetentionCap` | `{ sweep: { ..., gateSecretsRetentionCap } }` |
| `review.ci_status.timeout_ms` | 2500 | 500..15000 | `runtime.ciStatusTimeout` = `{ value, min, max, degraded }` | `{ ciStatusTimeout: { value } }` |

Sweep now carries 11 sub-fields, and `review.ci_status.timeout_ms` is its own
runtime group (`ciStatusTimeout`) with `min`/`max`/`degraded`, read by the CI
status fetch instead of a hardcoded default. The exact key names follow Track B's
merged implementation on rebase.

### 3.10 Signed Ops commercial control plane

`opsCommercialApp` (`src/worker/ops-commercial.ts`) is the SaaS-only signed
machine surface the operations console uses to read commercial state, to
preview and publish a quota version, and to upsert a Top-Up pack without a
browser session. It is a separate trust
boundary from the billing Gateway: every request is verified against the active
rows of `ops_control_plane_keys`, credentials an operator mints and revokes at
`/_internal_admin/ops-keys` (§ 3.11), and neither `BILLING_GATEWAY_SECRET` nor
`signBillingRequest` is reused. No Worker secret or `vars` entry configures this
surface. `/api/ops/*` is Worker-first in both Wrangler
environments and routed in production (`wrangler.jsonc`). Decision record:
[signed Ops control plane](../../../.agents/adr/implemented/architecture/2026-12-21-signed-ops-control-plane.md).

| Route | Contract |
|-------|----------|
| `GET /api/ops/commercial/state` | `{ version: 1, judgingVersion, nextVersion, plans, versions, uncoveredPlanIds, catalog, billingCatalogSync, topupPacks, topupCatalog, limits }` — the § 3.7 `listQuotaVersions` payload plus `catalog`, the newest covering `billing_catalog_versions` row per plan ordered by `plan_id` (`{ planId, catalogVersionId, effectiveFrom, priceCents, includedCreditMicros, creditsUnlimited, rpPerCredit, byokRateBps }`, a `null` `priceCents` included); `billingCatalogSync`, the Gateway watermark as `{ generatedAt, receivedAt }` or `null`, with no digest; `topupPacks`, every Top-Up pack definition (`listTopupPacks`, § 3.12), and `topupCatalog`, every immutable `billing_topup_catalog_versions` row (`listTopupCatalogVersions`); and `limits: { quotaBaseMax, rpCeilingMax, rpPerCreditMax, byokRateMaxBps }`. Read-only and unaudited. |
| `POST /api/ops/commercial/preview` | The § 3.7 preview body; runs `runQuotaPreview` and answers `200` with its `{ count, total, startsOn, byokRateBps }`, or the command's `{ error }` with its 400. Writes nothing. |
| `POST /api/ops/commercial/publish` | The § 3.7 publish body including the preview's `impact`; runs `runQuotaPublish` as the exact audit actor `ops-console:<actor>` and answers `200 { ok: true, version, startsOn, materializedPlans }`, or the command's `{ error }` with its 400 or 409. |
| `POST /api/ops/commercial/topup-packs` | The § 3.12 upsert body keyed by `id`; runs `runTopupPackUpsert` as the exact audit actor `ops-console:<actor>` and answers `200 { ok: true, created, pack }`, or the command's `{ error }` with its 400, 404 or 409. |

Request contract:

- Headers: `x-ops-timestamp` (Unix seconds, 1–12 digits), `x-ops-signature`
  (64 lowercase hex characters, HMAC-SHA256) and `x-ops-actor`, which must
  match `^[A-Za-z0-9._:@/-]{1,96}$`.
- Signed bytes are UTF-8 `${timestamp}\n${method}\n${path}\n${actor}\n`
  followed by the exact raw body bytes: `method` uppercased, `path` the URL
  pathname, an empty body for `GET`. The separators are newlines because the
  actor grammar permits `.`, so a dot-joined string would be ambiguous.
- The timestamp must be within 300 seconds of the Worker clock on either side;
  the digest is compared in constant time (`timingSafeEqual`).
- `authorize` runs one order: mode, key resolution, query, body, signature,
  actor. Key resolution is
  `loadActiveOpsControlPlaneSecrets(db, DASHBOARD_ENCRYPTION_KEY)`
  (`src/store/ops-control-plane-keys.ts`): one prepared
  `SELECT id, secret_enc ... WHERE revoked_at IS NULL ORDER BY created_at DESC
  LIMIT ?` bound to `MAX_ACTIVE_OPS_KEYS` (5) — the bounded key read, at most
  five rows, each decrypted under the AAD
  `ops_control_plane_keys.secret_enc:<id>` — and the digest is accepted when
  any one of them matches (`signatureMatchesAny`), so two active keys both
  authenticate during a rotation and a revoked key stops authenticating on the
  next request. That key read is the only store work before admission, and it
  runs ahead of the query, body and signature checks, so an unbound `DB` or an
  unreadable or undecryptable pool answers its 503 before an unsigned request
  is parsed. A non-empty query string is refused rather than ignored; a
  declared or streamed body over 65,536 bytes is refused before the signature
  is read; the actor grammar is checked only on a signature-valid request; and
  the route's own store reads and writes — state, preview, publish, pack
  upsert — start only after admission.
- Every answer carries `cache-control: no-store`, including an unknown Ops
  path.
- `ops-console:<actor>` is the exact cross-service audit wire contract: the
  `quota.profile.create` audit row, the profile's `created_by` and the
  `topup_pack.create` / `topup_pack.update` audit rows of the pack upsert
  carry it verbatim, and `src/worker/ops-commercial.ts` builds the same value from
  `OPS_ACTOR_PREFIX`. The public-boundary guard registers this one phrase for
  this file by name in `ALLOWED_PHRASES`
  (`scripts/check-public-boundary.ts`); that is a per-file registration of
  the audit wire value, not a general allowance — the rule is unchanged and
  no file outside that list may carry the phrase.

| Condition | Answer |
|-----------|--------|
| self-hosted or any other non-SaaS mode | 404, empty body, from the sub-app middleware before `DB` or any key is read |
| no `DB`, a missing or malformed `DASHBOARD_ENCRYPTION_KEY`, or zero active rows in `ops_control_plane_keys` | 503 `ops_control_plane_unconfigured` |
| key resolution fails: DB read fault, malformed envelope, an envelope naming an unknown key id, tampered or mis-bound ciphertext, or a different master key. The unknown key id is a key-resolution failure of a well-formed envelope, not a missing root key, so it is never `ops_control_plane_unconfigured` | 503 `ops_control_plane_unavailable`; no driver detail |
| non-empty query string | 400 `ops_query_refused` |
| body over 65,536 bytes | 413 `payload_too_large` |
| missing, malformed, stale or mismatched signature, or a revoked key | 401 `invalid_signature` |
| signature-valid actor outside the grammar | 400 `invalid_actor` |
| invalid body, earlier month date or missing impact | the command's 400 `{ error }` |
| moved impact, changed rate or duplicate effective date | the command's 409 `{ error }` |
| pack upsert with an unknown or price field, an invalid `id`, `name`, `creditMicros`, `maxQuantity`, `sortOrder` or `active`, or an update carrying no mutable field | the command's 400 `{ error }`; no pack, snapshot or audit row |
| pack upsert updating an unknown pack | the command's 404 `{ error }`; no pack, snapshot or audit row |
| pack upsert racing a same-id create, or its update path losing a race: the pack's write instant already equals now, a concurrent writer changed the row first, or the snapshot insert collides with one already stamped at now | the command's 409 `{ error }`; no pack, snapshot or audit row |
| store fault on state, preview, publish or pack upsert | 503 `ops_control_plane_unavailable`; no driver detail |

The state read exposes no workspace row, tenant identifier or secret, and the
sync watermark exposes no digest; the pack state exposes pack definitions and
their immutable snapshots only. The billing page states what a publish
materializes (billing and Credits § Automatic quota materialization) and the
pack rules the upsert feeds (billing and Credits § Top-Up packs and catalog
versions).

### 3.11 Ops control plane credentials

The signing credentials behind § 3.10 are runtime-managed D1 rows, not a Worker
secret: this repository's policy for any secret an operator may mint, rotate or
revoke. Table `ops_control_plane_keys (id TEXT PRIMARY KEY, label TEXT NOT NULL, secret_enc TEXT NOT NULL, fingerprint TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, revoked_by TEXT)` with the index `ops_control_plane_keys_active (revoked_at, created_at)`, created by `migrations/0173_ops_control_plane_keys.sql` with no seed rows: a fresh SaaS deployment answers § 3.10 with `503 ops_control_plane_unconfigured` until an operator generates the first key. The store is `src/store/ops-control-plane-keys.ts`.

- **At rest.** `secret_enc` is a `secretbox` envelope (`createSecretbox`, `src/dashboard/secretbox.ts`) under the deploy-time root key `DASHBOARD_ENCRYPTION_KEY`, bound to its row by the AAD `ops_control_plane_keys.secret_enc:<id>`, so a ciphertext copied to another row fails the GCM tag. The secret is 32 random bytes as 43 base64url characters. `fingerprint` is `sha256:` plus the first 12 hex digits of its digest, so an operator can match a caller's key to a row without seeing it.
- **Bounded pool.** `mintOpsControlPlaneKey` enforces `MAX_ACTIVE_OPS_KEYS` (5) inside the `INSERT ... SELECT ... WHERE (SELECT COUNT(*) ... revoked_at IS NULL) < 5` statement of the same `db.batch` that appends the audit row, so two concurrent mints cannot both land past the cap. A trimmed `label` of 1..64 characters is the only input; an empty or overlong label is 400 and writes nothing.
- **Shown once.** `POST` returns the plaintext in its `201` body and nothing else ever does: it is never stored in plaintext, never logged, and the SPA keeps it in component state only.
- **Metadata only.** `OpsControlPlaneKeyMetadata = { id, label, fingerprint, createdBy, createdAt, revokedAt, revokedBy }` has no ciphertext member. `listOpsControlPlaneKeys` selects those columns only, orders active rows first and then newest, and returns at most `OPS_KEY_LIST_LIMIT` (100) rows.
- **Revoke is final and immediate.** `revokeOpsControlPlaneKey` updates only a row with `revoked_at IS NULL` and appends its audit row in one `db.batch`; a missing or already-revoked id is `not_found` and writes nothing. § 3.10 reads active rows on every request with no cache, so the revoked key answers `401 invalid_signature` from the next request on. There is no un-revoke and no expiry.
- **Fail closed.** A missing or malformed `DASHBOARD_ENCRYPTION_KEY` makes the `encryptSecret` call throw `SecretboxKeyError` before any write, so `POST` answers `503 ops_control_plane_unconfigured` and appends no key or audit row. A failed audit insert rolls the key row, or the revocation, back with it.

| Route | Contract |
|-------|----------|
| `GET /_internal_admin/api/ops-keys` | `200 { keys: OpsControlPlaneKeyMetadata[] }`. Read-only and unaudited, like every list read. |
| `POST /_internal_admin/api/ops-keys` | Body `{ label }`; answers `201 { key, secret }`, where `key` is the metadata row and `secret` the plaintext, this once. A non-object body or a label outside 1..64 characters after trimming is `400 { error }`; a sixth active key is `409 ops_key_limit_reached`; an unusable master key is `503 ops_control_plane_unconfigured`. Each success appends `ops_control_plane_key.create`. |
| `DELETE /_internal_admin/api/ops-keys/:id` | Answers `200 { ok: true, id, revokedAt }`; an id that is not a UUID is `400 { error }` (`isOpsKeyId`), an unknown or already-revoked id is `404 ops_key_not_found`, and neither writes. Each success appends `ops_control_plane_key.revoke`. |

All three sit in the local `ADMIN_ROUTES` table of `src/admin/index.ts` behind
the operator gate (`operatorLogin`, `src/admin/gate.ts`): the admin session
cookie is checked per handler, and a missing session or a non-operator gets
the same 404 as every admin route. `sameOriginGuard`
(`src/dashboard/request-origin.ts`) is a mutation guard — it rejects only
`POST`, `PUT`, `PATCH` and `DELETE` whose `Sec-Fetch-Site` is cross-site or
same-site — anything but `same-origin` and `none` — or whose `Origin` is not
the request origin (`403 { error: "cross_origin_request" }`), so here it
covers the `POST` mint and the `DELETE` revoke, and the D1
primary session (`adminMutationDb`) is opened for those same two methods. The
`GET` list passes through it untouched — `sameOriginMutation` answers `pass`
for every non-mutating method — so the guard is not what protects it: the
list is a read behind the operator cookie, answers metadata only
(`OpsControlPlaneKeyMetadata`) and is not a cross-site mutation surface, the
`SameSite=Lax` session cookie remaining its cross-site guard as for every
admin read. Every answer carries `cache-control: private, no-store`.
Validation lives in `src/admin/ops-control-plane-keys.ts`. Self-hosted
registers none of them, as for every admin route.

The console page is `OpsKeysPage` (`src/spa/admin/OpsKeysPage.tsx`), page id
`ops-keys` in `ADMIN_PAGES` (`src/spa/admin/pages.ts`, nav label
`admin.nav.opsKeys`), lazy-loaded by `src/spa/admin/main.tsx` and served at
`/_internal_admin/ops-keys`. It reads `readOpsKeys` and writes `createOpsKey`
and `revokeOpsKey` (`src/spa/admin/api.ts`) through the same-origin `write`
helper, and renders, under the `admin.opsKeys.*` dictionary in EN and ZH:

- a label form whose submit (`admin.opsKeys.generateAction`) is disabled
  while the create is in flight, and whose label input and submit are
  disabled from the moment the shown-once banner appears until Dismiss, so
  no second mint can replace a secret the operator has not yet copied;
- a shown-once banner (`admin.opsKeys.secretWarning`) carrying the plaintext, a
  Copy action (`copyAction` / `copiedAction`, with `copyFailed` when the
  clipboard refuses) and a Dismiss action (`dismissAction`). The secret lives
  only in component state: Dismiss, a reload or leaving the page clears it, and
  nothing is written to local or session storage;
- the metadata table — label with fingerprint, created by with time, an
  Active/Revoked status with the revocation time — which never receives the
  secret or the ciphertext;
- a revoke confirmation `alertdialog` (`revokeConfirmTitle`,
  `revokeConfirmDescription`) whose initial focus is Cancel. Confirm closes
  the dialog and sends the `DELETE`; while that request is pending the target
  row's Revoke action is disabled (`revokingId === row.id`) and no other
  row's is. The dialog is already closed by then, so it shows no in-flight
  state; the row stays Active until the server's `revokedAt` lands, then
  shows Revoked with that time.

A refused write renders `admin.opsKeys.createFailed` or
`admin.opsKeys.revokeFailed` with the server's `{ error }` as
`admin.refusalDetail`. A failed create — refused, or with its response lost
after the mint landed — reloads the list before showing anything, so a key
that was minted without its `201` reaching the operator still appears in the
table; the `createFailed` copy, in both locales, names that recovery: check
the list and revoke any new key for which no secret was received. The copy is
complete in `src/i18n/admin/en.ts` and `src/i18n/admin/zh-CN.ts`. A failed
revoke — refused, or with its response lost after the server revoked —
reloads the list the same way before showing the refusal, so a row the server
revoked without its `200` reaching the operator shows Revoked with that time
instead of an active Revoke action.

### 3.12 Top-Up pack configuration

A Top-Up pack is runtime configuration in D1 (`billing_topup_packs`,
`billing_topup_catalog_versions`, `billing_topup_purchases`; migration
`0175_billing_topup_packs.sql`), never a source constant, a Worker env var or
a secret. The Gateway owns a pack's price and active state on the wire (billing
and Credits § Top-Up packs and catalog versions); these routes own its
identity, Credit amount, quantity limit, display order and active flag, and
never accept a price. The pack store is `src/store/billing-topup-packs.ts`;
`src/admin/topup-packs.ts` holds the three commands both surfaces share, so a
pack is created, updated or upserted without a deploy. The three Admin CRUD routes
(`GET`/`POST /_internal_admin/api/topup-packs`, `PATCH /_internal_admin/api/topup-packs/:id`)
are deliberately **API / Signed-Ops-only** per owner decision OD-003: no Admin SPA
screen consumes them (`API_ONLY_ADMIN_ROUTES` in `scripts/check-runtime-surfaces.ts`),
and operators manage packs through the Admin API or the signed Ops route
`POST /api/ops/commercial/topup-packs` (§3.10).

| Route | Contract |
|-------|----------|
| `GET /_internal_admin/api/topup-packs` | `{ packs, catalog }`: `packs` is `listTopupPacks` (`sort_order, id` order) and `catalog` every `billing_topup_catalog_versions` row (`listTopupCatalogVersions`). Read-only and unaudited. |
| `POST /_internal_admin/api/topup-packs` | Body `{ id, name, creditMicros, maxQuantity, sortOrder?, active? }`; creates one pack and answers `201` with it, or `409 { error }` on a duplicate id. Audited as `topup_pack.create`. |
| `PATCH /_internal_admin/api/topup-packs/:id` | Body with any of `name`, `creditMicros`, `maxQuantity`, `sortOrder`, `active` (at least one; `id` is refused); updates the pack and answers `200` with it, `404 { error }` on an unknown id, or `409 { error }` when the update loses a race (compare-and-set below). Audited as `topup_pack.update`. |
| `POST /api/ops/commercial/topup-packs` | Body `{ id, … }`: a new id needs `name`, `creditMicros` and `maxQuantity`; an existing id accepts the PATCH fields. Runs `runTopupPackUpsert` as the exact audit actor `ops-console:<actor>` and answers `200 { ok: true, created, pack }`, or `409 { error }` when its update path loses a race (compare-and-set below). Audited as `topup_pack.create` or `topup_pack.update`. |

Validation is shared by every write: `id` must match
`^[a-z0-9][a-z0-9_-]{0,63}$`, `name` is trimmed to 1–120 characters,
`creditMicros` is a positive safe integer, `maxQuantity` a whole number in
`1..100`, `sortOrder` a safe integer and `active` a boolean; any other key —
including a price field — is 400 with an `unknown field(s)` message. `sortOrder`
defaults to `0` and `active` to `true` on create. An invalid body writes no
pack, snapshot or audit row. The admin routes sit behind the existing
`operatorLogin` gate and `adminMutationDb` (404 for a non-operator, a missing
session or a missing DB); the Ops route sits behind the signed boundary of
§ 3.10.

Changing `creditMicros` or `maxQuantity` while the pack's newest snapshot is
priced appends a new immutable `billing_topup_catalog_versions` row at the
prior price with `effective_from` = the write instant, in the same batch as
the pack update: a purchase already pinned to the earlier version keeps its
terms, and the tenant catalog quotes the new Credit amount under the unchanged
price. A term change on an unpriced or never-priced pack appends nothing.
Setting `active` to `false` removes the pack from the tenant catalog and from
Wire 1 matching (a later Gateway snapshot lists it in `ignoredPacks`) without
touching its snapshots or purchases; a newly created pack is sellable only
after Wire 1 supplies a priced snapshot.

An update is a compare-and-set on the whole previously read pack row. The
`UPDATE` matches the pack id together with the `updated_at`, `name`,
`credit_micros`, `max_quantity`, `sort_order` and `active` the store read, and
the snapshot and audit inserts run only where that `UPDATE` changed a row.
Three writes answer `409 { error }` instead — for the Admin `PATCH` and the
Ops upsert's update path alike, and with no pack, snapshot or audit write: a
write that finds the pack's `updated_at` already equal to the write instant
(refused before the batch), a write whose row a concurrent writer changed
between its read and its `UPDATE` (zero rows changed, the rest skipped), and a
snapshot insert that collides with a `billing_topup_catalog_versions` row
already stamped at the write instant (the batch aborts). The earlier writer's
pack, snapshot and audit row stay exactly as committed.

Every accepted write appends exactly one `platform_audit_events` row — action
`topup_pack.create` or `topup_pack.update`, `target_type` `topup_pack`,
`target_id` the pack id, `detail_json` `{"before":<pack>|null,"after":<pack>}`,
actor the signed-in operator on the admin routes and `ops-console:<actor>` on
the Ops route — in the same `db.batch()` as the pack change and any snapshot
append, so a failed audit insert leaves no pack and no snapshot. The store
functions require that actor: no caller can write an unaudited pack.

### 3.13 Free shared-bot runtime settings

Two platform settings in `review_runtime_settings` control the Free shared bot.
Both are read through `src/dashboard/runtime-config-store.ts` with safe
defaults and degraded reads:

- `platform.free_shared_bot_allowed` (`FREE_SHARED_BOT_ALLOWED_KEY`) — boolean
  stored as `"1"` / `"0"`, absent row = `true`
  (`FREE_SHARED_BOT_ALLOWED_DEFAULT`); `parseFreeSharedBotAllowed`,
  `getFreeSharedBotAllowed`, `setFreeSharedBotAllowed`; audit action
  `runtime.free_shared_bot_allowed.set`, `target_type` `runtime`, `target_id`
  the setting key, `detail_json` `{"before":<boolean|null>,"after":<boolean>}`.
- `platform.free_shared_bot_min_github_age_days`
  (`FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY`) — integer in `0..3650`, absent
  row = `30` (`0` disables the GitHub account-age check);
  `parseFreeSharedBotMinGithubAgeDays`, `getFreeSharedBotMinGithubAgeDays`,
  `setFreeSharedBotMinGithubAgeDays`; audit action
  `runtime.free_shared_bot_min_github_age_days.set` with before/after detail.

A non-boolean switch, a non-number, fractional or out-of-range age, or a
single-setting body carrying both keys is `400` with no setting and no audit
row; an accepted write upserts the setting and appends the one audit row in
the same `db.batch`. `GET /_internal_admin/api/runtime` reports
`freeSharedBotAllowed: { value, degraded }` and
`freeSharedBotMinGithubAgeDays: { value, min: 0, max: 3650, degraded }`;
`PATCH /_internal_admin/api/runtime` accepts
`{ freeSharedBotAllowed: boolean }` or
`{ freeSharedBotMinGithubAgeDays: number }` and answers the same-named scalar.
Malformed or out-of-range stored rows read their documented defaults with
`degraded: true`; the Runtime page (`src/spa/admin/RuntimePage.tsx`) renders a
toggle card and a bounded numeric card with save, in-flight, success/error
(incl. server refusal detail) and degraded-read retry feedback under the
`admin.runtime.freeSharedBotAllowed*` / `admin.runtime.freeSharedBotMinGithubAgeDays*`
EN/ZH dictionary keys. The settings drive
`resolveWorkspacePlan(s)` / `workspacePlanStatement` and the shared-bot
eligibility in [entitlement and deployment modes](entitlement-and-deployment-modes.md)
§ 5; an owner whose `users.github_created_at` is `NULL` fails closed as
`account_age_unverified` until the next OAuth sign-in, with no backfill. The
catalog append is in [billing and Credits](billing-and-credits.md).

### 3.14 Admin route index and console pages

`ADMIN_ROUTES` in `src/admin/index.ts` holds 34 `/api/*` routes under the
`/_internal_admin` prefix, plus the `/` document route and one GET document route
per `ADMIN_PAGES` id (`src/spa/admin/pages.ts`). Every route runs `operatorLogin`
(404 for a missing session or non-operator) and every mutation opens
`adminMutationDb`.

| # | Route | Owner section |
|---|---|---|
| 1 | `GET /_internal_admin/api/flags` | §3.1 |
| 2 | `PATCH /_internal_admin/api/flags` | §3.1 |
| 3 | `GET /_internal_admin/api/runtime` | §3.3, §3.8, §3.9, §3.9a, §3.13 |
| 4 | `GET /_internal_admin/api/runtime/duration-report` | §3.3 |
| 5 | `GET /_internal_admin/api/runtime/bot-multipliers` | §3.3, §3.9a |
| 6 | `PATCH /_internal_admin/api/runtime` | §3.8, §3.9, §3.9a, §3.13 |
| 7 | `GET /_internal_admin/api/workspaces` | §3.3 |
| 8 | `GET /_internal_admin/api/users` | §3.3, §3.14.1 |
| 9 | `DELETE /_internal_admin/api/users/:login` | §3.3, §3.14.1 |
| 10 | `GET /_internal_admin/api/usage` | §3.14.1 |
| 11 | `GET /_internal_admin/api/quota-versions` | §3.7 |
| 12 | `POST /_internal_admin/api/quota-versions/preview` | §3.7 |
| 13 | `POST /_internal_admin/api/quota-versions` | §3.7 |
| 14 | `GET /_internal_admin/api/topup-packs` | §3.12 (API / Signed-Ops-only, OD-003) |
| 15 | `POST /_internal_admin/api/topup-packs` | §3.12 (API / Signed-Ops-only, OD-003) |
| 16 | `PATCH /_internal_admin/api/topup-packs/:id` | §3.12 (API / Signed-Ops-only, OD-003) |
| 17 | `GET /_internal_admin/api/workspaces/:id/billing` | §3.8 |
| 18 | `PATCH /_internal_admin/api/workspaces/:id/plan` | §3.2, §3.8 |
| 19 | `POST /_internal_admin/api/workspaces/:id/credit-grants` | §3.8 |
| 20 | `PATCH /_internal_admin/api/workspaces/:id/slug` | §3.14.1 |
| 21 | `PATCH /_internal_admin/api/official-workspace` | §3.5 |
| 22 | `PATCH /_internal_admin/api/bots/:botId/scope` | §3.5 |
| 23 | `PATCH /_internal_admin/api/review-bots/:botId/scope` | §3.5 |
| 24 | `GET /_internal_admin/api/bots` | §3.5 |
| 25 | `GET /_internal_admin/api/support-grants` | §3.4 |
| 26 | `POST /_internal_admin/api/support-grants` | §3.4 |
| 27 | `DELETE /_internal_admin/api/support-grants/:id` | §3.4 |
| 28 | `GET /_internal_admin/api/ops-keys` | §3.11 |
| 29 | `POST /_internal_admin/api/ops-keys` | §3.11 |
| 30 | `DELETE /_internal_admin/api/ops-keys/:id` | §3.11 |
| 31 | `GET /_internal_admin/api/data-upgrades` | §3.14.1 |
| 32 | `POST /_internal_admin/api/data-upgrades/:id/:action` | §3.14.1 |
| 33 | `POST /_internal_admin/api/maintenance-deferred/:failureId/replay` | §3.14.1 |
| 34 | `POST /_internal_admin/api/lifecycle/retry` | §3.14.1 |

The ten console pages (`ADMIN_PAGES` + `SCREENS` in `src/spa/admin/main.tsx`) are
served by `GET /_internal_admin/<id>` and the SPA routes the same ids client-side;
each is lazy-loaded and covered by an Admin SPA client in `src/spa/admin/api.ts`:

| Page id | Console path | Component | Purpose |
|---|---|---|---|
| `flags` | `/_internal_admin/flags` | `src/spa/admin/FlagsPage.tsx` | `GET`/`PATCH /api/flags` |
| `runtime` | `/_internal_admin/runtime` | `src/spa/admin/RuntimePage.tsx` | runtime settings snapshot and PATCH groups (incl. `reviewLevel`, `ciStatusTimeout`, `attemptCap`, `sweep`, `reconcile`, LLM proxy, Free shared-bot) plus operator recovery and bot-multiplier panels |
| `workspaces` | `/_internal_admin/workspaces` | `src/spa/admin/WorkspacesPage.tsx` | workspace list, plan/slug/billing, official workspace, Credit grant |
| `bots` | `/_internal_admin/bots` | `src/spa/admin/BotsPage.tsx` | bot list and App / Review Bot scope editing |
| `usage` | `/_internal_admin/usage` | `src/spa/admin/UsagePage.tsx` | monthly workspace review usage page |
| `quota-versions` | `/_internal_admin/quota-versions` | `src/spa/admin/QuotaVersionsPage.tsx` | quota version preview and publish |
| `users` | `/_internal_admin/users` | `src/spa/admin/UsersPage.tsx` | user search plus the confirmed remove-user action |
| `support-grants` | `/_internal_admin/support-grants` | `src/spa/admin/SupportGrantsPage.tsx` | support grant list, create and revoke |
| `ops-keys` | `/_internal_admin/ops-keys` | `src/spa/admin/OpsKeysPage.tsx` | signed Ops credential mint/list/revoke |
| `data-upgrades` | `/_internal_admin/data-upgrades` | `src/spa/admin/DataUpgradePage.tsx` | maintenance window, upgrade items and maintenance-deferred replay |

#### 3.14.1 Operator read, workspace slug and recovery routes

| Route | Contract |
|---|---|
| `GET /_internal_admin/api/usage` | `parseAdminListQuery` (`limit`/`offset`/`q`; malformed → `400 { error }`), reads the UTC-month usage page (`reviewUsageMonth`, `readReviewUsagePage`) and answers `200 { month, workspaces, pagination }`; rendered by `UsagePage.tsx` (`/_internal_admin/usage`). |
| `PATCH /_internal_admin/api/workspaces/:id/slug` | Body `{ slug }` matching `WORKSPACE_SLUG_PATTERN` (2–39 lowercase letters, digits or hyphens, starting with a letter or digit; otherwise `400`). A reserved slug or one taken by another workspace / that equals another workspace's id answers `409`, an unknown workspace `404 { error: "workspace not found" }`; success `200 { workspaceId, slug }`. |
| `GET /_internal_admin/api/data-upgrades` | Optional `recheck=all` or a comma-separated id list selects which items recompute their live preflight; answers `{ upgrades: await listDataUpgrades(db, recheck) }`. Read-only; rendered by `DataUpgradePage.tsx` (`/_internal_admin/data-upgrades`). |
| `POST /_internal_admin/api/data-upgrades/:id/:action` | `action` is `preflight`, `step`, `verify` or `reset`; an unknown item is `404`, an unknown action falls through to the router 404, and a refused transition answers `409 { error, state }`. `preflight` returns `{ id, preflight }`; `step` returns `{ state, batch }`; `verify` returns `{ state, checks }`; `reset` returns `{ state }`. State machine and item contracts live in [operator data upgrade](../feature/operator-data-upgrade.md). |
| `POST /_internal_admin/api/maintenance-deferred/:failureId/replay` | `requestMaintenanceReplay(db, REVIEW_QUEUE, { failureId, actor, now })` rebuilds a fresh job from the live target for one `stage = 'maintenance_deferred'` failure row. Answers `202 { failureId, state }` for a new request, `200 { failureId, state }` for a repeat (`requested`/`sent` already stamped), the store refusal status (`404`/`409`/`503 { error }`, refusing `unknown_failure`, `not_maintenance_deferred`, `maintenance_active`, `maintenance_unreadable`, `reviews_not_running`, `target_unavailable`, `queue_unavailable`) on refusal, or `500 { error: "replay_request_failed" }` on an unexpected throw. One batch writes the audit row (`maintenance.deferred.replay`) and stamps `maintenance_replay_requested_at` under a `requested IS NULL` guard, so only the winner sends. |
| `POST /_internal_admin/api/lifecycle/retry` | `parseLifecycleRetry` requires `scope: { appId, installationId, owner, repo, prNumber }` with a non-empty `reason` and exactly one of `publicationId` / `associationId` (`400 { error: "invalid_retry_request" }` otherwise). The publication retry calls `retryLifecycleWork` with the operator actor/reason (audited in the same statement batch) and answers `200 { retried: true }` or `409 { error: "retry_refused" }`. An association retry is rejected cleanly with `400` before the store until it has an audited lifecycle path of its own (Track B removed the parsed-then-unconditionally-409 dead branch). |

### 4. Platform audit

Table `platform_audit_events (id TEXT PRIMARY KEY, actor_login TEXT NOT NULL COLLATE NOCASE, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, detail_json TEXT, created_at TEXT NOT NULL)` with an index on `(created_at)`.

Written for: flag toggles, workspace plan changes
(`workspace.plan.set`, §3.8), quota publication
(`quota.profile.create`, §3.7 — from the admin console under the signed-in
operator, from the Ops surface under `ops-console:<actor>`, §3.10), Top-Up
pack writes (`topup_pack.create` and `topup_pack.update`, §3.12 — `target_type`
`topup_pack`, `target_id` the pack id, `detail_json` `{ before, after }`; from
the admin console under the signed-in operator, from the Ops surface under
`ops-console:<actor>`), the Ops
credential mint and revoke (`ops_control_plane_key.create` and
`ops_control_plane_key.revoke`, §3.11 — `target_type` `ops_control_plane_key`,
`target_id` the key id, `detail_json` `{ label, fingerprint }` and never the
secret or the ciphertext), Credits grants
(`workspace.credit.grant`, §3.8), the billing grace and low-balance threshold
settings (`runtime.billing_past_due_grace.set` and
`runtime.billing_low_balance_warn_percent.set`, §3.8), the scheduling runtime writes
(`runtime.concurrency.workspace_default.set` with `target_type` `runtime` and
`target_id` `review.concurrency.workspace_default`, §3.9; and
`runtime.multi_push.set` with `target_type` `runtime` and `target_id`
`review.multi_push`, §3.9), and the two runtime decisions —
`runtime.official_workspace.set` (`target_type` `runtime`, `target_id`
`platform.official_workspace_id`, `detail_json`
`{"before":<id>|null,"after":<id>|null}`) and `runtime.bot_scope.set`
(`target_type` `bot`, `target_id` the bot id, `detail_json`
`{"before":{"scope","shared_at"},"after":{"scope","shared_at"}}`). Each of those
writes appends its row in the SAME `batch` as the value change, so a refused
write appends nothing and an accepted one cannot lose its row. Not reused for
support grants (they already fit `audit_events`).

The two Free shared-bot runtime settings append
`runtime.free_shared_bot_allowed.set` and
`runtime.free_shared_bot_min_github_age_days.set` — `target_type` `runtime`,
`target_id` the setting key, `detail_json` `{"before":<stored|null>,"after":<value>}`
— in the same batch as their setting write (§ 3.13).

The existing `audit_events.workspace_id NOT NULL` is deliberately not relaxed: it
is a forward-only column contract shared with workspace-level auditing, and
platform scope is a different lifecycle.

Audit ownership: no admin action loses its audit trail.
Every admin WRITE has exactly one home — flag toggles, plan assignment, quota
publication and runtime decisions are platform-scope → `platform_audit_events`
(actor, action, target, and action-specific detail: quota publication records
the candidate configuration, §3.7, not before/after objects; the other actions
record before/after detail). Support-grant create/delete are workspace-scope
writes → `audit_events`, whose `workspace_id NOT NULL`
(`migrations/0029_operator_support.sql`) the grant's target workspace
always satisfies. Admin list reads are deliberately unaudited: audit rows
attach to writes and to operator presence inside a tenant (the existing
support-grant middleware already writes `support.read` / `support.denied`,
`src/dashboard/index.ts`), not to platform-scope reads.

### 4.1 Retention

**Append-only, no pruning, retained indefinitely.** Neither table gains a delete
path: `audit_events` has no `UPDATE` or `DELETE` statement by construction
(`migrations/0029_operator_support.sql`), and `platform_audit_events` is
written the same way — the operator surface exposes no route that would remove a
row from either ledger. Retention is therefore a property of the schema, not a
job that has to be scheduled and kept working.

Revisit this decision when **row count or query latency becomes a problem** —
whichever is observed first. Because both tables are indexed for the read that
matters, the revisit starts from measured numbers, not from a fixed horizon:
`audit_events` carries `audit_events_workspace ON audit_events (workspace_id,
created_at)` for the per-workspace timeline its readers ask for, and
`platform_audit_events` carries `platform_audit_events_created ON
platform_audit_events (created_at)` for the platform timeline. Any future
pruning or archival must land as an explicit schema and contract change here —
never as an ad-hoc cleanup run against production data.

### 5. Entry point visibility

The dashboard shell renders a "platform operations" link only when the boot
payload says the viewer is an operator **and** the deployment mode is `saas`.
The boot boolean is derived server-side from
`isPlatformOperator(env, login)` combined with
`deploymentModeOf(env.DEPLOYMENT_MODE) === "saas"`, never from a client check.
`isPlatformOperator` takes the `Env` (it parses `PLATFORM_OPERATORS`), not a mode
string — the mode is a separate conjunct.

### 6. Non-goals

- No payment-provider integration, provider credentials or invoicing. A Top-Up
  purchase or refund is never written from these routes: it arrives only as a
  canonical event. Commercial billing is business-owned; these routes configure
  its rate, grace, comp grants and Top-Up packs only, and never a pack price.
- No `plans` catalogue editor.
- No operator impersonation of a workspace member (support grant remains the only
  cross-workspace access path).
- No admin action on review findings, review rows or apps beyond the
  `review_global` flag.

## Invariants

- Every handler checks operator identity; missing sessions and non-operators receive 404.
- No admin route joins tenant `APP_ROUTES`; self-hosted registers none.
- Every admin write has exactly one audit home; list reads are unaudited.
- Both audit ledgers are append-only and retained indefinitely.
- A provider size is never a save precondition: only a stated value is stored and
  shape-checked, and an absent one means the runtime default.
- No add-key status reaches the operator as one undifferentiated sentence, and
  no refusal face echoes the key, the body or the status code.
- A billing grace change never rewrites an already pinned `grace_until`.
- A comp grant creates a `comp` lot and can never create a `top_up` lot.
- Every accepted Top-Up pack write carries exactly one `platform_audit_events`
  row in the same batch as the pack change and any snapshot it appends, and a
  refused one writes neither: an update is a compare-and-set on the previously
  read pack row, and a same-instant, lost or snapshot-colliding update answers
  409 with no pack, snapshot or audit row. A pack price is never accepted by an
  operator route, and no pack change needs a deploy, a Worker env var or a
  secret.
- Every Ops commercial answer is `cache-control: no-store`; its signature is
  verified over the exact raw body bytes before the actor is validated or any
  store work other than the bounded active-key read runs, and a query string
  is refused, never ignored.
- The Ops surface shares the admin quota and Top-Up pack commands: one parser,
  one month-start guard, one publish path and one pack upsert, audited as
  `ops-console:<actor>`.
- An Ops credential exists in plaintext only in the `201` answer that minted
  it: `ops_control_plane_keys` stores a `secretbox` envelope bound to its row id,
  and no list, audit row, log or error answer carries the secret or the
  ciphertext.
- At most five Ops credentials are active at once; a mint past the cap is
  `409 ops_key_limit_reached` and writes nothing, and a revoke is final and
  takes effect on the next Ops request.

## Where it lives

- `src/admin/index.ts`: admin sub-app, local routes, per-handler authorization.
- `src/admin/flags.ts`: `isFlagEnabled` point reads and absent-row defaults.
- `src/worker/index.ts`: sibling sub-app mounts and `review_global` enqueue gate.
- `src/worker/env.ts`: `PLATFORM_OPERATORS` declaration and deployment mode; `parseLoginList` lives in `src/dashboard/users.ts`.
- `src/dashboard/index.ts`: session, signup/workspace gates, boot visibility.
- `migrations/0029_operator_support.sql`: grants and workspace audit.
- `migrations/0033_platform_admin.sql`: flags and platform audit.
- `migrations/0058_review_bot_scope.sql`: `review_bots.scope` / `shared_at`.
- `src/dashboard/runtime-config-store.ts`: the platform parameter store —
  `platform.official_workspace_id`, the scheduling keys
  (`review.concurrency.system`, `review.concurrency.workspace_default`,
  `review.multi_push.strategy`, `review.multi_push.rapid_push_debounce_ms`), the
  lifted `platform.sweep.attempt_log_retention_days` /
  `platform.sweep.gate_secrets_retention_cap` sweep fields, `review.ci_status.timeout_ms`,
  and their parsers/readers/writers.
- `src/dashboard/apps-store.ts`: the bot-scope transition and its audit row.
- `src/admin/quota-versions.ts`: quota version snapshot, impact preview, publication validation and atomic audit write; `createQuotaVersion` with its atomic immediate materialization, and the shared `runQuotaPreview` / `runQuotaPublish` commands both operator surfaces call.
- `src/worker/ops-commercial.ts`: `opsCommercialApp` — the signed state, preview, publish and Top-Up pack upsert routes, their canonical string, bounded-body reader, admission order and verification against every active credential (`signatureMatchesAny`, §3.10).
- `src/admin/topup-packs.ts`: `runTopupPackCreate`, `runTopupPackUpdate` and `runTopupPackUpsert` — the shared Top-Up pack commands, their body validation (a price is refused) and status mapping (§3.12).
- `src/store/billing-topup-packs.ts` and `migrations/0175_billing_topup_packs.sql`: `billing_topup_packs`, the immutable `billing_topup_catalog_versions` and `billing_topup_purchases`; `createTopupPack` and `updateTopupPack` with the same-batch audit insert and snapshot append, `listTopupPacks`, `listTopupCatalogVersions` (§3.12).
- `src/store/ops-control-plane-keys.ts` and `migrations/0173_ops_control_plane_keys.sql`: `ops_control_plane_keys`, its `ops_control_plane_keys_active` index, `MAX_ACTIVE_OPS_KEYS`, `OPS_KEY_LIST_LIMIT`, `OpsControlPlaneKeyMetadata`, `mintOpsControlPlaneKey`, `listOpsControlPlaneKeys`, `revokeOpsControlPlaneKey` and `loadActiveOpsControlPlaneSecrets` (§3.10, §3.11).
- `src/admin/ops-control-plane-keys.ts`: the ops-key route validation and adapters — `parseOpsKeyLabel`, `isOpsKeyId`, `createOpsKey`, `listOpsKeys`, `revokeOpsKey` (§3.11).
- `src/spa/admin/OpsKeysPage.tsx`: the Ops credentials console behind page id `ops-keys` (§3.11).
- `src/dashboard/secretbox.ts`: `createSecretbox` and `SecretboxKeyError`, the at-rest envelope bound to one row id (§3.11).
- `wrangler.jsonc`: `/api/ops/*` in both `assets.run_worker_first` lists and the production route.
- `src/store/billing-catalog.ts`: `planCatalogMaterializationForQuota`, `materializeCatalogForActiveQuota`, `listCoveringCatalogVersions`, `readBillingCatalogSync` and the `quotaTermsForCeiling` calculator behind §3.7 publication.
- `src/spa/admin/QuotaVersionsPage.tsx`: the Credits-first quota version form and details (§3.7).
- `src/admin/index.ts` billing branches: the `billingPastDueGraceHours` and `billingLowBalanceWarnPercent` runtime settings, the `GET /api/workspaces/:id/billing` query parser/handler, and the `POST /api/workspaces/:id/credit-grants` comp-grant writer.
- `src/admin/workspace-billing.ts`: `readWorkspaceBillingTroubleshooting`, `WORKSPACE_BILLING_VIEW_LIMIT` (50), and `WORKSPACE_BILLING_VIEW_LIMIT_MAX` (100) behind the §3.8 bounded troubleshooting read and pinned deferred cap.
- `src/spa/admin/WorkspaceBillingSheet.tsx`: the wide right-side billing Sheet, lots/ledger/inbox tabs, pinned deferred panel, and quick-grant integration (§3.8).
- `src/spa/admin/WorkspaceCreditGrantDialog.tsx`: the standalone `sm:max-w-lg` comp-grant dialog opened from the row or Sheet header without a billing-history fetch (§3.8).
- `src/admin/index.ts` runtime branches: the `workspaceConcurrency` and `multiPush` GET/PATCH groups (§3.9).
- `src/pipeline/concurrency-reader.ts` and `src/pipeline/multi-push-settings-reader.ts`: the admission readers over the platform scheduling keys.
- `src/spa/admin/RuntimePage.tsx`: the Runtime console workspace-default concurrency and multi-push cards (§3.9) and the low-balance warning card (§3.8).
- `src/store/billing-events.ts`: `applyOperatorPlanOverride` and `applyOperatorCreditGrant` (the two operator billing writers, each one audited canonical event).
- `src/dashboard/runtime-config-store.ts`: `billing.past_due_grace_hours`, `parseBillingPastDueGrace`, `setBillingPastDueGrace`; `billing.low_balance_warn_percent`, `BILLING_LOW_BALANCE_WARN_PERCENT_KEY`, `parseBillingLowBalanceWarnPercent`, `getBillingLowBalanceWarnPercent`, `setBillingLowBalanceWarnPercent`.
- `src/store/quota-store.ts`: profile projection/decoding, judging selection and shared quota arithmetic.
- `migrations/0142_billing_catalog_inbox_ledger.sql` and `migrations/0143_quota_byok_rate.sql`: the business billing schema and the versioned `byok_rate_bps` column.
- `migrations/0063_quota_profiles.sql`: append-only profiles, per-plan ceilings and unique version/effective date constraints.
- `src/spa/pages/provider-models-dialog.tsx`: the per-model size fields, the
  catalog pre-fill and the unknown-size sentence (§3.6).
- `src/spa/pages/settings-helpers.ts` (`verifyRefusalMessage`): the add-key
  refusal's status-first resolution, rendered by `BotSettingsPage.tsx`'s verify submit.
- `src/admin/bot-multipliers.ts`: the `GET /api/runtime/bot-multipliers` per-bot multiplier distribution read.
- `src/admin/maintenance-replay.ts`: `requestMaintenanceReplay`, the maintenance-deferred replay outbox and its refusals.
- `src/admin/data-upgrades.ts` and `src/admin/data-upgrades/*.ts`: the operator data-upgrade registry, state machine and items behind the `data-upgrades` routes and page.
- `src/spa/admin/pages.ts` / `src/spa/admin/main.tsx`: `ADMIN_PAGES` and the `SCREENS` map for all ten pages; `src/spa/admin/{FlagsPage,UsagePage,UsersPage,SupportGrantsPage,DataUpgradePage,BotsPage,WorkspacesPage,OpsKeysPage,QuotaVersionsPage,RuntimePage}.tsx`.

- `src/dashboard/runtime-config-store.ts`: `FREE_SHARED_BOT_ALLOWED_KEY`,
  `parseFreeSharedBotAllowed`, `getFreeSharedBotAllowed`,
  `setFreeSharedBotAllowed`, `FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY`,
  `parseFreeSharedBotMinGithubAgeDays`, `getFreeSharedBotMinGithubAgeDays`,
  `setFreeSharedBotMinGithubAgeDays` (§ 3.13).
- `src/admin/index.ts` runtime branches: the `freeSharedBotAllowed` and
  `freeSharedBotMinGithubAgeDays` GET/PATCH groups (§ 3.13).
- `src/spa/admin/RuntimePage.tsx`: the Free shared-bot switch and minimum
  GitHub account-age cards (§ 3.13).

## Change obligations

The Free shared-bot runtime settings (§ 3.13), their bounds, defaults, audit
actions and Runtime cards update this page together with
`docs/specs/feature/bot-onboarding-backend.md` and
`.agents/adr/implemented/feature/2026-12-24-free-shared-bot-eligibility-and-setup-admit.md`.

Update this page when routes, flags/defaults, authorization, payloads or audit ownership change. Retention/pruning is an explicit schema-and-contract change, prompted by measured row count or query latency, never ad-hoc cleanup. A billing control change — the grace key or bounds, the low-balance threshold key or bounds, the BYOK rate field, a comp-grant writer, the plan-override path, or a Top-Up pack field, validation rule, snapshot-append rule or audit action — updates this page and [billing and Credits](billing-and-credits.md) together. A change to the Ops canonical string, its headers, skew window, body cap, admission order or error codes updates § 3.10, the signed Ops control plane decision record and `tests/worker/ops-commercial.test.ts` together. A change to the Ops credential pool — its table, active cap, AAD prefix, list limit, audit actions or failure mapping — updates § 3.11, the same decision record and `tests/store/ops-control-plane-keys.test.ts` together.
