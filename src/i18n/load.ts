import type { Locale } from "./resolve";
import { registerLocaleMessages } from "./t";

export type LocaleSurface = "workspace" | "admin";

/**
 * Preload the active locale's copy before the first render: the workspace shell
 * loads only its own surface, the admin console also loads the admin keys. Each
 * branch is a literal dynamic import so Vite emits one chunk per locale and
 * surface; a static import would put every dictionary back in the entry.
 */
export async function initLocaleMessages(
  locale: Locale,
  surface: LocaleSurface = "workspace",
): Promise<void> {
  const workspace =
    locale === "zh_CN" ? (await import("./zh-CN")).zhCN : (await import("./en")).en;
  if (surface === "workspace") {
    registerLocaleMessages(locale, workspace);
    return;
  }
  const admin =
    locale === "zh_CN"
      ? (await import("./admin/zh-CN")).zhCNAdmin
      : (await import("./admin/en")).enAdmin;
  registerLocaleMessages(locale, { ...workspace, ...admin });
}
