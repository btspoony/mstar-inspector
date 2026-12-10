---
name: investigate-live-review
description: Use when a pull request on a deployed mstar-inspector staging or production environment shows a failed, stuck or missing "mstar-inspector review" check and one specific PR head must be explained from GitHub, Workflow history, D1 attempt rows, Workers Logs, Queues and Containers. Read-only diagnosis; not for local runs, code changes, deploys or retries.
---

# Investigate Live Review

Explain one live review attempt on one PR head, read-only, from exactly two inputs: an environment (`staging` or `production`) and one GitHub pull request URL. The output is an evidence chain, a diagnosis with a confidence level, the alternatives it rules out, and what evidence is missing.

## Load Order

Load before the first cloud or GitHub read of a reported live review failure, when both inputs are at hand. Do not load for local `wrangler dev` runs, for authoring or repairing the review pipeline, or when the PR's review check already passed.

Read these once, before the phases; they are the operational SSOT and this skill does not restate them:

- `docs/deploy.md` § Cloudflare-native review log access — environment mapping, permissions, retention, saved queries, evidence order.
- `docs/specs/architecture/ai-dense-review-logging.md` § Event catalog, § Correlation, § Storage, § Retention, § Read path — what each event means, which facts are canonical, and how an attempt is correlated.

Then run the phases in order. Every command below is a read; nothing here retries, repairs, resumes, replays or deploys.

## Workflow

### Phase 0 — Validate the two inputs, then freeze the environment

The invocation carries exactly `environment` and `pr-url`. Anything else — a branch name, a check-run id, a workflow id, a third argument — is not an input to this skill; resolve those from the two.

Run **G1** and **G2** before any GitHub or Cloudflare call. A failure here ends the investigation with a rejected-input report: no query is made, and no partial environment is assumed.

- **G1 — environment is a closed set.** The value must be literally `staging` or `production`. `prod`, `prd`, `dev`, `preview`, a hostname, a workspace name or an empty value is rejected: report `unsupported environment "<value>"` and name the two supported values. Do not map an alias onto a supported value.
- **G2 — the PR URL names one PR on github.com.** It must match `https://github.com/<owner>/<repo>/pull/<number>` (a trailing `/files`, `/commits` or `/checks` and a query or fragment are ignored). A non-`github.com` host, a `/issues/`, `/compare/` or `/pull/`-without-number URL is rejected: report the unparsable input.

Then freeze one row of this table for the whole investigation. `ENV_FLAG` is the only environment knob in the commands that follow.

| Resolved | staging | production |
|---|---|---|
| `ENVIRONMENT` | `staging` | `production` |
| `ENV_FLAG` | *(empty)* | `--env production` |
| Worker and Workers Logs service | `mstar-inspector` | `mstar-inspector-production` |
| Workflow | `mstar-inspector-review-attempt` | `mstar-inspector-production-review-attempt` |
| D1 database | `mstar-inspector-db` | `mstar-inspector-prod-db` |
| Queue / DLQ | `review-queue` / `review-dlq` | `review-queue-prod` / `review-dlq-prod` |
| Container application | `mstar-inspector-sandbox-v2` | `mstar-inspector-production-sandboxv1-sandbox` |

State the five resolved resource names and `ENV_FLAG` in the report header before the first cloud read. A production read that omits `--env production` reads staging: its rows are discarded, never reported. Carry the resolved values as shell variables — `OWNER`, `REPO`, `PR`, `HEAD`, `ATTEMPT`, `D1`, `WORKFLOW`, `ENV_FLAG` — and reuse them verbatim; a resource name is never retyped from memory.

### Phase 1 — Anchor the PR head and select its review check (GitHub)

```bash
gh pr view "$PR_URL" --json number,title,state,headRefOid,headRefName,url,updatedAt
gh api --paginate "repos/$OWNER/$REPO/commits/$HEAD/check-runs" --jq '.check_runs[] | {id,name,external_id,status,conclusion,started_at,completed_at}'
```

`HEAD` is `headRefOid` from the first command; `OWNER`, `REPO` and `PR` come from the G2 parse. The check-runs endpoint is scoped to that commit, so no returned run can belong to another head.

