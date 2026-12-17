import { t, type Locale } from "../../i18n";
import { formatCredits } from "./data";
/** formatCredits without the unit — for dictionary strings that carry their own. */
export function creditAmount(rp: number, rpPerCredit?: number): string {
  return formatCredits(rp, rpPerCredit).slice(0, -" Credits".length);
}
/**
 * The effective multiplier as the surface presents it: a bot is priced only
 * for the workspaces that CONSUME it through sharing — the owner never pays
 * its own multiplier, and an unshared bot has no consumer at all, so both
 * read ×1 wherever an effective figure is stated. The stored value survives
 * in the owner's pricing editor as what it is: a stored value.
 */
export function effectiveMultiplier(owned: boolean, scope: "owned" | "shared", stored: number): number {
  return owned || scope !== "shared" ? 1 : stored;
}
export type UsageCeilingDisplay =
  | { kind: "text"; text: string }
  | { kind: "unlimited"; used: string; label: string };
/**
 * One month cell under a unit-headed column: the pure `已用 / 上限` value when
 * a ceiling is known, the unlimited form otherwise. `null` month means nothing
 * is metered (no chain mounted) and renders the bare dash.
 */
export function usageCeilingDisplay(
  locale: Locale,
  month: { used_rp: number } | null,
  options: {
    owned: boolean;
    quotaError: boolean;
    ceilingRp: number | null;
    rpPerCredit?: number;
  },
): UsageCeilingDisplay {
  if (month === null) return { kind: "text", text: t(locale, "bots.monthNone") };
  const used = creditAmount(month.used_rp, options.rpPerCredit);
  if (options.owned) {
    return { kind: "unlimited", used, label: t(locale, "credits.unboundedOwn") };
  }
  if (options.quotaError) return { kind: "text", text: t(locale, "bots.monthUnknown") };
  if (options.ceilingRp === null) {
    return { kind: "unlimited", used, label: t(locale, "credits.unbounded") };
  }
  return {
    kind: "text",
    text: `${used} / ${creditAmount(options.ceilingRp, options.rpPerCredit)}`,
  };
}
