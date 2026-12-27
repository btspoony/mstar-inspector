import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Locale } from "../../src/i18n";
import { t } from "../../src/i18n";
import type {
  QuickSetupCreateResult,
  ReviewEstimates,
  SharedBotEligibility,
} from "../../src/spa/pages/data";
import { creditPerReview } from "../../src/spa/pages/onboarding-model";
import { BotCompareCards, ExistingByokRow } from "../../src/spa/components/onboarding/BotCompareCards";
import { QuickSetupPanel } from "../../src/spa/components/onboarding/QuickSetupPanel";
import { ReviewEstimateStrip } from "../../src/spa/components/onboarding/ReviewEstimateStrip";
import type { Window } from "happy-dom";
import { installDom } from "./dom";

const BASE = "/dashboard/acme";

const ELIGIBLE: SharedBotEligibility = {
  allowed: true,
  reason: "eligible",
  minGithubAgeDays: 30,
  currentAccountAgeDays: 45,
  remainingDays: 0,
};

function makeEstimates(sharedStandard = 80, byokStandard = 1000): ReviewEstimates {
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

type Mounted = {
  container: HTMLElement;
  root: Root;
  win: Window;
  cleanup: () => Promise<void>;
};

async function mount(node: React.ReactNode): Promise<Mounted> {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/onboarding");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(node));
  return {
    container: container as unknown as HTMLElement,
    root,
    win,
    cleanup: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

const liveMounts: Mounted[] = [];
async function mountTracked(node: React.ReactNode): Promise<Mounted> {
  const m = await mount(node);
  liveMounts.push(m);
  return m;
}

afterEach(async () => {
  while (liveMounts.length > 0) {
    await liveMounts.pop()!.cleanup();
  }
});

async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error("Expected element to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function setInput(m: Mounted, el: Element | null | undefined, value: string): Promise<void> {
  if (!el) throw new Error("Expected input to set value");
  const proto = el.tagName === "SELECT" ? m.win.HTMLSelectElement : m.win.HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(
      new m.win.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }) as unknown as Event,
    );
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (b) => (b.textContent ?? "").trim() === text || (b.textContent ?? "").includes(text),
  ) as unknown as HTMLButtonElement | undefined;
}

function eligibilityFor(reason: SharedBotEligibility["reason"]): SharedBotEligibility {
  if (reason === "eligible") return ELIGIBLE;
  if (reason === "account_too_new") {
    return {
      allowed: false,
      reason,
      minGithubAgeDays: 30,
      currentAccountAgeDays: 5,
      remainingDays: 25,
    };
  }
  return {
    allowed: false,
    reason,
    minGithubAgeDays: 30,
    currentAccountAgeDays: reason === "account_age_unverified" ? null : 10,
    remainingDays: reason === "account_age_unverified" ? null : 20,
  };
}

