# Feature: bot scope and installation binding

## Scope

A review bot's visibility (`owned` / `shared`), the platform's official workspace, the App credentials that authorize an App user token, the workspace installation fact, the live target and the legacy installation-wide bind that decide repository ownership and delivery admission, and the guards that decide whether a target may be created and whether a delivery reviews at all.

## Current state

### Bot scope

Two independent switches — an App and a bot are different entities, and sharing
one grants nothing about the other. Each has its own column, guard, route and
audit action:

| Switch | Column | What sharing it grants |
|---|---|---|
| Share this App | `github_apps.scope` (`owned` default, `shared`), `github_apps.shared_at` | other workspaces may attach this App's installations and mount its bots: the setup URL, the legacy bind route, App visibility and the marketplace list (`SHARED_APP_LIST_SQL`) |
| Share this Bot | `review_bots.scope`, `review_bots.shared_at` | another workspace may mount the bot in its chain and spend against its capability and ceiling: the mountability check, the relay's capability gate and the bot list |

- A `shared` bot has no GitHub identity of its own: it publishes as the App of
  the installation it is mounted on. Sharing a bot changes no App's scope;
  sharing an App changes no bot's scope and no review's price.
- `shared_at` is set when the entity is shared and cleared when it is unshared.
  A same-value write is a no-op: no row change, no audit row.
