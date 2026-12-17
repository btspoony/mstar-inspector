import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window } from "happy-dom";
import { t } from "../../src/i18n";
import { BillingCatalogPage } from "../../src/spa/admin/BillingCatalogPage";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

type Sent = { url: string; method: string; body: unknown };
type Respond = (request: Sent) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Surface = {
  win: Window;
  container: DomElement;
  sent: Sent[];
  text: () => string;
  click: (node: DomElement | null) => Promise<void>;
  type: (selector: string, value: string) => Promise<void>;
  close: () => Promise<void>;
};

async function mount(respond: Respond): Promise<Surface> {
  const { win, cleanup } = installDom("http://localhost/_internal_admin");
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Sent = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    return respond(request);
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(BillingCatalogPage, { locale: "en" })));
  await act(async () => {});

  return {
    win,
    container,
    sent,
    text: () => container.textContent ?? "",
    async click(node: DomElement | null) {
      await act(async () => {
        node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
    },
    async type(selector: string, value: string) {
      const input = container.querySelector(selector);
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, value);
        input?.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
    },
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const PLANS = {
  plans: [
    {
      planId: "free",
      name: "Free",
      monthlyPriceCents: 0,
      includedMembers: 5,
      frozen: false,
      snapshot: null,
    },
    {
      planId: "pro",
      name: "Pro",
      monthlyPriceCents: null,
      includedMembers: 5,
      frozen: false,
      snapshot: null,
    },
    {
      planId: "unlimited",
      name: "Unlimited",
      monthlyPriceCents: null,
      includedMembers: null,
      frozen: false,
      snapshot: null,
    },
  ],
};

const PUBLISH_PLAN = {
  planId: "pro",
  name: "Pro",
  catalogVersionId: "pro:2026-12-17T00:00:00.000Z",
  effectiveFrom: "2026-12-17T00:00:00.000Z",
  priceCents: 1200,
  includedMembers: 5,
  appsPerWorkspace: null,
  sharedBotAllowed: true,
  includedCreditMicros: 1_000_000_000,
  creditsUnlimited: false,
  rpPerCredit: 20,
  byokRateBps: 500,
};

function row(surface: Surface, planId: string): DomElement | null {
  return surface.container.querySelector(`[data-slot="billing-plan-row"][data-plan-id="${planId}"]`);
}

function button(surface: Surface, label: string): DomElement | null {
  return (
    [...surface.container.querySelectorAll("button")].find(
      (entry) => entry.textContent?.trim() === label,
    ) ?? null
  ) as unknown as DomElement | null;
}

function buttonDisabled(node: DomElement | null): boolean {
  return (node as unknown as HTMLButtonElement | null)?.disabled === true;
}

describe("BillingCatalogPage", () => {
  test("shows plan prices, unpriced/not-sellable/frozen states and blocks disabled rows", async () => {
    const frozenPlans = {
      plans: PLANS.plans.map((plan) =>
        plan.planId === "pro"
          ? {
              ...plan,
              monthlyPriceCents: 1200,
              frozen: true,
              snapshot: {
                catalogVersionId: "pro:2026-12-01T00:00:00.000Z",
                effectiveFrom: "2026-12-01T00:00:00.000Z",
                priceCents: 1200,
              },
            }
          : plan,
      ),
    };
    const surface = await mount((request) => {
      if (request.url.endsWith("/api/billing/plans")) return json(PLANS);
      return json({ error: "unhandled" }, 404);
    });
    try {
      const text = surface.text();
      expect(text).toContain(t("en", "admin.nav.billingCatalog"));
      expect(text).toContain(t("en", "admin.billingCatalog.statusConfigurable"));
      expect(text).toContain(t("en", "admin.billingCatalog.statusUnpriced"));
      expect(text).toContain(t("en", "admin.billingCatalog.statusNotSellable"));
      expect(text).toContain(
        t("en", "admin.billingCatalog.unpricedHint", { plans: "Pro" }),
      );

      const unlimited = row(surface, "unlimited");
      expect(unlimited).not.toBeNull();
      expect((unlimited?.querySelector("input") as HTMLInputElement | null)?.disabled).toBe(true);
      expect(
        ([...unlimited?.querySelectorAll("button") ?? []].find(
          (entry) => entry.textContent?.trim() === t("en", "admin.billingCatalog.savePrice"),
        ) as HTMLButtonElement | undefined)?.disabled,
      ).toBe(true);
    } finally {
      await surface.close();
    }

    const frozen = await mount(() => json(frozenPlans));
    try {
      expect(frozen.text()).toContain(t("en", "admin.billingCatalog.statusFrozen"));
      expect(frozen.text()).toContain(t("en", "admin.billingCatalog.frozenHint"));
      expect(
        (frozen.container.querySelector('[data-plan-id="pro"] input') as HTMLInputElement | null)
          ?.disabled,
      ).toBe(true);
    } finally {
      await frozen.close();
    }
  });

  test("saves a plan price in cents, rejects invalid USD and reloads the plan state", async () => {
    let saved = false;
    const surface = await mount((request) => {
      if (request.method === "PATCH" && request.url.endsWith("/api/billing/plans/pro/pricing")) {
        saved = true;
        return json({ planId: "pro", monthlyPriceCents: 1200 });
      }
      if (request.url.endsWith("/api/billing/plans")) {
        return json({
          plans: PLANS.plans.map((plan) =>
            plan.planId === "pro" && saved
              ? { ...plan, monthlyPriceCents: 1200 }
              : plan,
          ),
        });
      }
      return json({ error: "unhandled" }, 404);
    });
    try {
      const pro = row(surface, "pro");
      const form = pro?.querySelector("form") ?? null;
      await surface.type('[data-plan-id="pro"] input', "12.345");
      await act(async () => {
        form?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});
      expect(surface.sent.filter((entry) => entry.method === "PATCH")).toHaveLength(0);
      expect(surface.text()).toContain(t("en", "admin.billingCatalog.priceInvalid"));

      await surface.type('[data-plan-id="pro"] input', "12.00");
      await act(async () => {
        form?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});

      const patches = surface.sent.filter((entry) => entry.method === "PATCH");
      expect(patches).toHaveLength(1);
      expect(patches[0]?.url).toBe("/_internal_admin/api/billing/plans/pro/pricing");
      expect(patches[0]?.body).toEqual({ monthlyPriceCents: 1200 });
      expect(surface.text()).toContain(
        t("en", "admin.billingCatalog.priceSaved", { plan: "Pro", price: "$12.00" }),
      );
      expect(
        surface.sent.filter(
          (entry) => entry.method === "GET" && entry.url.endsWith("/api/billing/plans"),
        ),
      ).toHaveLength(2);
    } finally {
      await surface.close();
    }
  });

  test("previews with dry-run, requires explicit confirmation, then publishes", async () => {
    const surface = await mount((request) => {
      if (request.url.endsWith("/api/billing/plans")) return json(PLANS);
      if (request.method === "POST" && request.url.endsWith("/api/billing/catalog/publish")) {
        const body = request.body as { dryRun?: boolean; confirm?: boolean };
        if (body.dryRun === true) {
          return json({
            dryRun: true,
            previewDigest: "a".repeat(64),
            plans: [{ ...PUBLISH_PLAN, willPublish: true }],
          });
        }
        return json({ dryRun: false, plans: [PUBLISH_PLAN] });
      }
      return json({ error: "unhandled" }, 404);
    });
    try {
      await surface.click(button(surface, t("en", "admin.billingCatalog.previewAction")));
      const previewCalls = surface.sent.filter((entry) => entry.method === "POST");
      expect(previewCalls).toHaveLength(1);
      expect(previewCalls[0]?.body).toEqual({ dryRun: true });
      expect(surface.text()).toContain(
        t("en", "admin.billingCatalog.previewResult", {
          plan: "Pro",
          action: t("en", "admin.billingCatalog.willPublish"),
          version: PUBLISH_PLAN.catalogVersionId,
          price: "$12.00",
        }),
      );

      const publish = button(surface, t("en", "admin.billingCatalog.publishAction"));
      expect(buttonDisabled(publish)).toBe(true);

      const confirm = surface.container.querySelector('input[name="confirmPublish"]');
      await surface.click(confirm as unknown as DomElement | null);
      expect(buttonDisabled(button(surface, t("en", "admin.billingCatalog.publishAction")))).toBe(false);

      await surface.click(button(surface, t("en", "admin.billingCatalog.publishAction")));
      const posts = surface.sent.filter((entry) => entry.method === "POST");
      expect(posts).toHaveLength(2);
      expect(posts[1]?.body).toEqual({ confirm: true, previewDigest: "a".repeat(64) });
      expect(surface.text()).toContain(t("en", "admin.billingCatalog.publishSaved"));
      expect(surface.text()).toContain(
        t("en", "admin.billingCatalog.publishResult", {
          plan: "Pro",
          version: PUBLISH_PLAN.catalogVersionId,
          price: "$12.00",
        }),
      );
    } finally {
      await surface.close();
    }
  });

  test("shows the unpriced refusal when publishing fails with 409", async () => {
    const surface = await mount((request) => {
      if (request.url.endsWith("/api/billing/plans")) return json(PLANS);
      if (request.method === "POST") {
        const body = request.body as { dryRun?: boolean };
        if (body.dryRun === true) {
          return json({
            dryRun: true,
            previewDigest: "b".repeat(64),
            plans: [{ ...PUBLISH_PLAN, willPublish: true }],
          });
        }
        return json({ error: "billing_plan_unpriced", planId: "pro" }, 409);
      }
      return json({ error: "unhandled" }, 404);
    });
    try {
      await surface.click(button(surface, t("en", "admin.billingCatalog.previewAction")));
      await surface.click(
        surface.container.querySelector('input[name="confirmPublish"]') as unknown as DomElement | null,
      );
      await surface.click(button(surface, t("en", "admin.billingCatalog.publishAction")));
      expect(surface.text()).toContain(t("en", "admin.billingCatalog.errorUnpriced"));
    } finally {
      await surface.close();
    }
  });
});
