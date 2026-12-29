import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Window } from "happy-dom";
import type { SpaBoot } from "../../src/spa/boot";
import type {
  InstallationBotChoice,
  ReviewEstimates,
  SetupAdmitState,
  SharedBotEligibility,
} from "../../src/spa/pages/data";
import { OnboardingPage } from "../../src/spa/pages/OnboardingPage";
import { DashboardPage } from "../../src/spa/pages";
import { matchSpaRoute } from "../../src/spa/routes";
import { t } from "../../src/i18n";
import { installDom } from "./dom";

const BASE = "/dashboard/acme";
const APP_ID = 12345;
const INSTALLATION_ID = 777;
const SEARCH = `?app=${APP_ID}&installation=${INSTALLATION_ID}`;

const ELIGIBLE: SharedBotEligibility = {
  allowed: true,
  reason: "eligible",
  minGithubAgeDays: 30,
  currentAccountAgeDays: 420,
  remainingDays: 0,
};

function makeEstimates(sharedStandard = 240, byokStandard = 3000): ReviewEstimates {
  return {
    byokRateBps: 800,
    shared: {
      quick: { costMicros: 500_000, reviews: sharedStandard * 2 },
      standard: { costMicros: 1_000_000, reviews: sharedStandard },
      deep: { costMicros: 4_000_000, reviews: Math.floor(sharedStandard / 4) },
    },
    byok: {
      quick: { costMicros: 40_000, reviews: byokStandard * 2 },
      standard: { costMicros: 80_000, reviews: byokStandard },
      deep: { costMicros: 320_000, reviews: Math.floor(byokStandard / 4) },
    },
  };
}

function sharedChoice(overrides: Partial<InstallationBotChoice> = {}): InstallationBotChoice {
  return {
    id: "bot-shared",
    name: "Official Shared Reviewer",
    description: null,
    owned: false,
    can_manage: false,
    readiness: { ready: true, reason: null },
    eligible: true,
    ...overrides,
  };
}

function ownedChoice(id: string, name: string): InstallationBotChoice {
  return {
    id,
    name,
    description: null,
    owned: true,
    can_manage: true,
    readiness: { ready: true, reason: null },
    eligible: true,
  };
}

type SetupOverrides = {
  canManage?: boolean;
  bots?: InstallationBotChoice[];
  eligibility?: SharedBotEligibility;
  estimates?: ReviewEstimates | null;
  spendableCreditMicros?: number | null;
};

function makeSetupBody(overrides: SetupOverrides = {}): Record<string, unknown> {
  const bots = overrides.bots ?? [sharedChoice()];
  return {
    app: {
      id: "app-row-1",
      github_app_id: APP_ID,
      name: "mstar-inspector",
      slug: "mstar-inspector",
      avatar_url: null,
      description: null,
      owner_workspace_name: null,
      owned: false,
      is_platform: true,
      installation: { state: "not_installed", next_step: "github", confirmed: false, ready_bot_count: 0 },
    },
    can_manage: overrides.canManage ?? true,
    connect_available: true,
    legacy_bind_available: false,
    shared_bot_allowed: true,
    selected_bot_ids: [],
    bots,
    retained_bots: [],
    review_estimates: overrides.estimates === undefined ? makeEstimates() : overrides.estimates,
    ...(overrides.spendableCreditMicros === undefined
      ? {}
      : { spendable_credit_micros: overrides.spendableCreditMicros }),
    shared_bot_eligibility: overrides.eligibility ?? ELIGIBLE,
  };
}

function makeAdmitBody(
  repos: Array<{ repo_id: number; owner: string; name: string; alreadyAdded: boolean }>,
  overrides: Partial<SetupAdmitState> = {},
): Record<string, unknown> {
  return {
    status: "ready",
    repositories: repos,
    excludedNonAdminCount: 1,
    excludedOtherWorkspaceCount: 2,
    precheckDefault: repos.length <= 5,
    ...overrides,
  };
}

function threeRepos() {
  return [1, 2, 3].map((n) => ({
    repo_id: n,
    owner: "acme",
    name: `repo-${n}`,
    alreadyAdded: false,
  }));
}

function fourteenRepos() {
  const letters = "abcdefghijklmn".split("");
  return letters.map((letter, index) => ({
    repo_id: index + 1,
    owner: "acme",
    name: `service-${letter}`,
    alreadyAdded: false,
  }));
}

function makeBoot(overrides: Partial<SpaBoot> = {}): SpaBoot {
  return {
    locale: "en",
    login: "octocat",
    name: "Octo",
    workspaceRef: "acme",
    deploymentMode: "saas",
    memberships: [
      { id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
    ],
    ...overrides,
  };
}

type FetchCall = { url: string; method: string; body: unknown };

type StubRoute = { status: number; body: unknown } | ((call: FetchCall) => { status: number; body: unknown });

function stubFetch(handler: (call: FetchCall) => StubRoute): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    let body: unknown = init?.body ?? null;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        body = String(body);
      }
    }
    const call = { url, method, body };
    calls.push(call);
    const out = handler(call);
    const resolved = typeof out === "function" ? out(call) : out;
    return new Response(JSON.stringify(resolved.body), {
      status: resolved.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

function defaultFetch(options: {
  setup?: SetupOverrides | (() => SetupOverrides);
  admit?: Record<string, unknown> | (() => Record<string, unknown>);
  onPost?: (call: FetchCall) => { status: number; body: unknown } | undefined;
}): FetchCall[] {
  return stubFetch((call) => {
    if (call.method === "GET" && call.url.includes("/api/setup/admit-state")) {
      const admit = typeof options.admit === "function" ? options.admit() : options.admit;
      return { status: 200, body: admit ?? makeAdmitBody(threeRepos()) };
    }
    if (call.method === "GET" && call.url.includes(`/api/apps/${APP_ID}/installation-setup`)) {
      const setup = typeof options.setup === "function" ? options.setup() : options.setup;
      return { status: 200, body: makeSetupBody(setup) };
    }
    if (call.method === "POST") {
      const custom = options.onPost?.(call);
      if (custom) return custom;
      if (call.url.endsWith("/api/setup/complete")) return { status: 200, body: completeOk() };
    }
    return { status: 404, body: { error: "not_found" } };
  });
}

type Mounted = {
  container: HTMLElement;
  root: Root;
  win: Window;
  assigned: string[];
  cleanup: () => Promise<void>;
};

const liveMounts: Mounted[] = [];
const originalFetch = globalThis.fetch;

async function mount(
  boot: SpaBoot,
  options: { search?: string; node?: React.ReactNode } = {},
): Promise<Mounted> {
  const { win, cleanup } = installDom(
    `http://localhost${BASE}/onboarding${options.search ?? SEARCH}`,
  );
  const assigned: string[] = [];
  win.location.assign = (url: string | URL) => {
    assigned.push(String(url));
  };
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(options.node ?? createElement(OnboardingPage, { boot }));
  });
  await flush();
  const m: Mounted = {
    container: container as unknown as HTMLElement,
    root,
    win,
    assigned,
    cleanup: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
  liveMounts.push(m);
  return m;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Bun.sleep(5);
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error("Expected element to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

async function setInput(m: Mounted, el: Element | null | undefined, value: string): Promise<void> {
  if (!el) throw new Error("Expected input to set value");
  const proto =
    el.tagName === "SELECT" ? m.win.HTMLSelectElement : m.win.HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(
      new m.win.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }) as unknown as Event,
    );
  });
  await flush();
}

function submitButton(container: HTMLElement): HTMLButtonElement {
  return container.querySelector('[data-slot="onboarding-submit"]') as HTMLButtonElement;
}

function checkboxes(container: HTMLElement): HTMLInputElement[] {
  return [...container.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
}

function checkedIds(container: HTMLElement): number[] {
  return checkboxes(container)
    .filter((el) => el.checked)
    .map((el) => Number(el.getAttribute("data-repo-id")));
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (b) => (b.textContent ?? "").trim() === text || (b.textContent ?? "").includes(text),
  ) as unknown as HTMLButtonElement | undefined;
}

function completeOk() {
  return {
    completed: true,
    installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 },
    created: [],
    duplicates: [],
    refused: [],
  };
}

const CREATE_RESULT = {
  id: "bot-created-1",
  name: "my-openai-bot",
  readiness: { ready: true, reason: null },
  defaultChain: "chain-1",
};

afterEach(async () => {
  while (liveMounts.length > 0) {
    await liveMounts.pop()!.cleanup();
  }
  globalThis.fetch = originalFetch;
});

