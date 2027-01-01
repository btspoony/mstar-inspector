import type { Dictionary, WorkspaceDictionary } from "./en";
import { fallbackDictionaries } from "./fallback";
import type { Locale } from "./resolve";

/**
 * The copy registered for each rendered surface. The workspace entry registers
 * only its active locale (no admin keys); the admin entry registers the active
 * locale plus the admin surface. `initLocaleMessages` fills this before the
 * first render, so every component keeps calling the synchronous `t()`.
 *
 * The registry starts from the synchronous fallback so a caller that runs
 * before initialization (unit tests, scripts) still gets real copy. The
 * browser build stubs the fallback to nothing — its entry always awaits the
 * active-locale chunk first.
 */
export type LocaleMessages = WorkspaceDictionary | Dictionary;

export const dictionaries: Partial<Record<Locale, LocaleMessages>> = { ...fallbackDictionaries };

/** Register one locale's copy. Only the pre-render bootstrap calls this. */
export function registerLocaleMessages(locale: Locale, messages: LocaleMessages): void {
  dictionaries[locale] = messages;
}

type DictionaryKeyImpl<T> = {
  [K in keyof T & string]: T[K] extends string ? K : `${K}.${DictionaryKeyImpl<T[K]>}`;
}[keyof T & string];

export type DictionaryKey = DictionaryKeyImpl<Dictionary>;

function lookup(dict: LocaleMessages, key: DictionaryKey): string {
  let node: unknown = dict;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null) return key;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === "string" ? node : key;
}

/**
 * Resolve a dictionary key to a string. A caller before initialization still
 * resolves through the synchronous fallback seeded into the registry; the key
 * is the last resort.
 */
export function t(
  locale: Locale,
  key: DictionaryKey,
  params?: Record<string, string | number>,
): string {
  const messages = dictionaries[locale];
  const template = messages === undefined ? key : lookup(messages, key);
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] !== undefined ? String(params[name]) : match,
  );
}

/**
 * True when `key` resolves to a dictionary string: the SPA
 * validates server-emitted message keys before resolving them with `t()`,
 * so an unknown key (newer server, stale client) falls through to the
 * English `message` face instead of rendering the raw key.
 */
export function isDictionaryKey(key: string): key is DictionaryKey {
  const parts = key.split(".");
  for (const messages of Object.values(dictionaries)) {
    if (messages === undefined) continue;
    let node: unknown = messages;
    for (const part of parts) {
      if (typeof node !== "object" || node === null) {
        node = undefined;
        break;
      }
      node = (node as Record<string, unknown>)[part];
    }
    if (typeof node === "string") return true;
  }
  return false;
}
