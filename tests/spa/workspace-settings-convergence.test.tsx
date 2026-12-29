import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { clearQueryCache } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const PATH = "/dashboard/ws_acme/settings";

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

type Membership = NonNullable<SpaBoot["memberships"]>[number];

const membership = (overrides: Partial<Membership> = {}): Membership => ({
  id: "ws_acme",
  slug: "acme",
  name: "Acme",
  role: "owner",
  plan: "Pro",
  planId: "pro",
  ...overrides,
});

function stubPageFetch(): typeof fetch {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/api/settings/review-usage")) {
      return json({
        month: "2026-12",
        sharedReviews: 12,
        ownReviews: 3,
        sharedBot: "available",
        plan: { id: "pro", name: "Pro" },
        usageBreakdown: { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
      });
    }
    if (url.endsWith("/api/settings/bot-pr-policy")) {
      return json({ mode: "ignore", allowlist: [] });
    }
    if (url.endsWith("/api/settings/rerun-badge")) {
      return json({ suppressPublicRepoBadge: false });
    }
    if (url.endsWith("/api/targets/all")) {
      return json({
        defaults: {
          trigger_mode: "open",
          review_level: "default",
          check_min_score: 80,
          check_pass_verdicts: ["approve"],
          check_pass_verdicts_readable: true,
          review_drafts: false,
          review_enabled: true,
        },
        target_count: 2,
      });
    }
    if (url.endsWith("/api/settings/review-rules")) {
      return json({
        customRules: "Prefer small diffs",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "en",
      });
    }
    if (url.endsWith("/api/settings/mcp-tokens")) {
      return json({ tokens: [], mcp_allowed: true, plan_id: "pro" });
    }
    if (url.endsWith("/api/members/invites")) {
      return json({ invites: [] });
    }
    if (url.endsWith("/api/members")) {
      return json({
        viewer: { role: "owner" },
        members: [
          {
            id: "u-hubot",
            github_login: "hubot",
            role: "member",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        ],
        workspace: {
          plan: { id: "pro", name: "Pro" },
          memberLimit: 5,
          reviewAttemptsThisMonth: 0,
          pendingInvites: 0,
        },
      });
    }
    if (url.endsWith("/api/billing/catalog")) {
      return json({ plans: [] });
    }
    if (url.endsWith("/api/billing")) {
      return json({
        workspaceId: "ws_acme",
        plan: { id: "pro", name: "Pro" },
        subscription: {
          status: "active",
          paymentStatus: "current",
          currentPeriodStart: "2026-12-01T00:00:00.000Z",
          currentPeriodEnd: "2027-01-01T00:00:00.000Z",
          cancelAtPeriodEnd: false,
          graceUntil: null,
        },
        credits: {
          balanceMicros: 83_500_000,
          reservedMicros: 0,
          includedRemainingMicros: 83_500_000,
        },
        lots: [],
        ledger: [],
        updatedAt: "2026-12-15T00:00:00.000Z",
      });
    }
    if (url.includes("/api/billing/ledger") || url.includes("/api/billing/lots")) {
      return json({ items: [], nextCursor: null });
    }
    return json({ grants: [] });
  }) as unknown as typeof fetch;
  return realFetch;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {});
  }
}

async function click(win: Window, node: DomElement | null | undefined): Promise<void> {
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  await act(async () => {
    node?.dispatchEvent(pointer("pointerdown"));
    node?.dispatchEvent(mouse("mousedown"));
    node?.dispatchEvent(pointer("pointerup"));
    node?.dispatchEvent(mouse("mouseup"));
    node?.dispatchEvent(mouse("click"));
  });
  await flush();
}

