# Feature: review trigger policy

## Scope

Per-repository automatic modes with a workspace default, the bare bot-mention trigger, durable per-comment claims, webhook body limits and membership revocation.

## Current state
### 1. Product contract

Each repository target runs with the trigger mode its effective settings answer — the workspace default unless the target overrides it:

1. **`open`** — review a PR the first time it opens (the `opened` event only). New pushes and reopens never auto-trigger; a reviewer mentions the bot when they want another pass.
2. **`every_push`** (the workspace default) — review on `opened`, `synchronize`, and `reopened`. This is the automatic behavior, and the default preserves it exactly for human-authored PRs.
3. **`manual`** — the target never auto-reviews. Only a bot mention starts a review.

In every mode, a comment that @mentions the App's bot can (re-)start a review — on-demand re-run for auto modes, the only trigger for `manual`. Whether PRs opened by external `[bot]` accounts are reviewed on either face is governed by the workspace's Bot-PR review policy (§2.3), which defaults to `ignore`. This App's own bot account, bot comment senders, and authorless PRs are always excluded under every mode.

The comment trigger is a **bare mention**: no slash command, no magic wording. `/review` is retired.

### 2. Trigger modes (normative)

| Field | Contract |
|---|---|
| Storage | `review_targets.review_trigger_mode TEXT NOT NULL DEFAULT 'every_push' CHECK (review_trigger_mode IN ('open','every_push','manual'))` — moved there by `0057_review_targets.sql`; the bot row does not hold it, and the workspace default is `workspaces.default_review_trigger_mode` (`0067`) |
| Scope | Per review target, resolved independently per setting through `review_config_override_mask` (bit `1` = `trigger_mode`; a clear bit inherits `workspaces.default_review_trigger_mode` on every read). No deployment-level override; the target's effective business pause (`review_enabled` bit `32` or `default_review_enabled`) or the bot's operational pause governs every enqueue path alongside the platform flag |
| Default | the workspace default is `every_push` (`default_review_trigger_mode`); a new target is created inheriting it |
| Write path | the repository detail's 评审配置 tab (`POST …/api/targets/:targetId`) and its 所有仓库 twin (`POST …/api/targets/defaults`), one validated body parser each; an off-vocabulary mode is a keyed 400 with nothing stored |
| Read path | The webhook resolves the delivery's target by repository identity and passes that target's effective trigger mode (plus the bot row's cached `github_slug` and its numeric `github_app_id`) into classification — one defaults read per delivery, no second lookup. A `check_run` delivery's write path needs no operator action at all: the manifest declares `check_run` in `default_events`, and an App already holding `checks: write` is auto-subscribed to the event by GitHub, so an existing App needs no settings change; the read path resolves the rerequested run back through `review_checks (github_app_id, check_run_id)` — indexed by `idx_review_checks_app_run` (migration `0109`) — which is the authoritative source for the run's `pr_number` (a fork PR's delivery carries an empty `pull_requests` list and a null `head_branch`); the reviewed `head_sha` is the PR's current head from the `pull_requests` watermark, with the run's own head as the absent/unreadable fallback (§2.2); the job's `owner`/`repo` follow the delivery's current name so a renamed repository keeps the target and the job in agreement |

### 2.1 Auto-trigger classification matrix

