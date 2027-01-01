# Feature: review lifecycle

## Scope

Finding revalidation, exact owned-thread resolution, publication-before-result persistence, advisory Checks, and independently recoverable GitHub side effects.

## Current state

### 1. Scope and user value

The lifecycle verifies retained earlier findings against current code and discussion, renders closure in the existing overall comment, automatically resolves positively verified Inspector-owned threads, and recovers publication/lifecycle/resolution work without rerunning a paid review. Advisory execution Checks use the same publication-proof contract. Neither the model nor the Sandbox has code-write, push or merge authority.

### 2. Authority boundaries

- **D2:** Relevant discussion is untrusted evidence, not instructions or natural-language commands.
- **D3:** A normal review publication concludes the Check against the App's configured review gate: `success` only when the applied review's verdict is one of the App's passing verdicts and its tally score meets the App's floor; a missed gate, an unreadable review, a degraded publication, an unconfirmed result and a failed execution are all `failure`. Check failure never blocks primary publication. 
- **D4:** Closure belongs in the existing single overall-comment upsert, not another closure comment.
- **D5:** One fresh-App contract, no old-App migration/permission-acceptance UX, compatibility layer or rollout toggle. The user deletes old test Apps; agents do not delete Apps or data. Forward-only feature migrations are allowed.
- **D6:** Automatic resolution after evidence-backed verification is required. Only exactly mapped Inspector-owned threads; absence-only, unresolved concerns, unverifiable evidence, stale HEAD and failed API calls never authorize a resolve claim.
- **D7:** Worker-only contents:write is authorized for resolution. Sandbox tokens are explicitly repository-scoped and read-only; broad tokens never enter Sandbox, prompts, files or logs.

### 3. Product requirements

- **RL-1:** Typed evidence, never prose parsing or fingerprint absence, determines addressed/dismissed/unverifiable. Conflicts and omissions remain conservative.
- **RL-2:** A stable lifecycle row and an exact App-owned original publication/thread association authorize lookup. Model/user thread IDs, generic Bot authorship and copied markers do not authorize mutation.
- **RL-3:** Verified HEAD and the discussion actually inspected must still match immediately before resolution. GitHub `isOutdated` is an anchor-rendering flag, not a stale verification; an owned outdated thread remains eligible after a real fix.
- **RL-4:** API failure, ambiguous response and retry exhaustion stay visible and durable. No false resolved/success claim; no paid review replay solely to repair side effects.
- **RL-5:** Unresolved concerns survive any number of rounds. Explicit recurrence reopens a closed concern, preserves history and supersedes old thread associations rather than mutating old resolved threads.
- **RL-6:** Sandbox read-only/repository restriction is checked against the returned grant. Every Worker client is explicitly purpose-scoped and routed by exact App and installation.
- **RL-7:** Discussions and findings are untrusted evidence. No command interpretation, arbitrary resolution or model-supplied credentials/remote identity.
- **RL-8:** Bounded closure in one overall comment distinguishes finding disposition from actual thread state. Repeat display/tally behavior and engine verdict/score authority are unchanged.
- **RL-9:** Publication precedes all **published result** writes and thread mutations. Record classes are disjoint: (a) execution attempts/leases contain no findings; (b) a **private pre-publication recovery journal** may hold a validated/redacted complete payload, but is not a published result and has no dashboard/insights/settings/HTTP/reporting read exposure; (c) `reviews`, `findings`, lifecycle rows and associations are applied only after positive publication proof. The journal is the explicit exception to comment-before-result-data ordering. Check failure terminalization without publication remains allowed; it carries execution facts, not a fabricated result.
- **RL-10:** Eligible attempts show in-progress Checks at the authoritative SHA. Desired conclusion is derived from publication proof plus the applied review against the App's review gate, separately from observed remote state; remote update failure never converts a proven publication into execution failure. A genuine skip creates no new Check — and a run the delivery path already attached for a skipped delivery is settled `neutral` with the skip reason (never `failure`, never left to expire at the attach window).
- **RL-11:** Fresh-App manifest/docs/test contracts agree; no legacy fallback, dual commit-status writes or annotations. The optional manual rerun entry points (the PR detail rerun panel and the GitHub comment badge link) are owned by [review rerun entry points](review-rerun-entrypoints.md).
- **RL-12:** Local fencing is not external exactly-once. GitHub offers neither conditional thread resolve nor idempotent Check/comment creation. Remaining remote races and unknown outcomes are stated honestly. No invented details URL or live-verification claim.

### 4. Deferred candidates

| Candidate | Owner | Trigger | Done definition |
|---|---|---|---|
| Check rerequested (Re-run on the Checks page) — delivered in [review trigger policy](review-trigger-policy.md) §2.2; Check annotations and check-suite triggers still deferred | Product owner | Explicit user demand for annotations/check-suite triggers | Explicit approval, implementation evidence and updated contract |
| Comment-trigger extension — superseded by the bare mention in [review trigger policy](review-trigger-policy.md); RL-7 is unchanged | Product owner | — (resolved; no longer awaiting demand) | Delivered: trigger-mode + mention contract and acceptance evidence alongside the superseding policy |
| Fuzzy/alias thread re-anchoring | Product owner | Explicit user demand revising exact mapping | Explicit approval with detection/undo story and evidence; **not implemented here** |

Deferring fuzzy matching does **not** prohibit checking an existing row's original concern against current code or resolving its already-known thread. New-finding fingerprint drift alone never invalidates that association. Actual conflicting concern evidence stays unverifiable. Commit-status dual writing is a permanent non-goal.

### 5. Non-goals

No App/data deletion, old-App backfill, broad historical scans, code edits by reviewers, merge approval, natural-language commands, harness body/schema changes, new dashboard result pages, or unrequested live/E2E workflow. Existing review pause/kill-switch governs new work; recovery policy is explicit in §7.6.

### 7. Normative technical contract

### 7.0 Conventions and ownership

`appId` is the internal `github_apps.id`; `githubAppId` is its numeric `github_app_id`. They are not interchangeable. Installation and repository ownership are authenticated routing information, never model content. All new queries bind the complete scope `(appId, installationId, owner, repo, prNumber)`; owner/repo are canonicalized from authenticated repository metadata. Multiple Apps may legitimately access one repository. Reinstallation with a new installation ID is a new authorization scope, not permission to adopt old-App history.

New IDs are Worker-generated UUIDs. Fingerprints retain `computeFindingFingerprint` semantics, including arbitrary nonblank hints; they are not remote markers or authorization tokens. Timestamps below are integer Unix milliseconds from one supplied clock per transaction, avoiding mixed SQLite datetime/ISO comparison. Every multi-row local transition uses `D1Like.batch`; claims use conditional SQL and inspect `meta.changes`. No KV CAS assumption. All stored model/error text is redacted and bounded; journal payloads never contain credentials.

### 7.1 Storage schema

`migrations/0020_finding_lifecycle.sql` defines the publication, finding and thread tables.

```sql
CREATE TABLE review_publications (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id),
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('review','degraded')),
  phase TEXT NOT NULL CHECK(phase IN ('prepared','sending','confirmed','applied','failed','unknown','superseded')),
  payload_json TEXT NOT NULL,
  proof_json TEXT,
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  recovery_state TEXT NOT NULL DEFAULT 'pending' CHECK(recovery_state IN ('pending','done','local-error','suspended')),
  -- 0148: the remote-publication fact, the bounded recovery action and its
  -- fences. Additive only; payload, proof, phase and lease epoch are untouched.
  publication_evidence TEXT CHECK(publication_evidence IS NULL OR publication_evidence IN ('published','confirmed-absent','unconfirmable')),
  recovery_action TEXT NOT NULL DEFAULT 'idle'
    CHECK(recovery_action IN ('idle','discovering','ready-to-send','sending','applying','adopted','republished','blocked')),
  action_generation INTEGER NOT NULL DEFAULT 0, action_reason TEXT, action_ms INTEGER,
  action_evidence_json TEXT, action_evidence_digest TEXT, action_evidence_ms INTEGER,
  action_success TEXT CHECK(action_success IS NULL OR action_success IN ('adopted','republished')),
  dispatch_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK(dispatch_state IN ('unknown','zero-dispatch','completed','timeout','possibly-sent')),
  dispatch_evidence_json TEXT,
  -- 0151: two independent facts. `send_authorized_ms` is the pre-send
  -- authorization granted by `authorizePublicationRepublish` and cleared only
  -- by a refund that proves nothing dispatched or by a fresh certificate;
  -- `adoption_candidate_ms` is a discovery observation whose proof is not yet
  -- local. `action_success` carried both before, so writing the candidate
  -- destroyed the create authorization a lost-response create still needed.
  send_authorized_ms INTEGER, adoption_candidate_ms INTEGER,
  trigger_attempts INTEGER NOT NULL DEFAULT 0, trigger_max_attempts INTEGER,
  trigger_action_armed INTEGER NOT NULL DEFAULT 0 CHECK(trigger_action_armed IN (0,1)),
  trigger_current_id TEXT, trigger_last_started_ms INTEGER, trigger_next_ms INTEGER,
  last_error TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  confirmed_ms INTEGER, applied_ms INTEGER
  -- 0179: rebuilds the table to drop the former table-level
  -- UNIQUE(app_id, installation_id, owner, repo, pr_number, head_sha, kind);
  -- only `superseded` history may leave the key (idx_publication_active_key below).
);
CREATE INDEX idx_publication_recovery ON review_publications(recovery_state,next_attempt_ms,lease_until_ms);
CREATE INDEX idx_publication_scope ON review_publications(app_id,installation_id,owner,repo,pr_number,kind,phase);
-- 0101; the attempt-identity expression index (re-created verbatim by the 0179 rebuild):
CREATE INDEX idx_review_publications_attempt_identity
  ON review_publications (
    app_id, installation_id, owner, repo, pr_number,
    COALESCE(json_extract(payload_json, '$.admittedAttemptId'), json_extract(payload_json, '$.attemptId'))
  );
-- 0179: rebuild drops the table-level UNIQUE; only `superseded` history may coexist.
CREATE UNIQUE INDEX idx_publication_active_key
  ON review_publications(app_id, installation_id, owner, repo, pr_number, head_sha, kind)
  WHERE phase <> 'superseded';

CREATE TABLE review_findings (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id), installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  finding_id TEXT NOT NULL, original_json TEXT NOT NULL,
  first_publication_id TEXT NOT NULL REFERENCES review_publications(id),
  last_publication_id TEXT NOT NULL REFERENCES review_publications(id),
  first_seen_sha TEXT NOT NULL, last_seen_sha TEXT NOT NULL,
  first_seen_round INTEGER NOT NULL, last_seen_round INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','addressed','dismissed')),
  last_assessment_json TEXT, reopen_count INTEGER NOT NULL DEFAULT 0,
  last_scheduled_ms INTEGER, last_assessed_ms INTEGER,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  UNIQUE(app_id,installation_id,owner,repo,pr_number,finding_id)
);
CREATE INDEX idx_finding_rotation ON review_findings(app_id,installation_id,owner,repo,pr_number,state,last_scheduled_ms,id);

CREATE TABLE review_finding_rounds (
  id TEXT PRIMARY KEY, finding_row_id TEXT NOT NULL REFERENCES review_findings(id),
  publication_id TEXT NOT NULL REFERENCES review_publications(id),
  head_sha TEXT NOT NULL, round INTEGER NOT NULL,
  assessment_json TEXT NOT NULL, created_ms INTEGER NOT NULL,
  UNIQUE(finding_row_id,publication_id)
);

CREATE TABLE review_threads (
  id TEXT PRIMARY KEY,
  finding_row_id TEXT NOT NULL REFERENCES review_findings(id),
  publication_id TEXT NOT NULL REFERENCES review_publications(id),
  app_id TEXT NOT NULL REFERENCES github_apps(id), installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  original_sha TEXT NOT NULL, round INTEGER NOT NULL,
  intent_json TEXT NOT NULL,
  review_id INTEGER, comment_id INTEGER, thread_id TEXT,
  resolution_state TEXT NOT NULL CHECK(resolution_state IN ('pending','retry','needs-recheck','resolved','abandoned','local-error','suspended')),
  verified_json TEXT,
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  superseded_by_publication_id TEXT,
  resolved_ms INTEGER, late_change INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  UNIQUE(app_id,installation_id,comment_id)
);
CREATE INDEX idx_thread_recovery ON review_threads(resolution_state,next_attempt_ms,lease_until_ms);
```

`migrations/0179_review_publications_active_unique.sql` rebuilds `review_publications` through a lightweight `review_publications_staging` table (no PK, FK, or CHECK constraints) and creates five temporary child foreign-key indexes covering the child FK columns onto `review_publications` that lack a non-partial leading index, dropping them after the copy-back. Because D1 runs a migration file inside one transaction where `PRAGMA foreign_keys = OFF` is inert, indexing those columns keeps the `DROP TABLE` and copy-back child foreign-key checks from scanning whole child tables; existing covering indexes (such as `idx_thread_publication` and the trigger-actions UNIQUE) stay in place, and the final table constraints and indexes are unchanged.

`original_json` is the **original published finding**, not the latest title: body, original file/line range, title, class, category and fingerprint hint after the existing redaction/clamp, plus the optional original `fix` text when one was published (`StoredOriginalFinding`, omitted when absent). Recurrence does not overwrite it. Round assessments hold full validated evidence and the verified HEAD/discussion snapshot. Thread `id` is the preallocated association UUID in the journal; missing remote IDs denote a known intended association, not authority inferred from a marker. `verified_json` is non-null only for an accepted addressed assessment and contains §7.3 evidence plus §7.5 fences.

**Visibility:** the private journal is readable only by the consumer, M8 recovery and M7 publication-proof/conclusion reads. It is never joined by a reviewer-visible result API, even after apply. `listPublicationRecovery` belongs to M8 only; `readPublicationProof` may be used by consumer and M7. Result readers continue to query explicit public-result tables. This is verified with consumer-visible behavior, not a brittle source-text/exact-caller-count test. No inference that `applied_ms IS NULL` implies zero result rows: `store.put` may already have committed before a later lifecycle batch fails. Every such row still has confirmed publication proof.

`migrations/0021_review_checks.sql` defines the Check registry:

```sql
CREATE TABLE review_checks (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES github_apps(id), github_app_id INTEGER NOT NULL,
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, triggered_by TEXT NOT NULL, action TEXT NOT NULL,
  attempt_key TEXT NOT NULL, generation INTEGER NOT NULL,
  external_id TEXT NOT NULL UNIQUE, check_run_id INTEGER,
  create_state TEXT NOT NULL CHECK(create_state IN ('not-sent','sending','known','unknown')),
  holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until_ms INTEGER,
  execution_deadline_ms INTEGER NOT NULL,
  desired TEXT NOT NULL CHECK(desired IN ('in_progress','success','neutral','failure')),
  desired_title TEXT, desired_summary TEXT,
  observed TEXT NOT NULL CHECK(observed IN ('unknown','in_progress','success','neutral','failure')),
  recovery_state TEXT NOT NULL CHECK(recovery_state IN ('pending','done','remote-unconfirmed','local-error','suspended')),
  publication_id TEXT REFERENCES review_publications(id),
  -- migration 0126; the executing Review Bot, stamped once by `begin`:
  executor_bot_id TEXT REFERENCES review_bots(id),  -- nullable, unindexed
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER,
  last_error TEXT, terminal_ms INTEGER,
  -- migration 0052; the outcome is a closed enum:
  -- CHECK (terminalize_outcome IS NULL OR terminalize_outcome IN
  --        ('completed','handed-off','budget-exceeded','hook-failed','no-handle'))
  terminalize_outcome TEXT, terminalize_elapsed_ms INTEGER,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  UNIQUE(attempt_key,generation)
);
-- post-0021: migration 0056 renamed review_checks.app_id → bot_id; the
-- indexes below (0109, 0110) declare the names that rename produced.
CREATE UNIQUE INDEX idx_check_one_open ON review_checks(attempt_key) WHERE terminal_ms IS NULL;
CREATE INDEX idx_check_recovery ON review_checks(recovery_state,next_attempt_ms,lease_until_ms);
-- migration 0109; the rerequested Re-run reverse lookup:
CREATE INDEX idx_review_checks_app_run ON review_checks(github_app_id, check_run_id) WHERE check_run_id IS NOT NULL;
-- migration 0110; the supersede probe's "does this head have an in-flight attempt?" (nonterminal only):
CREATE INDEX idx_review_checks_open_head ON review_checks(bot_id, head_sha) WHERE terminal_ms IS NULL;
```

The partial unique index, not merely `(key,generation)` uniqueness, prevents simultaneous active generations. A generation, `external_id` and known remote ID are never recycled. `terminal_ms` records local completion/give-up; remote observation remains separate. Terminal history is never silently overwritten by a fresh attempt.

`terminalize_outcome` (migration `0052`) is diagnostic and says which exit the invocation took: `completed` only when the row proves a terminal send landed (`observed = desired AND desired <> 'in_progress'`), `handed-off` when the hook returned without that proof — including a fence-refused freeze and a `completeCheck` that could not confirm, both of which release the attempt to recovery — `budget-exceeded`, `hook-failed`, or `no-handle` (the begin budget expired, so the consumer never held a handle). The reconciler lane writes neither column, so a terminal row carrying no outcome is one recovery closed. `terminalize_elapsed_ms` is the consumer's wait on its hook, distinct from `terminal_ms` and from the `review.check.terminalize_timeout_ms` budget. Neither column is read by any decision.

`migrations/0149_check_recovery_owed.sql` and `migrations/0150_check_lane_rotation.sql` define the Check debt a trigger still owes and the cross-pass lane cursor:

```sql
CREATE TABLE check_recovery_owed (
  id TEXT PRIMARY KEY,
  -- NULLABLE: an accepted trigger whose checkout resolved no head still owes a
  -- visible obligation; M7 upgrades the row only from durable facts and never
  -- guesses a commit. Uniqueness is therefore the trigger, not the publication.
  publication_id TEXT REFERENCES review_publications(id),
  trigger_id TEXT NOT NULL,
  app_id TEXT NOT NULL REFERENCES github_apps(id), installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
  head_sha TEXT, triggered_by TEXT NOT NULL, action TEXT NOT NULL,
  cause TEXT NOT NULL
    CHECK (cause IN ('no-adapter','create-failed','create-uncertain','store-fault','coalesced',
                     'refused','head-unresolved','link-failed')),
  create_state TEXT NOT NULL CHECK(create_state IN ('not-sent','sending','known','unknown')),
  check_attempt_id TEXT, alert TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, resolved_ms INTEGER,
  UNIQUE (app_id, trigger_id)
);
CREATE INDEX idx_check_recovery_owed_due
  ON check_recovery_owed (resolved_ms, next_attempt_ms) WHERE resolved_ms IS NULL;

-- One row. No foreign keys: deleting an App must not reset the rotation.
CREATE TABLE check_lane_rotation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_lane TEXT NOT NULL CHECK (last_lane IN ('ordinary','owed'))
);
```

### 7.2 Lifecycle state and fair scheduling

| Current state | New observation | Result |
|---|---|---|
| open | accepted addressed evidence, no conflict | addressed; resolution eligible only with complete matching fences |
| open | non-fix dismissal | dismissed; no automatic resolution |
| open | unverifiable, omitted, invalid, incomplete or capped | open |
| addressed or dismissed | a **later confirmed publication** reports the same fingerprint | open, increment reopen_count; retain original and assessment history |
| any | same publication replay | no duplicate round, scheduling update or reopen |

The current review's same-fingerprint recurrence takes precedence over recheck closure. Supersede **all** older associations for that concern; preserve their actual resolved/unresolved remote state and never unresolve/re-resolve them. A new round may create a fresh association, which alone is eligible after a later verification. Current-round recurrence is discovered after the runner, so it cannot be privileged in a pre-run query.

**Rotation:** query RECHECKABLE rows only — `open` rows, plus `addressed` rows that still own a non-superseded association whose `resolution_state` is `pending`, `retry`, `needs-recheck` or `local-error` (a solved concern whose conversation is still open gets one more real verification round; once that association becomes `resolved`/`abandoned` the row leaves the rotation) — ordered by `COALESCE(last_scheduled_ms,created_ms), id`, LIMIT `ASSESSMENT_TARGET_CAP` (25). The rotation clock only ever HOLDS for a row the FIT could not fit (§7.3 input cap, §7.8 assignment fit): every other selected row advances `last_scheduled_ms` when the confirmed publication applies, including a sent row whose output was invalid/omitted/timed out and a row the catalog could not prove or a capture failure never offered — those cannot be re-proved by waiting at the head, and holding them would park them inside the 25-row cap forever. A fit-omitted row keeps its place, which is what makes it preferred on the next round (and the head rescue bounds it when that round reaches it); `last_assessed_ms` advances for every **attempted** row — a row the seat answered, including one whose answer the gate dropped, which is journaled `unverifiable`/`invalid-output` and enters `lifecycle.assessments` all the same — while rows never sent (catalog or size-budget exclusion, seat skip, absent document) are not attempted and leave that clock alone. The published coverage `assessed` count is narrower than the clock: it counts only rows carrying a document result, so a gate-dropped attempt moves rotation without being reported as assessed. Unselected rows do not change scheduling time and are represented by an aggregate cap count, not unbounded per-row inserts. New/reopened rows enter at current time behind already-waiting rows. There is no newest-updated or permanent never-assessed priority. For a finite stable backlog and completed rounds, every waiting row is visited within `ceil(backlog/25)` rounds; continuous unbounded arrivals or absence of new review rounds has no finite universal latency promise. Pre-publication crashes do not consume rotation. Pending confirmed journals are applied in original publication order before their scope's next lifecycle assessment; if local replay is unavailable, the normal review may publish with explicit context-unavailable coverage, but cannot close stale lifecycle state.

Fingerprint drift neither remaps a thread nor forces unverifiable. The reviewer receives the existing row's complete original concern. If it proves that concern fixed, the known association can resolve. A re-reported same concern under a changed hint, contradictory current finding or uncertain equivalence forces `unverifiable`/`identity-drift` or `conflict`, never false addressed. No fuzzy automatic alias/merge or transfer of remote thread identity.

### 7.3 Typed recheck and evidence contracts

`packages/shared/src/recheck-wire.ts` is a zero-runtime-dependency shared wire module (type-only imports permitted). `ReviewFinding` and `MstarReviewV1` below are aliases to the engine's existing envelope/finding types, not replacement schemas. `ReviewArtifactDoc` is the existing type in `src/store/artifact-store.ts`; `D1Like` is the existing store port.

```ts
export type Scope = { appId: string; installationId: number; owner: string; repo: string; prNumber: number };
export type Coverage = 'complete' | 'truncated' | 'unavailable';
export type OriginalFinding = {
  title: string; body: string; filePath: string | null;
  lineStart: number | null; lineEnd: number | null;
  mergeClass: 'must-fix' | 'should-fix' | 'may-fix' | 'nit'; category: string | null;
  fingerprintHint: string | null;
};
export type RecheckTarget = {
  rowId: string; findingId: string; original: OriginalFinding;
  firstSeenSha: string; lastAssessment: Assessment | null;
  associationIds: string[];
};
export type EvidenceSlice = {
  id: string; headSha: string; baseSha: string; path: string;
  oldPath: string | null;
  kind: 'hunk' | 'deleted-file' | 'current-head-window' | 'file-absent-at-head';
  oldStart: number; oldLines: string[]; newStart: number; newLines: string[];
  addedNewLines: number[];
  oldBlobOid: string | null; headBlobOid: string | null;
  absentAtHead: boolean; complete: boolean;
};
export const HEAD_SLICE_ID_PREFIX = 'head-ev-';
export type Evidence = {
  kind: 'current-code' | 'removed-code' | 'replaced-code';
  sliceId: string; startLine: number; endLine: number; quote: string;
  explanation: string;
};
export type Assessment = {
  rowId: string;
  disposition: 'addressed' | 'dismissed' | 'unverifiable';
  reason: 'verified-fix' | 'non-fix-dismissal' | 'conflict' | 'identity-drift' |
    'no-evidence' | 'omitted' | 'invalid-output' | 'budget' | 'context-incomplete' | 'stale-head';
  evidence: Evidence | null;
  relatedCurrentFindingIndexes: number[];
};
export type ThreadSnapshot = {
  associationId: string; threadId: string; commentId: number;
  headSha: string; digest: string; commentCount: number;
  capturedMs: number; coverage: Coverage; modelCoverage: Coverage;
};
export type Discussion = {
  items: { source: 'issue' | 'thread'; associationId: string | null;
    id: string; author: string; createdAt: string; updatedAt: string; body: string;
    /** Authenticated provenance (GraphQL `viewerDidAuthor`): this App wrote it. */
    ownAuthor: boolean }[];
  issueCoverage: Coverage; issueModelCoverage: Coverage; issueDigest: string; capturedMs: number;
  threads: ThreadSnapshot[];
};
export type RecheckInput = {
  schema: 'mstar.recheck-input/v1'; headSha: string;
  targets: RecheckTarget[]; evidence: EvidenceSlice[]; discussion: Discussion;
};
export type RecheckDoc = { schema: 'mstar.recheck/v1'; headSha: string; results: Assessment[] };
export const RECHECK_OUTPUT_PATH = '/tmp/mstar-recheck.json';
export const RECHECK_STATUS_PATH = '/tmp/mstar-recheck-status.json';
export const RECHECK_HEAD_CATALOG_PATH = '/tmp/mstar-recheck-head-slices.json';
export type RecheckHeadCatalog = {
  schema: 'mstar.recheck-head-catalog/v1';
  headSha: string;
  slices: EvidenceSlice[];
};
export const RECHECK_STATUS_REASONS = [
  'budget', 'aborted', 'all-rows-rejected', 'empty-result', 'seat-failed', 'invalid-document',
] as const;
export type RecheckStatus = {
  schema: 'mstar.recheck-status/v1'; headSha: string;
  outcome: 'ok' | 'skipped' | 'failed';
  rejected: number; rejected_row_ids: string[]; rejected_unnamed: number;
  reason: (typeof RECHECK_STATUS_REASONS)[number] | null; error: string | null;
};
export const RECHECK_MAX_TARGETS = 25;
export const ASSESSMENT_TARGET_CAP = 25;
export const RECHECK_MAX_RUNTIME_MS = 180_000; // default cap only — the runner uses the tier's clock
export const RECHECK_MIN_REMAINING_MS = 30_000;
export const RECHECK_FILE_MAX_BYTES = 262_144;
export type RecheckRowRejection = { rowId: string | null; index: number; error: string };
export function validateRecheckDoc(value: unknown, input: RecheckInput):
  | { ok: true; doc: RecheckDoc; rejected: RecheckRowRejection[] }
  | { ok: false; error: string };
```

