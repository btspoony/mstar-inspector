### Phase 0 — Validate the two inputs, then freeze the environment

The invocation carries exactly `environment` and `pr-url`. Anything else — a branch name, a check-run id, a workflow id, a third argument — is not an input to this skill; resolve those from the two.

Run **G1** and **G2** before any GitHub or Cloudflare call. A failure here ends the investigation with a rejected-input report: no query is made, and no partial environment is assumed.

- **G1 — environment is a closed set.** The value must be literally `staging` or `production`. `prod`, `prd`, `dev`, `preview`, a hostname, a workspace name or an empty value is rejected: report `unsupported environment "<value>"` and name the two supported values. Do not map an alias onto a supported value.
- **G2 — the PR URL is canonical.** Accept only `https://github.com/<owner>/<repo>/pull/<number>`, optionally followed by exactly one of `/files`, `/commits` or `/checks`, and optionally a query and/or fragment. `owner` and `repo` may contain only letters, digits, `.`, `_` and `-`, and neither may be a dot-segment (`.` or `..`); the number is a positive integer with no leading zero.

- Anything else — another host, `http`, a different suffix such as `/pull/12/not-a-pr-view`, a trailing slash, an encoded separator, whitespace — is rejected before any read, and the rejection names only the failing category (`host`, `path`, `suffix`, `identifier`, `dot-segment`, `number`) plus the supported shape. The rejected string is never repeated into the report or the transcript. From the parse, rebuild `PR_CANONICAL=https://github.com/<owner>/<repo>/pull/<number>` and pass only that to `gh`; the original string is never forwarded.

Then freeze one row of this table for the whole investigation. It mirrors the runbook's environment section, which owns the names; `ENV_FLAG` is the only environment knob in the commands that follow.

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

**Incident window.** `<window-start>` is 24 hours before the Check run's `started_at`; `<window-end>` is the later of its `completed_at` and now, or — when `completed_at` is null — the later of `started_at` and now. When no Check run belongs to this PR and this head, fall back to the PR's `updatedAt` from Phase 1: start 24 hours before it and end at the later of `updatedAt` and now; when neither the Check timestamps nor `updatedAt` are usable, the result is `Unconfirmed`. That is a **PR-activity window**, not proof of when the delivery happened.

On the admission route the anchor is the newest Check run that belongs to this PR and this head — an `eligible` candidate; a sibling PR's run never anchors it, and neither does a run with no row in this environment's D1. The anchor is one source, never a mix: a Check whose `started_at` is missing or unparseable forfeits its `completed_at` too, and the PR's `updatedAt` then supplies both bounds.

An unusable `now` forfeits the anchor the same way: without it there is no `<window-end>`, so the result is `Unconfirmed`, never an unbounded query. `Unconfirmed` remains when no usable anchor exists or the observation time cannot be determined; when neither the Check timestamps nor `updatedAt` are usable, the table is never scanned as a substitute.

Every query that carries this window uses it as its **work** bound — `LIMIT` bounds returned rows, never rows scanned. The placeholders carry their type: `<window-start-ms>` / `<window-end-ms>` for the epoch-millisecond columns, and `<window-start-utc>` / `<window-end-utc>` for the SQLite UTC-text `created_at` columns — the same instants rendered as `YYYY-MM-DD HH:MM:SS`.

Every `wrangler` command below carries `--config wrangler.local.jsonc` (rendered by `scripts/render-wrangler-config.ts`) and the environment flag; render it before the first cloud read. Run every D1 statement below in **Workers & Pages → D1 → the resolved database → Console**, or from a shell with `SQL` set to that one statement:

```bash
wrangler d1 execute "$D1" --remote --json $ENV_FLAG --config wrangler.local.jsonc --command "$SQL"
```

### Phase 1 — Anchor the head, then classify the Check candidates against this PR and this environment

```bash
gh pr view "$PR_CANONICAL" --repo "github.com/$OWNER/$REPO" --json number,state,headRefOid,headRefName,updatedAt
gh api --hostname github.com "repos/$OWNER/$REPO/commits/$HEAD/check-runs?per_page=100&page=1&filter=all&check_name=mstar-inspector%20review" --jq '{total: .total_count, returned: (.check_runs | length), runs: [.check_runs[] | {id, external_id, status, conclusion, completed_at, started_at}] | .[0:20]}'
```

