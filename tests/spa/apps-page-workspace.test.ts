import { describe, expect, test } from "bun:test";
import { type Element as DomElement } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { AppsPage, appCreateBlockFor, canCreateAppFor, canManageWorkspaceFor, loadApps } from "../../src/spa/pages/AppsPage";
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
    });
    expect(payload?.apps[0]?.github_app_id).toBe(1001);
  });
});

describe("AppsPage create eligibility — addressed workspace", () => {
  test("navigating from workspace A (owner) to workspace B (member) flips Create off", () => {
    const refA = workspaceRefOf("/dashboard/acme/apps");
    const refB = workspaceRefOf("/dashboard/beta/apps");
    expect(canCreateAppFor(boot, refA)).toBe(true);
    expect(canCreateAppFor(boot, refB)).toBe(false);
  });

  test("a membership matches the addressed ref on either identifier (id or slug)", () => {
    expect(canCreateAppFor(boot, "ws_a")).toBe(true);
    expect(canCreateAppFor(boot, "acme")).toBe(true);
    expect(canCreateAppFor(boot, "ws_b")).toBe(false);
  });

  test("a ref no membership names keeps the boot snapshot (nothing better is known)", () => {
    expect(canCreateAppFor(boot, "unknown")).toBe(true);
    expect(canCreateAppFor({ ...boot, canCreateApp: false }, "unknown")).toBe(false);
  });

  test("no addressed workspace (the legacy mount) keeps the boot snapshot", () => {
    expect(canCreateAppFor(boot, null)).toBe(true);
    expect(canCreateAppFor({ ...boot, canCreateApp: false }, null)).toBe(false);
  });

  test("workspaceRequired disables creation only where no membership row answers", () => {
    // No ref, or a ref this login does not list: the deployment cannot say which
    // workspace an App would join.
    expect(canCreateAppFor({ ...boot, workspaceRequired: true }, null)).toBe(false);
    expect(canCreateAppFor({ ...boot, workspaceRequired: true }, "ghost")).toBe(false);
    // A ref the login DOES list is a real workspace, and its own row outranks
    // the stale document snapshot the shell booted with.
    expect(canCreateAppFor({ ...boot, workspaceRequired: true }, "acme")).toBe(true);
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

/** The real page's create gate: the reason copy it renders and the trigger's own state. */
async function readCreateGate(
  shown: SpaBoot,
): Promise<{ text: string; disabled: boolean; label: string; loaded: boolean }> {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ viewer: { login: "octocat", role: "admin" }, month_plan_rp: null, default_app: null, apps: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => root.render(createElement(AppsPage, { boot: shown })));
    await act(async () => {});
    const trigger = win.document.querySelector('[data-slot="create-app-chooser"] button');
    const text = win.document.body.textContent ?? "";
    return {
      text,
      disabled: trigger?.hasAttribute("disabled") ?? false,
      label: trigger?.textContent ?? "",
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
  test("a Free manager may still create Review Bots and browse shared Apps", () => {
    expect(canManageWorkspaceFor(freeManagerBoot, "acme")).toBe(true);
    // App creation itself stays plan-blocked.
    expect(canCreateAppFor(freeManagerBoot, "acme")).toBe(false);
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
    expect(canCreateAppFor(freeManagerBoot, "acme")).toBe(false);
  });

  test("a Free member is blocked by the role, not the plan", () => {
    const member: SpaBoot = {
      ...freeManagerBoot,
      memberships: [{ id: "ws_a", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
    };
    expect(appCreateBlockFor(member, "acme")).toBe("role");
    expect(canCreateAppFor(member, "acme")).toBe(false);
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

  test("a Free manager's page states the plan rule and still offers shared browsing", async () => {
    const gate = await readCreateGate(freeManagerBoot);
    expect(gate.loaded).toBe(true);
    expect(gate.text).toContain(t("en", "apps.createUnavailable.plan"));
    expect(gate.text).not.toContain(t("en", "apps.createUnavailable.role"));
    // The trigger is the browse entry point, not App creation: it stays live.
    expect(gate.disabled).toBe(false);
    expect(gate.label).toBe(t("en", "apps.installed.browseShared"));
  });

  test("a member on a Pro workspace's page shows the role reason", async () => {
    const gate = await readCreateGate(proMemberBoot);
    expect(gate.loaded).toBe(true);
    expect(gate.text).toContain(t("en", "apps.createUnavailable.role"));
    expect(gate.text).not.toContain(t("en", "apps.createUnavailable.plan"));
    expect(gate.disabled).toBe(true);
  });

  test("a Free manager still reaches Create Bot on the Bots page", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ workspace_id: "acme", plan_monthly_rp: null, bots: [] }),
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
        JSON.stringify({ workspace_id: "acme", plan_monthly_rp: null, bots: [] }),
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

describe("AppsPage create dialog", () => {
  // F9: the chooser's ONE source is `shared_apps` — scope-filtered GitHub Apps,
  // never a same-id bot row.
  const SHARED = {
    id: "app-platform",
    github_slug: "platform-app",
    name: "Platform App",
    github_description: "Platform review app",
    owner_workspace_id: "ws-platform",
    owner_workspace_name: "Platform",
    capability: "Platform bot: anthropic/claude",
    target_count: 0,
  };

  type Sent = { url: string; method: string; body: string };

  async function mountPage(pathname: string, sharedBots: unknown, shown: SpaBoot = boot) {
    const { win, cleanup } = installDom(`http://localhost${pathname}`);
    const sent: Sent[] = [];
    const realFetch = globalThis.fetch;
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
          apps: [
            {
              github_app_id: 1001,
              github_slug: "acme-app",
              github_name: null,
              github_avatar_url: null,
              status: "active",
              review_enabled: 1,
              created_by: "octocat",
              health: { latest: null, rejected24h: 0 },
            },
          ],
          shared_apps: sharedBots,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(AppsPage, { boot: shown })));
    await act(async () => {});

    const drain = async (run: () => void): Promise<void> => {
      await act(async () => run());
      await act(async () => {});
    };
    const click = (node: DomElement | null) =>
      drain(() => {
        node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
    const dialog = (): DomElement | null => win.document.querySelector('[role="dialog"]');

    return {
      win,
      sent,
      dialog,
      async open(label = t("en", "apps.create")) {
        const trigger =
          [...win.document.querySelectorAll("button")].find(
            (node) => node.textContent === label,
          ) ?? null;
        await click(trigger);
      },
      async cleanup() {
        globalThis.fetch = realFetch;
        await act(async () => root.unmount());
        cleanup();
      },
    };
  }

  test("the dialog's primary action is the manifest flow — no repository-add path, no target post", async () => {
    const page = await mountPage("/dashboard/acme/apps", [SHARED]);
    try {
      await page.open();
      expect(page.dialog()).not.toBeNull();
      expect(page.dialog()?.querySelector('form[action="/dashboard/acme/manifest/start"]')).not.toBeNull();
      // The retired targets.add primary is gone.
      expect(page.dialog()?.querySelector('a[href$="/repos"]')).toBeNull();
      expect(page.dialog()?.querySelector('[data-slot="create-target-form"]')).toBeNull();
      expect(page.dialog()?.querySelector("form[action$='/api/targets']")).toBeNull();
      const cards = page.dialog()?.querySelector('[data-slot="shared-apps"]');
      expect(cards?.textContent).toContain("Platform App");
      // The card is the APP's own face: description, owner and the mounted
      // bot's capability.
      expect(cards?.textContent).toContain("Platform review app");
      expect(cards?.textContent).toContain("Platform");
      expect(cards?.textContent).toContain("anthropic/claude");
      expect(page.sent.filter((request) => request.method === "POST")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });

  test("the manifest flow renders even with no shared Apps to browse", async () => {
    const page = await mountPage("/dashboard/acme/apps", []);
    try {
      await page.open();
      expect(page.dialog()?.querySelector('form[action="/dashboard/acme/manifest/start"]')).not.toBeNull();
      expect(page.dialog()?.textContent).toContain(t("en", "apps.createDialog.noSharedBots"));
    } finally {
      await page.cleanup();
    }
  });

  test("a Free manager opens the shared catalog without the manifest action", async () => {
    const page = await mountPage("/dashboard/acme/apps", [SHARED], freeManagerBoot);
    try {
      await page.open(t("en", "apps.installed.browseShared"));
      expect(page.dialog()).not.toBeNull();
      // No App creation on Free: the dialog states the plan rule instead.
      expect(page.dialog()?.querySelector('form[action$="/manifest/start"]')).toBeNull();
      expect(page.dialog()?.textContent).toContain(t("en", "apps.createUnavailable.plan"));
      const cards = page.dialog()?.querySelector('[data-slot="shared-apps"]');
      expect(cards?.textContent).toContain("Platform App");
      expect(page.sent.filter((request) => request.method === "POST")).toHaveLength(0);
    } finally {
      await page.cleanup();
    }
  });
});
