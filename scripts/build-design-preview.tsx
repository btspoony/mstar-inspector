/**
 * why: Generator for the design-system preview page.
 *
 * One static HTML file showing the whole system — every token in all three
 * layers, every tone × strength, every control height, the type roles, the
 * operator-surface remap, a rendered specimen of every exported component
 * (both tiers the barrel re-exports: primitives and patterns) in both themes,
 * and the 4 × 4 × 2 prototype × plan-state × theme preview matrix — built from
 * `src/design-system/` and static fixture data. There is no template beside
 * this file: the generator holds the layout, and the content is derived, so the
 * page cannot describe a system the source has moved past.
 *
 * Derivation alone cannot fail, so `--check` reads the page back and asserts
 * five separate things: one entry per declared token in each theme; the value
 * that entry prints is what the theme resolves to; every token has a specimen
 * family the page can actually draw; every exported component of either tier is
 * accounted for — either its own `data-slot` appears in the markup (a specimen
 * painted it) or it is declared unpaintable with a reason (`UNPAINTED`: a Radix
 * portal, or a context root that renders no host node); and the preview matrix
 * carries the exact expected id/label set with no missing, duplicate or extra
 * cells. The token-family rule catches a *new* token; the export rule catches a
 * *new* component, in `primitives/` or in `patterns/`; the matrix rule catches
 * a dropped or duplicated prototype/plan-state/theme cell.
 *
 * The matrix cells carry real compiled Tailwind utilities generated on the fly
 * from the repo's `shadcn-theme.css` bridge onto the semantic token variables,
 * so each cell renders like the console without a network asset or build
 * dependency. The token/component gallery above remains a structural proof
 * (every export renders and is accounted for in both themes).
 *
 * The output is build material, not shipped code: `dist/` is untracked and
 * only `dist/spa/` is served. Output is byte-stable across runs: fixed fixture
 * data only, and the copied skeleton's random placeholder width is pinned.
 *
 * Usage:
 *   bun run build:spa                              # the build — runs this generator, then vite
 *   bun scripts/build-design-preview.tsx            # write dist/design-preview.html
 *   bun scripts/build-design-preview.tsx --check    # exit 1 when an entry is missing
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { compile } from "@tailwindcss/node";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import * as patterns from "../src/design-system/patterns/index";
import * as primitives from "../src/design-system/primitives/index";
import {
  PREVIEW_MATRIX_CELLS,
  PREVIEW_RENDERERS,
} from "../src/design-system/preview-matrix";

import {
  OPS_SURFACE_ATTR,
  THEMES,
  opsSurface,
  reducedMotionDurations,
  resolveTheme,
  tokenNames,
  type ThemeName,
} from "../src/design-system/tokens";

const ROOT = path.resolve(import.meta.dir, "..");
const OUT_PATH = path.join(ROOT, "dist/design-preview.html");

const LAYERS = ["primitive", "semantic", "component"] as const;
type Layer = (typeof LAYERS)[number];

const LAYER_TITLE: Readonly<Record<Layer, string>> = {
  primitive: "Primitive — raw values, no meaning",
  semantic: "Semantic — the named jobs",
  component: "Component — composed from the semantic layer",
};

const STRENGTHS = ["quiet", "soft", "solid"] as const;
type Strength = (typeof STRENGTHS)[number];

const TONE_NAME = /^tone-(.+)-(?:bg|border|fg|solid)$/;
const TYPO_NAME = /^typo-(.+)-(?:family|size|weight|line|tracking)$/;
const COLOR_VALUE = /^(?:#[0-9a-f]{3,8}|oklch\()/i;

const TYPO_PROPERTY: Readonly<Record<string, string>> = {
  family: "font-family",
  size: "font-size",
  weight: "font-weight",
  line: "line-height",
  tracking: "letter-spacing",
};

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"]/g, (character) => ENTITIES[character] as string);

const decodeHtml = (value: string): string =>
  value.replace(/&(?:lt|gt|quot|amp);/g, (entity) =>
    ({ "&lt;": "<", "&gt;": ">", "&quot;": '"', "&amp;": "&" })[entity] as string,
  );

const tokensOf = (resolved: Readonly<Record<string, string>>, name: string, where: string): string => {
  const value = resolved[name];
  if (value === undefined) throw new Error(`the preview needs --${name} (${where}) and the source does not declare it`);
  return value;
};

type Specimen =
  | "paint"
  | "shadow"
  | "radius"
  | "spacing"
  | "padding"
  | "height"
  | "motion"
  | "family"
  | "type"
  | "width";

const FAMILIES: readonly { readonly kind: Specimen; readonly test: (name: string, value: string) => boolean }[] = [
  { kind: "paint", test: (_name, value) => COLOR_VALUE.test(value) },
  { kind: "shadow", test: (name) => name.startsWith("shadow-") },
  { kind: "radius", test: (name) => /(?:^|-)radius(?:-|$)/.test(name) },
  { kind: "spacing", test: (name) => name.startsWith("spacing-") },
  { kind: "padding", test: (name) => /(?:^|-)padding(?:-|$)/.test(name) },
  { kind: "height", test: (name) => /^control-h-|^row-h-|^tab-h$|(?:^|-)height(?:-|$)/.test(name) },
  { kind: "motion", test: (name) => name.startsWith("duration-") || name.startsWith("ease-") },
  { kind: "family", test: (name) => name.startsWith("font-") },
  { kind: "type", test: (name) => name.startsWith("typo-") },
  { kind: "width", test: (name) => name.startsWith("breakpoint-") },
];

export function specimenOf(name: string, value: string): { kind: Specimen; html: string } | undefined {
  const kind = FAMILIES.find((rule) => rule.test(name, value))?.kind;
  const swatch = (cls: string, css: string, text = ""): { kind: Specimen; html: string } => ({
    kind: kind as Specimen,
    html: `<span class="${cls}" style="${css}">${text}</span>`,
  });

  switch (kind) {
    case "paint":
      return swatch("specimen-chip", `--chip: var(--${name})`);
    case "shadow":
      return swatch("specimen-shadow", `box-shadow: var(--${name})`);
    case "radius":
      return swatch("specimen-radius", `border-radius: var(--${name})`);
    case "spacing":
      return swatch("specimen-length", `width: var(--${name})`);
    case "padding":
      return swatch("specimen-length", `padding-left: var(--${name})`, "▏");
    case "height":
      return swatch("specimen-height", `height: var(--${name})`);
    case "motion":
      return swatch("specimen-motion", `transition-duration: var(--${name})`);
    case "family":
      return swatch("specimen-family", `font-family: var(--${name})`, "Aa");
    case "type": {
      const property = TYPO_PROPERTY[name.slice(name.lastIndexOf("-") + 1)];
      if (property === undefined) return undefined;
      return swatch("specimen-family", `${property}: var(--${name})`, "Aa 0123");
    }
    case "width":
      return swatch("specimen-length", `width: var(--${name})`);
    default:
      return undefined;
  }
}

function tokenRow(layer: Layer, name: string, value: string): string {
  const specimen = specimenOf(name, value);
  return (
    `<tr data-layer="${layer}" data-token="${name}" data-value="${escapeHtml(value)}" ` +
    `data-specimen="${specimen?.kind ?? "none"}">` +
    `<th scope="row"><code>--${name}</code></th>` +
    `<td class="specimen">${specimen?.html ?? ""}</td>` +
    `<td><code>${escapeHtml(value)}</code></td></tr>`
  );
}

function tokenTable(layer: Layer, tokens: Readonly<Record<string, string>>): string[] {
  return [
    `<h2>${LAYER_TITLE[layer]}</h2>`,
    '<table><thead><tr><th scope="col">Token</th><th scope="col"></th><th scope="col">Resolved value</th></tr></thead>',
    "<tbody>",
    ...Object.entries(tokens).map(([name, value]) => tokenRow(layer, name, value)),
    "</tbody></table>",
  ];
}

function toneMeanings(names: readonly string[]): string[] {
  const meanings: string[] = [];
  for (const name of names) {
    const meaning = TONE_NAME.exec(name)?.[1];
    if (meaning !== undefined && !meanings.includes(meaning)) meanings.push(meaning);
  }
  return meanings;
}

function pillStyle(meaning: string, strength: Strength): string {
  const slot = `--tone-${meaning}`;
  switch (strength) {
    case "quiet":
      return `background:transparent;border-color:var(${slot}-border);color:var(${slot}-fg)`;
    case "soft":
      return `background:var(${slot}-bg);border-color:var(${slot}-border);color:var(${slot}-fg)`;
    case "solid":
      return `background:var(${slot}-solid);border-color:transparent;color:var(--surface-page)`;
  }
}

function toneGrid(semantic: Readonly<Record<string, string>>): string[] {
  const meanings = toneMeanings(Object.keys(semantic));
  const absent = meanings.flatMap((meaning) =>
    ["bg", "border", "fg", "solid"]
      .filter((slot) => !(`tone-${meaning}-${slot}` in semantic))
      .map((slot) => `--tone-${meaning}-${slot}`),
  );
  if (absent.length > 0) {
    throw new Error(`the tone grid needs ${absent.join(", ")}, and the source does not declare it`);
  }

  return [
    "<h2>Tone × strength</h2>",
    '<table><thead><tr><th scope="col">Tone</th>',
    ...STRENGTHS.map((strength) => `<th scope="col">${strength}</th>`),
    "</tr></thead><tbody>",
    ...meanings.map(
      (meaning) =>
        `<tr><th scope="row"><code>${meaning}</code></th>` +
        STRENGTHS.map(
          (strength) =>
            `<td><span class="pill" data-tone="${meaning}" data-strength="${strength}" ` +
            `style="${pillStyle(meaning, strength)}">${meaning}</span></td>`,
        ).join("") +
        "</tr>",
    ),
    "</tbody></table>",
  ];
}

function controlHeights(semantic: Readonly<Record<string, string>>): string[] {
  return [
    "<h2>Control heights</h2>",
    ...Object.entries(semantic)
      .filter(([name]) => name.startsWith("control-h-"))
      .map(
        ([name, value]) =>
          `<div class="height-row"><span class="height-sample" data-control-height="${name}" ` +
          `style="height: var(--${name})"><code>--${name}</code></span>` +
          `<code>${escapeHtml(value)}</code></div>`,
      ),
  ];
}

function typeSpecimens(semantic: Readonly<Record<string, string>>): string[] {
  const roles: string[] = [];
  for (const name of Object.keys(semantic)) {
    const role = TYPO_NAME.exec(name)?.[1];
    if (role !== undefined && !roles.includes(role)) roles.push(role);
  }

  return [
    "<h2>Type</h2>",
    ...roles.map((role) => {
      const declarations = Object.entries(TYPO_PROPERTY).flatMap(([slot, property]) =>
        semantic[`typo-${role}-${slot}`] === undefined
          ? []
          : [`${property}: var(--typo-${role}-${slot});`],
      );
      return `<p class="type-sample" data-typo="${role}" style="${declarations.join("")}">Aa 0123 — ${role}</p>`;
    }),
  ];
}

function operatorSurface(): string[] {
  return [
    `<h2>Operator surface variant — <code>${escapeHtml(OPS_SURFACE_ATTR)}</code></h2>`,
    `<div ${OPS_SURFACE_ATTR}>`,
    '<table><thead><tr><th scope="col">Token</th><th scope="col"></th><th scope="col">Remapped to</th></tr></thead><tbody>',
    ...Object.entries(opsSurface).map(
      ([name, value]) =>
        `<tr data-remap="${name}" data-value="${escapeHtml(value)}">` +
        `<th scope="row"><code>--${name}</code></th>` +
        `<td class="specimen"><span class="specimen-chip" style="--chip: var(--${name})"></span></td>` +
        `<td><code>${escapeHtml(value)}</code></td></tr>`,
    ),
    "</tbody></table>",
    "</div>",
  ];
}

type UnpaintedReason = "Radix portal — the server renderer mounts no container" | "context root — renders no host node";

const UNPAINTED: Readonly<Record<string, UnpaintedReason>> = {
  Dialog: "context root — renders no host node",
  DialogPortal: "Radix portal — the server renderer mounts no container",
  DialogOverlay: "Radix portal — the server renderer mounts no container",
  DialogContent: "Radix portal — the server renderer mounts no container",
  DialogHeader: "Radix portal — the server renderer mounts no container",
  DialogTitle: "Radix portal — the server renderer mounts no container",
  DialogDescription: "Radix portal — the server renderer mounts no container",
  DialogFooter: "Radix portal — the server renderer mounts no container",
  DialogClose: "Radix portal — the server renderer mounts no container",
  Sheet: "context root — renders no host node",
  SheetContent: "Radix portal — the server renderer mounts no container",
  SheetHeader: "Radix portal — the server renderer mounts no container",
  SheetTitle: "Radix portal — the server renderer mounts no container",
  SheetDescription: "Radix portal — the server renderer mounts no container",
  SheetFooter: "Radix portal — the server renderer mounts no container",
  SheetClose: "Radix portal — the server renderer mounts no container",
  DropdownMenu: "context root — renders no host node",
  DropdownMenuPortal: "Radix portal — the server renderer mounts no container",
  DropdownMenuContent: "Radix portal — the server renderer mounts no container",
  DropdownMenuGroup: "Radix portal — the server renderer mounts no container",
  DropdownMenuLabel: "Radix portal — the server renderer mounts no container",
  DropdownMenuItem: "Radix portal — the server renderer mounts no container",
  DropdownMenuCheckboxItem: "Radix portal — the server renderer mounts no container",
  DropdownMenuRadioGroup: "Radix portal — the server renderer mounts no container",
  DropdownMenuRadioItem: "Radix portal — the server renderer mounts no container",
  DropdownMenuSeparator: "Radix portal — the server renderer mounts no container",
  DropdownMenuShortcut: "Radix portal — the server renderer mounts no container",
  DropdownMenuSub: "context root — renders no host node",
  DropdownMenuSubTrigger: "Radix portal — the server renderer mounts no container",
  DropdownMenuSubContent: "Radix portal — the server renderer mounts no container",
  Select: "context root — renders no host node",
  SelectContent: "Radix portal — the server renderer mounts no container",
  SelectGroup: "Radix portal — the server renderer mounts no container",
  SelectLabel: "Radix portal — the server renderer mounts no container",
  SelectItem: "Radix portal — the server renderer mounts no container",
  SelectSeparator: "Radix portal — the server renderer mounts no container",
  SelectScrollUpButton: "Radix portal — the server renderer mounts no container",
  SelectScrollDownButton: "Radix portal — the server renderer mounts no container",
  Tooltip: "context root — renders no host node",
  TooltipProvider: "context root — renders no host node",
  TooltipContent: "Radix portal — the server renderer mounts no container",
};

const P = primitives;

const SPECIMENS: Readonly<Record<string, ReactElement>> = {
  Button: <P.Button>Button</P.Button>,
  Card: (
    <P.Card>
      <P.CardHeader>
        <P.CardTitle>Card</P.CardTitle>
        <P.CardDescription>Card description</P.CardDescription>
        <P.CardAction>action</P.CardAction>
      </P.CardHeader>
      <P.CardContent>Card content</P.CardContent>
      <P.CardFooter>Card footer</P.CardFooter>
    </P.Card>
  ),
  Dialog: (
    <P.Dialog open>
      <P.DialogTrigger>Open dialog</P.DialogTrigger>
      <P.DialogPortal>
        <P.DialogOverlay />
        <P.DialogContent>
          <P.DialogHeader>
            <P.DialogTitle>Dialog</P.DialogTitle>
            <P.DialogDescription>Dialog description</P.DialogDescription>
          </P.DialogHeader>
          <P.DialogFooter>
            <P.DialogClose>Close</P.DialogClose>
          </P.DialogFooter>
        </P.DialogContent>
      </P.DialogPortal>
    </P.Dialog>
  ),
  DropdownMenu: (
    <P.DropdownMenu open>
      <P.DropdownMenuTrigger>Open menu</P.DropdownMenuTrigger>
      <P.DropdownMenuPortal>
        <P.DropdownMenuContent>
          <P.DropdownMenuLabel>Menu</P.DropdownMenuLabel>
          <P.DropdownMenuGroup>
            <P.DropdownMenuItem>Item</P.DropdownMenuItem>
            <P.DropdownMenuCheckboxItem checked>Checkbox</P.DropdownMenuCheckboxItem>
            <P.DropdownMenuRadioGroup value="one">
              <P.DropdownMenuRadioItem value="one">Radio</P.DropdownMenuRadioItem>
            </P.DropdownMenuRadioGroup>
            <P.DropdownMenuSub>
              <P.DropdownMenuSubTrigger>Submenu</P.DropdownMenuSubTrigger>
              <P.DropdownMenuSubContent>
                <P.DropdownMenuItem>Nested</P.DropdownMenuItem>
              </P.DropdownMenuSubContent>
            </P.DropdownMenuSub>
            <P.DropdownMenuSeparator />
            <P.DropdownMenuShortcut>⌘K</P.DropdownMenuShortcut>
          </P.DropdownMenuGroup>
        </P.DropdownMenuContent>
      </P.DropdownMenuPortal>
    </P.DropdownMenu>
  ),
  FlowSection: (
    <patterns.FlowSection title="Flow section" subtitle="One plane, divided">
      Body
    </patterns.FlowSection>
  ),
  SettingsCard: (
    <patterns.SettingsCard title="Settings card" subtitle="One card grammar">
      Body
    </patterns.SettingsCard>
  ),
  InsetWell: (
    <patterns.InsetWell as="ul" variant="list">
      <patterns.InsetWellRow as="li">Inset well row</patterns.InsetWellRow>
    </patterns.InsetWell>
  ),
  Input: <P.Input placeholder="Input" />,
  Select: (
    <P.Select open>
      <P.SelectTrigger>
        <P.SelectValue placeholder="Select" />
      </P.SelectTrigger>
      <P.SelectContent>
        <P.SelectScrollUpButton />
        <P.SelectGroup>
          <P.SelectLabel>Group</P.SelectLabel>
          <P.SelectItem value="one">Item</P.SelectItem>
          <P.SelectSeparator />
        </P.SelectGroup>
        <P.SelectScrollDownButton />
      </P.SelectContent>
    </P.Select>
  ),
  Separator: <P.Separator />,
  Sheet: (
    <P.Sheet open>
      <P.SheetTrigger>Open sheet</P.SheetTrigger>
      <P.SheetContent>
        <P.SheetHeader>
          <P.SheetTitle>Sheet</P.SheetTitle>
          <P.SheetDescription>Sheet description</P.SheetDescription>
        </P.SheetHeader>
        <P.SheetFooter>
          <P.SheetClose>Close</P.SheetClose>
        </P.SheetFooter>
      </P.SheetContent>
    </P.Sheet>
  ),
  Sidebar: (
    <P.SidebarProvider>
      <P.Sidebar>
        <P.SidebarHeader>
          <P.SidebarInput placeholder="Search" />
          <P.SidebarTrigger />
        </P.SidebarHeader>
        <P.SidebarContent>
          <P.SidebarGroup>
            <P.SidebarGroupLabel>Group</P.SidebarGroupLabel>
            <P.SidebarGroupAction aria-label="Group action">+</P.SidebarGroupAction>
            <P.SidebarGroupContent>
              <P.SidebarMenu>
                <P.SidebarMenuItem>
                  <P.SidebarMenuButton>Menu button</P.SidebarMenuButton>
                  <P.SidebarMenuAction aria-label="Menu action">…</P.SidebarMenuAction>
                  <P.SidebarMenuBadge>3</P.SidebarMenuBadge>
                </P.SidebarMenuItem>
                <P.SidebarMenuItem>
                  <P.SidebarMenuSkeleton showIcon />
                </P.SidebarMenuItem>
                <P.SidebarMenuItem>
                  <P.SidebarMenuSub>
                    <P.SidebarMenuSubItem>
                      <P.SidebarMenuSubButton>Sub item</P.SidebarMenuSubButton>
                    </P.SidebarMenuSubItem>
                  </P.SidebarMenuSub>
                </P.SidebarMenuItem>
              </P.SidebarMenu>
            </P.SidebarGroupContent>
          </P.SidebarGroup>
          <P.SidebarSeparator />
        </P.SidebarContent>
        <P.SidebarFooter>Footer</P.SidebarFooter>
        <P.SidebarRail />
      </P.Sidebar>
      <P.SidebarInset>Inset</P.SidebarInset>
    </P.SidebarProvider>
  ),
  Skeleton: <P.Skeleton />,
  StatusBadge: <patterns.StatusBadge tone="accent">Status</patterns.StatusBadge>,
  Table: (
    <P.Table>
      <P.TableCaption>Caption</P.TableCaption>
      <P.TableHeader>
        <P.TableRow>
          <P.TableHead>Head</P.TableHead>
        </P.TableRow>
      </P.TableHeader>
      <P.TableBody>
        <P.TableRow>
          <P.TableCell>Cell</P.TableCell>
        </P.TableRow>
      </P.TableBody>
      <P.TableFooter>
        <P.TableRow>
          <P.TableCell>Footer</P.TableCell>
        </P.TableRow>
      </P.TableFooter>
    </P.Table>
  ),
  Tabs: (
    <P.Tabs defaultValue="one">
      <P.TabsList>
        <P.TabsTrigger value="one">One</P.TabsTrigger>
      </P.TabsList>
      <P.TabsContent value="one">Tabs content</P.TabsContent>
    </P.Tabs>
  ),
  Toggle: <P.Toggle>Toggle</P.Toggle>,
  ToggleGroup: (
    <P.ToggleGroup type="single" defaultValue="one">
      <P.ToggleGroupItem value="one">One</P.ToggleGroupItem>
      <P.ToggleGroupItem value="two">Two</P.ToggleGroupItem>
    </P.ToggleGroup>
  ),
  Tooltip: (
    <P.TooltipProvider>
      <P.Tooltip open>
        <P.TooltipTrigger>Hover</P.TooltipTrigger>
        <P.TooltipContent>Tooltip</P.TooltipContent>
      </P.Tooltip>
    </P.TooltipProvider>
  ),
};

const SLOT_ALIAS: Readonly<Record<string, string>> = { SidebarProvider: "sidebar-wrapper" };

const slotOf = (name: string): string =>
  SLOT_ALIAS[name] ?? name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

const TIERS = [primitives, patterns] as const;

const exportedComponents = (): string[] =>
  TIERS.flatMap((tier) =>
    Object.entries(tier)
      .filter(([name, value]) => /^[A-Z]/.test(name) && typeof value === "function")
      .map(([name]) => name),
  );

// SidebarMenuSkeleton picks a random placeholder width at render; pin it so the
// whole preview stays byte-identical across generator runs.
const stableSpecimenHtml = (html: string): string =>
  html.replace(/style="--skeleton-width:\d+%"/g, 'style="--skeleton-width:64%"');

const SPECIMEN_HTML: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SPECIMENS).map(([name, element]) => [
    name,
    stableSpecimenHtml(renderToStaticMarkup(element)),
  ]),
);

const paintedComponents = (markup: string): string[] =>
  exportedComponents().filter((name) => markup.includes(`data-slot="${slotOf(name)}"`));

function primitiveSection(): string[] {
  const exported = exportedComponents();
  const markup = Object.values(SPECIMEN_HTML).join("");
  const painted = paintedComponents(markup);
  const unpainted = exported.filter((name) => !painted.includes(name));

  return [
    "<h2>Primitives and patterns</h2>",
    `<p data-primitives="${exported.length}" data-painted="${painted.length}" data-unpainted="${unpainted.length}">` +
      `${exported.length} exports across ${Object.keys(SPECIMENS).length} specimens: ` +
      `${painted.length} paint their own slot; ${unpainted.length} are portal- or context-bound ` +
      "and are listed once, below the themes. Class names stay inert here — this page carries no compiled Tailwind.</p>",
    '<div class="primitives">',
    ...Object.entries(SPECIMEN_HTML).map(
      ([name, html]) =>
        `<figure class="primitive" data-primitive="${name}">${html}<figcaption>${name}</figcaption></figure>`,
    ),
    "</div>",
  ];
}

function unpaintedSection(): string[] {
  return [
    "<h2>Unpainted primitive faces</h2>",
    "<p>Rendered by the client only: a Radix portal mounts its container after hydration, and a context root has no host node. Their specimens above still mount them, so a broken primitive fails the build.</p>",
    '<table><thead><tr><th scope="col">Export</th><th scope="col">Reason</th></tr></thead><tbody>',
    ...Object.entries(UNPAINTED).map(
      ([name, reason]) =>
        `<tr data-unpainted-face="${name}" data-reason="${escapeHtml(reason)}">` +
        `<th scope="row"><code>${name}</code></th><td>${escapeHtml(reason)}</td></tr>`,
    ),
    "</tbody></table>",
  ];
}

const PAGE_CSS = `*, *::before, *::after { box-sizing: border-box; }
html { color-scheme: dark light; }
body { margin: 0; }
.theme {
  padding: 32px 40px 48px;
  background: var(--surface-page);
  color: var(--text-primary);
  font-family: var(--typo-copy-14-family);
  font-size: var(--typo-copy-14-size);
  font-weight: var(--typo-copy-14-weight);
  line-height: var(--typo-copy-14-line);
}
.theme h1 {
  margin: 0 0 24px;
  font-family: var(--typo-heading-24-family);
  font-size: var(--typo-heading-24-size);
  font-weight: var(--typo-heading-24-weight);
  line-height: var(--typo-heading-24-line);
  letter-spacing: var(--typo-heading-24-tracking);
  text-transform: capitalize;
}
.theme h2 {
  margin: 32px 0 8px;
  color: var(--text-muted);
  font-family: var(--typo-label-12-family);
  font-size: var(--typo-label-12-size);
  font-weight: var(--typo-label-12-weight);
  letter-spacing: var(--typo-label-12-tracking);
  text-transform: uppercase;
}
table { width: 100%; border-collapse: collapse; }
th, td {
  padding: 5px 8px;
  border-bottom: 1px solid var(--border-subtle);
  font-weight: inherit;
  text-align: left;
  vertical-align: middle;
}
thead th {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
tbody th { font-weight: 500; }
code { color: var(--text-secondary); font-family: var(--font-mono); font-size: 12px; }
.specimen { width: 96px; }
.specimen-chip {
  display: block;
  width: 56px;
  height: 16px;
  border: 1px solid var(--border-default);
  border-radius: 4px;
  background: var(--chip);
}
.specimen-shadow {
  display: block;
  width: 56px;
  height: 24px;
  border-radius: 4px;
  background: var(--surface-card);
}
.specimen-radius {
  display: block;
  width: 24px;
  height: 24px;
  border: 1px solid var(--border-strong);
  background: var(--surface-inset);
}
.specimen-length {
  display: block;
  height: 8px;
  max-width: 100%;
  background: var(--tone-accent-solid);
}
.specimen-height {
  display: block;
  width: 48px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-control);
  background: var(--surface-inset);
}
.specimen-motion {
  display: block;
  width: 48px;
  height: 2px;
  background: var(--border-strong);
  transition-property: width;
  transition-timing-function: linear;
}
.specimen-family { font-size: 14px; }

.pill {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border: 1px solid;
  border-radius: var(--radius-pill);
  font-family: var(--typo-label-12-family);
  font-size: 11px;
  font-weight: 600;
}
.height-row { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
.height-sample {
  display: inline-flex;
  align-items: center;
  padding: 0 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-control);
  background: var(--surface-inset);
}
.type-sample { margin: 0 0 10px; }
.primitives { display: flex; flex-wrap: wrap; gap: 12px; }
.primitive {
  flex: 0 1 auto;
  min-width: 120px;
  padding: 8px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
}
.primitive figcaption {
  margin-top: 8px;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
}
.preview-matrix {
  padding: 32px 40px 48px;
  background: var(--surface-page);
  color: var(--text-primary);
  font-family: var(--typo-copy-14-family);
  font-size: var(--typo-copy-14-size);
  font-weight: var(--typo-copy-14-weight);
  line-height: var(--typo-copy-14-line);
}
.preview-matrix h1 {
  margin: 0 0 8px;
  font-family: var(--typo-heading-24-family);
  font-size: var(--typo-heading-24-size);
  font-weight: var(--typo-heading-24-weight);
  line-height: var(--typo-heading-24-line);
  letter-spacing: var(--typo-heading-24-tracking);
}
.preview-matrix > p {
  margin: 0 0 24px;
  color: var(--text-muted);
  font-size: var(--typo-label-12-size);
  line-height: var(--typo-label-12-line);
  letter-spacing: var(--typo-label-12-tracking);
  font-weight: var(--typo-label-12-weight);
}
.preview-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  align-items: start;
}
.preview-cell {
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-container);
  background: var(--surface-page);
  color: var(--text-primary);
  overflow: hidden;
}
.preview-cell-label {
  margin: 0 0 12px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
}`;

function themeStyle(theme: ThemeName): string {
  const resolved = resolveTheme(theme);
  const declarations = LAYERS.flatMap((layer) => Object.entries(resolved[layer])).map(
    ([name, value]) => `--${name}: ${value};`,
  );
  return `[data-theme="${theme}"] { ${declarations.join(" ")} }`;
}

function operatorStyle(): string {
  const declarations = Object.entries(opsSurface).map(([name, value]) => `--${name}: ${value};`);
  return `[${OPS_SURFACE_ATTR}] { ${declarations.join(" ")} }`;
}

function themeSection(theme: ThemeName): string[] {
  const resolved = resolveTheme(theme);
  return [
    `<!-- theme:${theme} -->`,
    `<section class="theme" data-theme="${theme}">`,
    `<h1>${theme}</h1>`,
    ...toneGrid(resolved.semantic),
    ...controlHeights(resolved.semantic),
    ...primitiveSection(),
    ...typeSpecimens(resolved.semantic),
    ...LAYERS.flatMap((layer) => tokenTable(layer, resolved[layer])),
    ...operatorSurface(),
    "</section>",
    `<!-- /theme:${theme} -->`,
  ];
}

function sharedSection(): string[] {
  return [
    "<!-- theme:shared -->",
    '<section class="theme" data-theme="dark">',
    "<h1>Shared faces</h1>",
    ...unpaintedSection(),
    "<h2>Reduced-motion fold — <code>prefers-reduced-motion: reduce</code></h2>",
    '<table><thead><tr><th scope="col">Token</th><th scope="col">Reduced</th></tr></thead><tbody>',
    ...Object.entries(reducedMotionDurations).map(
      ([name, value]) =>
        `<tr data-reduced-motion="${name}" data-value="${escapeHtml(value)}">` +
        `<th scope="row"><code>--${name}</code></th><td><code>${escapeHtml(value)}</code></td></tr>`,
    ),
    "</tbody></table>",
    "</section>",
    "<!-- /theme:shared -->",
  ];
}

const MATRIX_HTML: readonly string[] = PREVIEW_MATRIX_CELLS.map((cell) =>
  renderToStaticMarkup(PREVIEW_RENDERERS[cell.prototype](cell)),
);

const SHADCN_THEME_PATH = path.join(ROOT, "src/spa/styles/shadcn-theme.css");
const CSS_COMMENT = /\/\*[\s\S]*?\*\//g;

function cssDeclarations(block: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const match of block.replace(CSS_COMMENT, "").matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    declarations.set(match[1] as string, (match[2] as string).trim());
  }
  return declarations;
}

/**
 * Tailwind's `@theme inline` keys are declared by `shadcn-theme.css` against
 * the `:root` bridge (`--primary: var(--button-primary-bg)`). Inline the bridge
 * values so utilities reference the semantic tokens directly and keep
 * resolving inside each cell's `data-theme` scope.
 */