**Trusted evidence catalog:** Worker-controlled capture, never model output, assigns slice IDs to the actual unified diff and immutable blobs for the reviewed head/base. When the diff provides no slice for a target whose `original.filePath` is non-null (for example an unchanged file, an empty diff, or an oversized hunk dropped by the per-slice bound), the Worker still forwards that target with empty diff evidence so the runner can supplement a bounded read-only slice from the checked-out HEAD worktree under `HEAD_SLICE_ID_PREFIX` (`head-ev-`): either `current-head-window` (exact contiguous HEAD lines with `addedNewLines` empty) or `file-absent-at-head` (proving the file does not exist at HEAD, allowing a blank `removed-code` quote). A target with `filePath === null` stays excluded, and any genuine diff capture failure (`overflow`, `unreadable`, or `empty` with non-empty `numstat`) prevents `recheckInput` assembly before the runner runs so rows stay `context-incomplete`. Verify fetched PR head before/after diff capture equals checkout SHA; reject changed snapshots. `current-code` cites exact contiguous new-side lines within a real hunk or `current-head-window` and byte-equal content at that SHA, and on a diff `hunk` slice the cited range must include at least one line listed in `addedNewLines` — an unchanged context line in a diff hunk proves the code is still present, not that the change fixed anything, so a presence-only citation is dropped and a real replacement belongs to `replaced-code`. `removed-code` cites exact old-side lines intersecting the original finding range, with authenticated complete tree/blob evidence that the file or relevant code was removed; `replaced-code` cites the replaced old range plus its current hunk. Deleted-file evidence uses the old path/range and a complete head tree proving absence, not changedPaths membership or an ambiguous HTTP 404. An absent file needs no fabricated positive current line. Missing blobs, truncated patches/tree, binary files, unmatched original range or unsupported structural proof produce no eligible slice. The read-only model supplies the semantic explanation tying the change to the original bug; the validator proves location/content, not mathematical correctness of that explanation.

The catalog is built with trusted git/object reads of pinned SHAs, not arbitrary model shell commands. Diff capture plus catalog is bounded to 256 KiB; at most 4 slices per target, 80 lines/8 KiB per slice. A hunk that exceeds the slice bound is split into consecutive ≤80-line windows, nearest the original concern's line first, each stating its start lines from the hunk header arithmetic, so a concern inside an oversized hunk still has local evidence. Unsupported/oversized evidence is incomplete, not silently complete. Original finding text is the existing published/clamped content, never reduced to a title. No arbitrary filesystem path interpolation; reuse ShellCommand allowlisting/base64 transport and pin object refs.

**Validation:** two levels. Document-level distrust fails the whole document: exact schema/HEAD, a strict `{schema, headSha, results}` shape, and `results` an array of at most 25 entries. Row identity is decided before any other row-level check: every row ID contained in the input targets, and no duplicate row ID — a row claiming a foreign or duplicate row ID is dropped into `rejected` alone (the first occurrence of a duplicate is kept), so the remaining rows still form the document. A row-level content fault drops only that row: an extra key — in particular a remote ID such as a thread, review or comment ID, which no output may carry — together with closed enums, disposition/reason pairing, evidence shape, optional `relatedCurrentFindingIndexes` (omission defaults to `[]`) and Addressed proof fail the row alone, so the row lands in `rejected` and the consumer surfaces it as `unverifiable/invalid-output` while the surviving rows are accepted. Addressed requires `verified-fix`, an eligible complete catalog slice, integer ordered range entirely inside the appropriate old/new hunk, quote equality after normalized comparison (CRLF/CR→LF, per-line trailing whitespace stripped, one trailing newline dropped; nonblank, 1–4096 visible chars — except `removed-code` citing a `file-absent-at-head` slice, which allows a blank quote) and nonblank explanation ≤1200 chars; every other eligibility rule is unchanged. Removed/replaced proof must intersect the original concern's old range and demonstrate the relevant structural change — on a hunk slice, EVERY non-blank normalized cited old line must be absent from the hunk's new-side line set (a per-line test, so an insertion inside the cited block cannot forge a removal, while a surviving identical context line elsewhere in the hunk does not fail a genuine replacement); renamed code alone is not proof of removal. Dismissed requires non-fix rationale (`explanation` via evidence when available, or the original discussion in input); it never resolves. `relatedCurrentFindingIndexes` are validated against the final current envelope by the consumer, not blindly trusted. Unverifiable may have no evidence. Stale documents fail closed as a whole; a row dropped on its own content or for a foreign or duplicate row ID becomes `invalid-output`, and omitted selected rows become unverifiable. Runner and Worker both validate; on summary admission (`expectation.full === null`), the Worker skips reading the HEAD-slice sidecar and runs `validateRecheckStructure` over the document the runner already validated against its trusted HEAD catalog. On the legacy full-load fallback (`expectation.full !== null`), the runner transports the exact slices produced by `supplementHeadEvidence` in `RECHECK_HEAD_CATALOG_PATH` (`mstar.recheck-head-catalog/v1`), and `readRecheckDoc` validates that sidecar fail-closed with `validateRecheckHeadCatalog` before running `validateRecheckDoc` across every row against `expectation.full.evidence` union the validated runner-emitted head slices (rejecting any forged `HEAD_SLICE_ID_PREFIX` ID absent from the catalog, with no prefix-based bypass). The final engine envelope remains the independent authority.

### 7.4 Evidence, conflict and coverage decisions

- **Addressed:** affirmative current-code fix evidence, including removed/replaced code that demonstrates the original bug impossible. Structural verification is not fingerprint-absence inference and may resolve an outdated original thread.
- **Dismissed:** non-fix scope/triage decision (for example an out-of-scope concern), distinct from a verified code fix. No automatic thread resolve, regardless of the author's request.
- **Unverifiable:** default on missing proof, true identity ambiguity, incomplete inspected context, stale snapshot, timeout, invalid document or same-round conflicting concern.
- Consumer checks same fingerprint in current findings, exact normalized original `(path,line bucket,title)` equality under a different fingerprint, and model-reported related current finding indexes. Any unresolved related concern wins over addressed. A changed fingerprint alone without a related unresolved concern is not a conflict. Ambiguous matches do not mint identity or close rows.
- Complete thread fetch is not sufficient if its body/items were truncated before the model saw them: `modelCoverage` must also be complete. Issue discussion is captured newest-first with explicit FETCH coverage (`issueCoverage`, §7.8) and a separate model-view coverage (`issueModelCoverage`) that turns `truncated` when the model caps dropped or clamped HUMAN issue items. Either an incomplete issue fetch OR an incomplete model view blocks automatic resolution for this assessment: a digest proves the comments did not change after capture, never that the model read them, so a truncated view could hide a rebuttal or a still-open concern. Reports this app published itself are excluded from the model view before the caps: the capture records `viewerDidAuthor` (authenticated provenance for the installation token) and only a body that is both own-authored and carries our own marker is dropped — the issue lane by its review/degraded marker prefix, the thread lane by the Inspector thread marker on the published line-comment root — the recheck input already carries each target's original finding text, so our own history never truncates the view that gates a resolve. A human or another App copying the marker fails the provenance half, stays visible, and any omitted human item still blocks a resolve. The published round coverage is `complete` only when both issue flags and every thread's `coverage`/`modelCoverage` are complete; no partial-context result is labelled complete.
- Every round records `{totalOpen, selected, assessed, omitted, capped, contextCoverage}` in its private payload and published coverage line. Persist per-row history only for selected rows plus actual current findings, not the unbounded backlog. `identity-drift` is a conservative ambiguity annotation, never a blanket ban on row-keyed verification.

### 7.5 Exact association, App ownership and resolution

**Opaque markers** (generated after sanitizing/clamping untrusted text):

```ts
export type LineIntent = {
  associationId: string; findingRowId: string; publicationId: string;
  scope: Scope; originalSha: string; round: number;
  path: string; line: number; lineStart?: number | null; body: string; bodySha256: string;
};
export type LineMarker = { publicationId: string; associationId: string };
export function lineMarker(marker: LineMarker): string;
export function parseLineMarker(body: string): LineMarker | null;
export type ResolveOutcome =
  | { kind: 'resolved'; threadId: string; adopted: boolean; outdated: boolean; lateChange: boolean }
  | { kind: 'needs-recheck'; reason: 'head-changed' | 'conversation-changed' | 'context-incomplete' | 'concern-unresolved' }
  | { kind: 'abandoned'; reason: 'foreign' | 'superseded' | 'identity-mismatch' }
  | { kind: 'retry'; reason: 'api' | 'lookup-incomplete' };
export type VerifiedResolution = {
  assessment: Assessment; snapshot: ThreadSnapshot;
  issueDigest: string; issueCoverage: Coverage;
};
export function discoverThread(input: {
  scope: Scope; intent: LineIntent; reviewId: number | null;
}): Promise<{ kind: 'found'; reviewId: number; commentId: number; threadId: string } |
  { kind: 'unknown' | 'ambiguous' | 'foreign' }>;
export function resolveFindingThread(input: {
  scope: Scope; associationId: string; verified: VerifiedResolution;
}): Promise<ResolveOutcome>;
```

A non-null `lineStart` publishes `start_line` + `start_side: "RIGHT"` only when both endpoints sit in one right-side hunk of the diff evidence used for qualification; any other range falls back to the single-line anchor at `line` with the body suggestion block removed, and findings not proven by a right-side hunk are excluded before `lineIntents` are staged (wire shape in [GitHub review comment mapping](../architecture/github-review-comment-mapping.md)). The full diff is preferred; on diff-capture overflow, the separately retained bounded prefix (`PreparedAttempt.lineCommentDiffPrefix`) is used instead and proves only the COMPLETE right-side hunks it contains: a hunk's range is recorded only after its header line counts are fully consumed, so an incomplete trailing hunk cut by the prefix boundary is not evidence and its findings are excluded. When diff evidence is unavailable (neither full diff nor non-empty prefix), qualification is fail-closed: `lineIntents` is empty, no line-comment API call is made, and the overall review still publishes. A mixed overflow batch stages and sends only proven intents; an all-invalid batch makes no line-comment call. Valid findings beyond the retained prefix are omitted in that round, and a residual failure on a validated batch still falls back to overall-only delivery. Line-comment send failures are classified by one shared classifier used by both the live publish phase and M8 reconcile: a completed HTTP 422 from `pulls.createReview` is GitHub's atomic validation rejection (no review was created), so it classifies `outcome = "refused"`, releases the line dispatch immediately, and terminally retires the batch (`line_unresolvable_ms` set, `line_unresolvable_reason = 'refused'`) so it leaves recovery selection with zero further discovery passes and zero resends; typed pre-send refusals (`PreparedSendRejected`, `PublicationDeadlineSpent`) remain `refused` with the intent released but are not retired; HTTP 5xx, 429, network errors, timeouts and status-less errors stay `outcome = "unknown"` with the dispatch intent retained for read-only discovery only (never a second `postLineComments`). Exact syntax: `<!-- mstar-inspector:thread:v1 publication=<uuid> association=<uuid> -->`. UUIDs use canonical lowercase UUID syntax; no fingerprint encoding, length assumption or parsing. The batch review body carries `<!-- mstar-inspector:line-batch:v1 publication=<uuid> -->`; its ID, intended bodies, paths, lines, SHA and round were durably prepared before sending. Model/user text cannot generate these markers: strip Inspector marker syntax from untrusted bodies before appending trusted markers. No legacy thread backfill.

**Discovery/adoption:** load the exact stored scope and publication payload; reject scope mismatch or unknown association before any API call. Require confirmed original primary publication, expected original line-review batch marker, original review commit SHA, App-author identity, root comment marker, exact original path plus end-line anchor, and generated-body digest. The path always matches exactly; the end-line anchor matches either the live `line` or, when GitHub re-anchored a still-valid thread to a shifted line, an `originalLine` equal to the intent; an `outdated` thread whose live line is null may match on that same original anchor. A known returned `reviewId` must match exactly. If response loss left it unknown, inspect the known PR's bounded review batches and their root comments; accept only a unique complete match to the prepared batch intent. A copied marker at another review/round/SHA, a reply containing a marker, or a generic Bot author is insufficient. Incomplete pagination or multiple candidates is unknown/ambiguous, not authority. Persist discovered review/comment/thread IDs under the association's lease before resolving. A recheck round binds an association's thread IDs before it captures that thread's discussion, and the created line review's comment IDs are read from the review's comments connection when the create response omits them. That connection returns the created comments with `line`, `original_line` and `side` all null, so each intent is mapped to its returned comment by the trusted thread marker in the comment body; the row anchor (`path` plus `line` or `original_line`) is a fallback only for a comment carrying no readable marker, and an unknown or duplicated marker never fabricates a mapping. An owned reply in somebody else's thread does not make the root ours.

**Authenticated identity:** select credentials by exact `(app_id,installation_id)` (§7.6). JWT-authenticated `GET /app` must return numeric ID equal to the row's `github_app_id` and nonblank slug. Derive the expected bot login `<authenticated slug>[bot]` — the canonical value, never derived from a response — and compare author logins against it accepting both shapes GitHub reports the same App in: REST `user.login` carries the `[bot]` suffix, GraphQL `author.login` returns the bare slug. Comparisons normalise; construction does not; a `botLogin` that is not the canonical `<slug>[bot]` fails closed. Thread ownership and review-stub identity compare that one login and still require `__typename: Bot` (REST `user.type: Bot`) beside the original publication provenance. Read-only publication discovery does not trust login text at all: the body is copyable and therefore not authorship evidence, so it proves authorship from the authenticated provenance the capture carries for this installation token (GraphQL `viewerDidAuthor` on the issue comment) together with the exact prepared body. Cache identity only per current App credential identity, not across Apps; slug disagreement fails closed. No installation-token `viewer.login` assumption.

**Capture/query contract:** first locate via `repository(owner,name).pullRequest(number).reviewThreads(first:100,after:cursor)` (max 5 pages), matching the root comment by its GraphQL `fullDatabaseId` against the stored REST comment id. Then query `node(id:threadId) { ... on PullRequestReviewThread { id isResolved isOutdated path line originalLine pullRequest { id number headRefOid repository { nameWithOwner } } comments(last:100,before:cursor) { totalCount pageInfo { hasPreviousPage startCursor } nodes { id fullDatabaseId body createdAt updatedAt author { __typename login } originalCommit { oid } pullRequestReview { id } } } } }`. `databaseId` (Int) is deprecated with removal on 2024-07-01 and is never selected; `fullDatabaseId` (BigInt, JSON string) is the supported primary-key bridge. Fetch at most 2 pages of the thread's own connection, not unrelated PR-wide review comments. Root identity is proven from the original batch/root mapping; absent root or incomplete connection blocks mutation. The query's PR identity and `headRefOid` are validated, not merely accepted from the input.

Digest = lowercase SHA-256 of UTF-8 JSON of `[threadId, rootCommentId, headSha, comments]`, with comments sorted by `(createdAt,id)` and each entry `[id,fullDatabaseId,authorType,authorLogin,createdAt,updatedAt,body]`. Use length-delimited JSON, not pipe concatenation or FNV on adversarial bodies. Hash complete raw bodies in memory before redaction; persist only the digest and redacted model-visible context. Counts/digest include deletions, edits, new replies, null/deleted authors and root text. Re-read the final page/count and PR HEAD after pagination; instability marks incomplete. There is no claim of a GitHub snapshot transaction.

**Resolve order:** acquire association lease; reload row (not superseded, finding still addressed by this exact verified publication); prove root ownership/provenance; require all recorded coverage complete; fetch current thread and issue-discussion snapshot; compare HEAD, full thread digest/count and issue digest with the snapshots actually sent to the reviewer; mismatch → needs-recheck. Never refresh the expected digest to bless new replies without model verification. Then, and only then, an already resolved thread is adopted as resolved; otherwise `isOutdated` is recorded but is **not** a veto. Immediately recheck local lease/fence, call `resolveReviewThread(input:{threadId})`, and require matching returned ID plus `isResolved === true` before storing resolved. No method accepts an arbitrary model thread ID.

**Unavoidable race:** GitHub has no conditional resolve CAS. HEAD/replies may change after the final read and before mutation. Post-read once after success; changed HEAD/digest or failed post-read is recorded as `lateChange`/unconfirmed post-observation, never claimed to cover the newer discussion. Do not automatically unresolve a human-visible thread. A lost local lease prohibits further writes/calls but cannot recall an already-sent request. This limitation applies honestly to remote Check/comment effects as well.

### 7.6 Credentials, repository scope and App lifecycle

```ts
export type TokenPurpose = 'sandbox-read' | 'review-write';
export type InstallationTokenGrant = {
  token: string; permissions: Record<string,string>;
  repositoryIds?: number[]; repositoryNames?: string[]; repositorySelection?: string;
};
export type TokenInput = { scope: Scope; purpose: TokenPurpose };
export function assertSandboxGrant(grant: InstallationTokenGrant, expectedRepo: string): void;
// ReviewCommenter.getInstallationToken(input: TokenInput): Promise<InstallationTokenGrant>
```

Retain the single `createAppAuth` construction point in `src/pipeline/comment.ts`. Mint with `auth({type:'installation',installationId,repositoryNames:[repo],permissions})`. `sandbox-read` explicitly requests `{contents:'read',metadata:'read',pull_requests:'read'}` (the last because the shipped §7.7 step-2 diff step runs `gh pr diff` with exactly this token); `review-write` explicitly requests `{contents:'write',metadata:'read',pull_requests:'write',issues:'write'}`, including `checks:'write'`. Worker `getOctokit` receives scope/purpose, explicitly mints that scoped grant through the same auth object, then creates a token-authenticated `Octokit({auth:grant.token})`; do not rely on unrestricted factory auto-auth refresh. Each operation obtains a current cached grant and a client for the exact purpose/repository. Token cache belongs to that App auth object and includes installation/repository/permissions. A token client never leaves the Worker.

The installed auth-app 8.3.1 implementation maps returned `permissions`, `repository_selection`, `repositories[].id/name` into `permissions`, `repositorySelection`, `repositoryIds/Names`. The Sandbox guard requires nonempty token, contents/metadata/pull_requests read, all other returned permission values read, `repositorySelection === 'selected'`, and exactly one returned repository name equal to the requested repository. Missing repository list/selection or a broader grant fails closed. GitHub's token-create API contract additionally guarantees requested repository/permission scoping; the code must not present the **request** as proof of the **response**. No broad mint fallback or cross-purpose cache reuse, except the one bounded retry below.

**Renamed-repository retry (review-write only).** GitHub matches `repositoryNames` EXACTLY, while the REST paths themselves follow a rename — so a persisted `scope.repo` captured before a repository rename 404s every scoped mint forever. Because persisted identity is immutable (§7.9), that row can never fix itself, and the symptom is a Check that never leaves `in_progress`. The `review-write` mint therefore retries ONCE on a 404 with the SAME installation and the SAME permission set and no `repositoryNames`; `sandbox-read` does not retry (an installation-wide grant cannot satisfy `assertSandboxGrant`, and minting one only to reject it widens a credential for nothing). The retry is safe by construction, not by assumption: every caller addresses one exact `owner/repo` per request and every Checks write is identity-fenced on the persisted row, so the wider grant cannot be aimed at another tenant's data. It also does not widen what is PROVEN — the response is still validated as above, and no row's identity is rewritten.

Routing query binds **both** durable `app_id` and `installation_id` through `app_installations` into the matching `github_apps` row; validates `github_app_id` against `GET /app`. It does not scan all active Apps and choose the only one for a repository. Account/repository metadata must agree with the requested installation before mint/use. Missing mapping, disabled/deleted App, changed identity or token denial means no GitHub mutation and a durable suspended reason. No credential substitution by another App or reinstall.

**Recovery policy:** deleted App → suspend permanently pending operator inspection; disabled App → suspend and retry eligibility on later re-enable, no mutation while disabled. Review pause/kill-switch → no new reviews, Checks, primary publications or line-comment creation. Local apply of already-confirmed publications, read-only proof discovery, previously-authorized thread-resolution retry, and terminalization of already-created Checks may continue for an otherwise active App. A paused unknown Check create may be discovered but not recreated. Re-enable allows due suspended rows to resume with the same IDs and fresh fencing; payloads are not deleted. Operator recovery is explicit row-scoped retry (§7.11), not permission to replay a review.

Delete the old `getInstallationToken(installationId)` contract and migrate consumer/test doubles and the operator smoke path. `scripts/sandbox-smoke.ts` must call the same purpose-scoped helper; `src/pipeline/smoke-entry.ts` accepts only the validated read grant. Clone credentials remain exec-scoped `GIT_CONFIG_*`/`GH_TOKEN`, never URL, `.git/config`, disk helper or prompt. Remove those env values before any model session (including the new sibling seat); preserve `withoutGitHubTokenEnv` isolation and read/grep/glob-only tools. No write token is available to trusted Sandbox exec either.

### 7.7 Publication journal, complete payload and crash recovery

```ts
export type Lease = { holder: string; epoch: number; untilMs: number };
export type PublicationProof = {
  publicationId: string; scope: Scope; headSha: string;
  kind: 'review' | 'degraded'; round: number; commentId: number;
  bodySha256: string; confirmedMs: number;
};
export type StoredOriginalFinding = OriginalFinding & { fix?: string | null };
export type LifecycleRound = {
  selectedRowIds: string[]; assessments: Assessment[];
  seen: { rowId: string; findingId: string; original: StoredOriginalFinding }[];
  resolutions: { associationId: string; verified: VerifiedResolution }[];
  coverage: { totalOpen: number; selected: number; assessed: number; omitted: number; capped: number; contextCoverage: Coverage };
};
export type PublicationPayload = {
  version: 1; scope: Scope; headSha: string; kind: 'review' | 'degraded';
  round: number; targetCommentId: number | null; body: string; bodySha256: string;
  artifact: ReviewArtifactDoc | null; lifecycle: LifecycleRound | null;
  lineIntents: LineIntent[];
};
export type PublicationRow = {
  id: string; payload: PublicationPayload; proof: PublicationProof | null;
  phase: 'prepared' | 'sending' | 'confirmed' | 'applied' | 'failed' | 'unknown' | 'superseded';
  lease: Lease | null; attempts: number; nextAttemptMs: number | null;
  recoveryState: 'pending' | 'done' | 'local-error' | 'suspended';
  // NULL publication evidence reads `unconfirmable`; a persisted proof always wins.
  evidence: 'published' | 'confirmed-absent' | 'unconfirmable';
  action: 'idle' | 'discovering' | 'ready-to-send' | 'sending' | 'applying' | 'adopted' | 'republished' | 'blocked';
  dispatchState: 'unknown' | 'zero-dispatch' | 'completed' | 'timeout' | 'possibly-sent';
};
export function stagePublication(db: D1Like, input: { id: string; payload: PublicationPayload; nowMs: number }): Promise<PublicationRow>;
export function claimPublication(db: D1Like, id: string, holder: string, nowMs: number): Promise<Lease | null>;
export function recordPublicationProof(db: D1Like, id: string, lease: Lease, proof: PublicationProof): Promise<boolean>;
export function readPublicationProof(db: D1Like, input: { scope: Scope; headSha: string; publicationId?: string }): Promise<PublicationProof | null>;
export function applyPublishedLifecycle(db: D1Like, id: string, lease: Lease, nowMs: number): Promise<boolean>;
export type PublicationOutcome = { kind: 'confirmed'; proof: PublicationProof } |
  { kind: 'failed'; reason: string } | { kind: 'unknown'; reason: string };
export function publishPrepared(input: { row: PublicationRow; lease: Lease }): Promise<PublicationOutcome>;
// Evidence-gated recovery: the ONLY writer of the quiescence fact, the
// absence certificate, and the single conditional republish authorization.
export function publicationDispatchFact(row: Pick<PublicationRow,'phase'|'dispatchState'|'dispatchEvidence'>):
  { state: PublicationRow['dispatchState']; evidence: string } | null;
export function settlePublicationDispatch(db: D1Like, id: string, lease: Lease,
  outcome: { state: PublicationRow['dispatchState']; evidence: string }, nowMs: number): Promise<boolean>;
export function recordPublicationAbsence(db: D1Like, id: string, lease: Lease,
  evidence: PublicationAbsenceEvidence, nowMs: number): Promise<boolean>;
export function claimPublicationRepublish(db: D1Like, input: { publicationId: string; holder: string; nowMs: number }): Promise<Lease | null>;
export function authorizePublicationRepublish(db: D1Like, id: string, lease: Lease,
  absenceEvidenceDigest: string, nowMs: number): Promise<Lease | null>;
export function refundRepublishAuthorization(db: D1Like, id: string, lease: Lease, reason: string, nowMs: number): Promise<boolean>;
export function rearmPublicationFromTrigger(db: D1Like, input: {
  publicationId: string; scope: Scope; triggerId: string; actor: string | null;
  nowMs: number; maxAttempts: number; cooldownMs: number;
}): Promise<PublicationTriggerRearmResult>;
export type PublicationAbsenceEvidence = {
  publicationId: string; scope: Scope; headSha: string; kind: 'review' | 'degraded';
  round: number; targetCommentId: number | null; bodySha256: string;
  observationId: string; observedMs: number;
  claimEpoch: number; actionGeneration: number;   // a certificate from another fence is stale
  appId: string; provenance: string;
  dispatch: { state: PublicationRow['dispatchState']; evidence: string };
  coverage: { pages: number; complete: boolean; finalCount: number; stable: boolean };
  targetObservation: 'absent' | 'expected-previous-target' | 'present-other' | 'inaccessible';
  candidates: { exact: number; samePublicationId: number; sameTarget: number; newerRound: number; foreignApp: number };
  evidenceDigest: string;
};
export type PublicationTriggerRearmResult =
  | { kind: 'armed'; generation: number }
  | { kind: 'coalesced'; action: PublicationRow['action']; generation: number }
  | { kind: 'deferred'; nextMs: number; reason: 'cooldown' }
  | { kind: 'refused'; reason: 'unknown-publication' | 'scope-mismatch' | 'terminal-phase' | 'suspended' | 'trigger-budget' };
```

