import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t, type DictionaryKey, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { formatCreditMicros } from "../../src/spa/pages/data";
import { clearQueryCache } from "../../src/spa/query-cache";
import {
  WorkspaceBillingProvider,
  useWorkspaceBilling,
  type WorkspaceBillingContextValue,
} from "../../src/spa/workspace-billing";
import { TopUpCreditsModal } from "../../src/spa/components/TopUpCreditsModal";
import { installDom } from "./dom";

/**
 * Modal/context conventions pinned by these tests:
 * - `TopUpCreditsModal` takes no required props, consumes `WorkspaceBillingContext`,
 *   and reads `locale` from context (or provider `boot.locale`).
 * - Pack options use `role="radio"` with `aria-checked`; stepper input is
 *   `input[type="number"]` inside the same wrapper as its -/+ buttons.
 * - EN checkout submit CTA contains `"checkout"`; unavailable copy uses
 *   dictionary key `workspace.topUpUnavailable`; named checkout error codes
 *   map to `workspace.topUpError*` keys below (EN and ZH both translated).
 * - Data slots / dictionary keys used by this suite for T2–T3 implementers:
 *   `workspace.topUpUnavailable`, `workspace.topUpErrorCheckoutClosed`,
 *   `workspace.topUpErrorSubscriptionPastDue`, `workspace.topUpErrorPackNotSellable`,
 *   `workspace.topUpErrorNotApplicable`, `workspace.topUpErrorGatewayUnconfigured`.
 */

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type PackInput = {
  id: string;
  name: string;
  creditMicros: number;
  priceCents: number;
  maxQuantity: number;
  sortOrder: number;
  packVersionId: string;
};

const SYNTH_PACKS: PackInput[] = [
  {
    id: "pack_synth_alpha",
    name: "Alpha Runtime Pack",
    creditMicros: 80_000_000,
    priceCents: 2000,
    maxQuantity: 8,
    sortOrder: 10,
    packVersionId: "pack_synth_alpha:v1",
  },
  {
    id: "pack_synth_beta",
    name: "Beta Runtime Pack",
    creditMicros: 50_000_000,
    priceCents: 1000,
    maxQuantity: 8,
    sortOrder: 20,
    packVersionId: "pack_synth_beta:v1",
  },
  {
    id: "pack_synth_gamma",
    name: "Gamma Runtime Pack",
    creditMicros: 160_000_000,
    priceCents: 2560,
    maxQuantity: 4,
    sortOrder: 30,
    packVersionId: "pack_synth_gamma:v1",
  },
];

const billingPayload = (options: { planId?: string; pastDue?: boolean } = {}) => ({
  workspaceId: "ws_acme",
  plan: { id: options.planId ?? "pro", name: (options.planId ?? "pro") === "free" ? "Free" : "Pro" },
  billingConfigured: true,
  subscription: {
    status: "active",
    paymentStatus: options.pastDue ? "past_due" : "current",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: options.pastDue ? new Date(Date.now() - 3_600_000).toISOString() : null,
  },
  credits: { balanceMicros: 40_000_000, reservedMicros: 0, includedRemainingMicros: 40_000_000 },
  lowBalanceWarningPercent: 22,
  pendingFreeGrant: null,
  lots: [],
  ledger: [],
});

const usagePayload = {
  month: "2026-12",
  sharedReviews: 4,
  ownReviews: 1,
  sharedBot: "available",
  plan: { id: "pro", name: "Pro" },
  usageBreakdown: { sharedCreditsMicros: 10_000_000, ownCreditsMicros: 2_000_000 },
  quota: null,
};

const HANDOFF = {
  commandId: "cmd_topup_synth_1",
  handoffUrl: "https://billing-gateway.example.test/checkout/session",
  payload: "eyJ2ZXJzaW9uIjoxLCJraW5kIjoidG9wdXAifQ",
  signature: "b".repeat(64),
};

const handoffResponse = (overrides: Record<string, unknown> = {}) =>
  json({ ...HANDOFF, ...overrides });

type FormRecord = { method: string; action: string; inputs: Record<string, string> };
type FetchCall = { url: string; method: string; body: Record<string, unknown> | null };

