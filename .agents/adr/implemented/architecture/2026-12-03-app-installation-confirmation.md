# ADR: A durable Bot-selection confirmation, and the installation flow inside Apps

Status: implemented — shipped on `feat/apps-installation-flow`: `app_installations.bot_selection_confirmed_at`, the installation-setup read, the confirmation mode of the chain write, and the `?install=` continuation panel
Spec: docs/specs/feature/bot-scope-and-claiming.md § Installation confirmation and continuation
Superseded-by: ../feature/2026-12-10-install-claim-separation.md — the pending-installation projection only; the confirmation stamp and continuation stand

## Problem

Installing an App is a three-part act — install on GitHub, attach the installation to a workspace, choose the Review Bots that review with it — and the product could state none of the three as a fact.

- **Membership was the only durable record.** `app_installations` said a workspace had an install of an App. The chain in `app_install_bots` was seeded by `createApp` (one row, the Bot the App created) and by the first bind's `installChainCopy` (the owner's chain). Both writes are legitimate and unchanged; neither is a Bot selection, so a copied default chain and a manager's deliberate choice had the same shape, and no read could tell them apart.
- **The App list's `installed` flag is a visibility fact.** `listInstalledBotIds`, `default_app.platform_app.installed` and `apps[].installed` answer "may this workspace use/add this App", which includes an install state with zero physical installations. Read as readiness it reports an App as usable before any Bot was chosen.
- **Access eligibility is not configuration readiness.** `listUsableBots` is the mountable-Bot directory. A Bot created through `POST /api/review-bots` stores name and description only — `createBot` writes no chain, no provider declaration and no key — and the create dialog's callback dropped the returned id, so nothing could continue into configuration.
- **A claim ended on a detail page.** `completeInstallationBind` and `appUserClaimCallback` landed on `/apps/<githubAppId>?from=installed`, which states that an installation is bound. Nothing told a manager the installation was unfinished, and a reload, a back button or a second tab lost the continuity entirely.
- **No read projected ONE App's setup.** `GET /api/apps` was already member-inclusive (`requireMember`), and its cards already carried `pending_installations` with `can_bind: false` for a member, so member visibility of the installation facts was never the gap. What no route answered was a single App's setup as one projection — the mounted ids in position order, the mountable directory with per-Bot readiness, the claim candidates with their `claim_mode`, and the confirmation fact — under one App id, without every App's facts and without a manager-only gate. A read-only face therefore had to be invented per surface, or not exist.

The functions and the flows are unchanged: reviews, delivery admission, the claim security boundary and the default-App resolver keep working exactly as they did. What was missing was one durable selection fact, one honest projection over it, and one place to finish the work.

## Decision

### One projection, one fact per card

The Apps list answers `available_apps: AvailableAppCard[]` instead of the presentation-only `shared_apps` block. Each card's identity (`id`, `github_app_id`, `name`, `slug`, `avatar_url`, `description`, `owner_workspace_name`, `owned`, `is_platform`) comes from the union of the workspace's own App rows, the shared catalog (`SHARED_APP_LIST_SQL`, which now also projects `github_app_id` and `github_avatar_url`) and the resolved platform App, deduplicated by App row id, the platform App first, the rest by display name then id. The card carries exactly one installation fact:

```
installation: { state: "not_installed" | "pending" | "installed",
                next_step: "github" | "claim" | "bots" | null,
                confirmed: boolean, ready_bot_count: number }
```

`installationProjection` derives it, and only it:

1. `connected` is a live `github_app_installations` row bound to this workspace **or** a live `installation_repo_claims` row this workspace holds whose installation is not removed (`installationConnectedSql`). App ownership, an `app_installations` row, a target or a pending candidate alone is not connected.
2. Without `connected`: a claimable live candidate yields `pending`/`claim`, otherwise `not_installed`/`github`.
3. With `connected`: `installed` only when the confirmation fact exists **and** the mounted chain is nonempty **and** every mounted id is ready. Otherwise `pending`/`bots`.

`readInstallationSetupFacts` fetches the three inputs in one `db.batch` — per-App `connected` + `bot_selection_confirmed_at`, the mounted `app_install_bots` ids in position order, and the claimable candidates (`appClaimableSql` ∧ live ∧ unbound-and-unclaimed, `claim_mode` `repo` when the App stores a client secret, else `installation`) — so a card cannot be half-true. `pending_installations` on a card is those candidates; visibility is not permission, so each row's `can_bind` is the same manager fact the bind route checks.

