import { CREDIT_MICROS_PER_CREDIT } from "../../contracts/billing";
import type {
  ReviewEstimateTier,
  ReviewEstimates,
  SetupAdmitState,
  SharedBotEligibility,
} from "./data";

export type BotChoice = "shared" | "byok";

/** Narrow untrusted JSON fields to the exact GitHub OAuth authorize endpoint. */
export function isGithubAuthorizeUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" && url.pathname === "/login/oauth/authorize";
  } catch {
    return false;
  }
}

export function defaultBotChoice(eligibility: SharedBotEligibility | undefined): BotChoice {
  return eligibility?.allowed === true ? "shared" : "byok";
}

export function isSelectedBotReady(input: {
  choice: BotChoice;
  sharedEligible: boolean;
  hasSharedBot: boolean;
  useExisting: boolean;
  hasExistingByok: boolean;
  hasCreatedBot: boolean;
}): boolean {
  if (input.choice === "shared") return input.sharedEligible && input.hasSharedBot;
  return (input.useExisting && input.hasExistingByok) || input.hasCreatedBot;
}

export function initialRepoSelection(input: {
  status: SetupAdmitState["status"];
  repositories: SetupAdmitState["repositories"];
  precheckDefault: boolean;
}): number[] {
  return input.status === "ready" && input.precheckDefault === true
    ? input.repositories.map((repo) => repo.repo_id)
    : [];
}

export const QUICK_SETUP_PROVIDERS: readonly {
  id: "openai" | "anthropic" | "deepseek" | "opencode" | "custom";
  protocol?: "openai-completions" | "anthropic-messages";
}[] = [
  { id: "openai" },
  { id: "anthropic" },
  { id: "deepseek" },
  { id: "opencode" },
  { id: "custom" },
];

export function quickSetupFailureClass(reason: string): "invalid_key" | "quota_exhausted" | "unreachable" | "other" {
  switch (reason) {
    case "invalid_key":
    case "quota_exhausted":
    case "unreachable":
      return reason;
    default:
      return "other";
  }
}

export function reviewMultiple(estimates: ReviewEstimates | null): {
  sharedStandard: number;
  byokStandard: number;
  advantage: number | null;
} {
  if (estimates === null) return { sharedStandard: 0, byokStandard: 0, advantage: null };
  const sharedStandard = estimates.shared.standard.reviews;
  const byokStandard = estimates.byok.standard.reviews;
  return {
    sharedStandard,
    byokStandard,
    advantage: sharedStandard > 0 ? byokStandard / sharedStandard : null,
  };
}

export function estimateTierRows(estimates: ReviewEstimates): Array<{
  tier: "quick" | "standard" | "deep";
  shared: ReviewEstimateTier;
  byok: ReviewEstimateTier;
}> {
  return (["quick", "standard", "deep"] as const).map((tier) => ({
    tier,
    shared: estimates.shared[tier],
    byok: estimates.byok[tier],
  }));
}

/** Bare Credit number with up to three decimals so callers pair it with unit copy. */
export function creditPerReview(costMicros: number): string {
  return (costMicros / CREDIT_MICROS_PER_CREDIT).toFixed(3).replace(/0$/, "");
}

/** Bare Credit budget formatted to two decimals, clamped at 0. */
export function formatCreditsFromMicros(micros: number): string {
  return (Math.max(0, micros) / CREDIT_MICROS_PER_CREDIT).toFixed(2);
}

/**
 * Resolve the spendable Credits display string from the authoritative server
 * budget first, then live workspace billing context, and finally the estimate
 * product fallback for legacy payloads lacking an explicit balance.
 */
export function resolveSpendableCreditsDisplay(input: {
  spendableCreditMicros?: number | null;
  billingBalanceMicros?: number | null;
  estimates: ReviewEstimates;
}): string {
  if (input.spendableCreditMicros !== null && input.spendableCreditMicros !== undefined) {
    return formatCreditsFromMicros(input.spendableCreditMicros);
  }
  if (input.billingBalanceMicros !== null && input.billingBalanceMicros !== undefined) {
    return formatCreditsFromMicros(input.billingBalanceMicros);
  }
  return formatCreditsFromMicros(
    input.estimates.shared.standard.reviews * input.estimates.shared.standard.costMicros,
  );
}

/**
 * Single source of truth for the onboarding page's selected Bot id list,
 * readiness gate, and display label so all three can never drift apart.
 */
export function resolveOnboardingBotSelection(input: {
  choice: BotChoice;
  sharedEligible: boolean;
  sharedBot: { id: string; name: string } | null;
  useExisting: boolean;
  existingByokBot: { id: string; name: string } | null;
  createdBot: { id: string; name: string } | null;
}): { botIds: string[]; botReady: boolean; willBindName: string | undefined } {
  const selectedBot =
    input.choice === "shared"
      ? input.sharedBot
      : input.useExisting && input.existingByokBot !== null
        ? input.existingByokBot
        : input.createdBot;
  return {
    botIds: selectedBot !== null ? [selectedBot.id] : [],
    botReady: isSelectedBotReady({
      choice: input.choice,
      sharedEligible: input.sharedEligible,
      hasSharedBot: input.sharedBot !== null,
      useExisting: input.useExisting,
      hasExistingByok: input.existingByokBot !== null,
      hasCreatedBot: input.createdBot !== null,
    }),
    willBindName: selectedBot?.name,
  };
}
