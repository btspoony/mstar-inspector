# Review-result signals — Inspector outbox, sender and backfill

## Scope

How Inspector turns a review's terminal fact into one durable outbox row, enqueues
it onto the optional Cloudflare Queue producer (`REVIEW_SIGNAL_QUEUE`), and can
backfill the previous seven days from facts that already exist. The consumer side
(ingestion, reduction, incident identity, Linear delivery) is owned by the
monitoring repository; this spec covers the producer only. The standing decisions
behind it are recorded in
[the signal-outbox ADR](../../../.agents/adr/implemented/architecture/2026-12-13-review-result-signal-outbox.md).

## Current state

Owner modules: `migrations/0167_review_signal_outbox.sql`,
`src/contracts/review-signal.ts`, `src/worker/review-signals.ts`,
`src/dashboard/runtime-config-store.ts`, `src/worker/sweep.ts`; status:
implemented (sender and backfill; no live window is configured by this change).

### Terminal facts and the outbox

A review's terminal fact is durable in one of three places, and each has one
trigger in `0167_review_signal_outbox.sql` that writes exactly one
`review_signal_outbox` row in the same statement:

| Fact | Trigger | Row |
|---|---|---|
| An attempt reaches a terminal settlement (`settled_ms` NULL → value, with `failure-row` or `publication` landed) | `review_signal_on_attempt_settled` | `event_id = attempt_id`, `settlement = 'settled'`, `kind = failure` when `failure-row` landed (failure wins over `publication`) |
| A settlement is dead-lettered (`settlement_dead_letter` NULL → value) | `review_signal_on_settlement_dead_letter` | `event_id = attempt_id`, `settlement = 'dead-lettered'` |
| A failure row belongs to no attempt | `review_signal_on_unowned_failure` | `event_id = 'rf:' || id`, `settlement = 'unowned'` |

A skip-only settlement, a pending-unknown row and `maintenance_deferred` write
nothing: their own lanes conclude them. The triggers are the only steady-state
writers of `pending` rows, so every settlement path — live, recovery, adoption
expiry, dead letter — is covered by the database instead of by each call site.

The settlement-record selection mirrors `SETTLEMENT_RECORD_EXISTS`: the
attempt-keyed row first, else the earliest row carrying the attempt's `track_id`
that is neither a `<attemptId>:…` sub-row nor an attribution-excluded stage
(`recheck`, `usage`, `rate-limit`). Cause, stage and head all read that same row,
so a publication-only success emits `kind = 'success'` with `cause` and `stage`
NULL even when non-fatal attribution rows exist for the attempt, and takes no head
from them. A degraded publication is the opposite case: its `<attemptId>:parse`
row is already durable when the attempt settles with `publication` only, so that
row is FAILURE evidence and the attempt emits `kind = 'failure'` with the parse
row's code and stage — snapshotted at settlement, because the later
`review.output.degraded_published` reclassify runs after the statement and must
not decide the signal. A dead letter with no attributable failure row falls back
to the closed `review.internal.unclassified` cause so the sender can post it, and
its stamps are clamped to the handoff's `created_ms` (`julianday('now')` is
second-precision, so a same-second dead letter could otherwise record before the
attempt it describes).

