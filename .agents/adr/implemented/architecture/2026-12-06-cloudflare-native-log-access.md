# ADR: Use Cloudflare-native surfaces for review log access

Status: implemented — structured Worker logs, the compact attempt-event mirror, runner correlation, native retention/observability settings and the operator workflow have landed
Spec: docs/specs/architecture/ai-dense-review-logging.md § Cloudflare-native projection

## Problem

The [durable attempt event record](2026-12-06-durable-attempt-log-contract.md) gives every admitted review one ordered, attempt-correlated D1 ledger. Its [read path](../../../../docs/specs/architecture/ai-dense-review-logging.md#read-path) is a library contract, not a convenient operator surface: the readers have no product callers, so an investigation otherwise depends on manual SQL or on a permission-bound live tail.

The other execution planes already expose useful native views, but they are disconnected. Workers Logs are short-lived and, before this decision, the Worker sinks pre-serialized objects, which prevented Cloudflare Query Builder from treating their fields as structured columns. Workflow history knows the step, retry and error state; Queues knows health and dead-letter state; Containers sees the container application's output. None of those surfaces shared a reliable operator entry point, and the paid runner's stdout cannot carry diagnostics because it is the result envelope.

The access path must make an attempt easy to find across Cloudflare's native surfaces without creating a second log store or a product-owned query API. It must preserve the existing evidence boundary: D1 remains canonical, native logs are supplemental, and correlation must not require secrets, raw prompts, tool arguments, model output, environment values or streamed content.

## Decision

Use Cloudflare-native Observability, Workflows, D1 Console, Queues and Containers surfaces as the default operator path. No product log API, log CLI, custom query service, Tail Worker or default Logpush pipeline is introduced.

The application emits Worker diagnostics as structured objects rather than pre-serialized JSON strings. At the validated attempt-event boundary it also mirrors one compact, best-effort object per event into Workers Logs. The mirror carries only `log_type`, `attempt_id`, `delivery_key`, `workflow_instance`, `ts`, `source`, `event`, `phase`, `stage`, `outcome`, `error_code` and `duration_ms`; it omits `data`, `content` and every raw or secret-bearing value. Identifier values are redacted for the projection only, while D1 keeps the canonical identity. The D1 batch is dispatched before mirroring, so a throwing mirror cannot prevent the write attempt; the original function-entry deadline remains the single bound.

`attempt_id` remains the cross-surface key. The Workflow instance id equals the attempt UUID. Facts that precede attempt creation retain `delivery_key` until the existing handoff backfill binds them. Structured runner stderr diagnostics are stamped with `attempt_id` from `MSTAR_ATTEMPT_ID` and reach Workers Logs through the Durable Object's existing sanitized forwarding path; stdout and the paid result envelope are unchanged. Container observability explicitly covers the container application's own output. It is not relied on as the transport for piped `exec()` streams and is not a claim that runner stderr is natively indexed as Container logs.

The native surfaces have distinct, explicit roles:

- **Workers Logs and Observability Query Builder** provide the seven-day structured query and live-tail projection.
- **Workflows instance history** provides step, retry, error and output history, with 30-day success and error retention configured and Issues enabled in both environment configurations.
- **D1 Console** provides the native read surface for the canonical attempt ledger. The existing [30-day prune eligibility](../../../../docs/specs/architecture/ai-dense-review-logging.md#retention) remains the retention boundary; it is not an unconditional guarantee that every row lives for exactly 30 days.
- **Queues Dashboard** remains the queue-health and dead-letter triage surface. It exposes current messages and metrics, not durable message history or native replay.
- **Containers logs** expose the container application's own output in the `containers` dataset for seven days, with observability explicitly enabled for every Durable Object-managed container entry.

Logging and mirroring remain off the decision path: emission does not await diagnostic I/O, throw into review handling, or change admission, paid-step retry or billing semantics, publication, teardown or deadlines. The [operator runbook](../../../../docs/deploy.md#cloudflare-native-review-log-access-read-only-runbook) documents the Dashboard paths, saved-query and monitor definitions, permissions, retention and limitations. This decision creates no live Cloudflare resource.

## Alternatives considered

- **Custom product log API/CLI or query service.** Rejected. It would add an authenticated product surface, duplicate query and authorization semantics, and create another store or read model to secure, operate and keep consistent with D1. The selected direction needs operator access, not a product-owned log plane.
- **D1-only access through manual SQL.** Rejected as the sole operator path, while D1 remains canonical. Manual SQL is awkward during an incident, requires table and retention knowledge, and does not expose Workflow step state, queue health, dead letters or container output. D1 Console stays the canonical ledger surface rather than the only surface.
- **Tail Worker as the default access path.** Rejected. It adds a deployed consumer and another operational path for data that Workers Logs and Query Builder already accept as structured objects. It would also introduce delivery, filtering and retention behavior unrelated to the operator's need to inspect an attempt.
- **Logpush as the primary query plane.** Rejected as the default. A useful durable export still needs a destination, permissions, a job and a query tool; it adds pipeline latency and operational burden without improving the native seven-day investigation path. Logpush does not query or backfill native logs. A separate, explicitly authorized export can be reconsidered if a future requirement exceeds native retention.
- **Cloudflare-native projection with D1 as the canonical ledger.** Selected. It reuses the surfaces that already own each execution plane, adds only compact structured metadata to Workers Logs, and keeps the durable evidence contract intact. Its costs are the seven-day native log window, Cloudflare permission and query constraints, the explicit Container/Workers Logs boundary, and the need to document the operator workflow.

## Consequences

- **Native logs expire after seven days.** An older investigation must fall back to D1 and Workflow history within their own windows; the runbook states that boundary rather than implying that the projection is durable evidence.
- **Cloudflare access is permission-bound.** An operator without the required account permissions may be unable to query history even when the events exist. Dashboard membership and the documented Observability query permission are operator prerequisites, not product tokens exposed to end users.
- **The projection remains a disclosure boundary.** The mirror allowlist is closed, redaction happens before emission, and fields that cannot be proven safe are omitted. A future field added to the compact mirror requires the same review as the canonical envelope.
- **D1 retention is a prune throughput ceiling, not a guarantee.** Sustained arrival above the prune ceiling can leave rows older than the 30-day eligibility window; table size and oldest-row age remain operational checks.
- **Correlation is incomplete before admission.** Pre-attempt facts have no `attempt_id`; the existing `delivery_key` backfill is therefore required, and the Workflow instance id must remain the attempt UUID.
- **Native query and Dashboard constraints can hide detail.** Structured fields improve filtering, but native logs are not a replacement for the bounded D1 event payload or Workflow history. Operators need the documented surface order.
- **Runner stderr and Container logs are different surfaces.** The sanitized Workers Logs forwarding path carries piped runner stderr; Container observability carries the container application's own output. Configuration drift can silently remove either visibility, so both settings remain explicit in every relevant environment.
- **Diagnostic overhead stays bounded.** The mirror is compact and best-effort, shares the canonical write's function-entry deadline, and cannot change a review outcome. Excessive object volume can still increase noise and cost.
- **Operational resources are not created by the decision.** Saved queries, monitors, Issue automations, credentials and any future export remain explicit operator actions. No live Cloudflare resource was created with this record.
