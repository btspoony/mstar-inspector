# ADR: Platform-owned scheduling runtime replaces workspace scheduling controls
Status: implemented — admission concurrency and multi-push scheduling are platform keys in `review_runtime_settings`, read by every workspace, with no tenant scheduling route or workspace-column source
Spec: docs/specs/architecture/operator-admin-surface.md § 3.9 Scheduling runtime settings, docs/specs/architecture/entitlement-and-deployment-modes.md § 4. Deployment modes

## Problem

Review admission concurrency and multi-push behavior were configurable per
workspace through `workspaces.max_concurrent_reviews`,
`workspaces.multi_push_strategy` and `workspaces.rapid_push_debounce_ms`, with
tenant GET/PUT routes (`/api/settings/concurrency`, `/api/settings/multi-push`
and `/api/settings/check-min-score`) and workspace Settings cards. Admission
compared a platform system cap with each workspace's own stored value, and the
multi-push reader resolved strategy and debounce from the workspace row. That
made scheduling a tenant surface: operators had no way to set one admission
share or one multi-push policy for the platform, workspace owners carried
controls that duplicated platform capacity concerns, and the tenant UI kept
backend-shaped scheduling cards alongside the workspace policy defaults that
already own per-target review behavior.

The owner authorized a direct platform migration without per-workspace
compatibility. The cutover therefore has to keep `review.concurrency.system` as
the operator's existing admission ceiling, move the workspace share and both
multi-push settings to platform ownership, and remove the tenant routes without
creating a dual-read path, a compatibility route, a backfill or a destructive
schema rebuild.

## Decision

### Four platform keys

The platform parameter store `review_runtime_settings` owns the scheduling
parameters. `review.concurrency.system` keeps its default `256` and range
`1..256`. The three new keys are:

- `review.concurrency.workspace_default`, default `32`, integer `1..32`, the
  platform-owned per-workspace admission share;
- `review.multi_push.strategy`, default `preempt`, one of `preempt` or
  `coalesce_wait`;
- `review.multi_push.rapid_push_debounce_ms`, default `8000`, integer
  `0..60000`.

Effective admission is `min(system, workspace_default)` for every workspace.
The store parses the new keys through `parseWorkspaceConcurrency` and
`parseMultiPushSettings`; `getEffectiveConcurrency` reads the two concurrency
keys in one statement and `readWorkspaceMultiPush` reads the two multi-push keys
in one statement. `readReviewConcurrency` and `readMultiPushSettings` keep
their arguments and structured log payloads, but the workspace id resolves no
value. An absent row answers its documented default silently. An invalid
`review.concurrency.workspace_default` fails closed to `1` with
`degraded: true` while a readable system cap is kept; an invalid multi-push key
answers its documented default (`preempt`, `8000`) with `degraded: true`; an
untrusted system concurrency value keeps its existing conservative behavior,
degrading both concurrency levels to `1` with `degraded: true`.

### Single-source cutover and historical columns

The existing workspace columns `max_concurrent_reviews`,
`multi_push_strategy` and `rapid_push_debounce_ms` become read/write-dead
historical schema. They are retained because migrations `0040`, `0043`, `0162`,
`0164` and `0169` and table-rebuild SQL reproduce them; dropping them would add
a destructive schema rebuild unrelated to this change. There is no backfill,
no reads of the old columns, no dual source and no compatibility copy of
existing workspace values. Every workspace is governed by the platform keys.

Tenant getters and setters `getWorkspaceConcurrency`,
`setWorkspaceConcurrency` and `setWorkspaceMultiPush` are removed. Tenant
GET/PUT `/api/settings/concurrency`, `/api/settings/multi-push` and
`/api/settings/check-min-score`, their handlers, SPA parsers/helpers, cards and
obsolete tests are removed. `POST /api/targets/defaults` and
`/repos/all?tab=settings` remain the workspace default-policy editor, and
`/api/settings/review-usage` remains for Plan & Usage. Workspace Configuration
uses the shared `SettingsRow` for the workspace name and the read-only default
policy link, keeping delete in its separate danger section.

### Admin API and console

`GET /_internal_admin/api/runtime` adds:

```ts
workspaceConcurrency: { value: number; min: 1; max: 32; degraded: boolean };
multiPush: {
  strategy: "preempt" | "coalesce_wait";
  debounceMs: number;
  strategies: readonly ["preempt", "coalesce_wait"];
  debounceMin: 0;
  debounceMax: 60000;
  degraded: boolean;
};
```

`PATCH /_internal_admin/api/runtime` keeps the exactly-one-group rule and
accepts `{ workspaceConcurrency: { value } }` or
`{ multiPush: { strategy, debounceMs } }`. A wrong group count, wrong JSON
type, fractional or out-of-range number, or unknown strategy returns `400`
before any write. A successful write returns the same group shape as GET. Each
accepted write appends one `platform_audit_events` row and upserts its
`review_runtime_settings` row(s) in one D1 batch: actions
`runtime.concurrency.workspace_default.set` and `runtime.multi_push.set`, with
`target_type: "runtime"` and `target_id` equal to the setting key or group
(`review.concurrency.workspace_default` and `review.multi_push`). The existing
`concurrency` group keeps its `runtime.concurrency.system.set` action and
behavior. GET and PATCH keep operator authorization and `adminMutationDb`; there
is no tenant fallback.

