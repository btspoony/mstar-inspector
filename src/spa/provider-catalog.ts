import { fetchJson } from "./api";
import { parseProviderCatalog, type StaticProviderCatalog } from "./pages/data";

/**
 * The shared catalog promises, addressed by BOTH the workspace base and the
 * catalog version. The base belongs to the identity because the catalog is a
 * per-workspace read: two workspaces serving the same version must not share
 * one promise, or the first caller's workspace payload answers the second
 * caller's request. Version alone is the cache key only while every caller
 * reads the same base, which is exactly what an embedded panel breaks.
 */
const catalogs = new Map<string, Promise<StaticProviderCatalog>>();

function catalogKey(base: string, version: string): string {
  return `${base}\u0000${version}`;
}

export function loadProviderCatalog(base: string, version: string): Promise<StaticProviderCatalog> {
  const key = catalogKey(base, version);
  const cached = catalogs.get(key);
  if (cached) return cached;
  const pending = fetchJson(`${base}/api/provider-catalog?v=${encodeURIComponent(version)}`)
    .then((value) => {
      const catalog = parseProviderCatalog(value);
      if (!catalog) throw new Error("Invalid provider catalog");
      return catalog;
    }).catch((error: unknown) => {
      catalogs.delete(key);
      throw error;
    });
  catalogs.set(key, pending);
  return pending;
}
