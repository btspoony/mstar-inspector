/**
 * why: The design-system gate: one entry point, six token links of one chain
 * plus the static UX grammar gate. CI runs this and nothing else of the chain.
 *
 *   source → stylesheet   `scripts/build-tokens.ts --check` (also emits the
 *                         SSR face's token table, checked in the same run)
 *   source → fixture      `scripts/build-fixture.ts --check`
 *   fixture → DESIGN.md   `documentSync()` below
 *   source → preview      `scripts/build-design-preview.tsx --check`
 *   consumers → source    `danglingReferences()` below — every `var(--x)` a
 *                         hand-written stylesheet or HTML shell under a
 *                         declared consumer root (`src/spa`, the design-system
 *                         prototypes) names a token, and each root contributes
 *                         at least one consumer
 *   fills → surfaces      `chartFillContrast()` below — every chart fill clears
 *                         WCAG 1.4.11's 3:1 on the surfaces it paints on
 *                         (`I-000254`)
 *   UX grammar            the four pure rules and six-page drift report in
 *                         `src/design-system/ux-rules.ts`; this file walks the
 *                         source as text, prints findings/residuals and exits
 *                         non-zero on findings or drift above threshold
 *
 * Every link is checked even when an earlier one is broken, so one run reports
 * the whole picture instead of the first failure. Exit 1 when any link is.
 *
 * The consumers link is the one the four generator links cannot make. A
 * generator compares committed output against the source it is derived from; a
 * hand-written stylesheet is derived from nothing, so retiring a token leaves
 * its `var(--x)` resolving to nothing, the Tailwind utility that reads it
 * painting an unset colour, and all four generator links green.
 *
 * `mstar design-md validate .` is deliberately **not** here: the CLI installs
 * from GitHub, so CI would gain an unpinned network dependency. It stays a
 * local second gate; this file's document link covers the drift CI can see.
 *
 * The document link reads the **frontmatter**, not the body: the frontmatter is
 * the token SSOT, and a prose mention that happens to carry a stale value is a
 * second copy, never the authority.
 *
 * Both directions are total. Forward: every fixture token is compared at the
 * slot its layer and name route to. Reverse: every frontmatter leaf under a
 * group the forward pass writes (`themes.<theme>.colors`, `typography`,
 * `spacing`, `rounded`, `motion`, `elevation`) must be backed by a fixture
 * token, apart from the two spec-required keys in `DOCUMENT_ONLY`.
 *
 * Three token classes have no frontmatter slot at all, and the report prints
 * them with their reason rather than dropping them quietly:
 *
 * - the component layer — frontmatter `components:` is variant-shaped
 *   (`backgroundColor`, `textColor`, `rounded`, …), not token-shaped, so the
 *   33 component tokens have no one-to-one key to land on;
 * - primitive invariants (font families, breakpoints) — a family is carried per
 *   typography role, which the `typo-*-family` comparison already covers, and
 *   the spec keeps breakpoints in the body;
 * - semantic geometry (control and row heights) — the spec has no size group.
 *
 * Usage:
 *   bun scripts/design-system-check.ts   # exit 1 on any broken link
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { ThemeName } from "../src/design-system/tokens";
import { THEMES, resolveTheme, tokenNames } from "../src/design-system/tokens";
import {
  DRIFT_THRESHOLDS,
  UX_ALLOWLIST,
  buildDriftReport,
  driftThresholdViolations,
  matchCoreAdminNoise,
  scanConfigOwnership,
  scanListPageMetricBand,
  scanRawEnumOptions,
  scanRetiredPrimitives,
  scanSaveLabels,
  scanSoftDrift,
  scanSingleSourceSizing,
  scanStaleTenantCopy,
  scanTableGroupCounts,
  scanUnitInCells,
  type UxSourceFile,
} from "../src/design-system/ux-rules";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE_PATH = path.join(ROOT, "src/design-system/fixture.json");
const DESIGN_PATH = path.join(ROOT, "DESIGN.md");
export const SPA_ROOT = path.join(ROOT, "src/spa");
/** Hand-written reference pages under the design system: static, never built. */
const PROTOTYPES_ROOT = path.join(ROOT, "src/design-system/prototypes");
const GENERATED_STYLESHEET = "src/spa/styles/tokens.css";
type ConsumerKind = "style" | "html" | "script";
function consumerKind(file: string): ConsumerKind | null {
  switch (path.extname(file).toLowerCase()) {
    case ".css":
      return "style";
    case ".html":
      return "html";
    case ".ts":
    case ".tsx":
      return "script";
    default:
      return null;
  }
}

const GENERATORS = [
  { script: "scripts/build-tokens.ts", label: "source → stylesheet + SSR tokens" },
  { script: "scripts/build-fixture.ts", label: "source → fixture" },
  { script: "scripts/build-design-preview.tsx", label: "source → preview" },
] as const;

const CONSUMER_ROOTS = [SPA_ROOT, PROTOTYPES_ROOT] as const;

