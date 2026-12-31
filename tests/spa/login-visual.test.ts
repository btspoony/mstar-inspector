import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { t, type DictionaryKey } from "../../src/i18n";

const spaRoot = join(import.meta.dir, "../../src/spa");
const loginPage = readFileSync(join(spaRoot, "pages/LoginPage.tsx"), "utf8");
const pagesCss = readFileSync(join(spaRoot, "pages.module.css"), "utf8");

describe("login SPA face (A3)", () => {
  test("behavior face is unchanged: signed-in redirect + GitHub form POST", () => {
    expect(loginPage).toContain('if (boot.login) window.location.replace(returnTo ?? "/dashboard")');
    expect(loginPage).toContain("function safeLoginReturnTo(search: string): string | null");
    expect(loginPage).toContain("safeLoginReturnTo(window.location.search)");
    expect(loginPage).toContain(
      'returnTo === null ? "/dashboard/login" : `/dashboard/login?return_to=${encodeURIComponent(returnTo)}`',
    );
    expect(loginPage).toContain('method="post" action={loginAction}');
    expect(loginPage).not.toContain('method="post" action="/dashboard/login"');
    expect(loginPage).toContain("<GitHubMark />");
    expect(loginPage).toContain('{t(locale, "login.signIn")}');
    expect(loginPage).toContain('{t(locale, "login.title")}');
    expect(loginPage).toContain('{t(locale, "login.description")}');
    expect(loginPage).toContain('t(locale, "login.trust")');
    expect(loginPage).toContain('{t(locale, "login.openAccess")}');
    expect(loginPage).toContain('action="/dashboard/locale"');
  });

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

  test("R-LOGIN dictionary copy is exact in both locales with zero em-dashes", () => {
    const expected = {
      zh_CN: {
        title: "量化并守护每次交付",
        description: "使用自选模型，全自动审查并把关每一次 Pull Request。",
        signIn: "使用 GitHub 登录",
        trust: "只读隔离沙箱 · 自动跨轮复验 · 自选模型",
        openAccess: "使用 GitHub 账号创建工作区或加入团队。",
        homeCta: "进入控制台",
      },
      en: {
        title: "Score and Secure your delivery",
        description: "Autonomously reviews and secures every pull request with your own models.",
        signIn: "Sign in with GitHub",
        trust: "Read-only sandbox · Cross-round re-check · Your own models",
        openAccess: "Sign in with GitHub to create a workspace or join a team.",
        homeCta: "Enter Dashboard",
      },
    } as const;
    for (const locale of ["zh_CN", "en"] as const) {
      const entries: [DictionaryKey, string][] = [
        ["login.title", expected[locale].title],
        ["login.description", expected[locale].description],
        ["login.signIn", expected[locale].signIn],
        ["login.trust", expected[locale].trust],
        ["login.openAccess", expected[locale].openAccess],
        ["home.enterDashboard", expected[locale].homeCta],
      ];
      for (const [key, value] of entries) {
        expect(t(locale, key)).toBe(value);
        expect(value).not.toContain("—");
      }
    }
  });

  test("Dawn Brass sheen uses token color-mix only: zero raw hex and zero prefers-color-scheme", () => {
    const sheen = pagesCss.match(/\.dawnBrassHero \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(sheen).toContain("radial-gradient(");
    expect(sheen).toContain("color-mix(in srgb, var(--brand-mark-gold)");
    expect(sheen).toContain("var(--surface-page)");
    expect(pagesCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(pagesCss).not.toContain("prefers-color-scheme");
  });

  test("zero raw hex in the login page source", () => {
    expect(loginPage).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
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
