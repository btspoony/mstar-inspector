# Architecture: billing and Credits

## Scope

The SaaS commercial system of record: immutable catalog snapshots, the canonical billing-event inbox, subscription periods, Credit grant lots, the append-only Credit ledger, review-execution authorization and debit, the rebuildable billing projection, and the tenant and operator faces over them. It also states the self-hosted bypass and the boundary between RP metering and Credit authorization.

It leaves out the deployment-private payment adapter, its credentials, its wire schema and its operational runbook; those are not part of this repository's public runtime. Top-up purchase and top-up refund are absent: the schema admits `top_up` lots, but Phase 1 publishes no writer and no canonical event type for them. Token-level usage accounting, model-token holds and provider usage payloads are out of scope; the only usage input to a Credit charge is the review-level `usage_events` row.

## Current state

### Deployment boundary and ownership

The public business runtime owns the commercial facts: plan terms, subscription periods, payment status, grant lots, ledger entries, execution holds and the projection. A deployment-private adapter translates payment-provider events into the canonical contract in `src/contracts/billing.ts` and executes the three generic subscription commands; it owns none of the state above and no provider-shaped column exists in the business schema.

Self-hosted is the absence of the commercial system, not a licence tier: it creates no catalog, inbox, lot or ledger row for ordinary review operation, and it answers the tenant billing faces with a 404 before any billing read.

### Denominations and arithmetic

Credits are the only user-visible commercial denomination. RP stays internal: no billing response carries an RP field, and no tenant billing payload or label renders RP.

- `CREDIT_MICROS_PER_CREDIT` is `1_000_000`; every stored Credit amount is an integer number of micro-Credits, while catalog prices stay integer cents.
- A BYOK rate is integer basis points. `DEFAULT_BYOK_RATE_BPS` is `500` (0.05) and `BYOK_RATE_MAX_BPS` is `1_500` (0.15); the inclusive domain is `0..1500`, so `0` is a real free own-key rate.
- Money arithmetic is BigInt with one round-half-up at the final division. A Credit value outside the safe-integer domain is refused, never rounded into it.

### Immutable catalog snapshots

`billing_catalog_versions` is the commercial authority from its first row. One row freezes the terms a subscription period is sold under:

| Field | Meaning |
|---|---|
| `plan_id`, `effective_from` | the plan and the instant a period resolves the snapshot at; unique together |
| `price_cents` | `NULL` means pricing is not configured; `0` is a real free price |
| `included_members`, `apps_per_workspace` | frozen seat and App capabilities; `apps_per_workspace` is `0` for Free and `NULL` only when genuinely uncapped |
| `shared_bot_allowed` | the shared-bot capability frozen with the terms, never a live setting |
| `included_credit_micros` | the included allowance, or `NULL` for the legacy non-commercial unlimited state |
| `credits_unlimited` | exactly `1` when `included_credit_micros` is `NULL`, enforced by a table CHECK |
| `rp_per_credit`, `byok_rate_bps` | the conversion and own-key rate pinned with the terms |

Rules in `src/store/billing-catalog.ts`:

- `ensureBillingCatalogSnapshot` resolves the newest snapshot effective at or before the period start. A period older than five minutes of the write clock is history and returns that covering row untouched; a period inside that window is current, so a quota profile published since the covering snapshot appends a new row carrying the frozen plan terms plus the new quota terms.
- The first snapshot may be derived from mutable `plans` only while the period start is within `INITIAL_SNAPSHOT_CLOCK_SKEW_MS` (five minutes) of the write clock. An older first start fails closed; a backfill must name an explicit `catalogVersionId`.
- A period with no covering snapshot fails closed. Mutable `plans` is never a historical price source.
- Once any snapshot references a plan, `plans` UPDATE and DELETE abort through a schema trigger. New commercial terms arrive as a new catalog version, not by editing the catalogue row.
- `included_credit_micros` is `roundHalfUp(monthly_rp × 1_000_000 ÷ rp_per_credit)` from the selected quota version. A `NULL` ceiling becomes `credits_unlimited`; a missing ceiling row is a configuration defect and refuses the snapshot.
- The catalogue is the sale boundary: `quoteBillingCatalog` and `quoteBillingPlan` read only plans with a non-null `included_members` and `monthly_price_cents`. The operator-only `unlimited` tier is not a sold plan, and an unpriced plan is reported as not sellable without freezing a snapshot, so its price can be configured later.

### Canonical event contract

`src/contracts/billing.ts` defines version `2` of the envelope and still parses version `1` rows:

```ts
type BillingEventEnvelope = {
  version: 1 | 2; // every new event is written as 2
  source: "gateway" | "operator" | "system";
  sourceEventId: string;
  workspaceId: string;
  sequence: number;
  type: BillingEventType;
  occurredAt: string;
  effectiveAt: string;
  payload: BillingEventPayload;
};
```

The closed vocabulary is `subscription.started`, `subscription.renewed`, `subscription.canceled`, `subscription.past_due`, `subscription.recovered`, `subscription.expired`, `subscription.refunded`, `credit.comp_granted` and `operator.plan_override`. Top-up event types are deliberately absent.

