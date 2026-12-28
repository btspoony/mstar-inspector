import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { WorkspaceRole } from "../../src/spa/pages/data";
import { FLASH_STORAGE_KEY } from "../../src/spa/flash";
import {
  WorkspaceDeleteCard,
  deleteRefusal,
  deleteWorkspace,
} from "../../src/spa/pages/WorkspaceDeleteCard";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { installDom } from "./dom";

const card = (role: WorkspaceRole | null): string =>
  renderToStaticMarkup(
    createElement(WorkspaceDeleteCard, { locale: "en", role, workspaceName: "Acme" }),
  );

type Post = { url: string; method: string };

async function mountCard(respond: () => Response) {
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
  const posts: Post[] = [];
  const assigned: string[] = [];
  const realFetch = globalThis.fetch;
  const realAssign = win.location.assign.bind(win.location);
  const store = new Map<string, string>();
  const scope = globalThis as { sessionStorage?: Storage };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    posts.push({ url: String(input), method: init?.method ?? "GET" });
    return respond();
  }) as unknown as typeof fetch;
  win.location.assign = (url: string | URL) => {
    assigned.push(String(url));
  };
  scope.sessionStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  } as unknown as Storage;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () =>
    root.render(createElement(WorkspaceDeleteCard, { locale: "en", role: "owner", workspaceName: "Acme" })),
  );

  const button = (label: string, scope: Window | null): DomElement | undefined =>
    [...(scope ?? win).document.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    ) as DomElement | undefined;

  const openDialog = async () => {
    const trigger = button(t("en", "workspace.deleteButton"), null);
    await act(async () => {
      trigger?.dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as never,
      );
    });
    await act(async () => {});
  };

  const typeName = async (value: string) => {
    const input = win.document.querySelector("#workspace-delete-confirm") as DomElement | null;
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(input, value);
      input?.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
    });
  };

  const confirmButton = (): DomElement | undefined => {
    const dialog = win.document.querySelector('[role="dialog"]');
    return [...(dialog?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent?.trim() === t("en", "workspace.deleteButton"),
    ) as DomElement | undefined;
  };
  const confirmDisabled = (): boolean => (confirmButton() as unknown as { disabled?: boolean })?.disabled ?? false;

  const confirm = async () => {
    const target = confirmButton();
    await act(async () => {
      target?.dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as never,
      );
    });
    await act(async () => {});
  };

  return {
    win,
    scope,
    container,
    posts,
    assigned,
    dialog: () => win.document.querySelector('[role="dialog"]'),
    openDialog,
    typeName,
    confirmButton,
    confirmDisabled,
    confirm,
    async cleanup() {
      globalThis.fetch = realFetch;
      win.location.assign = realAssign;
      delete scope.sessionStorage;
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("workspace delete card", () => {
  test("the owner sees the heading, the description and a destructive-outline page trigger", () => {
    const html = card("owner");
    expect(html).toContain(t("en", "workspace.deleteHeading"));
    expect(html).toContain(t("en", "workspace.deleteDescription"));
    expect(html).toContain(t("en", "workspace.deleteButton"));
    const triggerTag = html.match(/<button[^>]*>/)?.[0] ?? "";
    expect(triggerTag).toContain('data-variant="destructive-outline"');
    expect(triggerTag).not.toContain('data-variant="destructive"');
  });

  test("admin, member and an unresolved role render no destructive control", () => {
    for (const role of ["admin", "member", null] as const) {
      expect(card(role), String(role)).toBe("");
    }
  });

  test("the dialog's confirm enables only for the typed workspace name (trimmed)", async () => {
    const surface = await mountCard(() => new Response("{}", { status: 200 }));
    try {
      expect(surface.dialog()).toBeNull();
      await surface.openDialog();
      expect(surface.dialog()).not.toBeNull();
      expect(surface.dialog()?.textContent).toContain(t("en", "workspace.deleteDialogTitle"));
      expect(surface.dialog()?.textContent).toContain(t("en", "workspace.deleteDialogBody"));
      expect(surface.confirmDisabled()).toBe(true);

      await surface.typeName("Acme Labs");
      expect(surface.confirmDisabled()).toBe(true);
      expect(surface.dialog()?.textContent).toContain(t("en", "workspace.deleteNameMismatch"));

      await surface.typeName("  Acme  ");
      expect(surface.confirmDisabled()).toBe(false);
      expect(surface.dialog()?.textContent).not.toContain(t("en", "workspace.deleteNameMismatch"));
      expect(surface.confirmButton()?.getAttribute("data-variant")).toBe("destructive");
      expect(surface.posts).toEqual([]);
    } finally {
      await surface.cleanup();
    }
  });

  test("confirm posts once, flashes the outcome and lands on /dashboard", async () => {
    const surface = await mountCard(
      () => new Response(JSON.stringify({ deleted: true, next: "/dashboard" }), { status: 200 }),
    );
    try {
      await surface.openDialog();
      await surface.typeName("Acme");
      await surface.confirm();

      expect(surface.posts).toEqual([
        { url: "/dashboard/ws_acme/api/workspace/delete", method: "POST" },
      ]);
      expect(surface.assigned).toEqual(["/dashboard"]);
      expect(surface.scope.sessionStorage?.getItem(FLASH_STORAGE_KEY)).toBe("workspaceDeleted");
    } finally {
      await surface.cleanup();
    }
  });

  test("an official-workspace 409 reads as its own refusal, not the generic retry", async () => {
    const surface = await mountCard(
      () => new Response(JSON.stringify({ error: "official_workspace" }), { status: 409 }),
    );
    try {
      await surface.openDialog();
      await surface.typeName("Acme");
      await surface.confirm();

      expect(surface.posts).toHaveLength(1);
      expect(surface.assigned).toEqual([]);
      expect(surface.dialog()).toBeNull();
      expect(surface.container.textContent).toContain(t("en", "workspace.deleteOfficial"));
      expect(surface.container.textContent).not.toContain(t("en", "workspace.deleteFailed"));
    } finally {
      await surface.cleanup();
    }
  });

  test("a 403 retires the entry: no button, the owner-only reason, no second attempt", async () => {
    const surface = await mountCard(() => new Response("Only the workspace owner can delete it.", { status: 403 }));
    try {
      await surface.openDialog();
      await surface.typeName("Acme");
      await surface.confirm();

      expect(surface.assigned).toEqual([]);
      expect(surface.dialog()).toBeNull();
      expect(surface.container.textContent).toContain(t("en", "workspace.deleteNotOwner"));
      const buttons = [...surface.container.querySelectorAll("button")].map((node) => node.textContent?.trim());
      expect(buttons).not.toContain(t("en", "workspace.deleteButton"));
      expect(surface.posts).toHaveLength(1);
    } finally {
      await surface.cleanup();
    }
  });

  test("a 404 delete leaves for the dashboard with the one-shot unavailable flash", async () => {
    const surface = await mountCard(() => new Response("", { status: 404 }));
    try {
      await surface.openDialog();
      await surface.typeName("Acme");
      await surface.confirm();

      expect(surface.posts).toEqual([
        { url: "/dashboard/ws_acme/api/workspace/delete", method: "POST" },
      ]);
      expect(surface.assigned).toEqual(["/dashboard"]);
      expect(surface.scope.sessionStorage?.getItem(FLASH_STORAGE_KEY)).toBe("workspaceUnavailable");
    } finally {
      await surface.cleanup();
    }
  });
});

describe("delete write and refusal mapping", () => {
  const withFetch = async (respond: () => Response, run: () => Promise<void>) => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
    const posts: Post[] = [];
    const assigned: string[] = [];
    const realFetch = globalThis.fetch;
    const realAssign = win.location.assign.bind(win.location);
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      posts.push({ url: String(input), method: init?.method ?? "GET" });
      return respond();
    }) as unknown as typeof fetch;
    win.location.assign = (url: string | URL) => {
      assigned.push(String(url));
    };
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
      win.location.assign = realAssign;
      cleanup();
    }
    return { win, posts, assigned };
  };

  test("deleteWorkspace posts once to the workspace route and parses the refusal body", async () => {
    const refused = await withFetch(
      () => new Response(JSON.stringify({ error: "official_workspace" }), { status: 409 }),
      async () => {
        expect(await deleteWorkspace("/dashboard/acme")).toEqual({
          status: 409,
          error: "official_workspace",
        });
      },
    );
    expect(refused.posts).toEqual([{ url: "/dashboard/acme/api/workspace/delete", method: "POST" }]);
    expect(refused.assigned).toEqual([]);

    const removed = await withFetch(
      () => new Response(JSON.stringify({ deleted: true }), { status: 200 }),
      async () => {
        expect(await deleteWorkspace("/dashboard/acme")).toEqual({ status: 200, error: null });
      },
    );
    expect(removed.posts).toHaveLength(1);
    expect(removed.assigned).toEqual(["/dashboard"]);
  });

  test("deleteRefusal maps 403, 404, the official 409 and everything else", () => {
    expect(deleteRefusal({ status: 403, error: null })).toEqual({
      next: "retire",
      kind: "warn",
      key: "workspace.deleteNotOwner",
    });
    expect(deleteRefusal({ status: 404, error: null })).toEqual({ next: "leave" });
    expect(deleteRefusal({ status: 409, error: "official_workspace" })).toEqual({
      next: "stay",
      kind: "warn",
      key: "workspace.deleteOfficial",
    });
    expect(deleteRefusal({ status: 409, error: "something_else" })).toEqual({
      next: "stay",
      kind: "error",
      key: "workspace.deleteFailed",
    });
    expect(deleteRefusal({ status: 500, error: null })).toEqual({
      next: "stay",
      kind: "error",
      key: "workspace.deleteFailed",
    });
  });

  test("the dictionaries carry the delete copy in both locales", () => {
    expect(t("en", "workspace.deleteDialogTitle")).toBe("Delete this workspace?");
    expect(t("en", "workspace.deleteDialogBody")).toBe(
      "This cannot be undone. Members will lose access, pending invites will be cancelled, and Apps in this workspace will no longer be reviewed. A review that has already started is not cancelled.",
    );
    expect(t("en", "workspace.deleteNameLabel", { name: "Acme" })).toContain("Acme");
    expect(t("en", "workspace.deleteOwnerOnly")).toBe("Only the workspace owner can delete this workspace.");
    expect(t("zh_CN", "workspace.deleteOwnerOnly")).toBe("只有工作区所有者可以删除此工作区。");
    expect(t("en", "workspace.deleteOfficial")).toBe(
      "This is the platform's official workspace — it holds the shared App, so it cannot be deleted. Ask a platform operator to move the designation first.",
    );
    expect(t("zh_CN", "workspace.deleteOfficial")).toBe(
      "这是平台的官方工作区——它承载共享 App，因此无法删除。请先联系平台运维转移该指定。",
    );
    expect(t("en", "nav.newWorkspaceBlockedFreeSlot")).toContain("workspace settings (Configuration tab)");
    expect(t("zh_CN", "nav.newWorkspaceBlockedFreeSlot")).toContain("工作区设置");
  });
});

