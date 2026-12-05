/**
 * i18n module public face.
 *
 * The single string table for the whole dashboard: en.ts is the source of
 * truth, zh-CN.ts is type-checked against it, resolve.ts owns the locale
 * decision chain + mstar_locale cookie, t.ts is the isomorphic lookup, and
 * nav.ts is the shared navbar contract used by the Layout.
 *
 * The dictionaries themselves are NOT re-exported here: the SPA preloads only
 * the active locale (plus the admin surface where needed) through `load.ts`,
 * and the Worker registers both synchronously through `server.ts`.
 */
export type { Dictionary, WorkspaceDictionary } from "./en";
export {
  LOCALE_COOKIE,
  LOCALE_MAX_AGE_SEC,
  LOCALES,
  isLocale,
  resolveLocale,
  serializeLocaleCookie,
  type Locale,
} from "./resolve";
export {
  dictionaries,
  isDictionaryKey,
  registerLocaleMessages,
  t,
  type DictionaryKey,
  type LocaleMessages,
} from "./t";
export { initLocaleMessages, type LocaleSurface } from "./load";
export { NAV_ITEMS, type NavItem } from "./nav";