**Readiness is derived, never stored.** `readBotSetupReadiness` (`src/dashboard/bot-setup-readiness.ts`) classifies one Bot from nonsecret stored configuration — sandbox runtime enabled and known for the deployment, a syntactically valid nonempty default chain, seat chains that resolve, and key-pool/declaration presence for every referenced builtin or custom provider — as `{ready, reason}`, where `reason` is one of `unavailable`, `archived`, `runtime_unavailable`, `model_chain_missing`, `provider_configuration_missing`, `configuration_invalid` or `null`. Nothing about it decrypts a secret, reads quota or calls a provider, and nothing stores it: removing a key or a chain makes a Bot unready at the next read, and the installation returns to `pending` on its own.

### One durable confirmation fact

`migrations/0134_app_installation_confirmation.sql` adds `app_installations.bot_selection_confirmed_at TEXT NULL`. Rows written by `createApp`, `bindInstallation`, `claimInstallationRepos` and `installChainCopy` never stamp it, so **a copied or seeded default chain is not confirmation**: an App created before the column existed, or one whose chain came from its owner, stays `pending` until a manager confirms once.

`replaceInstallChain` takes a discriminated input — `{confirmInstallation: true, actorUserId}` or `{confirmInstallation?: false}` — and the confirmation mode is strict where the ordinary one is permissive:

- **Admission before the chain is touched.** Non-manager, non-installer (no `app_installations` row), or not-connected answer `not_manager` / `not_installer` / `not_connected` from `confirmationScopeSql`, evaluated twice: once as a probe, once inside every statement's `WHERE`/`AND` of the same `db.batch`. Empty, duplicate, blank or (in confirmation mode) over-cap selections are refused first.
- **Every chosen Bot must be ready.** `readBotSetupReadiness` is consulted for the exact selection; one unready id is `bot_not_ready`, and nothing is written.
- **Retention exceptions do not apply.** The ordinary mode keeps a Bot the owner stopped sharing in the chain and allows reordering it; confirmation requires each chosen Bot live, non-archived, shared-or-owned-there **and** its owner's workspace live.
- **Chain and stamp commit together.** The batch clears the guard, rewrites `app_install_bots` in the requested order and writes the stamp. A refusal leaves the previous chain and the previous stamp intact, and a repeated identical confirm is a no-op (`COALESCE(bot_selection_confirmed_at, datetime('now'))` when the chain is unchanged).

Ordinary chain editing keeps its own semantics and is not an alias of confirmation: it clears the stamp **only when the chain actually changed** (`UPDATE … SET bot_selection_confirmed_at = NULL … AND NOT (unchanged)`), so an ordinary re-save of an unchanged chain does not silently un-confirm an installation, and the App detail gains one way back into the flow when an edit did.

**The stamp gates nothing else.** No review, delivery, admission, default-App or visibility path reads it. It is presentation state over a selection, so the existing rules — the platform App's `installed` visibility meaning, plan/role gates, the default-App resolver — are untouched.

### A member-readable read, and the existing write in a confirmation mode

`GET /dashboard/:workspaceRef/api/apps/:appId/installation-setup` (`appInstallationSetupRoute`, `Cache-Control: private, no-store`) answers:

```
{ app: AvailableAppCard, can_manage: boolean, selected_bot_ids: string[],
  bots: [{ id, name, description, owned, can_manage, readiness }],
  pending_installations: PendingBindRow[] }
```

It is member-readable: `requireMember`, then the App is resolved through owned ∪ shared-catalog ∪ platform identity, so an App this workspace can claim but has not installed is readable. `GET` writes nothing and starts no OAuth. An unreadable App is one opaque `404`; a failed projection is `503` `apps.installation.readFailed`, never an empty success that would read as "nothing to do".

`PATCH /dashboard/:workspaceRef/api/apps/:appId/chain` keeps its route, its method and its ordinary `{botIds}` body, and gains the optional `confirmInstallation: true`. The reply states the outcome: `{saved: true, refresh_needed: false, chain, installation}` where `installation` is the same projection recomputed after the write, or `{saved: true, refresh_needed: true, key: "apps.installation.savedRefreshNeeded", message}` when the write landed but the authoritative re-read did not — a saved-but-stale notice, not a failed write. Refusals are keyed and mapped by the SPA: `403 apps.installation.managerRequired`, `409 …connectionRequired`, `409 …botNotReady`, `400 …invalidSelection`, `400 …chainTooLarge`, `404 …appUnavailable`.

