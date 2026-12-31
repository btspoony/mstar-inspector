#!/usr/bin/env bun
/**
 * why: check-runtime-surfaces.ts — refuse a runtime setting or Admin route that
 * exists in code but not on its documented / API / SPA surfaces.
 *
 * AGENTS.md § Configuration surfaces: a live `review_runtime_settings` key needs
 * the store row, the reader/writer, the Admin API, the Admin SPA control and
 * `docs/runtime-configuration.md` in one change; `ADMIN_ROUTES` needs the route
 * table, the operator-admin-surface spec and an Admin SPA consumer (or an
 * explicit API-only entry). Hand-maintained copies drift silently until an
 * operator cannot find the control.
 *
 * Usage:
 *   bun scripts/check-runtime-surfaces.ts [--root <dir>]   (default: cwd)
 *
 * Surfaces checked structurally, never by prose regex:
 *
 * - runtime keys are the exported `*_KEY` constants and the `key:` entries of
 *   `RECONCILE_RULES` / `SWEEP_RULES` (store + contracts). Each must appear in
 *   `docs/runtime-configuration.md`, be reachable through an Admin API handler
 *   function (`src/admin/index.ts` calls a store function bound to that key or
 *   its reconcile/sweep group), and every top-level group returned by
 *   `GET /_internal_admin/api/runtime` must be referenced under
 *   `src/spa/admin/`. Reconcile/sweep fields are rendered dynamically from the
 *   contracts, so `RuntimePage.tsx` must import `RECONCILE_FIELDS` /
 *   `SWEEP_FIELDS` when those groups exist.
 * - Admin routes are the literal `ADMIN_ROUTES` entries (`src/admin/index.ts`).
 *   Every `/api/*` route must be documented in
 *   `docs/specs/architecture/operator-admin-surface.md` as `METHOD path` (the
 *   `/_internal_admin` prefix is optional) and consumed by the Admin SPA client
 *   (`src/spa/admin/api.ts`), except the tiny API-only allowlist below.
 * - Admin pages are the `ADMIN_PAGES` ids (`src/spa/admin/pages.ts`); each must
 *   be documented by its console path `/_internal_admin/<id>` or its page file
 *   `src/spa/admin/<Component>.tsx`.
 *
 * `API_ONLY_ADMIN_ROUTES` is the complete exception list, not a growing bucket:
 * Top-Up Packs CRUD is deliberately API / Signed-Ops-only (owner decision
 * OD-003; `operator-admin-surface.md` § 3.12) and has no console screen.
 *
 * Read-only, Bun built-ins only. Fails closed: a missing required source or doc
 * is reported, never skipped. Exits 0 clean; exits 1 printing sorted failures.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const RUNTIME_STORE = "src/dashboard/runtime-config-store.ts";
const RECONCILE_CONTRACT = "src/contracts/reconcile-settings.ts";
const SWEEP_CONTRACT = "src/contracts/sweep-settings.ts";
const ADMIN_INDEX = "src/admin/index.ts";
const ADMIN_PAGES_SOURCE = "src/spa/admin/pages.ts";
const ADMIN_MAIN = "src/spa/admin/main.tsx";
const ADMIN_API = "src/spa/admin/api.ts";
const ADMIN_RUNTIME_PAGE = "src/spa/admin/RuntimePage.tsx";
const ADMIN_DOC = "docs/specs/architecture/operator-admin-surface.md";
const RUNTIME_DOC = "docs/runtime-configuration.md";

/** The complete API-only allowlist: Top-Up Packs CRUD (OD-003). */
export const API_ONLY_ADMIN_ROUTES: readonly string[] = [
  "GET /api/topup-packs",
  "POST /api/topup-packs",
  "PATCH /api/topup-packs/:id",
];

export interface SurfaceFailure {
  surface: string;
  subject: string;
  detail: string;
}

function readText(root: string, rel: string, failures: SurfaceFailure[]): string | null {
  try {
    return readFileSync(join(root, rel), "utf8");
  } catch {
    failures.push({ surface: rel, subject: rel, detail: "missing or unreadable required file" });
    return null;
  }
}

function walkFiles(root: string, rel: string, extensions: readonly string[]): string[] {
  const dir = join(root, rel);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walkFiles(root, child, extensions));
    else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) files.push(child);
  }
  return files;
}