- **G3 — one head.** `HEAD` is the only head this investigation may use. A D1 row, Workflow instance or log line whose `head_sha` is not `HEAD` belongs to a different attempt: it may explain *why this head superseded another*, but it is never evidence about this head's review.
- **G4 — one check run, selected deterministically.** The candidates are the runs named `mstar-inspector review` whose `external_id` matches `mstar-check:v1:<check-attempt-uuid>:<generation>`. A run with an empty, unparsable or foreign `external_id` belongs to another system: record and drop it. `generation` is scoped by `attempt_key`, not by head, so two candidates may legitimately both carry generation `2` under different keys — that is not a tie. Select the candidate with the greatest `started_at`, breaking an equal `started_at` by the greater numeric run `id`; list the rejected candidates and the reason for each. No candidate remains → **no-check path** in Phase 3b.
- A selected run whose `status` is `queued` or `in_progress` is a Check that exists and has not concluded: read whether the attempt is queued or paid in Phase 2, and do not read an incomplete run as a failure.

### Phase 2 — Bind the selected check to exactly one execution (D1)

`review_checks.id` is the check-attempt id and is **not** an attempt id. The attempt id is `review_launches.attempt_id`, and it is admissible only when exactly one launch row matches the check row's frozen `(attempt_key, generation)` pair.

Run every statement below in **Workers & Pages → D1 → the resolved database → Console**, or from a shell with `SQL` set to that statement. One bounded statement per call:

```bash
wrangler d1 execute "$D1" --remote --json $ENV_FLAG --command "$SQL"
```

```sql
SELECT id AS check_id, attempt_key, generation, external_id, check_run_id,
       head_sha, owner, repo, pr_number, create_state, desired, observed,
       recovery_state, publication_id, terminal_ms, terminal_failure_status,
       last_error, created_ms, updated_ms
FROM review_checks
WHERE external_id = '<external-id>'
LIMIT 1;
```

`external_id` is UNIQUE, so this is the only check row the selected run names.

```sql
SELECT attempt_id, attempt_key, attempt_generation, state, sandbox_id,
       claimed_at_ms, launched_at_ms, persisted_at_ms, failed_at_ms,
       abandoned_at_ms, revoked_ms, result_outcome,
       result_json IS NOT NULL AS has_result
FROM review_launches
WHERE attempt_key = '<attempt-key>' AND attempt_generation = <generation>;
```

This statement is the uniqueness test, not a lookup: `review_launches` is keyed by `attempt_id`, not by the pair, so it can return zero or several rows for one check.

- **G5 — the check row is the anchor.** The row must carry the selected run's `external_id` and `head_sha = HEAD`. Its `check_run_id` is either `NULL` (the remote run id was never proven — unproven, not absent) or equal to the selected run's `id`; a different non-null value is a stale or foreign mapping — stop with `Unconfirmed`. Report `check_id`, `generation` and `external_id` together, and state that the check-attempt id is not the attempt id.
- **G6 — exactly one launch row.** One row → its `attempt_id` is the Workflow instance id. Zero rows → no paid launch was claimed: take the no-launch path in Phase 3b. Two or more rows share the pair → the association is unresolvable: report every candidate `attempt_id` with its state and timestamps, and stop with `Unconfirmed`. Never pick the first, the newest or the one that looks plausible.
- **G7 — one chain.** Every later fact must carry the bound `attempt_id`, or a `delivery_key` from the head-scoped handoff of Phase 3b. A second attempt on the same head, or a check row for another head, is a second chain: label it, keep it out of the diagnosis, and say which chain the selected run points at.

```sql
SELECT delivery_key, attempt_id, state, created_ms, updated_ms,
       enqueued_ms, deadline_ms, settling_ms, settled_ms, settled_effects,
       settlement_dead_letter, cleanup_due_ms, foreign_publication_id
FROM review_attempt_handoffs
WHERE attempt_id = '<attempt>'
LIMIT 2;
```

`attempt_id` is UNIQUE on this table, so one row is the delivery identity for the bound attempt and `LIMIT 2` is only a guard. Zero rows is an anomaly — the handoff is written before the instance exists — so continue on the attempt id and record the missing handoff as missing evidence.

### Phase 3 — Workflow instance history (canonical for platform step and retry errors)

```bash
wrangler workflows instances describe "$WORKFLOW" "$ATTEMPT" --json --truncate-output-limit 200 $ENV_FLAG
```