### The continuation lives inside Apps

Installation continuation is `/dashboard/:workspaceRef/apps?install=<numeric GitHub App ID>`. It is navigation only: `parseInstallIntent` accepts a positive safe integer and nothing else, and every authority — the installation fact, the candidates, the Bot choices, the readiness — is fetched again by the C4 read on open, on re-read and after each step. There is no progress store, no wizard session and no client-side gate.

- `AppsPage` mounts the panel above both sections when the address carries the intent; closing or succeeding strips exactly `install` (`withoutInstallIntent`) and keeps every other parameter and the hash.
- The panel (`InstallationFlowView` / `AppInstallationFlow`) renders the same three steps the projection names: GitHub → claim → Bots, with `proven` / `current` / `upcoming` taken from `installationStepFacts` rather than inferred locally. A `proven` step is informational and offers no action: the GitHub step's credential-derived recovery — the App-user connect start and the legacy org-admin bind — renders only while `steps.github === "current"`, never on a proven one. The GitHub step links `appInstallHref(slug)` — or names the metadata recovery when `slug === null` rather than building a URL GitHub would reject.
- The panel's heading states the server's installation fact — install first, finish the Bots step, or complete — with a summary naming what that state needs next. A return to the page (bfcache restore, tab switch or window focus) re-reads the list and this setup read, so a GitHub install or OAuth hand-off cannot leave a stale actionable panel on screen.
- A candidate's action follows its `claim_mode`, the same fact the server branches on: `repo` links the scoped setup page `/setup/<App row id>?installation_id=N&workspace=<ref>`; otherwise it posts the existing `postInstallationBind`. A manager's `409 repo_claims_available` handoff routes to the same setup page. Neither the address nor a candidate list is a completed bind.
- The minted bind state's signed return destination, the zero-claimed-repo result page's primary action, the fully-claimed notice's own-workspace link and the repo-claim result all point at the continuation instead of the App detail. Foreign notices stay opaque: they name the installation, never the workspace that claimed it.
- Confirm is the panel's only write and only ever the reader's press. A server answer that still reads unfinished keeps the panel open with `apps.installFlow.notConfirmed`; only an authoritative `installation.state === "installed"` closes it, refreshes the list and shows success. Cancel closes without a confirm, a rollback or a claim reversal — the card stays resumable.

### A name-only Bot is not mountable, so creation and configuration happen in place

When the read reports no ready Bot, the panel opens its create step (`data-slot="install-create-bot"`) instead of sending the reader to `/bots`. `CreateBotDialog` hands its validated `201 {id}` to the panel; the panel holds that id in `configBotId`, adds it to the draft (an unready row stays visible with its reason and blocks confirm) and renders `BotSettingsView` inline — the Bot page's own sections, in their order: sandbox runtime, providers, then model chains — against the panel's **captured** base. `base` is threaded through `BotSettingsView`, `ProvidersSection`, `ProviderSyncDialog` and `UsagePanel`, and `catalogKey(base, version)` keys the shared catalog promise, so an embedded write cannot address a workspace the reader switched to.

No step confirms anything. Each completed configuration step re-reads that Bot, then re-reads the installation setup (`refreshReadiness`), which appends newly ready ids to the draft without dropping or reordering the reader's arrangement; the confirm control arms only from that server answer (`installationConfirmable`). A failed configuration read keeps the created id and retries the same Bot — never a second `201`; a save the server accepted but the reload could not confirm reuses the Bot page's own `bots.staleAfterSave` face. An owned, unready Bot the read already lists gets the same editor from a per-row `Configure {bot}` action.

### Two request ownerships, not one

