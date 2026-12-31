# Review-pipeline log emit inventory

Scope: every log emit point on the review pipeline in `src` and `packages/runner/src`. This is the companion of `docs/specs/architecture/ai-dense-review-logging.md` § Emit-point inventory: each emit point maps to exactly one durable event from that spec's catalog or to one live-tail-only exclusion from its closed set.

One row per log call, classified as the parser sees it (a multi-line call is one emit point; its `event:` key may sit on a later line). `path:line` is the line of the call's opening paren when the row was written; the files keep changing, so the line is a locator hint and the reason is the identifier — it names the function, the branch or the message.

## Reconciliation

The tables below are the authoritative emit-point inventory: one row per log call classified as the parser sees it (a multi-line call is one emit point; its `event:` key may sit on a later line), plus the catalog emit points that have no log call. `path:line` is a locator hint only — the files keep changing, so the reason (function, branch or message) is the identifier.

There is no hand-maintained call-count table here. The `rg` count forms (`.info(`, `.warn(`, `.error(`, `console.*` and the optional-call form `log?.info?.(`) mix optional-call sites, dependency-injected loggers (`deps.log?.()`), multi-line calls and wrapper helpers, so a copied per-file number drifts on every refactor without classifying a new fact. A file's row is added or updated in the same change that adds or moves its log call; the diff is the check, not a copied count.

Scope: `src/pipeline/consumer.ts`, `src/workflow/review.ts`, `src/pipeline/review-attempt*.ts`, `checks.ts`, `comment.ts`, `review-threads.ts`, `route-reconcile.ts`, the pipeline setting readers (`check-budgets-reader.ts`, `comment-claim-settings-reader.ts`, `concurrency-reader.ts`, `multi-push-settings-reader.ts`), `src/pipeline/preempt.ts`, the `src/worker` lanes (`handlers.ts`, `webhooks.ts`, `index.ts`, `check-reconcile.ts`, `lifecycle-reconcile.ts`, `sweep.ts`), the Worker-side proxy and signal lanes (`llm-proxy.ts`, `review-signals.ts`), and `packages/runner/src/**`. Files with no emit point today: `src/pipeline/comment.ts`, `src/pipeline/review-threads.ts` (present; no log call, no durable event), `packages/runner/src/models-synthesis.ts`, `packages/runner/src/seat-failover-probe.ts` and `packages/runner/src/token-usage.ts`. `src/workflow/` holds only `review.ts`; `src/worker/spa-dispatch.ts` is SPA and out of scope.

## Mapping rules

- **(a) durable event** — the fact this emit point carries is recorded by the catalog event named; the emit point writes that event. A data key or enum member a reason names is defined in the spec's § Event catalog. An (a) row at an early return is emitted at that return; it is never deferred to a closing event that cannot run.
- **(b) `lane-ops`** — lane run diagnostics; an attempt-scoped, non-durable run diagnostic whose concrete fact no catalog event records — a settings read that falls back; a cleanup failure whose durable counterpart records only the generic outcome (the plain-destroy error behind `sandbox_teardown` `result` `unproven`); or a cleanup whose durable fallback is the store's own TTL (a Credit reservation release the sweep will surrender); or a webhook-face refusal before a delivery key exists.
- **(b) `non-attempt`** — no in-scope emit point uses it; it covers the out-of-scope dashboard, admin, SPA, browser and smoke-entry logs.
- **(b) `duplicated-detail`** — free text at a point whose fact the same point already records as a durable event, or a logger sink/relay that carries no fact of its own.
- **(b) `runner-stderr-tail`** — a runner stderr line that is neither a milestone nor a deciding fact. The tail is best-effort and bounded: a line may be cut and is not guaranteed retained. A structured deciding line, or one of the three recognised plain-text seat lines, is collected into the evidence's `facts` and recorded as `runner_fact` by the sandbox observer; the other lines stay live-tail-only.
- **Execution emit points beyond the log calls** — `src/pipeline/review-attempt-execution.ts` emits catalog events through seven helpers (`emitCheckUpdate`, `emitStoreFault`, `emitPublicationRecorded`, `emitInputCapture`, `emitExecutionEvent`, `emitSettlementPath`, `emitReviewClassified`) and one batched writer (`recordInputRefusalAtomic`, which composes `inputRefusalStatement` with `requiredClassifiedEventStatement` and commits them in one `D1Like.batch`). They cover branches that have no log call, so they are a superset of the rows below for that file, which classify its log calls and emit sites. Every helper writes through the invocation's ordered execution queue, stamped by the attempt's shared clock; a fact written before the attempt id exists keeps wall time and is correlated by `delivery_key`. The batched writer is the exception: it does not use the queue, because its fact and the attempt's refusal carrier must land together.
- **Workflow boundary emit points** — `src/workflow/review.ts` writes `workflow_pre_return_checkpoint`, `workflow_platform_boundary_failed` and `workflow_settlement_unobserved` directly with one awaited `appendAttemptEvents` call each, not through the ordered trace queue: the instance may fail immediately after the callback returns. They are the three catalog rows without a log call in the last section; the error line `warnDiagnosticGap` writes is the refused-write fallback for `workflow_platform_boundary_failed` and `workflow_settlement_unobserved`, while a refused `workflow_pre_return_checkpoint` is stated only by a later boundary row.
- **Store warnings, outside the per-file tables** — `src/store/attempt-log-store.ts` writes two live-tail warnings. Both carry attempt-lifecycle facts and are durable first: `attempt_log_persist_failed` maps to (a) `side_store_fault` (`store` `attempt_log`, `op` `write`, redacted `detail` with counts and cause), and the warning is the supplemental fallback for when that durable write cannot succeed; `attempt_log_backfill_dropped` maps to (a) `log_budget_exhausted` (`cut` `backfill`, `limit` `512`, `events` the dropped count; the oldest excess row converted in place into the marker before the delete, keeping its `ts_ms` and `id`; a marker of its own, so it stays durable even after an event cut), and the warning is supplemental. `sandbox_output` has no `(a)` row here; its data-cut key list is `truncated_keys`, beside the stream's own boolean `truncated`.
- **Workflow-boundary warnings, rows in the last section** — `src/workflow/review.ts` writes two live-tail warnings on the log's `error_cause` field (`ConsumerLogFields` is closed), each carrying three counts: `attempt_log_truncated batches=<n> events=<n> bytes=<n>` when whole diagnostic batches are dropped to keep a `prepare` / `review` step result under its bound — durable as (a) `log_budget_exhausted` with `cut` `handoff`, `limit` `DIAGNOSTIC_TOTAL_MAX_BYTES`, `events` the dropped-event count plus `dropped_batches` and `dropped_bytes`, written by the `attempt-log` step before the retained batches; and `attempt_log_fallback batches=<n> events=<n> bytes=<n>` when no wrapper fits and the valid outcome is returned unchanged so the diagnostics are persisted out of band instead; its counts are the actual out-of-band volume and it is emitted before the best-effort write, so it is the only record if that write is lost. The fallback warning is live-tail-only transport metadata: it drops no attempt fact, because the batches it names are persisted out of band as their own durable events, and a failed out-of-band write is recorded by the existing durable `side_store_fault` (`store` `attempt_log`) path or its live-tail fallback. A catalog event that only said the fallback transport was used would duplicate the batch events without adding attempt evidence. A third error-channel line, `warnDiagnosticGap`, carries `workflow_diagnostic_gap` or `workflow_settlement_operator_owned`; it is the refused-write fallback for the boundary and owed-settlement events and is listed in the last section.

## Rows

