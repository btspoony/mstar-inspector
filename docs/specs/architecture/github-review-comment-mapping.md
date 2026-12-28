# Architecture: GitHub review comment mapping

## Scope

GitHub publication vocabulary, COMMENT-only event discipline, user-visible comment structure, and ordering of publication, persistence and result side effects. The review JSON authority is harness `mstar.review/v1` (`validateMstarReviewV1` / `synthesizeReview`), not the retired M1 `ReviewOutput` shape.

## Current state

### Authoritative vocabulary

| Surface | Legal values | Retired M1 values rejected on persistence |
|---|---|---|
| verdict | `ship it` / `needs fixes` / `blocked` / `incomplete` | `comment` / `request_changes` / `approve` |
| finding class | `must-fix` / `should-fix` / `may-fix` / `nit` | `critical` / `warning` / `suggestion` / `info` |

The verdict never derives from `score_pct` or confidence (Override Invariant). Legacy tallies come from engine `computePrTally`; Scoring V2 `tally.scorePct`/`band`/`chatHeader`/confidence/dimensions come from `synthesizeReview` over runner-derived signals (`computeDeliveryScore` / `computeReviewConfidence`); Inspector invents neither formula nor tally key. Score (and optional confidence floor) are App Check gate conditions alongside the passing-verdict set ([review lifecycle](../feature/review-lifecycle.md), §7.9); in the comment they remain display-only.

**Closed envelope, tally and finding key mirror (engine version floor `7.0.0-rc.2`).** The Worker schema validates against the engine's closed `mstar.review/v1` key sets (`ENVELOPE_KEYS`, `ENVELOPE_TALLY_KEYS`, `ENVELOPE_FINDING_KEYS`) and preserves the optional Scoring V2 keys verbatim while accepting legacy V1 envelopes without them:
- envelope/finding: `findings[].confidence`, `findings[].evidence_tier` (`FINDING_CONFIDENCES` / `FINDING_EVIDENCE_TIERS`);
- tally: `tally.band` (`PR_SCORE_BANDS`), `tally.confidence` (`{ pct: 0..100, tier: high | medium | low }`), `tally.dimensions` (closed 4-key `DeliveryDimensionsBreakdown`: `correctness`, `security_contracts`, `spec_alignment`, `verification_hygiene`), `tally.calibration_status` (`CALIBRATION_STATUSES`), `tally.score_version` (`/^[a-z0-9][a-z0-9._-]{0,31}$/`), `tally.caps` (max 6, `SCORING_V2_CAP_CODES`).
Legacy V1 envelopes without these keys remain valid (explicit `scorePct: 0` and `confidence.pct: 0` remain valid non-null values wherever the engine requires them); unknown top-level or finding keys still fail closed with `review.unknown-key`. Redaction preserves every optional V2 key, and dashboard projections derive `confidence_pct` / `confidence_tier` / `calibration_status` / `score` / `dimensions` from the same validated envelope.

### GitHub Review event mapping

`event` is the fixed literal `COMMENT`, never `APPROVE` or `REQUEST_CHANGES`.

| `mstar.review/v1` verdict | `pulls.createReview` event | Meaning |
|---|---|---|
| `ship it` | `COMMENT` | Advisory; even a high score does not emit `APPROVE` |
| `needs fixes` | `COMMENT` | Advisory only |
| `blocked` | `COMMENT` | Never emits `REQUEST_CHANGES` |
| `incomplete` | `COMMENT` | Neutral run-stopped marker, not a pass or merge authorization; never emits approval/change requests |

Issues Comments API has no event field and follows the same discipline; it must not be replaced with an approval/change-request path. The primary publication uses a single Issues comment upsert on the PR, with `<!-- mstar-inspector:review:v1 round=N -->` plus `<!-- mstar-inspector:publication:v1 id=<uuid> sha=<sha> kind=<review|degraded> -->`. A COMMENT review is the line-comment batch face, not a duplicate new overall review each round. The contractual alternative of COMMENT review publication also requires one non-duplicated overall discussion; per-round duplicate reviews are forbidden.

