### Failure branches

Choose the branch the ledger supports, not the branch the symptom suggests.

| Symptom | Read first | What it proves, and what it does not |
|---|---|---|
| No eligible Check for this PR and head | Phase 3b: the head-matched handoff and its admission chronology | A head-matched handoff was recorded — admitted (`created`), still owed, or ambiguous — or no such handoff was observed for this head in this environment. Those are the ledger's own statements: the row does not claim nonarrival, and it does not prove the pipeline absent. |
| Queued or in flight | `enqueued_ms`, `claimed_at_ms`, `launched_at_ms`, `deadline_ms`, `consumer_admission_decided`, `consumer_guard_retry` | The attempt is waiting or held. A deadline still in the future is not a failure, and a run still `in_progress` is not a failed run. |
| Launch terminal (`launch_state = failed`) | `failed_at_ms`, `result_outcome`, then `sandbox_command_finished` and `sandbox_process_observed` | Only that the launch ended terminally — **not** proof that paid execution ran or returned nonzero. `paid exit` requires `sandbox_command_finished` with `data.paid = true`, `data.method = 'run_marked'` and non-zero `data.exit_code`; a `run_command` or unpaid exit says nothing about the paid step. `container loss` requires positive `lost` observation — `unavailable` is not loss, and alone it stays `unknown`, as does absent execution-start evidence. |
| Paid exit proven | that `sandbox_command_finished` row's `exit_code` | The paid call returned non-zero. The runner's own error class, read from D1, names the cause; the wrapper's status does not. |
| Lost exec stream | `launched` with no `persisted_at_ms` and no outcome, plus `sandbox_process_observed` and `reconcile_lost_reply_settled` / `_deferred` / `_failed` | The result is unknown, never success. The lost-reply lane probes only and never re-runs the paid step. |
| `WorkflowInternalError` | Workflow projection, then `workflow_platform_boundary_failed`, `workflow_pre_return_checkpoint` from D1 | The step that failed and whether a durable result already existed. It does not name a Cloudflare-internal fault. |
| Missing or stale result | `launch_state = launched` with a null `result_outcome`, `has_result` false, or a `persisted` row whose head is not `HEAD` | No result is proven for this head. A result recorded for another head is not this head's result. |
| Publication or Check failure | `review_publications.phase` (`failed`, `unknown`, `superseded`), `has_last_error` / `last_error_len`, `terminal_failure_status`, `observed` | The comment or the Check conclusion was not proven applied or not proven visible. |
| Cleanup hold | `settled_ms` set with `cleanup_due_ms` still set, `sandbox_teardown` / `sandbox_teardown_unproven` | Teardown or release is unproven and the container may still be retained. It says nothing about the review outcome. |
| Truncated or gapped ledger | `log_budget_exhausted`, `attempt_log_persist_failed`, `side_store_fault`, rows read versus `events` | The ledger is incomplete from that point. Do not fill the gap from another attempt, head or environment. |

### Stop rules

Return `Unconfirmed` and stop when correlation is ambiguous or a required read is denied: the Check row disagrees with the parsed id, generation or PR scope; a stored `check_run_id` contradicts the selected run; the launch probe returns two rows; more than one handoff matches `HEAD`; no eligible Check exists and no single head-matched handoff exists either; no row exists for this head inside the retention window; or the D1 database for the resolved environment cannot be read.

Required reads are the GitHub check-runs list for `HEAD` and the D1 rows of the route that applies: Phase 1 and Phase 2 (or Phase 3b) on both routes, plus Phases 4 and 7 on the bound route. Workflow history is required only when a platform step failure is the hypothesis: denied or empty, continue on D1 and cap confidence at `Medium`, stating the gap. Workers Logs, the Observability API, Queues, Containers and Issues are optional supplemental surfaces — a denial is recorded under missing evidence and never stops the investigation.

A bound read that hits its cap is a partial result, not a silent one: report the cap, the rows read and the counts that prove the comparison, and never present a capped sweep as a complete chronology. A stop is a result. Never substitute another head, attempt, generation or environment, and never reproduce the failure by running the review again.

## Decision Rules

- **Read-only, closed command set.** Allowed: `gh pr view` with `--repo "github.com/<owner>/<repo>"`, `gh api` GET on `repos/<owner>/<repo>/commits/<sha>/check-runs` with `--hostname github.com`, `wrangler workflows instances describe <workflow> <attempt> --json <env-flag> --config wrangler.local.jsonc`, `wrangler d1 execute <db> --remote --json <env-flag> --config wrangler.local.jsonc --command "SELECT ..."`, and the Dashboard pages named above.

