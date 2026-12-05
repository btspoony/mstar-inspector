// The Apps page's `?install=` address helpers. They live apart from the flow
// component so the Apps route can parse/close the intent without loading the
// flow's code.

/**
 * The installation intent this address carries: the App's NUMERIC GitHub id
 * under `install`. The query is navigation only — it grants no authority and
 * proves nothing about the installation. A value that is not a positive
 * integer is no intent, so the page offers no panel rather than a malformed
 * read.
 */
export function parseInstallIntent(search: string): number | null {
  const raw = new URLSearchParams(search).get("install");
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * This address with ONLY the installation intent dropped — every other
 * parameter and the hash stay, so closing the panel leaves the reader where
 * they were. `null` means there was no intent to strip.
 */
export function withoutInstallIntent(pathname: string, search: string, hash: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("install")) return null;
  params.delete("install");
  const query = params.toString();
  return `${pathname}${query === "" ? "" : `?${query}`}${hash}`;
}

/**
 * Where the Apps page's continuation panel lives, addressed to the panel's OWN
 * workspace — passed in, never re-derived from whichever page renders the CTA.
 */
export function installationContinueHref(base: string, githubAppId: number): string {
  return `${base}/apps?install=${githubAppId}`;
}