The Runtime console page renders one workspace-default concurrency card and one
multi-push card with localized strategy labels, dirty-state single primary
`保存`/`Save`, `取消`/`Cancel`, and validation/error feedback; the existing
system-cap card and all other runtime cards are unchanged.

## Alternatives considered

- **Keep the workspace columns as live per-workspace overrides and retain the
  tenant cards.** This preserves the existing surface but keeps two scheduling
  sources and two kinds of control for one admission cost boundary; the owner
  asked for direct platform migration, not another workspace default. Keeping
  the tenant cards also leaves the backend-shaped cards that the console
  cleanup removes, and a tenant write can never be compared with the system
  quota without exposing platform capacity.
- **Dual-read with a backfill or compatibility copy of existing workspace
  values.** There is no meaningful single platform value to copy from N
  workspaces with different stored caps, strategies and debounce values without
  inventing a merge rule. A dual-read path would keep the old columns load
  bearing and make the platform keys ambiguous until every row was migrated;
  the owner explicitly removed the per-workspace compatibility requirement.
- **Drop the three workspace columns in this change.** The columns are
  reproduced by existing migrations (`0040`, `0043`, `0162`, `0164`, `0169`)
  and table-rebuild SQL. Dropping them requires a destructive schema rebuild
  with its own migration and rollback story, unrelated to the scheduling
  ownership and UI change. Retaining them read/write-dead keeps the schema
  history intact with no runtime effect.
- **Keep tenant routes returning platform values as compatibility aliases.**
  Once the tenant cards and client helpers are gone there is no legitimate
  caller for `/api/settings/concurrency`, `/api/settings/multi-push` or
  `/api/settings/check-min-score`; a shim would preserve removed product
  surface and a second path to platform state. The routes are removed with no
  replacement.
- **Put the new settings in a new table or rename
  `review_runtime_settings`.** The existing table is already the platform
  parameter store, with `review.*` and `platform.*` key domains, an invalid
  value refusing at the writer, absent-row defaults, and write-plus-audit in
  one batch. A new table would add migration, parser and audit wiring while
  duplicating those rules.
- **Fold `review.concurrency.system` and the workspace share into one key.**
  The system cap is the operator's platform-wide admission ceiling and has its
  own existing card, range and audit semantics; a single key loses that
  distinct bound and rewrites an existing operator control. Keeping both keys
  preserves `min(system, workspace_default)` and the system card.
- **Let an invalid workspace default degrade to `32` like the old clamp.**
  Answering a plausible default on a corrupt admission value admits more
  concurrency than the stored value states. Failing closed to `1` with
  `degraded: true` keeps the gate serial while the operator repairs the row,
  without discarding a readable system cap.

## Consequences

- Scheduling has one platform source. Operators change workspace admission
  share, multi-push strategy and rapid-push debounce from the Runtime console;
  the next queue message reads the new values without a redeploy. Workspace ids
  remain in reader signatures and log payloads for diagnostics only.
- Existing workspace values are deliberately ignored. A workspace with a
  previously stored non-default cap, strategy or debounce now follows the
  platform keys (absent keys mean `32`, `preempt` and `8000`). No data is
  rewritten or copied; the old columns remain in the schema but have no reader,
  writer, API or UI.
- Tenant scheduling routes and cards are gone. No tenant handler exists for
  `/api/settings/concurrency`, `/api/settings/multi-push` or
  `/api/settings/check-min-score`; `/api/targets/defaults`,
  `/repos/all?tab=settings` and `/api/settings/review-usage` remain. Tests assert
  the removed paths and preserved workspace routes.
- Operator writes are validated before the first write and audited atomically.
  Wrong group counts, wrong types, non-integers, out-of-range values and
  unknown strategies return `400` and write nothing; an accepted write returns
  the same shape as GET and audits with the actor in the same batch. The
  multi-push group updates both keys under one `runtime.multi_push.set` audit
  row; the workspace-default group audits as
  `runtime.concurrency.workspace_default.set`.
- Degraded reads are explicit. An unreadable or untrusted system cap keeps the
  conservative serial cap for both levels; an invalid workspace default answers
  `1` with `degraded: true` while preserving a readable system cap; invalid
  multi-push keys answer `preempt`/`8000` with `degraded: true` and the reader
  logs `review_multi_push_degraded`.
- Rollback is a normal code revert. No migration or down step is needed and the
  platform key rows stay inert unless old code is restored; because the
  workspace columns were retained unchanged, a reverted reader would again read
  its old workspace columns, while a re-deploy of this code returns to the
  platform keys.
- The scoped evidence for the cutover is
  `src/dashboard/runtime-config-store.test.ts`,
  `src/dashboard/runtime-config-routes.test.ts`,
  `src/pipeline/concurrency-reader.test.ts`,
  `src/pipeline/multi-push-settings-reader.test.ts`,
  `tests/spa/runtime-billing-settings.test.tsx`,
  `tests/spa/admin-screens.test.tsx`,
  `tests/worker/workspace-scope-routes.test.ts` and
  `tests/worker/target-settings-routes.test.ts`. The affected historical ADR
  anchors in `2026-11-25-github-app-review-bot-split.md` and
  `2026-12-15-pr-review-coordinator-and-detached-runner.md` point here for the
  moved workspace cap and rapid-push debounce references.
