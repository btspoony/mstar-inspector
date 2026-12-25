---
category: best-practices
problem_type: best_practice
module: review-store
severity: high
date: 2026-12-25
last_updated: 2026-12-25
tags: [d1, sqlite, like-limit, bind-limit, test-double]
applies_when:
  - Writing or reviewing SQL queries executed on Cloudflare D1
  - Designing SQLite test doubles with bun:sqlite
  - Replacing LIKE/GLOB prefix checks or building IN (...) / dynamic batch predicates
---

# Cloudflare D1 SQLite Runtime Limits and Test-Double Parity

## Context

`bun:sqlite` relaxes several limits that Cloudflare D1 strictly enforces at runtime. Queries that pass locally against a plain `Database(":memory:")` fixture can fail in production with `D1_ERROR` only after traffic hits a long identifier, a wide `IN (...)` clause, a large dynamic predicate, or a multi-statement control keyword.

Silent `.catch(() => false)` or `.catch(() => undefined)` wrappers around D1 queries compound the problem by masking those `D1_ERROR` exceptions as benign empty or unproven states.

## Guidance

1. **Avoid dynamic `LIKE` / `GLOB` patterns on unbounded identifiers.**
   D1 rejects any `LIKE` or `GLOB` pattern longer than 50 UTF-8 bytes with `D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR`, even when the pattern contains no wildcards or only escaped literals. Use exact `substr(col, 1, length(?1) + 1) <> (?1 || ':')` prefix comparisons or bounded lexicographic range predicates instead.

2. **Stay below D1's 100-bound-parameter ceiling per statement.**
   - Chunk `IN (...)` queries at `<= 90` unique parameters to leave headroom for companion predicates.
   - Clamp dynamic `LIMIT` sizes feeding a follow-up `IN (...)` statement with `Math.min(limit, 90)` — do not raise `0` to `1` when callers pass `limit = 0` for read-only plan probes.
   - Guard dynamic `EXISTS (...)` fan-out builders before constructing SQL so pathological inputs fail loudly before hitting D1.
   - Bound wire-level array lengths with a shared exported constant enforced at both the route and the store entry.

3. **Enforce D1's runtime limits in the shared SQLite test double (`tests/store/helpers.ts`).**
   - Register custom `like/2`, `like/3` (`ESCAPE`), and `glob/2` SQLite functions idempotently (`WeakSet<Database>`) with exact SQLite semantics (ASCII-only case folding for `LIKE`, case-sensitive `GLOB` with `[...]`/`^`/ranges/leading `]`, `NULL` propagation) and throw when `Buffer.byteLength(pattern, "utf8") > 50`.
   - Enforce `D1_MAX_BOUND_PARAMS = 100` in statement bind assertions.
   - Enforce `D1_MAX_SQL_BYTES = 100_000` in `prepare()`.
   - Strip SQL comments and leading whitespace in `prepare()` and reject D1-forbidden leading keywords (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `PRAGMA`, `VACUUM`, `ATTACH`, `DETACH`) while leaving `batch()` free to wrap raw transactions.
   - Scan SQL literal `LIKE '...'` / `GLOB '...'` patterns in `prepare()` so >50-byte literals fail even against empty tables.

4. **Capture the real SQL string for query-plan assertions.**
   Tests asserting `EXPLAIN QUERY PLAN` must spy on `db.prepare(...)` and explain the captured query emitted by the production function rather than duplicating a hardcoded SQL string that can drift silently.

5. **Log structured warnings when domain contracts require catching store errors.**
   When a fallback intentionally returns `false` or continues without rethrowing, emit a structured warning containing the attempt identifier and error cause before returning the fallback value.

## Why This Matters

- Dynamic `LIKE` with a UUID or prefixed attempt ID exceeds 50 bytes routinely once escaped or suffixed (`:%`), causing deterministic `D1_ERROR` failures in settlement and reconciliation paths.
- Unchunked `IN (...)` queries and unbounded `botIds` arrays stay green in unit tests with small fixtures and only trip `D1_ERROR: too many SQL variables` under production volume.
- Enforcing the same caps directly inside `wrapDb()` turns latent production-only outages into immediate test failures without slowing down suites.

## When to Apply

- Any new or modified SQL query using `LIKE`, `GLOB`, `IN (...)`, dynamic `EXISTS` clauses, or `LIMIT`-fed follow-up updates.
- Any `EXPLAIN QUERY PLAN` regression test over a store helper.
- Any `catch` block around a D1 query whose return contract intentionally swallows exceptions.

## Examples

### Before

```ts
function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const SETTLEMENT_RECORD_EXISTS = `(f.id = ?1 OR (f.track_id = ?1
   AND f.id NOT LIKE ?2 ESCAPE '\\'
   AND f.stage NOT IN (...)))`;
```

### After

```ts
const SETTLEMENT_RECORD_EXISTS = `(f.id = ?1 OR (f.track_id = ?1
   AND substr(f.id, 1, length(?1) + 1) <> (?1 || ':')
   AND f.stage NOT IN (...)))`;
```
