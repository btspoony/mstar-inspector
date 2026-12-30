---
name: design-principles
description: "Engineering tie-breakers for mstar-inspector architecture, security, data contracts, UI and verification. Read when competing technically valid approaches need a repository-specific ruling."
sync_commit: "166deaf81a4c807e63a0f16546dd0fbcfa1a9d3e"
kind: "design-principles"
covered_paths: ["AGENTS.md", "SECURITY_MODEL.md", "DESIGN.md"]
---

# Design Principles — mstar-inspector

Apply these tie-breakers in priority order. Each names its scope, tradeoff order and a counter-example.

## P1 — Fail-Closed Multi-Tenant Security Over Convenience
- **Scope**: Webhook authentication, workspace authorization, encrypted credentials, sandbox execution and review publication.
- **Tradeoff order**: Tenant isolation and fail-closed authority > credential confidentiality > recoverability > throughput. Bind secretbox ciphertext to row-bound AAD, pass runner credentials only over stdin, keep sandbox grants repository-scoped and read-only, and treat PR-head content as untrusted. Read protected repository instructions only from trusted `baseSha`; use separate Worker-only write grants.
- **Counter-example**: Do not add an interactive approval where an existing authenticated, audited boundary already proves authority; do not weaken a guard to make a local test pass.

## P2 — Runtime Configuration at the Narrowest Owning Level
- **Scope**: Review budgets, scheduling, provider/model policy and rotatable operator credentials.
- **Tradeoff order**: Existing configuration surface > new documented default on that surface > source constant only for a true protocol invariant or hard cap. Put platform capacity and retention in `review_runtime_settings`, tenant review policy in workspace settings, and model/provider policy per App. Rotatable secrets use encrypted D1 rows plus mint/list/revoke admin flows, never Worker bindings; the root encryption key is the sole binding exception.
- **Counter-example**: “It is only a default” is not an exemption: an absent-row fallback must still be read from its owning surface at runtime.

## P3 — Clean Live Contracts With Lossless Persisted History
- **Scope**: APIs, worker payloads, review lifecycles, D1 schemas and historical review evidence.
- **Tradeoff order**: One live contract with all callers migrated > additive, forward-only D1 migration > dual live paths or permanent compatibility shims. Preserve old rows, publication journals and historical signals losslessly; never reprice or rewrite historical evidence during a migration.
- **Counter-example**: A rollback may retain inert historical columns, but must not leave obsolete routes or dual readers that make a retired contract live again.

## P4 — Single Authoritative Sources Over Synchronized Copies
- **Scope**: Design tokens, review rules, billing wires, ADR anchors and repeated documentation.
- **Tradeoff order**: One canonical owner > generated artifact > explicit pointer > duplicated copy. Generate token outputs from their single source, sync `DESIGN.md`, and run `scripts/design-system-check.ts` for fixture/frontmatter parity; workspace `customRules` and base-SHA-only in-repo instructions `.mstar-inspector.md` / `.github/mstar-inspector.md` are distinct rule layers, with in-repo instructions subordinate to workspace/repository rules; cite ADR symbols, tables, migrations or spec headings rather than fragile line numbers.
- **Counter-example**: A historical record may retain a superseded value as history, but runtime consumers must not consult it as a second source.

## P5 — Deterministic Gates and Shape-Only Tests Over Unchecked Prose
- **Scope**: CI, migrations, design drift, image freshness, public boundaries and dependency changes.
- **Tradeoff order**: Executable offline invariant > behavioral contract test > concise review guidance. Use `check-image-inputs.ts`, `check-public-boundary.ts`, `check-adr-anchors.ts`, `billing-wire-fixture.ts --check` and `design-system-check.ts`; assert external dependency shape, never a concrete version, digest or lockfile hash.
- **Counter-example**: Do not automate judgment-heavy visual taste or brittle external-value pins; a single historical incident does not justify a new permanent lint rule.

## P6 — Observed Runtime and Budget Evidence Over Proxy Counts
- **Scope**: Performance claims, review outcomes, monitoring signals and completion evidence.
- **Tradeoff order**: Observed consumer behavior and runtime budgets > closed, typed outcome signals > explicit `unknown` > inferred proxy. Derive review budgets from the frozen attempt deadline, keep `review-result/v1` free of raw runner output and identifiers, and report unavailable telemetry honestly.
- **Counter-example**: Static correctness evidence can justify a fix, but cannot establish model quality, production latency or an unmeasured baseline.

## P7 — Minimal Complete Scope, Progressive UI and Explicit Human Authority
- **Scope**: Features, refactors, dashboard navigation and governance decisions.
- **Tradeoff order**: Smallest complete change > speculative abstraction or extra controls. Default-Omit redundant copy, use searchable selectors for large repository/bot sets, preserve established sections, and show only supported advanced options. Keep recommendation separate from authorization.
- **Counter-example**: Repeated failures with one shared invariant justify fixing the structure, not adding more prose or a second special case.

## Autonomy Tiers & Revocation (L0 / L1)
- **L0 — Mandatory stop**: Ask the Owner before security/auth/secrets/billing changes, merge/publish/GA, irreversible D1 or API contracts, unresolved `P#` conflicts, guardrail breaches, or acting in an uncalibrated domain (`<85%` on `<5` close-call cases).
- **L1 — Opt-in reversible autonomy**: Act only after explicit delegation for that decision class, with reversible scope, an applicable `P#`, a clean read-only probe and an async Decision Log recording rationale, evidence, calibration source and rollback.
- **Single-override revocation**: One Owner override demotes that L1 class to L0 immediately; restore it only after adding the counter-example and recalibrating.
