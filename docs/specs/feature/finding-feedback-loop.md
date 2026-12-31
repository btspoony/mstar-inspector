# Feature: finding feedback loop

## Scope

Per-finding feedback and dismissal-to-rule learning for the review backend:
recording a reviewer signal on a published finding, grouping repeated
dismissals into promotion candidates, promoting them into workspace or target
review rules, and surfacing an additive feedback summary in Quality Insights.
HTTP API routes, Atelier Stream UI surfaces, and the GitHub inline review-comment
feedback entry point are in scope.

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

### 7. GitHub inline review-comment feedback (normative)

Reviewers record a signal by replying directly under one of this App's inline
review comments with a standalone mention and a declared feedback instruction.
The entry point adds zero GitHub App permissions and zero migrations: it reuses
the existing `finding_feedback` table, `recordFindingFeedback`, and the
`pull_requests: write` (`review-write`) installation grant.

- **Manifest event:** `pull_request_review_comment` is added to `default_events`
  in both `ManifestPayload` and `buildManifest` (`src/dashboard/manifest.ts`).
  `default_permissions` stays unchanged:
  `contents: write`, `metadata: read`, `pull_requests: write`,
  `issues: write`, `checks: write`.
- **Classifier whitelist (`src/worker/webhooks.ts`):** `pull_request_review_comment`
  is a whitelisted non-review event. Classification rules:
  - Invalid JSON, a schema mismatch, or missing required fields
    (`installation.id`, `repository.name`, `repository.owner.login`,
    `pull_request.number`, `comment.id`) rejects with `400`.
  - Only `action === "created"` is accepted; any other action is ignored.
  - Only thread replies are accepted: `comment.in_reply_to_id` must be a
    positive integer; a non-reply comment is ignored.
  - Bot loop guard: a sender with `sender.type === "Bot"`, a sender login
    ending in `[bot]` (case-insensitive), or a missing sender login is ignored.
  - The body must carry a recognized instruction after a standalone mention
    (§ instruction grammar); otherwise the comment is ignored.
  - The classifier emits the `WebhookOutcome` arm `inline_feedback` carrying
    installation, repository/PR coordinates, `commentId`, `inReplyToId`,
    `senderLogin`, `authorAssociation`, `prAuthorLogin`, `repoOwnerLogin`,
    `signal`, and `note`.
  - `classifyWebhook` includes `pull_request_review_comment` in the trigger
    resolver condition so the resolver supplies the real `trigger.appSlug` (the
    route's `appSlug` is otherwise only bound inside that callback) and the
    repository/target admission check runs. A delivery with no resolved target
    or repository is ignored with `NO_TARGET_REASON`.
- **Instruction grammar (`parseInlineFeedbackInstruction(body, appSlug)`):**
  - Markdown quote lines (lines whose first non-space character is `>`) are
    dropped before matching, so quoting another comment never records feedback.
  - A standalone `@<appSlug>` mention uses the same boundary grammar as
    `bodyMentionsApp`: matching is ASCII-case-insensitive and the character
    immediately before `@` and immediately after the match, when present, must
    be outside the GitHub login continuation set `A-Z a-z 0-9 -`. When a
    mention is not followed by a recognized instruction token, scanning
    continues to the next standalone mention.
  - The substring after the mention is trimmed; the first whitespace-delimited
    token is the instruction (ASCII-case-insensitive); the trimmed remainder
    is the optional note.

    | Instruction tokens | Signal |
    |---|---|
    | `false-positive`, `false_positive`, `fp`, `误报` | `false_positive` |
    | `intentional`, `wontfix`, `expected`, `有意为之`, `预期如此` | `intentional` |
    | `noisy`, `noise`, `noisy-style`, `noisy_style`, `噪音` | `noisy_style` |
    | `helpful`, `good`, `有帮助` | `helpful` |

  - An unmatched token, an empty instruction, or no standalone mention returns
    `null` and the delivery is ignored.
  - The note is trimmed; empty becomes `null`. A note longer than
    `FINDING_FEEDBACK_NOTE_MAX_CHARS = 500` UTF-16 code units is truncated
    surrogate-pair-safely: if the last kept code unit is a high surrogate
    (`0xd800..0xdbff`), it is dropped so a pair is never split.
- **Fail-closed authorization (`authorizeInlineFeedback`):** feedback is
  accepted only when `comment.author_association` (uppercased) is `OWNER`,
  `MEMBER`, or `COLLABORATOR`, or when the non-empty sender login
  case-insensitively equals the PR author login (`pull_request.user.login`) or
  the repository owner login (`repository.owner.login`). Every other sender is
  refused (`reason: "unauthorized"`, zero writes).
- **Parent thread lookup (`findReviewThreadByCommentId`):**
  `src/store/finding-lifecycle.ts` exports a read-only lookup keyed by the
  reply's `in_reply_to_id` matched against `review_threads.comment_id` under
  the existing `UNIQUE(app_id, installation_id, comment_id)` identity. The
  query matches `app_id`, `installation_id`, and `pr_number` exactly,
  compares `owner` and `repo` case-insensitively (`lower()`), joins
  `review_threads → review_findings → review_targets → workspaces`, and
  requires both `review_targets.deleted_at IS NULL` and
  `workspaces.deleted_at IS NULL`. It returns
  `{ findingRowId, findingId, workspaceId, targetId }` or `null` for a
  missing/deleted/cross-tenant thread.
- **Handler (`handleInlineFeedback`, `src/worker/inline-feedback.ts`):**
  1. Authorization must pass; otherwise `{ recorded: false, reason: "unauthorized",
     reaction: "skipped" }`.
  2. Look up the parent thread by `inReplyToId`; a miss returns
     `recorded: false, reason: "thread_not_found"`.
  3. Require `thread.targetId === target.id` and
     `thread.workspaceId === target.workspaceId` for the target admitted by the
     webhook resolver; a mismatch returns `recorded: false,
     reason: "scope_mismatch"` with zero writes.
  4. Call `recordFindingFeedback` with a fresh UUID id, the thread's
     `workspaceId` and `findingRowId`, `signal`, the truncated note, and
     `actor: "github:<senderLogin>"`. Upsert semantics are those of
     `recordFindingFeedback` (§3): a repeated reply on the same finding updates
     `signal`, `note`, `updated_by`, and `updated_at` while preserving `id`,
     `created_by`, `created_at`, snapshots, and promotion metadata. There is no
     Pro/tier gate; every plan, including Free, records feedback. A `not_found`
     or `invalid` store result returns `recorded: false` with zero reaction.
- **Best-effort reaction:** after a successful feedback write the handler
  requests a `+1` reaction on the reply comment (never the parent review
  comment, and via the PR review comment endpoint, not issue comments):
  `POST https://api.github.com/repos/{owner}/{repo}/pulls/comments/{commentId}/reactions`
  with `Authorization: Bearer <token>`, `User-Agent: mstar-inspector`,
  `Accept: application/vnd.github+json`,
  `X-GitHub-Api-Version: 2022-11-28`, `Content-Type: application/json`, and
  body `{"content":"+1"}`. The token is minted from the App's decrypted
  `github_apps.private_key_enc` (AAD `github_apps.private_key_enc:<app id>`)
  through `createReviewCommenter(...).getInstallationToken` with a
  repository-scoped `review-write` grant
  (`{ appId, installationId, owner, repo, prNumber }`). A failed HTTP response,
  network error, or thrown reaction/token error is caught and only warns
  (`inline_feedback_reaction_failed`); it never fails the webhook or rolls back
  the recorded feedback. The handler reports `reaction: "added" | "failed" |
  "skipped"`.
- **Route and delivery outcome (`src/worker/index.ts`):** the
  `inline_feedback` branch in `POST /webhook/:workspaceId/:appId` runs after
  signature verification, webhook classification, and the reject/ignore
  bookkeeping gates, and before any review-job enqueue, pause, or queue logic;
  no review job is enqueued. A null resolved target logs
  `inline_feedback_target_missing` and records `ignored`. Any unexpected
  failure in key decrypt, commenter creation, token mint, or the handler is
  caught and warned (`inline_feedback_failed`) while the route still answers
  `200`. Delivery outcome mapping: feedback recorded → `ok`; unauthorized,
  refused, thread-not-found, scope mismatch, store failure, or target missing
  → `ignored` (unrecorded results warn `inline_feedback_ignored`).
  `deliveryOutcomeFromWebhook` defaults the `inline_feedback` arm to
  `ignored`, and the route records `ok` over that default when the handler
  recorded feedback. `DELIVERY_VERDICT_TIER_SQL` semantics are unchanged (`ok`
  stays tier 0, `ignored` tier 1).

## HTTP API routes

All routes live under `/:workspaceRef/api` and set `Cache-Control: private, no-store`
on every response before any gate runs. Finding feedback and rule promotion are
core quality features with no Pro/tier entitlement gate.

| Method | Path | Gate | Success body |
|---|---|---|---|
| `GET` | `/pull-requests/:owner/:repo/:number/feedback` | `requireWorkspaceManagerJson` | `200 { items }` |
| `GET` | `/targets/:targetId/pull-requests/:owner/:repo/:number/feedback` | `requireTargetManagerJson` | `200 { items }` |
| `POST` | `/findings/:reviewFindingId/feedback` | `requireMember` + `canManageApp` | `200 { feedback }` |
| `DELETE` | `/findings/:reviewFindingId/feedback` | `requireMember` + `canManageApp` | `200 { deleted }` |
| `GET` | `/feedback/candidates` | `requireWorkspaceManagerJson` | `200 { path_ignore, custom_rule }` |
| `GET` | `/targets/:targetId/feedback/candidates` | `requireTargetManagerJson` | `200 { path_ignore, custom_rule }` |
| `POST` | `/feedback/promote` | `requireMember` + `canManageApp` | `200 { value, feedback_updated, rules }` |

- `GET …/feedback` (workspace and target) uses the same manager/scope gate as
  `pullRequestRecordsRoute`. A non-numeric PR number returns
  `404 { error: "unknown pull request" }`; otherwise it calls
  `listPullRequestFindingFeedback` with the gate's workspace (and target for
  target scope) and the PR coordinates and returns `{ items }`.
