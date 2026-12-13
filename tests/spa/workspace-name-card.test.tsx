import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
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

type Call = { url: string; method: string; body: string };

type FixtureWindow = ReturnType<typeof installDom>["win"];

/** Activate the configuration face the page mounts on first visit. */
async function openConfiguration(win: FixtureWindow, scope: ParentNode): Promise<void> {
  const tab = [...scope.querySelectorAll('[role="tab"]')].find(
    (node) =>
      node.textContent === t("en", "workspace.tabConfiguration") ||
      node.textContent === t("zh_CN", "workspace.tabConfiguration"),
  );
  if (tab === undefined) return;
  const pointer = (type: string) => new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const events = [pointer("pointerdown"), mouse("mousedown"), pointer("pointerup"), mouse("mouseup"), mouse("click")] as unknown as Event[];
  await act(async () => {
    for (const event of events) tab.dispatchEvent(event);
  });
  await act(async () => {});
}

describe("workspace name card", () => {
  test("submit renames the workspace and relabels the switcher without touching the path", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const calls: Call[] = [];
    const replaces: unknown[][] = [];
    const pushes: unknown[][] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? "GET",
        body: String(init?.body ?? ""),
      };
      calls.push(call);
      if (call.method === "PUT") {
        return new Response(JSON.stringify({ name: "Acme Labs" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (call.url.endsWith("/api/settings/review-usage")) {
        return new Response(
          JSON.stringify({ month: "2026-11", sharedReviews: 2, ownReviews: 0, sharedBot: "available" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ grants: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    (win.history as unknown as Record<string, unknown>).replaceState = (...args: unknown[]) => {
      replaces.push(args);
    };
    (win.history as unknown as Record<string, unknown>).pushState = (...args: unknown[]) => {
      pushes.push(args);
    };
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(
          createElement(Layout, {
            boot,
            pathname: PATH,
            flash: null,
            children: createElement(WorkspaceSettingsPage, { boot }),
          }),
        ),
      );

      await openConfiguration(win, win.document as unknown as ParentNode);

      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme");

      const input = win.document.querySelector("#workspace-name") as unknown as HTMLInputElement;
      expect(input.value).toBe("Acme");
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, "Acme Labs");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });

      const form = input.closest("form");
      await act(async () => {
        form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });

      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        { url: "/dashboard/ws_acme/api/settings/name", method: "PUT", body: JSON.stringify({ name: "Acme Labs" }) },
      ]);
      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme Labs");
      expect(container.textContent).toContain(t("en", "workspace.nameSaved"));
      expect(win.location.pathname).toBe(PATH);
      expect(replaces).toEqual([]);
      expect(pushes).toEqual([]);

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a refused rename leaves the switcher at the stored name and writes no history entry", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const replaces: unknown[][] = [];
    const pushes: unknown[][] = [];
    const realFetch = globalThis.fetch;
    // The route has no "name taken" refusal — a slug is the unique column, and the
    // name is free to repeat. Its real refusals are the keyed 400s it validates
    // with; a body the SPA cannot map would render the write fallback instead.
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") {
        return new Response(
          JSON.stringify({
            key: "workspace.nameTooLong",
            params: { max: 80 },
            message: t("en", "workspace.nameTooLong", { max: 80 }),
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ grants: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    (win.history as unknown as Record<string, unknown>).replaceState = (...args: unknown[]) => {
      replaces.push(args);
    };
    (win.history as unknown as Record<string, unknown>).pushState = (...args: unknown[]) => {
      pushes.push(args);
    };
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(
          createElement(Layout, {
            boot,
            pathname: PATH,
            flash: null,
            children: createElement(WorkspaceSettingsPage, { boot }),
          }),
        ),
      );

      await openConfiguration(win, win.document as unknown as ParentNode);

      const input = win.document.querySelector("#workspace-name") as unknown as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, "Taken Name");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      const form = input.closest("form");
      await act(async () => {
        form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });

      expect(container.querySelector('[data-slot="dropdown-menu-trigger"]')?.textContent).toContain("Acme");
      expect(container.textContent).not.toContain("Taken Name");
      // The reader sees the dictionary's copy for the key, never the server prose.
      expect(container.textContent).toContain(t("en", "workspace.nameTooLong", { max: 80 }));
      expect(win.location.pathname).toBe(PATH);
      expect(replaces).toEqual([]);
      expect(pushes).toEqual([]);

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("zh-CN renders the card in Chinese", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ grants: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () =>
        root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, locale: "zh_CN" } })),
      );
      await openConfiguration(win, win.document as unknown as ParentNode);
      const text = container.textContent ?? "";
      expect(text).toContain(t("zh_CN", "workspace.nameHeading"));
      expect(text).toContain(t("zh_CN", "workspace.nameSave"));
      expect((win.document.querySelector("#workspace-name") as HTMLInputElement | null)?.value).toBe("Acme");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("the concurrency card reads the stored cap and submits it", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const calls: { method: string; url: string; body: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const url = String(input);
      calls.push({ method, url, body: String(init?.body ?? "") });
      if (method === "PUT") {
        return new Response(JSON.stringify({ concurrency: 4 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/settings/concurrency")) {
        return new Response(JSON.stringify({ concurrency: 8, min: 1, max: 32, degraded: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ grants: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(
          createElement(Layout, {
            boot,
            pathname: PATH,
            flash: null,
            children: createElement(WorkspaceSettingsPage, { boot }),
          }),
        ),
      );
      await openConfiguration(win, win.document as unknown as ParentNode);

      const input = win.document.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
      expect(input.value).toBe("8");
      expect(container.textContent).toContain(t("en", "workspace.concurrencyRange", { min: 1, max: 32 }));

      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, "4");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        input
          .closest("form")
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });

      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        {
          method: "PUT",
          url: "/dashboard/ws_acme/api/settings/concurrency",
          body: JSON.stringify({ concurrency: 4 }),
        },
      ]);
      expect(container.textContent).toContain(t("en", "workspace.concurrencySaved"));

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("an untouched Save submits the stored value, not the system cap", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const calls: Call[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const url = String(input);
      calls.push({ method, url, body: String(init?.body ?? "") });
      if (method === "PUT") {
        return new Response(JSON.stringify({ concurrency: 6 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/settings/concurrency")) {
        return new Response(JSON.stringify({ concurrency: 6, min: 1, max: 32, degraded: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ grants: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await openConfiguration(win, win.document as unknown as ParentNode);

      const input = win.document.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
      expect(input.value).toBe("6");
      await act(async () =>
        input
          .closest("form")
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event),
      );

      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        {
          method: "PUT",
          url: "/dashboard/ws_acme/api/settings/concurrency",
          body: JSON.stringify({ concurrency: 6 }),
        },
      ]);

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a non-JSON 2xx is a successful save with a cleared draft", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const calls: Call[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const url = String(input);
      calls.push({ method, url, body: String(init?.body ?? "") });
      if (method === "PUT") {
        return new Response("<html>ok</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(JSON.stringify({ concurrency: 8, min: 1, max: 32, degraded: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await openConfiguration(win, win.document as unknown as ParentNode);

      const input = win.document.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, "5");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        input
          .closest("form")
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });

      expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
      expect(container.textContent).toContain(t("en", "workspace.concurrencySaved"));
      expect(container.textContent).not.toContain(t("en", "workspace.concurrencyFailed"));
      expect(input.value).toBe("5");

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("switching the workspace reloads the card, and the save lands on the new workspace's URL", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const calls: Call[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const url = String(input);
      calls.push({ method, url, body: String(init?.body ?? "") });
      if (method === "PUT") {
        return new Response(JSON.stringify({ concurrency: 5 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/dashboard/ws_beta/api/settings/concurrency") {
        return new Response(JSON.stringify({ concurrency: 5, min: 1, max: 32, degraded: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ concurrency: 8, min: 1, max: 32, degraded: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const twoWorkspaces: SpaBoot = {
      ...boot,
      memberships: [
        ...(boot.memberships ?? []),
        { id: "ws_beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
      ],
    };
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot: twoWorkspaces })));
      await openConfiguration(win, win.document as unknown as ParentNode);

      const input = win.document.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
      expect(input.value).toBe("8");
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, "9");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      expect(input.value).toBe("9");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/ws_beta/settings");
        win.dispatchEvent(new win.Event("popstate"));
      });

      const reloaded = win.document.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
      expect(reloaded.value).toBe("5");
      expect(calls.map((call) => call.url)).toContain("/dashboard/ws_beta/api/settings/concurrency");

      await act(async () => {
        reloaded
          .closest("form")
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        {
          method: "PUT",
          url: "/dashboard/ws_beta/api/settings/concurrency",
          body: JSON.stringify({ concurrency: 5 }),
        },
      ]);

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a degraded read starts empty, and a typed value repairs it", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const calls: Call[] = [];
    const realFetch = globalThis.fetch;
    let degraded = true;
    let storedValue = 1;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const url = String(input);
      calls.push({ method, url, body: String(init?.body ?? "") });
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { concurrency?: number };
        storedValue = body.concurrency ?? storedValue;
        degraded = false;
        return new Response(JSON.stringify({ concurrency: storedValue }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ concurrency: storedValue, min: 1, max: 32, degraded }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await openConfiguration(win, win.document as unknown as ParentNode);

      expect(container.textContent).toContain(
        t("en", "workspace.concurrencyUnreadable", { min: 1, max: 32 }),
      );
      const field = win.document.querySelector(
        "#workspace-concurrency",
      ) as unknown as HTMLInputElement;
      expect(field).not.toBeNull();
      expect(field.value).toBe("");
      expect(field.required).toBe(true);
      expect(container.textContent).toContain(t("en", "workspace.concurrencyRange", { min: 1, max: 32 }));
      const save = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "workspace.concurrencySave"),
      ) as unknown as HTMLButtonElement;
      expect(save.disabled).toBe(false);
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.textContent === t("en", "common.retry"),
        ),
      ).toBe(true);

      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(field, "6");
        field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () =>
        field
          .closest("form")
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event),
      );

      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        {
          method: "PUT",
          url: "/dashboard/ws_acme/api/settings/concurrency",
          body: JSON.stringify({ concurrency: 6 }),
        },
      ]);
      expect(container.textContent).not.toContain(t("en", "workspace.concurrencyUnreadable", { min: 1, max: 32 }));
      expect(
        (win.document.querySelector("#workspace-concurrency") as unknown as HTMLInputElement).value,
      ).toBe("6");

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("an admin gets the concurrency card but no name form; a plain member gets the refusal copy", async () => {
    const mountAs = async (role: "admin" | "member") => {
      const { win, cleanup } = installDom(`http://localhost${PATH}`);
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ concurrency: 8, min: 1, max: 32, degraded: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(
          createElement(WorkspaceSettingsPage, {
            boot: {
              ...boot,
              memberships: boot.memberships?.map((m) => ({ ...m, role })),
            },
          }),
        ),
      );
      await openConfiguration(win, win.document as unknown as ParentNode);
      return {
        text: () => container.textContent ?? "",
        html: () => container.innerHTML,
        async close() {
          await act(async () => root.unmount());
          globalThis.fetch = realFetch;
          cleanup();
        },
      };
    };

    const admin = await mountAs("admin");
    try {
      expect(admin.text()).toContain(t("en", "workspace.concurrencyHeading"));
      expect(admin.html()).not.toContain('id="workspace-name"');
    } finally {
      await admin.close();
    }

    const member = await mountAs("member");
    try {
      expect(member.text()).toContain(t("en", "workspace.settingsOwnerOnly"));
      expect(member.html()).not.toContain('id="workspace-name"');
      expect(member.html()).not.toContain('id="workspace-concurrency"');
    } finally {
      await member.close();
    }
  });
});
