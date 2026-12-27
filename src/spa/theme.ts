export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "mstar-theme";
export const LEGACY_THEME_STORAGE_KEY = "mstar.dashboard.theme";

function localStore(): Storage | undefined {
  const scope = globalThis as { localStorage?: Storage; window?: { localStorage?: Storage } };
  return scope.localStorage ?? scope.window?.localStorage;
}

function isTheme(value: string | null): value is Theme {
  return value === "light" || value === "dark";
}

export function storedTheme(): Theme | null {
  try {
    const storage = localStore();
    if (!storage) return null;
    const primary = storage.getItem(THEME_STORAGE_KEY);
    if (isTheme(primary)) return primary;
    const legacy = storage.getItem(LEGACY_THEME_STORAGE_KEY);
    return isTheme(legacy) ? legacy : null;
  } catch {
    return null;
  }
}

export function effectiveTheme(): Theme {
  return storedTheme() ?? "dark";
}

export function persistTheme(theme: Theme): void {
  try {
    const storage = localStore();
    if (!storage) return;
    storage.setItem(THEME_STORAGE_KEY, theme);
    storage.setItem(LEGACY_THEME_STORAGE_KEY, theme);
  } catch {
    // Storage can be unavailable in private contexts; the toggle still applies.
  }
}
