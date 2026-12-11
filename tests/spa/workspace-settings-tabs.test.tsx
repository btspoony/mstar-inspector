import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { WORKFLOW_INPUT_MAX_BYTES } from "../../src/review-budget";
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

const boot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "saas",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

function stubPageFetch(): typeof fetch {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/api/settings/review-usage")) {
      return json({
        month: "2026-11",
        sharedReviews: 12,
        ownReviews: 0,
        sharedBot: "available",
        quota: QUOTA,
      });
    }
    if (url.endsWith("/api/settings/concurrency")) {
      return json({ concurrency: 8, min: 1, max: 32, degraded: false });
    }
    if (url.endsWith("/api/settings/check-min-score")) {
      return json({ min_score: 60, min: 3, max: 100, degraded: false });
    }
    if (url.endsWith("/api/settings/review-input-max-bytes")) {
      return json({ max_bytes: WORKFLOW_INPUT_MAX_BYTES, min: 1, max: WORKFLOW_INPUT_MAX_BYTES, degraded: false });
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

const pageTabs = (container: DomElement): DomElement[] => [
  ...container.querySelectorAll('[role="tab"]'),
];

async function mountPage(locale: SpaBoot["locale"]) {
  const { win, cleanup } = installDom(`http://localhost${PATH}`);
  const realFetch = stubPageFetch();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () =>
    root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, locale } })),
  );
  await act(async () => {});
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

