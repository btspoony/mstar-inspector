import { describe, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window } from "happy-dom";
import { t } from "../../src/i18n";
import { QuotaVersionsPage } from "../../src/spa/admin/QuotaVersionsPage";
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
  await act(async () => root.render(createElement(QuotaVersionsPage, { locale: "en" })));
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

const DATA = {
  judgingVersion: 1,
  nextVersion: 2,
  uncoveredPlanIds: [],
  plans: [
    { id: "free", name: "Free" },
    { id: "pro", name: "Pro" },
    { id: "unlimited", name: "Unlimited" },
  ],
  versions: [
    {
      id: "quota-v1",
      version: 1,
      effectiveFrom: "2026-10-24T00:00:00.000Z",
      effectiveTo: null,
      state: "current",
      base: { quick: 1, default: 2, deep: 6 },
      rpPerCredit: 20,
      byokRateBps: 500,
      notes: "v1 baseline",
      monthlyRp: { free: 2000, pro: 20000, unlimited: null },
    },
  ],
};

const IMPACT = { count: 2, total: 12, startsOn: "2026-12-01", byokRateBps: 500 };

const publishButton = (surface: Surface): DomElement | null =>
  surface.container.querySelector('button[type="submit"]');

const rateValue = (surface: Surface): string | null => {
  const input = surface.container.querySelector("#quota-byok-rate");
  return input instanceof surface.win.HTMLInputElement ? input.value : null;
};

const rateError = (surface: Surface): string | null =>
  surface.container.querySelector("#quota-byok-rate-error")?.textContent ?? null;

const inputValue = (surface: Surface, selector: string): string | null => {
  const input = surface.container.querySelector(selector);
  return input instanceof surface.win.HTMLInputElement ? input.value : null;
};

const monthlyInput = (surface: Surface, plan: string): DomElement | null =>
  surface.container.querySelector(`#quota-monthly-${plan}`);

const monthlyHint = (surface: Surface, plan: string): string | null =>
  surface.container.querySelector(`#quota-monthly-${plan}-hint`)?.textContent ?? null;

const monthlyError = (surface: Surface, plan: string): string | null =>
  surface.container.querySelector(`#quota-monthly-${plan}-error`)?.textContent ?? null;

const previewRequests = (surface: Surface): Sent[] =>
  surface.sent.filter((request) => request.url.endsWith("/quota-versions/preview"));

// The preview answers with the rate it was asked about. A fixed echo would let a
// console that dropped or converted the rate publish numbers computed for
// another rate, which the server then refuses — the mock must expose that.
const previewEcho = (request: Sent) => {
  const body = request.body;
  if (body === null || typeof body !== "object" || !("byokRateBps" in body)) {
    throw new Error("the console previewed without a byokRateBps");
  }
  return json({ ...IMPACT, byokRateBps: body.byokRateBps });
};

// The preview action is the only button reading "Check impact"; the version
// rows' expand toggles are `<button type="button">` too, so a bare type
// selector would be ambiguous.
const previewButton = (surface: Surface): DomElement | null =>
  Array.from(surface.container.querySelectorAll('button[type="button"]')).find(
    (button) => button.textContent === t("en", "admin.quotaVersions.previewAction"),
  ) ?? null;

const expandToggle = (surface: Surface, version: number): DomElement | null =>
  Array.from(surface.container.querySelectorAll("button[aria-expanded]")).find((button) =>
    button.textContent?.includes(`v${version}`),
  ) ?? null;