### `src/pipeline/consumer.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/consumer.ts:243` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/pipeline/consumer.ts:244` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/pipeline/consumer.ts:245` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/pipeline/consumer.ts:274` | (a) `check_update_finished` | held-check relabel warning; `action` `queued_relabel`, `outcome` `failed`, source `consumer` (the emitter is `emitConsumerEvent`, which stamps `consumer`; the catalog's `consumer` row is the pair), `detail` the failure. The one confirmed success, which has no log call, writes `outcome` `ok` once |
| `src/pipeline/consumer.ts:278` | (a) `consumer_settings_degraded` | relay of the check budgets reader fallback; `setting` is `check_budgets` |
| `src/pipeline/consumer.ts:361` | (a) `side_store_fault` | comment-claim restoration failed. Not a drop: on the pre-retry call the handler goes on to drop, on the post-intent call it throws and the delivery stays unacked; `store` is `comment_claim`, `op` is `write` |
| `src/pipeline/consumer.ts:371` | (a) `consumer_guard_retry` | a held delivery schedules its delayed retry on the cap-only ladder `CAP_RETRY_DELAYS_SECONDS` (five rungs, every level) |
| `src/pipeline/consumer.ts:1652` | (a) `consumer_delivery_retry` | `processMessage` threw with a retryable queue attempt (`message.attempts < QUEUE_MAX_ATTEMPTS`); emitted before `message.retry({ delaySeconds: 15 })` with the attemptless delivery key, `handler` `process_message`, `delay_s` 15 and `delivery_attempt` |
| `src/pipeline/consumer.ts:380` | (a) `consumer_drop_decided` | pre-settlement: the handler decides to drop this held delivery; `cause` is `retries_exhausted` or `claim_restore_failed`. The drop itself is `consumer_delivery_dropped`, emitted only once the benign-duplicate check, the owed-intent write, the claim restore and the ack have actually completed |
| `src/pipeline/consumer.ts:396` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:410` | (a) `side_store_fault` | the owed-drop intent could not be recorded; the handler throws and the delivery stays unacked; `store` is `delivery_refusal`, `op` is `write` |
| `src/pipeline/consumer.ts:426` | (a) `side_store_fault` | dropped-delivery claim update failed after the ack; `store` is `idempotency_kv`, `op` is `write` |
| `src/pipeline/consumer.ts:453` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:705` | (a) `side_store_fault` | supersede KV read failed; the probe falls back to D1; `store` is `idempotency_kv`, `op` is `read` |
| `src/pipeline/consumer.ts:748` | (a) `side_store_fault` | rerun-claim read failed; the remaining rows are checked; `store` is `idempotency_kv`, `op` is `read` |
| `src/pipeline/consumer.ts:757` | (a) `side_store_fault` | the D1 supersede probe failed; the catch spans the `reviews` and `review_checks` queries and cannot say which, so the shared label is used; `store` is `supersede_probe`, `op` is `read` |
| `src/pipeline/consumer.ts:1094` | (a) `side_store_fault` | paused-claim KV write failed; `store` is `idempotency_kv`, `op` is `write` |
| `src/pipeline/consumer.ts:1158` | (a) `consumer_batch_halted` | the consumer settles a whole batch under one halt state, before the first delivery is settled; `halt` is the `HALT_SETTLEMENT` key |
| `src/pipeline/consumer.ts:1176` | (a) `consumer_halt_settle_failed` | this delivery's halted-batch settlement threw; it stays unacked for redelivery |
| `src/pipeline/consumer.ts:1238` | (b) `lane-ops` | batch-level maintenance diagnostic. Per delivery, two emit points without a log call: `consumer_guard_retry` with `reason` `maintenance` at `message.retry`, and `consumer_maintenance_settled` after an exhausted or non-retryable delivery settled and was acked. A settlement that throws leaves the delivery unacked and is `side_store_fault` (`:1271`) or `consumer_delivery_thrown` with `handler` `maintenance`, emitted before the throw in `deferMaintenanceBatch` |
| `src/pipeline/consumer.ts:1271` | (a) `side_store_fault` | the deferred delivery's failure row could not be inserted; the handler throws and the delivery stays unacked; `store` is `review_failures`, `op` is `write`. The throw itself is `consumer_delivery_thrown` with `handler` `maintenance` |
| `src/pipeline/consumer.ts:1291` | (a) `side_store_fault` | maintenance-deferred paused-claim KV write failed; `store` is `idempotency_kv`, `op` is `write` |
| `src/pipeline/consumer.ts:1455` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `routed`, `reason` `handoff_created`; written with the previous handoff's attempt id |
| `src/pipeline/consumer.ts:1467` | (a) `consumer_delivery_probe` | a replay of a recorded attempt bypasses the comment claim; the delivery goes on to admission. `probe` is `comment_claim_replay`. Intermediate, never a final outcome |
| `src/pipeline/consumer.ts:1487` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `ok`, `reason` `comment_claim_taken`; written with the `delivery_key` and a null attempt id |
| `src/pipeline/consumer.ts:1495` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `paused`, `reason` `paused`; written with the `delivery_key` and a null attempt id |
| `src/pipeline/consumer.ts:1509` | (a) `side_store_fault` | paused-claim KV write failed; `store` is `idempotency_kv`, `op` is `write` |
| `src/pipeline/consumer.ts:1532` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:1558` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `superseded`, `reason` `superseded`; written with the `delivery_key` and a null attempt id |
| `src/pipeline/consumer.ts:1571` | (a) `side_store_fault` | superseded-claim KV write failed; `store` is `idempotency_kv`, `op` is `write` |
| `src/pipeline/consumer.ts:1587` | (a) `consumer_settings_degraded` | operator default review level fell back; `setting` is `default_review_level` |
| `src/pipeline/consumer.ts:1600` | (a) `consumer_settings_degraded` | relay of the concurrency reader fallback (`readReviewConcurrency`); `setting` is `concurrency` |
| `src/pipeline/consumer.ts:1626` | (a) `consumer_settings_degraded` | relay of the attempt-cap reader fallback; `setting` is `attempt_cap` |
| `src/pipeline/consumer.ts:1664` | (a) `consumer_succession_probed` | a succession probe refused takeover; `evidence` carries it |
| `src/pipeline/consumer.ts:1681` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `guard-held`, `reason` the admission refusal's reason; written with the `delivery_key` and a null attempt id |
| `src/pipeline/consumer.ts:1699` | (a) `consumer_settings_degraded` | relay of the check budgets reader fallback; `setting` is `check_budgets` |
| `src/pipeline/consumer.ts:1728` | (a) `consumer_delivery_probe` | the live PR head could not be read; the delivery goes on and may start an attempt. `probe` is `live_head_unreadable` |
| `src/pipeline/consumer.ts:1742` | (a) `side_store_fault` | the D1 artifact store's idempotency lookup (`findByIdempotencyKey`, the `reviews` table) failed; the delivery continues on the checkout-keyed path; `store` is `reviews`, `op` is `read` |
| `src/pipeline/consumer.ts:1752` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `ok`, `reason` `already_reviewed`; written with the `delivery_key` and a null attempt id |
| `src/pipeline/consumer.ts:1762` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:1770` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `ok`, `reason` `publication_exists`; written with the `delivery_key` and a null attempt id |
| `src/pipeline/consumer.ts:1780` | (a) `consumer_delivery_probe` | after admission: the delivery is keyed on one head, the live head is another, the live head is reviewed. `probe` is `live_head_chosen`, `keyed_head_sha` and `live_head_sha` carry both |
| `src/pipeline/consumer.ts:1810` | (a) `consumer_delivery_finished` | the delivery ends at this return site: `kind` `routed`, `reason` `handoff_owned_elsewhere`; written with the owning handoff's attempt id |
| `src/pipeline/consumer.ts:1823` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:1867` | (a) `consumer_workflow_create` | instance create unconfirmed; `outcome` is `ambiguous` |
| `src/pipeline/consumer.ts:1892` | (a) `consumer_delivery_thrown` | the caught failure is rethrown, so the delivery ends by throw, not by a return; emitted before the throw with `error_code` and `detail` |
| `src/pipeline/consumer.ts:1926` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:1941` | (a) `side_store_fault` | final failed-claim KV write failed; `store` is `idempotency_kv`, `op` is `write` |
| `src/pipeline/consumer.ts:1952` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/consumer.ts:1963` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |

### `src/workflow/review.ts` — counted rows

| Emit point | Mapping | Reason |
|---|---|---|
| `src/workflow/review.ts:283` | (a) `workflow_successor_recorded` | a moved head's successor; `outcome` is `none`. Submitted on the attempt's ordered trace queue with the shared clock's stamp |
| `src/workflow/review.ts:299` | (a) `workflow_successor_recorded` | a moved head's successor; `outcome` is `enqueued`. Submitted on the attempt's ordered trace queue with the shared clock's stamp |
| `src/workflow/review.ts:305` | (a) `workflow_successor_recorded` | a moved head's successor; `outcome` is `owed`. Submitted on the attempt's ordered trace queue with the shared clock's stamp |

### `src/worker/handlers.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/handlers.ts:65` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/handlers.ts:66` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/handlers.ts:121` | (a) `side_store_fault` | abandonment read fault; read without a claim, D1 fallback; `store` is `idempotency_kv`, `op` is `read` |
| `src/worker/handlers.ts:151` | (a) `side_store_fault` | idempotency claim write fault; enqueued anyway, D1 fallback; `store` is `idempotency_kv`, `op` is `write` |
| `src/worker/handlers.ts:166` | (a) `webhook_prepare_failed` | a before-enqueue step failed and the delivery goes on; `step` is its `onFailure` label. Its own event, because a later queue-send throw means `webhook_enqueued` never runs |
| `src/worker/handlers.ts:307` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/worker/handlers.ts:313` | (a) `webhook_delivery_refused` | the webhook face does not enqueue; `outcome` and `reason` carry this line |
| `src/worker/handlers.ts:376` | (a) `webhook_delivery_refused` | the webhook face does not enqueue; `outcome` and `reason` carry this line |
| `src/worker/handlers.ts:383` | (a) `webhook_delivery_refused` | the webhook face does not enqueue; `outcome` and `reason` carry this line |
| `src/worker/handlers.ts:398` | (a) `webhook_delivery_refused` | the webhook face does not enqueue; `outcome` and `reason` carry this line |
| `src/worker/handlers.ts:438` | (a) `webhook_delivery_refused` | the webhook face does not enqueue; `outcome` and `reason` carry this line |
| `src/worker/handlers.ts:470` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/worker/handlers.ts:474` | (a) `webhook_delivery_refused` | the webhook face does not enqueue; `outcome` and `reason` carry this line |
| `src/worker/handlers.ts:707` | (a) `webhook_enqueued` | the delivery is enqueued. The event itself is submitted after `PrReviewCoordinator.ingestPush` succeeds (or after `REVIEW_QUEUE.send` succeeds without the `PR_COORDINATOR` binding), before the idempotency claim, with the send-submission timestamp; this log line comes after that claim. `coordinator_generation` is present only on the Coordinator path |

### `src/worker/webhooks.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/webhooks.ts:185` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/webhooks.ts:235` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/webhooks.ts:406` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/webhooks.ts:413` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/webhooks.ts:427` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/webhooks.ts:680` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |

### `src/worker/index.ts` — counted rows

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/index.ts:254` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:258` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:441` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:672` | (a) `webhook_delivery_refused` | a classified job is refused by the route gate before enqueue; `outcome` `skipped`, `reason` the gate reason, `gate_degraded` `true` (warn branch), `delivery_outcome` the webhook face's own outcome for the delivery. One log line, two branches: `:672` when the gate read degraded, `:673` otherwise |
| `src/worker/index.ts:673` | (a) `webhook_delivery_refused` | a classified job is refused by the route gate before enqueue; `outcome` `skipped`, `reason` the gate reason, `gate_degraded` `false` (info branch), `delivery_outcome` the webhook face's own outcome for the delivery; same line as `:672` |
| `src/worker/index.ts:1050` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1125` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1153` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1172` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1185` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1194` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1205` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |
| `src/worker/index.ts:1222` | (b) `lane-ops` | the lane's own run diagnostics or a webhook-face refusal before a delivery key exists |

### `src/pipeline/review-attempt.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/review-attempt.ts:1287` | (a) `runner_document_read` | post-runner applied-model document; `document` `applied_model`, `status` is the bounded read's own failure (`overflow` or `unreadable`), `detail` the bounded redacted read message. The applied model itself is recorded by a clean applied-model read, which has no log row: the same event with `status` `read` and `applied_provider` set. `runner_result` never carries it |
| `src/pipeline/review-attempt.ts:1296` | (a) `runner_document_read` | post-runner applied-model document; `document` is `applied_model`, `status` and `detail` carry the outcome. The applied model itself is recorded by a clean applied-model read, which has no log row: the same event with `status` `read` and `applied_provider` set. `runner_result` never carries it |
| `src/pipeline/review-attempt.ts:1301` | (a) `runner_document_read` | post-runner applied-model document; `document` is `applied_model`, `status` and `detail` carry the outcome. The applied model itself is recorded by a clean applied-model read, which has no log row: the same event with `status` `read` and `applied_provider` set. `runner_result` never carries it |
| `src/pipeline/review-attempt.ts:1309` | (a) `runner_document_read` | post-runner applied-model document; `document` is `applied_model`, `status` and `detail` carry the outcome. The applied model itself is recorded by a clean applied-model read, which has no log row: the same event with `status` `read` and `applied_provider` set. `runner_result` never carries it |
| `src/pipeline/review-attempt.ts:1317` | (a) `runner_document_read` | post-runner applied-model document; `document` is `applied_model`, `status` and `detail` carry the outcome. The applied model itself is recorded by a clean applied-model read, which has no log row: the same event with `status` `read` and `applied_provider` set. `runner_result` never carries it |
| `src/pipeline/review-attempt.ts:1343` | (a) `runner_token_usage` | the token-usage document read threw; `status` `read_failed`, `detail` the bounded redacted error |
| `src/pipeline/review-attempt.ts:1351` | (a) `runner_token_usage` | post-runner token-usage document; `status` is the bounded read's own failure (`overflow` or `unreadable`), `detail` the bounded redacted read message |
| `src/pipeline/review-attempt.ts:1360` | (a) `runner_token_usage` | post-runner token-usage document; `status` and `detail` carry the outcome |
| `src/pipeline/review-attempt.ts:1365` | (a) `runner_token_usage` | post-runner token-usage document; `status` and `detail` carry the outcome |
| `src/pipeline/review-attempt.ts:1372` | (a) `runner_token_usage` | post-runner token-usage document; `status` and `detail` carry the outcome |
| `src/pipeline/review-attempt.ts:1391` | (a) `runner_document_read` | post-runner report document; `document` `report`, `status` is the bounded read's own failure (`overflow`, `unreadable` or `absent`), `detail` the bounded redacted read message |
| `src/pipeline/review-attempt.ts:1398` | (a) `runner_document_read` | post-runner report document; `document` is `report` |
| `src/pipeline/review-attempt.ts:1405` | (a) `runner_document_read` | post-runner report document; `document` is `report` |
| `src/pipeline/review-attempt.ts:1412` | (a) `runner_document_read` | post-runner report document; `document` is `report` |
| `src/pipeline/review-attempt.ts:1419` | (a) `runner_document_read` | post-runner report document; `document` is `report` |
| `src/pipeline/review-attempt.ts:1596` | (a) `workflow_credential_pool` | one provider pool accepted; `state` `accepted`, `provider`, `key_source`, `key_count` |
| `src/pipeline/review-attempt.ts:1608` | (a) `workflow_credential_pool` | one provider pool skipped off the allowlist; `state` `dropped`, `provider` |
| `src/pipeline/review-attempt.ts:1621` | (a) `workflow_credential_pool` | one custom provider pool is empty; `state` `empty`, `key_source` `custom` |
| `src/pipeline/review-attempt.ts:1629` | (a) `workflow_credentials_assembled` | the whole credential payload, once after assembly; `config_source`, `app_key_count`, `custom_count`, `model_chain` |
| `src/pipeline/review-attempt.ts:1864` | (b) `duplicated-detail` | free text whose fact the same point records as `sandbox_command_finished` |
| `src/pipeline/review-attempt.ts:2169` | (a) `workflow_step_failed` | the paid step is not taken; `detail` carries the launch fault |
| `src/pipeline/review-attempt.ts:2208` | (b) `duplicated-detail` | free text for a recovered paid reply: `log.info` on the attempt fields plus `exit_code`, message `paid exec reply lost — the same attempt's process evidence answered`. The durable facts are the `sandbox_process_observed` probe (`state` `exited`) recorded by the observer and the persisted launch result; live-tail only. The result read is recorded as its redacted representation, so the launch nonce is never event content |
| `src/pipeline/review-attempt.ts:2306` | (a) `workflow_step_failed` | the paid step is not taken; `detail` carries the launch fault |
| `src/pipeline/review-attempt.ts:2381` | (b) `duplicated-detail` | free text whose fact the same point records as `sandbox_command_finished` |
| `src/pipeline/review-attempt.ts:2411` | (b) `duplicated-detail` | free text whose fact the same point records as `sandbox_command_finished` |
| `src/pipeline/review-attempt.ts:2489` | (a) `side_store_fault` | launch completion write failed; the result is not confirmed durable |