async function mountSettings(locale: "en" | "zh_CN", bootOverrides: Partial<SpaBoot> = {}) {
  clearQueryCache();
  const { win, cleanup } = installDom(`http://localhost${PATH}`);
  const boot: SpaBoot = {
    locale,
    login: "dana",
    name: "Dana",
    workspaceRef: "ws_acme",
    deploymentMode: "saas",
    memberships: [membership()],
    ...bootOverrides,
  };
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;
  const realFetch = stubPageFetch();
  const container = win.document.createElement("div") as unknown as DomElement;
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
  await flush();
  return {
    win,
    container,
    activePanel: (): DomElement => {
      const panel = container.querySelector(
        '[data-slot="tabs-content"][data-state="active"]',
      ) as unknown as DomElement | null;
      if (panel === null) throw new Error("active tab panel missing");
      return panel;
    },
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      clearQueryCache();
      cleanup();
    },
  };
}

const classes = (node: { readonly className: string } | null | undefined): string[] =>
  node?.className.split(/\s+/).filter(Boolean) ?? [];

function expectSettingsCards(panel: DomElement, minimum = 1): void {
  const sections = [...panel.querySelectorAll('section[data-slot="settings-card"]')] as unknown as Array<{
    className: string;
  }>;
  expect(sections.length).toBeGreaterThanOrEqual(minimum);
  for (const section of sections) {
    const tokens = classes(section);
    expect(tokens).toContain("bg-(--surface-card)");
    expect(tokens).toContain("border-(--border-subtle)");
    expect(tokens).toContain("rounded-(--radius-container)");
    expect(section.className).not.toContain("shadow");
  }
}

