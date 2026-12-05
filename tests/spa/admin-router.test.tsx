import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Event as DomEvent, type Window } from "happy-dom";
import { App } from "../../src/spa/admin/main";
import type { SpaBoot } from "../../src/spa/boot";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;
const boot: SpaBoot = { locale: "en", login: "operator", name: null, isOperator: true };

type Mounted = {
  win: Window;
  sent: string[];
  text: () => string;
  click: (node: DomElement | null) => Promise<void>;
  cleanup: () => Promise<void>;
};

async function settle(text: () => string, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (text().includes(expected)) return;
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountConsole(pathname: string, initialScreen: string): Promise<Mounted> {
  const { win, cleanup } = installDom(`http://localhost${pathname}`);
  const bootHost: { __BOOT__?: SpaBoot } = win as unknown as { __BOOT__?: SpaBoot };
  bootHost.__BOOT__ = boot;
  const sent: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    sent.push(String(input));
    const body = String(input).endsWith("/flags") ? { flags: [] } : { users: [] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const text = () => container.textContent ?? "";
  const mainText = () => win.document.getElementById("main")?.textContent ?? "";
  await act(async () => root.render(createElement(App)));
  const screen = pathname.endsWith("/users")
    ? await import("../../src/spa/admin/UsersPage")
    : await import("../../src/spa/admin/FlagsPage");
  await act(async () => {
    await screen;
  });
  await settle(mainText, initialScreen);

  return {
    win,
    sent,
    text,
    async click(node) {
      await act(async () => {
        node?.dispatchEvent(
          new win.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            button: 0,
          }) as unknown as DomEvent,
        );
      });
    },
    async cleanup() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("admin client-side router", () => {
  test("a nav click pushes the console address, lazy-loads the screen, and focuses #main", async () => {
    const surface = await mountConsole("/_internal_admin/flags", "Server flags");
    try {
      const users = surface.win.document.querySelector('a[href="/_internal_admin/users"]');
      expect(users).not.toBeNull();
      await surface.click(users);
      await act(async () => {
        await import("../../src/spa/admin/UsersPage");
      });
      await settle(
        () => surface.win.document.getElementById("main")?.textContent ?? "",
        "Users",
      );
      expect(surface.win.location.pathname).toBe("/_internal_admin/users");
      expect(users?.getAttribute("aria-current")).toBe("page");
      expect(surface.win.document.getElementById("main")?.textContent).toContain("Users");
      expect(surface.win.document.activeElement?.id).toBe("main");
    } finally {
      await surface.cleanup();
    }
  });

  test("a popstate re-addresses the console without a full document navigation", async () => {
    const surface = await mountConsole("/_internal_admin/users", "Users");
    try {
      surface.win.history.pushState(null, "", "/_internal_admin/flags");
      await act(async () => {
        surface.win.dispatchEvent(new surface.win.PopStateEvent("popstate"));
      });
      await settle(
        () => surface.win.document.getElementById("main")?.textContent ?? "",
        "Server flags",
      );
      expect(surface.win.location.pathname).toBe("/_internal_admin/flags");
      expect(surface.text()).toContain("Server flags");
      expect(surface.win.document.getElementById("main")).not.toBeNull();
      expect(surface.win.document.activeElement?.id).toBe("main");
    } finally {
      await surface.cleanup();
    }
  });
});

describe("console screens read cold", () => {
  test("returning to a screen starts its read again", async () => {
    const surface = await mountConsole("/_internal_admin/flags", "Server flags");
    try {
      await act(async () => {
        await import("../../src/spa/admin/UsersPage");
      });
      const users = surface.win.document.querySelector('a[href="/_internal_admin/users"]');
      await surface.click(users);
      await settle(
        () => surface.win.document.getElementById("main")?.textContent ?? "",
        "Users",
      );
      await act(async () => {
        await import("../../src/spa/admin/FlagsPage");
      });
      const flags = surface.win.document.querySelector('a[href="/_internal_admin/flags"]');
      await surface.click(flags);
      await settle(
        () => surface.win.document.getElementById("main")?.textContent ?? "",
        "Server flags",
      );
      const flagReads = surface.sent.filter((url) => url === "/_internal_admin/api/flags");
      expect(flagReads).toHaveLength(2);
    } finally {
      await surface.cleanup();
    }
  });
});