function matrixThemeCss(): string {
  const stylesheet = readFileSync(SHADCN_THEME_PATH, "utf8").replace(CSS_COMMENT, "");
  const rootBlock = /:root\s*\{([\s\S]*?)\}/.exec(stylesheet)?.[1];
  const themeBlock = /@theme\s+inline\s*\{([\s\S]*?)\}/.exec(stylesheet)?.[1];
  if (rootBlock === undefined || themeBlock === undefined) {
    throw new Error("src/spa/styles/shadcn-theme.css must declare :root and @theme inline blocks");
  }
  const bridge = cssDeclarations(rootBlock);
  const theme = cssDeclarations(themeBlock);
  const lines: string[] = [];
  for (const [name, rawValue] of theme) {
    const referenced = /^var\((--[a-z0-9-]+)\)$/i.exec(rawValue);
    const value =
      referenced !== null && bridge.has(referenced[1] as string)
        ? (bridge.get(referenced[1] as string) as string)
        : rawValue;
    lines.push(`  ${name}: ${value};`);
  }
  const darkVariant = /@custom-variant\s+dark\s+\([^;]*\);/.exec(stylesheet)?.[0];
  return [
    '@import "tailwindcss/theme.css" layer(theme);',
    '@import "tailwindcss/utilities.css" layer(utilities);',
    ...(darkVariant === undefined ? [] : [darkVariant]),
    "@theme inline {",
    ...lines,
    "}",
  ].join("\n");
}