- Payloads have an exact key set per type. Unknown versions, types, sources, missing or unexpected keys, malformed instants, unsafe money and a fractional `amountCents` are rejected before any write.
- Optional `catalogVersionId` and `expiresAt` are normalized to `null` before hashing, so the omitted and explicit-null forms are one event. Timestamps are normalized to UTC so their text order is their time order.
- The payload hash is SHA-256 over the canonical `[type, payload]` JSON. A replay of `(source, sourceEventId)` with the same hash is a no-op; a different hash is `conflict`.
- Version 2 orders one ordered stream per `(workspaceId, source)`: `sequence` is unique and monotonic in allocation order inside that stream, the unique key is `(workspace_id, source, sequence)`, and there is no cross-source numeric order. The gateway allocates its own stream; Inspector allocates `operator` and `system` from `billing_event_sequence_counters` inside the applying batch, so a failed batch rolls the allocation back and leaves no gap, and no local writer reads a workspace-wide maximum. A version-2 delivery must be above its own stream's stored maximum: a lower sequence with a free slot is recorded once as `ignored_stale` and changes no entitlement or ledger state, while a lower (or equal) sequence whose slot is occupied is a retryable `conflict`. The ordering is re-checked inside the applying batch, and the batch guard proves THIS application inserted the receipt (the preceding insert's own change count), so a receipt stored by a competing delivery can never authorise its effects: the batch aborts whole. A failed insert is classified by reading the stored identity back: the same source event with the same payload hash is `duplicate`, whose receipt carries the stored `sequence`; a lost sequence slot or a different payload is `conflict`. Supersession, the dunning-history lookup and the inbox race classification compare positions only within one source stream; an explicit `operator.plan_override` and a system `subscription.expired` are cross-source terminal decisions, but only when that decision's admission ordinal is greater than the deferral's — an older override did not displace a period the tenant bought later. `billing_event_admission_order` assigns that ordinal inside the applying batch (one row per accepted event), so it is commit order; a caller-supplied `received_at` proves nothing, and an exact replay allocates no new ordinal. `billing_events.version` stores the envelope version: migration 0152 copies history as 1 and every live insert names its parsed version, so the inbox itself proves which rows are version 1. Migration 0154 backfills history in its preserved version-1 `(workspace_id, sequence)` order — never `received_at` — and refuses a database that already holds any row with `version <> 1`, because a mixed history has no reconstructable order. A stale receipt that loses its free slot to a concurrent delivery is re-classified from the stored identity as `duplicate` or `conflict`, never acknowledged as `ignored_stale`.
- Version 1 rows are immutable history under the pre-partition `(workspaceId, sequence)` order. An exact version-1 replay of a stored identity returns `duplicate` with its stored sequence; a previously unseen version-1 event is `rejected` with code `version` and writes nothing. No writer emits version 1 any more.
- `subscription.started` and `subscription.renewed` carry `subscriptionRef`, `planId`, `periodStart`, `periodEnd` and an optional `catalogVersionId`. An explicit id must belong to that plan and cover `periodStart`; otherwise the server resolves the snapshot. Included grants are derived server-side from the pinned snapshot — a gateway event cannot mint an arbitrary included amount.
- `subscription.refunded` carries `subscriptionRef`, `periodStart`, `refundId`, `kind: "full" | "partial"`, `amountCents` and `cumulativeAmountCents`.
- `credit.comp_granted` and `operator.plan_override` are operator-source events; their writers live in `src/store/billing-events.ts` and append a platform audit row in the same batch.

An accepted `subscription.started` or `subscription.renewed` whose `periodStart` is still in the future is stored as `deferred` and scheduled in `billing_deferred_events`. `applyDueBillingEvents` runs once per SaaS scheduled tick with `BILLING_DUE_ROW_CAP` (100) rows and applies each due event through the same transition builder as live intake. Each activation batch re-evaluates, at the write clock, that the deferral is still open, that no later event which actually took effect (an `applied` one, or a deferral whose `applied_at` is set) has changed the entitlement the deferred period assumed, that no full refund records the exact period as given back, and that the tenant is still live; any of those failing aborts the batch and marks the deferral `superseded`. `applied_at` is set only for an activation whose effects committed, so it is the evidence later deferrals are judged by. The payment status and grace the activation writes are derived inside that same batch from the live subscription row and the latest applied payment event, so a `past_due` or `recovered` committed after the scan's reads is carried, never reverted. The carried fact must belong to the sale: the live row has to be `active` and name the incoming `subscriptionRef`, so a replacement never inherits another subscription's grace. A re-run is a no-op because every grant and revocation has a deterministic id.

### Public gateway catalog feed

`GET /api/billing/gateway/catalog` is additive to the canonical event intake; it changes no command, event or tenant route. It exists so a deployment-private adapter can synchronize its provider mapping from the public commercial authority. The request is a bodyless GET carrying the same `x-billing-timestamp` / `x-billing-signature` headers; the signed input is `timestamp + "." + rawBodyBytes`, which is `timestamp + "."` because the body is zero bytes. The same five-minute window and `401 invalid_signature` answer apply. `readBillingCatalogFeed` projects one entry per sellable plan from the newest immutable snapshot whose `effective_from <= generatedAt`; it only reads and never creates a snapshot or otherwise moves catalog authority.

- A sellable plan is one with non-null `included_members` and `monthly_price_cents`, the same predicate the tenant catalog quotes. Unpriced, operator-only and otherwise non-sellable plans are omitted without a snapshot lookup.
- Every entry carries `currency: "USD"` and the envelope declares `supportedCurrencies: ["USD"]`; only two-decimal currencies may enter the commercial boundary, and the feed never converts or advertises another one. No provider id, tenant id, secret or provider payload appears in the feed.
- The envelope declares `version: 2` and `sequenceVersion: 2`. `sequenceVersion` is the ordering contract, not the catalog shape: a gateway must not apply the feed — keeping its previous complete snapshot intact and reporting an observable version fault — until both fields read 2, and public delivery stays disabled until Inspector is deployed and every workspace's gateway counter is proven ahead of Inspector's maximum gateway sequence. A version-1 public row still pending at cutover is finished or explicitly resolved, never renumbered.
- A sellable plan with no covering snapshot, or whose covering snapshot has a null price, fails the whole feed closed with `503 billing_catalog_unavailable`; it is never padded with a fabricated or partial catalog.
- A request carrying any body byte is refused `400 invalid_contract` before verification. The HMAC input covers neither method nor path, so a captured canonical event body must not be replayable as a GET body. The gate inspects only the declared content length or a bounded number of body chunks; an empty chunk is not EOF, and a body that neither ends nor shows bytes within that bound fails closed instead of being read without limit.
- Responses carry `cache-control: no-store`, refusals included. Self-hosted answers `404` before any configuration, signature or database work; a missing gateway configuration or DB answers `503 billing_gateway_unconfigured`.

### Local cross-repository verification

`tests/integration/billing-gateway-roundtrip.test.ts` exercises this repository's side of the boundary offline on a real local Miniflare D1 migrated from this repository's `migrations/`: the tenant checkout, portal and cancel commands, the signed catalog feed, and signed canonical deliveries into the real intake and store. The default run's counterpart is a scripted transport that records the signed request and answers with literal receipt vectors; it models no consumer. It proves checkout, portal, cancel, started/renewed/recovered, cancellation through expiry, full and cumulative partial refunds, deferred activation and its dunning carry, the deferred-period full-refund fence, version-1 replay, duplicate, stale, conflict, replay after a refused delivery, the four canonical receipt bodies, and that every answer stays inside the canonical key set with no provider payload or credential.

