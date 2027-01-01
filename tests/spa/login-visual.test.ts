import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const spaRoot = join(import.meta.dir, "../../src/spa");
const loginPage = readFileSync(join(spaRoot, "pages/LoginPage.tsx"), "utf8");
const pagesCss = readFileSync(join(spaRoot, "pages.module.css"), "utf8");

describe("login SPA face (A3)", () => {
  test("p1 borderless centered hero: 40px logo lockup, Dawn Brass sheen and bordered tool buttons", () => {
    expect(loginPage).toContain('import { Logo } from "../components/AppSidebar"');
    expect(loginPage).toContain('{t(locale, "nav.brand")}');
    expect(loginPage).toContain("min-h-svh flex-col items-center justify-center");
    expect(loginPage).toContain("max-w-md");
    expect(loginPage).toContain("styles.dawnBrassHero");
    expect(loginPage).toContain("[&_svg]:size-10");
    expect(loginPage).toContain('variant="outline"');
    expect(loginPage).not.toContain('variant="ghost"');
    expect(loginPage).not.toContain("<Card");
  });

  test("the borderless h1 is the page's one hero heading with a gold-dot trust strip", () => {
    expect(loginPage.match(/<CardTitle/g)).toBeNull();
    expect(loginPage.match(/<h1/g)).toHaveLength(1);
    expect(loginPage).toContain('{t(locale, "login.title")}');
    expect(loginPage).toContain("text-(--brand-mark-gold)");
    expect(loginPage).not.toContain("text-xl");
  });

  test("Dawn Brass sheen uses token color-mix only: zero raw hex and zero prefers-color-scheme", () => {
    const sheen = pagesCss.match(/\.dawnBrassHero \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(sheen).toContain("radial-gradient(");
    expect(sheen).toContain("color-mix(in srgb, var(--brand-mark-gold)");
    expect(sheen).toContain("var(--surface-page)");
    expect(pagesCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(pagesCss).not.toContain("prefers-color-scheme");
  });

  test("entrance motion: token clock, transform/opacity only, reduced-motion fold", () => {
    const block = pagesCss.match(/\.loginEnter \{[\s\S]*?\n\}/);
    expect(block).not.toBeNull();
    expect(block?.[0]).toContain("animation: login-enter var(--duration-slow) var(--ease-out)");
    const keyframes = pagesCss.match(/@keyframes login-enter \{[\s\S]*?\n\}/);
    expect(keyframes).not.toBeNull();
    expect(keyframes?.[0]).toContain("opacity");
    expect(keyframes?.[0]).toContain("transform");
    expect(keyframes?.[0]).not.toMatch(/width|height|margin|padding|color|background|border|shadow/);
    const fold = pagesCss.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/);
    expect(fold?.[0]).toContain(".loginEnter");
    expect(fold?.[0]).toContain("animation: none");
  });
});

describe("login SSR face sync (A3 dual-track)", () => {
  const tokens = readFileSync(join(spaRoot, "styles/tokens.css"), "utf8");

  async function ssrStyle(): Promise<string> {
    const { errorPage } = await import("../../src/dashboard/views");
    const html = errorPage("boom");
    return html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  }

  function declarations(block: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) {
      out[m[1]!] = m[2]!.trim();
    }
    return out;
  }

  function balancedBlock(source: string, open: string): string {
    const at = source.indexOf(open);
    expect(at, open).toBeGreaterThan(-1);
    const bodyStart = at + open.length;
    let depth = 1;
    for (let i = bodyStart; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) return source.slice(bodyStart, i);
      }
    }
    throw new Error(`unbalanced block: ${open}`);
  }

  test("the rendered STYLE --shadow-card matches tokens.css on every theme branch", async () => {
    const style = await ssrStyle();

    const ssrRoot = declarations(balancedBlock(style, ":root {"));
    const ssrStoredLight = declarations(balancedBlock(style, ':root[data-theme="light"] {'));

    const cssRoot = declarations(balancedBlock(tokens, ":root {"));
    const cssLight = declarations(balancedBlock(tokens, ':root[data-theme="light"] {'));

    expect(ssrRoot["shadow-card"]).toBe(cssRoot["shadow-card"]);
    expect(ssrStoredLight["shadow-card"]).toBe(cssLight["shadow-card"]);
  });

  test("auth-journey faces render the centered-card language with the alert role intact", async () => {
    const { removedPage, forbiddenPage, errorPage } = await import(
      "../../src/dashboard/views"
    );
    const faces: [string, string][] = [
      ["removed", removedPage("octocat")],
      ["forbidden", forbiddenPage("octocat")],
      ["error", errorPage("boom")],
    ];
    for (const [name, html] of faces) {
      // The shared refusal face rides the task shell: brand above a narrow
      // centered card, the alert notice carrying the story.
      expect(html, name).toContain('<main class="task refusal">');
      expect(html, name).toContain('class="task-card"');
      expect(html, name).toContain('class="brand"');
      expect(html, name).toContain(">Morning Star Inspector</span>");
      expect(html, name).toContain('<div class="task-notice danger" role="alert">');
    }
  });

  test("auth faces consume the card/elevation tokens, not raw hex", async () => {
    const style = await ssrStyle();
    const authCss = style.slice(style.indexOf(".brand svg {"), style.indexOf(".task-card > :first-child {"));
    expect(authCss).toContain("var(--card-bg)");
    expect(authCss).toContain("var(--card-border)");
    expect(authCss).toContain("var(--card-radius)");
    expect(authCss).toContain("var(--shadow-card)");
    expect(authCss).toContain("var(--tone-accent-fg)");
    expect(authCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

});
