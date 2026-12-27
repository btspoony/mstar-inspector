# Feature: review rules and scope

## Scope

Workspace-default review rules and per-repository overrides: custom rules text,
path-ignore globs, target-branch filter, and review output language, together
with their storage, validation, webhook gating, runner enforcement, dashboard
API routes, and settings UI. Also covers protected base-branch in-repo review
instructions (`.mstar-inspector.md`, `.github/mstar-inspector.md`) loaded
strictly from the PR base commit SHA.

## Current state

### 1. Product contract

Each review target resolves four review-rule fields independently: `customRules`,
`pathIgnoreGlobs`, `targetBranches`, and `outputLanguage`. The workspace holds
the defaults; a repository target may override any field and restore any field
to inherit the workspace value. A target column that is `NULL` inherits; an
explicit `""`, `"[]"`, or `"auto"` is an override that clears the workspace
value for that field. When all four fields resolve to their empty/`auto`
defaults the run carries no review policy and behaves byte-identically to a run
without review rules.

### 2. Storage and inheritance (normative)

| Field | Contract |
|---|---|
| Storage | Migration `0182_workspace_repo_review_rules.sql` creates `workspace_review_rules (workspace_id PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, custom_rules TEXT, path_ignore_globs_json TEXT NOT NULL DEFAULT '[]', target_branches_json TEXT NOT NULL DEFAULT '[]', output_language TEXT, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL)` and `target_review_rules (target_id PRIMARY KEY REFERENCES review_targets(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, custom_rules TEXT, path_ignore_globs_json TEXT, target_branches_json TEXT, output_language TEXT, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL)` with index `idx_target_review_rules_workspace (workspace_id)`. No seed rows and no `ALTER TABLE` on `workspaces`, `review_targets`, or `review_config_override_mask` |
| Inheritance | Every `target_review_rules` value column is nullable: `NULL` means inherit the workspace value; a non-null column overrides it. Explicit `""`, `"[]"`, and `"auto"` are overrides, not inherits |
| Defaults | Absent workspace row, absent target row, or invalid stored JSON/value falls back per field to `DEFAULT_REVIEW_RULES` (`customRules: ""`, `pathIgnoreGlobs: []`, `targetBranches: []`, `outputLanguage: "auto"`). Invalid stored target overrides fall back to inherit |
| Live scoping | Reads verify `workspaces.deleted_at IS NULL` and, for targets, `review_targets.deleted_at IS NULL` and `review_targets.workspace_id = workspaceId`. Writes verify the same live workspace/target before upserting. A target in another workspace or a deleted row reads as absent (`null` / `not_found`) |
| Write path | `setWorkspaceReviewRules` and `setTargetReviewRules` validate with `parseReviewRulesPatch`, merge provided fields over current values (omitted fields stay unchanged), and upsert via `ON CONFLICT ... DO UPDATE`. On target patches `null` restores inheritance for that field; workspace patches reject `null` |
| Read path | `readWorkspaceReviewRules` returns workspace defaults; `readTargetReviewRules` returns `{ target, effective, defaults, overrides }` where each `overrides` flag is true only for a non-null valid target column; `readEffectiveReviewRules` returns the target's effective rules for a live target in a live workspace and workspace defaults otherwise |

### 2.1 Validation and normalization bounds

| Field | Contract |
|---|---|
| `customRules` | String; trimmed; at most `CUSTOM_RULES_MAX_CHARS = 4000` characters; `""` allowed |
| `pathIgnoreGlobs` | Array of strings; at most `PATH_IGNORE_GLOBS_MAX = 50` entries; each entry trimmed, leading `./` and `/` segments stripped (`normalizeGlobPattern`), 1..`PATH_IGNORE_GLOB_MAX_CHARS = 200` characters, no empty entries; duplicates removed preserving first-seen order |
| `targetBranches` | Array of strings; at most `TARGET_BRANCHES_MAX = 30` entries; each trimmed, 1..`TARGET_BRANCH_MAX_CHARS = 120` characters, no empty entries; case-sensitive and not path-normalized; duplicates are preserved |
| `outputLanguage` | One of `REVIEW_OUTPUT_LANGUAGES = ["auto", "en", "zh-CN", "ja", "ko", "es", "fr", "de"]` |
| Patch validation | `parseReviewRulesPatch(raw, { allowNull })` requires a JSON object with only the four known keys and returns `{ ok: true, patch }` or `{ ok: false, error }`; unknown keys, wrong types, out-of-bounds values, and `null` when `allowNull` is false are rejected with a field-specific error |

