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
      deep: { costMicros: 320_000, reviews: byokStandard * 4 },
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
    const upgrade = m.container.querySelector(
      `a[href="${BASE}/settings?tab=plan-usage"]`,
    ) as HTMLAnchorElement;
    expect(upgrade).not.toBeNull();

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
    expect(shared.textContent).toContain(t("en", "onboarding.disabledByPlatformReason"));
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
  });

  test("free-existing-byok: surfaces existing ready BYOK bot, one-key use submits its id", async () => {
    const calls = defaultFetch({
      setup: { bots: [sharedChoice(), ownedChoice("bot-existing-1", "my-deepseek-bot")] },
      onPost: (call) =>
        call.url.endsWith("/api/setup/complete") ? { status: 200, body: completeOk() } : undefined,
    });
    const m = await mount(makeBoot());
    const row = m.container.querySelector('[data-slot="existing-byok-row"]');
    expect(row?.textContent).toContain("my-deepseek-bot");
    expect(row?.textContent).toContain(t("en", "onboarding.readyLabel"));

    await click(m.container.querySelector('[data-slot="use-existing-byok"]'));
    expect(m.container.querySelector('[data-choice="byok"]')!.getAttribute("aria-checked")).toBe("true");
    expect(submitButton(m.container).disabled).toBe(false);
    await click(submitButton(m.container));
    const complete = calls.find((c) => c.url.endsWith("/api/setup/complete"));
    expect(complete?.body).toMatchObject({ botIds: ["bot-existing-1"] });
    expect(m.assigned).toEqual([`${BASE}/repos`]);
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

  test("initial admit status expired and fallback_required render recovery slots", async () => {
    defaultFetch({ admit: makeAdmitBody(threeRepos(), { status: "expired", precheckDefault: false }) });
    const m = await mount(makeBoot());
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')).not.toBeNull();
    expect(submitButton(m.container).disabled).toBe(true);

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
  });

  test("member-readonly (admit-state 401/403 for member): read-only notice, all inputs/buttons disabled, zero writes", async () => {
    const calls = stubFetch((call) => {
      if (call.url.includes("/api/setup/admit-state")) {
        return { status: 403, body: { error: "forbidden" } };
      }
      if (call.url.includes("/installation-setup")) {
        return { status: 200, body: makeSetupBody({ canManage: false }) };
      }
      return { status: 200, body: {} };
    });
    const m = await mount(makeBoot({ memberships: [{ id: "ws-1", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }] }));
    expect(m.container.querySelector('[data-slot="onboarding-readonly"]')).not.toBeNull();
    expect(submitButton(m.container).disabled).toBe(true);
    for (const input of [...m.container.querySelectorAll("input")]) {
      expect((input as HTMLInputElement).disabled).toBe(true);
    }
    for (const button of [...m.container.querySelectorAll("button")]) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    await click(submitButton(m.container));
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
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

  test("self-hosted: no shared card, no estimates, BYOK Quick Setup shown, zero /api/billing* requests", async () => {
    const calls = defaultFetch({
      setup: {
        estimates: null,
        eligibility: { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null },
      },
    });
    const m = await mount(makeBoot({ deploymentMode: "self-hosted" }));
    expect(m.container.querySelector('[data-choice="shared"]')).toBeNull();
    expect(m.container.querySelectorAll('[data-slot="review-estimate-strip"]')).toHaveLength(0);
    expect(m.container.textContent).not.toContain("Credits");
    expect(m.container.textContent).not.toContain("Sandbox Runtime");
    expect(m.container.querySelector('[data-slot="quick-setup-api-key"]')).not.toBeNull();
    expect(calls.every((c) => !c.url.includes("/api/billing"))).toBe(true);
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

  test("zh_CN expired face renders re-verify copy", async () => {
    defaultFetch({ admit: makeAdmitBody(threeRepos(), { status: "expired" }) });
    const m = await mount(makeBoot({ locale: "zh_CN" }));
    expect(m.container.querySelector('[data-slot="onboarding-expired"]')?.textContent).toContain(
      t("zh_CN", "onboarding.page.reverifyRepos"),
    );
  });
});