Read step names, step attempts, retries, error classes and each step's terminal state. Keep step output truncated at the command line, and never paste the JSON into the report or the transcript: cite the step and the error class, not the payload. This is the platform's own account and the only surface that holds retry and step-failure detail.

`WorkflowInternalError` is a platform error class, not a Cloudflare-internal root cause. Pair it with the last persisted boundary fact of that step — `workflow_pre_return_checkpoint`, `workflow_platform_boundary_failed`, `workflow_step_failed` — before naming a cause, and say whether a durable result existed at that point.

### Phase 3b — Head-scoped admission (no check, or no launch row)

A delivery that never produced a Check, or a Check whose launch join returned no row, is still investigated — but only on a handoff that positively matches `HEAD`.

```sql
SELECT delivery_key, attempt_id, state, created_ms, enqueued_ms, deadline_ms,
       settling_ms, settled_ms, cleanup_due_ms,
       json_extract(payload_json, '$.head_sha') AS head_sha,
       json_extract(payload_json, '$.action') AS action,
       json_extract(payload_json, '$.triggered_by') AS triggered_by
FROM review_attempt_handoffs
WHERE json_extract(payload_json, '$.owner') = '<owner>'
  AND json_extract(payload_json, '$.repo') = '<repo>'
  AND json_extract(payload_json, '$.pr_number') = <number>
  AND json_extract(payload_json, '$.head_sha') = '<head>'
LIMIT 20;
```

This filter is positive: a row is this head's only when its payload head equals `HEAD`. Exactly one row → the defensible delivery chain, and the investigation continues on its `delivery_key`. Zero rows → no admission is recorded for this head. Several rows → report each `delivery_key` with its state, `attempt_id` and `created_ms`, and stop with `Unconfirmed`; do not prefer the newest.

Null-head deliveries are unattributable to any head. Count them separately and keep them out of this chain:

```sql
SELECT COUNT(*) AS unattributable
FROM review_attempt_handoffs
WHERE json_extract(payload_json, '$.owner') = '<owner>'
  AND json_extract(payload_json, '$.repo') = '<repo>'
  AND json_extract(payload_json, '$.pr_number') = <number>
  AND json_extract(payload_json, '$.head_sha') IS NULL;
```

With one proven handoff the conclusion is bounded to admission: `webhook_enqueued`, `webhook_delivery_refused`, `consumer_admission_decided`, `consumer_guard_retry`, `consumer_delivery_finished`, `consumer_drop_decided`, `check_update_finished`. Label that scope in the report; it is an admission finding, not a review diagnosis, and it is `Unconfirmed` about anything past admission.

### Phase 4 — Canonical D1 chronology, bounded

Count first, then page the metadata, then fetch detail only for the ids that decide the case. The canonical order is `ORDER BY ts_ms, id`; `id` breaks ties and `ts_ms` is the event's submission time, not its D1 write latency.

```sql
SELECT COUNT(*) AS events, MIN(ts_ms) AS first_ts_ms, MAX(ts_ms) AS last_ts_ms
FROM review_attempt_events
WHERE attempt_id = '<attempt>'
   OR (attempt_id IS NULL AND delivery_key = '<delivery-key>');
```

```sql
SELECT id, ts_ms, source, event, phase, stage, outcome, error_code, duration_ms
FROM review_attempt_events
WHERE (attempt_id = '<attempt>'
    OR (attempt_id IS NULL AND delivery_key = '<delivery-key>'))
  AND (ts_ms > <last_ts_ms> OR (ts_ms = <last_ts_ms> AND id > <last_id>))
ORDER BY ts_ms, id
LIMIT 200;
```

Start the cursor at `<last_ts_ms> = 0` and `<last_id> = 0`, then continue from the last returned row until fewer than 200 rows come back. This page carries no `data_json` and no `content`.

```sql
SELECT id, ts_ms, event, outcome, error_code, data_json
FROM review_attempt_events
WHERE id IN (<chosen-ids>);
```

Fetch `content` in a separate statement, for `sandbox_output` ids only. A chunk is bounded but can still hold private review material: quote the bytes kept, never the whole chunk, and never write it to an artifact.

Settlement kind and cut kind exist only in D1 — the Workers Logs mirror carries neither:

