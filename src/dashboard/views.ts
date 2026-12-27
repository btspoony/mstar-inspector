/**
 * note: Zero-build SSR HTML for /dashboard (architect decision Q8): TS
 * template strings + a single inline <style> block.
 *
 * The stylesheet paints from the semantic and component layers only. Its
 * values are the generated table in `ssr-tokens.generated.ts` — emitted from
 * the design system's token source by `scripts/build-tokens.ts` — because this
 * face cannot import the design system (module boundary, no DOM) and must not
 * keep a third hand copy of the palette. `SSR_TOKENS` below names the
 * vocabulary the rules use; a name it lists but the source does not declare is
 * a build error, not a blank declaration.
 *
 * Dark is the deterministic default (no OS fallback, v0.3.4): `:root` carries
 * the dark values, `:root[data-theme="light"]` re-declares the differing ones,
 * and page() inlines the pre-paint theme bootstrap so the stored
 * localStorage["mstar.dashboard.theme"] choice is honored before first paint.
 * Manifest pages stay zero client runtime — pre-paint bootstrap snippet only;
 * no bundle, no build chain, no new dependencies.
 */
import { t, type Locale } from "../i18n/server";
import type { SsrTheme } from "./ssr-tokens.generated";
import { ssrTokenValues } from "./ssr-tokens.generated";

const SSR_TOKENS = [
  "font-sans",
  "font-mono",
  "surface-page",
  "surface-raised",
  "surface-overlay",
  "text-primary",
  "text-secondary",
  "border-default",
  "tone-accent-fg",
  "tone-danger-bg",
  "tone-danger-border",
  "tone-danger-fg",
  "tone-warn-fg",
  "focus-ring",
  "shadow-card",
  "radius-control",
  "spacing-1",
  "spacing-2",
  "spacing-3",
  "spacing-4",
  "spacing-6",
  "spacing-8",
  "card-bg",
  "card-fg",
  "card-border",
  "card-radius",
  "card-padding",
  "button-primary-bg",
  "button-primary-fg",
  "button-primary-border",
  "button-height-md",
  "button-padding-md",
  "button-height-sm",
  "button-padding-sm",
  "button-radius",
  "typo-heading-24-size",
  "typo-heading-24-weight",
  "typo-heading-24-line",
  "typo-heading-24-tracking",
  "typo-heading-16-size",
  "typo-heading-16-weight",
  "typo-heading-16-line",
  "typo-copy-16-size",
  "typo-copy-16-line",
  "typo-copy-14-size",
  "typo-copy-14-line",
  "typo-label-12-size",
  "typo-label-12-weight",
  "typo-button-14-size",
  "typo-button-14-weight",
  "typo-button-14-line",
  "typo-button-12-size",
  "typo-button-12-weight",
  // Task pages (the standalone operation shell: setup/claim and the shared
  // refusal faces). Same generated table, no second set of values.
  "surface-inset",
  "border-subtle",
  "border-strong",
  "text-secondary",
  "text-muted",
  "tone-neutral-bg",
  "tone-neutral-border",
  "tone-neutral-fg",
  "tone-accent-bg",
  "tone-accent-border",
  "brand-mark-navy",
  "brand-mark-gold",
  "tone-success-bg",
  "tone-success-border",
  "tone-success-fg",
  "tone-warn-bg",
  "tone-warn-border",
  "button-secondary-bg",
  "button-secondary-fg",
  "button-secondary-border",
  "button-primary-hover-bg",
  "radius-pill",
  "row-h-compact",
  "typo-label-12-line",
  "typo-label-12-tracking",
  "typo-label-14-size",
  "typo-label-14-weight",
  "typo-mono-13-size",
  "spacing-10",
  "spacing-16",
] as const;

type SsrToken = (typeof SSR_TOKENS)[number];

const tokenValue = (theme: SsrTheme, name: SsrToken): string => {
  const value = ssrTokenValues[theme][name];
  if (value === undefined) throw new Error(`src/dashboard/views.ts names an undeclared token --${name}`);
  return value;
};

const declarations = (theme: SsrTheme, names: readonly SsrToken[]): string =>
  names.map((name) => `  --${name}: ${tokenValue(theme, name)};`).join("\n");

const DARK_DECLARATIONS = declarations("dark", SSR_TOKENS);
const LIGHT_DECLARATIONS = declarations(
  "light",
  SSR_TOKENS.filter((name) => tokenValue("light", name) !== tokenValue("dark", name)),
);