- `POST …/findings/:reviewFindingId/feedback`: a non-manager member gets
  `403 { error: "forbidden" }`. Malformed JSON returns
  `400 { error: "invalid JSON body" }`; a non-object body returns
  `400 { error: "invalid body" }`. `signal` defaults to `""` when not a string;
  `note` may be omitted, `null`, or a string, and any other type returns
  `400 { error: "invalid note" }`. Calls `recordFindingFeedback` with a fresh
  `crypto.randomUUID()` id, the member's workspace, `actor: member.session.login`,
  and `now`; maps `invalid` → `400 { error }`, `not_found` →
  `404 { error: "not found" }`, `ok` → `200 { feedback }`.
- `DELETE …/findings/:reviewFindingId/feedback`: registered on
  `dashboardApp.delete` via `workspaceOnly`; a non-manager member gets
  `403 { error: "forbidden" }`. Calls `deleteFindingFeedback` and returns
  `200 { deleted }`.
- `GET …/feedback/candidates` (workspace and target): manager/scope gate.
  Optional `?limit=` must match `/^[0-9]+$/` and be a safe integer, otherwise
  `400 { error: "invalid limit" }`. Calls `listFeedbackPromotionCandidates` and
  returns `{ path_ignore, custom_rule }` (camelCase store fields mapped to the
  snake_case wire keys).