type ScenarioOptions = {
  locale?: Locale;
  packs?: PackInput[];
  checkoutOpen?: boolean;
  pastDue?: boolean;
  role?: "owner" | "admin" | "member";
  planId?: string;
  checkoutHandler?: (call: FetchCall, attempt: number) => Response | Promise<Response>;
};

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await act(async () => {});
}

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  expect(node).toBeTruthy();
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
  const mouse = (type: string) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  await act(async () => {
    node?.dispatchEvent(pointer("pointerdown") as unknown as Event);
    node?.dispatchEvent(mouse("mousedown") as unknown as Event);
    node?.dispatchEvent(pointer("pointerup") as unknown as Event);
    node?.dispatchEvent(mouse("mouseup") as unknown as Event);
    node?.dispatchEvent(mouse("click") as unknown as Event);
  });
  await flush(8);
}

async function mountModalScenario(options: ScenarioOptions = {}) {
  const locale = options.locale ?? "en";
  const role = options.role ?? "owner";
  const planId = options.planId ?? "pro";
  const packs = options.packs ?? SYNTH_PACKS;
  const checkoutOpen = options.checkoutOpen ?? true;
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings?tab=plan-usage");
  clearQueryCache();
  const boot: SpaBoot = {
    locale,
    login: "synthetic-user",
    name: "Synthetic User",
    workspaceRef: "ws_acme",
    deploymentMode: "saas",
    supportGrants: [],
    memberships: [
      {
        id: "ws_acme",
        slug: "acme",
        name: "Acme",
        role,
        plan: planId === "free" ? "Free" : "Pro",
        planId,
      },
    ],
  };
  (win as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;

  const calls: FetchCall[] = [];
  const submissions: FormRecord[] = [];
  let checkoutAttempts = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const call: FetchCall = { url: `${url.pathname}${url.search}`, method, body };
    calls.push(call);

    if (url.pathname.endsWith("/api/billing/catalog")) {
      return json({ checkoutOpen, plans: [], packs });
    }
    if (url.pathname.endsWith("/api/billing/subscription/portal")) {
      return handoffResponse({ commandId: "cmd_portal_synth_1" });
    }
    if (url.pathname.endsWith("/api/billing/top-up/checkout")) {
      checkoutAttempts += 1;
      return options.checkoutHandler
        ? options.checkoutHandler(call, checkoutAttempts)
        : handoffResponse();
    }
    if (url.pathname.endsWith("/api/settings/review-usage")) return json(usagePayload);
    if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
      return json({ items: [], nextCursor: null });
    }
    if (url.pathname.endsWith("/api/billing")) return json(billingPayload({ planId, pastDue: options.pastDue }));
    return json({ error: "unhandled" }, 404);
  }) as typeof fetch;

  const realSubmit = win.HTMLFormElement.prototype.submit;
  win.HTMLFormElement.prototype.submit = function recordSubmit(this: HTMLFormElement) {
    const inputs: Record<string, string> = {};
    for (const input of this.querySelectorAll("input")) {
      if (input.name !== "") inputs[input.name] = input.value;
    }
    submissions.push({ method: this.method.toUpperCase(), action: this.action, inputs });
  };

  let context: WorkspaceBillingContextValue | null = null;
  function Capture() {
    context = useWorkspaceBilling();
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(
      <WorkspaceBillingProvider boot={boot} workspaceRef="ws_acme">
        <Capture />
        <TopUpCreditsModal />
      </WorkspaceBillingProvider>,
    );
  });
  await flush(12);

  const getContext = (): WorkspaceBillingContextValue => {
    if (context === null) throw new Error("context missing");
    return context;
  };
  const dialog = (): HTMLElement | null =>
    win.document.querySelector('[role="dialog"]') as HTMLElement | null;

  return {
    win: win as unknown as Window,
    calls,
    submissions,
    dialog,
    dialogText: () => dialog()?.textContent ?? "",
    openModal: async (returnPath?: string) => {
      await act(async () => {
        getContext().openModal(returnPath === undefined ? undefined : { returnPath });
      });
      await flush(10);
      expect(dialog(), "top-up dialog should be open").not.toBeNull();
    },
    radios: () =>
      [...(dialog()?.querySelectorAll('[role="radio"]') ?? [])] as Element[],
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      win.HTMLFormElement.prototype.submit = realSubmit;
      clearQueryCache();
      cleanup();
    },
  };
}