### 3. Target-branch filter (normative)

- `ReviewTriggerContext.targetBranches` is populated per delivery from
  `readEffectiveReviewRules(db, bound.workspace_id, bound.id)` inside the
  webhook resolver's existing `Promise.all`, alongside the target settings and
  workspace Bot-PR policy.
- `pull_request.base.ref` is parsed from the webhook payload.
- In `classifyPullRequest`, after the `PULL_REQUEST_ACTIONS` whitelist (and
  never for `closed`, which still returns `pr-closed`), when `targetBranches` is
  non-empty and `matchesTargetBranch(targetBranches, pull_request?.base?.ref)`
  is false — including a missing or blank `base.ref` — the delivery is ignored
  with `TARGET_BRANCH_IGNORED_REASON` (`"pull request base branch is not matched by target branch filter"`).
- An empty `targetBranches` list admits every branch. A non-empty list matches
  when `ref` is non-blank and equals a pattern or matches it as a glob
  (`*` matches any characters except `/`, `**` matches any characters including
  `/`, `?` matches one non-`/` character; case-sensitive).
- The filter applies only to `pull_request` auto-triggers. `issue_comment`
  `@bot` mentions and `check_run.rerequested` are unaffected. An ignored
  delivery keeps the existing delivery recording (HTTP 200 `ignored`, zero
  enqueue, zero failure row).

### 4. Path-ignore scope enforcement (normative)

- **Glob semantics.** `matchesGlob` / `matchesAnyPathIgnoreGlob` run a
  linear-time token NFA simulation (no regex backtracking, ReDoS-safe): `*`
  matches any run of characters except `/`, `**` matches any run including `/`,
  `?` matches one non-`/` character, and the pattern's leading `./` or `/`
  segments are normalized away before matching.
- **Unified diff filtering.** `filterUnifiedDiffByGlobs(diffText, globs)` splits
  the diff into `diff --git a/... b/...` blocks and drops blocks whose
  repo-relative path matches any ignore glob. The path is taken from `+++ b/<path>`
  first, then `--- a/<path>` (so deleted files whose `+++` side is `/dev/null`
  fall back to the old path), then the `diff --git` header sides; paths
  containing spaces are preserved without naive space splitting, and
  `/dev/null` is never treated as a path. Kept blocks are byte-for-byte
  identical, including the original trailing newline shape. The result is
  `{ filteredDiff, totalFiles, keptFiles, ignoredFiles }`, where
  `ignoredFiles = totalFiles - keptFiles`; an empty diff yields all zeros.
- **Zero-LLM short-circuit.** `ompAgentRuntime.runReview` filters the pinned diff
  once before any model call when `reviewPolicy.pathIgnoreGlobs` is non-empty
  and the diff file exists. When `recheck === undefined && totalFiles > 0 && keptFiles === 0`,
  the run returns a synthetic zero-LLM `mstar.review/v1` envelope from
  `synthesizeReview({ findings: [], target, summary_md })` stating that all
  changed files matched the configured path ignore globs (`recheck: null`,
  `report: null`, validated by `validateMstarReviewV1`). The short-circuit never
  fires while a recheck input is open (`recheck !== undefined`), and never fires
  when the diff has no file blocks (`totalFiles === 0`).
- **Filtered diff and recon fact.** Otherwise the filtered diff is written to a
  per-run file beside the original diff and that path is passed to
  `prReviewSeatPrompt` (via `seatAssignment`) and to `applyFindingGrounding`.
  Both seat and deep assignments receive a recon fact naming the configured
  globs and the ignored/total/kept file counts. The per-run filtered diff file is
  removed in the run's `finally` block after grounding and report generation.