`stagePublication` serializes the **entire** validated redacted `ReviewArtifactDoc` (including envelope, key, app/model/provider) and lifecycle/coverage/verified snapshots, final primary body, original concern records and line intents. Size ≤1 MiB UTF-8; reject oversize rather than truncate JSON or emit an unrecoverable publication. Degraded payload has `artifact:null`, `lifecycle:null`, empty line intents and the bounded final degraded body. No result row is written here. IDs for new findings/associations are preallocated in this private payload, reused on replay and become public lifecycle rows only after proof. An insert conflict with a non-terminal row returns the existing immutable payload; never overwrite a prepared/confirmed publication with a second model result. A collision with a stale terminal `failed` row supersedes it and stages a fresh prepared row (see Terminal journal collisions below).

**Terminal journal collisions.** `review_publications` is keyed by the partial unique index `idx_publication_active_key` on `(app_id, installation_id, owner, repo, pr_number, head_sha, kind)` `WHERE phase <> 'superseded'`: only explicitly `superseded` history leaves the key, so a `failed` row stays mutually exclusive at the index layer until `stagePublication` supersedes it under its guard, and multiple `superseded` rows may coexist with one non-superseded row.

1. A staging collision with a foreign row still in `phase = 'failed'` whose lease is free or expired AND whose owner attempt (`admittedAttemptId`, or `attemptId` for legacy payloads) has no open settlement handoff — no owner attempt, no handoff row, or a handoff that is settled or dead-lettered — atomically moves that historical row to the terminal `superseded` phase (`recovery_state = 'done'`, holder and lease cleared) while preserving its payload, proof, attempts and `last_error`; `stagePublication` then retries the insert and returns the new `prepared` row. The historical row is never selected by recovery, and the attempt proceeds with the fresh publication.
2. A `failed` row whose lease is live or whose owner attempt has an open settlement handoff keeps its `failed` phase (its own settlement lane still recognises it) and is returned unchanged, with no new row inserted; `idx_publication_active_key` keeps that row mutually exclusive at the DB layer. The conflicting attempt still observes a terminal phase and settles terminally — a `review.internal.unclassified` failure in `collect` — instead of remaining recovery-held: `review_failures`, the Check conclusion, handoff settlement with the `failure-row` effect, the `review_signal_outbox` failure signal (respecting `REVIEW_HALT_CODES` suppression) and teardown follow the ordinary terminal-failure path.
3. `superseded` history does not occupy the key: a fresh `prepared` row stages directly when only `superseded` rows exist for the key, and multiple `superseded` rows may coexist with one active row.
4. Every non-terminal journal (`prepared`, `sending`, `unknown`, `confirmed`, `applied`) keeps the immutable-payload fence: the existing row and its payload are never overwritten and no second publication is sent. Conflict lookup orders active rows first, then `failed`, then `superseded`, breaking ties by `created_ms DESC, id DESC`, so history never shadows the active or blocking owner; a same-id replay returns the existing row whatever its phase.

**Deterministic selection.** `readPublicationProof` prefers a non-terminal (active) row over terminal history (a same-id match first), before kind/created order, and attempt-scoped journal reads break `created_ms` ties by `id DESC`, so superseded history never shadows the active row.

**Publication identity:** `publicationId` UUID plus scope, SHA and kind uniquely identify a prepared body. Preserve the existing round marker and append `<!-- mstar-inspector:publication:v1 id=<uuid> sha=<sha> kind=<review|degraded> -->`. Calculate round/target from the authenticated App's current single comment before staging; `publishPrepared` never increments a round on retry. Before sending, read the target and require its expected previous version or an already-matching exact marker/body. A newer publication is never overwritten by an older recovery. Same-App existing marker adoption requires full author/provenance validation; foreign marker comments are not update targets.

**Gate Card V1.1 prepared body anchors.** The prepared body still opens with the round marker and carries the trusted round header directly above the publication marker. When the engine renders a Gate Card V1.1 `Score breakdown` collapsed `<details>` block (a V2 tally carries readable `confidence` or `dimensions`), `insertReportFields` advances its insertion anchor past that block so the deterministic `**What this PR does**` overview sits immediately after the breakdown's closing `</details>` and before `summary_md` or `### Findings`. Legacy V1 bodies without a breakdown remain byte-identical, and `### Findings` is never duplicated.

**Frozen consumer order:**

1. Existing App/pause/config/guard gates; acquire Sandbox with the read grant; clone and establish authoritative SHA.
2. Existing KV/D1 idempotency acks remain. Also check a journal for this exact scope/SHA before model work: an existing prepared/unknown/confirmed row hands off to recovery and ACKs without another paid review. Pending recovery is never deleted by same-SHA bot mention.
3. Read/apply confirmed pending lifecycle work in order; capture targets, immutable diff evidence and discussions. Failure produces honest context-unavailable, not false first-round closure.
4. The delivery path ATTACHED the Check when it accepted the webhook (§7.9): the same invocation claims the attempt and creates the `queued` run against the payload's head SHA on its invocation context, before the message is ever executed, and a Check failure there changes neither the `accepted` answer nor the enqueue. After authoritative SHA/dedup and before model work, the optional M7 hook then CLAIMS OR ADOPTS that fenced attempt — a released attach row with a known run id is adopted through the same conditional claim and yields a handle, so step 12 terminalizes the attached run inline; a row a live holder owns or whose intent is frozen yields no handle; failure is isolated and cannot prevent step 5. A delivery that is SKIPPED before execution — an idempotency hit, the journal hand-off, a paused App — never reaches `begin` at all, so it SETTLES its attached run `neutral` with the skip reason (§7.9) instead of leaving it to close red at the attach window; the settlement is keyed on the PAYLOAD SHA the attach used (not the checkout) and on the delivery identity the attach recorded on the row and carried on the message. An in-flight guard rejection settles only on the FINAL, terminal refusal (the retried ones settle nothing), naming the refusal and carrying the delivery identity; a retry that is later admitted still claims its own generation and run — a neutral settlement never retires the head.
5. Execute normal review and concurrent bounded recheck (§7.8). Parse-degrade is typed and ACK-based, not normal envelope persistence or a queue retry of invalid model content.
6. Apply existing redaction/clamp/cap once; compute final fingerprints; validate recheck against trusted input and final current findings; compute closure and final primary body.
7. **Stage the complete private payload before any primary GitHub mutation.** If staging fails, no publication/line comments/result writes are allowed. Retry only the bounded D1 write in this invocation (3 attempts within 5s); if unavailable, report a pre-publication pipeline failure. This cannot promise preservation before a durable write succeeds; it is not a post-publication repair claim.
8. Claim publication lease (120s, epoch-fenced), record phase `sending`, then publish the exact prepared upsert. Validate response ID/body/App marker. Immediately persist proof before KV done. If response/proof write is lost, retain prepared body and `sending`/`unknown` for read-only discovery; never claim no publication simply because the proof write failed. **Every send records its dispatch fact before any row transition** (§7.7a): a typed pre-send stop is `zero-dispatch`, a response the Worker received (any status, a 502 included) is `completed`, and every other failure is `possibly-sent`. The first send and the conditional republish use the same writer, so the original failure is exactly as recoverable as one the recovery lane produced.
9. With positive persisted proof only: `store.put(artifact)` for a normal review, then one idempotent lifecycle batch, then mark applied; degraded proof creates no normal review/lifecycle rows. KV done follows durable confirmation (it is a fast hint, not the only recovery source). Local write failures do not undo publication and do not rerun the model.
10. Post/capture intended COMMENT-only line review after the result/lifecycle apply; persist exact returned review/comment IDs. Persist intent before send, so a lost response can be discovered against §7.5. Remote line failure is explicit fallback; never fabricate mappings. Newly-created threads are not resolved using a verification performed before their conversation existed.
11. Resolve prior addressed associations with saved evidence/fences; enqueue pending/retry rows **before** inline mutation so a crash before the first attempt remains discoverable. Refresh degraded cleanup best-effort only after normal publication proof. Cleanup must not delete the only unconfirmed degraded-publication evidence.
12. M7 terminal decision reads proof and persists desired intent before its bounded remote update. ACK; Sandbox/guard cleanup remains the existing finally behavior.

**Gate credential seal:** the paid session's exact credential set is sealed onto its attempt row with AES-256-GCM before the exec, bound to the column and the attempt id as AAD, so a ciphertext copied onto another attempt's row fails the tag. That envelope is the only source the publish gate and every exact-value redaction scan; an unopenable envelope yields `unknown` rather than text nothing can prove clean. That branch always emits one `review_unresolved` warning whose `reason` is `sealed-secrets-unopenable`, and attempts the fixed-text observation only when the attempt carries no failure story yet; nothing derived from the failure's text is written. A replay or storage fault on that write can leave the observation absent while the attempt remains `unknown`. A transient read fault propagates so the step retries rather than publishing unscanned. Exact-value redaction runs before the shape pass, which would rewrite a credential's prefix and destroy the verbatim match the exact pass needs; a cause is bounded only after it, so no cut can split a credential into two unredactable halves.

**Paid-step failure classes:** classification reads five facts and nothing else — the step phase (`prepare`, `review`, `collect`, `publish`); whether that step still has a platform retry; `launchVerdict(readReviewLaunch(db, attemptId)).kind`; `PhaseFailure.runnerReturned`; and which record `phaseFailureRecord` produced, if any (`budget`, `container-lost`, `config-unresolved`, `moved-head`, `unknown`). `phaseFailureRecord` alone classifies the thrown value, and a closed `instanceof` set fixes the typed class there: `RoundBudgetSpent` / `BudgetExhaustedError` → `budget`; `ConfigUnresolvedError` → `config-unresolved`; `ContainerLostBeforePaidError` / `ContainerLostAfterClaimError` → `container-lost`; `MovedHeadError` in `prepare` → `moved-head`; `AttemptUnknownError` / `AttemptRetiredError` → `unknown`, carrying the throw site's own `code`; anything else → `null` (ordinary). That same call also copies the record's diagnostic fields — the stripped `message`, `cause`, `lastStage`, `rateLimited`, `headSha`, `runnerReturned` — without ever promoting text into a class. `settleAttemptFailure` reads that typed record and the durable rows it re-reads, never the raw error's identity, name or message (`src/pipeline/review-attempt-execution.ts`; the catch at `src/workflow/review.ts`).

**Adoption before classification.** The launch fence is read first. When the failing phase is `review`, the record's class is `failure`, the prepared handoff is available and `launchVerdict` answers `persisted`, the settlement ADOPTS the durable result instead of classifying the platform error: it resumes this attempt's already-staged prepared publication (same scope, head, kind and admitted attempt), else runs `collectAttempt` → `publishAttempt`. Adoption itself issues no paid call and writes no failure row or failed Check: its outcome is the collect/publish outcome, so a concluded publication's Check converges from it. A typed failure the adopted phases produce is handed back to the classification below; a throw from the journal resume, collection or publication answers `unknown`, which the `settle-failure` step records as owed; a persisted row whose stored execution cannot be read back makes the launch read throw and the step settles `unknown`. Only records outside that shape reach the order below. Decision record: [a settlement adopts a persisted paid result](../../../.agents/adr/implemented/architecture/2026-12-09-settlement-adopts-persisted-paid-result.md).

Three decisions are kept apart, and none implies the next:

1. **The typed record.** `phaseFailureRecord` turns the thrown value into a `PhaseFailure` or `null` (ordinary). `AttemptUnknownError` and `AttemptRetiredError` yield `class: "unknown"` carrying the throw site's own `code` and `containerStateUnknown` — a typed record, never an inference from the phase. The record is data: the phase returns it and the Workflow throws `PhaseFailed` outside the step, so it consumes no step retry. It states what the step observed; it settles nothing and proves no effect.
2. **The durable paid-state fence.** `settleAttemptFailure` reads the launch row and `runnerReturned` and computes `outcomeUnobservable` — an `unrecognised` row, or `paid-unknown` without a returned runner. A true fence answers `terminal-unknown` whatever record exists: a budget stop settled over an unobservable paid outcome is `terminal-unknown`, because the fence is tested before every class branch — only the `moved-head` skip and the sealed-set guard are tested before the fence itself. A false fence lets the record's own class branch decide.
3. **Independently guarded effects.** Each effect is its own statement with its own guard, and none authorizes another:
   - the failure row (`failureStore.record`) sets `durableOutcome`, and the two class branches treat a failed write differently: the budget branch warns `review_unresolved` and answers `unknown` on any failed insert, even with no launch row and nothing ever launched; the generic branch holds that veto only when a launch row exists — with none, it can still reach the Check conclusion, the claim stamp and the settle-once mark helper, but the mark lands only when its own required-effect guard finds a previously landed effect; where a container may exist, either branch answers `unknown` before the Check conclusion, the release and the claim stamp;
   - the launch release (`recordReviewFailureStatement`, which moves only a `launched` row) additionally requires `runnerReturned`, the proof the paid step ended;
   - the Check conclusion (`check.terminalize`) is written on the paths that reach it, never as a substitute for the failure row;
   - the claim stamp (`putAbandonClaim`) is best effort: a failed write only warns, and a replay finishes it;
   - the settle-once mark (`settleAttemptIfDischarged`) merges the effects that landed against the attempt's required set; its own write failure only warns, and a replay settles again;
   - cleanup (`cleanupAttempt`, run by the `finally` step whatever the settlement answered) destroys a container only with a retention proof, and deletes the admission row only when a retention proof exists — `retained` from a `persisted` / `paid-failed` launch row, or `no-paid-work` after its own abandon claim landed — and the settlement and teardown left no container unproven. The one exception is the originating invocation's own lost paid reply (`paidChildMayRun`): no retention proof exists there, so cleanup destroys the attempt's container outright — that destroy IS the stop proof — and deletes the row only after it resolves. `owned-by-cleanup`, `unrecognised`, `paid-unknown` reached any other way, and a claim that matched no row, prove nothing, so their explicit delete is skipped. TTL ends only the lease-based hold: a `paid-unknown` row stays counted by `PAID_STATE_UNKNOWN` past `expires_at` until the lost-reply lane settles it, and an `owned-by-cleanup` row whose abandoned launch remains activated and unrevoked without an outcome can also stay counted past `expires_at` until a later authorized release or settlement changes that state; an unproven container holds capacity and warns `sandbox_teardown_unproven`.

The classes are not peers on one list; each belongs to one stage:

- **Pre-settlement — a retry remains.** `retryable-safe` is a pre-settlement state, not a settlement class: an unclassified THROWN step failure inside `prepare`, `collect` or `publish` while that step still has retries. Nothing is settled, released or destroyed; the platform re-runs the step. A classified terminal result is never `retryable-safe` — it bypasses step retries (next stage) — and no throw inside `review` is ever `retryable-safe` (`limit: 0`).
- **Settlement — a failure has left its step.** Settlement classification runs only in `runReviewAttemptWorkflow`'s catch. A failure reaches it by one of three routes:
  - a classified terminal result: the phase returned `{ kind: "failed", failure }` as data and the Workflow threw `PhaseFailed` outside the step, so no step retry applies whatever retries remain — `config-unresolved` on the first `prepare` attempt settles at once;
  - an unclassified throw whose step retries are exhausted;
  - the zero-retry paid `review` step's failure, on its first attempt.

  For a record that did not adopt, settlement takes its answers in this order: the `moved-head` short-circuit, the sealed-set guard, the paid-state fence, and only then the record's own class. Three answers carry effects; three carry none:
  - `adopted` — the pre-classification branch above: a `review`-phase `failure` over a `persisted` fence ATTEMPTS the staged-journal resume or collect/publish. A concluded publication settles with nothing owed and its Check conclusion is the publication's own; a throw from the resume, collection or publication answers `unknown` and remains owed (`workflow_settlement_unobserved`); a typed phase failure returns to this classification. Replaying the settlement resumes the same journal and a terminal Check refuses a second conclusion.
  - `terminal-unknown` — a true fence, tested after the `moved-head` skip and the sealed-set guard: launch row `launched` with `result_outcome IS NULL` and `runnerReturned === false`, or an `unrecognised` row. It outranks every classified record: a budget stop settled over an unobservable paid outcome is still `terminal-unknown`, because `settleAttemptFailure` tests `outcomeUnobservable` before any class branch. Whichever route brought the failure to settlement, the launch row's verdict and `runnerReturned` are tested before the class branch decides.
  - `terminal-known` — a false fence and any other record: a classified terminal record (`budget`, `container-lost`, `config-unresolved`); an observed paid state (`runnerReturned === true`, or the launch row reads `persisted` or `paid-failed`); or no paid work (`never-claimed`, `never-paid`). A failure in `review` before the launch claim is `terminal-known`.
  - The answers that carry no failure row, no Check conclusion and no release: a typed `unknown` record over a false fence (classified-unknown), the `moved-head` skip, and an unopenable sealed set.

| Stage | Class | Evidence | Settlement | Capacity | How work resumes |
|---|---|---|---|---|---|
| Pre-settlement | `retryable-safe` | An unclassified THROWN step failure inside `prepare`, `collect` or `publish` while that step still has a platform retry. Never a classified terminal result (it bypasses retries); never inside `review` (`limit: 0`). | None: nothing is settled, released or destroyed. | Unchanged: the admission row and its frozen deadline stay. | The platform re-runs the step (default: 5 retries, exponential backoff from 10 s, 10-minute per-attempt timeout). After exhaustion the settlement stage classifies the same throw. |
| Settlement — adoption before the order | `adopted` | Failing phase `review`, class `failure`, prepared handoff present, launch fence `persisted`. A staged prepared publication for the same attempt is resumed, else `collectAttempt` → `publishAttempt`. | Attempts the ordinary staged-journal resume or collect/publish: no paid call is issued. A concluded publication writes no failure row or failed Check and its Check converges from it; a throwing resume/collection/publication answers `unknown` and remains owed (`workflow_settlement_unobserved`); a typed phase failure returns to the class order. | Cleanup's retention proof, as for every class. | Concluded publication: nothing owed. Unknown: the owed disposition names the selecting lane. A replay resumes the same journal; a terminal Check refuses a second conclusion. |
| Settlement — fence true, any record | `terminal-unknown` | First precedence among the class branches, after the `moved-head` skip and the sealed-set guard: launch row `launched` with `result_outcome IS NULL` and `runnerReturned === false`, or `unrecognised`. Outranks every classified record. | Before the lost-reply window: observation plus one `review_unresolved` warn; no failure row, no Check conclusion, and no release or destruction by the settlement itself. | **Held** by `PAID_STATE_UNKNOWN` past the admission lease's expiry — unless THIS invocation's review step observed the paid exec's own reply loss, in which case cleanup destroys the container and releases the row before the lane, the destroy being the stop proof. | The row becomes eligible once `now − review.lostReply.settle_ms ≥ deadline_ms` (default `900 000 ms`, range `180 000..3 600 000`). The `*/15` pass that reaches it then attempts the effects — failure row `review.paid.reply_lost`, launch row moved, inflight row expired in one batch, then the Check conclusion — and each lands only if its own write succeeds: a failed batch leaves the row pending and capacity held for the next pass, a release statement that matched no row skips the rest, and an uncomposable record or a later Check write is owed to the incomplete-settlement lane. A new attempt waits for that recovery release only when cleanup did not release; the originating invocation's lost-paid-reply cleanup has already released after a proven destroy, so a new attempt may be admitted immediately. |
| Settlement — guard before the fence | sealed set (`unknown`) | The attempt's sealed credential envelope exists but cannot be opened. | One `review_unresolved` warn always (`reason: sealed-secrets-unopenable`, `error_code` from the record), plus a fixed-text observation attempted only when no failure story exists (a replay or storage fault can leave it absent; the attempt stays `unknown`); fixed text only, nothing derived from the failure; no failure row, no Check conclusion, no release, no destruction. A transient read fault of the envelope throws instead, and the `settle-failure` step replays. | Cleanup's own proof decides: released only through a landed abandon claim, or a `persisted` / `paid-failed` row whose container is torn down, with no unproven container; otherwise the explicit delete is skipped — a `paid-unknown` row stays held by `PAID_STATE_UNKNOWN` past its `expires_at` until the lost-reply lane settles it. | The instance completes `unknown`; the lost-reply lane ends a held row. |
| Settlement — short-circuit before the fence | `moved-head` (skip) | `ctx.phase === "prepare"` only; `settleMovedHead` already wrote the `skipped` Check conclusion and the skipped row before throwing `MovedHeadError`. | Only the `skip` settle-once mark — the required set is `["skip"]`; the stage returns before the sealed-set read and the fence: no failure row, no Check conclusion, no release. | Cleanup's retention proof, as for every class. | The `successor` step records the observed head's intent, idempotently, and enqueues it; a failed send leaves it owed for the recovery pass. |
| Settlement — fence false, typed record | classified-unknown | `phaseFailureRecord` returned `class: "unknown"` (`AttemptUnknownError`, `AttemptRetiredError`) and the fence answered false: the row reads `never-claimed`, `never-paid`, `owned-by-cleanup`, `persisted` or `paid-failed`, or `paid-unknown` with `runnerReturned === true`. | Observation plus one `review_unresolved` warn; no failure row, no Check conclusion, no release, no destruction. | Cleanup's proof: released only through a landed abandon claim, or a `persisted` / `paid-failed` row whose container is torn down, with no unproven container; a `paid-unknown` row stays counted by `PAID_STATE_UNKNOWN` past its `expires_at` until the lost-reply lane settles it. An `owned-by-cleanup` row proves no retention by itself: if its abandoned launch remains activated and unrevoked without an outcome, it can still count toward capacity past `expires_at` until a later authorized release or settlement changes that state. | The instance completes `unknown`; the lost-reply lane ends only a `paid-unknown` hold. An `owned-by-cleanup` row that still counts toward capacity needs a later authorized release or settlement before a new attempt is admitted; the bot-mention path remains the user-facing retrigger. |
| Settlement — fence false, any other record | `terminal-known` | Otherwise: a classified terminal record (`budget`, `container-lost`, `config-unresolved`); an observed paid state (`runnerReturned === true`, or the launch row reads `persisted` or `paid-failed`); or no paid work (`never-claimed`, `never-paid`). Includes a failure in `review` before the launch claim. | The effects above, each under its own guard: failed-claim stamp, failure row, launch release only when `runnerReturned`, Check conclusion, settle-once mark helper. A failed failure-row write answers `unknown` when a launch row exists; with none, only the generic branch can still reach the Check conclusion and call the mark helper — the budget branch answers `unknown` before either, and the mark lands only when its own required-effect guard finds a previously landed effect. | Released by `cleanupAttempt` only through a retention proof — a landed abandon claim, or a `persisted` / `paid-failed` row whose container is torn down — with nothing left unproven; otherwise the explicit delete is skipped, and a `paid-unknown` row stays counted by `PAID_STATE_UNKNOWN` past its `expires_at` until the lost-reply lane settles it. | A new attempt through the bot-mention path. |

**Boundary diagnostics:** the paid `review` callback records `workflow_pre_return_checkpoint` — its last operation and whether it held a durable paid result — immediately before returning, and `tracedStep` records `workflow_platform_boundary_failed` when the platform rejects that completed step. Both writes are awaited so the fact survives the instance failure. A refused checkpoint does not alert by itself: it only makes a later `workflow_platform_boundary_failed` row state `checkpoint` `refused`, and when no boundary failure follows the missing checkpoint has no other record. A refused boundary write, or a refused `workflow_settlement_unobserved` write, escalates as `workflow_diagnostic_gap` on the error channel; a landed owed-settlement row whose state no automatic lane selects (`owner` `operator`) escalates as `workflow_settlement_operator_owned`. Field contracts live in [`ai-dense-review-logging.md`](../architecture/ai-dense-review-logging.md) § Event catalog.

