# ADR: Sign the Ops commercial control plane with a dedicated secret over the exact request bytes

Status: implemented — `opsCommercialApp` serves the SaaS-only `/api/ops/commercial/state`, `preview` and `publish` routes behind an HMAC-SHA256 signature keyed by the dedicated `OPS_CONTROL_PLANE_SECRET` Worker binding over the UTF-8 string `${timestamp}\n${method}\n${path}\n${actor}\n` followed by the exact raw body bytes, refuses self-hosted before any secret or database read, answers `cache-control: no-store` on every status, and runs the same `runQuotaPreview` / `runQuotaPublish` commands as the admin console under the exact audit actor `ops-console:<actor>`
Spec: docs/specs/architecture/operator-admin-surface.md § 3.10 Signed Ops commercial control plane, docs/specs/architecture/billing-and-credits.md § Automatic quota materialization, docs/specs/architecture/operator-admin-surface.md § 3.7 Quota versions

## Problem

The operator surface had two signed boundaries and neither fits an operations console. `/_internal_admin` authenticates a browser cookie against `PLATFORM_OPERATORS` (`isPlatformOperator`), so a machine client has no session to present, and a service credential added to that allowlist would make one list carry both a human and a service with no way to revoke one without touching the other. The billing Gateway boundary (`BILLING_GATEWAY_SECRET`, `signBillingRequest`) is the deployment-private adapter's wire: its canonical string, its fixture and its semantic digest are shared with a second repository, so admitting a second caller class through it would widen a contract this repository cannot change alone.

Without a decision, four shortcuts each reopen a hole:

- One secret for both planes turns one leaked credential into write access to the commercial system of record and to every signed billing wire at once.
- A dot-joined canonical string is ambiguous here: the Ops actor grammar `^[A-Za-z0-9._:@/-]{1,96}$` permits `.`, so the actor and the path can be re-cut into a different pair with the same joined bytes.
- An input outside the signed bytes — a query string, a header the signature does not cover — lets a request change what the server does without changing what was signed.
- A second publish implementation drifts from the console's: the month-start guard, the impact echo and the duplicate mapping would hold for the admin console and not for Ops, or the reverse.

## Decision

`opsCommercialApp` (`src/worker/ops-commercial.ts`) is a separate trust boundary with four fixed properties.

**Dedicated secret.** Every request is verified with HMAC-SHA256 keyed by `OPS_CONTROL_PLANE_SECRET`, an optional Worker secret binding declared in `src/worker/env.ts`. It is never `BILLING_GATEWAY_SECRET`, never `signBillingRequest`, and never a `vars` entry. A SaaS deployment without the binding answers `503 ops_control_plane_unconfigured`; self-hosted answers an empty `404` from the sub-app middleware before the secret or `DB` property is read, so the surface does not confirm its own existence.

**Exact newline canonical string.** `signatureMatches` signs UTF-8 `${timestamp}\n${method}\n${path}\n${actor}\n` followed by the exact raw body bytes: `method` uppercased, `path` taken from `new URL(request.url).pathname`, an empty body for `GET`. The newlines are the decision: the actor grammar permits `.`, so no separator a field may contain can delimit the fields. The headers are `x-ops-timestamp` (Unix seconds, 1–12 digits), `x-ops-signature` (64 lowercase hex characters) and `x-ops-actor`. The timestamp must sit within 300 seconds of the Worker clock on either side; the digest is compared with `timingSafeEqual`.

**Admission before work.** `authorize` runs one order on every route: mode (404), configuration (503), a non-empty query string (400 `ops_query_refused`), the bounded body (`authorize` refuses a declared `content-length` over 65,536 bytes and `readBodyWithinLimit` stops counting past the same cap while streaming; 413 `payload_too_large`), the signature (401 `invalid_signature` for a missing, malformed, stale or mismatched one — one answer, so the failure mode leaks nothing), then the actor grammar (400 `invalid_actor`, checked only on a signature-valid request). Every answer — the three routes and an unknown Ops path alike — carries `cache-control: no-store`.

