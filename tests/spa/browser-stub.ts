/**
 * Minimal browser stub for static renders of the SPA pages.
 *
 * Bun's test runtime provides no `document`/`window`, yet the pages read
 * `location.pathname` (their API base), `location.search` (URL state) and
 * `location.origin` (the one absolute URL a page prints — the App's webhook
 * delivery URL) during render. This installs exactly those reads for the
 * duration of a render and removes them again, so one test can render the SAME
 * page under two pathnames without leaking state into its neighbours.
 */
export function withLocation<T>(pathname: string, run: () => T, origin = "http://localhost"): T {
  const scope = globalThis as {
    location?: { pathname: string; search: string; hash: string; origin: string };
    window?: { location: { pathname: string; search: string; hash: string; origin: string } };
  };
  // A path drawn with its query (or fragment) states every half of the browser
  // location, so a page that reads `location.search`/`location.hash` sees what
  // the address actually says.
  const hashAt = pathname.indexOf("#");
  const hash = hashAt === -1 ? "" : pathname.slice(hashAt);
  const beforeHash = hashAt === -1 ? pathname : pathname.slice(0, hashAt);
  const split = beforeHash.indexOf("?");
  const location = {
    pathname: split === -1 ? beforeHash : beforeHash.slice(0, split),
    search: split === -1 ? "" : beforeHash.slice(split),
    hash,
    origin,
  };
  scope.location = location;
  scope.window = { location };
  try {
    return run();
  } finally {
    delete scope.location;
    delete scope.window;
  }
}