- `POST …/feedback/promote`: a non-manager member gets `403 { error: "forbidden" }`.
  Malformed JSON → `400 { error: "invalid JSON body" }`, non-object body →
  `400 { error: "invalid body" }`, non-array `feedback_ids` →
  `400 { error: "feedback_ids must be an array of strings" }`. `scope`, `kind`,
  and `value` default to `""` when not strings; `target_id` is passed only when
  it is a string. Calls `promoteFindingFeedbackToRule` with
  `updatedBy: member.session.login`, `now`; maps `invalid` → `400 { error }`,
  `not_found` → `404 { error: "not found" }`, `ok` →
  `200 { value, feedback_updated, rules }`.
- `review_finding_id` projection: `listPullRequestFindings` selects
  `rf.id AS review_finding_id`, `PullRequestFindingRow` carries
  `review_finding_id: string`, and `pullRequestRecordsRoute("findings")` emits
  `review_finding_id` in every item alongside the existing fields (strictly
  additive).
- Quality Insights mounts `FeedbackPromotionCandidatesCard` (`src/spa/pages/FeedbackPromotionCandidatesCard.tsx`), which loads `GET …/feedback/candidates` for the current read scope, renders one editable draft per `custom_rule` / `path_ignore` candidate (default `draftRuleText` or `filePath`), offers a workspace/target scope select, and promotes a whole candidate group by posting `feedback_ids: item.feedbackIds` to `POST …/feedback/promote`. The PR detail inline Promote to rule panel remains a single-row path that builds its own draft and posts one `feedback_ids` row without calling the candidates endpoint.