| Event | `open` | `every_push` | `manual` |
|---|---|---|---|
| `pull_request.opened` | enqueue | enqueue | ignore |
| `pull_request.synchronize` | ignore | enqueue | ignore |
| `pull_request.reopened` | ignore | enqueue | ignore |
| other `pull_request` actions | ignore | ignore | ignore |
| any `pull_request` action whose PR author login matches this App's own bot (`<appSlug>[bot]`, case-insensitive) | ignore | ignore | ignore |
| `pull_request` action whose PR author is an external `[bot]` account allowed by the workspace Bot-PR policy (§2.3) | follows mode | follows mode | ignore |
| `pull_request` action whose PR author is an external `[bot]` account denied by the workspace Bot-PR policy (including default `ignore`) | ignore | ignore | ignore |
| any `pull_request` action whose payload carries no author login | ignore | ignore | ignore |
| `issue_comment.created` (allowed human actor, bot mention, on a human PR or an external bot-authored PR allowed by §2.3) | enqueue | enqueue | enqueue |
| `check_run.rerequested` (a run this App's `review_checks` names — Re-run on the Checks page) | enqueue | enqueue | enqueue |
| `check_run` — any other action, a run another App created, or a run id no `review_checks` row names | ignore | ignore | ignore |
| `issue_comment.created` (disallowed actor / no mention / not a PR / bot sender / this App's own bot PR / disallowed external bot PR / PR author login missing) | ignore | ignore | ignore |

Ignored paths keep today's structured-log discipline; classification never rejects (4xx) an event for policy reasons — reject is reserved for malformed payloads. The action whitelist still runs first; the malformed reject then precedes every author/mode/mention policy gate on both faces (the comment face's 400 can therefore fire earlier than it used to, on a whitelisted action that could not have enqueued anyway).

Guard precedence (the order the ignore `reason` labels follow): the action
whitelist first, then the malformed-payload reject, then the author rule
(missing/whitespace login → `missing_author`; non-`[bot]` login passes; for
`[bot]` logins: `policy.mode === "ignore"` → `bot_author`; empty/unsynced
`appSlug` → `self_app_slug_unsynced`; this App's own bot →
`self_app_bot_author`; workspace Bot-PR policy check → `bot_author` when
denied), then the mode gate on the `pull_request` face. On `issue_comment`:
whitelist, reject, not-a-PR gate, author rule (same order), mention grammar,
sender-bot guard, actor allowlist. A `pull_request.closed` by a bot therefore
reports the action reason, an `opened` by any bot when `mode = 'ignore'`
reports `bot_author`, an `opened` by any bot under `allow_list`/`all` while
`github_slug` is unsynced reports `self_app_slug_unsynced`, and an `opened` by
this App's own bot when `appSlug` is synced reports `self_app_bot_author` even
when `mode = 'all'`.

On `check_run`: whitelist (`rerequested` only), reject, then the owning-App
check (`check_run.app.id` vs. the resolved row's `github_app_id`) — a run
another App created is ignored, never resolved. A `rerequested` delivery
that names a run id no `review_checks` row owns is a 200 `ignored`, and a
lookup error is a recorded `check_rerun_lookup_failed` warn that still
answers 200 (fail-closed: a rerun that cannot prove ownership is a retry,
not a review). A resolved rerun enters the same business-pause /
operational-pause / review-flag / entitlement gates as any other job —
rerequested is a trigger, never a bypass.

A deterministic prepare refusal is terminal for the attempt it names, never a
platform retry: when the adoption input exceeds the platform admission ceiling,
that attempt settles once with `review.input.oversized` and a Check in the
`input-refused` category. This is a statement about the FAILED attempt only.
Which triggers start a new attempt is unchanged: a pushed commit, a bot mention
and a `check_run.rerequested` each enter the ordinary trigger gates, and a new
attempt measures the current input against the same platform ceiling (no
workspace setting exists to change). Transient prepare faults are unaffected:
they remain retryable, and so does every other classification.

### 2.2 Check-run rerequested semantics

- **Re-run is an ordinary review of the PR's current head.** The `review_checks`
  row the run id names supplies the PR identity and proves App ownership; the
  enqueued `head_sha` is the `pull_requests` watermark head (the run's own
  recorded head when that row or its read is unavailable — fail-open). From
  there the job behaves exactly like an automatic trigger: the checkout follows
  the PR ref, and if the PR moved after admission the supersede path closes the
  old Check and reviews the current head. Re-running an already-superseded
  commit is pointless, so there is no separate stale-rerun gate. The job carries
  `triggered_by: "check_run"`, `action: "rerequested"`, the
  `rerun_check_run_id` it was asked to rerun, `pr_number` from the row, and
  `owner`/`repo` from the delivery's current name (the row may predate a
  rename) — the delivery's own `pull_requests` is advisory only (empty on
  fork PRs). `installation_id` comes from the delivery as well; only
  `pr_number` is row-authoritative, and a watermark row that lags the real
  head is caught later by the checkout fence rather than by comparing
  timestamps.
- **GitHub requires a new run.** A concluded run cannot be re-queued, so
  acceptance attaches a fresh `review_checks` attempt under
  `(triggered_by=check_run, action=rerequested)` — the same
  `attachCheckAtAcceptance` path every job takes; the new `attempt_key`
  distinguishes it from the run being rerun. The key appends `#rerun:<run id>`
  to the ordinary tuple only for these deliveries, so two reruns of one head get
  fresh Checks while an ordinary key stays byte-identical.
