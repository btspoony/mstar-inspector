# Feature: finding feedback loop

## Scope

Per-finding feedback and dismissal-to-rule learning for the review backend:
recording a reviewer signal on a published finding, grouping repeated
dismissals into promotion candidates, promoting them into workspace or target
review rules, and surfacing an additive feedback summary in Quality Insights.
HTTP API routes and UI surfaces are out of scope for this slice.

## Current state

### 1. Storage (`migrations/0184_finding_feedback.sql`)

`finding_feedback` stores one row per `(workspace_id, review_finding_id)` with
the reviewer signal and a snapshot of the original finding fields needed for
promotion:

| Column | Type / constraint | Contract |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | Feedback row id; preserved across upserts |
| `workspace_id` | `TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE` | Owning workspace |
| `target_id` | `TEXT NOT NULL REFERENCES review_targets(id) ON DELETE CASCADE` | Target of the reviewed finding |
| `review_finding_id` | `TEXT NOT NULL REFERENCES review_findings(id) ON DELETE CASCADE` | Reviewed finding row |
| `owner` | `TEXT NOT NULL` | Snapshot of `review_findings.owner` |
| `repo` | `TEXT NOT NULL` | Snapshot of `review_findings.repo` |
| `pr_number` | `INTEGER NOT NULL` | Snapshot of `review_findings.pr_number` |
| `finding_id` | `TEXT NOT NULL` | Snapshot of `review_findings.finding_id` |
| `signal` | `TEXT NOT NULL CHECK (signal IN ('helpful','false_positive','intentional','noisy_style'))` | Feedback signal |
| `note` | `TEXT` | Trimmed reviewer note, at most 500 characters; `NULL` when blank |
| `category` | `TEXT` | Snapshot of `original_json.category`, trimmed and lowercased; `NULL` when blank |
| `file_path` | `TEXT` | Snapshot of `original_json.filePath`, trimmed; `NULL` when blank |
| `merge_class` | `TEXT` | Snapshot of `original_json.mergeClass` when one of `must-fix`, `should-fix`, `may-fix`, `nit`; otherwise `NULL` |
| `created_by`, `created_at` | `TEXT NOT NULL` | Original creator and creation time; preserved across upserts |
| `updated_by`, `updated_at` | `TEXT NOT NULL` | Last writer and update time |
| `promoted_at` | `TEXT` | Time the row was folded into a rule; `NULL` while unpromoted |
| `promoted_kind` | `TEXT CHECK (promoted_kind IS NULL OR promoted_kind IN ('custom_rule','path_ignore'))` | Promotion target kind |
| `promoted_value` | `TEXT` | Trimmed custom-rule line or normalized path-ignore glob |
| `promoted_scope` | `TEXT CHECK (promoted_scope IS NULL OR promoted_scope IN ('workspace','target'))` | Scope the rule was promoted to |

- `UNIQUE (workspace_id, review_finding_id)` enforces one feedback row per
  workspace and review finding.
- All three foreign keys use `ON DELETE CASCADE`, so deleting a workspace,
  target, or review finding removes its feedback rows.
- Declared indexes:
  - `idx_finding_feedback_pr (workspace_id, target_id, owner, repo, pr_number)`
  - `idx_finding_feedback_ws_signal (workspace_id, signal, created_at)`
  - `idx_finding_feedback_target (target_id, promoted_at)`
- No existing table is altered and no seed rows are inserted.

### 2. Signal taxonomy (normative)

`FINDING_FEEDBACK_SIGNALS = ["helpful", "false_positive", "intentional", "noisy_style"]`:

| Signal | Meaning | Promotion candidate |
|---|---|---|
| `helpful` | The finding identified a real, actionable problem | No |
| `false_positive` | The finding was incorrect | Yes |
| `intentional` | The flagged behavior is deliberate | Yes |
| `noisy_style` | The finding is style noise rather than a defect | Yes |

### 3. Record, upsert, delete, and list (normative)

- `recordFindingFeedback(db, { id, workspaceId, reviewFindingId, signal, note?, actor, now })`:
  - An invalid `signal` or a trimmed `note` longer than
    `FINDING_FEEDBACK_NOTE_MAX_CHARS = 500` returns `{ kind: "invalid", error }`.
  - Live-target workspace check: the review finding must join a target whose
    `workspace_id` matches the request and whose `deleted_at IS NULL`, and the
    workspace must also have `deleted_at IS NULL`. A missing, deleted, or
    foreign-workspace finding returns `{ kind: "not_found" }`.
  - Snapshot fields come from `review_findings.original_json` using the
    `OriginalFinding` camelCase names: `category` is trimmed and lowercased
    when non-empty (else `NULL`), `filePath` is trimmed when non-empty (else
    `NULL`), and `mergeClass` is kept only when it is one of `must-fix`,
    `should-fix`, `may-fix`, `nit` (else `NULL`). The row also snapshots
    `target_id`, `owner`, `repo`, `pr_number`, and `finding_id`.
  - `note` is trimmed; an empty result is stored as `NULL`.
  - Upsert keys on `(workspace_id, review_finding_id)`: on conflict only
    `signal`, `note`, `updated_by`, and `updated_at` are updated. `id`,
    `created_by`, `created_at`, the snapshot columns, and any `promoted_*`
    metadata from the original row are preserved.
  - Returns `{ kind: "ok", feedback }` with the stored row.