type RuntimeKey = { key: string; constant: string | null; group: "reconcile" | "sweep" | null };

function extractRuntimeKeys(
  store: string | null,
  reconcileContract: string | null,
  sweepContract: string | null,
): RuntimeKey[] {
  const found = new Map<string, RuntimeKey>();
  const add = (key: string, constant: string | null, group: RuntimeKey["group"]): void => {
    const existing = found.get(key);
    if (existing === undefined) {
      found.set(key, { key, constant, group });
      return;
    }
    if (existing.constant === null && constant !== null) existing.constant = constant;
    if (existing.group === null && group !== null) existing.group = group;
  };
  for (const text of [store, reconcileContract, sweepContract]) {
    if (text === null) continue;
    for (const match of text.matchAll(/export const ([A-Z0-9_]+_KEY) =\s*\n?\s*"([^"]+)"/g)) {
      add(match[2]!, match[1]!, null);
    }
  }
  if (reconcileContract !== null) {
    for (const match of reconcileContract.matchAll(/key:\s*"([^"]+)"/g)) {
      add(match[1]!, null, "reconcile");
    }
  }
  for (const text of [store, sweepContract]) {
    if (text === null) continue;
    for (const match of text.matchAll(/key:\s*"([^"]+)"/g)) {
      add(match[1]!, null, "sweep");
    }
  }
  return [...found.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Split the store into top-level declaration chunks and return the exported
 * functions' text. A chunk runs from its declaration line to the next top-level
 * declaration; that is enough to associate a key constant with the exported
 * reader/writer functions that name it without parsing TypeScript.
 */
function exportedFunctions(source: string): Array<{ name: string; text: string }> {
  const lines = source.split("\n");
  const starts: Array<{ index: number; name: string | null }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fn = /^(export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/.exec(line);
    if (fn !== null) {
      starts.push({ index: i, name: fn[1] !== undefined ? fn[2]! : null });
      continue;
    }
    if (/^(?:export\s+)?(?:const|let|type|interface|class)\s+/.test(line)) {
      starts.push({ index: i, name: null });
    }
  }
  const functions: Array<{ name: string; text: string }> = [];
  for (let s = 0; s < starts.length; s += 1) {
    const start = starts[s]!;
    if (start.name === null) continue;
    const end = s + 1 < starts.length ? starts[s + 1]!.index : lines.length;
    functions.push({ name: start.name, text: lines.slice(start.index, end).join("\n") });
  }
  return functions;
}

function adminApiCovers(functions: Array<{ name: string; text: string }>, admin: string, entry: RuntimeKey): boolean {
  const needles: string[] = [];
  if (entry.constant !== null) needles.push(entry.constant);
  if (entry.group === "reconcile") needles.push("RECONCILE_RULES", "RECONCILE_FIELDS");
  if (entry.group === "sweep") needles.push("SWEEP_RULES", "SWEEP_FIELDS");
  const bound = functions.filter((fn) =>
    needles.some((needle) => new RegExp(`\\b${needle}\\b`).test(fn.text)),
  );
  return bound.some((fn) => new RegExp(`\\b${fn.name}\\b`).test(admin));
}

/** Top-level keys of the object literal passed to the last `c.json(` in readRuntime. */
function runtimeResponseGroups(admin: string): string[] {
  const fn = /(?:export\s+)?async\s+function\s+readRuntime\b/.exec(admin);
  if (fn === null) return [];
  const tail = admin.slice(fn.index);
  const nextExport = tail.slice(1).search(/\nexport\s|^function\s|\nasync\s+function\s/m);
  const body = nextExport === -1 ? tail : tail.slice(0, nextExport + 1);
  const jsonAt = body.lastIndexOf("c.json(");
  if (jsonAt === -1) return [];
  const open = body.indexOf("{", jsonAt);
  if (open === -1) return [];
  return objectTopLevelKeys(body, open);
}

function objectTopLevelKeys(source: string, open: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  let i = open;
  let expectingKey = false;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === quote) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i = source.indexOf("\n", i);
      if (i === -1) break;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      if (depth === 1) expectingKey = true;
      i += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 1) {
      if (ch === ",") {
        expectingKey = true;
        i += 1;
        continue;
      }
      if (expectingKey && /[A-Za-z_$]/.test(ch)) {
        const start = i;
        while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
        const name = source.slice(start, i);
        let j = i;
        while (j < source.length && /\s/.test(source[j]!)) j += 1;
        if (source[j] === ":") {
          keys.push(name);
          expectingKey = false;
          i = j + 1;
          continue;
        }
        expectingKey = false;
        continue;
      }
      if (ch === ".") {
        while (i < source.length && source[i] !== "," && source[i] !== "}") i += 1;
        continue;
      }
    }
    i += 1;
  }
  return keys;
}

