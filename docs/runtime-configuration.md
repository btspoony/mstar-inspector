# Runtime configuration inventory

Every non-secret parameter that changes review behaviour without a code change,
with the layer that owns it and the value an absent row (or NULL column) reads
as. Two rules hold across the whole inventory:

- **One effective layer per parameter.** A value is a system row, a workspace
  column, a `review_targets` column, a `review_bots` column, or deploy-time
  config. A target inherits each workspace review default independently through
  its 6-bit `review_config_override_mask` and does not keep a second live copy.
  Nothing here is a Worker plain var.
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
| `review.level.default` | `default` | `quick` \| `default` \| `deep` (`REVIEW_LEVELS`) | `readDefaultReviewLevel` (`src/pipeline/consumer.ts`, when the effective target level is null) and the enqueue-time bot picker (`src/worker/index.ts`, which resolves the effective target level through `readEffectiveTargetSettings` and falls through only when that effective level is null) | The depth a target with no effective (including enqueue-time) level runs |
| `review.check.terminalize_timeout_ms` | `10000` | integer `1000..30000` | `getCheckBudgets` (`src/pipeline/consumer.ts` terminalize wait) | Bound on the inline terminalize hook |
| `review.check.update_timeout_ms` | `5000` | integer `500..15000` | `getCheckBudgets` (`src/pipeline/checks.ts`, `src/pipeline/comment.ts`, `src/worker/check-reconcile.ts`) | Bound on the one terminal `checks.update` |
| `review.ci_status.timeout_ms` | `2500` | integer `500..15000` | prepare CI-status fetch lane (`src/pipeline/ci-status.ts`, `src/pipeline/review-attempt-execution.ts`) | Cap on the prepare-time non-self CI-status GitHub read, narrowed to the runner cutoff still ahead minus the tail reserve. GET `runtime.ciStatusTimeout={value,min,max,degraded}`; PATCH `{ciStatusTimeout:{value}}` |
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
| `platform.sweep.inflight_prune_cap` | `100` | integer `1..500` | `getSweepSettings` (read by `runSweep` in `src/worker/sweep.ts`) | Expired `review_inflight` leases purged per sweep pass |
| `platform.sweep.attempt_log_retention_days` | `30` | integer `1..365` | `getSweepSettings` (attempt-log retention lane) | Age after which terminal `review_attempt_events` rows become eligible for deletion. GET `runtime.sweep.values.attemptLogRetentionDays`; PATCH `{sweep:{...,attemptLogRetentionDays}}` |
| `platform.sweep.gate_secrets_retention_cap` | `500` | integer `1..500` | `getSweepSettings` (gate-secrets retention lane in `src/worker/sweep.ts`) | Rows per pass whose sealed `review_launches.gate_secrets_enc` the sweep may clear. GET `runtime.sweep.values.gateSecretsRetentionCap`; PATCH `{sweep:{...,gateSecretsRetentionCap}}` |
| `platform.reconcile.lifecycle.max_requests` | `80` | integer `14..100` | `getReconcileSettings` | GitHub requests one lifecycle reconcile pass may dispatch |
| `platform.reconcile.lifecycle.run_budget_ms` | `45000` | integer `7000..60000` | `getReconcileSettings` | Wall clock of one lifecycle reconcile pass |
| `platform.reconcile.lifecycle.per_request_ms` | `5000` | integer `500..15000` | `getReconcileSettings` | Per-request budget inside that pass; must be ≤ the run budget |
| `platform.reconcile.lifecycle.thread_operation_requests` | `15` | integer `9..100` | `getReconcileSettings` | Requests one thread operation may spend |
| `platform.reconcile.lifecycle.publication_lane_max_requests` | `40` | integer `5..100` | `getReconcileSettings` | Requests the publication lane may spend. Lane + thread operation must be ≤ the lifecycle request total |
| `platform.reconcile.lifecycle.select_limit` | `10` | integer `1..100` | `getReconcileSettings` | Lifecycle rows selected per pass |
| `platform.reconcile.lifecycle.max_attempts` | `5` | integer `1..10` | `getReconcileSettings` | Attempts before a lifecycle row is given up |
| `platform.reconcile.lifecycle.trigger_max_attempts` | `2` | integer `1..10` | `getReconcileSettings` (read by `publicationTriggerBudgetOf` in `src/contracts/reconcile-settings.ts`) | Explicit-user retry attempts a publication may spend |
| `platform.reconcile.lifecycle.trigger_cooldown_ms` | `300000` | integer `60000..3600000` | `getReconcileSettings` (`publicationTriggerBudgetOf`) | Cooldown between explicit-user publication retries |
| `platform.reconcile.check.max_requests` | `100` | integer `6..100` | `getReconcileSettings` | GitHub requests one Check reconcile pass may dispatch |
| `platform.reconcile.check.run_budget_ms` | `60000` | integer `3000..60000` | `getReconcileSettings` | Wall clock of one Check reconcile pass |
| `platform.reconcile.check.per_request_ms` | `5000` | integer `500..15000` | `getReconcileSettings` | Per-request budget inside that pass; must be ≤ the run budget |
| `platform.reconcile.check.row_max_requests` | `6` | integer `6..100` | `getReconcileSettings` | Requests one Check row may spend; must be ≤ the Check request total |
| `platform.reconcile.check.select_limit` | `25` | integer `1..100` | `getReconcileSettings` | Check rows selected per pass |
| `platform.reconcile.check.max_attempts` | `5` | integer `1..10` | `getReconcileSettings` | Attempts before a Check row is given up |
| `platform.reconcile.artifacts.orphan_retention_ms` | `86400000` (24 hours) | integer `3600000..2592000000` | `getReconcileSettings` (read once per pass by `maintainStoredReviewInputs` in `src/pipeline/route-reconcile.ts`, and by the prepare step before it publishes a key) | How long a review-input object may live with no handoff row pointing at it before the orphan sweep may delete it, and the age a publication claim must reach before the retirement lane may drop it. Also the window that makes a fresh key publishable: a key the sweep could already have selected is never pointed at |
| `platform.pro_app_limit` | `5` | integer `1..100` | `getProAppLimit` | How many Apps a Pro workspace may own |
| `platform.free_shared_bot_allowed` | `true` | boolean stored as `'1'` \| `'0'` | `parseFreeSharedBotAllowed` / `getFreeSharedBotAllowed` (read by `src/dashboard/entitlement.ts` and `src/dashboard/billing-routes.ts`) | Whether Free workspaces may review through the platform shared Bot. GET `runtime.freeSharedBotAllowed={value,degraded}`; PATCH `{freeSharedBotAllowed:<boolean>}` |
| `platform.free_shared_bot_min_github_age_days` | `30` | integer `0..3650` | `parseFreeSharedBotMinGithubAgeDays` / `getFreeSharedBotMinGithubAgeDays` (`src/dashboard/entitlement.ts`) | Minimum GitHub account age of a Free workspace owner for the shared Bot; `0` admits any account. GET `runtime.freeSharedBotMinGithubAgeDays={value,min,max,degraded}`; PATCH `{freeSharedBotMinGithubAgeDays:<integer>}` |
| `platform.llm_proxy_enabled` | `false` | boolean stored as `'1'` \| `'0'` | `parseLlmProxyEnabled` / `getLlmProxyEnabled` (`src/pipeline/review-attempt-execution.ts`, `src/pipeline/review-attempt.ts`) | Routes review model traffic through the zero-key LLM proxy and turns on sandbox egress lockdown (`enableInternet: false`). GET `runtime.llmProxyEnabled={value,degraded}`; PATCH `{llmProxyEnabled:<boolean>}` |
| `platform.llm_proxy_policy` | `DEFAULT_LLM_PROXY_POLICY` | JSON object with exactly the 17 safe-integer fields of `LlmProxyPolicy` (bounds in `LLM_PROXY_POLICY_FIELDS`, e.g. `maxCallsPerAttempt` `1..100000`, `maxKeyAttempts` `1..10`, `maxRequestBodyBytes` `65536..33554432`, cooldown fields `1000..3600000` unless noted), with rate-limit/server-error min ≤ max | `parseLlmProxyPolicySetting` / `getLlmProxyPolicy` (read at attempt prepare) | Operator-tunable proxy retry, cooldown and budget knobs frozen into each capability record; any unknown/missing/out-of-range field rejects the write. GET `runtime.llmProxyPolicy={value,bounds,degraded}`; PATCH `{llmProxyPolicy:<object>}` |
| `platform.gate_secrets_retention_hours` | `168` (7 days) | integer `1..720` | `parseGateSecretsRetention` / `getGateSecretsRetentionHours` (`src/worker/sweep.ts`) | Hours a terminal attempt keeps its sealed gate credential set (`review_launches.gate_secrets_enc`) before the sweep clears it. GET `runtime.gateSecretsRetentionHours={value,min,max,degraded}`; PATCH `{gateSecretsRetentionHours:<integer>}` |
| `billing.low_balance_warn_percent` | `80` | integer `1..99` | `parseBillingLowBalanceWarnPercent` / `getBillingLowBalanceWarnPercent` (`src/dashboard/billing-routes.ts`) | Used plus reserved credit share percentage at which the low-balance warning appears. GET `runtime.billingLowBalanceWarnPercent={percent,min,max,degraded}`; PATCH `{billingLowBalanceWarnPercent:<integer>}` |
| `dashboard.public_origin` | absent: `https://inspector.mstar.page` in `saas`, `null` in `self-hosted`; stored `""` = explicitly disabled | canonical `https://` origin with no path, query, fragment, userinfo or trailing slash (max 2048 chars); `null` on PATCH stores the disabled marker | `parsePublicOrigin` / `readPublicOrigin` (`src/pipeline/comment.ts`, `src/pipeline/review-attempt-execution.ts`, admin runtime read) | Public dashboard origin for PR links (`details_url` on Check Runs and the static rerun badge); non-null + active target + badge suppression rule governs whether links are emitted. GET `runtime.publicOrigin={value,default}`; PATCH `{publicOrigin:<https origin \| null>}` |
| `billing.past_due_grace_hours` | `72` | integer `1..720` | `parseBillingPastDueGrace` / `getBillingPastDueGrace` (`src/dashboard/runtime-config-store.ts`), read by `applyDueBillingEvents` (`src/store/billing-events.ts`) when a `subscription.past_due` event lands | Hours a past-due subscription keeps access after the event's `effectiveAt` (`grace_until = effectiveAt + hours`). An absent row reads `72`; a malformed or out-of-range row degrades to `72` with `degraded: true` |
| `platform.official_workspace_id` | absent = no official workspace | a live workspace id the setter admits | `readOfficialWorkspaceId` | The tenant whose bots may be offered platform-wide. `null` clears it |
| `platform.maintenance.enabled` | absent = off (`'0'`) | `'1'` \| `'0'` | `getMaintenanceMode` | `'1'` closes the platform. An unreadable read is closed, not open |
| `platform.maintenance.reason` | absent | text, kept only while the window is on | `getMaintenanceMode` | The reason the operator typed. Disabling deletes the row |
| `platform.maintenance.since` | absent | ISO-8601 UTC, kept only while the window is on | `getMaintenanceMode` | When the window opened. Disabling deletes the row |

