---
module: review-lifecycle
date: 2026-09-13
last_updated: 2026-12-08
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - adding recoverable GitHub mutations to queue consumers
  - reconciling external writes without replaying paid review work
  - bounding retries across D1 leases and remote APIs
  - reconciling a durable debt lane against a starved ordinary lane
tags:
  - github
  - d1
  - recovery
  - leases
  - idempotency
  - check-runs
  - queue-consumer
  - fairness
---

# Recover GitHub side effects with fenced durable intent

## Context

A queue consumer can publish the primary review successfully while a secondary GitHub mutation—thread resolution or Check Run update—times out, crashes, or returns an ambiguous transport result. Replaying the paid review to repair that side effect is wasteful and can duplicate comments. Treating a timeout as “not sent” is unsafe because GitHub may have accepted the request after the caller stopped waiting.

The repository implements this pattern across `src/pipeline/checks.ts`, `src/pipeline/consumer.ts`, `src/pipeline/publication-observation.ts`, `src/store/finding-lifecycle.ts`, `src/store/check-recovery-owed.ts`, `src/store/review-checks.ts`, `src/worker/check-reconcile.ts`, and `src/worker/lifecycle-reconcile.ts`. The normative product contract is `docs/specs/feature/review-lifecycle.md` §7.5, §7.7/§7.7a, §7.9/§7.9a, and §7.11 (including §7.11.2a owed-Check debt and §7.11.2b lane rotation).

## Guidance

### Persist identity and intent before relying on the remote result

Give each logical attempt a durable key and monotonically increasing generation. Persist a stable external marker derived from that row and generation; never recycle it. Keep immutable desired terminal intent separate from observed remote state:

```ts
interface RecoverableSideEffect {
  attemptKey: string;
  generation: number;
  externalId: string;
  desiredConclusion: "success" | "neutral" | "failure" | null;
  remoteStatus: "not-sent" | "sending" | "in-progress" | "completed" | "remote-unconfirmed";
}
```

Set the desired conclusion from persisted publication proof before attempting the terminal remote update. A failed update changes observed state, not the proof-derived desired intent.

### Fence every writer

Claim work with `(holder, lease_epoch, lease_expires_ms)`. Every attach, desired-intent, retry, suspension, and completion write includes the row identity, generation, holder, epoch, live lease, and expected nonterminal state in its predicate. A stale worker therefore updates zero rows instead of terminating newer work.

Use a stable execution deadline for abandonment. Ordinary `updated_at` activity must not extend that deadline.

### Distinguish proven zero-dispatch from unknown dispatch

Use three creation states:

1. `not-sent`: no request crossed the transport boundary;
2. `sending`: a request may have crossed, but no validated response was attached;
3. `in-progress`: a validated remote run id was attached.

Only a typed pre-dispatch refusal may report zero requests and roll `sending` back to `not-sent`. Any ordinary fetch rejection remains possibly sent. Recovery adopts by the durable external marker before considering creation.

**The original sender owes the fact, or recovery can only adopt.** A lane that records quiescence only for its own retries leaves the FIRST failure permanently unprovable: the row's dispatch state stays `unknown`, a later complete absence observation cannot certify anything, and every pass is read-only forever. Record the same fact at the first send too, before any phase transition, through one shared classifier — a received 5xx is a completed exchange, a typed pre-dispatch refusal is zero-dispatch, and everything else is possibly-sent. Quiescence and absence then stay two independent facts: the enumeration proves the comment is not there, the stored fact proves nothing of ours can still be travelling, and only both together authorize one republish of the stored payload.

A bounded adoption walk must be complete and unique. With two pages maximum, a saturated second page is incomplete even when only one candidate has been observed; duplicate candidates are ambiguous. Neither case authorizes update or re-create.

### Bind one authorized operation, and re-prove before the write

An absence certificate is not a licence to "get the comment published somehow". Derive the single operation from the certificate — target proven absent means create, a verified previous target means update — and carry that choice, the App identity, the target body digest and previous round, and the head into the sender. Re-read the head after the candidate scan and immediately before the write, and classify every marker you find. Any difference is a dispatch refusal, not a new plan: a moved head, a vanished or replaced target, a 403/404 on the certified update, a target reappearing under a certified create, a copied publication marker, a newer round, or an exact body at a different comment. The refusal must say whether a request had already left, because that fact decides the recorded dispatch state.

```ts
type AuthorizedDispatch = { operation: "create" | "update"; evidenceDigest: string };
// On drift: refuse, never re-plan. The caller refunds, drops the certificate and
// returns to discovery; the next send needs a fresh complete observation.
```

