# ADR: Enforce shared-bot visibility by plan and unify the Bots list Credits format

Status: implemented — `resolveWorkspacePlan(...).sharedBotAllowed` gates shared-bot list, setup, detail and chain routes; the SPA keeps zero non-owned shared-bot rows on Free and explains the Pro boundary in place instead of hiding the shared BotsPage surface (Addendum of 2026-12-22 below); the Bots list renders its Credits column under a `本月已用 (Credits)` / `Used this month (Credits)` header with pure `used / ceiling` or `used / ∞` cells and accessible labels.
Spec: docs/specs/architecture/entitlement-and-deployment-modes.md § 5. Shared-bot capability, docs/specs/feature/app-detail-visibility.md § Units
Superseded-by: 2026-12-24-free-shared-bot-eligibility-and-setup-admit.md — the shared-bot visibility and plan-gating half only; the Bots list Credits format stands

## Problem

`plans.shared_bot_allowed` already gated review execution (target creation and the
webhook enqueue), but the dashboard still showed consumers shared bots their plan
excludes. A Free workspace listing usable bots, opening installation setup, or
fetching a non-owned shared bot's detail saw inventory it could never run; a
chain write could still mount a new shared bot and only fail later at review
time. Downgraded workspaces that already mounted a shared bot must not lose the
ability to keep or remove that mount, and the independent
`github_apps.scope = 'shared'` platform App must stay visible and installable on
Free. Separately, the Bots list 本月已用 cell rendered `used Credits · no ceiling`
strings and duplicated the `Credits` unit in capped form, diverging from the
`used / ceiling` ratio the rest of the Credits faces state.

## Decision

**One capability, read at the dashboard boundary.** Every shared-bot read and
write resolves the plan with `resolveWorkspacePlan(db, workspaceId, mode, { includeAppCaps: false })`
and consults `sharedBotAllowed`; no route checks a plan id directly.

- `usableBotsRead` (`GET /api/review-bots`) drops rows whose `workspace_id` is
  not the caller's when the capability is absent and always returns
  `shared_bot_allowed` (boolean). `parseUsableBots` requires that boolean and
  rejects a payload without it.
- `appInstallationSetupRoute` (`GET /api/apps/:appId/installation-setup`) filters
  its `bots` choices by the same rule, so the App detail add-bot dialog reads the
  filtered list and renders cleanly with no owned bots.
- `appBotRoute` (`GET /api/review-bots/:botId/bot`) answers `404 { error: "unknown app" }`
  for a non-owned `scope = 'shared'` bot when the capability is absent; owned
  bots are never gated.
- `appChainRoute` passes `sharedBotAllowed` into `replaceInstallChain`. A new
  non-owned shared bot mount is refused with `shared_bot_not_in_plan` (400, key
  `apps.installation.sharedBotNotInPlan`). The store checks this before the batch
  and inside the in-batch `unadmitted` predicate so a concurrent write cannot
  bypass the plan; an already-mounted shared bot stays admitted in both, keeping
  downgrade keep/removal and re-save of the retained mount working.
- `BotsPage` hides the shared section and the shared metric when
  `shared_bot_allowed === false`, keeping the owned section and metrics.
  (The hiding is amended below: the section stays, with a notice and zero
  shared rows.)
- `github_apps.scope = 'shared'` platform Apps are not review bots and are never
  filtered or hidden by this gate (`appListResponse` / `listSharedApps` stay
  unchanged).

**Bots list Credits cell.** The column header states `本月已用 (Credits)` /
`Used this month (Credits)` (`credits.usedThisMonthColumn`), so the unit
appears once in the heading. `usageCeilingCell` becomes `usageCeilingDisplay`,
returning `{ kind: "text", text }` or `{ kind: "unlimited", used, label }`, with
the branch order month null → `—`, owned → unlimited-own, quota error → unknown,
ceiling null → shared unlimited, else capped. Capped text is the pure ratio
`{used} / {ceiling}`; unlimited renders `{used} / ∞` with an `aria-hidden`
Infinity icon inside a wrapper whose `title` and `sr-only` label use
`credits.unbounded` (`不限` / `no ceiling`) or `credits.unboundedOwn`
(`不限（自有机器人）` / `unlimited (own bot)`), preserving the full Credits
unit and both unlimited states for assistive technology. The unused
`credits.noCeiling` / `credits.unlimitedOwn` keys are removed. `BotDetailPage`
standalone ceiling fields are untouched.

## Alternatives considered

- **Hide the shared section vs show it disabled on Free.** A disabled section
  still advertises an inventory the workspace cannot mount and needs its own
  per-row copy and error path; hiding the section and metric matches the
  server's filtered list so the SPA never displays a bot the API omitted.
- **404 for a non-owned shared bot detail vs a read-only mounted detail.** A
  non-owned shared bot cannot be mounted on Free, so a read-only detail would
  expose configuration and usage to a workspace that has no relationship to it.
  Answering the same 404 as an absent bot keeps the detail contract uniform;
  downgraded mounts stay reachable through the chain instead, where removal
  lives.
