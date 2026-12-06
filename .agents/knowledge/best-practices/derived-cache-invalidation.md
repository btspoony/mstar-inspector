---
module: dashboard / installation repository cache
date: 2026-12-06
problem_type: best_practice
category: best-practices
severity: medium
applies_when:
  - A derived read result is cached across requests.
  - Multiple routes or isolates can mutate an input to the cached result.
  - Asynchronous work can finish after an invalidation.
tags:
  - cache
  - invalidation
  - concurrency
  - d1
  - derived-state
related_components:
  - src/dashboard/index.ts
  - src/admin/index.ts
  - src/store/d1-session.ts
---

# Derived cache invalidation: stable ownership, complete keys, and generations

## Context

A cached projection is only correct when its key contains every input that can change the result, every mutation path invalidates the same cache owner, and asynchronous work cannot publish a result that became stale while it was running.

## Guidance

- Key by all result-shaping inputs, including tenant, entity, and visibility scope. A scope-aware key prevents cross-scope hits but does not replace invalidation when the same scope is entered again later.
- Own the cache by a stable base binding or application-level identity. Per-request session wrappers can be distinct objects, so invalidating through a session may miss the entry created by the bare binding.
- Advance a generation on invalidation. Async workers capture the generation before awaiting and refuse to publish when it no longer matches.
- Invalidate from every successful mutation path, including operator/admin routes that bypass the dashboard handler.
- Bound retained entries and reclaim expired values. A TTL limits reuse; it is not a memory bound.

## Why This Matters

A cache can return authorized-shaped but stale data, retain unbounded payloads, or let an old in-flight walk undo a successful eviction. These failures are invisible to tests that only repeat a warm read or exercise one mutation route.

## When to Apply

- Caching D1/GitHub projections or other derived read models.
- Adding a new mutation route for an existing cached entity.
- Introducing per-request handles, sessions, or wrappers around a storage client.
- Adding TTL-based caches in long-lived isolates.

## Examples

### Before

```ts
const key = `${workspaceId}:${appId}`;
cache.get(key);                         // scope change reuses old projection
invalidate(sessionHandle, appId);       // different WeakMap owner
await walk();                            // may finish after invalidation
cache.set(key, result);
```

### After

```ts
const key = `${workspaceId}:${appId}:${app.scope}`;
const owner = baseBinding;
const generation = bucket.generation;
invalidate(owner, appId);                // advances generation
const result = await walk();
if (bucket.generation === generation) {
  cache.set(key, result);
}
```
