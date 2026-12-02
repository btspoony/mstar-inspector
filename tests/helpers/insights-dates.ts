/**
 * Test-local date oracles for the insights bucket assertions. Production owns
 * only the grid builders; expected values are computed here from the same
 * seeded timestamps so no clock race enters the expectation.
 */

/**
 * UTC datetime string N days before now, hour forced to 12:00 UTC — the
 * same `YYYY-MM-DD HH:MM:SS` format SQLite datetime('now') writes. The
 * fixed hour keeps the date part stable across the test's runtime.
 */
export function reviewedAt(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  d.setUTCHours(12, 0, 0, 0);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** Monday-anchored week start (UTC, YYYY-MM-DD) for a SQLite datetime string. */
export function mondayOf(dt: string): string {
  const [y, m, d] = dt.split(" ")[0]!.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  const daysToMonday = (dow + 6) % 7;
  return new Date(Date.UTC(y!, m! - 1, d! - daysToMonday)).toISOString().slice(0, 10);
}
