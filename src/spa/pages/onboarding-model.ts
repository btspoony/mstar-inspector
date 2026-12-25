import { CREDIT_MICROS_PER_CREDIT } from "../../contracts/billing";
import type {
  ReviewEstimateTier,
  ReviewEstimates,
  SetupAdmitState,
  SharedBotEligibility,
} from "./data";

export type BotChoice = "shared" | "byok";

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