### Comment body

- Gate Card V1.1 layout comes from the engine renderer `renderReviewMarkdown(review, options)`, sections joined by one blank line, with no `## 📋 Review` heading: verdict head (`## <emoji> Verdict: \`<verdict>\`` plus ` · <score> / 100` and the confidence head when a usable tally/confidence exists, and `(partial)` for `incomplete`), optional metadata line (`Round N · \`<sha7>\` · Gate <floor> · Confidence <pct>% (<High|Medium|Low>)` built from `RenderReviewMarkdownOptions` `round`, `headSha`, `gateFloor` and the tally confidence; when confidence is present the Gate segment has no ` passed` suffix, while the legacy V1 line without confidence keeps `Gate <floor>[ passed]`), `incomplete` fact pair, centered one-row tally table (`🔴 Must-fix | 🟠 Should-fix | 🟡 May-fix | ⚪ Nit` when a usable tally exists), the default-collapsed `Score breakdown` `<details>` block rendered by `renderScoreBreakdown(review.tally)` when the tally carries readable V2 `confidence` or `dimensions` (omitted for legacy V1 tallies), inline `summary_md` when present, and the always-present `### Findings` section holding one `#### <emoji> <location> — <title>` block per finding in envelope order (or the empty-findings text, overridable via `emptyFindingsText`). The pipeline passes only a Check gate floor its scope already resolved — no extra query or wave; `insertReportFields` places `**What this PR does**` after the `Score breakdown` closing `</details>` when present, and legacy V1 bodies stay byte-identical.
- `nit` renders with `⚪` (`\u26AA`); the other merge-class emojis are `🔴` must-fix, `🟠` should-fix and `🟡` may-fix. Tally keys remain owned by the engine `computePrTally`.
- Render verdict and finding class verbatim; never translate them into M1 verdict/severity vocabulary.
- For `incomplete`, render its required facts exactly once: `cause:` = `reason`, `unscanned:` = uncovered scope (`none` for an empty list). Rendering has a display budget; persistence retains validated original values.
- `findings[].fix` is an optional string rendered as a `- **Fix**:` bullet under the finding in the overall comment; the publisher drops every `suggestion` fence from it (`dropAllSuggestionFences`), like `summary_md` and `finding.body`.
- Top-level `coverage_notes` (non-empty strings) and `truncated_scopes` (single-line non-empty strings) are optional `mstar.review/v1` envelope fields accepted by the schema, redacted on both redaction paths, and carried by the runner schemas and grounding passthrough; they never replace findings.
- When a report is present, `**What this PR does**: <overview>` (report text neutralized against headings/fences) is inserted deterministically after the verdict head, metadata line, `incomplete` facts, tally table and, when rendered, the collapsed Score breakdown `</details>` block, and before `summary_md` or `### Findings` (legacy V1 without a breakdown places it right after the tally table); insertion never throws `report anchor missing` and never duplicates `### Findings`.
- Contract invariants held by Gate Card V1.1: the round marker `<!-- mstar-inspector:review:v1 round=N -->` is the first line, the publication marker `<!-- mstar-inspector:publication:v1 id=<uuid> sha=<sha> kind=<review|degraded> -->` is the trailing trusted line directly below the `Review N · commit <sha7>[ · since <sha7>]` trailer, publication stays `event: "COMMENT"` only, and the comment body is clamped to `REVIEW_BODY_LIMIT = 65000` characters with both markers and the header kept intact.
- The overall comment is the publication authority for the round. Line-comment anchoring follows the existing line-comment implementation.
- A finding's fenced `suggestion` block belongs to its inline line-comment body, never the overall summary: the publisher drops every `suggestion` fence from the summary body, keeps the surrounding prose, never mutates the stored findings (the inline path still renders the fence), and bodies without such fences stay byte-identical.
- Line-comment anchor evidence and range: the full diff is the preferred line-anchor evidence. When full-diff capture overflows, the captured bounded prefix is retained separately on `PreparedAttempt.lineCommentDiffPrefix` while `diffText` stays empty (evidence-catalog and context-completeness semantics are unchanged); `diffText` is used when non-empty, otherwise the prefix. A parsed bounded prefix proves only the right-side hunks it contains and acts as negative evidence for everything else. `filterLineCommentFindings` requires diff evidence and excludes findings outside every proven right-side hunk before `lineIntents` are staged — including deleted/binary paths and findings beyond the prefix. When neither full diff nor prefix exists (unavailable diff), qualification returns no anchors: no line-comment API call is made and the overall review still publishes. With proven evidence, a single-line comment sends `path` + `side: "RIGHT"` + `line`; when `line_start` and `line_end` both sit inside one right-side hunk, the payload adds `start_line` + `start_side: "RIGHT"`, and any other range falls back to the single-line anchor at `line_end` (with range suggestion fences demoted as implemented). A mixed overflow batch sends only qualifying intents; an all-invalid batch makes no line-comment API call. Valid findings beyond the retained bounded prefix are omitted in that round. A residual 422 or network failure after a validated batch still falls back to overall-only publication (logged with `line_comments_fallback=true`) rather than blocking the overall review.
- A prior-round closure block may show typed finding status/evidence; repeat findings do not add to the new tally. Finding disposition (`addressed`) is distinct from actual remote thread resolution. Engine verdict/score authority is unchanged. The closure placement and bounds are in [review lifecycle](../feature/review-lifecycle.md), RL-8 and §7.10.
- `summary_md` is capped at 8000 characters. Redact model text before GitHub or D1 writes.
- Suggestion fence safety: a finding body may carry one fenced ```suggestion block, parsed per CommonMark — an opening run of 3+ backticks (up to 3 leading spaces) whose info string first token is exactly `suggestion`, closed only by a run at least as long with no info string. The publisher never truncates inside a fence: `clampFindingSizes` (schema) and `renderLineCommentText` (pipeline) share one rule (`dropSuggestionFences` at `FINDING_BODY_MAX` = 2000) — a fence intersecting the boundary, and a fence whose closing fence never arrives at any length, are dropped whole; the surrounding prose is kept, and a fence-free body clamps byte-identically to the pre-suggestion behavior. A dropped fence is silent in the published body. The trusted thread marker, appended after the body, therefore never lands inside a suggestion fence. A body left with no prose after a dropped fence falls back to the title/tag line.
- GitHub co-author fact: when a user applies a suggested change, GitHub credits the suggesting account as a co-author of the resulting commit (GitHub docs: applying feedback in a pull request, <https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/incorporating-feedback-in-your-pull-request>). The app posts as `<slug>[bot]`, so the bot is that co-author.
- Non-goals: this repo does not generate suggestion text (the review engine/skills own that), does not apply suggestions, and never commits on the author's behalf.

### Ordering and failures

1. Nonempty `head_sha` plus an idempotency hit means no review, publication or result write. Existing recovery remains due.
2. Parse / `validateMstarReviewV1` failure makes a best-effort summary-only degraded publication and ACK: no normal review insert, paid automatic replay or DLQ. Typed posted/not-posted outcomes are durable evidence; degraded comments never authorize closure/resolution. A confirmed degraded publication cannot meet the Check gate and concludes `failure`; failed degraded publication is honestly failed, not “degraded successfully”.
3. GitHub primary publication precedes public result persistence. Publication failure does not insert a result.
4. Preserve UNIQUE `(installation_id, owner, repo, pr_number, head_sha)`.
5. Thread resolution and Check terminalization are result side effects; they do not roll back or fabricate publication/persistence. Two pre-publication record classes are allowed: execution attempts without verdict/findings/disposition, and a private complete-payload recovery journal with no dashboard/insights/report read exposure. Review/findings/lifecycle/association writes apply idempotently only after positive publication proof. Failure/timeout Check terminalization without a publication is permitted as execution truth, not a fabricated result. Skip paths before a claim create no Check.
6. Resolution requires opaque Inspector association, authenticated App ownership, matching HEAD/discussion fences and remote-confirmed `isResolved`; failure/unknown remains visible. Worker uses purpose-scoped `review-write`; Sandbox receives repository-scoped read-only `sandbox-read`.

### Check and control boundaries

- A Check expresses the App gate: normal applied publication, passing verdict and score ≥ floor means `success`; missed/unreadable gate or review, degraded/unconfirmed publication, local error and execution failure mean `failure`. No normal consumer path produces `neutral`; the persisted historical enum remains in the lifecycle contract. Conclusions follow durable evidence, not code paths. Check failure never blocks review publication.
- Permissions include `checks: write`; production injects `CheckLifecycleHooks`. Multiple same-name runs on one commit are legitimate historical attempts: the newest applicable attempt governs, not universal cross-App authority. The Check Run carries `details_url` = `${public_origin}/dashboard/${encodeURIComponent(workspaceRef)}/repos/${encodeURIComponent(targetId)}?tab=pull-requests&pr=${owner}/${repo}/${prNumber}` (no `&rerun=1`, no token, secret or execution state) only when `dashboard.public_origin` is configured, an active `review_targets` row exists for the App/repo (case-insensitive owner/repo, `deleted_at IS NULL`), and the workspace does not enable `suppress_public_repo_badge` or the PR ledger row proves `repo_private = 1` (fail-closed: missing, `NULL` or `0` omits the URL). Otherwise the `details_url` property is omitted entirely. The resolver is D1-only with zero GitHub API calls and fails open on lookup faults. Branch protection is the user’s choice.
- GitHub `APPROVE` is not emitted as automatic merge authorization; `REQUEST_CHANGES` is never emitted.
- New enqueue is controlled by per-App `review_enabled` and the operator `review_global` server flag. Disabling the platform flag does not cancel already-queued work.

## Invariants

- Harness vocabulary and engine tally/verdict remain authoritative; Gate Card V1 rendering and its marker, COMMENT-only and 65000-character contract remain intact.
- Every `pulls.createReview` uses literal `COMMENT`.
- A successful primary publication is proved before public result writes or finding/thread mutation.
- A remote timeout is not proof of no publication or successful resolution.

## Where it lives

- `src/pipeline/comment.ts`: primary upsert, markers, Gate Card V1.1 body rendering (`buildPreparedReviewBody` → `buildReviewBody` → `renderReviewMarkdown` with `renderScoreBreakdown` placement, deterministic overview insertion via `insertReportFields`), scoped token grants, line batches, line-comment anchor qualification (`filterLineCommentFindings`) and the range wire shape (`postLineCommentsWithOctokit`).
- `src/pipeline/review-attempt.ts` and `src/pipeline/review-attempt-execution.ts`: bounded-prefix extraction (`boundedReadPrefix`), optional `lineCommentDiffPrefix` persistence/decoding, and selection of full diff before prefix before fail-closed no-diff qualification.
- `src/review/schema.ts` and `src/pipeline/redact.ts`: `FINDING_BODY_MAX`, `clampFindingSizes`, `dropSuggestionFences` — the one fence-drop rule shared with the pipeline renderer — plus `findings[].fix`, `coverage_notes` and `truncated_scopes` validation, clamping and dual-path redaction (`redactReviewOutput` / `redactReviewOutputExact`).
- `src/pipeline/review-threads.ts`: line-batch/thread markers, `<slug>[bot]` identity (`sameAppBotLogin`) and thread discovery/resolution.
- `src/pipeline/consumer.ts`: publication staging/proof/apply order.
- `src/pipeline/checks.ts`, `src/store/review-checks.ts`: Check gates, intent and observation.
- `src/store/artifact-store.ts`: complete envelope validation and result persistence.
- `src/worker/index.ts`: per-App and platform enqueue gates.
- [Review lifecycle](../feature/review-lifecycle.md): exact schema, identity, journal, recovery and Check matrices.

## Change obligations

Explicitly review vocabulary/event/body changes. Update publication consumers, rendering, persistence validation and lifecycle documentation together; preserve COMMENT-only behavior, one overall upsert, redaction and bounded incomplete/closure rendering.