## Atelier Stream UI

### Pull request detail (`src/spa/pages/PullRequestDetail.tsx`)

- Loads PR feedback alongside the PR detail via
  `GET …/feedback` for the current read scope. A failed read or parse is ignored
  so feedback stays additive and never blocks the page.
- For each finding with a non-empty `review_finding_id`, renders
  `data-slot="finding-feedback"` with four 1-click signal buttons
  (`data-slot="finding-feedback-signal"`, `data-signal` = `helpful`,
  `false_positive`, `intentional`, `noisy_style`) labelled from
  `pullRequests.feedback.*` and `aria-pressed` set on the active signal.
  - Clicking the active signal sends `DELETE …/findings/:reviewFindingId/feedback`
    and removes the row locally.
  - Clicking another signal sends `POST` with `{ signal }` and replaces the row
    from the returned `{ feedback }`.
  - A per-finding in-flight lock disables the buttons until the request settles;
    failures show an error `PageNotice` (`pullRequests.feedback.recordFailed`).
  - Non-managers (`canManage === false`, derived from
    `canManage ?? billingContext?.canManage ?? false`) see a read-only
    `StatusBadge` (`data-slot="finding-feedback-readonly"`) and disabled
    signal buttons.
- Promote to rule: when the active signal is `false_positive`, `intentional`,
  or `noisy_style` and the user can manage, a `data-slot="finding-feedback-promote"`
  button (`aria-expanded`) toggles the inline panel
  `data-slot="finding-feedback-promote-panel"`:
  - Rule kind select defaults to `custom_rule` when the feedback `category` is
    non-empty, else `path_ignore`. The editable value
    (`data-slot="finding-feedback-promote-value"`, textarea for `custom_rule`,
    input for `path_ignore`) is prefilled with the deterministic draft
    `Stop flagging "<category>" findings unless they introduce a concrete defect.`
    for `custom_rule` or `feedback.filePath ?? finding.file_path` for
    `path_ignore`.
  - Scope select offers `workspace` and, when a target id is available, `target`.
    The target id comes from `feedback.targetId` or, failing that, the current
    target read scope. The default scope is `target` when reading in target
    scope with a target id, else `workspace`.
  - Submit is disabled while submitting, while the value is blank, or when
    scope is `target` without a target id. It posts
    `{ scope, target_id?, kind, value, feedback_ids: [feedback.id] }` to
    `/api/feedback/promote`. Success stamps the row promoted locally
    (`promotedAt`, `promotedKind`, `promotedValue`, `promotedScope`) and shows
    a success `PageNotice` (`pullRequests.feedback.promoteSuccess`); failure
    shows an error `PageNotice` (`pullRequests.feedback.promoteFailed`). A
    per-row in-flight lock prevents duplicate promotion. Promoted rows show a
    `data-slot="finding-feedback-promoted"` badge.

