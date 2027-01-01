/**
 * Primitive layer — raw values only. Nothing here carries meaning; the
 * semantic layer names the jobs.
 *
 * The colour palette is compass D14: the 96 steps `tokens.css` declared are
 * reduced to the 26 the semantic bands consume. Dawn Brass v1.0 recolors those
 * steps from the dual-theme table in design-spec §3. Bands, not a hand-picked
 * list, decide them — surfaces from the neutral solids ladder, text from
 * `gray-600/700/900/1000`, hairlines from `gray-alpha-400/500`,
 * tone-backgrounds from each family's 100 step, tone-borders from the 300-400
 * band, tone-foregrounds from family 700 (800 where 700 fails 4.5:1 against
 * the tone background, `green-800`), tone-solids from family 700 (light may
 * take 600), chart marks from family 700.
 *
 * The D14a transitional set is empty as of 2026-11-01: `transitionalSteps`
 * below carries no members. The rule it encodes — a dropped step survives only
 * while a named plan still reads it, and leaves in the commit that migrates
 * that reader — is what keeps the palette from widening by accident.
 *
 * `tests/design-system/tokens.test.ts` pins both sets.
 */

export type ThemeName = "dark" | "light";

const survivorDark = {
  "background-100": "#0e1420",
  "background-200": "#192334",
  "background-300": "#1f2b3f",

  "gray-200": "#1b2638",
  "gray-600": "#8c9cb3",
  "gray-700": "#a0aec2",
  "gray-900": "#cfd7e3",
  "gray-1000": "#f3efe6",

  "gray-alpha-400": "#2b384d",
  "gray-alpha-500": "#3d4f6a",

  "brand-600": "#cfd7e3",
  "brand-700": "#b8b0ee",

  "blue-700": "#b8b0ee",

  "red-100": "#2e151d",
  "red-400": "#6f313e",
  "red-700": "#f47c8b",

  "amber-100": "#2d1f0e",
  "amber-400": "#6e4a1b",
  "amber-600": "#f2b45a",
  "amber-700": "#f2b45a",

  "green-100": "#0f2b25",
  "green-300": "#1e5c4c",
  "green-400": "#1e5c4c",
  "green-700": "#5ad2a7",
  "green-800": "#5ad2a7",

  "purple-700": "#c4b5fd",
} as const;

export type SurvivorStep = keyof typeof survivorDark;
type SurvivorColors = Readonly<Record<SurvivorStep, string>>;

const survivorLight: SurvivorColors = {
  "background-100": "#faf9f6",
  "background-200": "#f4f2ec",
  "background-300": "#ffffff",

  "gray-200": "#e6e2d9",
  "gray-600": "#556275",
  "gray-700": "#465366",
  "gray-900": "#303f54",
  "gray-1000": "#121e30",

  "gray-alpha-400": "#cfc9bc",
  "gray-alpha-500": "#b4ac9c",

  "brand-600": "#303f54",
  "brand-700": "#474889",

  "blue-700": "#4f4fa8",

  "red-100": "#fbe9ec",
  "red-400": "#e3a7b2",
  "red-700": "#b4233c",

  "amber-100": "#fcf0dc",
  "amber-400": "#e5c388",
  "amber-600": "#8c5400",
  "amber-700": "#8c5400",

  "green-100": "#e2f5ec",
  "green-300": "#9bd9c3",
  "green-400": "#9bd9c3",
  "green-700": "#0b6b4f",
  "green-800": "#0b6b4f",

  "purple-700": "#6d4fa8",
};

/**
 * D14a transitional steps: a step dropped by the band rule is kept only while
 * a consumer outside `src/design-system/` still reads it, and it leaves in the
 * commit that migrates that last consumer. An entry's `owner` names that plan
 * and the generator prints it above the declaration, so the deadline travels
 * with the value instead of living in a second list.
 *
 * The set is **empty**: the console migration (2026-11-01) retired `gray-800`
 * and `gray-alpha-200` when `src/spa/admin.html` stopped reading raw steps,
 * which was their last consumer. The zero-reference searches that closed them
 * are recorded in DESIGN.md § The D14a transitional live list.
 */
export type TransitionalStep = never;
export type TransitionalSteps = readonly {
  readonly name: TransitionalStep;
  readonly owner: string;
}[];

/** The transitional set as data — empty, so the generator emits none. */
export const transitionalSteps: TransitionalSteps = [];

/**
 * The survivor set as data, for the same reason: the generator emits the
 * palette from here rather than from a list it maintains.
 */
export const survivorSteps: readonly SurvivorStep[] = Object.keys(survivorDark) as SurvivorStep[];

const invariant = {
  "font-sans": 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  "font-display": '"Outfit", "Avenir Next", system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  "font-mono": '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  "breakpoint-sm": "640px",
  "breakpoint-md": "768px",
  "breakpoint-lg": "900px",
  "breakpoint-xl": "1280px",
} as const;

type PrimitiveColorStep = SurvivorStep | TransitionalStep;
export type PrimitiveName = PrimitiveColorStep | keyof typeof invariant;
export type PrimitiveTokens = Readonly<Record<PrimitiveName, string>>;

export const primitives: Readonly<Record<ThemeName, PrimitiveTokens>> = {
  dark: { ...invariant, ...survivorDark },
  light: { ...invariant, ...survivorLight },
};