Each row is self-contained: cause (`review_failures.error_code`), stage, owner,
repository, PR number, head sha, the two instants (`occurred_ms` = the attempt's
`created_ms` or the failure row's instant; `recorded_ms` = the settlement, the
dead-letter stamp or the row's instant), the settlement, the origin and the
version. Rows are never deleted; `sent` and `failed` are the replay source and the
audit trail.

The triggers may only write literals, `COALESCE`s with constant defaults and
columns that are already `NOT NULL`, because a thrown constraint would roll back
the settlement that fired them. A source row that turns out malformed
(`owner = ''`, `pr_number = 0`) is filed by the sender as `failed` /
`invalid-row`, never at the write point.

### Version capture

`review_attempt_handoffs.app_version` and `review_failures.app_version` are bound
by the statement that creates the fact: `reserveAttemptHandoff` writes
`APP_VERSION` for the attempt, `createFailureStore` for a pre-attempt failure.
The trigger copies it, so a delayed settlement still reports the build that RAN
the attempt. A row written before `0167` — and every backfilled signal — reads
`unknown`; nothing is inferred from a deploy date. The Cloudflare Worker version
id is not used: it is not bound today, and the app version is the producer's
identity value.

### The signal wire contract

`buildReviewSignalBody` produces exactly the `review-result/v1` envelope from one
outbox row: `contract`, `event_id`, `kind`, `cause`, `stage`, `app_version`,
`pr.repository` (lower-cased `owner/repo`), `pr.number`, `head_sha` (empty → null),
`occurred_at`, `recorded_at`, `settlement`, `origin`. Every field is a closed enum
or a shape-checked identifier — there is no free text, so the consumer owns every
human-readable sentence and nothing raw (error text, stack, stderr, paths, logins,
tokens, URLs) can leave Inspector.

The builder REFUSES a row whose values fail the shapes with a closed refusal
token (`kind`, `cause`, `stage`, `app-version`, `repository`, `pr-number`,
`head-sha`, `instant`, `settlement`, `origin`); the sender files it `failed` /
`invalid-row` and enqueues nothing.

`event_id` is the producer idempotency key. An id the wire charset accepts is sent
unchanged. A halt row written without a comment id names itself with a JSON
delivery key (`rf:["123","acme",…]`), which the charset forbids; such an id is
sent as `rf-sha256:<64 lowercase hex>`, the SHA-256 of the original outbox id —
stable for one row, distinct per delivery key, and still opaque to the consumer.
The outbox row keeps its original id, and every state transition addresses that
original.

### Sender acknowledgement and backoff

The `*/15` sweep runs one sender lane after the comment-claim outbox, only while
the optional `REVIEW_SIGNAL_QUEUE` producer binding is present. The lane sends
each due row's raw `ReviewSignalBody` (`review-result/v1`, no wrapper envelope and
no HTTP token) to the Cloudflare Queue: staging binds `review-signal-queue` and
production binds `review-signal-queue-production`. Each pass selects at most
`review.signal.outbox_cap` due rows (`state = 'pending' AND attempts <
max_attempts AND next_attempt_ms <= now`), oldest due first, and moves each row
through exactly one transition, guarded by `state = 'pending'` so an overlapping
sweep cannot rewrite a resolved row:

| Outcome | Row |
|---|---|
| `sendBatch` resolves (raw body messages, chunks of at most 100) | `sent`, `sent_ms = now` |
| a row refused by `buildReviewSignalBody` | `failed`, `last_error = "invalid-row"` |
| `sendBatch` rejects | `attempts += 1`, `next_attempt_ms = now + min(retry_ms · 2^(attempts−1), 6 h)`; at `max_attempts` also `failed` / `exhausted` |

The two environments use distinct queues; the consumer derives the environment
from the queue name, while `event_id` remains the row's stable producer
idempotency key. The six-hour ceiling is a protocol bound, not a tunable.

The lane is warn-only. It logs one `review_signal_outbox {sent, failed,
exhausted}` summary per busy pass (a quiet pass says nothing) and one
`review_signal_outbox_failed {detail}` when a pass cannot complete; the detail is
the generic secret-shape redaction capped at 500 characters. A fault never changes
`runSweep`'s result, a review outcome or a settlement.

### Seven-day backfill

Backfill is the same outbox populated by SQL from facts already durable in D1,
run by the same sweep lane before the send. Three bounded statements
(`backfillReviewSignals`):

1. **Settled failures** — handoffs with `settled_ms` inside the window whose
   `settled_effects` contain `failure-row` OR whose `<attemptId>:parse` row
   exists (a degraded publication is a failure); cause/stage come from the
   settlement record (the attempt-keyed row first, else the earliest row carrying
   the attempt's `track_id` that is not a `<attemptId>:…` sub-row and not an
   attribution-excluded stage), else the parse row.
2. **Successes** — handoffs with `publication` inside the window, restricted to
   pull requests that already carry a BACKFILLED failure AND to handoffs that
   carry no failure evidence of their own (`failure-row` or a parse row), so the
   window neither emits one signal per successful review nor lets the success pass
   steal a later failed attempt on an already-backfilled pull request.