- The synthetic wire fixture in `tests/fixtures/billing-wire/` supplies the documented secret, timestamp, expected signature and both a bounded and an unlimited-allowance plan. `semantic-vector.json` pins one SHA-256 digest of its semantic projection (request, signature vectors, response including `generatedAt`); `scripts/billing-wire-fixture.ts` computes and checks it against a sibling copy, so a silent fixture edit or a projection change fails without any sibling checkout. Only a plan row's immediate keys are normalized before hashing, and every other projected field is read by name, so format-only property reordering at those two levels does not move the pin, while a changed value or a reordered array does. A nested object inside a plan value keeps its own key order, so reordering its properties would move the pin. The digest belongs to the checker: the round-trip tests assert the semantic projection (key-order invariance, field-level refusal of a drifted value such as a changed plan price) and never compare a digest.
- Both repositories carry their own fixture copy and pin the same digest under the same projection; the digest is checked by `scripts/billing-wire-fixture.ts` and is never a test assertion. With `PRIVATE_ROOT` explicitly supplied, the paired check compares the sibling copy's semantic projection and runs the sibling's own `--check`, reading its exit code and parity line, then spawns that checkout's named round-trip test with the sibling pairing disabled so the two proofs do not recurse.
- With `PRIVATE_ROOT` supplied, the same suite also spawns the sibling's `tests/integration/peer-server.ts` and exchanges real signed HTTP with the real gateway: the three canonical tenant commands, a real catalog sync, two real gateway sequences delivered to this repository's live local Worker, and an operator comp grant interleaved between them. Durable consumer state is asserted after each boundary, and an exact replay of the frozen gateway body answers `duplicate` with its stored sequence. Each process imports only its own modules; `tests/integration/peer-server.ts` also serves the mirror direction for the private suite.
- Neither repository's CI requires the other. Neither test imports the other repository's production modules; the paired transport keeps the configured canonical `https` target and substitutes only the local origin, so the signed bytes, headers, method and path are unchanged.
- One canonical delivery is signed by the independent oracle over deliberately non-canonical bytes (reordered keys, whitespace, newlines). The intake accepts exactly those bytes; a one-byte change, a re-serialization of the same parsed object under the original signature, and a wrong secret are all refused with no inbox row, grant or ledger entry.
- A real D1 batch that fails on a later statement rolls back its earlier valid write. The store-failure case exercises that boundary after the store's own statements, then replays: the identical signed bytes apply exactly one effect and a second replay is a duplicate. A signature outside the five-minute window is refused, so a real retry must re-sign.
- No live provider account, webhook, deployment or real credential participates. Checkout URLs are whatever the in-process double returns, so these tests cannot prove a provider session was created; that remains a deployed-environment check.

### Subscription and refund state machine

The paid tenant has one `workspace_subscriptions` row. Canonical events are its only paid-entitlement writer; the non-paid Free creation row remains the workspace store's write.

- **Started / renewed.** A new period sets `status = 'active'`, pins `subscription_ref`, `catalog_version_id`, `current_period_start` and `current_period_end`, and creates one included lot with the tenant-scoped id `subscription:<workspaceId>:<subscriptionRef>:<periodStart>`, expiring at `periodEnd`. A different non-null `subscriptionRef` replaces the subscription and expires all prior subscription lots. A normal renewal expires only lots whose period already closed. A same-reference, same-period re-announcement whose grant exists moves the period end, the matching lot's expiry and the write clock together, preserving cancellation, payment, grace, refund and terminal status. When the live row is `active`, names the same `subscriptionRef`, and is already `past_due` with a non-null grace deadline, the new period's row keeps that exact `payment_status` and `grace_until` in the same batch — for immediate intake and deferred activation alike, with or without an expired deadline — because a period boundary does not settle a payment problem and no follow-up delivery repairs the admission window. Any other live state (no row, another reference, an inactive row, `current`, or a `past_due` without grace) starts `current` with a NULL grace; the included lot is granted either way, and reservations stay refused once the preserved deadline has passed. Only a same-reference `recovered` clears it. An older period is `ignored_stale` even at a higher sequence.
- **Canceled.** Sets `cancel_at_period_end = 1`. It does not revoke access or lots before `current_period_end`; `status` remains `active` until expiry. `canceled` remains an accepted stored status for rows written before canonical events.
- **Past due.** Keeps `status = 'active'`, sets `payment_status = 'past_due'`, and pins `grace_until = effectiveAt + billing.past_due_grace_hours`. The hours are read when the event is applied; an absent, malformed or out-of-range setting falls back to `72`. A later setting change affects future `past_due` events only and never rewrites a pinned deadline.
- **Recovered.** Restores `payment_status = 'current'` and clears `grace_until`.
- **Expired.** Sets terminal `status = 'expired'` and expires every unused subscription lot. Workspace retirement writes a system `subscription.expired` event in the deletion batch and supersedes that tenant's pending deferrals.
- **Full refund.** Requires the live `subscriptionRef` and `current_period_start`. It sets terminal `status = 'refunded'` immediately and expires every unused subscription lot with an `expire` entry per lot; consumed entries remain historical. A refund for another subscription or another period changes nothing, with one exception: a full refund naming a period that still has an open deferral is a real sale being given back. It records the fact in the append-only `billing_period_refunds` (`(source, source_event_id)` primary key, unique `(workspace_id, subscription_ref, period_start, refund_id)`, `kind = 'full'` only) and marks every matching open deferral `superseded` in the same inbox batch, returning `applied`. The live period, its `refunded_cents` and its lots are untouched. That batch proves two facts at the write clock — a deferral of the period is still open AND the period is not the live one — because a sibling deferral can outlive the activation that applied the period; if either fails it aborts whole and the retry takes the live-refund path above. An activation, or a same-period `started`/`renewed` announcement (deferred on arrival or not), refuses to create an allowance for a fully refunded period. The fact is period-scoped: it supersedes only the period it names, so a full refund of one future period leaves another future period's deferral intact; a full refund that closed the live subscription still makes every future period of that reference moot. The exact replay of a recorded period refund is a receipt read — no effect, no projection refresh. The exact event replay is `duplicate`; a distinct delivery whose cumulative is not above the recorded one is `ignored_stale` with no second ledger row. A partial refund of a not-yet-active period stays outside this contract and the gateway quarantines it rather than infer an activation policy.
- **Partial refund.** Uses the incoming cumulative amount as the state: `deltaCents = cumulativeAmountCents - refunded_cents`. A delta at or below zero is `ignored_stale`, so an earlier cumulative arriving late does not revoke twice. Otherwise it revokes `ceil(unusedSubscriptionMicros × deltaCents ÷ (periodPriceCents - refundedBeforeCents))`, capped at the current unused subscription Credits, records the new cumulative amount and appends `revoke` entries keyed by the delivery (`revoke:<len(source)>:<source>:<len(sourceEventId)>:<sourceEventId>:<lotId>`), so a later delivery of the same business refund id writes its own row instead of reusing an earlier one. Both components are length-framed because a canonical source event id may itself contain `:`; the id and the ownership recount are built from one helper, so no delivery's rows can be counted for another. The allocation is computed from the preparation read but fenced at the write. A first fence re-asserts the subscription reference, the exact period and the cumulative predecessor the arithmetic was derived from, so a renewal (including one a scheduled activation lands) or an earlier refund that commits in between aborts the batch instead of applying the money to a successor period. A closing fence proves this delivery's OWN revocation rows total exactly the prepared amount (their ids carry the transport identity) and that the cumulative reached the event's value, so a concurrent debit, expiry or competing refund — even one that leaves the balance at the anticipated value — cannot stand in for the revocation this batch had to write and aborts it. Either way the refund is never recorded as applied without the corresponding revocation and stays retryable. The pinned period price is required; a missing price refuses the event. Partial refunds touch only `subscription` lots, never `comp` or `top_up` lots.

