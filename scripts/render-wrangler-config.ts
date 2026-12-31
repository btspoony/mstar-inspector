#!/usr/bin/env bun
/**
 * Render the tracked `wrangler.jsonc` placeholder template into a concrete
 * Wrangler config from environment variables. Wrangler resolves `main`,
 * `assets`, `migrations_dir`, Dockerfile and build_context relative to the
 * `--config` file's directory, so the output MUST stay at the repository root.
 *
 * Usage:
 *   bun scripts/render-wrangler-config.ts [--env staging|production|all] [--out <path>]
 *   (`--env` defaults to `staging`; `--out` defaults to `wrangler.local.jsonc`)
 *
 * Env inputs:
 *   STAGING_KV_ID, STAGING_D1_ID
 *   PROD_KV_ID, PROD_D1_ID, PROD_ROUTE_HOST, PROD_ZONE_NAME
 *
 * Template subset: JSON plus `//` line comments and block comments.
 * Trailing commas, single quotes and unquoted keys are NOT supported;
 * unterminated strings or block comments fail closed.
 * `--out` must resolve to a file directly in the repository root (not a
 * subdirectory) because Wrangler resolves `main`, `assets`, migrations and
 * container paths relative to the config file's directory.
 *
 * Fail-closed: missing/blank/whitespace/placeholder values and malformed
 * shapes abort before any file is written, and values are never printed.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { stripJsonComments } from "./check-image-inputs";

export { stripJsonComments };

type Mode = "staging" | "production" | "all";
type EnvKey =
  | "STAGING_KV_ID"
  | "STAGING_D1_ID"
  | "PROD_KV_ID"
  | "PROD_D1_ID"
  | "PROD_ROUTE_HOST"
  | "PROD_ZONE_NAME";
type JsonObject = Record<string, unknown>;

const REPO_ROOT = resolve(import.meta.dir, "..");
const TEMPLATE_PATH = join(REPO_ROOT, "wrangler.jsonc");
const DEFAULT_OUT = "wrangler.local.jsonc";

const PLACEHOLDER_FOR: Record<EnvKey, string> = {
  STAGING_KV_ID: "__STAGING_KV_ID__",
  STAGING_D1_ID: "__STAGING_D1_ID__",
  PROD_KV_ID: "__PROD_KV_ID__",
  PROD_D1_ID: "__PROD_D1_ID__",
  PROD_ROUTE_HOST: "__PROD_ROUTE_HOST__",
  PROD_ZONE_NAME: "__PROD_ZONE_NAME__",
};

const REQUIRED: Record<Mode, readonly EnvKey[]> = {
  staging: ["STAGING_KV_ID", "STAGING_D1_ID"],
  production: ["PROD_KV_ID", "PROD_D1_ID", "PROD_ROUTE_HOST", "PROD_ZONE_NAME"],
  all: [
    "STAGING_KV_ID",
    "STAGING_D1_ID",
    "PROD_KV_ID",
    "PROD_D1_ID",
    "PROD_ROUTE_HOST",
    "PROD_ZONE_NAME",
  ],
};

const KV_RE = /^[0-9a-fA-F]{32}$/;
const D1_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HOST_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const PLACEHOLDER_RE = /^__[A-Z0-9_]+__$/;

function fail(message: string): never {
  throw new Error(message);
}

function readValue(name: EnvKey, env: NodeJS.ProcessEnv): string {
  const value = env[name];
  if (value === undefined) fail(`${name} is required`);
  if (value.trim() === "") fail(`${name} must not be empty`);
  if (/\s/.test(value)) fail(`${name} must not contain whitespace`);
  if (PLACEHOLDER_RE.test(value)) fail(`${name} must not be a template placeholder`);
  if (name === "STAGING_KV_ID" || name === "PROD_KV_ID") {
    if (!KV_RE.test(value)) fail(`${name} must be 32 hexadecimal characters`);
  } else if (name === "STAGING_D1_ID" || name === "PROD_D1_ID") {
    if (!D1_RE.test(value)) fail(`${name} must be a D1 UUID (8-4-4-4-12 hex)`);
  } else if (!HOST_RE.test(value)) {
    fail(`${name} must be a bare hostname/zone (no scheme, path or whitespace)`);
  }
  return value;
}

function substitute(value: unknown, replacements: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const [token, replacement] of replacements) out = out.split(token).join(replacement);
    return out;
  }
  if (Array.isArray(value)) return value.map((entry) => substitute(entry, replacements));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject).map(([key, child]) => [
        key,
        substitute(child, replacements),
      ]),
    );
  }
  return value;
}

function assertStrictJsonc(text: string): void {
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inString) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && text.charAt(i + 1) === "/") {
      while (i < text.length && text.charAt(i) !== "\n") i++;
      continue;
    }
    if (ch === "/" && text.charAt(i + 1) === "*") {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text.charAt(i) === "*" && text.charAt(i + 1) === "/") {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) fail("JSONC block comment is unterminated");
      continue;
    }
  }
  if (inString) fail("JSONC string is unterminated");
}

function resolveOutPath(out: string): string {
  const target = resolve(process.cwd(), out);
  if (dirname(target) !== REPO_ROOT) {
    fail("--out must be a file directly in the repository root, not a subdirectory or outside path");
  }
  return target;
}

export function renderConfig(mode: Mode, source: string, env: NodeJS.ProcessEnv = process.env): string {
  const required = REQUIRED[mode];
  const replacements = new Map<string, string>();
  for (const name of required) {
    const value = readValue(name, env);
    replacements.set(PLACEHOLDER_FOR[name], value);
  }

  assertStrictJsonc(source);
  const parsed = JSON.parse(stripJsonComments(source)) as JsonObject;
  if (mode === "staging") {
    delete parsed.env;
  } else if (mode === "production") {
    // The production environment restates both bindings; the top-level
    // staging identifiers would otherwise carry unresolved placeholders.
    delete parsed.kv_namespaces;
    delete parsed.d1_databases;
  }

  const rendered = substitute(parsed, replacements);
  const output = `${JSON.stringify(rendered, null, 2)}\n`;
  for (const token of Object.values(PLACEHOLDER_FOR)) {
    if (output.includes(token)) fail(`rendered config still contains ${token}`);
  }
  return output;
}

function parseArgs(argv: string[]): { mode: Mode; out: string } {
  let mode = "staging";
  let out = DEFAULT_OUT;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--env") {
      mode = argv[++index] ?? "";
    } else if (arg.startsWith("--env=")) {
      mode = arg.slice("--env=".length);
    } else if (arg === "--out") {
      out = argv[++index] ?? "";
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/render-wrangler-config.ts [--env staging|production|all] [--out <path>]",
      );
      process.exit(0);
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  if (mode !== "staging" && mode !== "production" && mode !== "all") {
    fail("--env must be staging, production or all");
  }
  const validMode: Mode = mode;
  if (out.trim() === "") fail("--out requires a path");
  return { mode: validMode, out };
}

if (import.meta.main) {
  try {
    const { mode, out } = parseArgs(process.argv.slice(2));
    const rendered = renderConfig(mode, readFileSync(TEMPLATE_PATH, "utf8"), process.env);
    const target = resolveOutPath(out);
    writeFileSync(target, rendered, { mode: 0o600 });
    chmodSync(target, 0o600);
    console.log(`Rendered ${mode} wrangler config at ${out}`);
  } catch (error) {
    console.error(`render-wrangler-config: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