### `src/pipeline/review-attempt-execution.ts` — table rows

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/review-attempt-execution.ts:461` | (a) `check_update_finished` | check skip settlement; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:484` | (a) `check_update_finished` | check skip settlement; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:488` | (a) `check_update_finished` | check skip settlement; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:504` | (a) `side_store_fault` | `settleAttemptIfDischarged` write failed; the attempt stays unsettled in the duration report; `store` is `attempt_settlement`, `op` is `write` |
| `src/pipeline/review-attempt-execution.ts:792` | (a) `workflow_input_capture` | report context capture; `input` is `report_context` |
| `src/pipeline/review-attempt-execution.ts:804` | (a) `workflow_input_capture` | report context capture; `input` is `report_context` |
| `src/pipeline/review-attempt-execution.ts:982` | (b) `lane-ops` | the trigger-budget settings read reports an issue, so the documented defaults are used while re-arming a publication trigger; `event` is the live-tail label `review_trigger_budget_degraded` and the re-arm outcome is recorded separately, so no catalog event carries this line |
| `src/pipeline/review-attempt-execution.ts:989` | (b) `lane-ops` | the trigger-budget settings read failed and the documented defaults are used; `event` `review_trigger_budget_degraded` is a live-tail label, and the re-arm result is durable separately |
| `src/pipeline/review-attempt-execution.ts:1052` | (b) `duplicated-detail` | free text in the publication handoff: the named owed Check records another target (or has no reliable trigger head), so this delivery does not re-arm; the handoff point already records `workflow_review_classified` (`class` `publication_exists`) and the owed row is the durable store fact, so this line is live-tail only |
| `src/pipeline/review-attempt-execution.ts:1092` | (a) `workflow_review_classified` | the explicit trigger's re-arm did not commit; the same branch records the outcome through `emitReviewClassified` (`class` is the re-arm's `triggerClass`), and the message repeats the recorded obligation |
| `src/pipeline/review-attempt-execution.ts:1097` | (a) `workflow_review_classified` | the explicit trigger's re-arm answered `armed` (or another kind); `emitReviewClassified` in the same branch records the class, and the message adds that no paid review starts and a send still needs absence evidence |
| `src/pipeline/review-attempt-execution.ts:1235` | (b) `duplicated-detail` | free text immediately after `recordCheckRecoveryOwed` persisted the obligation, so the owed row (trigger id and cause) is the durable fact; this line is the live-tail echo and no catalog event carries it |
| `src/pipeline/review-attempt-execution.ts:1675` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:1714` | (a) `side_store_fault` | the unbound-thread read failed; binding is left to a later round; `store` is `review_threads`, `op` is `read` |
| `src/pipeline/review-attempt-execution.ts:1724` | (a) `side_store_fault` | the `review_threads` rotation-stamp UPDATE failed; a failed write, not a deferred binding; `store` is `review_threads`, `op` is `write` |
| `src/pipeline/review-attempt-execution.ts:1733` | (a) `workflow_input_capture` | thread binding; `input` is `thread_binding`, `fallback` is `later_round` |
| `src/pipeline/review-attempt-execution.ts:1744` | (a) `workflow_input_capture` | thread binding; `input` is `thread_binding`, `fallback` is `later_round` |
| `src/pipeline/review-attempt-execution.ts:1751` | (a) `workflow_input_capture` | thread binding; `input` is `thread_binding`, `fallback` is `later_round` |
| `src/pipeline/review-attempt-execution.ts:1986` | (a) `consumer_settings_degraded` | a runtime-setting reader fell back inside the review step; `setting` is `seat` (source `workflow`) |
| `src/pipeline/review-attempt-execution.ts:2100` | (a) `check_update_finished` | check abandon; `action` is `abandon` |
| `src/pipeline/review-attempt-execution.ts:2106` | (a) `check_update_finished` | check abandon; `action` is `abandon` |
| `src/pipeline/review-attempt-execution.ts:2114` | (a) `check_update_finished` | check abandon; `action` is `abandon` |
| `src/pipeline/review-attempt-execution.ts:2177` | (a) `check_update_finished` | late terminalize rejection, after the budget was already recorded at `:2193`; `action` `terminalize`, `outcome` `failed`, `detail` the late error. A new fact, not a copy |
| `src/pipeline/review-attempt-execution.ts:2193` | (a) `check_update_finished` | check terminalize; `action` is `terminalize` |
| `src/pipeline/review-attempt-execution.ts:2215` | (a) `check_update_finished` | check terminalize; `action` is `terminalize` |
| `src/pipeline/review-attempt-execution.ts:2249` | (a) `check_update_finished` | check in-progress write; `action` is `in_progress` |
| `src/pipeline/review-attempt-execution.ts:2318` | (a) `check_update_finished` | check begin; `action` is `begin` |
| `src/pipeline/review-attempt-execution.ts:2352` | (a) `side_store_fault` | the idempotency KV read faulted, so the done-state check falls back to the D1 backstop; `store` is `idempotency_kv`, `op` is `read` |
| `src/pipeline/review-attempt-execution.ts:2363` | (a) `check_update_finished` | check settlement claim; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:2463` | (a) `check_update_finished` | check settlement claim; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:2471` | (a) `check_update_finished` | check settlement claim; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:2534` | (a) `workflow_review_classified` | the review step names why no paid review runs or the head moved |
| `src/pipeline/review-attempt-execution.ts:2563` | (a) `check_update_finished` | check settlement claim; `action` is `settle` |
| `src/pipeline/review-attempt-execution.ts:3086` | (a) `workflow_review_classified` | the claimed Check belongs to another head than the checkout: an intermediate decision, logged before `check.abandon` runs. `class` `check_superseded`, `claimed_head_sha`, `checked_out_head_sha`. The abandon result is `check_update_finished` `abandon`, emitted only after the call returns |
| `src/pipeline/review-attempt-execution.ts:3096` | (a) `check_update_finished` | the supersede handoff failed and the review goes on with no Check; `action` `abandon`, `outcome` `failed`, `detail` the release failure |
| `src/pipeline/review-attempt-execution.ts:3104` | (a) `workflow_review_classified` | the review step names why no paid review runs or the head moved |
| `src/pipeline/review-attempt-execution.ts:3111` | (a) `workflow_review_classified` | the review step names why no paid review runs or the head moved |
| `src/pipeline/review-attempt-execution.ts:3118` | (a) `workflow_review_classified` | the review step names why no paid review runs or the head moved |
| `src/pipeline/review-attempt-execution.ts:3140` | (a) `check_update_finished` | check abandon; `action` is `abandon` |
| `src/pipeline/review-attempt-execution.ts:3158` | (a) `check_update_finished` | check abandon; `action` is `abandon` |
| `src/pipeline/review-attempt-execution.ts:3165` | (a) `check_update_finished` | check abandon; `action` is `abandon` |
| `src/pipeline/review-attempt-execution.ts:3212` | (a) `workflow_usage_applied` | usage row applied or not; `applied` and `reason` carry this line |
| `src/pipeline/review-attempt-execution.ts:3223` | (a) `workflow_usage_applied` | usage row applied or not; `applied` and `reason` carry this line |
| `src/pipeline/review-attempt-execution.ts:3249` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:3258` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3263` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3275` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3283` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3296` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3305` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3312` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3317` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3325` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3357` | (a) `workflow_input_capture` | oversized-diff fallback declined, and the step throws; `input` `diff`, `fallback` `declined`, `step` and `reason` the capture's actual `captured.step` and `captured.reason`. The throw itself is `workflow_step_failed` |
| `src/pipeline/review-attempt-execution.ts:3372` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3395` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3406` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3430` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3465` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3476` | (a) `consumer_settings_degraded` | a runtime-setting reader fell back inside the review step; `setting` is `recheck_assignment` (source `workflow`) |
| `src/pipeline/review-attempt-execution.ts:3572` | (a) `workflow_review_classified` | the recheck assignment does not fit; the paid review still runs without it. `class` `recheck_no_fit`, `assignment_max_bytes`, `required_bytes` |
| `src/pipeline/review-attempt-execution.ts:3654` | (a) `workflow_review_classified` | the review step names why no paid review runs |
| `src/pipeline/review-attempt-execution.ts:3660` | (a) `workflow_review_classified` | the review step names why no paid review runs |
| `src/pipeline/review-attempt-execution.ts:3669` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3679` | (a) `workflow_input_capture` | a prepare-phase input falls back or is captured unreadable |
| `src/pipeline/review-attempt-execution.ts:3938` | (b) `lane-ops` | the Credit reservation release failed while a prepare reservation was being surrendered; the sweep's TTL is the durable fallback and no catalog event carries the release fault, so this is the invocation's own cleanup diagnostic |
| `src/pipeline/review-attempt-execution.ts:3985` | (b) `lane-ops` | the prepare path's unconsumed Credit reservation could not be released; only an `active` hold is flipped and the sweep's TTL is the durable fallback, so no catalog event carries the release fault and this is the invocation's own cleanup diagnostic |
| `src/pipeline/review-attempt-execution.ts:4201` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4236` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4264` | (a) `workflow_review_degraded` | the review result is degraded; `reason` `settlement_started`, `data.phase` `settlement-owned` while the envelope `phase` stays `collect`, `detail` carries this line |
| `src/pipeline/review-attempt-execution.ts:4291` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4295` | (a) `workflow_review_degraded` | the review result is degraded; `reason` `schema_invalid`, `diagnostic` the validation text, `data.phase` the degraded publication's phase (`confirmed`, `unknown`, `settlement-owned` or `failed`) while the envelope `phase` stays `collect`, `detail` this line |
| `src/pipeline/review-attempt-execution.ts:4310` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4322` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4500` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4507` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4578` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4585` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4622` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4655` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4657` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4667` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4670` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4696` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4699` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4712` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4728` | (a) `workflow_publication_recorded` | lifecycle apply threw after a confirmed publication; `surface` `overall`, `outcome` `apply_failed`, `detail` the redacted cause. `:4731` then records `apply_pending` |
| `src/pipeline/review-attempt-execution.ts:4731` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4756` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4767` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4773` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4791` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4795` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4803` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4813` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4845` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4853` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4869` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4876` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4889` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4895` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4902` | (a) `workflow_publication_recorded` | an inline resolution attempt failed; `surface` `inline_resolve`, `outcome` `resolve_failed`, `detail` the error. The catch covers more than storage (parse, discovery, remote resolve), so it is not a store fault |
| `src/pipeline/review-attempt-execution.ts:4910` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4925` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:4954` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:4960` | (a) `workflow_publication_recorded` | the publish step's result for one surface; `surface`, `outcome` and `detail` carry this line |
| `src/pipeline/review-attempt-execution.ts:5056` | (a) `side_store_fault` | settle-once mark write failed; a replay will settle again; `store` is `attempt_settlement`, `op` is `write` |
| `src/pipeline/review-attempt-execution.ts:5102` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `unresolved`, `error_code` and `detail` from this line (sealed secrets unopenable) |
| `src/pipeline/review-attempt-execution.ts:5124` | (a) `side_store_fault` | the catch spans the `attemptFailureStoryExists` read and the `recordAttemptObservation` write and cannot say which threw; the sealed set's unknown-outcome path, the attempt stays unknown; `store` is `attempt_observation`, `op` is `mixed` |
| `src/pipeline/review-attempt-execution.ts:5206` | (a) `side_store_fault` | the catch spans the `attemptFailureStoryExists` read and the `recordAttemptObservation` write and cannot say which threw; the unknown-outcome observation may not be recorded; `store` is `attempt_observation`, `op` is `mixed` |
| `src/pipeline/review-attempt-execution.ts:5217` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `unobservable`, `error_code` and `detail` from this line |
| `src/pipeline/review-attempt-execution.ts:5258` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:5293` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` `stop_unrecorded`, `reason` `no_handoff_or_already_recorded`: this branch runs after `establishStopAssociation` succeeded, and `recordKnownStop` returned false, which means no handoff row or a stop already recorded. The class asserts a missing association only for `no_check_pair` (`:5299`) |
| `src/pipeline/review-attempt-execution.ts:5299` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` `stop_unrecorded`, `reason` `no_check_pair`: this attempt owns no Check row and has no frozen Check pair to attribute the stop to |
| `src/pipeline/review-attempt-execution.ts:5305` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `budget_exhausted`, `budget_outcome` and `error_code` from this line. Later writes can still change the returned `kind`, which `workflow_settlement_finished` records at the return |
| `src/pipeline/review-attempt-execution.ts:5341` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:5347` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `unresolved`, `error_code` and `detail` from this line |
| `src/pipeline/review-attempt-execution.ts:5374` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `unresolved`, `error_code` and `detail` from this line |
| `src/pipeline/review-attempt-execution.ts:5393` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `failed`, `error_code` and `detail` from this line. Later writes can still change the returned `kind` |
| `src/pipeline/review-attempt-execution.ts:5435` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:5441` | (a) `workflow_settlement_path` | inside `settleAttemptFailure`, before the return; `class` is `unresolved`, `error_code` and `detail` from this line |
| `src/pipeline/review-attempt-execution.ts:5492` | (b) `duplicated-detail` | free text when another host owns this attempt's adoption fence: collection hands off without publishing or concluding, and the `collect` step's `workflow_settlement_unobserved` states the owed disposition with its owner (`adoption-lane`). The line names the fact the durable row already carries |
| `src/pipeline/review-attempt-execution.ts:5494` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:5573` | (a) `sandbox_teardown` | teardown left the container unproven; `result` is `unproven` |
| `src/pipeline/review-attempt-execution.ts:5587` | (a) `sandbox_teardown` | teardown left the container unproven; `result` is `unproven` |
| `src/pipeline/review-attempt-execution.ts:5599` | (a) `sandbox_teardown` | teardown left the container unproven; `result` is `unproven` |
| `src/pipeline/review-attempt-execution.ts:5614` | (a) `side_store_fault` | a best-effort store read or write beside the delivery/attempt faulted; the fact decides later redelivery or recovery behaviour |
| `src/pipeline/review-attempt-execution.ts:6605` | (b) `duplicated-detail` | free text immediately after the owed-Check row was recorded for an accepted trigger that resolved no head (`cause` `head-unresolved`); the owed row is the durable fact and this line is the live-tail echo |
| `src/pipeline/review-attempt-execution.ts:6646` | (b) `duplicated-detail` | free text while resolving an existing owed row: the row records another target, so this delivery neither re-arms nor resolves it; the durable fact is the owed row itself and the caller records the outcome it takes |
| `src/pipeline/review-attempt-execution.ts:7002` | (b) `duplicated-detail` | free text in the persisted-adoption lane: the stage the persisted result could not reach, and whether the sealed set was openable, are live-tail only — when it cannot be opened no derived text is written either. The `settle-failure` step states the owed disposition as `workflow_settlement_unobserved` with its owner (`publication-recovery` or `operator`) |
| `src/pipeline/review-attempt-execution.ts:7231` | (b) `lane-ops` | the terminal cleanup's Credit reservation release failed; the sweep's TTL is the durable fallback and the `sandbox_teardown` event records only the disposition, so this line is the invocation's own diagnostic |
| `src/pipeline/review-attempt-execution.ts:7297` | (a) `sandbox_teardown` | free text for an unproven stop: `deps.log.warn` on the attempt fields plus `sandbox_id` and `event` `sandbox_teardown_unproven`, message `sandbox stop unproven: the final observation is <state> (<reason>) — capacity held, nothing released`. The same cleanup writes the `sandbox_teardown` event, whose fields are `result` `unproven`, `process_state`, `stop_reason` and `observation_complete` |
| `src/pipeline/review-attempt-execution.ts:7319` | (b) `lane-ops` | the warning carries the concrete plain-destroy failure (the `reviewAttemptSandbox`/`destroy()` error), which is live-tail only; the later `sandbox_teardown` event records only the generic `result` `unproven` disposition — also produced where no destroy is attempted — so durable evidence cannot attribute the failure to this branch |