### Quality Insights (`src/spa/pages/AppInsightsTab.tsx`)

- `QualityMetricsSection` renders the existing four KPI cells and three tables
  unchanged when `metrics.feedback_summary` is absent.
- When `feedback_summary` is present:
  - Appends a **Precision** KPI cell (`insights.quality.precision`) showing
    `formatRate(precision_rate)` (`—` when `precision_rate` is `null`) with the
    context counts from `insights.quality.precisionContext`
    (`helpful`, `falsePositive`, `noisy`, `intentional`).
  - Renders `data-slot="insights-quality-false-positive-categories"` with heading `insights.quality.falsePositiveHeading`, a `DataTable` of `top_false_positive_categories` (category / count), and empty state `insights.quality.emptyFalsePositiveCategories`.
  - Renders `<FeedbackPromotionCandidatesCard locale={locale} scope={scope} canManage={resolvedCanManage} />`: it loads the candidate lists, shows load/empty/error states, lets a manager edit each candidate's rule text and choose `workspace` or `target` scope, and promotes with optimistic removal of the promoted groups; a failed load or promote renders a `PageNotice` without discarding the loaded candidates.

### SPA data & i18n

- `src/spa/pages/data.ts`: optional `review_finding_id` on `PullRequestFinding`
  and `parsePullRequestFinding` (legacy payloads without it still parse);
  `FindingFeedback`, `PathIgnoreCandidate`, `CustomRuleCandidate`,
  `FeedbackCandidates`, `PromoteFeedbackResult` types and their parsers; scoped
  URL builders `scopedPullRequestFeedbackUrl`, `scopedFindingFeedbackUrl`,
  `scopedFeedbackCandidatesUrl`, `scopedFeedbackPromoteUrl`.
- `src/spa/pages/insights-quality-data.ts`: optional `feedback_summary` in the
  `quality_metrics` schema (`precision_rate` nullable,
  `top_false_positive_categories` array of `{ category, count }`); `formatRate`
  renders `—` for `null`.
- `src/i18n/en.ts` / `src/i18n/zh-CN.ts`: paired keys under
  `pullRequests.feedback.*` and
  `insights.quality.{precision,precisionContext,falsePositiveHeading,emptyFalsePositiveCategories}`.
  ZH Quality Insights KPI labels are `已解决率` (`addressedRate`) and `驳回率`
  (`dismissalRate`); ZH signal labels are `有帮助` / `误报` / `有意为之` /
  `噪音`.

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
- Every feedback/promote HTTP response carries `Cache-Control: private, no-store`
  and has no tier/Pro gate.
- Feedback writes require a member with `canManageApp`; reads and promotion
  candidate listing require the workspace or target manager gate matching the
  route scope.
- The feedback UI and Precision KPI only appear from additive fields
  (`review_finding_id`, `feedback_summary`); legacy payloads and findings
  without `review_finding_id` render unchanged.
- GitHub inline feedback accepts only `pull_request_review_comment.created`
  thread replies from non-bot senders; Markdown quote lines are ignored and
  the body must carry a standalone `@<appSlug>` mention followed by a declared
  EN/ZH instruction.
- Inline feedback authorization is fail-closed (`OWNER`/`MEMBER`/`COLLABORATOR`
  or sender matching PR author/repository owner case-insensitively); feedback
  is written only for a live parent thread whose target and workspace match the
  admitted target, with `actor: "github:<senderLogin>"` and no Pro/tier gate.
- The inline `+1` reaction is best-effort through the existing `review-write`
  grant: it never fails the webhook (always HTTP 200) and never changes a
  recorded delivery outcome; the event adds zero GitHub App permissions and
  zero migrations.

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
- `src/dashboard/apps-store.ts`: `rf.id AS review_finding_id` projection in
  `listPullRequestFindings` and `PullRequestFindingRow.review_finding_id`.
- `src/dashboard/index.ts`: `pullRequestRecordsRoute("findings")`
  `review_finding_id` emission, `pullRequestFeedbackRoute`,
  `findingFeedbackWriteRoute`, `findingFeedbackDeleteRoute`,
  `feedbackCandidatesRoute`, `feedbackPromoteRoute`, and their route
  registrations.
