# ADR: Keep billing authority in the business runtime and payment integration deployment-private
Status: proposed — the business-side billing model is not implemented; this record settles the ownership boundary before implementation
Spec: docs/specs/architecture/entitlement-and-deployment-modes.md § RP metering and the monthly ceiling

## Problem

The public runtime already records every started review as integer RP (`usage_events.rp`) and presents usage in Credits through the versioned `rp_per_credit` conversion, but it has no authority for selling access or maintaining a credit balance. `resolveWorkspacePlan` resolves SaaS plans while `DEPLOYMENT_MODE` separates SaaS from self-hosted operation. The existing [RP metering contract](../../../../docs/specs/architecture/entitlement-and-deployment-modes.md#rp-metering-and-the-monthly-ceiling) therefore supplies an internal usage fact, not a commercial ledger.

Billing needs one authoritative answer to what a workspace may use, what it has paid for, and what it has left. Leaving that boundary implicit creates three failure modes:

- A payment integration embedded in the public repository makes provider-specific code, secrets, settings, and wire formats part of the public and self-hosted runtime.
- An external service that owns the credit ledger makes the business runtime unable to reconstruct or enforce a workspace's balance without that service.
- A token-level accounting service couples commercial balances to provider-specific usage semantics and adds a second, high-cardinality meter beneath the existing review-level RP charge.

The decision must preserve the current SaaS/self-hosted split, keep RP internal, and give the business runtime authority that remains true when a private integration is replaced.

## Proposal

The business runtime will own the commercial system of record. A deployment-private adapter will translate payment-provider events into a narrow canonical business contract; it will not own balances, entitlements, periods, or rates.

### Business-owned state

- **Catalog.** Immutable catalog versions define plans, prices, entitlements, included Credit grants, the RP-to-Credits conversion, and the BYOK rate. A subscription period pins the catalog version it starts with; each consumption pins the conversion and rate versions used to price it. Later versions never rewrite historical entries.
- **Workspace billing projection.** A rebuildable read model holds the workspace's current plan, subscription status and period, active Credit balance, and pinned catalog/rate versions. It is derived from the canonical inbox, credit ledger, and RP usage; it is not a provider mirror and is not the authority that mints or moves Credits.
- **Credit grants and ledger.** Grants create identifiable lots with an amount, source, period or expiry, and catalog version. The ledger is append-only: grants, consumptions, expirations, and adjustments add entries rather than rewriting history. The spendable balance is the sum of unexpired, unconsumed grant lots.
- **Canonical inbox.** The business runtime owns an idempotent intake for normalized business events. An event identifies its source event, workspace, business meaning, occurrence and effective time, and any subscription-period, grant, or catalog-version facts needed to apply it. Duplicate delivery is a no-op; conflicting or out-of-order state is rejected or reconciled without moving a workspace backwards. Provider-specific event shapes stop at the private adapter.
- **RP usage.** The existing review-level `usage_events.rp` row remains the internal metering fact. A Credit consumption references that row, the pinned conversion and BYOK rate versions, and the resulting Credit amount. No token counts or provider usage payloads enter the public ledger.

Each retained component is load-bearing: removing the catalog loses versioned commercial terms; removing the projection forces every read to replay events; removing the inbox loses the idempotent private/public boundary; removing the ledger loses an authoritative balance and FEFO allocation; removing RP usage loses the stable review-level charge input.

### Credit and period rules

- **Credits outside, RP inside.** Credits are the only user-visible denomination for balances, grants, ceilings, and spend. RP remains internal and never appears as a user-facing unit. Existing RP usage stays intact; the new ledger adds commercial entries beside it rather than rewriting usage history.
- **FEFO.** Consumption allocates the oldest unexpired grant first. Equal expiry times use the grant's stable sequence as the tie-breaker. Each allocation is recorded against its grant lot, and an expired lot can never be consumed.
- **BYOK rate.** The catalog versions the BYOK charge rate as a decimal fraction in the inclusive range `0–0.15`; the absent-version default is `0.05`. For BYOK-sourced RP usage, the Credit charge is the RP-derived amount multiplied by that pinned rate. Shared usage uses the RP-derived amount without the BYOK multiplier. An out-of-range rate is invalid.
- **Free period.** A Free workspace's included Credits are bounded by the UTC calendar month, using a half-open `[month start, next month start)` interval. The next UTC month receives a new grant rather than inheriting the prior month's remainder.
- **Paid period.** A paid workspace's included Credits and entitlement follow the subscription period stated by the canonical subscription events, not the UTC calendar month. Renewal starts a new period and grant; cancellation or expiry ends the entitlement at that period's recorded boundary.
- **Self-hosted bypass.** Self-hosted mode does not instantiate the private adapter, does not require the canonical inbox, and does not debit or refuse for Credits. It preserves the existing behavior of recording RP usage without a quota refusal. Commercial billing is a SaaS concern; self-hosted remains a server-side bypass rather than a special Free plan.

### Private integration boundary

The public and self-hosted runtime contains no payment-provider adapter, provider-named dependency, provider-specific secret or setting, or private wire schema. The deployment-private adapter is the only component that knows those details. It exchanges canonical business events and commands with the business runtime, while catalog versions, workspace projections, grant lots, ledger entries, and RP usage remain business-owned and locally reconstructable.

## Alternatives considered

- **Build the payment integration into the public repository.** Rejected: it would make provider-specific APIs, credentials, configuration, and schemas public-runtime concerns, complicate self-hosted operation, and couple every provider change to a business-runtime release. The public repository needs the business contract, not a provider adapter.
- **Let an external gateway own the credit ledger.** Rejected: the business runtime would lose authority over balances, FEFO allocation, period boundaries, and reconstruction. A gateway outage or replacement would directly change what workspaces can use, and the public/self-hosted runtime would acquire an external billing dependency it does not need. A private integration may transport events, but it cannot own the ledger.
- **Build a full token-level Credits service.** Rejected: the existing `usage_events.rp` charge is already review-level and stable, while token semantics and token payloads are provider-specific. Token-level accounting would add high-cardinality storage and a second pricing authority without satisfying a confirmed product requirement. It would also provide cost-accounting granularity that this commercial boundary deliberately does not promise.

## Acceptance criteria

- The public and self-hosted runtime has no payment-provider adapter, provider-named dependency, provider-specific secret or setting, or private wire schema; the deployment-private integration crosses only the canonical business contract.
- The business runtime owns immutable catalog versions, the workspace billing projection, Credit grants and append-only ledger, canonical inbox, and RP usage. The projection can be rebuilt from the inbox, ledger, and usage without provider-specific state.
- Duplicate canonical events cannot create a second grant or subscription transition, and out-of-order events cannot move a workspace to an earlier entitlement state.
- Credit consumption allocates grant lots FEFO, records each lot allocation, and never consumes an expired lot.
- Credits are user-visible for every commercial amount; RP remains internal and is not rendered as a user-facing denomination.
- The BYOK rate is versioned, constrained to `0–0.15`, defaults to `0.05` when no version applies, and is pinned on each BYOK consumption so later catalog changes do not reprice it.
- Free included Credits use a UTC calendar-month period; paid included Credits and entitlement use the canonical subscription period.
- Self-hosted mode bypasses commercial Credit debit and refusal, requires no private adapter or canonical inbox, and continues to record RP usage without quota enforcement.
- Each Credit consumption references the existing review-level RP usage row and the catalog versions used for conversion; no token-level usage enters the public ledger.
- Existing RP history remains readable and is not retroactively charged or repriced by the new ledger without an explicit, attributable ledger entry.

## Risks

- **Accounting correctness moves into the business runtime.** The catalog, inbox, ledger, FEFO allocator, expiry handling, and period transitions are new money-critical state. They need transactional invariants and replay tests; the projection cannot be allowed to become a second writer.
- **The public/private contract can drift.** The private adapter and business runtime must version the canonical event contract and prove compatibility without publishing provider-specific shapes. A provider change must not silently change business semantics.
- **Projection lag can mislead reads.** Enforcement must use authoritative ledger and entitlement state, while the projection serves display and reconstruction. A stale projection must not permit a double spend or a period overrun.
- **FEFO and expiry are concurrency-sensitive.** Allocation, expiry, renewal, and event replay must be idempotent and ordered so two consumers cannot allocate the same grant lot or revive expired Credits.
- **Version pinning adds long-lived state.** Historical entries must retain their catalog, conversion, and BYOK rate versions. This increases storage and support scope, but removing the pins would make past charges unreproducible.
- **The boundary is coarser than provider cost accounting.** Review-level RP and Credit balances cannot explain per-token or per-model provider cost. That is an accepted cost, not a gap to fill by importing provider usage into the public runtime.
- **Self-hosted bypass can be misclassified.** The mode check must remain server-side and explicit; treating self-hosted as Free would reintroduce exactly the entitlement coupling the bypass avoids.
- **Migration can accidentally reprice history.** Existing RP usage is evidence of past reviews, not permission to create new charges. Any opening ledger balance needs an explicit grant or adjustment with its own attribution.
