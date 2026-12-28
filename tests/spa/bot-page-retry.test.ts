/**
 * F14: the model-failure / retry contract, pinned by MOUNTING `BotDetailPage`.
 *
 * The previous version of this file called `fetch` and asserted a locally
 * built array — it proved nothing about the page. This one renders the real
 * page against a stubbed network and walks the three states in order:
 *
 *   failure → the editor shows a visible error and the rest of the page still
 *             renders;
 *   retry   → both affected reads are re-issued;
 *   success → the editor becomes usable.
 */
import { describe, expect, test } from "bun:test";
import { type Element as DomElement } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { BotDetailPage } from "../../src/spa/pages/BotDetailPage";
import { installDom } from "./dom";

const BOOT: SpaBoot = { locale: "en", login: "mallory", name: "Mallory" };

const BOT_PAYLOAD = {
  can_manage: true,
  owned: true,
  archived: false,
  app: {
    github_app_id: null,
    id: "bot-1",
    name: "Team bot",
    description: "The team's review bot.",
    status: null,
    scope: "owned",
    sandbox_image_id: "omp",
    last_webhook_at: null,
    github_name: null,
    github_slug: null,
    github_description: null,
    github_html_url: null,
    github_avatar_url: null,
    github_metadata_synced_at: null,
  },
  installations: [],
  keys: [],
  model_chain: null,
  model_roles: {},
  model_chains: [],
  custom_providers: [],
  configured_providers: [],
  provider_catalog_version: "f14-catalog",
  provider_eligibility: {},
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
  overview: {
    provider_workspace: "Acme",
    month_used_rp: 0,
    plan_monthly_rp: null,
    effective_ceiling: null,
    default_chain: null,
    mounted_apps: [],
  },
};

const MODELS_OK = {
  groups: [{ provider: "anthropic", source: "verified", selectors: ["anthropic/f14-model"] }],
};

type FixtureWindow = ReturnType<typeof installDom>["win"];

/** Activate the config face, where the model options live. */
async function openConfig(win: FixtureWindow, scope: ParentNode): Promise<void> {
  const tab = [...scope.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent === t("en", "botDetail.tab.config"),
  );
  if (tab === undefined) return;
  const pointer = (type: string) => new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const events = [pointer("pointerdown"), mouse("mousedown"), pointer("pointerup"), mouse("mouseup"), mouse("click")] as unknown as Event[];
  await act(async () => {
    for (const event of events) tab.dispatchEvent(event);
  });
  for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
}