The comment-claim trio is one save (`commentClaim`), the two seat keys are one save (`seatSettings`), the five signal keys are one save (`reviewSignal`), the sweep group is one save (`sweep`, **11 fields**: `failureThreshold`, `windowHours`, `webhookTimeoutMs`, `retentionDays`, `retentionCap`, `inviteLapseCap`, `pullRequestRetentionDays`, `pullRequestRetentionCap`, `inflightPruneCap`, `attemptLogRetentionDays`, `gateSecretsRetentionCap`), the reconcile group is one save (`reconcile`, 16 fields), and each single-value key is its own PATCH body (`freeSharedBotAllowed`, `freeSharedBotMinGithubAgeDays`, `llmProxyEnabled`, `llmProxyPolicy`, `gateSecretsRetentionHours`, `billingLowBalanceWarnPercent`, `publicOrigin`, `ciStatusTimeout: { value }`). The `ciStatusTimeout` PATCH body is `{ciStatusTimeout:{value}}` and its GET group is `runtime.ciStatusTimeout={value,min,max,degraded}`; the `sweep` GET group is `runtime.sweep={values,limits,degraded,invalid}` (with `attemptLogRetentionDays` and `gateSecretsRetentionCap` in `values`/`limits`). Reconcile floors are the request estimates in `src/contracts/reconcile-settings.ts` (`RECONCILE_RULES`): a value inside its own range still refuses the save when per-request exceeds the run budget, the publication lane plus the thread operation exceeds the lifecycle request total, or the Check row budget exceeds the Check request total. Maintenance is `{ enabled, reason? }`. `proAppLimit` is the integer itself. A `reviewSignal` save with an empty instant clears that row (that is how the backfill is turned off); an unreadable instant, a lone window end or a start after its end refuses the whole save.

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
comment-claim, signal, seat, sweep, reconcile, free-shared-bot, LLM-proxy,
gate-secrets-retention, low-balance, CI-status-timeout or Pro App cap row
answers its documented default with `degraded: true`; an invalid
`dashboard.public_origin` fails safe to `null` (disabled), and an untrusted
`platform.llm_proxy_enabled` or `platform.free_shared_bot_allowed` answers its
boolean default. A degraded signal read also turns the backfill OFF, so an
unreadable row can never authorize a window or widen a retry bound. A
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
| `billing_checkout_open` | enabled | Off: the subscription checkout and Top-Up checkout commands refuse with 403 `billing_checkout_closed` and write no command row; the catalog read still answers and reports the effective value as `checkoutOpen: false` (`src/dashboard/billing-routes.ts`, `src/dashboard/billing-topup-routes.ts`) |

