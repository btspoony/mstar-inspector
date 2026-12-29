import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import {
  parseWorkspaceSettingsTab,
  WorkspaceSettingsPage,
  type WorkspaceSettingsTab,
} from "../../src/spa/pages/WorkspaceSettingsPage";
import { clearQueryCache } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const PATH = "/dashboard/ws_acme/settings";

const QUOTA = {
  usedRp: 750,
  limitRp: 2000,
  sharedRp: 620,
  byokRp: 130,
  rpPerCredit: 20,
  profileVersion: 2,
  profileFrom: "2026-11-01",
  resetOn: "2026-12-01",
};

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

const boot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "saas",
  memberships: [membership()],
};

const usage = (beta = false) => ({
  month: "2026-11",
  sharedReviews: beta ? 3 : 12,
  ownReviews: 0,
  sharedBot: "available",
  plan: { id: beta ? "free" : "pro", name: beta ? "Free" : "Pro" },
  usageBreakdown: beta
    ? { sharedCreditsMicros: 0, ownCreditsMicros: 10_000_000 }
    : { sharedCreditsMicros: 15_000_000, ownCreditsMicros: 1_500_000 },
  quota: QUOTA,
});

const billing = (beta = false) => ({
  workspaceId: beta ? "ws_beta" : "ws_acme",
  plan: { id: beta ? "free" : "pro", name: beta ? "Free" : "Pro" },
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-11-15T00:00:00.000Z",
    currentPeriodEnd: "2026-12-15T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
  },
  credits: {
    balanceMicros: beta ? 40_000_000 : 83_500_000,
    reservedMicros: 0,
    includedRemainingMicros: beta ? 40_000_000 : 83_500_000,
  },
  lots: [],
  ledger: [],
  updatedAt: "2026-11-16T00:00:00.000Z",
});

function stubPageFetch(
  calls?: string[],
  viewerRole: "owner" | "admin" | "member" = "owner",
): typeof fetch {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls?.push(url);
    if (url.endsWith("/api/settings/review-usage")) {
      return json(usage(url.startsWith("/dashboard/ws_beta/")));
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
      return json({ tokens: [] });
    }
    if (url.endsWith("/api/members/invites")) {
      return json({ invites: [] });
    }
    if (url.endsWith("/api/members")) {
      return json({
        viewer: { role: viewerRole },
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
      return json(billing(url.startsWith("/dashboard/ws_beta/")));
    }
    if (url.includes("/api/billing/ledger") || url.includes("/api/billing/lots")) {
      return json({ items: [], nextCursor: null });
    }
    return json({ grants: [] });
  }) as unknown as typeof fetch;
  return realFetch;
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
  await act(async () => {});
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {});
  }
}

const pageTabs = (container: DomElement): DomElement[] => [
  ...container.querySelectorAll('[data-slot="tabs-list"] [role="tab"]'),
];