- **Authority.** The platform operator, through the console (`PATCH
  /api/bots/:botId/scope` for an App — the pre-split path is kept — and `PATCH
  /api/review-bots/:botId/scope` for a bot, `src/admin/index.ts`); and the
  owning workspace's owner/admin, through `PATCH
  /dashboard/:workspaceRef/api/apps/:appId/scope` and `PATCH
  /dashboard/:workspaceRef/api/review-bots/:botId/scope`
  (`src/dashboard/index.ts`). Both land on `setAppScope` / `setReviewBotScope`
  (`src/dashboard/apps-store.ts`); the bot writer re-checks ownership and the
  owner/admin role inside the store, so a caller that bypasses the route
  cannot write. The authority names the bot the mutation actually writes, so an
  authority over one of the caller's bots cannot authorize a write to another.
  The operator console is not a tenant caller, so it passes the
  bot's own workspace as the authorizing authority. The App path audits as
  `runtime.app_scope.set` (`target_type` `app`) and the bot path as
  `runtime.bot_scope.set` (`target_type` `bot`).
- **One guard, bound to each entity's owner.** `shared` is accepted only while
  that entity's owning workspace is the **official workspace** at write time:
  the App guard resolves the owner through `app_workspaces`, the bot guard
  binds `review_bots.workspace_id`. The check runs inside the same batch as the
  write, so a designation changed concurrently cannot authorize a stale share.
  Unsharing carries no guard on purpose — an entity shared before a
  designation change stays revocable by its owning workspace, and the UI may
  hide the control while the API path stays open.
- Everyone else has no scope write: `canWriteBotScope` (`src/dashboard/index.ts`)
  admits only the entity's owning workspace, and a member route reaches no
  entity whose workspace they do not own.

A retained target grants its workspace no bot-scope write; the bot's lifecycle,
configuration, keys, metadata, installations and deliveries belong to its owning
workspace, and a Blocked target's payload carries only target-owned
configuration.

### Official workspace

`review_runtime_settings["platform.official_workspace_id"]` — the platform parameter store's second key domain. Absent row means "no official workspace": no new share is possible, existing shares stay and remain revocable.

- Read: one parser (`runtime-config-store.ts`); an unknown, soft-deleted or unparsable value reads as absent.
- Write: trimmed, pattern-checked, and verified against a live workspace inside the batch. The value and its `platform_audit_events` row commit together; a refused write appends nothing.
- Audit action `runtime.official_workspace.set`, target `runtime`, detail `{before, after}`.

**The platform App is the official workspace's stored default.**
`workspaces.default_app_id` (migration `0128_workspace_default_app.sql`) is the
reference. Choosing it on the official workspace requires an App that workspace
owns and shares — `setDefaultApp` refuses the write otherwise — and the
read-time resolution accepts the stored id only while the App is live and
`shared`:

- **One query, shared.** `PLATFORM_APP_SQL` joins the setting, the live official
  workspace and the App, so the answer cannot be half-true; `platformAppRow` is
  its (internal) query and `resolvePlatformApp` is its public face, while
  `resolveDefaultApp` calls the same query and the delete/unshare guards inspect
  the same stored reference (`officialDefaultAppConditionSql`) instead of
  deriving a second answer.
- **Ownership is a write-time requirement, not a read-time check.** The read
  does not join `app_workspaces`: an App stored while owned stays the platform
  App on the strength of being live and `shared`, and the surfaces never
  re-litigate the owner at read time.
- **The oldest-visible fallback never stands in.** An id that has since been
  deleted or unshared resolves to "no platform App" — a state the surfaces
  report (the add-repository blocked copy, the default-App control) rather than
  a value anything re-derives. Every other workspace treats the column as an
  ordinary default-App choice.
- **Sharing an active App on the official workspace seeds an unset or stale default.**
  When `setAppScope` shares an App (`scope = 'shared'`), the same batch conditionally
  sets the official workspace's `workspaces.default_app_id` to that App when the App
  is live, owned by the official workspace, `shared` and `active`, and the official
  workspace does not already hold a live, `shared`, `active` `default_app_id`. An
  existing valid platform App is never overwritten, and stored `workspaces.default_app_id`
  remains the single read-time source (`PLATFORM_APP_SQL`).
- **Deleting it is refused.** `softDeleteApp` answers `official_default_app`,
  mapped to a `409` (`settings.deleteRefusedOfficialDefault`), and the guard
  rides inside the delete's own batch. Deleting a different App clears
  `workspaces.default_app_id` for the workspaces that named it, and the
  last-App veto (`last_app`) still refuses a delete that would leave a live
  workspace with no visible App.
- **Unsharing it is refused.** `setAppScope` answers the same
  `official_default_app` (`409`, "choose another default first"), checked in
  the batch that would write `scope = 'owned'`. The repair in both cases is the
  same: choose another default App on the official workspace first.
- **The column is unindexed, not never-matched.** The read takes it by primary
  key (the official workspace's live row) or beside the workspace's own App set;
  `softDeleteApp`'s cascade also filters on it by value
  (`UPDATE workspaces SET default_app_id = NULL WHERE default_app_id = ?` plus
  the App-deletable condition) to clear the reference in the workspaces that
  named a deleted App. That statement carries no `workspaces.deleted_at`
  predicate, so the scan is bounded by the workspace table's total row count —
  live workspaces and soft-deleted ones alike — not by a live count.
  `0129_app_visibility_indexes.sql` adds the workspace-keyed probes the
  visible-App reads and the last-App veto needed; the default-App reads add
  none.

The store is not renamed: `review_runtime_settings` is the platform parameter store, and keys group by domain prefix (`review.*`, `platform.*`). A future rename is its own mechanical migration.

### Installation binding

Four tables answer four different questions: a physical installation is
GitHub's, a repository belongs to the workspace holding its live target (or to
the workspace holding the installation's legacy bind), an install state is one
workspace's, and the chain is what that state mounts.

| Table | Holds | Written by |
|---|---|---|
| `github_app_installations` (pre-split `bot_installations`, renamed and re-pointed in `0115`) | one row per GitHub installation of one App — `installation_id`, `account_login`, `seen_at`, `removed_at`, and `bound_workspace_id` (migration `0104`) — keyed `(app_id, installation_id)`; the id changes on reinstall | the `installation.created` webhook (`upsertInstallation`), the `installation.deleted` webhook (`markInstallationRemoved`, which inserts a tombstone when the id has no row), the legacy installation-wide bind for `bound_workspace_id` (never written by the repo-claim path), that bind's insert-only record for a row the webhook has not written yet (`recordIfMissing`, compensated when the bind does not land), and reconciliation from a fresh GitHub installation listing (`reconcileInstallations`, which stamps vanished ids and clears the stamp on ids the listing reports) |
| `app_installations (github_app_id, workspace_id)` | one workspace's install of one App — never the physical row; both columns are its key, and `bot_selection_confirmed_at` (migration `0134`, nullable) is the workspace's durable Bot-selection confirmation | `createApp` (the owner's own state, with zero physical installations) and `bindInstallation` (a workspace's first installation of the App), each in the batch that carries its authority; backfilled by `0118`; removed with its chain when a non-owned App loses its last installation. Neither write stamps the confirmation (see § Installation confirmation and continuation); only the chain rewrite's confirmation mode does |
| `app_install_bots (github_app_id, workspace_id, position, bot_id)` | the ordered chain under one install state; key `(github_app_id, workspace_id, position)`, composite foreign key to `app_installations`; a position is a stored order, never a rank to renumber | `createApp`, `bindInstallation` and the chain rewrite `PATCH /api/apps/:appId/chain` (in its ordinary and confirmation modes); nothing else |
| `workspace_installations` (migration `0158`) | one row per installation one workspace attached — `(app_id, installation_id, workspace_id)` keyed, `installed_at` the attaching clock, no foreign key to the physical row and no copied account login; the fact grants no repository | `attachInstallations` (one guarded batch that also writes the install state and copies the owner's chain); backfilled from live legacy bindings and (migration `0168`) from live claim triples, with `ON CONFLICT DO NOTHING` |
| `installation_repo_claims` (migration `0131`) | retained physically for rollback only: no runtime reader or writer, and repository ownership is the live `review_targets` row |

- **A new install state copies the App owner's chain.** The owner's chain is the
  `app_install_bots` rows of `(app.id, app.owner)` — `app_workspaces.workspace_id`
  — and it is what the App brings. A first bind copies those rows in the
  owner's positions, keeping only bots that are `shared` or owned by the binding
  workspace; when none qualifies the chain is empty and the App's Bots tab says
  so. App creation writes the owner's state with one row at position 1 naming
  the bot the App created. A bind by a workspace that already holds the state
  writes no chain row, a target creation never writes one, and a chain rewrite
  keeps the requested order rather than renumbering. A copied or seeded chain
  is what the App brings, never proof that a manager chose it
  (§ Installation confirmation and continuation).
- **The revival path identifies its own rows.** Only `reconcileInstallations`
  revives a swept install state: a delayed `installation.created` webhook never
  clears `removed_at` (GitHub mints a new installation id on reinstall, so such
  an event is out-of-order delivery), while a fresh GitHub installation listing
  is current evidence and restores the id it still reports when the removal
  stamp predates the listing's observation time (`removed_at < observedAt`).
  A restore reads the installation rows inside the batch rather than from an
  earlier read, inserts one state per `(app, workspace)` with `SELECT DISTINCT`
  because several installations of one App may bind to one workspace, and stamps
  the states it created with a single clock reading taken once per call; its
  chain copy matches that stamp, because `changes()` cannot say which rows a
  statement added. The first-bind chain copy is the exception and reads
  `changes()` directly: one workspace per call makes it unambiguous there.
- A chain row is mountable while its bot is `shared` or owned by the chain's
  workspace, checked inside the writing batch. A bot its owner later stops
  sharing stays in the chain as a skipped row, and only a newly added bot must
  be mountable.
- **The installation fact is the attach record.** `workspace_installations` says a workspace attached an installation; a legacy `bound_workspace_id` is the other connection fact (`installationConnectedSql`), read on a non-removed installation. No App payload carries a pending-installation candidate list: an installation's setup URL hands one installation to the attach flow, and an App's physical installations are the owner's roster. The legacy bind still writes `bound_workspace_id` only after the signed-in manager's own GitHub user token shows they administer the installation's account; the webhook never writes it, and neither does any add-repository path. There is no pre-install intent table: the app-creation manifest points GitHub's post-install redirect at `{origin}/setup/{appId}` — one URL per GitHub App, shared by every consumer — and that route resolves the attaching workspace and attaches the installation it is handed (§ Attaching from the setup URL).
- **Membership of `/api/apps` is the install state.** A row appears because the
  workspace owns the App or holds its `app_installations` row; a live target and
  a physical installation decide nothing — they can neither resurrect an App
  with no state nor hide one whose state exists (a bound App its owner stopped
  sharing stays listed). `listInstalledBotIds` reads `app_installations` alone,
  and an installed row's month cell sums the bots its chain mounts, not a bot
  sharing the App's id.

Migration `0081` drops `install_claims`; migration `0067` dropped the
target-keyed variant before it.

Migration `0130` adds the App credentials — `github_apps.client_id` (plaintext: the Client ID is the public identifier every authorize URL carries) and `github_apps.client_secret_enc` (AES-256-GCM through `createSecretbox`, AAD `github_apps.client_secret_enc:<appId>`, the `<table>.<column>:<row id>` shape the private key and webhook secret already use) — and `0131` the repo-claim table. Both are additive with no backfill: NULL credentials mean "not configured yet", and such an App keeps the org-admin bind path.

#### Installation confirmation and continuation

An installation is three facts, and the product states each from its own source: **installed on GitHub** (a live `github_app_installations` row), **attached to this workspace** (`bound_workspace_id` or a live `workspace_installations` row on a non-removed installation — `installationConnectedSql`), and **chosen Bots** (`app_installations.bot_selection_confirmed_at`, migration `0134`). App ownership, an `app_installations` row or a target alone is none of the three.

- **One projection.** `GET /dashboard/:workspaceRef/api/apps` answers `available_apps: AvailableAppCard[]` — the union of the workspace's own App rows, the shared catalog and the resolved platform App, deduplicated by App row id, platform first then display name then id. Each card states `installation: {state: "not_installed" | "pending" | "installed", next_step: "github" | "bots" | null, confirmed, ready_bot_count}`; `is_platform` is the only official marker. `readInstallationSetupFacts` reads connection and mounted ids in one batch, and `installationProjection` derives the state: without a connection it is `not_installed/github`; with one, `installed` only when the confirmation exists **and** the mounted chain is nonempty **and** every mounted Bot is ready, else `pending/bots`. The block is required — a failed or malformed read is a `503` retry face, never an empty catalog.
- **Readiness is derived, never stored.** `readBotSetupReadiness` (`src/dashboard/bot-setup-readiness.ts`) classifies one Bot from nonsecret stored configuration — enabled known sandbox runtime, valid nonempty default chain, resolving seat chains, key-pool/declaration presence for every referenced builtin or custom provider — into `{ready, reason}` with `reason` one of `unavailable`, `archived`, `runtime_unavailable`, `model_chain_missing`, `provider_configuration_missing`, `configuration_invalid` or `null`. It decrypts no secret, reads no quota, calls no provider and promises no successful run: a ready Bot proves saved configuration exists. `listUsableBots` stays access eligibility, a weaker fact.
- **A copied chain is not confirmation.** `createApp`, `bindInstallation`, `attachInstallations` and `installChainCopy` insert chain rows and never stamp `bot_selection_confirmed_at`, so an installation whose chain came from its owner is `pending` until a manager confirms once. Rows written before the column exists read `NULL` and therefore `pending` — an intentional one-time presentation transition, not a stopped review. **There is no backfill:** the repair is the visible continuation below, never a database edit or a GitHub reinstall.
- **The confirmation write.** `PATCH /dashboard/:workspaceRef/api/apps/:appId/chain` keeps `{botIds}` and its ordinary edit semantics, and gains the optional `confirmInstallation: true` (`replaceInstallChain`'s confirmation mode). Confirmation admits only a current manager, an existing install state, a connected installation and a nonempty selection of distinct Bot ids that are **all ready** (`bot_not_ready`) and each live, non-archived, shared-or-owned-here with a live owner — retention of a Bot the owner stopped sharing stays an ordinary-mode rule. Refusals are `403 managerRequired`, `404 appUnavailable`, `409 connectionRequired`, `409 botNotReady`, `400 invalidSelection`, `400 chainTooLarge`; the guards run inside every statement of the one batch that rewrites `app_install_bots` and stamps the column, so a refusal leaves chain and confirmation untouched. An identical confirm is a no-op via `COALESCE(bot_selection_confirmed_at, datetime('now'))`. The reply is `{saved: true, refresh_needed: false, chain, installation}` with the recomputed projection, or `{saved: true, refresh_needed: true, key: "apps.installation.savedRefreshNeeded"}` when the write landed but the re-read failed — a saved-but-stale notice, never a failed write. **An ordinary chain edit clears the stamp only when it changes the chain** (`… SET bot_selection_confirmed_at = NULL … AND NOT (unchanged)`), so an unchanged re-save keeps it; the App detail's Continue installation then offers the way back.
- **The stamp gates nothing else.** No delivery, admission, entitlement, default-App resolution or visibility read consults it: `installed` in `default_app.platform_app` and in `apps[]` keeps its visibility meaning, and an unconfirmed installation reviews exactly as before.
- **The read.** `GET /dashboard/:workspaceRef/api/apps/:appId/installation-setup` (`appInstallationSetupRoute`, `private, no-store`) is member-readable over owned ∪ shared-catalog ∪ platform identity — an App this workspace may attach but has not installed is readable — and answers `{app, can_manage, selected_bot_ids, bots[{id, name, description, owned, can_manage, readiness, multiplier}], installations}`. `selected_bot_ids` is the current mount as a draft, not a submission; `installations` is this workspace's attachment roster. It writes nothing and starts no OAuth; `bot.can_manage` is never true for a member.
- **The continuation.** `/dashboard/:workspaceRef/apps?install=<numeric GitHub App ID>` selects the panel above the Apps page's two sections. The query is navigation only: `parseInstallIntent` accepts a positive safe integer and nothing else, and the panel re-reads the setup route on open, on re-read and after every configuration step. The minted attach state's signed return destination (`mintBindState`) and the fully-claimed notice's own-workspace link (`fullyClaimedNotice`) point here instead of the App detail; the add-repository authorization callback renders its own result page, whose primary action links back to the repository list. A foreign notice still names no workspace. Closing or succeeding strips exactly `install` and keeps every other parameter and the hash.
- **The three steps.** The panel renders GitHub → attach → Bots with each step's status taken from the served projection (`installationStepFacts`), never inferred locally: a `proven` step is informational and offers no action, the GitHub step links `appInstallHref(slug)` or names the metadata recovery when `slug` is null, and the attach step links `/setup/<App row id>?installation_id=N&workspace=<ref>` — the setup confirmation attaches the installation and the legacy bind route serves a secret-less App only. Confirmation is the panel's only write and only the reader's press: an answer that still reads unfinished keeps the panel open, and only an authoritative `installed` closes it. Cancel writes nothing, reverses no attachment and leaves the card resumable.
- **A name-only Bot cannot be mounted.** When the read reports no ready Bot, the panel creates one in place (`CreateBotDialog`'s validated `201 {id}`), keeps that id, adds it to the draft and renders `BotSettingsView` inline against the panel's captured base — sandbox runtime, providers, then chains — so an embedded read or write cannot address a workspace the reader switched to (`catalogKey(base, version)` keys the shared catalog). Each settled step re-reads the Bot and then the installation, appending newly ready ids without dropping the reader's order; the confirm arms only from that answer. A failed configuration read retries the same Bot instead of creating a second, and no step confirms. An owned unready Bot the read lists gets the same editor from a per-row action.

### Repository admission

The unit is the repository, and the live target is its sole runtime ownership fact: a repository admin can review their repositories without administering the organization, one installation may serve several workspaces with disjoint repository sets, and the legacy `installation_repo_claims` table is retained only as a physical rollback artifact with no runtime reader or writer.

- **App credentials.** Only the App creator (`github_apps.created_by`, a GitHub login compared `COLLATE NOCASE`) who manages the App's **owning** workspace may set the secret: `POST /dashboard/:workspaceRef/api/apps/:appId/client-secret` (`appClientSecretRoute`) checks creator, owning workspace and manager role up front, and `setAppClientCredentials` repeats all three in its `UPDATE … WHERE`, so a consumer workspace's manager — or a role change while the request waits on GitHub — cannot land the write (`403 not_app_creator` / `403 forbidden`). The Client ID is never requested from the user: a manifest-created App carries it from creation (`buildManifest` also sets `callback_urls` to `{origin}/dashboard/oauth/app-callback`, and the manifest commit stores both credentials), and on an existing App the first secret save reads it once from `GET /app` (`fetchAppClientId`) and never overwrites it (`COALESCE`). The plaintext secret is never echoed, logged or carried in an error — the route answers `200 { configured: true }` and nothing else. An App registered before this has neither credential: its creator sets the GitHub App's **User authorization callback URL** to that same path and pastes a freshly generated client secret once (deploy note, § Multi-App go-live 2d).
- **The payload states two flags, never a value.** `client_secret_configured` (`client_secret_enc IS NOT NULL`) and `client_secret_settable` (the creator rule as the page reads it: owning workspace, manager role and creator login) ride every App-detail branch, the member face included, where `settable` is always `false`. The credential block renders only in the GitHub App configuration section of the App's own configuration face (a manager whose payload carries the identity card); an installed App's face — the installed origin, the blocked-manager face and the member identity view — never renders it, whatever the payload states. Within that one section, the input control renders only while `settable` is `true`, and every other viewer of it sees the status line (`client secret configured` / `client secret not configured`) and, when unconfigured, a hint naming the App creator.
- **The add is an App user authorization with a typed intent, not an OAuth scope.** The add-repository route mints the signed cookie `__Host-mstar-app-user-state` (`APP_USER_STATE_COOKIE`, 600 s), writes nothing, and answers `200 { authorization_required: true, authorize_url, repo_ids }`; `mintAppUserState` builds the authorize URL — `client_id`, `redirect_uri` = `{origin}/dashboard/oauth/app-callback`, `state`; no `scope` (the App's permissions govern the token), no `login` hint — and the SPA validates that the URL is a GitHub authorize URL (https, `github.com` host) before navigating the browser to it directly. There is no dashboard start redirect and no free-form return destination. The signed state is a validated union: `attach` names one installation, `connect` attaches every installation GitHub says the caller reaches, and `add-repositories` carries 1–25 unique `[repoId, installationId]` pairs; an unknown intent or a malformed pair is a state mismatch. `GET /dashboard/oauth/app-callback` (`appUserOAuthCallback`) expires that cookie first, then refuses with an error page and zero writes unless every check holds: the state cookie equals the `state` param, verifies and is unexpired (400); the session's login equals the state's login (400); a well-shaped `code` (400); the App is still claimable by the state's workspace (404); **both** credential halves are stored — a secret without a Client ID is an incomplete credential, never a legacy App (409); the secret decrypts under the App's AAD (500, a storage fault); `exchangeCodeForToken` succeeds (502 — the `dashboard_oauth` log's `github_error` names a secret rotated on GitHub but not re-saved); GitHub's own user read answers the same login (502 / 403); the caller still manages the state's workspace (403); the installation is not removed (404) and carries no live legacy binding of another workspace (409). For `attach` and `connect`, the callback proves with the App JWT that the installation is live and with the user's own token that GitHub lists it among the installations the caller reaches (`GET /user/installations`); organization-admin membership is not required. Only the secret-less legacy bind (`completeInstallationBind`, § Installation binding and the legacy bind) keeps the org-admin proof — the user themselves or an `active` organization admin. `add-repositories` instead proves each selected repository's `permissions.admin`. The App user token serves the profile read, the account proof and the repository listing only, and is dropped — never stored, never logged.
- **What is authorized.** `fetchUserInstallationRepositories` lists each selected installation's repositories with the user token, and only rows whose `permissions.admin === true` are eligible — a missing `admin` is `false`, a malformed page fails the whole attempt closed, and a listing that outruns the budget answers 413 (`claimInstallationTooLarge`: the reader is told to have the installation split). A repository GitHub no longer lists for that installation, or one the caller does not administer and no existing admission fact already grants (a live target of this workspace, a legacy binding, or App ownership), is refused by name on the result page. The setup flow performs no repository probe and renders no result: it attaches installations only.
- **The write.** `createAdmittedTarget({ repositoryProven: !admitted })` is one `db.batch`: `createTargetStatements` revives the newest soft-deleted row for `(workspace_id, app_id, repo_id)` or inserts a new one, with the classifier and actor/App probe in the same batch and no claim row written. Its `targetAdmissionGate` has two modes: unproven (`repositoryProven: false`, an existing admission fact) admits App ownership or a live legacy binding; proven (`repositoryProven: true`, GitHub's repository-admin proof) admits App ownership, a live legacy binding or a `workspace_installations` attachment for the installation; both require a live workspace and a non-removed installation. The duplicate rule and the plan/platform gates live inside the write, so a refused add leaves no target behind. The duplicate rule lets one workspace win and refuses the other repository by name. `bound_workspace_id` is never written, and `orphanInstallStateSql` counts a live `workspace_installations` row as a surviving install state, so reconciliation never strips a consumer's install state or chain even after its last repository is removed. The callback's result page names added and refused repositories and links back to the repository list. Detach (`targetRemoveRoute`) soft-deletes the target in one guarded batch, keeping every historical row for the revival.
- **Repository names are member-facing; admission is not.** A workspace member may read the installation's repository names and ids in its listing, because naming the repository is how an add is asked for. Adding still requires the workspace owner/admin role plus GitHub's per-repository admin proof (or an existing live target, legacy binding or App ownership), and reviewing still requires the live target plus the delivery admission; the listing grants no write.
- **Legacy bind precedence.** An installation legacy-bound to another live workspace is filtered out of this workspace's add walk entirely, while this workspace's existing live targets on it keep their delivery admission through its own attachment. `attachInstallations` refuses such an installation (`legacy_bound`). The bind path is first-binder-wins and does not refuse because an attachment or live target already exists on that installation: an attachment is visibility, not ownership, so a secret-less App's legacy bind may land beside it. Delivery admission treats attachment, legacy binding and App ownership as alternative branches.
- **Cutover replay and rollback carrier.** `0168` must be replayed once after the old claim writer stops, or a claim-only installation created in the gap has no attachment fact and no delivery admission. The legacy claim table is a short-lived rollback carrier: repair it from the live targets before restoring old code — a target added after cutover has no claim row (old code refuses its deliveries) and a detached target keeps one (old code treats the repository as occupied).
- **Legacy installation-wide binding.** A live `bound_workspace_id` on the installation is the pre-v1.30 installation-wide binding: it admits every repository in that installation to the bound workspace, unchanged, and it is read-only — no add path writes it. The setup GET and POST for such an installation answer the fully-claimed notice: nothing is offered, nothing is written, and a caller who does not manage the owning workspace is never told by whom it is claimed. A binding whose workspace is retired reads as *unclaimed* (`getInstallationBinding`'s live-workspace `LEFT JOIN`), so a retired workspace's binding neither admits its old targets nor blocks a new add.
- **Enforcement.** `canUseRepo(appId, workspaceId, repoId, installationId)` is the DELIVERY admission predicate for an already-resolved live target: one `SELECT`, three admitting branches — a live `workspace_installations` row for that installation, a live legacy binding **of that installation**, App ownership through `app_workspaces` — each ANDed with a live acting workspace, so a retired workspace's own rows (its installation facts, its binding, its ownership) admit nothing. It does NOT decide the add-repository walk or target creation: an attachment never bypasses GitHub's per-repository admin proof, and the add-repository walk/create route applies its own admission rule (an existing live target of this workspace, App ownership, or a live legacy binding; the insert's `repo_unclaimed` gate is the TOCTOU backstop, repository-target-model page A1–A3). `canUseRepo` runs only on the webhook resolver after target resolution (§ Resolution guards). `repoId === null` (a delivery without a repository id) cannot match the installation-fact branch; only the legacy and owner branches admit it.

**Installation-token residual.** GitHub does not split an installation: the installation access token minted with the App's private key can read and write every repository the installation selects, whatever mstar's target rows say. mstar enforces the boundary only where it acts — target creation, the add-repository listing and webhook delivery — and the App owner (holder of the private key) can mint that token for any installation of its App. Repository admission is therefore an authorization rule inside mstar, not a GitHub-side sandbox; organizations that need a hard boundary between workspaces must install separate GitHub Apps.

### Resolution guards

`targets-store.selectByRepo` + `targets-store.bindRepoIdentity`, keyed by the App's id:

After signature verification and classification, the delivery resolves its target by repository: `(app_id, repo_id)` first; otherwise a live unclaimed owner/name row is claimed in that request; otherwise the App's single live row with no repository columns is claimed. Two unclaimed candidates or no hit resolve to nothing. No hit answers `200` with `no_target_for_repo`, enqueues nothing and writes no ledger row. The read (`selectByRepo`) binds no identity: the guarded write (`bindRepoIdentity`) applies the named binding only after the admission below passed, re-checking the same predicate at the write itself.

A shared bot reviews once the consuming workspace holds a target for that repository **and** a live admission fact for it. A hit is not admission: after `selectByRepo` the resolver callback asks `canUseRepo(row.id, target.workspace_id, repo.id, delivery.installationId)`; a false answer — the target's workspace holds no live `workspace_installations` row for this delivery's installation, no live legacy binding of it, and does not own the App — drops the delivery exactly like a miss: `200` `ignored`, zero enqueue, no ledger row, no model call, logged as `target_repo_unclaimed` instead of `no_target_for_repo`. A stale target row therefore reviews for nothing; it stays readable in its workspace until removed. Replay (`maintenan…

