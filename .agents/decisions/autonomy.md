---
kind: "autonomy"
sync_commit: "86ac0f63ea5cd0f02f039048f0f24489bb3bc6b0"
covered_paths:
  - "AGENTS.md"
  - "SECURITY_MODEL.md"
---

# Autonomy Tiers & Revocation

## L0 — Mandatory stop (ask Owner first)

- Security, auth, authorization, secrets, billing, irreversible data changes, or public API/wire contracts.
- Merge, publish, release, GA, or deployment authorization.
- Unresolved principle conflicts (`P#` vs `P#`) or a subsystem guardrail breach.
- Domains without a calibrated close-call evaluation or with less than 85% agreement.

## L1 — Opt-in reversible autonomy

- Active only for a decision class the Owner explicitly delegated; delegation is never inferred from access or prior approval of another class.
- Requires a reversible change, unambiguous `P#` coverage, and a clean live read-only probe.
- Record an async Decision Log entry citing the governing `P#`, probe evidence, rollback command, and calibration source before acting.
- Stop and ask when the probe cannot run cleanly, the rollback is unproven, or the change crosses an L0 boundary.

## Single-override revocation ledger

Any single Owner override in an L1 class immediately demotes that class back to L0 ask-first until a counter-example is added to `principles.md` and the class is recalibrated.

| Date | Class | Override | Status |
| --- | --- | --- | --- |
| — | — | — | — |