describe("console quota versions page", () => {
  test("lists each version with its interval and the current marker", async () => {
    const surface = await mount(() => json(DATA));
    expect(surface.text()).toContain(t("en", "admin.nav.quotaVersions"));
    expect(surface.text()).toContain("v1");
    expect(surface.text()).toContain("2026-10-24 → —");
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.statusCurrent"));
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.formTitle"));
    expect(surface.text()).toContain("v2");
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.previewRequired"));
    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.close();
  });

  test("a judging version that skips a plan is reported, naming the plan", async () => {
    const surface = await mount(() => json({ ...DATA, uncoveredPlanIds: ["pro"] }));
    expect(surface.text()).toContain(
      t("en", "admin.quotaVersions.uncoveredPlans", { version: 1, plans: "Pro" }),
    );
    await surface.close();
  });

  test("a fully covered judging version renders no coverage notice", async () => {
    const surface = await mount(() => json(DATA));
    expect(surface.text()).not.toContain(
      t("en", "admin.quotaVersions.uncoveredPlans", { version: 1, plans: "Pro" }),
    );
    expect(surface.text()).toContain("v1");
    await surface.close();
  });

  test("publishing is refused until a preview exists: no click, no request", async () => {
    const surface = await mount(() => json(DATA));
    await surface.click(publishButton(surface));
    expect(surface.sent.filter((request) => request.method === "POST")).toEqual([]);
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.previewRequired"));
    await surface.close();
  });

  test("the preview posts the candidate numbers and shows the count and the first judging 1st", async () => {
    // Pin the clock before 2027-03-18 so the computed 2027-04-01 date stays
    // valid after that date passes on real clocks.
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-21T12:00:00.000Z"));
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
    );
    try {
      // A mid-month effective-from judges from the next month's 1st. The literal
      // is the rule's result, not a call to the helper the page renders with.
      await surface.type("#quota-effective-from", "2027-03-18");
      await surface.click(previewButton(surface));

      const preview = surface.sent.find((request) => request.url.endsWith("/quota-versions/preview"));
      expect(preview?.body).toMatchObject({
        effectiveFrom: "2027-03-18",
        base: { quick: 1, default: 2, deep: 6 },
        rpPerCredit: 20,
        byokRateBps: 500,
        monthlyRp: { free: 2000, pro: 20000, unlimited: null },
      });
      expect(surface.text()).toContain(
        t("en", "admin.quotaVersions.previewCount", { count: 2, total: 12 }),
      );
      // The server echo still carries its startsOn, but the displayed adoption
      // date is derived from effectiveFrom, not the echo.
      expect(surface.text()).toContain(
        t("en", "admin.quotaVersions.previewStartsOn", { date: "2027-04-01" }),
      );
      expect(surface.text()).toContain(
        t("en", "admin.quotaVersions.effectiveFromJudges", { date: "2027-04-01" }),
      );
      expect(publishButton(surface)?.hasAttribute("disabled")).toBe(false);
    } finally {
      jest.useRealTimers();
      await surface.close();
    }
  });

  test("a month-start effective date shows already-bound workspaces next month's 1st", async () => {
    const now = new Date();
    const currentMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
      .toISOString()
      .slice(0, 10);
    const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 10);
    const echo = { ...IMPACT, startsOn: currentMonthStart };
    const surface = await mount((request) => {
      if (request.url.endsWith("/quota-versions/preview")) return json(echo);
      if (request.url.endsWith("/quota-versions") && request.method === "POST") {
        return json({ version: 2, startsOn: currentMonthStart }, 201);
      }
      return json(DATA);
    });
    expect(inputValue(surface, "#quota-effective-from")).toBe(new Date().toISOString().slice(0, 10));
    expect(surface.container.querySelector("#quota-effective-from")?.getAttribute("min")).toBe(
      currentMonthStart,
    );
    await surface.type("#quota-effective-from", currentMonthStart);
    expect(surface.text()).toContain(
      t("en", "admin.quotaVersions.effectiveFromJudges", { date: nextMonthStart }),
    );
    expect(surface.text()).not.toContain(
      t("en", "admin.quotaVersions.effectiveFromJudges", { date: currentMonthStart }),
    );
    await surface.click(previewButton(surface));
    expect(surface.text()).toContain(
      t("en", "admin.quotaVersions.previewStartsOn", { date: nextMonthStart }),
    );
    expect(surface.text()).not.toContain(
      t("en", "admin.quotaVersions.previewStartsOn", { date: currentMonthStart }),
    );

    // The server's impact echo stays part of the publish body unchanged while
    // the displayed adoption date comes from the helper.
    await surface.click(publishButton(surface));
    const publish = surface.sent.find(
      (request) => request.method === "POST" && request.url.endsWith("/quota-versions"),
    );
    expect(publish?.body).toMatchObject({
      effectiveFrom: currentMonthStart,
      impact: echo,
    });
    await surface.close();
  });

  test("publishing carries the preview it was shown and reports the stored ordinal", async () => {
    const surface = await mount((request) => {
      if (request.url.endsWith("/quota-versions/preview")) return json(IMPACT);
      if (request.url.endsWith("/quota-versions") && request.method === "POST") {
        return json({ version: 2, startsOn: "2026-12-01" }, 201);
      }
      return json(DATA);
    });
    await surface.click(previewButton(surface));
    await surface.click(publishButton(surface));

    const publish = surface.sent.find(
      (request) => request.method === "POST" && request.url.endsWith("/quota-versions"),
    );
    expect(publish?.body).toMatchObject({ impact: IMPACT, notes: null, byokRateBps: 500 });
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.published", { version: 2 }));
    expect(surface.sent.filter((request) => request.method === "GET").length).toBeGreaterThan(1);
    await surface.close();
  });

  test("editing any number invalidates the preview — a stale count is worse than none", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
    );
    await surface.click(previewButton(surface));
    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(false);

    await surface.type("#quota-monthly-pro", "750");

    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.previewRequired"));
    expect(surface.text()).not.toContain(
      t("en", "admin.quotaVersions.previewCount", { count: 2, total: 12 }),
    );
    await surface.click(publishButton(surface));
    expect(
      surface.sent.filter(
        (request) => request.method === "POST" && request.url.endsWith("/quota-versions"),
      ),
    ).toEqual([]);
    await surface.close();
  });

  test("the form seeds the current version's stored rate as a decimal", async () => {
    const surface = await mount(() => json(DATA));
    expect(rateValue(surface)).toBe("0.05");
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.byokRateHint"));
    await surface.close();
  });

  test("the boundary rates publish, each echoed at the rate it was previewed with", async () => {
    for (const [typed, bps] of [
      ["0.05", 500],
      ["0", 0],
      ["0.15", 1500],
    ] as const) {
      const surface = await mount((request) => {
        if (request.url.endsWith("/quota-versions/preview")) return previewEcho(request);
        if (request.method === "POST" && request.url.endsWith("/quota-versions")) {
          return json({ version: 2, startsOn: "2026-12-01" }, 201);
        }
        return json(DATA);
      });
      await surface.type("#quota-byok-rate", typed);
      expect(rateError(surface)).toBeNull();
      await surface.click(previewButton(surface));

      const preview = surface.sent.find((request) =>
        request.url.endsWith("/quota-versions/preview"),
      );
      expect(preview?.body).toMatchObject({ byokRateBps: bps });

      await surface.click(publishButton(surface));

      const publish = surface.sent.find(
        (request) => request.method === "POST" && request.url.endsWith("/quota-versions"),
      );
      expect(publish?.body).toMatchObject({
        byokRateBps: bps,
        impact: { ...IMPACT, byokRateBps: bps },
      });
      expect(surface.text()).toContain(t("en", "admin.quotaVersions.published", { version: 2 }));
      await surface.close();
    }
  });

  test("a trailing zero is the same rate", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? previewEcho(request) : json(DATA),
    );
    // A distinct expected rate per iteration: re-reading the first request
    // would then fail, so this loop cannot pass on a stale match.
    for (const [typed, bps] of [
      ["0.05000", 500],
      [".05", 500],
      ["0.10000", 1000],
    ] as const) {
      await surface.type("#quota-byok-rate", typed);
      expect(rateError(surface)).toBeNull();
      const before = previewRequests(surface).length;
      await surface.click(previewButton(surface));
      // This press must have sent its own request: a reused answer would make
      // the loop pass without ever previewing the rate it just typed.
      const previews = previewRequests(surface);
      expect(previews.length).toBe(before + 1);
      expect(previews.at(-1)?.body).toMatchObject({ byokRateBps: bps });
    }
    await surface.close();
  });

  test("a fifth significant decimal is refused in words, not only by a disabled button", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? previewEcho(request) : json(DATA),
    );
    const input = surface.container.querySelector("#quota-byok-rate");

    // The hint is described-by the input before anything is typed.
    expect(input?.getAttribute("aria-describedby")).toBe("quota-byok-rate-hint");
    expect(input?.getAttribute("aria-invalid")).toBeNull();
    expect(surface.container.querySelector("#quota-byok-rate-hint")?.textContent).toBe(
      t("en", "admin.quotaVersions.byokRateHint"),
    );

    await surface.type("#quota-byok-rate", "0.00015");

    expect(rateError(surface)).toBe(t("en", "admin.quotaVersions.byokRatePrecision"));
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(input?.getAttribute("aria-describedby")).toBe(
      "quota-byok-rate-hint quota-byok-rate-error",
    );
    expect(previewButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.close();
  });

  test("a rate past 0.15 says which range it missed", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? previewEcho(request) : json(DATA),
    );
    await surface.type("#quota-byok-rate", "0.151");
    expect(rateError(surface)).toBe(t("en", "admin.quotaVersions.byokRateDomain"));
    await surface.close();
  });

  test("a rate above 0.15 cannot be previewed or published", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
    );
    await surface.type("#quota-byok-rate", "0.151");

    expect(previewButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.click(previewButton(surface));
    expect(surface.sent.filter((request) => request.method === "POST")).toEqual([]);
    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.close();
  });

  test("editing only the rate invalidates the preview it was shown", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
    );
    await surface.click(previewButton(surface));
    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(false);

    await surface.type("#quota-byok-rate", "0.1");

    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.previewRequired"));
    await surface.click(publishButton(surface));
    expect(
      surface.sent.filter(
        (request) => request.method === "POST" && request.url.endsWith("/quota-versions"),
      ),
    ).toEqual([]);
    await surface.close();
  });

  test("a failed preview shows the backend reason, never only the generic sentence", async () => {
    const reason = 'effectiveFrom "2026-11-26T00:00:00.000Z" is not a calendar date (YYYY-MM-DD)';
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json({ error: reason }, 400) : json(DATA),
    );
    await surface.click(previewButton(surface));
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.previewLoadFailed", { detail: reason }));
    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.close();
  });

  test("an unreachable preview says so instead of quoting a status", async () => {
    const surface = await mount((request) => {
      if (request.url.endsWith("/quota-versions/preview")) throw new TypeError("Failed to fetch");
      return json(DATA);
    });
    await surface.click(previewButton(surface));
    expect(surface.text()).toContain(t("en", "admin.quotaVersions.previewUnreachable"));
    expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.close();
  });
  test("expanding a version row states its published numbers, unlimited spelled for null", async () => {
    const surface = await mount(() => json(DATA));

    const toggle = expandToggle(surface, 1);
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("type")).toBe("button");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    // Label in Name: the accessible name starts with the visible `v{n}` token,
    // and names the action the press performs now — opening while closed.
    expect(toggle?.getAttribute("aria-label")).toBe(
      t("en", "admin.quotaVersions.detailsShowToggle", { version: 1 }),
    );
    expect(toggle?.getAttribute("aria-label")).toContain("v1");
    expect(surface.container.querySelector('[id^="details-"]')).toBeNull();
    expect(toggle?.getAttribute("aria-controls")).toBeNull();

    await surface.click(toggle);

    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    // Open, the same press now hides the numbers; the name says so and keeps
    // the visible `v{n}` token.
    expect(toggle?.getAttribute("aria-label")).toBe(
      t("en", "admin.quotaVersions.detailsHideToggle", { version: 1 }),
    );
    expect(toggle?.getAttribute("aria-label")).toContain("v1");
    const controls = toggle?.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    const detailsCell = surface.container.querySelector(`#${controls}`);
    expect(detailsCell).not.toBeNull();
    // Native td semantics kept: no role override on the details cell.
    expect(detailsCell?.getAttribute("role")).toBeNull();
    expect(detailsCell?.tagName).toBe("TD");

    const body = detailsCell?.textContent ?? "";
    expect(body).toContain(t("en", "admin.quotaVersions.detailsTitle"));
    expect(body).toContain("1");
    expect(body).toContain("2");
    expect(body).toContain("6");
    // Stored as 500 basis points, shown as the decimal an operator sets.
    expect(body).toContain(t("en", "admin.quotaVersions.detailsByokRate", { rate: "0.05" }));
    expect(body).toContain(
      t("en", "admin.quotaVersions.detailsCeiling", { plan: "Free", credits: 100 }),
    );
    expect(body).toContain(t("en", "admin.quotaVersions.detailsCeilingRp", { rp: 2000 }));
    expect(body).toContain(
      t("en", "admin.quotaVersions.detailsCeiling", { plan: "Pro", credits: 1000 }),
    );
    expect(body).toContain(t("en", "admin.quotaVersions.detailsCeilingRp", { rp: 20000 }));
    expect(body).toContain(
      t("en", "admin.quotaVersions.detailsCeilingUnlimited", { plan: "Unlimited" }),
    );
    expect(body).not.toContain("null");
    // The panel holds no interactive control; the toggle is the way back.
    expect(detailsCell?.querySelector("button")).toBeNull();

    await surface.click(toggle);

    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.getAttribute("aria-controls")).toBeNull();
    expect(surface.container.querySelector('[id^="details-"]')).toBeNull();
    await surface.close();
  });

  test("a plan absent from the version reads as not covered, distinct from an unlimited null", async () => {
    const gapped = {
      ...DATA,
      versions: [
        {
          ...DATA.versions[0],
          monthlyRp: { free: 2000, unlimited: null },
        },
      ],
    };
    const surface = await mount(() => json(gapped));

    await surface.click(expandToggle(surface, 1));

    const detailsCell = surface.container.querySelector('[id^="details-"]');
    const body = detailsCell?.textContent ?? "";
    const absentLine = t("en", "admin.quotaVersions.detailsNotCovered", { plan: "Pro" });
    const unlimitedCeiling = t("en", "admin.quotaVersions.detailsCeilingUnlimited", {
      plan: "Unlimited",
    });
    expect(absentLine).not.toBe(unlimitedCeiling);
    // The coverage statement is its own sentence: no Credits or RP unit attaches to it.
    expect(absentLine).not.toContain("Credits");
    expect(absentLine).not.toContain("RP");
    expect(body).toContain(absentLine);
    expect(body).toContain(unlimitedCeiling);
    expect(body).not.toContain(`${absentLine} Credits monthly`);
    await surface.close();
  });

  test("a prototype-member plan id reads as not covered, and an empty version covers nothing", async () => {
    // The server's coverage decision is Object.hasOwn; a catalogue plan whose
    // id lives only on Object.prototype must not pass for a published key.
    const inherited = {
      ...DATA,
      plans: [{ id: "constructor", name: "Constructor" }, ...DATA.plans],
      versions: [
        {
          ...DATA.versions[0],
          monthlyRp: { free: 2000, pro: 20000, unlimited: null },
        },
      ],
    };
    const surface = await mount(() => json(inherited));

    await surface.click(expandToggle(surface, 1));

    const body = surface.container.querySelector('[id^="details-"]')?.textContent ?? "";
    // No covered ceiling line exists for Constructor: its only mention in the
    // body is the not-covered sentence itself. A regression reading coverage
    // through `in` publishes the prototype member, rendering Constructor as a
    // ceiling line — stringified member, empty cell or number alike — and the
    // name survives outside that sentence.
    const notCovered = t("en", "admin.quotaVersions.detailsNotCovered", { plan: "Constructor" });
    expect(body.replace(notCovered, "")).not.toContain("Constructor");
    expect(body).toContain(notCovered);
    await surface.close();

    const empty = {
      ...DATA,
      versions: [
        {
          ...DATA.versions[0],
          monthlyRp: {},
        },
      ],
    };
    const bare = await mount(() => json(empty));

    await bare.click(expandToggle(bare, 1));

    const bareBody = bare.container.querySelector('[id^="details-"]')?.textContent ?? "";
    for (const plan of DATA.plans) {
      expect(bareBody).toContain(t("en", "admin.quotaVersions.detailsNotCovered", { plan: plan.name }));
    }
    // With no published ceilings at all, the Credits unit must not appear anywhere.
    expect(bareBody).not.toContain("Credits");
    await bare.close();
  });

  test("the coverage statement carries no unit in either locale", () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const ceiling = t(locale, "admin.quotaVersions.detailsCeiling", { plan: "Pro", credits: 1000 });
      expect(ceiling).toContain("Credits");
      expect(ceiling).not.toContain("RP");
      expect(t(locale, "admin.quotaVersions.detailsCeilingRp", { rp: 20000 })).toContain("RP");
      const absent = t(locale, "admin.quotaVersions.detailsNotCovered", { plan: "Pro" });
      expect(absent).not.toContain("Credit");
      expect(absent).not.toContain("RP");
      expect(absent).toContain("Pro");
    }
  });

  test("monthly allowances are entered in Credits and show derived RP as helper text", async () => {
    const surface = await mount(() => json(DATA));
    expect(surface.container.querySelector('label[for="quota-monthly-free"]')?.textContent).toBe(
      t("en", "admin.quotaVersions.fieldMonthlyCredits", { plan: "Free" }),
    );
    expect(surface.container.querySelector('label[for="quota-monthly-free"]')?.textContent).not.toContain(
      "RP",
    );
    expect(inputValue(surface, "#quota-monthly-free")).toBe("100");
    expect(inputValue(surface, "#quota-monthly-pro")).toBe("1000");
    expect(inputValue(surface, "#quota-monthly-unlimited")).toBe("");
    expect(monthlyHint(surface, "free")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsDerived", { rp: 2000 }),
    );
    expect(monthlyHint(surface, "pro")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsDerived", { rp: 20000 }),
    );
    expect(monthlyHint(surface, "unlimited")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsHint"),
    );
    await surface.close();
  });

  test("a Credits edit maps exactly to monthlyRp and updates derived RP helper", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
    );
    await surface.type("#quota-monthly-pro", "750");
    expect(monthlyHint(surface, "pro")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsDerived", { rp: 15000 }),
    );
    await surface.click(previewButton(surface));
    const preview = previewRequests(surface).at(-1);
    expect(preview?.body).toMatchObject({
      monthlyRp: { free: 2000, pro: 15000, unlimited: null },
    });
    await surface.close();
  });

  test("changing RP per credit recalculates derived RP from the Credits drafts", async () => {
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
    );
    await surface.type("#quota-rp-per-credit", "10");
    expect(monthlyHint(surface, "free")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsDerived", { rp: 1000 }),
    );
    expect(monthlyHint(surface, "pro")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsDerived", { rp: 10000 }),
    );
    await surface.click(previewButton(surface));
    const preview = previewRequests(surface).at(-1);
    expect(preview?.body).toMatchObject({
      rpPerCredit: 10,
      monthlyRp: { free: 1000, pro: 10000, unlimited: null },
    });
    await surface.close();
  });

  test("a legacy RP value that is not whole Credits fails closed until replaced", async () => {
    const legacy = {
      ...DATA,
      versions: [
        {
          ...DATA.versions[0],
          monthlyRp: { free: 2001, pro: 20000, unlimited: null },
        },
      ],
    };
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(legacy),
    );
    expect(inputValue(surface, "#quota-monthly-free")).toBe("");
    expect(monthlyInput(surface, "free")?.getAttribute("aria-invalid")).toBe("true");
    expect(monthlyError(surface, "free")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsLegacy", { rp: 2001, rate: 20 }),
    );
    expect(previewButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.click(previewButton(surface));
    expect(surface.sent.filter((request) => request.method === "POST")).toEqual([]);

    await surface.type("#quota-monthly-free", "100");
    expect(monthlyInput(surface, "free")?.getAttribute("aria-invalid")).toBeNull();
    expect(monthlyError(surface, "free")).toBeNull();
    await surface.click(previewButton(surface));
    expect(previewRequests(surface).at(-1)?.body).toMatchObject({
      monthlyRp: { free: 2000, pro: 20000, unlimited: null },
    });
    await surface.close();
  });

  test("fractional, zero, unsafe and out-of-domain Credits are rejected", async () => {
    const cases = [
      ["100.5", "monthlyCreditsWhole"],
      ["0", "monthlyCreditsWhole"],
      ["9007199254740993", "monthlyCreditsDomain"],
      ["50000001", "monthlyCreditsDomain"],
    ] as const;
    for (const [typed, errorKey] of cases) {
      const surface = await mount((request) =>
        request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(DATA),
      );
      await surface.type("#quota-monthly-free", typed);
      expect(monthlyError(surface, "free")).toBe(t("en", `admin.quotaVersions.${errorKey}`));
      expect(monthlyInput(surface, "free")?.getAttribute("aria-invalid")).toBe("true");
      expect(previewButton(surface)?.hasAttribute("disabled")).toBe(true);
      expect(publishButton(surface)?.hasAttribute("disabled")).toBe(true);
      await surface.click(previewButton(surface));
      expect(surface.sent.filter((request) => request.method === "POST")).toEqual([]);
      await surface.close();
    }
  });

  test("an absent plan key in the current version is not treated as unlimited in the form", async () => {
    const gapped = {
      ...DATA,
      versions: [
        {
          ...DATA.versions[0],
          monthlyRp: { free: 2000, unlimited: null },
        },
      ],
    };
    const surface = await mount((request) =>
      request.url.endsWith("/quota-versions/preview") ? json(IMPACT) : json(gapped),
    );
    expect(inputValue(surface, "#quota-monthly-pro")).toBe("");
    expect(monthlyInput(surface, "pro")?.getAttribute("aria-invalid")).toBe("true");
    expect(monthlyError(surface, "pro")).toBe(
      t("en", "admin.quotaVersions.monthlyCreditsUncovered", { plan: "Pro" }),
    );
    expect(previewButton(surface)?.hasAttribute("disabled")).toBe(true);
    await surface.click(previewButton(surface));
    expect(surface.sent.filter((request) => request.method === "POST")).toEqual([]);

    await surface.type("#quota-monthly-pro", "1000");
    expect(monthlyInput(surface, "pro")?.getAttribute("aria-invalid")).toBeNull();
    expect(monthlyError(surface, "pro")).toBeNull();
    await surface.click(previewButton(surface));
    expect(previewRequests(surface).at(-1)?.body).toMatchObject({
      monthlyRp: { free: 2000, pro: 20000, unlimited: null },
    });
    await surface.close();
  });

  test("a non-divisible stored RP ceiling in details fails closed instead of rounding or unlimited", async () => {
    const legacy = {
      ...DATA,
      versions: [
        {
          ...DATA.versions[0],
          monthlyRp: { free: 2001, pro: 20000, unlimited: null },
        },
      ],
    };
    const surface = await mount(() => json(legacy));
    await surface.click(expandToggle(surface, 1));
    const body = surface.container.querySelector('[id^="details-"]')?.textContent ?? "";
    expect(body).toContain(
      t("en", "admin.quotaVersions.detailsCeilingUnrepresentable", {
        plan: "Free",
        rp: 2001,
        rate: 20,
      }),
    );
    expect(body).not.toContain(
      t("en", "admin.quotaVersions.detailsCeiling", { plan: "Free", credits: 100 }),
    );
    expect(body).not.toContain(
      t("en", "admin.quotaVersions.detailsCeiling", { plan: "Free", credits: 101 }),
    );
    expect(body).not.toContain(
      t("en", "admin.quotaVersions.detailsCeilingUnlimited", { plan: "Free" }),
    );
    await surface.close();
  });

  test("opening another version's toggle moves the single details row", async () => {
    const two = {
      ...DATA,
      versions: [
        DATA.versions[0],
        {
          id: "quota-v0",
          version: 0,
          effectiveFrom: "2026-09-01T00:00:00.000Z",
          effectiveTo: "2026-10-24T00:00:00.000Z",
          state: "past",
          base: { quick: 3, default: 4, deep: 8 },
          rpPerCredit: 10,
          byokRateBps: 1000,
          notes: null,
          monthlyRp: { free: 1000, pro: 10000, unlimited: null },
        },
      ],
    };
    const surface = await mount(() => json(two));

    const firstToggle = expandToggle(surface, 1);
    const secondToggle = expandToggle(surface, 0);
    expect(firstToggle).not.toBeNull();
    expect(secondToggle).not.toBeNull();
    expect(firstToggle).not.toBe(secondToggle);

    const detailsRows = (surface: Surface) =>
      surface.container.querySelectorAll('[id^="details-"]');

    await surface.click(firstToggle);
    expect(detailsRows(surface).length).toBe(1);
    const firstDetailsId = detailsRows(surface)[0]?.getAttribute("id");
    expect(firstToggle?.getAttribute("aria-controls")).toBe(firstDetailsId);
    expect(secondToggle?.getAttribute("aria-controls")).toBeNull();
    expect(detailsRows(surface)[0]?.textContent).toContain(
      t("en", "admin.quotaVersions.detailsCeiling", { plan: "Free", credits: 100 }),
    );
    expect(detailsRows(surface)[0]?.textContent).toContain(
      t("en", "admin.quotaVersions.detailsCeilingRp", { rp: 2000 }),
    );

    await surface.click(secondToggle);
    expect(detailsRows(surface).length).toBe(1);
    expect(firstToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(firstToggle?.getAttribute("aria-controls")).toBeNull();
    expect(secondToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(secondToggle?.getAttribute("aria-controls")).toBe(
      detailsRows(surface)[0]?.getAttribute("id"),
    );
    expect(detailsRows(surface)[0]?.textContent).toContain(
      t("en", "admin.quotaVersions.detailsCeiling", { plan: "Free", credits: 100 }),
    );
    expect(detailsRows(surface)[0]?.textContent).toContain(
      t("en", "admin.quotaVersions.detailsCeilingRp", { rp: 1000 }),
    );
    await surface.close();
  });

});