function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = `<style>
@font-face {
  font-family: "Outfit";
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url("/app-assets/outfit-latin-variable.woff2") format("woff2");
  unicode-range: U+0000-00FF, U+0100-024F, U+02BC, U+02C6, U+02DA, U+02DC,
    U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193,
    U+2212, U+2215, U+FEFF, U+FFFD;
}
/* The SSR face's token block. The values are the generated semantic/component
   layer (the checked-in ssr-tokens.generated.ts table), so these pages paint exactly
   what the SPA paints in the same theme; nothing here names a palette step.
   Dark is the console default and the deterministic fallback: the pre-paint
   bootstrap in page() applies a stored light/dark choice, which wins; unset
   stays dark in every browser (no OS fallback, v0.3.4). */
:root {
  color-scheme: dark;
${DARK_DECLARATIONS}
  /* The two-layer focus halo: the page plane inside, the focus duty outside. */
  --focus-halo: 0 0 0 2px var(--surface-page), 0 0 0 4px var(--focus-ring);
}
/* Stored manual choice — the only light face (the theme mechanism, applied
   pre-paint by the bootstrap in page()). Only the differing names re-declare;
   everything else follows through the token the dark block already set. */
:root[data-theme="light"] {
  color-scheme: light;
${LIGHT_DECLARATIONS}
}
/* Stored manual dark — dark is already the :root default, so the explicit
   attribute is a documented no-op (every stored choice maps to a branch). */
:root[data-theme="dark"] {}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  background: var(--surface-page);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: var(--typo-copy-16-size);
  line-height: var(--typo-copy-16-line);
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-4);
  min-height: 56px;
  padding: 0 var(--spacing-4);
  background: var(--surface-raised);
  border-bottom: 1px solid var(--border-default);
}
header h1 {
  margin: 0;
  font-size: var(--typo-heading-16-size);
  font-weight: var(--typo-heading-16-weight);
  line-height: var(--typo-heading-16-line);
  white-space: nowrap;
}
header h1 a {
  color: var(--text-primary);
  text-decoration: none;
}
header h1 a:focus-visible { outline: none; box-shadow: var(--focus-halo); border-radius: var(--radius-control); }
header .user {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--spacing-1);
  margin-left: auto;
  color: var(--text-secondary);
  font-size: var(--typo-label-12-size);
  font-weight: var(--typo-label-12-weight);
}
header .user a {
  display: inline-flex;
  align-items: center;
  height: var(--button-height-sm);
  padding: var(--button-padding-sm);
  border-radius: var(--button-radius);
  color: var(--text-primary);
  text-decoration: none;
  font-size: var(--typo-button-12-size);
  font-weight: var(--typo-button-12-weight);
}
header .user a:hover { background: var(--surface-overlay); }
header .user a:focus-visible { outline: none; box-shadow: var(--focus-halo); }
header .user span { padding: 0 var(--spacing-2); color: var(--text-secondary); white-space: nowrap; }
.banner a { color: inherit; }
h1 {
  margin: 0;
  font-size: var(--typo-heading-24-size);
  font-weight: var(--typo-heading-24-weight);
  line-height: var(--typo-heading-24-line);
  letter-spacing: var(--typo-heading-24-tracking);
}
main { max-width: 960px; margin: 0 auto; padding: var(--spacing-6) var(--spacing-4); }
/* Auth-journey faces (SSR sync): the no-chrome auth surfaces
   (denied / removed / forbidden / OAuth error) now render through the task
   shell above (taskPage + refusal), so no centered-card block lives here. */
section {
  background: var(--card-bg);
  color: var(--card-fg);
  border: 1px solid var(--card-border);
  border-radius: var(--card-radius);
  padding: var(--card-padding);
}
section form { margin-top: var(--spacing-4); }
section h2 {
  margin: 0 0 var(--spacing-2);
  font-size: var(--typo-heading-16-size);
  font-weight: var(--typo-heading-16-weight);
  line-height: var(--typo-heading-16-line);
}
section p { margin: 0 0 var(--spacing-2); }
.status { color: var(--text-secondary); font-size: var(--typo-copy-14-size); line-height: var(--typo-copy-14-line); }
.note { color: var(--tone-warn-fg); font-size: var(--typo-copy-14-size); }
.banner {
  border: 1px solid var(--tone-danger-border);
  border-radius: var(--radius-control);
  background: var(--tone-danger-bg);
  color: var(--tone-danger-fg);
  padding: var(--spacing-4);
}
a.primary, button.primary {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--button-primary-border);
  border-radius: var(--button-radius);
  height: var(--button-height-md);
  padding: var(--button-padding-md);
  font-family: var(--font-sans);
  font-size: var(--typo-button-14-size);
  font-weight: var(--typo-button-14-weight);
  line-height: var(--typo-button-14-line);
  cursor: pointer;
  text-decoration: none;
}
a.primary:focus-visible, button.primary:focus-visible, a.cancel:focus-visible {
  outline: none;
  box-shadow: var(--focus-halo);
}
a.primary, button.primary {
  background: var(--button-primary-bg);
  border-color: var(--button-primary-bg);
  color: var(--button-primary-fg);
}
.id { font-variant-numeric: tabular-nums; font-family: var(--font-mono); }
a.cancel { color: var(--text-primary); margin-left: var(--spacing-3); }
main > section + section { margin-top: var(--spacing-8); }
/* Task pages — the standalone operation shell (design-system prototype
   src/design-system/prototypes/claim-flow.html): no console chrome, one
   centered column, one card, one primary action. */
main.task { max-width: 880px; margin: 0 auto; padding: var(--spacing-10) var(--spacing-6) var(--spacing-16); }
main.task.refusal { padding-top: var(--spacing-16); }
.masthead { display: flex; flex-wrap: wrap; align-items: center; gap: var(--spacing-3); }
.brand {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-2);
  font-size: var(--typo-label-14-size);
  font-weight: 600;
  letter-spacing: -0.025em;
}
.brand svg { width: 24px; height: 24px; flex: none; color: var(--tone-accent-fg); }
.brand .facet-hi { fill: var(--tone-accent-fg); }
.brand .facet-lo { fill: var(--tone-accent-fg); fill-opacity: 0.65; }
:root[data-theme="light"] .brand .facet-hi { fill: var(--tone-accent-bg); }
:root[data-theme="light"] .brand .facet-lo { fill: var(--tone-accent-border); }
.masthead .who {
  margin-left: auto;
  font-size: var(--typo-label-12-size);
  letter-spacing: var(--typo-label-12-tracking);
  color: var(--text-muted);
}
.task-card {
  margin-top: var(--spacing-8);
  background: var(--card-bg);
  color: var(--card-fg);
  border: 1px solid var(--card-border);
  border-radius: var(--card-radius);
  padding: var(--card-padding);
}
main.task.refusal .task-card { max-width: 384px; margin: 0 auto; box-shadow: var(--shadow-card); }
main.task.refusal .brand { display: flex; width: fit-content; margin-bottom: var(--spacing-4); }
.task-card > :first-child { margin-top: 0; }
.task-card > :last-child { margin-bottom: 0; }
.task-card h1 {
  margin: 0 0 var(--spacing-3);
  font-size: var(--typo-heading-24-size);
  font-weight: var(--typo-heading-24-weight);
  line-height: var(--typo-heading-24-line);
  letter-spacing: var(--typo-heading-24-tracking);
}
.task-card h2 {
  margin: 0 0 var(--spacing-2);
  font-size: var(--typo-heading-16-size);
  font-weight: var(--typo-heading-16-weight);
  line-height: var(--typo-heading-16-line);
}
.task-lede { margin: 0 0 var(--spacing-4); max-width: 66ch; color: var(--text-secondary); font-size: var(--typo-copy-14-size); line-height: var(--typo-copy-14-line); }
.task-note { margin: var(--spacing-2) 0 0; max-width: 66ch; color: var(--text-muted); font-size: var(--typo-copy-14-size); line-height: var(--typo-copy-14-line); }
.facts {
  margin: 0 0 var(--spacing-4);
  padding: var(--spacing-3) var(--spacing-4);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--spacing-2) var(--spacing-4);
  background: var(--surface-inset);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
}
.facts dt {
  font-size: var(--typo-label-12-size);
  line-height: var(--typo-label-12-line);
  letter-spacing: var(--typo-label-12-tracking);
  font-weight: var(--typo-label-12-weight);
  color: var(--text-muted);
}
.facts dd {
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
  color: var(--text-secondary);
  font-size: var(--typo-copy-14-size);
  line-height: var(--typo-copy-14-line);
}
.facts dd.mono { font-family: var(--font-mono); font-size: var(--typo-mono-13-size); font-variant-numeric: tabular-nums; }
.task-group { margin: 0 0 var(--spacing-4); }
.task-group > .task-lede { margin-bottom: var(--spacing-2); }
.rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 1px; background: var(--border-subtle); border: 1px solid var(--border-default); border-radius: var(--radius-control); overflow: hidden; }
.rows li { display: flex; align-items: center; gap: var(--spacing-3); min-height: var(--row-h-compact); padding: 9px 12px; background: var(--surface-inset); }
.rows .repo { flex: 0 1 auto; min-width: 76px; overflow: hidden; text-overflow: ellipsis; font-family: var(--font-mono); font-size: var(--typo-label-14-size); white-space: nowrap; }
.rows .pill:first-of-type { margin-left: auto; }
.choices li.selected { background: var(--surface-overlay); }
.choices .pick { flex: 1; min-width: 0; font-size: var(--typo-label-14-size); font-weight: var(--typo-label-14-weight); }
.choices form { margin: 0; }
.pill {
  display: inline-flex;
  align-items: center;
  flex: none;
  height: 20px;
  padding: 0 var(--spacing-2);
  border-radius: var(--radius-pill);
  white-space: nowrap;
  border: 1px solid var(--tone-neutral-border);
  background: var(--tone-neutral-bg);
  color: var(--tone-neutral-fg);
  font-size: var(--typo-label-12-size);
  line-height: var(--typo-label-12-line);
  font-weight: var(--typo-label-12-weight);
}
.pill.accent { border-color: var(--tone-accent-border); background: var(--tone-accent-bg); color: var(--tone-accent-fg); }
.pill.ok { border-color: var(--tone-success-border); background: var(--tone-success-bg); color: var(--tone-success-fg); }
.task-notice {
  margin: var(--spacing-4) 0 0;
  padding: var(--spacing-3) var(--spacing-4);
  border-radius: var(--radius-control);
  border: 1px solid var(--tone-neutral-border);
  background: var(--tone-neutral-bg);
  color: var(--tone-neutral-fg);
  font-size: var(--typo-copy-14-size);
  line-height: var(--typo-copy-14-line);
}
.task-notice.warn { border-color: var(--tone-warn-border); background: var(--tone-warn-bg); color: var(--tone-warn-fg); }
.task-notice.danger { border-color: var(--tone-danger-border); background: var(--tone-danger-bg); color: var(--tone-danger-fg); }
.task-notice.success { border-color: var(--tone-success-border); background: var(--tone-success-bg); color: var(--tone-success-fg); }
.task-notice a { color: inherit; }
main.task.refusal .task-notice { margin-top: 0; }
.task-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--spacing-3); margin-top: var(--spacing-6); }
.btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-1);
  height: var(--button-height-md);
  padding: var(--button-padding-md);
  border: 1px solid transparent;
  border-radius: var(--button-radius);
  font-family: var(--font-sans);
  font-size: var(--typo-button-14-size);
  font-weight: var(--typo-button-14-weight);
  line-height: var(--typo-button-14-line);
  white-space: nowrap;
  cursor: pointer;
  text-decoration: none;
}
.btn-primary { background: var(--button-primary-bg); border-color: var(--button-primary-border); color: var(--button-primary-fg); }
.btn-primary:hover { background: var(--button-primary-hover-bg); }
.btn-secondary { background: var(--button-secondary-bg); border-color: var(--button-secondary-border); color: var(--button-secondary-fg); }
.btn-secondary:hover { background: var(--surface-overlay); }
.btn-sm { height: var(--button-height-sm); padding: var(--button-padding-sm); }
.task-link { color: var(--focus-ring); text-decoration: none; font-size: var(--typo-copy-14-size); }
.task-link:hover { text-decoration: underline; }
.btn:focus-visible, .task-link:focus-visible { outline: none; box-shadow: var(--focus-halo); }
.task-meta {
  margin: var(--spacing-6) 0 0;
  padding-top: var(--spacing-3);
  border-top: 1px solid var(--border-subtle);
  font-size: var(--typo-label-12-size);
  line-height: var(--typo-label-12-line);
  letter-spacing: var(--typo-label-12-tracking);
  color: var(--text-muted);
}
.task-meta p { margin: 0; }
@media (max-width: 639.98px) {
  main.task { padding: var(--spacing-6) var(--spacing-4) var(--spacing-10); }
}
</style>`;

