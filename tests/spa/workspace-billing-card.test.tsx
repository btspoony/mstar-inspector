import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement } from "happy-dom";
import { t } from "../../src/i18n";
import { postJson } from "../../src/spa/api";
import { WorkspaceBillingCard } from "../../src/spa/pages/WorkspaceBillingCard";
import { formatCreditMicros, parseBillingRead, parseSubscriptionActionUrl } from "../../src/spa/pages/data";
import { cachedApiJson } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const PATH = "http://localhost/dashboard/ws_acme/settings";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const BILLING = {
  workspaceId: "ws_acme",
  plan: { id: "pro", name: "Pro" },
  subscription: {
    status: "active",
    paymentStatus: "current",
    currentPeriodStart: "2026-11-15T00:00:00.000Z",
    currentPeriodEnd: "2026-12-15T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: null,
    catalogVersionId: "cat_1",
  },
  credits: { balanceMicros: 12_500_000, reservedMicros: 500_000, includedRemainingMicros: 10_000_000 },
  lots: [
    {
      id: "lot_1",
      source: "subscription",
      grantedMicros: 20_000_000,
      remainingMicros: 10_000_000,
      expiresAt: "2026-12-15T00:00:00.000Z",
      createdAt: "2026-11-15T00:00:00.000Z",
    },
    {
      id: "lot_2",
      source: "comp",
      grantedMicros: 5_000_000,
      remainingMicros: 2_500_000,
      expiresAt: null,
      createdAt: "2026-11-20T00:00:00.000Z",
    },
  ],
  ledger: [
    { id: "e_1", lotId: "lot_1", kind: "grant", amountMicros: 20_000_000, createdAt: "2026-11-15T00:00:00.000Z" },
    { id: "e_2", lotId: "lot_1", kind: "consume", amountMicros: -1_250_000, createdAt: "2026-11-16T00:00:00.000Z" },
  ],
  updatedAt: "2026-11-16T00:00:00.000Z",
};

const withSubscription = (patch: {
  status?: string;
  paymentStatus?: string;
  currentPeriodStart?: string | null;
  currentPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean | number;
  graceUntil?: string | null;
}) => ({
  ...BILLING,
  subscription: { ...BILLING.subscription, ...patch },
});

type Call = { url: string; method: string; body: string };

function stubFetch(handler: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: Call = { url: String(input), method: init?.method ?? "GET", body: String(init?.body ?? "") };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  return calls;
}