`HEAD` is `headRefOid` from the first command. Both commands are pinned to `github.com`, so a configured Enterprise default cannot answer for this PR. The check-runs request is one explicitly sized page, filtered server-side by `check_name` with `filter=all` so `total` and `returned` describe the **whole** matching population rather than the default "latest per name" view; it is then cut to 20 runs.

It reports `total` (matching runs on the commit) and `returned` (matching runs in the page). The page is **partial** when `total` exceeds 20 or `total` exceeds `returned`, and the selection is then the newest **observed** eligible run: an off-page newer run may exist, the report says so, and the confidence caps at `Medium`. A run that is not on the page cannot be selected.

- **G3 — one head.** `HEAD` is the only head this investigation may use. A D1 row, Workflow instance or log line whose `head_sha` is not `HEAD` belongs to a different attempt: it may explain *why this head superseded another*, but it is never evidence about this head's review.
- **G4 — classify before selecting.** Every candidate carries `external_id` shaped `mstar-check:v1:<check-attempt-uuid>:<generation>`; a run whose `external_id` is empty, unparsable or foreign is recorded as `unparsable` and dropped. The remaining candidates are classified against **this environment's D1** and **this PR** with one bounded lookup:

```sql
SELECT id, generation, external_id, check_run_id, head_sha, owner, repo, pr_number,
       app_id, installation_id,
       attempt_key, create_state, desired, observed, recovery_state,
       publication_id, terminal_ms, terminal_failure_status,
       last_error IS NOT NULL AS has_last_error, length(last_error) AS last_error_len,
       created_ms, updated_ms
FROM review_checks
WHERE external_id IN (<candidate-external-ids>)
ORDER BY created_ms DESC
LIMIT 20;
```

  - **eligible** — a row exists here, its `owner`, `repo` and `pr_number` equal the requested PR, and `head_sha = HEAD`.
  - **foreign** — a row exists here but belongs to another PR or head: a sibling PR sharing this commit, or a superseded head. Reported by id, never selected.
  - **unresolved** — no row in this environment's D1: the run belongs to another deployment or another system, or its Check was never registered here. Reported, never selected, and never resolved by reading the other environment.

  Select the candidate with the greatest `started_at`, then the greater numeric run `id`, **among eligible candidates only**. On a partial page that is the newest **observed** eligible run, and the report states `page-partial`. A newer foreign or unresolved run is listed with its class and does not hide the requested PR's own Check.

  No eligible candidate and the page was complete → **admission-only route**; continue at Phase 3b and record the foreign and unresolved classes in the admission report. No eligible candidate on a **partial** page → stop with `Unconfirmed page-partial`: the target may simply be off-page, so this is not absence and must not be reported as a no-check PR.
- **G5 — the selected row's identities all agree.** Its `id` equals the parsed UUID, `generation` equals the parsed generation, `external_id` equals the run's value, `owner`/`repo`/`pr_number` equal the requested PR, and `check_run_id` is `NULL` (the remote id was never proven — unproven, not absent) or equal to the run's `id`. Any disagreement stops with its own reason — `check-id-mismatch`, `generation-mismatch`, `scope-mismatch`, `check-run-id-mismatch` — because the lookup's uniqueness proves none of them alone. The head was already compared when the candidate was classified.

### Phase 2 — Bind the selected Check to exactly one execution

`review_checks.id` is the check-attempt id, never an attempt id. The attempt id is `review_launches.attempt_id`, and only when exactly one row matches the frozen pair.

```sql
SELECT attempt_id, attempt_key, attempt_generation, state, sandbox_id,
       claimed_at_ms, launched_at_ms, persisted_at_ms, failed_at_ms,
       abandoned_at_ms, revoked_ms, result_outcome,
       result_json IS NOT NULL AS has_result
FROM review_launches
WHERE attempt_key = '<attempt-key>' AND attempt_generation = <generation>
LIMIT 2;
```

