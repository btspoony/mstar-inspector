import { describe, expect, test } from "bun:test";
import type {
  ReviewEstimates,
  SetupAdmitState,
  SharedBotEligibility,
} from "../../src/spa/pages/data";
import {
  creditPerReview,
  defaultBotChoice,
  estimateTierRows,
  formatCreditsFromMicros,
  initialRepoSelection,
  isGithubAuthorizeUrl,
  isSelectedBotReady,
  QUICK_SETUP_PROVIDERS,
  quickSetupFailureClass,
  resolveOnboardingBotSelection,
  resolveSpendableCreditsDisplay,
  reviewMultiple,
  type BotChoice,
} from "../../src/spa/pages/onboarding-model";

function eligibility(
  patch: Partial<SharedBotEligibility> = {},
): SharedBotEligibility {
  return {
    allowed: true,
    reason: "eligible",
    minGithubAgeDays: 30,
    currentAccountAgeDays: 45,
    remainingDays: 0,
    ...patch,
  };
}

describe("defaultBotChoice eligibility matrix", () => {
  test("selects the shared bot only when eligibility.allowed is true", () => {
    expect(defaultBotChoice(eligibility())).toBe("shared" satisfies BotChoice);
    expect(defaultBotChoice(eligibility({ reason: "not_in_plan" }))).toBe("shared");
  });

  test("falls back to BYOK for missing or disallowed eligibility across onboarding scenarios", () => {
    const matrix: Array<[string, SharedBotEligibility | undefined]> = [
      ["missing eligibility", undefined],
      [
        "free-new-account-5d (account_too_new)",
        eligibility({
          allowed: false,
          reason: "account_too_new",
          currentAccountAgeDays: 5,
          remainingDays: 25,
        }),
      ],
      [
        "free-age-unverified (account_age_unverified)",
        eligibility({
          allowed: false,
          reason: "account_age_unverified",
          currentAccountAgeDays: null,
          remainingDays: null,
        }),
      ],
      [
        "free-platform-off (disabled_by_platform)",
        eligibility({
          allowed: false,
          reason: "disabled_by_platform",
          currentAccountAgeDays: null,
          remainingDays: null,
        }),
      ],
      [
        "not_in_plan refusal",
        eligibility({
          allowed: false,
          reason: "not_in_plan",
          currentAccountAgeDays: null,
          remainingDays: null,
        }),
      ],
    ];
    for (const [label, input] of matrix) {
      expect(defaultBotChoice(input), label).toBe("byok");
    }
  });
});

describe("initialRepoSelection precheck rules", () => {
  const repositories: SetupAdmitState["repositories"] = Array.from(
    { length: 14 },
    (_, index) => ({
      repo_id: index + 101,
      owner: "acme",
      name: `repo-${index + 1}`,
      alreadyAdded: false,
    }),
  );

  test("<=5 repositories with precheckDefault pre-check all repo ids", () => {
    const five = repositories.slice(0, 5);
    expect(initialRepoSelection({ status: "ready", repositories: five, precheckDefault: true })).toEqual(
      five.map((repo) => repo.repo_id),
    );
  });

  test(">5 repositories (precheckDefault false) default to zero selected", () => {
    expect(initialRepoSelection({ status: "ready", repositories, precheckDefault: false })).toEqual([]);
  });

  test("expired and fallback_required admit states select nothing even when precheckDefault is true", () => {
    const five = repositories.slice(0, 3);
    for (const status of ["expired", "fallback_required"] as const) {
      expect(initialRepoSelection({ status, repositories: five, precheckDefault: true })).toEqual([]);
    }
  });
});

describe("QUICK_SETUP_PROVIDERS allowlist", () => {
  test("lists only materializable providers in prototype order", () => {
    expect(QUICK_SETUP_PROVIDERS.map((provider) => provider.id)).toEqual([
      "openai",
      "anthropic",
      "deepseek",
      "opencode",
      "custom",
    ]);
    const ids = QUICK_SETUP_PROVIDERS.map((provider) => provider.id as string);
    for (const forbidden of ["google", "gemini", "openrouter"]) {
      expect(ids).not.toContain(forbidden);
    }
    for (const provider of QUICK_SETUP_PROVIDERS) {
      if (provider.protocol !== undefined) {
        expect(["openai-completions", "anthropic-messages"]).toContain(provider.protocol);
      }
    }
  });
});

