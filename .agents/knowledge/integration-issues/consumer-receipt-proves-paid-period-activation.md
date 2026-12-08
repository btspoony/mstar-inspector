---
title: "Consumer Receipts Are the Only Proof of Paid-Period Activation"
date: 2026-12-08
last_updated: 2026-12-08
problem_type: integration_issue
category: integration-issues
severity: high
module: billing
tags:
  - billing
  - refunds
  - receipts
  - deferred-activation
  - contract-boundary
symptoms:
  - A partial refund is acknowledged ignored_stale while its paid period remains eligible to activate.
  - A deferred or unpublished payment has no consumer proof of activation.
root_cause: Local time and retry duplicate answers were used as proxies for the consumer's asynchronous activation decision.
resolution_type: code_fix
lifecycle: active
plan_id: 20261208-billing-contract-alignment
---

# Consumer receipts are the only proof of paid-period activation

## Problem

A payment gateway can retain a successful provider payment while the billing consumer has not activated the paid period. The period start may have passed, and a later retry may return `duplicate`, but neither fact proves that the consumer applied the period. Publishing a partial refund for such a period lets the consumer answer `ignored_stale`; acknowledging that answer loses the refund while the period remains eligible to grant its full allowance.

Time-based activation checks fail in three reachable windows:

- The consumer returned `deferred`, its due instant passed, and its activation sweep has not run.
- The original response was lost; a retry returns `duplicate`, which is not the original activation decision.
- The payment was accepted internally but its public projection is quarantined, so no public paid event or receipt exists.

The same failure appears on intake and repair when the two paths use different evidence.

## Symptoms

- A partial refund is acknowledged `ignored_stale` while its paid period remains eligible to activate.
- A deferred or unpublished payment has no consumer proof of activation.

## What didn't work

- **Period-start comparison:** a `deferred` period remains inactive after its start until the consumer's sweep runs.
- **Retry `duplicate`:** it proves an earlier answer existed, not whether that answer applied the period.
- **Legacy delivered state:** delivery state without the original receipt cannot distinguish `applied` from `deferred`.
- **No public paid event:** a publicly quarantined payment never reached the consumer, so elapsed time proves nothing.

## Solution

Persist the consumer's first exact receipt for each delivered public position in the same batch that marks the event delivered and advances the ordered head. Treat that receipt as immutable evidence.

Only an initial `applied` receipt proves that the paid period is active. `deferred`, `duplicate`, a pre-receipt legacy delivery without a receipt, and an undelivered or dead payment are all unproven. No public paid event is also unproven; never fall back to the period start or current clock.

The shared refund planner permits a partial reversal only with that proof. Without it, publish only a proven full reversal: the provider's cumulative refunded amount equals the paid basis and the refundable remainder is exhausted. Every other reversal becomes a named, visible quarantine before sequence allocation. Intake and repair use the same planner and retained provider evidence.

This deliberately trades automatic liveness for correctness. A partial reversal of a deferred or unpublished period stays pending for operator reconciliation. A later full-proof refund is an independent event and does not retire the older quarantine row. An acknowledgement operation whose closed reason set excludes this quarantine cannot be documented as a withdrawal path.

## Why this works

The consumer owns the asynchronous activation transition. Its first exact receipt is the only evidence of that decision, and persisting it beside the ordered-head advance prevents retries or clock changes from reinterpreting the result. Unknown evidence fails closed, so an unproven partial reversal cannot be silently acknowledged and lost.

## Verification

- Deliver a paid period with an initial `deferred` receipt, advance past its start, deliver a partial refund, and run the consumer's activation sweep: no refund envelope or sequence exists, the quarantine remains, and no allowance is granted by the refund path.
- Repeat with a lost original response answered `duplicate`, a legacy delivered position without a receipt, and a paid transaction whose public projection is quarantined.
- Prove an initial `applied` receipt still permits the ordinary live partial refund.
- Prove cumulative-equals-paid plus exhausted-remainder still publishes a full refund without activation proof.
- Run the same cases through repair with genuine retained provider bytes; an empty placeholder body does not exercise normalization and can produce a false refusal.
- Verify the first receipt cannot be updated or deleted and that the receipt write shares the delivery/head transaction.

## Prevention

Do not model an external system's activation with local time when that system owns an asynchronous sweep. Persist its explicit decision, distinguish the first decision from retry answers, and make unknown evidence fail closed. A recovery runbook must name operations the current command surface actually supports; an independent later event is not closure of an earlier quarantine row.
