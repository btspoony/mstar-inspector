/**
 * Execute a read-only batch of prepared D1 statements in a single `db.batch()`
 * roundtrip when supported, falling back to `Promise.all(stmt.all())` for
 * minimal unit-test D1 stubs that omit `.batch()`.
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
  return Promise.all(statements.map((stmt) => stmt.all()));
}