async function mountCard(options: {
  respond: (call: Call) => Response;
  deploymentMode?: "self-hosted" | "saas";
  canManage?: boolean;
}) {
  const { win, cleanup } = installDom(PATH);
  const calls = stubFetch(options.respond);
  const assigned: string[] = [];
  const realAssign = win.location.assign.bind(win.location);
  win.location.assign = (url: string | URL) => void assigned.push(String(url));
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const render = () =>
    root.render(
      createElement(WorkspaceBillingCard, {
        locale: "en",
        deploymentMode: options.deploymentMode,
        canManage: options.canManage ?? true,
      }),
    );
  await act(async () => render());
  await act(async () => {});
  const node = container as unknown as DomElement;
  return {
    win,
    calls,
    assigned,
    node,
    text: () => node.textContent ?? "",
    button(label: string) {
      return [...node.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
    },
    async click(label: string) {
      const target = this.button(label);
      await act(async () => {
        target?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
    },
    async close() {
      await act(async () => root.unmount());
      win.location.assign = realAssign;
      cleanup();
    },
  };
}

describe("workspace billing card", () => {
  test("renders Credits with two decimals and never the internal unit", async () => {
    const card = await mountCard({ respond: () => json(BILLING), deploymentMode: "saas" });
    try {
      const text = card.text();
      expect(text).toContain(t("en", "workspace.billingHeading"));
      expect(text).toContain("Pro");
      expect(text).toContain(t("en", "workspace.billingCreditsAvailable"));
      expect(text).toContain(t("en", "workspace.billingCreditsBalance"));
      // Gross 12.50 minus the 0.50 reserved for a running review.
      expect(text).toContain("12.00 Credits");
      expect(text).toContain("12.50 Credits");
      expect(text).toContain(t("en", "workspace.billingCreditsIncluded"));
      expect(text).toContain("10.00 Credits");
      expect(text).toContain(t("en", "workspace.billingCreditsReserved"));
      expect(text).toContain("0.50 Credits");
      expect(text).toContain(t("en", "workspace.billingPeriodValue", { start: "2026-11-15", end: "2026-12-15" }));
      expect(text).toContain(t("en", "workspace.billingStatusActive"));
      expect(text).toContain(t("en", "workspace.billingLotSourceSubscription"));
      expect(text).toContain(t("en", "workspace.billingLotAmounts", { remaining: "10.00 Credits", granted: "20.00 Credits" }));
      expect(text).toContain(t("en", "workspace.billingLotNever"));
      expect(text).toContain(t("en", "workspace.billingLedgerKindConsume"));
      expect(text).toContain("-1.25 Credits");
      expect(text).toContain("+20.00 Credits");
      expect(text).not.toMatch(/\bRP\b/);
    } finally {
      await card.close();
    }
  });

  test("shows loading, then the load failure that a drifted payload produces", async () => {
    let settle: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    const { win, cleanup } = installDom(PATH);
    try {
      globalThis.fetch = (async () => pending) as unknown as typeof fetch;
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceBillingCard, { locale: "en", deploymentMode: "saas", canManage: true })));
      expect(container.textContent ?? "").toContain(t("en", "common.loading"));

      await act(async () => settle(json({})));
      await act(async () => {});
      expect(container.textContent ?? "").toContain(t("en", "common.loadFailed"));
      await act(async () => root.unmount());
    } finally {
      cleanup();
    }

    const failed = await mountCard({ respond: () => json({ error: "boom" }, 500), deploymentMode: "saas" });
    try {
      expect(failed.text()).toContain(t("en", "common.loadFailed"));
    } finally {
      await failed.close();
    }
  });

  test("a failed first read retries in place without leaving the card", async () => {
    let attempt = 0;
    const card = await mountCard({
      respond: () => {
        attempt += 1;
        return attempt === 1 ? json({ error: "boom" }, 500) : json(BILLING);
      },
      deploymentMode: "saas",
    });
    try {
      expect(card.text()).toContain(t("en", "common.loadFailed"));
      expect(card.button(t("en", "common.retry"))).toBeDefined();
      await card.click(t("en", "common.retry"));
      expect(card.text()).toContain(t("en", "workspace.billingHeading"));
      expect(card.text()).toContain("12.50 Credits");
      expect(card.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    } finally {
      await card.close();
    }
  });

  test("a read failure after an accepted command keeps its notice and retries only the read", async () => {
    let reads = 0;
    const card = await mountCard({
      respond: (call) => {
        if (call.method === "POST") return json({ commandId: "cmd" });
        reads += 1;
        // The command's re-read fails; the retry is the next GET.
        return reads === 2 ? json({ error: "boom" }, 500) : json(BILLING);
      },
      deploymentMode: "saas",
    });
    try {
      await card.click(t("en", "workspace.billingCancel"));
      expect(card.text()).toContain(t("en", "common.loadFailed"));
      // The server accepted the command, so that answer survives the fault.
      expect(card.text()).toContain(t("en", "workspace.billingCommandSent"));
      await card.click(t("en", "common.retry"));
      expect(card.text()).not.toContain(t("en", "common.loadFailed"));
      expect(card.text()).toContain(t("en", "workspace.billingStatusActive"));
      // One command only: the retry re-read the state, it did not resend.
      expect(card.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally {
      await card.close();
    }
  });

  test("a pending retry leaves no command available against the stale read", async () => {
    let reads = 0;
    let settleRetry: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      settleRetry = resolve;
    });
    const card = await mountCard({
      respond: (call) => {
        if (call.method === "POST") return json({ commandId: "cmd" });
        reads += 1;
        if (reads === 1) return json(BILLING);
        if (reads === 2) return json({ error: "boom" }, 500);
        return pending as unknown as Response;
      },
      deploymentMode: "saas",
    });
    try {
      await card.click(t("en", "workspace.billingCancel"));
      expect(card.text()).toContain(t("en", "workspace.billingCommandSent"));
      await card.click(t("en", "common.retry"));

      // While the GET is in flight the acceptance notice stays, and neither
      // command is reachable — the old uncanceled read is not trusted.
      expect(card.text()).toContain(t("en", "workspace.billingCommandSent"));
      expect(card.button(t("en", "workspace.billingCancel"))).toBeUndefined();
      expect(card.button(t("en", "workspace.billingManage"))).toBeUndefined();

      await act(async () => settleRetry(json(BILLING)));
      await act(async () => {});
      expect(card.text()).toContain(t("en", "workspace.billingStatusActive"));
      // One POST for the whole retry: no second financial command.
      expect(card.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally {
      await card.close();
    }
  });

  test("an empty workspace reads as zero Credits with explicit empty lists", async () => {
    const card = await mountCard({
      respond: () =>
        json({
          ...BILLING,
          credits: { balanceMicros: 0, reservedMicros: 0, includedRemainingMicros: 0 },
          lots: [],
          ledger: [],
        }),
      deploymentMode: "saas",
    });
    try {
      expect(card.text()).toContain("0.00 Credits");
      expect(card.text()).toContain(t("en", "workspace.billingLotsEmpty"));
      expect(card.text()).toContain(t("en", "workspace.billingLedgerEmpty"));
    } finally {
      await card.close();
    }
  });

  test("a period-end cancellation keeps access through the stated day", async () => {
    const card = await mountCard({
      respond: () => json(withSubscription({ cancelAtPeriodEnd: true })),
      deploymentMode: "saas",
    });
    try {
      expect(card.text()).toContain(
        t("en", "workspace.billingCancelsAt", { date: "2026-12-15" }),
      );
      // Cancelling twice is not an action the card offers.
      expect(card.button(t("en", "workspace.billingCancel"))?.hasAttribute("disabled")).toBe(true);
    } finally {
      await card.close();
    }
  });

  test("past due states the grace day and keeps the access copy", async () => {
    const card = await mountCard({
      respond: () => json(withSubscription({ paymentStatus: "past_due", graceUntil: "2026-12-18T00:00:00.000Z" })),
      deploymentMode: "saas",
    });
    try {
      expect(card.text()).toContain(t("en", "workspace.billingPastDue", { date: "2026-12-18" }));
      expect(card.text()).toContain(t("en", "workspace.billingStatusActive"));
    } finally {
      await card.close();
    }

    // A past-due row without a pinned deadline still warns, without claiming a day.
    const undated = await mountCard({
      respond: () => json(withSubscription({ paymentStatus: "past_due", graceUntil: null })),
      deploymentMode: "saas",
    });
    try {
      expect(undated.text()).toContain(t("en", "workspace.billingPastDueNoDate"));
    } finally {
      await undated.close();
    }
  });

  test("a member reads the card but is offered no command", async () => {
    const card = await mountCard({ respond: () => json(BILLING), deploymentMode: "saas", canManage: false });
    try {
      expect(card.text()).toContain(t("en", "workspace.billingHeading"));
      expect(card.button(t("en", "workspace.billingManage"))).toBeUndefined();
      expect(card.button(t("en", "workspace.billingCancel"))).toBeUndefined();
    } finally {
      await card.close();
    }
  });

  test("self-hosted renders nothing and starts no billing read", async () => {
    const card = await mountCard({ respond: () => json(BILLING), deploymentMode: "self-hosted" });
    try {
      expect(card.node.innerHTML).toBe("");
      expect(card.calls).toEqual([]);
    } finally {
      await card.close();
    }
  });

  test("the portal command sends only an intent key and follows the returned link", async () => {
    const card = await mountCard({
      respond: (call) =>
        call.method === "POST" ? json({ url: "https://billing.example/portal/abc" }) : json(BILLING),
      deploymentMode: "saas",
    });
    try {
      await card.click(t("en", "workspace.billingManage"));
      const posts = card.calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe("/dashboard/ws_acme/api/billing/subscription/portal");
      const body = JSON.parse(posts[0]!.body) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["intentKey"]);
      expect(typeof body.intentKey).toBe("string");
      expect(card.assigned).toEqual(["https://billing.example/portal/abc"]);
    } finally {
      await card.close();
    }
  });

  test("a retry reuses the same intent key; a new action gets its own", async () => {
    let attempt = 0;
    const card = await mountCard({
      respond: (call) => {
        if (call.method !== "POST") return json(BILLING);
        attempt += 1;
        return call.url.endsWith("/portal")
          ? attempt === 1
            ? json({ error: "billing_gateway_unavailable" }, 502)
            : json({ url: "https://billing.example/portal/abc" })
          : json({ commandId: "cmd" });
      },
      deploymentMode: "saas",
    });
    try {
      await card.click(t("en", "workspace.billingManage"));
      expect(card.text()).toContain(t("en", "workspace.billingCommandFailed"));
      await card.click(t("en", "workspace.billingManage"));
      expect(card.assigned).toEqual(["https://billing.example/portal/abc"]);

      await card.click(t("en", "workspace.billingCancel"));
      const [first, retry, cancel] = card.calls
        .filter((call) => call.method === "POST")
        .map((call) => (JSON.parse(call.body) as { intentKey: string }).intentKey);
      expect(retry).toBe(first as string);
      expect(cancel).not.toBe(first as string);
    } finally {
      await card.close();
    }
  });

  test("the cancel command changes nothing until the server says so", async () => {
    let reads = 0;
    const card = await mountCard({
      respond: (call) => {
        if (call.method === "POST") return json({ commandId: "cmd" });
        reads += 1;
        return json(BILLING);
      },
      deploymentMode: "saas",
    });
    try {
      await card.click(t("en", "workspace.billingCancel"));
      const post = card.calls.find((call) => call.method === "POST");
      expect(post?.url).toBe("/dashboard/ws_acme/api/billing/subscription/cancel");
      expect(JSON.parse(post!.body)).toEqual({ atPeriodEnd: true, intentKey: expect.any(String) });
      expect(reads).toBe(2);
      // The provider has not confirmed the cancellation yet.
      expect(card.text()).not.toContain(t("en", "workspace.billingCancelsAt", { date: "2026-12-15" }));
      expect(card.text()).toContain(t("en", "workspace.billingStatusActive"));
      expect(card.text()).toContain(t("en", "workspace.billingCommandSent"));
    } finally {
      await card.close();
    }
  });

  test("returning from the portal re-reads the subscription it may have changed", async () => {
    let subscriptionStatus = "active";
    const card = await mountCard({
      respond: (call) => {
        if (call.method === "POST") return json({ url: "https://billing.example/portal/abc" });
        return json(withSubscription({ status: subscriptionStatus }));
      },
      deploymentMode: "saas",
    });
    try {
      expect(card.text()).toContain(t("en", "workspace.billingStatusActive"));
      await card.click(t("en", "workspace.billingManage"));
      expect(card.assigned).toEqual(["https://billing.example/portal/abc"]);

      // The gateway changed the plan while the document was gone.
      subscriptionStatus = "canceled";
      const reads = () => card.calls.filter((call) => call.url === "/dashboard/ws_acme/api/billing").length;
      expect(reads()).toBe(1);
      await act(async () => {
        card.win.dispatchEvent(new card.win.Event("pageshow"));
      });
      await act(async () => {});
      expect(reads()).toBe(2);
      expect(card.text()).toContain(t("en", "workspace.billingStatusCanceled"));

      // A portal tab that is switched back to without a page restore is the
      // same return: visibility is the other signal.
      await card.click(t("en", "workspace.billingManage"));
      await act(async () => {
        card.win.document.dispatchEvent(new card.win.Event("visibilitychange"));
      });
      await act(async () => {});
      expect(reads()).toBe(3);
    } finally {
      await card.close();
    }
  });

  test("a return that no portal hand-off preceded re-reads nothing", async () => {
    const card = await mountCard({ respond: () => json(BILLING), deploymentMode: "saas" });
    try {
      const reads = () => card.calls.filter((call) => call.url === "/dashboard/ws_acme/api/billing").length;
      expect(reads()).toBe(1);
      await act(async () => {
        card.win.dispatchEvent(new card.win.Event("pageshow"));
      });
      await act(async () => {});
      expect(reads()).toBe(1);
    } finally {
      await card.close();
    }
  });

  test("a 2xx with an unusable link keeps the intent so a retry replays it", async () => {
    let posts = 0;
    const card = await mountCard({
      respond: (call) => {
        if (call.method !== "POST") return json(BILLING);
        posts += 1;
        return posts === 1
          ? json({ url: "https://" })
          : json({ url: "https://billing.example/portal/abc" });
      },
      deploymentMode: "saas",
    });
    try {
      // A malformed link is not navigable, so the action has not happened.
      await card.click(t("en", "workspace.billingManage"));
      expect(card.text()).toContain(t("en", "workspace.billingCommandFailed"));
      expect(card.assigned).toEqual([]);

      await card.click(t("en", "workspace.billingManage"));
      expect(card.assigned).toEqual(["https://billing.example/portal/abc"]);
      const keys = card.calls
        .filter((call) => call.method === "POST")
        .map((call) => (JSON.parse(call.body) as { intentKey: string }).intentKey);
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0] as string);
    } finally {
      await card.close();
    }
  });

  test("a navigation the browser refuses keeps the intent for the retry", async () => {
    let posts = 0;
    const card = await mountCard({
      respond: (call) => {
        if (call.method !== "POST") return json(BILLING);
        posts += 1;
        return json({ url: `https://billing.example/portal/${posts}` });
      },
      deploymentMode: "saas",
    });
    const realAssign = card.win.location.assign.bind(card.win.location);
    try {
      card.win.location.assign = () => {
        throw new Error("navigation blocked");
      };
      await card.click(t("en", "workspace.billingManage"));
      expect(card.text()).toContain(t("en", "workspace.billingCommandFailed"));

      card.win.location.assign = realAssign;
      await card.click(t("en", "workspace.billingManage"));
      // Only the retry reached navigation; the refused attempt assigned nothing.
      expect(card.assigned).toEqual(["https://billing.example/portal/2"]);
      const keys = card.calls
        .filter((call) => call.method === "POST")
        .map((call) => (JSON.parse(call.body) as { intentKey: string }).intentKey);
      expect(keys[1]).toBe(keys[0] as string);
    } finally {
      card.win.location.assign = realAssign;
      await card.close();
    }
  });

  test("a successful command drops the cached billing read", async () => {
    const { cleanup } = installDom(PATH);
    try {
      const calls = stubFetch(() => json(BILLING));
      await cachedApiJson("/dashboard/ws_acme/api/billing").promise;
      expect(calls).toHaveLength(1);
      await postJson("/dashboard/ws_acme/api/billing/subscription/portal", { intentKey: "intent-1" });
      await cachedApiJson("/dashboard/ws_acme/api/billing").promise;
      expect(calls.filter((call) => call.url === "/dashboard/ws_acme/api/billing")).toHaveLength(2);
    } finally {
      cleanup();
    }
  });
});

