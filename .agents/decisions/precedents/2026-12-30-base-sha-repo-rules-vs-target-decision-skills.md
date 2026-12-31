---
status: active
principles: [P1, P4]
subsystems: [review-rules-mcp-feedback, review-pipeline-sandbox]
reconsider_trigger: "An Owner-approved product requirement adds another reviewed-repository instruction source or changes the trusted base-SHA ingestion contract."
source_type: owner-decision
---

# Base-SHA repository rules, not target decision skills

## Ruling

Keep `.mstar-inspector.md` and `.github/mstar-inspector.md`, read strictly from the PR base commit SHA, plus workspace `customRules` as the single repository-rules surface. The review product never reads a target repository's `.agents/skills/*` decision files.

## Context

Reviewed repositories contain untrusted contributor content. The base-SHA instructions are bounded, redacted, fenced, and subordinate to the output schema. Target-repo development skills answer a different question for contributors and have no authorization or provenance contract for review execution. Remote MCP remains workspace-scoped and exposes the existing rules through its authorized tools.

## Counter-example

This repository's own `.agents/decisions/` corpus governs work in this checkout. It is not a template to inject into customer reviews.

## Evidence

- `AGENTS.md` § Configuration surfaces (hard rule).
- `README.md` § Review rules, scope and in-repo instructions.
- `docs/specs/feature/review-rules-and-scope.md` § 5. Custom rules trust and fence boundary (normative) and § 11. Protected base-branch instructions (normative).
