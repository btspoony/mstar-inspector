# ADR: Use Cloudflare-native surfaces for review log access

Status: implemented — the Cloudflare-native access route is the standing operator path; the linked spec owns its operational contract
Spec: docs/specs/architecture/ai-dense-review-logging.md § Cloudflare-native projection

## Problem

The [durable attempt event record](2026-12-06-durable-attempt-log-contract.md) gives every admitted review one ordered, attempt-correlated D1 ledger. Its [read path](../../../../docs/specs/architecture/ai-dense-review-logging.md#read-path) is a library contract, not a convenient operator surface: the readers have no product callers, so an investigation otherwise depends on manual SQL or on a permission-bound live tail.

The other execution planes already expose useful native views, but they are disconnected. Workers Logs are short-lived and, before this decision, the Worker sinks pre-serialized objects, which prevented Cloudflare Query Builder from treating their fields as structured columns. Workflow history knows the step, retry and error state; Queues knows health and dead-letter state; Containers sees the container application's output. None of those surfaces shared a reliable operator entry point, and the paid runner's stdout cannot carry diagnostics because it is the result envelope.

The access path must make an attempt easy to find across Cloudflare's native surfaces without creating a second log store or a product-owned query API. It must preserve the existing evidence boundary: D1 remains canonical, native logs are supplemental, and correlation must not require secrets, raw prompts, tool arguments, model output, environment values or streamed content.

## Decision

Use Cloudflare-native Observability, Workflows, D1 Console, Queues and Containers surfaces as the default operator path. No product log API, log CLI, custom query service, Tail Worker or default Logpush pipeline is introduced.

D1 remains the canonical attempt ledger. The native route uses structured Worker logging and a compact, best-effort Workers Logs projection for correlation and filtering, not a second canonical store. The [Cloudflare-native projection spec](../../../../docs/specs/architecture/ai-dense-review-logging.md#cloudflare-native-projection) owns the exact projection allowlist, emission order, redaction, correlation carriers, retention settings and surface boundaries; this record owns why that route was chosen.

`attempt_id` remains the cross-surface key, the Workflow instance id equals the attempt UUID, and pre-attempt facts remain reachable through `delivery_key` until the existing backfill binds them. Runner stderr stays on the existing sanitized Workers Logs forwarding path. Container observability covers the container application's own output and is not relied on as the transport for piped `exec()` streams.

Logging and mirroring remain off the decision path: they do not await diagnostic I/O, throw into review handling, or change admission, paid-step retry or billing semantics, publication, teardown or deadlines. The [operator runbook](../../../../docs/deploy.md#cloudflare-native-review-log-access-read-only-runbook) owns the Dashboard workflow, permissions, saved-query and monitor guidance, and limitations. This decision creates no live Cloudflare resource.

## Alternatives considered

- **Custom product log API/CLI or query service.** Rejected. It would add an authenticated product surface, duplicate query and authorization semantics, and create another store or read model to secure, operate and keep consistent with D1. The selected direction needs operator access, not a product-owned log plane.
- **D1-only access through manual SQL.** Rejected as the sole operator path, while D1 remains canonical. Manual SQL is awkward during an incident, requires table and retention knowledge, and does not expose Workflow step state, queue health, dead letters or container output. D1 Console stays the canonical ledger surface rather than the only surface.
- **Tail Worker as the default access path.** Rejected. It adds a deployed consumer and another operational path for data that Workers Logs and Query Builder already accept as structured objects. It would also introduce delivery, filtering and retention behavior unrelated to the operator's need to inspect an attempt.
- **Logpush as the primary query plane.** Rejected as the default. A useful durable export still needs a destination, permissions, a job and a query tool; it adds pipeline latency and operational burden without improving the native seven-day investigation path. Logpush does not query or backfill native logs. A separate, explicitly authorized export can be reconsidered if a future requirement exceeds native retention.
- **Cloudflare-native projection with D1 as the canonical ledger.** Selected. It reuses the surfaces that already own each execution plane, adds only compact structured metadata to Workers Logs, and keeps the durable evidence contract intact. Its costs are the seven-day native log window, Cloudflare permission and query constraints, the explicit Container/Workers Logs boundary, and the need to document the operator workflow.

## Consequences

- **Native logs expire after seven days.** An older investigation must fall back to D1 and Workflow history within their own windows; the runbook states that boundary rather than implying that the projection is durable evidence.
- **Cloudflare access is permission-bound.** An operator without the required account permissions may be unable to query history even when the events exist. Dashboard membership and the documented Observability query permission are operator prerequisites, not product tokens exposed to end users.
- **The projection remains a disclosure boundary.** Its allowlist and redaction rules live in the spec and require the same review as the canonical envelope when they change; fields that cannot be proven safe must stay out of the native projection.
- **D1 retention is a prune throughput ceiling, not a guarantee.** Sustained arrival above the prune ceiling can leave rows older than the 30-day eligibility window; table size and oldest-row age remain operational checks.
- **Correlation is incomplete before admission.** Pre-attempt facts have no `attempt_id`; the existing `delivery_key` backfill is therefore required, and the Workflow instance id must remain the attempt UUID.
- **Native queries cannot carry every canonical field.** The compact projection improves correlation but omits event payloads, so classifications such as settlement kind and budget cut kind require the D1 ledger. Operators need the documented surface order rather than treating Workers Logs as a complete mirror.
- **Runner stderr and Container logs are different surfaces.** The sanitized Workers Logs forwarding path carries piped runner stderr; Container observability carries the container application's own output. Conflating them would create a false retention and indexing guarantee.
- **Diagnostic overhead stays bounded.** The projection is compact and best-effort, shares the canonical write's function-entry deadline, and cannot change a review outcome. Excessive object volume can still increase noise and cost.
- **Operational resources are not created by the decision.** Saved queries, monitors, Issue automations, credentials and any future export remain explicit operator actions. No live Cloudflare resource was created with this record.