function htmlLang(locale: Locale): string {
  return locale === "zh_CN" ? "zh-CN" : "en";
}

function wrapPhraseAsLink(text: string, phrase: string, href: string): string {
  const i = text.indexOf(phrase);
  if (i === -1) return text;
  return `${text.slice(0, i)}<a href="${href}">${phrase}</a>${text.slice(i + phrase.length)}`;
}

const AUTH_MARK =
  '<svg viewBox="0 0 512 512" width="24" height="24" aria-hidden="true"><rect width="512" height="512" rx="112" fill="var(--brand-mark-navy)"></rect><rect x="6" y="6" width="500" height="500" rx="106" fill="none" stroke="var(--border-default)" stroke-width="6" stroke-opacity="0.68"></rect><polygon class="facet-hi" points="54,256 174,136 192,136 116,256"></polygon><polygon class="facet-lo" points="54,256 116,256 192,376 174,376"></polygon><polygon class="facet-hi" points="458,256 338,136 320,136 396,256"></polygon><polygon class="facet-lo" points="458,256 396,256 320,376 338,376"></polygon><path fill="var(--brand-mark-gold)" d="M256 104L286 224L374 256L286 288L256 408L226 288L138 256L226 224Z"></path></svg>';

/** One fact in the task shell's definition list: label left, value right. */
type TaskFact = { label: string; value: string; mono?: boolean };