An *immediate* paid transition — one whose event applies on arrival — commits its `applied` inbox receipt, its derived grant or revocation entries and its projection refresh in one `db.batch()`; an operator event's audit row joins the same batch. A configuration fault that cannot build the batch writes nothing.

A *deferred* start or renewal is two separate batches, and the receipt proves admission, not activation:

1. **Admission (on arrival).** The `deferred` inbox receipt, the pinned catalog statements and the `billing_deferred_events` scheduling row commit together. Nothing financial changes yet.
2. **Activation (when the period comes due).** The subscription period, its included grant, the projection refresh and the scheduling row's `applied_at` commit together under the deferral fence. This batch does **not** write an inbox row — the receipt is already there from batch 1 and an inbox row is append-only. `applied_at` on `billing_deferred_events`, not the receipt, is the evidence that activation landed.

So a present `billing_events` receipt proves the event was admitted; only `applied_at` (or the `applied` outcome of an immediate event) proves the entitlement changed.

Not every financial write is a canonical event, and the inbox is not their universal receipt. These writers carry the canonical `billing_events` receipt: `subscription.started`, `subscription.renewed`, `subscription.canceled`, `subscription.past_due`, `subscription.recovered`, `subscription.expired`, `subscription.refunded`, `credit.comp_granted` and `operator.plan_override`, plus the `subscription.expired` event workspace retirement writes. These carry local ledger/usage evidence only, because no event type models them: the UTC-month Free grant (a `billing_credit_lots` row plus its `grant` entry, minted once per workspace-month), the review debit (its `consume` entry, its `usage_events` row and its hold finalization in one batch), and the sweep's lot expiry and stale-hold release (one `expire` entry per lot or a `status` flip). Their replay safety comes from the lot id, the deterministic entry id, the partial unique indexes and the guarded zeroing rather than from a transport identity.

### Pricing

A commercial review's Credit price is computed once at preflight from pinned state and stored on the hold. A later catalog or quota change does not reprice it.

- **Shared usage.** `roundHalfUp(usage_events.rp × 1_000_000 ÷ pinned rp_per_credit)`, where `rp` is the same `max(1, ceil(base(level) × multiplier))` the RP ledger records: the executing bot's multiplier times the pinned quota profile's level weight.
- **Own-bot / BYOK usage.** `roundHalfUp(pinned base(level) × 1_000_000 × pinned byok_rate_bps ÷ (10_000 × pinned rp_per_credit))`. The owner multiplier is `1`; `base(level)` is the pinned `base_quick`, `base_standard` or `base_deep` for the review's actual level. A zero rate is a real free spend: the review writes its normal RP row and a zero Credit consumption but allocates no lot.
- A stored factor outside its domain (`rp_per_credit`, base weight or BYOK rate) makes the price unrepresentable and refuses the review as `price-out-of-domain`; it is never clamped to a guessed price.
- `usage_events.rp` remains the internal metering fact. A Credit entry references `(review_id, seq)` and `execution_token`; `review_token_usage` is diagnostic only and is never a Credit input.

### Credit authorization and settlement

SaaS review execution is financially fail-closed. `authorizeReviewExecution` runs before the sandbox is provisioned.

1. The mode is decided first: `self-hosted` returns without a plan, catalog or lot read.
2. An existing hold for the `executionToken` replays its pinned terms after validating the stored identity and independently re-checking current entitlement; it is never re-priced.
3. The operator-assigned `unlimited` plan answers before any bot multiplier is required: it is a non-commercial compatibility tier with no hold and no debit, and its RP metering keeps the non-blocking path.
4. A commercial plan requires a readable, in-domain executing-bot multiplier; a missing or out-of-domain factor refuses `price-out-of-domain`.
5. A paid plan requires an active subscription row with a canonical `current_period_start` and `catalog_version_id`; without them it refuses `billing-period-unconfigured`. No legacy period is fabricated.
6. A Free plan needs no active subscription: the server mints or reuses the UTC-month Free lot. A `past_due` payment status on the active subscription is permitted only while its pinned grace deadline is still in the future at the authorization instant; otherwise the refusal is `not-entitled`. `active` is the subscription status and `past_due` is a payment status of that same active row, not an alternative subscription status.
7. Terms come from the frozen snapshot; the level weight comes from the quota profile governing the workspace-month at the authorization instant. The preflight opens ONE `active` hold through a guarded INSERT that checks, in the same statement, the current entitlement, the pinned period/catalog identity and `available = unexpired lot remainder - active holds`. Two concurrent preflights cannot reserve the same Credits twice.
8. The hold pins the execution token, workspace, review, level, source, multiplier, amount, catalog, quota profile, period and subscription reference. A hold that outlives `AUTHORIZATION_TTL_MS` (24 hours) is surrendered by the sweep.

The final charge places the hold finalization, the FEFO ledger consumption and the `usage_events` row in the same `db.batch()`. The usage row prices RP directly from the authorization's pinned profile and never writes `workspace_quota_binding`. The ledger entry references the exact `(review_id, seq)` inserted in that batch, so the debit cannot point at another attempt. A replay of the same execution token appends no second entry. A FEFO conflict caused by a concurrent valid settlement is re-prepared within three attempts, each attempt atomic. Any other failure rolls usage and ledger back together.

### Charging posture for started reviews

