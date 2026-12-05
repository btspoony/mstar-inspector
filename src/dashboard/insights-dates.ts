
/**
 * Monday-anchored week start (UTC, YYYY-MM-DD) for a SQLite datetime
 * string — a JS mirror of the store's bucketing expression, so weekGrid
 * anchors on the SAME week definition as the weekly_trend SQL.
 */
export function mondayOf(dt: string): string {
  const [y, m, d] = dt.split(" ")[0]!.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  const daysToMonday = (dow + 6) % 7;
  return new Date(Date.UTC(y!, m! - 1, d! - daysToMonday)).toISOString().slice(0, 10);
}

function utcTodayMs(nowMs: number): number {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Every UTC date the insights window predicate can return, ascending:
 * `today - windowDays` .. `today` (the distribution day grid). The
 * window cut is time-of-day (`datetime('now', '-' || N || ' days')`), so a
 * review on the first date only lands after the cut — the same partial-edge
 * convention as `weekGrid`'s first/last partial Mondays. `nowMs` is the
 * caller's clock: the token read passes its injected window instant so the
 * grid and its SQL bounds cannot disagree.
 */
export function dayGrid(windowDays: number, nowMs: number = Date.now()): string[] {
  const today = utcTodayMs(nowMs);
  const grid: string[] = [];
  for (let ms = today - windowDays * 86_400_000; ms <= today; ms += 86_400_000) {
    grid.push(isoDate(ms));
  }
  return grid;
}

/**
 * Every Monday-anchored UTC week intersecting the insights window, ascending
 * (the distribution week grid): `mondayOf(today - windowDays)` ..
 * `mondayOf(today)`. Anchored via `mondayOf` — the SAME week definition as
 * the store's weekly_trend SQL, never a second one. First and last weeks are
 * partial (the window cuts mid-week). `nowMs` is the caller's clock, as in
 * `dayGrid`.
 */
export function weekGrid(windowDays: number, nowMs: number = Date.now()): string[] {
  const today = utcTodayMs(nowMs);
  const first = Date.parse(mondayOf(isoDate(today - windowDays * 86_400_000)));
  const last = Date.parse(mondayOf(isoDate(today)));
  const grid: string[] = [];
  for (let ms = first; ms <= last; ms += 7 * 86_400_000) {
    grid.push(isoDate(ms));
  }
  return grid;
}
