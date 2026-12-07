# ADR: Keep billing authority in the business runtime and payment integration deployment-private

Status: implemented — the business runtime now owns catalog snapshots, the canonical inbox, subscription periods, the Credit ledger, review authorization and the tenant/operator faces; the integration boundary carries only signed canonical commands and events, and the local round trip in `tests/integration/billing-gateway-roundtrip.test.ts` pins the signed command, catalog-feed and canonical-intake wire on local Miniflare D1 against an in-process gateway double and the shared synthetic fixture's semantic digest
Spec: docs/specs/architecture/billing-and-credits.md § Deployment boundary and ownership, docs/specs/architecture/billing-and-credits.md § Canonical event contract, docs/specs/architecture/billing-and-credits.md § Credit authorization and settlement, docs/specs/architecture/billing-and-credits.md § Self-hosted and non-commercial operation, docs/specs/architecture/entitlement-and-deployment-modes.md § SaaS Credit authorization is separate from RP metering, docs/specs/architecture/billing-and-credits.md § Local cross-repository verification

## Problem

Before this decision, the runtime recorded every started review as integer RP in `usage_events.rp` and presented usage in Credits through the versioned `rp_per_credit` conversion, but it had no authority for selling access or maintaining a credit balance. `resolveWorkspacePlan` resolved SaaS plans while `DEPLOYMENT_MODE` separated SaaS from self-hosted operation. The existing RP metering contract in `docs/specs/architecture/entitlement-and-deployment-modes.md` therefore supplied an internal usage fact, not a commercial ledger.

Billing needed one authoritative answer to what a workspace may use, what it has paid for, and what it has left. Leaving that boundary implicit produced three failure modes:

- A payment integration embedded in the public repository makes provider-specific code, secrets, settings and wire formats part of the public and self-hosted runtime.
- An external service that owns the credit ledger makes the business runtime unable to reconstruct or enforce a workspace's balance without that service.
- A token-level accounting service couples commercial balances to provider-specific usage semantics and adds a second, high-cardinality meter beneath the existing review-level RP charge.

The decision preserves the SaaS/self-hosted split, keeps RP internal, and gives the business runtime authority that remains true when a private integration is replaced.

## Decision

The business runtime owns the commercial system of record. A deployment-private adapter translates payment-provider events into a narrow canonical business contract; it owns no balances, entitlements, periods or rates.

### Business-owned state

- **Catalog.** Immutable catalog versions in `billing_catalog_versions` define plans, prices, entitlements, included Credit grants, the RP-to-Credits conversion and the BYOK rate. A subscription period pins the catalog version it starts with; each consumption pins the conversion and rate versions used to price it. Later versions never rewrite historical entries.
- **Workspace billing projection.** `workspace_billing_projection` is a rebuildable read model holding the workspace's current plan, subscription and payment status, active period, Credit balance, reserved Credits and pinned catalog version. It is derived from the inbox, ledger, lots, holds and subscription row; it is not a provider mirror and no authorization reads it.
- **Credit grants and ledger.** `billing_credit_lots` holds identifiable grants with an amount, source, period or expiry, catalog version and stable sequence. `billing_credit_entries` is append-only: grants, consumptions, expirations, revocations and adjustments add rows rather than rewriting history. The spendable balance is the unexpired, unconsumed remainder of the lots.
- **Canonical inbox.** `billing_events` is an idempotent intake for normalized business events. An event identifies its source event, workspace, business meaning, occurrence and effective time, and the subscription-period, grant or catalog-version facts needed to apply it. Duplicate delivery is a no-op; conflicting or out-of-order state is rejected or reconciled without moving a workspace backwards. Provider-specific event shapes stop at the private adapter.
- **RP usage.** The review-level `usage_events.rp` row remains the internal metering fact. A Credit consumption references that row through `(review_id, seq)` and its `execution_token`, plus the pinned catalog version and the resulting Credit amount. No token counts or provider usage payloads enter the public ledger.

Each retained component is load-bearing: removing the catalog loses versioned commercial terms; removing the projection forces every display to replay events; removing the inbox loses the idempotent private/public boundary; removing the ledger loses an authoritative balance and FEFO allocation; removing RP usage loses the stable review-level charge input.

### Credit and period rules

- **Credits outside, RP inside.** Credits are the only user-visible denomination for balances, grants, ceilings and spend. RP stays internal and appears in no tenant payload or label. Existing RP usage remains intact; the Credit ledger adds commercial entries beside it rather than rewriting usage history.
- **FEFO.** Consumption allocates the earliest unexpired grant first, then the stable lot `sequence`, with non-expiring lots last. Each allocation is recorded against its lot in the same multi-row insert, and a schema trigger re-checks expiry and FEFO position against the consumption INSERT's own SQL `created_at` — the row's insertion instant, not a caller's preparation time and not the enclosing transaction's commit. An expired lot can never be consumed.
- **BYOK rate.** The catalog versions the BYOK charge rate as integer basis points in the inclusive range `0..1500`; the default when no version names one is `500` (`0.05`). For BYOK-sourced usage the Credit charge is the level weight scaled by that pinned rate; shared usage is the RP-derived amount without the multiplier. A zero rate is metered but free. An out-of-range rate is invalid and never clamped.
- **Free period.** A Free workspace's included Credits are bounded by the UTC calendar month, using a half-open `[month start, next month start)` interval. The next UTC month receives a new grant rather than inheriting the prior month's remainder.
- **Paid period.** A paid workspace's included Credits and entitlement follow the subscription period stated by the canonical subscription events, not the UTC calendar month. Renewal starts a new period and grant; cancellation keeps access through the recorded period end; expiry ends the entitlement and the unused subscription allowance together.
- **Self-hosted bypass.** Self-hosted does not instantiate the private adapter, does not require the canonical inbox, and does not debit or refuse for Credits. It preserves the existing behavior of recording RP usage without a quota refusal. Commercial billing is a SaaS concern; self-hosted is a server-side bypass, not a special Free plan. The operator-assigned `unlimited` tier is the same non-commercial answer inside SaaS.