function checkoutButtons(dialog: HTMLElement | null): HTMLButtonElement[] {
  if (dialog === null) return [];
  return [...dialog.querySelectorAll("button")].filter(
    (button) => !button.matches('[role="radio"]') && /checkout/i.test(button.textContent ?? ""),
  ) as HTMLButtonElement[];
}

function primaryCheckoutButton(dialog: HTMLElement | null): HTMLButtonElement {
  const candidates = checkoutButtons(dialog);
  expect(candidates.length, "one modal checkout CTA").toBeGreaterThanOrEqual(1);
  return candidates.at(-1)!;
}

function stepper(dialog: HTMLElement | null): {
  input: HTMLInputElement;
  dec: HTMLButtonElement;
  inc: HTMLButtonElement;
} {
  expect(dialog).not.toBeNull();
  const input = dialog!.querySelector('input[type="number"]') as HTMLInputElement | null;
  expect(input, "quantity input").not.toBeNull();
  const buttons = [...input!.parentElement!.querySelectorAll("button")] as HTMLButtonElement[];
  expect(buttons.length).toBeGreaterThanOrEqual(2);
  const dec = buttons.find((b) => /decrease|减少/i.test(b.getAttribute("aria-label") ?? "")) ?? buttons[0]!;
  const inc = buttons.find((b) => /increase|增加/i.test(b.getAttribute("aria-label") ?? "")) ?? buttons.at(-1)!;
  return { input: input!, dec, inc };
}

const per100Label = (pack: PackInput): string =>
  `$${((pack.priceCents * 1_000_000) / pack.creditMicros).toFixed(2)}`;

describe("TopUpCreditsModal runtime catalog rendering", () => {
  test("renders sorted active runtime packs with per-100 rate and baseline savings, never a fixed pack list", async () => {
    const shuffled = [SYNTH_PACKS[2]!, { ...SYNTH_PACKS[0]!, sortOrder: 15 }, SYNTH_PACKS[1]!];
    const view = await mountModalScenario({ locale: "en", packs: shuffled });
    try {
      await view.openModal();
      const expected = shuffled.slice().sort((a, b) => a.sortOrder - b.sortOrder);
      const baseline = expected.reduce((min, pack) => (pack.creditMicros < min.creditMicros ? pack : min));

      const radios = view.radios();
      expect(radios.length).toBe(expected.length);
      radios.forEach((radio, index) => {
        const pack = expected[index]!;
        const text = radio.textContent ?? "";
        expect(text).toContain(pack.name);
        expect(text).toContain(`$${(pack.priceCents / 100).toFixed(2)}`);
        expect(text).toContain(per100Label(pack));

        const beatsBaseline =
          pack.priceCents * baseline.creditMicros < baseline.priceCents * pack.creditMicros;
        const savingsPct = Math.round(
          (1 - (pack.priceCents / pack.creditMicros) / (baseline.priceCents / baseline.creditMicros)) * 100,
        );
        if (beatsBaseline && savingsPct > 0) {
          expect(text).toContain("Save");
          expect(text).toContain(`${savingsPct}%`);
        } else {
          expect(text).not.toMatch(/Save\s+\d+%/);
        }
      });

      expect(view.dialogText()).toContain("Never expires");
      // The smallest-creditMicros pack is the baseline even though it is second by sortOrder.
      expect(radios[0]!.textContent).toContain("Alpha Runtime Pack");
      expect(radios[1]!.textContent).toContain("Beta Runtime Pack");
    } finally {
      await view.close();
    }
  });

  test("shows runtime packs and Never-expires copy in zh_CN without prototype pack sizes", async () => {
    const view = await mountModalScenario({ locale: "zh_CN" });
    try {
      await view.openModal();
      const radios = view.radios();
      expect(radios.length).toBe(SYNTH_PACKS.length);
      for (const [index, pack] of SYNTH_PACKS.slice().sort((a, b) => a.sortOrder - b.sortOrder).entries()) {
        expect(radios[index]!.textContent).toContain(pack.name);
      }
      expect(view.dialogText()).toContain("永不过期");
      expect(view.dialogText()).not.toContain("Never expires");
    } finally {
      await view.close();
    }
  });

  test("renders a different synthetic pack catalog purely from props context", async () => {
    const tinyCatalog: PackInput[] = [
      {
        id: "pack_odd_entry",
        name: "Odd Entry Bundle",
        creditMicros: 33_000_000,
        priceCents: 790,
        maxQuantity: 3,
        sortOrder: 2,
        packVersionId: "pack_odd_entry:v9",
      },
      {
        id: "pack_odd_bulk",
        name: "Odd Bulk Bundle",
        creditMicros: 99_000_000,
        priceCents: 1500,
        maxQuantity: 3,
        sortOrder: 1,
        packVersionId: "pack_odd_bulk:v9",
      },
    ];
    const view = await mountModalScenario({ packs: tinyCatalog });
    try {
      await view.openModal();
      const radios = view.radios();
      expect(radios).toHaveLength(2);
      expect(radios[0]!.textContent).toContain("Odd Bulk Bundle");
      expect(radios[1]!.textContent).toContain("Odd Entry Bundle");
      expect(view.dialogText()).not.toContain("Alpha Runtime Pack");
    } finally {
      await view.close();
    }
  });
});