/**
 * The consumers under `dirs` and the per-root record the link needs: one walk
 * answers both "what does the token source have to keep alive" and "did every
 * declared root contribute" — a second pass would traverse the same trees and,
 * worse, could disagree with the first.
 *
 * Two forests, derived from the trees rather than listed: the SPA's
 * stylesheets, shells and the TSX/TS modules that carry class strings, and the
 * design-system prototypes, which are hand-written
 * HTML reference pages that read the same tokens. A list would be a guard whose
 * coverage is its own contents; a new stylesheet joins the link by existing.
 * The generated stylesheet is the one exclusion — link 1 already proves it
 * equals the token source.
 */
interface ConsumerWalk {
  readonly files: readonly string[];
  readonly roots: readonly ConsumerRoot[];
  readonly failures: readonly string[];
}

interface ConsumerRoot {
  readonly root: string;
  readonly consumers: number;
  readonly failure: string | null;
}

export function consumerWalk(dirs: readonly string[] = CONSUMER_ROOTS): ConsumerWalk {
  const files: string[] = [];
  const failures: string[] = [];
  const roots = dirs.map((dir) => {
    const failureMark = failures.length;
    const found = walkConsumers(dir, failures);
    files.push(...found);
    const unreadable = failures.length > failureMark;
    return {
      root: path.relative(ROOT, dir),
      consumers: found.length,
      failure: unreadable ? (failures[failureMark] ?? null) : null,
    };
  });
  return { files: files.sort(), roots, failures };
}

function walkConsumers(dir: string, failures: string[] = []): string[] {
  if (!path.isAbsolute(dir)) {
    throw new Error(`consumer root must be absolute, got "${dir}"`);
  }
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirEntries(dir, failures)) {
    const full = path.join(dir, entry);
    const isDirectory = statIsDirectory(full, failures);
    if (isDirectory === null) continue;
    if (isDirectory) {
      out.push(...walkConsumers(full, failures));
    } else if (consumerKind(entry) !== null) {
      const file = path.relative(ROOT, full);
      if (file !== GENERATED_STYLESHEET) out.push(file);
    }
  }
  return out;
}

function walkUxFiles(dir: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkUxFiles(full, files);
      continue;
    }
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    if (
      (rel.startsWith("src/i18n/") && rel.endsWith(".ts")) ||
      (rel.startsWith("src/spa/") && (rel.endsWith(".ts") || rel.endsWith(".tsx"))) ||
      (rel.startsWith("src/design-system/") && (rel.endsWith(".ts") || rel.endsWith(".tsx")))
    ) {
      files.push(rel);
    }
  }
}

export function readSizingSources(): UxSourceFile[] {
  const files: string[] = [];
  walkUxFiles(path.join(ROOT, "src/spa"), files);
  walkUxFiles(path.join(ROOT, "src/design-system"), files);
  return [...new Set(files)]
    .sort()
    .map((file) => ({ file, text: readFileSync(path.join(ROOT, file), "utf8") }));
}

function readUxSources(): UxSourceFile[] {
  const files: string[] = [];
  walkUxFiles(path.join(ROOT, "src/i18n"), files);
  walkUxFiles(path.join(ROOT, "src/spa"), files);
  const routeFile = "src/dashboard/index.ts";
  if (existsSync(path.join(ROOT, routeFile))) files.push(routeFile);
  return [...new Set(files)]
    .sort()
    .map((file) => ({ file, text: readFileSync(path.join(ROOT, file), "utf8") }));
}

function readdirEntries(dir: string, failures: string[]): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    failures.push(`${path.relative(ROOT, dir)}: unreadable (${error instanceof Error ? error.message : String(error)})`);
    return [];
  }
}

