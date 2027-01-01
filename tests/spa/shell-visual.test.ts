import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "@design-system";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppSidebar } from "../../src/spa/components/AppSidebar";
import { WorkspaceSwitcher } from "../../src/spa/components/WorkspaceSwitcher";
import { buildSidebarModel, buildWorkspaceSwitcherModel } from "../../src/spa/shell";
import { installDom } from "./dom";

const primitivesDir = join(import.meta.dir, "../../src/design-system/primitives");
const spaRoot = join(import.meta.dir, "../../src/spa");

const sources: Record<string, string> = {
  sidebar: readFileSync(join(primitivesDir, "sidebar.tsx"), "utf8"),
  sheet: readFileSync(join(primitivesDir, "sheet.tsx"), "utf8"),
  toggle: readFileSync(join(primitivesDir, "toggle.tsx"), "utf8"),
};

const themeCSS = readFileSync(join(spaRoot, "styles/shadcn-theme.css"), "utf8");
const tokensCSS = readFileSync(join(spaRoot, "styles/tokens.css"), "utf8");

const THEME_COLOURS = new Set(
  [...themeCSS.matchAll(/^\s*--color-([\w-]+):/gm)].map((match) => match[1] ?? ""),
);
const DECLARED_TOKENS = new Set(
  [...tokensCSS.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1] ?? ""),
);
const DURATION = new RegExp(
  `duration-\\(--duration-(?:${[
    ...new Set([...tokensCSS.matchAll(/--duration-([\w-]+)\s*:/g)].map((match) => match[1] ?? "")),
  ].join("|")})\\)`,
);

function expectSemanticFill(fill: string, where: string): void {
  const name = fill.replace(/\/\d+$/, "");
  const token = /^\((--[\w-]+)\)$/.exec(name)?.[1];
  const known = token === undefined ? THEME_COLOURS.has(name) : DECLARED_TOKENS.has(token);
  expect(known, `${where}: ${fill} names neither a theme colour nor a declared token`).toBe(true);
}

function transitionFaces(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
    .filter((line) => /\btransition\b|transition-\[|transition-transform|transition-opacity|transition-colors/.test(line));
}

describe("motion token sweep (routed from QC)", () => {
  for (const [name, source] of Object.entries(sources)) {
    test(`${name}.tsx carries no raw duration or easing literals`, () => {
      expect(source).not.toMatch(/duration-\d{2,4}\b/);
      expect(source).not.toMatch(/duration-\[[^\]]+\]/);
      expect(source).not.toMatch(/\bease-linear\b/);
      expect(source).not.toMatch(/cubic-bezier\(/);
    });

    test(`${name}.tsx: every transition face consumes duration + ease tokens`, () => {
      const faces = transitionFaces(source);
      expect(faces.length).toBeGreaterThan(0);
      for (const face of faces) {
        const durations = [...face.matchAll(/duration-\(([^)]*)\)/g)].map(
          (match) => `duration-(${match[1] ?? ""})`,
        );
        expect(durations.length, `${face} declares no duration`).toBeGreaterThan(0);
        for (const duration of durations) expect(duration, face).toMatch(DURATION);
        expect(face).toMatch(/ease-\(--ease-/);
      }
    });
  }

  test("sidebar collapse faces (gap + container) ride the same token clock", () => {
    expect(sources.sidebar).toContain("transition-[width]");
    expect(sources.sidebar).toContain("transition-[left,right,width]");
  });

  test("menu button collapse transition (width,height,padding) is tokenized", () => {
    expect(sources.sidebar).toContain("transition-[width,height,padding]");
  });

  test("sheet overlay and its close button keep their transition faces", () => {
    expect(sources.sheet).toMatch(new RegExp(`transition ${DURATION.source}`));
    expect(sources.sheet).toMatch(new RegExp(`transition-opacity ${DURATION.source}`));
  });

  test("toggle interaction face is tokenized", () => {
    expect(sources.toggle).toContain("transition-[color,box-shadow]");
  });

  test("reduced-motion fold still collapses every duration token to 1ms", () => {
    const fold = tokensCSS.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/);
    expect(fold).not.toBeNull();
    expect(fold?.[0]).toContain("--duration-fast: 1ms");
    expect(fold?.[0]).toContain("--duration-base: 1ms");
    expect(fold?.[0]).toContain("--duration-slow: 1ms");
  });
});