### Shared-Bot eligibility, 1-Paste Quick Setup and live estimates

These contracts are implemented in the SPA onboarding and Bot surfaces
(`src/spa/pages/OnboardingPage.tsx`, `src/spa/pages/AppInstallationFlow.tsx`,
`src/spa/pages/WorkspacePlanUsage.tsx`, `src/spa/pages/BotsPage.tsx`,
`src/spa/pages/BotSettingsPage.tsx`, `src/spa/pages/BotDetailPage.tsx`,
`src/spa/pages/AppDetailPage.tsx` and `src/spa/components/onboarding/`). All wire
shapes are parsed strictly in `src/spa/pages/data.ts` (`ReviewEstimates`,
`SharedBotEligibility`, `SetupAdmitState`, `InstallationBotChoice`,
`parseReviewEstimates`, `parseSharedBotEligibility`, `parseSetupAdmitState`).

| Area | Contract |
|---|---|
| `shared_bot_eligibility` consumption | `SharedBotEligibility` carries `allowed`, `reason` (`eligible`, `account_too_new`, `account_age_unverified`, `disabled_by_platform`, `not_in_plan`), `minGithubAgeDays`, `currentAccountAgeDays` and `remainingDays` — all thresholds and day counts come from the server, never hardcoded in UI code. `defaultBotChoice(eligibility)` in `onboarding-model.ts` selects `"shared"` only when `eligibility?.allowed === true` and otherwise `"byok"`. When BYOK is auto-selected (`account_too_new`, `account_age_unverified`, `disabled_by_platform`, or `self-hosted`) `OnboardingPage` and the streamlined `AppInstallationFlow` select a ready owned Bot by default with `QuickSetupPanel` collapsed behind the create toggle, and expand `QuickSetupPanel` automatically only when no ready owned Bot is served; when eligible, `"shared"` is selected and `QuickSetupPanel` stays collapsed. `BotCompareCards` renders `account_too_new` with `minGithubAgeDays` / `currentAccountAgeDays` / `remainingDays` (`onboarding.accountTooNewReason`) plus an Upgrade Pro link (`onboarding.upgradePro`) to `${base}/settings?tab=plan-usage`; `account_age_unverified` offers Re-verify GitHub sign-in (`onReverify` → `POST ${base}/api/apps/:appId/connect-installations` navigating in the same tab to the returned `authorize_url`); `disabled_by_platform` renders a disabled (`aria-disabled="true"`) shared card with the paused badge and reason. On `BotsPage`, `sharedLockBadge` shows `lockedTooNew` (remaining days), `lockedReverify`, `lockedPaused` or `lockedGeneric` when `shared_bot_eligibility.allowed === false` or row `eligible === false`, while keeping shared rows visible (`shared_bot_allowed` false with `shared_bot_eligibility` present no longer hides the rows). On `WorkspacePlanUsage`, Free plans render `FreeEligibilityPill` (`data-slot="plan-usage-eligibility"`, `StatusBadge` tones `success`/`warn`/`neutral`) inside `plan-usage-hero` only when `planId === "free"` and `usage.shared_bot_eligibility` is served. Existing ready BYOK (`free-existing-byok`) is prioritized on the BYOK card via `existing-byok-row` and one-key Use (`use-existing-byok`, `useExisting` initial true when `existingByokBot` exists), submitting that existing bot's id; the card also renders the shared Bot's stored `multiplier` (`×{effectiveMultiplier}`) when the setup payload serves it. |
| 1-Paste Quick Setup whitelist and recovery | `QuickSetupPanel` renders providers strictly from `QUICK_SETUP_PROVIDERS` in `src/spa/pages/onboarding-model.ts`: `openai` (OpenAI), `anthropic` (Anthropic), `deepseek` (DeepSeek), `opencode` (OpenCode) and `custom` (custom compatible endpoint with `openai-completions` or `anthropic-messages` protocol). `google` / `Gemini` / `openrouter` are never offered. Verify calls `POST ${base}/api/review-bots/quick-setup/verify` with `{ providerId, apiKey, custom?: { api, baseUrl } }` and parses `parseQuickSetupVerify`: `ok: true` populates the live `models` `<select>` and preselects `defaultModel` (`modelsLabel`, never a hardcoded model id); `ok: false` or non-OK status classifies through `quickSetupFailureClass` into `invalid_key`, `quota_exhausted`, `unreachable` or `other`, each rendering its own localized failure title/description in `role="alert"` (`quick-setup-retry-verify` retries in place) with zero loss of API Key, Base URL, provider selection or model input. Create calls `POST ${base}/api/review-bots/quick-setup` and on `QuickSetupCreateResult` (`id`, `name`) calls `onReady` with that Bot `id` for the page's `botIds` and submit. An Advanced setup (`advancedSetup` / `install-advanced-config` / `onAdvanced` into the in-place `BotSettingsView` editor) entry remains available for model-chain and seat configuration. |
| `setup/complete` submission and repository precheck | Repository admission state comes from `GET ${base}/api/setup/admit-state` (`SetupAdmitState`): `initialRepoSelection` pre-checks every repository only when `status === "ready"` and `precheckDefault === true` (`<= 5` admin repositories); for `> 5` (`precheckDefault: false`) zero repositories are pre-checked (`largeReposNotice`), with client search (`filterRepos`), Select filtered (`onboarding-select-filtered`) and Clear (`onboarding-clear-repos`). Exclusion counts (`excludedNonAdminCount`, `excludedOtherWorkspaceCount`) render in `excludedSummary`. `status === "expired"` (or an initial manager `401` on `admit-state`) renders the ticket-expired alert with a manager-only re-verify button that navigates in the same tab (`window.location.assign`, no `target="_blank"`) to `appInstallHref(app.slug)` or, when `slug` is null, `${base}/apps?install=<app>` so the GitHub install flow re-enters the attach OAuth branch and re-mints the admit cookie; `status === "fallback_required"` links to `${base}/apps?install=<app>` (`fallbackAction`). The search / select-filtered UI branches on `admit.precheckDefault === false` and `largeReposNotice` interpolates `{count}`. Submit POSTs `${base}/api/setup/complete` with `{ githubAppId, installationId, botIds, repoIds }` and navigates to `${base}/repos` only when the 200 body parses through `parseSetupComplete`; `400 setup_ticket_expired` or `401 invalid_setup_ticket` switches to the expired face and `409 setup_fallback_required` to the fallback face; `shared_bot_not_in_plan` flips to BYOK with `sharedNotInPlan` copy. `AppInstallationFlow`'s `install-github` link and `TargetsView`'s `repos-onboarding-primary` link navigate in the same tab (no `target="_blank"`). Member read-only (`can_manage: false` / `canManage === false`) disables selection, inputs and submit buttons, renders `readOnlyNotice` (and `role="note"` on the `/repos` card), and issues no write requests. |
| Live `review_estimates` and `standardCostMicros` | `ReviewEstimates` (`byokRateBps` plus `quick`/`standard`/`deep` tiers each carrying `costMicros` and `reviews`) is consumed live by `ReviewEstimateStrip` on `WorkspacePlanUsage` (`plan-usage-estimate`) and by per-card estimate boxes in `BotCompareCards` (`data-slot="review-estimate-strip"` `data-variant="card"`), showing the `standard` review count headline, per-review Credit cost from `creditPerReview(costMicros)` (`costMicros / CREDIT_MICROS_PER_CREDIT`), a Quick/Standard/Deep breakdown (`estimateTierRows`), and a BYOK sub-line rate derived from `estimates.byokRateBps` (`{rate}% rate` / `{rate}% 费率`). The BYOK advantage badge (`byok-advantage-badge`) is computed by `reviewMultiple(estimates)` (`byok.standard.reviews / shared.standard.reviews`), never hardcoded. `BotsPage` adds the `bots.list.costStandardColumn` column only when `payload.review_estimates` is non-null, rendering each row's `standardCostMicros` via `creditPerReview` (or `—` when null). No tenant surface renders `RP` copy or hardcoded review counts, rates or model ids. `unlimited` and `self-hosted` pass `review_estimates: null` (and `WorkspacePlanUsage` also suppresses the strip for non-commercial plans); `OnboardingPage` explicitly nulls `estimates` for `self-hosted` and for memberships with `planId === "unlimited"`. `self-hosted` issues zero `/api/billing*` requests (`WorkspaceBillingProvider` disables billing reads when `boot.deploymentMode === "self-hosted"`, and `WorkspacePlanUsage` `commercial` is false). |
| `HF-MULT` multiplier preservation | `effectiveMultiplier(scope, stored)` in `src/spa/pages/credits.ts` returns `stored` whenever `scope === "shared"` and `1` otherwise. Consequently `BotsPage` (`×{effectiveMultiplier(bot.scope, bot.multiplier)}`), `BotDetailPage`, `BotCompareCards` and `AppDetailPage` (`!row.available ? 1 : effectiveMultiplier(row.scope, row.multiplier)`) display an available published shared Bot's real stored multiplier (such as `×0.6` on an account-age-locked shared row or a platform-discounted Bot) to both the owner and consuming workspaces, while unshared (`owned` scope) or unavailable Bots stay `×1`; it is never rewritten to a consumer-side `×1`. |
| `OD-001` hidden Sandbox Runtime | User-facing Bot UIs never render `"Sandbox Runtime"` or the `settings.runtimeHarness` / `settings.runtimeHarnessValue` / `bots.capabilitySandbox` labels: `BotSettingsView` in `src/spa/pages/BotSettingsPage.tsx` no longer mounts `SandboxSection` (so `BotDetailPage`'s config tab and `AppInstallationFlow`'s inline `BotSettingsView` editor omit it too), `BotDetailPage` omits its `capabilitySandbox` capability row, `InstalledChainSection` in `src/spa/pages/AppDetailPage.tsx` omits the runtime `dt`/`dd` from the collapsed chain row, and `OnboardingPage` renders no runtime block. Backend `sandbox_image_id` parsing in `data.ts` (`parseBotSettings`, `AppChainEntry.runtime`), default `"omp"` behaviour, and the retained `SandboxSection` / `RuntimeHarnessEditor` / `settings.runtimeHarness*` definitions are left intact for restoration. |