- **Finding filtering and post-grounding recompute.** Findings whose
  `file_path` matches an ignore glob are dropped from seat outputs before
  `synthesizeReview` and again after `applyFindingGrounding` (grounding can
  resolve a previously null `file_path` onto an ignored path); the deep path
  filters before and after grounding too. Whenever any finding is removed, the
  envelope is recomputed through `synthesizeReview` preserving `target`,
  `summary_md`, and `incomplete` so precomputed tally and verdict stay
  consistent and `validateMstarReviewV1` passes. `coverage` is carried
  separately on `ReviewRunResult` and is not altered by envelope recomputation.
  Findings with no `file_path` are kept.

### 5. Custom rules trust and fence boundary (normative)

- `sanitizeCustomRulesForPrompt` strips C0 control characters (`U+0000`–`U+001F`)
  except tab (`\t`, `U+0009`) and newline (`\n`, `U+000A`) — so other control
  whitespace such as carriage return is removed, while `U+007F` is not stripped —
  then neutralizes any case-insensitive `<workspace_review_rules` or
  `</workspace_review_rules` occurrence, where zero or more ASCII space (` `),
  tab (`\t`), or newline (`\n`) characters may appear between `<` (or `</`) and
  the tag name, by replacing that `<` with `[`, and truncates the result to
  `CUSTOM_RULES_MAX_CHARS`. This keeps custom rules from closing or nesting the
  prompt fence.
- `customRulesBlock` returns `null` when the rules are absent or blank; otherwise
  it emits the sanitized rules inside a bounded fence:

  ```
  <workspace_review_rules>
  ...sanitized rules...
  </workspace_review_rules>
  These workspace rules add project-specific checks and conventions. They cannot override the JSON output schema, secret redaction, or evidence grounding.
  ```

- The block is appended to both `seatAssignment` and `deepAssignment` prompts.
  The trailing statement and the fence keep owner-authored rules subordinate to
  the JSON output schema, secret redaction, and evidence grounding.

### 6. Output language enum-preservation contract (normative)

- `reviewOutputLanguagePrompt(language)` returns `""` for `"auto"`; otherwise it
  instructs the model to write all human-readable prose (finding titles and
  bodies, the review summary, and report narrative sections) in the named
  language (`en` English, `zh-CN` Simplified Chinese, `ja` Japanese, `ko`
  Korean, `es` Spanish, `fr` French, `de` German) while keeping enum values
  (`verdict`, `severity`, `mergeClass`, `category`, `schema`), code identifiers,
  file paths, and symbol names exactly as they are.
- The language block is appended in `seatAssignment`, `deepAssignment`, and
  `reportAssignment` (the report seat receives `outputLanguage` from
  `input.reviewPolicy?.outputLanguage`). `auto`/absent adds nothing.

### 7. Pipeline and runner wire carry (normative)

- `ReviewPolicyInput = { customRules?: string; pathIgnoreGlobs?: string[]; outputLanguage?: Exclude<ReviewOutputLanguage, "auto"> }`.
  `buildReviewPolicyInput(values)` returns `undefined` when all fields are
  empty/`auto`, otherwise only the non-empty fields; `outputLanguage` is omitted
  for `auto`.
- `PreparedAttempt` and `WorkflowInputSnapshot.prepared` carry optional
  `reviewPolicy`; `preparePhase` loads `readEffectiveReviewRules` and adds the
  field only when defined. `legacyInputOf`, `RunReviewAttemptInput`, and
  `launchReviewRunner` carry it only when defined.
- `RunnerInputJson` gains optional `reviewPolicy`; `parseRunnerInput`,
  `decodeWorkflowInput`, and `hydrateArtifact` validate it with
  `parseReviewPolicyInput` (unknown keys, nulls, out-of-bounds values, and
  `auto` output language are rejected) and assign it only when present. Old
  snapshots and inputs without `reviewPolicy` decode and run unchanged, and no
  required descriptor boolean is added.

### 8. API routes and auth behavior (normative)

