import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import { AppDeliveryTab } from "../../src/spa/pages/AppDeliveryTab";
import { installDom } from "./dom";

const rows = Array.from({ length: 45 }, (_, index) => ({
  event_name: "push",
  outcome: "ok",
  status_code: 200,
  repository_full_name: "acme/web",
  reason: null,
  created_at: `2026-01-01 00:00:${String(index).padStart(2, "0")}`,
}));

describe("AppDeliveryTab paged controls", () => {
  test("keeps server offsets and bounds across next and previous pages", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      urls.push(`${url.pathname}${url.search}`);
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return new Response(
        JSON.stringify({
          deliveries: rows.slice(offset, offset + 20),
          total: rows.length,
          repos: ["acme/web"],
          types: ["push"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    };
    const text = () => container.textContent ?? "";
    const pageButton = (label: string) =>
      [...container.querySelectorAll('[data-slot="long-list-nav"] button')].find(
        (button) => button.textContent === label,
      ) as unknown as HTMLButtonElement | undefined;
    const press = async (label: string) => {
      await act(async () => {
        pageButton(label)?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
        );
      });
      await settle();
    };
    try {
      await act(async () =>
        root.render(
          createElement(AppDeliveryTab, {
            locale: "en",
            appId: "1",
            summary: { last_webhook_at: null },
          }),
        ),
      );
      await settle();

      expect(text()).toContain(t("en", "common.longList.page", { page: 1, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 1, to: 20, total: 45 }));
      expect(pageButton(t("en", "common.longList.previous"))?.disabled).toBe(true);
      expect(pageButton(t("en", "common.longList.next"))?.disabled).toBe(false);
      const nav = container.querySelector('[data-slot="long-list-nav"]');
      expect(nav?.getAttribute("aria-label")).toBe("List pagination");

      await press(t("en", "common.longList.next"));
      expect(urls.at(-1)).toContain("offset=20");
      expect(text()).toContain(t("en", "common.longList.page", { page: 2, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 21, to: 40, total: 45 }));
      expect(pageButton(t("en", "common.longList.previous"))?.disabled).toBe(false);
      expect(pageButton(t("en", "common.longList.next"))?.disabled).toBe(false);

      await press(t("en", "common.longList.next"));
      expect(urls.at(-1)).toContain("offset=40");
      expect(text()).toContain(t("en", "common.longList.page", { page: 3, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 41, to: 45, total: 45 }));
      expect(pageButton(t("en", "common.longList.next"))?.disabled).toBe(true);

      await press(t("en", "common.longList.previous"));
      expect(text()).toContain(t("en", "common.longList.page", { page: 2, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 21, to: 40, total: 45 }));

      await act(async () =>
        root.render(
          createElement(AppDeliveryTab, {
            locale: "zh_CN",
            appId: "1",
            summary: { last_webhook_at: null },
          }),
        ),
      );
      await settle();
      expect(container.querySelector('[data-slot="long-list-nav"]')?.getAttribute("aria-label")).toBe(
        t("zh_CN", "common.longList.navLabel"),
      );
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a stale overrange response recovers with a fresh request for the valid last page", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    const offsets: number[] = [];
    let shrink = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      offsets.push(offset);
      const dataset = shrink ? rows.slice(0, 25) : rows;
      return new Response(
        JSON.stringify({
          deliveries: dataset.slice(offset, offset + 20),
          total: dataset.length,
          repos: ["acme/web"],
          types: ["push"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const settle = async () => {
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    };
    const text = () => container.textContent ?? "";
    const pageButton = (label: string) =>
      [...container.querySelectorAll('[data-slot="long-list-nav"] button')].find(
        (button) => button.textContent === label,
      ) as unknown as HTMLButtonElement | undefined;
    const press = async (label: string) => {
      await act(async () => {
        pageButton(label)?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
        );
      });
      await settle();
    };
    try {
      await act(async () =>
        root.render(
          createElement(AppDeliveryTab, {
            locale: "en",
            appId: "1",
            summary: { last_webhook_at: null },
          }),
        ),
      );
      await settle();
      expect(offsets).toEqual([0]);
      expect(text()).toContain(t("en", "common.longList.page", { page: 1, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 1, to: 20, total: 45 }));

      await press(t("en", "common.longList.next"));
      expect(offsets).toEqual([0, 20]);
      expect(text()).toContain(t("en", "common.longList.range", { from: 21, to: 40, total: 45 }));

      shrink = true;
      await press(t("en", "common.longList.next"));
      for (let turn = 0; turn < 3; turn += 1) await settle();
      expect(offsets).toEqual([0, 20, 40, 20]);
      expect(text()).toContain(t("en", "common.longList.page", { page: 2, pageCount: 2 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 21, to: 25, total: 25 }));
      expect(container.querySelectorAll("tbody tr")).toHaveLength(5);
      expect(pageButton(t("en", "common.longList.previous"))?.disabled).toBe(false);
      expect(pageButton(t("en", "common.longList.next"))?.disabled).toBe(true);

      shrink = false;
      const refresh = [...container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === t("en", "appDetail.delivery.refreshAria"),
      );
      await act(async () => {
        refresh?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
      for (let turn = 0; turn < 3; turn += 1) await settle();
      expect(offsets).toEqual([0, 20, 40, 20, 20]);
      expect(text()).toContain(t("en", "common.longList.page", { page: 2, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 21, to: 40, total: 45 }));
      expect(container.querySelectorAll("tbody tr")).toHaveLength(20);
      expect(pageButton(t("en", "common.longList.next"))?.disabled).toBe(false);

      await press(t("en", "common.longList.next"));
      for (let turn = 0; turn < 3; turn += 1) await settle();
      expect(offsets).toEqual([0, 20, 40, 20, 20, 40]);
      expect(text()).toContain(t("en", "common.longList.page", { page: 3, pageCount: 3 }));
      expect(text()).toContain(t("en", "common.longList.range", { from: 41, to: 45, total: 45 }));
      expect(container.querySelectorAll("tbody tr")).toHaveLength(5);
      expect(
        [...container.querySelectorAll("tbody tr span[title]")].map((node) => node.getAttribute("title")),
      ).toEqual([40, 41, 42, 43, 44].map((index) => `2026-01-01 00:00:${index}`));
      expect(pageButton(t("en", "common.longList.previous"))?.disabled).toBe(false);
      expect(pageButton(t("en", "common.longList.next"))?.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});
