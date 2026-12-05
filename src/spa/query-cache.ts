import { fetchJson } from "./api";

/** A fresh hit is served without a network read for this long. */
export const DEFAULT_MAX_AGE_MS = 15_000;
/** A stale snapshot stays renderable while it revalidates for this long. */
export const DEFAULT_STALE_WHILE_REVALIDATE_MS = 300_000;

export type CachedApiOptions = {
  maxAgeMs?: number;
  staleWhileRevalidateMs?: number;
  force?: boolean;
};

type CacheEntry = { value: unknown; storedAt: number; pending: Promise<unknown> | null };

const entries = new Map<string, CacheEntry>();
let cacheWindow: Window | null = null;

/**
 * The cache lives with one browsing context. A new `window` (a reload, a test's
 * fresh document) must never inherit the previous document's snapshots.
 */
function cacheForCurrentWindow(): Map<string, CacheEntry> {
  const current = typeof window === "undefined" ? null : window;
  if (current !== cacheWindow) {
    entries.clear();
    cacheWindow = current;
  }
  return entries;
}

/** Canonical address: parameter order never fractures a cache hit. */
export function normalizeCacheKey(url: string): string {
  const hashAt = url.indexOf("#");
  const withoutHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const queryAt = withoutHash.indexOf("?");
  if (queryAt === -1) return withoutHash;
  const path = withoutHash.slice(0, queryAt);
  const params = new URLSearchParams(withoutHash.slice(queryAt + 1));
  params.sort();
  const query = params.toString();
  return query === "" ? path : `${path}?${query}`;
}

function requestInto(
  cache: Map<string, CacheEntry>,
  key: string,
  url: string,
): Promise<unknown> {
  const entry = cache.get(key);
  if (entry?.pending !== undefined && entry.pending !== null) return entry.pending;
  const target: CacheEntry = entry ?? { value: undefined, storedAt: 0, pending: null };
  const pending = fetchJson(url).then(
    (value) => {
      // An invalidation may have replaced this request while it was in flight;
      // only the entry still installed at this key may take the answer.
      if (cache.get(key) === target) {
        target.value = value;
        target.storedAt = Date.now();
        target.pending = null;
      }
      return value;
    },
    (error: unknown) => {
      target.pending = null;
      // Never delete a newer replacement installed after an invalidation.
      if (cache.get(key) === target && target.storedAt === 0) cache.delete(key);
      throw error;
    },
  );
  target.pending = pending;
  cache.set(key, target);
  return pending;
}

/**
 * Read one API URL through the in-memory SWR cache.
 *
 * `snapshot` is the warm answer a page may paint immediately; the returned
 * promise is the read that confirms or replaces it. The promise starts only
 * when it is read, so a render-time snapshot peek never fires a request.
 */
export function cachedApiJson<T>(
  url: string,
  options: CachedApiOptions = {},
): { snapshot: T | null; promise: Promise<T> } {
  const cache = cacheForCurrentWindow();
  const key = normalizeCacheKey(url);
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const staleWhileRevalidateMs =
    options.staleWhileRevalidateMs ?? DEFAULT_STALE_WHILE_REVALIDATE_MS;
  const entry = cache.get(key);
  const age = entry === undefined ? Number.POSITIVE_INFINITY : Date.now() - entry.storedAt;
  const warm = entry !== undefined && age < maxAgeMs + staleWhileRevalidateMs;
  let started: Promise<T> | null = null;
  return {
    snapshot: warm && entry !== undefined ? (entry.value as T) : null,
    get promise(): Promise<T> {
      if (started !== null) return started;
      const latest = cache.get(key);
      const latestAge = latest === undefined ? Number.POSITIVE_INFINITY : Date.now() - latest.storedAt;
      if (latest !== undefined && options.force !== true && latestAge < maxAgeMs) {
        started = Promise.resolve(latest.value as T);
      } else {
        started = requestInto(cache, key, url) as Promise<T>;
      }
      return started;
    },
  };
}

/** Warm a route's read without changing any mounted view. */
export function prefetchApiJson(url: string): void {
  void cachedApiJson(url).promise.catch(() => {});
}

function matchesPrefix(key: string, prefix: string): boolean {
  const path = key.split("?")[0] ?? key;
  if (prefix.endsWith("/")) return path.includes(prefix);
  return path === prefix || path.endsWith(prefix) || path.includes(`${prefix}/`);
}

/** Drop every entry addressed under `prefix`, so the next read revalidates. */
export function invalidateApiPrefix(prefix: string): void {
  const cache = cacheForCurrentWindow();
  const normalized = normalizeCacheKey(prefix);
  for (const key of cache.keys()) {
    if (matchesPrefix(key, normalized)) cache.delete(key);
  }
}

/** Drop the whole in-memory read cache (logout, workspace delete). */
export function clearQueryCache(): void {
  cacheForCurrentWindow().clear();
}