/** The one notice the shell may carry. Tone carries the meaning, copy is text. */
export type TaskNotice = { tone: "neutral" | "warn" | "danger" | "success"; text: string };

type TaskPageInput = {
  title: string;
  heading: string;
  lede?: string;
  facts?: readonly TaskFact[];
  /** Pre-rendered HTML for the content slot: rows, choice forms. */
  content?: string;
  /** Pre-rendered HTML in the notice slot; callers escape every interpolated value. */
  notice?: TaskNotice;
  /** Pre-rendered HTML for the action slot, primary first. */
  actions?: string;
  /** Pre-rendered HTML for the footer note (the irreversible fact). */
  meta?: string;
  /** Refusal composition: brand above a narrow centered card, danger notice. */
  refusal?: boolean;
  /** The signed-in identity, right side of the masthead. Refusal cards omit it. */
  who?: string;
  locale: Locale;
};

/**
 * The standalone operation shell (src/design-system/prototypes/claim-flow.html):
 * no console chrome, one 880px column, one card, one primary action. Every
 * setup/claim face and the shared refusal faces render through it, so the token
 * <style>, the theme bootstrap and `escapeHtml` keep one home in `page()`.
 *
 * Text slots are escaped here; `content`, `actions` and `meta` arrive
 * pre-rendered because the callers compose links, lists and forms.
 */