- **An already-reviewed head is never paid twice.** The rerun's KV claims
  key under `{idemKey}:rerun:{check_run_id}`, so the plain key's `done`
  never swallows it; the head is part of the idemKey, so the same run id
  rerun at a newer head is a DIFFERENT claim, not a duplicate. GitHub's
  redelivery of the same event is deduped one layer up by the delivery id
  (`check-rerun-delivery:{github_app_id}:{delivery_id}`, written only after a
  successful enqueue so a failed send stays retriable), because the resolved
  head can move between the original delivery and the redelivery. The
  pipeline's existing `reviews` lookup then settles its attached run with the
  current head's persisted review against the App's current gate
  (`success`/`failure`), or `neutral` with the skip reason when there is
  nothing to inherit, instead of running the model again (RL-10). A persisted
  review/publication row that EXISTS but cannot be READ settles
  `unknown-failure` → `failure` (fail-closed), never `neutral`.


### 2.3 Workspace Bot-PR review policy (normative)

| Field | Contract |
|---|---|
| Storage | `workspaces.review_bot_prs TEXT CHECK (review_bot_prs IS NULL OR review_bot_prs IN ('ignore', 'allow_list', 'all'))` and `workspaces.review_bot_allowlist_json TEXT` (migration `0178_workspace_bot_pr_policy.sql`). Both columns are **nullable with no SQL `DEFAULT`**: absent/`NULL` rows read as `{ mode: "ignore", allowlist: [] }` through `readWorkspaceBotPrPolicy`, and corrupt/invalid stored JSON fails safe to `allowlist: []` |
| Scope | Per workspace, independent of `review_targets` and `review_config_override_mask` bits. Applies uniformly to both `pull_request` auto-triggers (combined with the target's trigger mode) and human-authored `issue_comment` bot-mention triggers on bot-opened PRs |
| Modes | `ignore` (default when absent/NULL/unrecognized): skip all `[bot]`-authored PRs. `allow_list`: admit only external `[bot]` logins present in `allowlist`. `all`: admit all external `[bot]`-authored PRs |
| Normalization & bounds | `BOT_PR_ALLOWLIST_MAX_ENTRIES = 50`, `BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH = 100`. Entries are trimmed, ASCII-lowercased, stripped of a single trailing `[bot]`, validated against GitHub login syntax (`^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$`), and deduplicated before storage. `allowlist` is validated strictly even when `mode !== 'allow_list'`. Malformed stored JSON fails safe to `[]` |
| Read path | `readWorkspaceBotPrPolicy(db, workspaceId)` reads `workspaces` directly for live (`deleted_at IS NULL`) rows inside the webhook handler alongside `readEffectiveTargetSettings` — independent of `review_targets` override bits. Missing/NULL/unrecognized rows fall back to `{ mode: "ignore", allowlist: [] }` |
| Write/read API | `GET /:workspaceRef/api/settings/bot-pr-policy` and `PUT /:workspaceRef/api/settings/bot-pr-policy` (`src/dashboard/index.ts`), gated to workspace owner and admin (`canManageApp`; members receive `403`). `PUT` accepts JSON `{ mode, allowlist? }` — omitting `allowlist` normalizes to `[]` and overwrites any previously stored allowlist, so callers switching modes must pass the list explicitly to preserve it — returns `200` with the normalized stored `{ mode, allowlist }`, or `400` with `{ error }` on invalid JSON, unknown mode, invalid login, or count/length overflow |
| UI surface | `WorkspaceSettingsPage.tsx` (`?tab=review-policy`, inside `WorkspaceReviewPolicyPanel`'s `data-slot="workspace-review-policy"`), rendered inline as `data-setting="workspace-bot-pr-policy"` for owners and admins. Shows the allowlist input only when `mode === "allow_list"` and saves explicitly via `common.save` |

Hard anti-self-loop invariants:
- `sender.type === "Bot"` is unconditionally ignored on `issue_comment`, regardless of mode or allowlist.
- This App's own bot login (`<appSlug>[bot]`, ASCII case-insensitive after stripping `[bot]`) is unconditionally excluded under all modes and even if manually listed in `allowlist` (logs `self_app_bot_author` and returns `SELF_APP_BOT_PR_REASON`).
- When `appSlug` is empty or unsynced (`github_slug IS NULL`), bot-authored PRs under `allow_list` or `all` fail closed (logs `self_app_slug_unsynced` and returns `SELF_APP_SLUG_UNSYNCED_REASON`: `"cannot verify bot PR author while App slug is unsynced"`); under `ignore` they continue reporting `bot_author` (`"PR authored by a bot account"`).
- Missing or empty PR author login is unconditionally ignored (`missing_author`).

### 2.4 Manual rerun entry points

Separate from webhook event classification above (§1–§2.3) and from the bare bot-mention grammar (§3), two product-owned on-demand manual rerun entries exist for signed-in workspace managers (`canManageApp`): the internal PR detail `Rerun review` / `?rerun=1` confirmation control and the static GitHub review-comment `[Rerun review](...)` link that opens that confirmation URL.

- **Not an event or comment classification:** these entries are dashboard `POST` requests (`POST /:workspaceRef/api/targets/:targetId/pull-requests/:owner/:repo/:number/rerun` and `POST /:workspaceRef/api/pull-requests/:owner/:repo/:number/rerun`), not webhook events, so the §2.1 matrix and §3 mention grammar do not classify them. Target `review_trigger_mode` (`open` / `every_push` / `manual`) and the PR-author/owner comment actor rule do not gate them; server-enforced `canManageApp`, business pause (`review_enabled`), operational pause, `review_global`, and entitlement/quota gates do.
- **Alternate comment route for non-managers:** a non-manager's `403 { error: "forbidden", can_use_comment_trigger }` offers the §3 bot-mention route only when the viewer matches `pull_requests.author_login` or repository `owner` (case-insensitive). §3 admission rules themselves are unchanged: comment mentions still enqueue with `head_sha = null` and `comment_trigger_claims`.
- **Claim, intent, and persistence:** manual reruns carry `triggered_by: "manual_rerun"` and `rerun_request_id`, claim `review_rerun_claims` atomically before send inside `handleReviewJob` (`already_running` → `409`), and persist each new round beside prior rounds on the same head.

Full contracts, route shapes, OD-W6 billing disclosure, and badge suppression live in [review rerun entry points](review-rerun-entrypoints.md).

### 2.5 Non-review whitelisted event: `pull_request_review_comment`

`pull_request_review_comment` is declared in the App manifest `default_events`
(`src/dashboard/manifest.ts`) and whitelisted in webhook classification as a
**non-review** event handled by inline feedback. It never creates or enqueues a
review job, is never gated by the target's trigger mode (`open` /
`every_push` / `manual`), pause, queue, or comment-claim paths, and adds no
GitHub App permission.

- Signature verification still precedes classification: a missing or invalid
  `X-Hub-Signature-256` rejects with `401` before any parsing or classification,
  and a malformed or schema-invalid payload rejects with `400`.
- Only `comment.created` replies (`comment.in_reply_to_id` a positive integer)
  from non-bot senders carrying a standalone `@<appSlug>` mention and a declared
  feedback instruction classify as `inline_feedback`; every other
  `pull_request_review_comment` delivery is ignored with HTTP `200`.
- `classifyWebhook` runs the trigger resolver for this event alongside
  `pull_request`, `issue_comment`, and `check_run`, so the resolver supplies the
  real `trigger.appSlug` and admits the repository/target; a delivery that
  resolves no repository/target is ignored with `NO_TARGET_REASON`.
- Feedback grammar, fail-closed authorization, parent-thread lookup, recording,
  best-effort `+1` reaction, and delivery `ok`/`ignored` mapping are specified
  in [finding feedback loop](finding-feedback-loop.md) §7.

### 3. Bot-mention comment trigger (normative)

- **Mention target:** the App's own bot identity, taken from the row's cached `github_slug` — GitHub's App slug, refreshed from `GET /app` at manifest conversion and on every metadata refresh (migration `0036`). The webhook face routes by `{workspaceId}/{appId}` (workspace id and internal App id) and resolves the row before classification, so matching is keyed to the resolved row — one App's mention never triggers another App. A comment body matches when it contains `@{github_slug}` (ASCII case-insensitive compare against the cached slug, matched as a literal) as a **standalone token**: the character immediately before `@` and the character immediately after the match, when present, must both be outside the GitHub login continuation set `A-Z a-z 0-9 -`. GitHub logins may contain hyphens, so `-` continues a mention rather than ending it: `@{github_slug}-other` and `@{github_slug}bot` never match, and an email-shaped body (`name@{github_slug}.host`) never matches. `@{github_slug}`, the canonical `@{github_slug}[bot]`, `@{github_slug},`, `@{github_slug}.` and a match at either end of the body all match (`[` is not a continuation character, so the `[bot]` suffix needs no separate grammar).
- **No target before the first sync:** `github_slug` is NULL until the first successful metadata fetch, so a comment has nothing to match and no review starts — fail-safe, never a guessed slug. An App renamed on GitHub answers to the new slug from the next refresh (24h TTL, or immediately via the manager's manual refresh), never to the old one.
- **Bare mention:** any position in the body; no required wording. Presence of the mention is the entire grammar — no natural-language interpretation (RL-7 discipline of [review lifecycle](review-lifecycle.md) is preserved).
- **Authorization gate (extended by the Bot-PR policy):** `issue_comment.created` only; the comment must be on a PR thread; `sender.type === "Bot"` is ignored (self-comment loop guard); a PR whose author login is missing, matches this App's own bot (`<appSlug>[bot]`), or is an external `[bot]` account not admitted by the workspace Bot-PR policy (§2.3) is ignored regardless of commenter; only the PR author or the repository owner may trigger; disallowed actors produce the existing structured warn.
- **Guard order:** malformed payloads reject (400) before any author policy on both faces; the PR-thread gate and the bot/missing-author check then run before the mention grammar and the sender guard, so a bot-authored PR never surfaces the unsynced-App `mention_unresolved` diagnose (its reason is the author one, never the mention miss) — with or without a cached slug the outcome is the same ignore. A comment on a plain issue reports the not-a-PR reason rather than the mention miss, so it never emits that diagnose either.
- **Enqueue semantics:** `head_sha = null`, the target's business pause and the bot's operational pause checked before enqueue, and a **durable per-comment claim**. The worker inserts one `comment_trigger_claims` row (`state='queued'`, the full payload, `attempts=0`) into D1 **before** the queue send, keyed by the primary key `(installation_id, owner, repo, pr_number, comment_id)`; a second delivery of the same comment — concurrent, or after the KV claim's 24h TTL lapsed — finds the row already present and is skipped (`duplicate comment trigger`). The one exception is admission's abandoned-delivery replacement: the same unique key is requeued (`ON CONFLICT … DO UPDATE SET state='queued', payload_json=<replacement payload>, attempts=0, queued_ms=…, consumed_ms=NULL`) so the replacement has a consumable claim, while a healthy duplicate still skips. The KV key `idemc:{installation_id}:{owner}/{repo}:{pr_number}:{comment_id}` remains a 24h fast path only, never the proof. The pipeline consumes the row atomically before any expensive step (`UPDATE … SET state='consumed', consumed_ms=?, payload_json=NULL … WHERE … AND state='queued'`); `changes === 0` acks without running, which turns at-least-once queue delivery into at-most-once execution. A send failure on a healthy delivery deletes the row so GitHub's retry can claim again — the abandoned replacement is the exception: its failed send leaves the requeued row in place (the row is both the tombstone and the payload's only copy), so the cron sweep/orphan recovery re-sends it and a redelivery reuses the same replacement id; a crash between insert and send is recovered by the cron sweep, which re-sends `queued` rows older than the retry window (bounded batch; the attempt cap flips a row to `expired`, clearing its payload too; the retry window, attempt cap and batch size are global runtime-config settings — `review.comment_claim.*`, absent-row defaults 300000 ms / 3 / 20 — written only through the operator `/runtime` surface, never source constants). A `consumed` row is never re-executed, even when the run failed: a comment-triggered review is re-run by posting a new comment (a new id). A terminal row is a permanent tombstone — payload cleared, scope keys + `state` + timestamps retained, never deleted, because deleting it would let a late redelivery of the same comment re-insert and execute. A payload whose `comment.id` is absent omits `ReviewJobPayload.comment_id` and enqueues unclaimed (fail-safe: a duplicate costs a review, never a lost one); a present-but-invalid id fails the existing malformed-payload gate with 400. The enqueued payload's `triggered_by` is `"issue_comment"`: the `ReviewJobPayload.triggered_by` wire union is `"pull_request" | "issue_comment" | "check_run" | "manual_rerun"` (four members; see §2.2 and §2.4) and the `"review_command"` member is removed together with the command; the pipeline-side `review_failures` event label retires `"review_command"` with it.
- **Retirement:** the `/review` prefix constant, its grammar, its tests, and any documentation of it are removed. No compatibility alias, no deprecation window (development-stage clean new-App contract).
- **Operator visibility:** the application detail's 应用设置 tab displays the exact mention string built from the cached `github_slug` (the bare `@{github_slug}` form; a trailing `[bot]` is accepted by the matcher but never required), so operators know what to type; while the cache is NULL the page renders no mention at all rather than a placeholder. The authorization and grammar clauses above are unchanged by this cache — only the source of the slug name is.

### 4. Webhook and membership hardening

- **Webhook body cap (61-R1):** the pre-buffer 413 cap is enforced on streamed bytes read, independent of the client-supplied `content-length` header. The cap applies while reading the request stream — reading past `WEBHOOK_BODY_LIMIT` bytes rejects 413 before the remainder is consumed — never after a full buffered read. The streamed read stays byte-authoritative for signature verification: the accumulated bytes are the exact request body, UTF-8-decoded identically to today's buffered read, so HMAC verification is unchanged. Same `WEBHOOK_BODY_LIMIT` value; a truthful over-limit header may still short-circuit early; headerless/chunked/lying-header requests can no longer buffer past the cap, and oversized requests reject 413 with the existing structured warn.
- **No deployment-level bootstrap input (current):** the former deployment-level admin bootstrap allowlist, its fail-closed pre-deploy gate, its post-deploy settings assertion and its `--var` bind are removed. Sign-in is open: a GitHub-verified login gets a `role = 'member'` row unless it is recorded as removed or the operator has closed the `signup_open` flag — closed means no new row, while a login that already has one signs in unchanged. The deployment operator allowlist (`PLATFORM_OPERATORS`) grants tenant access only through a live `support_grants` row.

- **Deployment-operator removal is authoritative (revocation):** `DELETE /_internal_admin/api/users/:login` records the login in `removed_logins` (migration `0023`, NOCASE-keyed like `users.github_login`; `removed_at` required, `removed_by` = the acting operator), writes one `platform_audit_events` row (`action = 'user.removed'`, target `user`, `actor_login` = the acting operator, detail `{login, role}`), **in the same transaction** as the `workspace_members`, legacy rollback-only `installation_repo_claims` (`claimed_by`) and `users` row deletes — ONE D1 `batch` guarded on every statement by a sole-workspace-owner check — so a removal can never be recorded without the row actually being gone, a row can never be deleted without being recorded, and a refused (sole owner) removal records nothing; the route refuses removing oneself before calling the store. Sign-in precedence is therefore: existing `users` row → allow; recorded removal (deny, zero writes); otherwise create a `member` row and allow, joined to no workspace. An existing row still wins and never resurrects a removed login; an explicit re-admission (`createUser`, which clears the record in the batch with its insert) restores normal bootstrap. The automatic path never clears removal state and its insert refuses **at the write boundary**: `signInCreateUser` carries `WHERE NOT EXISTS (removal record for the login, NOCASE)` in the same statement as the insert, so a removal landing after the callback's reads still resolves to the ordinary deny (no read-then-insert window to lose). The deny shape (403 page, **zero Set-Cookie**, zero writes) is unchanged.

### 5. Non-goals

- Check annotations and check-suite triggers (still deferred in [review lifecycle](review-lifecycle.md)).
- Natural-language comment interpretation, `/review`-family parsing, per-comment sub-commands.
- Old-App migration/compatibility UX for the mode column; implicit database resets.
- Per-installation trigger overrides (none exist); per-repository overrides are the contract above, with the workspace default as their fallback.
- Changes to `mstar.review/v1`, publication faces, or harness skill bodies.

## Invariants

- `/review` has no alias or compatibility window; mention presence is the entire grammar.
- Bot-authored PRs not admitted by the workspace Bot-PR policy, this App's own bot-authored PRs (under all modes), bot comment senders, and authorless PRs never trigger; malformed-payload rejection precedes policy gates after action whitelisting.
- The target's business pause, the bot's operational pause and the platform review flag gate enqueue. Terminal comment claims retain permanent tombstones.
- `pull_request_review_comment` is a non-review whitelisted event: it never enqueues a review job and is never gated by target trigger mode, signature verification precedes classification, and a delivery that resolves no target is ignored with `NO_TARGET_REASON`.

## Where it lives

- `src/store/workspace-bot-pr-policy.ts`: `readWorkspaceBotPrPolicy`, `setWorkspaceBotPrPolicy`, `parseBotPrPolicyInput`, `parseStoredBotPrPolicy`, `isBotLoginAllowed`, `normalizeBotLogin`, `isValidBotAllowlistEntry`, `BOT_PR_ALLOWLIST_MAX_ENTRIES`, `BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH`.
- `src/worker/webhooks.ts`: `classifyWebhook`, `classifyEvent`, `classifyPullRequest`, `classifyIssueComment`, `checkRunSchema`, `classifyCheckRun`, `classifyPullRequestReviewComment`, `parseInlineFeedbackInstruction`, `truncateFeedbackNote`, `SELF_APP_BOT_PR_REASON`, `SELF_APP_SLUG_UNSYNCED_REASON`.
- `src/dashboard/manifest.ts`: `pull_request_review_comment` in the App manifest `default_events` (both the `ManifestPayload` type and `buildManifest`).
- `src/worker/inline-feedback.ts`, `src/worker/index.ts`: `handleInlineFeedback` / `authorizeInlineFeedback` / `addCommentReaction` and the `inline_feedback` webhook branch with its `ok`/`ignored` delivery mapping (see [finding feedback loop](finding-feedback-loop.md) §7).
- Tests: `tests/worker/webhooks.test.ts`, `tests/worker/webhook-routing.test.ts`, `tests/worker/inline-feedback.test.ts`.
- `src/worker/index.ts`: streamed-body cap, target resolution by repository, direct `readWorkspaceBotPrPolicy` read per delivery, pause gates and durable comment claim/enqueue; `check_rerun` → `review_checks` resolution via `findCheckAttemptByRunId` and the job merge (`resolveCheckRerunOutcome` maps the unresolved arm to `ignored`; the delivery's own owner/repo win over the row's historical names).
- `src/store/review-checks.ts`: `findCheckAttemptByRunId` — the `(github_app_id, check_run_id)` attempt lookup.
- `src/contracts/review-job.ts`: `ReviewJobPayload`.
- `src/contracts/idem.ts`: `rerunIdemKey`, `kvClaimKey` — the rerun's KV claim dimension (`reviews.id`/`parseIdemKey` keep the strict five-part key).
- `src/dashboard/index.ts`: the target, defaults, and `/:workspaceRef/api/settings/bot-pr-policy` (`GET`/`PUT`) routes, manual rerun and rerun-badge settings routes (see [review rerun entry points](review-rerun-entrypoints.md)), OAuth bootstrap and removal; `src/dashboard/targets-store.ts`: `readEffectiveTargetSettings`.
- `src/spa/pages/WorkspaceSettingsPage.tsx`: `WorkspaceBotPrPolicyRow` under `?tab=review-policy`.
- `migrations/0022_app_trigger_mode.sql`, `migrations/0023_removed_logins.sql`, `migrations/0048_comment_trigger_claims.sql`, `migrations/0067_repo_target_identity.sql` (target columns and workspace defaults), `migrations/0109_check_run_id_index.sql` (`idx_review_checks_app_run`, the rerequested lookup), `migrations/0110_review_checks_open_head_index.sql` (`idx_review_checks_open_head`, the supersede probe's nonterminal head), `migrations/0178_workspace_bot_pr_policy.sql` (`workspaces.review_bot_prs`, `workspaces.review_bot_allowlist_json`): storage contracts.
- `src/admin/index.ts`: operator runtime settings for `review.comment_claim.*`.

## Change obligations

Keep the mode/event/actor/author matrix, mention boundaries, guard precedence, claim lifecycle and wire labels synchronized with classification/pipeline tests. Body-cap coverage includes truthful/lying headers, headerless chunking, and at-limit acceptance. Membership tests preserve sole-owner protection and zero-cookie/zero-write denial. Keep the manifest `default_events` entry, trigger-resolver admission, non-review classification, and signature-before-classification behavior for `pull_request_review_comment` synchronized with the webhook classification and routing tests and with [finding feedback loop](finding-feedback-loop.md) §7.

Decision history: [bare mention](../../../.agents/adr/implemented/feature/2026-09-17-bare-bot-mention.md).