The first canary keeps the current charging posture for a review that starts but produces no durable deliverable. The preflight opens the Credits hold before deterministic input admission; a refused input releases that unconsumed hold and costs nothing. After admission succeeds, the review is charged when the paid execution starts: `chargeUsage` consumes the reserved hold before the paid runner step launches. A started review that later ends without a deliverable — runner failure, container loss after claim, timeout or lost reply — remains charged; there is no automatic refund or Credit-back path.

Remediation stays manual and auditable: an operator issues a `comp` Credit lot through the Comp Grant form (`POST /_internal_admin/api/workspaces/:id/credit-grants`). The form supplies a stable `intentKey`, so retrying a lost response replays the same grant instead of creating another. Automatic compensation for platform-fault outcomes without a deliverable is a later evolution; it is intentionally outside this first canary, which leaves the money path unchanged.

### Credit lots, FEFO and expiry

`billing_credit_lots` is the spendable authority; `billing_credit_entries` is the append-only ledger. A lot is spendable only while `remaining_micros > 0` and `expires_at IS NULL OR expires_at > instant`.

- Order is FEFO: earliest non-null `expires_at`, then stable lot `sequence`, then `id`; non-expiring lots sort last.
- A consumption is one multi-row INSERT with deterministic ids `consume:<executionToken>:<lotId>`. The lot plan travels as one JSON parameter expanded by `json_each`, so a valid debit is not limited by D1's bind-variable count.
- An `AFTER INSERT` trigger on `billing_credit_entries` owns the balance mutation, the expiry check, the authoritative FEFO check, and the projection refresh. Both checks compare against the inserted row's own SQL `created_at` — the statement's insertion instant, never a caller's preparation-time read and never the batch's commit instant. Only an inserted row causes an effect, so a duplicate insert cannot debit twice, and no balance moves without its entry.
- A zero-amount consumption records one lot-less `consume` entry with `lot_id = NULL`; it still carries the execution identity. Partial unique indexes make one grant, one expiry and one consumption per execution replay-safe.
- The trailing total-allocation guard aborts the batch when the inserted rows do not add up to the requested amount. No writer updates a lot for a consumption.
- The sweep expires up to 100 unused lots per run with an `expire` entry per lot and a guarded zeroing, and releases up to 50 stale `active` holds by status flip. The entry and the zeroing require the same current-deadline and balance facts, so a period-end correction that wins the race leaves neither behind; a correction after a completed expiry changes only the date and never restores expired Credits. Re-running either is a no-op; both are SaaS-only.

Free allowance is the `free:<workspaceId>:<YYYY-MM>` lot for the half-open UTC calendar month `[month start, next month start)`. Minting is refused for a workspace holding an active paid subscription: its allowance is the subscription period's grant, not also a calendar-month Free lot.

### Billing projection

`workspace_billing_projection` is a rebuildable read model, never an enforcement authority: no authorization or spend decision reads it, so stale values can neither permit nor refuse a review.

- `balance_micros` is the unexpired remainder of every lot.
- `reserved_micros` is the sum of `active` holds.
- `included_remaining_micros` is the unexpired remainder of `free` and `subscription` lots only; `top_up` and `comp` are never an allowance.
- The row also mirrors the live subscription status, payment status, period, cancellation flag, grace deadline, plan and pinned catalog id.
- The refresh is one SQL statement derived from the authoritative rows. It is written in the event batch, the grant/expiry/hold-release batches and the consumption trigger, using the same instant as the fact that caused it. Table CHECKs refuse a state the read model cannot render (an out-of-set status, half a period, past due without grace).
- `rebuildWorkspaceBillingProjection` reproduces it from subscription, lots, entries and holds; a workspace with no row has had no commercial activity and reads as zero balances.

### Tenant API

All tenant handlers sit behind the workspace tenant gate; reads require membership and commands require owner/admin. Self-hosted answers 404 before any billing read or gateway work. A command never writes entitlement: it persists the client's intent, sends one signed generic request, and records the answer; subscription state changes only when a canonical event lands.

| Route | Contract |
|---|---|
| `GET /dashboard/:workspaceRef/api/billing` | `{ workspaceId, plan: {id,name}, subscription: {status,paymentStatus,currentPeriodStart,currentPeriodEnd,cancelAtPeriodEnd,graceUntil,catalogVersionId}, credits: {balanceMicros,reservedMicros,includedRemainingMicros}, pendingFreeGrant: {amountMicros,expiresAt} | null, lowBalanceWarningPercent: number, lots: [{id,source,grantedMicros,remainingMicros,expiresAt,createdAt}], ledger: [{id,lotId,kind,amountMicros,createdAt}], updatedAt }`. At most 25 lots (sequence descending) and 50 ledger rows (newest first). No RP field. |
| `GET /dashboard/:workspaceRef/api/billing/ledger` | Additive keyset page over the same ledger: `{ items: BillingLedgerPageRow[], nextCursor: string | null }`, where `BillingLedgerPageRow = { id, lotId, lotSource, kind, amountMicros, createdAt }`. Order is `created_at DESC, id DESC`. Query `cursor` is opaque `v1.` + base64url JSON `{createdAt, id}`; query `limit` is an integer in `1..100` (default `50`). At most `limit + 1` rows are fetched and `nextCursor` is non-null only when an extra row exists; no total is returned. Reuses `requireMember`, the SaaS-only 404 and `sessionForRead`; the workspace id comes only from the authorized member scope. A malformed cursor, a non-integer or out-of-range limit, or an unknown or repeated query key answers 400 `{ error }` before any read. |
| `GET /dashboard/:workspaceRef/api/billing/catalog` | `{ plans: [{id,name,priceCents,includedCreditMicros,creditsUnlimited,includedMembers,appsPerWorkspace,sharedBotAllowed}] }`, quoted from the sale boundary. `free` always reports `appsPerWorkspace: 0`; `pro` reports the live `platform.pro_app_limit` value (absent = 5), the same cap App admission enforces, not the frozen catalogue column. |
| `POST /dashboard/:workspaceRef/api/billing/subscription/checkout` | Body `{ planId, intentKey }`; the server resolves the plan's current snapshot and returns `{ commandId, url }`. A plan it does not sell answers 409 `billing_plan_not_sellable`. |
| `POST /dashboard/:workspaceRef/api/billing/subscription/portal` | Body `{ intentKey }`; returns `{ commandId, url }`. |
| `POST /dashboard/:workspaceRef/api/billing/subscription/cancel` | Body `{ atPeriodEnd: true, intentKey }`; returns `{ commandId, url }`. Local cancellation state arrives only through the canonical event. |