describe("workspace settings tabs", () => {
  test("both faces are in the bar, quota first, and neither ever prints the wire's unit", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const page = await mountPage(locale);
      expect(pageTabs(page.container).map((tab) => tab.textContent)).toEqual([
        t(locale, "workspace.tabQuota"),
        t(locale, "workspace.tabConfiguration"),
      ]);
      expect(page.container.textContent).toContain("37.50 / 100.00");
      expect(page.container.textContent ?? "").not.toMatch(/\bRP\b/);
      await page.close();
    }
  });

  test("the hidden face mounts only when opened and stays mounted afterwards", async () => {
    const page = await mountPage("en");
    const [quotaTab, configurationTab] = pageTabs(page.container);
    const panels = () => [...page.container.querySelectorAll('[data-slot="tabs-content"]')];

    // Opening the page fills the quota face alone: the configuration cards
    // (and their reads) wait for the tab.
    expect(panels().map((node) => node.getAttribute("data-state"))).toEqual(["active", "inactive"]);
    expect(panels()[0]!.textContent).toContain(t("en", "workspace.quotaCreditsLabel"));
    expect(panels()[1]!.textContent).toBe("");
    expect(page.container.textContent ?? "").not.toContain(t("en", "workspace.concurrencyHeading"));

    await click(page.win, configurationTab);
    expect(panels().map((node) => node.getAttribute("data-state"))).toEqual(["inactive", "active"]);
    const configuration = panels()[1]!;
    expect(configuration.textContent).toContain(t("en", "workspace.concurrencyHeading"));
    expect(configuration.textContent).toContain(t("en", "workspace.nameHeading"));
    expect(panels()[0]!.textContent).toContain("37.50 / 100.00");

    await click(page.win, quotaTab);
    expect(panels().map((node) => node.getAttribute("data-state"))).toEqual(["active", "inactive"]);
    // The visited face is kept alive, not remounted.
    expect(panels()[1]).toBe(configuration);
    expect(configuration.textContent).toContain(t("en", "workspace.concurrencyHeading"));
    await page.close();
  });

  test("the configuration reads wait for the tab; a revisit re-reads nothing", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/settings/review-usage")) {
        return json({ month: "2026-11", sharedReviews: 12, ownReviews: 0, sharedBot: "available", quota: QUOTA });
      }
      if (url.endsWith("/api/settings/concurrency")) {
        return json({ concurrency: 8, min: 1, max: 32, degraded: false });
      }
      if (url.endsWith("/api/settings/check-min-score")) {
        return json({ min_score: 60, min: 3, max: 100, degraded: false });
      }
      return json({ grants: [] });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await act(async () => {});
      // The quota face owns two reads at first paint: the review usage and the
      // SaaS Credits/subscription card.
      expect(calls).toEqual([
        "/dashboard/ws_acme/api/settings/review-usage",
        "/dashboard/ws_acme/api/billing",
      ]);

      const tabs = () => [...container.querySelectorAll('[role="tab"]')];
      await click(win, tabs()[1]);
      expect(calls).toContain("/dashboard/ws_acme/api/settings/concurrency");
      expect(calls).toContain("/dashboard/ws_acme/api/settings/review-input-max-bytes");
      expect(calls).toContain("/dashboard/ws_acme/api/settings/check-min-score");
      const configurationReads = calls.length;

      await click(win, tabs()[0]);
      await click(win, tabs()[1]);
      expect(calls).toHaveLength(configurationReads);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("switching the workspace reloads the quota face with the new workspace's spend", async () => {
    const betaQuota = {
      ...QUOTA,
      usedRp: 400,
      limitRp: 1000,
      sharedRp: 300,
      byokRp: 100,
      rpPerCredit: 10,
    };
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/settings/review-usage")) {
        const beta = url.startsWith("/dashboard/ws_beta/");
        return json({
          month: "2026-11",
          sharedReviews: beta ? 3 : 12,
          ownReviews: 0,
          sharedBot: "available",
          quota: beta ? betaQuota : QUOTA,
        });
      }
      if (url.endsWith("/api/settings/concurrency")) {
        return json({ concurrency: 8, min: 1, max: 32, degraded: false });
      }
      if (url.endsWith("/api/settings/check-min-score")) {
        return json({ min_score: 60, min: 3, max: 100, degraded: false });
      }
      return json({ grants: [] });
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const text = () => container.textContent ?? "";
    try {
      await act(async () =>
        root.render(
          createElement(WorkspaceSettingsPage, {
            boot: {
              ...boot,
              memberships: [
                ...(boot.memberships ?? []),
                { id: "ws_beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
              ],
            },
          }),
        ),
      );
      await act(async () => {});
      expect(text()).toContain("37.50 / 100.00");
      expect(text()).toContain("31.00");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/ws_beta/settings");
        win.dispatchEvent(new win.Event("popstate"));
      });
      await act(async () => {});

      expect(calls).toContain("/dashboard/ws_beta/api/settings/review-usage");
      expect(calls).toContain("/dashboard/ws_beta/api/billing");
      expect(calls.filter((url) => url === "/dashboard/ws_beta/api/billing")).toHaveLength(1);
      expect(text()).toContain("40.00 / 100.00");
      expect(text()).toContain("30.00");
      expect(text()).not.toContain("37.50 / 100.00");
      expect(text()).not.toContain("31.00");

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("the billing card rides the quota face only in SaaS, and self-hosted starts no billing read", async () => {
    for (const [deploymentMode, present] of [
      ["saas", true],
      ["self-hosted", false],
    ] as const) {
      const { win, cleanup } = installDom(`http://localhost${PATH}`);
      const realFetch = globalThis.fetch;
      const calls: string[] = [];
      globalThis.fetch = (async (input: unknown) => {
        calls.push(String(input));
        return json({ grants: [] });
      }) as unknown as typeof fetch;
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () =>
          root.render(createElement(WorkspaceSettingsPage, { boot: { ...boot, deploymentMode } })),
        );
        await act(async () => {});
        const text = container.textContent ?? "";
        expect(text.includes(t("en", "workspace.billingHeading")), deploymentMode).toBe(present);
        expect(calls.includes("/dashboard/ws_acme/api/billing"), deploymentMode).toBe(present);
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      }
    }
  });

  test("static card descriptions render while the byte-limit read is pending; its description waits for the GET range", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = globalThis.fetch;
    const boundRead = Promise.withResolvers<Response>();
    const pending = Promise.withResolvers<Response>().promise;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/api/settings/review-usage")) {
        return json({ month: "2026-11", sharedReviews: 12, ownReviews: 0, sharedBot: "available", quota: QUOTA });
      }
      if (url.endsWith("/api/settings/review-input-max-bytes")) return boundRead.promise;
      if (url.endsWith("/api/settings/concurrency") || url.endsWith("/api/settings/check-min-score")) return pending;
      return json({ grants: [] });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await act(async () => {});
      await click(win, pageTabs(container)[1]);
      expect(container.textContent).toContain(t("en", "workspace.concurrencyDescription"));
      expect(container.textContent).toContain(t("en", "workspace.checkMinScoreDescription"));
      expect(container.textContent).not.toContain("{max}");

      await act(async () => {
        boundRead.resolve(json({ max_bytes: 262_144, min: 1, max: WORKFLOW_INPUT_MAX_BYTES, degraded: false }));
      });
      expect(container.textContent).toContain(
        t("en", "workspace.reviewInputMaxBytesDescription", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
      );
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("saving a valid byte bound updates the card without reload; an above-cap refusal keeps the stored value", async () => {
    const page = await mountPage("en");
    await click(page.win, pageTabs(page.container)[1]);
    const input = page.container.querySelector("#workspace-review-input-max-bytes") as unknown as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe(String(WORKFLOW_INPUT_MAX_BYTES));
    expect(page.container.textContent).toContain(
      t("en", "workspace.reviewInputMaxBytesDescription", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
    );
    expect(page.container.textContent).toContain(
      t("en", "workspace.reviewInputMaxBytesRange", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
    );

    const calls: Array<{ method: string; body: string }> = [];
    let stored = WORKFLOW_INPUT_MAX_BYTES;
    const jsonWithStatus = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (inputArg: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "PUT") {
        const body = String(init?.body ?? "");
        calls.push({ method, body });
        const parsed: unknown = JSON.parse(body);
        if (typeof parsed !== "object" || parsed === null || !("max_bytes" in parsed) || typeof parsed.max_bytes !== "number") {
          throw new Error(`unexpected PUT body: ${body}`);
        }
        const next = parsed.max_bytes;
        if (next > WORKFLOW_INPUT_MAX_BYTES) {
          return jsonWithStatus(400, {
            key: "settings.error.reviewInputMaxBytesInvalid",
            params: { min: 1, max: WORKFLOW_INPUT_MAX_BYTES },
            message: "server message never rendered",
          });
        }
        stored = next;
        return jsonWithStatus(200, { max_bytes: stored });
      }
      if (String(inputArg).endsWith("/api/settings/review-input-max-bytes")) {
        return jsonWithStatus(200, { max_bytes: stored, min: 1, max: WORKFLOW_INPUT_MAX_BYTES, degraded: false });
      }
      if (String(inputArg).endsWith("/api/settings/concurrency")) {
        return jsonWithStatus(200, { concurrency: 8, min: 1, max: 32, degraded: false });
      }
      if (String(inputArg).endsWith("/api/settings/check-min-score")) {
        return jsonWithStatus(200, { min_score: 60, min: 3, max: 100, degraded: false });
      }
      return jsonWithStatus(200, { grants: [] });
    }) as unknown as typeof fetch;

    const setValue = Object.getOwnPropertyDescriptor(page.win.HTMLInputElement.prototype, "value")?.set;
    const submit = async (value: string) => {
      await act(async () => {
        setValue?.call(input, value);
        input.dispatchEvent(new page.win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        input.closest("form")?.dispatchEvent(new page.win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
    };

    try {
      await submit("262144");
      expect(calls).toEqual([{ method: "PUT", body: JSON.stringify({ max_bytes: 262144 }) }]);
      expect(stored).toBe(262144);
      expect(input.value).toBe("262144");
      expect(page.container.textContent).toContain(t("en", "workspace.reviewInputMaxBytesSaved"));

      await submit(String(WORKFLOW_INPUT_MAX_BYTES + 1));
      expect(stored).toBe(262144);
      expect(page.container.textContent).toContain(
        t("en", "settings.error.reviewInputMaxBytesInvalid", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
      );
      expect(page.container.textContent).not.toContain("server message never rendered");

      await submit("131072");
      expect(stored).toBe(131072);
      expect(input.value).toBe("131072");
    } finally {
      globalThis.fetch = realFetch;
      await page.close();
    }
  });

  test("a degraded byte-bound read warns and refuses to save the fallback until retried", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = globalThis.fetch;
    let degraded = true;
    const puts: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") {
        puts.push(String(init?.body));
        return json({ max_bytes: 65536 });
      }
      if (String(input).endsWith("/api/settings/review-input-max-bytes")) {
        return json({ max_bytes: WORKFLOW_INPUT_MAX_BYTES, min: 1, max: WORKFLOW_INPUT_MAX_BYTES, degraded });
      }
      if (String(input).endsWith("/api/settings/concurrency")) {
        return json({ concurrency: 8, min: 1, max: 32, degraded: false });
      }
      if (String(input).endsWith("/api/settings/check-min-score")) {
        return json({ min_score: 60, min: 3, max: 100, degraded: false });
      }
      return json({ grants: [] });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot })));
      await act(async () => {});
      await click(win, pageTabs(container)[1]);
      const input = container.querySelector("#workspace-review-input-max-bytes") as unknown as HTMLInputElement;
      expect(input.value).toBe("");
      expect(container.textContent).toContain(
        t("en", "workspace.reviewInputMaxBytesUnreadable", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
      );
      await act(async () => {
        input.closest("form")?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
      expect(puts).toEqual([]);

      degraded = false;
      const form = input.closest("form");
      const retry = [...(form?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === t("en", "common.retry"),
      ) as unknown as DomElement | undefined;
      await click(win, retry);
      expect(input.value).toBe(String(WORKFLOW_INPUT_MAX_BYTES));
      expect(container.textContent).not.toContain(
        t("en", "workspace.reviewInputMaxBytesUnreadable", { min: 1, max: WORKFLOW_INPUT_MAX_BYTES }),
      );
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a plain member sees no review-input-bound control", async () => {
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realFetch = stubPageFetch();
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () =>
        root.render(
          createElement(WorkspaceSettingsPage, {
            boot: { ...boot, memberships: [{ ...boot.memberships![0]!, role: "member" }] },
          }),
        ),
      );
      await click(win, pageTabs(container)[1]);
      expect(container.textContent).toContain(t("en", "workspace.settingsOwnerOnly"));
      expect(container.querySelector("#workspace-review-input-max-bytes")).toBeNull();
      expect(container.textContent).not.toContain(t("en", "workspace.reviewInputMaxBytesHeading"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});