export function taskPage(input: TaskPageInput): string {
  const brand = `<span class="brand">${AUTH_MARK}<span>${escapeHtml(t(input.locale, "nav.brand"))}</span></span>`;
  const masthead = input.refusal
    ? ""
    : `<header class="masthead">${brand}${
        input.who === undefined ? "" : `<span class="who">${escapeHtml(input.who)}</span>`
      }</header>`;
  const facts =
    input.facts === undefined || input.facts.length === 0
      ? ""
      : `      <dl class="facts">
${input.facts
  .map(
    (fact) =>
      `        <dt>${escapeHtml(fact.label)}</dt><dd${fact.mono === true ? ' class="mono"' : ""}>${escapeHtml(fact.value)}</dd>`,
  )
  .join("\n")}
      </dl>`;
  const notice =
    input.notice === undefined
      ? ""
      : `      <div class="task-notice ${input.notice.tone}" role="${
          input.notice.tone === "danger" || input.notice.tone === "warn" ? "alert" : "status"
        }">${input.notice.text}</div>`;
  const actions =
    input.actions === undefined
      ? ""
      : `      <div class="task-actions">${input.actions}</div>`;
  const meta = input.meta === undefined ? "" : `      <div class="task-meta">${input.meta}</div>`;
  // A refusal whose whole story is one sentence (errorPage's plain face)
  // carries no h1 at all — heading "" omits the element.
  const body = [
    input.refusal ? brand : "",
    input.heading === "" ? "" : `<h1>${escapeHtml(input.heading)}</h1>`,
    input.lede === undefined ? "" : `      <p class="task-lede">${escapeHtml(input.lede)}</p>`,
    facts,
    input.content === undefined ? "" : input.content,
    notice,
    actions,
    meta,
  ]
    .filter((part) => part !== "")
    .join("\n");
  return page(
    input.title,
    `<main class="task${input.refusal === true ? " refusal" : ""}">
${masthead}
    <section class="task-card">
${body}
    </section>
  </main>`,
    input.locale,
  );
}

/**
 * The one inline script SSR pages carry (pre-paint theme bootstrap). Its exact
 * text content — including the leading and trailing newlines — is what the CSP
 * hash covers, so the CSP can use a static `sha256-...` hash instead of a
 * per-request nonce and identical pages keep byte-identical bodies.
 */
export const DASHBOARD_THEME_SCRIPT = `
// Pre-paint theme bootstrap (the theme mechanism, SSR face):
// apply the stored manual theme before first paint. Whitelist — unreadable
// or invalid values stay unset and render dark (deterministic default).
try {
  const primary = localStorage.getItem("mstar-theme");
  const theme = primary === "light" || primary === "dark" ? primary : localStorage.getItem("mstar.dashboard.theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {}
`;

/** Base64 SHA-256 of {@link DASHBOARD_THEME_SCRIPT}; pinned by a test. */
export const DASHBOARD_THEME_SCRIPT_SHA256 = "Fnyu79tJo8+CBmIIEzXq4F7Ek3+dwIdOI7KLzGUWR64=";