describe("workspace settings configuration tab", () => {
  /** Mount the settings page and activate its configuration face. */
  async function renderSettings(role: "owner" | "admin" | "member") {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const usage = url.endsWith("/api/settings/review-usage");
      return new Response(
        JSON.stringify(
          usage
            ? {
                month: "2026-11",
                sharedReviews: 0,
                ownReviews: 0,
                sharedBot: "available",
                plan: { id: "free", name: "Free" },
                usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
              }
            : { grants: [] },
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(
        createElement(WorkspaceSettingsPage, {
          boot: {
            locale: "en",
            login: "dana",
            name: "Dana",
            workspaceRef: "ws_acme",
            memberships: [
              { id: "ws_acme", slug: "acme", name: "Acme", role, plan: "Free", planId: "free" },
            ],
          },
        }),
      ),
    );
    const tab = [...win.document.querySelectorAll('[role="tab"]')].find(
      (node) => node.textContent === t("en", "workspace.tabConfiguration"),
    );
    const pointer = (type: string) => new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
    const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
    await act(async () => {
      if (tab === undefined) return;
      const dispatch = tab.dispatchEvent.bind(tab) as unknown as (event: unknown) => unknown;
      for (const event of [
        pointer("pointerdown"),
        mouse("mousedown"),
        pointer("pointerup"),
        mouse("mouseup"),
        mouse("click"),
      ]) {
        dispatch(event);
      }
    });
    await act(async () => {});
    return {
      text: container.textContent ?? "",
      container,
      async close() {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("the owner gets the delete card; an admin gets the owner-only line and no control", async () => {
    const owner = await renderSettings("owner");
    try {
      expect(owner.text).toContain(t("en", "workspace.deleteHeading"));
      expect(owner.text).toContain(t("en", "workspace.deleteButton"));
      expect(owner.text).not.toContain(t("en", "workspace.deleteOwnerOnly"));
      expect(owner.text).toContain(t("en", "workspace.nameHeading"));
      expect(owner.text).not.toContain(t("en", "workspace.defaultPolicyHeading"));
      expect(owner.text).not.toContain("Review concurrency");
      expect(owner.text).not.toContain("Review gate default");
      expect(owner.text).not.toContain("Multi-push strategy");
      const rows = owner.container.querySelector('[data-slot="workspace-configuration-rows"]');
      const danger = owner.container.querySelector('[data-slot="workspace-danger-zone"]');
      expect(rows).not.toBeNull();
      expect(danger).not.toBeNull();
      if (rows === null || danger === null) throw new Error("configuration sections missing");
      expect(rows.contains(danger)).toBe(false);
    } finally {
      await owner.close();
    }

    const admin = await renderSettings("admin");
    try {
      expect(admin.text).not.toContain(t("en", "workspace.deleteButton"));
      expect(admin.text).toContain(t("en", "workspace.deleteOwnerOnly"));
      expect(admin.text).not.toContain(t("en", "workspace.defaultPolicyHeading"));
      expect(admin.text).not.toContain(t("en", "workspace.nameHeading"));
    } finally {
      await admin.close();
    }

    const member = await renderSettings("member");
    try {
      expect(member.text).not.toContain(t("en", "workspace.deleteButton"));
      expect(member.text).not.toContain(t("en", "workspace.deleteOwnerOnly"));
      expect(member.text).toContain(t("en", "workspace.settingsOwnerOnly"));
    } finally {
      await member.close();
    }
  });
});
