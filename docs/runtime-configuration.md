# Runtime configuration inventory

Every non-secret parameter that changes review behaviour without a code change,
with the layer that owns it and the value an absent row (or NULL column) reads
as. Two rules hold across the whole inventory:

- **One effective layer per parameter.** A value is a system row, a workspace
  column, a `review_targets` column, a `review_bots` column, or deploy-time
  config. A target with `follow_workspace_defaults = 1` reads the workspace
  columns at the decision point and does not keep a second live copy. Nothing
  here is a Worker plain var.
- **The read is per decision point.** No KV, no request cache: a change applies
  to the next queue message (or the next request) without a redeploy. A
  present-but-untrusted value degrades to a conservative answer, never throws,
  and never silently becomes the default.

Deploy-time config is the one layer that needs a deploy; everything else is a
D1 row. `docs/deploy.md` documents the deployment procedure and the behaviour of
the review-related parameters; the tables here are the source list.

## System layer — `review_runtime_settings` (migration `0040`)

One row per overridden key; the row is `(key, value, updated_at, updated_by)`,
the value is TEXT and only `src/dashboard/runtime-config-store.ts` parses it.
Read and written by the platform operator through the console
(`/_internal_admin` → `GET` / `PATCH /_internal_admin/api/runtime`). One save
writes one parameter (the `multiPush` group writes its two keys together), and
every accepted write lands with its `platform_audit_events` row in the same D1
batch.

