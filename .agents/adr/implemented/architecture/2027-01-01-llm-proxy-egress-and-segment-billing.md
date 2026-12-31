# ADR: Zero-key LLM proxy, locked sandbox egress and per-segment proxy billing

Status: implemented — the container holds only an opaque capability token against a frozen DO record; `LlmProxyGateway` + `KeyCooldownV1` rotate app keys and scrub responses; `EgressPassThroughGateway` isolates egress; alias-mode segments are billed before their first upstream call into `proxy_call_ledger`
Spec: docs/specs/architecture/llm-proxy-and-egress-isolation.md § Proxy request handling

## Problem

Running model traffic from a review sandbox directly with the App's provider keys means a compromised container or prompt can read every BYOK key in the pickup pool, reach arbitrary internet hosts, and bypass per-bot Credit accounting. Moving key custody to the Worker needs a loopback credential-free protocol, a per-key health memory so one bad key does not fail the whole pool, a response scrubber so the upstream cannot echo the key back, an egress allowlist that still lets the container fetch GitHub and its review input, and a per-call ledger so multi-bot fallback (own bot → shared bot) is billed once per serving segment instead of once up front.

## Decision

### Runtime switch and frozen policy

`platform.llm_proxy_enabled` (default off, audited `runtime.llm_proxy_enabled.set`) turns the proxy path on for reviews; `platform.llm_proxy_policy` stores the validated 17-field `LlmProxyPolicy` (`parseLlmProxyPolicy`, `LLM_PROXY_POLICY_FIELDS`). When enabled, the prepare phase skips the upfront Credit reservation and freezes a multi-bot fallback plan (`buildFallbackPlan`) that is revalidated at launch; when disabled or degraded, the legacy direct-key path runs unchanged.

### Capability token and Worker-side key custody

The runner receives only `mstcap_`-shaped capability token and the Cloudflare CA bundle path. The `SandboxV1` DO holds the `CapabilityRecord` (digest, provider endpoints, models, call budget, expiry, policy, alias/bot map) and resolves the real keys through `createAppConfigStore` only inside `handleLlmProxyRequest`. Upstream headers are built there (`buildUpstreamHeaders`), responses pass `filterResponseHeaders`, and bodies are scrubbed of the exact real key (SSE per complete frame, bounded errors, alias chunk scrubbing). Key ids are 16-hex `providerKeyId` digests; plaintext keys never reach telemetry or the ledger.

### Rotation, cooldown and budgets

Pre-first-byte failures (`401`/`403`/`429`/`5xx`, connect reset, first-byte failure) rotate through the eligible pool up to `maxKeyAttempts`, bounded by the capability deadline minus a fallback reserve (`fallbackReservePct`/`fallbackReserveCapMs`) and by per-attempt/per-request/retry budgets. `KeyCooldownV1` is one SQLite Durable Object (`KEY_COOLDOWN`, wrangler migration `v4`) per bot (`key-cooldown:<appId>`) storing a `CooldownRecord` under `cooldown:<provider>:<keyId>`; cooldown durations map auth/revocation/rate-limit/server-error classes to policy values with `Retry-After` clamping and exponential backoff. A non-retryable 4xx never rotates keys.

### Locked egress with scoped pass-through

With the proxy enabled, `SandboxV1.provision` sets `enableInternet: false` and intercepts only `llm-proxy.internal` (to `LlmProxyGateway`), `github.com`/`api.github.com` and the configured review-input R2 origin (to `EgressPassThroughGateway`). The pass-through accepts HTTPS to the exact host with no port/userinfo/traversal, forwards untouched with `redirect: "manual"`, and refuses everything else closed (`403`, `x-should-retry: false`).

### Segment billing and call ledger

Alias mode charges each serving bot segment once before its first upstream call (`ensureSegmentCharged`, keyed by `${attemptId}:${botId}` in DO storage): SaaS authorizes through `authorizeReviewExecution` with `segmentExecutionToken`, then `chargeUsage` writes the segment usage row and Credit hold (`billing_credit_holds.segment_id`). Every upstream attempt appends to `proxy_call_ledger` (`migrations/0177_proxy_segment_billing.sql`, `PRIMARY KEY (attempt_id, call_seq)`, indexed by `segment_id`) with its outcome and sanitized token usage. Ledger or diagnostic-log failures never alter the proxy response. Every attempt emits a best-effort `proxy_key_attempt` event with `source: "proxy"`.

## Alternatives considered

- **Give the sandbox the app keys and restrict egress only.** Rejected: key exposure to model-controlled code is the threat the proxy exists to remove, and key rotation/cooldown would need to live in the image.
- **Proxy only the LLM host and leave the internet open.** Rejected: an open sandbox can exfiltrate prompts or fetch arbitrary origins; locked `enableInternet: false` with an explicit GitHub/R2 pass-through keeps the required reads working while denying everything else.
- **Keep one upfront Credit hold for the whole attempt.** Rejected: multi-bot fallback can serve different segments (own BYOK vs shared) with different multipliers; billing the serving segment before its first call avoids charging a bot that never ran and attributes the ledger per `segment_id`.
- **Model cooldown in KV or D1.** Rejected: per-key cooldown needs transactional read-modify-write with concurrent requests; the per-bot Durable Object serializes it and expires records by DO alarm/read retention.
- **Forward upstream responses unfiltered.** Rejected: providers can echo key material or arbitrary headers; an allowlist plus exact-key scrubbing is the only closed boundary.

## Consequences

- Fail-closed refusals replace opaque upstream errors: `402 billing_refused`, `403` auth/config drift, `413 request_too_large`, `429` call/cooldown, `502`/`504` upstream failures; the `x-should-retry` header tells callers whether a retry can help.
- Proxy mode requires the `KEY_COOLDOWN` DO binding and the `LlmProxyGateway`/`EgressPassThroughGateway` exports; a missing binding answers `misconfigured` before the container starts.
- A degraded policy read falls back to `DEFAULT_LLM_PROXY_POLICY`; an operator who configures a malformed policy sees `degraded: true` in the runtime console rather than an invented cap.
- Segment billing adds `proxy_call_ledger` and two nullable `billing_credit_holds` columns; no legacy D1 table is dropped.
- A failed ledger write is diagnostic only (`proxy_call_ledger_failed`), so the billing proof of a call is the `usage_events` row, not the ledger.
- Tests prove the refusal/rotation/scrubbing behaviour and the telemetry contract (`tests/worker/llm-proxy.test.ts`, `tests/worker/llm-proxy-multibot.test.ts`, `tests/contracts/proxy-key-attempt-event.test.ts`).