- `deleteFindingFeedback(db, { workspaceId, reviewFindingId })` deletes by
  `workspace_id` and `review_finding_id` and returns `{ deleted }` based on
  whether a row changed.
- `listPullRequestFindingFeedback(db, { workspaceId, targetId?, owner, repo, prNumber })`
  returns rows scoped by `workspace_id` (and `target_id` when given), matching
  the pull request coordinates, ordered `created_at ASC, id ASC`.

### 4. Promotion candidates (normative)

- `listFeedbackPromotionCandidates(db, { workspaceId, targetId?, limit? })`
  reads rows where `workspace_id = ?`, `promoted_at IS NULL`, and
  `signal IN ('false_positive','noisy_style','intentional')`, optionally
  narrowed to `target_id = ?`.
- `limit` defaults to 20 and is clamped to `1..50`.
- `pathIgnore` candidates group rows with a non-empty trimmed `file_path` by
  that path: `{ kind: "path_ignore", key, filePath, count, feedbackIds, signals }`
  where `feedbackIds` and unique `signals` are sorted ascending.
- `customRule` candidates group rows with a non-empty trimmed, lowercased
  `category` by `(category, merge_class)`:
  `{ kind: "custom_rule", key, category, mergeClass, count, feedbackIds, sampleNotes, draftRuleText }`.
  `key` is `${category}|${mergeClass ?? "any"}`; `sampleNotes` is up to three
  distinct trimmed non-empty notes sorted ascending; `draftRuleText` is the
  deterministic sentence
  `Stop flagging "<category>" findings[ of merge class <mergeClass>] unless they introduce a concrete defect.`
- Both arrays are sorted by `count DESC`, then `key ASC`, and truncated to
  `limit`. Returns `{ pathIgnore, customRule }`.

### 5. Rule promotion (normative)

- `promoteFindingFeedbackToRule(db, { workspaceId, targetId?, scope, kind, value, feedbackIds, updatedBy, now })`:
  - Validates `scope` in `PROMOTION_SCOPES = ["workspace", "target"]`,
    `kind` in `PROMOTION_KINDS = ["custom_rule", "path_ignore"]`, and
    `feedbackIds` as an array of strings; anything else returns
    `{ kind: "invalid", error }`.
  - The workspace must be live (`deleted_at IS NULL`). Target scope requires a
    `targetId` that is live and owned by the workspace; a missing, deleted, or
    foreign target returns `{ kind: "not_found" }`.
  - Reads the current effective rules through `src/store/review-rules-policy.ts`:
    `readWorkspaceReviewRules` for workspace scope, `readTargetReviewRules` for
    target scope (a null read returns `{ kind: "not_found" }`).
  - `custom_rule`: trims `value` and rejects an empty result. Existing
    `customRules` are split into trimmed non-empty lines; if a line matches
    `value` case-insensitively the existing text is kept, otherwise the value
    is appended on a new line. A result longer than
    `CUSTOM_RULES_MAX_CHARS = 4000` is invalid.
  - `path_ignore`: normalizes `value` with `normalizeGlobPattern`, rejects an
    empty result or one longer than `PATH_IGNORE_GLOB_MAX_CHARS = 200`, keeps
    an existing identical glob unchanged, and otherwise appends it. A result
    longer than `PATH_IGNORE_GLOBS_MAX = 50` entries is invalid.
  - Persists via `setWorkspaceReviewRules` (workspace scope) or
    `setTargetReviewRules` (target scope, with the full effective next value
    as a target override) and propagates their `invalid`/`not_found` results.
  - Stamps `promoted_at`, `promoted_kind`, `promoted_value`, `promoted_scope`,
    `updated_by`, and `updated_at` on the supplied row ids, always constrained
    by `workspace_id = ?`. Target-scope promotion additionally constrains
    `target_id = ?`, so it never stamps another target's feedback. Updates are
    chunked at 90 ids to stay under D1's bind-parameter cap and skipped when
    `feedbackIds` is empty. `promoted_value` stores the trimmed rule text or
    the normalized glob.
  - Returns `{ kind: "ok", value, feedbackUpdated, rules }`.

### 6. Quality Insights `feedback_summary` (normative)

`QualityMetrics` gains the additive `feedback_summary` field; every existing
`QualityMetrics` and `Insights` field keeps its name, shape, and value, and the
insights summary payload carries `quality_metrics.feedback_summary` verbatim.