`shared` is also a plan capability, not only a bot scope:
`checkEntitlement({kind: "shared-bot", …})`
([entitlement](../architecture/entitlement-and-deployment-modes.md) §5) refuses
a target creation on a shared bot and refuses the enqueue for a target whose
workspace plan no longer includes it. It is the one entry every plan verdict
comes from, and `assertSharedBotAllowed` survives only as that branch's internal
body. A creation refusal writes nothing and the enqueue refusal sends nothing —
its Check settles `neutral` on the skip success path (§ Invariants) and the
delivery records one terminal `entitlement` failure. `self-hosted` always has
the capability and never reads the column.

A second enqueue refusal sits beside it, produced by the relay
([entitlement](../architecture/entitlement-and-deployment-modes.md) § RP metering
and the monthly ceiling): a shared bot that is neither admitted by the
workspace's spendable Credits nor inside the bot's own month ceiling. It has the
SAME shape and sends nothing — the attached Check settles `neutral` on the same
skip success path and one terminal failure is recorded — under the `quota`
stage, because the cause is consumption rather than capability. A delivery
records at most one refusal, and the relay's precedence is the workspace's
Credits (`quota-plan`, refused when `balanceMicros - reservedMicros` fall below
the candidate's price at the plan's covering catalog rate), then the bot's
month (`quota-bot`), then the capability; an empty chain, or a chain of bots
whose owners stopped sharing, refuses `no-review-bot`. An own bot is selected
without any of these reads once the walk reaches it: a capability, Credit or
bot-ceiling skip moves on to it, but an unreadable workspace — no covering
catalog snapshot, an out-of-domain stored `rp_per_credit`, an unrepresentable
price — ends the delivery as `entitlement-unreadable` at the shared bot that
found it, and the own bot behind it is not reached. `self-hosted` selects
before any plan read; the operator `unlimited` tier skips the Credit
comparison. The `quota-plan` sentence is the neutral `QUOTA_PLAN_SKIP_REASON`
— Credits, top-up and billing recovery, and no workspace, plan or balance
figure.