describe("billing response parser", () => {
  test("accepts the served shape", () => {
    expect(parseBillingRead(BILLING)).not.toBeNull();
  });

  test("refuses a negative or fractional micro-Credit amount", () => {
    for (const credits of [
      { balanceMicros: -1, reservedMicros: 0, includedRemainingMicros: 0 },
      { balanceMicros: 1.5, reservedMicros: 0, includedRemainingMicros: 0 },
      { balanceMicros: 0, reservedMicros: 0, includedRemainingMicros: 2 ** 53 },
    ]) {
      expect(parseBillingRead({ ...BILLING, credits }), JSON.stringify(credits)).toBeNull();
    }
  });

  test("refuses a fractional or unsafe ledger or lot amount", () => {
    expect(
      parseBillingRead({ ...BILLING, ledger: [{ ...BILLING.ledger[0], amountMicros: -1.5 }] }),
    ).toBeNull();
    expect(parseBillingRead({ ...BILLING, lots: [{ ...BILLING.lots[0], remainingMicros: 0.5 }] })).toBeNull();
    expect(
      parseBillingRead({ ...BILLING, lots: [{ ...BILLING.lots[0], grantedMicros: -1 }] }),
    ).toBeNull();
  });

  test("refuses any payload that carries an RP field, at any depth", () => {
    expect(parseBillingRead({ ...BILLING, credits: { ...BILLING.credits, balanceRp: 100 } })).toBeNull();
    expect(
      parseBillingRead({ ...BILLING, lots: [{ ...BILLING.lots[0], granted_rp: 10 }] }),
    ).toBeNull();
    expect(
      parseBillingRead({
        ...BILLING,
        ledger: [{ ...BILLING.ledger[0], amountMicros: 1, rpPerCredit: 1000 }],
      }),
    ).toBeNull();
  });

  test("refuses RP acronyms at a word or acronym boundary, at any depth", () => {
    for (const payload of [
      { ...BILLING, credits: { ...BILLING.credits, balanceRPMicros: 100 } },
      { ...BILLING, credits: { ...BILLING.credits, RPMicros: 100 } },
      { ...BILLING, credits: { ...BILLING.credits, reservedMicros: 0, rpReserved: 5 } },
      { ...BILLING, subscription: { ...BILLING.subscription, RPPeriod: "2026-11-15" } },
      { ...BILLING, lots: [{ ...BILLING.lots[0], lotSourceRp: "free" }] },
      { ...BILLING, ledger: [{ ...BILLING.ledger[0], nested: { deepest: { rpValue: 1 } } }] },
    ]) {
      expect(parseBillingRead(payload), JSON.stringify(payload)).toBeNull();
    }
  });

  test("a key that merely contains those letters is not an RP field", () => {
    // `currentPeriodStart` / `graceUntil` must not trip the guard.
    expect(parseBillingRead(BILLING)).not.toBeNull();
  });

  test("refuses an unknown status, a non-boolean flag and a missing plan", () => {
    expect(parseBillingRead(withSubscription({ status: "paused" as never }))).toBeNull();
    expect(parseBillingRead(withSubscription({ cancelAtPeriodEnd: 1 as never }))).toBeNull();
    expect(parseBillingRead({ ...BILLING, plan: null })).toBeNull();
  });

  test("a command answer yields only an http(s) link", () => {
    expect(parseSubscriptionActionUrl(JSON.stringify({ url: "https://billing.example/x" }))).toBe(
      "https://billing.example/x",
    );
    expect(parseSubscriptionActionUrl(JSON.stringify({ url: "javascript:alert(1)" }))).toBeNull();
    expect(parseSubscriptionActionUrl(JSON.stringify({ url: "https://" }))).toBeNull();
    expect(parseSubscriptionActionUrl(JSON.stringify({ url: "http://" }))).toBeNull();
    expect(parseSubscriptionActionUrl(JSON.stringify({ url: "ftp://billing.example/x" }))).toBeNull();
    expect(parseSubscriptionActionUrl(JSON.stringify({ url: "/dashboard/ws_acme/settings" }))).toBeNull();
    expect(parseSubscriptionActionUrl(JSON.stringify({ commandId: "cmd" }))).toBeNull();
    expect(parseSubscriptionActionUrl("not json")).toBeNull();
  });

  test("formats integer micro-Credits with two decimals", () => {
    expect(formatCreditMicros(1_000_000)).toBe("1.00 Credits");
    expect(formatCreditMicros(12_345_000)).toBe("12.35 Credits");
    expect(formatCreditMicros(0)).toBe("0.00 Credits");
  });
});
