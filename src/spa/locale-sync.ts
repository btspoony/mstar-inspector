import type { Locale } from "../i18n";
import type { SpaBoot } from "./boot";

export const LOCALE_STORAGE_KEY = "mstar-locale";
export const LOCALE_SYNC_SESSION_KEY = "mstar.locale.synced";
export const LOCALE_SYNC_TIMEOUT_MS = 2000;

type StoredLocale = "zh" | "en";

const STORED_TO_LOCALE: Record<StoredLocale, Locale> = { zh: "zh_CN", en: "en" };

function localStore(): Storage | undefined {
  const scope = globalThis as { localStorage?: Storage; window?: { localStorage?: Storage } };
  return scope.localStorage ?? scope.window?.localStorage;
}

function writeStoredLocale(value: StoredLocale): void {
  try {
    localStore()?.setItem(LOCALE_STORAGE_KEY, value);
  } catch {
    // Storage can be unavailable; the server cookie stays the source of truth.
  }
}

export function rememberLocaleChoice(locale: Locale): void {
  writeStoredLocale(locale === "zh_CN" ? "zh" : "en");
}

export async function syncLocalePreference(
  boot: Pick<SpaBoot, "locale" | "localeExplicit">,
): Promise<boolean> {
  if (boot.localeExplicit === true) {
    rememberLocaleChoice(boot.locale);
    return true;
  }

  let desired: Locale | null = null;
  try {
    const raw = localStore()?.getItem(LOCALE_STORAGE_KEY) ?? null;
    if (raw === "zh" || raw === "en") desired = STORED_TO_LOCALE[raw];
  } catch {
    return true;
  }
  if (desired === null || desired === boot.locale) return true;

  let session: Storage | undefined;
  try {
    const scope = globalThis as { sessionStorage?: Storage; window?: { sessionStorage?: Storage } };
    session = scope.sessionStorage ?? scope.window?.sessionStorage;
    if (session === undefined) return true;
    const transition = `${boot.locale}->${desired}`;
    if (session.getItem(LOCALE_SYNC_SESSION_KEY) === transition) return true;
    session.setItem(LOCALE_SYNC_SESSION_KEY, transition);
  } catch {
    return true;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOCALE_SYNC_TIMEOUT_MS);
  try {
    await fetch("/dashboard/locale", {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ locale: desired }),
      signal: controller.signal,
    });
  } catch {
    // Reload once even if the POST failed; the server keeps the current locale.
  } finally {
    clearTimeout(timer);
  }
  window.location.reload();
  return false;
}
