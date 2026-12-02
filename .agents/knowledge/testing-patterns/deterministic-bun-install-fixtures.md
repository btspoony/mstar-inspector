---
module: release tests
date: 2026-12-02
problem_type: testing_pattern
category: testing-patterns
severity: high
applies_when:
  - A Bun test creates scratch package manifests and runs an install-spawning CLI.
  - The test must pass without registry access or a warm package cache.
tags:
  - bun
  - tests
  - offline
  - install
  - cache
---

# Deterministic Bun install fixtures

## Context

A test that creates a scratch manifest with registry dependencies still resolves registry metadata during `bun install`. A workflow cache keyed by the repository lockfile does not make that scratch graph reproducible: the scratch tree has no lockfile, and a cold runner can exceed Bun's implicit five-second test timeout.

## Guidance

- Pack every registry dependency used by the scratch tree into a local tarball and point its `file:` mapping at it from `overrides`, leaving the version pin in `dependencies` intact.
- Parameterize tarball helpers by package name and give each package its own build directory.
- Give every install-spawning test an explicit timeout budget; do not rely on the runner default.
- Verify the target test with a fresh empty cache directory: point `BUN_INSTALL_CACHE_DIR` at a new `mkdtempSync` dir. Initialize the cache variable in a separate statement so an empty expansion cannot silently select the default cache.

```ts
const cache = mkdtempSync(join(tmpdir(), "bun-install-cache-"));
const env = { ...process.env, BUN_INSTALL_CACHE_DIR: cache };
```

## Why This Matters

Local tarballs remove registry metadata and network latency from the test's contract. Explicit timeouts make a genuine hang fail at the intended budget instead of the runner default. The cold-cache run proves the fixture does not depend on a warm developer machine or CI cache.

## When to Apply

- Script tests that invoke `bun install`, `bun add`, or `bun x` in a temporary package tree.
- Release or deployment tests that must remain deterministic on cold runners.
- Tests whose production path intentionally uses the registry but whose fixture should not.

## Examples

### Before

```json
{
  "dependencies": {
    "@mstar-harness/engine": "4.7.3",
    "@mstar-harness/cli": "4.7.3"
  }
}
```

### After

```json
{
  "dependencies": {
    "@mstar-harness/engine": "4.7.3",
    "@mstar-harness/cli": "4.7.3"
  },
  "overrides": {
    "@mstar-harness/engine": "file:../../fixtures/mstar-harness-engine.tgz",
    "@mstar-harness/cli": "file:../../fixtures/mstar-harness-cli.tgz"
  }
}
```