```sql
SELECT id, ts_ms, event, outcome, json_extract(data_json, '$.kind') AS settlement_kind
FROM review_attempt_events
WHERE attempt_id = '<attempt>' AND event = 'workflow_settlement_finished'
ORDER BY ts_ms, id;

SELECT id, ts_ms, event,
       json_extract(data_json, '$.cut') AS cut,
       json_extract(data_json, '$.limit') AS limit_value,
       json_extract(data_json, '$.dropped_batches') AS dropped_batches
FROM review_attempt_events
WHERE attempt_id = '<attempt>' AND event = 'log_budget_exhausted'
ORDER BY ts_ms, id;
```

A `log_budget_exhausted` row states which budget was spent, so a missing later detail is expected rather than a fault. `attempt_log_persist_failed` and `side_store_fault` rows mean the ledger itself recorded a failed write — quote them and declare the gap.

With a handoff only (Phase 3b), read the delivery's own page instead, bounded the same way:

```sql
SELECT id, ts_ms, source, event, phase, stage, outcome, error_code
FROM review_attempt_events
WHERE delivery_key = '<delivery-key>'
ORDER BY ts_ms, id
LIMIT 100;
```

### Phase 5 — Workers Logs projection (supplemental, at most seven days)

In the Cloudflare Dashboard, open **Workers & Pages → the resolved Worker → Observability**, or the account **Queries** page, and filter `$metadata.service` to the resolved Worker name and `attempt_id` to the attempt. Bound the time range to the attempt's own `first_ts_ms`–`last_ts_ms` from Phase 4 and cap the row count in the builder. Display the mirrored `ts` field and sort by it for a projected event-time view; add `log_type = "review_attempt_event"` when only the compact mirror is wanted. The runbook's saved queries cover the recurring slices, including `review-runner-stderr` for sanitized forwarded runner stderr and `review-step-failures` for step failures.

Ingestion order is not event order: never derive chronology from this surface. The mirror omits `data` and `content`, so it can confirm an event happened and cannot establish settlement or cut kind.

The optional Observability query API is a POST transport for a read. It needs `Observability Read` or `Workers Observability Read` (a Dashboard query may require `Observability Write`), which wrangler OAuth does not imply. Do not create, rotate or share a token during an incident; when the permission is absent, record the surface as unavailable and continue — it is supplemental, not required.

### Phase 6 — Queue and Container evidence (only where a gap remains)

Open **Workers & Pages → Queues → the resolved queue** for backlog, oldest-message age, consumer concurrency, lag, retries and current dead-letter messages. This is current state: there is no durable message history and no native replay, and a DLQ message without an active consumer is deleted after four days.

Open **Workers & Pages → Observability → Logs**, select the `containers` dataset, and search for the attempt UUID or the resolved container application. This covers the container application's own output; the paid runner's piped stderr is forwarded through the Durable Object to Workers Logs and is read there, not here. Container fields are account-dependent — use dataset discovery or text search instead of assuming an `attempt_id` column.

`wrangler tail` shows future events only. It is not historical evidence and does not belong in this investigation.

### Phase 7 — Close the state chain

```sql
SELECT id, kind, phase, recovery_state, attempts, next_attempt_ms, last_error,
       created_ms, updated_ms, confirmed_ms, applied_ms
FROM review_publications
WHERE json_extract(payload_json, '$.admittedAttemptId') = '<attempt>'
   OR json_extract(payload_json, '$.attemptId') = '<attempt>'
ORDER BY created_ms
LIMIT 10;
```

`review_publications` has no attempt column: `$.admittedAttemptId` (older rows: `$.attemptId`) is the only binding, and the phase is the evidence. Never select `payload_json` or `proof_json` content — the payload is private and the row's phase already answers whether the publication was prepared, sent, confirmed, applied, failed, unknown or superseded. The scope-plus-head uniqueness leaves at most two rows per head.

Close the remaining tables from the Phase 2 row and this query:

- Check: `desired` versus `observed`, `terminal_ms`, `terminal_failure_status`, `recovery_state`, `publication_id`, `last_error`.
- Handoff: `settled_ms`, `settled_effects`, `settling_ms`, `settlement_dead_letter`, `cleanup_due_ms`, `foreign_publication_id`.
- Failures: rows in `review_failures` for this owner, repo, PR and head; `track_id` may be the attempt id, and its timestamps are SQLite UTC text, not epoch milliseconds.
- Deliveries: `webhook_deliveries` has no PR or head — treat it as coarse repo-and-time evidence only.