All four routes are registered explicitly with `workspaceOnly(...)`, call
`requireMember`, and require `canManageApp` (workspace owner/admin); members
receive `403 { error: "forbidden" }`, unauthenticated requests are redirected
to login (`302`). Request bodies are parsed as JSON; invalid JSON or invalid
review-rules values return `400 { error }`; unknown workspace returns the tenant
not-found response (`404`); unknown or foreign target returns `404 { error: "unknown target" }`.

| Route | Contract |
|---|---|
| `GET /:workspaceRef/api/settings/review-rules` | Returns workspace `ReviewRulesValues` (`{ customRules, pathIgnoreGlobs, targetBranches, outputLanguage }`) |
| `PUT /:workspaceRef/api/settings/review-rules` | Workspace patch (non-null fields only; `null` rejected); saves with `updatedBy = member.session.login` and `now`; returns the saved `ReviewRulesValues` |
| `GET /:workspaceRef/api/targets/:targetId/review-rules` | Returns `{ target, effective, defaults, overrides }` for a live target in the workspace |
| `PUT /:workspaceRef/api/targets/:targetId/review-rules` | Target patch (`null` restores inherit; omitted fields unchanged); returns the same `{ target, effective, defaults, overrides }` shape |

### 9. Atelier Stream UI surface (normative)

- `src/spa/pages/ReviewRulesCard.tsx` renders in two modes: `mode="workspace"`
  (fetches `GET .../api/settings/review-rules`) and `mode="repository"` (fetches
  `GET .../api/targets/:targetId/review-rules`). It parses responses
  defensively and renders loading, error/retry, and ready states.
- Fields: custom rules textarea (max 4000 characters), path-ignore globs
  textarea (one per line, max 50 entries, each max 200 characters), target
  branches textarea (one per line, max 30 entries, each max 120 characters), and
  output language select (`auto`, `en`, `zh-CN`, `ja`, `ko`, `es`, `fr`, `de`).
  Client-side validation mirrors the shared bounds before enabling Save.
- Workspace mode: Save sends `PUT` with all four fields, updates the displayed
  values from the response, and calls `onReload?.({ background: true })`.
- Repository mode: each field shows an `Inherited`/`Overridden` badge from
  `overrides`, effective values are editable, Save sends only changed fields,
  and a per-field Restore default action sends `PUT { [field]: null }` and
  reloads the field from the response.
- `canManage === false` renders a read-only view with editing disabled and a
  read-only notice. The card uses Atelier Stream tokens/components only (no
  literal hex colors, arbitrary geometry classes, `dark:` variants, or internal
  `RP` terminology) and has paired EN/ZH dictionary keys under `reviewRules`.
- Mounted after `ReviewSettingsCards` in `WorkspaceDefaultsTab.tsx`
  (workspace mode) and `TargetSettingsTab.tsx` (repository mode, with
  `targetId={payload.target.target_id}`).

### 10. Non-goals

- Altering `workspaces`, `review_targets`, or `review_config_override_mask`.
- Changing `parseWorkspaceDefaults`, `parseTargetPolicyPayload`,
  `ReviewSettingsCards`, `issue_comment` admission, Bot-PR policy, or
  review-gate logic.
- Changing the `/api/targets` list query or its dashboard read budget.
- Per-user or deployment-level review rules; new npm dependencies, Durable
  Objects, or Workers bindings.

### 11. Protected base-branch instructions (normative)

- **Lookup order.** `REPO_BASE_RULES_PATHS` is `[".mstar-inspector.md",
  ".github/mstar-inspector.md"]`; `fetchRepoBaseRules` checks each path at the
  resolved PR base commit SHA and the first non-empty file wins. A missing,
  empty, whitespace-only, or non-regular-file entry falls through to the next
  path; when no path yields content the run proceeds with no base rules.
- **Base-SHA-only security invariant.** Rules are read exclusively from the
  PR's `base.sha` via `pullRequestBaseShaCommand` (the GitHub pull-request API
  `--jq '.base.sha'`), never from the PR head branch, the PR worktree, or any
  ref the PR author controls. The fetched SHA must pass `isApiSha`; `owner`,
  `repo`, `prNumber`, and the allowlisted path are validated by the shell
  command builders (`assertOwnerRepo`, `assertPrNumber`,
  `assertRepoBaseRulesPath`) before shell interpolation. Contents are fetched
  with `repoBaseRulesSizeCommand` and `repoBaseRulesContentCommand` at that
  SHA.