describe("workspace settings 6-tab visual convergence (AC-3)", () => {
  test("all six tabs share one line-tab bar and unified SettingsCard blocks", async () => {
    const page = await mountSettings("zh_CN");
    try {
      const tablist = page.container.querySelector('[data-slot="tabs-list"]');
      expect(tablist?.getAttribute("data-variant")).toBe("line");
      const tabs = [...page.container.querySelectorAll('[data-slot="tabs-list"] [role="tab"]')];
      expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
        "套餐与用量",
        "账单",
        "审查策略",
        "MCP",
        "成员",
        "常规",
      ]);

      const byLabel = (label: string): DomElement => {
        const tab = tabs.find((node) => node.textContent?.trim() === label);
        if (tab === undefined) throw new Error(`tab missing: ${label}`);
        return tab;
      };

      // 套餐与用量: unified SettingsCard surfaces.
      await click(page.win, byLabel("套餐与用量"));
      let panel = page.activePanel();
      const planCards = [
        panel.querySelector('[data-slot="settings-card"][data-region="plan-usage-hero"]'),
        panel.querySelector('[data-slot="settings-card"][data-region="plan-usage-allowance"]'),
        panel.querySelector('[data-slot="settings-card"][data-region="plan-usage-breakdown"]'),
      ];
      for (const card of planCards) {
        expect(card).not.toBeNull();
        expect(classes(card)).toContain("bg-(--surface-card)");
        expect(classes(card)).toContain("border-(--border-subtle)");
        expect(card?.className).not.toContain("shadow");
      }
      expect(panel.querySelector('[data-slot="settings-card"] h2')?.className).toContain(
        "font-semibold",
      );

      // 账单: two SettingsCard data cards + recessed segmented filter track.
      await click(page.win, byLabel("账单"));
      panel = page.activePanel();
      const billingCards = panel.querySelectorAll('section[data-slot="settings-card"]');
      expect(billingCards).toHaveLength(2);
      for (const card of billingCards) {
        expect(classes(card)).toContain("bg-(--surface-card)");
        expect(classes(card)).toContain("border-(--border-subtle)");
      }
      expect(classes(panel.querySelector('[role="group"]'))).toContain("bg-(--surface-recessed)");

      // 审查策略: exactly three SettingsCards, ReviewRulesCard wrapped in one.
      await click(page.win, byLabel("审查策略"));
      panel = page.activePanel();
      expect(panel.querySelectorAll('section[data-slot="settings-card"]')).toHaveLength(3);
      const reviewRules = panel.querySelector('[data-slot="review-rules-card"]');
      expect(reviewRules).not.toBeNull();
      expect(reviewRules?.querySelector('[data-slot="settings-card"]')).not.toBeNull();
      expect(reviewRules?.querySelector("h2")?.className).toContain("font-semibold");
      expect(reviewRules?.querySelectorAll('[data-slot="settings-row"]').length).toBe(4);
      expect(panel.textContent).not.toContain(t("zh_CN", "targets.settings.sectionState"));

      // MCP: three SettingsCards, recessed command well, horizontal underline client tabs.
      await click(page.win, byLabel("MCP"));
      panel = page.activePanel();
      expectSettingsCards(panel, 3);
      expect(panel.querySelectorAll('section[data-slot="settings-card"]')).toHaveLength(3);
      expect(panel.querySelectorAll('section[data-slot="flow-section"]')).toHaveLength(0);
      const clientTablist = panel.querySelector('[data-slot="mcp-token-connect-guide"] [role="tablist"]');
      expect(classes(clientTablist)).toContain("flex-nowrap");
      expect(clientTablist?.querySelector('[role="tab"][aria-selected="true"]')?.className).toContain(
        "border-(--tone-accent-fg)",
      );
      const commandWell = panel.querySelector('[data-snippet] pre')?.parentElement;
      expect(classes(commandWell)).toContain("bg-(--surface-recessed)");
      const mintButton = [...panel.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === t("zh_CN", "workspace.mcpTokensMintAction"),
      );
      expect(mintButton?.disabled).toBe(true);
      expect(classes(mintButton)).toContain("disabled:text-(--button-disabled-fg)");

      // 成员: flush SettingsCard + DataTable with seat chip and invite in the card header.
      await click(page.win, byLabel("成员"));
      panel = page.activePanel();
      expectSettingsCards(panel, 1);
      const membersCard = panel.querySelector('section[data-slot="settings-card"]');
      expect(membersCard).not.toBeNull();
      expect(membersCard?.querySelectorAll("table tbody tr")).toHaveLength(1);
      expect(membersCard?.querySelector('[data-slot="settings-card-header"] [data-slot="seat-chip"]')).not.toBeNull();
      const inviteTrigger = membersCard?.querySelector('[data-slot="settings-card-header"] [data-slot="members-invite-trigger"]');
      expect(inviteTrigger).not.toBeNull();
      await click(page.win, inviteTrigger);
      expect(page.win.document.querySelector("#member-invite-login")).not.toBeNull();

      // 常规: two SettingsCards, workspace details and a danger-toned delete card.
      await click(page.win, byLabel("常规"));
      panel = page.activePanel();
      expect(panel.querySelectorAll('section[data-slot="settings-card"]')).toHaveLength(2);
      expect(panel.querySelector('[data-slot="settings-row"][data-setting="workspace-name"]')).not.toBeNull();
      const dangerZone = panel.querySelector('[data-slot="workspace-danger-zone"]');
      expect(dangerZone).not.toBeNull();
      expect(dangerZone?.querySelector('[data-slot="settings-card"][data-tone="danger"]')).not.toBeNull();
      const deleteRow = dangerZone?.querySelector('[data-slot="workspace-delete-row"]');
      expect(deleteRow?.querySelector("h3")?.className).toContain("text-(--tone-danger-fg)");
      const deleteTrigger = [...(deleteRow?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent?.trim() === t("zh_CN", "workspace.deleteButton"),
      );
      expect(deleteTrigger?.getAttribute("data-variant")).toBe("destructive");
    } finally {
      await page.close();
    }
  });

  test("Free plan keeps isMcpAllowedForPlan gating while sharing the converged surfaces", async () => {
    const page = await mountSettings("en", {
      memberships: [membership({ plan: "Free", planId: "free" })],
    });
    try {
      const tabs = [...page.container.querySelectorAll('[data-slot="tabs-list"] [role="tab"]')];
      expect(tabs.map((tab) => tab.textContent?.trim())).not.toContain(t("en", "workspace.tabMcp"));
      expect(page.container.querySelector('[data-slot="workspace-mcp-panel"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="plan-usage"]')).not.toBeNull();
    } finally {
      await page.close();
    }
  });
});
