#!/usr/bin/env bun
/**
 * Generate or check this repository's private copy of the shared billing wire
 * fixture.
 *
 * The copy exists so offline tests never need a sibling checkout. Parity with
 * Inspector's shared fixture has to be provable on demand, which this script
 * does by taking the shared path explicitly:
 *
 *   bun scripts/billing-wire-fixture.ts --check   ../mstar-inspector/tests/fixtures/billing-wire/request-response.json
 *   bun scripts/billing-wire-fixture.ts --write   ../mstar-inspector/tests/fixtures/billing-wire/request-response.json
 *
 * The comparison is semantic, never byte-level: key order and whitespace are
 * irrelevant, and only the documented vectors are compared. The semantic view
 * is pinned by a tracked SHA-256 digest so a local edit cannot silently
 * redefine what "parity" means:
 *
 *   tests/fixtures/billing-wire/semantic-vector.json
 *
 * `--check` also verifies the local copy against that pin; `--write`
 * regenerates both the local copy and the pin from the shared fixture.
 * Exit codes: 0 match/applied, 1 drift or refusal, 2 usage error.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const LOCAL_PATH = join(import.meta.dir, "../tests/fixtures/billing-wire/request-response.json");
const PIN_PATH = join(import.meta.dir, "../tests/fixtures/billing-wire/semantic-vector.json");

export type WireFixture = {
  description: string;
  catalogRequest: {
    method: string;
    path: string;
    headers: Record<string, string>;
    rawBody: string;
  };
  signature: {
    algorithm: string;
    encoding: string;
    secret: string;
    timestamp: string;
    rawBodyBytes: number;
    signedInput: string;
    expectedSignature: string;
  };
  catalogResponse: {
    status: number;
    contentType: string;
    cacheControl: string;
    body: {
      ok: boolean;
      generatedAt: string;
      applied: number;
      unchanged: number;
      ignored: readonly unknown[];
      catalogVersions: Record<string, string>;
    };
  };
  handoffRequest: {
    method: string;
    path: string;
    contentType: string;
    payload: string;
    signature: string;
    formBody: string;
    payloadJson: Record<string, unknown>;
  };
  handoffResponse: {
    status: number;
    location: string;
  };
};

function sortedDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedDeep);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = sortedDeep(source[key]);
    return sorted;
  }
  return value;
}

/** The only fields the repositories must agree on. */
export function semanticView(fixture: WireFixture) {
  return {
    algorithm: fixture.signature.algorithm,
    encoding: fixture.signature.encoding,
    secret: fixture.signature.secret,
    timestamp: fixture.signature.timestamp,
    rawBodyBytes: fixture.signature.rawBodyBytes,
    signedInput: fixture.signature.signedInput,
    expectedSignature: fixture.signature.expectedSignature,
    catalogRequest: {
      method: fixture.catalogRequest.method,
      path: fixture.catalogRequest.path,
      rawBody: fixture.catalogRequest.rawBody,
      contentTypeHeader: fixture.catalogRequest.headers["content-type"],
      timestampHeader: fixture.catalogRequest.headers["x-billing-timestamp"],
      signatureHeader: fixture.catalogRequest.headers["x-billing-signature"],
    },
    catalogResponse: {
      status: fixture.catalogResponse.status,
      contentType: fixture.catalogResponse.contentType,
      cacheControl: fixture.catalogResponse.cacheControl,
      body: sortedDeep(fixture.catalogResponse.body),
    },
    handoffRequest: {
      method: fixture.handoffRequest.method,
      path: fixture.handoffRequest.path,
      contentType: fixture.handoffRequest.contentType,
      payload: fixture.handoffRequest.payload,
      signature: fixture.handoffRequest.signature,
      formBody: fixture.handoffRequest.formBody,
      payloadJson: sortedDeep(fixture.handoffRequest.payloadJson),
    },
    handoffResponse: fixture.handoffResponse,
  };
}