**Shared quota commands, Ops audit actor.** `POST /api/ops/commercial/preview` and `POST /api/ops/commercial/publish` call `runQuotaPreview` and `runQuotaPublish` (`src/admin/quota-versions.ts`), the same commands behind `/_internal_admin/api/quota-versions`. They inherit the parser, the month-start guard (`effectiveFrom` on or after the current month's first UTC day), the impact echo — a publish must carry the previewed `impact: { count, total, startsOn, byokRateBps }`, and a moved impact or a changed rate is 409 — the duplicate mapping, and the atomic `createQuotaVersion` path that materializes the catalogue rows in the publish's own batch. The two surfaces differ only in actor and status: publish runs as the exact audit actor `ops-console:<actor>`, which is what the `quota.profile.create` audit row and the profile's `created_by` record, and answers `200 { ok: true, version, startsOn, materializedPlans }`; the console answers `201 { version, startsOn, materializedPlans }` under the signed-in login. `GET /api/ops/commercial/state` composes `listQuotaVersions`, `listCoveringCatalogVersions`, `readBillingCatalogSync` and the domain limits, and reads no workspace row.

**The actor prefix is a wire value, not prose.** `ops-console:<actor>` is the cross-service audit wire contract; the spec and this record spell it exactly because an audit reader has to match it byte for byte, while `src/worker/ops-commercial.ts` builds the same value from `OPS_ACTOR_PREFIX`. The public-boundary guard (`scripts/check-public-boundary.ts`) registers this one phrase, per file, for this record, the two specs and the changelog fragment in `ALLOWED_PHRASES`. That is a named registration of the audit wire value, not a general allowance: the rule itself is unchanged, and no file outside that list may carry the phrase.

The boundary record `2026-12-07-billing-entitlement-boundary.md` is unchanged: the Gateway keeps its own secret, wire and fixture, and this decision adds a caller class beside it, not inside it.

## Alternatives considered

- **Reuse `BILLING_GATEWAY_SECRET` and `signBillingRequest`.** Rejected: the Ops control plane is a different trust boundary with a different caller, a different canonical string and a different clock window. Sharing the key means rotating one plane rotates both, and a leaked Gateway credential would publish quota versions. The Gateway wire is also pinned by the shared fixture and its semantic digest (`2026-12-19-billing-wire-contract-single-source.md`), so admitting Ops headers through it changes a public contract for a private need.
- **Authenticate the operations console through the admin session boundary.** Rejected: `/_internal_admin` is a cookie-session surface whose identity is a GitHub login in `PLATFORM_OPERATORS`. A service credential there has no session to present, and issuing one would make one allowlist carry both a human and a service, with no way to revoke the service without touching the operators.
- **A dot-joined canonical string, like the Gateway's `timestamp.body`.** Rejected: the actor grammar permits `.`, so `ops.bot` followed by `/publish` and `ops` followed by `.bot/publish` join to the same bytes. Newline separators cannot appear in any signed field, which makes the tuple unambiguous by construction.
- **Carry the actor or the target in the query string.** Rejected: a query string the signature ignores is an unsigned input that changes the answer. The decision signs the pathname and the body and refuses any query outright (`ops_query_refused`) rather than silently dropping it.
- **A separate Ops publish implementation.** Rejected: two publish paths means two month-start guards and two impact recomputations that drift. Sharing `runQuotaPublish` costs nothing — the commands were already surface-agnostic once the actor became a parameter — and guarantees Ops cannot publish what the console would refuse.

## Consequences

The operations console can read commercial state, preview and publish through a contract that states exactly which bytes are signed, and a deployment provisions one new secret out of band. The costs are bounded and named:

- **One more secret to provision and rotate.** `OPS_CONTROL_PLANE_SECRET` is a Worker secret binding only; a SaaS deployment without it fails closed with `503 ops_control_plane_unconfigured`, never open. Rotating it affects operations console callers alone.
- **Callers need a sane clock.** The two-sided 300-second window rejects a skewed clock as `401 invalid_signature`, the same answer as a wrong key; a caller cannot tell a clock fault from a key fault and must check both.
- **No query parameters, no oversized bodies.** Everything a route needs is in the pathname and the body; a body over 65,536 bytes is refused before the signature is read. A future route that needs more is a new decision, not a raised cap.
- **Ops inherits every console refusal.** The shared commands mean an Ops publish that would move an impact, collide on an effective date or stage unrepresentable terms is refused exactly as the console refuses it, and `materializedPlans` reports only rows whose insert changed state.
- **The public billing wire is untouched.** No Ops vector enters `tests/fixtures/billing-wire/`; `bun scripts/billing-wire-fixture.ts --check` stays byte-for-byte, because the Ops surface has no second repository to pin against.

The decision would be reconsidered if the operations console ever needed a browser session or a human actor (the admin boundary already serves that), if a signed field had to contain a newline (the canonical string would need length framing), or if a second machine consumer appeared (then the shared-fixture discipline of the Gateway wire would apply here too).
