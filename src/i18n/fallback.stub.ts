import type { Dictionary } from "./en";
import type { Locale } from "./resolve";

/**
 * Browser build of `fallback.ts`: the entry awaits its active-locale chunk
 * before the first render, so the fallback stays empty and no dictionary is
 * pulled into the initial JS graph.
 */
export const fallbackDictionaries: Partial<Record<Locale, Dictionary>> = {};