/** The tracked pin's digest over the semantic view. */
export function semanticDigest(fixture: WireFixture): string {
  return createHash("sha256").update(JSON.stringify(semanticView(fixture))).digest("hex");
}

export const SEMANTIC_PIN_SCOPE: readonly string[] = [
  "signature.algorithm",
  "signature.encoding",
  "signature.secret",
  "signature.timestamp",
  "signature.rawBodyBytes",
  "signature.signedInput",
  "signature.expectedSignature",
  "catalogRequest.method",
  "catalogRequest.path",
  "catalogRequest.headers.content-type",
  "catalogRequest.headers.x-billing-timestamp",
  "catalogRequest.headers.x-billing-signature",
  "catalogRequest.rawBody",
  "catalogResponse.status",
  "catalogResponse.contentType",
  "catalogResponse.cacheControl",
  "catalogResponse.body",
  "handoffRequest.method",
  "handoffRequest.path",
  "handoffRequest.contentType",
  "handoffRequest.payload",
  "handoffRequest.signature",
  "handoffRequest.formBody",
  "handoffRequest.payloadJson",
  "handoffResponse.status",
  "handoffResponse.location",
];

type SemanticPin = {
  algorithm: "sha256";
  scope: readonly string[];
  semanticDigest: string;
};

async function loadPin(): Promise<SemanticPin> {
  return JSON.parse(await readFile(PIN_PATH, "utf8")) as SemanticPin;
}

async function writePin(fixture: WireFixture): Promise<void> {
  const pin: SemanticPin = {
    algorithm: "sha256",
    scope: SEMANTIC_PIN_SCOPE,
    semanticDigest: semanticDigest(fixture),
  };
  await writeFile(PIN_PATH, `${JSON.stringify(pin, null, 2)}\n`, "utf8");
}

async function load(path: string, label: string): Promise<WireFixture> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as WireFixture;
  } catch (error) {
    throw new Error(`${label} could not be read as JSON: ${(error as Error).message}`);
  }
}

function usage(): string {
  return [
    "usage: bun scripts/billing-wire-fixture.ts --check|--write <other-copy.json>",
    "",
    "--check  compare the given fixture with the local copy and its semantic pin",
    "--write  regenerate the local copy and pin from the given fixture",
  ].join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  const [mode, sharedPath, ...rest] = argv;
  if ((mode !== "--check" && mode !== "--write") || sharedPath === undefined || rest.length > 0) {
    console.error(usage());
    return 2;
  }

  let shared: WireFixture;
  try {
    shared = await load(resolve(sharedPath), `shared fixture ${sharedPath}`);
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }

  if (mode === "--write") {
    await writeFile(LOCAL_PATH, `${JSON.stringify(shared, null, 2)}\n`, "utf8");
    await writePin(shared);
    console.log(`wrote ${LOCAL_PATH} and its semantic pin from ${sharedPath}`);
    return 0;
  }

  const local = await load(LOCAL_PATH, "local fixture");
  let pin: SemanticPin;
  try {
    pin = await loadPin();
  } catch (error) {
    console.error(`semantic pin could not be read: ${(error as Error).message}`);
    console.error("run with --write to regenerate the local copy and its pin");
    return 1;
  }

  const localDigest = semanticDigest(local);
  if (pin.algorithm !== "sha256" || pin.semanticDigest !== localDigest) {
    console.error(
      `pinned semantic digest mismatch: ${PIN_PATH} pins ${pin.semanticDigest}, local copy is ${localDigest}`,
    );
    console.error("run with --write to regenerate the local copy and its pin");
    return 1;
  }

  const expected = JSON.stringify(semanticView(shared));
  const actual = JSON.stringify(semanticView(local));
  if (expected === actual) {
    console.log(`wire fixture parity ok: ${LOCAL_PATH} (sha256 ${localDigest})`);
    return 0;
  }
  console.error(`wire fixture drift: ${LOCAL_PATH} no longer matches ${sharedPath}`);
  console.error("run with --write to regenerate it from the given fixture");
  return 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
