import { describe, expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import { AppDeliveryTab, withDeliveryFacets } from "../../src/spa/pages/AppDeliveryTab";
import { installDom } from "./dom";
import { press } from "./pull-request-fixtures";

const EMPTY_PAGE = { deliveries: [], total: 0, repos: [], types: [] };

describe("I-000649: the delivery tab has a real loading face", () => {
  async function mountHeldDelivery() {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    const held = Promise.withResolvers<unknown>();
    globalThis.fetch = (async () => {
      const body = await held.promise;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(
        createElement(AppDeliveryTab, {
          locale: "en",
          appId: "1",
          summary: { last_webhook_at: null },
        }),
      ),
    );
    return {
      text: () => container.textContent ?? "",
      html: () => container.innerHTML,
      resolve: async (body: unknown) => {
        held.resolve(body);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      },
      unmount: async () => {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("in flight: loading and no emptiness; after the read: the empty state", async () => {
    const tab = await mountHeldDelivery();
    try {
      expect(tab.text()).toContain(t("en", "common.loading"));
      expect(tab.text()).not.toContain(t("en", "appDetail.delivery.emptyTitle"));
      expect(tab.text()).not.toContain("This App has received no webhook delivery matching these filters.");
      expect(tab.text()).not.toContain(
        t("en", "common.longList.range", { from: 0, to: 0, total: 0 }),
      );

      await tab.resolve(EMPTY_PAGE);
      expect(tab.text()).not.toContain(t("en", "common.loading"));
      expect(tab.text()).toContain(t("en", "appDetail.delivery.emptyTitle"));
      expect(tab.text()).not.toContain("This App has received no webhook delivery matching these filters.");
      expect(tab.html()).not.toContain('data-slot="empty-state-description"');
      expect(tab.text()).not.toContain(t("en", "common.longList.previous"));
    } finally {
      await tab.unmount();
    }
  });
});

describe("delivery refresh bypasses freshness", () => {
  async function mountWith(
    respond: (call: number) => Response | Promise<Response>,
  ) {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return await respond(calls);
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(
        createElement(AppDeliveryTab, {
          locale: "en",
          appId: "1",
          summary: { last_webhook_at: null },
        }),
      ),
    );
    const settle = async () => {
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    };
    await settle();
    const refresh = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === t("en", "appDetail.delivery.refreshAria"),
      );
    return {
      win,
      calls: () => calls,
      text: () => container.textContent ?? "",
      refresh: async () => {
        await act(async () => {
          refresh()?.dispatchEvent(
            new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
          );
        });
        await settle();
      },
      retry: async () => {
        const button = [...container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent === t("en", "common.retry"),
        );
        await act(async () => {
          button?.dispatchEvent(
            new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
          );
        });
        await settle();
      },
      unmount: async () => {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  test("a visible refresh reads the network and keeps the page on failure", async () => {
    const tab = await mountWith((call) =>
      call === 1 || call === 3 ? json(EMPTY_PAGE) : new Response("boom", { status: 500 }),
    );
    try {
      expect(tab.calls()).toBe(1);
      expect(tab.text()).toContain(t("en", "appDetail.delivery.emptyTitle"));

      await tab.refresh();
      expect(tab.calls()).toBe(2);
      expect(tab.text()).toContain(t("en", "common.loadFailed"));
      expect(tab.text()).toContain(t("en", "appDetail.delivery.emptyTitle"));

      await tab.refresh();
      expect(tab.calls()).toBe(3);
      expect(tab.text()).not.toContain(t("en", "common.loadFailed"));
    } finally {
      await tab.unmount();
    }
  });

  test("a cold failure's retry forces a fresh read", async () => {
    const tab = await mountWith((call) =>
      call === 1 ? new Response("boom", { status: 500 }) : json(EMPTY_PAGE),
    );
    try {
      expect(tab.text()).toContain(t("en", "common.loadFailed"));
      await tab.retry();
      expect(tab.calls()).toBe(2);
      expect(tab.text()).toContain(t("en", "appDetail.delivery.emptyTitle"));
      expect(tab.text()).not.toContain(t("en", "common.loadFailed"));
    } finally {
      await tab.unmount();
    }
  });
});


describe("delivery facets are read once and reused", () => {
  const ROW = {
    event_name: "push",
    outcome: "ok",
    status_code: 200,
    repository_full_name: "acme/web",
    reason: null,
    created_at: "2026-01-01 00:00:00",
  };
  const FACETED = { deliveries: [ROW], total: 40, repos: ["acme/web"], types: ["pull_request"] };
  const ROWS_ONLY = { deliveries: [], total: 40, repos: [], types: [] };
  const EMPTY_VOCAB = { deliveries: [], total: 0, repos: [], types: [] };
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  async function mountPages(respond: (call: number) => Response) {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return respond(urls.length);
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () =>
      root.render(
        createElement(AppDeliveryTab, {
          locale: "en",
          appId: "1",
          summary: { last_webhook_at: null },
        }),
      ),
    );
    const settle = async () => {
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    };
    await settle();
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === label || candidate.getAttribute("aria-label") === label,
      );
      await act(async () => {
        button?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await settle();
    };
    const repoOptions = async (): Promise<string[]> => {
      await press(
        win,
        container.querySelector(
          `[aria-label="${t("en", "appDetail.delivery.filterRepo")}"]`,
        ) as unknown as Element,
      );
      return [...win.document.querySelectorAll('[role="option"]')].map(
        (option) => option.textContent ?? "",
      );
    };
    const closeRepoOptions = async () => {
      await press(win, win.document.body as unknown as Element);
    };
    return {
      urls,
      click,
      repoOptions,
      closeRepoOptions,
      unmount: async () => {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("paging asks for rows only; the initial read carries the facets", async () => {
    let call = 0;
    const tab = await mountPages(() => json(call++ === 0 ? FACETED : ROWS_ONLY));
    try {
      expect(tab.urls[0]).not.toContain("include_facets");
      await tab.click(t("en", "common.longList.next"));
      expect(tab.urls[1]).toContain("include_facets=0");
      expect(tab.urls[1]).toContain("offset=20");
    } finally {
      await tab.unmount();
    }
  });

  test("an explicit refresh re-reads facets and offers a newly appeared repository", async () => {
    let call = 0;
    const tab = await mountPages(() =>
      json(call++ === 0 ? FACETED : { ...FACETED, repos: ["acme/web", "new/repo"] }),
    );
    try {
      expect(await tab.repoOptions()).toContain("acme/web");
      await tab.closeRepoOptions();

      await tab.click(t("en", "appDetail.delivery.refreshAria"));
      expect(tab.urls[1]).not.toContain("include_facets=0");

      const options = await tab.repoOptions();
      expect(options).toContain("acme/web");
      expect(options).toContain("new/repo");
      await tab.closeRepoOptions();
    } finally {
      await tab.unmount();
    }
  });

  test("an explicit refresh with an empty vocabulary replaces the cached options", async () => {
    let call = 0;
    const tab = await mountPages(() => json(call++ === 0 ? FACETED : EMPTY_VOCAB));
    try {
      expect(await tab.repoOptions()).toContain("acme/web");
      await tab.closeRepoOptions();

      await tab.click(t("en", "appDetail.delivery.refreshAria"));
      expect(tab.urls[1]).not.toContain("include_facets=0");

      const options = await tab.repoOptions();
      expect(options).not.toContain("acme/web");
      expect(options).toContain(t("en", "appDetail.delivery.filterAll"));
      await tab.closeRepoOptions();
    } finally {
      await tab.unmount();
    }
  });

  test("a page read without facets keeps the tab's cached repo/type vocabulary", () => {
    const facets = { repos: ["acme/web"], types: ["pull_request"] };
    const page = { rows: [], total: 40, repos: [], types: [] };
    expect(withDeliveryFacets(page, facets)).toEqual({
      ...page,
      repos: facets.repos,
      types: facets.types,
    });
    const fresh = { ...page, repos: ["other/repo"], types: ["push"] };
    expect(withDeliveryFacets(fresh, facets)).toEqual(fresh);
    expect(withDeliveryFacets(page, null)).toEqual(page);
  });
});

describe("delivery warm remount keeps one first-page identity", () => {
  const FACETED = {
    deliveries: [
      {
        event_name: "push",
        outcome: "ok",
        status_code: 200,
        repository_full_name: "acme/web",
        reason: null,
        created_at: "2026-01-01 00:00:00",
      },
    ],
    total: 40,
    repos: ["acme/web"],
    types: ["pull_request"],
  };
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const flush = async () => {
    for (let loop = 0; loop < 4; loop += 1) await act(async () => {});
  };
  const tab = () =>
    createElement(AppDeliveryTab, {
      locale: "en",
      appId: "1",
      summary: { last_webhook_at: null },
    });

  test("a fresh remount paints the seeded first page without a second read", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return json(FACETED);
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    try {
      const first = createRoot(container as unknown as Element);
      await act(async () => first.render(tab()));
      await flush();
      expect(urls).toHaveLength(1);
      await act(async () => first.unmount());

      const second = createRoot(container as unknown as Element);
      await act(async () => second.render(tab()));
      await flush();
      expect(container.textContent).not.toContain(t("en", "common.loading"));
      expect(container.textContent).toContain(
        t("en", "common.longList.range", { from: 1, to: 1, total: 40 }),
      );
      expect(urls).toHaveLength(1);
      await act(async () => second.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a stale first page that fails revalidation keeps its rows and shows a notice", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return urls.length === 1 ? json(FACETED) : new Response("boom", { status: 500 });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    try {
      const first = createRoot(container as unknown as Element);
      await act(async () => first.render(tab()));
      await flush();
      await act(async () => first.unmount());

      clock.mockReturnValue(now + 20_000);
      const second = createRoot(container as unknown as Element);
      await act(async () => second.render(tab()));
      await flush();
      expect(urls).toHaveLength(2);
      expect(container.textContent).toContain(t("en", "common.loadFailed"));
      expect(container.textContent).toContain(
        t("en", "common.longList.range", { from: 1, to: 1, total: 40 }),
      );
      expect(container.textContent).not.toContain(t("en", "common.loading"));
      await act(async () => second.unmount());
    } finally {
      clock.mockRestore();
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});