`LIMIT 2` is the ambiguity probe, not a page: two rows already prove the pair is not unique, and the table is keyed by `attempt_id`, so the query can return zero, one or several rows for one Check.

- **G6 — exactly one launch row.** One row → `ATTEMPT` is its `attempt_id`, and the route is **bound**. Zero rows → no paid launch was claimed: take the **admission-only route** at Phase 3b. Two rows → the association is unresolvable: report both ids and their states, and stop with `Unconfirmed`. Never pick the first, the newest or the one that looks plausible.
- **G7 — one chain.** Every later fact must carry the bound `attempt_id`, or a `delivery_key` from the head-scoped handoff of Phase 3b. A second attempt on the same head, or a Check row for another head, is a second chain: label it, keep it out of the diagnosis, and say which chain the selected run points at.

```sql
SELECT delivery_key, attempt_id, state, created_ms, updated_ms,
       enqueued_ms, deadline_ms, settling_ms, settled_ms, settled_effects,
       settlement_dead_letter, cleanup_due_ms, foreign_publication_id,
       json_extract(payload_json, '$.head_sha') AS payload_head_sha
FROM review_attempt_handoffs
WHERE attempt_id = '<attempt>'
LIMIT 2;
```

`attempt_id` is UNIQUE here, so one row is the delivery identity for the bound attempt. Its `payload_head_sha` is compared with `HEAD` like every other fact; a non-null value that differs is a second chain, not this one.

### Phase 3 — Workflow instance history (bound route only)

```bash
set -o pipefail
wrangler workflows instances describe "$WORKFLOW" "$ATTEMPT" --json $ENV_FLAG --config wrangler.local.jsonc | jq -e --arg attempt "$ATTEMPT" 'select(.id == $attempt and (.status | IN("complete", "errored", "unknown", "paused", "queued", "running", "terminated", "waiting", "waitingForPause")) and (.steps | type == "array")) | {id, status, success, start, end, step_count: ((.steps // []) | length), steps: [((.steps // [])[0:40])[] | {name, type, success, start, end, attempt_count: ((.attempts // []) | length), attempts: [((.attempts // [])[0:10])[] | {start, end, success}]}]}'
```

The projection is mandatory and is the whole disclosure boundary: identifiers, status, success, and step and retry boundaries. It carries **no error text at all** — not the platform message, not the error name — because both are provider text of unknown shape; the failure class comes from the redacted D1 boundary facts below.

`step_count` and `attempt_count` expose truncation at 40 steps and 10 attempts per step, so a capped list is visible rather than silent. `jq -e --arg attempt "$ATTEMPT"` guards the raw instance before projecting: it must carry this attempt's `id`, a recognized `.status` (`complete`, `errored`, `unknown`, `paused`, `queued`, `running`, `terminated`, `waiting`, `waitingForPause`), and a `steps` array — empty is allowed, absent is not.

An id-only, status-less or malformed body is therefore **unavailable**, never an empty history, and it is recorded as missing evidence with confidence capped at `Medium`. `set -o pipefail` propagates the producer's own failure. `--truncate-output-limit` is not used: it applies only to the human renderer, while `--json` returns the raw instance.

For the failure detail, read the attempt's own D1 boundary facts: `workflow_platform_boundary_failed.data.platform_error_class` is the vetted platform class, `workflow_step_failed.data.error_class` is the step class, and `workflow_pre_return_checkpoint.data.persisted` says whether a durable result already existed. Cite those fields, never the Workflow response.

`WorkflowInternalError` is a platform error class, not a Cloudflare-internal root cause. Pair it with the last persisted boundary fact of that step before naming a cause, and say whether a durable result existed at that point.

### Phase 3b — Admission-only route (no eligible Check, or no launch row)

This route proves admission, not execution. Stop at the end of it.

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
  AND created_ms >= <window-start-ms> AND created_ms < <window-end-ms>