### Private integration boundary

The public and self-hosted runtime contains no payment-provider adapter, provider-named dependency, provider-specific secret or setting, or private wire schema. The deployment-private adapter is the only component that knows those details. It exchanges canonical business events and commands with the business runtime, while catalog versions, workspace projections, grant lots, ledger entries and RP usage remain business-owned and locally reconstructable.

## Alternatives considered

- **Build the payment integration into the public repository.** Rejected: it would make provider-specific APIs, credentials, configuration and schemas public-runtime concerns, complicate self-hosted operation, and couple every provider change to a business-runtime release. The public repository needs the business contract, not a provider adapter.
- **Let an external gateway own the credit ledger.** Rejected: the business runtime would lose authority over balances, FEFO allocation, period boundaries and reconstruction. A gateway outage or replacement would directly change what workspaces can use, and the public/self-hosted runtime would acquire an external billing dependency it does not need. A private integration may transport events, but it cannot own the ledger.
- **Build a full token-level Credits service.** Rejected: the existing `usage_events.rp` charge is already review-level and stable, while token semantics and token payloads are provider-specific. Token-level accounting would add high-cardinality storage and a second pricing authority without satisfying a confirmed product requirement. It would also promise cost-accounting granularity that this commercial boundary deliberately does not provide.

## Consequences

The commercial authority now lives where the facts do. The catalog is immutable once sold; the inbox is append-only; the ledger is append-only. An immediate paid transition — started, renewed, canceled, past due, recovered, expired, refunded — and every operator-sourced comp grant or plan override lands in one batch with its `billing_events` receipt, so duplicate delivery creates no second effect and an out-of-order event cannot move a workspace to an earlier entitlement. A future-dated start or renewal is admitted in two batches instead: the `deferred` receipt and its scheduling row commit on arrival, and the later activation commits the period, its grant, the projection and the scheduling row's `applied_at` with no new receipt. A receipt therefore proves admission; the activation's `applied_at` proves the entitlement changed. Other writers carry local ledger/usage evidence and write **no** inbox row, because no canonical event exists for them: the UTC-month Free grant, the review debit (its consumption entry, its `usage_events` row and its hold finalization are one atomic business fact), and the expiry/hold-release sweep (one `expire` entry per lot or a status flip, with no transport identity to deduplicate). The projection can be deleted and rebuilt from the subscription, lots, entries and holds.

The boundary costs are accepted and bounded:

- **Accounting correctness moves into the business runtime.** The catalog, inbox, ledger, FEFO allocator, expiry handling and period transitions are money-critical state. They are guarded by schema triggers, unique identities, deterministic grant and consumption ids, one-batch writes and replay tests, so the projection cannot become a second writer.
- **The public/private contract can drift.** The canonical event version is explicit and validated; the adapter crosses only that contract. A provider change cannot silently change business semantics, and no provider shape is published.
- **Projection lag can mislead display, not spend.** Enforcement reads authoritative entitlement, lots and holds, never the projection. A stale read model can show an old balance but cannot permit a double spend or a period overrun.
- **FEFO and expiry are concurrency-sensitive.** Allocation, expiry, renewal and event replay are idempotent and ordered by the database: the guarded hold insert serializes concurrent preflights, and the consumption trigger makes two allocations of one lot impossible.
- **Version pinning adds long-lived state.** Historical entries retain their catalog, conversion and BYOK rate versions. This increases storage and support scope; removing the pins would make past charges unreproducible.
- **The boundary is coarser than provider cost accounting.** Review-level RP and Credit balances cannot explain per-token or per-model provider cost. That is an accepted cost, not a gap to fill by importing provider usage into the public runtime.
- **Self-hosted bypass can be misclassified.** The mode check is server-side and explicit, decided before any billing read. Treating self-hosted as a Free plan would reintroduce the entitlement coupling the bypass avoids.
- **Migration can accidentally reprice history.** Existing RP usage is evidence of past reviews, not permission to create new charges. Opening balances require explicit, attributable grants; no migration charges or reprices historical usage.

The runtime now enforces the customer-facing consequences: Credits are the only commercial unit; a commercial review is authorized before its sandbox exists and debits in the same batch as its RP usage row; an insufficient balance or unprovable debit ends the attempt instead of degrading to a metered "review continues"; a refund removes only unused subscription Credits; and a past-due subscription keeps access only through its pinned grace deadline.