### `src/pipeline/checks.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/checks.ts:629` | (b) `duplicated-detail` | free text whose fact the same point records as `check_update_finished` |
| `src/pipeline/checks.ts:633` | (b) `duplicated-detail` | free text whose fact the same point records as `check_update_finished` |
| `src/pipeline/checks.ts:707` | (b) `duplicated-detail` | free text whose fact the same point records as `check_update_finished` |
| `src/pipeline/checks.ts:712` | (b) `duplicated-detail` | free text whose fact the same point records as `check_update_finished` |

### `src/pipeline/check-budgets-reader.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/check-budgets-reader.ts:35` | (a) `consumer_settings_degraded` | check budgets reader fell back |

### `src/pipeline/comment-claim-settings-reader.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/comment-claim-settings-reader.ts:39` | (b) `lane-ops` | its only production caller is the scheduled sweep (`sweep.ts`); a lane-level settings degradation with no delivery or attempt identity |

### `src/pipeline/concurrency-reader.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/concurrency-reader.ts:41` | (a) `consumer_settings_degraded` | concurrency reader fell back |

### `src/worker/check-reconcile.ts` — counted rows

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/check-reconcile.ts:90` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/check-reconcile.ts:91` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/check-reconcile.ts:282` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:289` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:293` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:326` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:338` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:342` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:404` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:424` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:434` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:532` | (a) `check_recovery_finished` | a terminal correction is reopened for its publication's confirmed outcome; `outcome` `correction_reopened`. No remote write has happened at this point |
| `src/worker/check-reconcile.ts:601` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:640` | (a) `check_recovery_finished` | early return: the correction is parked and dropped on a generation mismatch; `outcome` is `correction_dropped` |
| `src/worker/check-reconcile.ts:663` | (a) `check_recovery_finished` | early return: correction evidence unreadable, claim released; `outcome` is `correction_held` |
| `src/worker/check-reconcile.ts:684` | (b) `duplicated-detail` | free text whose fact the helper's `:1275` row already records as `check_recovery_finished` `stop_unreadable` |
| `src/worker/check-reconcile.ts:700` | (a) `check_recovery_finished` | early return: a dispatched correction is dropped and read back; `outcome` is `correction_dropped` |
| `src/worker/check-reconcile.ts:715` | (a) `check_recovery_finished` | an owed correction is re-decided in place before anything is sent; `outcome` is `correction_replaced`, `owed_desired` the old value, `desired` the new. Emitted here, because the later returns (`:735-778`, `:793-799`) can end the pass without recording the replacement |
| `src/worker/check-reconcile.ts:725` | (a) `check_recovery_finished` | proof is absent past the deadline; `outcome` `unconfirmed`, `detail` the deadline cause. Emitted at this point: the pass continues and later returns need not record it |
| `src/worker/check-reconcile.ts:830` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:848` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:854` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:910` | (a) `check_recovery_finished` | the remote Check carries a conclusion this row must replace; `outcome` `correction_remote_replacement_planned`, `observed` the remote conclusion, `desired` the row's persisted frozen intent (`frozen.desired`), not a proof-derived value. A plan, not a completed update |
| `src/worker/check-reconcile.ts:928` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:946` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:1034` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:1037` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:1059` | (a) `check_recovery_finished` | one Check row's recovery pass ends here; `outcome`, `desired` and `observed` carry this line |
| `src/worker/check-reconcile.ts:1106` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:1142` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/check-reconcile.ts:1275` | (a) `check_recovery_finished` | the recorded stop evidence could not be read; `outcome` `stop_unreadable`, `detail` the read error. Emitted in the helper, so both callers get it |