3. **Pre-attempt failures** — `review_failures` rows inside the window that no
   handoff owns (`id` and `track_id` both checked), excluding
   `maintenance_deferred`.

Dead-letter terminal facts (`settlement = 'dead-lettered'`) are captured live by
migration `0167` (`review_signal_on_settlement_dead_letter`) only and are not
selected by these three statements, because `review_attempt_handoffs` stores no
immutable dead-letter timestamp. On 2026-12-13 the owner explicitly accepted and
disclosed this one-time transition gap rather than adding a fourth backfill
statement, a dead-letter timestamp column, or an inferred historical instant: a
dead letter that landed before `0167` inside the initial seven-day window stays
unbackfilled, and once `0167` has been live for seven days every dead letter in
any subsequent seven-day window is already captured live in
`review_signal_outbox`.

Every statement is bounded (`LIMIT :cap`), idempotent (`INSERT OR IGNORE` on the
outbox primary key, plus a `NOT EXISTS` on the same event id so the `LIMIT`
applies to rows not yet written and the next pass resumes the backlog instead of
re-selecting the head), and honest: `app_version = 'unknown'`,
`origin = 'backfill'`. The run order matters — the success pass matches the
failure rows an earlier statement wrote. Nothing is inferred and no review is
replayed: only facts that are already terminal are selected.

The lane runs only while the `REVIEW_SIGNAL_QUEUE` producer binding is present,
`review.signal.backfill_from` and `review.signal.backfill_to` are both set, and
the settings read is not degraded. The operator clears both afterwards; an
empty instant deletes its row.

### Operator settings

Five keys in `review_runtime_settings`, read in one statement
(`getReviewSignalSettings`) and written in one audited batch
(`setReviewSignalSettings`, action `runtime.review_signal.set`):

| Key | Default | Range |
|---|---|---|
| `review.signal.retry_ms` | 60 000 | 30 000 .. 3 600 000 |
| `review.signal.max_attempts` | 8 | 1 .. 20 |
| `review.signal.outbox_cap` | 50 | 1 .. 500 |
| `review.signal.backfill_from` | absent = off | RFC 3339 instant |
| `review.signal.backfill_to` | absent = off | RFC 3339 instant |

Absent rows are the documented defaults. An untrusted value, an unreadable
instant, a lone window end or a start after its end answers ALL defaults with
`degraded: true` and the backfill OFF — a broken read can neither widen a retry
bound nor authorize a window. A write refuses the whole group on any of those
conditions, with no row and no audit entry. The three numeric values drive the
sender; the two instants drive the backfill window. `webhookTimeoutMs` remains the
sweep's existing POST bound.

### Scoring V2 runner signals

Owner modules: `src/pipeline/ci-status.ts`,
`src/pipeline/review-attempt-execution.ts`, `src/pipeline/review-attempt.ts`,
`packages/runner/src/runner.ts`, `packages/runner/src/runtime-omp.ts`,
`packages/runner/src/report.ts`, `packages/runner/src/finding-grounding.ts`,
`packages/shared/src/runtime.ts`, `src/pipeline/comment.ts`.

- **Engine pin:** the harness version and ref are pinned in
  `src/contracts/sandbox-images.ts` (`HARNESS_VERSION`, `harnessRef`) and
  mirrored by the sandbox image's `# image-inputs:` line in
  `sandbox-image/Dockerfile`; the Worker and runner manifests depend on
  `@mstar-harness/engine` matching that pin. A bump moves those declarations
  together, never a copied version literal in prose or tests.
- **Non-self `ciStatus`:** collected Worker-side during `prepare` through the
  existing `review-write` installation grant (`ReviewCommenter.getCiStatus` →
  `fetchCiStatus`) with zero new sandbox steps. Only Inspector's own review
  Check Run is excluded (`name === CHECK_NAME`, matching `githubAppId` when
  known); third-party Apps are never excluded. Classification: any
  `failure` / `timed_out` / `action_required` / `startup_failure` run yields
  `failing` (ahead of pending); else any non-completed run yields `pending`;
  else any `success` yields `green`; else `none`. `cancelled` (also
  `skipped` / `neutral`) is never failing. The combined commit-status endpoint
  is consulted only when GitHub returns no Check Runs. Missing token/head,
  network/timeout, non-200 or malformed responses fail open to `none`; a CI
  read fault never fails the review.
