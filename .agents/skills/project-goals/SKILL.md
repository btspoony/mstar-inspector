---
name: project-goals
description: "Mission, subsystem goals, guardrails and real verification pointers for mstar-inspector. Read when prioritizing work or judging whether a change preserves the platform's intended behavior."
sync_commit: "166deaf81a4c807e63a0f16546dd0fbcfa1a9d3e"
kind: "project-goals"
covered_paths: ["README.md", "SECURITY_MODEL.md", "DESIGN.md", ".github/workflows/ci.yml"]
---

# Project Goals — mstar-inspector

## Overall Mission

Provide a Cloudflare-hosted, multi-tenant SaaS GitHub App platform for high-signal, fail-closed automated PR reviews, with self-hosted deployment parity. One Worker serves webhooks, dashboard APIs and the SPA; D1/KV hold durable state; one-shot Cloudflare Sandbox containers run untrusted reviews. Each App supplies its own encrypted credentials, BYOK providers and model chain, while the Worker alone holds publication authority.

## Subsystem Goals & Guardrails

`Status` uses `baseline | tracking | healthy | drifting`; targets remain directional until measured.

| Subsystem | Status | Goal | Target | Guardrail / Signal | Gate / Eval Pointer |
| --- | --- | --- | --- | --- | --- |
| **Worker & Webhooks** (`src/worker/**`) | tracking | Authenticate and route each delivery to the right App and workspace | Zero cross-tenant admission or unauthorized publication | Per-App HMAC, disabled-App 404, maintenance 503, bounded bodies, idempotent admission | `bun test tests/worker/webhooks.test.ts tests/worker/webhook-routing.test.ts tests/worker/dashboard-tenancy.test.ts` |
| **Review Pipeline & Sandbox Runner** (`src/pipeline/**`, `src/workflow/**`, `packages/runner/**`, `packages/shared/**`, `sandbox-image/**`) | tracking | One durable, budgeted paid review per attempt with isolated execution | No paid replay; image and Worker inputs cannot silently diverge | Frozen deadline, at-most-once paid step, stdin-only credentials, read-only sandbox grant, evidence-gated recovery | `bun test tests/pipeline/review-budget.test.ts tests/review/runner.test.ts tests/workflow/review-step.test.ts`; `bun scripts/check-image-inputs.ts --base origin/main` |
| **Dashboard API, Auth & Multi-Tenant Store** (`src/dashboard/**`, `src/store/**`, `migrations/**`) | tracking | Enforce workspace roles and preserve lossless historical state | No IDOR; forward-only additive migrations with unchanged historical meaning | Workspace gate before dispatch, primary reads for security/config, AAD-bound secretbox, additive schema | `bun test tests/worker/dashboard-tenancy.test.ts tests/store/migration.test.ts tests/store/review-config-override-migration.test.ts`; `bun scripts/check-adr-anchors.ts` |
| **Billing/Credits/Admin** (`src/admin/**`, `src/contracts/billing*.ts`, `src/store/billing-*.ts`, `src/dashboard/billing-*.ts`, `src/worker/billing-*.ts`) | tracking | Keep commercial authority local, auditable and consistent across reads | No outbound billing fetch, historical repricing or tenant-controlled platform knobs | Shared wire schemas, immutable catalogs, signed events, audited writes | `bun test tests/contracts/billing-wire.test.ts tests/integration/billing-gateway-roundtrip.test.ts tests/admin/review-signal-settings.test.ts`; `bun scripts/billing-wire-fixture.ts --check` |
| **Dashboard SPA & Dawn Brass Design System** (`src/spa/**`, `src/design-system/**`, `src/i18n/**`, `DESIGN.md`) | tracking | Calm, accessible, searchable console with one token authority | Zero generated-token or document drift; no redundant default copy | Manual dark-default dual theme, 4.5:1 text and 3:1 non-text contrast, EN/ZH key parity, Default-Omit | `bun scripts/design-system-check.ts`; `bun test tests/spa/bundle-budget.test.ts tests/spa/admin-surface.test.ts`; `bun run build:spa` |
| **Review Rules, Remote MCP & Feedback Loop** (`packages/shared/src/review-rules.ts`, `src/mcp/**`, `src/store/finding-feedback.ts`) | tracking | Turn trusted configuration and finding feedback into better reviews | Rules resolve per field; MCP stays workspace-scoped; feedback remains evidence, not verdict | Base-SHA-only in-repo rules, path-ignore zero-model short-circuit, bearer/OAuth auth, Pro gate on SaaS, immediate token revocation | `bun test tests/shared/review-rules.test.ts tests/worker/mcp-endpoint.test.ts tests/worker/mcp-tools-v2.test.ts tests/store/finding-feedback.test.ts` |
| **CI, Release & Public Boundary** (`.github/workflows/**`, `scripts/**`, `.agents/adr/**`) | tracking | Make every deployable change reproducible and publicly safe | Clean checks and shards on the exact SHA; zero private identifiers or stale anchors | Offline gates, shape-only dependency assertions, current ADR anchors, frozen installs | `bun run typecheck`; `bun scripts/check-public-boundary.ts`; `bun scripts/check-adr-anchors.ts`; `bun test --shard=N/8 --isolate` |

## Cross-Cutting North Stars

1. **Security is a product property**: fail closed at tenant, credential, sandbox and publication boundaries; never borrow another App's authority.
2. **Durable evidence over optimistic claims**: persist paid work and publication proof before external effects; represent missing facts as `unknown`.
3. **One source, many checked consumers**: generate tokens and fixtures, resolve effective settings once, and retire live duplicates decisively.
4. **High-signal automation**: prefer deterministic offline gates and observed runtime outcomes to proxy counts, brittle pins or unchecked prose.
5. **Human authority stays explicit**: billing, secrets, irreversible contracts and release authorization remain Owner/operator decisions, not silent defaults.