`/api/billing/ledger` is additive and changes neither the canonical ledger nor `GET /api/billing`'s existing subscription fields and first 50 legacy ledger rows. `lotSource` comes from a LEFT JOIN to the real `billing_credit_lots.source` and is `null` when the entry has no lot or the lot is absent; no event kind, label or source is invented. `listBillingLedgerPage` lives beside `LEDGER_HISTORY_SQL` in `src/dashboard/billing-routes.ts`; the existing index `billing_credit_entries_workspace_recent(workspace_id, created_at DESC, id DESC)` serves both SQL statements, so no migration is required. Like every tenant billing read, self-hosted answers 404 before any billing read and issues no request. The ledger face renders pages through `src/spa/components/LongListPagination.tsx` in load-more mode following the `### Ledger rows` rules in `DESIGN.md`: localized `BILLING_ENTRY_KINDS` and `BILLING_LOT_SOURCES`, absolute date/time, signed Credits with tabular figures, muted lot source when present, and missing lot context omitted.

`billingReadRoute` reads the Credit position live through `resolveEffectiveCreditPosition(readDb, workspaceId, plan.id, now)` instead of the projection. It is the same catalog planner preflight uses: `planFreeMonthlyGrant` computes the current UTC month's `free:<workspaceId>:<YYYY-MM>` allowance and expiry through `planBillingCatalogSnapshot` without executing its statements, and `ensureFreeCreditGrant` mints the lot with that same identity. When the live plan is Free (`isFreeTierPlan`) and the current-month lot row does not exist yet, the response adds the planned allowance to `balanceMicros` and `includedRemainingMicros` and reports it in `pendingFreeGrant`; otherwise `pendingFreeGrant` is `null`. `balanceMicros` is the unexpired lot remainder at `now` plus any pending Free grant, `reservedMicros` is the sum of `active` holds, and `includedRemainingMicros` is the unexpired remainder of `free` and `subscription` lots plus any pending Free grant. A sum outside the safe-integer micro-Credit domain is refused, never rounded. Because preflight mints that same grant before reserving, displayed `balanceMicros - reservedMicros` equals the Credits an authorization can spend; the projection still supplies the subscription display fields and `updatedAt`, and the plan is the live resolver's answer. `lowBalanceWarningPercent` is `getBillingLowBalanceWarnPercent(readDb).percent` from the platform setting in [operator admin surface](operator-admin-surface.md) § 3.8, never a source constant.

The read is zero-write: it uses `sessionForRead` and never creates a catalog version, Free lot, ledger entry, hold or projection row, so an unactivated Free workspace sees its pending allowance without a `GET` minting anything. A read failure on the setting falls back to its default through the same degraded read the console reports.

`intentKey` is client-owned, 8–128 characters of `[A-Za-z0-9._:-]`. `command_id` is derived from `(workspace, kind, intentKey)` and is the primary key of `billing_gateway_commands`, so the claim itself is the concurrency control. An identical retry with the same client payload replays the recorded answer; a different payload under the same key answers 409 `billing_intent_conflict`; a live lease answers 409 `billing_command_in_progress`. A failed or lease-expired claim is reclaimed by compare-and-set and resends the original persisted command, so a retry cannot present the gateway new terms under an id it has already seen.

The tenant Plan & Usage view (`WorkspacePlanUsage` in `src/spa/pages/WorkspacePlanUsage.tsx`) is the one adaptive commercial view, composed from `derivePlanUsageView` (`src/spa/pages/workspace-plan-usage-model.ts`), the boot deployment mode, `GET /api/settings/review-usage` (live plan, counts and actual-debit `usageBreakdown`) and `GET /api/billing` (subscription state, Credits, `pendingFreeGrant` and `lowBalanceWarningPercent`). Its parsers reject negative or fractional micro-Credits and any RP key, validate `pendingFreeGrant` and the threshold's `1..99` domain, and render Credits with two decimals. `deriveAllowanceSummary` adds `includedMicros` (`min(balanceMicros, includedRemainingMicros)`), `extraMicros` (`max(0, balanceMicros - includedRemainingMicros)`), `showComposition` (`extraMicros > 0`) and `warning` (`lowBalanceWarningPercent` present, total above zero, not exhausted, and `usedFraction + reservedFraction >= percent / 100`). Free and metered views render the pending Free allowance row with its expiry in the records card (suppressing the empty-lots message while it exists), the included/extra composition line when `showComposition` holds, the low-balance warning notice when `warning` holds, the exhausted notice for Free as well as metered plans, and always-visible lots with an append-only ledger page fetched through `GET /api/billing/ledger` and `LongListPagination`; the Unlimited view renders no Credit amount, allowance, period, records, ledger or subscription control; self-hosted mounts no billing component and requests neither `/api/billing` nor `/api/billing/ledger`.

### Operator API

- **Quota versions.** `GET /_internal_admin/api/quota-versions`, `POST .../preview` and `POST /_internal_admin/api/quota-versions` carry `byokRateBps`. A write requires a whole number of basis points in `0..1500`; `-1`, `1501`, fractions, `NaN` and a missing value are 400 and append no profile or audit row. The preview includes the rate, and publication re-reads it: a rate changed since the preview is 409 and requires a new preview. Existing profile rows keep `500` through the migration default; no historical rate is rewritten.
- **Past-due grace.** `PATCH /_internal_admin/api/runtime` accepts the single-setting body `{ billingPastDueGraceHours: number }`, an integer in `1..720`. `GET .../api/runtime` reports `billingPastDueGraceHours: { hours, min, max, degraded }` from the `billing.past_due_grace_hours` row; an absent row reads `72`, and a malformed or out-of-range stored value reads the default and is marked degraded. The write appends `runtime.billing_past_due_grace.set` to `platform_audit_events` in the same batch. No write rewrites an existing `grace_until`.
- **Comp grant.** `POST /_internal_admin/api/workspaces/:id/credit-grants` accepts `{ amountMicros, expiresAt?, reason, intentKey? }`: positive safe-integer micro-Credits, an optional future RFC3339 expiry, a non-empty reason, and an optional idempotency key of 8–128 characters from `[A-Za-z0-9._:-]`. It applies one audited `credit.comp_granted` event and answers `201 { grantId, workspaceId, amountMicros, expiresAt }`. Without a key each call creates a new grant. With a key, grant identity derives from the workspace and key, so an identical retry replays the original grant and `grantId`; reusing a key with different grant facts answers 409 without applying a second event. An invalid payload is 400, an unapplyable state (an unknown workspace) is 409 or 404 on the route's own check. It creates a `comp` lot and can never create a `top_up` lot.
- **Plan override.** Workspace plan assignment writes one audited `operator.plan_override` event instead of updating `workspace_subscriptions` directly. The override clears the paid period and pinned catalog; a paid plan without a canonical period refuses commercial reviews until a `subscription.started` or `subscription.renewed` event pins one.

