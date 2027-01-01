# Architecture: LLM proxy and egress isolation

## Scope

The zero-key LLM proxy path for review sandboxes: the runtime switch and policy that enable it, the opaque capability token and frozen declaration, the Worker/DO request handler with key rotation, per-key cooldown and retry budgets, credential scrubbing, the container's locked egress and credential-free GitHub/R2 pass-through, per-segment billing with the call ledger, and the proxy telemetry event. Decision history lives in
[the LLM proxy egress and segment billing ADR](../../../.agents/adr/implemented/architecture/2027-01-01-llm-proxy-egress-and-segment-billing.md).

## Current state

### Feature switch and policy

| Setting | Contract |
|---|---|
| `platform.llm_proxy_enabled` | `LLM_PROXY_ENABLED_KEY` in `src/dashboard/runtime-config-store.ts`; reads as a boolean (`"1"`/`"0"`), absent row defaults to `false` (`LLM_PROXY_ENABLED_DEFAULT`). `parseLlmProxyEnabled` / `getLlmProxyEnabled` / `setLlmProxyEnabled`; malformed or unreadable rows answer the default with `degraded: true`. The audited write is `runtime.llm_proxy_enabled.set` in `platform_audit_events`. |
| `platform.llm_proxy_policy` | `LLM_PROXY_POLICY_KEY` in the same store; JSON text validated by `parseLlmProxyPolicy` (`packages/shared/src/llm-proxy-policy.ts`). `parseLlmProxyPolicySetting` / `getLlmProxyPolicy` / `setLlmProxyPolicy`; an absent row answers `DEFAULT_LLM_PROXY_POLICY` with `degraded: false`, while malformed, untrusted or out-of-range rows answer the default with `degraded: true`. The audited write is `runtime.llm_proxy_policy.set`. |

`LlmProxyPolicy` carries seventeen safe-integer fields bounded by `LLM_PROXY_POLICY_FIELDS`: `maxCallsPerAttempt`, `maxKeyAttempts`, `preFirstByteAttemptTimeoutMs`, `preFirstByteTotalBudgetPerRequestMs`, `keyRetryTotalBudgetPerReviewAttemptMs`, `fallbackReserveCapMs`, `fallbackReservePct`, `maxRequestBodyBytes`, the six cooldown durations (`cooldownUnauthorizedMs` 300 000, `cooldownForbiddenGenericMs` 30 000, `cooldownForbiddenCredentialMs` 300 000, `cooldownRateLimitDefaultMs` 30 000, `cooldownRateLimitMinMs` 1 000, `cooldownRateLimitMaxMs` 3 600 000), `cooldownServerErrorBaseMs` 30 000, `cooldownServerErrorMaxMs` 900 000 and `cooldownRetentionMs` 86 400 000. `parseLlmProxyPolicy` rejects anything but a plain object with exactly those seventeen keys in range and ordered cooldown bounds (`cooldownRateLimitMinMs <= cooldownRateLimitMaxMs`, `cooldownServerErrorBaseMs <= cooldownServerErrorMaxMs`).