function statIsDirectory(full: string, failures: string[]): boolean | null {
  try {
    return statSync(full).isDirectory();
  } catch (error) {
    failures.push(`${path.relative(ROOT, full)}: unreadable (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

/**
 * The declared roots that contributed no consumer, repo-relative — the one
 * emptiness rule, reading a `consumerWalk` result so the gate and the test
 * cannot restate it differently. A root whose walk failed is not "empty": it
 * is named through `ConsumerWalk.failures`, which carries the real cause.
 */
export function rootsWithoutConsumers(roots: readonly ConsumerRoot[]): string[] {
  return roots.filter((root) => root.consumers === 0 && root.failure === null).map((root) => root.root);
}

const REFERENCE = /var\s*\(\s*--([a-z0-9-]+)[\s,)]/g;
const SHORTHAND = /[a-z][a-z0-9-]*-\((?:[a-z-]+:)?--([a-z0-9-]+)\)/g;
const DECLARATION = /(?:^|[;{\s}])(--[a-z0-9-]+)\s*:\s*([^;{}]*)/g;
// React inline-style objects spell local custom properties as quoted keys. Stop
// the value at the next property so its `var()` is not read as a self-cycle.
const QUOTED_DECLARATION = /(?:^|[;{\s,}])["'](--[a-z0-9-]+)["']\s*:\s*([^;,{}\n]*)/g;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const STYLE_BLOCK = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
const LINE_COMMENT = /\/\/[^\n]*/g;

function withoutComments(file: string, text: string): string {
  const kind = consumerKind(file);
  if (kind === "style") return text.replace(BLOCK_COMMENT, "");
  if (kind !== "html") return text;
  return text
    .replace(HTML_COMMENT, "")
    .replace(STYLE_BLOCK, (_block, open: string, css: string, close: string) =>
      `${open}${css.replace(BLOCK_COMMENT, "")}${close}`,
    );
}

function scriptCommentSpans(text: string): Array<readonly [number, number]> {
  return [...text.matchAll(LINE_COMMENT), ...text.matchAll(BLOCK_COMMENT)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
}

interface DanglingReference {
  readonly file: string;
  readonly name: string;
  readonly theme: ThemeName;
}

/**
 * Every `var(--x)` or `bg-(--x)` in `text` that names neither a token of `theme`
 * nor a property the file declares itself. Checked per theme rather than over
 * the union: a name one theme declares and the other does not is dangling in
 * the other one, and the union would hide exactly that.
 *
 * A declaration excuses references to its name only when it is not itself the
 * cycle: `--x: var(--x)` (the fallback and spaced spellings included) is
 * guaranteed-invalid in CSS — the paint breaks while the gate stayed green
 * (`I-000248`). Only that spelling loses its vote; a name declared genuinely
 * elsewhere in the file still excuses its references.
 *
 * A stylesheet and an HTML shell are stripped of their comments before either
 * match, so a retired name quoted in prose is neither a reference nor a
 * declaration. A script is not stripped. Which `//` opens a comment is the
 * parser's answer — a template's middle text, a regex body and JSX text all
 * spell the same two characters — and no parser ships in this install, so a
 * lexer's guess here has deleted a live reference every time this gate grew
 * one. Instead:
 *
 * - references are read from the raw text, so a real one can never be erased:
 *   a name only a comment carries is reported as a visible false alarm;
 * - declarations are read from the raw text too, and a declaration its
 *   `scriptCommentSpans` touches is dropped whole. That drops every
 *   commented-out declaration (they can no longer excuse a reference) without
 *   ever truncating a live one at a `//` inside its own value — a truncated
 *   `--x: url(https://…) var(--x)` would excuse its own cycle (`I-000351`).
 *
 * Both halves therefore fail toward reporting: the gate can over-report a
 * script's prose, and it cannot miss a reference.
 */
export function danglingReferences(file: string, text: string): DanglingReference[] {
  const live = withoutComments(file, text);
  const commented = consumerKind(file) === "script" ? scriptCommentSpans(live) : [];
  const local = new Set(
    [...live.matchAll(DECLARATION), ...live.matchAll(QUOTED_DECLARATION)]
      .filter(
        (match) =>
          !commented.some(
            ([from, to]) => match.index < to && match.index + match[0].length > from,
          ),
      )
      .filter((match) => !new RegExp(`var\\s*\\(\\s*${match[1]}(?=[\\s,)])`).test(match[2] as string))
      .map((match) => (match[1] as string).slice(2)),
  );
  const names = [
    ...new Set([
      ...[...live.matchAll(REFERENCE)].map((match) => match[1] as string),
      ...[...live.matchAll(SHORTHAND)].map((match) => match[1] as string),
    ]),
  ].sort();
  return THEMES.flatMap((theme) => {
    const layers = resolveTheme(theme);
    const known = new Set([
      ...Object.keys(layers.primitive),
      ...Object.keys(layers.semantic),
      ...Object.keys(layers.component),
    ]);
    return names
      .filter((name) => !known.has(name) && !local.has(name))
      .map((name) => ({ file, name, theme }));
  });
}

type Layer = Readonly<Record<string, string>>;
export type Fixture = Readonly<Record<ThemeName, Readonly<Record<string, Layer>>>>;

const TYPO_PROP: Readonly<Record<string, string>> = {
  family: "fontFamily",
  size: "fontSize",
  weight: "fontWeight",
  line: "lineHeight",
  tracking: "letterSpacing",
};

const RADIUS_KEY: Readonly<Record<string, string>> = {
  control: "sm",
  container: "md",
  pill: "full",
};

type Slot = { readonly path: string } | { readonly reason: string };

const NO_SLOT_COMPONENT = "component layer — frontmatter `components:` is variant-shaped, not token-shaped";
const NO_SLOT_INVARIANT = "font family / breakpoint — carried per typography role, or body-only per the spec";
const NO_SLOT_GEOMETRY = "control / row height — the spec has no size group";

const DOCUMENT_ONLY: Readonly<Record<string, string>> = {
  "spacing.base": "design-md-spec §Spacing requires the base unit in frontmatter",
  "motion.reduced-motion": "the reduced-motion fold is a media-query rule, not a duration token",
};

/**
 * Where one fixture token belongs in the frontmatter, for one theme. A `reason`
 * means the document cannot express the token at all; it is reported, never
 * skipped.
 *
 * Routing is by layer and name, not by value shape: a colour whose resolved
 * value happened to be `rgb()`/`color-mix()` would fall out of a value test and
 * never be compared. Anything left in the primitive or semantic layer is a
 * colour, so an unrecognised name lands on the colour slot and is reported
 * absent — loud, not invisible.
 */
function documentSlot(layer: string, name: string, theme: ThemeName): Slot {
  if (layer === "component") return { reason: NO_SLOT_COMPONENT };

  const typo = /^typo-(.+)-(family|size|weight|line|tracking)$/.exec(name);
  if (typo) return { path: `typography.${typo[1]}.${TYPO_PROP[typo[2] as string]}` };

  if (name.startsWith("spacing-")) return { path: `spacing.${name.slice("spacing-".length)}` };

  const radius = /^radius-(control|container|pill)$/.exec(name);
  if (radius) return { path: `rounded.${RADIUS_KEY[radius[1] as string]}` };

  if (/^(?:duration|ease)-/.test(name)) return { path: `motion.${name}` };

  if (name.startsWith("shadow-")) return { path: `elevation.${name}.${theme}` };

  if (/^(?:control|row)-h-|^tab-h$/.test(name)) return { reason: NO_SLOT_GEOMETRY };

  if (layer === "primitive" && /^(?:font|breakpoint)-/.test(name)) return { reason: NO_SLOT_INVARIANT };

  return { path: `themes.${theme}.colors.${name}` };
}

interface Divergence {
  readonly token: string;
  readonly at: string;
  readonly document: string | undefined;
  readonly fixture: string;
}

/** A name DESIGN.md still declares that the source no longer does. */
interface StaleName {
  readonly at: string;
  readonly document: string;
}

interface SyncReport {
  readonly ok: boolean;
  readonly compared: number;
  readonly divergences: readonly Divergence[];
  readonly stale: readonly StaleName[];
  readonly collisions: readonly Collision[];
  readonly unexpressed: Readonly<Record<string, number>>;
}

interface Collision {
  readonly at: string;
  readonly first: string;
  readonly firstValue: string;
  readonly second: string;
  readonly secondValue: string;
}

const hop = (node: unknown, key: string): unknown =>
  typeof node === "object" && node !== null && Object.hasOwn(node, key)
    ? Reflect.get(node, key)
    : undefined;

function at(frontmatter: Record<string, unknown>, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>(hop, frontmatter);
}

function leaves(node: unknown, prefix: string): string[] {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return [prefix];
  return Object.entries(node).flatMap(([key, child]) => leaves(child, `${prefix}.${key}`));
}

/**
 * Compares every fixture token against the frontmatter. Values compare as text:
 * YAML keeps `1.6` and `600` numbers while the fixture holds the CSS strings the
 * source declares, and `1.6` and `"1.6"` are the same token value.
 *
 * A theme-independent token (`spacing-4`, `duration-fast`) reaches the same
 * path from both themes. The second claim is **compared**, not skipped: equal
 * values are one comparison, different values are a collision the document
 * cannot satisfy.
 *
 * Both directions are total. Forward catches a value the document has not
 * caught up with; reverse catches a name the source dropped that the document
 * still declares — over every group the forward pass writes, not colours only,
 * which is where the palette reduction leaves its debris.
 * Only `themes.<theme>.colors` is read for colours: the top-level `colors:` map
 * mirrors the dark group, so counting it would report every name twice.
 */
export function documentSync(fixture: Fixture, frontmatter: Record<string, unknown>): SyncReport {
  const divergences: Divergence[] = [];
  const stale: StaleName[] = [];
  const collisions: Collision[] = [];
  const unexpressed: Record<string, number> = {};
  const emitted = new Map<string, { token: string; value: string }>();
  const liveColors = new Map<ThemeName, Set<string>>();

  for (const theme of THEMES) {
    const layers = fixture[theme];
    if (layers === undefined) throw new Error(`fixture is missing theme "${theme}"`);
    const colors = new Set<string>();
    liveColors.set(theme, colors);

    for (const [layer, tokens] of Object.entries(layers)) {
      for (const [name, value] of Object.entries(tokens)) {
        const token = `${layer}/${name} [${theme}]`;
        const slot = documentSlot(layer, name, theme);
        if ("reason" in slot) {
          unexpressed[slot.reason] = (unexpressed[slot.reason] ?? 0) + 1;
          continue;
        }
        if (slot.path.startsWith("themes.")) colors.add(name);

        const prior = emitted.get(slot.path);
        if (prior !== undefined) {
          if (prior.value !== value) {
            collisions.push({ at: slot.path, first: prior.token, firstValue: prior.value, second: token, secondValue: value });
          }
          continue;
        }
        emitted.set(slot.path, { token, value });
        const held = at(frontmatter, slot.path);
        const candidate: Divergence = {
          token,
          at: slot.path,
          document: held === undefined ? undefined : String(held),
          fixture: value,
        };
        if (candidate.document !== candidate.fixture) divergences.push(candidate);
      }
    }
  }

  for (const theme of THEMES) {
    const declared = at(frontmatter, `themes.${theme}.colors`);
    if (typeof declared !== "object" || declared === null) continue;
    const live = liveColors.get(theme)!;
    for (const [name, value] of Object.entries(declared)) {
      if (!live.has(name)) stale.push({ at: `themes.${theme}.colors.${name}`, document: String(value) });
    }
  }
  for (const group of ["typography", "spacing", "rounded", "motion", "elevation"] as const) {
    const declared = at(frontmatter, group);
    if (typeof declared !== "object" || declared === null) continue;
    for (const path of leaves(declared, group)) {
      if (emitted.has(path) || Object.hasOwn(DOCUMENT_ONLY, path)) continue;
      stale.push({ at: path, document: String(at(frontmatter, path)) });
    }
  }

  return {
    ok: divergences.length === 0 && stale.length === 0 && collisions.length === 0,
    compared: emitted.size,
    divergences,
    stale,
    collisions,
    unexpressed,
  };
}

function report(report: SyncReport): void {
  const absent = report.divergences.filter((d) => d.document === undefined);
  const disagreeing = report.divergences.filter((d) => d.document !== undefined);
  const problems = report.divergences.length + report.stale.length + report.collisions.length;

  console.log(
    `fixture → DESIGN.md frontmatter: ${report.ok ? "in sync" : `${problems} divergence(s)`} (${
      report.compared
    } compared: ${disagreeing.length} disagreeing, ${absent.length} absent, ${report.stale.length} stale, ${
      report.collisions.length
    } colliding)`,
  );
  const documentOnly = Object.keys(DOCUMENT_ONLY).join(", ");
  console.log(
    `  both ways over: themes.<theme>.colors, typography, spacing, rounded, motion, elevation` +
      (documentOnly === "" ? "" : ` — document-only by spec: ${documentOnly}`) +
      "; the component layer and the invariant/geometry classes above have no slot.",
  );
  if (!report.ok) {
    console.log("  DESIGN.md is the last link (source → fixture → DESIGN.md): it is raised onto the");
    console.log("  fixture, never the reverse. Until that rewrite lands this reports what the document says.");
    console.log();
  }

  for (const d of disagreeing) {
    console.log(`  ${d.token}`);
    console.log(`    at ${d.at}`);
    console.log(`    DESIGN.md: ${JSON.stringify(d.document)}`);
    console.log(`    fixture:   ${JSON.stringify(d.fixture)}`);
  }

  const byGroup = new Map<string, Divergence[]>();
  for (const d of absent) {
    const group = d.at.split(".").slice(0, 3).join(".");
    byGroup.set(group, [...(byGroup.get(group) ?? []), d]);
  }
  for (const [group, members] of byGroup) {
    console.log(`  absent from ${group} (${members.length}):`);
    for (const d of members) console.log(`    ${d.token}  fixture ${JSON.stringify(d.fixture)}`);
  }

  if (report.stale.length > 0) {
    console.log(`  declared by DESIGN.md, no longer in the source (${report.stale.length}):`);
    for (const s of report.stale) console.log(`    ${s.at}  ${JSON.stringify(s.document)}`);
  }

  if (report.collisions.length > 0) {
    console.log(`  two source tokens claim one frontmatter path (${report.collisions.length}):`);
    for (const c of report.collisions) {
      console.log(`    ${c.at}`);
      console.log(`      ${c.first}  ${JSON.stringify(c.firstValue)}`);
      console.log(`      ${c.second}  ${JSON.stringify(c.secondValue)}`);
    }
  }

  for (const [reason, count] of Object.entries(report.unexpressed)) {
    console.log(`  outside the frontmatter contract: ${count} × ${reason}`);
  }
}

/** The fixture as data. `themes` is the only key this gate reads. */
export function parseFixture(json: string): Fixture {
  const parsed: unknown = JSON.parse(json);
  const themes = hop(parsed, "themes");
  if (typeof themes !== "object" || themes === null) {
    throw new Error(`${path.relative(ROOT, FIXTURE_PATH)} has no "themes" map; run \`bun scripts/build-fixture.ts\`.`);
  }
  return themes as Fixture;
}

function readFrontmatter(): Record<string, unknown> {
  const md = readFileSync(DESIGN_PATH, "utf8");
  const fenced = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md);
  if (fenced === null) throw new Error("DESIGN.md has no `---` fenced YAML frontmatter");
  const parsed: unknown = Bun.YAML.parse(fenced[1] as string);
  if (typeof parsed !== "object" || parsed === null) throw new Error("DESIGN.md frontmatter is not a YAML map");
  return parsed as Record<string, unknown>;
}

/** WCAG 1.4.11 non-text bar: a chart fill is a large graphic, not body copy. */
export const CHART_CONTRAST_MIN = 3;

/** One chart fill measured on one backdrop, both named by semantic token. */
interface ChartPair {
  readonly theme: ThemeName;
  readonly fill: string;
  readonly backdrop: string;
}

interface ContrastMeasurement extends ChartPair {
  readonly ratio: number;
}

const CHART_FILLS = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6"] as const;

/**
 * Which chart fill sits on which backdrop. The shipped charts paint on the
 * page canvas: `AppInsightsTab` renders them in bare `FlowSection`s and
 * `.chart-frame` paints no background of its own
 * (`src/spa/components/charts/charts.css`). Dark declares its two raised
 * planes as well — a chart hosted on a card or inset face must clear the same
 * bar, and dark `chart-5` measured 2.900:1 on `surface-card` and 2.696:1 on
 * `surface-inset` before it was lifted; relying on "charts never
 * sit on a card" as the only mechanism is exactly what failed there. Both
 * themes declare their `surface-card` and `surface-inset` backdrops too, so
 * a chart hosted on a card or inset face clears the bar in light as well.
 */
export const CHART_PAIRS: readonly ChartPair[] = [
  ...THEMES.flatMap((theme) => CHART_FILLS.map((fill) => ({ theme, fill, backdrop: "surface-page" }))),
  ...THEMES.flatMap((theme) =>
    CHART_FILLS.flatMap((fill) => [
      { theme, fill, backdrop: "surface-card" },
      { theme, fill, backdrop: "surface-inset" },
    ]),
  ),
];

function luminance(hex: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (match === null) {
    throw new Error(`${hex} is not an opaque #rrggbb colour; the contrast link measures resolved literals only`);
  }
  const digits = match[1] as string;
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(digits.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast ratio of two opaque colours. */
function contrastRatio(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((left, right) => right - left) as [number, number];
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Every declared chart pairing, measured on the resolved semantic values —
 * `resolveTheme`, never a copied table or a re-parse of the generated
 * stylesheet. A missing token throws: a pairing that measures nothing must
 * not read as a pass.
 */
export function chartFillContrast(
  layers: (theme: ThemeName) => Readonly<Record<string, string>>,
  pairs: readonly ChartPair[] = CHART_PAIRS,
): ContrastMeasurement[] {
  return pairs.map(({ theme, fill, backdrop }) => {
    const tokens = layers(theme);
    const fillValue = tokens[fill];
    const backdropValue = tokens[backdrop];
    if (fillValue === undefined) throw new Error(`${fill} is not a ${theme} semantic token`);
    if (backdropValue === undefined) throw new Error(`${backdrop} is not a ${theme} semantic token`);
    return { theme, fill, backdrop, ratio: contrastRatio(fillValue, backdropValue) };
  });
}

/** The measurements below the bar — the gate fails on a non-empty list. */
export function chartContrastFailures(
  measurements: readonly ContrastMeasurement[],
): ContrastMeasurement[] {
  return measurements.filter(({ ratio }) => ratio < CHART_CONTRAST_MIN);
}

/** WCAG 2.1 AA text bar for body-size copy and tone labels. */
export const AA_CONTRAST_MIN = 4.5;

const TEXT_FOREGROUNDS = ["text-primary", "text-secondary", "text-muted", "text-faint"] as const;
const TEXT_BACKDROPS = [
  "surface-page",
  "surface-card",
  "surface-shell",
  "surface-overlay",
  "surface-inset",
] as const;
const TONE_MEANINGS = ["neutral", "accent", "success", "warn", "danger"] as const;

interface SemanticPair {
  readonly theme: ThemeName;
  readonly foreground: string;
  readonly background: string;
}

interface TextContrastMeasurement extends SemanticPair {
  readonly ratio: number;
}

/** Every text × surface and tone fg × bg pair the AA gate measures, both themes. */
export const TEXT_PAIRS: readonly SemanticPair[] = THEMES.flatMap((theme) => [
  ...TEXT_FOREGROUNDS.flatMap((foreground) =>
    TEXT_BACKDROPS.map((background) => ({ theme, foreground, background })),
  ),
  ...TONE_MEANINGS.map((tone) => ({
    theme,
    foreground: `tone-${tone}-fg`,
    background: `tone-${tone}-bg`,
  })),
]);

export function textContrast(
  layers: (theme: ThemeName) => Readonly<Record<string, string>>,
  pairs: readonly SemanticPair[] = TEXT_PAIRS,
): TextContrastMeasurement[] {
  return pairs.map(({ theme, foreground, background }) => {
    const tokens = layers(theme);
    const fgValue = tokens[foreground];
    const bgValue = tokens[background];
    if (fgValue === undefined) throw new Error(`${foreground} is not a ${theme} semantic token`);
    if (bgValue === undefined) throw new Error(`${background} is not a ${theme} semantic token`);
    return { theme, foreground, background, ratio: contrastRatio(fgValue, bgValue) };
  });
}

export function textContrastFailures(
  measurements: readonly TextContrastMeasurement[],
): TextContrastMeasurement[] {
  return measurements.filter(({ ratio }) => ratio < AA_CONTRAST_MIN);
}

const EDGE_BAR_PATTERNS = [
  /inset[_ ]2px[_ ]0\b/i,
  /inset[_ ]-2px[_ ]0\b/i,
  /border-(?:left|right|inline-start|inline-end)\s*:\s*[23]px\b/i,
] as const;

export interface EdgeBarViolation {
  readonly file: string;
  readonly pattern: string;
}

function ownedOrbitSourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(css|ts|tsx)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(ROOT, "src/spa/styles"));
  walk(path.join(ROOT, "src/design-system"));
  files.push(
    path.join(ROOT, "src/spa/Layout.tsx"),
    path.join(ROOT, "src/spa/components/AppSidebar.tsx"),
    path.join(ROOT, "src/spa/components/CommandPalette.tsx"),
  );
  return files;
}

/** Vertical left/right edge highlight bars are retired (orbit-notch grammar). */
export function verticalEdgeBarViolations(): EdgeBarViolation[] {
  const violations: EdgeBarViolation[] = [];
  for (const file of ownedOrbitSourceFiles()) {
    const source = readFileSync(file, "utf8");
    for (const pattern of EDGE_BAR_PATTERNS) {
      if (pattern.test(source)) {
        violations.push({ file: path.relative(ROOT, file), pattern: String(pattern) });
      }
    }
  }
  return violations;
}

export const CANONICAL_TYPE_ROLES = [
  "display-24",
  "title-16",
  "body-14",
  "dense-13",
  "meta-12",
  "micro-11",
  "numeral-28",
  "mono-12",
] as const;
const CANONICAL_TYPE_SLOTS = ["family", "size", "line", "tracking"] as const;

/** The 8 canonical type roles stay complete and weightless; no --r2 alias exists. */
export function canonicalTypeRadiiViolations(): string[] {
  const violations: string[] = [];
  for (const theme of THEMES) {
    const semantic = resolveTheme(theme).semantic;
    for (const role of CANONICAL_TYPE_ROLES) {
      for (const slot of CANONICAL_TYPE_SLOTS) {
        if (semantic[`typo-${role}-${slot}`] === undefined) {
          violations.push(`${theme}: missing --typo-${role}-${slot}`);
        }
      }
      if (semantic[`typo-${role}-weight`] !== undefined) {
        violations.push(`${theme}: --typo-${role}-weight must not be declared (weights are utilities)`);
      }
    }
  }
  const names = tokenNames();
  for (const layer of ["primitive", "semantic", "component"] as const) {
    if (names[layer].includes("r2")) violations.push(`${layer}: --r2 is a retired radius alias`);
  }
  for (const sheet of ["src/spa/styles/tokens.css", "src/spa/styles/shadcn-theme.css"]) {
    const css = readFileSync(path.join(ROOT, sheet), "utf8");
    if (/--r2\s*:/.test(css)) violations.push(`${sheet}: declares --r2`);
  }
  return violations;
}

if (import.meta.main) {
  const brokenLinks: string[] = [];

  for (const { script, label } of GENERATORS) {
    const run = Bun.spawnSync(["bun", script, "--check"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
    console.log(`${run.exitCode === 0 ? "ok  " : "fail"}  ${label}`);
    for (const line of output.split("\n")) console.log(`        ${line}`);
    if (run.exitCode !== 0) brokenLinks.push(label);
  }

  const sync = (() => {
    try {
      if (!existsSync(FIXTURE_PATH)) {
        throw new Error(`${path.relative(ROOT, FIXTURE_PATH)} is missing; run \`bun scripts/build-fixture.ts\`.`);
      }
      return documentSync(parseFixture(readFileSync(FIXTURE_PATH, "utf8")), readFrontmatter());
    } catch (error) {
      console.error(`fail  fixture → DESIGN.md: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  })();
  if (sync === null) {
    brokenLinks.push("fixture → DESIGN.md");
  } else {
    report(sync);
    if (!sync.ok) brokenLinks.push("fixture → DESIGN.md");
  }

  try {
    const walk = consumerWalk(CONSUMER_ROOTS);
    const emptyRoots = rootsWithoutConsumers(walk.roots);
    const readFailures: string[] = [];
    const dangling = walk.files.flatMap((file) => {
      try {
        return danglingReferences(file, readFileSync(path.join(ROOT, file), "utf8"));
      } catch (error) {
        readFailures.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    });
    const failures = [...walk.failures, ...readFailures];
    const consumersOk = failures.length === 0 && emptyRoots.length === 0 && dangling.length === 0;
    console.log(`${consumersOk ? "ok  " : "fail"}  consumers → source`);
    for (const { file, name, theme } of dangling) {
      console.log(`        ${file}: --${name} is not a token in the ${theme} theme`);
    }
    for (const failure of failures) {
      console.log(`        ${failure}`);
    }
    for (const root of emptyRoots) {
      console.log(`        no stylesheet, HTML shell or TS/TSX module found under ${root}`);
    }
    if (!consumersOk) brokenLinks.push("consumers → source");
  } catch (error) {
    console.error(`fail  consumers → source: ${error instanceof Error ? error.message : String(error)}`);
    brokenLinks.push("consumers → source");
  }

  try {
    const contrast = chartFillContrast((theme) => resolveTheme(theme).semantic);
    const below = chartContrastFailures(contrast);
    console.log(`${below.length === 0 ? "ok  " : "fail"}  chart fill contrast`);
    for (const { theme, fill, backdrop, ratio } of contrast) {
      const mark = ratio < CHART_CONTRAST_MIN ? `  BELOW ${CHART_CONTRAST_MIN}:1` : "";
      console.log(`        ${theme} ${fill} on ${backdrop}: ${ratio.toFixed(3)}:1${mark}`);
    }
    if (below.length > 0) brokenLinks.push("chart fill contrast");
  } catch (error) {
    console.error(`fail  chart fill contrast: ${error instanceof Error ? error.message : String(error)}`);
    brokenLinks.push("chart fill contrast");
  }

  try {
    const text = textContrast((theme) => resolveTheme(theme).semantic);
    const below = textContrastFailures(text);
    console.log(`${below.length === 0 ? "ok  " : "fail"}  text and tone contrast (WCAG AA >= ${AA_CONTRAST_MIN}:1)`);
    for (const { theme, foreground, background, ratio } of text) {
      const mark = ratio < AA_CONTRAST_MIN ? `  BELOW ${AA_CONTRAST_MIN}:1` : "";
      console.log(`        ${theme} ${foreground} on ${background}: ${ratio.toFixed(2)}:1${mark}`);
    }
    if (below.length > 0) brokenLinks.push("text and tone contrast");
  } catch (error) {
    console.error(`fail  text and tone contrast: ${error instanceof Error ? error.message : String(error)}`);
    brokenLinks.push("text and tone contrast");
  }

  try {
    const violations = verticalEdgeBarViolations();
    console.log(`${violations.length === 0 ? "ok  " : "fail"}  orbit-notch vertical edge bar ban`);
    for (const violation of violations) {
      console.log(`        ${violation.file}: matches ${violation.pattern}`);
    }
    if (violations.length > 0) brokenLinks.push("orbit-notch vertical edge bar ban");
  } catch (error) {
    console.error(`fail  orbit-notch vertical edge bar ban: ${error instanceof Error ? error.message : String(error)}`);
    brokenLinks.push("orbit-notch vertical edge bar ban");
  }

  try {
    const violations = canonicalTypeRadiiViolations();
    console.log(`${violations.length === 0 ? "ok  " : "fail"}  canonical typography and radii`);
    for (const violation of violations) console.log(`        ${violation}`);
    if (violations.length > 0) brokenLinks.push("canonical typography and radii");
  } catch (error) {
    console.error(`fail  canonical typography and radii: ${error instanceof Error ? error.message : String(error)}`);
    brokenLinks.push("canonical typography and radii");
  }

  try {
    const sources = readUxSources();
    const reports = [
      { label: "save labels", report: scanSaveLabels(sources) },
      { label: "raw enum options", report: scanRawEnumOptions(sources) },
      { label: "retired primitives", report: scanRetiredPrimitives(sources) },
      { label: "config ownership", report: scanConfigOwnership(sources) },
      { label: "table group counts", report: scanTableGroupCounts(sources) },
      { label: "units in cells", report: scanUnitInCells(sources) },
      { label: "list page metric bands", report: scanListPageMetricBand(sources) },
      { label: "stale tenant copy", report: scanStaleTenantCopy(sources) },
      { label: "single-source sizing", report: scanSingleSourceSizing(readSizingSources()) },
    ];
    const sortedFindings = reports
      .flatMap(({ report }) => report.findings)
      .sort((a, b) => {
        if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
        if (a.file !== b.file) return a.file < b.file ? -1 : 1;
        if (a.line !== b.line) return a.line - b.line;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
    const seenFindings = new Set<string>();
    const findings = sortedFindings.filter((finding) => {
      const identity = `${finding.rule}\u0000${finding.file}\u0000${finding.key}`;
      if (seenFindings.has(identity)) return false;
      seenFindings.add(identity);
      return true;
    });
    const rulesOk = findings.length === 0;
    console.log(`${rulesOk ? "ok  " : "fail"}  ux grammar rules`);
    for (const { label, report } of reports) {
      console.log(
        `        ${label}: ${report.findings.length} finding(s), ${report.checkedFiles} file(s) checked`,
      );
    }
    console.log(`        allowlist: ${UX_ALLOWLIST.length} entry(ies)`);
    for (const finding of findings) {
      console.log(
        `        ${finding.rule} ${finding.file}:${finding.line} [${finding.key}] ${finding.message}`,
      );
    }
    if (!rulesOk) brokenLinks.push("ux grammar rules");

    const drift = buildDriftReport(sources);
    const violations = driftThresholdViolations(drift);
    const driftOk = violations.length === 0;
    console.log(`${driftOk ? "ok  " : "fail"}  ux drift report`);
    for (const page of drift.pages) {
      console.log(`        ${page.page}: hard=${page.hard} soft=${page.soft} total=${page.total}`);
    }
    console.log(
      `        core admin noise: ${drift.coreAdminNoise} (target ${DRIFT_THRESHOLDS.targetCoreAdminNoise}, gate <= ${DRIFT_THRESHOLDS.maxCoreAdminNoise})`,
    );
    for (const residual of matchCoreAdminNoise(sources)) {
      console.log(
        `        pattern ${residual.id} ${residual.file}:${residual.line} (${residual.token}) — residual; fix before acceptance (target ${DRIFT_THRESHOLDS.targetCoreAdminNoise})`,
      );
    }
    for (const residual of scanSoftDrift(sources)) {
      console.log(
        `        soft pattern ${residual.pattern} ${residual.page} ${residual.file}:${residual.line} (${residual.detail}) — named residual within the per-page ceiling; record disposition`,
      );
    }
    for (const violation of violations) {
      console.log(`        threshold violation: ${violation}`);
    }
    if (!driftOk) brokenLinks.push("ux drift report");
  } catch (error) {
    console.error(`fail  ux grammar rules: ${error instanceof Error ? error.message : String(error)}`);
    brokenLinks.push("ux grammar rules");
  }

  if (brokenLinks.length > 0) {
    console.error(`\ndesign-system-check: ${brokenLinks.length} broken link(s): ${brokenLinks.join(", ")}`);
    process.exit(1);
  }
  console.log("\ndesign-system-check: every link is intact");
}
