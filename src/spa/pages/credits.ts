import { t, type Locale } from "../../i18n";
import { formatCredits } from "./data";
/** formatCredits without the unit — for dictionary strings that carry their own. */
export function creditAmount(rp: number, rpPerCredit?: number): string {
  return formatCredits(rp, rpPerCredit).slice(0, -" Credits".length);
}
/**
 * The multiplier a surface presents: a shared bot shows its stored multiplier
 * to owner and consumer alike (owner billing itself is unchanged), while an
 * unshared bot has no consumer and reads ×1. The stored value also survives in
 * the owner's disabled pricing input as the draft it binds once shared again.
 */
export function effectiveMultiplier(_owned: boolean, scope: "owned" | "shared", stored: number): number {
  return scope === "shared" ? stored : 1;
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