### Failure boundaries

| Surface | Failure | Outcome |
|---|---|---|
| Preflight | insufficient Credits | terminal `quota` failure before the sandbox; no container starts |
| Preflight | entitlement, unconfigured billing period, unpriceable terms, unreadable billing state | terminal `entitlement` failure before the sandbox |
| Final SaaS settlement | refused debit: insufficient Credits | terminal `quota` failure; the hold is surrendered unless it was consumed |
| Final SaaS settlement | refused debit: entitlement, unprovable price, unreadable billing state or unproven write | terminal `entitlement` failure; the hold is surrendered unless it was consumed |
| Prepare retry | retryable transient prepare fault | the hold is retained so the same-token retry reuses it |
| Non-credit charge (self-hosted, operator `unlimited`) | metering fault | logged; the review continues and one `usage` failure row records the lost charge |
| Tenant read / command | self-hosted | 404 before any billing read |
| Tenant read (`GET /api/billing`) | pending Free grant cannot be priced (no covering snapshot or no included allowance) | 500 fail-closed; no catalog version, Free lot, ledger entry, hold or projection row is written |
| Tenant command | unconfigured gateway | 503 `billing_gateway_unconfigured` |
| Tenant command | gateway timeout, refusal or unreadable answer | 502 `billing_gateway_unavailable`; the claim is recorded `failed` and may be reclaimed |
| Event intake | self-hosted | 404 before any config, signature or DB work |
| Event intake | unconfigured SaaS gateway or missing DB | 503 `billing_gateway_unconfigured` |
| Event intake | invalid signature | 401 `invalid_signature` |
| Event intake | body over `BILLING_EVENT_BODY_LIMIT` | 413 |
| Event intake | malformed JSON or rejected envelope | 400 `invalid_body` / `rejected` with `code` and `field` |
| Event intake | conflicting duplicate | 409 `conflict`; the same error log carries `failure_class: "conflict"` |
| Event intake | storage fault | 500 `billing_unavailable`; one `ops_billing_event_intake_failed` **error** log carries `failure_class: "storage_fault"` |
| Event intake | canonical event the store cannot apply | 500 with `{ outcome: "refused" }`; the same error log carries `failure_class: "store_refused"` |
| Catalog feed | self-hosted | 404 before any config, signature or DB work |
| Catalog feed | unconfigured SaaS gateway or missing DB | 503 `billing_gateway_unconfigured` |
| Catalog feed | non-zero request body | 400 `invalid_contract` before signature verification |
| Catalog feed | invalid signature | 401 `invalid_signature` |
| Catalog feed | unreadable store, sellable plan without a covering snapshot, or an unpriced covering snapshot | 503 `billing_catalog_unavailable`; the whole feed is refused with no internal detail |
| Sweep | lot expiry or hold release fails | logged as `credit_lots_expire_failed` / `credit_holds_release_failed` warn; sibling lanes continue and the next tick retries |
| Sweep | deferred-event reconciliation scan throws at the top level | logged at error level (`ops_billing_due_reconcile_failed` with fixed detail `"due-event scan failed"`); sibling lanes continue and the next tick retries |

The intake error log is deliberately content-free: `failure_class`, the verified `source` label (`gateway`/`operator`/`system`) and a `correlation` value — 128 bits of SHA-256 over `(source, sourceEventId)` — and nothing else. No request body, signature, payload field, secret, tenant id, raw `sourceEventId`, exception message or store refusal reason is logged, because every one of those is caller- or driver-controlled text that can carry private metadata; `redactSecrets` is a known-shape filter, not a privacy boundary. The same delivery always yields the same correlation, so an operator can match repeats in Workers Logs; it cannot be reversed to the event id. The generic HTTP answer is the sender's contract. Scheduled reconciliation and the sweep keep their own `ops_billing_*` events.

The financial split is structural: `InsufficientCreditsError` and `BillingAuthorizationError` map to the `quota` and `entitlement` stages, and the non-blocking `usage` catch is reachable only on a call that carries no Credit authorization. A financial refusal is never degraded to "review continues".

### Self-hosted and non-commercial operation

- `DEPLOYMENT_MODE` is the only mode switch; an unset or invalid value throws.
- Self-hosted resolves the operator `unlimited` plan before any plan read, returns from `authorizeReviewExecution` before any billing read, registers no billing event route, mounts no gateway client and runs no billing sweep lane.
- Self-hosted still records review-level RP through the unchanged `chargeUsage` path, and a metering fault remains non-blocking.
- The operator-assigned `unlimited` tier in SaaS is the same non-commercial answer: RP is recorded, no hold or Credit debit is opened, and the commercial plan remains absent from the sold catalog.

## Invariants

- Credits are the only tenant-visible commercial denomination; no tenant billing payload or label renders RP.
- `billing_catalog_versions`, `billing_events` and `billing_credit_entries` are append-only; UPDATE and DELETE abort.
- One ordered event stream exists per `(workspaceId, source)`. No reader compares sequences across sources, no stored position is renumbered, and the gateway's counter never lives in this database.
- `billing_credit_lots.remaining_micros` moves only through the ledger's consumption trigger, its expiry pair, or a refund pair; no writer changes it for any other reason.
- One grant, one expiry and one consumption entry per identity; a replay creates no second financial effect.
- One execution has at most one hold, keyed by `execution_token`; only `active` holds subtract from the available balance.
- A SaaS review's Credit debit and its `usage_events` row commit in one batch, or neither commits.
- A paid workspace's entitlement and included Credits come from its canonical subscription period; a Free workspace's from the half-open UTC calendar month.
- The projection is derived state. No authorization reads it; the tenant billing read uses it only for subscription display fields and `updatedAt`.
- `GET /api/billing` is zero-write: it creates no catalog version, lot, ledger entry, hold or projection row, and its displayed `balanceMicros - reservedMicros` equals the Credits preflight authorizes, including the pending current-month Free grant while its lot is unminted.
- The commercial catalog is immutable once sold; no spec, route or writer reprices a historical period.
- Self-hosted performs no billing read, opens no gateway client and debits no Credits. Operator `unlimited` is non-commercial in every deployment.

