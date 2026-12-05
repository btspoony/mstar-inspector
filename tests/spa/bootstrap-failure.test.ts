/**
 * why: the entry awaits its locale chunk before the first render, so a rejected
 * chunk used to leave both documents blank. The failure face must exist without
 * any dictionary and offer a reload.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { bootstrapSpa } from "../../src/spa/bootstrap";
import { installDom } from "./dom";

describe("SPA bootstrap failure face", () => {
  const rejecting = async (): Promise<void> => {
    throw new Error("locale chunk unavailable");
  };

  test.each([
    ["workspace", "en", "Page failed to load", "Reload"],
    ["admin", "zh_CN", "页面加载失败", "重新加载"],
  ] as const)(
    "a rejected %s locale renders a reload face",
    async (
      surface: "workspace" | "admin",
      locale: "en" | "zh_CN",
      title: string,
      reloadLabel: string,
    ) => {
      const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      let mounted = false;
      try {
        await bootstrapSpa(
          container as unknown as HTMLElement,
          locale,
          surface,
          () => {
            mounted = true;
          },
          rejecting,
        );
        expect(mounted).toBe(false);
        expect(container.textContent).toContain(title);
        const reload = container.querySelector("a");
        expect(reload?.textContent).toBe(reloadLabel);
        expect(reload?.getAttribute("href")).toBe(win.location.href);
      } finally {
        cleanup();
      }
    },
  );

  test("the reload action reloads a fragment-bearing address instead of scrolling", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps#content");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const reload = spyOn(win.location, "reload").mockImplementation(() => {});
    try {
      await bootstrapSpa(
        container as unknown as HTMLElement,
        "en",
        "workspace",
        () => {},
        rejecting,
      );
      const action = container.querySelector("a");
      expect(action).not.toBeNull();
      const click = new win.MouseEvent("click", { bubbles: true, cancelable: true });
      action?.dispatchEvent(click);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(click.defaultPrevented).toBe(true);
    } finally {
      reload.mockRestore();
      cleanup();
    }
  });

  test("a resolved locale load mounts into the existing root", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    let mountedInto: unknown = null;
    try {
      await bootstrapSpa(
        container as unknown as HTMLElement,
        "en",
        "workspace",
        (root) => {
          mountedInto = root;
        },
        async () => {},
      );
      expect(mountedInto).toBe(container);
      expect(container.textContent).toBe("");
    } finally {
      cleanup();
    }
  });
});