function matrixClassCandidates(markup: string): string[] {
  const names = new Set<string>();
  for (const match of markup.matchAll(/\bclass="([^"]*)"/g)) {
    const value = decodeHtml(match[1] as string);
    for (const name of value.split(/\s+/)) {
      if (name.length > 0) names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * Matrix-only preflight equivalent: reset UA button/input chrome and base
 * document defaults inside `.preview-matrix` without touching the token and
 * component specimen sections. Declared in the base layer so real utility
 * classes in the utilities layer still win.
 */
const MATRIX_BASE_CSS = `@layer properties, base, theme, utilities;

@layer base {
  .preview-matrix *, .preview-matrix ::before, .preview-matrix ::after, .preview-matrix ::backdrop {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    border: 0 solid;
  }
  .preview-matrix h1, .preview-matrix h2, .preview-matrix h3, .preview-matrix h4, .preview-matrix h5, .preview-matrix h6 {
    font-size: inherit;
    font-weight: inherit;
  }
  .preview-matrix a {
    color: inherit;
    text-decoration: inherit;
  }
  .preview-matrix button, .preview-matrix input, .preview-matrix select, .preview-matrix optgroup, .preview-matrix textarea {
    font: inherit;
    font-feature-settings: inherit;
    font-variation-settings: inherit;
    letter-spacing: inherit;
    color: inherit;
    border-radius: 0;
    background-color: transparent;
    opacity: 1;
    appearance: none;
    -webkit-appearance: none;
  }
  .preview-matrix button {
    cursor: pointer;
  }
  .preview-matrix ul, .preview-matrix ol {
    list-style: none;
  }
  .preview-matrix table {
    border-collapse: collapse;
    border-color: inherit;
    text-indent: 0;
  }
  .preview-matrix svg {
    display: block;
    vertical-align: middle;
  }
}`;

async function compileMatrixCss(markup: string): Promise<string> {
  const compiler = await compile(matrixThemeCss(), { base: ROOT, onDependency() {} });
  return `${MATRIX_BASE_CSS}\n${compiler.build(matrixClassCandidates(markup))}`;
}

const CANONICAL_MATRIX_PROTOTYPES = [
  "list",
  "settings-row",
  "subscription-usage",
  "entity-detail",
] as const;
const CANONICAL_MATRIX_PLAN_STATES = ["free", "pro", "unlimited", "self-hosted"] as const;
const CANONICAL_MATRIX_THEMES = ["light", "dark"] as const;

type MatrixContractCell = {
  readonly id: string;
  readonly prototype: (typeof CANONICAL_MATRIX_PROTOTYPES)[number];
  readonly planState: (typeof CANONICAL_MATRIX_PLAN_STATES)[number];
  readonly theme: (typeof CANONICAL_MATRIX_THEMES)[number];
  readonly label: string;
};

/**
 * Independent checker contract: the exact 32 IDs/labels required by spec §5,
 * declared here rather than derived from preview-matrix.tsx's producer arrays
 * or helpers so producer-side drift cannot make the check agree with itself.
 */
const CANONICAL_MATRIX_CELLS: readonly MatrixContractCell[] = [
  { id: "list:free:light", prototype: "list", planState: "free", theme: "light", label: "List page · Free · Light" },
  { id: "list:free:dark", prototype: "list", planState: "free", theme: "dark", label: "List page · Free · Dark" },
  { id: "list:pro:light", prototype: "list", planState: "pro", theme: "light", label: "List page · Pro · Light" },
  { id: "list:pro:dark", prototype: "list", planState: "pro", theme: "dark", label: "List page · Pro · Dark" },
  { id: "list:unlimited:light", prototype: "list", planState: "unlimited", theme: "light", label: "List page · Unlimited · Light" },
  { id: "list:unlimited:dark", prototype: "list", planState: "unlimited", theme: "dark", label: "List page · Unlimited · Dark" },
  { id: "list:self-hosted:light", prototype: "list", planState: "self-hosted", theme: "light", label: "List page · Self-hosted · Light" },
  { id: "list:self-hosted:dark", prototype: "list", planState: "self-hosted", theme: "dark", label: "List page · Self-hosted · Dark" },
  { id: "settings-row:free:light", prototype: "settings-row", planState: "free", theme: "light", label: "Settings-row page · Free · Light" },
  { id: "settings-row:free:dark", prototype: "settings-row", planState: "free", theme: "dark", label: "Settings-row page · Free · Dark" },
  { id: "settings-row:pro:light", prototype: "settings-row", planState: "pro", theme: "light", label: "Settings-row page · Pro · Light" },
  { id: "settings-row:pro:dark", prototype: "settings-row", planState: "pro", theme: "dark", label: "Settings-row page · Pro · Dark" },
  { id: "settings-row:unlimited:light", prototype: "settings-row", planState: "unlimited", theme: "light", label: "Settings-row page · Unlimited · Light" },
  { id: "settings-row:unlimited:dark", prototype: "settings-row", planState: "unlimited", theme: "dark", label: "Settings-row page · Unlimited · Dark" },
  { id: "settings-row:self-hosted:light", prototype: "settings-row", planState: "self-hosted", theme: "light", label: "Settings-row page · Self-hosted · Light" },
  { id: "settings-row:self-hosted:dark", prototype: "settings-row", planState: "self-hosted", theme: "dark", label: "Settings-row page · Self-hosted · Dark" },
  { id: "subscription-usage:free:light", prototype: "subscription-usage", planState: "free", theme: "light", label: "Subscription and usage page · Free · Light" },
  { id: "subscription-usage:free:dark", prototype: "subscription-usage", planState: "free", theme: "dark", label: "Subscription and usage page · Free · Dark" },
  { id: "subscription-usage:pro:light", prototype: "subscription-usage", planState: "pro", theme: "light", label: "Subscription and usage page · Pro · Light" },
  { id: "subscription-usage:pro:dark", prototype: "subscription-usage", planState: "pro", theme: "dark", label: "Subscription and usage page · Pro · Dark" },
  { id: "subscription-usage:unlimited:light", prototype: "subscription-usage", planState: "unlimited", theme: "light", label: "Subscription and usage page · Unlimited · Light" },
  { id: "subscription-usage:unlimited:dark", prototype: "subscription-usage", planState: "unlimited", theme: "dark", label: "Subscription and usage page · Unlimited · Dark" },
  { id: "subscription-usage:self-hosted:light", prototype: "subscription-usage", planState: "self-hosted", theme: "light", label: "Subscription and usage page · Self-hosted · Light" },
  { id: "subscription-usage:self-hosted:dark", prototype: "subscription-usage", planState: "self-hosted", theme: "dark", label: "Subscription and usage page · Self-hosted · Dark" },
  { id: "entity-detail:free:light", prototype: "entity-detail", planState: "free", theme: "light", label: "Entity-detail page · Free · Light" },
  { id: "entity-detail:free:dark", prototype: "entity-detail", planState: "free", theme: "dark", label: "Entity-detail page · Free · Dark" },
  { id: "entity-detail:pro:light", prototype: "entity-detail", planState: "pro", theme: "light", label: "Entity-detail page · Pro · Light" },
  { id: "entity-detail:pro:dark", prototype: "entity-detail", planState: "pro", theme: "dark", label: "Entity-detail page · Pro · Dark" },
  { id: "entity-detail:unlimited:light", prototype: "entity-detail", planState: "unlimited", theme: "light", label: "Entity-detail page · Unlimited · Light" },
  { id: "entity-detail:unlimited:dark", prototype: "entity-detail", planState: "unlimited", theme: "dark", label: "Entity-detail page · Unlimited · Dark" },
  { id: "entity-detail:self-hosted:light", prototype: "entity-detail", planState: "self-hosted", theme: "light", label: "Entity-detail page · Self-hosted · Light" },
  { id: "entity-detail:self-hosted:dark", prototype: "entity-detail", planState: "self-hosted", theme: "dark", label: "Entity-detail page · Self-hosted · Dark" },
];

const MATRIX_CSS = await compileMatrixCss(MATRIX_HTML.join("\n"));

function matrixSection(): string[] {
  return [
    "<!-- preview-matrix -->",
    '<section class="preview-matrix" data-theme="dark">',
    "<h1>Prototype × plan-state × theme matrix</h1>",
    `<p>${PREVIEW_MATRIX_CELLS.length} static fixture cells — ${CANONICAL_MATRIX_PROTOTYPES.length} prototypes × ${CANONICAL_MATRIX_PLAN_STATES.length} plan states × ${CANONICAL_MATRIX_THEMES.length} themes, fixed data only.</p>`,
    '<div class="preview-grid">',
    ...MATRIX_HTML,
    "</div>",
    "</section>",
    "<!-- /preview-matrix -->",
  ];
}

/** The page, as a pure function of the token source. */
export function buildPreview(): string {
  return [
    "<!doctype html>",
    "<!--",
    "  GENERATED — do not edit.",
    "  Emitted by `bun scripts/build-design-preview.tsx` from `src/design-system/tokens/`,",
    "  and checked by its `--check` mode. Change the token source and regenerate.",
    "-->",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Design system preview</title>",
    `<style>\n${PAGE_CSS}\n${THEMES.map(themeStyle).join("\n")}\n${operatorStyle()}\n${MATRIX_CSS}\n</style>`,
    "</head>",
    "<body>",
    ...THEMES.flatMap((theme) => themeSection(theme)),
    ...matrixSection(),
    ...sharedSection(),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function sectionOf(html: string, theme: ThemeName): string {
  const open = html.indexOf(`<!-- theme:${theme} -->`);
  const close = html.indexOf(`<!-- /theme:${theme} -->`);
  if (open === -1 || close < open) throw new Error(`the page has no ${theme} section; regenerate it`);
  return html.slice(open, close);
}

function entryValues(section: string): Map<string, { value: string; specimen: string }> {
  const entries = new Map<string, { value: string; specimen: string }>();
  const ENTRY =
    /data-layer="[a-z]+" data-token="([^"]+)" data-value="([^"]*)" data-specimen="([a-z]+)"/g;
  for (let match = ENTRY.exec(section); match !== null; match = ENTRY.exec(section)) {
    entries.set(match[1] as string, {
      value: decodeHtml(match[2] as string),
      specimen: match[3] as string,
    });
  }
  return entries;
}

type RenderedMatrixCell = {
  readonly id: string;
  readonly prototype: string | undefined;
  readonly planState: string | undefined;
  readonly theme: string | undefined;
  readonly label: string | undefined;
  readonly labelText: string | undefined;
};

function matrixAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return match === null ? undefined : decodeHtml(match[1] as string);
}

function readMatrixCells(html: string): RenderedMatrixCell[] {
  const cells: RenderedMatrixCell[] = [];
  const CELL_TAG = /<[a-zA-Z][^>]*\bdata-preview-cell="[^"]*"[^>]*>/g;
  for (let match = CELL_TAG.exec(html); match !== null; match = CELL_TAG.exec(html)) {
    const tag = match[0];
    const after = html.slice(match.index + tag.length);
    const labelMatch = /^\s*<p\b[^>]*\bdata-preview-label-text="([^"]*)"[^>]*>([\s\S]*?)<\/p>/.exec(
      after,
    );
    cells.push({
      id: matrixAttr(tag, "data-preview-cell") ?? "",
      prototype: matrixAttr(tag, "data-prototype"),
      planState: matrixAttr(tag, "data-plan-state"),
      theme: matrixAttr(tag, "data-theme"),
      label: matrixAttr(tag, "data-preview-label"),
      labelText: labelMatch === null ? undefined : decodeHtml(labelMatch[2] ?? ""),
    });
  }
  return cells;
}