- `src/spa/pages/data.ts`: `PullRequestFinding.review_finding_id`, feedback /
  candidate / promote types and parsers, and the scoped feedback URL builders.
- `src/spa/pages/insights-quality-data.ts`: optional `feedback_summary` schema
  field and `formatRate`.
- `src/spa/pages/PullRequestDetail.tsx`: feedback loading/state, signal controls, read-only badge, and the Promote to rule panel.
- `src/spa/pages/FeedbackPromotionCandidatesCard.tsx`: the Quality Insights promotion-candidates card over `GET …/feedback/candidates` and `POST …/feedback/promote`.
- `src/spa/pages/AppInsightsTab.tsx`: Precision KPI cell, Top False-Positive Categories table in `QualityMetricsSection`, and the `FeedbackPromotionCandidatesCard` mount.
- `src/i18n/en.ts`, `src/i18n/zh-CN.ts`: `pullRequests.feedback.*` and
  `insights.quality.*` precision keys, plus ZH KPI labels `已解决率` / `驳回率`.
- `src/dashboard/manifest.ts`: `pull_request_review_comment` in both
  `default_events` declarations; `default_permissions` unchanged.
- `src/worker/webhooks.ts`: `parseInlineFeedbackInstruction`,
  `truncateFeedbackNote`, `classifyPullRequestReviewComment`, the
  `inline_feedback` arm of `WebhookOutcome`, and the
  `pull_request_review_comment` trigger-resolver admission.
- `src/store/finding-lifecycle.ts`: `findReviewThreadByCommentId` and
  `ReviewThreadLookup`.
- `src/worker/inline-feedback.ts`: `authorizeInlineFeedback`,
  `truncateNoteForFeedback`, `addCommentReaction`, `handleInlineFeedback`, and
  `InlineFeedbackInput` / `InlineFeedbackResult`.
- `src/worker/index.ts`: the `inline_feedback` webhook branch and the
  `deliveryOutcomeFromWebhook` `inline_feedback` arm.
- Tests: `tests/store/finding-feedback-migration.test.ts`,
  `tests/store/finding-feedback.test.ts`,
  `tests/dashboard/insights-feedback-summary.test.ts`,
  `tests/integration/finding-feedback-migration-d1.test.ts`,
  `tests/worker/finding-feedback-routes.test.ts`,
  `tests/worker/pull-requests-store.test.ts`,
  `tests/worker/webhooks.test.ts`, `tests/worker/inline-feedback.test.ts`,
  `tests/worker/webhook-routing.test.ts`,
  `tests/spa/finding-feedback-ui.test.tsx`,
  `tests/spa/insights-quality-data.test.ts`,
  `tests/spa/insights-quality-ui.test.tsx`,
  `tests/spa/pull-request-fixtures.ts`, `tests/i18n/i18n.test.ts`.

## Change obligations

Keep the table columns, constraints, indexes, signal taxonomy, snapshot and
upsert rules, candidate grouping and ordering, promotion limits and stamping,
the `feedback_summary` formula and tenant scoping, and the HTTP routes, SPA
parsers, UI behavior, and EN/ZH i18n keys synchronized with the migration,
store, insights store, dashboard routes, SPA pages, and their tests. Also keep
the `pull_request_review_comment` whitelist, EN/ZH instruction table, quote-line
and standalone mention grammar, surrogate-safe note truncation, fail-closed
authorization, parent-thread lookup/scope check, `github:<login>` actor,
reaction request shape and failure tolerance, delivery `ok`/`ignored` mapping,
and manifest event list synchronized with `tests/worker/webhooks.test.ts`,
`tests/worker/inline-feedback.test.ts`, and
`tests/worker/webhook-routing.test.ts`. Update this spec whenever a column,
bound, promotion scope, metrics field, route path/status mapping/cache header,
UI slot or signal control, KPI label, inline instruction synonym, or GitHub
manifest declaration changes.
