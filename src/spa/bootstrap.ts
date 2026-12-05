import { initLocaleMessages, type LocaleSurface } from "../i18n/load";
import type { Locale } from "../i18n/resolve";

/**
 * Last-resort face when the active locale chunk fails to load. The dictionary
 * is the missing input, so this is plain DOM with a reload link: no React tree,
 * no `t()` call, and no dictionary pulled back into the entry graph.
 */
export function renderBootstrapFailure(root: HTMLElement | null, locale: Locale): void {
  const mount = root ?? document.body;
  const zh = locale === "zh_CN";
  mount.textContent = "";
  const face = document.createElement("main");
  face.setAttribute("role", "alert");
  face.style.cssText =
    "display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;min-height:100vh;padding:24px;font-family:var(--font-sans,system-ui,sans-serif);text-align:center;background:var(--surface-page);color:var(--text-primary)";
  const title = document.createElement("h1");
  title.style.cssText = "margin:0;font-size:18px;font-weight:600";
  title.textContent = zh ? "页面加载失败" : "Page failed to load";
  const detail = document.createElement("p");
  detail.style.cssText = "margin:0;color:var(--text-muted);font-size:14px";
  detail.textContent = zh
    ? "界面语言资源未能加载。请检查网络连接后重新加载。"
    : "The interface language files could not be loaded. Check your connection and reload.";
  const reload = document.createElement("a");
  reload.href = window.location.href;
  reload.textContent = zh ? "重新加载" : "Reload";
  reload.style.cssText =
    "padding:8px 16px;border-radius:var(--radius-control);background:var(--button-primary-bg);color:var(--button-primary-fg);font-size:14px;text-decoration:none";
  // A fragment address (the app's own `#content`) would only scroll to the
  // same document, so the action must force the reload that retries startup.
  reload.addEventListener("click", (event) => {
    event.preventDefault();
    window.location.reload();
  });
  face.append(title, detail, reload);
  mount.append(face);
}

/** The active-locale load the entry performs before the first render. */
type LocaleLoader = (locale: Locale, surface: LocaleSurface) => Promise<void>;

/**
 * Load the active locale's copy, then mount. A rejected import renders the
 * failure face instead of leaving an empty document; `init` is injectable so a
 * test can drive that rejection without a broken network.
 */
export async function bootstrapSpa(
  root: HTMLElement | null,
  locale: Locale,
  surface: LocaleSurface,
  mount: (root: HTMLElement) => void,
  init: LocaleLoader = initLocaleMessages,
): Promise<void> {
  try {
    await init(locale, surface);
  } catch {
    renderBootstrapFailure(root, locale);
    return;
  }
  if (root === null) throw new Error("SPA root #root is missing");
  mount(root);
}
