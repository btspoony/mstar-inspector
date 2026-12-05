import { orderedReads } from "../dashboard/ordered-reads";

/**
 * Execute a read-only batch of prepared D1 statements in a single `db.batch()`
 * roundtrip when supported, falling back to ordered per-statement reads for
 * minimal unit-test D1 stubs that omit `.batch()`.
 *
 * The fallback settles in DECLARED order: a later read that rejects first is
 * held back until every earlier read settles, so the first section's error is
 * the one that surfaces — the same precedence D1's sequential batch gives the
 * batch path. A plain `Promise.all` would hand the fastest rejection the win.
 */
export async function runD1Batch<
  S extends { all<T = Record<string, unknown>>(): Promise<{ results: T[] }> },
>(
  db: { batch?: (statements: never[]) => Promise<Array<{ results?: unknown[] }>> },
  statements: S[],
): Promise<Array<{ results: unknown[] }>> {
  if (statements.length === 0) return [];
  if (typeof db.batch === "function") {
    const results = await db.batch(statements as never[]);
    return results.map((entry) => ({ results: entry.results ?? [] }));
  }
  return orderedReads(statements.map((stmt) => stmt.all()));
}