function page(title: string, body: string, locale: Locale = "en"): string {
  return `<!doctype html>
<html lang="${htmlLang(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(t(locale, "common.pageTitle", { page: title, brand: t(locale, "nav.brand") }))}</title>
<script>${DASHBOARD_THEME_SCRIPT}</script>
<link rel="icon" type="image/svg+xml" href="/app-assets/favicon-l3b.svg">
${STYLE}
</head>
<body>${body}</body>
</html>`;
}

function shellHeader(
  user: { login: string; name?: string },
  adminNav = false,
  locale: Locale = "en",
  workspaceRef: string | null = null,
): string {
  const display = user.name ? `${user.name} (${user.login})` : user.login;
  const appsHref =
    workspaceRef === null ? "/dashboard" : `/dashboard/${escapeHtml(workspaceRef)}/apps`;
  const members = adminNav
    ? `<a href="/dashboard/members">${escapeHtml(t(locale, "nav.members"))}</a>`
    : "";
  return `<header>
    <h1><a href="${appsHref}">${escapeHtml(t(locale, "nav.brand"))}</a></h1>
    <span class="user">
      <a href="${appsHref}">${escapeHtml(t(locale, "nav.apps"))}</a>
      ${members}
      <span>${escapeHtml(t(locale, "nav.signedInAs", { name: display }))}</span>
      <a href="/dashboard/logout">${escapeHtml(t(locale, "nav.logout"))}</a>
    </span>
  </header>`;
}

/**
 * Manifest start interstitial: zero-JS form POST to GitHub
 * carrying the manifest JSON; `state` rides the form-action query (GitHub
 * echoes it into the redirect_url next to `code`). Nothing is created until
 * the operator confirms on GitHub.
 */
export function manifestStartPage(
  user: { login: string; name?: string },
  appName: string,
  manifestJson: string,
  createUrl: string,
  locale: Locale = "en",
  workspaceRef: string | null = null,
): string {
  const appsHref =
    workspaceRef === null ? "/dashboard" : `/dashboard/${escapeHtml(workspaceRef)}/apps`;
  return page(
    t(locale, "manifest.title"),
    `${shellHeader(user, false, locale, workspaceRef)}
  <main>
    <section class="enabled">
      <h2>${escapeHtml(t(locale, "manifest.start.heading"))}</h2>
      <p>${t(locale, "manifest.start.body", { appName: `<strong>${escapeHtml(appName)}</strong>` })}</p>
      <form method="post" action="${escapeHtml(createUrl)}">
        <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}">
        <button type="submit" class="primary">${escapeHtml(t(locale, "manifest.start.continue"))}</button>
        <a class="cancel" href="${appsHref}">${escapeHtml(t(locale, "manifest.start.cancel"))}</a>
      </form>
    </section>
  </main>`,
    locale,
  );
}

/**
 * App summary confirm gate (spec § Multi-App 契约 — the manifest
 * overwrite-confirm semantics are GONE: nothing shared is overwritten, the
 * commit writes a NEW review_bots row). Single column, read-only summary
 * (name, numeric id, GitHub slug, webhook URL), amber note, primary submit.
 * PEM / webhook_secret NEVER appear here.
 */
export function manifestConfirmPage(
  user: { login: string; name?: string },
  app: { id: number; name: string; slug: string | null; webhookUrl: string },
  locale: Locale = "en",
  workspaceRef: string | null = null,
): string {
  const appsHref =
    workspaceRef === null ? "/dashboard" : `/dashboard/${escapeHtml(workspaceRef)}/apps`;
  const ready = t(locale, "manifest.confirm.ready", {
    appName: `<strong>${escapeHtml(app.name)}</strong>`,
    id: `<span class="id">${app.id}</span>`,
  });
  const slugWebhook = app.slug
    ? t(locale, "manifest.confirm.slugWebhook", {
        slug: `<strong>${escapeHtml(app.slug)}</strong>`,
        webhookUrl: `<strong>${escapeHtml(app.webhookUrl)}</strong>`,
      })
    : t(locale, "manifest.confirm.appIdWebhook", {
        id: `<strong>${app.id}</strong>`,
        webhookUrl: `<strong>${escapeHtml(app.webhookUrl)}</strong>`,
      });
  return page(
    t(locale, "manifest.title"),
    `${shellHeader(user, false, locale, workspaceRef)}
  <main>
    <section class="enabled">
      <h2>${escapeHtml(t(locale, "manifest.confirm.heading"))}</h2>
      <p>${ready}</p>
      <p>${escapeHtml(t(locale, "manifest.confirm.registeredAs"))}</p>
      <p class="status">${slugWebhook}</p>
      <p class="note">${escapeHtml(t(locale, "manifest.confirm.note"))}</p>
      <form method="post" action="/dashboard/manifest/commit">
        <button type="submit" class="primary">${escapeHtml(t(locale, "manifest.confirm.create"))}</button>
        <a class="cancel" href="${appsHref}">${escapeHtml(t(locale, "manifest.confirm.cancel"))}</a>
      </form>
    </section>
  </main>`,
    locale,
  );
}

