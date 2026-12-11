---
module: CI
date: 2026-12-11
problem_type: best_practice
category: best-practices
severity: medium
applies_when:
  - a GitHub Actions workflow must cancel superseded pull request runs without dropping push results
  - a large serial test suite must be split across a matrix without weakening per-file isolation
  - a matrix replaces a single required check context that other consumers already depend on
tags:
  - github-actions
  - concurrency
  - bun
  - sharding
  - ci
related_components:
  - .github/workflows/ci.yml
  - .bun-test-timings.json
---

# GitHub Actions concurrency and CI sharding

Two independent mechanisms decide whether a matrix build is trustworthy: which runs are
allowed to overlap, and whether every test file lands in exactly one shard. Each has a
default that looks correct and is not.

## Context

A serial Bun suite took about 26 minutes per pull request. Nearly all of that was one
`bun test --isolate` step, so the obvious fix was an eight-way matrix. Two questions came
with it: how to stop superseded pull requests from queueing behind each other, and how to
partition the suite without running a file twice or skipping one. Both answers have a
failure mode that only appears under real concurrency, not in a local run.

## Guidance

### Concurrency: one running and one pending run per group

A GitHub Actions concurrency group holds **at most one running and one pending** run. A run
that arrives while the group already has a pending run **replaces** that pending run — the
older pending run is cancelled without being started. So:

- `cancel-in-progress: true` cancels the running run and promotes the newest pending run.
- `cancel-in-progress: false` protects the **running** run only. The pending slot is still a
  single slot: a third arrival silently drops the second.

That second point is the trap. A push workflow with `cancel-in-progress: false` still loses
intermediate pushes, because the middle push was only pending when the third arrived. If
every push must report its own result, the group itself has to differ per run.

Two group shapes cover most workflows:

| Runs | Group | Cancel in progress |
|------|-------|--------------------|
| Pull requests | `workflow + ref` — one group per PR branch | `true`; a superseded commit will not merge |
| Everything else | `workflow + run_id` — one group per run | `false`; nothing to cancel against |

The ref-based group is what keeps two different pull requests from cancelling each other,
because each PR has its own ref. The run-ID group is what gives every push its own slot, so
no push displaces another. Keep `cancel-in-progress` as an event expression rather than a
literal so the PR branch keeps cancelling and the push branch keeps finishing:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

`github.run_id` is stable across a re-run of the same run, so re-running a push run reuses
its own group and still serialises against nothing else.

### Sharding: let the test runner partition discovery

Bun's own selector is the only trustworthy partition. `--shard=<i>/N` splits the discovered
file list deterministically and each file is covered exactly once; `--isolate` keeps one
serial process per file, so sharding does not weaken isolation. Do not hand-partition paths
— a later test file or a rename silently drops or duplicates coverage.

```yaml
strategy:
  fail-fast: false
  matrix:
    shard: [1, 2, 3, 4, 5, 6, 7, 8]
steps:
  - run: bun test --shard=${{ matrix.shard }}/8 --timings=.bun-test-timings.json --isolate
```

`--timings=<file>` balances the partition by recorded per-file wall-clock durations instead
of the runner's round-robin default. Record those durations from a real run of the same
suite, not by guessing: parse the group timestamps of a published log or run
`bun test --timings=<file> --update-timings` once. Two properties matter:

- **Untimed files still run.** A file absent from the timing table is discovered and
  assigned; it simply balances worse. Never treat a missing key as "skip".
- **A stale key is harmless.** Bun ignores a timing entry for a file it does not discover.
  Keeping the recorded table verbatim is correct; the alternative — pruning it to the
  current tree — only matters if a guard asserts table/tree equality.

With a dozen or more heavy files, balanced shards converge near the ideal split; an uneven
result (one shard far larger) is evidence the timings are stale or the suite has a single
dominant file.

### Preserve a stable aggregate check

A matrix produces one check per shard, so a consumer that required a single `test` context
now sees `test-shards (1)` … `test-shards (8)`. Add one aggregating job with the old name,
and make it depend on every upstream job:

```yaml
test:
  name: test
  needs: [checks, test-shards]
  if: always()
  runs-on: ubuntu-latest
  timeout-minutes: 5
  steps:
    - env:
        CHECKS_RESULT: ${{ needs.checks.result }}
        SHARDS_RESULT: ${{ needs.test-shards.result }}
      run: |
        for result in "$CHECKS_RESULT" "$SHARDS_RESULT"; do
          if [ "$result" != "success" ]; then
            echo "::error::an upstream job did not succeed: $result"
            exit 1
          fi
        done
```

`if: always()` is the part that makes this correct. A plain `needs:` job is **skipped** when
an upstream job fails or is cancelled, and a skipped required check does not read as a
failure — it reads as not-run or, worse for some consumers, as success. Binding each
`needs.<job>.result` into `env:` and failing on anything but `success` turns a failed,
cancelled, or skipped shard into a failed `test`. Bind the results you actually depend on;
a hand-written literal in place of `needs.<job>.result` passes review while proving nothing.

### Validate semantics with focused guards

A workflow guard is worth keeping only if it asserts behavior, not formatting. Parse the
workflow and assert what matters:

- the shard count and the deterministic `--shard=${{ matrix.shard }}/N` expression, with
  `--isolate` present and no `--no-isolate`;
- `fail-fast: false` and a bounded `timeout-minutes`;
- the effective concurrency group by **evaluating the expression** for two runs of one PR,
  two different PRs, and two pushes — a string comparison of the YAML text does not prove
  that pushes get distinct groups;
- the aggregate's `needs` set and the fact that each `env` binding names a real
  `needs.<job>.result`, then run the shell step for success/success, gate failure,
  shard failure, cancellation, and skip.

Construct the matrix, timing input, and check name from the parsed workflow; do not grep for
whitespace.

## Why This Matters

- A push run that never starts reports no result. Downstream consumers (a deploy gate, a
  required check, a release) then read stale success. `cancel-in-progress: false` looks like
  the fix and is not one.
- A hand-partitioned or filtered suite can lose coverage without failing. Only the runner's
  own selector, proven exact-once over the discovered file list, rules that out.
- A skipped aggregate check is the classic silent green: the job that was supposed to prove
  the matrix passed never ran, and the check context did not fail.
- Held-out time is a measurement, not a claim. A matrix estimate from per-shard recorded
  durations plus setup is an offline projection; report it as such until a hosted run
  observes the elapsed time.

## When to Apply

- A workflow mixes PR and push triggers and one of them must not drop runs.
- A serial test or build step dominates PR duration and a matrix is the next lever.
- A matrix changes the set of check contexts that branch protection or external tooling
  consumes.
- You are reviewing a CI change and want to know whether a claimed speedup or a "passing"
  check was actually observed.

## Examples

### Before

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Two pushes to the same branch share one group: the second runs, the third replaces it while
pending, and the second push never reports. `cancel-in-progress: false` on a `push` would not
change that.

### After

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

PRs keep one group per ref and cancel in progress; each push gets its own group and always
finishes. Shards keep the runner's exact-once partition with recorded timings, and the
aggregate `test` job turns any failed, cancelled, or skipped upstream job into a failed
required check.
