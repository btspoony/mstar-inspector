import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { installDom } from "./dom";

const boot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "self-hosted",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const PATH = "/dashboard/ws_acme/settings";

const USAGE = {
  month: "2026-11",
  sharedReviews: 0,
  ownReviews: 2,
  sharedBot: "available",
  plan: { id: "free", name: "Free" },
  usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
};

type Call = { url: string; method: string; body: string };

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(
  handler?: (call: Call) => Response | Promise<Response | undefined> | undefined,
): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    const handled = await handler?.(call);
    if (handled !== undefined) return handled;
    if (call.url.endsWith("/api/settings/review-usage")) return json(USAGE);
    if (call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "GET") {
      return json({ mode: "ignore", allowlist: [] });
    }
    if (call.url.endsWith("/api/settings/rerun-badge") && call.method === "GET") {
      return json({ suppressPublicRepoBadge: false });
    }
    if (call.method === "PUT") return json({ name: "Acme Labs" });
    return json({ grants: [] });
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  await act(async () => {
    if (!node) return;
    node.dispatchEvent(pointer("pointerdown") as unknown as Event);
    node.dispatchEvent(mouse("mousedown") as unknown as Event);
    node.dispatchEvent(pointer("pointerup") as unknown as Event);
    node.dispatchEvent(mouse("mouseup") as unknown as Event);
    node.dispatchEvent(mouse("click") as unknown as Event);
  });
  await act(async () => {});
}

async function type(win: Window, input: HTMLInputElement | null, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(input, value);
    input?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
}