/**
 * App onboarding surface (AC4b) — the post-commit landing page:
 * App name, numeric id, GitHub slug, webhook URL, and the provider-first
 * next-step CTA into review settings. Same summary discipline as the confirm
 * gate: tabular id, no success green. PEM / webhook_secret NEVER appear here.
 * The GitHub slug is what GitHub actually shows and can rename, so before the
 * first metadata sync the page shows the numeric App id under an **App ID**
 * label instead of inventing a slug.
 *
 * `settingsTargetId` is the review target the CTA opens: the caller resolves
 * the App's ONE live target here (a target id is a UUID, never the App id), and
 * passes null when the App holds none or several — the CTA then opens the
 * repository overview, which is always a real page.
 */
export function manifestOnboardingPage(
  user: { login: string; name?: string },
  app: { id: number; name: string; slug: string | null; webhookUrl: string },
  locale: Locale = "en",
  workspaceRef: string | null = null,
  settingsTargetId: string | null = null,
): string {
  const connected = t(locale, "manifest.onboarding.connected", {
    appName: `<strong>${escapeHtml(app.name)}</strong>`,
    id: `<span class="id">${app.id}</span>`,
  });
  const settingsBase =
    workspaceRef === null
      ? "/dashboard"
      : `/dashboard/${escapeHtml(workspaceRef)}/apps`;
  const settingsHref =
    workspaceRef === null || settingsTargetId === null
      ? workspaceRef === null
        ? "/dashboard"
        : `/dashboard/${escapeHtml(workspaceRef)}/repos`
      : `/dashboard/${escapeHtml(workspaceRef)}/repos/${encodeURIComponent(settingsTargetId)}`;
  const dashboardHref = workspaceRef === null ? "/dashboard" : settingsBase;
  return page(
    t(locale, "manifest.onboarding.title"),
    `${shellHeader(user, false, locale, workspaceRef)}
  <main>
    <section class="enabled">
      <h2>${escapeHtml(t(locale, "manifest.onboarding.heading"))}</h2>
      <p>${connected}</p>
      <p class="status">${escapeHtml(app.slug ? t(locale, "manifest.onboarding.slug", { slug: app.slug }) : t(locale, "manifest.onboarding.appId", { id: app.id }))}<br>${escapeHtml(t(locale, "manifest.onboarding.webhookUrl", { webhookUrl: app.webhookUrl }))}</p>
      <p class="note">${escapeHtml(t(locale, "manifest.onboarding.nextStep"))}</p>
      <p><a class="primary" href="${settingsHref}">${escapeHtml(t(locale, "manifest.onboarding.openSettings"))}</a> · <a href="${dashboardHref}">${escapeHtml(t(locale, "manifest.onboarding.dashboard"))}</a></p>
    </section>
  </main>`,
    locale,
  );
}

/**
 * Manifest failure surface: error notice + what-to-do-next, never secrets. No chrome (current IA).
 * `repair`, when supplied, names the surface that fixes the failure and
 * renders it as a link inside the same banner, ahead of `next`.
 */
export function manifestErrorPage(
  message: string,
  resumable = false,
  locale: Locale = "en",
  repair: { phrase: string; text: string; href: string; end: string } | null = null,
): string {
  const next = resumable
    ? wrapPhraseAsLink(
        t(locale, "manifest.error.resumable"),
        t(locale, "manifest.error.confirmPage"),
        "/dashboard/manifest/confirm",
      )
    : wrapPhraseAsLink(t(locale, "manifest.error.retry"), "/dashboard", "/dashboard");
  const repairHtml = repair
    ? `${escapeHtml(repair.phrase)} <a href="${escapeHtml(repair.href)}">${escapeHtml(repair.text)}</a>${escapeHtml(repair.end)} `
    : "";
  return page(
    t(locale, "manifest.error.title"),
    `<main>
    <div class="banner" role="alert">
      <strong>${escapeHtml(t(locale, "manifest.error.failedHeading"))}</strong> ${escapeHtml(message)}
      ${escapeHtml(t(locale, "manifest.error.secretsUnchanged"))} ${repairHtml}${next}
    </div>
  </main>`,
    locale,
  );
}