## Invariants

- Onboarding eligibility thresholds, review estimates and per-review Credit costs come from `shared_bot_eligibility`, `review_estimates` and `standardCostMicros` — never hardcoded numbers or `RP` strings. `unlimited` and `self-hosted` render no Credit estimate UI and `self-hosted` issues zero `/api/billing*` requests. `HF-MULT` holds: `effectiveMultiplier` uses the stored multiplier for `scope === "shared"` (`×0.6` when served) and `1` only for `owned`. Member read-only (`can_manage === false`) never issues onboarding write requests.
- OD-001: no user-facing Bot UI (`BotSettingsView`, `BotDetailPage`, `AppInstallationFlow`, `OnboardingPage`, `InstalledChainSection`) displays the Sandbox Runtime block, row or label; `sandbox_image_id` payload parsing and `"omp"` defaults remain unchanged.
- `shared` is platform-authorized and batch-verified against the current designation.
- An attachment writes a `workspace_installations` row (and the install state with the owner's chain copy) only for a live installation of this App; for a credentialed App the setup URL first proves with the App JWT and the caller's own token that the installation is live and visible to the caller's GitHub user installations (no organization-admin membership), and an attachment never creates a target; only the secret-less legacy bind keeps the org-admin proof.
- The installation fact survives removing the workspace's last repository, and a re-add revives the same target: detach soft-deletes the target in one guarded batch.
- A legacy-bound installation grants its repositories to the one workspace it is bound to; an unbound row grants none, and a row bound to another live workspace is never rebound (first binder wins). A deleted workspace's binding counts as unbound. A live target is the sole runtime repository ownership fact, and the delivery admission predicate admits a target's workspace only with a live `workspace_installations` row for the delivery installation, a live legacy binding of it, or App ownership; another workspace's live target never admits it, and the App owner is admitted on every repository of its own App.
- A wrong installation is repaired at the installation level; no per-target binding column exists to clear. No route unbinds an installation bound to a live workspace. Deleting the wrongly bound workspace is the full repair: its binding then counts as unbound and the same batch retires its targets. Uninstalling and reinstalling the App gives a new installation id that arrives unbound; the wrongly bound workspace's live target rows remain and still hold their repository against any other workspace's create (the uniqueness rule), and the legacy branch no longer admits them — it is bound to the repository's own installation id, and the new one is not bound to that workspace — so their deliveries drop as `target_repo_unclaimed` **unless another branch admits the workspace: a live `workspace_installations` row for the delivery installation, or App ownership (the owner is admitted on every repository of its own App, binding or no binding)**; otherwise they stay dropped until the installation is attached again or the targets are removed in that workspace.
- The webhook writes installations and deliveries; it binds a null repository identity on its target and writes no installation binding.
- A delivery whose repository matches no live target, and one matching two unclaimed rows, resolves to nothing; silently falling back would re-attribute a review.
- The platform App is one stored reference — the official workspace's `default_app_id`, accepted while that App is live, `shared` and `active` — and every reader of the accepted value goes through the same query (`PLATFORM_APP_SQL`, behind `platformAppRow`/`resolvePlatformApp` and called by `resolveDefaultApp`). The delete/unshare/disable guards ask a narrower question about the same reference: `officialDefaultAppConditionSql` is an EXISTS naming the stored id that does not re-check the App's live/shared/active state. No fallback App ever stands in for it.
- Installation readiness is **derived, never stored**: a card is `installed` only when `bot_selection_confirmed_at` exists, the mounted chain is nonempty and every mounted Bot is ready in the same read. The confirmation is a manager's selection, not a permission: it gates no delivery, admission, entitlement, default-App resolution or visibility fact, and removing a Bot's configuration returns its installation to `pending` without any write to the stamp. Copying a chain, attaching an installation, claiming a repository and creating an App never stamp it.
- The target-creation capability check is an **early answer**, not an authority; the enqueue gate is the **durable verdict**. `targetCreateRoute` asks `checkEntitlement({kind: "shared-bot", …})` once per request before its create loop, and that verdict is true at the instant it was read. Nothing spans the check and the writes: `targets-store.create`'s `db.batch` re-reads only the plan-open/platform-App gate (`TARGET_PLAN_OR_PLATFORM_GATE`) — never the shared-bot capability — so losing the capability between the check and the insert does not refuse the insert. The row may commit when that same batch's plan-open/platform-App predicate still admits it, and the route then reports that repository created; nothing rolls it back and nothing compensates, because there is no request-scoped transaction over the check plus the loop and the loop's later iterations would not know what to undo. The workspace keeps one inert target — visible in its target list, removable by its own manager or made deliverable again by a plan change — and never a review that runs out of entitlement, because the next delivery re-decides. The window is per repository inside the loop, not only before it, and the same three inputs can move inside it: `plans.shared_bot_allowed`, `review_bots.scope`, and the workspace's resolved plan; a target's persisted App link (`review_targets.app_id`, the request's `bot_id`) cannot, because it is written once. Folding the capability verdict into `create`'s batch would not close the window — the capability can change one second after any INSERT — and it would put a second reader of the rule inside the store, so the durable guard stays the per-attempt enqueue gate of [entitlement](../architecture/entitlement-and-deployment-modes.md) §5: no job enqueued, exactly one terminal `entitlement` failure, and no comment claim. The Check is a best-effort side effect of the same delivery: the attach and its settlement are both caught and can never change the 2xx GitHub is owed. On a fresh head with no prior evidence the settlement freezes the `neutral` skip intent and releases the claim — the refusal lane owns no adapter, so that freeze is all it can do — and the minute reconciler performs the single remote update when the Check is attached, a usable credential is available and the request succeeds, because a queued run is never read as concluded on the strength of the persisted intent. Unreadable evidence that has no fallback path is left to the recovery lane (the delivery does not assert its completion), and evidence that already exists — a publication or an inherited review — decides the conclusion; a parse failure of the persisted evidence is caught and may still settle the `neutral` skip intent, so the persisted intent is never read as a remote conclusion.