- **Route-only chain check vs store and route guard.** A route-only pre-check
  races with a concurrent rewrite and leaves the store callable without the
  capability. Passing `sharedBotAllowed` into `replaceInstallChain` and gating
  the in-batch `unadmitted` predicate on a new shared bot closes the race while
  admitting retained mounts, so downgrade removal stays safe.
- **Keep text `· no ceiling` strings vs the ratio with an Infinity icon.** The
  text form duplicated the unit when capped and buried the unlimited state in a
  suffix, inconsistent with the unit-headed `used / ceiling` ratio cells. The
  icon with a `title` and `sr-only` label keeps the visual ratio compact while
  exposing both unlimited states (no ceiling and own bot) to screen readers and
  hover.
- **Rewrite the shared SQL (`USABLE_BOT_LIST_SQL` / `VISIBLE_BOT_SQL`) to take
  plan state.** Keeping the SQL plan-agnostic and filtering at the route keeps
  the entitlement decision visible and the SQL reusable; the store guard
  carries only the chain write's plan input.

## Consequences

- Free workspaces receive `shared_bot_allowed: false`, empty shared inventory
  and a 404 for non-owned shared bot detail; Pro, Unlimited and self-hosted keep
  the previous shared-bot visibility.
- `UsableBotsPayload.shared_bot_allowed` is a required wire field; any caller or
  fixture that omits it fails parsing rather than defaulting to visible.
- A workspace downgraded after mounting a shared bot can still read, keep or
  remove that mount, but cannot add another shared bot or re-mount a different
  one until it regains the capability.
- Platform shared GitHub Apps remain visible and installable on Free; the gate
  never reaches the Apps list or installation setup URL path.
- The Bots list Credits column keeps `tabular-nums` alignment under a `(Credits)`
  column header with pure ratio cells, and the two legacy `credits.noCeiling` /
  `credits.unlimitedOwn` dictionary keys are gone, so the i18n key contract
  must reference `credits.unbounded` / `credits.unboundedOwn`.
- The self-hosted mode resolves `sharedBotAllowed: true` before any DB read, so
  its shared-bot surfaces are unchanged.

## Addendum — 2026-12-22: Free discoverability replaces the hidden shared section

The current state lives in `docs/specs/architecture/entitlement-and-deployment-modes.md`
§ 5. Shared-bot capability (the List-and-setup and SPA bullets).

The decision above stands unchanged on the server: one capability read at the
dashboard boundary, the same filtered `bots` choices, the same 404 for a
non-owned shared bot detail, the same store-guarded chain write. What this
amendment replaces is its SPA consequence — "hides the shared section". A
hidden section taught a Free reader nothing: that platform-provided shared bots
exist, that they are a Pro capability, or that own BYOK bots remain fully
usable. The reader met an empty Bots page and an add-bot dialog with nothing
to add, and had to infer the plan boundary.

- **Explained, not hidden — and still zero inventory.** `BotsPage` always
  renders the shared section header (`TableGroupRow`) and, when
  `shared_bot_allowed === false`, renders one full-width notice row
  (`data-slot="shared-free-notice"`) under it with a count of `0`. The server
  list stays filtered, so no non-owned shared bot is listed, named or linked.
- **Three surfaces, one boundary.** The installation flow's Bots step
  (`data-slot="install-free-callout"` in `InstallationFlowView`), the App
  detail add-bot dialog (`data-slot="add-bot-free-note"` in `AddBotDialog`)
  and the Bots page state the same fact through the `bots.sharedFree.*`
  dictionary keys: Free excludes platform-provided shared bots, own key-based
  bots stay usable, and the installation can finish without upgrading. A
  workspace manager gets an in-place `Upgrade to Pro` link to the addressed
  workspace's `settings?tab=plan-usage`; a member gets the hint that an owner
  or admin upgrades the plan. None of the three blocks Bot selection, creation
  or install confirmation.
- **The flag reaches the setup route.** `appInstallationSetupRoute` returns
  `shared_bot_allowed` from the plan it has already resolved
  (`plan.sharedBotAllowed`) — no second plan read — and
  `parseAppInstallationSetup` requires it as a boolean, exactly as
  `parseUsableBots` does for the list.
- **One entitlement authority, unchanged.** Every surface reads the same
  `resolveWorkspacePlan(...).sharedBotAllowed` the routes already gate on. The
  SPA renders copy from that answer and decides nothing from it; a second plan
  check in the SPA would be the defect this record exists to prevent.

Weighed for this amendment: keeping the section hidden (it cost discoverability
and still needed the boundary explained somewhere); listing shared bots in a
disabled state (it advertises inventory the workspace cannot mount and
contradicts the server's filtered list); routing Free readers to a separate
upgrade page (it pulls them out of the installation and Bot creation they were
in the middle of). The explanation is therefore non-blocking copy inside the
surfaces the reader is already on, and the "hide vs show disabled" alternative
above resolves as: neither — explain without listing.
