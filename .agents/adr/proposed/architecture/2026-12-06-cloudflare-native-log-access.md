# ADR: Use Cloudflare-native surfaces for review log access

Status: proposed — the native projection, retention settings, and operator workflow have not landed yet; this record fixes the access decision before implementation
Spec: docs/specs/architecture/ai-dense-review-logging.md § Read path, docs/specs/architecture/ai-dense-review-logging.md § Retention

## Problem

The [durable attempt event record](../../implemented/architecture/2026-12-06-durable-attempt-log-contract.md) gives every admitted review one ordered, attempt-correlated D1 ledger. Its [read path](../../../../docs/specs/architecture/ai-dense-review-logging.md#read-path) is a library contract, not a convenient operator surface: the readers have no product callers, so an investigation currently depends on manual SQL or on a permission-bound live tail.

The other execution planes already expose useful native views, but they are disconnected. Workers Logs are short-lived and the current Worker sinks pre-serialize objects, which prevents Cloudflare Query Builder from treating their fields as structured columns. Workflow history knows the step, retry, and error state; Queues knows health and dead-letter state; Containers sees runner output. None of those surfaces shares a reliable operator entry point today, and the paid runner's stdout cannot carry diagnostics because it is the result envelope.

The access path must therefore make an attempt easy to find across Cloudflare's native surfaces without creating a second log store or a product-owned query API. It must preserve the existing evidence boundary: D1 remains canonical, native logs are supplemental, and correlation must not require secrets, raw prompts, tool arguments, model output, environment values, or streamed content.

## Proposal

Use Cloudflare-native Observability, Workflows, D1 Console, Queues, and Containers surfaces as the default operator path. Do not add a product log API, log CLI, custom query service, Tail Worker, or default Logpush pipeline.

The application will emit Worker diagnostics as structured objects rather than pre-serialized JSON strings. At the validated attempt-event boundary it will also mirror one compact, best-effort object per event into Workers Logs. The mirror will carry only `log_type`, `attempt_id`, `delivery_key`, `workflow_instance`, `ts`, `source`, `event`, `phase`, `stage`, `outcome`, `error_code`, and `duration_ms`; it will omit `data`, `content`, and every raw or secret-bearing value. This gives Query Builder correlation and filtering fields without making Cloudflare a second canonical event store.

`attempt_id` will remain the cross-surface key. The Workflow instance id already equals the attempt UUID and will stay that way. Facts that precede attempt creation will retain `delivery_key` until the existing handoff backfill binds them. The paid runner will stamp structured stderr diagnostics with `attempt_id` while leaving stdout and the paid result envelope unchanged.

The native surfaces will have distinct, explicit roles:

- **Workers Logs and Observability Query Builder** provide the seven-day structured query and live-tail projection.
- **Workflows instance history** provides step, retry, and error history, with success and error retention set to 30 days and Issues enabled for staging and production.
- **D1 Console** provides the native read surface for the canonical attempt ledger. The existing [30-day prune eligibility](../../../../docs/specs/architecture/ai-dense-review-logging.md#retention) remains the retention boundary; it is not an unconditional guarantee that every row lives for exactly 30 days.
- **Queues Dashboard** remains the queue-health and dead-letter triage surface.
- **Containers observability** exposes runner stderr and process diagnostics, with observability explicitly enabled for every Durable Object-managed container entry rather than inherited by omission.

Logging and mirroring will remain off the decision path: emission will not await diagnostic I/O, throw into review handling, or change admission, paid-step retry or billing semantics, publication, teardown, or deadlines. The operator workflow will document the exact Dashboard paths, saved-query definitions, and monitor definitions; this decision does not create live Cloudflare resources.

## Alternatives considered

- **Custom product log API/CLI or query service.** Rejected. It would add an authenticated product surface, duplicate query and authorization semantics, and create another store or read model to secure, operate, and keep consistent with D1. The selected direction needs operator access, not a product-owned log plane.
- **D1-only access through manual SQL.** Rejected as the sole operator path, while D1 remains canonical. Manual SQL is awkward during an incident, requires table and retention knowledge, and does not expose Workflow step state, queue health, dead letters, or container output. D1 Console stays the canonical ledger surface rather than the only surface.
- **Tail Worker as the default access path.** Rejected. It adds a deployed consumer and another operational path for data that Workers Logs and Query Builder already accept as structured objects. It would also introduce delivery, filtering, and retention behavior unrelated to the operator's need to inspect an attempt.
- **Logpush as the primary query plane.** Rejected as the default. A useful durable export still needs a destination, permissions, a job, and a query tool; it adds pipeline latency and operational burden without improving the native seven-day investigation path. A separate, explicitly authorized export can be reconsidered if a future requirement exceeds native retention.
- **Cloudflare-native projection with D1 as the canonical ledger.** Selected. It reuses the surfaces that already own each execution plane, adds only compact structured metadata to Workers Logs, and keeps the durable evidence contract intact. Its costs are the seven-day native log window, Cloudflare permission and query constraints, and the need to document the operator workflow.

## Acceptance criteria

- No product log API, log CLI, custom query service, Tail Worker, or default Logpush pipeline is introduced.
- Worker diagnostics consumed by Query Builder are emitted as structured objects, and each validated attempt event produces one compact Workers Logs mirror containing only the approved metadata fields.
- The mirror and runner stderr never contain `data`, `content`, raw payloads, prompts, tool arguments, model output, environment values, or secrets; paid stdout remains unchanged.
- `attempt_id` correlates the mirror, runner stderr, and Workflow instance; pre-attempt facts remain reachable through `delivery_key` and the existing backfill.
- D1 remains the canonical attempt ledger, Workers/Containers logs remain a seven-day supplemental projection, Workflow success and error retention is 30 days, and staging and production enable Issues.
- Every Durable Object-managed container entry explicitly enables observability, and the configuration parity check covers staging and production shapes.
- Diagnostic emission does not await I/O or change review outcomes, admission, paid-step retry or billing behavior, publication, teardown, or deadlines.
- The operator documentation gives working native paths and query or monitor definitions for attempt lookup, failures, settlement unknowns, queue health, and container output, and the record is promoted only when the behavior it describes has landed.

## Risks

- **Native logs expire after seven days.** An older investigation must fall back to D1 and Workflow history; the runbook must state that boundary rather than imply that the projection is durable evidence.
- **Cloudflare access is permission-bound.** An operator without the required account permissions may be unable to query history even when the events exist. The workflow must name the required access without adding a product token or API.
- **The projection can become a disclosure boundary.** A future field added to the compact mirror could carry raw or sensitive content. The allowlist must stay closed, redaction must happen before emission, and fields that cannot be proven safe must be omitted.
- **D1 retention is a prune throughput ceiling, not a guarantee.** Sustained arrival above the prune ceiling can leave rows older than the 30-day eligibility window; table size and oldest-row age remain operational checks.
- **Correlation can be incomplete before admission.** Pre-attempt facts have no `attempt_id`; the existing `delivery_key` backfill is therefore required, and the Workflow instance id must remain the attempt UUID.
- **Native query and Dashboard constraints can hide detail.** Structured fields improve filtering, but native logs are not a replacement for the bounded D1 event payload or Workflow history. Operators need the documented surface order.
- **Diagnostic overhead must stay bounded.** Excessive object volume can increase noise and cost, and a throwing log sink could affect a review. Emission must remain compact, best-effort, and outside decision-path waits.
- **Configuration drift can silently remove visibility.** Container observability, Workflow retention, and Issues settings must be explicit in every relevant environment and protected by the configuration parity check.