async function mountPage(
  locale: SpaBoot["locale"],
  options: { search?: string; boot?: Partial<SpaBoot>; calls?: string[] } = {},
) {
  const { win, cleanup } = installDom(`http://localhost${PATH}${options.search ?? ""}`);
  const activeBoot: SpaBoot = { ...boot, ...options.boot, locale };
  const realFetch = stubPageFetch(
    options.calls,
    activeBoot.memberships?.[0]?.role ?? "owner",
  );
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = activeBoot;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot: activeBoot })));
  await flush();
  return {
    win,
    container: container as unknown as DomElement,
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

async function mountCanonicalSpy(
  search: string,
  options: { boot?: Partial<SpaBoot>; calls?: string[]; hash?: string } = {},
) {
  const { win, cleanup } = installDom(`http://localhost${PATH}${search}${options.hash ?? ""}`);
  const realFetch = stubPageFetch(options.calls);
  let replaced = 0;
  let pushed = 0;
  let popstates = 0;
  const realReplace = win.history.replaceState.bind(win.history);
  const realPush = win.history.pushState.bind(win.history);
  win.history.replaceState = (...args: Parameters<typeof realReplace>) => {
    replaced += 1;
    realReplace(...args);
  };
  win.history.pushState = (...args: Parameters<typeof realPush>) => {
    pushed += 1;
    realPush(...args);
  };
  win.addEventListener("popstate", () => {
    popstates += 1;
  });
  const activeBoot: SpaBoot = { ...boot, ...options.boot };
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = activeBoot;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot: activeBoot })));
  await flush();
  return {
    win,
    container: container as unknown as DomElement,
    counts: () => ({ replaced, pushed, popstates }),
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const tabLabels = (locale: SpaBoot["locale"]) => ({
  planUsage: t(locale, "workspace.tabPlanUsage"),
  reviewUsage: t(locale, "workspace.usageHeading"),
  billing: t(locale, "workspace.tabBilling"),
  reviewPolicy: t(locale, "workspace.tabReviewPolicy"),
  mcp: t(locale, "workspace.tabMcp"),
  configuration: t(locale, "workspace.tabConfiguration"),
  members: t(locale, "workspace.tabMembers"),
});

describe("parseWorkspaceSettingsTab", () => {
  const commercial: readonly WorkspaceSettingsTab[] = [
    "plan-usage",
    "billing",
    "review-policy",
    "mcp",
    "members",
    "configuration",
  ];
  const nonCommercial: readonly WorkspaceSettingsTab[] = [
    "plan-usage",
    "review-policy",
    "members",
    "configuration",
  ];

  test("missing or invalid tab values normalize to plan-usage", () => {
    expect(parseWorkspaceSettingsTab("", commercial)).toBe("plan-usage");
    expect(parseWorkspaceSettingsTab("?tab=", commercial)).toBe("plan-usage");
    expect(parseWorkspaceSettingsTab("?tab=bogus", commercial)).toBe("plan-usage");
    expect(parseWorkspaceSettingsTab("?tab=quota", commercial)).toBe("plan-usage");
    expect(parseWorkspaceSettingsTab("?foo=1&tab=billing", nonCommercial)).toBe("plan-usage");
  });

  test("canonical deep links resolve only within the allowed tab set", () => {
    expect(parseWorkspaceSettingsTab("?tab=billing", commercial)).toBe("billing");
    expect(parseWorkspaceSettingsTab("?tab=review-policy", commercial)).toBe("review-policy");
    expect(parseWorkspaceSettingsTab("?tab=mcp", commercial)).toBe("mcp");
    expect(parseWorkspaceSettingsTab("?tab=mcp", nonCommercial)).toBe("plan-usage");
    expect(parseWorkspaceSettingsTab("?tab=configuration", commercial)).toBe("configuration");
    expect(parseWorkspaceSettingsTab("?tab=plan-usage", commercial)).toBe("plan-usage");
    expect(parseWorkspaceSettingsTab("?tab=members", commercial)).toBe("members");
    expect(parseWorkspaceSettingsTab("?tab=members", nonCommercial)).toBe("members");
    expect(parseWorkspaceSettingsTab("?foo=1&tab=configuration&bar=2", nonCommercial)).toBe(
      "configuration",
    );
  });
});

describe("workspace settings tabs", () => {
  test("tab set follows live membership planId and deployment mode, not display name or usage payload", async () => {
    const labels = tabLabels("en");
    const cases: Array<{
      name: string;
      boot: Partial<SpaBoot>;
      expected: string[];
    }> = [
      {
        name: "Free with paid display name hides MCP",
        boot: { memberships: [membership({ plan: "Pro", planId: "free" })] },
        expected: [
          labels.planUsage,
          labels.billing,
          labels.reviewPolicy,
          labels.members,
          labels.configuration,
        ],
      },
      {
        name: "Pro has all six tabs in strict order",
        boot: { memberships: [membership({ plan: "Pro", planId: "pro" })] },
        expected: [
          labels.planUsage,
          labels.billing,
          labels.reviewPolicy,
          labels.mcp,
          labels.members,
          labels.configuration,
        ],
      },
      {
        name: "custom metered plan",
        boot: { memberships: [membership({ plan: "Studio", planId: "studio" })] },
        expected: [
          labels.planUsage,
          labels.billing,
          labels.reviewPolicy,
          labels.mcp,
          labels.members,
          labels.configuration,
        ],
      },
      {
        name: "Unlimited hides Billing and keeps MCP",
        boot: { memberships: [membership({ plan: "Free", planId: "unlimited" })] },
        expected: [
          labels.planUsage,
          labels.reviewPolicy,
          labels.mcp,
          labels.members,
          labels.configuration,
        ],
      },
      {
        name: "self-hosted uses Review usage, hides Billing and keeps MCP",
        boot: { deploymentMode: "self-hosted" },
        expected: [
          labels.reviewUsage,
          labels.reviewPolicy,
          labels.mcp,
          labels.members,
          labels.configuration,
        ],
      },
      {
        name: "missing membership fails closed without MCP or billing",
        boot: { memberships: [] },
        expected: [labels.planUsage, labels.reviewPolicy, labels.members, labels.configuration],
      },
    ];

    for (const item of cases) {
      const page = await mountPage("en", { boot: item.boot });
      expect(pageTabs(page.container).map((tab) => tab.textContent), item.name).toEqual(item.expected);
      await page.close();
    }

    for (const locale of ["en", "zh_CN"] as const) {
      const localized = tabLabels(locale);
      const free = await mountPage(locale, {
        boot: { memberships: [membership({ plan: "Pro", planId: "free" })] },
      });
      expect(pageTabs(free.container).map((tab) => tab.textContent)).toEqual([
        localized.planUsage,
        localized.billing,
        localized.reviewPolicy,
        localized.members,
        localized.configuration,
      ]);
      await free.close();

      const sh = await mountPage(locale, { boot: { deploymentMode: "self-hosted" } });
      expect(pageTabs(sh.container).map((tab) => tab.textContent)).toEqual([
        localized.reviewUsage,
        localized.reviewPolicy,
        localized.mcp,
        localized.members,
        localized.configuration,
      ]);
      await sh.close();
    }
  });

  test("members deep link renders embedded MembersPage without billing or usage reads", async () => {
    const calls: string[] = [];
    const page = await mountPage("en", { search: "?tab=members", calls });
    try {
      const membersTab = pageTabs(page.container).find(
        (tab) => tab.textContent === t("en", "workspace.tabMembers"),
      );
      expect(membersTab?.getAttribute("data-state")).toBe("active");
      expect(page.win.location.search).toBe("?tab=members");
      expect(page.container.querySelectorAll('[data-slot="page-header"]')).toHaveLength(1);
      expect(page.container.textContent).toContain("hubot");
      expect(calls.some((url) => url.endsWith("/api/members"))).toBe(true);
      expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
      expect(calls.filter((url) => url.includes("/api/settings/review-usage"))).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test("members tab click activates for a plain member without billing reads", async () => {
    const calls: string[] = [];
    const page = await mountPage("en", {
      boot: {
        deploymentMode: "self-hosted",
        memberships: [membership({ role: "member", plan: "Unlimited", planId: "unlimited" })],
      },
      calls,
    });
    try {
      const membersTab = pageTabs(page.container).find(
        (tab) => tab.textContent === t("en", "workspace.tabMembers"),
      );
      expect(membersTab).toBeDefined();
      await click(page.win, membersTab);
      await flush();
      expect(membersTab?.getAttribute("data-state")).toBe("active");
      expect(page.win.location.search).toBe("?tab=members");
      expect(page.container.querySelectorAll('[data-slot="page-header"]')).toHaveLength(1);
      expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test("members settings tab role matrix: plain member gets read-only list without invites read or error face, owner/admin get invite controls", async () => {
    const actionLabel = t("en", "members.actionsMenuLabel", { login: "hubot" });
    for (const role of ["owner", "admin", "member"] as const) {
      const calls: string[] = [];
      const page = await mountPage("en", {
        search: "?tab=members",
        boot: { login: "dana", memberships: [membership({ role })] },
        calls,
      });
      try {
        const membersTab = pageTabs(page.container).find(
          (tab) => tab.textContent === t("en", "workspace.tabMembers"),
        );
        expect(membersTab?.getAttribute("data-state")).toBe("active");
        expect(page.container.textContent).toContain("hubot");
        expect(page.container.querySelector('[data-slot="error-state"]')).toBeNull();
        expect(
          page.container.querySelectorAll('section[data-slot="settings-card"] tbody tr').length,
        ).toBe(1);

        const invitesCalls = calls.filter((url) => url.endsWith("/api/members/invites"));
        const inviteTrigger = page.container.querySelector('[data-slot="members-invite-trigger"]');
        const hasRowAction = [...page.container.querySelectorAll("button")].some(
          (button) => button.getAttribute("aria-label") === actionLabel,
        );
        expect(page.container.querySelector('[data-slot="seat-chip"]')).not.toBeNull();
        if (role === "member") {
          expect(invitesCalls).toEqual([]);
          expect(inviteTrigger).toBeNull();
          expect(page.win.document.querySelector("#member-invite-login")).toBeNull();
          expect(hasRowAction).toBe(false);
        } else {
          expect(invitesCalls.length).toBeGreaterThan(0);
          expect(inviteTrigger).not.toBeNull();
          await click(page.win, inviteTrigger);
          expect(page.win.document.querySelector("#member-invite-login")).not.toBeNull();
          expect(hasRowAction).toBe(true);
        }
      } finally {
        await page.close();
      }
    }
  });

  test("missing tab stays missing while invalid tab values canonicalize on mount", async () => {
    for (const search of ["", "?tab=plan-usage"]) {
      const page = await mountCanonicalSpy(search, { hash: "#top" });
      try {
        expect(pageTabs(page.container)[0]!.getAttribute("data-state")).toBe("active");
        expect(page.win.location.search).toBe(search);
        expect(page.win.location.hash).toBe("#top");
        expect(page.counts()).toEqual({ replaced: 0, pushed: 0, popstates: 0 });
      } finally {
        await page.close();
      }
    }
    for (const search of ["?tab=invalid", "?tab=quota", "?tab="]) {
      const page = await mountCanonicalSpy(search, { hash: "#top" });
      try {
        expect(pageTabs(page.container)[0]!.getAttribute("data-state")).toBe("active");
        expect(page.container.querySelector('[data-slot="plan-usage"]')).not.toBeNull();
        expect(page.win.location.pathname).toBe(PATH);
        expect(page.win.location.search).toBe("?tab=plan-usage");
        expect(page.win.location.hash).toBe("#top");
        expect(page.counts()).toEqual({ replaced: 1, pushed: 0, popstates: 0 });
      } finally {
        await page.close();
      }
    }
  });

  test("popstate canonicalizes unavailable tabs preserving unrelated params and keeps missing tab missing", async () => {
    const calls: string[] = [];
    const page = await mountCanonicalSpy("", {
      boot: { memberships: [membership({ plan: "Unlimited", planId: "unlimited" })] },
      calls,
      hash: "#top",
    });
    try {
      await act(async () => {
        page.win.history.pushState(null, "", `${PATH}?foo=keep&tab=billing#top`);
        page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
      });
      await flush();
      expect(pageTabs(page.container)[0]!.getAttribute("data-state")).toBe("active");
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(page.win.location.pathname).toBe(PATH);
      expect(page.win.location.search).toBe("?foo=keep&tab=plan-usage");
      expect(page.win.location.hash).toBe("#top");
      expect(page.counts()).toEqual({ replaced: 1, pushed: 1, popstates: 1 });

      await act(async () => {
        page.win.history.pushState(null, "", `${PATH}?foo=keep#top`);
        page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
      });
      await flush();
      expect(page.win.location.search).toBe("?foo=keep");
      expect(page.win.location.hash).toBe("#top");
      expect(page.counts()).toEqual({ replaced: 1, pushed: 2, popstates: 2 });
      expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test("SaaS Free ?tab=mcp canonicalizes to plan-usage without rendering or fetching MCP", async () => {
    const calls: string[] = [];
    const page = await mountCanonicalSpy("?tab=mcp", {
      boot: { memberships: [membership({ plan: "Free", planId: "free" })] },
      calls,
      hash: "#mcp",
    });
    try {
      expect(pageTabs(page.container).map((tab) => tab.textContent)).toEqual([
        t("en", "workspace.tabPlanUsage"),
        t("en", "workspace.tabBilling"),
        t("en", "workspace.tabReviewPolicy"),
        t("en", "workspace.tabMembers"),
        t("en", "workspace.tabConfiguration"),
      ]);
      expect(pageTabs(page.container)[0]!.getAttribute("data-state")).toBe("active");
      expect(page.win.location.search).toBe("?tab=plan-usage");
      expect(page.win.location.hash).toBe("#mcp");
      expect(page.counts()).toEqual({ replaced: 1, pushed: 0, popstates: 0 });
      expect(page.container.querySelector('[data-setting="workspace-mcp-tokens"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="workspace-mcp-panel"]')).toBeNull();
      expect(calls.filter((url) => url.includes("mcp-tokens"))).toEqual([]);
      expect(page.container.querySelector('[data-slot="plan-usage"]')).not.toBeNull();
    } finally {
      await page.close();
    }
  });

  test("SaaS Pro and self-hosted ?tab=mcp render the MCP panel and auto-load tokens on open", async () => {
    for (const bootPatch of [
      { memberships: [membership({ plan: "Pro", planId: "pro" })] },
      { deploymentMode: "self-hosted" as const },
    ]) {
      const calls: string[] = [];
      const page = await mountPage("en", { search: "?tab=mcp", boot: bootPatch, calls });
      try {
        expect(page.win.location.search).toBe("?tab=mcp");
        expect(page.container.querySelector('[data-setting="workspace-mcp-tokens"]')).not.toBeNull();
        expect(page.container.querySelector('[data-slot="mcp-token-connect-guide"]')).not.toBeNull();
        const mcpPanel = page.container.querySelector('[data-slot="workspace-mcp-panel"]')!;
        expect(mcpPanel.querySelectorAll('section[data-slot="settings-card"]')).toHaveLength(3);
        for (const section of mcpPanel.querySelectorAll("section")) {
          expect(section.className).toContain("bg-(--surface-card)");
          expect(section.className).toContain("border-(--border-subtle)");
        }
        expect(calls.filter((url) => url.includes("mcp-tokens") && url.endsWith("mcp-tokens"))).toHaveLength(1);
      } finally {
        await page.close();
      }
    }
  });

  test("review-policy renders grouped 5 default policies + 4 default rules + Bot PR policy + rerun badge", async () => {
    const page = await mountPage("en", { search: "?tab=review-policy" });
    try {
      expect(page.win.location.search).toBe("?tab=review-policy");
      const panel = page.container.querySelector('[data-slot="workspace-review-policy"]');
      expect(panel).not.toBeNull();
      expect(panel?.textContent).toContain(t("en", "workspace.reviewPolicyCardTriggers"));
      expect(panel?.textContent).toContain(t("en", "workspace.reviewPolicyCardEligibility"));
      expect(panel?.querySelectorAll('section[data-slot="settings-card"]')).toHaveLength(3);

      for (const key of ["trigger", "depth", "gate", "drafts", "paused"] as const) {
        const row = panel?.querySelector(`[data-slot="repo-config-row"][data-setting="${key}"]`);
        expect(row, key).not.toBeNull();
      }
      expect(panel?.querySelectorAll('[data-slot="repo-config-row"]')).toHaveLength(5);

      for (const field of ["customRules", "pathIgnoreGlobs", "targetBranches", "outputLanguage"] as const) {
        const wrapper = panel?.querySelector(`[data-review-field="${field}"]`);
        expect(wrapper, field).not.toBeNull();
        expect(wrapper?.querySelector('[data-slot="settings-row"]')).not.toBeNull();
      }
      expect(panel?.querySelectorAll("[data-review-field]")).toHaveLength(4);

      expect(panel?.querySelector('[data-setting="workspace-bot-pr-policy"]')).not.toBeNull();
      expect(panel?.querySelector('[data-setting="workspace-rerun-badge"]')).not.toBeNull();
      expect(panel?.querySelectorAll('[data-slot="settings-row"]').length).toBeGreaterThanOrEqual(6);
    } finally {
      await page.close();
    }
  });

  test("review-policy shows defaults load error and recovers on retry", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}?tab=review-policy`);
    const realFetch = globalThis.fetch;
    let failDefaults = true;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/api/targets/all")) {
        if (failDefaults) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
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
          target_count: 1,
        });
      }
      if (url.endsWith("/api/settings/review-rules")) {
        return json({ customRules: "", pathIgnoreGlobs: [], targetBranches: [], outputLanguage: "auto" });
      }
      if (url.endsWith("/api/settings/bot-pr-policy")) return json({ mode: "ignore", allowlist: [] });
      if (url.endsWith("/api/settings/rerun-badge")) return json({ suppressPublicRepoBadge: false });
      return json({ grants: [] });
    }) as typeof fetch;
    (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await flush();
      expect(container.querySelector('[data-slot="workspace-review-policy-error"] [role="alert"]')).not.toBeNull();
      failDefaults = false;
      const retry = [...container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === t("en", "common.retry"),
      );
      await click(win, retry);
      await flush();
      expect(container.querySelector('[data-slot="workspace-review-policy-error"]')).toBeNull();
      expect(container.querySelectorAll('[data-slot="repo-config-row"]')).toHaveLength(5);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("configuration renders only workspace name and danger zone (no policy link, Bot PR, rerun, or MCP rows)", async () => {
    const page = await mountPage("en", { search: "?tab=configuration" });
    try {
      const config = page.container.querySelector('[data-slot="workspace-configuration"]');
      expect(config).not.toBeNull();
      expect(config?.querySelector('[data-setting="workspace-name"]')).not.toBeNull();
      expect(config?.querySelector('[data-slot="workspace-danger-zone"]')).not.toBeNull();
      expect(config?.querySelector('[data-setting="workspace-default-policy"]')).toBeNull();
      expect(config?.querySelector('a[href*="/repos/all"]')).toBeNull();
      expect(config?.querySelector('[data-setting="workspace-bot-pr-policy"]')).toBeNull();
      expect(config?.querySelector('[data-setting="workspace-rerun-badge"]')).toBeNull();
      expect(config?.querySelector('[data-setting="workspace-mcp-tokens"]')).toBeNull();
      expect(page.container.textContent).not.toContain(t("en", "workspace.defaultPolicyHeading"));
    } finally {
      await page.close();
    }
  });

  test("valid billing/configuration deep links do not rewrite URL or fire history events", async () => {
    for (const search of ["?tab=billing&foo=keep", "?foo=keep&tab=configuration", "?tab=plan-usage"]) {
      const page = await mountCanonicalSpy(search, { hash: "#billing" });
      try {
        expect(page.win.location.search).toBe(search);
        expect(page.win.location.hash).toBe("#billing");
        expect(page.counts()).toEqual({ replaced: 0, pushed: 0, popstates: 0 });
      } finally {
        await page.close();
      }
    }
  });

  test("unavailable tab URLs canonicalize while keeping Billing unmounted and unfetched", async () => {
    const cases: Array<{
      search: string;
      expectedSearch: string;
      boot: Partial<SpaBoot>;
      expectZeroBillingRequests: boolean;
    }> = [
      {
        search: "?tab=billing",
        expectedSearch: "?tab=plan-usage",
        boot: { memberships: [membership({ plan: "Unlimited", planId: "unlimited" })] },
        expectZeroBillingRequests: true,
      },
      {
        search: "?tab=billing",
        expectedSearch: "?tab=plan-usage",
        boot: {
          deploymentMode: "self-hosted",
          memberships: [membership({ plan: "Pro", planId: "pro" })],
        },
        expectZeroBillingRequests: true,
      },
      {
        search: "?tab=billing",
        expectedSearch: "?tab=plan-usage",
        boot: { memberships: [] },
        expectZeroBillingRequests: true,
      },
      {
        search: "?tab=config",
        expectedSearch: "?tab=plan-usage",
        boot: { memberships: [membership({ plan: "Free", planId: "free" })] },
        expectZeroBillingRequests: false,
      },
    ];

    for (const item of cases) {
      const calls: string[] = [];
      const page = await mountCanonicalSpy(item.search, {
        boot: item.boot,
        calls,
        hash: "#plans",
      });
      try {
        expect(pageTabs(page.container)[0]!.getAttribute("data-state")).toBe("active");
        expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
        expect(page.container.querySelector('[data-slot="plan-usage"]')).not.toBeNull();
        expect(page.win.location.pathname).toBe(PATH);
        expect(page.win.location.search).toBe(item.expectedSearch);
        expect(page.win.location.hash).toBe("#plans");
        expect(page.counts()).toEqual({ replaced: 1, pushed: 0, popstates: 0 });
        if (item.expectZeroBillingRequests) {
          expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
        }
        expect(calls.filter((url) => url.includes("/api/billing/ledger"))).toEqual([]);
        await flush();
        expect(page.counts()).toEqual({ replaced: 1, pushed: 0, popstates: 0 });
      } finally {
        await page.close();
      }
    }
  });

  test("Free ?tab=billing switched to Unlimited selects plan-usage and canonicalizes ?tab=", async () => {
    const calls: string[] = [];
    const memberships = [
      membership({ plan: "Free", planId: "free" }),
      membership({
        id: "ws_unlimited",
        slug: "unlimited",
        name: "Unlimited",
        plan: "Unlimited",
        planId: "unlimited",
      }),
    ];
    const page = await mountCanonicalSpy("?tab=billing", {
      boot: { memberships },
      calls,
      hash: "#billing",
    });
    try {
      expect(pageTabs(page.container)[1]!.getAttribute("data-state")).toBe("active");
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
      const billingCallsBefore = calls.filter((url) => url.includes("/api/billing")).length;
      expect(billingCallsBefore).toBeGreaterThan(0);

      await act(async () => {
        page.win.history.pushState(
          null,
          "",
          "/dashboard/ws_unlimited/settings?tab=billing#billing",
        );
        page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
      });
      await flush();

      const tabs = pageTabs(page.container);
      expect(tabs).toHaveLength(5);
      expect(tabs.map((tab) => tab.textContent)).toEqual([
        t("en", "workspace.tabPlanUsage"),
        t("en", "workspace.tabReviewPolicy"),
        t("en", "workspace.tabMcp"),
        t("en", "workspace.tabMembers"),
        t("en", "workspace.tabConfiguration"),
      ]);
      expect(tabs[0]!.getAttribute("data-state")).toBe("active");
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(page.win.location.pathname).toBe("/dashboard/ws_unlimited/settings");
      expect(page.win.location.search).toBe("?tab=plan-usage");
      expect(page.win.location.hash).toBe("#billing");
      expect(page.counts()).toEqual({ replaced: 1, pushed: 1, popstates: 1 });
      expect(calls.filter((url) => url.includes("/api/billing"))).toHaveLength(billingCallsBefore);

      await act(async () => {
        page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
      });
      await flush();
      expect(page.win.location.search).toBe("?tab=plan-usage");
      expect(page.counts()).toEqual({ replaced: 1, pushed: 1, popstates: 2 });
    } finally {
      await page.close();
    }
  });

  test("?tab=configuration deep link mounts configuration only and sends no plan or billing reads", async () => {
    const calls: string[] = [];
    const page = await mountPage("en", { search: "?tab=configuration", calls });
    try {
      const tabs = pageTabs(page.container);
      const configurationTab = tabs.find(
        (tab) => tab.textContent === t("en", "workspace.tabConfiguration"),
      );
      expect(configurationTab?.getAttribute("data-state")).toBe("active");
      expect(page.container.querySelector('[data-slot="plan-usage"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(page.container.textContent).toContain(t("en", "workspace.nameHeading"));
      expect(page.container.textContent).not.toContain(t("en", "workspace.defaultPolicyHeading"));
      expect(calls.filter((url) => url.includes("/api/settings/review-usage"))).toEqual([]);
      expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test("?tab=billing deep link mounts the lazy Billing child without mounting records in plan tab", async () => {
    const page = await mountPage("en", { search: "?tab=billing" });
    try {
      const tabs = pageTabs(page.container);
      expect(tabs[1]!.getAttribute("data-state")).toBe("active");
      expect(page.container.querySelector('[data-slot="workspace-billing-placeholder"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
      expect(page.container.querySelectorAll('section[data-slot="settings-card"]')).toHaveLength(2);
      expect(page.container.querySelector('[data-slot="plan-usage-records"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="ledger-row"]')).toBeNull();
    } finally {
      await page.close();
    }
  });

  test("tab clicks use replaceState without pushState or popstate loops", async () => {
    const page = await mountPage("en", { search: "?tab=plan-usage" });
    try {
      const win = page.win as unknown as Window;
      let replaced = 0;
      let pushed = 0;
      let popstates = 0;
      const realReplace = win.history.replaceState.bind(win.history);
      const realPush = win.history.pushState.bind(win.history);
      win.history.replaceState = (...args: Parameters<typeof realReplace>) => {
        replaced += 1;
        realReplace(...args);
      };
      win.history.pushState = (...args: Parameters<typeof realPush>) => {
        pushed += 1;
        realPush(...args);
      };
      win.addEventListener("popstate", () => {
        popstates += 1;
      });

      await click(win as unknown as Window, pageTabs(page.container)[1]);
      expect(replaced).toBe(1);
      expect(pushed).toBe(0);
      expect(popstates).toBe(0);
      expect(pageTabs(page.container)[1]!.getAttribute("data-state")).toBe("active");
      expect(new URLSearchParams(page.win.location.search).get("tab")).toBe("billing");

      await click(win as unknown as Window, pageTabs(page.container)[0]);
      expect(replaced).toBe(2);
      expect(pushed).toBe(0);
      expect(popstates).toBe(0);
      expect(new URLSearchParams(page.win.location.search).get("tab")).toBe("plan-usage");
    } finally {
      await page.close();
    }
  });

  test("same-route synthetic and native popstate re-derive the tab and the listener cleans up on unmount", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}?tab=plan-usage`);
    const realFetch = stubPageFetch();
    let added = 0;
    let removed = 0;
    const realAdd = win.addEventListener.bind(win);
    const realRemove = win.removeEventListener.bind(win);
    (win as unknown as Record<string, unknown>).addEventListener = (
      type: string,
      ...rest: unknown[]
    ) => {
      if (type === "popstate") added += 1;
      (realAdd as (...args: unknown[]) => void)(type, ...rest);
    };
    (win as unknown as Record<string, unknown>).removeEventListener = (
      type: string,
      ...rest: unknown[]
    ) => {
      if (type === "popstate") removed += 1;
      (realRemove as (...args: unknown[]) => void)(type, ...rest);
    };

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await flush();
      expect(added).toBeGreaterThanOrEqual(1);
      const activeText = () =>
        [...container.querySelectorAll('[role="tab"]')]
          .find((node) => node.getAttribute("data-state") === "active")
          ?.textContent?.trim();

      // Synthetic same-route popstate (router.navigate shape).
      await act(async () => {
        win.history.pushState(null, "", `${PATH}?tab=billing`);
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await flush();
      expect(activeText()).toBe(t("en", "workspace.tabBilling"));

      // Bare same-route popstate resets to plan-usage.
      await act(async () => {
        win.history.pushState(null, "", PATH);
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await flush();
      expect(activeText()).toBe(t("en", "workspace.tabPlanUsage"));

      // Native history traversal popstate.
      await act(async () => {
        win.history.replaceState(null, "", `${PATH}?tab=configuration`);
        win.dispatchEvent(new win.Event("popstate"));
      });
      await flush();
      expect(activeText()).toBe(t("en", "workspace.tabConfiguration"));
      expect(container.querySelector('[data-slot="plan-usage"]')).not.toBeNull(); // visited keep-alive

      await act(async () => root.unmount());
      expect(removed).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("Unlimited and missing membership never mount Billing even for a ?tab=billing deep link", async () => {
    for (const bootPatch of [
      { memberships: [membership({ plan: "Unlimited", planId: "unlimited" })] },
      { memberships: [] },
    ] as Array<Partial<SpaBoot>>) {
      const calls: string[] = [];
      const page = await mountPage("en", {
        search: "?tab=billing",
        boot: bootPatch,
        calls,
      });
      try {
        expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
        const hasMcp = bootPatch.memberships !== undefined && bootPatch.memberships.length > 0;
        expect(pageTabs(page.container).map((tab) => tab.textContent)).toEqual(
          hasMcp
            ? [
                t("en", "workspace.tabPlanUsage"),
                t("en", "workspace.tabReviewPolicy"),
                t("en", "workspace.tabMcp"),
                t("en", "workspace.tabMembers"),
                t("en", "workspace.tabConfiguration"),
              ]
            : [
                t("en", "workspace.tabPlanUsage"),
                t("en", "workspace.tabReviewPolicy"),
                t("en", "workspace.tabMembers"),
                t("en", "workspace.tabConfiguration"),
              ],
        );
        expect(pageTabs(page.container)[0]!.getAttribute("data-state")).toBe("active");
        expect(page.win.location.search).toBe("?tab=plan-usage");
        expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
      } finally {
        await page.close();
      }
    }
  });

  test("self-hosted sends zero /api/billing* requests and renders no commercial copy", async () => {
    for (const search of ["", "?tab=billing"]) {
      const calls: string[] = [];
      const page = await mountPage("zh_CN", {
        search,
        calls,
        boot: {
          deploymentMode: "self-hosted",
          memberships: [membership({ plan: "Pro", planId: "pro" })],
        },
      });
      try {
        expect(calls.filter((url) => url.includes("/api/billing"))).toEqual([]);
        const text = page.container.textContent ?? "";
        expect(text).toContain(t("zh_CN", "workspace.usageOwnReviews"));
        expect(text).not.toContain(t("zh_CN", "workspace.tabBilling"));
        expect(text).not.toContain("Credits");
        expect(text).not.toContain(t("zh_CN", "workspace.planUsageAllowanceHeading"));
      } finally {
        await page.close();
      }
    }
  });

  test("the visited faces stay mounted on later switches and configuration keeps its rhythm", async () => {
    const page = await mountPage("en");
    try {
      expect(page.container.textContent).toContain(
        t("en", "workspace.planUsageUsedOfTotal", { used: "16.50", total: "100.00" }),
      );
      expect(page.container.querySelector('[data-slot="plan-usage-records"]')).toBeNull();
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();
      expect(page.container.textContent).not.toContain(t("en", "workspace.defaultPolicyHeading"));

      const configurationTab = pageTabs(page.container).find(
        (tab) => tab.textContent === t("en", "workspace.tabConfiguration"),
      )!;
      await click(page.win, configurationTab);
      const configuration = page.container.querySelector('[data-slot="workspace-configuration"]');
      expect(configuration).not.toBeNull();
      expect(configuration?.className).toContain("gap-(--spacing-4)");
      expect(configuration?.className).not.toContain("gap-6");
      expect(page.container.querySelector('[data-slot="plan-usage"]')).not.toBeNull();
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).toBeNull();

      await click(page.win, pageTabs(page.container)[1]);
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();
      await click(page.win, configurationTab);
      expect(page.container.querySelector('[data-slot="workspace-configuration"]')).not.toBeNull();
      expect(page.container.querySelector('[data-slot="workspace-billing-tab"]')).not.toBeNull();

      const tabsRoot = page.container.querySelector('[data-slot="tabs"]');
      expect(tabsRoot?.className).toContain("gap-(--spacing-4)");
      const tabsList = page.container.querySelector('[data-slot="tabs-list"]');
      expect(tabsList?.className).toContain("flex-wrap");
      expect(tabsList?.className).toContain("sm:flex-nowrap");
      expect(tabsList?.className).toContain("group-data-[orientation=horizontal]/tabs:h-auto");
      expect(tabsList?.className).toContain("sm:group-data-[orientation=horizontal]/tabs:h-(--tab-h)");
    } finally {
      await page.close();
    }
  });

  test("opening Review policy lazy-loads policy reads once and Configuration loads no retired row reads", async () => {
    const calls: string[] = [];
    const page = await mountPage("en", { calls });
    try {
      expect(calls.filter((url) => url.includes("/api/billing/ledger"))).toEqual([]);
      const countAfterPlan = calls.length;
      expect(countAfterPlan).toBeGreaterThan(0);

      const reviewPolicyTab = pageTabs(page.container).find(
        (tab) => tab.textContent === t("en", "workspace.tabReviewPolicy"),
      )!;
      await click(page.win, reviewPolicyTab);
      expect(calls.slice(countAfterPlan).sort()).toEqual(
        [
          "/dashboard/ws_acme/api/targets/all",
          "/dashboard/ws_acme/api/settings/bot-pr-policy",
          "/dashboard/ws_acme/api/settings/rerun-badge",
          "/dashboard/ws_acme/api/settings/review-rules",
        ].sort(),
      );

      const countAfterPolicy = calls.length;
      await click(page.win, pageTabs(page.container)[0]);
      await click(page.win, reviewPolicyTab);
      expect(calls).toHaveLength(countAfterPolicy);

      const configurationTab = pageTabs(page.container).find(
        (tab) => tab.textContent === t("en", "workspace.tabConfiguration"),
      )!;
      await click(page.win, configurationTab);
      expect(calls.slice(countAfterPolicy)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test("switching the workspace reloads plan usage, preserves ?tab=configuration and keeps roles valid", async () => {
    const calls: string[] = [];
    const { win, cleanup } = installDom(`http://localhost${PATH}?tab=configuration`);
    const realFetch = stubPageFetch(calls);
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      const memberships = [
        membership({ plan: "Pro", planId: "pro" }),
        membership({ id: "ws_beta", slug: "beta", name: "Beta", plan: "Free", planId: "free" }),
      ];
      await act(async () =>
        root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, memberships } })),
      );
      await flush();
      expect(container.querySelector('[data-slot="plan-usage"]')).toBeNull();
      expect(container.textContent).toContain("Acme");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/ws_beta/settings?tab=configuration");
        win.dispatchEvent(new win.Event("popstate"));
      });
      await flush();
      const activeConfiguration = pageTabs(container as unknown as DomElement).find(
        (node) => node.textContent === t("en", "workspace.tabConfiguration"),
      );
      expect(activeConfiguration?.getAttribute("data-state")).toBe("active");
      expect(win.location.search).toBe("?tab=configuration");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/ws_beta/settings?tab=plan-usage");
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await flush();
      expect(calls).toContain("/dashboard/ws_beta/api/settings/review-usage");
      expect(container.textContent).toContain("40.00 Credits");
      expect(container.querySelector('[data-slot="plan-usage-records"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("PlanHero actions name the active workspace in EN/ZH and plain members get read-only configuration", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const { win, cleanup } = installDom(`http://localhost${PATH}`);
      const realFetch = stubPageFetch();
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const manageLabel = (name: string) =>
        t(locale, "workspace.billingManageForWorkspace", { workspace: name });
      const manageButton = (name: string) =>
        [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === manageLabel(name));
      try {
        const memberships = [
          membership(),
          membership({ id: "ws_beta", slug: "beta", name: "Beta" }),
        ];
        await act(async () =>
          root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, locale, memberships } })),
        );
        await flush();
        expect(manageButton("Acme")).toBeDefined();
        expect(manageButton("Beta")).toBeUndefined();

        await act(async () => {
          win.history.pushState(null, "", "/dashboard/ws_beta/settings?tab=plan-usage");
          win.dispatchEvent(new win.Event("popstate"));
        });
        await flush();
        expect(manageButton("Beta")).toBeDefined();
        expect(manageButton("Acme")).toBeUndefined();
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      }

      const memberDom = installDom(`http://localhost${PATH}`);
      const memberFetch = stubPageFetch();
      const memberContainer = memberDom.win.document.createElement("div");
      memberDom.win.document.body.appendChild(memberContainer);
      const memberRoot = createRoot(memberContainer as unknown as Element);
      try {
        await act(async () =>
          memberRoot.render(
            createElement(WorkspaceSettingsPage, {
              boot: {
                ...boot,
                locale,
                memberships: [membership({ role: "member" })],
              },
            }),
          ),
        );
        await flush();
        const labels = [...memberContainer.querySelectorAll("button")].map((node) => node.textContent?.trim());
        expect(labels).not.toContain(manageLabel("Acme"));
        await click(
          memberDom.win,
          [...memberContainer.querySelectorAll('[role="tab"]')].find(
            (node) => node.textContent === t(locale, "workspace.tabConfiguration"),
          ) as unknown as DomElement,
        );
        expect(memberContainer.textContent).toContain(t(locale, "workspace.settingsOwnerOnly"));
      } finally {
        await act(async () => memberRoot.unmount());
        globalThis.fetch = memberFetch;
        memberDom.cleanup();
      }
    }
  });
});

// Dynamic import keeps pre-existing settings-tabs tests loadable before Task 2's module exists.
describe("WorkspaceSettingsPage Top-Up context sharing and legacy hash exclusion", () => {
  test("switching Plan & Usage <-> Billing tabs under WorkspaceBillingProvider shares one billing read", async () => {
    const { WorkspaceBillingProvider } = await import("../../src/spa/workspace-billing");
    for (const locale of ["en", "zh_CN"] as const) {
      const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings?tab=plan-usage");
      clearQueryCache();
      const activeBoot: SpaBoot = { ...boot, locale };
      (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = activeBoot;
      const calls: Array<{ url: string; method: string }> = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        calls.push({ url: `${url.pathname}${url.search}`, method: (init?.method ?? "GET").toUpperCase() });
        if (url.pathname.endsWith("/api/billing/catalog")) {
          return new Response(JSON.stringify({ checkoutOpen: true, plans: [], packs: [] }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/settings/review-usage")) {
          return new Response(
            JSON.stringify({
              month: "2026-12",
              sharedReviews: 2,
              ownReviews: 0,
              sharedBot: "available",
              plan: { id: "pro", name: "Pro" },
              usageBreakdown: { sharedCreditsMicros: 5_000_000, ownCreditsMicros: 0 },
              quota: null,
            }),
            { status: 200 },
          );
        }
        if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
          return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/billing")) {
          return new Response(
            JSON.stringify({
              workspaceId: "ws_acme",
              plan: { id: "pro", name: "Pro" },
              billingConfigured: true,
              subscription: {
                status: "active",
                paymentStatus: "current",
                currentPeriodStart: "2026-12-01T00:00:00.000Z",
                currentPeriodEnd: "2027-01-01T00:00:00.000Z",
                cancelAtPeriodEnd: false,
                graceUntil: null,
              },
              credits: { balanceMicros: 40_000_000, reservedMicros: 0, includedRemainingMicros: 40_000_000 },
              lowBalanceWarningPercent: 22,
              pendingFreeGrant: null,
              lots: [],
              ledger: [],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }) as typeof fetch;

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const labels = tabLabels(locale);
      const billingGets = () =>
        calls.filter((call) => call.method === "GET" && /\/api\/billing(\?|$)/.test(call.url)).length;

      try {
        await act(async () => {
          root.render(
            createElement(
              WorkspaceBillingProvider,
              { boot: activeBoot, workspaceRef: "ws_acme" },
              createElement(WorkspaceSettingsPage, { boot: activeBoot }),
            ),
          );
        });
        await flush();
        for (let i = 0; i < 8; i += 1) await act(async () => {});
        expect(billingGets()).toBe(1);

        const billingTab = pageTabs(container).find((tab) => tab.textContent?.trim() === labels.billing);
        expect(billingTab).toBeTruthy();
        await click(win, billingTab);
        await flush();
        for (let i = 0; i < 8; i += 1) await act(async () => {});
        expect(new URLSearchParams(win.location.search).get("tab")).toBe("billing");
        expect(billingTab!.getAttribute("aria-selected")).toBe("true");
        expect(billingGets()).toBe(1);

        const planTab = pageTabs(container).find((tab) => tab.textContent?.trim() === labels.planUsage);
        await click(win, planTab);
        await flush();
        expect(new URLSearchParams(win.location.search).get("tab")).toBe("plan-usage");
        expect(billingGets()).toBe(1);
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        clearQueryCache();
        cleanup();
      }
    }
  });

  for (const [search, hash] of [
    ["?tab=plan-usage", "#billing"],
    ["?tab=plan-usage", "#records"],
    ["?tab=billing", "#billing"],
    ["?tab=billing", "#records"],
  ] as const) {
    test(`legacy hash ${hash} on ${search} neither navigates nor renders #billing/#records anchors`, async () => {
      const page = await mountCanonicalSpy(search, { hash });
      try {
        expect(new URLSearchParams(page.win.location.search).get("tab")).toBe(search.slice("?tab=".length));
        expect(page.container.querySelector('a[href="#billing"], a[href="#records"]')).toBeNull();
        expect(page.win.location.hash).toBe(hash);
      } finally {
        await page.close();
      }
    });
  }
});