describe("quickSetupFailureClass", () => {
  test("maps recoverable verification failures to their own classes", () => {
    expect(quickSetupFailureClass("invalid_key")).toBe("invalid_key");
    expect(quickSetupFailureClass("quota_exhausted")).toBe("quota_exhausted");
    expect(quickSetupFailureClass("unreachable")).toBe("unreachable");
  });

  test("classifies rate_limited, unexpected_response, unsupported_provider and unknown reasons as other", () => {
    for (const reason of ["rate_limited", "unexpected_response", "unsupported_provider", "boom", ""]) {
      expect(quickSetupFailureClass(reason)).toBe("other");
    }
  });
});

function estimates(sharedStandardReviews: number, byokStandardReviews: number): ReviewEstimates {
  return {
    byokRateBps: 800,
    shared: {
      quick: { costMicros: 50_000, reviews: sharedStandardReviews * 2 },
      standard: { costMicros: 100_000, reviews: sharedStandardReviews },
      deep: { costMicros: 400_000, reviews: Math.floor(sharedStandardReviews / 4) },
    },
    byok: {
      quick: { costMicros: 10_000, reviews: byokStandardReviews * 2 },
      standard: { costMicros: 40_000, reviews: byokStandardReviews },
      deep: { costMicros: 160_000, reviews: Math.floor(byokStandardReviews / 4) },
    },
  };
}

describe("reviewMultiple and estimateTierRows dynamic math", () => {
  test("returns zero counts and null advantage when estimates are null", () => {
    expect(reviewMultiple(null)).toEqual({ sharedStandard: 0, byokStandard: 0, advantage: null });
  });

  test("computes advantage dynamically from live standard reviews, never hardcoded", () => {
    expect(reviewMultiple(estimates(20, 250))).toEqual({
      sharedStandard: 20,
      byokStandard: 250,
      advantage: 12.5,
    });
    expect(reviewMultiple(estimates(40, 100))).toEqual({
      sharedStandard: 40,
      byokStandard: 100,
      advantage: 2.5,
    });
    expect(reviewMultiple(estimates(8, 0))).toEqual({
      sharedStandard: 8,
      byokStandard: 0,
      advantage: 0,
    });
  });

  test("returns null advantage instead of dividing by zero when shared Standard is 0", () => {
    expect(reviewMultiple(estimates(0, 50))).toEqual({
      sharedStandard: 0,
      byokStandard: 50,
      advantage: null,
    });
  });

describe("isSelectedBotReady", () => {
  const base = {
    choice: "byok" as BotChoice,
    sharedEligible: false,
    hasSharedBot: false,
    useExisting: false,
    hasExistingByok: false,
    hasCreatedBot: false,
  };

  test("shared requires a selected shared bot and allowed eligibility", () => {
    expect(isSelectedBotReady({ ...base, choice: "shared" })).toBe(false);
    expect(isSelectedBotReady({ ...base, choice: "shared", hasSharedBot: true })).toBe(false);
    expect(isSelectedBotReady({ ...base, choice: "shared", sharedEligible: true })).toBe(false);
    expect(
      isSelectedBotReady({ ...base, choice: "shared", sharedEligible: true, hasSharedBot: true }),
    ).toBe(true);
  });

  test("byok requires either an explicitly used existing bot or a created bot", () => {
    expect(isSelectedBotReady(base)).toBe(false);
    expect(isSelectedBotReady({ ...base, useExisting: true })).toBe(false);
    expect(isSelectedBotReady({ ...base, hasExistingByok: true, useExisting: false })).toBe(false);
    expect(isSelectedBotReady({ ...base, hasExistingByok: true, useExisting: true })).toBe(true);
    expect(isSelectedBotReady({ ...base, hasCreatedBot: true })).toBe(true);
  });
});

  test("estimateTierRows returns quick, standard and deep rows from the payload", () => {
    const input = estimates(20, 250);
    expect(estimateTierRows(input)).toEqual([
      { tier: "quick", shared: input.shared.quick, byok: input.byok.quick },
      { tier: "standard", shared: input.shared.standard, byok: input.byok.standard },
      { tier: "deep", shared: input.shared.deep, byok: input.byok.deep },
    ]);
  });
});

describe("creditPerReview", () => {
  test("formats micro-Credits as Credits with up to three decimals and no RP or unit suffix", () => {
    expect(creditPerReview(0)).toBe("0.00");
    expect(creditPerReview(50_000)).toBe("0.05");
    expect(creditPerReview(1_250_000)).toBe("1.25");
    expect(creditPerReview(33_333)).toBe("0.033");
    expect(creditPerReview(25_000)).toBe("0.025");
    for (const micros of [0, 50_000, 1_250_000]) {
      expect(creditPerReview(micros)).not.toMatch(/rp/i);
    }
  });
});

