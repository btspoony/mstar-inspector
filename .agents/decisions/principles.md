---
kind: "principles"
sync_commit: "4950d14192742da5266a65323a0ef3763262c4d1"
covered_paths:
  - "AGENTS.md"
  - "SECURITY_MODEL.md"
  - "DESIGN.md"
---

# Principles

Apply these priority-ordered tie-breakers when valid approaches compete. Concrete rulings live in `precedents/`.

## P1 — Security and tenant isolation first
- **Scope**: Authentication, authorization, secrets, tenant data, repository credentials, and operator boundaries.
- **Tradeoff order**: Least privilege and workspace isolation > operator convenience > feature breadth.
- **Counter-example**: UI-only polish with no trust-boundary effect need not become a security redesign.

## P2 — Put tunables on the narrowest runtime surface
- **Scope**: Operator, workspace, and per-App settings; credential lifecycle.
- **Tradeoff order**: Owner-scoped runtime configuration > deployment constants; rotatable D1 secretbox rows > bindings.
- **Counter-example**: Protocol invariants, hard platform caps, and the root encryption key are not tunables.

## P3 — Keep repository rules on the base-SHA product surface
- **Scope**: Review instructions and repository policy ingestion.
- **Tradeoff order**: `.mstar-inspector.md` / `.github/mstar-inspector.md` at the PR base SHA plus workspace `customRules` > target-repo agent skills.
- **Counter-example**: This repository's own development corpus is for contributors, not input to reviewed pull requests.

## P4 — Fail closed and publish only evidence-shaped facts
- **Scope**: Missing bindings, malformed signals, publication, Check Runs, and cross-boundary payloads.
- **Tradeoff order**: Explicit refusal or unknown > optimistic success; closed enums and checked identifiers > free-form forwarding.
- **Counter-example**: Documented optional lanes may be absent, and absent in-repo instructions intentionally fail open.

## P5 — Default-Omit explanatory copy
- **Scope**: Dashboard headings, empty states, and interface descriptions.
- **Tradeoff order**: A short non-obvious consequence, permission boundary, inheritance rule, unit/time scope, or prerequisite > restating visible controls.
- **Counter-example**: Keep copy that prevents a costly misunderstanding or states an action's prerequisite.

## P6 — Keep comment and Check gate status parity-locked
- **Scope**: PR review header, review gate evaluation, and Check Run conclusions.
- **Tradeoff order**: One `evaluateReviewGate` outcome via `gatePassed` > independently rendered score/verdict heuristics.
- **Counter-example**: Execution diagnostics may describe failure causes, but must never invent a passed review gate.

## P7 — Make large choices searchable
- **Scope**: Repository, bot, and other selectors whose option sets can grow with tenant data.
- **Tradeoff order**: Searchable selection > a plain dropdown; preserve established settings and ownership section boundaries.
- **Counter-example**: A tiny fixed enum is clearer as a segmented control or radio group.