**Step retries, exhaustion and the lost-reply timer:** `prepare`, `collect` and `publish` declare no `retries` and inherit the platform default — 5 retries, exponential backoff from 10 s, 10-minute per-attempt timeout — so their retries are finite, and they apply only to unclassified throws. `review` declares `limit: 0`; `settle-failure` `limit: 1`; `successor` and `cleanup` `limit: 0` (`src/workflow/review.ts`). A classified terminal record never consumes a retry: the phase returns it as data and the Workflow throws `PhaseFailed` outside the step. When a non-paid step's unclassified retries are exhausted the throw leaves the step and the catch settles it: `phaseFailureRecord` answers `null`, so the record is `ordinaryFailure`, and the settlement stage above classifies it from durable paid state — no paid work → `terminal-known`; unobservable paid outcome → `terminal-unknown`. An unobserved paid outcome is never retried: `retries.limit: 0` and the launch fence (`CLAIM_LAUNCH_SQL`, `src/pipeline/review-attempt.ts`) together are the at-most-once decision. The lost-reply window, `deadline_ms + review.lostReply.settle_ms`, is a recovery policy and not proof: it ends an attempt whose paid outcome stayed unobservable and releases its capacity; it never asserts that the outcome was observed, and the row it writes is `review.paid.reply_lost`. Before that boundary an unobserved paid outcome is not retried, not recorded in `review_failures`, not concluded, not released and not destroyed.

**Instance outcome:** a settlement that answers `unknown` completes the Workflow instance (`src/workflow/review.ts`) rather than failing it; `unknown` is a recorded answer, and the operator reads it on the pull-request failures surface. It is also stated as OWED: the `settle-failure` step writes `workflow_settlement_unobserved` with the launch fence, `disposition` `owed` and the lane that actually selects it — `incomplete-settlement` for a persisted row or `review.container.lost_after_claim`, `lost-reply-sweep` for `review.paid.reply_lost`, and `operator` for a payable, unreadable or `review.container.lost_before_paid` state no automatic lane selects, which is also escalated on the error channel once its row lands (a refused row escalates as `workflow_diagnostic_gap` instead). The step returns `{ settled: false, settlement: "owed" }`; a concluded settlement returns `{ settled: true, settlement: "concluded" }`. It never claims `settled: true` for an incomplete handoff.

**Step timeout:** the paid `review` step's platform timeout covers the full post-runner reserve — `max(1, runnerDeadlineMs + attemptPostRunnerReserveMs(ref.checkBudgets) − now)`, with the live `terminalizeMs` or the `CHECK_TERMINALIZE_DEFAULT` fallback — not just the post-runner read window; see [`review-budget.md`](../architecture/review-budget.md) § One absolute deadline.

**Local apply:** `store.put` keeps its existing atomic reviews/findings batch. It is a separate idempotent step, not falsely described as part of a new all-encompassing transaction. `applyPublishedLifecycle` requires proof, uses publication-ID uniqueness and a single D1 batch for upsert/reopen, selected assessment history, pending association intents and scheduling updates, then marks applied under the publication lease. Replay after `store.put` but before lifecycle apply does not duplicate findings. Publication replay never increments reopen twice. Same-scope pending confirmed journals are ordered by prepared round/created time so an older assessment cannot override a newer recurrence; if order cannot be established, retain pending and require reconciliation rather than last-writer-wins.

**Remote unknowns:** after an interrupted send, inspect the exact target comment first, else traverse the PR's bounded newest comments for the exact App-owned publication marker **and body digest**. Match → persist proof and apply the saved payload without the model. An already-newer comment is not proof of the older one. Missing/incomplete/ambiguous evidence → phase unknown; retain payload and retry reads, never issue a blind second create. A known definitive rejection before any successful/unknown send is failed, not published; a confirmed no-send prepared row can be sent by M8 recovery if still current and enabled. SHA changed before first send → superseded, no publication or closure. Failure after staging never requires paid replay; uncertain externally-overwritten/deleted effects may remain unknown for operator inspection instead of an impossible exactly-once guarantee.

**Failure matrix:**

| Boundary | Durable source | Recovery / visible outcome |
|---|---|---|
| Before staging succeeds | No publication allowed | Pre-publication failure; no fabricated proof |
| Staged, before send | Full payload, phase prepared, `zero-dispatch` | The initial send, or one conditional republish after complete absence (§7.7a) |
| Sent, response or proof persistence lost | Full payload, sending/unknown | Read-only exact-marker/body discovery; unknown if unprovable |
| Proof saved, store/apply not complete | Proof + complete payload | Idempotent store/apply; no model |
| Line create/capture interrupted | Confirmed publication + line intents | Exact batch/root discovery; unknown/ambiguous stays unmapped |
| Crash before/after resolve API | Pending association + verified snapshot | M8 retries original fences; already resolved adopted only after ownership proof |
| Same-SHA ack | Existing journal/association/check rows | Scheduled recovery remains due; no force rerun |
| Persistent API/D1 recovery failure | Retained payload/IDs + last_error | Bounded retries, explicit local-error/unknown, operator-scoped retry |

#### 7.7a Publication evidence, bounded action and the conditional republish

Three facts are kept apart, and none implies the next: the **remote publication** (`publication_evidence`), the **recovery action** (`recovery_action` + `action_generation`), and the **prior dispatch's quiescence** (`dispatch_state`). A row without `publication_evidence` reads `unconfirmable`; a persisted proof always wins over the column, so `NULL` never means "not published".

| Evidence | Written when | Permits |
|---|---|---|
| `published` | a validated response/readback persisted proof | apply; Check correction; never a send |
| `confirmed-absent` | ONE complete, stable, exact-App observation with zero exact and zero conflicting candidates, **and** a durable quiescent dispatch | one fenced republish of the stored payload |
| `unconfirmable` | everything else — API error, incomplete pagination, inaccessible ID, ambiguous/foreign candidate, proof-write failure, unknown or possibly-sent dispatch | discovery and visibility only; a send is refused |

`dispatch_state` is the sole quiescence fact, and `settlePublicationDispatch` is its only writer: `zero-dispatch` (a typed pre-send stop), `completed` (a received HTTP response; a 502 included), `timeout` (reserved for a future transport-level proof), `possibly-sent`, and the default `unknown`. Absence evidence cannot assert it — `recordPublicationAbsence` compares the certificate's dispatch state **and** evidence text verbatim against the row, and refuses `possibly-sent`, `unknown`, a prepared row that has no dispatch record, and any row whose lease moved. Absence is therefore two independent facts: the comment is not there, and nothing of ours can still be travelling.

The action begins when a due recovery row is claimed (`idle → discovering`). `discovering` observes; `ready-to-send` holds a certificate and waits for a fresh lease; `sending` is granted by `authorizePublicationRepublish`, which in the same UPDATE consumes the certificate, flips the dispatch fact to `possibly-sent` (so a crash after authorization can never re-certify the old absence), records the send authorization in its own column, and requires the row still be the same generation, still `unconfirmable`, proofless and non-terminal. The apply completion is what moves the action to its terminal success: `adopted` from the adoption candidate, `republished` from the pending send outcome. `blocked` is an exhausted or legacy-exhausted row an explicit trigger or an audited operator retry may re-arm.

The republish is the ONLY path that sends twice. It re-reads the row, reads the stored certificate digest, claims or keeps the claim, authorizes, and sends the **immutable stored payload** — same publication id, body, digest, round, target, kind and App identity — through the ordinary prepared send. It writes no new publication, no round, no model call and no usage row. A typed zero-dispatch refusal refunds the attempt to `ready-to-send`; `possibly-sent`, a response without a usable id, a proof-write rejection and any other uncertainty keep `unconfirmable` and defer to a new complete discovery. A stale, moved or unusable certificate falls back to discovery rather than stranding the row.

**Explicit user triggers.** Exactly two deliveries are explicit, and only these may re-arm a parked row: an `issue_comment` carrying a comment id, and a `check_run.rerequested` (Re-run on the Checks page) carrying the run id it asked to rerun. Both re-arm on the SAME publication: one bounded action generation under the operator's `platform.reconcile.lifecycle.trigger_max_attempts` (default 2) and `trigger_cooldown_ms` (default 300 s), never the automatic `attempts` history, never a payload/evidence rewrite, never a second publication, and — for either kind — never a model call or a usage row, because the handoff completes before the paid path. The trigger identity is stable and content-derived, not the delivery: `comment:<comment id>` for a mention, `rerun:<rerequested run id>` for a Check rerequest, so a redelivered event is the SAME trigger (its stored outcome replays) while the next generation of that run is a new one. The armed transition and its append-only `review_publication_trigger_actions` row (`armed | coalesced | deferred | refused`, with the prior evidence/state/reason) are one batch, keyed `(publication_id, trigger_id)`, so a redelivered trigger replays its stored outcome instead of acting twice. Coalescing is explicit: an action already live, or a cooldown that has not elapsed, answers without spending the budget. Re-arming grants no send authority — the ordinary absence gate still decides.

**Certified dispatch is bound to one operation.** `authorizePublicationRepublish` grants a send, and the granted operation is derived from the certificate, never chosen at send time: `targetObservation === 'absent'` → **create**, every other authoritative target shape → **update** the certificate's verified previous target. The stored grant also fixes the App identity, the exact target body digest and previous round, and the head; the sender re-reads the PR head AFTER its candidate scan and immediately before the write, and re-classifies every existing marker. Any drift — a moved head, a vanished or replaced target, a 403/404 on the certified update, a target reappearing under a certified create, a copied publication marker, a newer round, or an exact body at another comment — is `PublicationDispatchDrift`: a `PreparedSendRejected` subclass that reports whether a request was already sent, so the caller records the real dispatch fact instead of a fiction. Drift does **not** re-plan. The recovery lane catches it, refunds the attempt with `rediscover`, drops the certificate, records the real dispatch state and returns the action to `discovering`; the next send must be authorized by a fresh complete observation. Neither a certified update turns into a create nor a certified create into an update.

**A lost-response create may claim the id it left behind.** A create whose request was authorized and whose response was lost leaves a comment the certificate's target prediction did not contain. Discovery therefore treats the "one exact candidate, but not the expected target id" shape as adoptable **only** while the durable pre-send authorization stands (`send_authorized_ms IS NOT NULL`, §7.1/0151) and the certificate's operation is create; every other row keeps that shape as `target-mismatch` and adopts nothing. Adoption still requires the same exact App provenance, publication UUID marker, head, kind, round, byte-equal body and the absence of any conflicting candidate, and uniqueness is enforced before an id is claimed.

**The authorization and the adoption candidate are separate facts.** `send_authorized_ms` is written by the ONE authorizing transition and cleared only by a refund that proves nothing dispatched or by a fresh certificate; `adoption_candidate_ms` is written when discovery saw the exact publication but proof is not yet local. The apply completion lands `adopted` from the candidate and `republished` from the send outcome. Before migration `0151` `action_success` carried both, so recording the candidate destroyed the create authorization and a proof write that then failed lost the claim for good.

**The old writer cannot first-send a recovery row.** `recordPublicationAbsence` and `refundRepublishAuthorization` leave a `prepared` row in a phase the first-send path no longer owns: certification moves it to `unknown` (discovery-only), and a refund does the same before parking the action at `idle`, so a reader that predates the action columns cannot claim and publish it. The proven dispatch quiescence is written in the same statement, so the row remains re-certifiable once a new complete observation arrives.

**Operator retry is its own audited entry point.** `POST /_internal_admin/api/lifecycle/retry` (`{ scope, publicationId, reason }`) requires an authenticated platform operator; the login is the actor and a nonblank `reason` is mandatory, else `400 invalid_retry_request`. An association (thread-resolution) retry is explicitly **unsupported** on this surface (`409 retry_audit_unavailable`) because it has no operator audit trail yet. A refusal — terminal phase, live lease, suspended row, non-`blocked`/`idle` action, unknown row — answers `409 retry_refused` and changes nothing. An accepted retry is one batch: the row restarts at `discovering` with a new action generation, cleared attempts/due/error, preserved payload/proof/remote ids and epochs, and `trigger_action_armed` cleared, plus one append-only `review_publication_trigger_actions` row (`armed`, `operator-retry:<actor>:<ms>`) conditioned on this transition's own generation/stamp, so a concurrent claim writes neither the state nor a false audit row.

**Visible obligation.** An accepted trigger always ends in a Check, an already-visible publication, or durable operator-visible debt. When no Check adapter is routed, Check creation fails or is uncertain, the store faults, the trigger coalesced or was refused, the delivery records a `check_recovery_owed` row with its cause, create state, attempt link and bounded alert; M7 concludes it from the linked proof when one lands. Publication success is never reported as gate success, and failure text stays public-safe (§7.9).

**Rollout and rollback.** Additive migration first, then read compatibility, observation/adoption, conditional republish, trigger routing, fairness, and finally documentation. The shipped set is additive only and ordered: `0148` (evidence class, recovery action, dispatch fact, trigger budget and the append-only trigger audit), `0149` (owed-Check debt), `0150` (the cross-pass lane cursor) and `0151` (pre-send authorization versus adoption candidate). Every backfill is conservative — a persisted proof reads `published` and nothing else does, an exhausted legacy row starts `blocked/legacy-exhausted`, `send_authorized_ms` is reconstructed only from the states the single-column era PROVES (`action_success='republished'` with no proof and a stored certificate) while an `adopted`-without-proof row gets only `adoption_candidate_ms` and must re-earn a send right from a fresh certificate. Rollback keeps the additive data and disables the new action behavior: no column, proof, action generation or trigger-audit row is cleared, and a possibly-sent republish is never cleared — it is rediscovered and adopted.

### 7.8 Bounded discussion and model execution

**Input cap and assignment fit:** the two byte limits are one fitting budget, never an all-or-nothing gate. The wire cap is 512 KiB; the operator row `review.recheck.assignment_max_bytes` (absent-row default 65,536 B, range 8,192–262,144, read once per round; `recheckAssignmentMaxBytes` on the runner input) is what the ask is FITTED to — the assignment's own fixed prose is paid first and the document gets the remainder, so no source constant becomes a second cap. The Worker builds that document before serializing it: targets ride in rotation order up to the cap, each row carrying only the catalog slices its own finding references, and a row the budget cannot reach is never sent: it is recorded in `budgetExcluded`, accounted `budget` for the round, and is the ONLY selected-row class that holds `last_scheduled_ms` — which is what makes it preferred on the next round (no row starves), since a row the catalog could not prove, or one a capture failure never offered, keeps advancing so it rotates out of the head position. That omission is per-round, never permanent — a row too large to share a round waits, and is rescued by the head rule below once the rotation offers it first. The one exception is a budget that cannot hold even a minimal document (the head's fixed fields plus the discussion, no body and no catalog): then the round sends nothing, starts no seat, writes no failure row, and the head stays `budget` — with its clock held, like every fit-omitted row — until the operator raises `review.recheck.assignment_max_bytes` or the ask shrinks. That case is reported as ONE structured `review_recheck_no_fit` warn carrying `assignment_max_bytes`, the `required_bytes` that minimal document needs and the selected-row count — the operator's evidence that the budget, not the ask, is the binding limit. Evidence slices are dropped WHOLE before any target is, and the rotation HEAD is not dropped while its fixed fields plus the discussion leave any room: when it does not fit whole, its original body is bounded under a binary search over the serialized document's real UTF-8 bytes — beside the rows that fit when it can share the budget, alone (displacing them to a later round, where their own clocks keep them first) when it cannot — its own catalog rides as far as it fits, and the cut body carries `[... body truncated ...]`. Row id, title, file path and line anchors are unchanged, so a truncated body is still the same finding row, and a resolve still requires the same verified snapshot, coverage and digest. The discussion rides narrowed to the sent rows' associations (issue items and their coverage/digest stay), so a thread whose row was omitted is never offered for resolution. A round whose fit reaches no target at all builds no input: no seat is started, no failure row is written, the fit-omitted rows keep their clocks (the catalog- and capture-excluded ones still advance, per §7.3), and the round logs the `review_recheck_no_fit` warn above. The runner re-applies the same pure fit (`packages/shared/src/recheck-wire.ts`) as defense in depth and keeps its `skipped`/`budget` path (cause `config`, naming the bytes the target core needs) for a direct runner call no consumer fitted.

**Newest-first capture:** use `repository.pullRequest.comments(last:100,before:cursor)` for issue comments (2 pages maximum) and each known `PullRequestReviewThread.comments(last:100,before:cursor)` (2 pages). Page backward with `pageInfo.startCursor/hasPreviousPage`, starting at the newest page; sort the collected nodes chronologically only for presentation/digests. This deliberately avoids the first pages of oldest-first REST `issues.listComments`. `totalCount`, exhausted cursors and a final newest-page/count recheck distinguish complete, changing and truncated captures. At >200 issue comments or >200 replies in a target thread, coverage is explicitly truncated; newest replies are still included, but auto-resolution is blocked for the incomplete assessment. API failure is unavailable, not empty/complete.

Model context caps: 50 items, 1200 chars per item, 8000 total chars, oldest items dropped first. Any omission/body truncation changes relevant modelCoverage to truncated even if fetch completed. Per-target original concern is never silently reduced to a title, and any body the assignment fit must bound is marked truncated (above). All text is wrapped as untrusted evidence with bounded escaped metadata; neutralize delimiters/Inspector marker syntax and control characters. No thread IDs are sourced from model text. Raw complete bodies are used only in-memory for SHA-256 snapshot hashing, not logged. A block describes its exact coverage and capture time.

**Attempt budget derivation:** `src/review-budget.ts` owns the ONE attempt derivation the consumer and the Check store both bill from. An attempt's hard stop is its FROZEN absolute deadline — the first admission's entry instant `created_ms` plus the operator's end-to-end cap (`review.attempt.duration_cap_ms`, 20-minute absent-row default; Queue wait in `enqueued_ms` is excluded), recorded when the attempt is first admitted and replayed unchanged by any redelivery or recovery re-enqueue — and the paid runner's pre-runner cutoff is `deadline - reserve`, where `reserveMs` = `POST_RUNNER_READ_BUDGET_MS` (90,000ms: four post-runner bounded reads at `POST_RUNNER_READ_TIMEOUT_MS` 30,000ms occupy three windows because the recheck document and status reads share one `Promise.all`, then the report and applied-model reads each bill their own) + `INLINE_RESOLVE_BUDGET_MS` (12,000ms) + `CHECK_HOOK_TIMEOUT_MS` (2,000ms) + `GUARD_SLACK_MS` (120,000ms for the untimed worker-side tail) + the message's live `terminalizeMs` (1,000–30,000ms; 10,000ms absent-row default), so at the 20-minute default the cutoff is 975,000ms at the 1,000ms terminalize floor, 966,000ms at the 10,000ms default and 946,000ms at the 30,000ms ceiling. `RUNNER_MAX_BUDGET_MS` pins the shipped tier maximum INSIDE that worst-case cutoff — quick 480s, default 600s, deep 646s, `quick < default < deep <= cap - reserve` over the whole terminalize range — and `anchorRunnerBudget`'s single `min()` makes the table a ceiling, not a reservation: a request above the tier maximum is refused, and the effective grant shrinks to the cutoff when preparation already spent the clock. The anchored `execDeadlineMs` is the runner's absolute execution deadline and rides the input as `outerDeadlineEpochMs`; its remaining duration is what bounds the exec.

**Budget:** the runner's own wall clock is the derived tier maximum and anchored `execDeadlineMs` above — never a per-tier literal — and the two budgets stay distinct: `PR_REVIEW_TIER_BUDGETS[level].wallClockMinutes` (quick 300,000ms, default 600,000ms, deep 900,000ms) is the engine-owned SEAT soft cap the review seats run on, not the runner hard deadline the worker derives and passes in. Start recheck concurrently at the beginning of model work, with the anchored TIER's own wall clock as the cap (`PR_REVIEW_TIER_BUDGETS[level].wallClockMinutes`: quick 300,000ms, default 600,000ms, deep 900,000ms — the same clock the review seats run on, because a round re-reads up to 25 published findings), bounded by `outerDeadline-now-60,000` so the tail keeps its publication room and clamped again to `outerDeadline-now-5,000`; skip if under 30,000ms. `RECHECK_MAX_RUNTIME_MS` (180,000ms) is only the default cap of the pure function, never a ceiling. The SDK already exposes `runStructuredSubagent({outputSchema,schemaMode:'strict',maxRuntimeMs,signal,enableLsp:false,enableIrc:false})`; use its abort signal, not a Promise.race that leaves work running. When normal review finishes, await the already-running recheck on its own remaining budget (bounded by the same outer deadline, so it can never outlive the run) and publish with budget coverage; abort it only on normal-review failure or when the outer deadline leaves no room to finish. **Never start or await a fresh cap after normal review**. On normal-review failure abort recheck too. Teardown stays inside the existing outer deadline; no guard/queue budget increases.

Quick/default: a separate structured child running the yield-only `mstar-recheck-seat` agent (`tools: [yield]`, no file/shell/network tools) on the existing read-only ToolSession alongside normal seat calls, separate result slot. Deep: a dedicated read-only recheck AgentSession/ToolSession spawning `mstar-recheck-seat`, not a second prompt/subagent yield stream on the deep parent's session (its listener captures terminal yields). The runner maps real finding row IDs to short sequential keys (`r1..rN`) in the recheck seat prompt and maps them back before validation and output. Create/install the seat definitions once before concurrent work and remove them once both sessions settle; never concurrent agent-file writes/cleanup. Both sessions share only the immutable clone/evidence and remain inside the same token-removal boundary; no harness skill modifications. Recheck uses the existing review-seat model selection; engine synthesis/deep parent yield remain untouched.

```ts
export type ReviewRunResult = { envelope: MstarReviewV1; recheck: RecheckDoc | null };
// AgentRuntimeRunInput has optional recheck: RecheckInput; other fields unchanged.
// AgentRuntime.runReview(input: AgentRuntimeRunInput): Promise<ReviewRunResult>
export function recheckBudget(outerDeadlineMs: number, nowMs: number, capMs?: number): number; // 0 = skip
```

Runner stdout is the envelope JSON, or — on a wall-clock stop — the single exit-0 `mstar.review-budget-exhausted/v1` document validated by exact schema and own keys (see [`architecture/review-budget.md`](../architecture/review-budget.md)); exit codes unchanged. Optional `--recheck-out` emits the separate validated JSON file; no targets/invalid output emits no file. Worker reads it through an audited fixed-path bounded read (262144 bytes plus overflow detection), not arbitrary model file paths. Existing callers/runtime doubles unwrap `envelope`; no envelope field/category/hint overloading.

**Status document:** the seat writes `mstar.recheck-status/v1` (same 262144-byte bounded read) on every exit path — `ok` with the dropped rows (`rejected_row_ids`, sorted, and `rejected` derived from its length, so the named count and the list always agree), `skipped` when the budget left no room to start or when the runner cancelled the seat by design (`reason: aborted` — normal-review failure or an outer deadline with no room left; see §7.8), or `failed` carrying the bounded `reason`/`error` (redacted first, then 500 chars). `reason` is a closed vocabulary — `budget`, `aborted`, `all-rows-rejected`, `empty-result`, `seat-failed`, `invalid-document` — because the consumer's per-row accounting branches on those exact literals; `null` for a clean round, and an off-vocabulary value is dropped on read (never guessed into a branch). A row the gate dropped without a usable rowId cannot be named: `rejected_unnamed` counts those, and it is the only record of them once the seat has filtered its own document. A round whose document the gate accepted but with **no** surviving row reports `failed` with reason `all-rows-rejected`: it delivered nothing usable, so it must not read as clean. The same holds when the gate dropped nothing and the seat answered a non-empty target list with zero results — reason `empty-result` — so the round is attributable and its sent rows are `invalid-output` (answered badly), never `omitted` (never ran). The Worker consumes it next to the document: an absent or foreign-schema/HEAD status attributes nothing, a missing or failed document records a `review_failures` row with `stage: recheck` whose text leads with the READ cause (absent / overflow / validation) rather than the seat's clean-looking `ok: null: null`, and the status's `rejected_row_ids` is what keeps the seat's already-filtered named drops `unverifiable/invalid-output` instead of `omitted` — minus any row the surviving document actually answered, whose real assessment outranks a stale drop note. A `skipped`/`aborted` round is the exception: the runner stopped the seat, so it is neither a failure (no `review_failures` row) nor an attempted-and-bad answer — its rows stay `unverifiable/omitted` with `last_assessed_ms` untouched. Nameless drops are attributed by POSITION: the first `rejected_unnamed` rows among the sent-and-unanswered ones (in rotation order, never a catalog- or budget-excluded row) become `invalid-output`, so a runner-written drop is never mistaken for a row the seat never received.

**Refusal accounting:** a refused round writes its durable intent FIRST — the pending marker, then the duty row with its facts — before any accounting effect, and the shipped-failure row is required: an insert fault propagates so collect retries instead of settling an attempt with an incomplete ledger. One durable row per shipped round, keyed attempt+stage, so a replay or two concurrent entries cannot count the round twice.

**Tally confidence:** `tally.confidence` is an optional Scoring V2 mirror on the already-published review envelope (`{ pct: 0..100, tier: high | medium | low }`); its absence never invalidates a legacy V1 envelope. The Worker readers (`readPublicationReview`, `readInheritedReview`) expose it as `PublishedReview.confidence` with zero extra SQL, and `seatCoverage` keeps its existing transport contract unchanged.

