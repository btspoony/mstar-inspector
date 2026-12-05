import { fetchJson } from "./api";

/** A fresh hit is served without a network read for this long. */
export const DEFAULT_MAX_AGE_MS = 15_000;
/** A stale snapshot stays renderable while it revalidates for this long. */
export const DEFAULT_STALE_WHILE_REVALIDATE_MS = 300_000;
/** Retention ceiling: a long browsing session reclaims its oldest payloads. */
export const CACHE_MAX_ENTRIES = 64;
/** Pointer intent must be sustained this long before a speculative read starts. */
export const PREFETCH_INTENT_MS = 150;
/** Speculative starts per window; crossing rows cannot fan out one GET per row. */
export const PREFETCH_MAX_PER_WINDOW = 2;
/** In-flight speculative reads; a slow one holds its slot until it settles. */
export const PREFETCH_MAX_IN_FLIGHT = 2;
const PREFETCH_WINDOW_MS = 1_000;

export type CachedApiOptions = {
  maxAgeMs?: number;
  staleWhileRevalidateMs?: number;
  force?: boolean;
};

type CacheEntry = {
  value: unknown;
  storedAt: number;
  /** `storedAt` plus the writing read's revalidation window; retention reaps past it. */
  expiresAt: number;
  pending: Promise<unknown> | null;
};

const entries = new Map<string, CacheEntry>();
let cacheWindow: Window | null = null;
const prefetchTimers = new Map<string, ReturnType<typeof setTimeout>>();
let prefetchStarts: number[] = [];
let speculativeInFlight = 0;

function resetSpeculation(): void {
  for (const timer of prefetchTimers.values()) clearTimeout(timer);
  prefetchTimers.clear();
  prefetchStarts = [];
  speculativeInFlight = 0;
}

/**
 * The cache lives with one browsing context. A new `window` (a reload, a test's
 * fresh document) must never inherit the previous document's snapshots.
 */
function cacheForCurrentWindow(): Map<string, CacheEntry> {
  const current = typeof window === "undefined" ? null : window;
  if (current !== cacheWindow) {
    entries.clear();
    resetSpeculation();
    cacheWindow = current;
  }
  return entries;
}

/**
 * Retention: reap payloads past their revalidation window and, above the
 * ceiling, the oldest settled payloads. An in-flight read is never reaped — it
 * is the dedupe target another caller joins.
 */
function pruneCache(cache: Map<string, CacheEntry>, now: number): void {
  for (const [key, entry] of cache) {
    if (entry.pending === null && entry.expiresAt <= now) cache.delete(key);
  }
  if (cache.size <= CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of cache) {
    if (cache.size <= CACHE_MAX_ENTRIES) return;
    if (entry.pending === null) cache.delete(key);
  }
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
  retentionMs: number,
): Promise<unknown> {
  const entry = cache.get(key);
  if (entry?.pending !== undefined && entry.pending !== null) return entry.pending;
  const target: CacheEntry = entry ?? {
    value: undefined,
    storedAt: 0,
    expiresAt: 0,
    pending: null,
  };
  const pending = fetchJson(url).then(
    (value) => {
      // An invalidation may have replaced this request while it was in flight;
      // only the entry still installed at this key may take the answer.
      if (cache.get(key) === target) {
        const storedAt = Date.now();
        target.value = value;
        target.storedAt = storedAt;
        target.expiresAt = storedAt + retentionMs;
        target.pending = null;
        // The ceiling is enforced when the payload lands, not only on the next
        // read: a burst of settling reads never leaves more than the budget.
        pruneCache(cache, storedAt);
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
  pruneCache(cache, Date.now());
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
        started = requestInto(cache, key, url, maxAgeMs + staleWhileRevalidateMs) as Promise<T>;
      }
      return started;
    },
  };
}

/**
 * Warm a route's read without changing any mounted view. Speculation waits for
 * sustained pointer intent, holds a per-window budget and a small set of
 * in-flight slots, so a pass over a list never starts one GET per row it
 * crossed and slow responses cannot pile up. Foreground reads never wait on
 * this budget.
 */
export function prefetchApiJson(url: string): void {
  cacheForCurrentWindow();
  const key = normalizeCacheKey(url);
  if (prefetchTimers.has(key)) return;
  prefetchTimers.set(
    key,
    setTimeout(() => {
      prefetchTimers.delete(key);
      const now = Date.now();
      prefetchStarts = prefetchStarts.filter((at) => now - at < PREFETCH_WINDOW_MS);
      if (prefetchStarts.length >= PREFETCH_MAX_PER_WINDOW) return;
      if (speculativeInFlight >= PREFETCH_MAX_IN_FLIGHT) return;
      prefetchStarts.push(now);
      speculativeInFlight += 1;
      void cachedApiJson(url).promise
        .catch(() => {})
        .finally(() => {
          // A window swap may have reset the counter while this read was live.
          speculativeInFlight = Math.max(0, speculativeInFlight - 1);
        });
    }, PREFETCH_INTENT_MS),
  );
}

/** Drop a speculative read whose pointer/focus intent ended before it started. */
export function cancelPrefetchApiJson(url: string): void {
  const key = normalizeCacheKey(url);
  const timer = prefetchTimers.get(key);
  if (timer === undefined) return;
  clearTimeout(timer);
  prefetchTimers.delete(key);
}

/**
 * Payloads held for the current document, in-flight reads included. The
 * settled count never exceeds `CACHE_MAX_ENTRIES`.
 */
export function retainedPayloadCount(): number {
  return cacheForCurrentWindow().size;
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
  resetSpeculation();
}
