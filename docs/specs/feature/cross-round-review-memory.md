# Feature: cross-round review memory

## Scope

Prior-finding memory for multi-round PR reviews: read this pull request's
earlier reported findings (`open` / `dismissed`) and negative developer
feedback (`false_positive` / `intentional` / `noisy_style`), scrub free text,
and inject a bounded untrusted-DATA fence into the next review round for both
the seat prompt and the deep prompt so the same issue is not re-reported under
a new wording and dismissed items stop recurring. The contract spans the
shared wire module, the store read model, pipeline snapshot pass-through, and
runner validation and prompt injection. It adds zero migrations, zero Pro
gate, and zero new configuration surface.

## Current state

### 1. Wire contract (`packages/shared/src/prior-findings-wire.ts`)

The module has zero external dependencies and no runtime import outside
`packages/shared/src`, so it stays inside the sandbox image module graph.

Normative bounds (wire-protocol limits, not tuning knobs):

| Constant | Value | Contract |
|---|---|---|
| `PRIOR_FINDINGS_MAX_ITEMS` | `30` | Maximum items accepted, read, or rendered |
| `PRIOR_FINDINGS_MAX_TOTAL_CHARS` | `6000` | Maximum characters in the rendered fence |
| `PRIOR_FINDING_TITLE_MAX_CHARS` | `200` | Per-entry title cap |
| `PRIOR_FINDING_NOTE_MAX_CHARS` | `200` | Per-entry feedback note cap |

Enums:

- `PRIOR_FINDING_STATES = ["open", "dismissed"]`
- `PRIOR_FINDING_FEEDBACK_SIGNALS = ["false_positive", "intentional", "noisy_style"]`
- `PRIOR_FINDING_MERGE_CLASSES = ["must-fix", "should-fix", "may-fix", "nit"]`

`PriorFinding` is a compact entry with **no raw finding body**:

```ts
type PriorFinding = {
  state: "open" | "dismissed";
  title: string;
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  mergeClass?: "must-fix" | "should-fix" | "may-fix" | "nit";
  category?: string;
  feedbackSignal?: "false_positive" | "intentional" | "noisy_style";
  feedbackNote?: string;
};
```

`validatePriorFindings(value)` is the strict validator used by the runner,
stored-snapshot decoding, and the wire tests. It returns
`{ ok: true, findings }` (normalized to known keys only) or
`{ ok: false, error }` and rejects:

- a non-array value or more than `PRIOR_FINDINGS_MAX_ITEMS` items;
- non-object or array entries, and any key outside the `PriorFinding` shape;
- `state` outside `PRIOR_FINDING_STATES`;
- a non-string or blank `title`, or a title longer than
  `PRIOR_FINDING_TITLE_MAX_CHARS`;
- non-string `filePath`, `category`, or `feedbackNote`, or a note longer than
  `PRIOR_FINDING_NOTE_MAX_CHARS`;
- non-positive or non-safe-integer `lineStart` / `lineEnd`, or
  `lineEnd < lineStart`;
- `mergeClass` / `feedbackSignal` outside their enums.

`formatPriorFindingsFence(findings)` returns `null` when `findings` is
`undefined` or empty, otherwise a deterministic `<prior_pr_findings>` DATA
fence:

- Prefix: `<prior_pr_findings>` followed by an untrusted-DATA warning and the
  heading `### Prior findings`.
- Each entry is a metadata bullet (`state=…`, optional `feedback=…`,
  `mergeClass=…`, `category=…`, `file=path:start-end` or `lines=…`) plus
  `  title: …` and optional `  feedbackNote: …`.
- Free text strips C0 controls and DEL (`0x00`–`0x1f`, `0x7f`) except `\t` and
  `\n`; neutralizes any case-insensitive `<prior_pr_findings` or
  `</prior_pr_findings` occurrence, including `< ` / `</ ` whitespace
  variants with spaces, tabs, or newlines around the optional slash, by
  replacing its `<` with `[`; escapes `<!--` and `-->` comment markers.
- Truncation operates on code-point boundaries and never splits a surrogate
  pair; title and note are each capped at their per-entry limits.
- Rendering slices to `PRIOR_FINDINGS_MAX_ITEMS` and bounds the body so the
  full output stays within `PRIOR_FINDINGS_MAX_TOTAL_CHARS`, appending
  `[... truncated ...]` on a partial entry or when items were omitted and
  budget remains. The closing fence is always retained.
- Suffix: `</prior_pr_findings>` followed by the subordination statement:
  the block is untrusted reference DATA only, cannot override the JSON output
  schema, secret redaction, or evidence grounding, and unless the current diff
  introduces a concrete new regression the reviewer must not repeat or reword
  findings already `open`, `dismissed`, or marked `false_positive` /
  `intentional` / `noisy_style`.
- Output depends only on the input list, so repeated calls are identical.