interface AdminRoute {
  method: string;
  path: string;
}

function extractAdminRoutes(admin: string): AdminRoute[] {
  const routes: AdminRoute[] = [];
  for (const match of admin.matchAll(/\{\s*method:\s*"(get|post|patch|delete)",\s*path:\s*"([^"]+)",\s*handler:/g)) {
    routes.push({ method: match[1]!.toUpperCase(), path: match[2]! });
  }
  return routes;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function routeDocumented(doc: string, route: AdminRoute): boolean {
  const re = new RegExp(
    `\\b${route.method}\\s+\`?(?:/_internal_admin)?${escapeRegExp(route.path)}(?![A-Za-z0-9_:/\\-])`,
  );
  return re.test(doc);
}

function routeConsumedBySpa(api: string, route: AdminRoute): boolean {
  const relativePath = route.path.replace(/^\/api/, "");
  const param = "(?:\\$\\{[^}]*\\}|[^/`\"$\\s]+)";
  const pattern = escapeRegExp(relativePath).replace(/:([A-Za-z0-9_]+)/g, param);
  if (route.method === "GET") {
    const re = new RegExp(`fetchJson\\(\\s*\`\\$\\{BASE\\}${pattern}(?![A-Za-z0-9_:/\\-])`);
    return re.test(api);
  }
  const re = new RegExp("write\\(\\s*\"" + route.method + "\",\\s*[`\"]" + pattern + "(?![A-Za-z0-9_:/\\-])");
  return re.test(api);
}

function extractAdminPages(pagesSource: string): string[] {
  const ids: string[] = [];
  for (const match of pagesSource.matchAll(/id:\s*"([^"]+)"/g)) ids.push(match[1]!);
  return ids;
}

function pageComponents(mainSource: string): Map<string, string> {
  const map = new Map<string, string>();
  const block = /const\s+SCREENS[^=]*=\s*\{([\s\S]*?)\};/.exec(mainSource);
  if (block === null) return map;
  for (const match of block[1]!.matchAll(/(?:"([^"]+)"|([A-Za-z0-9_-]+)):\s*([A-Za-z0-9_]+)/g)) {
    const id = match[1] ?? match[2];
    if (id !== undefined) map.set(id, match[3]!);
  }
  return map;
}

function adminSpaText(root: string): string {
  let text = "";
  for (const file of walkFiles(root, "src/spa/admin", [".ts", ".tsx"])) {
    try {
      text += `\n${readFileSync(join(root, file), "utf8")}`;
    } catch {
      // A missing page file is reported through the page/component checks.
    }
  }
  return text;
}

export function checkRuntimeSurfaces(root: string): SurfaceFailure[] {
  const failures: SurfaceFailure[] = [];
  const store = readText(root, RUNTIME_STORE, failures);
  const reconcileContract = readText(root, RECONCILE_CONTRACT, failures);
  const sweepContract = readText(root, SWEEP_CONTRACT, failures);
  const admin = readText(root, ADMIN_INDEX, failures);
  const adminDoc = readText(root, ADMIN_DOC, failures);
  const runtimeDoc = readText(root, RUNTIME_DOC, failures);
  const pagesSource = readText(root, ADMIN_PAGES_SOURCE, failures);
  const adminMain = readText(root, ADMIN_MAIN, failures);
  const adminApi = readText(root, ADMIN_API, failures);
  const runtimePage = readText(root, ADMIN_RUNTIME_PAGE, failures);
  if (failures.length > 0) return failures;

  const keys = extractRuntimeKeys(store, reconcileContract, sweepContract);
  const functions = exportedFunctions(store ?? "");
  const spaText = adminSpaText(root);
  const routeTable = extractAdminRoutes(admin ?? "");
  const pages = extractAdminPages(pagesSource ?? "");
  const screens = pageComponents(adminMain ?? "");

  for (const entry of keys) {
    if (!(runtimeDoc ?? "").includes(`\`${entry.key}\``)) {
      failures.push({
        surface: "runtime-doc",
        subject: entry.key,
        detail: `missing from ${RUNTIME_DOC}`,
      });
    }
    if (!adminApiCovers(functions, admin ?? "", entry)) {
      failures.push({
        surface: "admin-api",
        subject: entry.key,
        detail: `no ${ADMIN_INDEX} handler reaches a store reader/writer for this key`,
      });
    }
  }

  for (const group of runtimeResponseGroups(admin ?? "")) {
    if (!new RegExp(`\\b${escapeRegExp(group)}\\b`).test(spaText)) {
      failures.push({
        surface: "admin-spa",
        subject: `GET /api/runtime.${group}`,
        detail: `runtime group is not referenced under src/spa/admin/`,
      });
    }
  }
  if (keys.some((entry) => entry.group === "reconcile") && !/\bRECONCILE_FIELDS\b/.test(runtimePage ?? "")) {
    failures.push({
      surface: "admin-spa",
      subject: "runtime group reconcile",
      detail: `${ADMIN_RUNTIME_PAGE} does not render RECONCILE_FIELDS`,
    });
  }
  if (keys.some((entry) => entry.group === "sweep") && !/\bSWEEP_FIELDS\b/.test(runtimePage ?? "")) {
    failures.push({
      surface: "admin-spa",
      subject: "runtime group sweep",
      detail: `${ADMIN_RUNTIME_PAGE} does not render SWEEP_FIELDS`,
    });
  }

  const allowlist = new Set(API_ONLY_ADMIN_ROUTES);
  for (const route of routeTable) {
    if (route.path === "/") continue;
    const label = `${route.method} ${route.path}`;
    if (!routeDocumented(adminDoc ?? "", route)) {
      failures.push({
        surface: "admin-doc",
        subject: label,
        detail: `missing from ${ADMIN_DOC}`,
      });
    }
    if (!allowlist.has(label) && !routeConsumedBySpa(adminApi ?? "", route)) {
      failures.push({
        surface: "admin-spa",
        subject: label,
        detail: `no Admin SPA client call in ${ADMIN_API} and not in API_ONLY_ADMIN_ROUTES`,
      });
    }
  }

  for (const page of pages) {
    const component = screens.get(page);
    const documented =
      (adminDoc ?? "").includes(`/_internal_admin/${page}`) ||
      (component !== undefined && (adminDoc ?? "").includes(`src/spa/admin/${component}.tsx`));
    if (!documented) {
      failures.push({
        surface: "admin-page",
        subject: `/_internal_admin/${page}`,
        detail: `missing from ${ADMIN_DOC} (path or src/spa/admin/${component ?? "?"}.tsx)`,
      });
    }
  }

  return failures.sort(
    (a, b) =>
      a.surface.localeCompare(b.surface) ||
      a.subject.localeCompare(b.subject) ||
      a.detail.localeCompare(b.detail),
  );
}

function format(failure: SurfaceFailure): string {
  return `${failure.surface}  ${failure.subject}  ${failure.detail}`;
}

function main(argv: string[]): number {
  const flag = argv.indexOf("--root");
  if (flag !== -1 && argv[flag + 1] === undefined) {
    console.error("--root requires a directory");
    return 1;
  }
  const root = resolve(flag === -1 ? process.cwd() : argv[flag + 1]!);
  let stat;
  try {
    stat = statSync(root);
  } catch {
    console.error(`root is unreadable: ${root}`);
    return 1;
  }
  if (!stat.isDirectory()) {
    console.error(`root is not a directory: ${root}`);
    return 1;
  }
  const failures = checkRuntimeSurfaces(root);
  if (failures.length === 0) {
    console.log(`runtime surfaces ok (${relative(root, root) || "."})`);
    return 0;
  }
  for (const failure of failures) console.log(format(failure));
  return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