async function submit(win: Window, form: Element | null): Promise<void> {
  await act(async () => {
    form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await act(async () => {});
}

async function openConfiguration(win: Window, container: Element): Promise<void> {
  const tab = [...container.querySelectorAll('[role="tab"]')].find(
    (node) =>
      node.textContent === t("en", "workspace.tabConfiguration") ||
      node.textContent === t("zh_CN", "workspace.tabConfiguration"),
  );
  await click(win, tab);
}

const button = (container: Element, label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);

const nameInput = (container: Element): HTMLInputElement | null =>
  container.querySelector("#workspace-name") as unknown as HTMLInputElement | null;

async function mountPage(options: {
  locale?: SpaBoot["locale"];
  memberships?: NonNullable<SpaBoot["memberships"]>;
  withLayout?: boolean;
} = {}) {
  const { locale = "en", memberships = boot.memberships, withLayout = false } = options;
  const activeBoot: SpaBoot = { ...boot, locale, memberships };
  const { win, cleanup } = installDom(`http://localhost${PATH}`);
  const raw = win.document.createElement("div");
  win.document.body.appendChild(raw);
  const container = raw as unknown as Element;
  const root = createRoot(raw as unknown as Element);
  await act(async () =>
    root.render(
      withLayout
        ? createElement(Layout, {
            boot: activeBoot,
            pathname: PATH,
            flash: null,
            children: createElement(WorkspaceSettingsPage, { boot: activeBoot }),
          })
        : createElement(WorkspaceSettingsPage, { boot: activeBoot }),
    ),
  );
  await flush();
  return {
    win,
    container,
    async close() {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("workspace configuration", () => {
  test("owner edits the name inline, saves the trimmed value, updates the switcher and announces success", async () => {
    const replaces: unknown[][] = [];
    const pushes: unknown[][] = [];
    const fetchStub = stubFetch((call) =>
      call.method === "PUT" && call.body === JSON.stringify({ name: "Acme Labs" })
        ? json({ name: "Acme Labs" })
        : undefined,
    );
    const page = await mountPage({ withLayout: true });
    (page.win.history as unknown as Record<string, unknown>).replaceState = (...args: unknown[]) => {
      replaces.push(args);
    };
    (page.win.history as unknown as Record<string, unknown>).pushState = (...args: unknown[]) => {
      pushes.push(args);
    };
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      replaces.length = 0;
      pushes.length = 0;

      expect(container.textContent).toContain(t("en", "workspace.nameHeading"));
      expect(t("en", "workspace.nameDescription")).toBe("Changing it does not change the workspace URL.");
      expect(container.textContent).toContain("does not change the workspace URL");
      expect(container.textContent).not.toContain("Shown in the workspace switcher");
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme");
      expect(nameInput(container)).toBeNull();
      expect(button(container, t("en", "common.edit"))).toBeDefined();

      await click(win, button(container, t("en", "common.edit")));
      const input = nameInput(container);
      expect(input?.value).toBe("Acme");
      expect(button(container, t("en", "common.save"))?.disabled).toBe(true);

      await type(win, input, "  Acme Labs  ");
      expect(button(container, t("en", "common.save"))?.disabled).toBe(false);
      await submit(win, input?.closest("form") ?? null);

      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        {
          url: "/dashboard/ws_acme/api/settings/name",
          method: "PUT",
          body: JSON.stringify({ name: "Acme Labs" }),
        },
      ]);
      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme Labs");
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme Labs");
      expect(nameInput(container)).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe(t("en", "workspace.nameSaved"));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(win.location.pathname).toBe(PATH);
      expect(replaces).toEqual([]);
      expect(pushes).toEqual([]);
      // The shell's pulse reads once for the workspace and is unaffected by the rename write.
      expect(
        fetchStub.calls.filter((call) => call.url.endsWith("/api/pull-requests")).map((call) => call.url),
      ).toEqual(["/dashboard/ws_acme/api/pull-requests"]);
      expect(
        fetchStub.calls
          .filter(
            (call) =>
              !call.url.endsWith("/api/support/grants") && !call.url.endsWith("/api/pull-requests"),
          )
          .map((call) => `${call.method} ${call.url}`),
      ).toEqual([
        "GET /dashboard/ws_acme/api/settings/review-usage",
        "GET /dashboard/ws_acme/api/settings/bot-pr-policy",
        "GET /dashboard/ws_acme/api/settings/rerun-badge",
        "PUT /dashboard/ws_acme/api/settings/name",
      ]);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("cancel restores the stored name without writing", async () => {
    const fetchStub = stubFetch();
    const page = await mountPage();
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      await click(win, button(container, t("en", "common.edit")));
      await type(win, nameInput(container), "Temporary");
      await click(win, button(container, t("en", "common.cancel")));
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme");
      expect(nameInput(container)).toBeNull();
      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([]);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("a refused rename keeps the edit open with dictionary copy, then a corrected retry succeeds", async () => {
    let refuse = true;
    const fetchStub = stubFetch((call) =>
      call.method === "PUT"
        ? refuse
          ? json(
              {
                key: "workspace.nameTooLong",
                params: { max: 80 },
                message: "server prose that must not render",
              },
              400,
            )
          : json({ name: "Acme Labs" })
        : undefined,
    );
    const page = await mountPage({ withLayout: true });
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      await click(win, button(container, t("en", "common.edit")));
      await type(win, nameInput(container), "Taken Name");
      await submit(win, nameInput(container)?.closest("form") ?? null);

      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme");
      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).not.toContain("Taken Name");
      expect(nameInput(container)?.value).toBe("Taken Name");
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.nameTooLong", { max: 80 }),
      );
      expect(container.textContent).not.toContain("server prose that must not render");
      expect(win.location.pathname).toBe(PATH);

      refuse = false;
      await type(win, nameInput(container), "Acme Labs");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      await submit(win, nameInput(container)?.closest("form") ?? null);

      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe(t("en", "workspace.nameSaved"));
      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme Labs");
      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toHaveLength(2);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("a 409 name conflict enters the conflict state with localized copy, keeps the draft and retries", async () => {
    let conflict = true;
    const conflictResponse = Promise.withResolvers<Response>();
    const fetchStub = stubFetch((call) =>
      call.method === "PUT"
        ? conflict
          ? conflictResponse.promise
          : json({ name: "Acme Labs" })
        : undefined,
    );
    const page = await mountPage({ withLayout: true });
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      await click(win, button(container, t("en", "common.edit")));
      await type(win, nameInput(container), "Atlas");
      await submit(win, nameInput(container)?.closest("form") ?? null);

       expect(nameInput(container)?.disabled).toBe(true);
       await act(async () => {
         conflictResponse.resolve(json({ error: "workspace_name_conflict" }, 409));
       });

       const row = container.querySelector('[data-setting="workspace-name"]');
       expect(row?.getAttribute("data-state")).toBe("conflict");
      expect(nameInput(container)?.disabled).toBe(false);
      expect(win.document.activeElement as unknown).toBe(nameInput(container));
      expect(nameInput(container)?.value).toBe("Atlas");
      expect(nameInput(container)?.getAttribute("aria-invalid")).toBe("true");
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.nameConflict"),
      );
      expect(t("zh_CN", "workspace.nameConflict")).toBe("该名称已被使用，请换一个名称。");
      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme");
      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).not.toContain("Atlas");

      conflict = false;
      await type(win, nameInput(container), "Acme Labs");
      await submit(win, nameInput(container)?.closest("form") ?? null);
      expect(row?.getAttribute("data-state")).toBe("view");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe(t("en", "workspace.nameSaved"));
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("a network failure surfaces the dictionary's nameFailed copy and keeps the draft", async () => {
    const failure = Promise.withResolvers<Response>();
    const fetchStub = stubFetch((call) =>
      call.method === "PUT" ? failure.promise : undefined,
    );
    const page = await mountPage();
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      await click(win, button(container, t("en", "common.edit")));
      await type(win, nameInput(container), "Acme Labs");
      await submit(win, nameInput(container)?.closest("form") ?? null);
      expect(nameInput(container)?.disabled).toBe(true);
      await act(async () => {
        failure.reject(new Error("offline"));
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("en", "workspace.nameFailed"));
      expect(nameInput(container)?.disabled).toBe(false);
      expect(nameInput(container)?.value).toBe("Acme Labs");
      expect(win.document.activeElement as unknown).toBe(nameInput(container));
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("zh-CN renders the inline edit with common 修改/取消/保存 labels and no verb+noun save label", async () => {
    const fetchStub = stubFetch();
    const page = await mountPage({ locale: "zh_CN" });
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      const text = container.textContent ?? "";
      expect(text).toContain(t("zh_CN", "workspace.nameHeading"));
      expect(text).toContain(t("zh_CN", "workspace.defaultPolicyHeading"));
      expect(text).not.toContain("保存名称");
      expect(text).not.toContain("审查门禁默认值");
      expect(text).not.toContain("审查并发");
      expect(text).not.toContain("多推策略");
      expect(text).not.toContain("连推防抖");
      await click(win, button(container, "修改"));
      expect(nameInput(container)?.value).toBe("Acme");
      expect(button(container, "取消")).toBeDefined();
      expect(button(container, "保存")).toBeDefined();
      expect(container.textContent).not.toContain("保存名称");
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("the read-only default-policy row links to workspace-scoped all-repositories settings and legacy cards are gone", async () => {
    const fetchStub = stubFetch();
    const page = await mountPage();
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      const policy = container.querySelector('[data-setting="workspace-default-policy"]');
      expect(policy).not.toBeNull();
      expect(policy?.textContent).toContain(t("en", "workspace.defaultPolicyHeading"));
      expect(policy?.textContent).toContain(t("en", "workspace.defaultPolicyDescription"));
      expect(policy?.textContent).toContain(t("en", "targets.allRepositories"));
      const link = policy?.querySelector("a");
      expect(link?.getAttribute("href")).toBe("/dashboard/ws_acme/repos/all?tab=settings");
      expect(link?.textContent).toBe(t("en", "workspace.defaultPolicyLink"));
      expect(policy?.querySelector("input")).toBeNull();
      expect(button(policy as Element, t("en", "common.edit"))).toBeUndefined();

      const text = container.textContent ?? "";
      for (const legacy of [
        "Review concurrency",
        "Review gate default",
        "Multi-push strategy",
        "Rapid push debounce",
      ]) {
        expect(text).not.toContain(legacy);
      }
      for (const id of [
        "workspace-concurrency",
        "workspace-check-min-score",
        "workspace-multi-push-strategy",
        "workspace-rapid-push-debounce",
      ]) {
        expect(container.querySelector(`#${id}`)).toBeNull();
      }
      expect(
        fetchStub.calls.some((call) =>
          /api\/settings\/(concurrency|multi-push|check-min-score)/.test(call.url),
        ),
      ).toBe(false);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("owner sees a separate danger zone; admin sees the policy row and owner-only delete line; member sees the refusal", async () => {
    const ownerFetch = stubFetch();
    const owner = await mountPage();
    try {
      await openConfiguration(owner.win, owner.container);
      const rows = owner.container.querySelector('[data-slot="workspace-configuration-rows"]');
      const danger = owner.container.querySelector('[data-slot="workspace-danger-zone"]');
      expect(rows).not.toBeNull();
      expect(danger).not.toBeNull();
      expect(rows?.contains(danger as unknown as Node)).toBe(false);
      expect(danger?.textContent).toContain(t("en", "workspace.deleteHeading"));
      expect(danger?.textContent).toContain(t("en", "workspace.deleteButton"));
      expect(rows?.textContent).toContain(t("en", "workspace.nameHeading"));
      expect(rows?.textContent).toContain(t("en", "workspace.defaultPolicyHeading"));
    } finally {
      await owner.close();
      ownerFetch.restore();
    }

    const adminFetch = stubFetch();
    const admin = await mountPage({
      memberships: [{ ...boot.memberships![0]!, role: "admin" }],
    });
    try {
      await openConfiguration(admin.win, admin.container);
      const text = admin.container.textContent ?? "";
      expect(text).toContain(t("en", "workspace.defaultPolicyHeading"));
      expect(text).toContain(t("en", "workspace.deleteOwnerOnly"));
      expect(text).not.toContain(t("en", "workspace.nameHeading"));
      expect(nameInput(admin.container)).toBeNull();
      expect(admin.container.querySelector('[data-setting="workspace-name"]')).toBeNull();
      expect(button(admin.container, t("en", "workspace.deleteButton"))).toBeUndefined();
    } finally {
      await admin.close();
      adminFetch.restore();
    }

    const memberFetch = stubFetch();
    const member = await mountPage({
      memberships: [{ ...boot.memberships![0]!, role: "member" }],
    });
    try {
      await openConfiguration(member.win, member.container);
      const text = member.container.textContent ?? "";
      expect(text).toContain(t("en", "workspace.settingsOwnerOnly"));
      expect(text).not.toContain(t("en", "workspace.defaultPolicyHeading"));
      expect(text).not.toContain(t("en", "workspace.nameHeading"));
      expect(button(member.container, t("en", "workspace.deleteButton"))).toBeUndefined();
    } finally {
      await member.close();
      memberFetch.restore();
    }
  });

  test("switching the workspace reloads the name row and the save lands on the new workspace URL", async () => {
    const fetchStub = stubFetch();
    const page = await mountPage({
      memberships: [
        ...(boot.memberships ?? []),
        { id: "ws_beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
      ],
    });
    try {
      const { container, win } = page;
      await openConfiguration(win, container);
      expect(container.querySelector('[data-slot="settings-row-value"]')?.textContent).toBe("Acme");
      await click(win, button(container, t("en", "common.edit")));
      await type(win, nameInput(container), "Acme Draft");
      expect(nameInput(container)?.value).toBe("Acme Draft");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/ws_beta/settings?tab=configuration");
        win.dispatchEvent(new win.Event("popstate") as never);
      });
      await flush();

      expect(nameInput(container)).toBeNull();
      const values = [...container.querySelectorAll('[data-slot="settings-row-value"]')].map(
        (node) => node.textContent,
      );
      expect(values).toContain("Beta");
      await click(win, button(container, t("en", "common.edit")));
      await type(win, nameInput(container), "Beta Labs");
      await submit(win, nameInput(container)?.closest("form") ?? null);

      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        {
          url: "/dashboard/ws_beta/api/settings/name",
          method: "PUT",
          body: JSON.stringify({ name: "Beta Labs" }),
        },
      ]);
      expect(container.querySelector('[role="status"]')?.textContent).toBe(t("en", "workspace.nameSaved"));
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });
});