### `src/worker/lifecycle-reconcile.ts` — counted rows

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/lifecycle-reconcile.ts:210` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/lifecycle-reconcile.ts:211` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/lifecycle-reconcile.ts:286` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:293` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:336` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:351` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:355` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:384` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:406` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/lifecycle-reconcile.ts:527` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:534` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:544` | (a) `reconcile_publication_finished` | line-comment ID capture failed after a readback discovery; `lane` is `line`, `outcome` is `capture_failed`. Emitted here: the pass continues and its later discovery event does not carry the failure |
| `src/worker/lifecycle-reconcile.ts:556` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:571` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:587` | (a) `reconcile_publication_finished` | line-comment ID capture failed after a send; `lane` is `line`, `outcome` is `capture_failed`. Emitted here: the pass continues and its later send event does not carry the failure |
| `src/worker/lifecycle-reconcile.ts:595` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:618` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:700` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:719` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:787` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:793` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:802` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:814` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |
| `src/worker/lifecycle-reconcile.ts:820` | (a) `reconcile_publication_finished` | the recovery pass ends with one publication or thread line; `lane`, `outcome` and `detail` carry this line |

### `src/worker/sweep.ts` — counted rows

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/sweep.ts:191` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/sweep.ts:192` | (b) `duplicated-detail` | logger sink or relay: carries no fact of its own; the caller's row classifies |
| `src/worker/sweep.ts:261` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:269` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:295` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:323` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:343` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:346` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:357` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:360` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:370` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:384` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:432` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:438` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:465` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:476` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:482` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:533` | (b) `lane-ops` | the lane's own run diagnostics |
| `src/worker/sweep.ts:570` | (b) `lane-ops` | the lane's own run diagnostics |

### `src/pipeline/sandbox.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/sandbox.ts:255` | (b) `duplicated-detail` | free text whose fact the same point records as `sandbox_command_finished` |
| `src/pipeline/sandbox.ts:740` | (a) `runner_milestone` | the streamed paid exec's line logger, conditional per caller: a `runner_progress` or `runner_heartbeat` line is `runner_milestone`; `runner_exec_lost` is `sandbox_command_finished` (`result` `reply_lost`); a cap or redaction-drop notice is collected into the evidence's `notices` and emitted by the observer as `sandbox_stream_notice`; a structured or recognised plain-text deciding line is collected into `facts` and emitted as `runner_fact`; any other stderr line is (b) `runner-stderr-tail`. The evidence also carries `stdout_kept_bytes` / `stderr_kept_bytes` (raw stream coverage behind `sandbox_output.bytes_kept`), and a drop on an unterminated line is collected into `notices` when the tail is assembled, so it reaches `sandbox_stream_notice` on the timeout and stream-failure paths too. One unconditional event does not cover this point |

### `packages/runner/src/recheck.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `packages/runner/src/recheck.ts:383` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `recheck_skipped`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/recheck.ts:392` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `recheck_skipped`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/recheck.ts:396` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `recheck_fitted`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/recheck.ts:421` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `recheck_seat_aborted`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/recheck.ts:434` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `recheck_seat_failed`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/recheck.ts:440` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `recheck_seat_failed`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |

### `packages/runner/src/report.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `packages/runner/src/report.ts:185` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_seat_aborted`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/report.ts:191` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_skipped`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/report.ts:227` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_seat_aborted`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/report.ts:233` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_seat_failed`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/report.ts:246` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_seat_aborted`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/report.ts:250` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_seat_failed`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/report.ts:265` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_seat_failed`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |

### `packages/runner/src/runner.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `packages/runner/src/runner.ts:553` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `credential_pool`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runner.ts:641` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:674` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:775` | (a) `runner_milestone` | default emitter of the runner heartbeat line |
| `packages/runner/src/runner.ts:808` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `fatal`: the structured `runner_fatal` line (`kind` `uncaught_exception` or `unhandled_rejection`), converted to `fatal` before the closed-set check with `kind` kept in `line`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runner.ts:841` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:845` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:858` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:870` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:889` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `custom_provider_collision`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runner.ts:902` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:925` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:935` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:947` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:965` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:978` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:986` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:999` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:1004` | (a) `runner_result` | the review envelope written to stdout is the paid result. The stdout tail is bounded and may lose its prefix, so the observer records the parsed result as `runner_result` (`result_kind` `review_envelope`); not a milestone |
| `packages/runner/src/runner.ts:1010` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:1017` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:1030` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:1036` | (a) `runner_result` | the budget-exhausted signal written to stdout is the paid result; `runner_result` with `result_kind` `budget_exhausted_signal`. The stdout tail alone may lose it |
| `packages/runner/src/runner.ts:1044` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:1053` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runner.ts:1055` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |

### `packages/runner/src/runtime-omp.ts`

| Emit point | Mapping | Reason |
|---|---|---|
| `packages/runner/src/runtime-omp.ts:104` | (a) `runner_milestone` | a `review_stage` / `review_progress` milestone line |
| `packages/runner/src/runtime-omp.ts:205` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `report_skipped`: a structured stderr JSON line carrying `event`. The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runtime-omp.ts:622` | (a) `runner_milestone` | a `review_stage` / `review_progress` milestone line |
| `packages/runner/src/runtime-omp.ts:750` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runtime-omp.ts:1226` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runtime-omp.ts:1292` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runtime-omp.ts:1389` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |
| `packages/runner/src/runtime-omp.ts:1637` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `seat_stopped`: plain text, recognised by its exact line prefix (`review seat <id> stopped by cap`, `review seat <id> lost beside`, `review failed: no usable seat output`). The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runtime-omp.ts:1640` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `seat_lost`: plain text, recognised by its exact line prefix (`review seat <id> stopped by cap`, `review seat <id> lost beside`, `review failed: no usable seat output`). The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runtime-omp.ts:1654` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `no_usable_seat`: plain text, recognised by its exact line prefix (`review seat <id> stopped by cap`, `review seat <id> lost beside`, `review failed: no usable seat output`). The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runtime-omp.ts:1666` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `seat_stopped`: plain text, recognised by its exact line prefix (`review seat <id> stopped by cap`, `review seat <id> lost beside`, `review failed: no usable seat output`). The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runtime-omp.ts:1669` | (a) `runner_fact` | a runner fact that decides the paid result, `fact` `seat_lost`: plain text, recognised by its exact line prefix (`review seat <id> stopped by cap`, `review seat <id> lost beside`, `review failed: no usable seat output`). The Durable Object collects it into the evidence's bounded `facts` list and the observer emits it; the stderr tail alone is not relied on |
| `packages/runner/src/runtime-omp.ts:1738` | (b) `runner-stderr-tail` | runner stderr line that is neither a milestone nor a deciding fact. Best-effort bounded tail: it may be cut and is not guaranteed retained |


## Files whose emit points are listed here

### `src/worker/llm-proxy.ts` — 3 optional-call (`deps.log?.()`) sites and 1 catalog emit point

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/llm-proxy.ts:820` | (b) `lane-ops` | `proxy_call_ledger_failed`: a `proxy_call_ledger` insert faulted; diagnostic only, never changes the proxy response. The attempt's own outcome is the durable `proxy_key_attempt` event |
| `src/worker/llm-proxy.ts:869` | (b) `lane-ops` | `logBillingFailure` in `ensureSegmentCharged`: `proxy_segment_billing_failed`, `proxy_credit_hold_release_failed`, `proxy_segment_billing_unproven` and `proxy_segment_billing_unproven_error`; diagnostic only, the typed response (`402 billing_refused` / `503 billing_unavailable`) already carries the outcome |
| `src/worker/llm-proxy.ts:978` | (b) `lane-ops` | `logProxyFailure`: `cooldown_read_failed` or `cooldown_write_failed`; the cooldown read degrades to "no active cooldown" and a write failure leaves the response path unchanged |
| `src/worker/llm-proxy.ts:1009` | (a) `proxy_key_attempt` | `emitProxyKeyAttempt`, no log call: one best-effort attempt event with `source: "proxy"`, `phase` `review`, `stage` `sandbox` and the `ProxyAttemptData` fields (`key_id`, `key_index`, `key_attempt`, `pool_size`, `status`, `reason`, `first_byte_forwarded`, `will_retry`, `cooldown_until_ms`, `fallback_reserve_remaining_ms`, `scrubbed`, optional `cooldown_write_failed`) plus `request_id`, `provider`, `model` and optional `bot_id`/`alias`; `reason` is the closed `PROXY_KEY_ATTEMPT_REASONS` |

### `src/worker/review-signals.ts` — 4 warn calls

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/review-signals.ts:275` | (b) `lane-ops` | `review_signal_outbox_failed`: the outbox sender pass could not complete; `detail` is the generic secret-shape redaction capped at 500 characters |
| `src/worker/review-signals.ts:282` | (b) `lane-ops` | `review_signal_backfill`: the seven-day backfill pass faulted or reported its result; the lane is warn-only and never changes `runSweep`'s result |
| `src/worker/review-signals.ts:378` | (b) `lane-ops` | `review_signal_outbox_failed`: a send-pass fault in the outbox lane |
| `src/worker/review-signals.ts:384` | (b) `lane-ops` | `review_signal_outbox {sent, failed, exhausted}`: one summary per busy pass (a quiet pass says nothing) |

### `src/pipeline/preempt.ts` — 1 warn helper

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/preempt.ts:73` | (b) `lane-ops` | `preemptWarn` emits `review_preemption_grace_degraded` (the grace read degraded to its documented default) or `review_preempt_refused` (the preemption settlement was refused, with `reason`); live-tail only — the durable counterpart is the settled failure row or the untouched live attempt |

### `src/pipeline/multi-push-settings-reader.ts` — 1 warn call

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/multi-push-settings-reader.ts:40` | (b) `lane-ops` | `review_multi_push_degraded`: the multi-push policy read degraded or was untrusted and answered the documented defaults; live-tail only |

### `src/pipeline/review-threads.ts` — present, no emit point

| Emit point | Mapping | Reason |
|---|---|---|
| — | — | the module has no log call and writes no durable event; its marker/comment helpers return values and the calling lanes own their emit points |

## Emit points without a per-file log call

Emit points the per-file tables above do not hold: catalog emit points that have no log call, and log calls in the optional-call form (`log?.info?.()` / `deps.log?.()`) or wrapper helpers. Their `path:line` is the line of the call or of the emit site when the row was written.

### `src/pipeline/review-attempt-execution.ts` — additional catalog and log emit points

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/review-attempt-execution.ts:7670` | (a) `workflow_review_classified` | the adoption input exceeded the platform admission ceiling (or the combined material-plus-provider-configuration preparation bound): the classified event statement is composed by `requiredClassifiedEventStatement` at this line, INSIDE the `recordInputRefusalAtomic` function (search that symbol if the line has drifted), together with the attempt's `knownInputRefusal` carrier; both are committed in one `D1Like.batch` before the terminal record. `class` `adoption_input_overflow` with the measured `required_bytes`, the `max_bytes` that refused it and `overflow_sections` (the heaviest retained field NAMES only); atomically once per attempt and class by the partial UNIQUE index, and NOT subject to the ordinary event budget, which may already be spent. The carrier is the authoritative copy of the measurements, so the two facts cannot land apart |
| `src/pipeline/review-attempt-execution.ts:5752` | (b) `duplicated-detail` | live-tail detail when a degraded publication journal conflicts with an existing immutable row; no send is attempted and the existing journal keeps ownership |