export interface PreviewCoverage {
  readonly ok: boolean;
  readonly entries: number;
  readonly expectedEntries: number;
  readonly tonePairs: number;
  readonly expectedTonePairs: number;
  readonly controlHeights: number;
  readonly expectedControlHeights: number;
  readonly remaps: number;
  readonly expectedRemaps: number;
  readonly specimens: number;
  readonly expectedSpecimens: number;
  readonly painted: number;
  readonly expectedPainted: number;
  readonly unpainted: number;
  readonly expectedUnpainted: number;
  readonly reducedMotion: number;
  readonly expectedReducedMotion: number;
  readonly matrixCells: number;
  readonly expectedMatrixCells: number;
  readonly duplicateCells: readonly string[];
  readonly extraCells: readonly string[];
  readonly missing: readonly string[];
  readonly wrong: readonly { readonly entry: string; readonly page: string; readonly source: string }[];
}

/** Reads the page back and says what it covers. */
export function previewCoverage(html: string): PreviewCoverage {
  const names = tokenNames();
  const meanings = toneMeanings(names.semantic);
  const heights = names.semantic.filter((name) => name.startsWith("control-h-"));
  const remaps = Object.keys(opsSurface);

  const missing: string[] = [];
  const wrong: { entry: string; page: string; source: string }[] = [];
  const counts = {
    entries: 0,
    tonePairs: 0,
    controlHeights: 0,
    remaps: 0,
    specimens: 0,
    painted: 0,
    unpainted: 0,
    reducedMotion: 0,
    matrixCells: 0,
  };
  const exported = exportedComponents();
  const unpaintedFaces = Object.keys(UNPAINTED);

  const shared = names.primitive.filter(
    (name) => names.semantic.includes(name) || names.component.includes(name),
  );
  for (const name of shared) missing.push(`--${name} is declared by more than one layer; the page cannot tell them apart`);

  const sharedOpen = html.indexOf("<!-- theme:shared -->");
  const sharedClose = html.indexOf("<!-- /theme:shared -->");
  const sharedHtml =
    sharedOpen === -1 || sharedClose < sharedOpen ? "" : html.slice(sharedOpen, sharedClose);
  for (const [name, value] of Object.entries(reducedMotionDurations)) {
    if (sharedHtml.includes(`data-reduced-motion="${name}" data-value="${escapeHtml(value)}"`)) {
      counts.reducedMotion += 1;
    } else missing.push(`no reduced-motion entry for --${name} (${value})`);
  }
  for (const [name, reason] of Object.entries(UNPAINTED)) {
    if (sharedHtml.includes(`data-unpainted-face="${name}" data-reason="${escapeHtml(reason)}"`)) {
      counts.unpainted += 1;
    } else missing.push(`no unpainted-ledger entry for ${name} (${reason})`);
  }

  const expectedMatrix = CANONICAL_MATRIX_CELLS;
  const expectedMatrixById = new Map(expectedMatrix.map((cell) => [cell.id, cell]));
  const actualMatrix = readMatrixCells(html);
  const matrixSeen = new Map<string, number>();
  const duplicateCells: string[] = [];
  const extraCells: string[] = [];
  for (const actual of actualMatrix) {
    const id = actual.id;
    if (id.length === 0) {
      extraCells.push("<empty>");
      continue;
    }
    const seen = (matrixSeen.get(id) ?? 0) + 1;
    matrixSeen.set(id, seen);
    if (seen === 2) duplicateCells.push(id);
    const expectedCell = expectedMatrixById.get(id);
    if (expectedCell === undefined) {
      extraCells.push(id);
      continue;
    }
    if (
      actual.prototype !== expectedCell.prototype ||
      actual.planState !== expectedCell.planState ||
      actual.theme !== expectedCell.theme ||
      actual.label !== expectedCell.label ||
      actual.labelText !== expectedCell.label
    ) {
      wrong.push({
        entry: `preview matrix/${id}`,
        page: JSON.stringify({
          prototype: actual.prototype,
          planState: actual.planState,
          theme: actual.theme,
          label: actual.label,
          labelText: actual.labelText,
        }),
        source: JSON.stringify({
          prototype: expectedCell.prototype,
          planState: expectedCell.planState,
          theme: expectedCell.theme,
          label: expectedCell.label,
        }),
      });
      continue;
    }
    counts.matrixCells += 1;
  }
  for (const expectedCell of expectedMatrix) {
    if (!matrixSeen.has(expectedCell.id)) {
      missing.push(`preview matrix: no cell for ${expectedCell.id}`);
    }
  }
  const matrixAttrCount = (html.match(/\bdata-preview-cell=/g) ?? []).length;
  if (matrixAttrCount !== actualMatrix.length) {
    missing.push(
      `preview matrix: ${matrixAttrCount} cell attributes but ${actualMatrix.length} readable cell tags`,
    );
  }

  for (const theme of THEMES) {
    const section = sectionOf(html, theme);
    const entries = entryValues(section);
    const resolved = resolveTheme(theme);

    for (const layer of LAYERS) {
      for (const name of names[layer]) {
        const source = tokensOf(resolved[layer], name, `${theme} ${layer}`);
        const entry = `${theme} ${layer}/${name}`;
        const page = entries.get(name);
        const expected = specimenOf(name, source);
        if (page === undefined) missing.push(`${theme}: no entry for ${layer}/${name}`);
        else if (page.value !== source) wrong.push({ entry, page: page.value, source });
        else if (expected === undefined) {
          missing.push(`${entry} has no specimen family; add one to FAMILIES`);
        } else if (page.specimen !== expected.kind) {
          missing.push(`${entry} is shown as ${page.specimen}, but its family is ${expected.kind}`);
        } else counts.entries += 1;
      }
    }

    for (const meaning of meanings) {
      for (const strength of STRENGTHS) {
        if (section.includes(`data-tone="${meaning}" data-strength="${strength}"`)) counts.tonePairs += 1;
        else missing.push(`${theme}: no specimen for ${meaning} × ${strength}`);
      }
    }

    for (const name of heights) {
      if (section.includes(`data-control-height="${name}"`)) counts.controlHeights += 1;
      else missing.push(`${theme}: no specimen for --${name}`);
    }

    for (const name of remaps) {
      if (section.includes(`data-remap="${name}"`)) counts.remaps += 1;
      else missing.push(`${theme}: no operator-surface entry for --${name}`);
    }

    for (const name of Object.keys(SPECIMENS)) {
      if (section.includes(`data-primitive="${name}"`)) counts.specimens += 1;
      else missing.push(`${theme}: no primitive specimen for ${name}`);
    }

    const painted = paintedComponents(section);
    counts.painted += painted.length;
    for (const name of exported) {
      if (!painted.includes(name) && !(name in UNPAINTED)) {
        missing.push(`${theme}: ${name} neither paints its own slot nor is declared in UNPAINTED`);
      }
    }
    for (const name of unpaintedFaces) {
      if (!exported.includes(name)) {
        missing.push(`${theme}: UNPAINTED names ${name}, which the barrel does not export`);
      } else if (painted.includes(name)) {
        missing.push(`${theme}: UNPAINTED names ${name}, but the markup paints it`);
      }
    }
  }

  const expected = {
    entries: (names.primitive.length + names.semantic.length + names.component.length) * THEMES.length,
    tonePairs: meanings.length * STRENGTHS.length * THEMES.length,
    controlHeights: heights.length * THEMES.length,
    remaps: remaps.length * THEMES.length,
    specimens: Object.keys(SPECIMENS).length * THEMES.length,
    painted: (exported.length - unpaintedFaces.length) * THEMES.length,
    unpainted: unpaintedFaces.length,
    reducedMotion: Object.keys(reducedMotionDurations).length,
    matrixCells: expectedMatrix.length,
  };

  return {
    ok:
      missing.length === 0 &&
      wrong.length === 0 &&
      counts.entries === expected.entries &&
      counts.tonePairs === expected.tonePairs &&
      counts.controlHeights === expected.controlHeights &&
      counts.remaps === expected.remaps &&
      counts.specimens === expected.specimens &&
      counts.painted === expected.painted &&
      counts.unpainted === expected.unpainted &&
      counts.reducedMotion === expected.reducedMotion &&
      counts.matrixCells === expected.matrixCells &&
      duplicateCells.length === 0 &&
      extraCells.length === 0,
    entries: counts.entries,
    expectedEntries: expected.entries,
    tonePairs: counts.tonePairs,
    expectedTonePairs: expected.tonePairs,
    controlHeights: counts.controlHeights,
    expectedControlHeights: expected.controlHeights,
    remaps: counts.remaps,
    expectedRemaps: expected.remaps,
    specimens: counts.specimens,
    expectedSpecimens: expected.specimens,
    painted: counts.painted,
    expectedPainted: expected.painted,
    unpainted: counts.unpainted,
    expectedUnpainted: expected.unpainted,
    reducedMotion: counts.reducedMotion,
    expectedReducedMotion: expected.reducedMotion,
    matrixCells: counts.matrixCells,
    expectedMatrixCells: expected.matrixCells,
    duplicateCells,
    extraCells,
    missing,
    wrong,
  };
}