## Workspace layer — `workspaces` columns

The review defaults a target inherits for every clear bit of its
`review_config_override_mask`. Scheduling columns
`max_concurrent_reviews`, `multi_push_strategy` and `rapid_push_debounce_ms`
remain as retained read/write-dead historical schema: no runtime reader, writer,
API or UI consults them, and no compatibility copy of their stored values is
read or written. Workspace reads filter `deleted_at IS NULL`, so a retired
workspace falls back to the default instead of pinning a value nobody can
change.

| Column | Absent (NULL) default | Accepted values | Changed by | Effect |
|---|---|---|---|---|
| `max_concurrent_reviews` (migration `0040`; bounded by `0043_workspace_concurrency_bound.sql`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The per-workspace concurrency cap is retired; platform key `review.concurrency.workspace_default` owns the share and admission applies `min(system, workspace_default)`. The column stays read/write-dead because table-rebuild migrations reproduce it, and existing values are deliberately not copied or consulted |
| `check_min_score` (migration `0049_workspace_check_min_score.sql`) | `80` (`DEFAULT_CHECK_MIN_SCORE`, `src/contracts/review-gate.ts`) | integer `0..100` | workspace owner/admin — `POST /<workspaceRef>/api/targets/defaults` (and `/repos/all?tab=settings`); the legacy `/api/settings/check-min-score` route and card are removed | The Check floor a target inherits while mask bit 4 (`check_min_score`) is clear. It does not seed a `github_apps` row |
| `default_review_trigger_mode` (migration `0067_repo_target_identity.sql`) | `every_push` | `open` \| `every_push` \| `manual` | `POST /<workspaceRef>/api/targets/defaults` | Trigger mode a target inherits while mask bit 1 (`trigger_mode`) is clear |
| `default_review_level` (migration `0067_repo_target_identity.sql`; NULLs backfilled to `'default'` by `0166`) | `'default'` on create and on a legacy NULL write/read | `quick` \| `default` \| `deep` | `POST /<workspaceRef>/api/targets/defaults` | Review depth a target inherits while mask bit 2 (`review_level`) is clear |
| `default_check_pass_verdicts` (migration `0067_repo_target_identity.sql`) | `["ship it"]` | JSON array of `PR_VERDICTS` spellings | `POST /<workspaceRef>/api/targets/defaults` | Passing verdicts a target inherits while mask bit 8 (`check_pass_verdicts`) is clear. An empty set fails closed |
| `default_review_drafts` (migration `0108_workspace_admission_defaults.sql`) | `1` | `0` \| `1` | `POST /<workspaceRef>/api/targets/defaults` | Whether a target inherits draft review while mask bit 16 (`review_drafts`) is clear |
| `default_review_enabled` (migration `0108_workspace_admission_defaults.sql`) | `1` | `0` \| `1` | `POST /<workspaceRef>/api/targets/defaults` | Business pause a target inherits while mask bit 32 (`review_enabled`) is clear. `0` pauses; queued work is untouched |
| `review_bot_prs` (migration `0178_workspace_bot_pr_policy.sql`) | NULL = `ignore` | `ignore` \| `allow_list` \| `all` | workspace owner/admin `GET`/`PUT /<workspaceRef>/api/settings/bot-pr-policy` | Per-workspace bot-PR policy (`ignore` skips all `[bot]` PRs, `allow_list` admits only listed external bot logins, `all` admits every external bot PR except this App's own bot login) |
| `review_bot_allowlist_json` (migration `0178_workspace_bot_pr_policy.sql`) | NULL/empty = empty list | normalized JSON array of bot logins (ASCII lowercase, trailing `[bot]` stripped, max 50 entries of 1..100 chars) | same route | External bot logins admitted under `allow_list`; validated even when the mode is not `allow_list` |
| `multi_push_strategy` (migration `0169_workspace_multi_push.sql`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The multi-push strategy is a platform key (`review.multi_push.strategy`); this column stays read/write-dead because table-rebuild migrations reproduce it and existing values are deliberately not copied or consulted |
| `rapid_push_debounce_ms` (migration `0169_workspace_multi_push.sql`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The rapid-push debounce is a platform key (`review.multi_push.rapid_push_debounce_ms`); this column stays read/write-dead because table-rebuild migrations reproduce it and existing values are deliberately not copied or consulted |
| `adoption_input_max_bytes` (migrations `0159`, `0162`, `0164`) | — | **Historical column only** | none — no runtime reader, writer, API or UI | The workspace-configured input limit is retired. The platform ceiling `WORKFLOW_INPUT_MAX_BYTES` (8,167,424 bytes), derived from the initial Worker preparation bound, is the only admission limit; a larger input is the terminal `review.input.oversized` refusal. The column stays for production schema compatibility and is never read. |

### Workspace bot-PR policy, review rules and rerun badge tables

- **Bot-PR policy (`0178_workspace_bot_pr_policy.sql`).** The two nullable `workspaces` columns above drive `src/store/workspace-bot-pr-policy.ts`: an absent/NULL mode reads `ignore`; `allow_list` admits only normalized logins in `review_bot_allowlist_json`; `all` admits all external bot PRs except the App's own bot login, which `isBotLoginAllowed` always rejects. Unreadable or malformed policy values fall back to `ignore`. Writes go through `GET`/`PUT /<workspaceRef>/api/settings/bot-pr-policy` (`{ mode, allowlist }`); an invalid mode or allowlist entry refuses with 400 and writes nothing.
- **Workspace review rules (`workspace_review_rules`, migration `0182_workspace_repo_review_rules.sql`).** One row per workspace (`workspace_id` PK, `ON DELETE CASCADE`) holding owner/admin defaults: `custom_rules` TEXT (empty default, max 4,000 chars), `path_ignore_globs_json` TEXT NOT NULL DEFAULT `'[]'`, `target_branches_json` TEXT NOT NULL DEFAULT `'[]'`, `output_language` TEXT (`auto` default), `updated_by`, `updated_at`. An absent or unreadable row reads fresh defaults `{ customRules: "", pathIgnoreGlobs: [], targetBranches: [], outputLanguage: "auto" }`. Changed by `GET`/`PUT /<workspaceRef>/api/settings/review-rules`.
- **Target review rules (`target_review_rules`, migration `0182_workspace_repo_review_rules.sql`).** Per-target overrides (`target_id` PK, `workspace_id` FK, `ON DELETE CASCADE`) with the same four value columns nullable: `NULL` inherits the workspace row, while explicit `""`, `"[]"` and `"auto"` are real overrides. Changed by `GET`/`PUT /<workspaceRef>/api/targets/:targetId/review-rules`. These four fields resolve independently of the 6-bit `review_config_override_mask`.
- **Rerun badge settings (`workspace_rerun_badge_settings`, migration `0183_rerun_entrypoints.sql`).** `workspace_id` PK, `suppress_public_repo_badge` INTEGER NOT NULL DEFAULT 0 (`CHECK IN (0, 1)`), `updated_by`, `updated_at`. An absent row or retired workspace reads `{ suppressPublicRepoBadge: false }` (show the badge). Changed by `GET`/`PUT /<workspaceRef>/api/settings/rerun-badge` (`{ suppressPublicRepoBadge }`). When true, the static rerun badge and Check `details_url` are emitted only when the PR ledger row proves `repo_private = 1`, else suppressed fail-closed.

## Target layer — `review_targets`

`0057_review_targets.sql` moved trigger mode, depth, the Check gate, and the
business pause off the bot row. `0067_repo_target_identity.sql` then dropped
`allowlist_enabled` and `target_owner_allowlist`; there is no owner allowlist
to tune. Inheritance is **per setting** through the 6-bit
`review_config_override_mask` (`0159_review_config_override_mask.sql`): bit 1
`trigger_mode`, bit 2 `review_level`, bit 4 `check_min_score`, bit 8
`check_pass_verdicts`, bit 16 `review_drafts`, bit 32 `review_enabled`. A set
bit answers from the target row; a clear bit answers from the workspace
defaults above. `check_min_score` and `check_pass_verdicts` are one gate and are
always written and restored together (mask 12), so a target can never half-own
them. A new target is inserted with `review_config_override_mask = 0`
(`CREATE_TARGET_SQL`), fully inheriting the workspace defaults until a write
sets the relevant bit. Database triggers keep the legacy global inheritance
switch coherent with the mask (1 exactly when the mask is 0); `0160` sets the
value bits when a legacy write detaches a pre-`0159` row.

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
  enqueue-time bot picker in `src/worker/index.ts` calls
  `readEffectiveTargetSettings` too and uses `review.level.default` only when
  that effective level is null (a target whose `review_level` bit is set uses
  its own level; a clear bit uses `workspaces.default_review_level`).
- **After the review.** The effective `check_min_score` and
  `check_pass_verdicts` are the Check gate.

`github_apps.review_enabled` (migration `0008`, reset to `1` by `0057`) is
still read. The webhook and the consumer treat `0` as paused in addition to
the target's business pause. It is not the dashboard Pause control: that
control writes the target column when mask bit 32 is set, or
`default_review_enabled` when bit 32 is clear.

| Column | Own-row default | Accepted values | Changed by | Effect |
|---|---|---|---|---|
| `review_config_override_mask` (migration `0159_review_config_override_mask.sql`; value bits completed by `0160`) | `0` in the DDL and on `CREATE_TARGET_SQL` | integer `0..63` (6 bits: 1 `trigger_mode`, 2 `review_level`, 4 `check_min_score`, 8 `check_pass_verdicts`, 16 `review_drafts`, 32 `review_enabled`) | `POST /<workspaceRef>/api/targets/:targetId` (per-field override/restore; gate bits 4+8 move together) | A set bit answers from this row; a clear bit answers from the workspace defaults. Triggers keep the legacy global switch (1 exactly when mask = 0) coherent |
| `review_level` (moved by `0057`; vocabulary from `0047_review_level_per_app.sql`) | `NULL` = follow `review.level.default` when bit 2 is set | `quick` \| `default` \| `deep`, or `NULL` | the same target route (a policy field sets its bit) | Review depth when bit 2 (`review_level`) is set |
| `review_enabled` (moved by `0057`) | `1` | `0` \| `1` | the same target route | Business pause when bit 32 (`review_enabled`) is set |
| `review_trigger_mode` (moved by `0057`; vocabulary from `0022`) | `every_push` | `open` \| `every_push` \| `manual` | the same target route | Which PR events auto-enqueue a review when bit 1 (`trigger_mode`) is set |
| `review_drafts` (migration `0070_draft_review_gate.sql`) | `1` | `0` \| `1` | the same target route | `0` holds a draft until it is marked ready, when bit 16 (`review_drafts`) is set |
| `check_min_score` (moved by `0057`; the column DDL default remains the historical `80`) | `80` on the column; ignored while bit 4 is clear | integer `0..100` | the same target route | Score floor when bit 4 (`check_min_score`) is set. A clear bit uses the workspace floor (`80` when that column is NULL), not this `80` |
| `check_pass_verdicts` (moved by `0057`) | `["ship it"]` | JSON array of `PR_VERDICTS` spellings | the same target route | Verdicts that satisfy the gate when bit 8 (`check_pass_verdicts`) is set. An empty set fails closed |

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
| `quick` | Quick | Bun fan-out, 1 seat | 480 s | 2412 s |
| `default` | Standard | Bun fan-out, 2 seats | 600 s | 2532 s |
| `deep` | Deep | one parent session, no seat split | 646 s | 2578 s |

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
| `vars.BILLING_LIVEMODE` | `false` top level, `true` in `env.production`; workflows also pass `--var BILLING_LIVEMODE:false` (staging) / `true` (production) | SaaS billing live-mode switch: only the exact string `true` admits live payloads; unset/any other value is test mode and refuses live payloads fail-closed |
| `vars.REVIEW_INPUT_ACCOUNT_ID` | empty (`""`) in the template; workflows pass `--var "REVIEW_INPUT_ACCOUNT_ID:${CLOUDFLARE_ACCOUNT_ID}"` | Cloudflare account id used to build the R2 S3 endpoint `<id>.r2.cloudflarestorage.com` for presigned review-input GET URLs and the scoped egress pass-through rule. Empty registers no egress rule and fails presigned URL signing closed; malformed value or a set id with a missing/blank bucket fails closed |
| `vars.REVIEW_INPUT_BUCKET_NAME` | `mstar-inspector-review-input` top level, `mstar-inspector-production-review-input` in `env.production` | Bucket name for the R2 S3 endpoint and the prefix-scoped pass-through rule; missing/blank/malformed fails closed before the container starts |
| `r2_buckets` | binding `REVIEW_INPUT_BUCKET` → `mstar-inspector-review-input` top level / `mstar-inspector-production-review-input` in `env.production` | Private bucket for prepared review-input manifests and chunks; no public access, no custom domain |
| `workflows` | `mstar-inspector-review-attempt` (`REVIEW_WORKFLOW` binding, class `ReviewWorkflow`, success/error retention `30 days`); production restates `mstar-inspector-production-review-attempt` | One Cloudflare Workflow instance per admitted review attempt, keyed by the attempt UUID |
| `triggers.crons` | `["*/15 * * * *", "* * * * *"]` (top level and `env.production`) | `*/15` drives the failure sweep and reconcilers; `* * * * *` is the Check lane's own cadence |
| `durable_objects` | bindings `SANDBOX` (`SandboxV1`), `PR_COORDINATOR` (`PrReviewCoordinator`), `KEY_COOLDOWN` (`KeyCooldownV1`); migrations tags `v1..v4` | Sandbox container lifecycle, per-PR serialization/preemption coordinator, per-App LLM proxy key cooldowns |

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
| `R2_PRESIGN_ACCESS_KEY_ID` | R2 S3 access key id with Object Read Only on the review-input bucket, used to sign short-lived presigned GET URLs for `REVIEW_INPUT_BUCKET` objects | yes, in both environments; missing fails presigned URL signing closed |
| `R2_PRESIGN_SECRET_ACCESS_KEY` | matching R2 S3 secret key (never the account-wide API token) | yes, in both environments; missing fails presigned URL signing closed |
| `BILLING_HANDOFF_URL` | absolute `https` browser handoff endpoint for SaaS subscription/top-up commands; required with `BILLING_GATEWAY_SECRET` for the subscription command/handoff routes and the tenant catalog read; operator-managed in the deployment secret store (never written or `null`-deleted by deploy workflows) | SaaS only; missing/invalid fails those routes closed with `503 billing_gateway_unconfigured` |
| `BILLING_GATEWAY_SECRET` | shared HMAC secret signing handoff payloads and verifying inbound `/api/billing/catalog` and `/api/billing/events` webhooks; operator-managed in the deployment secret store | Required for the inbound billing webhooks (with DB) and for the handoff/catalog routes; missing fails closed with `503 billing_gateway_unconfigured` |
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
  Worker → Settings, or `wrangler versions view <version-id> --config wrangler.local.jsonc`), and note that a
  plain var set from a dashboard does not survive the next deploy anyway.
- **Deployed level resolution.** Effective target level, workspace default, and
  `review.level.default` are covered by unit tests only; no live deployment
  receipt exists in this repository. The first live review after a deploy is
  the evidence.
