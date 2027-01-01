import { describe, expect, test } from "bun:test";

import { resolveTheme, type ThemeName } from "../../src/design-system/tokens";
import {
  CHART_PAIRS,
  chartContrastFailures,
  chartFillContrast,
} from "../../scripts/design-system-check";

const shipped = chartFillContrast((theme) => resolveTheme(theme).semantic);

const measure = (theme: ThemeName, fill: string, backdrop: string): number => {
  const found = shipped.find((m) => m.theme === theme && m.fill === fill && m.backdrop === backdrop);
  if (found === undefined) throw new Error(`${theme} ${fill} on ${backdrop} is not a declared pairing`);
  return found.ratio;
};

describe("chart fill contrast", () => {
  test("every declared pairing clears 3:1 in the shipped tokens", () => {
    expect(shipped).toHaveLength(CHART_PAIRS.length);
    expect(chartContrastFailures(shipped)).toEqual([]);
  });

  test("every Dawn Brass fill clears the 4.01:1 contract bar (2-dp rounded) on page, card and inset", () => {
    for (const m of shipped) {
      expect(Number(m.ratio.toFixed(2)), `${m.theme} ${m.fill} on ${m.backdrop}`).toBeGreaterThanOrEqual(4.01);
    }
  });

  test("dark chart-5 keeps its measured margin on surface-inset", () => {
    expect(measure("dark", "chart-5", "surface-inset")).toBeCloseTo(6.038, 3);
  });

  test("a muted fill fails the check — the mutated input the gate exits non-zero on", () => {
    const muted = chartFillContrast((theme) => ({
      ...resolveTheme(theme).semantic,
      "chart-5": "#1c4a80",
    }));
    expect(
      chartContrastFailures(muted).map(({ theme, fill, backdrop }) => `${theme}:${fill}@${backdrop}`),
    ).toEqual(["dark:chart-5@surface-page", "dark:chart-5@surface-card", "dark:chart-5@surface-inset"]);
  });

  test("a removed fill refuses to measure instead of passing on an empty list", () => {
    const withoutChart5 = (theme: ThemeName) =>
      Object.fromEntries(
        Object.entries(resolveTheme(theme).semantic).filter(([name]) => name !== "chart-5"),
      );
    expect(() => chartFillContrast(withoutChart5)).toThrow("chart-5 is not a dark semantic token");
  });

  test("the thin pairs are measured, so an eroding margin is a visible diff", () => {
    expect(measure("light", "chart-3", "surface-inset")).toBeCloseTo(4.193, 3);
    expect(measure("light", "chart-3", "surface-page")).toBeCloseTo(5.149, 3);
    expect(measure("dark", "chart-4", "surface-inset")).toBeCloseTo(5.72, 2);
  });
});
