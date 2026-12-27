/**
 * Primitive layer — raw values only. Nothing here carries meaning; the
 * semantic layer names the jobs.
 *
 * The colour palette is compass D14: the 96 steps `tokens.css` declared are
 * reduced to the 26 the semantic bands consume. Dawn Brass recolors those
 * steps from the 17-role dual-theme table. Bands, not a hand-picked list,
 * decide them — surfaces from the neutral solids ladder, text from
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
  "background-100": "#0b1524",
  "background-200": "#17263b",
  "background-300": "#17263b",

  "gray-200": "#1e2e45",
  "gray-600": "#a3aec0",
  "gray-700": "#a3aec0",
  "gray-900": "#c9ced8",
  "gray-1000": "#f5f1e8",

  "gray-alpha-400": "#f5f1e824",
  "gray-alpha-500": "#f5f1e836",

  "brand-600": "#c9ced8",
  "brand-700": "#bdb6ee",

  "blue-700": "#ada3f5",

  "red-100": "#3a1a21",
  "red-400": "#7a3a45",
  "red-700": "#ff8f9c",

  "amber-100": "#3a260f",
  "amber-400": "#7a5320",
  "amber-600": "#ffb86a",
  "amber-700": "#ffb86a",

  "green-100": "#0f332c",
  "green-300": "#1e6b57",
  "green-400": "#1e6b57",
  "green-700": "#6fddb4",
  "green-800": "#6fddb4",

  "purple-700": "#c4b5fd",
} as const;

export type SurvivorStep = keyof typeof survivorDark;
type SurvivorColors = Readonly<Record<SurvivorStep, string>>;

const survivorLight: SurvivorColors = {
  "background-100": "#f6f3ec",
  "background-200": "#fffdf8",
  "background-300": "#fffdf8",

  "gray-200": "#e3ddd0",
  "gray-600": "#4a5463",
  "gray-700": "#4a5463",
  "gray-900": "#34445a",
  "gray-1000": "#13233a",

  "gray-alpha-400": "#13233a24",
  "gray-alpha-500": "#13233a36",

  "brand-600": "#34445a",
  "brand-700": "#474889",

  "blue-700": "#4f4fa8",

  "red-100": "#fbe7ea",
  "red-400": "#e3a6b0",
  "red-700": "#a82239",

  "amber-100": "#fdf0dc",
  "amber-400": "#e7c58a",
  "amber-600": "#764e00",
  "amber-700": "#764e00",

  "green-100": "#e0f5ec",
  "green-300": "#9adbc4",
  "green-400": "#9adbc4",
  "green-700": "#00654a",
  "green-800": "#00654a",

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
  "font-sans": '"Outfit", ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  "font-mono": '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  "breakpoint-sm": "640px",
  "breakpoint-md": "768px",
  "breakpoint-lg": "900px",
  "breakpoint-xl": "1280px",
} as const;

/** Every palette step the source declares: the survivors, plus any transitional step. */
type PrimitiveColorStep = SurvivorStep | TransitionalStep;
export type PrimitiveName = PrimitiveColorStep | keyof typeof invariant;
export type PrimitiveTokens = Readonly<Record<PrimitiveName, string>>;

export const primitives: Readonly<Record<ThemeName, PrimitiveTokens>> = {
  dark: { ...invariant, ...survivorDark },
  light: { ...invariant, ...survivorLight },
};