### Failure branches

Choose the branch the ledger supports, not the branch the symptom suggests.

| Symptom | Read first | What it proves, and what it does not |
|---|---|---|
| No `mstar-inspector review` run on the head | Phase 3b: the one head-matched handoff, then its delivery page | The delivery was refused, skipped or never arrived, or no Check was ever created. It does not prove the pipeline is down, and it says nothing past admission. |
| Queued or in flight | `enqueued_ms`, `claimed_at_ms`, `launched_at_ms`, `deadline_ms`, `consumer_admission_decided`, `consumer_guard_retry` | The attempt is waiting or held. A deadline still in the future is not a failure, and a run still `in_progress` is not a failed run. |
| Paid call failed | `launch_state = failed`, `failed_at_ms`, `result_outcome`, then `runner_result`, `runner_fact` and the sandbox stderr tail | The paid call returned nonzero. The runner's own error token is the cause; the wrapper is not. |
| Lost exec stream | `launched` with no `persisted_at_ms` and no outcome, plus `sandbox_process_observed` and `reconcile_lost_reply_settled` / `_deferred` / `_failed` | The result is unknown, never success. The lost-reply lane probes only and never re-runs the paid step. |
| `WorkflowInternalError` | Workflow history, `workflow_platform_boundary_failed`, `workflow_pre_return_checkpoint`, last `workflow_step_*` | The step that failed and whether a durable result already existed. It does not name a Cloudflare-internal fault. |
| Missing or stale result | `launch_state = launched` with a null `result_outcome`, `has_result` false, or a `persisted` row whose head is not `HEAD` | No result is proven for this head. A result recorded for another head is not this head's result. |
| Publication or Check failure | `review_publications.phase` (`failed`, `unknown`, `superseded`), `review_checks.last_error`, `terminal_failure_status`, `observed` | The comment or the Check conclusion was not proven applied or not proven visible. |
| Cleanup hold | `settled_ms` set with `cleanup_due_ms` still set, `sandbox_teardown` / `sandbox_teardown_unproven` | Teardown or release is unproven and the container may still be retained. It says nothing about the review outcome. |
| Truncated or gapped ledger | `log_budget_exhausted`, `attempt_log_persist_failed`, `side_store_fault`, oldest retained `ts_ms` | The ledger is incomplete from that point. Do not fill the gap from another attempt, head or environment. |

### Stop rules

Return `Unconfirmed` and stop when the correlation is ambiguous or a required read is denied: the launch join returns two or more rows; more than one handoff matches `HEAD`; the selected run names no check row; a stored `check_run_id` contradicts the selected run; no row exists for this head inside the retention window; or the D1 database for the resolved environment cannot be read.

Required reads are the GitHub check-runs list for `HEAD` and the D1 rows in Phases 2, 3b, 4 and 7. Workflow instance history is required only when a platform step failure is the hypothesis: denied, continue on D1 and cap confidence at `Medium`, stating the gap. Workers Logs, the Observability query API, Queues, Containers and Issues are optional supplemental surfaces — a denial is recorded under missing evidence and never stops the investigation.

A stop is a result. Never substitute another head, attempt, generation or environment, and never reproduce the failure by running the review again.

## Decision Rules