## Where it lives

- `src/contracts/billing.ts`: `BILLING_EVENT_VERSION`, `CREDIT_MICROS_PER_CREDIT`, `DEFAULT_BYOK_RATE_BPS`, `BYOK_RATE_MAX_BPS`, the event types and payloads, catalog/lot/entry/hold/command/projection types, `parseBillingEvent`.
- `src/store/billing-catalog.ts`: `ensureBillingCatalogSnapshot`, `planBillingCatalogSnapshot`, `quoteBillingCatalog`, `quoteBillingPlan`, `readBillingCatalogFeed`, `INITIAL_SNAPSHOT_CLOCK_SKEW_MS`.
- `src/store/billing-events.ts`: `applyBillingEvent`, `applyDueBillingEvents`, `applyOperatorPlanOverride`, `applyOperatorCreditGrant`, `workspaceRetirementBillingStatements`, `BILLING_DUE_ROW_CAP`.
- `src/store/billing-credits.ts`: `ensureFreeCreditGrant`, `planFreeMonthlyGrant`, `resolveEffectiveCreditPosition`, `PendingFreeGrant`, `EffectiveCreditPosition`, `readCreditBalance`, `creditDebitStatements`, `expireCreditLots`, `releaseExpiredCreditHolds`.
- `src/store/review-credits.ts`: `authorizeReviewExecution`, `releaseCreditAuthorization`.
- `src/store/usage-store.ts`: `chargeUsage`, which composes the RP row, hold finalization and FEFO debit in one batch when a Credit authorization is supplied.
- `src/store/billing-projection.ts`: `readWorkspaceBillingProjection`, `billingProjectionStatement`, `rebuildWorkspaceBillingProjection`.
- `src/worker/billing-gateway.ts`: `signBillingRequest`, `verifyBillingRequest`, `createBillingGatewayClient`, the signature headers, the five-minute timestamp window, the ten-second timeout.
- `src/worker/billing-events.ts`: `POST /api/billing/events`.
- `src/worker/billing-catalog-feed.ts`: `GET /api/billing/gateway/catalog`.
- `src/dashboard/billing-routes.ts`: `billingReadRoute` (effective position, `pendingFreeGrant` and `lowBalanceWarningPercent`), the additive paginated ledger read (`billingLedgerReadRoute`, `listBillingLedgerPage`, `BILLING_LEDGER_PAGE_SQL`, `BILLING_LEDGER_PAGE_CURSOR_SQL`), catalog and command handlers, mounted in `APP_ROUTES` in `src/dashboard/index.ts`.
- `src/pipeline/review-attempt-execution.ts`: pre-sandbox `preflightPrepareCredit`, `InsufficientCreditsError`, `BillingAuthorizationError`, hold release and settlement.
- `src/dashboard/runtime-config-store.ts`: `BILLING_PAST_DUE_GRACE_KEY`, `parseBillingPastDueGrace`, `setBillingPastDueGrace`; `BILLING_LOW_BALANCE_WARN_PERCENT_KEY`, `BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT`, `parseBillingLowBalanceWarnPercent`, `getBillingLowBalanceWarnPercent`, `setBillingLowBalanceWarnPercent`.
- `src/admin/quota-versions.ts` and `src/contracts/rp-limits.ts`: the quota-version `byokRateBps` field and `isByokRateBps`.
- `src/admin/index.ts`: the runtime grace and low-balance threshold branches, the comp-grant route, and the plan-override route.
- `src/spa/pages/WorkspacePlanUsage.tsx`, `src/spa/pages/workspace-plan-usage-model.ts`, `src/spa/pages/data.ts`: the adaptive Plan & Usage view (pending Free row, allowance composition, low-balance warning, Free exhausted notice), its pure commercial-state discriminator (`deriveAllowanceSummary`, `AllowanceSummary`), and the strict billing/review-usage response parsers and Credits formatters.
- `src/spa/components/LongListPagination.tsx`: the shared presentational long-list shell (load-more and paged modes) used for ledger history pages.
- `tests/integration/billing-gateway-roundtrip.test.ts`, `tests/integration/peer-server.ts`, `tests/fixtures/billing-wire/request-response.json`, `tests/fixtures/billing-wire/semantic-vector.json` and `scripts/billing-wire-fixture.ts`: the local signed command/feed/intake round trip on Miniflare D1, the real local Worker it serves to the private suite's paired run, the synthetic wire vectors shared with the private adapter's own copy, their semantic SHA-256 pin and the generator/checker that proves parity.
- `migrations/0142_billing_catalog_inbox_ledger.sql`: catalog, inbox, deferral, lots, ledger, holds, command journal, projection and the additive subscription period columns, with their immutability and allocation triggers.
- `migrations/0143_quota_byok_rate.sql`: `quota_profiles.byok_rate_bps`, `NOT NULL DEFAULT 500 CHECK (0..1500)`.
- `migrations/0144_billing_deferred_last_attempt.sql`: the retry-attempt column behind the two-bucket due scan.
- `migrations/0145_billing_command_intent.sql`: the client intent hash and the command lease columns.
- `migrations/0152_billing_event_sequence_sources.sql`: the rebuilt `billing_events` unique key `(workspace_id, source, sequence)` and stored `version` column (`1 | 2`, history copied as 1) with its append-only triggers, and `billing_event_sequence_counters` seeded only for the local `operator`/`system` streams.
- `migrations/0154_billing_event_admission_order.sql`: `billing_event_admission_order` (the transaction-serialized admission ordinal, with a fail-closed version-1-only backfill) and the `billing allocation race` sentinel trigger.

## Change obligations

Update this page in the same change that alters a catalog field or resolution rule, an event type or payload, a subscription or refund transition, a price formula, the FEFO or expiry rule, a hold or settlement rule, the effective-position read or its zero-write invariant, a billing route or payload (including the gateway catalog feed), a failure mapping, or the self-hosted/commercial boundary. A change to the signed gateway wire also updates the shared synthetic fixture and the local round-trip test in both repositories.

Numeric commercial rules are load-bearing: changing the micro-Credit scale, the BYOK basis-point domain, a rounding rule, or the grace bounds requires the migration, contract, store, route and test changes together, and a new catalog version rather than an edit to historical rows. The entitlement page states the RP/Credit boundary; the operator admin page states the operator controls. Keep all three linked and consistent.
