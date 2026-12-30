---
kind: "goals"
sync_commit: "ac32e8a78f06e130c05d64643f3fdc4eaaaf520d"
covered_paths:
  - "README.md"
  - "SECURITY_MODEL.md"
  - "DESIGN.md"
  - ".github/workflows/ci.yml"
---

# Project Goals

## Overall Mission

Serve self-hosted and SaaS teams with isolated, evidence-backed automated PR reviews: one-shot sandbox execution, tenant-owned credentials and configuration, truthful publication, and actionable findings without granting reviewers code-write or merge authority.

## Subsystem Goals & Guardrails

| Subsystem | Status | Goal | Baseline -> Target | Guardrail / Signal | Gate / Eval Pointer |
| --- | --- | --- | --- | --- | --- |
| **review-rules-mcp-feedback** | healthy | Reliable scoped rules, feedback promotion, reruns, and workspace-scoped MCP | current contracts -> preserve behavior while extending | Base-SHA repo instructions; manager-only mutations; tenant-scoped MCP | `docs/specs/feature/review-rules-and-scope.md`; `bun test tests/worker/review-rules-routes.test.ts tests/worker/inline-feedback.test.ts` |
| **review-pipeline-sandbox** | healthy | Reproducible isolated reviews with crash-safe publication and recovery | current one-shot pipeline -> no stale Worker/image pairs | Read-only repository-scoped sandbox grant; publication proof; image-input freshness | `docs/specs/feature/review-lifecycle.md`; `bun test tests/pipeline/sandbox.test.ts tests/pipeline/comment.test.ts`; `bun scripts/check-image-inputs.ts --base origin/main` |
| **worker-webhooks** | healthy | Authenticated per-App routing and bounded trigger classification | current HMAC delivery -> zero unauthorized enqueue | Signature and body bounds; bot/mention policy; idempotent delivery handling | `docs/specs/feature/review-trigger-policy.md`; `bun test tests/worker/webhooks.test.ts tests/worker/webhook-routing.test.ts` |
| **billing-credits-admin** | tracking | Exact Credits accounting and operator-controlled commercial state | canonical event ledger -> preserve replay and projection parity | BigInt money; immutable catalog snapshots; atomic entitlement/audit writes | `docs/specs/architecture/billing-and-credits.md`; `bun scripts/billing-wire-fixture.ts --check`; `bun test tests/integration/billing-gateway-roundtrip.test.ts` |
| **dashboard-api-store** | healthy | Tenant-isolated APIs and durable lifecycle state | current D1 model -> no cross-workspace reads or writes | Workspace gate; scoped queries; closed response contracts; bounded retention | `docs/specs/feature/repository-target-model.md`; `bun test tests/worker/dashboard-tenancy.test.ts tests/worker/dashboard.test.ts` |
| **dashboard-spa-design-system** | tracking | Coherent dual-theme console with accessible, searchable controls | Dawn Brass tokens -> zero generated-token drift | Semantic tokens; contrast; Default-Omit copy; Review/Repository and Bot/App splits | `DESIGN.md`; `bun scripts/design-system-check.ts`; `bun run build:spa` |
| **operator-admin-surface** | healthy | Audited SaaS operations without widening tenant authority | current admin and signed Ops surfaces -> preserve fail-closed admission | Operator 404 boundary; time-boxed read-only support; rotatable AAD-bound secrets | `docs/specs/architecture/operator-admin-surface.md`; `bun test tests/worker/operator-access.test.ts tests/worker/ops-commercial.test.ts`; `bun scripts/check-public-boundary.ts` |

## Cross-Cutting North Stars

1. **Truthful state**: unconfirmed, malformed, and incomplete outcomes stay visibly distinct from success in APIs, comments, Checks, and dashboards.
2. **One authority per fact**: runtime settings, token sources, gate decisions, billing schemas, and generated assets have one owning surface and its automated check.
3. **Bounded trust**: PR content and tenant input remain untrusted; credentials and cross-tenant data never cross their declared boundary.
4. **Offline proof first**: changed contracts ship with deterministic local gates; live-provider claims require separately authorized evidence.