/** A click against the mounted happy-dom document (the fixture's own Event). */
async function click(win: FixtureWindow, node: DomElement | null): Promise<void> {
  await act(async () => {
    node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await act(async () => {});
}

describe("F14 — BotDetailPage keeps a models failure visible and retries it", () => {
  test("the retry re-reads ONLY the options: unsaved drafts and chain rows survive, no second bot GET", async () => {
    const { win, cleanup } = installDom("https://worker.local/dashboard/acme/bots/bot-1");
    const realFetch = globalThis.fetch;
    let modelsCalls = 0;
    let botGets = 0;
    let modelsShouldFail = true;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("/api/review-bots/bot-1/bot")) {
        botGets += 1;
        return Response.json(BOT_PAYLOAD);
      }
      if (url.endsWith("/api/review-bots/bot-1/models")) {
        modelsCalls += 1;
        return modelsShouldFail
          ? new Response("unavailable", { status: 503 })
          : Response.json(MODELS_OK);
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(BotDetailPage, { boot: BOOT, botId: "bot-1" })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      await openConfig(win, container as unknown as ParentNode);

      // 1. THE PAGE RENDERED: the bot's own facts are on screen even though the
      //    models read failed — the failure is not fatal to the page.
      expect(container.textContent).toContain("Team bot");
      // The rest of the page rendered: the overview's own facts are present.
      expect(container.textContent).toContain(t("en", "botDetail.usage.source"));
      expect(container.textContent).toContain("Acme");

      // 2. THE FAILURE IS VISIBLE on the editor, with its retry affordance —
      //    not silently flattened into "no models configured".
      expect(container.textContent).toContain(t("en", "bots.modelsFailed"));
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "common.retry"),
      );
      expect(retry).toBeDefined();
      const callsBeforeRetry = modelsCalls;

      // 2b. OPEN the identity name row's inline editor and TYPE A DRAFT — the
      //     retry must not discard it.
      const nameRow = [...container.querySelectorAll('[data-slot="settings-row"]')].find(
        (row) => row.querySelector("h3")?.textContent === t("en", "botDetail.identity.name"),
      ) as HTMLElement | undefined;
      expect(nameRow).toBeDefined();
      const editName = nameRow!.querySelector("button[data-slot='settings-row-edit']") as HTMLButtonElement;
      await act(async () => {
        editName.click();
      });
      const nameInput = nameRow!.querySelector("input") as HTMLInputElement;
      expect(nameInput).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
        setter?.call(nameInput, "Renamed in progress");
        nameInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      expect(nameInput.value).toBe("Renamed in progress");
      const botGetsBefore = botGets;

      // 3. RETRY RE-READS THE OPTIONS ONLY and, this time, succeeds: the error
      //    clears, the DRAFT SURVIVES, and the bot payload is not re-read.
      modelsShouldFail = false;
      if (retry !== undefined) {
        // happy-dom's element type differs nominally from the DOM's; the node
        // came from this window's own query, so the cast is structural only.
        const retryNode = retry as unknown as DomElement;
        await click(win, retryNode);
      }
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(modelsCalls).toBeGreaterThan(callsBeforeRetry);
      expect(container.textContent).not.toContain(t("en", "bots.modelsFailed"));
      expect(container.textContent).toContain("Team bot");
      // THE CONTRACT: no second bot GET, and the typed draft survived the retry.
      expect(botGets).toBe(botGetsBefore);
      expect(nameInput.value).toBe("Renamed in progress");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("a malformed models body is an error too, never an empty catalog", async () => {
    const { win, cleanup } = installDom("https://worker.local/dashboard/acme/bots/bot-1");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("/api/review-bots/bot-1/bot")) return Response.json(BOT_PAYLOAD);
      if (url.endsWith("/api/review-bots/bot-1/models")) return Response.json({ groups: "nope" });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(createElement(BotDetailPage, { boot: BOOT, botId: "bot-1" })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      await openConfig(win, container as unknown as ParentNode);
      expect(container.textContent).toContain("Team bot");
      expect(container.textContent).toContain(t("en", "bots.modelsFailed"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

/**
 * QC F3-3: the bot payload is the page. A held `/api/models` must not delay the
 * overview, and only the editable owner face ever issues that read at all.
 */
describe("QC F3-3 — options never gate the page", () => {
  async function mountHeld(payload: Record<string, unknown>) {
    const { win, cleanup } = installDom("https://worker.local/dashboard/acme/bots/bot-1");
    const realFetch = globalThis.fetch;
    let modelsCalls = 0;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("/api/review-bots/bot-1/bot")) return Response.json(payload);
      if (url.endsWith("/api/review-bots/bot-1/models")) {
        modelsCalls += 1;
        // Held forever: a pending options read must leave the page usable.
        return new Promise<Response>(() => {});
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(BotDetailPage, { boot: BOOT, botId: "bot-1" })));
    for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    await openConfig(win, container as unknown as ParentNode);
    return {
      container,
      modelsCalls: () => modelsCalls,
      text: () => container.textContent ?? "",
      async close() {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("the consumer overview renders while the options read is still pending, and never issues it", async () => {
    const page = await mountHeld({ ...BOT_PAYLOAD, can_manage: false, owned: false });
    try {
      // Rendered from the bot payload alone.
      expect(page.text()).toContain("Team bot");
      expect(page.text()).toContain(t("en", "botDetail.usage.source"));
      expect(page.container.querySelector('[role="tablist"]')).toBeNull();
      // The consumer face has no options to show, so it asks for none.
      expect(page.modelsCalls()).toBe(0);
    } finally {
      await page.close();
    }
  });

  test("the owner page is usable while the options read is pending, and shows the editor's own loading state", async () => {
    const page = await mountHeld(BOT_PAYLOAD);
    try {
      expect(page.text()).toContain("Team bot");
      expect(page.text()).toContain(t("en", "botDetail.usage.source"));
      expect(page.modelsCalls()).toBe(1);
      // The only thing pending is the chain editor's option list.
      expect(page.text()).toContain(t("en", "settings.modelChains"));
    } finally {
      await page.close();
    }
  });
});