- Every D1 statement is a `SELECT`; every wrangler command carries the environment flag and `--config wrangler.local.jsonc` (rendered by `scripts/render-wrangler-config.ts`). No workflow trigger, delete, restart, pause, resume, send-event or terminate; no queue send, purge or replay; no deploy, no `wrangler tail` as evidence, and no review retry, rerun or paid execution.
- `scripts/live-smoke-evidence.ts` is paid execution. It is never investigation, and `scripts/mstar-export-review.ts` exports an artifact rather than answering an incident query.
- **One environment, one head, one selected run, one route** per report. Staging reads carry no `--env`; production reads carry `--env production`. Never compare a fact from one against the fact from the other, and never resolve an unresolved candidate by reading the other environment.
- **A terminal launch is not an execution proof.** `state = failed` says the launch ended. `paid exit` requires `sandbox_command_finished` with `data.paid = true`, `data.method = 'run_marked'` and a non-zero `data.exit_code`; an unpaid command's exit proves nothing about the paid step. `container loss` requires a positive `lost` observation — `unavailable` is not loss — and anything else, including absent execution-start evidence, is `unknown`, never refusal.
- **One incident has a read budget, counted from the documented statements.** The bound route documents 13 required D1 statements and reserves one more for a deciding scalar (14); selected-Check/no-launch admission documents 7; no-check admission documents 6. No optional D1 reads beyond that reserve — and the whole incident stays inside one GitHub page, one Workflow read, four supplemental Dashboard views (Workers Logs, Containers, Queues, and one optional account view) at 200 rows each, and a Queue/DLQ read capped at 20 messages. Adding a statement means updating the count in the same change.
- **Bounded reads and previews.** GitHub is one page and at most 20 matching runs; the launch probe is `LIMIT 2`; handoffs are capped at 20; detail is at most 20 ids; Workflow projects at most 40 steps and 10 attempts each with counts shown; `data_json`/`content` are `substr(..., 1, 2000)` previews. No full-table read, no unbounded export, no payload, chunk, error object or step output pasted into the report or the transcript.
- **Command shapes come from the CLI's own help, and its flags are read honestly.** Every documented flag exists in `wrangler workflows instances describe --help` or `wrangler d1 execute --help` for the installed version. `--truncate-output-limit` truncates step output in the human renderer only — the `--json` branch returns the raw instance — so the transcript is bounded by the `jq` projection, never by a flag.
- **Evidence hierarchy.** D1 `review_attempt_events` in `ORDER BY ts_ms, id` is the canonical chronology; Workflow instance history is canonical for platform step and retry errors; Workers Logs and Containers are supplemental projections; Queues is current state. A native log gap does not erase a D1 row, and a D1 row does not hold the platform's retry history.
- **Unknown stays unknown.** A missing log, a pruned row, a truncated payload, a cut marker, a `launched` row without an outcome, an unavailable Workflow instance, or a capped sweep is `unknown` or `partial`. Absence of logs is never evidence of success.
- **No root cause by string.** `SIGKILL` or exit `137` is not OOM; `WorkflowInternalError` alone is not a Cloudflare-internal cause; a `consumer_delivery_finished` reason token is the handler's return site, not a diagnosis.
- **Redaction.** Never select `gate_secrets_enc`, the private workflow input, publication `payload_json` or `proof_json`, credentials, environment values or model prompts; projection prints error classes, never error messages. Quote only redacted fields, and keep secrets out of the report, the transcript and any artifact.
- **Report what the read returned.** Anything inferred is labelled `[INFERENCE]`. No repair is executed, and no next step in the report is a retry, resume, replay or deploy.

## Evidence

A correct investigation ends with one of the two reports below, in the stated order, and the route is named first.

**Bound report.**

1. **Header.** Environment, canonical PR URL, `OWNER/REPO#NUMBER`, head SHA, the selected check run's id and `external_id`, the foreign and unresolved candidates with their class, the attempt id, and the five resolved resource names with `ENV_FLAG`.
2. **Correlation.** One table: `review_checks.id`, `generation`, `external_id`, `check_run_id`, each compared against the selected run and the requested PR, with the comparison result stated → the single `review_launches.attempt_id` with its state and `sandbox_id` → the handoff `delivery_key` and its `payload_head_sha` → Workflow instance id. State that the check-attempt id is not the attempt id and that exactly one launch row matched.
3. **Timeline.** One row per fact: UTC time, source, event or step, outcome, error code, and the surface it came from (D1, Workflow, Logs, GitHub, Dashboard). D1 order is the spine; supplemental facts are inserted at their own timestamps and marked as such. Report the counts, the caps and the pages read, not the event bodies.
4. **Diagnosis.** One sentence naming the boundary that failed, then the confidence: `High` when the deciding fact is in D1 or Workflow history and the chain is unbroken; `Medium` when a surface is missing, truncated or unavailable but the remaining facts agree; `Low` when the conclusion crosses a gap or rests on one non-canonical surface; `Unknown` when correlation failed.
5. **Rejected alternatives.** Two or three other readings of the same evidence, each with the exact fact that rules it out.
6. **Missing evidence and partial reads.** Retention expired, permission denied, cut marker, absent row, capped page, capped step list, unattributable null-head deliveries — and what each would have decided.
7. **Next read-only steps.** At most three, each bounded to one row, one query or one dashboard view, and each read-only.

**Admission report.**

1. **Header.** Environment, canonical PR URL, `OWNER/REPO#NUMBER`, head SHA, the selected Check (if any) and why no launch binds it, or the foreign/unresolved classes that left no eligible Check, and the five resolved resource names with `ENV_FLAG`.
2. **Admission chain.** The single head-matched handoff's `delivery_key`, `attempt_id`, state and timestamps, plus the null-head count. State explicitly that this admission is not shown to belong to the selected Check.
3. **Admission timeline.** The delivery's facts in `ORDER BY ts_ms, id`, with the count, rows read and the `partial` marker.
4. **Diagnosis.** Admission-scope only, with the same confidence ladder, plus the sentence that no execution boundary is claimed.
5. **Rejected alternatives and missing evidence.** As above, including foreign or unresolved runs and what would have settled them.
6. **Next read-only steps.** At most three, read-only, and none of them a retry, repair, resume, replay or deploy.

State the retention bounds from the runbook whenever they bound a conclusion: Workers and Containers logs at most seven days; Workflow success and error history 30 days; D1 events prune-eligible after 30 days with prune throughput as a ceiling rather than a guarantee; Queues current state only, with DLQ messages expiring after four days without a consumer. Dashboard and API permissions are the runbook's to state; this report only records which surface was denied.