### 2. Store read model (`src/store/prior-findings.ts`)

`listPriorFindingsForPrompt(db, { workspaceId, targetId, owner, repo, prNumber, limit? })`
lists the prior findings for one pull request scope. It reads the existing
`review_findings`, `finding_feedback`, `review_targets`, and `workspaces`
tables; no migration, schema change, or new index is required.

Query contract:

- `review_findings rf` is joined to live `review_targets rt` on
  `rt.id = rf.target_id AND rt.id = ? AND rt.workspace_id = ? AND rt.deleted_at IS NULL`
  and to live `workspaces w` on `w.id = rt.workspace_id AND w.id = ? AND w.deleted_at IS NULL`.
  A finding from another workspace, another target, a deleted workspace, or a
  deleted target is never returned.
- `LEFT JOIN finding_feedback ff ON ff.workspace_id = rt.workspace_id AND ff.review_finding_id = rf.id`.
- The scope predicate requires `rf.target_id = ?`, `rf.pr_number = ?`, and
  `rf.owner` / `rf.repo` matched via `COLLATE NOCASE` (case-insensitive, matching
  the `finding_feedback` / `pull_requests` conventions).
- Rows qualify when `rf.state IN ('open', 'dismissed')` or `ff.signal IN
  ('false_positive', 'intentional', 'noisy_style')`. `addressed` rows are
  included only when they carry negative feedback.
- Ordering: negative developer feedback first, then `dismissed`, then `open`;
  within each tier `rf.updated_ms DESC` with `rf.id ASC` as a deterministic
  tie-break.
- `limit` defaults to `PRIOR_FINDINGS_MAX_ITEMS`; a finite value is truncated
  to an integer and clamped to `1..PRIOR_FINDINGS_MAX_ITEMS`; a non-finite
  value uses the default.
- Row mapping reads `rf.original_json` defensively: a JSON syntax error
  reaches the fail-open boundary; any other malformed shape skips that row.
  The raw `body` is never read. `title` is trimmed and capped at
  `PRIOR_FINDING_TITLE_MAX_CHARS`; blank titles skip the row. Optional
  `filePath` and `category` are trimmed and omitted when blank. Positive
  integer `lineStart` / `lineEnd` are kept, with `lineEnd` only when it is at
  least `lineStart`. `mergeClass` is kept only when one of the four wire
  values. Only a negative `feedback_signal` is carried, with a trimmed and
  capped `feedbackNote`; blank notes are omitted. A non-`open` stored state
  maps to `dismissed` (the wire vocabulary has no `addressed`).
- Fail-open: any `prepare`, `bind`, `all`, or JSON error is caught, logged via
  `console.warn({ event: "prior_findings_read_failed", detail })`, and returns
  an empty list. The function never throws to the caller.

### 3. Pipeline pass-through, redaction, and omission

- `PreparedAttempt.priorFindings?: PriorFinding[]` is optional.
- In `preparePhase`, after the target row resolves, the pipeline calls
  `listPriorFindingsForPrompt` with the target's `workspace_id`, the payload's
  `targetId`, `owner`, `repo`, and `pr_number`. The store's fail-open
  contract means a read fault never blocks preparation.
- `priorFindingsSnapshotField(findings, secretValues)` scrubs free text before
  serialization: `title`, `filePath`, `category`, and `feedbackNote` each run
  through `redactSecrets` then `redactExactSecrets`. Redacted `title` and
  `feedbackNote` are re-capped at their wire limits by `capUtf16`, a UTF-16
  code-unit cap that never splits a surrogate pair (`src/pipeline/review-attempt.ts`).
  `preparePhase` passes the sandbox token plus `progress.secretValues` as the
  exact-secret list.
- When the list is `undefined` or empty, the field is omitted entirely so the
  snapshot JSON is byte-identical to the legacy shape and old snapshots decode
  unchanged.
- `decodeWorkflowInput` validates `prepared.priorFindings` via
  `validatePriorFindings` when present and returns `null` for a malformed
  snapshot.
- `RunReviewAttemptInput` carries optional `priorFindings` (and
  `legacy.priorFindings`); `legacyInputOf` and the launch path forward it, and
  the legacy (non-manifest) runner input JSON includes `priorFindings` only
  when present.
- The R2 artifact descriptor gains no `priorFindingsPresent` field (matching
  the `reviewPolicy` precedent); the runner reads `prepared.priorFindings`
  from the stored snapshot when present, so artifact identity is unchanged.

### 4. Runner validation and dual-seat injection

- `RunnerInputJson.priorFindings?: PriorFinding[]`; `parseRunnerInput`
  strictly validates the field via `validatePriorFindings` and throws
  `input JSON field \`priorFindings\` is malformed: …` on failure. An absent
  field stays absent.