LIMIT 20;
```

The filter is positive: a row is this head's only when its payload head equals `HEAD`. Exactly one row proves an **independent admission for this head**, not ownership of the selected Check: nothing in the schema binds a Check row to a delivery before a launch exists — `review_launches` is the only Check-to-attempt association and this route has none, `review_checks.attach_delivery_id` holds the GitHub delivery id or a minted UUID rather than the handoff `delivery_key`, and a pre-admission Check fact is written with the delivery key but carries no check id.

Zero matching rows → no matching handoff row was observed in the incident window. Several rows → report each `delivery_key` with its state, `attempt_id` and `created_ms`, and stop with `Unconfirmed`; do not prefer the newest.

Null-head deliveries are unattributable to any head. Read them as a capped list rather than an aggregate — the JSON predicate cannot be time-bounded — and keep them out of this chain:

```sql
SELECT delivery_key, created_ms, state
FROM review_attempt_handoffs
WHERE json_extract(payload_json, '$.owner') = '<owner>'
  AND json_extract(payload_json, '$.repo') = '<repo>'
  AND json_extract(payload_json, '$.pr_number') = <number>
  AND json_extract(payload_json, '$.head_sha') IS NULL
  AND created_ms >= <window-start-ms> AND created_ms < <window-end-ms>
ORDER BY created_ms DESC
LIMIT 20;
```

Twenty rows is the cap and the report says `partial` when it is reached; the count is "at least 20 unattributable deliveries", never an exact total.

With one proven handoff, read the delivery's admission chronology and nothing else:

```sql
SELECT COUNT(*) AS events, COUNT(DISTINCT attempt_id) AS attempt_ids,
       MIN(ts_ms) AS first_ts_ms, MAX(ts_ms) AS last_ts_ms
FROM review_attempt_events
WHERE delivery_key = '<delivery-key>'
  AND source = 'consumer'
  AND event IN ('consumer_admission_decided', 'consumer_guard_retry',
                'consumer_delivery_finished', 'consumer_handoff_created',
                'consumer_workflow_create', 'consumer_delivery_dropped',
                'consumer_delivery_thrown', 'consumer_maintenance_settled');
```

```sql
SELECT id, ts_ms, attempt_id, source, event, phase, stage, outcome, error_code
FROM review_attempt_events
WHERE delivery_key = '<delivery-key>'
  AND source = 'consumer'
  AND event IN ('consumer_admission_decided', 'consumer_guard_retry',
                'consumer_delivery_finished', 'consumer_handoff_created',
                'consumer_workflow_create', 'consumer_delivery_dropped',
                'consumer_delivery_thrown', 'consumer_maintenance_settled')
ORDER BY ts_ms, id
LIMIT 100;
```

```sql
SELECT id, ts_ms, attempt_id, source, event, phase, stage, outcome, error_code
FROM review_attempt_events
WHERE delivery_key = '<delivery-key>'
  AND source = 'consumer'
  AND event IN ('consumer_admission_decided', 'consumer_guard_retry',
                'consumer_delivery_finished', 'consumer_handoff_created',
                'consumer_workflow_create', 'consumer_delivery_dropped',
                'consumer_delivery_thrown', 'consumer_maintenance_settled')
  AND ts_ms >= <last_ts_ms> - 900000
ORDER BY ts_ms DESC, id DESC
LIMIT 50;
```

Count and both pages carry the same filter: `source = 'consumer'` plus the consumer event names. These are consumer-owned **delivery** facts, not an attempt-free history: rows are included whether or not they carry this delivery's `attempt_id`, and that UUID is reported as the handoff's own admission id — never as the selected Check's execution.

`check_update_finished` from source `check`, and the `workflow`, `runner` and `sandbox` sources, stay out of this chronology. A delivery's pre-admission rows are unbudgeted, so the forward page and the reverse terminal window are a **partial** read: report the count beside the rows read, and say `partial` whenever they differ.

Then write the **admission report** and stop. No Workflow instance is bound by this route — a handoff may already carry an attempt UUID, but this route never attributes it to the selected Check — and there is no publication to close, so Phases 3, 4 and 7 do not run and no execution boundary may be claimed.

### Phase 4 — Canonical D1 chronology (bound route only)

The per-attempt ledger is budgeted at 512 events, so the forward page is one read of that budget. Count first, then read forward, then read the terminal window in reverse:

```sql
SELECT COUNT(*) AS events, MIN(ts_ms) AS first_ts_ms, MAX(ts_ms) AS last_ts_ms
FROM review_attempt_events
WHERE attempt_id = '<attempt>'
   OR (attempt_id IS NULL AND delivery_key = '<delivery-key>');