describe("formatCreditsFromMicros and resolveSpendableCreditsDisplay", () => {
  test("clamps negative micros to 0.00 and formats positive balances to two decimals", () => {
    expect(formatCreditsFromMicros(-500_000)).toBe("0.00");
    expect(formatCreditsFromMicros(0)).toBe("0.00");
    expect(formatCreditsFromMicros(10_000_000)).toBe("10.00");
    expect(formatCreditsFromMicros(9_600_000)).toBe("9.60");
  });

  test("prefers explicit spendableCreditMicros over billing context and estimates", () => {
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
    expect(
      resolveSpendableCreditsDisplay({
        spendableCreditMicros: 10_000_000,
        billingBalanceMicros: 7_500_000,
        estimates: multiplierEstimates,
      }),
    ).toBe("10.00");
    expect(
      resolveSpendableCreditsDisplay({
        spendableCreditMicros: 0,
        billingBalanceMicros: 7_500_000,
        estimates: multiplierEstimates,
      }),
    ).toBe("0.00");
    expect(
      resolveSpendableCreditsDisplay({
        spendableCreditMicros: null,
        billingBalanceMicros: 7_500_000,
        estimates: multiplierEstimates,
      }),
    ).toBe("7.50");
    expect(
      resolveSpendableCreditsDisplay({
        spendableCreditMicros: undefined,
        billingBalanceMicros: undefined,
        estimates: multiplierEstimates,
      }),
    ).toBe("9.60");
    expect(
      resolveSpendableCreditsDisplay({
        spendableCreditMicros: -100,
        billingBalanceMicros: 5_000_000,
        estimates: multiplierEstimates,
      }),
    ).toBe("0.00");
  });
});

describe("resolveOnboardingBotSelection", () => {
  const shared = { id: "shared-1", name: "Official Shared" };
  const existing = { id: "byok-existing", name: "Existing BYOK" };
  const created = { id: "byok-created", name: "Created BYOK" };

  test("derives botIds, botReady and willBindName from a single source of truth", () => {
    expect(
      resolveOnboardingBotSelection({
        choice: "shared",
        sharedEligible: true,
        sharedBot: shared,
        useExisting: true,
        existingByokBot: existing,
        createdBot: created,
      }),
    ).toEqual({ botIds: ["shared-1"], botReady: true, willBindName: "Official Shared" });

    expect(
      resolveOnboardingBotSelection({
        choice: "shared",
        sharedEligible: false,
        sharedBot: shared,
        useExisting: false,
        existingByokBot: null,
        createdBot: null,
      }),
    ).toEqual({ botIds: ["shared-1"], botReady: false, willBindName: "Official Shared" });

    expect(
      resolveOnboardingBotSelection({
        choice: "shared",
        sharedEligible: true,
        sharedBot: null,
        useExisting: false,
        existingByokBot: null,
        createdBot: null,
      }),
    ).toEqual({ botIds: [], botReady: false, willBindName: undefined });

    expect(
      resolveOnboardingBotSelection({
        choice: "byok",
        sharedEligible: false,
        sharedBot: shared,
        useExisting: true,
        existingByokBot: existing,
        createdBot: created,
      }),
    ).toEqual({ botIds: ["byok-existing"], botReady: true, willBindName: "Existing BYOK" });

    expect(
      resolveOnboardingBotSelection({
        choice: "byok",
        sharedEligible: false,
        sharedBot: shared,
        useExisting: false,
        existingByokBot: existing,
        createdBot: created,
      }),
    ).toEqual({ botIds: ["byok-created"], botReady: true, willBindName: "Created BYOK" });

    expect(
      resolveOnboardingBotSelection({
        choice: "byok",
        sharedEligible: false,
        sharedBot: shared,
        useExisting: true,
        existingByokBot: null,
        createdBot: null,
      }),
    ).toEqual({ botIds: [], botReady: false, willBindName: undefined });
  });
});

describe("isGithubAuthorizeUrl", () => {
  test("accepts the exact GitHub OAuth authorize URL and rejects spoofs, traversal, http, and non-strings", () => {
    expect(
      isGithubAuthorizeUrl("https://github.com/login/oauth/authorize?client_id=abc&state=xyz"),
    ).toBe(true);
    expect(isGithubAuthorizeUrl("https://github.com/login/oauth/authorize")).toBe(true);
    for (const invalid of [
      "https://github.com/login/oauth/authorize.evil.com",
      "https://github.com/login/oauth/authorize/../settings",
      "http://github.com/login/oauth/authorize?client_id=abc",
      "https://evil.example/login/oauth/authorize",
      "",
      null,
      undefined,
      42,
      {},
    ]) {
      expect(isGithubAuthorizeUrl(invalid), String(invalid)).toBe(false);
    }
  });
});