if (import.meta.main) {
  const html = buildPreview();
  const coverage = previewCoverage(html);
  const label = path.relative(ROOT, OUT_PATH);

  if (!coverage.ok) {
    for (const entry of coverage.missing) console.error(`  missing  ${entry}`);
    for (const entry of coverage.wrong) {
      console.error(`  stale    ${entry.entry}`);
      console.error(`           page:   ${JSON.stringify(entry.page)}`);
      console.error(`           source: ${JSON.stringify(entry.source)}`);
    }
    for (const entry of coverage.duplicateCells) console.error(`  duplicate preview cell  ${entry}`);
    for (const entry of coverage.extraCells) console.error(`  extra preview cell      ${entry}`);
    console.error(
      `design-preview: ${coverage.missing.length} missing, ${coverage.wrong.length} stale, ` +
        `${coverage.duplicateCells.length} duplicate cells, ${coverage.extraCells.length} extra cells ` +
        `(${coverage.entries}/${coverage.expectedEntries} token entries, ` +
        `${coverage.tonePairs}/${coverage.expectedTonePairs} tone × strength, ` +
        `${coverage.controlHeights}/${coverage.expectedControlHeights} control heights, ` +
        `${coverage.remaps}/${coverage.expectedRemaps} operator-surface remaps, ` +
        `${coverage.specimens}/${coverage.expectedSpecimens} component specimens, ` +
        `${coverage.painted}/${coverage.expectedPainted} painted component exports, ` +
        `${coverage.unpainted}/${coverage.expectedUnpainted} declared unpainted, ` +
        `${coverage.matrixCells}/${coverage.expectedMatrixCells} preview matrix cells)`,
    );
    console.error("The page is derived from the source: a gap here is a gap in this generator.");
    process.exit(1);
  }

  console.log(
    `design-preview: ${coverage.entries} token entries across ${THEMES.length} themes, ` +
      `${coverage.tonePairs} tone × strength, ${coverage.controlHeights} control heights, ` +
      `${coverage.remaps} operator-surface remaps, ` +
      `${coverage.specimens} component specimens ` +
      `(${coverage.painted} painted exports, ${coverage.unpainted} portal/context-bound and listed), ` +
      `${coverage.matrixCells}/${coverage.expectedMatrixCells} preview matrix cells`,
  );

  if (!process.argv.includes("--check")) {
    mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, html);
    console.log(`${label} written`);
  }
}