When the switch is on, the prepare phase skips the upfront `usage-attempt` Credit reservation and builds a frozen multi-bot fallback plan (`buildFallbackPlan`, revalidated by `revalidateFallbackPlanDigest` at launch); when off (or its read degrades to the default), reviews keep the direct provider-key path unchanged. The review container never receives a provider key through this path: `src/pipeline/review-attempt.ts` passes the proxy host (`LLM_PROXY_HOST` = `llm-proxy.internal`) and the Cloudflare CA bundle path (`LLM_PROXY_CA_CERT_PATH`) into the runner environment (`NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `SSL_CERT_FILE`).

Legacy builtin lanes are refused closed in proxy mode rather than forwarded: `legacyLaneSkipReason` / `legacyProviderSkipReason` (`src/pipeline/review-attempt.ts`) classify a legacy provider by its catalog entry and declared lanes into the named `LegacyLaneSkipReason` vocabulary (`missing_catalog_entry`, `unsupported_api`, `invalid_base_url`, `credential_envelope_auth`). `azure` (no `baseUrl`), `cloudflare-ai-gateway` (templated base URL with `<account>`/`<gateway>` placeholders) and `github-copilot` (credential-envelope auth) therefore do not ride the proxy: their lanes are skipped in capability construction and fallback planning, and a default chain or role override that names one fails closed with `proxySupportRefusal` / `ConfigUnresolvedError` naming the provider and refusal reason (`assertCapabilityChainSupported`).

### Capability token and frozen declaration

`packages/shared/src/capability-token.ts` defines the opaque token and the frozen authorization record:

- A token is `mstcap_` followed by 43 base64url characters from 32 random bytes (`mintCapabilityToken`); only its SHA-256 hex digest (`hashCapabilityToken`) is stored as `CapabilityRecord.tokenDigest`.
- `CapabilityRecord` carries `attemptId`, `botId`, `tokenDigest`, `providers` (each `ProxyProviderRecord` names the real upstream `baseUrl` that lives only in DO storage), allowed `models`, `maxCalls`, `expiresAt`, optional `policy`, and the segment-billing identity (`workspaceId`, `appId`, `reviewId`, `level`, `deploymentMode`, `configDigest`). In alias mode it also carries `bots` (`ProxyBotRecord` with frozen per-provider `keyIds`) and `aliases` (`ProxyAliasRecord` per logical provider alias with its bot, provider lanes and models).
- `validateCapabilityRequest` / `validateCapabilityAliasRequest` check method, endpoint (`CAPABILITY_ENDPOINT_PATHS`, or a Google `generateContent` path resolved by `googleModelFromPath`), model allowlist, expiry and call budget; a `max_calls` refusal maps to 429, other refusals to 403.

### Proxy request handling

`LlmProxyGateway` (`src/worker/llm-proxy.ts`) is the loopback `WorkerEntrypoint` the container's intercepted `llm-proxy.internal` requests land on; it forwards to the per-attempt `SandboxV1` DO named by `props.sandboxId`, or answers `502 proxy unavailable` when the binding is absent. The DO's `armLlmProxy(record)` stores the record under `LLM_PROXY_RECORD_KEY` and handles requests through `handleLlmProxyRequest(request, deps)`.

The handler is `POST`-only (`405 method_not_allowed`), requires host `llm-proxy.internal` (`404 not_found`) and a `/<provider-or-alias>/...` pathname (`400 invalid_request`). It then:

1. Requires a well-shaped capability token (`401 unauthorized`), an armed record (`403 not_armed`) and a matching digest (`403 forbidden`).
2. Refuses a revoked DO (`403 revoked`), a missing DB (`503 unavailable`), and a `review_launches` row that is missing, not `launched`, or carries `revoked_ms` (`403 not_launched` / `403 revoked`).
3. Enforces `policy.maxRequestBodyBytes` against both the declared content length and the bounded body read (`413 request_too_large`), and extracts the model from the JSON body (falling back to the Google path model) for telemetry.
4. In alias mode validates the alias request, resolves the alias and matching provider lane (`403 scope` / `403 endpoint`), and arms segment billing and the per-call ledger before the first upstream call. In legacy mode it validates the provider request, picks the lane whose frozen endpoint matches (`403 endpoint`), and uses the record's own bot.
5. Composes the upstream URL (`composeUpstreamUrl`), reserves one call counter slot (`reserveCall`; over budget is `429 max_calls`) and resolves the key pool for the pool bot. In alias mode the resolved key ids must equal the frozen `keyIds` in the record (`403 config_drift`); an empty pool answers `502 upstream_key_missing`.

### Key pool, cooldown and retry budgets

`resolveKeyPool` decrypts the consumer bot's keys through `createAppConfigStore`: custom providers use `getCustomProvidersForConsumer`, built-in providers use `getAppConfig` and `storedKeyCandidates` (runtime id, product id, and the `PROVIDER_RUNTIME_IDS` / `LEGACY_BUILTIN_RUNTIME_IDS` spellings). Every key is identified by `providerKeyId` (16 lowercase hex characters) and never by its plaintext in telemetry or the ledger.

`KeyCooldownV1` (`src/worker/key-cooldown.ts`) is a SQLite Durable Object bound as `KEY_COOLDOWN`; `wrangler.jsonc` migration tag `v4` adds it to `new_sqlite_classes` beside the `Sandbox`/`SandboxV1` (`v1`/`v2`) and `PrReviewCoordinator` (`v3`) classes. One shard per bot is named `key-cooldown:<appId>` (`cooldownShardName`), and each record is stored under `cooldown:<provider>:<keyId>` (`cooldownStorageKey`). A `CooldownRecord` holds only `until_ms`, `reason`, `consecutive_failures`, `generation` and `updated_at_ms` — never a key, header or body. `getActiveMany` returns the active records and deletes expired ones past the retention window passed by the Worker; `recordFailure` upserts one record with `cooldownDurationMs`:

- `http_401` → `cooldownUnauthorizedMs`; `http_403` → `cooldownForbiddenGenericMs`; `http_403_revoked` (body names a revoked or invalid key/credential/token, `isCredentialRevoked403`) → `cooldownForbiddenCredentialMs`.
- `http_429` → `clampRetryAfterMs` of the `Retry-After` header (seconds or HTTP-date) clamped to `[cooldownRateLimitMinMs, cooldownRateLimitMaxMs]`, else `cooldownRateLimitDefaultMs`.
- `http_5xx` and `connect_reset` → exponential backoff `min(cooldownServerErrorMaxMs, cooldownServerErrorBaseMs * 2^(failures-1))`, where `failures` counts consecutive failures while the previous record is still active.
- Every `until_ms` is clamped to the capability's `expiresAt`; a read-only cooldown failure degrades to "no active cooldown" and a write failure is reported in telemetry without changing the proxy response.

Before the loop the handler computes `remainingMs = record.expiresAt - requestStartedMs` (below `MIN_REMAINING_MS` → `504 deadline`), the fallback reserve `min(fallbackReserveCapMs, max(MIN_REMAINING_MS, floor(remainingMs * fallbackReservePct / 100)))`, the key deadline `record.expiresAt - fallbackReserveMs`, and the per-request budget `min(preFirstByteTotalBudgetPerRequestMs, keyDeadlineMs - requestStartedMs)`. All-pool cooldowns answer `429 cooldown` with `retry-after`. `maxKeyAttempts` caps the rotated keys; `decideWillRetry` stops when the per-request budget or key deadline is spent or when `keyRetryTotalBudgetPerReviewAttemptMs` (accumulated in DO storage under `LLM_PROXY_KEY_RETRY_MS_KEY`) is exhausted.

The loop rotates eligible keys only on pre-first-byte failures: connect errors and timeouts, retryable statuses (`401`, `403`, `429`, `5xx`), and an empty/failed first-byte stream. Every attempt's fetch-to-first-byte window is bounded by `min(preFirstByteAttemptTimeoutMs, keyDeadlineMs - now, remaining request budget)`. A non-retryable status (`400`, other 4xx, 3xx) never rotates keys; a `400` whose body names a context-length failure records `context_length`. After the loop returns without a 2xx, `buildRetryOutcome` answers the last status/headers with `x-should-retry: false`, or `504 upstream_timeout` / `502 upstream_error`.

### Credential scrubbing and response streaming

Upstream responses never leak the real key back to the container: `filterResponseHeaders` keeps only the `RESPONSE_HEADER_ALLOWLIST` (`content-type`, `content-encoding`, `retry-after`, `retry-after-ms`, `x-request-id`, `request-id`, `cf-ray`, `x-should-retry`, `cache-control`, any `x-ratelimit-*`) and always drops `FORBIDDEN_RESPONSE_HEADERS` (`authorization`, `x-api-key`, `x-goog-api-key`, `api-key`, `set-cookie`, `www-authenticate`, `proxy-authenticate`). Null-body statuses (`101`, `204`, `205`, `304`) forward no body.

`createFirstByteStream` waits for the first forwardable byte (a complete SSE frame or the first non-SSE chunk) before committing a 2xx, so a pre-first-byte failure still rotates keys. SSE frames are scrubbed per complete frame (`scrubSseFrame`: exact forms of the real key, plus secret shapes on error frames) with `SSE_FRAME_MAX_BYTES` (1 MiB) bounding one frame; an oversized or unscrubbable frame errors the downstream stream without releasing unscrubbed bytes (`scrub_failed`). Alias mode requests an identity encoding, scrubs non-SSE chunks with bounded carry-over (`scrubChunks`) and refuses a non-identity encoded non-SSE body with `502 unscrubbable_encoding`. Non-2xx bodies are read bounded by `MAX_ERROR_BODY_BYTES` (64 KiB) and scrubbed (`scrubErrorBody`). Post-first-byte stream errors are reported as `post_first_byte` and never rotate keys. Upstream auth headers come from `buildUpstreamHeaders` / `buildUpstreamInit` / `upstreamAuthFor` (`packages/shared/src/provider-auth.ts`); `x-opencode-session` is added for `opencode-go`/`opencode-zen` when absent.

### Egress isolation and pass-through

When the switch is on, `SandboxV1.provision` (`src/pipeline/sandbox.ts`) starts the container with `enableInternet: false` (egress mode `locked`) instead of `true` (`open`), and registers loopback interceptors through `container.interceptOutboundHttps`:

- `llm-proxy.internal` → `LlmProxyGateway` with `props.sandboxId`.
- `github.com` and `api.github.com` (`EGRESS_PASS_THROUGH_HOSTS`) → `EgressPassThroughGateway` with `{ host }`.
- When `REVIEW_INPUT_ACCOUNT_ID` and `REVIEW_INPUT_BUCKET_NAME` resolve, the account's R2 S3-compatible origin → `EgressPassThroughGateway` with the scoped rule from `resolveReviewInputPassThrough` (`allowedMethods: ["GET"]`, bucket-scoped `review-input/`, manifest and chunk path prefixes).

A missing gateway export, sandbox id, or invalid R2 configuration answers `misconfigured` (`proxy_gateway_missing` / `proxy_intercept_failed`) before the container starts. The provider key never enters the container; the container holds only the capability token and the CA bundle path.

`EgressPassThroughGateway` (`src/worker/egress-pass-through.ts`) is the loopback `WorkerEntrypoint` for those hosts. `isAllowedPassThroughRequest` accepts only `https:` requests whose `hostname` equals the configured host with no port, userinfo or path traversal (raw or percent-encoded, including `//` and backslashes); R2 origin hosts are accepted only under the regex `^[a-z0-9][a-z0-9-]*\.r2\.cloudflarestorage\.com$` with `GET`-only, validated bucket path prefixes. Any refusal answers `403 egress pass-through refused` with `x-should-retry: false`. The gateway re-checks the R2 rule against `resolveReviewInputPassThrough` before forwarding. Allowed requests are forwarded unchanged with `redirect: "manual"` and no header or credential rewrite/injection.

### Segment billing and call ledger

Migration `migrations/0177_proxy_segment_billing.sql` adds:

- `proxy_call_ledger` — one row per upstream call (`PRIMARY KEY (attempt_id, call_seq)`, index `proxy_call_ledger_segment` on `segment_id`) carrying `segment_id`, `workspace_id`, `bot_id`, `source` (`byok`/`shared`), `multiplier`, `provider`, `model`, `key_id`, `config_digest`, `started_at`, `outcome` and validated `token_usage_json`; no plaintext credential bytes.
- `billing_credit_holds.bot_id` and `billing_credit_holds.segment_id` — the hold attribution for one serving bot segment.

Segment identity is `${attemptId}:${botId}`. In alias mode the handler wires:

- `beforeFirstUpstream`: `ensureSegmentCharged(deps, record, alias, nowMs)` runs once per bot segment (recorded in DO storage under `LLM_PROXY_SEGMENTS_KEY`) before any upstream call. On SaaS it first authorizes the segment through `authorizeReviewExecution` with `mode: "saas"`, the workspace, review, `segmentExecutionToken(attemptId, botId)`, level, alias source/multiplier, `botId` and `segmentId`; a refusal answers `402 billing_refused`. It then calls `chargeUsage` with the segment identity (`segment: { segmentId }`, optional `creditAuthorization`, decision `{ attemptId, providerConfigDigest }`). A thrown charge logs `proxy_segment_billing_failed`, releases any authorization (`releaseCreditAuthorization`), and answers `503 billing_unavailable`; an unproven non-charge is checked through `hasUsageEventForExecutionToken` (a replay that landed proves it; otherwise `proxy_segment_billing_unproven` and `503`); `insufficient-credits` is `402 billing_refused`, other refusals `503`. Self-hosted mode skips the SaaS authorization and still records usage/RP through `chargeUsage`.
- `ledgerHook`: `insertProxyCallLedger` writes each upstream attempt with a DO-stored `call_seq` (`LLM_PROXY_CALL_SEQ_KEY`), its outcome (`ok`, `http_401`, `http_403`, `http_429`, `http_5xx`, `bad_request`, `context_length`, `connect_reset`, `post_first_byte`, `scrub_failed`, `deadline`, `cooldown`, `pool_empty`, `billing_refused`) and sanitized token usage extracted from JSON or SSE frames (`extractUsageJson` / `sanitizeTokenUsage`). A ledger write failure logs `proxy_call_ledger_failed` and never changes the proxy response.

### Telemetry and logging

Every attempt path emits one durable `proxy_key_attempt` attempt event with `source: "proxy"` (catalog source/event in `src/contracts/log-event.ts`; see [attempt-correlated durable log events](ai-dense-review-logging.md)) at `phase: "review"`, `stage: "sandbox"`, carrying `request_id`, `provider`, `model`, optional `bot_id`/`alias`, and the attempt facts `key_id`, `key_index`, `key_attempt`, `pool_size`, `status`, `reason` (closed `PROXY_KEY_ATTEMPT_REASONS`: `http_401`, `http_403`, `http_429`, `http_5xx`, `connect_reset`, `bad_request`, `context_length`, `post_first_byte`, `cooldown`, `pool_empty`, `deadline`, `capability_invalid`, `scrub_failed`, `ok`), `first_byte_forwarded`, `will_retry`, `cooldown_until_ms`, `fallback_reserve_remaining_ms`, `scrubbed` and optional `cooldown_write_failed`. The event is best-effort (`recordEvent` or `appendAttemptEvents`) and a write failure never changes the response.

Diagnostic Worker logs are warn-only and never carry secrets: `proxy_call_ledger_failed`, `proxy_segment_billing_failed`, `proxy_credit_hold_release_failed`, `proxy_segment_billing_unproven`, `proxy_segment_billing_unproven_error`, and `cooldown_read_failed` / `cooldown_write_failed` (`logProxyFailure`).

## Invariants

- The container never holds a provider key: it receives only a capability token whose SHA-256 digest is matched against the frozen DO record, and the CA bundle for the intercepted host.
- With the switch on, the sandbox has no open internet: only `llm-proxy.internal`, the two GitHub hosts, and (when configured) the bucket-scoped R2 origin are reachable through loopback interceptors; every other destination is refused closed.
- Every refusal is typed; only pre-first-byte failures rotate keys, and key rotation/cooldown state is keyed by `keyId`, never plaintext.
- Response headers and bodies are scrubbed against the exact real key (and secret shapes on error frames); an unscrubbable body is never forwarded.
- Segment billing runs before the first upstream call per bot segment; a segment that cannot be charged (`402 billing_refused` / `503 billing_unavailable`) makes no upstream call, and every hold is released when a charge is refused or unproven.
- `proxy_call_ledger` is per-call and segment-indexed, holds no plaintext credential bytes, and its write failure is diagnostic only.
- `platform.llm_proxy_policy` accepts only the complete bounded object; a degraded read answers `DEFAULT_LLM_PROXY_POLICY` and never invents a cap.

## Where it lives

- `packages/shared/src/llm-proxy-policy.ts`: `LlmProxyPolicy`, `DEFAULT_LLM_PROXY_POLICY`, `LlmProxyPolicyField`, `LLM_PROXY_POLICY_FIELDS`, `parseLlmProxyPolicy`.
- `packages/shared/src/capability-token.ts`: `CapabilityRecord`, `ProxyProviderRecord`, `ProxyBotRecord`, `ProxyAliasRecord`, `FallbackPlan`, `mintCapabilityToken`, `hashCapabilityToken`, `isCapabilityTokenShape`, `validateCapabilityRequest`, `validateCapabilityAliasRequest`, `resolveCapabilityAlias`, `CAPABILITY_ENDPOINT_PATHS`, `googleModelFromPath`.
- `packages/shared/src/provider-auth.ts`: `LLM_PROXY_HOST`, `buildUpstreamHeaders`, `buildUpstreamInit`, `composeUpstreamUrl`, `endpointMatches`, `extractCapabilityToken`, `upstreamAuthFor`.
- `src/worker/llm-proxy.ts`: `LLM_PROXY_RECORD_KEY`, `LLM_PROXY_CALLS_KEY`, `LLM_PROXY_KEY_RETRY_MS_KEY`, `LLM_PROXY_SEGMENTS_KEY`, `LLM_PROXY_CALL_SEQ_KEY`, `SSE_FRAME_MAX_BYTES`, `MIN_REMAINING_MS`, `handleLlmProxyRequest`, `LlmProxyGateway`, `emitProxyKeyAttempt`.
- `src/worker/key-cooldown.ts`: `KeyCooldownV1`, `KeyCooldownClient`, `CooldownRecord`, `CooldownFailureReason`, `cooldownShardName`, `cooldownStorageKey`, `clampRetryAfterMs`, `isCredentialRevoked403`, `cooldownDurationMs`, `recordCooldown`, `createKeyCooldownClient`.
- `src/worker/egress-pass-through.ts`: `EgressPassThroughGateway`, `EGRESS_PASS_THROUGH_HOSTS`, `EgressPassThroughProps`, `isAllowedPassThroughRequest`.
- `src/store/review-input-url.ts`: `resolveReviewInputPassThrough`, `reviewInputOriginHost`, `reviewInputAllowedPathPrefixes`.
- `src/pipeline/sandbox.ts`: `SandboxV1.provision` (egress lock and interceptors), `armLlmProxy`, `EGRESS_MODE_KEY`.
- `src/pipeline/review-attempt.ts` / `src/pipeline/review-attempt-execution.ts`: `LLM_PROXY_CA_CERT_PATH`, the fallback plan (`buildFallbackPlan` / `revalidateFallbackPlanDigest`), proxy snapshot and segment-billing flow.
- `src/dashboard/runtime-config-store.ts`: `LLM_PROXY_ENABLED_KEY`, `LLM_PROXY_ENABLED_DEFAULT`, `parseLlmProxyEnabled`, `getLlmProxyEnabled`, `setLlmProxyEnabled`; `LLM_PROXY_POLICY_KEY`, `parseLlmProxyPolicySetting`, `getLlmProxyPolicy`, `setLlmProxyPolicy`.
- `src/admin/index.ts` / `src/spa/admin/RuntimePage.tsx`: the `llmProxyEnabled` and `llmProxyPolicy` runtime groups (`bounds: LLM_PROXY_POLICY_FIELDS`) and their console cards.
- `migrations/0177_proxy_segment_billing.sql`: `proxy_call_ledger`, `proxy_call_ledger_segment`, `billing_credit_holds.bot_id`, `billing_credit_holds.segment_id`.
- `src/store/review-credits.ts` / `src/store/usage-store.ts`: `authorizeReviewExecution`, `releaseCreditAuthorization`, `chargeUsage`, `segmentExecutionToken`, `hasUsageEventForExecutionToken`.
- `src/contracts/log-event.ts`: the `proxy` source and `proxy_key_attempt` event with `PROXY_KEY_ATTEMPT_REASONS` and its bounded data rules.
- `wrangler.jsonc`: `KEY_COOLDOWN` Durable Object binding and migration tag `v4`.
- Tests: `tests/worker/llm-proxy.test.ts`, `tests/worker/llm-proxy-multibot.test.ts`, `tests/contracts/proxy-key-attempt-event.test.ts`, and the cooldown/proxy policy tests beside them.

## Change obligations

A change to the switch keys, policy fields/bounds/defaults, capability record shape, refusal vocabulary, cooldown durations, retry/fallback budget math, response header allowlist, scrubbing rules, egress allowlist or R2 pass-through scope, segment billing flow, ledger schema, or the `proxy`/`proxy_key_attempt` telemetry contract updates this page, the decision record and the tests above together. A new runtime key or Admin control also updates `docs/runtime-configuration.md`, `operator-admin-surface.md` and the `RuntimePage` surfaces in the same change.