/**
 * Removed-member denial — the per-request guard's face, and the OAuth
 * callback's only deny branch (a recorded removal; membership rules make sign-in
 * otherwise unconditional). Removal = row delete, no status column. Red-700
 * banner, no login link back — signing in again lands on this same page until
 * the login is re-admitted.
 */
export function removedPage(login: string, locale: Locale = "en"): string {
  return taskPage({
    title: t(locale, "common.error.removedTitle"),
    heading: t(locale, "common.error.removedTitle"),
    notice: {
      tone: "danger",
      text: escapeHtml(t(locale, "common.error.removedBody", { login: escapeHtml(login) })),
    },
    refusal: true,
    locale,
  });
}

/**
 * Non-admin denial for admin-only surfaces: the visitor IS a
 * member — the per-request guard passed — but has no `admin` row. Distinct
 * from removedPage: access exists, this page does not. Red-700
 * banner with a way back to the shell.
 */
export function forbiddenPage(login: string, locale: Locale = "en"): string {
  const body = t(locale, "common.error.forbiddenBody", { login: escapeHtml(login) }).replace(
    "/dashboard",
    '<a href="/dashboard">/dashboard</a>',
  );
  return taskPage({
    title: t(locale, "common.error.forbiddenTitle"),
    heading: t(locale, "common.error.forbiddenTitle"),
    notice: { tone: "danger", text: body },
    refusal: true,
    locale,
  });
}

/**
 * Tenant-invisible App: the workspace-scoped 404 surface. A cross-workspace or
 * unknown App answers a REAL 404 on HTML navigation too — the legacy
 * pinned-POST redirect would bounce the operator into a shell the request has
 * no access to.
 */
export function notFoundPage(locale: Locale = "en"): string {
  const body = t(locale, "common.error.notFoundBody").replace(
    "/dashboard",
    '<a href="/dashboard">/dashboard</a>',
  );
  return taskPage({
    title: t(locale, "common.error.notFoundTitle"),
    heading: t(locale, "common.error.notFoundTitle"),
    notice: { tone: "danger", text: body },
    refusal: true,
    locale,
  });
}

/**
 * The maintenance window's face (product spec J7): the operator's reason and
 * the start time, and the one statement about recovery — no ETA, because the
 * upgrade runner cannot promise one. `reason` is absent when the operator gave
 * none, so that line is omitted rather than rendered empty.
 */
export function maintenancePage(
  reason: string | null,
  since: string | null,
  locale: Locale = "en",
): string {
  const lines = [escapeHtml(t(locale, "common.maintenance.body"))];
  if (reason !== null) lines.push(escapeHtml(t(locale, "common.maintenance.reason", { reason })));
  if (since !== null) lines.push(escapeHtml(t(locale, "common.maintenance.since", { since })));
  return taskPage({
    title: t(locale, "common.maintenance.title"),
    heading: t(locale, "common.maintenance.title"),
    notice: { tone: "warn", text: lines.join("<br>") },
    refusal: true,
    locale,
  });
}

/**
 * A non-sign-in notice on the auth face: a known session met a state it cannot
 * act on (e.g. a claim whose workspace role changed). Distinct from
 * {@link errorPage}, whose title and body are the sign-in-failed story.
 */
export function noticePage(
  titleKey: Parameters<typeof t>[1],
  messageKey: Parameters<typeof t>[1],
  locale: Locale = "en",
  params: Record<string, string> = {},
): string {
  return taskPage({
    title: t(locale, titleKey),
    heading: t(locale, titleKey),
    notice: { tone: "warn", text: escapeHtml(t(locale, messageKey, params)) },
    refusal: true,
    locale,
  });
}

/**
 * OAuth failure surface: red-700 banner + what-to-do-next (DESIGN.md § State
 * legibility). `plain` renders the message alone — the setup faces' refusal,
 * where the caller's session is fine and the sign-in-failed story would be
 * wrong (the prototype's "one sentence + one way back"); only its page title
 * remains, and it says what happened rather than naming a sign-in.
 */
export function errorPage(message: string, locale: Locale = "en", plain = false): string {
  const body = plain
    ? escapeHtml(message)
    : t(locale, "common.error.signInErrorBody", { message: escapeHtml(message) }).replace(
        "/dashboard/login",
        '<a href="/dashboard/login">/dashboard/login</a>',
      );
  return taskPage({
    title: t(locale, plain ? "common.error.operationErrorTitle" : "common.error.signInErrorTitle"),
    heading: plain ? "" : t(locale, "common.error.signInErrorTitle"),
    notice: { tone: "danger", text: body },
    actions:
      plain === false
        ? undefined
        : `<a class="task-link" href="/dashboard">${escapeHtml(t(locale, "nav.apps"))}</a>`,
    refusal: true,
    locale,
  });
}
