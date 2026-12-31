---
status: active
principles: [P2, P1]
subsystems: [billing-credits-admin, dashboard-api-store]
reconsider_trigger: "A reviewed runtime setting has no safe owning scope, or a credential must support scopes or automated rotation beyond the bounded D1 key pool."
source_type: adr
---

# Runtime configuration surfaces over constants and bindings

## Ruling

Non-secret tunables belong to the narrowest owning runtime surface: `review_runtime_settings` for platform constraints, workspace settings for tenant review behavior, and per-App settings for model chains and policy. Rotatable credentials live in D1 secretbox rows under row-bound AAD, with mint-once, metadata-only list, and revoke admin flows. `DASHBOARD_ENCRYPTION_KEY` is the sole deploy-time binding exception because it protects the stored credentials themselves.

## Context

A source constant or deployment variable hides who owns a setting and makes routine changes require code or deploys. A single-valued secret binding likewise makes rotation disruptive and revocation deployment-coupled. Runtime surfaces keep authority visible; AAD-bound ciphertext prevents copying a credential row into another identity context.

## Counter-example

Protocol limits, wire-format sizes, enum values, hard platform caps, and the root encryption key remain invariants. A default is still the absent-row fallback of its owning configuration surface, not a second constant.

## Evidence

- `AGENTS.md` § Configuration surfaces (hard rule).
- `SECURITY_MODEL.md` § Existing controls (from code).
- `.agents/adr/implemented/architecture/2026-12-21-signed-ops-control-plane.md` § Decision and § Consequences.
- `docs/specs/architecture/operator-admin-surface.md` § 3.10 Signed Ops commercial control plane and § 3.11 Ops control plane credentials.