| Key | Absent-row default | Accepted values | Read by | Effect |
|---|---|---|---|---|
| `review.concurrency.system` | `256` | integer `1..256` | `getSystemConcurrency` / `getEffectiveConcurrency` (`src/dashboard/runtime-config-store.ts`, called from `src/pipeline/concurrency-reader.ts`) | Platform-wide admission quota; effective admission is `min(system, workspace_default)` |
| `review.concurrency.workspace_default` | `32` | integer `1..32` | `parseWorkspaceConcurrency` / `getEffectiveConcurrency` (`src/dashboard/runtime-config-store.ts`, called from `src/pipeline/concurrency-reader.ts`) | Platform-owned per-workspace admission share. Absent row reads `32`; an invalid stored value fails closed to `1` with `degraded: true` while a readable system cap is kept |
| `review.multi_push.strategy` | `preempt` | `preempt` \| `coalesce_wait` (`MULTI_PUSH_STRATEGIES`) | `parseMultiPushSettings` / `readWorkspaceMultiPush` (`src/dashboard/runtime-config-store.ts`, called from `src/pipeline/multi-push-settings-reader.ts`) | Platform-owned multi-push policy: a newer push immediately preempts the active attempt (`preempt`) or waits for it to finish (`coalesce_wait`). An invalid stored value answers `preempt` with `degraded: true` |
| `review.multi_push.rapid_push_debounce_ms` | `8000` | integer `0..60000` | `parseMultiPushSettings` / `readWorkspaceMultiPush` (`src/dashboard/runtime-config-store.ts`, called from `src/pipeline/multi-push-settings-reader.ts`) | Platform-owned rapid-push debounce window; the first push is never delayed. An invalid stored value answers `8000` with `degraded: true` |
| `review.level.default` | `default` | `quick` \| `default` \| `deep` (`REVIEW_LEVELS`) | `readDefaultReviewLevel` (`src/pipeline/consumer.ts`, when the effective target level is null) and the enqueue-time bot picker (`src/worker/index.ts`, whenever a repository's raw `review_targets.review_level` is NULL — including a target that follows the workspace default) | The depth a target with no effective (consumer) or no stored repository (enqueue) level runs |
| `review.check.terminalize_timeout_ms` | `10000` | integer `1000..30000` | `getCheckBudgets` (`src/pipeline/consumer.ts` terminalize wait) | Bound on the inline terminalize hook |
| `review.check.update_timeout_ms` | `5000` | integer `500..15000` | `getCheckBudgets` (`src/pipeline/checks.ts`, `src/pipeline/comment.ts`, `src/worker/check-reconcile.ts`) | Bound on the one terminal `checks.update` |
| `review.recheck.assignment_max_bytes` | `65536` | integer `8192..262144` | `getRecheckAssignmentMaxBytes` (`src/pipeline/consumer.ts`, one read per recheck round; passed to the seat as the runner input's `recheckAssignmentMaxBytes`) | UTF-8 bytes of assignment the prior-findings seat may be asked with — every prior finding and the discussion always ride, evidence slices ride until the budget is spent |
| `review.attempt.duration_cap_ms` | `1200000` (20 minutes) | integer `900000..3600000` | `getReviewAttemptCap` (`src/dashboard/runtime-config-store.ts`) through `readReviewAttemptCapMs` (`src/review-budget.ts`, once per attempt at admission) | The attempt's one end-to-end cap: the first admission's entry instant (`review_attempt_handoffs.created_ms`) plus this value freezes the attempt's absolute deadline, which every execution step and the Check row carry |
| `review.route.workflow` | `off` | `on` \| `off` (exact; not trimmed) | `getReviewRouteWorkflowGate` (`src/dashboard/runtime-config-store.ts`, called from the queue handler in `src/worker/index.ts` per batch) | Admits a queue delivery to a Workflow instance. `off` refuses every delivery and leaves nothing enqueued; an absent, untrusted or unreadable row all read `off` |
| `review.lostReply.settle_ms` | `900000` (15 minutes) | integer `180000..3600000` | `getLostReplySettleMs` (`src/dashboard/runtime-config-store.ts`, called once per scheduled pass from `src/pipeline/route-reconcile.ts`) | The post-deadline grace: how long a launch row may stay `launched` with no recorded outcome past its attempt deadline before the recovery pass settles it as a lost reply (`review.paid.reply_lost`), releases its capacity slot and lets its Check conclude. The deadline already covers the runner budget, so the floor only needs to cover the post-runner reads plus the settlement's own hand-off latency |
| `review.preemption.grace_ms` | `5000` (5 seconds) | integer `1000..15000` | `getPreemptionGraceMs` (`src/dashboard/runtime-config-store.ts`, called once per preemption attempt by `preemptAttempt`) | The preemption grace window: how long a preempted runner may keep draining after `SIGTERM` before it is force-killed and the attempt is settled as failed. An absent, untrusted or unreadable row answers the default; a preemption is never refused by an unreadable row |
| `review.liveness.heartbeat_timeout_ms` | `120000` (2 minutes) | integer `60000..300000` | `getLivenessHeartbeatTimeoutMs` (`src/dashboard/runtime-config-store.ts`, read once per watchdog arming by `PrReviewCoordinator`) | The liveness heartbeat timeout: how long a running attempt may go silent before the watchdog probes or settles the unresponsive runner. An absent, untrusted or unreadable row answers the default |
| `review.preemption.drain_cushion` | `1` | integer `0..4` | `getPreemptionDrainCushion` (`src/dashboard/runtime-config-store.ts`, read once per generation-carrying admission) | Extra per-workspace concurrency slots a preempted attempt may keep draining while a newer generation is admitted. An absent, untrusted or unreadable row answers the default |
| `review.check.progress_interval_ms` | `45000` (45 seconds) | integer `15000..120000` | `getCheckProgressIntervalMs` (`src/dashboard/runtime-config-store.ts`, read by the coordinator's Check progress lane) | Minimum interval between progress PATCH updates on a running Check. An absent, untrusted or unreadable row answers the default |
| `review.comment_claim.retry_ms` | `300000` | integer `30000..3600000` | `getCommentClaimSettings` | How long a queued comment-claim waits before the sweep resends it |
| `review.comment_claim.max_attempts` | `3` | integer `1..10` | `getCommentClaimSettings` | Outbox attempts before a comment claim expires |
| `review.comment_claim.outbox_cap` | `20` | integer `1..100` | `getCommentClaimSettings` | Claims resent per sweep |
| `review.signal.retry_ms` | `60000` | integer `30000..3600000` | `getReviewSignalSettings` (`src/worker/sweep.ts`, once per pass, only while the `REVIEW_SIGNAL_QUEUE` producer binding is present) | Base of the signal sender's backoff (`retry_ms · 2^(attempts−1)`, one step capped at six hours) |
| `review.signal.max_attempts` | `8` | integer `1..20` | `getReviewSignalSettings` | Attempts before a signal row is filed `failed` / `exhausted` (replayable) |
| `review.signal.outbox_cap` | `50` | integer `1..500` | `getReviewSignalSettings` | Signal rows enqueued per sweep; also the per-statement backfill cap |
| `review.signal.backfill_from` | absent = off | RFC 3339 instant | `getReviewSignalSettings` | Start of the authorized backfill window. Both ends or neither; a lone end reads as a degradation with the backfill off |
| `review.signal.backfill_to` | absent = off | RFC 3339 instant | `getReviewSignalSettings` | End of the authorized backfill window; must not precede `backfill_from` |
| `review.seats.smallDiffMaxLines` | `120` | integer `1..20000` | `getReviewSeatSettings` | Changed-line threshold at or under which a diff takes the small-diff seat count |
| `review.seats.smallDiffSeats` | `1` | integer `1..2` (at most the largest `REVIEW_SEATS` fan-out) | `getReviewSeatSettings` | Seat count a small diff gets; selection still clamps it to the level's own count |
| `platform.sweep.failure_threshold` | `7` (`QUEUE_MAX_ATTEMPTS + 1`) | integer `1..10000` | `getSweepSettings` | `review_failures` in the window that raise the ops sweep alert |
| `platform.sweep.window_hours` | `24` | integer `1..168` | `getSweepSettings` | Trailing window the failure count covers |
| `platform.sweep.webhook_timeout_ms` | `3000` | integer `100..15000` | `getSweepSettings` | Budget of the optional alert POST |
| `platform.sweep.retention_days` | `30` | integer `1..365` | `getSweepSettings` | Age after which the sweep's retention lane may delete |
| `platform.sweep.retention_cap` | `500` | integer `1..500` | `getSweepSettings` | Rows that retention lane deletes per pass |
| `platform.sweep.invite_lapse_cap` | `500` | integer `1..500` | `getSweepSettings` | Lapsed invites the sweep retires per pass |
| `platform.sweep.pull_request_retention_days` | `90` | integer `1..365` | `getSweepSettings` | Age after which pull-request retention may delete |
| `platform.sweep.pull_request_retention_cap` | `500` | integer `1..500` | `getSweepSettings` | Pull-request rows that lane deletes per pass |
| `platform.reconcile.lifecycle.max_requests` | `80` | integer `14..100` | `getReconcileSettings` | GitHub requests one lifecycle reconcile pass may dispatch |
| `platform.reconcile.lifecycle.run_budget_ms` | `45000` | integer `7000..60000` | `getReconcileSettings` | Wall clock of one lifecycle reconcile pass |
| `platform.reconcile.lifecycle.per_request_ms` | `5000` | integer `500..15000` | `getReconcileSettings` | Per-request budget inside that pass; must be ≤ the run budget |
| `platform.reconcile.lifecycle.thread_operation_requests` | `15` | integer `9..100` | `getReconcileSettings` | Requests one thread operation may spend |
| `platform.reconcile.lifecycle.publication_lane_max_requests` | `40` | integer `5..100` | `getReconcileSettings` | Requests the publication lane may spend. Lane + thread operation must be ≤ the lifecycle request total |
| `platform.reconcile.lifecycle.select_limit` | `10` | integer `1..100` | `getReconcileSettings` | Lifecycle rows selected per pass |
| `platform.reconcile.lifecycle.max_attempts` | `5` | integer `1..10` | `getReconcileSettings` | Attempts before a lifecycle row is given up |
| `platform.reconcile.check.max_requests` | `100` | integer `6..100` | `getReconcileSettings` | GitHub requests one Check reconcile pass may dispatch |
| `platform.reconcile.check.run_budget_ms` | `60000` | integer `3000..60000` | `getReconcileSettings` | Wall clock of one Check reconcile pass |
| `platform.reconcile.check.per_request_ms` | `5000` | integer `500..15000` | `getReconcileSettings` | Per-request budget inside that pass; must be ≤ the run budget |
| `platform.reconcile.check.row_max_requests` | `6` | integer `6..100` | `getReconcileSettings` | Requests one Check row may spend; must be ≤ the Check request total |
| `platform.reconcile.check.select_limit` | `25` | integer `1..100` | `getReconcileSettings` | Check rows selected per pass |
| `platform.reconcile.check.max_attempts` | `5` | integer `1..10` | `getReconcileSettings` | Attempts before a Check row is given up |
| `platform.reconcile.artifacts.orphan_retention_ms` | `86400000` (24 hours) | integer `3600000..2592000000` | `getReconcileSettings` (read once per pass by `maintainStoredReviewInputs` in `src/pipeline/route-reconcile.ts`, and by the prepare step before it publishes a key) | How long a review-input object may live with no handoff row pointing at it before the orphan sweep may delete it, and the age a publication claim must reach before the retirement lane may drop it. Also the window that makes a fresh key publishable: a key the sweep could already have selected is never pointed at |
| `platform.pro_app_limit` | `5` | integer `1..100` | `getProAppLimit` | How many Apps a Pro workspace may own |
| `billing.past_due_grace_hours` | `72` | integer `1..720` | `parseBillingPastDueGrace` / `getBillingPastDueGrace` (`src/dashboard/runtime-config-store.ts`), read by `applyDueBillingEvents` (`src/store/billing-events.ts`) when a `subscription.past_due` event lands | Hours a past-due subscription keeps access after the event's `effectiveAt` (`grace_until = effectiveAt + hours`). An absent row reads `72`; a malformed or out-of-range row degrades to `72` with `degraded: true` |
| `platform.official_workspace_id` | absent = no official workspace | a live workspace id the setter admits | `readOfficialWorkspaceId` | The tenant whose bots may be offered platform-wide. `null` clears it |
| `platform.maintenance.enabled` | absent = off (`'0'`) | `'1'` \| `'0'` | `getMaintenanceMode` | `'1'` closes the platform. An unreadable read is closed, not open |
| `platform.maintenance.reason` | absent | text, kept only while the window is on | `getMaintenanceMode` | The reason the operator typed. Disabling deletes the row |
| `platform.maintenance.since` | absent | ISO-8601 UTC, kept only while the window is on | `getMaintenanceMode` | When the window opened. Disabling deletes the row |

The comment-claim trio is one save (`commentClaim`), the two seat keys are one save (`seatSettings`), the five signal keys are one save (`reviewSignal`), the sweep keys are one save (`sweep`), and the reconcile keys are one save (`reconcile`). Reconcile floors are the request estimates in `src/contracts/reconcile-settings.ts` (`RECONCILE_RULES`): a value inside its own range still refuses the save when per-request exceeds the run budget, the publication lane plus the thread operation exceeds the lifecycle request total, or the Check row budget exceeds the Check request total. Maintenance is `{ enabled, reason? }`. `proAppLimit` is the integer itself. A `reviewSignal` save with an empty instant clears that row (that is how the backfill is turned off); an unreadable instant, a lone window end or a start after its end refuses the whole save.

Degraded reads: an untrusted system concurrency value degrades both concurrency
levels to `1` (serial) with `degraded: true`; an invalid
`review.concurrency.workspace_default` fails closed to `1` with `degraded: true`
while a readable system cap is kept; an invalid multi-push strategy or debounce
answers its documented default (`preempt`, `8000`) with `degraded: true`; an
untrusted level answers `default` with `degraded: true`; an
untrusted Check budget answers its default with `degraded: true`; an untrusted
recheck assignment budget answers the seat's documented default (`65536`) with
`degraded: true`; an untrusted route switch (`ON`, `on `, `1`, …) answers `off`
with `degraded: true` and names the raw value in `rejected`. An untrusted
comment-claim, signal, seat, sweep, reconcile, or Pro App cap row answers that
group's documented defaults. A degraded signal read also turns the backfill OFF,
so an unreadable row can never authorize a window or widen a retry bound. A
maintenance read that throws answers `unreadable`, and
every gate treats the window as closed. The Check
budgets are saved as a pair (`checkBudgets: {terminalizeMs, updateMs}`) because
one operator action defines both.

The attempt cap is the one exception to "degrade and carry on": the store answers
the default with `degraded: true`, but the admission reader REFUSES that answer
(one `review_attempt_cap_degraded` warn) and lets the queue redeliver, because an
invented cap would silently shorten or extend every attempt that delivery owns.
An ABSENT row is not a fault — it reads the 20-minute default.

## System layer — `server_flags` (migration `0033`)

Platform-wide switches. **An absent row reads as enabled**, so a flag nobody has
toggled cannot break a live consumer. Written from the console's flags page
(`PATCH /_internal_admin/api/flags`); on a `self-hosted` deployment, where the
console is not mounted, the operator writes the row directly (the statement is
in `docs/deploy.md` § Secrets and vars inventory).

| Key | Absent-row default | Effect |
|---|---|---|
| `review_global` | enabled | Closes the enqueue face for every App (`src/worker/index.ts`); queued work is untouched |
| `signup_open` | enabled | Off: an unknown login cannot create an account (an existing user still signs in) |
| `workspace_creation_open` | enabled | Off: nobody may mint a new workspace, whatever the plan |

## Workspace layer — `workspaces` columns

The review defaults a following target inherits. Scheduling columns
`max_concurrent_reviews`, `multi_push_strategy` and `rapid_push_debounce_ms`
remain as retained read/write-dead historical schema: no runtime reader, writer,
API or UI consults them, and no compatibility copy of their stored values is
read or written. Workspace reads filter `deleted_at IS NULL`, so a retired
workspace falls back to the default instead of pinning a value nobody can
change.

| Column | Absent (NULL) default | Accepted values | Changed by | Effect |
|---|---|---|---|---|
| `max_concurrent_reviews` (migration `0040`; bounded by `0043_workspace_concurrency_bound.sql`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The per-workspace concurrency cap is retired; platform key `review.concurrency.workspace_default` owns the share and admission applies `min(system, workspace_default)`. The column stays read/write-dead because table-rebuild migrations reproduce it, and existing values are deliberately not copied or consulted |
| `check_min_score` (migration `0049_workspace_check_min_score.sql`) | `60` (`DEFAULT_CHECK_MIN_SCORE`, `src/contracts/review-gate.ts`) | integer `0..100` | workspace owner/admin — `POST /<workspaceRef>/api/targets/defaults` (and `/repos/all?tab=settings`); the legacy `/api/settings/check-min-score` route and card are removed | The Check floor a following target inherits. It does not seed a `github_apps` row |
| `default_review_trigger_mode` (migration `0067_repo_target_identity.sql`) | `every_push` | `open` \| `every_push` \| `manual` | `POST /<workspaceRef>/api/targets/defaults` | Trigger mode a following target inherits |
| `default_review_level` (migration `0067_repo_target_identity.sql`; NULLs backfilled to `'default'` by `0166`) | `'default'` on create and on a legacy NULL write/read | `quick` \| `default` \| `deep` | `POST /<workspaceRef>/api/targets/defaults` | Review depth a following target inherits |
| `default_check_pass_verdicts` (migration `0067_repo_target_identity.sql`) | `["ship it"]` | JSON array of `PR_VERDICTS` spellings | `POST /<workspaceRef>/api/targets/defaults` | Passing verdicts a following target inherits. An empty set fails closed |
| `default_review_drafts` (migration `0108_workspace_admission_defaults.sql`) | `1` | `0` \| `1` | `POST /<workspaceRef>/api/targets/defaults` | Whether a following target reviews draft pull requests |
| `default_review_enabled` (migration `0108_workspace_admission_defaults.sql`) | `1` | `0` \| `1` | `POST /<workspaceRef>/api/targets/defaults` | Business pause a following target inherits. `0` pauses; queued work is untouched |
| `multi_push_strategy` (migration `0169_workspace_multi_push.sql`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The multi-push strategy is a platform key (`review.multi_push.strategy`); this column stays read/write-dead because table-rebuild migrations reproduce it and existing values are deliberately not copied or consulted |
| `rapid_push_debounce_ms` (migration `0169_workspace_multi_push.sql`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The rapid-push debounce is a platform key (`review.multi_push.rapid_push_debounce_ms`); this column stays read/write-dead because table-rebuild migrations reproduce it and existing values are deliberately not copied or consulted |
| `adoption_input_max_bytes` (migrations `0159`, `0162`, `0164`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The workspace-configured input limit is retired. The platform ceiling `WORKFLOW_INPUT_MAX_BYTES` (8,167,424 bytes), derived from the initial Worker preparation bound, is the only admission limit; a larger input is the terminal `review.input.oversized` refusal. The column stays for production schema compatibility and is never read. |

## Target layer — `review_targets`

`0057_review_targets.sql` moved trigger mode, depth, the Check gate, and the
business pause off the bot row. `0067_repo_target_identity.sql` then dropped
`allowlist_enabled` and `target_owner_allowlist`; there is no owner allowlist
to tune. A new target is inserted with `follow_workspace_defaults = 1`
(`CREATE_TARGET_SQL`), so it answers the workspace review defaults above until a
repository save sets the flag to `0`.

`readEffectiveTargetSettings` (`src/dashboard/targets-store.ts`) is the read
the webhook, the consumer, and Check reconciliation share:

- **Webhook classification.** The effective `review_trigger_mode` gates the
  `pull_request` auto face. The auto face only considers `opened`,
  `synchronize`, `reopened`, and `ready_for_review` (`PULL_REQUEST_ACTIONS`).
  `every_push` admits all four; `open` admits `opened` and `ready_for_review`;
  `manual` admits none — a bot mention is then the only trigger. The mention
  target is the App row's `github_slug`.
- **Consumer, before admission.** The effective `review_enabled` is the
  business pause. The effective `review_level` selects seats, runner wall
  clock, and guard TTL; null falls through to `review.level.default`. The
  enqueue-time bot picker in `src/worker/index.ts` reads
  `review_targets.review_level` itself and uses the operator default when that
  column is null, including when the target is following a workspace level
  stored only on `workspaces.default_review_level`.
- **After the review.** The effective `check_min_score` and
  `check_pass_verdicts` are the Check gate.

`github_apps.review_enabled` (migration `0008`, reset to `1` by `0057`) is
still read. The webhook and the consumer treat `0` as paused in addition to
the target's business pause. It is not the dashboard Pause control: that
control writes the target column, or `default_review_enabled` when the target
follows the workspace.

| Column | Own-row default | Accepted values | Changed by | Effect |
|---|---|---|---|---|
| `follow_workspace_defaults` (migration `0067`) | `0` in the DDL; `1` on create | `0` \| `1` | `POST /<workspaceRef>/api/targets/:targetId` | `1` reads the workspace defaults; `0` reads this row |
| `review_level` (moved by `0057`; vocabulary from `0047_review_level_per_app.sql`) | `NULL` = follow `review.level.default` when this row is the effective one | `quick` \| `default` \| `deep`, or `NULL` | the same target route (a policy field clears follow) | Review depth when the target does not follow the workspace |
| `review_enabled` (moved by `0057`) | `1` | `0` \| `1` | the same target route | Business pause when the target does not follow the workspace |
| `review_trigger_mode` (moved by `0057`; vocabulary from `0022`) | `every_push` | `open` \| `every_push` \| `manual` | the same target route | Which PR events auto-enqueue a review when the target does not follow the workspace |
| `review_drafts` (migration `0070_draft_review_gate.sql`) | `1` | `0` \| `1` | the same target route | `0` holds a draft until it is marked ready, when the target does not follow the workspace |
| `check_min_score` (moved by `0057`; the column DDL default remains the historical `80`) | `80` on the column; ignored while following | integer `0..100` | the same target route | Score floor when the target does not follow the workspace. A following target uses the workspace floor (`60` when that column is NULL), not this `80` |
| `check_pass_verdicts` (moved by `0057`) | `["ship it"]` | JSON array of `PR_VERDICTS` spellings | the same target route | Verdicts that satisfy the gate when the target does not follow the workspace. An empty set fails closed |

## Bot layer — `review_bots`

`0116_github_apps_sandbox_image_drop.sql` copied `sandbox_image_id` onto the
bot and dropped it from `github_apps`. Model chains live on the bot as well
(`bot_model_chains`, `bot_model_chain_seats`; migration `0017`, rebuilt onto
`review_bots` by `0115_app_bot_split.sql`).

| Column or row | Default | Accepted values | Changed by | Effect |
|---|---|---|---|---|
| `review_bots.sandbox_image_id` | `omp` (`DEFAULT_SANDBOX_IMAGE_ID`) | an enabled id from the sandbox image registry | dashboard bot Settings, `save-sandbox-image` (`setSandboxImage`) | Which runtime image runs the review. Resolved before the in-flight guard and sandbox creation, so an unknown or disabled image never starts a container |
| `bot_model_chains`, reserved name `default` | no row = no chain: that bot's reviews fail closed (`per-App config incomplete: app <id>: missing model chain`) | ≥1 comma-separated provider/model selectors, stored verbatim | dashboard bot Settings, `save-chain` (empty clears the row) | The chain every seat without its own reference runs |
| `bot_model_chains`, named rows | only the `default` row exists | a non-reserved chain name + selectors, stored verbatim | dashboard bot Settings, `add-chain` / `remove-chain` | Per-seat alternative chains; removing one deletes its seat references in the same batch |
| `bot_model_chain_seats` | no row = the seat uses the `default` chain | `(role, chain name)` for the audit seats, naming an existing chain | dashboard bot Settings, `save-roles` (blank = the default chain) | Routes one seat to a named chain; a reference to a missing chain fails that bot's reviews closed |

## App columns that remain

| Column | Default | Accepted values | Changed by | Effect |
|---|---|---|---|---|
| `github_apps.review_enabled` (migration `0008`) | `1` | `0` \| `1` | no dashboard route writes it; `0057` reset every row to `1` when the business pause moved | Operational pause. `0` still acks new work without reviewing, in addition to the target's business pause. Queued work is untouched |
| `github_apps.github_visibility` (migration `0045`) | `NULL` = `unknown` | `public` \| `private` \| `unknown` | the App metadata refresh's anonymous probe (not operator-editable) | UI hint only; never gates admission |

App credentials and bot provider keys are encrypted in D1 rather than Worker
secrets; they stay out of this inventory because they are not tuning parameters
(see `.env.example`).

### Review depth

The effective `review_level` (and the operator default it falls through to)
selects two bounds — the runner budget and the guard TTL derived in
`src/review-budget.ts`; the cap-only retry schedule in `src/pipeline/consumer.ts`
is the same five rungs for every level:

| Level | Tenant label | Orchestration | Runner budget | `review_inflight` TTL |
|---|---|---|---|---|
| `quick` | Quick | Bun fan-out, 1 seat | 480 s | 2292 s |
| `default` | Standard | Bun fan-out, 2 seats | 600 s | 2412 s |
| `deep` | Deep | one parent session, no seat split | 646 s | 2458 s |

`runnerTimeoutMs` and `reviewGuardTtlSeconds` are the tier's consumers; the
cap-only `CAP_RETRY_DELAYS_SECONDS` ladder is not tier-specific. The review's
Check window and attempt lease are the same constant (`CHECK_WINDOW_MS`, the
900,000 ms round budget) measured from each claim's or adoption's own begin
instant — a claim is not bound to the invocation that opened it. The resolved
tier still rides the `guard-held` outcome for diagnostics, but the retry path
uses the cap-only ladder and never re-reads it. An off-vocabulary stored value
is treated as absent, never a throw: a review must still run.

## Deploy-time layer — `wrangler.jsonc`

Ships with the Worker; changing it is a deploy. Nothing here changes the
business quota except as a hard upper bound.

| Parameter | Value | Why |
|---|---|---|
| `queues.consumers[…].max_concurrency` (top level **and** `env.production`) | `250` | Cloudflare Queues' hard limit on concurrent consumer invocations — the blast-radius ceiling, not the quota |
| `queues.consumers[…].max_batch_size` | `1` | One review per batch, so one message owns one round |
| `queues.consumers[…].max_retries` (top level **and** `env.production`) | `5` | Five retries after the first delivery, so six deliveries (`QUEUE_MAX_ATTEMPTS` in `src/store/failure-store.ts`). Every `message.retry`, including a guard-held delay, spends one. `tests/pipeline/queue-config-contract.test.ts` locks this to `QUEUE_MAX_ATTEMPTS - 1` |
| `queues.consumers[…].dead_letter_queue` | `review-dlq` (staging) / `review-dlq-prod` (production) | Terminal failures |
| `queues.producers[…].queue` | `review-queue` / `review-signal-queue` (staging), `review-queue-prod` / `review-signal-queue-production` (production) | Review job queue and the optional review-result signal queue; self-hosted must create `review-signal-queue` or remove the `REVIEW_SIGNAL_QUEUE` producer entry (unbound = lane off) |
| `vars.DEPLOYMENT_MODE` | `self-hosted` top level, `saas` in `env.production`; both workflows also pass `--var DEPLOYMENT_MODE:saas` | Deployment shape; no code default — unset/invalid fails loud |
| `PLATFORM_OPERATORS` (Worker var, not declared in `wrangler.jsonc`) | unset = no operators | Bound on every deploy from the GitHub repository variable `vars.PLATFORM_OPERATORS` via `--var` |

## The admission contract

Three bounds, applied in this order:

1. **Platform ceiling** — the deploy-time `max_concurrency` (`250`).
2. **Business quota** — `min(system, workspace_default)`, read from D1 on every
   queue message from the two platform keys. Absent rows give
   `min(256, 32) = 32` per workspace; the ceiling is only reachable as the
   aggregate of workspaces each at the platform default/share.
3. **Per-PR lock** — the `review_inflight` primary key holds one row per PR, so
   a second message for the same PR is refused at admission and retried on the
   guard-held delay schedule. Not configurable.

The shipped contract is therefore **per-PR serial, cross-PR parallel**: two
different PRs may be reviewed in two containers at once, while two messages for
the same PR never enter a sandbox concurrently. A read failure or an untrusted
system value answers the conservative serial cap `1` for both levels and logs
one `review_concurrency_degraded` warn (an invalid workspace default fails closed
to `1` while keeping a readable system cap); the gate degrades toward serial,
never toward unlimited.

## Secrets — these stay on the secret store

Never in `review_runtime_settings`, never a plain var, never in git. They are
GitHub environment secrets injected into the Worker by
`wrangler secret bulk` on every deploy (`docs/deploy.md` § Secrets and vars
inventory; per-key notes in `.env.example`):

| Worker name | Purpose | Required |
|---|---|---|
| `DASHBOARD_ENCRYPTION_KEY` | AES-256-GCM master key for the App credentials and the Ops control-plane key pool (`ops_control_plane_keys`) stored in D1 | yes, for the dashboard/consumer credential paths and the signed Ops surface |
| `DASHBOARD_SESSION_SECRET` | dashboard session/state cookie HMAC key | yes, for sign-in |
| `GITHUB_OAUTH_CLIENT_SECRET` | user OAuth login App secret | yes, for sign-in |
| `ALERT_WEBHOOK_URL` | ops sweep alert webhook; unset = log-only alerting | no (deleted from the Worker when unset) |

Review-result signals need no Worker secret: the optional `REVIEW_SIGNAL_QUEUE`
queue producer binding lives in `wrangler.jsonc` (see the deploy-time layer
above). With the binding absent the lane is a no-op.

`GITHUB_OAUTH_CLIENT_ID` is a **variable**, not a secret (a client id is public),
and `PLATFORM_OPERATORS` is a plain var — neither belongs on the secret store.

## What this repository cannot verify

- **Deployed-only plain vars.** The inventory above is derived from
  `src/worker/env.ts` and the code that reads those bindings. A var that exists
  only on a deployed Worker is invisible here; if one survives from before the
  `REVIEW_LEVEL` retirement it is inert (nothing reads it) but its presence is
  **unverified** from the repository. Confirm the live bindings from the
  deployed version before assuming a Worker is clean (Cloudflare dashboard →
  Worker → Settings, or `wrangler versions view <version-id>`), and note that a
  plain var set from a dashboard does not survive the next deploy anyway.
- **Deployed level resolution.** Effective target level, workspace default, and
  `review.level.default` are covered by unit tests only; no live deployment
  receipt exists in this repository. The first live review after a deploy is
  the evidence.