## Known limitations

`PATCH /api/apps/:appId/scope` — the App detail's share switch — answers its
refusals as `{ error: <English prose> }` with no dictionary `key`: `404` for an
App the caller cannot see (`SCOPE_SWITCH_COPY.app.notFound`), `409` outside the
official workspace, and `409` for the official workspace's own default App
(`src/dashboard/index.ts`). The SPA resolves copy only from a `key`, so
`AppShareSection` renders the generic write fallback (`common.saveFailed`): the
reader learns the write failed but not which of the three refusals caused it.
Keyed bodies for this route are deferred, not cancelled; wiring them leaves
`settingsErrorMessage` with its current three-argument shape — the call site
keeps passing the write fallback — and the section keeps its call.

## Where it lives

- `migrations/0058_review_bot_scope.sql`, `migrations/0067_repo_target_identity.sql`, `migrations/0081_drop_install_claims.sql`, `migrations/0104_bot_installation_binding.sql`
- `migrations/0115_app_bot_split.sql` (the two entities, `github_app_installations`, `app_installations`, `app_install_bots`), `migrations/0116_github_apps_sandbox_image_drop.sql`, `migrations/0118_app_install_state_backfill.sql` (the install-state backfill), `migrations/0124_app_install_chain_guard.sql` (the chain rewrite's all-or-nothing guard)
- `migrations/0128_workspace_default_app.sql` (`workspaces.default_app_id` — the platform App's source), `migrations/0129_app_visibility_indexes.sql` (workspace-keyed visible-App and last-App probes)
- `migrations/0130_app_client_credentials.sql` (`github_apps.client_id`, `github_apps.client_secret_enc`), `migrations/0131_installation_repo_claims.sql` (the repo-scoped claim table, primary key `(app_id, repo_id)`), `migrations/0134_app_installation_confirmation.sql` (`app_installations.bot_selection_confirmed_at`), `migrations/0158_workspace_installations.sql` (the workspace-to-installation fact and its backfill)
- `migrations/0062_review_usage_indexes.sql` (the usage read's composite indexes)
- `src/dashboard/runtime-config-store.ts` (key + domain registry), `src/dashboard/apps-store.ts` (`setAppScope`, `setReviewBotScope`, `resolveDefaultApp`, `resolvePlatformApp`, `readStoredDefaultApp`, `setDefaultApp`, `softDeleteApp`, `getInstallation`, `bindInstallation`, `attachInstallations`, `listWorkspaceInstallations`, `listWorkspaceInstallationIds`, `getClaimableAppById`, `listClaimableWorkspacesForUser`, `getBoundInstallationForWorkspace`, `listInstalledBotIds`, `listInstallChainBots`, `replaceInstallChain`, `readInstallationSetupFacts`, `installationConnectedSql`, `confirmationScopeSql`)
- `src/dashboard/bot-setup-readiness.ts` (`readBotSetupReadiness`, `classifyBotSetupReadiness`), `src/dashboard/index.ts` (`appInstallationSetupRoute`, `availableAppsRead`, `availableAppProjection`, `installationProjection`, `appChainRoute`)
- `src/spa/pages/AppInstallationFlow.tsx` (`AppInstallationFlow`, `InstallationFlowView`, `parseInstallIntent`, `withoutInstallIntent`, `installationContinueHref`, `ContinueInstallationCta`), `src/spa/pages/AppsPage.tsx` (`AvailableAppCardView`, `AppsView`), `src/spa/pages/data.ts` (`parseAppInstallationSetup`, `parseAppChainSave`, `installationStepFacts`)
- `src/dashboard/apps-store.ts` (`canUseRepo` — the admission predicate; `createAdmittedTarget`; `setAppClientCredentials`), `src/dashboard/index.ts` (`appClientSecretRoute`, `appClientSecretFacts`, `appUserOAuthCallback`, `mintAppUserState`, `readAppUserState`, `addRepositories`, `repositoryAuthorizationResultPage`), `src/dashboard/oauth.ts` (`buildAppAuthorizeUrl`), `src/dashboard/github-app-metadata.ts` (`fetchUserInstallationRepositories`, `fetchUserInstallations`, `fetchAppClientId`)
- `src/dashboard/manifest.ts` (`buildManifest` — `setup_url`, `callback_urls`), `src/dashboard/session.ts` (`safeReturnPath`), `src/dashboard/index.ts` (`installationSetupRoute`, `installationSetupConfirmRoute`, `setupConfirmPage`, `mintSetupIntent`, `readSetupIntent`, `mintBindState`, `completeInstallationBind`), `src/worker/index.ts` (the `/setup/:appId` GET and POST mounts)
- `src/dashboard/targets-store.ts` (`selectByRepo`, `bindRepoIdentity`, `createTargetStatements`), `src/admin/index.ts` (`GET /api/usage`)
- `src/dashboard/review-usage-store.ts` (`readReviewUsage`, `readReviewUsageBreakdown`, `reviewUsageMonth`), `src/dashboard/index.ts` (`GET /dashboard/<ref>/api/settings/review-usage`)
- `src/spa/pages/WorkspacePlanUsage.tsx` (`WorkspacePlanUsage`, `FreeEligibilityPill`), `src/spa/pages/workspace-plan-usage-model.ts`, `src/spa/admin/UsagePage.tsx`
- `src/spa/pages/OnboardingPage.tsx`, `src/spa/pages/onboarding-model.ts`, `src/spa/components/onboarding/` (`BotCompareCards`, `QuickSetupPanel`, `ReviewEstimateStrip`), `src/spa/pages/BotsPage.tsx` (`BotsPage`, `BotsView`, `sharedLockBadge`), `src/spa/pages/data.ts` (`ReviewEstimates`, `SharedBotEligibility`, `SetupAdmitState`, `parseReviewEstimates`, `parseSharedBotEligibility`, `parseSetupAdmitState`), `src/spa/pages/credits.ts` (`effectiveMultiplier`), `tests/spa/onboarding-visual.html`, `tests/spa/onboarding-visual.tsx`
- `src/spa/pages/SettingsPage.tsx`, `src/spa/pages/data.ts`, `src/i18n/*`

## Change obligations

Any change to scope authority, the bind write, the App credentials, the target write, the resolution guards, the relay's admission order (plan capability, Credit admission, bot month) or the admission predicate updates this page. A chooser for non-operator workspaces, a Blocked state after a designation change, and quota live in later phases and must record their own contract here.

### Resolving a target for a workspace

A workspace may read a target when it holds that live target: the live target makes a repository reachable inside its own workspace only. A foreign `owned` bot with no target here is a 404. The app list's membership is the install state (§ Installation binding), so a revoked-share target stays reachable by URL without adding its App to the list.

### Installation binding and the legacy bind

An installation reaches a workspace only through `attachInstallations` (the setup URL and the `connect` intent) or the legacy installation-wide bind. No App payload lists pending installations: the App detail shows the owner's physical roster and each consumer's own attachment row, and repository admission is a separate add-repository action.

One predicate decides bindability for a secret-less App — live, and either `shared` with at least one live associated workspace or owned by the caller's workspace — and the POST bind route reuses it, so a row never offers an action the route refuses — except that an App storing a client secret answers the bind action with the setup handoff instead (below). The setup route instead resolves the signed-in user's claimable workspaces — live workspaces where they hold owner/admin and the App is either shared with a live association or mapped to that workspace — and the OAuth callback re-checks the chosen workspace against the same wider claim predicate: that shared shape, or an App this workspace owns (`app_workspaces` maps it), with the addressed workspace itself live.

`POST /api/apps/:appId/bind-installation` (manager, `access: write`) keeps the secret-less instalability bar — the caller's workspace owns the App, or the App is `shared` with a live association — and writes nothing itself. Guard order: malformed id → 400; non-manager → 403; unknown or unbindable App → 404 `unknown app` (one opaque answer for a private App the caller's workspace neither owns nor shares; the owner's own secret-less App keeps the bind); **an App that stores a client secret → 409 before any installation state is read** — `409 credentials_incomplete` when the Client ID is missing, otherwise `409 setup_attaches_only` with the `setup_path` that attaches the installation (repository authorization happens on the repository surface, so a credentialed App answers 409 even for an installation the caller already holds); an installation that is unknown or removed, or bound to another live workspace → 404 `unknown app`; already bound here → `200 { bound: true, botId, installationId }` at once, with no second OAuth round — a shape only a secret-less App reaches. Otherwise it sets a signed, short-lived bind-state cookie and answers `200 { bound: false, authorize_url }`, a GitHub OAuth step-up with `read:user read:org`. The state carries the numeric GitHub App id it was minted for, and the callback compares it against the row it resolves, so a state minted for one App cannot bind an installation of another. Both halves resolve the App through the relation-free instalability reader: a first bind is what creates the caller's relation, so a scoped lookup would answer `unknown app` for exactly the case the start route admitted. An owning workspace binds its own secret-less App here as well as through the setup route; the org-admin bind is thus the path of Apps without a stored secret only.

The OAuth callback recognises that state and binds only when every check holds, else it renders an error page and binds nothing: the state matches this browser's cookie and is unexpired; the GitHub user is the signed-in user and still manages the workspace (re-checked immediately before the write); no maintenance window is closed (503); the installation is live and not bound elsewhere (409); and the installation's account (`GET /app/installations/{id}`, App JWT) is either that same user or an organization where `GET /user/memberships/orgs/{org}` with the user's token is `active` + `admin` (else 403). The write is `UPDATE … SET bound_workspace_id` guarded by `bound_workspace_id IS NULL OR = caller OR` the bound workspace is deleted; a credentialed App never reaches this callback — its setup confirmation attaches through `attachInstallations`. The start route and the callback answer one shared admission (`bindAdmission`): the installation must still be live, and unbound or bound to this workspace — so every fact the start route proved is re-proved after the round trip. The callback resolves the App through the admission predicate (owner or shared), which is what lets a setup-URL attachment land. The user token is used for these reads only and is never stored.

### Attaching from the setup URL

`GET /setup/:appId?installation_id=N[&workspace=<id>]` is the manifest's post-install redirect. The path names the App only, because one GitHub App has one setup URL and every consumer installing a shared App is redirected to it; the `{appId}` segment is the App row id minted before GitHub created the App, never GitHub's numeric id. The route is mounted outside `/dashboard/*`, so it reads its own session; the maintenance window still answers 503. Neither the GET nor its confirmation POST writes anything: the OAuth callback is the only writer — `completeInstallationBind` for the secret-less org-admin step-up, `appUserOAuthCallback` with the `attach` intent for a credentialed App — and setup never creates a target, so every refusal leaves `github_app_installations` and `workspace_installations` untouched. The `installation_id` is untrusted input.

Admission starts from the claimable workspaces of the signed-in user: live workspaces where they hold the owner/admin role and the App is either `shared` with a live association or mapped to that workspace (`app_workspaces`). GET decision order: malformed id → 400; unknown or retired App → 404; signed out → 302 to `/dashboard/login?return_to=<full setup path and query>`; no claimable workspace, or a `?workspace=` naming a non-candidate → 403; a stored secret with no Client ID → 409 (an incomplete credential, offered nothing); an installation GitHub no longer reports → 404 (a missing local row is probed with the App JWT first, because the browser can beat the `installation` webhook); an installation bound to a live workspace → 200 fully-claimed notice (nothing offered, nothing written: the owning workspace's manager gets a link back to its App detail, anyone else is not told by whom it is claimed); otherwise 200 with the confirmation page and a ten-minute signed intent cookie. The page names the installation's GitHub account and offers one form per candidate workspace — a single candidate included; no GET starts OAuth — and `?workspace=` only pre-selects a candidate. The same URL answers 403, not 409, to a user with no candidate. Repository selection is not part of this page.

`POST /setup/:appId` is the explicit confirmation and the only half that can start the attachment. It requires the intent cookie to equal the form's hidden token, a valid unexpired signature naming the same login and installation, and a chosen workspace that is a CURRENT candidate — the page's list is a suggestion, so a role removed after it rendered authorizes nothing. It then re-checks the same binding states (unknown → 404, removed → 404, legacy-bound → the legacy-bound notice) and, otherwise, drops the single-use intent cookie and starts the OAuth step-up the App's credentials select: a secret-less App mints the signed bind-state cookie the POST bind route mints and 302s to the GitHub authorize URL; an App with a stored secret mints the App-user state cookie with the `attach` intent and 302s to the App's authorize URL (§ Repository admission); a secret with no Client ID answers 409 `credentials_incomplete`. A tampered, missing, expired or mismatched intent answers 403 with no write and no OAuth.

The confirmation page is zero-script HTML and renders through `taskPage` (§ Standalone task pages). It names the installation's GitHub account (organization or user) beside the App, so the manager can verify what is being attached before submitting, and renders one form per candidate workspace — a single candidate still renders one form and needs that explicit submit. Each form carries the installation id and the signed intent as hidden fields and the attach action as its button; the page writes nothing and starts no OAuth. The copy follows the App's credentials and never mixes the two modes: the secret-less legacy face states the installation-wide exclusivity and the first-binder conflict (`claimExclusive`, `claimConflict`) under the shared irreversibility line (`claimIrreversible`); the credentialed face states that the installation is attached to the chosen workspace and that repositories are added afterwards from the repository surface, and lists no repository. Only a submitted form starts the step-up: the GET never does, even with a single candidate.

On the secret-less App the attachment is the legacy installation-wide binding and is first-binder-wins: the OAuth callback still proves, with the signed-in manager's own GitHub user token, that they administer the installation's account — the user themselves, or an organization where they are an `active` admin — before the guarded `UPDATE … SET bound_workspace_id` runs. The completed bind also records the installation when GitHub's `installation` webhook has not landed yet: one insert-only row (`recordIfMissing`) rides the bind's batch and is deleted again when the bind does not land, so a refusal leaves no row and a webhook-written or elsewhere-bound row is never touched. A legacy bind landing between the POST and the callback answers 409 at the callback (`bindAdmission` re-proves the installation live and unbound). A credentialed App never reaches this path: its `attach` callback writes `workspace_installations`, the install state and the chain copy through `attachInstallations`. No route unbinds or transfers a live legacy binding.

The login leg accepts exactly one return path — same origin, under `/setup/`, at most 512 characters, no `//`, backslash or dot segment — and otherwise lands on the default signed-in page. A successful attachment lands on the claiming workspace's installation continuation `/dashboard/<ref>/apps?install=<githubAppId>` (`mintBindState`'s signed return destination), not the App detail and not the raw setup URL. The detail's `?from=installed` reading remains a parseable old link, not a newly generated landing.

`setup_url` is manifest-only. GitHub REST exposes `GET /app` and no `PATCH /app`, so the Worker cannot backfill it; an existing App attaches automatically only after the operator sets its GitHub App settings **Setup URL** to `{origin}/setup/{appId}` (deploy note), and only a fresh install redirects — `setup_on_update` stays off. Without that setting an existing App without a stored client secret keeps the manual path — `POST /api/apps/:appId/bind-installation`, available to the App's owning workspace and to shared consumers. With a stored secret the bind route refuses (`409 credentials_incomplete` / `409 setup_attaches_only`), so the setup URL is the only attach path — set it before the creator sets the secret. An existing **owned** App needs no attachment to review: creation already writes its install state and the owner is admitted on every repository of its own App, so its installations review even while no attachment row exists.

The App detail payload states the attachment: `installation` is the legacy installation-wide binding of this workspace (id, account login, removed flag) or null, and `installations[]` is the workspace's attachment roster with each row's account login and removed flag. No App payload carries `pending_installations` or `claim_setup_url`; repository admission belongs to the repository surface, not the App face. It states the App's OAuth client secret only as `client_secret_configured` / `client_secret_settable` (§ Repository admission; the App detail page's matrix).

#### Standalone task pages

Every standalone SSR task face — the setup confirmation, the installation
notices and the SSR refusal faces (`errorPage`, `forbiddenPage`,
`notFoundPage`, `noticePage`, `removedPage`, `maintenancePage`) — renders
through one shell, `taskPage`
(`src/dashboard/views.ts`): no console chrome, one centered column, one card.
Its slots are a heading and lede, optional facts, pre-rendered content, one
notice, one action row carrying at most one primary action, and an optional
footer note; `refusal` drops the masthead and the identity line and places the
brand inside the card. The shell escapes `heading`, `lede` and each fact's
label and value; `notice.text`, `content`, `actions` and `meta` arrive
pre-rendered because callers compose links, lists and forms, and every current
caller escapes its interpolations. The visual contract is the static prototype
`src/design-system/prototypes/claim-flow.html`; product copy stays in
`src/i18n/*`.

The shell is zero-build template HTML. It reads the generated SSR token table
(`ssr-tokens.generated.ts`) and never imports the SPA token bundle, so no
palette is copied into the SSR face. Dark is the deterministic default, and the
pre-paint bootstrap in `page()` honors the stored `mstar.dashboard.theme`
choice before first paint.

### Derived Blocked state

Both detail payload faces carry `blocked` and, when true, `blocked_reason = "bot_not_shared"`. It is derived per request from the bot row and the target's workspace — true exactly when the bot is `owned` and the target's workspace is not the bot's workspace. There is no column and no projection. The page names the reason and hides the install action, pointing it at the application's 已安装 face; the repository detail keeps rendering trigger, depth, gate and pause.

### Shared bots are read-only for their consumers

Every bot-scoped write route — settings operations, key deletion, provider-key verification (`keys/verify`, both the builtin and the custom/declared path), disable/enable and delete — is gated by one predicate, `canWriteBotScope` (`src/dashboard/index.ts`, `app.workspace_id === scope.workspaceId`): the caller's workspace must be the bot's owning workspace, read off the same joined row. Scope is **not** part of the decision, so a `shared` bot's owning workspace keeps every configuration write — including the share switch, `PATCH /dashboard/:workspaceRef/api/review-bots/:botId/scope` — while a consuming workspace is refused: a retained target grants review configuration, never the bot. A refusal makes no outbound call and no storage change, but the check's position differs by family: the settings operations parse the body first to read their `op` (`appSettingsSaveRoute`, `src/dashboard/index.ts`) and then gate on the predicate, while key deletion and provider-key verification refuse before parsing anything, and the custom-provider writes refuse before the declaration read so a caller cannot probe whether a provider exists on a bot it does not own. `refresh-metadata` and `keys/usage` are not configuration writes but must still authorize the bot.

Two surfaces carry the two halves of a bot's configuration, and only one of them is refused here:

- The application detail's 应用设置 tab body (`BotSettingsPage.tsx`) is bot-owned configuration only — credentials health, provider keys, model chains, seats, sandbox image and installations.
- The target's review policy — trigger mode, depth, Check gate and pause — is **target** data, written on the repository detail, `/dashboard/<workspaceRef>/repos/<targetId>` (`TargetDetailPage` in `src/spa/pages/TargetsPage.tsx`, whose 评审配置 tab is `TargetSettingsTab` in `src/spa/pages/TargetSettingsTab.tsx`). `…/apps/:appId/settings` and `…/apps/:appId/bot` both redirect to `…/apps/:appId?tab=settings` (`settingsTabRedirect`, `src/spa/routes.ts`). It is governed by the target's workspace role, not by `canWriteBotScope`.

A consumer workspace may therefore still change its own target policy; only the bot-scoped writes above are refused for a `shared` bot.

### Execution ledgers

`review_findings` and `review_failures` carry `target_id`, backfilled from their pull-request row and guarded three ways: a row with no resolvable target aborts the migration, a row with several candidate targets aborts it, and only an exactly-one candidate is attributed. Tenant reads bind `target_id` directly; the bot-keyed pull-request join is no longer load-bearing. `audit_events.target_id` is nullable so a target-scoped audit row can name its target.

A row's `target_id` is set when it is first recorded and never rewritten; retiring and re-adding a repository moves future publications, not history.

### Review usage

The workspace settings view (`/dashboard/<ref>/settings`, `WorkspacePlanUsage`)
carries the published-review counts for one UTC month and the actual consumed
Credits by source from `GET /api/settings/review-usage`; the operator console
has a face per counter: `/_internal_admin/usage` for the review counts and
`/_internal_admin/quota-versions` for the quota profiles that price the credits.
The published-review counts on both faces read one statement
(`src/dashboard/review-usage-store.ts#readReviewUsage`) parameterized by
workspace.

| Rule | Contract |
|---|---|
| Window | One UTC calendar month of `reviews.reviewed_at` — the instant the review row was recorded, i.e. the month the review finished, never the month it was requested. Half-open: `>=` the first instant of the month, `<` the first instant of the next, compared as plain `YYYY-MM-DD HH:MM:SS` text. No local-time bucketing, no rolling 30-day window, no cache. Only review rows count: a target with no review in the window adds nothing. |
| Attribution | A review belongs to the workspace of its **target**: `reviews.target_id` → `review_targets.workspace_id`. `reviews.installation_id` is not a substitute — it names the credential the run used and says nothing about which workspace consumed the review. |
| Split | `review_bots.scope` decides the column, never which workspace owns the bot: `shared` counts as a shared-bot review **even in the shared bot's own workspace**, every other scope counts as own-bot. The scope is read at query time, so a month's split reflects the bot's scope *now*; it is not a snapshot of the scope at review time. |
| No target | A review with no `target_id` has no bot either (migration `0057_review_targets.sql` attributes history only where `bot_id` is NOT NULL), so it names no workspace and is **excluded from both counts**. This sentence is the rule; the row is not dropped silently. |
| Soft deletion | `workspaces.deleted_at` filters the row (a retired tenant has no face). `review_targets.deleted_at` and `review_bots.deleted_at` do **not**: the count is what happened, and a soft-deleted target keeps its month. |
| Visibility | `?3` is the caller's workspace id on the tenant Plan & Usage view and `NULL` (every live workspace) on the operator face — one shape, two bindings. The workspace face cannot read another tenant's row, and the operator face lists live workspaces with zero reviews as well. |
| Order | Shared-bot reviews descending, then own-bot reviews descending, then the workspace name ascending, then the workspace id ascending — `workspaces.name` is not unique, so the id closes the last key and two same-named workspaces cannot swap places between reloads. |
| Paging | None, by design. The operator face answers **every** live workspace with both counts in one statement — the bound is the deployment's live workspace count (three numbers per row, a few hundred at the scale this platform runs) — and the page filters the loaded rows client-side. If a measured read ever exceeds that bound, server paging is a new stated contract — never a silent cap that hides rows the counter still counts. |

Indexes: `migrations/0062_review_usage_indexes.sql` adds the composite
`reviews(target_id, reviewed_at)` and `review_targets(workspace_id)` indexes, so
the month drives the join instead of a per-target history scan filtered
afterwards. `idx_reviews_reviewed_at` stays: reads that filter the window with
no target still use it.

Heading placement: a page's title names the surface, and the window sits in
the description line under it — the month is only known once the read has
answered, so a title carrying it would render blank and then reflow.

#### Which counter each label reads

Three counters exist and the surfaces never present them as one number:

| Counter | Read by | What it counts |
|---|---|---|
| `usage_events.rp` | the per-bot ceiling at enqueue and the quota preview's impact projection; internal metering | Integer RP charged per **started** review, priced by the profile judging the month. RP stays internal and is never rendered by a tenant surface. |
| `usage_events` rows | no tenant surface; metering history | Started review **attempts**. One review can contribute several rows (a retry after a runner failure mints the next `seq`). |
| `reviews` | the Plan & Usage view's shared/own review counts; `/_internal_admin/usage` | **Published** reviews — a row exists only once a review finished and was stored. |

They differ by construction, and the differences are the rule rather than noise:
an attempt that fails after being charged spends RP and writes no review row; a
retry charges again; a review that never publishes is never counted as one. So
the Credit figures and the review counts are never equal and no copy may imply
they are. The tenant view counts published reviews and sources its Credit
figures from actual consumed ledger debits (`usageBreakdown`), never from
`count × rate`; the labels keep the words apart: the review rows say `reviews`,
the Credits speak credits, and RP, quota-version and started-vs-published terms
never reach a tenant-visible string.

Counters are not unified, and no report may substitute one for another: a
commercial workspace out of spendable Credits is refused by Credit admission,
not by the published-review count.

#### Credits and the RP ceiling

The tenant Plan & Usage view renders Credits only from canonical commercial
data. `GET /api/billing` supplies subscription state, Credits balances and lots;
`GET /api/settings/review-usage` supplies the live `plan: { id, name }` and
`usageBreakdown: { sharedCreditsMicros, ownCreditsMicros }`, summed from actual
`billing_credit_entries.consume` debits in the UTC review window and attributed
by target bot scope (`shared` vs own). The sums are cast to TEXT in SQL and
validated as non-negative safe-integer micro-Credits, never `count × illustrative
rate`; the view formats them with two decimals and renders no RP field. Legacy
`quota`, `sharedReviews`, `ownReviews` and `sharedBot` remain on the payload for
compatibility; the tenant view never renders the RP `quota` block. Self-hosted
returns a zero breakdown without reading billing data and renders only the
own-bot review count.

The profile that judges a month is the one `workspace_quota_binding` pinned for
that workspace and month — `resolveWorkspaceMonthlyQuota`, over
`resolveWorkspaceQuotaProfile`. A workspace already metering keeps the version
its month opened under, even after a newer one is published (that version shows
as current only for workspaces with no binding); a workspace with no binding for
the month reads the version in force now, so a newly created workspace adopts
the latest at its first review.

On the commercial SaaS path the enqueue admits a shared bot by spendable
Credits, not by the plan month: the relay compares `balanceMicros -
reservedMicros` with the candidate's price at the plan's covering catalog
rate, refuses `quota-plan` below it and admits exact equality; a review that
already started still finishes, and a Top-Up or comp lot restores admission as
soon as it lands. The per-bot ceiling keeps the enqueue's RP comparison
`used + cost > monthlyRp` over the bot's own month; because a charged review
costs at least 1 RP it refuses exactly the months at or past that ceiling, plus
the ones one review would tip over. The plan month (`usedRp >= monthlyRp`) is
metering and the quota preview's impact projection, not an admission rule.
`self-hosted` resolves no ceiling and renders no credit/quota surface at all.

`usage_events.source` records which category paid at charge time, written in the
same statement that records the price (migration `0065_usage_events_source.sql`);
the tenant view's count and Credit splits instead attribute each review through
its target's current bot `scope` and its ledger debit, so neither split is a
snapshot of the charge-time source.

The operator's create form must show an impact preview before publishing: the
number of live `saas` workspaces with no binding for the current month whose
month's RP has already reached the candidate ceiling for their plan. It is a
**tightness check, not an eviction forecast** — a bound workspace keeps its
month's version and meets the candidate at its next month's first metering, and
every month the candidate judges starts at 0 RP. The count comes from the
month sum `readMonthlyRpByWorkspace` answers (`readMonthlyRp`, which
`sumMonthlyRp` also builds on) and the `quotaSpent` predicate with no cost, so
it answers "has this workspace's month already reached the candidate
ceiling?". It is an impact projection against the published RP ceilings, not an
admission forecast: the relay admits a commercial shared bot by spendable
Credits against the plan's covering catalog rate and never by the plan month,
so a workspace the preview counts is still reviewed while its Credits last,
and a workspace under every ceiling is still refused once its Credits are
spent. The preview is a tightness check, not a per-review oracle; it also
differs a month later, because usage moves. A publish echoes the preview it was shown and is
refused without one, or when the numbers moved since — a stale count is worse
than none.

Decision history: [shared bot scope and claiming](../../../.agents/adr/implemented/feature/2026-11-15-shared-bot-scope-and-claiming.md), [retire the install claim](../../../.agents/adr/implemented/feature/2026-11-20-retire-install-claim.md), [derived Blocked and park](../../../.agents/adr/implemented/feature/2026-11-15-derived-blocked-and-park.md), [installation fact and repository authorization](../../../.agents/adr/implemented/feature/2026-12-10-install-claim-separation.md).