describe("OnboardingPage scenarios", () => {
  test("free-eligible-3repos: shared default, 3 repos pre-checked & uncheckable by manager, exact submit body and navigation", async () => {
    const calls = defaultFetch({});
    const m = await mount(makeBoot());

    expect(m.container.textContent).toContain("mstar-inspector");
    expect(m.container.textContent).toContain(t("en", "onboarding.page.authorized"));
    const back = m.container.querySelector(`a[href="${BASE}/repos"]`) as HTMLAnchorElement;
    expect(back).not.toBeNull();

    const sharedCard = m.container.querySelector('[data-choice="shared"]')!;
    const byokCard = m.container.querySelector('[data-choice="byok"]')!;
    expect(sharedCard.getAttribute("aria-checked")).toBe("true");
    expect(byokCard.getAttribute("aria-checked")).toBe("false");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();

    const reposRegion = m.container.querySelector('[data-slot="onboarding-repos"]')!;
    expect(reposRegion).not.toBeNull();
    expect(checkboxes(m.container).map((c) => c.checked)).toEqual([true, true, true]);
    expect(checkedIds(m.container)).toEqual([1, 2, 3]);

    await click(checkboxes(m.container)[1]);
    expect(checkedIds(m.container)).toEqual([1, 3]);
    await click(checkboxes(m.container)[1]);
    expect(checkedIds(m.container)).toEqual([1, 2, 3]);

    expect(submitButton(m.container).disabled).toBe(false);
    await click(submitButton(m.container));

    const completes = calls.filter((c) => c.url.endsWith("/api/setup/complete"));
    expect(completes).toEqual([
      {
        url: `${BASE}/api/setup/complete`,
        method: "POST",
        body: {
          githubAppId: APP_ID,
          installationId: INSTALLATION_ID,
          botIds: ["bot-shared"],
          repoIds: [1, 2, 3],
        },
      },
    ]);
    expect(m.assigned).toEqual([`${BASE}/repos`]);
    expect(calls.every((c) => !c.url.includes("/api/billing"))).toBe(true);
  });

  test("free-new-account-5d: dynamic min/current/remaining days, Upgrade Pro entry, auto BYOK + Quick Setup", async () => {
    defaultFetch({
      setup: {
        eligibility: {
          allowed: false,
          reason: "account_too_new",
          minGithubAgeDays: 30,
          currentAccountAgeDays: 25,
          remainingDays: 5,
        },
      },
    });
    const m = await mount(makeBoot());
    const text = m.container.textContent ?? "";
    expect(text).toContain("30");
    expect(text).toContain("25");
    expect(text).toContain("5");
    expect(text).toContain(t("en", "onboarding.upgradePro"));
    const upgrade = m.container.querySelector('[data-slot="upgrade-pro"]') as HTMLButtonElement | null;
    expect(upgrade).not.toBeNull();
    expect(upgrade?.tagName).toBe("BUTTON");
    await click(upgrade);
    expect(m.assigned).toEqual([`${BASE}/settings?tab=plan-usage`]);

    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    expect(m.container.querySelector('[data-choice="shared"]')!.getAttribute("aria-checked")).toBe("false");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
    expect(submitButton(m.container).disabled).toBe(true);
  });

  test("free-age-unverified: auto BYOK and Re-verify GitHub sign-in starts connect OAuth in same tab", async () => {
    const calls = defaultFetch({
      setup: {
        eligibility: {
          allowed: false,
          reason: "account_age_unverified",
          minGithubAgeDays: 30,
          currentAccountAgeDays: null,
          remainingDays: null,
        },
      },
      onPost: (call) => {
        if (call.url.endsWith("/connect-installations")) {
          return {
            status: 200,
            body: { authorize_url: "https://github.com/login/oauth/authorize?client_id=abc" },
          };
        }
        return undefined;
      },
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();

    const reverify = buttonByText(m.container, t("en", "onboarding.reverifyGithub"));
    await click(reverify);

    const oauth = calls.find((c) => c.url.endsWith("/connect-installations"));
    expect(oauth?.method).toBe("POST");
    expect(oauth?.url).toBe(`${BASE}/api/apps/${APP_ID}/connect-installations`);
    expect(m.assigned).toEqual(["https://github.com/login/oauth/authorize?client_id=abc"]);
  });

  test("free-platform-off: shared card locked with paused reason and BYOK selected", async () => {
    defaultFetch({
      setup: {
        eligibility: {
          allowed: false,
          reason: "disabled_by_platform",
          minGithubAgeDays: 30,
          currentAccountAgeDays: 10,
          remainingDays: null,
        },
      },
    });
    const m = await mount(makeBoot());
    const shared = m.container.querySelector('[data-choice="shared"]')!;
    expect(shared.getAttribute("aria-disabled")).toBe("true");
    expect(shared.textContent).toContain(t("en", "onboarding.pausedByPlatformBadge"));
    expect(m.container.querySelector('[data-slot="shared-card"]')!.textContent).toContain(
      t("en", "onboarding.disabledByPlatformReason"),
    );
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
  });

  test("shared card shows the stored shared Bot multiplier from the setup payload", async () => {
    defaultFetch({ setup: { bots: [sharedChoice({ multiplier: 0.6 })] } });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="shared-multiplier"]')?.textContent).toBe("×0.6");
  });

  test("free-existing-byok: row hidden in default shared state, shown above Quick Setup in BYOK with default selection", async () => {
    const calls = defaultFetch({
      setup: { bots: [sharedChoice(), ownedChoice("bot-existing-1", "my-deepseek-bot")] },
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete") ? { status: 200, body: completeOk() } : undefined,
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="existing-byok-row"]')).toBeNull();
    expect(m.container.querySelector('[data-slot="use-existing-byok"]')).toBeNull();
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
    expect(submitButton(m.container).disabled).toBe(false);
    expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      t("en", "onboarding.page.willBind", { name: "Official Shared Reviewer" }),
    );

    await click(m.container.querySelector('[data-choice="byok"]'));
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    const row = m.container.querySelector('[data-slot="existing-byok-row"]');
    expect(row?.textContent).toContain("my-deepseek-bot");
    expect(row?.textContent).toContain(t("en", "onboarding.readyLabel"));
    expect(row?.querySelector('[data-slot="use-existing-byok"]')?.textContent).toBe(
      t("en", "onboarding.selectedLabel"),
    );
    // Existing ready Bot is selected and the new-bot form starts collapsed behind the toggle.
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
    const toggleBtn = row?.querySelector('[data-slot="toggle-new-byok-form"]') as HTMLButtonElement;
    expect(toggleBtn.textContent).toBe(t("en", "onboarding.createNewByok"));

    await click(toggleBtn);
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
    expect(row?.querySelector('[data-slot="toggle-new-byok-form"]')?.textContent).toBe(
      t("en", "onboarding.hideNewByok"),
    );
    expect(submitButton(m.container).disabled).toBe(true);

    await click(row?.querySelector('[data-slot="use-existing-byok"]') as HTMLButtonElement);
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
    expect(row?.querySelector('[data-slot="use-existing-byok"]')?.textContent).toBe(
      t("en", "onboarding.selectedLabel"),
    );
    const rowOrder = [...m.container.querySelectorAll("[data-slot], section")].filter(
      (el) =>
        el.hasAttribute("data-slot") &&
        (el.getAttribute("data-slot") === "existing-byok-row" ||
          el.querySelector('[data-slot="quick-setup-api-key"]') !== null),
    );
    expect(rowOrder[0]).toBe(row!);
    expect(submitButton(m.container).disabled).toBe(false);

    await click(submitButton(m.container));
    const complete = calls.find((c) => c.url.endsWith("/api/setup/complete"));
    expect(complete?.body).toMatchObject({ botIds: ["bot-existing-1"] });
    expect(m.assigned).toEqual([`${BASE}/repos`]);
  });

  test("locked BYOK without a ready bot disables submit with the BYOK hint in en and zh_CN; Member sees no hint", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      defaultFetch({
        setup: {
          bots: [sharedChoice({ eligible: false })],
          eligibility: {
            allowed: false,
            reason: "account_too_new",
            minGithubAgeDays: 30,
            currentAccountAgeDays: 5,
            remainingDays: 25,
          },
        },
      });
      const m = await mount(makeBoot({ locale }));
      expect(submitButton(m.container).disabled).toBe(true);
      expect(m.container.querySelector('[data-slot="shared-card"] h3')?.textContent).toBe("Official Shared Reviewer");
      const hint = m.container.querySelector('[data-slot="onboarding-submit-hint"]');
      expect(hint?.textContent).toBe(
        locale === "en"
          ? "Verify an API Key or select an existing ready BYOK Bot first"
          : "请先验证 API Key 或选用已就绪的 BYOK Bot",
      );
      expect(hint?.textContent).toBe(t(locale, "onboarding.page.submitHintByokNotReady"));
    }

    defaultFetch({
      setup: {
        canManage: false,
        bots: [sharedChoice({ eligible: false })],
        eligibility: {
          allowed: false,
          reason: "account_too_new",
          minGithubAgeDays: 30,
          currentAccountAgeDays: 5,
          remainingDays: 25,
        },
      },
    });
    const member = await mount(
      makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }] }),
    );
    expect(member.container.querySelector('[data-slot="onboarding-readonly"]')).not.toBeNull();
    expect(submitButton(member.container).disabled).toBe(true);
    expect(member.container.querySelector('[data-slot="onboarding-submit-hint"]')).toBeNull();
  });

  test("locked BYOK with an existing ready bot auto-selects it by default and enables submit", async () => {
    const calls = defaultFetch({
      setup: {
        bots: [sharedChoice({ eligible: false }), ownedChoice("bot-existing-1", "my-deepseek-bot")],
        eligibility: {
          allowed: false,
          reason: "account_age_unverified",
          minGithubAgeDays: 30,
          currentAccountAgeDays: null,
          remainingDays: null,
        },
      },
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    expect(m.container.querySelector('[data-slot="existing-byok-row"]')).not.toBeNull();
    expect(m.container.querySelector('[data-slot="use-existing-byok"]')?.textContent).toBe(
      t("en", "onboarding.selectedLabel"),
    );
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
    expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      t("en", "onboarding.page.willBind", { name: "my-deepseek-bot" }),
    );
    expect(submitButton(m.container).disabled).toBe(false);
    await click(submitButton(m.container));
    const complete = calls.find((c) => c.url.endsWith("/api/setup/complete"));
    expect(complete?.body).toMatchObject({ botIds: ["bot-existing-1"] });
  });

  test("shared selected with no shared bot renders the shared-unavailable hint and disables submit", async () => {
    defaultFetch({ setup: { bots: [], eligibility: ELIGIBLE } });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-choice="shared"]')!.getAttribute("aria-checked")).toBe("true");
    expect(submitButton(m.container).disabled).toBe(true);
    expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      "Shared Bot is unavailable — choose your own Bot",
    );

    defaultFetch({ setup: { bots: [], eligibility: ELIGIBLE } });
    const zh = await mount(makeBoot({ locale: "zh_CN" }));
    expect(zh.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      "官方共享 Bot 当前不可用，请切换自有 Bot",
    );
  });

  test("free-honest-hint renders on Free OnboardingPage and stays hidden on Pro", async () => {
    defaultFetch({});
    const free = await mount(makeBoot());
    expect(free.container.querySelector('[data-slot="free-honest-hint"]')).not.toBeNull();

    defaultFetch({ setup: { eligibility: ELIGIBLE } });
    const pro = await mount(
      makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }] }),
    );
    expect(pro.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
  });

  test("OnboardingPage passes spendable_credit_micros through to BotCompareCards and never displays floored product 9.60", async () => {
    const multiplierEstimates: ReviewEstimates = {
      byokRateBps: 800,
      shared: {
        quick: { costMicros: 300_000, reviews: 33 },
        standard: { costMicros: 600_000, reviews: 16 },
        deep: { costMicros: 2_400_000, reviews: 4 },
      },
      byok: {
        quick: { costMicros: 40_000, reviews: 250 },
        standard: { costMicros: 80_000, reviews: 125 },
        deep: { costMicros: 320_000, reviews: 31 },
      },
    };
    defaultFetch({
      setup: {
        eligibility: ELIGIBLE,
        estimates: multiplierEstimates,
        spendableCreditMicros: 10_000_000,
        bots: [sharedChoice({ multiplier: 0.6 })],
      },
    });
    const mounted = await mount(makeBoot());
    expect(mounted.container.querySelector('[data-choice="shared"] [data-variant="card"]')?.textContent).toContain(
      "10.00 Credits",
    );
    expect(mounted.container.querySelector('[data-choice="byok"] [data-variant="card"]')?.textContent).toContain(
      "10.00 Credits",
    );
    expect(mounted.container.querySelector('[data-slot="free-honest-hint"]')?.textContent).toBe(
      t("en", "onboarding.freeSharedCreditsHint", { credits: "10.00", shared: 16 }),
    );
    expect(mounted.container.textContent).not.toContain("9.60");
  });

  test("pro-org-14repos: zero pre-checked, search filter, select filtered and clear, excluded counts", async () => {
    defaultFetch({
      setup: { eligibility: ELIGIBLE },
      admit: makeAdmitBody(fourteenRepos(), {
        precheckDefault: false,
        excludedNonAdminCount: 4,
        excludedOtherWorkspaceCount: 2,
      }),
    });
    const m = await mount(makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }] }));
    expect(checkboxes(m.container)).toHaveLength(14);
    expect(checkedIds(m.container)).toEqual([]);
    expect(submitButton(m.container).disabled).toBe(true);
    expect(m.container.textContent).toContain("4");
    expect(m.container.textContent).toContain("2");

    const search = m.container.querySelector(
      `input[aria-label="${t("en", "onboarding.page.filterRepos")}"]`,
    ) as HTMLInputElement;
    expect(search).not.toBeNull();
    await setInput(m, search, "service-c");
    expect(checkboxes(m.container)).toHaveLength(1);

    await click(m.container.querySelector('[data-slot="onboarding-select-filtered"]'));
    expect(checkedIds(m.container)).toEqual([3]);

    await setInput(m, search, "");
    expect(checkboxes(m.container)).toHaveLength(14);
    expect(checkedIds(m.container)).toEqual([3]);

    await click(m.container.querySelector('[data-slot="onboarding-select-filtered"]'));
    expect(checkedIds(m.container)).toHaveLength(14);
    expect(submitButton(m.container).disabled).toBe(false);

    await click(m.container.querySelector('[data-slot="onboarding-clear-repos"]'));
    expect(checkedIds(m.container)).toEqual([]);
    expect(submitButton(m.container).disabled).toBe(true);
  });

  test("botReady with zero selected repos shows the p1 repository hint in en and zh_CN until a repo is checked", async () => {
    for (const [locale, expected] of [
      ["en", "Select at least 1 repository"],
      ["zh_CN", "请至少勾选 1 个仓库"],
    ] as const) {
      defaultFetch({
        setup: { eligibility: ELIGIBLE },
        admit: makeAdmitBody(fourteenRepos(), { precheckDefault: false }),
      });
      const m = await mount(
        makeBoot({
          locale,
          memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
        }),
      );
      expect(checkedIds(m.container)).toEqual([]);
      expect(submitButton(m.container).disabled).toBe(true);
      const hint = m.container.querySelector('[data-slot="onboarding-submit-hint"]');
      expect(hint?.textContent).toBe(expected);
      expect(hint?.textContent).toBe(t(locale, "onboarding.page.submitHintNoRepo"));

      await click(m.container.querySelector('[data-slot="onboarding-select-filtered"]'));
      expect(checkedIds(m.container).length).toBeGreaterThan(0);
      expect(submitButton(m.container).disabled).toBe(false);
      expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        t(locale, "onboarding.page.willBind", { name: "Official Shared Reviewer" }),
      );
    }
  });

  test("will-bind hint renders selected Bot name in enabled states (EN/ZH, shared / existing BYOK / created BYOK / self-hosted)", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      // 1. Shared selected
      defaultFetch({});
      const sharedMount = await mount(makeBoot({ locale }));
      expect(sharedMount.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        t(locale, "onboarding.page.willBind", { name: "Official Shared Reviewer" }),
      );

      // 2. Existing BYOK selected
      defaultFetch({ setup: { bots: [sharedChoice(), ownedChoice("bot-existing-1", "my-deepseek-bot")] } });
      const existingMount = await mount(makeBoot({ locale }));
      await click(existingMount.container.querySelector('[data-choice="byok"]'));
      expect(existingMount.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        t(locale, "onboarding.page.willBind", { name: "my-deepseek-bot" }),
      );

      // 3. Created BYOK via Quick Setup
      defaultFetch({
        setup: {
          eligibility: {
            allowed: false,
            reason: "account_too_new",
            minGithubAgeDays: 30,
            currentAccountAgeDays: 5,
            remainingDays: 25,
          },
        },
        onPost: (call) => {
          if (call.url.endsWith("/quick-setup/verify")) {
            return { status: 200, body: { ok: true, models: ["model-alpha"], defaultModel: "model-alpha" } };
          }
          if (call.url.endsWith("/api/review-bots/quick-setup")) {
            return { status: 200, body: CREATE_RESULT };
          }
          return undefined;
        },
      });
      const createdMount = await mount(makeBoot({ locale }));
      await setInput(
        createdMount,
        createdMount.container.querySelector('[data-slot="quick-setup-api-key"]'),
        "sk-test-key",
      );
      await click(createdMount.container.querySelector('[data-slot="quick-setup-verify"]'));
      await click(createdMount.container.querySelector('[data-slot="quick-setup-create"]'));
      expect(createdMount.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        t(locale, "onboarding.page.willBind", { name: CREATE_RESULT.name }),
      );

      // 4. Self-hosted ready own Bot selected by default
      defaultFetch({
        setup: {
          bots: [ownedChoice("bot-owned-1", "studio-byok-bot")],
          estimates: null,
          eligibility: { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null },
        },
      });
      const selfHostedMount = await mount(makeBoot({ locale, deploymentMode: "self-hosted" }));
      expect(selfHostedMount.container.querySelector('[data-slot="use-existing-byok"]')?.textContent).toBe(
        t(locale, "onboarding.selectedLabel"),
      );
      expect(selfHostedMount.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        t(locale, "onboarding.page.willBind", { name: "studio-byok-bot" }),
      );
    }
  });

  test("pro-topup-240: renders live estimates from fixture and zero billing reads", async () => {
    const calls = defaultFetch({ setup: { estimates: makeEstimates(240, 3000) } });
    const m = await mount(
      makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }] }),
    );
    expect(m.container.querySelector('[data-slot="byok-advantage-badge"]')?.textContent).toContain("12.5");
    expect(m.container.textContent).toContain("240");
    expect(m.container.textContent).toContain("3000");
    expect(m.container.querySelectorAll('[data-slot="review-estimate-strip"]').length).toBeGreaterThan(0);
    expect(calls.every((c) => !c.url.includes("/api/billing"))).toBe(true);
  });

  test("failure-recovery: quick-setup invalid_key / quota_exhausted / unreachable preserve input and recover into created bot submit", async () => {
    for (const reason of ["invalid_key", "quota_exhausted", "unreachable"] as const) {
      let verifyAttempts = 0;
      const calls = defaultFetch({
        setup: {
          eligibility: {
            allowed: false,
            reason: "account_too_new",
            minGithubAgeDays: 30,
            currentAccountAgeDays: 20,
            remainingDays: 10,
          },
        },
        onPost: (call) => {
          if (call.url.endsWith("/quick-setup/verify")) {
            verifyAttempts += 1;
            if (verifyAttempts === 1) return { status: 200, body: { ok: false, reason } };
            return { status: 200, body: { ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-alpha" } };
          }
          if (call.url.endsWith("/api/review-bots/quick-setup")) {
            return { status: 200, body: CREATE_RESULT };
          }
          if (call.url.endsWith("/api/setup/complete")) {
            return { status: 200, body: completeOk() };
          }
          return undefined;
        },
      });
      const m = await mount(makeBoot());
      await click(m.container.querySelector('[data-provider="custom"]'));
      await setInput(m, m.container.querySelector('[data-slot="quick-setup-base-url"]'), "https://api.example.test/v1");
      await setInput(m, m.container.querySelector('[data-slot="quick-setup-api-key"]'), "sk-test-secret-key");

      await click(m.container.querySelector('[data-slot="quick-setup-verify"]'));
      const alert = m.container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect((m.container.querySelector('[data-slot="quick-setup-api-key"]') as HTMLInputElement).value).toBe("sk-test-secret-key");
      expect((m.container.querySelector('[data-slot="quick-setup-base-url"]') as HTMLInputElement).value).toBe("https://api.example.test/v1");
      expect((m.container.querySelector('[data-provider="custom"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");

      await click(m.container.querySelector('[data-slot="quick-setup-retry-verify"]'));
      const modelSelect = m.container.querySelector('[data-slot="quick-setup-models"]') as HTMLSelectElement;
      expect(modelSelect).not.toBeNull();
      expect(modelSelect.value).toBe("model-alpha");
      await setInput(m, modelSelect, "model-beta");

      await click(m.container.querySelector('[data-slot="quick-setup-create"]'));
      const createCall = calls.find((c) => c.url.endsWith("/api/review-bots/quick-setup"));
      expect(createCall?.body).toMatchObject({ providerId: "custom", modelId: "model-beta", apiKey: "sk-test-secret-key" });

      expect(submitButton(m.container).disabled).toBe(false);
      await click(submitButton(m.container));
      const complete = calls.find((c) => c.url.endsWith("/api/setup/complete"));
      expect(complete?.body).toMatchObject({ botIds: ["bot-created-1"] });
      expect(m.assigned).toEqual([`${BASE}/repos`]);
    }
  });

  test("failure-recovery: 400 setup_ticket_expired shows expired face whose re-verify navigates same-tab to GitHub install", async () => {
    let postCount = 0;
    const calls = stubFetch((call) => {
      if (call.method === "GET" && call.url.includes("/api/setup/admit-state")) {
        return { status: 200, body: makeAdmitBody(threeRepos()) };
      }
      if (call.method === "GET" && call.url.includes("/installation-setup")) {
        return { status: 200, body: makeSetupBody({}) };
      }
      if (call.url.endsWith("/api/setup/complete")) {
        postCount += 1;
        return { status: 400, body: { error: "setup_ticket_expired" } };
      }
      return { status: 404, body: {} };
    });

    const m = await mount(makeBoot());
    await click(submitButton(m.container));
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')).not.toBeNull();
    expect(submitButton(m.container).disabled).toBe(true);

    const reverify = m.container.querySelector(
      '[data-slot="onboarding-reverify-ticket"]',
    ) as HTMLButtonElement;
    expect(reverify).not.toBeNull();
    expect(reverify.disabled).toBe(false);
    expect(reverify.getAttribute("target")).toBeNull();

    await click(reverify);
    expect(m.assigned).toEqual([`https://github.com/apps/mstar-inspector/installations/new`]);
    // Recovery re-enters attach OAuth instead of re-reading admit-state or reposting complete.
    expect(calls.filter((c) => c.method === "GET" && c.url.includes("admit-state"))).toHaveLength(1);
    expect(postCount).toBe(1);
  });

  test("expired re-verify falls back to /apps?install=<app> without slug and is disabled for Member", async () => {
    stubFetch((call) => {
      if (call.url.includes("/api/setup/admit-state")) {
        return { status: 200, body: makeAdmitBody(threeRepos(), { status: "expired" }) };
      }
      const body = makeSetupBody({ canManage: false });
      return { status: 200, body: { ...body, app: { ...(body.app as Record<string, unknown>), slug: null } } };
    });
    const member = await mount(
      makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }] }),
    );
    const memberBtn = member.container.querySelector(
      '[data-slot="onboarding-reverify-ticket"]',
    ) as HTMLButtonElement;
    expect(memberBtn.disabled).toBe(true);
    await click(memberBtn);
    expect(member.assigned).toEqual([]);

    const managerCalls = stubFetch((call) => {
      if (call.url.includes("/api/setup/admit-state")) {
        return { status: 200, body: makeAdmitBody(threeRepos(), { status: "expired" }) };
      }
      const body = makeSetupBody({});
      return { status: 200, body: { ...body, app: { ...(body.app as Record<string, unknown>), slug: null } } };
    });
    const manager = await mount(makeBoot());
    const managerBtn = manager.container.querySelector(
      '[data-slot="onboarding-reverify-ticket"]',
    ) as HTMLButtonElement;
    await click(managerBtn);
    expect(manager.assigned).toEqual([`${BASE}/apps?install=${APP_ID}`]);
    expect(managerCalls.filter((c) => c.method === "GET" && c.url.includes("admit-state"))).toHaveLength(1);
  });

  test("admit-state 401 for a manager renders the expired face instead of generic error", async () => {
    stubFetch((call) => {
      if (call.url.includes("/api/setup/admit-state")) {
        return { status: 401, body: { error: "invalid_setup_ticket" } };
      }
      return { status: 200, body: makeSetupBody({}) };
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')).not.toBeNull();
    expect(m.container.querySelector('[data-slot="error-state"]')).toBeNull();
    expect((m.container.querySelector('[data-slot="onboarding-reverify-ticket"]') as HTMLButtonElement).disabled).toBe(false);
  });

  test("setup/complete 401 invalid_setup_ticket maps to the expired face; malformed 200 body never navigates", async () => {
    defaultFetch({
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete")
          ? { status: 401, body: { error: "invalid_setup_ticket" } }
          : undefined,
    });
    const m = await mount(makeBoot());
    await click(submitButton(m.container));
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')).not.toBeNull();
    expect(m.assigned).toEqual([]);

    defaultFetch({
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete") ? { status: 200, body: { ok: true } } : undefined,
    });
    const m2 = await mount(makeBoot());
    await click(submitButton(m2.container));
    expect(m2.assigned).toEqual([]);
    expect(m2.container.textContent).toContain(t("en", "onboarding.page.errorGeneric"));
  });

  test("initial admit status expired and fallback_required render recovery slots and ticket-expired hint only", async () => {
    defaultFetch({ admit: makeAdmitBody(threeRepos(), { status: "expired", precheckDefault: false }) });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')).not.toBeNull();
    expect(submitButton(m.container).disabled).toBe(true);
    expect(m.container.querySelectorAll('[data-slot="onboarding-submit-hint"]')).toHaveLength(1);
    expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      "Ticket expired — re-verify repositories first",
    );

    defaultFetch({
      admit: makeAdmitBody([], { status: "fallback_required", precheckDefault: false }),
    });
    const m2 = await mount(makeBoot());
    const fb = m2.container.querySelector('[data-slot="onboarding-fallback"]');
    expect(fb).not.toBeNull();
    const link = m2.container.querySelector('[data-slot="onboarding-fallback-link"]') as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(`${BASE}/apps?install=${APP_ID}`);
    expect(link.getAttribute("target")).toBeNull();
    expect(submitButton(m2.container).disabled).toBe(true);
    expect(m2.container.querySelectorAll('[data-slot="onboarding-submit-hint"]')).toHaveLength(1);
    expect(m2.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      "Ticket expired — re-verify repositories first",
    );
  });

  test("expired and fallback_required hints suppress bot hint even when bot not ready; Member gets no hint", async () => {
    for (const status of ["expired", "fallback_required"] as const) {
      defaultFetch({
        setup: { bots: [] },
        admit: makeAdmitBody([], { status, precheckDefault: false }),
      });
      const m = await mount(makeBoot());
      const hints = m.container.querySelectorAll('[data-slot="onboarding-submit-hint"]');
      expect(hints).toHaveLength(1);
      expect(hints[0]?.textContent).toBe("Ticket expired — re-verify repositories first");
      expect(m.container.textContent).not.toContain(t("en", "onboarding.page.submitHintByokNotReady"));
      expect(m.container.textContent).not.toContain(t("en", "onboarding.page.submitHintSharedUnavailable"));
    }

    stubFetch((call) => {
      if (call.url.includes("/api/setup/admit-state")) {
        return { status: 200, body: makeAdmitBody(threeRepos(), { status: "expired", precheckDefault: false }) };
      }
      return { status: 200, body: makeSetupBody({ canManage: false }) };
    });
    const member = await mount(
      makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }] }),
    );
    expect(member.container.querySelector('[data-slot="onboarding-expired"]')).not.toBeNull();
    expect(member.container.querySelector('[data-slot="onboarding-submit-hint"]')).toBeNull();
  });

  test("member-readonly (admit-state 401/403 for member): read-only notice, all inputs/buttons disabled, zero writes", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const calls = stubFetch((call) => {
        if (call.url.includes("/api/setup/admit-state")) {
          return { status: 403, body: { error: "forbidden" } };
        }
        if (call.url.includes("/installation-setup")) {
          return { status: 200, body: makeSetupBody({ canManage: false }) };
        }
        return { status: 200, body: {} };
      });
      const m = await mount(
        makeBoot({
          locale,
          memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
        }),
      );
      const readOnlyCopy = t(locale, "onboarding.page.readOnlyNotice");
      const fullText = m.container.textContent ?? "";
      expect(m.container.querySelector('[data-slot="onboarding-readonly"]')).not.toBeNull();
      const notice = m.container.querySelector('[data-slot="onboarding-readonly"]')?.textContent ?? "";
      expect(notice).toContain(readOnlyCopy);
      expect(notice).not.toMatch(/repositories/i);
      // Verbatim readOnlyNotice appears exactly once (no duplicate inside Section B).
      expect(fullText.split(readOnlyCopy)).toHaveLength(2);
      const reposPlaceholder = m.container.querySelector('[data-slot="onboarding-repos-readonly"]');
      expect(reposPlaceholder?.textContent).toBe(t(locale, "onboarding.page.reposHiddenReadOnly"));
      expect(reposPlaceholder?.textContent).not.toContain(readOnlyCopy);
      // Action bar shows subtle permission hint when !canManage (distinct from owner/admin submit hints).
      const permissionHint = m.container.querySelector('[data-slot="onboarding-readonly-hint"]');
      expect(permissionHint?.textContent).toBe(t(locale, "onboarding.page.actionBarReadOnlyHint"));
      expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')).toBeNull();
      // OD-002 invariants: 0 checkboxes, 0 enabled write controls, 0 POSTs.
      expect(checkboxes(m.container)).toHaveLength(0);
      expect(submitButton(m.container).disabled).toBe(true);
      for (const input of [...m.container.querySelectorAll("input")]) {
        expect((input as HTMLInputElement).disabled).toBe(true);
      }
      for (const button of [...m.container.querySelectorAll("button")]) {
        expect((button as HTMLButtonElement).disabled).toBe(true);
      }
      await click(submitButton(m.container));
      expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    }

    // Absent when canManage is true.
    defaultFetch({});
    const manager = await mount(makeBoot());
    expect(manager.container.querySelector('[data-slot="onboarding-readonly"]')).toBeNull();
    expect(manager.container.querySelector('[data-slot="onboarding-repos-readonly"]')).toBeNull();
    expect(manager.container.querySelector('[data-slot="onboarding-readonly-hint"]')).toBeNull();
  });

  test("member-readonly with admit list: repo checkboxes disabled and zero writes", async () => {
    const calls = defaultFetch({
      setup: { canManage: false },
      admit: makeAdmitBody(threeRepos()),
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="onboarding-readonly"]')).not.toBeNull();
    expect(checkboxes(m.container).length).toBe(3);
    expect(checkboxes(m.container).every((c) => c.disabled)).toBe(true);
    expect(submitButton(m.container).disabled).toBe(true);
    await click(checkboxes(m.container)[0]);
    expect(checkedIds(m.container)).toEqual([1, 2, 3]);
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  test("unlimited: suppresses non-null estimates, renders no Credits numbers, and defaults to shared", async () => {
    defaultFetch({ setup: { estimates: makeEstimates(300, 5000) } });
    const m = await mount(
      makeBoot({
        memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "owner", plan: "Unlimited", planId: "unlimited" }],
      }),
    );
    expect(m.container.querySelectorAll('[data-slot="review-estimate-strip"]')).toHaveLength(0);
    expect(m.container.querySelector('[data-slot="byok-advantage-badge"]')).toBeNull();
    expect(m.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
    expect(m.container.textContent).not.toContain("Credits");
    expect(m.container.querySelector('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
  });

  test("large-repo search branches on precheckDefault false rather than literal count > 5", async () => {
    defaultFetch({
      admit: makeAdmitBody(threeRepos(), { precheckDefault: false }),
    });
    const m = await mount(makeBoot());
    expect(checkedIds(m.container)).toEqual([]);
    expect(m.container.querySelector('[data-slot="onboarding-repo-search"]')).not.toBeNull();
    const notice = m.container.querySelector('[data-slot="onboarding-repos"] p');
    expect(notice?.textContent).toContain(t("en", "onboarding.page.largeReposNotice", { count: 3 }));
    expect(notice?.textContent).not.toContain("> 5");
  });

  test("startAgeReverify rejects non-GitHub https authorize_url", async () => {
    defaultFetch({
      setup: {
        eligibility: {
          allowed: false,
          reason: "account_age_unverified",
          minGithubAgeDays: 30,
          currentAccountAgeDays: null,
          remainingDays: null,
        },
      },
      onPost: (call) =>
        call.url.endsWith("/connect-installations")
          ? { status: 200, body: { authorize_url: "https://evil.example.com/login/oauth/authorize?client_id=x" } }
          : undefined,
    });
    const m = await mount(makeBoot());
    await click(buttonByText(m.container, t("en", "onboarding.reverifyGithub")));
    expect(m.assigned).toEqual([]);
    expect(m.container.textContent).toContain(t("en", "onboarding.page.reverifyFailed"));
  });

  test("double-activating onboarding-submit while the first POST is in flight sends no second request", async () => {
    let completeCalls = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/setup/admit-state")) {
        return new Response(JSON.stringify(makeAdmitBody(threeRepos())), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/installation-setup")) {
        return new Response(JSON.stringify(makeSetupBody({})), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/setup/complete")) {
        completeCalls += 1;
        await gate;
        return new Response(JSON.stringify(completeOk()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const m = await mount(makeBoot());
    await act(async () => {
      submitButton(m.container).click();
    });
    expect(submitButton(m.container).disabled).toBe(true);
    await act(async () => {
      submitButton(m.container).click();
    });
    expect(completeCalls).toBe(1);
    release();
    await flush();
    expect(completeCalls).toBe(1);
    expect(m.assigned).toEqual([`${BASE}/repos`]);
  });

  test("self-hosted: p1 own-Bot (API Key) card, no shared card, no estimates, BYOK Quick Setup shown, unverified bot disables submit, zero /api/billing* requests", async () => {
    const calls = defaultFetch({
      setup: {
        bots: [],
        estimates: null,
        eligibility: { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null },
      },
    });
    const m = await mount(makeBoot({ deploymentMode: "self-hosted" }));
    expect(m.container.querySelector('[data-choice="shared"]')).toBeNull();
    expect(m.container.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    expect(m.container.querySelectorAll('[role="radio"]')).toHaveLength(1);
    const ownCard = m.container.querySelector('[data-slot="own-bot-card"]');
    expect(ownCard).not.toBeNull();
    expect(ownCard?.getAttribute("role")).toBe("radio");
    expect(ownCard?.getAttribute("data-bot")).toBe("byok");
    expect(ownCard?.getAttribute("aria-checked")).toBe("true");
    expect(ownCard?.getAttribute("aria-disabled")).toBe("false");
    expect(ownCard?.textContent).toContain("Own Bot (API Key)");
    expect(m.container.textContent).toContain("Own Bot (API Key)");
    expect(m.container.textContent).not.toContain("Own Bot (BYOK)");
    expect(m.container.querySelectorAll('[data-slot="review-estimate-strip"]')).toHaveLength(0);
    expect(m.container.textContent).not.toContain("Credits");
    expect(m.container.textContent).not.toContain("Sandbox Runtime");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
    expect(submitButton(m.container).disabled).toBe(true);
    expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')).not.toBeNull();
    expect(calls.every((c) => !c.url.includes("/api/billing"))).toBe(true);
  });

  test("self-hosted own-Bot radio card is aria-disabled for read-only Member and localized in ZH", async () => {
    stubFetch((call) => {
      if (call.url.includes("/api/setup/admit-state")) {
        return { status: 403, body: { error: "forbidden" } };
      }
      if (call.url.includes("/installation-setup")) {
        return {
          status: 200,
          body: makeSetupBody({
            canManage: false,
            bots: [],
            estimates: null,
            eligibility: { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null },
          }),
        };
      }
      return { status: 200, body: {} };
    });
    const member = await mount(
      makeBoot({
        locale: "zh_CN",
        deploymentMode: "self-hosted",
        memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
      }),
    );
    const ownCard = member.container.querySelector('[data-slot="own-bot-card"]');
    expect(ownCard?.getAttribute("role")).toBe("radio");
    expect(ownCard?.getAttribute("aria-checked")).toBe("true");
    expect(ownCard?.getAttribute("aria-disabled")).toBe("true");
    expect(ownCard?.textContent).toContain("自有 Bot（API Key）");
    expect(member.container.querySelectorAll('[role="radio"]')).toHaveLength(1);
    expect(submitButton(member.container).disabled).toBe(true);
  });
});

describe("OnboardingPage submit error mappings and read resilience", () => {
  test("repo_not_admitted / invalid_selection / bot_not_ready / complete_failed preserve selection and inputs", async () => {
    for (const [status, code] of [
      [403, "repo_not_admitted"],
      [400, "invalid_selection"],
      [409, "bot_not_ready"],
      [500, "complete_failed"],
    ] as const) {
      defaultFetch({
        setup: { eligibility: ELIGIBLE },
        onPost: (call) =>
          call.url.endsWith("/api/setup/complete") ? { status, body: { error: code } } : undefined,
      });
      const m = await mount(makeBoot());
      expect(submitButton(m.container).disabled).toBe(false);
      await click(submitButton(m.container));
      expect(m.container.querySelector('[role="alert"]')).not.toBeNull();
      expect(checkedIds(m.container)).toEqual([1, 2, 3]);
      expect(m.assigned).toEqual([]);
    }
  });

  test("409 setup_fallback_required switches to fallback face", async () => {
    defaultFetch({
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete")
          ? { status: 409, body: { error: "setup_fallback_required" } }
          : undefined,
    });
    const m = await mount(makeBoot());
    await click(submitButton(m.container));
    expect(m.container.querySelector('[data-slot="onboarding-fallback"]')).not.toBeNull();
    const link = m.container.querySelector('[data-slot="onboarding-fallback-link"]') as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(`${BASE}/apps?install=${APP_ID}`);
  });

  test("400 shared_bot_not_in_plan switches to BYOK + Quick Setup + notice and preserves repos", async () => {
    defaultFetch({
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete")
          ? { status: 400, body: { error: "shared_bot_not_in_plan", shared_bot_allowed: false } }
          : undefined,
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-choice="shared"]')!.getAttribute("aria-checked")).toBe("true");
    await click(submitButton(m.container));
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
    expect(m.container.textContent).toContain(t("en", "onboarding.page.sharedNotInPlan"));
    expect(checkedIds(m.container)).toEqual([1, 2, 3]);
  });

  test("400 shared_bot_not_in_plan defaults useExisting like selecting BYOK when a ready own Bot exists", async () => {
    defaultFetch({
      setup: { bots: [sharedChoice(), ownedChoice("bot-existing-1", "my-deepseek-bot")] },
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete")
          ? { status: 400, body: { error: "shared_bot_not_in_plan", shared_bot_allowed: false } }
          : undefined,
    });
    const m = await mount(makeBoot());
    await click(submitButton(m.container));
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    expect(m.container.querySelector('[data-slot="existing-byok-row"]')?.textContent).toContain("my-deepseek-bot");
    // Same default as selecting BYOK: the existing ready own Bot is used at once.
    expect(submitButton(m.container).disabled).toBe(false);
  });

  test("missing/invalid query params render return-to-repos face with zero reads", async () => {
    for (const search of ["", "?installation=777", "?app=12345", "?app=abc&installation=777", "?app=0&installation=777", "?app=12345&installation=-2"]) {
      const calls = defaultFetch({});
      const m = await mount(makeBoot(), { search });
      expect(m.container.querySelector('[data-slot="onboarding-invalid-params"]')).not.toBeNull();
      expect(m.container.querySelector(`a[href="${BASE}/repos"]`)).not.toBeNull();
      expect(calls).toHaveLength(0);
    }
  });

  test("read failure shows ErrorState with retry that reloads", async () => {
    let attempt = 0;
    stubFetch((call) => {
      if (call.url.includes("/installation-setup")) {
        attempt += 1;
        if (attempt === 1) return { status: 500, body: { error: "boom" } };
        return { status: 200, body: makeSetupBody({}) };
      }
      return { status: 200, body: makeAdmitBody(threeRepos()) };
    });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="error-state"]')).not.toBeNull();
    await click(buttonByText(m.container, t("en", "common.retry")));
    expect(m.container.querySelector('[data-slot="error-state"]')).toBeNull();
    expect(m.container.querySelector('[data-slot="onboarding-repos"]')).not.toBeNull();
  });

  test("pages.tsx DashboardPage renders OnboardingPage for onboarding route", async () => {
    defaultFetch({});
    const route = matchSpaRoute(`${BASE}/onboarding`);
    expect(route).not.toBeNull();
    const m = await mount(makeBoot(), {
      node: createElement(DashboardPage, { route: route!, boot: makeBoot() }),
    });
    expect(m.container.querySelector('[data-slot="onboarding-repos"]')).not.toBeNull();
  });
});

describe("OnboardingPage locale parity on key copy", () => {
  test("zh_CN renders localized header, repo controls, and expired copy", async () => {
    defaultFetch({
      admit: makeAdmitBody(fourteenRepos(), { precheckDefault: false }),
    });
    const m = await mount(makeBoot({ locale: "zh_CN" }));
    const text = m.container.textContent ?? "";
    expect(text).toContain(t("zh_CN", "onboarding.page.title"));
    expect(text).toContain(t("zh_CN", "onboarding.page.authorized"));
    expect(text).toContain(t("zh_CN", "onboarding.page.submit", { count: 0 }));
    expect(m.container.querySelector(`input[aria-label="${t("zh_CN", "onboarding.page.filterRepos")}"]`)).not.toBeNull();
    expect(text).toContain(t("zh_CN", "onboarding.page.selectFiltered"));
  });

  test("zh_CN expired face renders re-verify copy and ticket-expired submit hint", async () => {
    defaultFetch({ admit: makeAdmitBody(threeRepos(), { status: "expired" }) });
    const m = await mount(makeBoot({ locale: "zh_CN" }));
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')?.textContent).toContain(
      t("zh_CN", "onboarding.page.reverifyRepos"),
    );
    expect(m.container.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
      "授权票据已过期，请先重新验证仓库权限",
    );
  });
});

type VisualHarnessWin = Omit<Window, "fetch"> & {
  __ONBOARDING_HARNESS__: {
    state: Record<string, unknown> & { landedPath?: string | null };
    ready: Promise<void>;
    measure: () => { billingRequests: number; setupCompleteRequests: number; landedPath: string | null };
    unmount?: () => void;
  };
  __onboardingVisual: { billingRequests: number; setupCompleteRequests: number };
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
};

let harnessImportSeq = 0;

async function withVisualHarness<T>(
  search: string,
  run: (win: VisualHarnessWin, doc: Document) => Promise<T>,
  pathname = "/dashboard/ws_synth_visual/onboarding",
  ready?: (doc: Document) => boolean,
): Promise<T> {
  const baseQuery = `app=${APP_ID}&installation=${INSTALLATION_ID}`;
  const { win, cleanup } = installDom(
    `http://localhost${pathname}?${baseQuery}&${search}`,
  );
  const prevFetch = globalThis.fetch;
  win.document.body.innerHTML = '<div id="harness-root"></div>';
  const harnessWin = win as unknown as VisualHarnessWin;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    harnessWin.fetch(String(input), init)) as typeof fetch;
  const params = new URLSearchParams(search);
  const viewParam = params.get("view");
  const isReady = ready ?? ((doc: Document): boolean => {
    switch (viewParam) {
      case "repos-empty":
        return doc.querySelector('[data-slot="repos-onboarding-card"]') !== null;
      case "app-detail":
        return doc.querySelector('[data-slot="installed-chain-header"]') !== null;
      case "app-install":
      case "bots-install":
        return doc.querySelector('[data-slot="install-bot-choice"]') !== null;
      case "complete-setup":
        return params.get("admit") === "fallback_required"
          ? doc.querySelector('[data-slot="onboarding-fallback"]') !== null
          : doc.querySelector('[data-slot="onboarding-submit"]') !== null;
      default:
        return doc.querySelector("[data-overflow-probe]") !== null;
    }
  });
  try {
    await act(async () => {
      // Runtime query suffix per case: the harness reads location.search once at module evaluation.
      await import(`./onboarding-visual.tsx?harnessCase=${++harnessImportSeq}`);
    });
    // Outside act: passive effects flush on act exit and resolve the harness's ready promise.
    await harnessWin.__ONBOARDING_HARNESS__.ready;
    // Deterministic condition poll (event-loop yields, never a fixed-duration sleep).
    for (let attempt = 0; attempt < 200; attempt += 1) {
      let settled = false;
      await act(async () => {
        await Bun.sleep(0);
        settled = isReady(win.document as unknown as Document);
      });
      if (settled) break;
      if (attempt === 199) throw new Error(`visual harness never became ready for ${search}`);
    }
    return await run(harnessWin, win.document as unknown as Document);
  } finally {
    await act(async () => {
      harnessWin.__ONBOARDING_HARNESS__?.unmount?.();
    });
    globalThis.fetch = prevFetch;
    cleanup();
  }
}

describe("onboarding-visual harness fixtures", () => {
  test("estimates deep counts, billing balances, setupBots hasExistingByok and setupCompleteRequests counter", async () => {
    const scenarios: Array<[string, number, number, string | null, number | null]> = [
      ["free-eligible-3repos", 2, 31, null, null],
      ["pro-org-14repos", 25, 312, null, null],
      ["pro-topup-240", 60, 750, "studio-byok-bot", 240_000_000],
      ["unlimited", 0, 0, "studio-byok-bot", null],
    ];
    for (const [id, sharedDeep, byokDeep, ownedReadyName, balance] of scenarios) {
      await withVisualHarness(`view=complete-setup&scenario=${id}`, async (win, doc) => {
        const est = win.__ONBOARDING_HARNESS__.state.estimates as ReviewEstimates | null;
        if (id === "unlimited") {
          expect(est).toBeNull();
        } else {
          expect(est?.shared.deep.reviews).toBe(sharedDeep);
          expect(est?.byok.deep.reviews).toBe(byokDeep);
        }
        const setup = (await (
          await win.fetch(`/dashboard/ws_synth_visual/api/apps/${APP_ID}/installation-setup`)
        ).json()) as { bots: InstallationBotChoice[]; shared_bot_eligibility?: unknown };
        const readyOwned = setup.bots.filter((b) => b.owned && b.readiness.ready);
        if (ownedReadyName === null) {
          expect(readyOwned).toEqual([]);
        } else {
          expect(readyOwned.map((b) => b.name)).toEqual([ownedReadyName]);
        }
        if (balance !== null) {
          const billing = (await (await win.fetch("/dashboard/ws_synth_visual/api/billing")).json()) as {
            credits: { balanceMicros: number; includedRemainingMicros: number };
          };
          expect(billing.credits.balanceMicros).toBe(balance);
          expect(billing.credits.includedRemainingMicros).toBe(id === "pro-topup-240" ? 100_000_000 : balance);
        }
        if (id === "free-eligible-3repos") {
          const beforeBilling = win.__onboardingVisual.billingRequests;
          await win.fetch("/dashboard/ws_synth_visual/api/billing");
          expect(win.__onboardingVisual.billingRequests).toBe(beforeBilling + 1);
          expect(win.__onboardingVisual.setupCompleteRequests).toBe(0);
          expect(doc.querySelector<HTMLButtonElement>('[data-slot="onboarding-submit"]')?.disabled).toBe(false);
          await win.fetch("/dashboard/ws_synth_visual/api/setup/complete", { method: "POST", body: "{}" });
          expect(win.__onboardingVisual.setupCompleteRequests).toBe(1);
          expect(win.__ONBOARDING_HARNESS__.measure().setupCompleteRequests).toBe(1);
        }
        if (id === "pro-org-14repos" || id === "pro-topup-240") {
          expect(doc.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
        }
      });
    }

    await withVisualHarness("view=complete-setup&scenario=free-existing-byok", async (_win, doc) => {
      const setup = (await (
        await _win.fetch(`/dashboard/ws_synth_visual/api/apps/${APP_ID}/installation-setup`)
      ).json()) as { bots: InstallationBotChoice[] };
      expect(setup.bots.some((b) => b.owned && b.name === "my-deepseek-bot" && b.readiness.ready)).toBe(true);
      expect(doc.querySelector('[data-slot="existing-byok-row"]')).toBeNull();
    });
  });

  test("free-existing-byok harness submit lands on rendered TargetsPage without leaving the harness page", async () => {
    await withVisualHarness("view=complete-setup&scenario=free-existing-byok", async (win, doc) => {
      const assigned: string[] = [];
      win.location.assign = ((url: string | URL) => {
        assigned.push(String(url));
      }) as typeof win.location.assign;
      const beforePath = win.location.pathname;
      expect(win.__onboardingVisual.setupCompleteRequests).toBe(0);
      expect(doc.querySelector('[data-slot="existing-byok-row"]')).toBeNull();

      await click(doc.querySelector('[data-choice="byok"]'));
      const row = doc.querySelector('[data-slot="existing-byok-row"]');
      expect(row?.textContent).toContain("my-deepseek-bot");
      const submit = doc.querySelector<HTMLButtonElement>('[data-slot="onboarding-submit"]')!;
      expect(submit.disabled).toBe(false);
      await click(submit);
      expect(win.__onboardingVisual.setupCompleteRequests).toBe(1);
      expect(win.__ONBOARDING_HARNESS__.measure().setupCompleteRequests).toBe(1);
      // Intercepted landing keeps the page on the harness URL and records the target path.
      expect(assigned).toEqual([]);
      expect(win.location.pathname).toBe(beforePath);
      expect(win.__ONBOARDING_HARNESS__.measure().landedPath).toBe("/dashboard/ws_synth_visual/repos");
      expect(win.__ONBOARDING_HARNESS__.state.landedPath).toBe("/dashboard/ws_synth_visual/repos");

      for (let attempt = 0; attempt < 200; attempt += 1) {
        await act(async () => {
          await Bun.sleep(0);
        });
        if (doc.querySelector('a[href="/dashboard/ws_synth_visual/repos/target-1"]') !== null) break;
      }
      expect(doc.querySelector('[data-slot="onboarding-submit"]')).toBeNull();
      expect(doc.querySelector('[data-slot="onboarding-landed-targets"]')).not.toBeNull();
      expect(doc.querySelector('[data-slot="repos-onboarding-card"]')).toBeNull();
      expect(doc.querySelector('a[href="/dashboard/ws_synth_visual/repos/target-1"]')).not.toBeNull();
      expect(doc.body.textContent).toContain("repo-1");
      expect(doc.body.textContent).not.toContain(t("en", "targets.allRepositories"));
    });
  });

  test("submit from shared-eligible scenario posts once and renders TargetsPage landing in place", async () => {
    await withVisualHarness("view=complete-setup&scenario=free-eligible-3repos", async (win, doc) => {
      expect(win.__onboardingVisual.setupCompleteRequests).toBe(0);
      const submit = doc.querySelector<HTMLButtonElement>('[data-slot="onboarding-submit"]')!;
      expect(submit.disabled).toBe(false);
      await click(submit);
      expect(win.__ONBOARDING_HARNESS__.measure().setupCompleteRequests).toBe(1);
      expect(win.__ONBOARDING_HARNESS__.measure().landedPath).toBe("/dashboard/ws_synth_visual/repos");
      for (let attempt = 0; attempt < 200; attempt += 1) {
        await act(async () => {
          await Bun.sleep(0);
        });
        if (doc.querySelector('a[href="/dashboard/ws_synth_visual/repos/target-1"]') !== null) break;
      }
      expect(doc.querySelector('a[href="/dashboard/ws_synth_visual/repos/target-1"]')).not.toBeNull();
      expect(doc.querySelector('[data-slot="repos-onboarding-card"]')).toBeNull();
      expect(doc.querySelector('[data-slot="onboarding-submit"]')).toBeNull();
      expect(win.location.pathname).toBe("/dashboard/ws_synth_visual/onboarding");
    });
  });

  test("failure-recovery harness fixture is shared-eligible, byok-false, expired, and drives invalid_key recovery in place", async () => {
    await withVisualHarness("view=complete-setup&scenario=failure-recovery", async (win, doc) => {
      const setup = (await (
        await win.fetch(`/dashboard/ws_synth_visual/api/apps/${APP_ID}/installation-setup`)
      ).json()) as { shared_bot_eligibility: { allowed: boolean; reason: string }; bots: InstallationBotChoice[] };
      expect(setup.shared_bot_eligibility.allowed).toBe(true);
      expect(setup.shared_bot_eligibility.reason).toBe("eligible");
      expect(setup.bots.filter((b) => b.owned && b.readiness.ready)).toHaveLength(0);

      const admit = await (
        await win.fetch("/dashboard/ws_synth_visual/api/setup/admit-state")
      ).json() as SetupAdmitState;
      expect(admit.status).toBe("expired");
      expect(admit.precheckDefault).toBe(false);
      expect(admit.repositories).toHaveLength(3);

      // Shared is eligible (no 30/20/10 lock), admit expired drives the ticket hint only.
      expect(doc.querySelector('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
      expect(doc.body.textContent).not.toContain("25 days remaining");
      expect(doc.body.textContent).not.toContain("10 days remaining");
      expect(doc.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        "Ticket expired — re-verify repositories first",
      );

      // Collector-driven Quick Setup: select BYOK -> paste key -> verify -> invalid_key -> retry -> models.
      await click(doc.querySelector('[data-choice="byok"]'));
      const keyInput = doc.querySelector<HTMLInputElement>('[data-slot="quick-setup-api-key"]')!;
      expect(keyInput).not.toBeNull();
      await setInput({ win } as unknown as Mounted, keyInput, "sk-synthetic-invalid-key");

      await click(doc.querySelector('[data-slot="quick-setup-verify"]'));
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (doc.querySelector('[role="alert"]')?.textContent?.includes(t("en", "onboarding.failureInvalidKeyTitle"))) break;
        await act(async () => {
          await Bun.sleep(0);
        });
      }
      expect(doc.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "onboarding.failureInvalidKeyTitle"),
      );
      expect(doc.querySelector<HTMLInputElement>('[data-slot="quick-setup-api-key"]')?.value).toBe(
        "sk-synthetic-invalid-key",
      );

      await click(doc.querySelector('[data-slot="quick-setup-retry-verify"]'));
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (doc.querySelector('[data-slot="quick-setup-models"]') !== null) break;
        await act(async () => {
          await Bun.sleep(0);
        });
      }
      expect(doc.querySelector('[data-slot="quick-setup-models"]')).not.toBeNull();
      await click(doc.querySelector('[data-slot="quick-setup-create"]'));
      await flush();
      // Created BYOK bot becomes ready, but expired admit still gates submit with the ticket hint.
      expect(doc.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
        "Ticket expired — re-verify repositories first",
      );
      expect(doc.body.textContent).not.toContain(t("en", "onboarding.page.submitHintByokNotReady"));
    });
  });

  test("byokRateBps query parameter drives non-12.5 estimate ratios while default stays 800 (12.5×)", async () => {
    await withVisualHarness("view=complete-setup&scenario=free-eligible-3repos", async (win) => {
      const est = win.__ONBOARDING_HARNESS__.state.estimates as ReviewEstimates;
      expect(est.byokRateBps).toBe(800);
      expect(est.byok.standard.reviews).toBe(125);
      expect(est.shared.standard.reviews).toBe(10);
    });
    for (const [bps, byokStandard] of [[1000, 100], [500, 200]] as const) {
      await withVisualHarness(
        `view=complete-setup&scenario=free-eligible-3repos&byokRateBps=${bps}`,
        async (win, doc) => {
          const est = win.__ONBOARDING_HARNESS__.state.estimates as ReviewEstimates;
          expect(est.byokRateBps).toBe(bps);
          expect(est.byok.standard.reviews).toBe(byokStandard);
          expect(byokStandard / est.shared.standard.reviews).toBeCloseTo(10000 / bps, 2);
          expect(doc.querySelector('[data-slot="byok-advantage-badge"]')?.textContent).not.toContain("12.5");
        },
      );
    }
    await withVisualHarness("view=plan-usage&scenario=free-eligible-3repos&byokRateBps=1000", async (_win, doc) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (doc.querySelector('[data-slot="plan-usage-byok-advantage"]') !== null) break;
        await act(async () => {
          await Bun.sleep(0);
        });
      }
      expect(doc.querySelector('[data-slot="plan-usage-byok-advantage"]')?.textContent).toBe("BYOK ~10×");
    }, "/dashboard/ws_synth_visual/settings");
  });

  test("fallback_required admit selector and quota_exhausted / unreachable verify error selectors", async () => {
    await withVisualHarness("view=complete-setup&scenario=free-eligible-3repos&admit=fallback_required", async (win, doc) => {
      const admit = await (await win.fetch("/dashboard/ws_synth_visual/api/setup/admit-state")).json();
      expect(admit).toEqual({
        status: "fallback_required",
        repositories: [],
        excludedNonAdminCount: 0,
        excludedOtherWorkspaceCount: 0,
        precheckDefault: false,
      });
      expect(doc.querySelector('[data-slot="onboarding-fallback"]')).not.toBeNull();
      expect(doc.querySelector<HTMLButtonElement>('[data-slot="onboarding-submit"]')?.disabled).toBe(true);
    });

    for (const reason of ["quota_exhausted", "unreachable"] as const) {
      await withVisualHarness(`view=complete-setup&scenario=free-existing-byok&verifyError=${reason}`, async (win) => {
        const first = await (
          await win.fetch("/dashboard/ws_synth_visual/api/review-bots/quick-setup/verify", { method: "POST" })
        ).json();
        expect(first).toEqual({ ok: false, reason });
        const retry = await (
          await win.fetch("/dashboard/ws_synth_visual/api/review-bots/quick-setup/verify", { method: "POST" })
        ).json();
        expect(retry).toMatchObject({ ok: true });
      });
    }
  });

  test("self-hosted mounts real TargetsPage, AppInstallationFlow and InstalledChainSection on the real B1 payload", async () => {
    const expectedEligibility = {
      allowed: true,
      reason: "not_in_plan",
      minGithubAgeDays: 0,
      currentAccountAgeDays: null,
      remainingDays: null,
    };
    await withVisualHarness("view=repos-empty&scenario=self-hosted", async (win, doc) => {
      // The merged zero-repository state is a single centered onboarding card.
      expect(doc.querySelector('[data-slot="repos-onboarding-card"]')).not.toBeNull();
      const card = doc.querySelector('[data-slot="repos-onboarding-card"]')!;
      expect(card).not.toBeNull();
      const text = card.textContent ?? "";
      expect(text).toContain("Connect your own GitHub App to start reviewing");
      expect(text).toContain(
        "Self-hosted mode uses only your own GitHub App and your own Bot API Key, with zero billing or shared-quota dependencies.",
      );
      expect(text).toContain("Configure own GitHub App");
      expect(text).not.toContain("< 30s");
      expect(text).not.toContain("Install the official app");
      expect(text).not.toContain("shared Bot");
      const primary = card.querySelector<HTMLAnchorElement>('[data-slot="repos-onboarding-primary"]')!;
      expect(primary.tagName).toBe("A");
      expect(primary.getAttribute("href")).toBe("/dashboard/ws_synth_visual/apps");
      expect(primary.getAttribute("target")).toBeNull();
      expect(win.__onboardingVisual.billingRequests).toBe(0);
    }, "/dashboard/ws_synth_visual/repos");

    await withVisualHarness("view=app-detail&scenario=self-hosted", async (win, doc) => {
      // Real InstalledAppFace mounts header metric band + InstalledChainSection fed chain={allChainRows}.
      const chain = doc.querySelector('[data-slot="installed-chain"]')!;
      expect(chain).not.toBeNull();
      expect(doc.querySelector('[data-slot="installed-chain-header"]')).not.toBeNull();
      const band = doc.querySelector('[data-slot="metric-band"]');
      expect(band?.textContent).toContain(t("en", "appDetail.installed.metricMounted"));
      expect(band?.textContent).not.toContain(t("en", "appDetail.installed.metricSpend"));
      expect(doc.querySelectorAll('[data-slot="metric-value"]')[0]?.textContent).toBe("2");
      const text = chain.textContent ?? "";
      expect(text).toContain("studio-byok-bot");
      expect(text).toContain("second-byok-bot");
      expect(text).not.toContain("Official Shared Reviewer");
      expect(text).not.toContain("0.6");
      expect(text).not.toContain("Credits");
      expect(text).not.toContain(t("en", "credits.usedThisMonthColumn"));
      const botLinks = [...chain.querySelectorAll<HTMLAnchorElement>('a[href*="/bots/"]')];
      expect(botLinks.map((a) => a.getAttribute("href"))).toEqual([
        "/dashboard/ws_synth_visual/bots/bot-owned-1",
        "/dashboard/ws_synth_visual/bots/bot-owned-2",
      ]);
      expect(win.__ONBOARDING_HARNESS__.measure().billingRequests).toBe(0);
    }, "/dashboard/ws_synth_visual/apps/app-row-1");

    await withVisualHarness("view=app-install&scenario=self-hosted", async (win, doc) => {
      const setup = (await (
        await win.fetch(`/dashboard/ws_synth_visual/api/apps/${APP_ID}/installation-setup`)
      ).json()) as Record<string, unknown> & { bots: InstallationBotChoice[] };
      expect(setup.shared_bot_allowed).toBe(true);
      expect(setup.shared_bot_eligibility).toEqual(expectedEligibility);
      expect("review_estimates" in setup).toBe(true);
      expect(setup.review_estimates).toBeNull();
      // B1 listUsableBots includes shared rows; eligible = owned || eligibility.allowed === true.
      expect(setup.bots.some((b) => !b.owned && b.eligible === true)).toBe(true);

      // Streamlined self-hosted UI still renders own-Bot surface only.
      expect(doc.querySelector('[data-slot="install-bot-choice"]')).not.toBeNull();
      expect(doc.querySelector('[data-choice="shared"]')).toBeNull();
      expect(doc.querySelector('[data-choice="byok"]')?.getAttribute("aria-checked")).toBe("true");
      expect(doc.querySelector('[data-slot="existing-byok-row"]')).not.toBeNull();
      expect(doc.querySelector('[data-slot="use-existing-byok"]')?.textContent).toBe(
        t("en", "onboarding.selectedLabel"),
      );
      expect(doc.querySelector('[data-slot="toggle-new-byok-form"]')).not.toBeNull();
      expect(doc.querySelector('[data-slot="quick-setup-api-key"]')).toBeNull();
      expect(doc.querySelector('[data-slot="review-estimate-strip"]')).toBeNull();
      expect(doc.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
      expect(doc.querySelector('[data-slot="install-free-callout"]')).toBeNull();
      expect(doc.body.textContent).not.toContain("Credits");

      // usableBotsRead (BotsPage payload) carries the same B1 self-hosted facts.
      const usable = (await (
        await win.fetch("/dashboard/ws_synth_visual/api/review-bots")
      ).json()) as Record<string, unknown> & { bots: Array<{ owned: boolean; eligible?: boolean }> };
      expect(usable.shared_bot_allowed).toBe(true);
      expect(usable.shared_bot_eligibility).toEqual(expectedEligibility);
      expect(usable.review_estimates).toBeNull();
      expect(usable.bots.some((b) => !b.owned)).toBe(true);
      expect(usable.bots.find((b) => !b.owned)?.eligible).toBe(true);
      expect(win.__onboardingVisual.billingRequests).toBe(0);
    });

    await withVisualHarness("view=bots-install&scenario=self-hosted", async (win, doc) => {
      expect(doc.querySelector('[data-slot="install-bot-choice"]')).not.toBeNull();
      expect(doc.querySelector('[data-choice="shared"]')).toBeNull();
      const botsList = doc.querySelector('[data-overflow-probe="bots-list"]');
      for (let attempt = 0; attempt < 100 && !(botsList?.textContent ?? "").includes("studio-byok-bot"); attempt += 1) {
        await act(async () => {
          await Bun.sleep(0);
        });
      }
      expect(botsList?.textContent).toContain("studio-byok-bot");
      expect(botsList?.textContent).not.toContain("Official Shared Reviewer");
      expect(botsList?.textContent).not.toContain(t("en", "bots.list.sharedSection"));
      expect(win.__onboardingVisual.billingRequests).toBe(0);
      expect(win.__ONBOARDING_HARNESS__.measure().billingRequests).toBe(0);
    }, "/dashboard/ws_synth_visual/bots");

    // Ready owned bot drives AppInstallationFlow self-hosted draft/confirm and header metrics on SaaS.
    await withVisualHarness("view=app-install&scenario=self-hosted", async (_win, doc) => {
      expect(doc.querySelector('[data-slot="own-bot-card"], [data-choice="byok"]')).not.toBeNull();
    });
    await withVisualHarness("view=app-detail&scenario=free-eligible-3repos", async (_win, doc) => {
      const band = doc.querySelector('[data-slot="metric-band"]');
      expect(band?.textContent).toContain(t("en", "appDetail.installed.metricMounted"));
      expect(band?.textContent).toContain(t("en", "appDetail.installed.metricSpend"));
      expect(doc.querySelectorAll('[data-slot="metric-value"]')[0]?.textContent).toBe("2");
    }, "/dashboard/ws_synth_visual/apps/app-row-1");
  });

  test("dynamic age params, oauthReturn=1 eligibility and app-detail usableBots add entry", async () => {
    await withVisualHarness(
      "view=complete-setup&scenario=free-new-account-5d&ageMin=45&ageCurrent=12",
      async (win, doc) => {
        const elig = win.__ONBOARDING_HARNESS__.state.eligibility as SharedBotEligibility;
        expect(elig.minGithubAgeDays).toBe(45);
        expect(elig.currentAccountAgeDays).toBe(12);
        expect(elig.remainingDays).toBe(33);
        expect(elig.allowed).toBe(false);
        expect(doc.body.textContent).toContain("33");
        expect(doc.body.textContent).toContain("12");
      },
    );

    await withVisualHarness(
      "view=complete-setup&scenario=free-new-account-5d&ageMin=40&ageCurrent=10&ageRemain=7",
      async (win) => {
        const elig = win.__ONBOARDING_HARNESS__.state.eligibility as SharedBotEligibility;
        expect(elig.minGithubAgeDays).toBe(40);
        expect(elig.currentAccountAgeDays).toBe(10);
        expect(elig.remainingDays).toBe(7);
      },
    );

    await withVisualHarness(
      "view=complete-setup&scenario=free-new-account-5d&oauthReturn=1",
      async (win, doc) => {
        const elig = win.__ONBOARDING_HARNESS__.state.eligibility as SharedBotEligibility;
        expect(elig.allowed).toBe(true);
        expect(elig.reason).toBe("eligible");
        expect(doc.querySelector('[data-choice="shared"]')?.getAttribute("aria-checked")).toBe("true");
        expect(doc.querySelector('[data-slot="onboarding-submit-hint"]')?.textContent).toBe(
          t("en", "onboarding.page.willBind", { name: "Official Shared Reviewer" }),
        );
      },
    );

    await withVisualHarness(
      "view=app-detail&scenario=self-hosted",
      async (_win, doc) => {
        await click(doc.querySelector('[data-slot="app-chain-add"]'));
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (doc.body.textContent?.includes("Synth Visual")) break;
          await act(async () => {
            await Bun.sleep(0);
          });
        }
        const dialog = doc.querySelector('[role="dialog"]');
        expect(dialog?.textContent).toContain("studio-byok-bot");
        expect(dialog?.textContent).toContain("Synth Visual");
      },
      "/dashboard/ws_synth_visual/apps/app-row-1",
    );
  });

  test("member-readonly sharedChoice eligible follows plan eligibility, not viewer role", async () => {
    await withVisualHarness("view=complete-setup&scenario=member-readonly", async (win) => {
      const setup = (await (
        await win.fetch(`/dashboard/ws_synth_visual/api/apps/${APP_ID}/installation-setup`)
      ).json()) as {
        can_manage: boolean;
        shared_bot_eligibility?: { allowed: boolean };
        bots: InstallationBotChoice[];
      };
      const shared = setup.bots.find((b) => !b.owned);
      expect(setup.can_manage).toBe(false);
      expect(setup.shared_bot_eligibility?.allowed).toBe(true);
      expect(shared?.eligible).toBe(true);
    });
  });
});