describe("BotCompareCards", () => {
  for (const locale of ["en", "zh_CN"] as const satisfies readonly Locale[]) {
    test(`selects shared/byok and shows recommended pill in ${locale}`, async () => {
      const choices: string[] = [];
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(),
          selected: "shared",
          onSelect: (c) => choices.push(c),
          readOnly: false,
        }),
      );
      const group = m.container.querySelector('[role="radiogroup"]');
      expect(group).not.toBeNull();
      const radios = m.container.querySelectorAll('[role="radio"]');
      expect(radios.length).toBe(2);
      const sharedCard = m.container.querySelector('[role="radio"][data-choice="shared"]')!;
      const byokCard = m.container.querySelector('[role="radio"][data-choice="byok"]')!;
      expect(sharedCard.getAttribute("aria-checked")).toBe("true");
      expect(byokCard.getAttribute("aria-checked")).toBe("false");
      expect(m.container.textContent).toContain(t(locale, "onboarding.sharedRecommended"));

      await click(byokCard);
      expect(choices).toEqual(["byok"]);
      await click(sharedCard);
      expect(choices).toEqual(["byok", "shared"]);
    });

    test(`shared card shows the stored shared multiplier and keeps unlock buttons outside the radio in ${locale}`, async () => {
      const one = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(),
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
          sharedBotMultiplier: 1,
        }),
      );
      expect(one.container.querySelector('[data-slot="shared-multiplier"]')?.textContent).toBe("×1");

      const discounted = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: eligibilityFor("account_too_new"),
          estimates: makeEstimates(),
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
          sharedBotMultiplier: 0.6,
        }),
      );
      expect(discounted.container.querySelector('[data-slot="shared-multiplier"]')?.textContent).toBe("×0.6");
      const radio = discounted.container.querySelector('[role="radio"][data-choice="shared"]')!;
      expect(radio.getAttribute("aria-disabled")).toBe("true");
      expect(radio.querySelector('[data-slot="upgrade-pro"]')).toBeNull();
      const upgrade = discounted.container.querySelector('[data-slot="upgrade-pro"]')!;
      expect(upgrade.closest('[aria-disabled="true"]')).toBeNull();
    });

    test(`locked states per reason render copy and never select shared in ${locale}`, async () => {
      const choices: string[] = [];
      let reverified = 0;
      let upgraded = 0;
      const tooNew = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: eligibilityFor("account_too_new"),
          estimates: makeEstimates(),
          selected: "byok",
          onSelect: (c) => choices.push(c),
          onUpgrade: () => {
            upgraded += 1;
          },
          readOnly: false,
        }),
      );
      const tooNewCard = tooNew.container.querySelector('[role="radio"][data-choice="shared"]')!;
      const tooNewVisual = tooNew.container.querySelector('[data-slot="shared-card"]')!;
      expect(tooNewCard.getAttribute("aria-disabled")).toBe("true");
      expect(tooNewCard.querySelector('span[data-tone="danger"]')?.textContent).toContain(
        t(locale, "onboarding.accountTooNewBadge", { minDays: 30 }),
      );
      expect(tooNewVisual.textContent).toContain("30");
      expect(tooNewVisual.textContent).toContain("5");
      expect(tooNewVisual.textContent).toContain("25");
      const upgradeButton = tooNewVisual.querySelector(
        '[data-slot="upgrade-pro"]',
      ) as HTMLButtonElement | null;
      expect(upgradeButton).not.toBeNull();
      expect(upgradeButton!.closest('[aria-disabled="true"]')).toBeNull();
      expect(upgradeButton!.tagName).toBe("BUTTON");
      expect(upgradeButton!.type).toBe("button");
      expect(upgradeButton!.disabled).toBe(false);
      expect(upgradeButton!.textContent).toContain(t(locale, "onboarding.upgradePro"));
      await click(upgradeButton);
      expect(upgraded).toBe(1);
      expect(choices).toEqual([]);
      await click(tooNewCard);
      expect(choices).toEqual([]);

      const readOnlyTooNew = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: eligibilityFor("account_too_new"),
          estimates: makeEstimates(),
          selected: "byok",
          onSelect: (c) => choices.push(c),
          onUpgrade: () => {
            upgraded += 1;
          },
          readOnly: true,
        }),
      );
      const readOnlyUpgrade = readOnlyTooNew.container.querySelector(
        '[data-slot="upgrade-pro"]',
      ) as HTMLButtonElement | null;
      expect(readOnlyUpgrade).not.toBeNull();
      expect(readOnlyUpgrade!.disabled).toBe(true);
      await click(readOnlyUpgrade);
      expect(upgraded).toBe(1);

      const unverified = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: eligibilityFor("account_age_unverified"),
          estimates: makeEstimates(),
          selected: "byok",
          onSelect: (c) => choices.push(c),
          readOnly: false,
          onReverify: () => {
            reverified += 1;
          },
        }),
      );
      expect(unverified.container.querySelector('span[data-tone="danger"]')).toBeNull();
      const reverifyBtn = buttonByText(
        unverified.container,
        t(locale, "onboarding.reverifyGithub"),
      );
      expect(reverifyBtn).toBeDefined();
      await click(reverifyBtn);
      expect(reverified).toBe(1);
      expect(
        unverified.container
          .querySelector('[role="radio"][data-choice="shared"]')!
          .getAttribute("aria-disabled"),
      ).toBe("true");

      for (const reason of ["disabled_by_platform", "not_in_plan"] as const) {
        const locked = await mountTracked(
          createElement(BotCompareCards, {
            locale,
            base: BASE,
            eligibility: eligibilityFor(reason),
            estimates: makeEstimates(),
            selected: "byok",
            onSelect: (c) => choices.push(c),
            readOnly: false,
          }),
        );
        const card = locked.container.querySelector('[role="radio"][data-choice="shared"]')!;
        expect(card.getAttribute("aria-disabled")).toBe("true");
        await click(card);
      }
      expect(choices).toEqual([]);
    });

    test(`dynamic advantage badge follows estimates and hides when null in ${locale}`, async () => {
      const a = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(80, 1000),
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      const badgeA = a.container.querySelector('[data-slot="byok-advantage-badge"]');
      expect(badgeA?.textContent).toContain("12.5");
      expect(badgeA?.textContent).toContain("×");

      const b = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(100, 350),
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      const badgeB = b.container.querySelector('[data-slot="byok-advantage-badge"]');
      expect(badgeB?.textContent).toContain("3.5");
      expect(badgeB?.textContent).not.toContain("12.5");

      const zeroShared = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(0, 350),
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      expect(zeroShared.container.querySelector('[data-slot="byok-advantage-badge"]')).toBeNull();

      // Three-tier breakdown is present on the BYOK card when estimates exist
      expect(a.container.querySelectorAll('[data-tier]')).not.toHaveLength(0);
    });

    test(`estimates === null renders zero Credits numbers on both cards in ${locale}`, async () => {
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: null,
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      expect(m.container.querySelector('[data-slot="byok-advantage-badge"]')).toBeNull();
      expect(m.container.textContent ?? "").not.toContain("Credits");
      expect(m.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
    });

    test(`Free honest hint uses review_estimates counts without hardcoded numbers in ${locale}`, async () => {
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(37, 640),
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
          showFreeHint: true,
        }),
      );
      const hint = m.container.querySelector('[data-slot="free-honest-hint"]');
      expect(hint).not.toBeNull();
      expect(hint?.textContent).toBe(
        t(locale, "onboarding.freeSharedCreditsHint", { credits: "37.00", shared: 37 }),
      );
      expect(hint?.textContent).toContain("37.00");
      expect(hint?.textContent).toContain(locale === "en" ? "~37 standard reviews" : "约 37 次标准审查");
      expect(hint?.className).toContain("bg-(--tone-warn-bg)");
      expect(hint?.className).toContain("border-(--tone-warn-border)");

      // Fail-closed default: omitting showFreeHint never shows the Free hint.
      const omitted = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(37, 640),
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      expect(omitted.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();

      const nonFree = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(100, 1250),
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
          showFreeHint: false,
        }),
      );
      expect(nonFree.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
    });

    test(`selfHosted renders only the own-Bot (API Key) card with no estimates or free hint in ${locale}`, async () => {
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          selfHosted: true,
          eligibility: { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null },
          estimates: makeEstimates(10, 125),
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
          showFreeHint: true,
        }),
      );
      expect(m.container.querySelector('[role="radiogroup"]')).not.toBeNull();
      expect(m.container.querySelector('[data-choice="shared"]')).toBeNull();
      const radios = m.container.querySelectorAll('[role="radio"]');
      expect(radios.length).toBe(1);
      expect(m.container.querySelector('[data-choice="byok"]')?.getAttribute("aria-checked")).toBe("true");
      const ownCard = m.container.querySelector('[data-slot="own-bot-card"]');
      expect(ownCard).not.toBeNull();
      expect(ownCard?.getAttribute("role")).toBe("radio");
      expect(ownCard?.getAttribute("data-bot")).toBe("byok");
      expect(ownCard?.getAttribute("aria-checked")).toBe("true");
      expect(m.container.textContent).toContain(t(locale, "onboarding.byokBotTitleSelfHosted"));
      expect(m.container.textContent).not.toContain(t(locale, "onboarding.byokBotTitle"));
      expect(m.container.querySelector('[data-slot="review-estimate-strip"]')).toBeNull();
      expect(m.container.querySelector('[data-slot="byok-advantage-badge"]')).toBeNull();
      expect(m.container.querySelector('[data-slot="free-honest-hint"]')).toBeNull();
      expect(m.container.textContent).not.toContain("Credits");

      const readOnlyCard = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          selfHosted: true,
          eligibility: { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null },
          estimates: null,
          selected: "byok",
          onSelect: () => {},
          readOnly: true,
        }),
      );
      expect(readOnlyCard.container.querySelector('[data-slot="own-bot-card"]')?.getAttribute("aria-disabled")).toBe("true");
      expect(readOnlyCard.container.querySelector('[data-slot="own-bot-card"]')?.getAttribute("aria-checked")).toBe("true");
    });

    test(`existing-byok-row stays hidden while shared is selected and shows only for BYOK in ${locale}`, async () => {
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(),
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
          existingByokBot: { id: "bot-ready-1", name: "my-ready-bot" },
        }),
      );
      expect(m.container.querySelector('[data-slot="existing-byok-row"]')).toBeNull();
      expect(m.container.querySelector('[data-slot="use-existing-byok"]')).toBeNull();
    });

    test(`existingByokBot renders ready row + use existing button in ${locale}`, async () => {
      let used = 0;
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: makeEstimates(),
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
          existingByokBot: { id: "bot-ready-1", name: "my-ready-bot" },
          onUseExistingByok: () => {
            used += 1;
          },
        }),
      );
      const row = m.container.querySelector('[data-slot="existing-byok-row"]');
      expect(row?.textContent).toContain("my-ready-bot");
      expect(row?.textContent).toContain(t(locale, "onboarding.readyLabel"));
      const btn = m.container.querySelector('[data-slot="use-existing-byok"]') as HTMLButtonElement;
      expect(btn).not.toBeNull();
      expect(btn.textContent).toBe(t(locale, "onboarding.useExistingByok"));
      await click(btn);
      expect(used).toBe(1);
    });

    test(`per-card estimate boxes show per-card standard, sub line and tier numbers in ${locale}`, async () => {
      const estimates = makeEstimates(37, 640);
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates,
          selected: "shared",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      const strips = [...m.container.querySelectorAll('[data-slot="review-estimate-strip"]')];
      expect(strips).toHaveLength(2);
      const [sharedBox, byokBox] = strips as [HTMLElement, HTMLElement];
      expect(sharedBox.getAttribute("data-variant")).toBe("card");
      expect(byokBox.getAttribute("data-variant")).toBe("card");
      expect(sharedBox.closest('[data-choice="shared"]')).not.toBeNull();
      expect(byokBox.closest('[data-choice="byok"]')).not.toBeNull();

      expect(sharedBox.textContent).toContain(
        t(locale, "onboarding.standardReviewsSummary", { count: 37 }),
      );
      expect(byokBox.textContent).toContain(
        t(locale, "onboarding.standardReviewsSummary", { count: 640 }),
      );
      expect(sharedBox.textContent).toContain(
        t(locale, "onboarding.estimateBoxSub", { credits: "37.00", cost: "1.00" }),
      );
      expect(byokBox.textContent).toContain(
        t(locale, "onboarding.estimateBoxSubByok", { credits: "37.00", cost: "0.08", rate: "8" }),
      );

      for (const tier of ["quick", "standard", "deep"] as const) {
        const sRow = sharedBox.querySelector(`[data-tier="${tier}"]`)!;
        const bRow = byokBox.querySelector(`[data-tier="${tier}"]`)!;
        expect(sRow.textContent).toContain(
          t(locale, "onboarding.reviewsCount", { count: estimates.shared[tier].reviews }),
        );
        expect(sRow.textContent).not.toContain(
          t(locale, "onboarding.reviewsCount", { count: estimates.byok[tier].reviews }),
        );
        expect(bRow.textContent).toContain(
          t(locale, "onboarding.reviewsCount", { count: estimates.byok[tier].reviews }),
        );
        expect(bRow.textContent).toContain(creditPerReview(estimates.byok[tier].costMicros));
      }
    });

    test(`ExistingByokRow selected label and new-form toggle work and respect readOnly in ${locale}`, async () => {
      let used = 0;
      let toggled = 0;
      const unselected = await mountTracked(
        createElement(ExistingByokRow, {
          locale,
          bot: { id: "b1", name: "existing-bot" },
          readOnly: false,
          selected: false,
          showNewForm: false,
          onUse: () => {
            used += 1;
          },
          onToggleNew: () => {
            toggled += 1;
          },
        }),
      );
      const useBtn = unselected.container.querySelector('[data-slot="use-existing-byok"]') as HTMLButtonElement;
      const toggleBtn = unselected.container.querySelector('[data-slot="toggle-new-byok-form"]') as HTMLButtonElement;
      expect(useBtn.textContent).toBe(t(locale, "onboarding.useExistingByok"));
      expect(toggleBtn.textContent).toBe(t(locale, "onboarding.createNewByok"));
      await click(toggleBtn);
      expect(toggled).toBe(1);

      const selectedMount = await mountTracked(
        createElement(ExistingByokRow, {
          locale,
          bot: { id: "b1", name: "existing-bot" },
          readOnly: false,
          selected: true,
          showNewForm: true,
          onUse: () => {
            used += 1;
          },
          onToggleNew: () => {
            toggled += 1;
          },
        }),
      );
      const selUseBtn = selectedMount.container.querySelector('[data-slot="use-existing-byok"]') as HTMLButtonElement;
      const hideBtn = selectedMount.container.querySelector('[data-slot="toggle-new-byok-form"]') as HTMLButtonElement;
      expect(selUseBtn.textContent).toBe(t(locale, "onboarding.selectedLabel"));
      expect(hideBtn.textContent).toBe(t(locale, "onboarding.hideNewByok"));
      await click(selUseBtn);
      expect(used).toBe(1);

      const readOnlyMount = await mountTracked(
        createElement(ExistingByokRow, {
          locale,
          bot: { id: "b1", name: "existing-bot" },
          readOnly: true,
          selected: false,
          showNewForm: false,
          onUse: () => {
            used += 10;
          },
          onToggleNew: () => {
            toggled += 10;
          },
        }),
      );
      const roUse = readOnlyMount.container.querySelector('[data-slot="use-existing-byok"]') as HTMLButtonElement;
      const roToggle = readOnlyMount.container.querySelector('[data-slot="toggle-new-byok-form"]') as HTMLButtonElement;
      expect(roUse.disabled).toBe(true);
      expect(roToggle.disabled).toBe(true);
      await click(roUse);
      await click(roToggle);
      expect(used).toBe(1);
      expect(toggled).toBe(1);
    });
  }

  test("nested estimate summary toggles via keyboard without selecting card; card Enter/Space still selects", async () => {
    const choices: string[] = [];
    const m = await mountTracked(
      createElement(BotCompareCards, {
        locale: "en",
        base: BASE,
        eligibility: ELIGIBLE,
        estimates: makeEstimates(),
        selected: "shared",
        onSelect: (choice: string) => choices.push(choice),
        readOnly: false,
      }),
    );
    const byokRadio = m.container.querySelector('[role="radio"][data-choice="byok"]')!;
    const details = byokRadio.querySelector("details")!;
    const summary = byokRadio.querySelector("summary")!;
    expect(details.open).toBe(false);

    for (const [key, open] of [
      ["Enter", true],
      [" ", false],
    ] as const) {
      let notPrevented = false;
      await act(async () => {
        notPrevented = summary.dispatchEvent(
          new m.win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      // Nested target is left alone: no card selection and no preventDefault,
      // so the browser's default summary activation can run.
      expect(notPrevented).toBe(true);
      expect(choices).toEqual([]);
      expect(byokRadio.getAttribute("aria-checked")).toBe("false");
      await act(async () => {
        summary.click();
      });
      expect(details.open).toBe(open);
    }
    expect(choices).toEqual([]);
    expect(byokRadio.getAttribute("aria-checked")).toBe("false");

    for (const key of ["Enter", " "]) {
      let defaultPrevented = true;
      await act(async () => {
        defaultPrevented = !byokRadio.dispatchEvent(
          new m.win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      expect(defaultPrevented).toBe(true);
    }
    expect(choices).toEqual(["byok", "byok"]);
  });

  test("readOnly disables all BotCompareCards interaction and inner controls", async () => {
    const choices: string[] = [];
    let used = 0;
    let reverified = 0;
    const m = await mountTracked(
      createElement(BotCompareCards, {
        locale: "en",
        base: BASE,
        eligibility: eligibilityFor("account_age_unverified"),
        estimates: makeEstimates(),
        selected: "byok",
        onSelect: (c) => choices.push(c),
        readOnly: true,
        existingByokBot: { id: "b1", name: "existing-bot" },
        onUseExistingByok: () => {
          used += 1;
        },
        onReverify: () => {
          reverified += 1;
        },
      }),
    );
    for (const btn of m.container.querySelectorAll("button")) {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    }
    for (const radio of m.container.querySelectorAll('[role="radio"]')) {
      expect(radio.getAttribute("aria-disabled")).toBe("true");
    }
    await click(m.container.querySelector('[role="radio"][data-choice="byok"]'));
    await click(m.container.querySelector('[data-slot="use-existing-byok"]') as HTMLButtonElement,
    );
    expect(choices).toEqual([]);
    expect(used).toBe(0);
    expect(reverified).toBe(0);
  });

  test("BYOK estimate sub-line derives the rate label from byokRateBps", async () => {
    const byokBoxText = async (byokRateBps: number, locale: Locale) => {
      const m = await mountTracked(
        createElement(BotCompareCards, {
          locale,
          base: BASE,
          eligibility: ELIGIBLE,
          estimates: { ...makeEstimates(), byokRateBps },
          selected: "byok",
          onSelect: () => {},
          readOnly: false,
        }),
      );
      return m.container.querySelector('[data-choice="byok"] [data-variant="card"]')?.textContent ?? "";
    };
    const en500 = await byokBoxText(500, "en");
    expect(en500).toContain("(5% rate)");
    expect(en500).not.toContain("(8% rate)");
    expect(await byokBoxText(800, "en")).toContain("(8% rate)");
    expect(await byokBoxText(1250, "en")).toContain("(12.5% rate)");
    expect(await byokBoxText(500, "zh_CN")).toContain("(5% 费率)");
  });

  test("renders exact spendableCreditMicros (10.00 Credits) across Shared card, BYOK card and Free hint even under ×0.6 multiplier", async () => {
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
    const m = await mountTracked(
      createElement(BotCompareCards, {
        locale: "en",
        base: BASE,
        eligibility: ELIGIBLE,
        estimates: multiplierEstimates,
        spendableCreditMicros: 10_000_000,
        sharedBotMultiplier: 0.6,
        selected: "shared",
        onSelect: () => {},
        readOnly: false,
        showFreeHint: true,
      }),
    );
    const sharedBox = m.container.querySelector('[data-choice="shared"] [data-variant="card"]');
    const byokBox = m.container.querySelector('[data-choice="byok"] [data-variant="card"]');
    const hint = m.container.querySelector('[data-slot="free-honest-hint"]');
    expect(sharedBox?.textContent).toContain("10.00 Credits");
    expect(byokBox?.textContent).toContain("10.00 Credits");
    expect(hint?.textContent).toBe(
      t("en", "onboarding.freeSharedCreditsHint", { credits: "10.00", shared: 16 }),
    );
    expect(m.container.textContent).not.toContain("9.60");

    // Legacy fallback when spendableCreditMicros is absent still computes from estimates.
    const fallback = await mountTracked(
      createElement(BotCompareCards, {
        locale: "en",
        base: BASE,
        eligibility: ELIGIBLE,
        estimates: multiplierEstimates,
        sharedBotMultiplier: 0.6,
        selected: "shared",
        onSelect: () => {},
        readOnly: false,
        showFreeHint: true,
      }),
    );
    expect(fallback.container.querySelector('[data-choice="shared"] [data-variant="card"]')?.textContent).toContain(
      "9.60 Credits",
    );
  });
});

type FetchCall = { url: string; method: string; body: unknown };

function stubFetchQueue(responses: Array<{ status?: number; body: unknown } | Error>): {
  calls: FetchCall[];
  restore: () => void;
} {
  const realFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error("Unexpected extra fetch call");
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

const CREATE_RESULT: QuickSetupCreateResult = {
  id: "bot-created-1",
  name: "My quick bot",
  readiness: { ready: true, reason: null },
  defaultChain: "openai/gpt-test",
};

describe("QuickSetupPanel", () => {
  for (const locale of ["en", "zh_CN"] as const satisfies readonly Locale[]) {
    test(`provider allowlist, password toggle, verify success + create in ${locale}`, async () => {
      const fetchMock = stubFetchQueue([
        {
          body: { ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-beta" },
        },
        { status: 201, body: CREATE_RESULT },
      ]);
      try {
        const ready: QuickSetupCreateResult[] = [];
        let advanced = 0;
        const m = await mountTracked(
          createElement(QuickSetupPanel, {
            locale,
            base: BASE,
            readOnly: false,
            onReady: (r) => ready.push(r),
            onAdvanced: () => {
              advanced += 1;
            },
          }),
        );
        const providerButtons = [
          ...m.container.querySelectorAll('button[data-slot="quick-setup-provider"]'),
        ];
        expect(providerButtons.map((b) => b.getAttribute("data-provider"))).toEqual([
          "openai",
          "anthropic",
          "deepseek",
          "opencode",
          "custom",
        ]);
        const providerGroupText = providerButtons.map((b) => b.textContent).join(" ");
        expect(providerGroupText).not.toMatch(/google|gemini|openrouter/i);
        expect(providerButtons[0]!.getAttribute("aria-pressed")).toBe("true");

        const apiKeyInput = m.container.querySelector(
          'input[data-slot="quick-setup-api-key"]',
        ) as HTMLInputElement;
        expect(apiKeyInput.type).toBe("password");
        expect(apiKeyInput.getAttribute("autocomplete")).toBe("off");
        const toggleBtn = m.container.querySelector(
          'button[data-slot="quick-setup-toggle-key"]',
        ) as HTMLButtonElement;
        await click(toggleBtn);
        expect(apiKeyInput.type).toBe("text");
        await click(toggleBtn);
        expect(apiKeyInput.type).toBe("password");

        await setInput(m, apiKeyInput, "sk-live-paste-key");
        await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'),
        );
        expect(fetchMock.calls[0]).toMatchObject({
          url: `${BASE}/api/review-bots/quick-setup/verify`,
          method: "POST",
          body: { providerId: "openai", apiKey: "sk-live-paste-key" },
        });

        const modelSelect = m.container.querySelector(
          'select[data-slot="quick-setup-models"]',
        ) as HTMLSelectElement;
        expect(modelSelect).not.toBeNull();
        expect(modelSelect.value).toBe("model-beta");
        expect([...modelSelect.querySelectorAll("option")].map((o) => o.value)).toEqual([
          "model-alpha",
          "model-beta",
        ]);
        await setInput(m, modelSelect, "model-alpha");

        await click(m.container.querySelector('button[data-slot="quick-setup-create"]'),
        );
        expect(fetchMock.calls[1]).toMatchObject({
          url: `${BASE}/api/review-bots/quick-setup`,
          method: "POST",
          body: { providerId: "openai", apiKey: "sk-live-paste-key", modelId: "model-alpha" },
        });
        expect(ready).toEqual([CREATE_RESULT]);

        const advLink = m.container.querySelector(
          'a[data-slot="quick-setup-advanced"]',
        ) as HTMLAnchorElement;
        expect(advLink.getAttribute("href")).toBe(`${BASE}/bots`);
        expect(advLink.getAttribute("target")).toBeNull();
        await click(advLink);
        expect(advanced).toBe(1);
      } finally {
        fetchMock.restore();
      }
    });
  }

  test("Create & use disables after a successful create and re-enables on input change", async () => {
    const fetchMock = stubFetchQueue([
      { body: { ok: true, models: ["m1", "m2"], defaultModel: "m1" } },
      { body: CREATE_RESULT },
    ]);
    try {
      const ready: QuickSetupCreateResult[] = [];
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: (r) => ready.push(r),
        }),
      );
      await setInput(
        m,
        m.container.querySelector('input[data-slot="quick-setup-api-key"]') as HTMLInputElement,
        "sk-live-paste-key",
      );
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      const createBtn = m.container.querySelector(
        'button[data-slot="quick-setup-create"]',
      ) as HTMLButtonElement;
      await click(createBtn);
      await click(createBtn);
      expect(
        fetchMock.calls.filter((c) => c.url === `${BASE}/api/review-bots/quick-setup`),
      ).toHaveLength(1);
      expect(ready).toEqual([CREATE_RESULT]);
      expect(createBtn.disabled).toBe(true);
      await setInput(
        m,
        m.container.querySelector('select[data-slot="quick-setup-models"]') as HTMLSelectElement,
        "m2",
      );
      expect(createBtn.disabled).toBe(false);
    } finally {
      fetchMock.restore();
    }
  });

  test("custom provider posts protocol/baseUrl and preserves input across three failure reasons and retry", async () => {
    for (const [reason, expectedCopy] of [
      ["invalid_key", "onboarding.failureInvalidKeyTitle"],
      ["quota_exhausted", "onboarding.failureQuotaTitle"],
      ["unreachable", "onboarding.failureUnreachableTitle"],
    ] as const) {
      const fetchMock = stubFetchQueue([
        { status: reason === "invalid_key" ? 401 : reason === "quota_exhausted" ? 402 : 503, body: { ok: false, reason } },
        { status: 400, body: { ok: false, reason } },
        { body: { ok: true, models: ["m1", "m2"], defaultModel: "m1" } },
      ]);
      try {
        const m = await mountTracked(
          createElement(QuickSetupPanel, {
            locale: "en",
            base: BASE,
            readOnly: false,
            onReady: () => {},
          }),
        );
        await click(m.container.querySelector('button[data-provider="custom"]') as HTMLButtonElement,
        );
        const protocolSelect = m.container.querySelector(
          'select[data-slot="quick-setup-protocol"]',
        ) as HTMLSelectElement;
        expect(protocolSelect).not.toBeNull();
        await setInput(m, protocolSelect, "anthropic-messages");
        const baseUrlInput = m.container.querySelector(
          'input[data-slot="quick-setup-base-url"]',
        ) as HTMLInputElement;
        await setInput(m, baseUrlInput, "https://custom.example.test/v1");
        const apiKeyInput = m.container.querySelector(
          'input[data-slot="quick-setup-api-key"]',
        ) as HTMLInputElement;
        await setInput(m, apiKeyInput, "sk-preserved-secret");

        await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
        const alert = m.container.querySelector('[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert!.textContent).toContain(t("en", expectedCopy));
        expect((apiKeyInput as HTMLInputElement).value).toBe("sk-preserved-secret");
        expect(baseUrlInput.value).toBe("https://custom.example.test/v1");
        expect(protocolSelect.value).toBe("anthropic-messages");
        expect(
          m.container.querySelector('button[data-provider="custom"]')!.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(fetchMock.calls[0]!.body).toEqual({
          providerId: "custom",
          apiKey: "sk-preserved-secret",
          custom: { api: "anthropic-messages", baseUrl: "https://custom.example.test/v1" },
        });

        // Retry once (still failing), inputs still preserved
        await click(m.container.querySelector('button[data-slot="quick-setup-retry-verify"]'));
        expect(fetchMock.calls).toHaveLength(2);
        expect(m.container.querySelector('[role="alert"]')).not.toBeNull();
        expect(apiKeyInput.value).toBe("sk-preserved-secret");

        // Retry again -> success, error clears and models load
        await click(m.container.querySelector('button[data-slot="quick-setup-retry-verify"]'));
        expect(fetchMock.calls).toHaveLength(3);
        expect(m.container.querySelector('[role="alert"]')).toBeNull();
        const modelSelect = m.container.querySelector(
          'select[data-slot="quick-setup-models"]',
        ) as HTMLSelectElement;
        expect(modelSelect.value).toBe("m1");

      } finally {
        fetchMock.restore();
      }
    }
  });

  test("unclassified failure reason maps to other copy", async () => {
    const fetchMock = stubFetchQueue([
      { status: 400, body: { ok: false, reason: "unsupported_provider" } },
    ]);
    try {
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: () => {},
        }),
      );
      await setInput(
        m,
        m.container.querySelector('input[data-slot="quick-setup-api-key"]'),
        "sk-x",
      );
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      expect(m.container.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "onboarding.failureOtherTitle"),
      );
    } finally {
      fetchMock.restore();
    }
  });

  test("changing provider, API key, protocol or Base URL after verify clears models and blocks create", async () => {
    const okBody = { ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-alpha" };
    const fetchMock = stubFetchQueue([
      { body: okBody },
      { body: okBody },
      { body: okBody },
      { body: okBody },
    ]);
    try {
      const ready: QuickSetupCreateResult[] = [];
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: (r) => ready.push(r),
        }),
      );
      const verify = async () => {
        await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
        expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).not.toBeNull();
      };
      const keyInput = m.container.querySelector('input[data-slot="quick-setup-api-key"]') as HTMLInputElement;

      await setInput(m, keyInput, "sk-openai-key");
      await verify();
      expect((m.container.querySelector('select[data-slot="quick-setup-models"]') as HTMLSelectElement).value).toBe("model-alpha");
      expect(m.container.querySelector('button[data-slot="quick-setup-create"]')).not.toBeNull();

      // 1. Provider change clears models/modelId and removes Create.
      await click(m.container.querySelector('button[data-provider="anthropic"]'));
      expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).toBeNull();
      expect(m.container.querySelector('button[data-slot="quick-setup-create"]')).toBeNull();
      expect(ready).toEqual([]);
      expect(fetchMock.calls).toHaveLength(1);

      await verify();
      // 2. API key change clears models.
      await setInput(m, keyInput, "sk-anthropic-key-2");
      expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).toBeNull();
      expect(m.container.querySelector('button[data-slot="quick-setup-create"]')).toBeNull();

      // 3. Switch to custom and verify, then protocol change clears models.
      await click(m.container.querySelector('button[data-provider="custom"]'));
      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-base-url"]'), "https://custom.example.test/v1");
      await verify();
      await setInput(
        m,
        m.container.querySelector('select[data-slot="quick-setup-protocol"]'),
        "anthropic-messages",
      );
      expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).toBeNull();
      expect(m.container.querySelector('button[data-slot="quick-setup-create"]')).toBeNull();

      // 4. Base URL change clears models.
      await verify();
      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-base-url"]'), "https://custom.example.test/v2");
      expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).toBeNull();
      expect(m.container.querySelector('button[data-slot="quick-setup-create"]')).toBeNull();
      expect(fetchMock.calls).toHaveLength(4);
      expect(fetchMock.calls.every((c) => c.url.endsWith("/quick-setup/verify"))).toBe(true);
      expect(ready).toEqual([]);
    } finally {
      fetchMock.restore();
    }
  });

  test("custom Base URL is validated locally (non-empty https://) before any request", async () => {
    const fetchMock = stubFetchQueue([
      { body: { ok: true, models: ["m1"], defaultModel: "m1" } },
    ]);
    try {
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: () => {},
        }),
      );
      await click(m.container.querySelector('button[data-provider="custom"]'));
      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-api-key"]'), "sk-custom");

      const verifyBtn = m.container.querySelector('button[data-slot="quick-setup-verify"]');
      await click(verifyBtn);
      expect(fetchMock.calls).toHaveLength(0);
      expect(m.container.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "onboarding.baseUrlInvalid"),
      );

      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-base-url"]'), "http://insecure.example.test/v1");
      await click(verifyBtn);
      expect(fetchMock.calls).toHaveLength(0);
      expect(m.container.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "onboarding.baseUrlInvalid"),
      );

      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-base-url"]'), "https://secure.example.test/v1");
      expect(m.container.querySelector('[role="alert"]')).toBeNull();
      await click(verifyBtn);
      expect(fetchMock.calls).toHaveLength(1);
      expect(fetchMock.calls[0]).toMatchObject({
        url: `${BASE}/api/review-bots/quick-setup/verify`,
        body: {
          providerId: "custom",
          apiKey: "sk-custom",
          custom: { api: "openai-completions", baseUrl: "https://secure.example.test/v1" },
        },
      });
    } finally {
      fetchMock.restore();
    }
  });

  test("quick setup subtitle states read-only verification and encrypted storage only on create", () => {
    const en = t("en", "onboarding.quickSetupSubtitle");
    const zh = t("zh_CN", "onboarding.quickSetupSubtitle");
    expect(en).toContain("read-only GET");
    expect(en).toContain("only when you create");
    expect(zh).toContain("只读 GET");
    expect(zh).toContain("创建 Bot 时");
  });

  test("readOnly disables every input/button/select and fires no requests", async () => {
    const fetchMock = stubFetchQueue([]);
    try {
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "zh_CN",
          base: BASE,
          readOnly: true,
          onReady: () => {},
        }),
      );
      const controls = m.container.querySelectorAll("button, input, select");
      expect(controls.length).toBeGreaterThan(0);
      for (const el of controls) {
        expect((el as HTMLInputElement | HTMLButtonElement).disabled).toBe(true);
      }
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      await click(m.container.querySelector('button[data-provider="custom"]'));
      expect(fetchMock.calls).toHaveLength(0);
      expect(m.container.querySelector('select[data-slot="quick-setup-protocol"]')).toBeNull();
    } finally {
      fetchMock.restore();
    }
  });

  test("stale in-flight verify response is ignored after input changes and second verify wins", async () => {
    type Deferred = ReturnType<typeof Promise.withResolvers<Response>>;
    const pending: Deferred[] = [];
    const calls: FetchCall[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const d = Promise.withResolvers<Response>();
      pending.push(d);
      return d.promise;
    }) as typeof fetch;
    try {
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: () => {},
        }),
      );
      const keyInput = m.container.querySelector('input[data-slot="quick-setup-api-key"]') as HTMLInputElement;
      const verifyBtn = m.container.querySelector('button[data-slot="quick-setup-verify"]') as HTMLButtonElement;

      // 1. Changing apiKey while verify is in flight clears busy and ignores stale success.
      await setInput(m, keyInput, "sk-first");
      await click(verifyBtn);
      expect(verifyBtn.disabled).toBe(true);
      expect(calls).toHaveLength(1);

      await setInput(m, keyInput, "sk-second");
      expect(verifyBtn.disabled).toBe(false);

      await act(async () => {
        pending[0]!.resolve(
          new Response(JSON.stringify({ ok: true, models: ["stale-model"], defaultModel: "stale-model" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await Bun.sleep(0);
      });
      expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).toBeNull();
      expect(m.container.querySelector('[role="alert"]')).toBeNull();

      // 2. Starting a second verify works; stale response settling cannot overwrite latest response.
      await click(verifyBtn);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.body).toMatchObject({ providerId: "openai", apiKey: "sk-second" });

      // Change provider while verify #2 is in flight; stale error #2 must not surface.
      await click(m.container.querySelector('button[data-provider="custom"]'));
      expect(verifyBtn.disabled).toBe(false);
      await act(async () => {
        pending[1]!.reject(new Error("stale network error"));
        await Bun.sleep(0);
      });
      expect(m.container.querySelector('[role="alert"]')).toBeNull();

      // Verify #3 on custom, change baseUrl -> stale #3 ignored, then protocol -> stale #4 ignored, then #5 wins.
      const baseUrlInput = m.container.querySelector('input[data-slot="quick-setup-base-url"]') as HTMLInputElement;
      const protocolSelect = m.container.querySelector('select[data-slot="quick-setup-protocol"]') as HTMLSelectElement;
      await setInput(m, baseUrlInput, "https://one.example.test/v1");
      await click(verifyBtn);
      await setInput(m, baseUrlInput, "https://two.example.test/v1");
      await act(async () => {
        pending[2]!.resolve(
          new Response(JSON.stringify({ ok: false, reason: "invalid_key" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await Bun.sleep(0);
      });
      expect(m.container.querySelector('[role="alert"]')).toBeNull();

      await click(verifyBtn);
      await setInput(m, protocolSelect, "anthropic-messages");
      await click(verifyBtn);
      expect(calls).toHaveLength(5);

      await act(async () => {
        pending[3]!.resolve(
          new Response(JSON.stringify({ ok: true, models: ["wrong-protocol"], defaultModel: "wrong-protocol" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await Bun.sleep(0);
      });
      expect(m.container.querySelector('select[data-slot="quick-setup-models"]')).toBeNull();

      await act(async () => {
        pending[4]!.resolve(
          new Response(JSON.stringify({ ok: true, models: ["fresh-model"], defaultModel: "fresh-model" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await Bun.sleep(0);
      });
      const modelSelect = m.container.querySelector('select[data-slot="quick-setup-models"]') as HTMLSelectElement;
      expect(modelSelect).not.toBeNull();
      expect(modelSelect.value).toBe("fresh-model");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("post-success re-verify retry preserves selected modelId when still present and falls back otherwise", async () => {
    // Case A: selected non-default model is still in retry models -> preserved and submitted.
    const fetchKeep = stubFetchQueue([
      { body: { ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-alpha" } },
      { status: 503, body: { ok: false, reason: "unreachable" } },
      { body: { ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-alpha" } },
      { status: 201, body: CREATE_RESULT },
    ]);
    try {
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: () => {},
        }),
      );
      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-api-key"]'), "sk-retry-keep");
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      const modelSelect = m.container.querySelector('select[data-slot="quick-setup-models"]') as HTMLSelectElement;
      expect(modelSelect.value).toBe("model-alpha");
      await setInput(m, modelSelect, "model-beta");
      expect(modelSelect.value).toBe("model-beta");

      // Transient failure on re-verify with same inputs, then retry succeeds with model-beta still present.
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      expect(m.container.querySelector('[role="alert"]')).not.toBeNull();
      await click(m.container.querySelector('button[data-slot="quick-setup-retry-verify"]'));
      expect(m.container.querySelector('[role="alert"]')).toBeNull();
      expect(
        (m.container.querySelector('select[data-slot="quick-setup-models"]') as HTMLSelectElement).value,
      ).toBe("model-beta");

      await click(m.container.querySelector('button[data-slot="quick-setup-create"]'));
      expect(fetchKeep.calls[3]).toMatchObject({
        url: `${BASE}/api/review-bots/quick-setup`,
        method: "POST",
        body: { providerId: "openai", apiKey: "sk-retry-keep", modelId: "model-beta" },
      });
    } finally {
      fetchKeep.restore();
    }

    // Case B: selected non-default model is absent from retry models -> falls back to defaultModel.
    const fetchFallback = stubFetchQueue([
      { body: { ok: true, models: ["model-alpha", "model-beta"], defaultModel: "model-alpha" } },
      { status: 503, body: { ok: false, reason: "unreachable" } },
      { body: { ok: true, models: ["model-alpha", "model-gamma"], defaultModel: "model-alpha" } },
    ]);
    try {
      const m = await mountTracked(
        createElement(QuickSetupPanel, {
          locale: "en",
          base: BASE,
          readOnly: false,
          onReady: () => {},
        }),
      );
      await setInput(m, m.container.querySelector('input[data-slot="quick-setup-api-key"]'), "sk-retry-drop");
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      await setInput(m, m.container.querySelector('select[data-slot="quick-setup-models"]'), "model-beta");
      await click(m.container.querySelector('button[data-slot="quick-setup-verify"]'));
      expect(m.container.querySelector('[role="alert"]')).not.toBeNull();
      await click(m.container.querySelector('button[data-slot="quick-setup-retry-verify"]'));
      expect(m.container.querySelector('[role="alert"]')).toBeNull();
      expect(
        (m.container.querySelector('select[data-slot="quick-setup-models"]') as HTMLSelectElement).value,
      ).toBe("model-alpha");
    } finally {
      fetchFallback.restore();
    }
  });
});

describe("ReviewEstimateStrip", () => {
  for (const locale of ["en", "zh_CN"] as const satisfies readonly Locale[]) {
    test(`full shows shared vs BYOK Standard comparison and three-tier table in ${locale}`, async () => {
      const estimates = makeEstimates(120, 1500);
      const m = await mountTracked(
        createElement(ReviewEstimateStrip, {
          locale,
          estimates,
        }),
      );
      expect(m.container.textContent).toContain(String(estimates.shared.standard.reviews));
      expect(m.container.textContent).toContain(String(estimates.byok.standard.reviews));
      expect(m.container.textContent).toContain(creditPerReview(estimates.shared.standard.costMicros));
      expect(m.container.textContent).toContain(creditPerReview(estimates.byok.standard.costMicros));
      const rows = m.container.querySelectorAll("table [data-tier]");
      expect(rows.length).toBe(3);
      for (const tier of ["quick", "standard", "deep"] as const) {
        const row = m.container.querySelector(`table tr[data-tier="${tier}"]`);
        expect(row).not.toBeNull();
        expect(row!.textContent).toContain(String(estimates.shared[tier].reviews));
        expect(row!.textContent).toContain(String(estimates.byok[tier].reviews));
      }
      expect(m.container.textContent ?? "").not.toMatch(/\bRP\b/);
    });
  }

  test("estimates === null renders nothing", async () => {
    const m = await mountTracked(
      createElement(ReviewEstimateStrip, { locale: "en", estimates: null }),
    );
    expect(m.container.innerHTML).toBe("");
  });
});