The panel keeps two monotonic tokens: `ownership` for the writes (claim, confirm, create, the config save) and `readOwnership` for the setup reads. They are separate because their needs conflict — a background readiness refresh must not retire an in-flight confirm and strand its busy flag, and a stale refresh must not repaint over a newer read. An address change resets the write state (busy, binding, refusal, the Bot being configured) and retires the token, so a same-workspace re-address (another card's Continue, delivered as `pushState` + `popstate` without a reload) cannot carry one App's answer into another's panel. Unmount retires both.

## Alternatives considered

- **Continuation only, inferring confirmation from a nonempty chain.** Rejected: `createApp` and `installChainCopy` already write chain rows without any Bot-selection submit, so a nonempty chain cannot distinguish seeded defaults from a manager's choice. It would also survive a reload as "installed" while never having been confirmed, and leave no testable fact for AC5.
- **Stop copying the owner's chain and treat a nonempty chain as confirmation.** Rejected: it changes the existing bind/create/runtime contract for every App (a bind would no longer bring the owner's Bots), to avoid one nullable column.
- **A wizard/session table, or `localStorage` progress.** Rejected: progress is derived from authoritative records; a second store would need its own expiry, its own correctness rules and its own way to be wrong. The URL carries the intent and nothing else.
- **A second installed flag or a per-installation state machine column.** Rejected: readiness is derived from the chain and the Bots' configuration, so a stored copy is a cache that a key deletion, an archive or an unshare would silently invalidate.
- **Infer the chosen Bots from the Bot that was created last, or from list order.** Rejected: ordering is not identity, and a shared catalog can change between the create and the confirm. The `201 {id}` is the identity, and it is validated, retained and retried.
- **Send the reader to `/bots` to configure the new Bot.** Rejected: it loses the installation (the reader has no way back but the browser's history) and was the reason the flow needed a destination at all. The panel reuses `BotSettingsView` with an explicit base instead of a second settings implementation.
- **Confirm automatically after configuration.** Rejected: mounting a Bot into a review chain is a manager's decision about who reviews their code; a side effect of a successful key save would make it unreachable and unauditable.
- **Gate delivery on the stamp.** Rejected: an unconfirmed existing installation is a presentation transition, not a stopped review. Stopping reviews to collect a click would trade working delivery for a UI state, and the stamp says nothing about whether a Bot can review.

## Consequences

- **Existing installations read `pending` once.** Every `app_installations` row written before the column exists is `bot_selection_confirmed_at NULL`, so an already-configured installation shows the pending face until a manager confirms. There is no backfill: asserting consent nobody gave is worse than one confirmation, and the repair is the visible Continue installation flow, not a database edit or a GitHub reinstall. Review delivery is unaffected throughout.
- **The stamp is a selection, not a permission.** Losing the physical connection derives `not_installed`/`pending` regardless of the timestamp; adding another installation does not erase an unchanged confirmed selection; an ordinary chain edit that changes the chain clears the stamp and surfaces the continuation. Nothing rolls back a claim.
- **Readiness is point-in-time.** A Bot that loses a key, a provider declaration, an enabled runtime, a share or its owner becomes unready immediately and its installation returns to `pending`. The projection proves saved configuration exists; it does not prove decryption works or that a provider will answer.
- **Members get facts, not controls.** The same card and the same setup read serve a member: `can_manage: false`, no create dialog, no editor, no selection controls, and a manager-required sentence where a manager would see the confirm. Nothing non-GET is offered.
- **Every embedded read and write is base-addressed.** The provider catalog, provider sync, usage probe and settings writes in the inline editor take the captured base, so the panel is workspace-address-stable even though its nested components re-render on a switch.
- **Two writes remain two writes.** An ordinary chain edit and a confirmation are distinct operations on the same route; a future change that merges them would reintroduce the "saved means installed" ambiguity this record rejects.
- **A return re-reads; it never resumes.** `pageshow`, `focus` and `visibilitychange` carry no write: the continuation re-reads the list and the setup, so its heading and remaining step are the server's answer at return time, and a proven step has no recovery action to press. Only a `persisted` bfcache `pageshow` is a return; the document's own initial `pageshow` is its load. While both reads stay on the current Bots step, a return keeps the draft the reader is arranging and its unresolved notice, appending only ids that became ready since the last served read — an open step's unsaved arrangement is not a served fact. A state transition re-arms the draft from the served `selected_bot_ids` and drops the notice.
- **Spec and IA.** `docs/specs/feature/bot-scope-and-claiming.md` § Installation confirmation and continuation states the column, the read, the write and the continuation; `DESIGN.md` § Recorded divergences states the two-section Apps page and the single home of the create action. Both were restated in the same change.