describe("TopUpCreditsModal quantity stepper and live totals", () => {
  test("bounds quantity to runtime 1..maxQuantity and updates total Credits and USD", async () => {
    const view = await mountModalScenario({ locale: "en" });
    const target = SYNTH_PACKS[2]!; // maxQuantity 4, 160 Credits, $25.60 — non-prototype values
    try {
      await view.openModal();
      const radio = view.radios().find((item) => item.textContent?.includes(target.name));
      await click(view.win, radio);
      const selected = view.radios().find((item) => item.textContent?.includes(target.name))!;
      expect(selected.getAttribute("aria-checked")).toBe("true");

      let controls = stepper(view.dialog());
      expect(controls.input.value).toBe("1");
      expect(controls.input.getAttribute("min")).toBe("1");
      expect(Number(controls.input.getAttribute("max"))).toBe(target.maxQuantity);
      expect(controls.dec.disabled).toBe(true);

      await click(view.win, controls.inc);
      controls = stepper(view.dialog());
      expect(controls.input.value).toBe("2");
      expect(controls.dec.disabled).toBe(false);
      expect(view.dialogText()).toContain("320");
      expect(view.dialogText()).toContain("$51.20");

      for (let i = 0; i < 5; i += 1) await click(view.win, controls.inc);
      controls = stepper(view.dialog());
      expect(controls.input.value).toBe(String(target.maxQuantity));
      expect(controls.inc.disabled).toBe(true);
      expect(view.dialogText()).toContain("640");
      expect(view.dialogText()).toContain("$102.40");

      await click(view.win, controls.dec);
      controls = stepper(view.dialog());
      expect(controls.input.value).toBe(String(target.maxQuantity - 1));
    } finally {
      await view.close();
    }
  });
});

describe("TopUpCreditsModal Past Due and unavailable states", () => {
  for (const locale of ["en", "zh_CN"] as const) {
    test(`Past Due shows localized Manage subscription portal handoff and never top-up checkout (${locale})`, async () => {
      const view = await mountModalScenario({ locale, pastDue: true, planId: "pro" });
      try {
        await view.openModal();
        const manageLabel = t(locale, "workspace.billingManage");
        const manageButton = [...view.dialog()!.querySelectorAll("button")].find((button) =>
          button.textContent?.includes(manageLabel),
        );
        expect(manageButton).toBeTruthy();

        const topUpPostsBefore = view.calls.filter((c) => c.url.endsWith("/api/billing/top-up/checkout")).length;
        await click(view.win, manageButton);
        await flush(10);

        const portalPosts = view.calls.filter(
          (c) => c.method === "POST" && c.url.endsWith("/api/billing/subscription/portal"),
        );
        expect(portalPosts).toHaveLength(1);
        const topUpPostsAfter = view.calls.filter((c) => c.url.endsWith("/api/billing/top-up/checkout")).length;
        expect(topUpPostsAfter).toBe(topUpPostsBefore);
        expect(view.submissions).toHaveLength(1);
        expect(view.submissions[0]!.method).toBe("POST");
        expect(view.submissions[0]!.action.startsWith("https://")).toBe(true);
      } finally {
        await view.close();
      }
    });

    test(`member opening modal sees localized read-only guidance and no purchase checkout (${locale})`, async () => {
      const view = await mountModalScenario({ locale, role: "member", planId: "free" });
      try {
        await view.openModal();
        expect(view.dialogText()).toContain(t(locale, "workspace.billingReadOnlyHint"));
        for (const button of checkoutButtons(view.dialog())) {
          if (!button.disabled) await click(view.win, button);
        }
        expect(view.calls.filter((c) => c.url.endsWith("/api/billing/top-up/checkout"))).toHaveLength(0);
      } finally {
        await view.close();
      }
    });

    for (const unavailable of ["empty-packs", "closed-checkout"] as const) {
      test(`calm unavailable copy and zero checkout POST when ${unavailable} (${locale})`, async () => {
        const view = await mountModalScenario({
          locale,
          packs: unavailable === "empty-packs" ? [] : SYNTH_PACKS,
          checkoutOpen: unavailable === "closed-checkout" ? false : true,
        });
        const key = "workspace.topUpUnavailable" as DictionaryKey;
        try {
          expect(t("en", key)).not.toBe(t("zh_CN", key));
          await view.openModal();
          expect(view.dialogText()).toContain(t(locale, key));
          for (const button of checkoutButtons(view.dialog())) {
            if (!button.disabled) await click(view.win, button);
          }
          expect(view.calls.filter((c) => c.url.endsWith("/api/billing/top-up/checkout"))).toHaveLength(0);
        } finally {
          await view.close();
        }
      });
    }
  }
});

