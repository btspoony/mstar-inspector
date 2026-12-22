import { describe, expect, test } from "bun:test";
import { type Element as DomElement } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppsPage, appCreateBlockFor, canManageWorkspaceFor, loadApps } from "../../src/spa/pages/AppsPage";
import { BotsPage } from "../../src/spa/pages/BotsPage";
import { parseApps } from "../../src/spa/pages/data";
import { workspaceRefOf } from "../../src/spa/routes";
import { effectiveMembership } from "../../src/spa/workspace-memberships";
import { apiBase } from "../../src/spa/workspace-base";
import { installDom } from "./dom";

const boot: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "The Octocat",
  workspaceRef: "acme",
  canCreateApp: true,
  memberships: [
    { id: "ws_a", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" },
    { id: "ws_b", slug: "beta", name: "Beta", role: "member", plan: "Pro", planId: "pro" },
  ],
};

const CARD = {
  id: "app-1",
  github_app_id: 101,
  name: "Demo App",
  slug: "demo-app",
  avatar_url: null,
  description: null,
  owner_workspace_name: "Acme",
  owned: true,
  is_platform: false,
  installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
  pending_installations: [],
} as const;

async function readUnder(pathname: string): Promise<{ url: string; apps: string[] }> {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const workspace = url.split("/")[2];
    return new Response(
      JSON.stringify({
        viewer: { login: "octocat", role: "admin" },
        month_plan_rp: null,
        default_app: null,
        apps: [{ github_app_id: 1, github_slug: `${workspace}-app` }],
        available_apps: [CARD],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  try {
    const payload = await loadApps(apiBase(pathname));
    expect(calls).toHaveLength(1);
    return { url: calls[0]!, apps: (payload?.apps ?? []).map((app) => app.github_slug ?? "") };
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe("AppsPage list face — split payload leaves list links on the numeric App id", () => {
  test("list rows stay keyed by github_app_id; the settings split adds no list key", () => {
    const payload = parseApps({
      viewer: { login: "octocat", role: "admin" },
      month_plan_rp: null,
      default_app: null,
      apps: [{ github_app_id: 1001, github_slug: "acme-app" }],
      available_apps: [CARD],
    });
    expect(payload?.apps[0]?.github_app_id).toBe(1001);
    expect(payload?.available_apps[0]?.id).toBe("app-1");
  });
});

describe("AppsPage create eligibility — addressed workspace", () => {
  test("navigating from workspace A (owner) to workspace B (member) flips Create off", () => {
    const refA = workspaceRefOf("/dashboard/acme/apps");
    const refB = workspaceRefOf("/dashboard/beta/apps");
    expect(appCreateBlockFor(boot, refA)).toBeNull();
    expect(appCreateBlockFor(boot, refB)).toBe("role");
  });

  test("a membership matches the addressed ref on either identifier (id or slug)", () => {
    expect(appCreateBlockFor(boot, "ws_a")).toBeNull();
    expect(appCreateBlockFor(boot, "acme")).toBeNull();
    expect(appCreateBlockFor(boot, "ws_b")).toBe("role");
  });

  test("a ref no membership names keeps the boot snapshot (nothing better is known)", () => {
    expect(appCreateBlockFor(boot, "unknown")).toBeNull();
    expect(appCreateBlockFor({ ...boot, canCreateApp: false }, "unknown")).toBe("role");
  });

  test("no addressed workspace (the legacy mount) keeps the boot snapshot", () => {
    expect(appCreateBlockFor(boot, null)).toBeNull();
    expect(appCreateBlockFor({ ...boot, canCreateApp: false }, null)).toBe("role");
  });

  test("workspaceRequired disables creation only where no membership row answers", () => {
    // No ref, or a ref this login does not list: the deployment cannot say which
    // workspace an App would join.
    expect(appCreateBlockFor({ ...boot, workspaceRequired: true }, null)).toBe("workspace");
    expect(appCreateBlockFor({ ...boot, workspaceRequired: true }, "ghost")).toBe("workspace");
    // A ref the login DOES list is a real workspace, and its own row outranks
    // the stale document snapshot the shell booted with.
    expect(appCreateBlockFor({ ...boot, workspaceRequired: true }, "acme")).toBeNull();
  });

  test("the read follows the addressed workspace after the switch", async () => {
    expect(await readUnder("/dashboard/acme/apps")).toEqual({
      url: "/dashboard/acme/api/apps",
      apps: ["acme-app"],
    });
    expect(await readUnder("/dashboard/beta/apps")).toEqual({
      url: "/dashboard/beta/api/apps",
      apps: ["beta-app"],
    });
  });
});

const freeManagerBoot: SpaBoot = {
  ...boot,
  memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};
const proMemberBoot: SpaBoot = {
  ...boot,
  memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "member", plan: "Pro", planId: "pro" }],
};

/**
 * The real page's creation entry, as the lower section renders it: the manifest
 * form when the caller may create, the Upgrade notice when the plan blocks it,
 * the reason copy when the role or the addressed workspace does.
 */
async function readCreationEntry(shown: SpaBoot): Promise<{
  text: string;
  form: boolean;
  upgrade: boolean;
  reason: boolean;
  installAction: boolean;
  loaded: boolean;
}> {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        viewer: { login: "octocat", role: "admin" },
        month_plan_rp: null,
        default_app: null,
        apps: [],
        available_apps: [CARD],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => root.render(createElement(AppsPage, { boot: shown })));
    await act(async () => {});
    const text = win.document.body.textContent ?? "";
    return {
      text,
      form: win.document.querySelector('form[action="/dashboard/acme/manifest/start"]') !== null,
      upgrade: win.document.querySelector('[data-slot="upgrade-notice"]') !== null,
      reason: win.document.querySelector('[data-slot="create-unavailable"]') !== null,
      installAction: win.document.querySelector('[data-slot="app-card-continue"]') !== null,
      loaded: !text.includes(t("en", "common.loadFailed")),
    };
  } finally {
    globalThis.fetch = realFetch;
    await act(async () => root.unmount());
    cleanup();
  }
}

describe("effective membership resolution", () => {
  test("an explicit ref that matches nothing never borrows the boot workspace", () => {
    expect(effectiveMembership(boot, "ghost")).toBeUndefined();
    expect(effectiveMembership(freeManagerBoot, "ghost")).toBeUndefined();
  });

  test("a genuinely ref-less mount uses the boot's addressed workspace", () => {
    expect(effectiveMembership(boot, null)?.id).toBe("ws_a");
    expect(effectiveMembership({ ...boot, workspaceRef: undefined }, null)).toBeUndefined();
  });
});

describe("role-only management eligibility", () => {
  test("a Free manager may still create Review Bots and install Apps", () => {
    expect(canManageWorkspaceFor(freeManagerBoot, "acme")).toBe(true);
    // App creation itself stays plan-blocked.
    expect(appCreateBlockFor(freeManagerBoot, "acme")).toBe("plan");
  });

  test("a member is blocked on every plan", () => {
    expect(canManageWorkspaceFor(proMemberBoot, "acme")).toBe(false);
    expect(canManageWorkspaceFor(boot, "beta")).toBe(false);
  });

  test("an unresolved workspace disables management, like creation", () => {
    expect(canManageWorkspaceFor({ ...boot, workspaceRequired: true }, null)).toBe(false);
    expect(canManageWorkspaceFor({ ...boot, workspaceRequired: true }, "acme")).toBe(true);
  });
});

describe("AppsPage create eligibility — plan arm", () => {
  test("a Free manager is blocked by the plan, not by their role", () => {
    expect(appCreateBlockFor(freeManagerBoot, "acme")).toBe("plan");
  });

  test("a Free member is blocked by the role, not the plan", () => {
    const member: SpaBoot = {
      ...freeManagerBoot,
      memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    expect(appCreateBlockFor(member, "acme")).toBe("role");
  });

  test("a member on a Pro workspace reads the role reason; the owner there is unblocked", () => {
    expect(appCreateBlockFor(boot, "beta")).toBe("role");
    expect(appCreateBlockFor(boot, "acme")).toBeNull();
  });

  test("workspaceRequired answers only when no membership row can", () => {
    // No ref or an unmatched ref: the deployment cannot say which workspace an App would join.
    expect(appCreateBlockFor({ ...boot, workspaceRequired: true }, "ghost")).toBe("workspace");
    expect(appCreateBlockFor({ ...freeManagerBoot, workspaceRequired: true }, null)).toBe("workspace");
    // A resolved membership row outranks the document's stale snapshot.
    expect(appCreateBlockFor({ ...boot, workspaceRequired: true }, "acme")).toBeNull();
    expect(appCreateBlockFor({ ...freeManagerBoot, workspaceRequired: true }, "acme")).toBe("plan");
  });

  test("a Free manager's page offers the upgrade route and still lets them install", async () => {
    const entry = await readCreationEntry(freeManagerBoot);
    expect(entry.loaded).toBe(true);
    expect(entry.form).toBe(false);
    expect(entry.upgrade).toBe(true);
    // The single-line Pro upgrade prompt, and the one real way out of it.
    expect(entry.text).toContain(t("en", "apps.createdUpgradeNotice"));
    expect(entry.text).toContain("Pro");
    expect(entry.text).not.toContain("platform operator");
    expect(entry.text).not.toContain(t("en", "apps.createdEmpty"));
    expect(entry.text).not.toContain(t("en", "apps.createUnavailable.role"));
    // A Free manager still installs: the plan gates creation, not installation.
    expect(entry.installAction).toBe(true);
  });

  test("a member on a Pro workspace's page shows the role reason", async () => {
    const entry = await readCreationEntry(proMemberBoot);
    expect(entry.loaded).toBe(true);
    expect(entry.form).toBe(false);
    expect(entry.upgrade).toBe(false);
    expect(entry.reason).toBe(true);
    expect(entry.text).toContain(t("en", "apps.createUnavailable.role"));
    // Read-only discovery: no install action either.
    expect(entry.installAction).toBe(false);
  });

  test("an unresolved addressed workspace states the workspace reason", async () => {
    const entry = await readCreationEntry({ ...boot, workspaceRequired: true, memberships: [] });
    expect(entry.form).toBe(false);
    expect(entry.upgrade).toBe(false);
    expect(entry.reason).toBe(true);
    expect(entry.text).toContain(t("en", "apps.createUnavailable.workspace"));
  });

  test("a Free manager still reaches Create Bot on the Bots page", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ workspace_id: "acme", plan_monthly_rp: null, shared_bot_allowed: true, bots: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(BotsPage, { boot: freeManagerBoot })));
      await act(async () => {});
      const create = [...win.document.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "bots.create.open"),
      );
      expect(create).not.toBeUndefined();
      expect(create?.hasAttribute("disabled")).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("a member never reaches Create Bot", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ workspace_id: "acme", plan_monthly_rp: null, shared_bot_allowed: true, bots: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(BotsPage, { boot: proMemberBoot })));
      await act(async () => {});
      expect(
        [...win.document.querySelectorAll("button")].some(
          (node) => node.textContent === t("en", "bots.create.open"),
        ),
      ).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("AppsPage creation entry", () => {
  type Sent = { url: string; method: string; body: string };

  async function mountPage(show: SpaBoot = boot, owned = 0) {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const sent: Sent[] = [];
    const realFetch = globalThis.fetch;
    const rows = Array.from({ length: owned }, (_, index) => ({
      github_app_id: 1001 + index,
      github_slug: `acme-app-${index}`,
      github_name: null,
      github_avatar_url: null,
      status: "active",
      review_enabled: 1,
      created_by: "octocat",
      health: { latest: null, rejected24h: 0 },
    }));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      sent.push({ url, method, body: String(init?.body ?? "") });
      if (method === "POST") return new Response("ok", { status: 200 });
      return new Response(
        JSON.stringify({
          viewer: { login: "octocat", role: "admin" },
          month_plan_rp: null,
          default_app: null,
          apps: rows,
          available_apps: [CARD],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(AppsPage, { boot: show })));
    await act(async () => {});

    return {
      win,
      sent,
      form: (): DomElement | null =>
        win.document.querySelector('form[action="/dashboard/acme/manifest/start"]'),
      text: (): string => win.document.body.textContent ?? "",
      async cleanup() {
        globalThis.fetch = realFetch;
        await act(async () => root.unmount());
        cleanup();
      },
    };
  }

  test("the creation entry is the manifest flow — no repository-add path, no target post", async () => {
    const page = await mountPage(boot, 1);
    try {
      const form = page.form();
      expect(form).not.toBeNull();
      expect(form?.querySelector('button[type="submit"]')).not.toBeNull();
      // The retired targets.add primary is gone.
      expect(page.win.document.querySelector('a[href$="/repos"]')).toBeNull();
      expect(page.win.document.querySelector('[data-slot="create-target-form"]')).toBeNull();
      expect(page.win.document.querySelector("form[action$='/api/targets']")).toBeNull();
      // Rendering the entry writes nothing.
      expect(page.sent.filter((request) => request.method === "POST")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("the action renders with or without an owned App — the server owns the cap", async () => {
    for (const owned of [0, 3]) {
      const page = await mountPage(boot, owned);
      try {
        expect(page.form(), `owned=${owned}`).not.toBeNull();
        expect(page.text(), `owned=${owned}`).toContain(t("en", "apps.create"));
      } finally {
        await page.cleanup();
      }
    }
  });
});