| Field | Contract |
|---|---|
| `total_feedback` | Sum of all four signal counts |
| `helpful_count` | Rows with `signal = 'helpful'` |
| `false_positive_count` | Rows with `signal = 'false_positive'` |
| `intentional_count` | Rows with `signal = 'intentional'` |
| `noisy_style_count` | Rows with `signal = 'noisy_style'` |
| `precision_rate` | `helpful / (helpful + false_positive + noisy_style)`; `null` when the denominator is 0; `intentional` is excluded |
| `top_false_positive_categories` | Up to 10 `{ category, count }` rows, category lowercased and trimmed, aggregated across `false_positive` and `noisy_style`, ordered `count DESC, category ASC` |

- Empty scope returns zero counts, `precision_rate: null`, and an empty
  `top_false_positive_categories`.
- The single `finding_feedback` aggregation statement combines two `UNION ALL`
  branches discriminated by `kind`: `'signal'` returns per-signal counts
  (`key`, `count`), and `'category'` returns the top-10 normalized category
  counts (`key`, `count`). It is tenant-scoped on `finding_feedback ff` by the
  live-target predicate for the requested scope plus an explicit
  `ff.workspace_id = ?`. Workspace-scope reads also apply the live-target `repo`
  filter (owner and repository name, `COLLATE NOCASE`); target-scope reads
  ignore it because the target already names one repository.
- The window is clamped to at most 90 days (default 30) and applied to
  `finding_feedback.created_at` with an ISO-8601 UTC cutoff. Both branches carry
  the same tenant predicate and constant bind count, and the statement is
  appended to the existing insights batch; it adds one batch statement (total
  batch budget 11 with repos / 10 without).
- `top_false_positive_categories` excludes `NULL` and blank categories and
  groups by `LOWER(TRIM(category))`.
- The store and wire shape carry no internal `RP` terminology.

## Invariants

- One feedback row per `(workspace_id, review_finding_id)`; upserts preserve
  `id`, `created_by`, `created_at`, snapshots, and promotion metadata.
- Feedback can only be recorded for a live review finding under a live target
  in the same live workspace.
- Feedback rows cascade-delete with their workspace, target, and review
  finding.
- Only unpromoted `false_positive`, `noisy_style`, and `intentional` rows feed
  promotion candidates.
- Promotion always respects the review-rules limits
  (`CUSTOM_RULES_MAX_CHARS = 4000`, `PATH_IGNORE_GLOB_MAX_CHARS = 200`,
  `PATH_IGNORE_GLOBS_MAX = 50`) and stamps rows scoped to the workspace (and to
  the target for target scope).
- `precision_rate` excludes `intentional` and is `null` on a zero denominator.
- `feedback_summary` is additive, tenant-scoped, window-clamped, and uses a
  constant D1 bind count.

## Where it lives

- `migrations/0184_finding_feedback.sql`: `finding_feedback` table, CHECK
  constraints, cascading foreign keys, `UNIQUE (workspace_id, review_finding_id)`,
  and the three declared indexes.
- `src/store/finding-feedback.ts`: `FINDING_FEEDBACK_SIGNALS`,
  `FINDING_FEEDBACK_NOTE_MAX_CHARS`, `PROMOTION_KINDS`, `PROMOTION_SCOPES`,
  `FindingFeedbackRow`, `PathIgnoreCandidate`, `CustomRuleCandidate`,
  `recordFindingFeedback`, `deleteFindingFeedback`,
  `listPullRequestFindingFeedback`, `listFeedbackPromotionCandidates`,
  `promoteFindingFeedbackToRule`.
- `src/store/review-rules-policy.ts`: `readWorkspaceReviewRules`,
  `readTargetReviewRules`, `setWorkspaceReviewRules`, `setTargetReviewRules`
  reused for rule persistence.
- `packages/shared/src/review-rules.ts`: `CUSTOM_RULES_MAX_CHARS`,
  `PATH_IGNORE_GLOB_MAX_CHARS`, `PATH_IGNORE_GLOBS_MAX`, `normalizeGlobPattern`.
- `src/dashboard/insights-store.ts`: `FeedbackSummary`,
  `QualityMetrics.feedback_summary`, and the single `finding_feedback`
  aggregation statement with its two `UNION ALL` branches (signal counts and
  top-10 category counts).
- Tests: `tests/store/finding-feedback-migration.test.ts`,
  `tests/store/finding-feedback.test.ts`,
  `tests/dashboard/insights-feedback-summary.test.ts`,
  `tests/integration/finding-feedback-migration-d1.test.ts`.

## Change obligations

Keep the table columns, constraints, indexes, signal taxonomy, snapshot and
upsert rules, candidate grouping and ordering, promotion limits and stamping,
and the `feedback_summary` formula and tenant scoping synchronized with the
migration, store, insights store, and their tests. Update this spec whenever a
column, bound, promotion scope, or metrics field changes.
