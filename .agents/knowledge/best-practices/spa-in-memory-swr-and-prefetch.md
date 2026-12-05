---
module: workspace and Admin SPA
date: 2026-12-06
problem_type: best_practice
category: best-practices
severity: medium
applies_when:
  - Adding in-memory SWR or speculative prefetch to a SPA.
  - A warm remount selects a different URL or cache key than the initial read.
  - A lazy locale or route chunk can fail before the root renders.
tags:
  - spa
  - swr
  - cache
  - prefetch
  - bundle-budget
related_components:
  - src/spa/query-cache.ts
  - src/spa/bootstrap.ts
  - src/spa/pages/AppDeliveryTab.tsx
  - tests/spa/bundle-budget.test.ts
---

# SPA SWR and prefetch: consume what you prefetch and bound what you retain

## Context

A SPA cache can reduce duplicate reads while accidentally creating new request storms, stale warm remounts, unbounded memory, or blank startup states. The failures usually appear at the boundary between producers and consumers rather than inside the cache helper itself.

## Guidance

- Key cache entries by a normalized URL, including every query parameter that changes the response. Treat a facet-bearing URL and a facet-free URL as different identities even when they return the same rows.
- Deduplicate pending reads, serve fresh snapshots immediately, and revalidate stale snapshots in the background. On response publication, enforce the settled-payload ceiling and remove expired entries without deleting newer replacement entries.
- Prefetch only when the destination consumes the same cache key. A producer that calls a cache helper while the destination calls raw `fetch` adds a request without improving the first render.
- Speculative row prefetch needs sustained intent, cancellation on leave/blur, a start-rate budget, and a separate active-read bound. Rate limits alone do not bound slow requests.
- Keep the first-page read identity stable across initialization, remount, and the first effect. If initialization seeds one URL and the effect requests another, a warm page can re-enter loading and lose valid data on failure.
- Test bundle size from the transitive static graph reachable from the HTML entry. Compute aggregate gzip over that graph and assert split markers by content, not only by filename.
- Keep bootstrap failure UI independent of lazy dictionaries. A recovery link that preserves a fragment may perform same-document navigation instead of reloading; use a real reload action when startup must be retried.

## Why This Matters

Cache correctness is a contract between URL identity, producer, consumer, mutation invalidation, and request lifecycle. Missing any one edge produces duplicate requests, stale UI, memory growth, or unrecoverable blank screens while ordinary happy-path tests still pass.

## When to Apply

- Introducing `cachedApiJson`, SWR, or hover/focus prefetch.
- Adding pagination, facets, filters, or optional query parameters to a cached read.
- Reviewing a warm remount or background revalidation failure path.
- Splitting locales/routes and adding a startup failure face.
- Writing a bundle budget or investigating duplicate network reads.

## Examples

### Before

```ts
prefetchApiJson(detailUrl); // producer uses cache
const data = await fetchJson(detailUrl); // destination bypasses cache
```

### After

```ts
const { snapshot, promise } = cachedApiJson(detailUrl);
if (snapshot) render(snapshot);
const data = await promise;
```
