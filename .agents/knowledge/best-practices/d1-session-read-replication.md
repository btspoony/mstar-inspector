---
module: dashboard / D1 sessions
date: 2026-12-06
problem_type: best_practice
category: best-practices
severity: high
applies_when:
  - A read route is eligible for D1 read replication.
  - A request performs authorization, configuration, maintenance, or mutation work.
tags:
  - d1
  - sessions
  - read-replication
  - bookmarks
  - cloudflare
related_components:
  - src/store/d1-session.ts
  - src/dashboard/index.ts
  - src/admin/index.ts
---

# D1 read replication: keep authority on primary and propagate write bookmarks

## Context

Cloudflare D1 Sessions can route heavy read-only work to replicas, but authorization and live configuration cannot inherit replica lag. A single request often mixes primary-only decisions, replica-eligible aggregates, and writes that must advance the browser's bookmark.

## Guidance

- Authorize on the bare D1 binding before opening a read session. Membership, maintenance, operator access, tenant scope, and server flags stay primary.
- Keep live plan, quota profile/ceiling, shared-bot availability, and late maintenance checks on the raw primary binding. Route only the intended aggregates through `sessionForRead`.
- Use `sessionForPrimary` for writes and append the resulting bookmark on every successful mutation, including state-changing GET callbacks such as OAuth bind/claim completion.
- Treat `first-primary` literally: only the session's first statement is guaranteed primary. Do not use later session statements for authorization or maintenance decisions after GitHub or other awaits.
- Test mixed handles explicitly. A split-handle fixture should let the session observe stale data while the raw binding observes current data, then assert refusal, zero writes, and no bookmark.

## Why This Matters

Opening a replica session too early moves security or configuration reads onto eventually consistent storage. Opening a primary session is not a blanket substitute for the raw binding: after the first statement, later reads may use a replica. Both mistakes can authorize work from stale state while ordinary happy-path tests still pass.

## When to Apply

- Adding `withSession` to a D1 read path.
- Mixing authorization, configuration, maintenance, and metering in one handler.
- Adding a state-changing GET callback or another mutation that bypasses method-based middleware.
- Reviewing bookmark propagation or `first-primary` semantics.

## Examples

### Before

```ts
const db = sessionForPrimary(rawDb);
await requireManager(db);          // first statement: primary
await githubLookup();              // time passes
await getMaintenanceMode(db);      // may now read a lagging replica
await write(db);
```

### After

```ts
await requireManager(rawDb);
await getMaintenanceMode(rawDb);   // late authority check stays primary
const db = sessionForPrimary(rawDb);
await write(db);
appendD1BookmarkCookie(c, db);
```