describe("TopUpCreditsModal checkout contract, handoff and intent keys", () => {
  const ERRORS = [
    { status: 403, code: "billing_checkout_closed", key: "workspace.topUpErrorCheckoutClosed" },
    { status: 409, code: "billing_subscription_past_due", key: "workspace.topUpErrorSubscriptionPastDue" },
    { status: 409, code: "billing_pack_not_sellable", key: "workspace.topUpErrorPackNotSellable" },
    { status: 409, code: "billing_topup_not_applicable", key: "workspace.topUpErrorNotApplicable" },
    { status: 503, code: "billing_gateway_unconfigured", key: "workspace.topUpErrorGatewayUnconfigured" },
  ] as const;

  for (const locale of ["en", "zh_CN"] as const) {
    for (const item of ERRORS) {
      test(`maps ${item.status} ${item.code} to localized copy without raw code (${locale})`, async () => {
        const errorKey = item.key as DictionaryKey;
        expect(t("en", errorKey)).not.toBe(t("zh_CN", errorKey));
        const view = await mountModalScenario({
          locale,
          checkoutHandler: () => json({ error: item.code }, item.status),
        });
        try {
          await view.openModal();
          await click(view.win, primaryCheckoutButton(view.dialog()));
          await flush(8);
          expect(view.dialog(), "dialog stays mounted with error feedback").not.toBeNull();
          expect(view.dialogText()).toContain(t(locale, errorKey));
          expect(view.dialogText()).not.toContain(item.code);
        } finally {
          await view.close();
        }
      });
    }
  }

  test("posts { packId, quantity, intentKey, returnPath } only and submits an HTTPS hidden POST form", async () => {
    const returnPath = "/dashboard/ws_acme/repos/7?tab=pull-requests&pr=acme%2Fweb%2F42";
    const view = await mountModalScenario({});
    const target = SYNTH_PACKS[2]!;
    try {
      await view.openModal(returnPath);
      const radio = view.radios().find((item) => item.textContent?.includes(target.name));
      await click(view.win, radio);
      const controls = stepper(view.dialog());
      await click(view.win, controls.inc); // quantity 2

      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(10);

      const posts = view.calls.filter(
        (call) => call.method === "POST" && call.url.endsWith("/api/billing/top-up/checkout"),
      );
      expect(posts).toHaveLength(1);
      const body = posts[0]!.body!;
      expect(body["packId"]).toBe(target.id);
      expect(body["quantity"]).toBe(2);
      expect(typeof body["intentKey"]).toBe("string");
      expect(String(body["intentKey"]).length).toBeGreaterThanOrEqual(8);
      expect(body["returnPath"]).toBe(returnPath);
      expect("planId" in body).toBe(false);
      expect("priceCents" in body).toBe(false);
      expect("creditMicros" in body).toBe(false);

      expect(view.submissions).toHaveLength(1);
      expect(view.submissions[0]).toEqual({
        method: "POST",
        action: HANDOFF.handoffUrl,
        inputs: { payload: HANDOFF.payload, signature: HANDOFF.signature },
      });
      expect(view.win.document.querySelector('form[action*="checkout/session"]')).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("keeps intentKey across retries of one attempt, rotates on quantity/pack change, clears after handoff", async () => {
    let mode: "fail" | "succeed" = "fail";
    const view = await mountModalScenario({
      checkoutHandler: (_call, _attempt) =>
        mode === "fail" ? json({ error: "billing_gateway_unconfigured" }, 503) : handoffResponse(),
    });
    try {
      await view.openModal("/dashboard/ws_acme/settings?tab=plan-usage");
      const target = SYNTH_PACKS[2]!;
      await click(view.win, view.radios().find((item) => item.textContent?.includes(target.name)));
      const controls = stepper(view.dialog());
      await click(view.win, controls.inc); // quantity 2

      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(8);
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(8);

      const posts1 = view.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/billing/top-up/checkout"));
      expect(posts1.length).toBe(2);
      const key1 = posts1[0]!.body!["intentKey"];
      expect(key1).toBeTruthy();
      expect(posts1[1]!.body!["intentKey"]).toBe(key1);
      expect(posts1[1]!.body!["quantity"]).toBe(2);

      // Quantity change starts a new attempt with a new intent key.
      await click(view.win, stepper(view.dialog()).inc);
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(8);
      const posts2 = view.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/billing/top-up/checkout"));
      expect(posts2.at(-1)!.body!["quantity"]).toBe(3);
      const keyAfterQty = posts2.at(-1)!.body!["intentKey"];
      expect(keyAfterQty).not.toBe(key1);

      // Pack change starts another attempt with a new intent key.
      await click(view.win, view.radios().find((item) => item.textContent?.includes(SYNTH_PACKS[1]!.name)));
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(8);
      const posts3 = view.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/billing/top-up/checkout"));
      const keyAfterPack = posts3.at(-1)!.body!["intentKey"];
      expect(posts3.at(-1)!.body!["packId"]).toBe(SYNTH_PACKS[1]!.id);
      expect(keyAfterPack).not.toBe(keyAfterQty);

      // Retry of the same pack/quantity preserves keyAfterPack until handoff succeeds.
      mode = "succeed";
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(10);
      expect(view.submissions.length).toBe(1);
      const posts4 = view.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/billing/top-up/checkout"));
      expect(posts4.at(-1)!.body!["intentKey"]).toBe(keyAfterPack);

      // Intent key was cleared after successful handoff: a subsequent attempt uses a fresh key.
      await view.openModal("/dashboard/ws_acme/settings?tab=plan-usage");
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(8);
      const posts5 = view.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/billing/top-up/checkout"));
      expect(posts5.at(-1)!.body!["intentKey"]).not.toBe(keyAfterPack);
    } finally {
      await view.close();
    }
  });

  test("rejects a non-HTTPS handoff response without submitting a form", async () => {
    const view = await mountModalScenario({
      checkoutHandler: () => handoffResponse({ handoffUrl: "http://insecure-gateway.example.test/checkout" }),
    });
    try {
      await view.openModal();
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(10);
      expect(view.submissions).toEqual([]);
      expect(view.dialog()).not.toBeNull();
    } finally {
      await view.close();
    }
  });

  test("never sends protocol-relative or external returnPath values to checkout", async () => {
    const view = await mountModalScenario({});
    try {
      await view.openModal("//evil.example/steal");
      await click(view.win, primaryCheckoutButton(view.dialog()));
      await flush(10);
      const posts = view.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/billing/top-up/checkout"));
      expect(posts).toHaveLength(1);
      const returnPath = posts[0]!.body!["returnPath"];
      if (returnPath !== undefined) {
        expect(typeof returnPath).toBe("string");
        expect(returnPath).not.toContain("://");
        expect(returnPath).not.toContain("..");
        expect(String(returnPath).startsWith("/dashboard/")).toBe(true);
      }
    } finally {
      await view.close();
    }
  });

  test("composition amount helper stays Credits-formatted (no RP terminology in dialog)", async () => {
    const view = await mountModalScenario({});
    try {
      await view.openModal();
      expect(view.dialogText()).not.toMatch(/\bRP\b|Credits? per RP/);
      expect(formatCreditMicros(50_000_000)).toContain("Credits");
    } finally {
      await view.close();
    }
  });
});