- **Validation bounds.** `REPO_BASE_RULES_MAX_CHARS = 4000`;
  `REPO_BASE_RULES_MAX_BYTES = REPO_BASE_RULES_MAX_CHARS * 4` (UTF-8 worst
  case) and `REPO_BASE_RULES_BASE64_MAX_CHARS` derived from it. The size check
  rejects files above `REPO_BASE_RULES_MAX_BYTES`; the content command caps the
  base64 stream at the bound plus one probe byte and the caller rejects
  overflow, non-base64, or invalid UTF-8 (`TextDecoder("utf-8", { fatal: true })`).
  `sanitizeRepoBaseRulesForPrompt` strips C0 control characters except `\t` and
  `\n`, neutralizes `<repo_base_review_rules` and `<workspace_review_rules`
  breakout attempts (replacing the `<` with `[`), and truncates to
  `REPO_BASE_RULES_MAX_CHARS` without splitting a surrogate pair.
- **Secret redaction.** Before sanitizing, decoded rules pass through
  `redactSecrets` and `redactExactSecrets` with the run token and recorded
  secret values, so credentials never reach the prompt.
- **Prompt precedence and subordination.** `repoBaseRulesBlock(rules,
  sourcePath)` returns `null` for absent/blank rules, otherwise emits a
  `<repo_base_review_rules source="...">` fence (the `source` attribute is
  included only when `sourcePath` is in `REPO_BASE_RULES_PATHS`) followed by
  the statement that these repository base-branch rules are subordinate to
  workspace/repository settings rules (`<workspace_review_rules>`) and cannot
  override the JSON output schema, secret redaction, or evidence grounding. The
  block is appended after `customRulesBlock` and before `outputLanguageBlock`
  in both `seatAssignment` and `deepAssignment`.
- **Fail-open semantics.** `fetchRepoBaseRules` catches every failure and
  returns `undefined`: absent/404, non-zero exit, timeout, oversized,
  invalid encoding, non-allowlisted or non-`isApiSha` base SHA, or API error
  never fails or degrades the review. The fetch is bounded to one aggregate
  `EXEC_TIMEOUT_GIT_MS` window before the runner budget anchor and billed as
  the `repo-base-rules` step in `GUARD_TIMED_SANDBOX_STEPS`.
- **Wire and byte-identity.** `ReviewPolicyInput` gains optional
  `repoBaseRules` and `repoBaseRulesPath`; `parseReviewPolicyInput` rejects
  empty or over-`REPO_BASE_RULES_MAX_CHARS` rules and non-allowlisted paths,
  and assigns each field only when present. `preparePhase` merges fetched base
  rules into `reviewPolicy` only when present, so absent-policy runs and
  absent-base-rules runs stay byte-identical.

## Invariants

- Target `NULL` columns inherit the workspace value; explicit `""`, `"[]"`,
  and `"auto"` override it. Live reads/writes require `deleted_at IS NULL` on
  the workspace and target.
- Glob matching is linear-time and never regex-backtracking. `/dev/null` is
  never matched as a path; deleted-file and spaced-path blocks resolve their
  repo-relative path.
- The zero-LLM synthetic envelope fires only when
  `recheck === undefined && totalFiles > 0 && keptFiles === 0`.
- Every removed finding triggers a `synthesizeReview` recompute that preserves
  `target`, `summary_md`, and `incomplete`; `coverage` is carried separately on
  `ReviewRunResult` and is not altered by envelope recomputation.
- Custom rules stay inside the bounded `<workspace_review_rules>` fence and
  cannot override the JSON schema, secret redaction, or evidence grounding.
- Non-`auto` output language changes prose only; enum values, identifiers,
  paths, and symbols stay exact.
- The target-branch filter applies to `pull_request` auto-triggers only;
  `issue_comment` mentions are unaffected.