- **Full-PR `prChangedPaths`:** collected in the same `prepare` diff/numstat
  capture without a new sandbox step. When the full PR diff fits the existing
  2 MiB bounded read, `parseFullDiffChangedPaths` extracts every changed path
  in memory (renames/copies, binary and mode-only records, C-quoted/octal
  paths, deletions). On >2 MiB overflow, incremental rounds union the bounded
  diff-prefix paths with expanded `git diff --numstat` paths; a round with no
  prior base uses numstat paths alone, including `{old => new}` rename
  expansion. Paths are sanitized (trimmed, single-line, deduplicated, at most
  500 chars and 2000 entries). Both fields hydrate from `PreparedAttempt`
  through the R2 snapshot / `decodeWorkflowInput` and runner input
  (`RunnerInputJson` / `parseRunnerInput` / `hydrateArtifact`) into
  `AgentRuntimeRunInput`; legacy snapshots without them stay valid.
- **`buildScoringSignals`:** drives `changedPaths` and `hasExecutableChanges`
  from `prChangedPaths` when non-empty (falling back to executable recon-fact
  changed files), never from the increment diff alone; it also emits
  `ciStatus`, `hasSpec`, `truncatedScopes`, `changeSize`, revalidation
  closure/leftover counts, `contextIncomplete` and `incomplete`.
- **`hasSpec`:** true only when a linked issue carries explicit
  acceptance-criteria structure — an AC heading plus a list item, a
  `- [ ]`/`- [x]` checkbox, or an `AC<N>` / `Acceptance criterion` line; a
  plain bullet list yields `hasSpec: false`.
- **Optional internal `unmetAc`:** when `hasSpec` is true, the report seat may
  additionally return `unmetAc: [{ unsafeToShip: boolean, surface?:
  "implementation" | "tests" | "docs" }]` (internal schema only; validated,
  then stripped from the `mstar.report/v1` document). After the report
  settles, `resynthesizeAfterReport` re-runs `synthesizeReview` with the base
  signals, `hasSpec` and `unmetAc` to recompute `spec_alignment` on both the
  quick/default and deep paths (preserving a non-derivable deep parent
  verdict). A report failure or malformed `unmetAc` keeps the pre-report
  envelope and never fails the review.
- **Filtered `truncated_scopes`:** the engine's `filterTruncatedScopes` drops
  blank entries and negative/benign disclaimers (for example `none`,
  `No truncated scopes.`, `all changed files were read in full`) while keeping
  real truncated paths/exceptions; it applies at envelope normalization,
  finding-grounding passthrough, quick aggregation, deep scoring and
  recompute/filter synthesis.
- **Native `sinceSha`:** Gate Card V1.1 passes the prior reviewed base natively
  to `renderReviewMarkdown` via `RenderReviewMarkdownOptions.sinceSha`; the
  Inspector post-processing splice is removed while layout, markers, budget
  clamp and anti-injection stay unchanged (details in
  [github-review-comment-mapping.md](github-review-comment-mapping.md)).

## Compatibility

- **Old Inspector, new schema** — pre-0167 inserts omit `app_version` → `NULL` →
  `unknown`. Nothing else changes shape.
- **Sender off (no queue binding)** — rows accumulate `pending`; rows file
  `failed` / `exhausted` only at the attempt cap and stay replayable. A
  self-hosted deployment that keeps the top-level `REVIEW_SIGNAL_QUEUE` producer
  entry must create `review-signal-queue` first or remove that entry.
- **Backfill** — `INSERT OR IGNORE` plus the `NOT EXISTS` guard shares one event
  id with the live triggers, so a fact captured live is never duplicated and a
  backfilled fact is never re-sent as a new signal.
- There is no down migration; a rollback is the pre-0167 binary over the kept
  schema, which leaves the outbox untouched and simply stops adding rows.
