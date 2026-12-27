import { t, type DictionaryKey, type Locale } from "../i18n";
import type { SpaPageId } from "./routes";

/**
 * A page the shell renders INSTEAD of the route's own page. Two early returns
 * in `pages.tsx` do this: a workspace-less sign-in sees the setup page, and a
 * support-grant operator sees the read-only support page, whatever the URL
 * names. The title has to follow what is on screen, not the path.
 */
type DocumentFace = "workspace-setup" | "support";

const FACE_LABELS: Record<DocumentFace, DictionaryKey> = {
  "workspace-setup": "workspace.setupHeading",
  support: "support.heading",
};

/** The boot's face flags, resolved in the same order `pages.tsx` renders them. */
export function documentFaceOf(boot: {
  needsWorkspace?: boolean | undefined;
  supportOnly?: boolean | undefined;
}): DocumentFace | null {
  if (boot.needsWorkspace === true) return "workspace-setup";
  if (boot.supportOnly === true) return "support";
  return null;
}

const PAGE_LABELS: Record<SpaPageId, DictionaryKey> = {
  home: "home.documentTitle",
  repos: "nav.targets",
  prs: "nav.prs",
  insights: "nav.insights",
  apps: "nav.apps",
  bots: "nav.bots",
  members: "nav.members",
  settings: "nav.settings",
  login: "login.heading",
  "app-detail": "appDetail.documentPage",
  "bot-detail": "bots.overviewTitle",
  onboarding: "manifest.onboarding.title",
};

export function pageDocumentTitle(
  locale: Locale,
  page: SpaPageId | null,
  face: DocumentFace | null = null,
): string {
  const brand = t(locale, "nav.brand");
  // `home` renders the Hero regardless of boot face flags (`pages.tsx`), so
  // its title follows the page, not the flags.
  const resolvedFace = page === "home" ? null : face;
  const label =
    resolvedFace !== null ? FACE_LABELS[resolvedFace] : page === null ? null : PAGE_LABELS[page];
  if (label === null) return brand;
  return t(locale, "common.pageTitle", { page: t(locale, label), brand });
}