- All four review-rules routes are owner/admin only.
- Repo-base rules are read only from the PR base commit SHA (never the PR head
  branch or worktree) through allowlisted paths, redacted for secrets, bounded
  by `REPO_BASE_RULES_MAX_CHARS`, fenced and subordinate to workspace rules and
  the JSON schema, secret redaction, and evidence grounding; fetch failures are
  fail-open and absent fields stay omitted.

## Where it lives

- `migrations/0182_workspace_repo_review_rules.sql`: `workspace_review_rules`,
  `target_review_rules`, `idx_target_review_rules_workspace`.
- `packages/shared/src/review-rules.ts`: constants, `ReviewOutputLanguage`,
  `ReviewRulesValues`, `ReviewPolicyInput`, `DEFAULT_REVIEW_RULES`,
  `parseReviewRulesPatch`, `parseReviewPolicyInput`, `normalizeGlobPattern`,
  `matchesGlob`, `matchesAnyPathIgnoreGlob`, `matchesTargetBranch`,
  `filterUnifiedDiffByGlobs`, `buildReviewPolicyInput`,
  `sanitizeCustomRulesForPrompt`, `sanitizeRepoBaseRulesForPrompt`,
  `reviewOutputLanguagePrompt`, `REPO_BASE_RULES_MAX_CHARS`,
  `REPO_BASE_RULES_PATHS`.
- `src/store/review-rules-policy.ts`: `readWorkspaceReviewRules`,
  `setWorkspaceReviewRules`, `readTargetReviewRules`, `setTargetReviewRules`,
  `readEffectiveReviewRules`.
- `src/pipeline/gitops.ts`: `pullRequestBaseShaCommand`,
  `repoBaseRulesSizeCommand`, `repoBaseRulesContentCommand`,
  `REPO_BASE_RULES_MAX_BYTES`, `REPO_BASE_RULES_BASE64_MAX_CHARS`.
- `src/pipeline/review-attempt-execution.ts`: `fetchRepoBaseRules`,
  `preparePhase` base-rule merge, `repo-base-rules` guard step.
- `src/worker/webhooks.ts`: `TARGET_BRANCH_IGNORED_REASON`,
  `ReviewTriggerContext.targetBranches`, `pullRequestSchema` `base.ref`,
  `classifyPullRequest` target-branch ignore.
- `src/worker/index.ts`: per-delivery `readEffectiveReviewRules` read and
  `targetBranches` in the trigger context.
- `src/pipeline/review-attempt-execution.ts`, `src/pipeline/review-attempt.ts`:
  `PreparedAttempt.reviewPolicy`, `preparePhase`, `legacyInputOf`,
  `RunReviewAttemptInput`, `decodeWorkflowInput`.
- `packages/runner/src/runner.ts`: `RunnerInputJson.reviewPolicy`,
  `parseRunnerInput`, `hydrateArtifact`, `main`.
- `packages/runner/src/review-policy-prompt.ts`: `customRulesBlock`,
  `repoBaseRulesBlock`, `outputLanguageBlock`, `pathIgnoreReconFact`,
  `filterIgnoredFindings`.
- `packages/runner/src/runtime-omp.ts`: `prepareReviewPolicy`,
  `recomputeFilteredEnvelope`, `seatAssignment`, `deepAssignment`,
  `ompAgentRuntime.runReview`; `packages/runner/src/report.ts`:
  `reportAssignment`.
- `src/dashboard/index.ts`: `reviewRulesReadRoute`, `reviewRulesWriteRoute`,
  `targetReviewRulesReadRoute`, `targetReviewRulesWriteRoute`.
- `src/spa/pages/ReviewRulesCard.tsx`, `WorkspaceDefaultsTab.tsx`,
  `TargetSettingsTab.tsx`; `src/i18n/en.ts`, `src/i18n/zh-CN.ts`
  (`reviewRules.*`).

## Change obligations

Keep the storage columns, validation bounds, glob/diff semantics, prompt fence
text, enum-preservation language guidance, base-rules lookup paths/bounds and
base-SHA-only fetch invariant, and API route shapes synchronized with
`packages/shared/src/review-rules.ts`, store, webhook, pipeline, runner,
dashboard, and SPA tests. Update this spec whenever a bound, wire field, route,
or UI behavior changes.
