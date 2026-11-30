# ADR: A workspace's stored default App, and the platform App as the official workspace's default

Status: implemented — shipped with the platform-App iteration (`2026-11-30`)
Spec: docs/specs/feature/repository-surface.md § Add repository, docs/specs/feature/bot-scope-and-claiming.md § Official workspace, docs/specs/architecture/entitlement-and-deployment-modes.md § 1. Plan catalogue

## Problem

The add-repository flow needs one App to start from, and the platform needs one App every Free workspace reviews through. Neither existed: `plans.apps_per_workspace` capped App creation but was not operator-tunable, the official workspace was only a runtime setting, and there was no workspace-level default App. A Free workspace could create an App instead of using the platform one.

## Proposal

- `workspaces.default_app_id` (nullable) holds the workspace's default App. The visible set is owned ∪ installed Apps, live only. Resolution is deterministic (`created_at, id`): Free answers the platform App and ignores the stored value; paid tiers answer the stored value when still visible, else the oldest visible App; zero visible Apps resolves `null`.
- The platform App is the official workspace's **stored** default App, live and `shared`. Setting the official workspace requires an owned stored default and publishes it as `shared` in the same batch (with its own audit row), because App sharing is already gated to the official workspace and a "must already be shared" precondition could never be satisfied on a fresh deployment.
- Free App creation is refused by plan resolution (cap 0, no counting); Pro resolves `platform.pro_app_limit` (1..100, absent = 5, degraded read = 5 + flag); other tiers keep the catalogue column; `null` stays unlimited. The entry and the commit both use the same verdict, before encryption/creation work.
- Deleting the last visible App is refused; deleting or unsharing the official default is refused while it would remove the platform App. The delete and its cascades run in one atomic batch.
- Retiring the official workspace is refused until the designation is transferred or cleared.

## Alternatives considered

- A default-App join table: allows two defaults; rejected.
- Deriving the platform App from the official workspace's *resolved* default: cannot be checked inside the same SQL batch as the guards; the stored default is the single enforceable fact.
- Requiring an already-shared default when setting the official workspace: deadlocks a fresh/cleared deployment, since sharing requires being official.
- Treating the Pro cap as a plan-row edit: an operator would need a migration/deploy; the runtime settings surface is the repository's configuration surface for platform-tunable values.

## Acceptance criteria

- Every workspace with at least one visible App resolves exactly one default; zero visible resolves null.
- Free cannot create an App and its default is the platform App; add-repository is blocked with an install CTA when it is not installed.
- Pro's cap defaults to 5, is operator-tunable, and applies to the next creation without a restart; Unlimited/self-hosted are uncapped.
- Setting/changing the official workspace publishes a live, owned default as shared; deleting/unsharing it and retiring the official workspace are refused.

## Risks

- The platform App is a single dependency for every Free workspace; resolution is per request (no cache) and the delete/unshare/retire guards protect it.
- `default_app_id` is unindexed; the delete cascade scans by value, bounded by the workspace table row count. Adding an index is cheap if that table grows.
- The paid-plan predicate is mirrored in apps-store and runtime-config-store (dependency direction forbids a shared module); the two spellings must change together.