Two consequences are easy to get wrong. First, a lost-response **create** legitimately leaves a comment the certificate's target prediction did not contain, so "one exact candidate but not the expected target id" is adoptable ONLY while the durable pre-send authorization still stands and the certificate's operation was create; a merely certified or refunded row keeps that shape as a mismatch. Second, the pre-send authorization and the adoption candidate are different facts and need different columns. Storing both in one "outcome" field means the candidate write erases the authorization, and a proof write that then fails loses the ability to claim the very comment the authorized create left behind. Persist the authorization at the authorizing transition, clear it only on a refund that proves nothing dispatched or on a fresh certificate, and record adoption candidates separately.

Finally, make the safe phase transition for readers you cannot redeploy: a certificate or refund on a `prepared` row moves it to the discovery-only phase, so an older writer that knows only phases cannot claim it for a first send.

### Make inline cancellation invocation-owned

The primary review path has a short best-effort side-effect budget. A `begin` that outlives that budget continues detached, so its abandonment state must be owned by that invocation:

```ts
const abort = new AbortController();
const begin = lifecycle.begin(input, { signal: abort.signal });
const handle = await raceWithBudget(begin, () => abort.abort());
```

Never store this flag on a consumer-wide object and reset it for the next message. Multiple attempts for the same PR and SHA can coexist. A late begin must consult its own signal, retain any possibly-created remote identity, freeze a terminal desired state, and make recovery immediately due. Starting another message cannot un-abandon it.

### Give the terminal side effect its own budget and an owner

`begin` runs before model work and must stay cheap; terminalization runs after the review's outcome is durable, so one bound cannot serve both. Use two explicit budgets and make the parameter required — a defaulted budget silently applies the wrong one to a new caller:

```ts
await withHookTimeout(beginPromise, null, BEGIN_HOOK_BUDGET_MS, () => beginLatch.abandon());
const terminalize = lifecycle.terminalize({ handle, publicationId, outcome });
background.waitUntil(terminalize.catch((err) => log.warn(err)));   // invocation-owned
await withHookTimeout(terminalize, undefined, TERMINALIZE_HOOK_BUDGET_MS);
```

A detached promise with no `waitUntil` owner is not "best effort": the isolate may reclaim it between the budget expiry and the first durable write, leaving the row holding its full execution lease. Because the recovery selector only admits a row whose lease has expired, that gap costs a whole lease plus one reconciler period — measured at 15–25 minutes on a `*/15` schedule while the review comment had already been public for seconds. The check is a secondary side effect; its budget is about isolating it from publication, not about keeping the invocation alive.

The remote update itself needs a bound shorter than the hook budget, so the timeout is reached while the local lease is still usable. A timed-out request must report as possibly sent (`sent: 1`), never as zero, and the existing release path then makes recovery due in about a minute instead of at the execution deadline.

### Suspend unchanged operator failures without hiding recovery

Credential identity mismatch, decrypt failure, missing exact-App routing, disabled Apps, and review pause are operator-state failures, not transient per-row retries. Persist a bounded typed suspension reason plus a non-secret digest of the relevant encrypted envelope/routing state. An unchanged state stays outside the due batch and performs no credential probe.

Re-enable only after a relevant state change and a bounded proof:

- disabled → App becomes active and not deleted;
- paused → review is enabled;
- recorded digest differs from the readable current exact-App digest, including a previously absent recorded digest after a mapping repair.

Admission-check the run budget before invoking the proof factory. A pre-dispatch budget refusal writes no credential verdict or digest, so a later pass remains eligible. A real failed proof may stamp the new digest to prevent repeated probes.

### Count actual remote work and preserve stage isolation

Meter each actual request against both the per-run and active-row budgets. Credential preflight can consult only the run budget before a row is active; once active, its probe and mint requests count toward both caps. A refused request consumes no request budget and does not spend an attempt.

Keep secondary reconcilers independently guarded in scheduled composition. A failure in finding recovery must not suppress Check recovery, and a Check failure must not block the read-only sweep or primary review publication.

### Give an unfinishable obligation its own durable row

When a user-visible request is accepted but the side effect cannot be created right now, the refusal must become a row, not a log line and not a silent ACK. Model it as debt: identity (App + a stable, content-derived trigger id), the exact target when known, a closed-set `cause` and `create_state`, an alert, and a due time. Then:

- Keep the target columns NULLABLE. A trigger whose head could not be resolved still owes a visible outcome; uniqueness must therefore be the trigger, not the (unknown) target.
- Persist the planned remote identity **before** the create, and let the create path accept a preallocated id. A crash between create and link then replays the same identity instead of minting a second run, and an existing row for a preallocated id must be reported as "adopt this", never "create another".
- Upgrade an unknown target only from durable facts, only when unknown (`COALESCE`), and never from a weaker observation — a moving PR watermark is not proof that this trigger named that commit. A debt with no reliable target stays visible for an operator rather than guessing.
- Discharge the debt only on an exact match: linked to this publication and head, or conclusively answered. A terminal-but-unlinked or unprovable row keeps the debt open; it is never cleared eagerly and never duplicated.
- Make the correction path tri-state (`decided | reopened | undetermined`). A read fault, an unusable credential pair, or a refused reopen whose terminal row contradicts the proof is `undetermined`, which keeps the debt due; only a definite decision closes it. Losing that distinction is how a debt gets silently cleared while the user still has no answer.
- Fail closed on reads: an unreadable debt before a re-arm must throw so the settlement retries, not proceed as if there were no debt.

### Audit every operator override, or refuse it

An operator reset that leaves no trace is indistinguishable from an automatic claim. Require the authenticated actor and a nonblank written reason, write the append-only audit row in the SAME batch as the state transition and condition it on that transition's own generation/stamp, and refuse a work kind that has no audit trail yet rather than performing an unaudited reset. A refused override must change nothing and say so.

### Never let two lanes starve each other

A reserved share and a rotation solve different problems, and a fixed order solves neither once the budget cannot fund both:

- Reserve a floor for the debt lane only while work is due, and make the floor nonzero even at the minimum legal round — a share that rounds to zero starves the debt every pass.
- Clamp ordinary request timeouts to `deadline − reservedMs`, not only to the round deadline, or a single slow request eats the window it was reserved from.
- Re-check the window at every interruptible stage boundary (each query, each loop entry, and each read after a claim), and start no further read or mutation once it opens. A lease already claimed is not extended, deferred, or falsely released; let it lapse.
- When the round provably cannot fund both lanes, serve one lane per pass and alternate through a persisted one-row cursor. Fixing the order either way starves the other side permanently.
- State the physical residual honestly: a single non-preemptible statement can still consume the round, so step guards are not a hard real-time guarantee. Write that limit as a `shortcut:` comment next to the guard instead of pretending the window is enforced.

## Why This Matters

The state model makes ambiguous network outcomes honest. It prevents duplicate GitHub mutations, stale-worker completion, indefinitely pending Checks, repeated credential churn, and accidental paid-review replay. Separating desired proof from observed remote state also preserves the user-facing truth when GitHub is unavailable: the system can state what should be published without claiming that publication was confirmed.

It also keeps the *obligation* honest. A request that was accepted but could not be completed becomes durable debt with an exact target and a closed cause, so a missing Check or an unproven publication stays visible to an operator instead of vanishing into a log line. And a recovery system that cannot finish its own bookkeeping is not recovery: reserving a real share for the debt lane, yielding the ordinary lane at every stage boundary, and rotating whole passes at the minimum budget are what keep the obligation progressing instead of starving behind healthy work.

## When to Apply

- A queue or cron worker mutates a remote API after the main business result is already durable.
- The remote API supports an application-controlled marker that can be listed and adopted.
- Network timeout cannot prove whether a write was accepted.
- Multiple deliveries, retries, generations, or workers may act on the same logical operation.
- Operator state such as credentials or pause can remain unchanged across many cron passes.
- More than one delivery kind can explicitly ask for the same repair, so the request needs a stable identity of its own (a comment id, a rerequested run id) rather than the delivery id.

## Examples

### Unsafe

```ts
try {
  await createRemoteRun();
} catch {
  // A timeout is treated as absent, so the next pass creates another run.
  state = "not-sent";
}
```

A remote run may already exist. Re-create duplicates it, and a stale worker can later overwrite newer state.

### Recoverable

```ts
await markSending(fence);
try {
  const run = await createRemoteRun(externalId);
  await attachRun(fence, run.id);
} catch (error) {
  if (error instanceof RequestNotDispatched) {
    await rollbackSending(fence); // proven zero-dispatch only
  } else {
    await markRemoteUnconfirmed(fence); // adopt by externalId on recovery
  }
}
```

Recovery first performs a bounded complete adoption walk. It creates only after complete absence is proven, and it terminalizes only while the same fenced lease remains valid.