### `src/worker/check-reconcile.ts` — 2 emit points without a log call

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/check-reconcile.ts:1254` | (a) `check_recovery_finished` | the pass concluded the Check: the remote conclusion was recorded and the owed correction cleared; `outcome` `concluded`, with the current conclusion in `desired`, `observed`, `failure_status`, `conclusion_unproven` |
| `src/worker/check-reconcile.ts:1325` | (a) `check_recovery_finished` | a row whose remote run stays unconfirmed is released to a later recovery pass; `outcome` `deferred_recovery`, `detail` the reason |

### `src/worker/lifecycle-reconcile.ts` — 4 emit points without a log call

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/lifecycle-reconcile.ts:533` | (a) `reconcile_publication_finished` | the lifecycle journal was applied after a confirmed publication; `lane` `publication`, `outcome` `applied` |
| `src/worker/lifecycle-reconcile.ts:646` | (a) `reconcile_publication_finished` | a line-comment batch was sent; `lane` `line`, `outcome` `sent` |
| `src/worker/lifecycle-reconcile.ts:834` | (a) `reconcile_publication_finished` | a prepared review was posted and its proof recorded; `lane` `publication`, `outcome` `sent` |
| `src/worker/lifecycle-reconcile.ts:948` | (a) `reconcile_publication_finished` | a prepared degraded publication was posted and its proof recorded; `lane` `publication`, `outcome` `sent` |

### `src/pipeline/sandbox-observer.ts` — 1 emit point without a log call

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/sandbox-observer.ts:538` | (a) `sandbox_process_observed` | the transparent proxy's `observeProcess` forwards one read-only probe and records one bounded, redacted event per probe; a probe that threw is recorded as `unavailable` and the same error is rethrown. The launch nonce is never event content |

### `src/pipeline/route-reconcile.ts` — 5 optional-call (`log?.info?.()`) log emit points

| Emit point | Mapping | Reason |
|---|---|---|
| `src/pipeline/route-reconcile.ts:611` | (a) `reconcile_lost_reply_deferred` | free text at the point that emits it: a lost reply released past the hard-stop bound whose failure record could not be composed, so the settlement stays owed to the incomplete-settlement lane. Emitted just before this line, with the attempt id and the delivery key |
| `src/pipeline/route-reconcile.ts:625` | (b) `duplicated-detail` | free text at the point that submits `reconcile_lost_reply_settled`: its settled branch's fact is that event, emitted once the bounded proof confirms a non-null `settled_ms`; its released branch states that the durable record already existed |
| `src/pipeline/route-reconcile.ts:641` | (a) `reconcile_lost_reply_failed` | free text at the point that emits it: the lost-reply settlement faulted after the attempt became terminal, so the incomplete-settlement lane owes the rest. Emitted just before this line, with the attempt id, the delivery key and the redacted cause |
| `src/pipeline/route-reconcile.ts:812` | (b) `lane-ops` | the lane's own run diagnostic: the late-observation selector failed, so the repair is inert for this pass; no delivery or attempt identity |
| `src/pipeline/route-reconcile.ts:838` | (a) `side_store_fault` | the late-observation sync — writing a settled failure row for one attempt — faulted; `store` `attempt_observation`, `op` `write`, `detail` the redacted error. Emitted just before this line with the attempt id and the delivery key |

### `src/worker/index.ts` — additional log emit point

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/index.ts:1276` | (b) `lane-ops` | the guarded fifteen-minute prune faulted: `ops_attempt_log_prune_failed`, a redacted live-tail warning, and the next pass retries. The lane's own run diagnostic; no delivery or attempt identity |

### `src/workflow/review.ts` — additional log emit points

| Emit point | Mapping | Reason |
|---|---|---|
| `src/workflow/review.ts:279` | (b) `duplicated-detail` | `attempt_log_fallback batches=<n> events=<n> bytes=<n>`: transport metadata for the near-limit fallback — no wrapper fits, the valid outcome is returned unchanged and the diagnostics are persisted out of band. The batches it counts are written as their own durable events by the same point; a failed out-of-band write is `side_store_fault` (`store` `attempt_log`). Live-tail only: no dedicated event exists for the transport |
| `src/workflow/review.ts:300` | (b) `duplicated-detail` | `attempt_log_truncated batches=<n> events=<n> bytes=<n>`: free text for the diagnostic batches dropped to keep a `prepare` / `review` step result under its bound. The durable record is `log_budget_exhausted` with `cut` `handoff`, `limit` `DIAGNOSTIC_TOTAL_MAX_BYTES`, `events` the dropped-event count plus `dropped_batches` and `dropped_bytes`, written by the `attempt-log` step before the retained batches; the same counts sit in the step result |
| `src/workflow/review.ts:663` | (b) `duplicated-detail` | logger sink or relay: `warnDiagnosticGap` carries no fact of its own, and its callers own the (a) rows for `workflow_platform_boundary_failed` and `workflow_settlement_unobserved`. When either of those two writes was refused, this error line (with `error_cause` `workflow_diagnostic_gap`, or `workflow_settlement_operator_owned` for a landed row whose launch state no automatic lane selects) is the only remaining record and the alert key. A refused `workflow_pre_return_checkpoint` does not reach this line; it is stated only by a later boundary row's `checkpoint` `refused` |

### `src/workflow/review.ts` — 3 catalog emit points without a log call

| Emit point | Mapping | Reason |
|---|---|---|
| `src/workflow/review.ts:710` | (a) `workflow_pre_return_checkpoint` | the paid `review` callback records its last operation and persisted-result status before returning, on the normal and the recorded-thrown path. Awaited so the fact survives a platform failure of the completed step |
| `src/workflow/review.ts:772` | (a) `workflow_platform_boundary_failed` | the platform rejected a completed step: names the last operation, the persisted-result status, whether the pre-return checkpoint landed, and the platform error class and message. Awaited; a refused write escalates on the error channel |
| `src/workflow/review.ts:850` | (a) `workflow_settlement_unobserved` | the settlement concluded nothing: records the paid-state fence, the `owed` disposition and the recovery lane that actually selects it, so the handoff never reads as a completed settlement |

### `src/worker/sweep.ts` — additional log emit points

| Emit point | Mapping | Reason |
|---|---|---|
| `src/worker/sweep.ts:391` | (b) `lane-ops` | the sweep lane's expired-lease purge result: `inflight_pruned`, the number of `review_inflight` leases deleted — a maintenance lane's own run diagnostic, with no delivery or attempt identity on the line. Durable state counterpart: the purged `review_inflight` rows themselves; no event |
| `src/worker/sweep.ts:394` | (b) `lane-ops` | the sweep lane's expired-lease purge fault: `inflight_prune_failed`, a maintenance handler's own failure, which the lane swallows before continuing with the rest of the pass; the next pass retries. Durable state counterpart: none — an unpruned lease stays in `review_inflight` until a later pass removes it; no event |

### `src/store/attempt-log-store.ts` — 1 Workers Logs mirror relay

| Emit point | Mapping | Reason |
|---|---|---|
| `src/store/attempt-log-store.ts:431` | (b) `duplicated-detail` | `mirrorAttemptEvent` relays the same validated envelope metadata to Workers Logs. It omits `data` and `content`; for `sandbox_teardown` only, the projection adds the allowlisted disposition fields `result`, `retention` and `inflight_released`. A best-effort projection, not a second catalog emit point. |

Close-out note (adoption lane): the adoption lane adds no event NAME — it emits the existing
`reconcile_settlement_replayed` with `lane` `adoption`, and the durable outcome it cannot conclude is
stated by `workflow_settlement_unobserved` with its real owner. Its two log calls are the rows at
`:5492` (another host owns the fence) and `:7002` (the persisted result could not be adopted), both
live-tail detail over those durable facts; the workflow diagnostics whose text is withheld until a
usable sealed set exists already own rows in the workflow-boundary section.