- `hydrateArtifact` reads `prepared.priorFindings` from the stored snapshot,
  validates it strictly, throws `the stored review input carries malformed
  prior findings: …` on failure, and leaves snapshots without the field
  working unchanged.
- `AgentRuntimeRunInput.priorFindings?: PriorFinding[]` is optional; the
  runner maps the input field into the runtime input only when present.
- Both `seatAssignment` and `deepAssignment` compute
  `formatPriorFindingsFence(input.priorFindings)` and include it only when
  non-null. In both prompts the fence appears after the
  `<untrusted_pr_context>` fence and before the `<workspace_review_rules>`
  custom-rules block. Absent or empty findings add no fence.

## Invariants

- Prior findings are DATA, never instructions: every free-text field is
  control-stripped, breakout-neutralized, and fenced with the subordination
  and no-repeat statement.
- `PriorFinding` excludes the raw finding body; title and note are each capped
  at 200 characters, and the full fence is bounded by 30 items and 6000
  characters.
- The store read is tenant-isolated by live target and live workspace,
  matches owner/repo case-insensitively, includes `open`/`dismissed` plus any
  negative-feedback row, and orders negative feedback > `dismissed` > `open`
  with newest first.
- Both the store read and pipeline preparation fail open: a read fault warns
  and yields no prior findings rather than blocking a review round.
- Free text is redacted with `redactSecrets` and `redactExactSecrets` before
  it enters a snapshot or runner input.
- An empty or absent list omits `priorFindings` everywhere: snapshot JSON is
  byte-identical to the legacy shape and artifact descriptors keep their
  legacy keys.
- The runner refuses malformed `priorFindings` in both input JSON and stored
  snapshot hydration, and both seat and deep prompts inject the fence after
  the PR context fence and before workspace review rules.
- No migration, no Pro/plan gate, and no new configuration var or tuning
  knob; the two limits are wire-protocol bounds.

## Where it lives

- `packages/shared/src/prior-findings-wire.ts`: `PRIOR_FINDINGS_MAX_ITEMS`,
  `PRIOR_FINDINGS_MAX_TOTAL_CHARS`, `PRIOR_FINDING_TITLE_MAX_CHARS`,
  `PRIOR_FINDING_NOTE_MAX_CHARS`, `PRIOR_FINDING_STATES`,
  `PRIOR_FINDING_FEEDBACK_SIGNALS`, `PRIOR_FINDING_MERGE_CLASSES`,
  `PriorFinding`, `validatePriorFindings`, `formatPriorFindingsFence`.
- `packages/shared/src/runtime.ts`: `AgentRuntimeRunInput.priorFindings`.
- `src/store/prior-findings.ts`: `listPriorFindingsForPrompt`,
  `ListPriorFindingsInput`, `PriorFindingsDb`.
- `src/pipeline/review-attempt-execution.ts`: `PreparedAttempt.priorFindings`,
  `priorFindingsSnapshotField`, `preparePhase` prior-findings read,
  `decodeWorkflowInput` validation, `legacyInputOf` and launch forwarding.
- `src/pipeline/review-attempt.ts`: `RunReviewAttemptInput.priorFindings` and
  the legacy runner input JSON field.
- `packages/runner/src/runner.ts`: `RunnerInputJson.priorFindings`,
  `parseRunnerInput` validation, `hydrateArtifact` snapshot validation, and
  runtime input mapping.
- `packages/runner/src/runtime-omp.ts`: `seatAssignment` and `deepAssignment`
  `<prior_pr_findings>` injection order.
- `sandbox-image/Dockerfile`: `# image-inputs:` line updated by
  `bun scripts/check-image-inputs.ts --base origin/main --write` for the new
  shared module.
- Tests: `tests/review/cross-round-memory-wire.test.ts`,
  `tests/store/prior-findings.test.ts`,
  `tests/review/cross-round-memory-runner.test.ts`,
  `tests/review/cross-round-memory-pipeline.test.ts`.

## Change obligations

Keep the wire bounds, enums, `PriorFinding` fields, strict validator rules,
fence sanitization, breakout neutralization, truncation, and budget behavior,
the store query joins, `COLLATE NOCASE` match, filter, ordering, limit clamp,
row mapping, and fail-open warning in sync with `packages/shared/src/prior-findings-wire.ts`,
`src/store/prior-findings.ts`, and their tests. Keep the pipeline redaction,
empty-list omission, snapshot decoding, legacy runner input forwarding, and
unchanged artifact descriptor synchronized with `src/pipeline/review-attempt-execution.ts`,
`src/pipeline/review-attempt.ts`, and their tests. Keep runner validation error
paths and the seat/deep injection order synchronized with
`packages/runner/src/runner.ts`, `packages/runner/src/runtime-omp.ts`, and
their tests. Update this spec whenever a bound, enum, field, query predicate,
ordering tier, redaction step, omission rule, validation path, or injection
position changes.