describe("shell brand surfaces (A1/A2)", () => {
  const sidebar = readFileSync(join(spaRoot, "components/AppSidebar.tsx"), "utf8");
  const layout = readFileSync(join(spaRoot, "Layout.tsx"), "utf8");

  test("sidebar active fill wears the brand tint via the sanctioned --sidebar-primary bridge (brand stays off alert semantics)", () => {
    const tintLine = sources.sidebar
      ?.split("\n")
      .find((line) => line.includes("data-[active=true]:"));
    expect(tintLine).toBeDefined();
    expect(tintLine).toContain("data-[active=true]:");
    expect(tintLine).not.toMatch(/var\(--brand-|#[0-9a-fA-F]{3,8}\b/);
    expect(sources.sidebar).not.toMatch(/inset_\d+px_0_0_0_var\(--sidebar-primary\)/);
    expect(sidebar).not.toMatch(/inset_\d+px_0_0_0_var\(--sidebar-primary\)/);
    expect(sidebar).not.toContain("ACTIVE_BRAND_EDGE");
    expect(themeCSS).toMatch(/--color-sidebar-primary:\s*var\(--sidebar-primary\)/);
  });

  test("sidebar brand block pairs the canonical token-painted mark with a typographic wordmark (no image assets)", () => {
    expect(sidebar).toContain("tracking-tight");
    expect(sidebar).toContain('viewBox="0 0 512 512"');
    expect(sidebar).toContain('rx="112"');
    expect(sidebar).toContain('fill="var(--brand-mark-navy)"');
    expect(sidebar).toContain('fill="var(--brand-mark-gold)"');
    expect(sidebar).toContain('d="M256 104L286 224L374 256L286 288L256 408L226 288L138 256L226 224Z"');
    for (const points of [
      "54,256 174,136 192,136 116,256",
      "54,256 116,256 192,376 174,376",
      "458,256 338,136 320,136 396,256",
      "458,256 396,256 320,376 338,376",
    ]) {
      expect(sidebar).toContain(`points="${points}"`);
    }
    expect(sidebar).not.toContain('stroke-linecap="round"');
    expect(sidebar).not.toContain('stroke-linejoin="round"');
    expect(sidebar).not.toMatch(/<img\b|url\(/);
    expect(sidebar).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("active nav rides the orbit-notch fused tab hooks instead of the retired vertical gold bar", () => {
    expect(sidebar).toContain("orbit-sidebar");
    expect(sidebar).toContain("orbit-sidebar-collapsed");
    expect(sidebar).toContain("orbit-nav-item");
    expect(sidebar).not.toContain("before:w-0.5");
    const goldBeforeLines = sidebar
      .split("\n")
      .filter((line) => line.includes("before:") && line.includes("brand-mark-gold"));
    expect(goldBeforeLines).toEqual([]);
  });

  test("desktop sidebar collapse state switches width and label visibility on the motion-token clock", () => {
    const model = buildSidebarModel(
      { locale: "en", login: "dana", name: "Dana", workspaceRef: "acme" },
      "/dashboard/acme/prs",
    );
    const markup = (collapsed: boolean) =>
      renderToStaticMarkup(
        createElement(
          SidebarProvider,
          { defaultOpen: true },
          createElement(AppSidebar, { model, collapsed }),
        ),
      );
    const expandedHtml = markup(false);
    const collapsedHtml = markup(true);
    expect(expandedHtml).toContain('data-collapsed="false"');
    expect(collapsedHtml).toContain('data-collapsed="true"');
    const sidebarTag = (html: string) => html.match(/<div[^>]*data-slot="sidebar"[^>]*>/)?.[0] ?? "";
    expect(sidebarTag(expandedHtml)).toContain("w-(--sidebar-width)");
    expect(sidebarTag(collapsedHtml)).not.toContain("w-(--sidebar-width)");
    expect(sidebarTag(collapsedHtml)).toContain("w-14");
    for (const tag of [sidebarTag(expandedHtml), sidebarTag(collapsedHtml)]) {
      expect(tag).toContain("transition-[width]");
      expect(tag).toMatch(/duration-\(--duration-[\w-]+\)/);
      expect(tag).toMatch(/ease-\(--ease-[\w-]+\)/);
    }
  });

  test("collapsed sidebar centers icons and keeps a visible reviewing count badge", () => {
    const model = buildSidebarModel(
      { locale: "en", login: "dana", name: "Dana", workspaceRef: "acme" },
      "/dashboard/acme/prs",
    );
    const renderCollapsed = (reviewingCount: number) =>
      renderToStaticMarkup(
        createElement(
          SidebarProvider,
          { defaultOpen: true },
          createElement(AppSidebar, { model: { ...model, reviewingCount }, collapsed: true }),
        ),
      );
    const withCount = renderCollapsed(3);
    const countTag = withCount.match(/<span[^>]*data-slot="nav-reviewing-count"[^>]*>/)?.[0] ?? "";
    expect(countTag).not.toBe("");
    expect(countTag).not.toContain("sr-only");
    expect(withCount).toContain('data-slot="nav-reviewing-count"');
    expect(withCount).toContain("justify-center");
    expect(renderCollapsed(0)).not.toContain("data-slot=\"nav-reviewing-count\"");
  });
  test("navbar is a compact 52px mobile / 56px desktop shell bar on hairline and shell surface tokens, zero raw hex", () => {
    const headerTag = layout.match(/<header[^>]*>/)?.[0] ?? "";
    expect(headerTag).toContain("h-13");
    expect(headerTag).toContain("desktop:h-14");
    expect(headerTag).not.toContain("h-12");
    expect(headerTag).toContain("bg-(--surface-shell)");
    expect(headerTag).toContain("border-b border-(--border-subtle)");
    expect(layout).toMatch(/<header[^>]*bg-\(--[a-z0-9-]+\)/);
    expect(layout).toContain('"--sidebar-width": "214px"');
    expect(layout).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe("sidebar hover hierarchy recipe (AD-622)", () => {
  const appSidebar = readFileSync(join(spaRoot, "components/AppSidebar.tsx"), "utf8");
  const menuButtonBlock = sources.sidebar?.match(
    /const sidebarMenuButtonVariants = cva\([\s\S]*?\n\)\n/,
  )?.[0];
  const hoverMotion = /hover:-?(translate|scale|shadow|ring|border)\b/;

  test("menu-button cva block is locatable (pin integrity)", () => {
    expect(menuButtonBlock).toBeDefined();
    expect(menuButtonBlock).toContain("hover:bg-");
  });

  test("menu-button hover faces dim to the /40 accent tint (base + state-open + variants)", () => {
    const hoverFills = [...(menuButtonBlock ?? "").matchAll(/hover:bg-([^\s"]+)/g)].map(
      (match) => match[1] ?? "",
    );
    expect(hoverFills.length).toBeGreaterThan(0);
    for (const fill of hoverFills) {
      expect(fill).toMatch(/\/40$/);
      expectSemanticFill(fill, "menu-button hover");
    }
    const openFill = /data-\[state=open\]:hover:bg-([^\s"]+)/.exec(menuButtonBlock ?? "")?.[1] ?? "";
    expect(openFill, "no open-state hover fill").not.toBe("");
    expect(openFill).toMatch(/\/40$/);
    expectSemanticFill(openFill, "open-state hover");
    expect(menuButtonBlock).toMatch(/hover:text-[^\s"]+/);
    expect(menuButtonBlock).not.toMatch(/hover:bg-[^\s"/]+(?=[\s"])/);
  });

  test("menu-button press face keeps its full-strength fill; the active face wears the brand tint (AD-622 untouched list)", () => {
    expect(menuButtonBlock).toMatch(/active:text-[^\s"]+/);
    const activeFill = /data-\[active=true\]:bg-([^\s"]+)/.exec(menuButtonBlock ?? "")?.[1] ?? "";
    const pressFill = /active:bg-([^\s"]+)/.exec(menuButtonBlock ?? "")?.[1] ?? "";
    expect(pressFill, "no press fill").not.toBe("");
    expect(activeFill, "no active fill").not.toBe("");
    expectSemanticFill(pressFill, "press face");
    expectSemanticFill(activeFill, "active face");
    expect(activeFill).not.toBe(pressFill);
    expect(menuButtonBlock).toContain("data-[active=true]:font-medium");
  });

  test("outline variant: resting hairline stays, the hover ring retires with the recipe", () => {
    expect(menuButtonBlock).toContain("shadow-[0_0_0_1px_var(--sidebar-border)]");
    expect(menuButtonBlock).not.toContain("hover:shadow-[0_0_0_1px_var(--sidebar-accent)]");
  });

  test("menu-button cva block carries no motion classes on its hover faces (AD-622)", () => {
    expect(menuButtonBlock).not.toMatch(hoverMotion);
  });

  test("brand wordmark link rides the same tint recipe as the menu rows", () => {
    const wordmarkFills = [...appSidebar.matchAll(/hover:bg-([^\s"]+)/g)].map(
      (match) => match[1] ?? "",
    );
    expect(wordmarkFills.length).toBeGreaterThan(0);
    for (const fill of wordmarkFills) {
      expect(fill).toMatch(/\/40$/);
      expectSemanticFill(fill, "wordmark hover");
    }
    expect(appSidebar).toMatch(/hover:text-[^\s"]+/);
    expect(appSidebar).not.toMatch(hoverMotion);
  });
});

describe("desktop fused sidebar tab (memo-005)", () => {
  const fusedBlock =
    themeCSS.match(/@media\s*\(\s*min-width\s*:\s*851px\s*\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const activeRule =
    fusedBlock.match(
      /\[data-slot="sidebar"\]\[data-state="expanded"\] \[data-slot="sidebar-menu-button"\]\[data-active="true"\][^{]*\{([^}]*)\}/,
    )?.[1] ?? "";

  test("the active tab spans the 8px group padding to the sidebar edge", () => {
    expect(fusedBlock).not.toBe("");
    expect(activeRule).toMatch(/width:\s*calc\(100%\s*\+\s*8px\)/);
    expect(activeRule).toMatch(/margin-right:\s*-1px\b/);
  });

  test("the active tab unclips its concave fillets and the scroll container reserves their extents", () => {
    expect(activeRule).toMatch(/overflow:\s*visible\b/);
    const contentRule =
      fusedBlock.match(
        /\[data-slot="sidebar"\]\[data-state="expanded"\] \[data-slot="sidebar-content"\]\s*\{([^}]*)\}/,
      )?.[1] ?? "";
    expect(contentRule).toMatch(/padding-(?:top|block)\s*:/);
    expect(contentRule).toMatch(/padding-(?:bottom|block)\s*:/);
  });
});

describe("top-bar workspace switcher (mounted)", () => {
  const boot: SpaBoot = {
    locale: "en",
    login: "octocat",
    name: "The Octocat",
    workspaceRef: "acme",
    deploymentMode: "saas",
    canCreateWorkspace: true,
    createWorkspaceBlockedReason: null,
    memberships: [
      { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
      { id: "ws_7d41", slug: "ws_7d41", name: "Side project", role: "member", plan: "Unlimited", planId: "unlimited" },
    ],
  };

  async function openMenu(pathname: string, overrides: Partial<typeof boot> = {}) {
    const { win, cleanup: closeDom } = installDom(`http://localhost${pathname}`);
    const live = { ...boot, ...overrides };
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(
        createElement(WorkspaceSwitcher, { model: buildWorkspaceSwitcherModel(live, pathname), boot: live }),
      ),
    );
    const trigger = container.querySelector('[data-slot="dropdown-menu-trigger"]');
    await act(async () => {
      trigger?.dispatchEvent(
        new win.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
      );
    });
    const body = win.document.body;
    return {
      trigger,
      body,
      radios: [...body.querySelectorAll('[data-slot="dropdown-menu-radio-item"]')],
      newWorkspaceItem: body.querySelector('[data-slot="dropdown-menu-item"]'),
      cleanup: async () => {
        await act(async () => root.unmount());
        closeDom();
      },
    };
  }

  test("the menu lists every membership, marks the current row, and ends with the new-workspace item", async () => {
    const { radios, newWorkspaceItem, body, cleanup } = await openMenu("/dashboard/acme/apps");
    try {
      expect(radios.map((row) => row.textContent)).toEqual(["AcmeFree", "Side projectUnlimited"]);
      expect(radios.map((row) => row.querySelector('[data-slot="workspace-plan-pill"]')?.textContent)).toEqual([
        "Free",
        "Unlimited",
      ]);
      expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
      expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
      expect(newWorkspaceItem?.textContent).toBe("New workspace");
      expect(newWorkspaceItem?.getAttribute("aria-disabled")).toBeNull();
      expect(body.textContent).toContain("Free");
    } finally {
      await cleanup();
    }
  });

  test("dropdown options show each membership's plan pill in SaaS and suppress all pills in self-hosted", async () => {
    const saas = await openMenu("/dashboard/acme/apps");
    try {
      expect(saas.radios.map((row) => row.querySelector('[data-slot="workspace-plan-pill"]')?.textContent)).toEqual([
        "Free",
        "Unlimited",
      ]);
    } finally {
      await saas.cleanup();
    }

    const selfHosted = await openMenu("/dashboard/acme/apps", { deploymentMode: "self-hosted" });
    try {
      expect(selfHosted.radios.map((row) => row.textContent)).toEqual(["Acme", "Side project"]);
      expect(selfHosted.body.querySelectorAll('[data-slot="workspace-plan-pill"]')).toHaveLength(0);
      expect(selfHosted.body.textContent).not.toContain("Unlimited");
      expect(selfHosted.body.textContent).not.toContain("Free");
    } finally {
      await selfHosted.cleanup();
    }
  });

  test("a path naming an unlisted ref marks NO row — never a stand-in", async () => {
    const { radios, trigger, cleanup } = await openMenu("/dashboard/gone/apps");
    try {
      expect(radios.map((row) => row.getAttribute("aria-checked"))).toEqual(["false", "false"]);
      expect(trigger?.textContent).not.toContain("Acme");
      expect(trigger?.textContent).toContain("Workspace");
    } finally {
      await cleanup();
    }
  });

  test("at the free-slot cap the new-workspace item is DISABLED and states the reason", async () => {
    const { newWorkspaceItem, cleanup } = await openMenu("/dashboard/acme/apps", {
      canCreateWorkspace: false,
      createWorkspaceBlockedReason: "free_slot",
    });
    try {
      expect(newWorkspaceItem?.getAttribute("aria-disabled")).toBe("true");
      expect(newWorkspaceItem?.getAttribute("data-disabled")).not.toBeNull();
      expect(newWorkspaceItem?.textContent).toContain("New workspace");
      expect(newWorkspaceItem?.textContent).toContain(t("en", "nav.newWorkspaceBlockedFreeSlot"));
    } finally {
      await cleanup();
    }
  });

  test("zh-CN trigger and option pills localize known planIds and keep display text for unknown plans", async () => {
    const memberships: NonNullable<SpaBoot["memberships"]> = [
      { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
      { id: "ws_pro", slug: "pro", name: "Pro ws", role: "member", plan: "Team", planId: "pro" },
      { id: "ws_unl", slug: "unl", name: "Unl", role: "owner", plan: "Unlimited", planId: "unlimited" },
      { id: "ws_ent", slug: "ent", name: "Ent", role: "owner", plan: "Enterprise Custom", planId: "enterprise" },
    ];
    const { radios, trigger, cleanup } = await openMenu("/dashboard/acme/apps", {
      locale: "zh_CN",
      memberships,
    });
    try {
      expect(trigger?.textContent).toBe("Acme免费版");
      expect(radios.map((row) => row.querySelector('[data-slot="workspace-plan-pill"]')?.textContent)).toEqual([
        "免费版",
        "专业版",
        "无限版",
        "Enterprise Custom",
      ]);
    } finally {
      await cleanup();
    }

    const proCurrent = await openMenu("/dashboard/pro/apps", { locale: "zh_CN", memberships });
    try {
      expect(proCurrent.trigger?.textContent).toBe("Pro ws专业版");
    } finally {
      await proCurrent.cleanup();
    }
  });

  test("EN trigger and option pills resolve known labels by planId rather than display name", async () => {
    const memberships: NonNullable<SpaBoot["memberships"]> = [
      { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "免费版", planId: "free" },
      { id: "ws_pro", slug: "pro", name: "Pro ws", role: "member", plan: "专业版", planId: "pro" },
      { id: "ws_unl", slug: "unl", name: "Unl", role: "owner", plan: "无限版", planId: "unlimited" },
    ];
    const { radios, trigger, cleanup } = await openMenu("/dashboard/acme/apps", {
      locale: "en",
      memberships,
    });
    try {
      expect(trigger?.textContent).toBe("AcmeFree");
      expect(radios.map((row) => row.querySelector('[data-slot="workspace-plan-pill"]')?.textContent)).toEqual([
        "Free",
        "Pro",
        "Unlimited",
      ]);
    } finally {
      await cleanup();
    }
  });

  test("zh-CN self-hosted renders neither trigger nor option plan pills", async () => {
    const { radios, trigger, body, cleanup } = await openMenu("/dashboard/acme/apps", {
      locale: "zh_CN",
      deploymentMode: "self-hosted",
    });
    try {
      expect(trigger?.textContent).toBe("Acme");
      expect(radios.map((row) => row.textContent)).toEqual(["Acme", "Side project"]);
      expect(body.querySelectorAll('[data-slot="workspace-plan-pill"]')).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });
});