```

```sql
SELECT id, ts_ms, source, event, phase, stage, outcome, error_code, duration_ms
FROM review_attempt_events
WHERE attempt_id = '<attempt>'
   OR (attempt_id IS NULL AND delivery_key = '<delivery-key>')
ORDER BY ts_ms, id
LIMIT 512;
```

```sql
SELECT id, ts_ms, source, event, phase, stage, outcome, error_code, duration_ms
FROM review_attempt_events
WHERE (attempt_id = '<attempt>'
    OR (attempt_id IS NULL AND delivery_key = '<delivery-key>'))
  AND ts_ms >= <last_ts_ms> - 900000
ORDER BY ts_ms DESC, id DESC
LIMIT 100;
```

All three reads carry the delivery's unbound rows too: a fact written before the attempt existed keeps `attempt_id NULL` and its `delivery_key`. The predicates are disjoint on `attempt_id`, but the two **windows** are not — the forward page can reach into the terminal window. Merge both result sets by event `id` before counting rows read or building the timeline; a row present in both reads is one fact, and the count is the merged count.

These three reads are an explicitly **partial** sweep, and the report says so whenever rows read differ from `events`. The writer can flush retained diagnostics after cleanup with their earlier submission timestamps, so a row may land after the forward page with a `ts_ms` below its cursor; the reverse terminal window over a fixed 15-minute horizon is what catches those, and neither read proves the view is complete. `id` breaks `ts_ms` ties, and `ts_ms` is the submission time, not the D1 write latency. No forward cursor is claimed to prove coverage.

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

Detail is fetched only for the ids that decide the case, at most 20 of them:

```sql
SELECT id, ts_ms, event, outcome, error_code,
       substr(data_json, 1, 2000) AS data_preview
FROM review_attempt_events
WHERE id IN (<up-to-20-chosen-ids>);
```

```sql
SELECT id, ts_ms, event, substr(content, 1, 2000) AS content_preview
FROM review_attempt_events
WHERE id IN (<up-to-20-sandbox-output-ids>);
```

Both are bounded previews, named so nothing reads them as whole: the `substr(..., 1, 2000)` is the bound, not an instruction to the reader. A preview that ends mid-object was cut — say so, and if a named field decides the case, fetch that field alone with `json_extract`. A chunk can hold up to 65,536 bytes of private review material; it never reaches the report or an artifact.

### Phase 5 — Workers Logs projection (supplemental, at most seven days)

In the Cloudflare Dashboard, open **Workers & Pages → the resolved Worker → Observability**, or the account **Queries** page, and filter `$metadata.service` to the resolved Worker name and `attempt_id` to the attempt. Bound the search by **emission time**, clipped to what the surface still retains, at most 200 rows, never wider than the retention window: start at `max(MIN(ts_ms) - 30 minutes, now - 7 days)` and end at `min(MAX(ts_ms) + 30 minutes, now)`; no retained overlap means the surface is unavailable.

The window is padded, never a future end. When the D1 count returned no anchor, use the Check run's `started_at` and clip it the same way. A padding that crosses the retention boundary clips the window; it does not discard the retained part. If no retained overlap remains, or the Check fallback anchor is itself unusable, mark this supplemental surface **unavailable** and continue on D1.

Cap the result at 200 rows and sort the Events tab by the mirrored `ts` field. Add `log_type = "review_attempt_event"` when only the compact mirror is wanted; the runbook's saved queries cover the recurring slices, including `review-runner-stderr` for sanitized forwarded runner stderr.

Ingestion order is not event order: never derive chronology from this surface. The mirror omits `data` and `content`, so it can confirm an event happened and cannot establish settlement or cut kind. A gap at the edge of the window is an emission-window limit, not a missing event.

The optional Observability query API is outside this skill's contract: its prerequisites, permissions and request shape are owned by the runbook. Do not create, rotate or share a token during an incident; when the surface is unavailable, record it as missing evidence and continue — it is supplemental, never required.

### Phase 6 — Queue and Container evidence (bound route, only where a gap remains)

Open **Workers & Pages → Queues → the resolved queue** for backlog, oldest-message age, consumer concurrency, lag, retries and current dead-letter messages, with the DLQ read capped at 20 messages. This is current state: there is no durable message history and no native replay, and a DLQ message without an active consumer is deleted after four days.

Open **Workers & Pages → Observability → Logs**, select the `containers` dataset, and search only the same clipped interval as Phase 5 (`max(MIN(ts_ms) - 30 min, now - 7 days)` through `min(MAX(ts_ms) + 30 min, now)`, or the Check-time fallback), for the attempt UUID or the resolved container application.

A window with no retained overlap means this surface is unavailable, not empty. Cap the result at 200 rows. This covers the container application's own output; the paid runner's piped stderr is forwarded through the Durable Object to Workers Logs and is read there, not here. Container fields are account-dependent — use dataset discovery or text search instead of assuming an `attempt_id` column.

`wrangler tail` shows future events only. It is not historical evidence and does not belong in this investigation.

### Phase 7 — Close the state chain (bound route only)

```sql
SELECT id, kind, phase, recovery_state, attempts, next_attempt_ms,
       last_error IS NOT NULL AS has_last_error,
       length(last_error) AS last_error_len,
       created_ms, updated_ms, confirmed_ms, applied_ms
