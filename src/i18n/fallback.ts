import { enAdmin } from "./admin/en";
import { zhCNAdmin } from "./admin/zh-CN";
import { en, type Dictionary } from "./en";
import type { Locale } from "./resolve";
import { zhCN } from "./zh-CN";

/**
 * Synchronous copy for callers that run before `initLocaleMessages`: unit
 * tests, scripts and non-browser hosts. The Worker registers the same
 * dictionaries at module load; the browser entry awaits its active-locale
 * chunk before the first render, so Vite substitutes `fallback.stub.ts` and no
 * dictionary reaches the initial JS graph.
 */
export const fallbackDictionaries: Partial<Record<Locale, Dictionary>> = {
  en: { ...en, ...enAdmin },
  zh_CN: { ...zhCN, ...zhCNAdmin },
};
