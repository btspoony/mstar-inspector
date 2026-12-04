---
module: paid review execution observability
date: 2026-12-05
problem_type: best_practice
category: best-practices
severity: high
symptoms:
  - "A paid review exec loses its reply with only `Network connection lost` and no runner diagnostics"
  - "Workflow history shows the review step ended, but the last seat/turn/tool is unknown"
  - "Zero-retry correctly prevents a second paid call, but also removes the retry that used to expose stderr"
root_cause: "The Sandbox adapter used ExecProcess.output(), which buffers stdout and stderr until completion. A lost reply discarded the runner's staged stderr, while the runner emitted only coarse stage boundaries and had no process-level fatal evidence."
resolution_type: workflow_improvement
related_components:
  - sandbox
  - review-runner
  - workflow
  - observability
tags:
  - paid-exec
  - reply-lost
  - streaming
  - logging
  - redaction
  - zero-retry
---

# Stream paid-exec diagnostics before the reply is lost

## Problem

A paid review runs inside a Cloudflare Container. The Worker previously called `ExecProcess.output()`, which returns only after the process exits. When the exec reply was lost, the call returned `Network connection lost` and the runner's buffered stderr disappeared with it. Workflow history proved that the `review` step ran, but not which seat, turn, tool, or provider error was active.

Zero-retry is required for a paid exec: a lost reply may mean the child is still running and may already have been charged. Removing retries is therefore correct, but it makes pre-loss diagnostics more important, not less.

## Root cause

There were three independent evidence gaps:

1. **Buffered transport:** `process.output()` holds both output channels until completion.
2. **Coarse runner trace:** `review_stage` marks stage entry/exit, but not the inner seat loop.
3. **No fatal boundary:** an uncaught process-level failure could exit without a structured terminal event.

`Network connection lost` is a transport observation, not a root cause. It can be emitted for a platform disconnect, a container exit, a closed pipe, or an internal child failure. The application must retain enough evidence to distinguish those cases without retrying the paid call.

## Solution

### Stream only the paid exec

`SandboxV1.execCommand` keeps the buffered `output()` path for short non-paid commands. The paid runner supplies an observer and uses concurrent `stdout`, `stderr`, and `exitCode` drains.

- Stdout is collected fully for the final envelope and is never logged.
- Stderr is processed line-by-line as it arrives.
- A completed paid result requires both streams to finish and `exitCode` to resolve.
- A stream failure, exit-code rejection, stdin failure, or host deadline remains `reply-lost`; the adapter does not retry, kill, destroy, or release capacity.

### Make diagnostics safe before they become logs

Runner-controlled text crosses a trust boundary. The Durable Object redacts before forwarding or retaining it:

1. Complete JSON is decoded; object keys and string values are redacted, then re-serialized.
2. Exact secrets are removed in raw and JSON-escaped forms.
3. Canonical secret-shape redaction runs next.
4. Only then is text truncated for a log line.

Incomplete structured lines, escape-bearing non-JSON lines, and oversized lines are discarded with a bounded byte-count marker. A diagnostic that cannot be proven safe must not be emitted.

### Bound every repeatable path

- Arbitrary stderr forwarding is capped at 200 lines, 512 characters per line.
- Progress forwarding has its own cap.
- Incomplete/oversized notices consume the arbitrary diagnostic budget.
- The retained stderr tail is capped at 64 KiB, including the stdin-failure note.
- Terminal evidence is emitted outside the repeatable budgets.

### Preserve terminal evidence

`runner_exec_lost` is emitted for dispatch loss, stream loss, timeout, and sibling failure. It carries a redacted cause and a bounded `recent_stderr` tail when available. Cleanup shares one absolute deadline across stderr drain, stdin abort/release, and reader cancellation.

### Instrument the inner loop

The runner emits `review_progress` snapshots deduplicated by seat, status, request count, tool count, and current tool. Payloads contain counters and tool names only—never prompts, tool arguments, model output, or provider error text.

Process-level fatal handlers emit `runner_fatal` and exit 1 only when the runner is the executable entry point.

## Invariants

- Zero-retry and fail-closed paid semantics do not change.
- A lost reply never authorizes a second paid launch.
- Stdout remains the sole envelope channel.
- Diagnostic normalization cannot turn a successful paid result into `reply-lost`.
- Non-paid exec behavior remains on the existing buffered path.
- Every exact secret is removed before truncation, forwarding, or retention.

## Failure matrix

| Observation | Durable/log evidence | Classification |
|---|---|---|
| Normal exit | streamed progress/stderr; full stdout envelope | `ran` |
| Deadline refusal before exec | sentinel stderr | `deadline-spent` |
| Host timeout | prior logs + `runner_exec_lost` + bounded tail | `reply-lost` |
| Stream/exit-code failure | prior logs + real redacted cause + bounded tail | `reply-lost` |
| Paid dispatch never returns | `runner_exec_lost` with empty tail | `reply-lost` |
| Diagnostic cannot be safely normalized | omission marker; transport result unchanged | unchanged |

## Verification

Focused tests cover pre-completion forwarding, exact/escaped/key/scalar redaction, incomplete and oversized input, split UTF-8 stdout, dispatch/stream/timeout loss, stalled stdin and cancellation, shared cleanup deadline, progress dedupe, and real-process fatal stderr/exit behavior. Direct-caller tests and typecheck protect the unchanged interfaces.

## Prevention

- Never use buffered `output()` as the only evidence path for a long-running paid exec.
- Treat zero-retry as a durability requirement: capture progress before the paid call, not only after it.
- Keep diagnostic parsing outside the transport success criterion; a bad log line must fail only the log line.
- Bound all repeatable log paths and reserve a terminal event outside those budgets.