- **Read-only, closed command set.** Allowed: `gh pr view`, `gh api` GET on `repos/<owner>/<repo>/commits/<sha>/check-runs`, `wrangler workflows instances describe`, `wrangler d1 execute <db> --remote --json --command "SELECT ..."`, and the Dashboard pages named above. Every D1 statement is a `SELECT`; every wrangler command carries the environment flag. No workflow trigger, delete, restart, pause, resume, send-event or terminate; no queue send, purge or replay; no deploy, no `wrangler tail` as evidence, and no review retry, rerun or paid execution.
- `scripts/live-smoke-evidence.ts` is paid execution. It is never investigation, and `scripts/mstar-export-review.ts` exports an artifact rather than answering an incident query.
- **One environment, one head, one selected run, one attempt id** per report. Staging reads carry no `--env`; production reads carry `--env production`. Never compare a fact from one against a fact from the other.
- **Bounded reads.** Counts and metadata first, a keyset page of at most 200 events, and `data_json`/`content` only for the ids that decide the case. No full-table read, no unbounded export, no Workflow payload or event chunk pasted into the report.
- **Evidence hierarchy.** D1 `review_attempt_events` in `ORDER BY ts_ms, id` is the canonical chronology; Workflow instance history is canonical for platform step and retry errors; Workers Logs and Containers are supplemental projections; Queues is current state. A native log gap does not erase a D1 row, and a D1 row does not hold the platform's retry history.
- **Unknown stays unknown.** A missing log, a pruned row, a truncated payload, a cut marker, a `launched` row without an outcome, or an unreadable surface is `unknown`. Absence of logs is never evidence of success.
- **No root cause by string.** `SIGKILL` or exit `137` is not OOM; `WorkflowInternalError` alone is not a Cloudflare-internal cause; a `consumer_delivery_finished` reason token is the handler's return site, not a diagnosis.
- **Redaction.** Never select `gate_secrets_enc`, the private workflow input, publication `payload_json` or `proof_json`, credentials, environment values or model prompts. Quote only redacted fields, and keep secrets out of the report, the transcript and any artifact.
- **Report what the read returned.** Anything inferred is labelled `[INFERENCE]`. No repair is executed, and no next step in the report is a retry, resume, replay or deploy.

## Evidence

A correct investigation ends with this report, in this order.

1. **Header.** Environment, PR URL, `OWNER/REPO#NUMBER`, head SHA, the selected check run's id and `external_id`, the rejected candidates, the attempt id (or the proven `delivery_key`), and the five resolved resource names with `ENV_FLAG`.
2. **Correlation.** One table: `review_checks.id`, `generation`, `external_id`, `check_run_id` → the single `review_launches.attempt_id` with its state and `sandbox_id` → the handoff `delivery_key` → Workflow instance id. State explicitly that the check-attempt id is not the attempt id, and that exactly one launch row matched.
3. **Timeline.** One row per fact: UTC time, source, event or step, outcome, error code, and the surface it came from (D1, Workflow, Logs, GitHub, Dashboard). D1 order is the spine; supplemental facts are inserted at their own timestamps and marked as such. Report the event count and the pages read, not the event bodies.
4. **Diagnosis.** One sentence naming the boundary that failed, then the confidence: `High` when the deciding fact is in D1 or Workflow history and the chain is unbroken; `Medium` when a surface is missing or truncated but the remaining facts agree; `Low` when the conclusion crosses a gap or rests on one non-canonical surface; `Unknown` when correlation failed.
5. **Rejected alternatives.** Two or three other readings of the same evidence, each with the exact fact that rules it out.
6. **Missing evidence.** Retention expired, permission denied, cut marker, absent row, unattributable null-head deliveries — and what each would have decided.
7. **Next read-only steps.** At most three, each bounded to one row, one query or one dashboard view, and each read-only.

State the retention and permission bounds in the report whenever they bound a conclusion: Workers and Containers logs at most seven days; Workflow success and error history 30 days; D1 events prune-eligible after 30 days with prune throughput as a ceiling rather than a guarantee; Queues current state only, with DLQ messages expiring after four days without a consumer; Dashboard access account-scoped and granting nothing by itself; the Observability query API needing `Observability Read` or `Workers Observability Read`.

## References

| When | Open |
|---|---|
| The environment mapping, saved queries, monitors or permission details need the full form | `docs/deploy.md` § Cloudflare-native review log access |
| An event name, `data` field, source or cut kind needs its definition | `docs/specs/architecture/ai-dense-review-logging.md` § Event catalog |
| A specific log emit point must be classified, or an excluded live-tail line must be confirmed as excluded | `docs/specs/architecture/ai-dense-review-logging-emit-points.md` |
| A column's exact type, check constraint or index is in question | `migrations/0140_review_attempt_events.sql`, `0021_review_checks.sql`, `0082_review_launches.sql`, `0083_review_route_handoffs.sql`, `0020_finding_lifecycle.sql` |
| The paid pipeline's own budget, retry and model rules bear on the failure | `docs/specs/architecture/review-budget.md` |