**Seat coverage:** a delivered quick/default run carries a `coverage` block BESIDE its envelope — transport metadata, never an envelope field, because `mstar.review/v1` is closed. `seatsTotal`/`seatsCompleted` are safe-integer counts with `0 <= seatsCompleted <= seatsTotal`; `0/N` is a real delivered state (every seat was stopped but its salvaged payload still published). `stoppedReason` is the round's dominant stop class — `cap` outranks any other loss, else `failed`, else `null` — and `unreviewed` lists one `{seat, scope, reason}` per missing seat, `reason` a slug of at most 40 characters from the closed vocabulary `cap` / `failed` / `failed:<slug>` (the runner's stage-slug bound and this cap move together). Exactly two states exist: full (`null` reason, no entries) and partial (a reason, `unreviewed.length === seatsTotal - seatsCompleted`, a `cap` headline requiring at least one capped entry, a `failed` headline forbidding any). A block that types well but contradicts itself is not a runner fact: the consumer treats it as no coverage at all, and the runner refuses to publish one it produced (exit non-zero). **Absence asserts nothing** — neither success nor failure evidence: the deep tier dispatches its domain seats through the task tool and cannot observe their completion, and a round with no usable seat output is a failure through the failure path, never a partial review. One formatter renders the partial sentence for both the published body and the Check summary, normalizing repository-controlled seat names and scope paths (single-line, Inspector-marker syntax stripped, Markdown control characters backslash-escaped, the backslash first so the added escapes cannot escape each other), so the two surfaces cannot disagree; its headline names the dominant class and a per-seat suffix appears only when it adds information (a mixed round's other cause, a failure detail).

**Token-usage document:** the run's per-(provider, model) spend crosses the container boundary as `review-token-usage.json` (fixed in-image path, 64 KiB bounded read; absence means nothing attributable, and a capture fault never fails the review). It carries `{version: 1, nonce, buckets[]}`; the nonce binds it to one consumer-issued run, so a stale document a failed clear left behind is dropped by the reader instead of being read as this run's usage — the runner clears at startup, truncates a survivor it cannot unlink, and writes nothing when the clear failed, no nonce was issued, or it folded no buckets. The runner folds two DISJOINT sources: the session's own journaled entries (assistant turns plus off-transcript `model_usage` records) and the settled subagent results, whose spend is journaled only in the child's aggregate and never duplicated into the parent's entries — folding both therefore cannot double-count, while folding either alone silently drops spend. The deep remainder is `getUsageStatistics()` minus the parent's journaled buckets, because the parent's `task`-dispatched seats spend there without journaling entries or reporting a subagent result, while the separately-sessioned recheck/report seats never enter the parent's stats at all (subtracting their buckets would erase the remainder). Counts are analysis data, never a gate: an unusable entry or an unreadable accessor drops out, a non-finite provider number counts as zero while its bucket and request remain, and a usage-less turn still counts its request; `costUsd` is the SDK catalogue estimate, never invoice-grade. The store persists one attempt's buckets as ONE batch — an attempt-scoped DELETE first, then one upsert per (provider, model) — so a replay replaces its own rows instead of leaving a stale bucket, the wipe and the new rows land or roll back together, and another attempt's rows are untouched.

**Token-usage read surface:** two manager-gated reads return the same `{window_days, buckets, total, attempts, trend}` body — `GET /api/targets/:targetId/token-usage` (bound to the caller's target AND workspace, existing path and fields unchanged) and `GET /api/insights/token-usage?window=&repo=`, whose workspace scope covers the caller's live targets only so a deleted target's spend leaves the aggregate; the HTTP `repo` filter is workspace-route only (the target route stays `window`-only) and narrows both the workspace aggregate and its trend. `attempts` is `COUNT(DISTINCT attempt_id)` over the window's usage rows: attempts, not published reviews — one attempt writes one row per (provider, model), a retry is a separate attempt, and a failed, interrupted or ambiguous attempt may have no row at all. `trend` is additive: it zero-fills the full shared Insights grid (daily up to 30 days, Monday-anchored UTC weeks above, `weekBucketSql` + `dayGrid`/`weekGrid`) and unions observed bucket starts, and each point sums the token columns, `requests` and `cost_usd` plus distinct attempts in that bucket. `cost_usd` stays the SDK catalogue estimate recorded at completion, never invoice-grade: subscription, coding-plan, gateway-reported and unpriced models legitimately read `$0`, and no read reprices history.

### 7.9 App-owned Check attempt fencing and conclusions

`attempt_key = JSON.stringify([appId,installationId,owner,repo,prNumber,headSha,triggeredBy,action])` with canonical scope strings. `id` is a UUID; `external_id = 'mstar-check:v1:' + id + ':' + generation`. The UUID row binds the entire attempt identity; external IDs never get cleared/reused. GitHub's run name is `mstar-inspector review`. The Check Run carries `details_url = ${public_origin}/dashboard/${encodeURIComponent(workspaceRef)}/repos/${encodeURIComponent(targetId)}?tab=pull-requests&pr=${owner}/${repo}/${prNumber}` (no `&rerun=1`, no token, secret or execution state) only when `dashboard.public_origin` is configured, an active `review_targets` row exists for the App and repo (case-insensitive owner/repo, `deleted_at IS NULL`), and either the workspace does not enable `suppress_public_repo_badge` or the PR ledger row proves `repo_private = 1` (fail-closed: a missing, `NULL` or `0` `repo_private` omits the URL). Otherwise the `details_url` property is omitted entirely from the create payload. The resolver is D1-only with zero GitHub API calls and fails open on any lookup fault, so Check creation is never blocked.

```ts
export type CheckDesired = 'in_progress' | 'success' | 'neutral' | 'failure';
export type CheckObserved = 'unknown' | CheckDesired;
export type CheckIdentity = {
  attemptId: string; generation: number; externalId: string;
  scope: Scope; githubAppId: number; headSha: string;
};
export type CheckAttempt = {
  identity: CheckIdentity; lease: Lease | null; checkRunId: number | null;
  createState: 'not-sent' | 'sending' | 'known' | 'unknown';
  desired: CheckDesired; observed: CheckObserved;
  recoveryState: 'pending' | 'done' | 'remote-unconfirmed' | 'local-error' | 'suspended';
  executionDeadlineMs: number; attempts: number; terminalMs: number | null;
};
export type CheckRemote = {
  id: number; name: string; head_sha: string; external_id: string | null;
  app: { id: number } | null; status: string; conclusion: string | null;
};
export type CheckConclusion = { desired: Exclude<CheckDesired,'in_progress'>; title: string; summary: string };
export function claimAttempt(db: D1Like, input: {
  scope: Scope; githubAppId: number; headSha: string; triggeredBy: string; action: string;
  holder: string; nowMs: number; executionDeadlineMs: number;
  attachDeliveryId?: string;
}): Promise<{ kind: 'claimed'; attempt: CheckAttempt; lease: Lease } |
  { kind: 'busy' | 'terminal'; attempt: CheckAttempt }>;
export function claimCheckRecovery(db: D1Like, id: string, holder: string, nowMs: number): Promise<Lease | null>;
export function adoptReleasedCheckAttempt(db: D1Like, input: {
  attemptId: string; githubAppId: number; holder: string; executionDeadlineMs: number; nowMs: number;
  sameAttempt?: { attemptId: string; key: string; generation: number };
}): Promise<Lease | null>;
export function claimAttachedCheckForSettlement(db: D1Like, input: {
  scope: Scope; headSha: string; triggeredBy: string; action: string;
  attachDeliveryId?: string;
  holder: string; nowMs: number;
}): Promise<{ attempt: CheckAttempt; lease: Lease } | null>;
export const CHECK_ATTACH_WINDOW_MS = 3_600_000;
export const CHECK_ATTACH_GRACE_MS = 120_000;
export const CHECK_ATTACH_HOLDER_STALE_MS = 5_000;
export function setCheckDesired(db: D1Like, id: string, lease: Lease, conclusion: CheckConclusion, publicationId: string | null): Promise<boolean>;
export function recordCheckObservation(db: D1Like, id: string, lease: Lease, remote: CheckRemote): Promise<boolean>;
export function beginCheck(input: { identity: CheckIdentity; lease: Lease }): Promise<
  { kind: 'ready'; remote: CheckRemote } | { kind: 'unavailable'; reason: string }>;
export function adoptCheckRun(input: { identity: CheckIdentity }): Promise<
  { kind: 'found'; remote: CheckRemote } | { kind: 'absent' | 'incomplete' | 'ambiguous' }>;
export function completeCheck(input: {
  identity: CheckIdentity; lease: Lease; checkRunId: number;
  desired: CheckConclusion['desired']; updateBudgetMs?: number;
}): Promise<{ kind: 'completed'; remote: CheckRemote } | { kind: 'unavailable'; reason: string; requests: number }>;
export type ReviewGate = {
  minScore: number; passVerdicts: readonly string[];
  /** Optional confidence floor, integer 0..100; undefined or null disables it. Not persisted in Stage 3a (evaluator API/tests and future Stage 3b only). */
  minConfidence?: number | null;
};
export type PublishedReviewConfidence = { pct: number; tier: 'high' | 'medium' | 'low' };
export type PublishedReview = {
  verdict: string; scorePct: number | null;
  confidence?: PublishedReviewConfidence | null;
  seatCoverage?: ReviewCoverage | null;
};
export type ReviewGateDecision = { pass: boolean; reasons: string[]; confidenceNote: string };
export function evaluateReviewGate(gate: ReviewGate | null | undefined, review: PublishedReview | null): ReviewGateDecision;
export type CheckExecutor = { appId: string; appName: string | null; botId: string | null; botName: string | null };
export function decideConclusion(input: {
  proof: PublicationProof | null;
  outcome: 'pre-publication-failure' | 'degraded-not-posted' | 'publication-unknown' | 'expired' | 'local-error'
    | 'skipped' | 'superseded' | 'preempted' | 'budget-exhausted' | 'input-refused';
  gate: ReviewGate | null;
  review: PublishedReview | null;
  inherited?: { headSha: string; reviewedHeadSha: string };
  headSha?: string;
  supersededByHeadSha?: string | null;
  budgetExhaustion?: BudgetExhaustedOutcome;
  failureDetail?: string;
  executor: CheckExecutor | null;
}): CheckConclusion;
```

`executor` is a **required key**. A new caller must state which attempt it is describing, so forgetting the sentence is a type error rather than a silently shorter summary. `null` is the one documented absence: the attempt has no recorded executor row (a row written before `0126`, whose column is nullable), so there is no id to name and the sentence is omitted.

`neutral` stays in the persisted vocabulary (`CheckDesired`, the `review_checks` DDL CHECK), and the decision function produces it from exactly TWO branches: a free-standing `skipped` round with no inheritable head — a shape the consumer no longer requests, because EVERY `skipped` round it starts (an empty increment or a duplicate delivery that hits idempotency after the claim) passes the head whose result it inherits — and a `preempted` attempt (superseded by a newer commit before its runner finished, whose own review takes over). A readable baseline contributes its gate result (success or failure) and an unreadable one fails closed. `gate` is the App's `check_min_score` / `check_pass_verdicts` pair (engine `PR_VERDICTS` vocabulary, validated before any write), read through the App store. Stage 3a has no persisted `minConfidence` configuration: `checkGateOf` returns only `minScore` and `passVerdicts`, so the optional `minConfidence` floor on `ReviewGate` is currently an evaluator API/test input (and future Stage 3b surface), never read from the App store. `review` is read by `readPublishedReview`. When the attempt's proof carries a publication id, that id ALONE decides: `verdict`, `scorePct` and optional `confidence` come from the proof publication's `review_publications.payload_json` (`envelope.tally.scorePct`, `envelope.tally.confidence`), and an unreadable payload is UNREADABLE — never a fallback to the scope/SHA `reviews` row, which is a first-write-wins projection of the local apply with no proof identity: it can lag a confirmed publication or belong to an earlier attempt for the same head SHA, so it must never decide an attempt that published something else. Callers without a publication id read the `reviews` row by exact `(installation_id, owner, repo, pr_number, head_sha)` — the fallback for those callers only: `verdict` from the row and `scorePct` from `envelope.tally.scorePct`. A missing row, or a readable row/payload whose tally is missing, is UNREADABLE — `null`/null score, never an assumed pass. `gate` is `null` when the App's own gate configuration cannot be read (unknown App, or a stored verdict array the store rejects); that is unreadable CONFIGURATION and, like an unreadable review/tally, concludes `failure` with the approved `TERMINAL_FAILURE_TEXT["unknown-failure"]` — there is no gate-specific sentence, because the reader was never told which bar was missed.

Adapters use the existing Octokit's typed `rest.checks.create/update/get/listForRef` responses; no `Record<string,unknown>` return surface that omits App/status/conclusion evidence. `beginCheck` and `completeCheck` validate identity and current lease immediately before any send; they never mutate a caller-supplied run without its persisted ownership record.

**Claim protocol:** in one serialized D1 batch, read latest attempt logically via SQL subqueries and attempt `INSERT ... SELECT` with generation `COALESCE(MAX(generation),0)+1` **only if no nonterminal row exists for attempt_key**. The partial unique index backstops concurrent inserts. An existing nonterminal attempt returns busy regardless of its generation; expired work belongs to recovery, not a concurrent paid-review claim. Insert includes holder, epoch=1 and lease_until equal to the immutable execution deadline (the attempt's frozen absolute deadline, written by the first execution admission — see [`review-budget.md`](../architecture/review-budget.md); a row attached before that admission carries the longer provisional attach window, which adoption narrows to this instant); no unowned-row window. The claim is made at ADMISSION — after the in-flight guard accepts the message and **before** the container is acquired, the token is minted or the PR is cloned — using the delivery's head SHA (`pull_request`) or the PR head watermark (`issue_comment`); when neither is readable the claim falls back to the authoritative post-`rev-parse` SHA. A terminal successfully published attempt returns terminal/dedup — PROOF is what retires a head: `observed = 'success'` or an exact publication proof. A skip settlement's `neutral` publishes nothing and therefore never retires the head (§7.9). A normal queue retry after definitive execution failure may create N+1 with a distinct UUID/external ID; an exhausted unknown publication does not authorize a paid replay. A losing concurrent INSERT rereads the active row, not the latest MAX+1 unconditionally. A claim the authoritative checkout CONTRADICTS is resolved before any dedup or journal early exit: the contradicted attempt has its `superseded` failure frozen and its lease released (no remote send — recovery owns it), and a fresh attempt is claimed at the checked-out head, so a duplicate delivery for the new head closes only THAT attempt.

**Deadline-boundary Check begin.** A plain begin whose frozen execution deadline is spent claims nothing and returns `null`. A settlement begin holding the attempt's frozen `(attempt_key, generation)` identity reclaims that same attempt's own expired `in_progress` Check row (known run id, expired execution lease) under a fresh `settlement:*` holder without minting a new generation or moving `execution_deadline_ms`, and returns `null` deterministically when no reclaimable row exists. The read-only `expect` probe and released-row adoption never throw the claim-time deadline error at the boundary; a fresh `claimAttempt` whose execution deadline is not after the claim time still refuses with that error.

**Attach at delivery acceptance:** the run is created on the DELIVERY path, not on the execution path. Once a per-App webhook delivery is accepted, the same invocation claims the attempt (`claimAttempt`, holder `delivery:<uuid>`) and creates the `queued` run against the payload's head SHA — ORDERED BEFORE `REVIEW_QUEUE.send`, awaited for at most `CHECK_ATTACH_INLINE_BUDGET_MS` (2,500ms), so an admitted message normally finds a released row rather than racing its creator. Past that bound the enqueue proceeds and the invocation context (`ctx.waitUntil`) keeps the attach, which is never cancelled. Only the review's OWN begin promotes that run to `in_progress` — one `checks.update` carrying the review-started summary, bounded by `review.check.update_timeout_ms` (never the begin hook's 2 s, which bounds a different step), so a promotion fault is one warn and the review runs regardless; until that promotion the public surface reads `queued`, which is the truthful state for a run whose review has not started. The client is a SECOND INSTANCE built through the SAME `createReviewCommenter` factory (§7.6) — same construction point, same purpose-scoped permissions, same token cache family — so no second authentication implementation, client class or permission set exists; the delivery path does mint its own instance and token. The claim is what keeps one run per head: a duplicate delivery, a queue redelivery or a synchronize event that finds the key `busy`/`terminal` creates nothing. The attach writes `execution_deadline_ms = now + CHECK_ATTACH_WINDOW_MS` (3,600,000ms) — an ATTACH window, not an execution window: the queue may deliver minutes after the webhook, and the row must still be adoptable when it does. The row is then RELEASED: holder and lease cleared, `create_state = 'known'`, the run id persisted, `recovery_state = 'pending'` and `next_attempt_ms = now + CHECK_ATTACH_GRACE_MS` (120,000ms). The grace is a BOUND on how long an unclaimed attach row stays invisible to the recovery lane, not a delay on adoption: `adoptReleasedCheckAttempt` ignores the due time, so the admitted message still takes the row immediately, while an unclaimed row becomes due to the minute reconciler at the grace — the same lane that closes every other Check — instead of waiting out the one-hour window. A create, run-id write or release that FAILS releases the row to recovery exactly like a consumer-side failure (possibly-sent → `remote-unconfirmed`, otherwise `pending`, first backoff rung) and returns a typed `failed` result, which the delivery path logs as ONE redacted `check_attach_failed` warn; a `busy`/`terminal` skip is a legitimate no-op and logs nothing. Either way the webhook still answers `accepted` and the job is still enqueued.

**Skip settlement:** a delivery that ACKs before execution — an idempotency hit, the publication-journal hand-off, a paused App — never reaches `begin`, so its attached run has nobody to terminalize it and the recovery lane would keep deferring it for want of a proof until the attach window expired: a red Check on a commit that was never reviewed (RL-10). An in-flight guard rejection settles only on the FINAL, terminal refusal: each earlier rung of the cap-only retry ladder (`CAP_RETRY_DELAYS_SECONDS`: 15 s → 30 s → 60 s → 120 s → 240 s, the same five rungs for every level and for cap backpressure, storage errors and legacy `pr-held` refusals whose holder carries no newer generation) is retried and settles nothing, because a duplicate delivery shares the `attempt_key` and must never close the live review's own run `neutral` (a premature pass). A delivery carrying a newer `generation` never waits on that ladder: it takes the PR's `review_inflight` row over from the older generation, with `review.preemption.drain_cushion` extra workspace slots while the preempted attempt drains; a delivery whose generation is older than the holder's acks as `superseded` with no retry. A retried refusal DOES relabel that run: its summary says it is queued behind the review in flight for this pull request and names the head holding the slot, while the status stays `queued` — the relabel only rewrites the summary, because nothing is known about the commit yet and the run already says its review has not started. That relabel is ONE `checks.update` and never rejects: its whole step — the settings read, the store write and the send — is bounded, the first by the knob's documented default and the rest by `review.check.update_timeout_ms`, because it runs BEFORE the delayed retry is scheduled and some bounded wait, not the platform's kill, must always end it. The terminal refusal is the real drop — the message will never run — so its released attach row is settled `neutral` with the refusal named (`review admission refused: <kind>`). A benign same-sha `pr-held` duplicate returns before the drop record and settles nothing either, and because a neutral settlement does not retire the head, a retry that is later admitted still claims a fresh generation and mints its own run. The skip therefore SETTLES the run. The settlement identity is the PAYLOAD's head SHA — the one the delivery attached with — never the authoritative checkout SHA: after a force push the checkout names a commit with no attach row, so settling on it would be a silent no-op while the stale run waited out its window (the dedup KEYS still use the checkout SHA). Its other half is the DELIVERY identity: the attach claims under `delivery:<attachDeliveryId>` and records that id on the row (`review_checks.attach_delivery_id`), and the enqueued message carries it (the queue carries the id only, never credentials), so a settlement can tell this delivery's own row from another delivery's row for the same key — before and after the release. `claimAttachedCheckForSettlement` takes the delivery's own attach row — its `attempt_key`, `terminal_ms IS NULL`, `create_state = 'known'` with a run id, `desired = 'in_progress'`, and either held by THIS delivery's own attach holder (`holder = delivery:<attachDeliveryId>`, ANY age) or RELEASED (holder and lease both NULL) **and created by it** (`attach_delivery_id = <attachDeliveryId>`) — with the same fenced one-statement claim as adoption (epoch bump, `lease_until_ms = now + CHECK_LEASE_MS`). The execution window may already be closed: the claim writes only the holder, epoch and lease fields and never assigns `execution_deadline_ms`, so the frozen instant stays byte-identical. The identity, not a staleness window, is what separates the cases: a fresh `delivery:*` holder may be this delivery's own attach (which has already created the run and only needs to finish releasing) — settled without waiting — or ANOTHER delivery's run, which shares the same `attempt_key` and must never be closed `neutral` (a premature pass). The CREATOR COLUMN is what makes the budget-expiry arm recoverable: when the attach outlives the inline budget the message is enqueued before the row is released, so no holder names the creator by the time a skip settles — the row records it at claim time (`claimAttempt`). A consumer holder, another delivery's holder, a frozen intent and a terminal row are never taken; a row nobody releases stays with the grace/deadline lane, and a delivery whose attach found the key owned created no row, so its settlements are no-ops by the predicate itself; the lifecycle then writes the conclusion DIRECTLY: `neutral`, titled `mstar-inspector review`, summarised with the skip reason, followed by the one bounded `checks.update` and the observation. It never routes through `decideConclusion`, whose "no proof ⇒ failure" rule is right for an EXECUTED attempt and wrong for a delivery that was never going to run. Two settlement modes: when the App's Checks surface is already at hand (the idempotency hit, the journal hand-off, the guard rejection, a superseded delivery) the lifecycle sends that one update itself; when it is NOT — the paused gate forbids any credential work (lock L4), so no commenter exists — the settlement is STORE-ONLY: the same fenced claim freezes the `neutral` intent and gives the lease back, which makes the row immediately due (a frozen intent needs no due time and owes no publication proof), and the minute reconciler performs the single remote update on its next tick. No commenter, token or GitHub call is made on the skip path in either mode. A live consumer holder, a frozen intent and a terminal row are never taken; a duplicate skip is a no-op; a fault is one warn and never changes the ACK or the return. A neutral settlement does NOT retire the head: it published nothing, so the claim gate blocks only a PROVEN outcome (a `success` observation or an exact proof), and a retried or resumed delivery claims a NEW generation with a fresh row and run id — the remote surface then shows the newest run, which is the honest one.

**Adoption of a released attach row:** the consumer's `begin` keeps its own `claimAttempt`; when that answers `busy` and the active row is RELEASED — no holder, `desired = 'in_progress'`, `create_state = 'known'` with a run id, and a window still open — it is taken over by ONE conditional UPDATE that repeats exactly those predicates, bumps `lease_epoch` and NARROWS `execution_deadline_ms` to the adopting attempt's frozen deadline. The handle carries that lease, so step 12 terminalizes the attached run inline instead of leaving it to recovery. The SAME statement takes a row still held by a STALLED DELIVERY holder — `holder` starting with `delivery:`, lease live, nothing written for `CHECK_ATTACH_HOLDER_STALE_MS` (5,000ms) — which is the overlap the ordering cannot remove when the inline budget expired. Seconds, not minutes, because the delivery holder only mints one token, creates one run and writes two rows; a CONSUMER holder is never taken this way by a delivery or by any OTHER attempt, its silence being the model running. **Deterministic consumer holder and same-attempt resumption:** the consumer's `begin` claim uses the deterministic holder `consumer:attempt:<reviewAttemptId>` whenever the invocation carries a review attempt identity, keeping the random `consumer:<uuid>` fallback only for callers without one. When an isolate is recycled, the SAME attempt resumes settlement with its frozen `AttemptIdentity` (`attempt_key` + `generation` from `readAttemptIdentity`); if its `begin` answers `busy`, `adoptReleasedCheckAttempt` may take the row ONLY when every one of these holds at once: the row is nonterminal with `recovery_state IN ('pending','remote-unconfirmed')`, `desired = 'in_progress'`, `create_state = 'known'`, `check_run_id IS NOT NULL`, `github_app_id` matches, `execution_deadline_ms > nowMs`, and the live lease (`lease_until_ms > nowMs`) is held by `holder = 'consumer:attempt:' || <sameAttemptId>` whose `attempt_key` and `generation` match the frozen identity. ONE conditional UPDATE performs that adoption, bumps `lease_epoch` — fencing every late write from the pre-recycle epoch — refreshes `lease_until_ms` and narrows `execution_deadline_ms` to the adopting attempt's frozen deadline; the resumed handle then terminalizes the run inline instead of leaving it to recovery. A duplicate delivery or a DIFFERENT attempt carries a different `attemptId` or a mismatched frozen `attempt_key`/`generation`, matches no arm and is strictly refused (`null`), leaving the row's holder and epoch untouched; an omitted `sameAttempt` keeps only the two pre-existing arms, so a live `consumer:attempt:<other>` row is never adopted. A row a live consumer holder owns from another attempt, a row without a proven run id, a terminal row and a row whose terminal intent is already frozen are never adopted — a duplicate delivery still answers "no handle". Fencing is unchanged: the epoch bump refuses every late write from the attach's own holder, so no second lock exists. If the first adoption refuses because the row is still under a `delivery:*` holder (the attach is mid-flight), `begin` retries the SAME adoption ONCE after `CHECK_ATTACH_OVERLAP_RETRY_MS` (250ms), staying inside its 2 s budget; a consumer holder or a frozen intent is never retried. If the consumer's `begin` budget elapses while this adoption write is in flight, the lease it just took is released through the same give-up path as the claimed branch (`no-handle` recorded, first backoff rung) instead of being returned to a promise nobody awaits.

All local updates require `(id,holder,lease_epoch,lease_until_ms > now)`; remote sends require the same check. The one exception is the owed-handoff own-lease release (§7.11.2): it clears `holder` and `lease_until_ms` without a lease triple because `noteCheckOwed` may run with no lease handle. Its authority is identity-bound — the caller's frozen `review_launches` identity via `holder = 'consumer:attempt:' || <attemptId>` plus `check_key`/`check_generation`, only for that same attempt's nonterminal `desired = 'in_progress'` row — and it never touches another holder, a delivery lease, a frozen intent or a terminal row; every other lease-clearing write stays lease-triple fenced. Recovery claims expired/released leases with a single conditional UPDATE that increments epoch; it never acquires a live holder. Execution deadline is never extended by bookkeeping. Recovery lease is 120,000ms and does not modify execution_deadline. A settlement claim never assigns `execution_deadline_ms`; its `lease_until_ms = now + CHECK_LEASE_MS` is the whole write authority. A stop past that frozen instant takes the claim through it, whatever the failure class: the row the delivery attached when nothing was claimed yet, or — on the exact `(holder, lease_epoch, lease_until_ms)` triple of a claim whose lease IS that instant — the attempt's own spent claim, exchanged for the settlement lease that freezes and sends this attempt's own conclusion. A send GitHub proves completed ends the lease with the terminal mark, so a concluded row carries no owner. Release after a terminal-intent API failure allows due recovery without waiting for the old execution deadline. Active normal invocation, stale catch and old reconciler cannot change a newer lease's D1 state. Check unavailability does not abort the review, and duplicate Check ownership alone is not authority to publish twice; the private publication identity handles publication replay.

**Create/adopt:** persist create_state=sending before create, with the already-persisted external ID. On known response validate name, SHA, external ID and `app.id === githubAppId`, then attach ID under lease. Response loss sets unknown; first adopt using `listForRef({owner,repo,ref:headSha,check_name:CHECK_NAME,app_id:githubAppId,filter:'all',per_page:100,page})`, max 2 pages. Still verify each candidate's App ID, SHA, exact external ID/name; never infer ownership from PR association or name alone. Multiple/incomplete candidates remain unknown. A known terminal remote ID is retained, never cleared to create a lookalike. If create was possibly sent but no match is observable, do not blindly create again: read-only recovery/inspection is honest about external non-idempotency. A definitive no-send/rejection can retry create only while allowed; paused recovery cannot create a new Check. The API additionally caps `listForRef` results to the 1000 most recent check suites on a reference; when that bound (or the 2-page bound) is hit without an exact match, the result is incomplete/unknown, never absence.

**Concluded runs:** a terminal update this lane already dispatched is READ BACK, never re-sent and never charged while its reply may still arrive. A run concluded by any lane with text this row's intent does not match is never rewritten — the local attempt ladder records the fact instead — and the §7.9a correction is the sole exception, where the concluded run carries this row's own unconfirmed outcome and the proof's conclusion must reach it.

**Desired versus observed:** save immutable terminal intent (conclusion/title/summary and publication proof link) **before** update. Mark observed only when the response (or a subsequent GET) has matching identity, status=completed and the intended conclusion. `unavailable` changes recovery status/error/backoff only, never observed or desired. Terminal intent is monotonic except that newly discovered positive publication proof may correct a previously unknown failure into the proof-and-gate-derived conclusion (`success` or `failure`) on the **same owned run**; record that correction, do not create another run. Check request failure is not execution failure.

| Persisted proof / execution knowledge | Desired conclusion | Frozen truthful summary |
|---|---|---|
| Confirmed normal publication and the applied review MEETS the App gate (verdict on the passing list, not vetoed by the Override Invariant, score ≥ floor, and any enabled confidence floor met) | success | `Review gate met for <sha7> (round N): verdict "<v>", score <s> (floor <min>; allowed: <list>)<confidence note>. Executed by review bot "<bot>"; published as GitHub App "<app>".` |
| Confirmed normal publication and the applied review misses the gate | failure | `Review gate missed for <sha7>: verdict "<v>", score <s> (floor <min>; allowed: <list>)<confidence note>. Executed by review bot "<bot>"; published as GitHub App "<app>".` |
| The `<confidence note>` slot: `, confidence <pct>% (<tier>)` for any V2 review with a valid readable confidence (even when `minConfidence` is disabled), or the minConfidence missing/below/invalid note | — | Absent for legacy reviews with no readable confidence and no floor; omitted/truncated inside the 2,000-char summary budget before the seat line gives way. |
| Confirmed normal publication and the App's gate configuration is unreadable (`gate` is `null`) | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]` — the approved wording, exactly as any other unreadable-evidence failure (there is no gate-specific sentence). |
| Confirmed normal publication and the review row or its tally is unreadable | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]` — same approved wording; no floor or allowed list is printed, because none was readable. |
| Confirmed degraded publication | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`. |
| Definitive failure before any publication send | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`, optionally followed by `Recorded: <bounded detail>` when the settlement handed in its already-redacted `failureDetail`; the detail annotates and never replaces the approved sentence. |
| Deterministic input refusal: the adoption input exceeds the platform admission ceiling, or the material together with the provider configuration the Worker preparation carries exceeds that ceiling (`review.input.oversized`) | failure | `TERMINAL_FAILURE_TEXT["input-refused"]`, with NO detail appended — a refusal before any paid step carries its measurements in the operator diagnostics, never on the public Check. The failure summary names BOTH causes (the platform limit and the combined material-plus-configuration preparation bound), not only the artifact limit. |
| Post-charge decision drift: the provider settings resolved for the paid step are not — or cannot be verified as — the ones the attempt's admission was charged with (`review.input.config_changed`) | failure | The generic pre-publication Check text; the failure summary states the attempt was already charged and that nothing FURTHER was charged — it never claims "nothing was charged", and it does not assert a change when the settings merely cannot be verified. |
| Definitive degraded send rejection and no earlier unknown send | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`. |
| Any publication send with unconfirmed result, or expired attempt without proof | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`; the `unconfirmed` text (`CHECK_SUMMARIES.unconfirmed`) is the fallback for a row whose desired intent was already frozen. |
| Recovery exhausted | Preserve proof-derived desired; if none, failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`; the frozen `CHECK_SUMMARIES.unconfirmed` text is the fallback when no proof-derived intent exists. |
| Early claim contradicted by the authoritative checkout (a newer commit) | failure | `Review attempt was superseded by a newer commit; no review was published for <sha7>.` |
| Attempt superseded by a newer commit before its runner finished (coordinator generation fence) | neutral | `CHECK_SUMMARIES.preempted(sha7, latest7)` |
| Empty increment whose reviewed baseline is readable | the baseline head's gate result (success or failure) | `No new changes at <sha7> (since <base7>); the review gate result of <base7> is inherited: …` / `… the review gate of <base7> was missed: …` |
| Empty increment whose reviewed baseline has no readable `reviews` row | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]` — the increment fails closed with the approved wording, never an invented inheritance sentence. |
| Empty increment whose baseline review is readable but the App's gate configuration is unreadable | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`. |
| Empty increment whose baseline review carries no readable score | failure | `TERMINAL_FAILURE_TEXT["unknown-failure"]`. |
| Duplicate delivery that hits idempotency after the admission claim | the reviewed head's OWN gate result (inherited exactly like an empty increment; an unreadable baseline fails closed) | `No new changes since the reviewed head <sha7>; its own gate result is inherited: …` — the SAME head is subject and baseline, so the wording names it once; the missed variant follows the same shape, an unreadable baseline is `TERMINAL_FAILURE_TEXT["unknown-failure"]` |
| Post-claim ACK with a publication journal row for the same head (recovery already owns the review) | no terminal conclusion from the consumer — the attempt is RELEASED to recovery (`remote-unconfirmed`, first backoff rung). Recovery then waits on the NEWEST hand-off row for that head: while THAT row has no readable proof (`prepared`/`sending`/`unknown`, or `confirmed` whose proof is not applied yet) it DEFERS each pass (no send, no attempt spent, the first backoff rung) — an older row's proof never ends a newer row's wait — and, because the handed-over attempt never linked a publication of its own, concludes the unconfirmed failure once `execution_deadline_ms` has passed | nothing beyond the unconfirmed fallback is frozen before the deadline, and no other generation's proof can decide this attempt |
| Paused/guard-held/idempotent ACK **before** the claim | no Check | No remote or attempt row |

**Publication recovery and the Check.** A journal-handoff ACK (§7.7 step 2) still concludes nothing itself. An explicit trigger — a mention or a Check rerequest (§7.7a) — re-arms the bounded action on the same publication; the moment that publication's proof lands, the linked Check is corrected on its own owned run (§7.9a), and a republish is a publication event, never a second Check. A rerequest of an already-reviewed head that has NO publication journal keeps the cheap skip (its attached run settles `skipped`) so no sandbox or model path is paid. When this delivery cannot itself give the user a truthful Check — no routed adapter, a failed or uncertain create, a store fault, a coalesced or refused trigger, an unresolved head or a faulted link — the delivery records a `check_recovery_owed` row naming the cause and create state, and M7 concludes it from the linked proof (§7.11.2a). Silent acceptance is forbidden: every accepted trigger ends in a Check, an already-visible publication, or durable debt.

**Gate decision matrix (`evaluateReviewGate`, unconditional).** A review passes only when its verdict is on `passVerdicts` (subject to the Override Invariant: `needs fixes`, `blocked` and `incomplete` never pass regardless of `passVerdicts`), `verdict !== incomplete`, `scorePct` is a readable integer `>= minScore`, and the optional confidence floor is satisfied:
- `minConfidence` absent or `null` — disabled (legacy behavior): a missing `tally.confidence` does not fail the gate; a readable confidence is still reported in the summary note.
- `minConfidence = 0` — enabled: any readable confidence `pct` (including `0`) passes; a missing or malformed confidence fails closed.
- `minConfidence > 0` — enabled: requires a readable `confidence.pct >= minConfidence`; missing, non-integer, out-of-range or tier-incoherent confidence fails closed with a note naming the floor.
- Invalid runtime `minConfidence` (non-integer or outside `0..100`) fails closed.
The decision's `confidenceNote` is a bounded ASCII note (`<= 45` chars) explaining the confidence outcome (`", confidence 90% (high)"`, `", confidence missing (min 70)"`, `", confidence 69% (medium) below min 70"`, or `", invalid minConfidence gate"`); it is empty for a legacy review with no readable confidence and no floor.

**Summary budget.** `SUMMARY_MAX_CHARS = 2_000`. Verdict-bearing summaries allocate in strict priority order: fixed facts + `executorLine` (always preserved, sentence last) > `seatLine` > `confidenceNote`. The confidence note is truncated/omitted before the seat coverage line gives way, and the executor sentence always remains the final text within the cap. Legacy summaries without a `confidenceNote` stay byte-identical.

Titles/summaries are redacted and bounded; summary ≤2000 chars, error ≤300. A summary either REPORTS A VERDICT or EXPLAINS WHY THERE IS NONE, and the executor sentence follows that split exactly.

**Verdict-bearing — always closes with the sentence:** the gate-met and gate-missed summaries, and their inherited-review variants (an empty increment's baseline result, a duplicate delivery's own-head result). The success/failure summary also names the verdict, score, floor and allowed verdicts, so a red Check says what bar was missed. The sentence names the executing Review Bot AND the publishing GitHub App — two names, because a Bot name alone does not say which GitHub identity published, and a rerun of one head under a different Bot may use a different model chain or sandbox image. It is omitted in exactly one case: `executor: null`, an attempt with no recorded executor row, where there is no id to name. Partial seat coverage (§7.8's formatter) is appended BETWEEN the verdict facts and that sentence, so the sentence stays the summary's final text: `<gate verdict line> <coverage line><executor sentence>`. With no coverage line the summary is the frozen template unchanged, and with `executor: null` the coverage line simply ends it. `begin` records the executing Bot's id on the check row (first write wins), so the recovery lane composes the same sentence with no job payload; each name is redacted and flattened with the other summaries, and a name that cannot be resolved prints the id the caller already holds. A row that carries NO executor id (written before `0126`) is the `executor: null` case: nothing is invented in its place, so the sentence is absent rather than saying `"unknown"`.

**Cause-bearing — deliberately omits the sentence, and must:** it reports why no verdict exists, not a verdict a Bot produced. The classes are the frozen terminal failures (`TERMINAL_FAILURE_TEXT`: `paused`, `unknown-failure`, `cap-stop`, `input-refused`), the `budget-exhausted` summary, the skip texts (`skipped`, `skippedByDelivery`, `superseded`), and `unconfirmed`. Their wording is fixed text or the trusted formatter, so appending a Bot name would assert an executor that produced no conclusion. The gate and the applied review are read cold at decision time (App store + `reviews` by **exact App/scope/SHA**); the Check lane reads the proof of the publication THIS attempt linked in `publication_id` — another generation's proof for the same exact App/scope/SHA proves nothing about this attempt — while the store's exact scope/SHA read keeps preferring a normal proof over a degraded one. Prepared payload is never publication proof.

**Two lease lifetimes and the takeover evidence.** An attempt holds two independent leases, and neither is evidence for the other. The EXECUTION lease is the attempt row's own `(holder, lease_epoch, lease_until_ms)`: the claim fixes the lease window, and no renewal path exists — a lapsed window is re-acquired only by `claimCheckRecovery` claiming an attempt that is still eligible and due (expiry alone is not eligibility), and that claim moves the epoch. The one same-attempt exception is resumption, not renewal: a recycled invocation of the SAME review attempt re-adopts its own live `consumer:attempt:<reviewAttemptId>` row under its frozen `attempt_key`/`generation` and bumps `lease_epoch`, fencing the pre-recycle writer (§7.9). The PUBLICATION lease is a separate `(attempt_id, action_key)` row with the fixed 120,000ms window, non-renewable, taken only around one bounded GitHub action — a send or the recovery of an already-issued request — and released at settlement or handoff; `send` and `recover` claim the SAME key, so no mode bypasses a live holder. Reusing another attempt's PR lock and capacity slot is a successor transition and is subject to §7.9a: **binding** — the row's own `attempt_id`, never "the latest row for this PR"; **evidence** — an observation from that attempt's own sandbox that no container is running (its id is per attempt), because a lapsed lease, a Workflow wait or elapsed time only proves that nobody has written recently; **guarded commit and use** — the acquisition repeats `expires_at <= now`, the unaccounted-paid-state rule and `attempt_id = <the attempt whose stop was observed>` inside the ONE conditional write, so a probe taken for one attempt can never replace another. A request that may already have reached GitHub is not cancelled by any fence: the recovery reconciles the exact target by readback (adopt-before-create, fetch-before-update) under a fresh claim and sends only when no matching effect is observable.

### 7.9a Evidence-coupled transitions

A durable record may prove an outcome, close an obligation, or authorize a side effect only if it passes all three checks below. State the exact fact the reader relies on, then trace every path that writes or preserves the claim, including retries, recovery, and backfill.

1. **Binding.** Bind the claim and its evidence to the same subject, generation, and operation. Use the identity fixed when the work was admitted or staged; a newer record or a matching head alone is not a substitute.
2. **Evidence.** Name the source and the condition that establishes the claim. A local transition can prove its own effect; a remote outcome requires a validated response or readback for the exact target and outcome. Intent, dispatch, timeout, and lease expiry do not prove completion. A missing observation proves absence only if an enforced invariant rules the event out.
3. **Guarded commit and use.** Every writer must enforce the binding and evidence at the transition that sets the claim and commits the evidence or its durable reference with it. For claims of authority, competing paths must contend on the same conditional transition and use its committed result, not the result of a later lookup. Recheck mutable conditions at the point of use, including immediately before a remote send. If the evidence is missing, ambiguous, or stale for this claim, retain the uncertainty or refuse the action; do not advance the claim.

**Falsification test:** Reject the claim if any path can commit the same claim-bearing record while the asserted fact is false or has not been established.

In the [publication journal](#77-publication-journal-complete-payload-and-crash-recovery), the staged body is intent; only a response or readback matching the App, publication marker, and exact body supports confirmation and local apply. In [Check intent versus observation](#79-app-owned-check-attempt-fencing-and-conclusions), frozen intent does not confirm completion; only matching evidence for the owned run and intended conclusion advances the observed state.

**Observed absence is two facts, not one.** "The comment is not there" and "nothing of ours can still be travelling" are independent: a complete, stable, exact-App enumeration with zero exact and zero conflicting candidates is one; the row's DURABLE dispatch quiescence is the other. A 502, a lost response, a timeout, a lease expiry or a local `failed`/`local-error` proves neither on its own, and a certificate may not assert the quiescence it depends on — the store compares it verbatim against the row's stored fact and the certificate is pinned to the action generation and epoch that observed it. The single send authority is one statement that consumes that certificate and, in the same write, records that a send is now possibly in flight, so a crash after authorization can never re-use the old absence.

**Limits.** This rule decides whether evidence supports a claim, not which obligations or precedence policy to choose, whether missing evidence will ever arrive, or how the remote service orders requests already sent. Transformed-output confidentiality (`I-000666`) is out of scope: proof of which attempt produced an output does not prove that the output is safe to disclose.

**Late correction.** A terminal Check marked unconfirmed is correctable once its LINKED publication carries a proof the reader would accept, no newer open generation supersedes the row and the App pair is usable; that one predicate is the reopen transition's own guard and the reconciler's ordering class, so a link the reader would reject is never ordered as if it could be corrected. The reconciler partitions its batch around it — correctable marks first, then due rows, then everything else — so a mark that cannot be corrected costs a read and never displaces work that can. The mark itself is retained indefinitely: nothing observable ever proves a publication will not confirm, so a time bound there would make a late confirmation unable to correct the record.

#### 7.9b Per-PR coordinator and detached paid runner

`PrReviewCoordinator` (`src/pipeline/pr-coordinator.ts`) is a SQLite-backed Durable Object bound as `PR_COORDINATOR`, addressed by `(installation_id, owner, repo, pr_number)` through `coordinatorName` (owner/repo folded to lower case), and added by `wrangler.jsonc` migration tag `v3`. The binding is optional in fetch-path unit tests: without it `handleReviewJob` keeps the direct `REVIEW_QUEUE.send` path.

- **Storage-only ingest.** `ingestPush` loads the PR state, increments the generation, stores the latest payload and arms `task:debounce`, answering `{ generation, preempting }`; no D1, GitHub or queue call runs on that path. One `alarm()` multiplexes the stored task schedule — `debounce`, `preempt`, `watchdog:<attemptId>`, `progress:<attemptId>` and `drain:<attemptId>` — and every mutation batch re-arms the alarm to the earliest due task. A first push with no active attempt enqueues immediately; rapid pushes while an attempt is active coalesce into one enqueue of the latest head after `review.multi_push.rapid_push_debounce_ms` under the configured `review.multi_push.strategy`.
- **Detached paid exec.** `SandboxV1.runDetached` opens the paid exec and returns `{ kind: "started", pid }`; the drain runs under `ctx.waitUntil` and sends `RUNNER_SETTLED_EVENT` (`runner-settled`) to the attempt's Workflow instance when the streams settle. `takeRun` hands the drained `MarkedRun` back once and then answers `absent`; the Workflow falls back to the existing evidence lane (`recoverPaidRun`) when the event or the drained run is lost. `container.signal(...)`, `container.monitor(...)` and `instance.terminate()` are never called.
- **Workflow steps.** `runReviewAttemptWorkflow` (`src/workflow/review.ts`) runs `prepare`, `launch-runner`, `wait-runner` (`step.waitForEvent("wait-runner", { type: RUNNER_SETTLED_EVENT })`), `settle-runner`, `generation-fence`, `collect`, `publish`, `settle-failure` and `cleanup`; a new generation is enqueued before the preempt task runs, so the fence and escape paths order as described here.
- **Fence before kill.** The preempt task calls `preemptAttempt` (`src/pipeline/preempt.ts`), whose only production caller is `PrReviewCoordinator`; `settlePreemptedAttempt` (`src/pipeline/preempted-settlement.ts`) writes the failure row, the `launched` → `failed` transition and the attributable token usage in one D1 batch. The older attempt then wakes with `outcome: "preempted"` (or is refused by the `generation-fence` step's `isCurrent` answer), publishes nothing, writes `review.superseded.preempted`, closes its Check `neutral` through `CHECK_SUMMARIES.preempted` and cleans up. A liveness watchdog probes the active attempt's process every `review.liveness.heartbeat_timeout_ms` through `observeProcess`; a `lastOutputAtMs` older than the timeout arms the same preempt task with `reason: "watchdog"`, which settles `review.runner.unresponsive` (not a halt code, so the sweep counts it). An `exited` or `lost` observation re-sends `runner-settled`; `unavailable` re-arms once more; a null `lastOutputAtMs` never preempts. Check progress is PATCHed at most once per `review.check.progress_interval_ms`.
- **Generation-based admission.** Capacity backpressure is `system-cap` and `workspace-cap`; the cap-only ladder also covers storage errors and legacy `pr-held` refusals. `CAP_RETRY_DELAYS_SECONDS` is the one five-rung schedule (`15 s → 30 s → 60 s → 120 s → 240 s`) for every level; `max_retries: 5` and `QUEUE_MAX_ATTEMPTS = 6` are unchanged. A message carrying a newer `generation` takes the PR's `review_inflight` row over from an older generation — the workspace cap is widened by `review.preemption.drain_cushion` extra slots while the preempted attempt drains — and a stale generation acks `superseded` with no retry. A legacy message with no generation keeps the stop-proof succession path.
- **Enqueue handoff.** `handleReviewJob` hands every accepted job to `PR_COORDINATOR.ingestPush` when the binding exists and returns; the `webhook_enqueued` event carries `coordinator_generation` on that path and no generation on the legacy queue-send path. Explicit intents (`@mention` and `check_run.rerequested`) arrive as `kind: "explicit"`: the live `head.sha` is resolved inside the alarm, the generation is bumped and the debounce is zero.
- **Deletion.** The coordinator's storage is one pull request's generation, latest payload, active attempt and task schedule; it is deleted on `pull_request.closed` once the active attempt has finished.

### 7.10 Closure and consumer Check handoff

`buildReviewBody` accepts optional closure; final assembled body passes the existing size limit. The closure block is a COLLAPSED `<details>` section placed AFTER `### Findings` (its summary carries the "Revalidated findings" title), so an expanded table never pushes the current findings down; a zero-finding envelope adds the empty `### Findings` heading first, keeping the same order. Show ≤25 selected prior rows plus coverage/overflow count; columns are finding, disposition, evidence and thread. A pending resolve renders not-yet-resolved, not a prediction. Remote outcomes discovered after primary publication appear in the next round's single upsert; no second closure-only upsert. Superseded old thread state never stands in for the new occurrence.

**Agent Fix Prompt.** `buildReviewBody` and `buildPreparedReviewBody` accept an optional fix-prompt context — PR metadata (`owner`, `repo`, `prNumber`, `headSha`) plus optional `includeNit` and `secretValues` — which production passes from the publication call site; the prepared builder derives the prompt budget from the already-reserved round header and markers. Actionable findings are ordered strictly `must-fix` → `should-fix` → `may-fix` with the input order preserved within each class; `nit` findings are excluded unless `includeNit` is true, and zero actionable findings omit the section (`null`). Each numbered item states `[merge_class]`, the file location (`file_path`, `:line_start`, or `:line_start-line_end` when present), the finding title and a concise body excerpt, and the prompt ends with: "Fix the root cause of each item, add or update targeted regression tests, and run relevant checks without weakening existing assertions." All untrusted finding text passes `redactSecrets`, exact `secretValues` scrubbing and `stripInspectorMarkerSyntax` before composition; host-authored PR metadata is exact-secret scrubbed and marker-stripped without shape redaction, since a 40-character head SHA matches the bare-hex pattern. The Markdown code fence length scales dynamically (`Math.max(3, maxBacktickRun + 1)`) so nested backticks cannot break the fence.

The section is a promoted collapsible `<details><summary>📋 Fix prompt for AI coding agents (N items)</summary>` fold rendered directly below the `**What this PR does**: <overview>` report line (after the linked-issue AC blocks), followed by the single-line action bar (`[Open in Dashboard & mark feedback](...) · [Rerun review](...)`, `buildActionBarLine`), and omitted when no promptable findings exist. `insertReportFields` places those sections after the verdict head, metadata line, `incomplete` facts, tally table and (when rendered) the collapsed Gate Card V1.1 `Score breakdown`, and before `summary_md` or `### Findings`; a legacy V1 body without a breakdown places them right after the tally table. The prompt header carries the 7-character head SHA and prefers the concise `finding.fix` root-cause fix; `maxChars` is a strict budget: lowest-priority tail items are dropped first, then the surviving first item's body excerpt is truncated, and the section is omitted when even the truncated prompt cannot fit, so the assembled comment never exceeds GitHub's 65,536-character cap. Inspector machine markers (`review:v1` round marker, `publication:v1` marker) stay outside and untouched; `parseReviewRound`, `parsePublicationMarker`, `findReviewComment` and revalidation parsing are unchanged. The separate PR detail action bar's `Copy Fix Prompt` drawer is owned by [dashboard SPA root](dashboard-spa-root.md).

The following optional ProcessDeps seam separates lifecycle work from Check hooks. An absent dependency produces **no Checks**, while the M8 behavior remains fully operational. It does not claim the entire changed M8 pipeline is byte-identical to pre-M8.

```ts
export type CheckHandle = { attemptId: string; scope: Scope; githubAppId: number; headSha: string; lease: Lease };
export type CheckLifecycleHooks = {
  begin(input: { scope: Scope; githubAppId: number; headSha: string; triggeredBy: string; action: string; executionDeadlineMs: number }): Promise<CheckHandle | null>;
  terminalize(input: { handle: CheckHandle; publicationId: string | null;
    outcome: 'pre-publication-failure' | 'degraded-not-posted' | 'publication-unknown' | 'expired' | 'local-error' | 'skipped' | 'superseded' }): Promise<void>;
  /**
   * Give-up handoff: freeze a terminal intent only where none is frozen yet
   * (`superseded` when the checkout contradicted the claim, otherwise the
   * generic unconfirmed failure) and release the attempt to recovery without a
   * remote request. Resolves `true` only when the RELEASE write changed the
   * row; `false` means a live fence recovery already claimed (or the lease
   * expired), so a caller about to claim again does not take a second
   * ownership. A store fault rejects.
   */
  abandonTerminalize?(input: { handle: CheckHandle; reason: string; outcome?: 'superseded' }): Promise<boolean>;
};
```

The seam uses only §7.7 types (`Scope`, `Lease`), without importing §7.9 types. The Check implementation maps these fields onto its own `CheckIdentity`/`CheckAttempt` rows. Hook exceptions/timeouts are caught by the consumer; the handle is invocation-local, not ambient mutable singleton state. The begin hook has ≤2 requests / 2 seconds of consumer wait. The terminalize hook runs after the review reaches a terminal outcome — a pre-publication failure included: it sends at most one `checks.update` and waits inline at most the configured `review.check.terminalize_timeout_ms` (operator range 1 000–30 000 ms, absent-row default 10 000 ms), and its promise is handed to the invocation context so an overrun still finishes out of band. The single terminal send is itself bounded by `review.check.update_timeout_ms` (operator range 500–15 000 ms, absent-row default 5 000 ms), and a save is refused unless the terminalize wait exceeds that send bound. The READ applies the same cross-field rule to the EFFECTIVE pair: a stored pair that violates it answers the documented defaults with `degraded: true` and one `review_check_budgets_degraded` warn, and when only one row is stored the absent side is adjusted to the nearest value that preserves the invariant — the stored budget is never discarded and the consumer never waits less than the send it handed off. Both are read once per message from `review_runtime_settings`; no source constant is the live value. A successful publication is why the hook sits outside the publication critical path, not a precondition for running it. No publication path waits for hook retries; durable recovery owns longer adoption work. A same-SHA ignored job may signal recovery but never creates a new Check or discards existing pending work.

**Give-up releases the lease.** When that terminalize wait elapses, the hook throws, the checkout contradicts the claimed head, or a publication-journal hand-off supersedes the review, the consumer calls `abandonTerminalize` instead of leaving the attempt on a live lease nothing will follow up on. A frozen terminal intent is NEVER replaced: the fallback `failure/unconfirmed` (or, for a contradicted claim, the `superseded` failure) is written only while the row still wants `in_progress`, and that condition is part of the UPDATE predicate — so a terminalize that froze proof-derived text concurrently keeps both its conclusion and its exact summary. The lease is then released under the same `(id, holder, lease_epoch, lease_until_ms > now)` fence with `recovery_state='remote-unconfirmed'` and the first 60 s backoff rung, on BOTH branches. A handoff that FAILS (a store fault on either write) is reported to the caller: for a contradicted claim the consumer then reviews the checked-out commit with NO Check rather than claiming a second attempt whose predecessor may still hold its lease. It sends no remote request, and a lease recovery has already claimed refuses every one of its writes — a second call is a silent no-op. What follows is recovery, not a guarantee: the row is due after that first backoff rung and the minute cron picks it up on its next tick, so a give-up normally terminalizes about one to two minutes later — not at the next quarter hour after the immutable execution deadline. That bound describes a give-up only. An invocation that never reaches the hook at all — killed at the queue wall clock, or one whose begin handle never arrived — is not a give-up: it leaves the lease to run its full 900 s window and recovery closes the run after the execution deadline. That "no handle" shape is now the exception rather than the norm: the delivery path attaches the run BEFORE the enqueue and the begin hook adopts it (§7.9), so the ordinary review holds a handle and step 12 closes the run seconds after the verdict instead of through the recovery lane. The inline close therefore rests on two bounded conditions: the row is RELEASED before admission — what the ordering provides — or, when the attach outlived its inline budget, the begin hook takes over a stalled delivery holder past `CHECK_ATTACH_HOLDER_STALE_MS`. When neither holds (a fresh delivery holder at begin time, or a begin budget that elapses during the adoption itself), the review runs without a handle and recovery owns the close. `terminalize_outcome` (migration `0052`) records which exit the invocation took, and §7.1 defines each value. The two-minute bound above describes a released lease: a row recovery takes over because the invocation never reached the hook at all closes at the execution deadline instead. The contradicted-claim hand-off records no outcome — it releases through `abandonTerminalize` without reaching the hook — so an absent value proves neither case on its own. A release that came from a publication-journal hand-off is WAITED OUT rather than concluded: before terminalizing a `proof === null` attempt, the recovery lane asks whether the exact App/scope/SHA still owns an in-flight journal (`prepared`/`sending`/`unknown`) and, if so and the execution deadline is still ahead, gives the claim back with no send and no attempt spent so the next tick can re-check. The proof is never guaranteed to arrive — once `execution_deadline_ms` passes the lane stops waiting and the unconfirmed failure becomes terminal. Every give-up is diagnosable: structured `check_terminalize_budget_exceeded`, `check_terminalize_failed`, `check_abandon_released` (the fenced release changed the row), `check_abandon_not_owned` (it changed nothing — recovery already owns the attempt, its lease expired, or it already ended; a legitimate no-op, not a fault) and `check_abandon_failed` (the hand-off itself faulted on a store error) lines carry `attempt_id` and the reason. The handoff never delays the review: its promise goes to the invocation context when one exists, and is awaited inline (two fenced writes: the intent and the release) only when it does not. **No exit after the claim returns without one of the two:** every post-claim ACK either terminalizes the run with a conclusion it can justify or releases it with `abandonTerminalize`. A bare ACK would leave the attempt on the visitor's execution lease for the full 15-minute window and then close red on a commit that was never reviewed — the journal hand-off above is therefore a release, never a terminal `skipped`/`neutral`.

**Admission backoff.** A delivery the in-flight guard refuses is retried on the cap-only ladder `CAP_RETRY_DELAYS_SECONDS`: 15 s → 30 s → 60 s → 120 s → 240 s for every level, applied to cap backpressure (`system-cap`, `workspace-cap`), storage errors and legacy `pr-held` refusals whose holder carries no newer generation. No rung may outlive the lock it waits on — every entry stays below every level's guard TTL floor (`reviewGuardTtlSeconds`: quick 2412 s / default 2532 s / deep 2578 s). A generation-carrying delivery does not wait on that ladder: a newer `generation` takes the `review_inflight` row over from an older generation, and a delivery whose generation is older than the holder's acks `superseded` with no retry. An attempt whose frozen deadline needs a longer guard (an operator cap above the floor) widens the row, and there the last retry is ack-recorded as held rather than reclaiming it — never a second execution. The tail is deliberately short: the lock is released when the live review finishes, so an unlucky attempt waits at most one rung (240 s); a newer generation replaces the holder instead of waiting. A delivery still refused after the last rung is the terminal drop above, and the queue's retry budget covers one delivery per rung plus that ack.

### 7.11 Independent bounded recovery

`triggers.crons` holds TWO expressions, declared in the top-level Worker **and** in every named environment (triggers are not inherited): `*/15 * * * *` composes `runSweep` → `reconcileReviewLifecycle` (M8), each caught independently, and `* * * * *` runs `reconcileReviewChecks` alone — the Check lane's own cadence and its ONLY driver (both expressions fire on `:00`/`:15`/`:30`/`:45`, so running it in the quarter-hour branch too would duplicate the pass — including its suspension and backoff writes — for no extra coverage). A released attempt is due only after its first 60 s backoff rung, so the minute cron normally picks it up on the next tick: about one to two minutes from release, plus the terminal call itself, instead of the next quarter hour after its execution deadline. `scheduled` routes by `controller.cron`, and every stage keeps its own try/catch, so one expression's failure can never break the other. Both reconcilers are idempotent, so the quarter-hour minute that also runs the Check lane costs one no-op pass. `src/worker/sweep.ts` remains read-only. `ScheduledEnv` includes the App-decryption secret binding; no new dashboard surface.

#### 7.11.1 M8 publication and thread recovery

```ts
export type LifecycleReconcileSummary = { examined: number; applied: number; resolved: number; unknown: number; suspended: number; errors: number };
export function reconcileReviewLifecycle(env: ScheduledEnv, deps?: { now?: () => number }): Promise<LifecycleReconcileSummary>;
export function listPublicationRecovery(db: D1Like, nowMs: number, limit: number): Promise<PublicationRow[]>;
export function listResolutionRecovery(db: D1Like, nowMs: number, limit: number): Promise<{ associationId: string; scope: Scope }[]>;
export function retryLifecycleWork(db: D1Like, input: {
  scope: Scope; publicationId?: string; associationId?: string; nowMs: number;
  /** Required for a publication retry: the audited operator and its written reason. */
  operator?: { actor: string; reason: string };
}): Promise<boolean>;
```

Publication selection: recovery pending, due `(next_attempt_ms IS NULL OR next_attempt_ms<=now)`, lease null/expired, attempts<5; order by next due/created/id, LIMIT 10. Prepared older than 60s can be sent after a conditional lease claim; sending/unknown is discovered read-only and — only under §7.7a's absence certificate and dispatch quiescence — may be republished exactly once under the same publication identity; confirmed/applied-with-pending-line-intents is replayed from its complete payload. Every pass first re-reads the row under the action fence, so the selector's snapshot is a candidate, never send authority, and a certificate older than `PUBLICATION_ABSENCE_MAX_AGE_MS` (60 s) authorizes nothing.

Terminal `failed` and `superseded` rows are never selected: a stale terminal `failed` row whose owner attempt has no open settlement handoff is superseded when a later attempt stages for the same scope/head/kind, and that later attempt stages and publishes a fresh `prepared` row; a `failed` row with a live lease or open settlement handoff keeps its phase and the colliding attempt settles terminally (see §7.7 and Settlement completion).

**Action, trigger and debt.** The recovery lane owns one bounded action per publication (`recovery_action`, `action_generation`) and one terminal success committed with the proof (the candidate/authorization columns of §7.7a, landed as `action_success`). It never stages a second payload, never increments a round, never calls the model and never writes usage. Only the two explicit deliveries of §7.7a — a mention with a comment id, or a Check rerequest with its rerun run id — may re-arm an exhausted/blocked row onto the SAME publication, under `platform.reconcile.lifecycle.trigger_max_attempts` (default 2) and `trigger_cooldown_ms` (default 300 s) — separate from the automatic `attempts` history — and each attempt appends one idempotent `review_publication_trigger_actions` row keyed by the stable trigger identity. The two lanes never borrow each other's counters: the trigger lane settles against `trigger_attempts`/`trigger_max_attempts` and parks a spent trigger at `blocked` (re-armable), while the automatic lane settles against `attempts` and keeps `local-error`. Automatic recovery and operator `retryLifecycleWork` remain distinct audited entry points with the same evidence gate. When a Check cannot be created or owned, the owed-Check row makes the obligation durable and operator-visible rather than silent.

**Compatibility.** Legacy rows migrate conservatively: a persisted proof reads `published`, every other row `unconfirmable`, and an exhausted (`local-error`) row is `blocked/legacy-exhausted` — never `confirmed-absent`. Rollback disables the action behavior and keeps every additive column, proof, generation and trigger-audit row; a possibly-sent republish is never cleared, it is rediscovered and adopted. No `store.put` from assessments-only data and no reconstruction from prose comments. After proof, local apply may proceed even if GitHub is unavailable. Suspended rows are checked for exact-App re-enable before returning to pending. Never send a stale initial publication over a newer round.

Thread selection: `(resolution_state IN ('pending','retry')) AND verified_json IS NOT NULL AND superseded_by_publication_id IS NULL AND due AND lease-null-or-expired AND attempts<5`, LIMIT 10, oldest due/id. This includes a crash **before the first resolve**, not just failed rows. Acquire lease/epoch; re-read finding state and stored verified snapshot; run §7.5 without replacing expected fences. HEAD/conversation mismatch → needs-recheck (next real review, no blind retry at a new snapshot); foreign/superseded → abandoned; API failure → retry; confirmed → resolved. A current round supplies fresh verified_json and resets attempts only for a genuinely new assessment, never for bookkeeping.

Backoff after an actual failed recovery attempt: 1,2,4,8,16 minutes; at 5 failures → local-error/unknown retained with structured warning containing App/scope/work ID and reason, no payload/secret. Needs-recheck retains the old concern as open for scheduling when closure proof is invalidated before remote resolution. A resolved remote thread is never silently re-opened merely due to a post-read race; record lateChange instead.

**Late observation:** a phase that records its cause AFTER this pass settled the attempt is repaired once, in place and attempt-keyed. Idempotence is content, never a clock: only a row carrying the reconciler's own fallback shape is selected, a row already carrying the observation leaves the lane for good, and a row any other producer wrote is never touched. A fault leaves the row selected for the next pass and is logged.

Budgets: ≤15 GitHub requests per thread operation (lookup pages + two conversation snapshots + issue fence + mutate/post-observe), ≤80 requests/45s for the whole M8 run; each request ≤5s and additionally capped by remaining run deadline. Publication lane gets at most half the run budget before the thread lane; unfinished pagination persists cursor work or remains due with no mutation, and budget exhaustion is not a failed attempt. Local apply batches ≤25 row transitions each; a larger payload is resumed idempotently with applied-publication/association IDs, never marks complete early. Do not claim every remote thread must close during persistent API failure.

`retryLifecycleWork` is an operator-only store helper reached by `POST /_internal_admin/api/lifecycle/retry` (§7.7a): require exactly one work ID and matching complete scope, no live lease, and — for a publication — a nonblank `operator: { actor, reason }`, because an unaudited reset would be indistinguishable from an automatic claim. It resets attempts/due/error state and the action to `discovering` under a new generation while retaining payload, proof, remote IDs, verified snapshot, epochs and terminal history, and it writes its own append-only audit row in the same batch. It cannot waive ownership/HEAD/conversation gates, and an association retry is refused on this surface until it has an audit trail of its own. A new bot mention remains no-force; the cron and this explicit recovery path never rerun the paid review.

**Line-batch recovery.** Applied publications with uncaptured line intents are selected only while `line_unresolvable_ms IS NULL`. A line-comment batch whose `postLineComments` was deterministically refused with HTTP 422 is terminally retired (`line_unresolvable_ms` set, `line_unresolvable_reason = 'refused'`); it leaves the recovery selection for good — no discovery pass and no resend follow. An ambiguous send failure (5xx/network/timeout/429/status-less) keeps `outcome = "unknown"`, retains the recorded dispatch intent, and the next pass runs only read-only `recoverLineComments` discovery, never a second `postLineComments`.

#### 7.11.2 M7 Check recovery

```ts
export type CheckReconcileSummary = { examined: number; completed: number; unconfirmed: number; suspended: number; gaveUp: number; errors: number; deferred: number };
export function reconcileReviewChecks(env: ScheduledEnv, deps?: { now?: () => number }): Promise<CheckReconcileSummary>;
export function retryCheckRecovery(db: D1Like, input: { scope: Scope; attemptId: string; nowMs: number }): Promise<boolean>;
```

Candidate predicate (bind one nowMs; maxAttempts=5, limit=25):

```sql
SELECT * FROM review_checks
WHERE terminal_ms IS NULL
  AND recovery_state IN ('pending','remote-unconfirmed')
  AND attempts < ?
  AND (next_attempt_ms IS NULL OR next_attempt_ms <= ?)
  AND (lease_until_ms IS NULL OR lease_until_ms <= ?
       OR (desired <> 'in_progress' AND holder IS NOT NULL AND updated_ms <= ?))
  AND (desired <> 'in_progress' OR execution_deadline_ms <= ?
       OR (recovery_state IN ('pending','remote-unconfirmed') AND next_attempt_ms <= ?))
ORDER BY COALESCE(next_attempt_ms,created_ms),id
LIMIT ?;
```

An attempt still wanting `in_progress` that was never RELEASED carries no `next_attempt_ms`, and only its execution deadline makes it due. A released attempt (an abandoned hook, a failed send) records the first backoff rung as its own due time, so it is due there — before the deadline — because the publication proof it was released for may already be persisted. An ATTACH row that nobody adopted (§7.9) is a RELEASED attempt with a GRACE due time: it still wants `in_progress`, and its `CHECK_ATTACH_GRACE_MS` (120,000ms) due time is what makes it due — through the same `(recovery_state IN ('pending','remote-unconfirmed') AND next_attempt_ms <= ?)` disjunct every released row uses. The pass claims it, waits for the publication proof (no send, no attempt spent), and concludes it as soon as that proof lands; if no proof ever does, the ordinary deadline path closes it at `CHECK_ATTACH_WINDOW_MS` (`expired`). The one-hour window is therefore a BACKSTOP, not this lane's entry point: the grace is what makes an unclaimed attach row visible about two minutes after the attach, whether the message never executed or it executed and lost the race to a delivery holder that was still fresh at `begin` time. It covers only a row nobody SETTLED — a skipped delivery settles its attach row `neutral` (§7.9), so the deadline path is what remains for a row no skip path and no adoption ever reached. A SKIP SETTLEMENT's `neutral` is never waited out: the proof wait belongs to a row that still owes a conclusion (including a frozen `failure` an arriving proof may still correct), while a neutral settlement is final, owes no publication, and is sent by the very next pass instead of being deferred to its window. A message that DOES adopt narrows the window to `CHECK_WINDOW_MS` at that moment, so the hour never applies to a run the review is driving.

Two further shapes are due before the execution deadline, both on the same claim-time `nowMs`: a PERSISTED launch — the attempt's paid result is durable for this Check's own attempt key and generation — is due as soon as no live lease holds it, because the step it was waiting for is over; and an attempt whose row records an OWED Check conclusion (a resumed publication that could not adopt its Check) is due at its own recorded instant, so a deferred finalization is not held behind a deadline that has nothing left to wait for. When that obligation is stamped (`noteCheckOwed`), the same write path commits the stamp and, when requested, releases the SAME attempt's own consumer lease atomically in one `db.batch` (a `releaseLease: false` call runs only the stamp). That release runs only when the owed handoff has no settlement (a resumed invocation whose `settlementFor` could not adopt its Check; a give-up that still holds its settlement keeps its lease) and the row's `create_state = 'known'` (an in-flight/unknown create keeps its lease for the detached begin to attach and release or defer itself). It is identity-bound, not lease-triple fenced: its authority is the caller's frozen `review_launches` identity via `holder = 'consumer:attempt:' || <sameAttemptId>` plus `check_key`/`check_generation`, and it clears `holder` and `lease_until_ms` only for that same attempt's nonterminal `desired = 'in_progress'` row. It never clears a `delivery:*` lease, another attempt's `consumer:attempt:*` lease, a frozen intent or a terminal row. With that own lease released, the owed branch of `CHECK_DUE_PREDICATE` — `l.check_key = review_checks.attempt_key AND l.check_generation = review_checks.generation AND l.check_owed_ms IS NOT NULL AND l.check_owed_ms <= now AND (lease_until_ms IS NULL OR lease_until_ms <= now)` — makes the row selectable at `check_owed_ms` (both `listCheckReconcileBatch` and `claimCheckRecovery` bind the same predicate in lockstep) before `execution_deadline_ms`, so the next one-minute cron tick can take it instead of waiting out the execution lease. Neither shape takes a live lease: a live execution holder keeps full authority whatever its silence, and the lease, the due time, the attempt cap and a set `terminal_ms` still gate the row, so a concluded Check is never selected.

A lease is authority over a row that still wants `in_progress`; it stops being authority once `desired` is frozen. The claim writes `lease_until_ms = execution_deadline_ms` (the attempt's frozen deadline — one instant for both the row's execution window and its lease), and every lease-clearing writer is fenced on a live lease — except the owed-handoff own-lease release (§7.9 / above), which is identity-bound on the same attempt's holder string plus check key/generation rather than a lease triple — so an invocation that froze the intent and then died — isolate reclaimed after `waitUntil`, eviction, deploy — leaves a live lease behind that nothing releases. Such a row's conclusion is already decided and does not wait for that dead holder: a nonzero `holder` silent for `CHECK_STALE_HOLDER_MS` (120,000ms — the terminalize hook's 10s inline wait plus its 5s send, with margin) no longer owns the row. The takeover is safe because the taker's epoch bump fences the old holder's late writes; a row still wanting `in_progress` matches neither the stale-holder disjunct nor the deadline bypass, so it keeps waiting out its execution deadline exactly as before.

1. Reacquire with a conditional UPDATE repeating eligibility and incrementing epoch. Selection alone grants no ownership. If another invocation owns a live lease, skip without updating timestamps or attempts — except a frozen-intent row whose holder has been silent for `CHECK_STALE_HOLDER_MS`, which the claim takes over (see above).
2. Before any credential work — but AFTER the D1 lifecycle gate (a pair whose App is missing/soft-deleted/disabled, or whose installation mapping vanished, is suspended first, exactly as the credential path would) — a row still inside its execution deadline that has NO readable proof of the publication this attempt owes a conclusion to is WAITED OUT: the recovery claim is taken and given straight back with `next_attempt_ms = now + the first backoff rung` — no send, no attempt spent — and the next tick re-checks. The publication that answers for an attempt is the NEWEST journal row for that exact App/scope/SHA staged at or after the attempt was admitted, in any of `prepared`/`sending`/`unknown`/`confirmed`/`applied` — one row exists per scope/head/kind, so a row staged earlier belongs to an EARLIER generation of the same head, and its proof is never this attempt's: a same-SHA re-trigger exists precisely to produce its own review, so concluding from the prior generation's envelope would freeze this attempt's Check on a reproduction it did not make, and `idx_check_one_open` would make that freeze permanent. A hand-off row is not required: the review may simply not have prepared its publication yet. The probe is FOUR-VALUED: `pending` — a readable journal row whose OWN proof is not readable yet — defers, because that proof may land seconds later; `proven` — that row's own proof IS readable — ENDS the wait, and the pass concludes from that exact publication id on the same tick (this is the abandoned-attempt case: abandonment freezes no intent and links no `publication_id`, so the attempt's own later publication is readable only through the newest journal row's id, and waiting for a self-link would freeze an unconfirmed failure while the review comment exists); `unknown` — an unreadable journal read — defers exactly like `pending`; and `none` — no journal row for this attempt — leaves the row waiting unless the proof of the `publication_id` its own intent write linked (§7.9) is readable, and an unlinked row keeps waiting because the publication may simply not exist yet. The wait ENDS only on a proof of the publication the newest journal row for this head belongs to (read by that exact id), on the proof of the attempt's own linked publication, or when `execution_deadline_ms` is reached (the hard stop). No row of any other table can end it either — neither `reviews` nor `review_failures` carries attempt identity, and the admission drop is acked first and written best-effort afterwards, so it names no attempt either. Then read the linked publication's persisted proof; if publication sending/unknown, ask M8's read-only proof discovery (not paid replay). An expired `desired=in_progress` becomes a **terminal** conclusion from §7.9; persist it before calling `completeCheck`. Never pass in_progress into that API. Expiry uses execution_deadline, never updated_ms or a freshly re-claimed recovery lease.
3. If ID unknown, adopt exact App/external ID/SHA with `filter:'all'`. Create only if known never sent/definitively rejected and the App is enabled; uncertain create remains remote-unconfirmed. If ID known, GET/validate ownership before update. Remote terminal success/failure is not blindly accepted: it must match the persisted desired intent and proof.
4. Execute terminal update; only a validated response/GET advances observed. On mismatch/unavailable preserve desired and actual observed, set remote-unconfirmed and backoff, release lease. A late returned call from an old epoch cannot persist observations. At fifth failure set local-error/terminal_ms under the current fence and log `ops_check_reconcile_gave_up`; do not drop row, clear ID, or pretend remote completion.
5. Budget ≤6 requests/row, ≤100 requests/60s/run, ≤5s/request with remaining-deadline clamp. If complete pagination/adoption cannot fit, stop without mutation and leave due. Budget deferral does not spend an attempt. A refusal PROVEN zero-dispatched — no client (the credential mint threw), no callable method, or a pre-send fence — never spends an attempt on ANY lane, not just create: the claim is handed back under the identity fence and the row is due at the same instant, so a transient token-mint failure cannot walk a live run to `local-error` while the remote Check stays `in_progress`. The resolution failure's own text (redacted, bounded) rides `last_error`, because "no client" alone cannot be diagnosed from the row. Structured counts distinguish completed, unconfirmed, gave-up and deferred — the last counting rows whose claim was given back to WAIT for an in-flight publication proof (step 2's wait), with no send and no attempt spent.
6. Operator-only `retryCheckRecovery` reopens **recovery of the same historical ID**, never clears generation/external ID/check ID or restarts model work. It refuses a live lease or conflicting newer active generation, retaining the old row for inspection until safe. Re-enable resumes suspended work with fresh claims. Persistent GitHub outage may leave an external run pending; GitHub's own stale handling is not our proof of closure.

#### 7.11.2a Owed-Check reconciliation

A debt row is the whole answer to "this accepted trigger has no Check yet", so the lane must be able to reach the exact Check rather than a plausible one:

- **Identity before create.** `checkRecoveryOwedId(appId, triggerId)` is the one stable row id and `(app_id, trigger_id)` the unique key, so a redelivery updates causes and alerts but can never clear a `known` create state, overwrite a known exact link or resurrect a resolved row. The planned Check attempt id is persisted (`create_state='sending'`, `check_attempt_id`) **before** the remote create, and the Check store accepts that preallocated id: an existing row for it is reported `busy` so the lifecycle ADOPTS it instead of minting a second generation. A crash between create and link therefore replays the same identity; another trigger's linked Check at the same head is never consulted and never discharges this debt.
- **Exact trigger, head and publication.** `upgradeCheckRecoveryOwedTarget` fills `head_sha`/`publication_id` only when unknown (`COALESCE`), never overwriting a known exact pair. A re-delivery whose recorded head or publication disagrees with the debt's exact pair leaves the debt open (warn, no rewrite). A terminal Check discharges the debt only when it is linked to this exact publication and head; a terminal row whose head cannot be proven keeps the debt visible and blocked instead of being cleared or duplicated. The head recorded when the trigger settled wins over a later moved PR watermark.
- **No head inference.** A debt whose head was unknown at settlement is never upgraded from the current `pull_requests` watermark, from the checkout, or from any other observation. It stays `publication_id`/`head_sha` NULL and operator-visible, and only a reliable re-delivery of that exact trigger — one whose own event carried the head — may upgrade it. The alternative would bind a visible Check to a commit nobody proved this trigger named.
- **Fail closed on reads.** An unreadable debt row before a re-arm throws a retryable error so the settlement step retries; a silent handoff that cannot prove its debt is forbidden. The alert text is fixed wording built from closed enums plus App/PR/trigger, never a raw failure message.
- **Correction is tri-state.** `reopenTerminalCheck` answers `decided | reopened | undetermined`: no publication, no proof, or an already-conclusive row is `decided`; a proof/gate/App read fault, an unusable App pair, or a refused reopen whose terminal row contradicts the proof is `undetermined`. On `undetermined` the debt stays due with an alert and the same row is retried; it closes only after a definite decision. A provable terminal row is repaired (its link filled only when unlinked at the exact debt head) and handed to the same proof-based late correction, so a late-arriving proof replays the correction on the owned run instead of creating a second Check.

- **Manual rerun identity is preserved.** When the debt came from a manual rerun (`triggered_by = 'manual_rerun'`, trigger id `manual:<rerun_request_id>`), `manualRerunRequestIdFromTrigger(triggeredBy, triggerId)` returns the non-empty suffix after `manual:` (never the literal `undefined`) and the owed lane passes it as `rerunRequestId` into `lifecycle.begin`. The recovered Check's `attempt_key` therefore ends with `#manual:<rerun_request_id>` (appended after any `#rerun:` suffix), so settlement lookups hit that row and two distinct manual reruns on the same head recover as distinct attempt keys without colliding. Any other trigger passes no `rerunRequestId`.

#### 7.11.2b Minimum-budget lane rotation

At the legal minimum round (`platform.reconcile.check.max_requests` = 6) one pass cannot fund both a cold Check row (`CHECK_ROW_MIN_REQUESTS` = credentials + discovery + send = 6) and a due debt (`CHECK_OWED_LANE_MIN_REQUESTS` = credentials + discovery + 1 = 5). Serving the debt first starves ordinary work forever under a persistent backlog; serving ordinary work first starves the debt. The rules that keep either side from starving:

- **Reserve, never zero.** The owed lane's share is `min(5, checkMaxRequests)` requests and `min(share × checkPerRequestMs, checkRunBudgetMs)` of the round, taken only when a debt is actually due; without debt the ordinary lane keeps the whole round. A refusal inside the owed lane `continue`s to the next debt rather than ending the batch, so an unfunded network debt cannot hide a locally settleable one behind it.
- **Rotate when the round cannot fund both.** `checkLanesMustRotate` is true when the debt's time share is the whole run (ordinary has no window at all) or the requests left after the reserve cannot fund one cold row. Each rotating pass gives the whole round to one lane and the next pass to the other, recorded in `check_lane_rotation` (one row, written at the end of each rotating pass) so the flip survives a restart and a deleted App does not reset it. Non-rotating rounds keep the original order: ordinary first with the owed share held back.
- **Ordinary work yields at each stage boundary.** With a reserved window, the ordinary lane's deadline is `deadline − reservedMs`, and every interruptible stage re-checks it: the re-enable candidate and probe loops, the cleared-owed pass, the batch query, each row entry, and — after a claim — each ownership/attempt/proof/gate/executor read, the stop-evidence read and freeze, the correction CAS and its follow-ups. An overrun starts no further read or mutation; a lease already claimed is neither extended nor deferred nor falsely released, so it simply lapses and the row returns to its own due time. Ordinary request timeouts are clamped to the same window.
- **Explicit physical residual.** A single non-preemptible D1 statement can still consume the rest of the round: the guards stop the lane at every step BOUNDARY, but nothing can preempt a statement already running, so step guards are not a hard real-time guarantee for the debt's window. This residual is stated, not engineered around (`shortcut:` on `outOfOrdinaryTime`).

#### 7.11.2c Manual rerun claim recovery and reconciliation

Manual rerun claims (`review_rerun_claims`, one active claim per PR head) gate same-head reruns until a terminal state is recorded. Three paths keep a fault from wedging that gate:

- **Terminal release retries once, then warns.** `releaseManualRerunClaimForPayload` (`src/pipeline/review-attempt-execution.ts`) retries the claim release once immediately after a transient D1 fault; if the fault persists it logs one structured warning (`event: "manual_rerun_claim_release_failed"`, `rerun_request_id`, `target_state`) without throwing or masking the settlement outcome.
- **The Check reconciler pass sweeps orphaned claims.** Every `reconcileReviewChecks` pass first calls `reconcileOrphanedManualRerunClaims(db, { nowMs, limit?, deadlineMs, clockMs })` best-effort and non-fatal (before the ordinary and owed lanes, including rotating rounds), with the same run budget and injected clock. Its deadline is `claimReconcileDeadlineMs = budget.deadline − (dueDebt && rotationFirst !== "ordinary" ? owedReserve.ms : 0)`: the lane probes due debt once before the sweep, so a due-debt pass that is not rotating ordinary-first keeps the owed lane's protected floor untouched, a rotating ordinary-first pass keeps the full budget, and a spent deadline does no claim-reconcile D1 work at all. Active claims are examined in `created_ms ASC, id ASC` order up to `limit` (default 50); a non-empty release count logs `ops_check_manual_rerun_claims_reconciled`, and a fault logs `ops_check_manual_rerun_claims_failed` and leaves the claims for the next pass. For each active claim the first matching D1 terminal fact wins: (1) `expires_ms <= nowMs` → `superseded`; (2) a `reviews` row with `rerun_request_id = claim.id` → `completed`; (3) a terminal `review_checks` row for the same App, installation, lowercased owner/repo, PR and head with `triggered_by = 'manual_rerun'` and `terminal_ms IS NOT NULL` whose `attempt_key` ends with `#manual:<claim.id>` → the matching terminal state (`desired = 'success'` → `completed`, `'failure'` → `failed`, `'neutral'` → `superseded`); (4) a `review_failures` row in the claim's target scope, installation, lowercased owner/repo, PR and head recorded at or after `claim.created_ms` (SQLite space and ISO `T` timestamps both parsed) while no live `review_inflight` row (`expires_at > nowIso`) exists for that head → `failed`.
- **Self-heal before the claim TTL.** A claim whose terminal release persisted nothing is released by the next minute pass from the terminal evidence already in D1, so a new manual rerun on the same head is unblocked without waiting out the claim expiry.

#### 7.11.3 Local apply: separate chunking and the inline lease fence

[The apply-idempotency ADR](../../../.agents/adr/implemented/architecture/2026-11-15-review-apply-idempotency.md) owns why the artifact and lifecycle halves are separated and fenced; this section owns what the code must keep doing, and which tests fail if it stops.

**What the defect was.** A payload with 25 or more public findings composed enough artifact statements to fill the first chunk on its own. That chunk committed the review row and findings 1..24; a later chunk's failure, or a lease stop between chunks, left the partial write committed. Recovery's retry then probed `reviews` for the natural-key row, found the committed review, and skipped artifact composition entirely, so findings 25..50 were never written — a review that looked applied and was silently missing half its findings. The same artifact statements carried no apply lease guard, so a superseded holder could commit them.

**What the fix is, by symbol.** `applyPublishedLifecycle` (`src/store/finding-lifecycle.ts`) composes the artifact half on **every** attempt through `createArtifactStore().statementsFor(...)` with `guard: { sql: APPLY_LEASE_GUARD_SQL, binds: [...leaseGuard] }`, then emits `chunkStatements(artifactStatements, LIFECYCLE_APPLY_BATCH_STATEMENTS)` followed by `chunkStatements(lifecycleApplyBatch(...), LIFECYCLE_APPLY_BATCH_STATEMENTS)` (`LIFECYCLE_APPLY_BATCH_STATEMENTS` is the 25-statement batch bound). The two halves never share a chunk, and the artifact's chunks come first. Composition being unconditional is what makes the retry repair a partial artifact instead of trusting a stored one; the derived ids (review = the apply key, finding = `<key>#<index>`) are what make that repair a no-op for rows already written. The fix shipped in `9977373b` and `7de6d75a`.

**Why both halves carry the fence.** `APPLY_LEASE_GUARD_SQL` is one predicate re-checked by the same statement that mutates, so a replacement or an expiry cannot slip a write through between a probe and the write. The artifact half receives it through `ArtifactPutOptions.guard` (`src/store/artifact-store.ts`), which turns the review INSERT into `INSERT … SELECT … WHERE <guard>` and gives every finding INSERT the same `WHERE <guard>` (a bare `WHERE 1` when no guard is passed). The per-chunk re-probe `publicationLeaseIsLive` stops a long apply early; it does not replace the inline predicate, because a probe taken before a batch says nothing about the writes inside it.

**What a future change must not undo**, each pinned by a test that fails without it:

- The two halves are chunked separately and the artifact is composed unconditionally — `tests/store/finding-lifecycle.test.ts` "a failed lifecycle chunk leaves the artifact, and the retry converges" and "a partially committed artifact is repaired by the next attempt".
- The between-chunk lease stop — "a chunked apply stops writing once the lease is replaced (§7.11.1 chunk fence)" and "a chunked apply stops when its own lease expires between chunks".
- The fence is inline, not probed — "a replacement between chunks cannot write the remaining chunks".
- The artifact half's own fenced insert — "a superseded lease aborts the artifact chunk too".

### 7.12 Fresh-App surfaces

Final manifest permissions: contents write, metadata read, pull_requests write, issues write, checks write. Manifest events are `pull_request`, `issue_comment`, `check_run` and `pull_request_review_comment` (`checks: write` also auto-subscribes the check event, so an existing App needs no settings change; `pull_request_review_comment` carries no review job and is handled by [finding feedback loop](finding-feedback-loop.md) §7). Direct surfaces: `src/dashboard/manifest.ts`, `.env.example`, `README.md`, `docs/deploy.md`, operator smoke documentation and the publication companion spec. No old-App acceptance branch. Documentation explains Worker-only writes, read-only Sandbox, gate-aware Check conclusions (a green Check means the App's review gate was met, not merge approval), branch protection user control, and historical same-name Check generations (newest applicable attempt, not universal cross-App authority).

## Invariants

- Model/discussion text is untrusted evidence, never commands or authority to mutate arbitrary remote IDs.
- Result writes require persisted publication proof; the private recovery journal is never exposed as a published result.
- Worker-only purpose-scoped writes and returned read-only Sandbox grants remain separated.
- Desired terminal intent, observed remote state, immutable execution deadlines and fenced leases remain distinct.
- GitHub supplies no external exactly-once or conditional resolve guarantee; unknown outcomes stay unknown.

## Where it lives

- `migrations/0020_finding_lifecycle.sql`, `migrations/0021_review_checks.sql`: complete storage DDL above.
- `migrations/0148_publication_recovery_action.sql`: the additive publication evidence, recovery-action, dispatch-fact and trigger-budget columns plus the append-only trigger audit table.
- `migrations/0149_check_recovery_owed.sql`, `migrations/0150_check_lane_rotation.sql`: the owed-Check debt (nullable head/publication, trigger-keyed) and the cross-pass M7 lane cursor.
- `migrations/0151_publication_send_authority.sql`: `send_authorized_ms` and `adoption_candidate_ms` as independent facts, with the conservative backfill.
- `packages/shared/src/recheck-wire.ts`: recheck types, constants and validation.
- `packages/runner/src/runtime-omp.ts`: independent read-only recheck execution and budgets.
- `src/store/finding-lifecycle.ts`, `src/store/review-checks.ts`: durable state, leases, proof and recovery selection.
- `src/store/check-recovery-owed.ts`, `src/store/check-lane-rotation.ts`: the owed-Check debt and the persisted M7 lane cursor.
- `src/store/review-rerun-claims.ts`: manual rerun claim storage, terminal release and `reconcileOrphanedManualRerunClaims`.
- `src/store/artifact-store.ts`: envelope validation and atomic review/findings write.
- `src/store/fingerprint.ts`: `computeFindingFingerprint`, including arbitrary nonblank hints.
- `src/review-budget.ts`: the ONE round-budget derivation — platform cap, post-runner reserve, tier maxima, guard TTL, Check window/lease.
- `src/pipeline/consumer.ts`, `src/pipeline/comment.ts`, `src/pipeline/checks.ts`, `src/pipeline/publication-observation.ts`: publication order, scoped credentials, exact identity, certified dispatch and Check hooks.
- `src/worker/lifecycle-reconcile.ts`, `src/worker/check-reconcile.ts`, `src/worker/index.ts`: independent recovery and scheduled composition; `src/worker/sweep.ts` stays read-only.
- `src/admin/index.ts`: the operator `POST /api/lifecycle/retry` control surface (mounted under `/_internal_admin`).
- `src/dashboard/manifest.ts`, `.env.example`, `README.md`, `docs/deploy.md`, `scripts/sandbox-smoke.ts`, `src/pipeline/smoke-entry.ts`: fresh-App and purpose-scoped smoke contracts.

## Deployment gate

Merging this code does not by itself enable the review route. The queue handler
(`src/worker/index.ts`) consults the system setting **`review.route.workflow`** on every batch:

- **Absent row — `off`.** A fresh deploy ships closed; shipping the schema is not an admission
  decision.
- **`on`** — the only value that admits a delivery to a Workflow instance.
- **`off`, any other stored value, or an unreadable row — `off`.** Every unreadable shape is a
  refusal, never permission; `getReviewRouteWorkflowGate` reports it as `degraded` with its
  reason (`malformed`, `untrusted`, `read-failed`).
- When off, each delivery is settled visibly: a `review.paused.platform` (platform switch off)
  or `review.blocked.deployment_gate` (gate not open) failure row plus the paused Check
  conclusion, then an ack — no Workflow instance is created. Each branch logs its own
  structured line, and each carries only the facts it owns: a platform pause emits only
  `event: "review_paused"` — the settlement's line, with the payload identity fields,
  `queue` and `batch_size`, and no gate fields (a second gate-shaped line would name the
  wrong cause); a closed gate emits `event: "review_route_gate_closed"` — which carries
  `answer`, the gate mode/saved/degraded/reason and `platform_*` facts — plus the
  settlement's `event: "review_blocked_deployment_gate"` line (payload identity fields
  and `batch_size` only); and a halted batch that lands inside a closed maintenance
  window emits `event: "maintenance_defer"` (queue + `batch_size`) and no halt line at
  all. A gate whose READ failed, or an
  unreadable platform switch, is not a halt and not a
  cause: nothing routes, nothing is settled, and the batch throws so the queue redelivers it.
  That state answers `unreadable-state` on the operator card, which claims no settlement. A
  readable row whose value is not `on`/`off` (`untrusted`, like `malformed`) is NOT that state:
  the gate's documented answer is the safe default `off`, so it is closed and settled.

Both the batch and the operator answer read ONE derivation (`reviewRunState`), so they can never
name different causes: a failed READ is `unreadable-state`, the deployment gate is judged next
(absent, `off`, `untrusted` and `malformed` all answer `blocked-deployment-gate`), and only a
readable `off` platform switch answers `paused-platform`. An unreadable maintenance window is a third unknowable fact: it answers `unreadable-state` with `unreadableSource: "maintenance"`, because naming `paused-maintenance` would claim a proven cause and naming `running` would let a settings outage unlock traffic — only a known closed window pauses. A failed failure-row insert
is not swallowed — the message stays unacked and is redelivered, and the deterministic row id plus
`ON CONFLICT(id) DO NOTHING` make the replay a no-op.

The setting is deployment-owned: a successful deploy pipeline run writes `on`
idempotently (`scripts/review-route-gate.sql` against the environment's own
database), and the operator page reports the gate read-only — no write route,
no control. A merge alone still ships closed: only the gate step that follows
the deploy opens it, and that upsert re-opens a hand-written `off` on every
deploy — the platform switch is the operator's pause.

## Change obligations

Update wire shapes, schema, markers, publication order, both recovery selectors and all direct permission surfaces together. Scoped behavioral evidence must cover identity/domain boundaries, recurrence, evidence range/content validation, truncation, crash boundaries, private-result invisibility, lease races, proof/observation separation and independent reconcilers; source-text/exact-call-count tests do not substitute for behavior. Live installation grants, remote thread resolution and other GitHub effects remain unverified without separately authorized live checks. The `contents:write` requirement for `resolveReviewThread` is based on [GitHub-maintained issue 35726](https://github.com/github/gh-aw/issues/35726) and its [maintainer explanation](https://github.com/github/gh-aw/issues/35726#issuecomment-4693962674), not an official per-mutation permission table; the Worker-only boundary does not claim live permission success.

Decision history: [private publication journal](../../../.agents/adr/implemented/architecture/2026-09-12-private-publication-journal.md), [review apply idempotency](../../../.agents/adr/implemented/architecture/2026-11-15-review-apply-idempotency.md), [evidence-gated publication recovery](../../../.agents/adr/implemented/architecture/2026-12-07-evidence-gated-publication-recovery.md), [settlement adopts a persisted paid result](../../../.agents/adr/implemented/architecture/2026-12-09-settlement-adopts-persisted-paid-result.md).

## Settlement completion is durable discharge (QC fix wave 1)

A publish `ok` is a delivery acknowledgement, not a concluded settlement. The publish phase reports
what it discharged; proof-owed, apply-owed, recovery-held and check-owed dispositions leave the
Workflow result `{ settled: false, settlement: "owed" }` and a durable
`workflow_settlement_unobserved` row naming the publication or Check lane that owns the rest.

The attempt's own review journal is resolved in ANY phase before collecting. Only `prepared` may be
sent; `sending`/`unknown`/`confirmed` keep their publication ID and hand proof/application/Check
obligations to recovery — never a second candidate and never a proof-less `pre-publication-failure`.
`applied`/`failed`/`superseded` are concluded. A foreign journal still in a terminal `failed` phase
when staging returns — a live lease or an open settlement handoff keeps it `failed` — is concluded as
a terminal failure (`review.internal.unclassified`, phase `collect`) so the attempt settles instead
of holding for recovery; a stale terminal `failed` row with a free lease and no open settlement
handoff is superseded and the attempt stages a fresh `prepared` row instead of concluding (§7.7), and
`superseded` history never blocks staging. A foreign non-terminal journal keeps the recovery-held
handoff with its immutable payload.

**Terminal failure teardown, revocation and purge.** A terminal failure or terminal-journal
settlement after a paid launch executes `cleanupAttempt` (the `settlementOwed` cleanup hold applies
only to genuinely owed automatic lanes): cleanup records one `sandbox_teardown` event and, only
when the teardown PROVED the container stopped, retires a terminal paid launch
(`review_launches.revoked_ms`, state `persisted` or `failed`) and clears the sealed gate credential
set (`gate_secrets_enc = NULL`). The same guarded retirement runs for every cleanup teardown of a
terminal paid launch, a successful publication cleanup included, and the settled-cleanup lane runs
it again after its batch clears the refusal/recheck duties and finishes settlement cleanup (no
second `sandbox_teardown` event). Revocation and purge happen only
when no consumer can still read the sealed set: no open settlement handoff, no owed Check
(`check_owed_ms IS NULL`), no pending refusal (`review_refusal_pending`) and no pending recheck
duty (`review_recheck_duties`) — the retention sweep's predicate without its 24h window. An
unproven teardown never writes `revoked_ms` (capacity stays held) and leaves the sealed set for the
lane that retries it; an unsettled `launched` row is untouched: its paid child may still need the
launch authority. The attempt's handoff settles with `settled_ms` and the `failure-row` effect,
`review_failures` holds the terminal row, and `review_signal_outbox` carries the `kind = 'failure'`
signal unless the failure code is one of `REVIEW_HALT_CODES` (which stay in `review_failures` but
emit no signal).

**Deadline-boundary Check settlement.** A settlement begin at or after the attempt's frozen
deadline does not throw the claim-time deadline error: with the frozen identity it reclaims the
attempt's own expired Check row under a `settlement:*` holder without minting a duplicate
generation, and without one it refuses deterministically.

An unreadable launch fence (store fault or a decode refusal, after one bounded re-read) settles
`unknown` with launch `unreadable`: nothing is published, concluded or released.

### Scheduled adoption of a persisted result

Before the paid step, the prepare step stores the immutable FULL adoption input as a content-addressed
chunk manifest: 1 MiB chunks under `review-input-chunks/<sha256>` and a fresh manifest object under
`review-input-manifests/<app>/<owner>/<repo>/<pr>/<head>/<attempt>/<uuid>`, recorded in
`workflow_input_key` beside `adoption_next_attempt_ms`; the step result carries only a reference
(attempt, head, bytes, digest). Legacy whole-object pointers and inline `workflow_input_json` values
remain readable, and a legacy inline row without a manifest keeps the full-load fallback. The snapshot
is measured ONCE against the platform admission ceiling `WORKFLOW_INPUT_MAX_BYTES`; the retired
workspace column is never read. The `review` step proves the manifest and every chunk exist before any
paid launch, passes the runner a small descriptor with short-lived presigned GET URLs (the runner
reassembles and verifies the exact bytes), and scheduled collect loads the same full artifact on demand,
never a projection. An input above the ceiling is
a DETERMINISTIC refusal: one classified `workflow_review_classified` fact names the measured bytes, the
limit and the heaviest retained field names, and the prepare step returns its terminal
`review.input.oversized` record instead of throwing, so the platform never retries the attempt and
nothing paid or published starts. The Check carries the distinct `input-refused` category and the
approved sentence; no byte count or field name reaches it.

The refusal is decided by the prepare's input ADMISSION, which runs BEFORE billing and before any paid
step: no charge is taken for a refused snapshot, and the reservation the Credit preflight made is
surrendered. The refusal's measurement is durable BEFORE the terminal record, on two carriers committed
in ONE batch. Its AUTHORITATIVE copy is a typed fact on the attempt's own handoff row
(`knownInputRefusal`: code, resolved head, bytes, limit, section names), written once and re-read by any
host; the classified event commits with it, and a failed batch leaves neither, so the prepare step
retries instead of settling with its only size evidence lost. A replay consumes the FIRST recorded
refusal — its frozen measurements — rather than re-reading the mutable workspace bound. An ADMITTED
decision is bound to the bytes it approved: the snapshot is stored as the attempt's workflow input
before the charge and the decision records its digest, head, measured bytes and effective limit, so a
rebuilt snapshot that differs in size or content never inherits the admission — the stored artifact is
what the paid step runs on, and that artifact IS the FULL prepared input (report context, target bodies,
recheck targets and evidence, full-PR changed paths and head CI status): nothing is truncated or
projected to fit. The prepare step hands its
successor only a reference (attempt, head, bytes, digest); the paid step resolves the full artifact
from D1, and an input whose full form exceeds the bound is a DETERMINISTIC refusal
(`review.input.oversized`) rather than a degraded projection — there is no compact fallback, no
oversized artifact is stored, and collect/publish consume that same full artifact. The classified
`workflow_review_classified` event is the operator diagnostic and is atomically once per attempt and
class (a partial UNIQUE index plus `ON CONFLICT DO NOTHING`), so a lost reply or an overlapping retry
cannot double it; it bypasses the ordinary event budget because the budget may already be spent when a
deterministic refusal is decided, while remaining bounded to that one row.

That fact is what closes the dead-instance case. A resumed instance re-adopts the attempt's FROZEN
Check identity when the lease is free (never a head-derived guess), so its terminal record concludes
the exact Check. When the original instance still holds a LIVE consumer lease, the resumed host steals
nothing: recovery later reads the refusal through the Check's frozen `(attempt_key, generation)` pair
(the same association rule as a known stop) and concludes that SAME Check with `input-refused`, never a
second Check and never a generic unconfirmed failure. A Check send that cannot run — its budget spent,
or its hook faulted before the intent froze — freezes the SAME outcome-derived category and keeps the
send's inherited-head evidence, so an inherited verdict is never downgraded to a generic fault. A value
that cannot be serialized stays an ordinary retryable failure. A persisted result whose instance died is then collected and published
by the scheduled route host: same journal resolution, same `collect`/`publish`, no prepare and no paid
call. A definitive pre-send rejection remains that publication's conclusion; a transient fault only
re-arms the lane. Rows written before this column existed keep the old behavior and cannot be
reconstructed.

### Adoption ownership fence

The scheduled lane and a running Workflow cannot both collect one attempt: `adoption_fence` (owner +
expiry) is acquired by CAS before any read or staging, and the same predicate gates the selector and
the claim. A live owner wins; an expired owner is replaceable; clearing only ever affects the caller's
own ownership. A live host that loses the fence hands off without publishing or concluding a Check.