FROM review_publications
WHERE app_id = '<app-id>' AND installation_id = <installation-id>
  AND owner = '<owner>' AND repo = '<repo>' AND pr_number = <number>
  AND COALESCE(json_extract(payload_json, '$.admittedAttemptId'),
               json_extract(payload_json, '$.attemptId')) = '<attempt>'
  AND created_ms >= <window-start-ms> AND created_ms < <window-end-ms>
ORDER BY created_ms
LIMIT 10;
```

This probe is written to `idx_review_publications_attempt_identity` (migration 0101): `(app_id, installation_id, owner, repo, pr_number, COALESCE(admittedAttemptId, attemptId))`. The scope prefix must come first or the index cannot serve the lookup, which is why Phase 1 projects `app_id` and `installation_id` from the Check row; the index carries no head column, so `head_sha` is not an extra seek term and the attempt id — unique per head — is the discriminator.

`review_publications` has no attempt column: `$.admittedAttemptId` (older rows: `$.attemptId`) is the only binding, and the phase is the evidence. Never select `payload_json` or `proof_json` content — the payload is private and the row's phase already answers whether the publication was prepared, sent, confirmed, applied, failed, unknown or superseded. `last_error` is read as existence plus length; its redacted detail is already in the attempt's events. The scope-plus-head uniqueness leaves at most two rows per head, and ten rows is the cap: ten returned means `partial`.

The two coarse tables are read with the incident window and a row cap:

```sql
SELECT id, stage, error_code, created_at
FROM review_failures
WHERE owner = '<owner>' AND repo = '<repo>' AND pr_number = <number>
  AND head_sha = '<head>'
  AND created_at >= '<window-start-utc>' AND created_at < '<window-end-utc>'
ORDER BY created_at DESC
LIMIT 20;
```

```sql
SELECT outcome, COUNT(*) AS deliveries, MAX(created_at) AS last_at
FROM webhook_deliveries
WHERE repository_full_name = '<owner>/<repo>'
  AND created_at >= '<window-start-utc>' AND created_at < '<window-end-utc>'
GROUP BY outcome
LIMIT 10;
```

`review_failures` timestamps are SQLite UTC text, not epoch milliseconds; `stage` and `error_code` are the stable scalars, and the mechanism text is not selected. `webhook_deliveries` is scoped by `repository_full_name` because the table has no PR or head — even so it is coarse repository-and-time evidence, never per-PR proof.

Close the remaining values from the Phase 1 row and these queries:

- Check: `desired` versus `observed`, `terminal_ms`, `terminal_failure_status`, `recovery_state`, `publication_id`, and `last_error` as existence plus length.
- Handoff: `settled_ms`, `settled_effects`, `settling_ms`, `settlement_dead_letter`, `cleanup_due_ms`, `foreign_publication_id`.

