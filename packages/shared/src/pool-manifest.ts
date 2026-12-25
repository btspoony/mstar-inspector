/**
 * why: Non-secret credential-pool manifest for the proxy/runner contract. It
 * reports which providers have a configured pool without exposing any key
 * bytes or pool sizes. Zero-dependency so both Worker and runner graphs can
 * import it.
 */

export type PoolManifestEntry = { provider: string; configured: boolean };

export type PoolManifest = { providers: readonly PoolManifestEntry[] };

/** Build the manifest from the provider ids that have at least one key. */
export function buildPoolManifest(providerIds: readonly string[]): PoolManifest {
  const seen = new Set<string>();
  const providers: PoolManifestEntry[] = [];
  for (const provider of providerIds) {
    if (provider === "" || seen.has(provider)) continue;
    seen.add(provider);
    providers.push({ provider, configured: true });
  }
  return { providers };
}

/** Whether the manifest declares a configured pool for `provider`. */
export function hasConfiguredProvider(manifest: PoolManifest, provider: string): boolean {
  return manifest.providers.some(
    (entry) => entry.provider === provider && entry.configured,
  );
}
