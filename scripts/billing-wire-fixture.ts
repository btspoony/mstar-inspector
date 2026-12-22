#!/usr/bin/env bun
/**
 * Render or check this repository's copy of the shared billing wire fixture.
 *
 * The tracked fixture and its semantic pin are rendered from the shared wire
 * schemas, builders and production signer over synthetic vectors:
 *
 *   bun scripts/billing-wire-fixture.ts --write
 *   bun scripts/billing-wire-fixture.ts --check
 *   bun scripts/billing-wire-fixture.ts --check <other-copy.json>
 *
 * `--check` re-renders offline, compares the tracked fixture byte-for-byte,
 * and verifies the pin over the semantic view. With a path it also compares
 * the semantic view with that external copy. Exit codes: 0 ok, 1 drift or
 * refusal, 2 usage.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  BillingCatalogRequestSchema,
  BillingCatalogResponseSchema,
  BillingEventEnvelopeSchema,
  BillingEventReceiptSchema,
  BillingHandoffFormSchema,
  BillingHandoffPayloadSchema,
  BillingHandoffRedirectSchema,
  billingCatalogResponseBody,
  bodyOf,
  buildBillingHandoffPayload,
  statusOf,
  type BillingCatalogResponse,
  type BillingEventReceipt,
  type BillingHandoffPayload,
} from "../src/contracts/billing-wire";
import {
  encodeBillingHandoffPayload,
  signBillingHandoffPayload,
  signBillingRequest,
} from "../src/worker/billing-gateway";
import type { BillingEventOutcome } from "../src/store/billing-events";

const DEFAULT_FIXTURE_PATH = join(
  import.meta.dir,
  "../tests/fixtures/billing-wire/request-response.json",
);
const DEFAULT_PIN_PATH = join(import.meta.dir, "../tests/fixtures/billing-wire/semantic-vector.json");

const SECRET = "synthetic-billing-gateway-secret-0001";
const TIMESTAMP = "1796083200";
const GENERATED_AT = "2026-12-01T00:00:00.000Z";
const PRO_CATALOG_VERSION = `pro:${GENERATED_AT}`;

const CATALOG_REQUEST = {
  version: 1,
  generatedAt: GENERATED_AT,
  plans: [
    {
      planId: "pro",
      sku: "pro_monthly",
      priceCents: 2000,
      currency: "USD",
      billingPeriod: "month",
      active: true,
    },
    {
      planId: "scale",
      sku: "scale_monthly",
      priceCents: 9000,
      currency: "USD",
      billingPeriod: "month",
      active: true,
    },
  ],
  packs: [
    {
      packId: "topup_100",
      sku: "topup_100",
      priceCents: 1000,
      currency: "USD",
      billingPeriod: "one_time",
      active: true,
    },
  ],
};

const EVENT = {
  version: 2,
  source: "gateway",
  sourceEventId: "evt-1",
  workspaceId: "ws_1",
  sequence: 1,
  type: "subscription.started",
  occurredAt: GENERATED_AT,
  effectiveAt: GENERATED_AT,
  payload: {
    subscriptionRef: "sub_1",
    planId: "pro",
    periodStart: GENERATED_AT,
    periodEnd: "2027-01-01T00:00:00.000Z",
    catalogVersionId: PRO_CATALOG_VERSION,
  },
} as const;

const HANDOFF = {
  workspaceId: "ws_1",
  returnUrl: "https://inspector.test/dashboard/ws_ref/settings",
  iat: 1800000000,
  exp: 1800000300,
} as const;

const HANDOFF_INTENT_KEY = "8f14e45f-ceea-467f-a7ba-2d1c6d2c0a11";

function handoffCommandId(kind: BillingHandoffPayload["kind"]): string {
  return `${HANDOFF.workspaceId}:${kind}:${HANDOFF_INTENT_KEY}`;
}

const RECEIPT_OUTCOMES: readonly BillingEventOutcome[] = [
  { kind: "applied", sequence: EVENT.sequence, type: EVENT.type },
  { kind: "deferred", sequence: 1, dueAt: GENERATED_AT },
  { kind: "duplicate", sequence: 1 },
  { kind: "ignored_stale", sequence: 1 },
  { kind: "conflict" },
  { kind: "rejected", code: "payload", field: "amountCents" },
  { kind: "refused", reason: "unpriced period" },
];

const DESCRIPTION =
  "Shared synthetic wire fixture for the inverted billing boundary: Contract 1 gateway->Inspector POST /api/billing/catalog, Contract 2 gateway->Inspector POST /api/billing/events and Contract 3 Inspector SPA->Gateway POST /api/billing/handoff. The secret is not a credential; an independently implemented HMAC oracle must reproduce the signatures from the documented signed inputs. The tracked copy and its semantic pin are rendered from the shared wire schemas by `scripts/billing-wire-fixture.ts --write` and checked offline by `--check`; `--check <sibling copy>` proves parity with a sibling semantic copy.";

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
    body: BillingCatalogResponse;
  };
  handoffRequest: {
    method: string;
    path: string;
    contentType: string;
    payload: string;
    signature: string;
    formBody: string;
    payloadJson: BillingHandoffPayload;
  };
  handoffResponse: {
    status: number;
    location: string;
  };
  eventsRequest: {
    method: string;
    path: string;
    headers: Record<string, string>;
    rawBody: string;
  };
  eventsResponse: {
    status: number;
    body: BillingEventReceipt;
  };
  eventReceipts: Array<{
    status: number;
    body: BillingEventReceipt;
  }>;
  handoffPayloads: {
    checkout: BillingHandoffPayload;
    portal: BillingHandoffPayload;
    cancel: BillingHandoffPayload;
    topupCheckout: BillingHandoffPayload;
  };
};

/** Render the fixture from the shared schemas, builders and production signer. */
export async function buildWireFixture(): Promise<WireFixture> {
  const catalog = BillingCatalogRequestSchema.parse(CATALOG_REQUEST);
  const catalogRawBody = JSON.stringify(CATALOG_REQUEST);
  const catalogSignature = await signBillingRequest(SECRET, TIMESTAMP, catalogRawBody);

  const catalogVersions = Object.fromEntries(
    catalog.plans.map((plan) => [plan.planId, `${plan.planId}:${catalog.generatedAt}`]),
  );
  const packVersions = Object.fromEntries(
    (catalog.packs ?? []).map((pack) => [pack.packId, `${pack.packId}:${catalog.generatedAt}`]),
  );
  const catalogResponseBody = BillingCatalogResponseSchema.parse(
    billingCatalogResponseBody({
      kind: "applied",
      generatedAt: catalog.generatedAt,
      applied: catalog.plans.length + (catalog.packs?.length ?? 0),
      unchanged: 0,
      ignored: [],
      catalogVersions,
      ...(catalog.packs === undefined ? {} : { packVersions }),
    }),
  );

  const event = BillingEventEnvelopeSchema.parse(EVENT);
  const eventsRawBody = JSON.stringify(EVENT);
  const eventsSignature = await signBillingRequest(SECRET, TIMESTAMP, eventsRawBody);
  const applied: BillingEventOutcome = {
    kind: "applied",
    sequence: event.sequence,
    type: event.type,
  };
  const eventReceipts = RECEIPT_OUTCOMES.map((outcome) => ({
    status: statusOf(outcome),
    body: BillingEventReceiptSchema.parse(bodyOf(outcome)),
  }));
  const eventsResponse = {
    status: statusOf(applied),
    body: BillingEventReceiptSchema.parse(bodyOf(applied)),
  };

  const handoffPayloads = {
    checkout: BillingHandoffPayloadSchema.parse(
      buildBillingHandoffPayload({
        ...HANDOFF,
        commandId: handoffCommandId("subscription.checkout"),
        command: {
          kind: "subscription.checkout",
          planId: "pro",
          catalogVersionId: PRO_CATALOG_VERSION,
        },
      }),
    ),
    portal: BillingHandoffPayloadSchema.parse(
      buildBillingHandoffPayload({
        ...HANDOFF,
        commandId: handoffCommandId("subscription.portal"),
        command: { kind: "subscription.portal" },
      }),
    ),
    cancel: BillingHandoffPayloadSchema.parse(
      buildBillingHandoffPayload({
        ...HANDOFF,
        commandId: handoffCommandId("subscription.cancel"),
        command: { kind: "subscription.cancel", atPeriodEnd: true },
      }),
    ),
    topupCheckout: BillingHandoffPayloadSchema.parse(
      buildBillingHandoffPayload({
        ...HANDOFF,
        commandId: handoffCommandId("credit.top_up_checkout"),
        command: {
          kind: "credit.top_up_checkout",
          packId: "topup_100",
          packVersionId: `topup_100:${GENERATED_AT}`,
          quantity: 2,
        },
      }),
    ),
  };
  const payload = encodeBillingHandoffPayload(handoffPayloads.checkout);
  const handoffSignature = await signBillingHandoffPayload(SECRET, payload);
  const formBody = String(
    new URLSearchParams(BillingHandoffFormSchema.parse({ payload, signature: handoffSignature })),
  );
  const handoffResponse = BillingHandoffRedirectSchema.parse({
    status: 303,
    location: "https://checkout.test/public-1",
  });

  return {
    description: DESCRIPTION,
    catalogRequest: {
      method: "POST",
      path: "/api/billing/catalog",
      headers: {
        "content-type": "application/json",
        "x-billing-timestamp": TIMESTAMP,
        "x-billing-signature": catalogSignature,
      },
      rawBody: catalogRawBody,
    },
    signature: {
      algorithm: "HMAC-SHA256",
      encoding: "lowercase hex, bare (no prefix)",
      secret: SECRET,
      timestamp: TIMESTAMP,
      rawBodyBytes: new TextEncoder().encode(catalogRawBody).length,
      signedInput: 'timestamp + "." + rawBodyBytes, UTF-8',
      expectedSignature: catalogSignature,
    },
    catalogResponse: {
      status: 200,
      contentType: "application/json",
      cacheControl: "no-store",
      body: catalogResponseBody,
    },
    handoffRequest: {
      method: "POST",
      path: "/api/billing/handoff",
      contentType: "application/x-www-form-urlencoded",
      payload,
      signature: handoffSignature,
      formBody,
      payloadJson: handoffPayloads.checkout,
    },
    handoffResponse,
    eventsRequest: {
      method: "POST",
      path: "/api/billing/events",
      headers: {
        "content-type": "application/json",
        "x-billing-timestamp": TIMESTAMP,
        "x-billing-signature": eventsSignature,
      },
      rawBody: eventsRawBody,
    },
    eventsResponse,
    eventReceipts,
    handoffPayloads,
  };
}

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
    handoffResponse: sortedDeep(fixture.handoffResponse),
    eventsRequest: {
      method: fixture.eventsRequest.method,
      path: fixture.eventsRequest.path,
      contentTypeHeader: fixture.eventsRequest.headers["content-type"],
      timestampHeader: fixture.eventsRequest.headers["x-billing-timestamp"],
      signatureHeader: fixture.eventsRequest.headers["x-billing-signature"],
      rawBody: fixture.eventsRequest.rawBody,
    },
    eventsResponse: sortedDeep(fixture.eventsResponse),
    eventReceipts: sortedDeep(fixture.eventReceipts),
    handoffPayloads: sortedDeep(fixture.handoffPayloads),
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
  "eventsRequest.method",
  "eventsRequest.path",
  "eventsRequest.headers.content-type",
  "eventsRequest.headers.x-billing-timestamp",
  "eventsRequest.headers.x-billing-signature",
  "eventsRequest.rawBody",
  "eventsResponse",
  "eventReceipts",
  "handoffPayloads",
];

type FixturePaths = { fixturePath: string; pinPath: string };
const DEFAULT_PATHS: FixturePaths = {
  fixturePath: DEFAULT_FIXTURE_PATH,
  pinPath: DEFAULT_PIN_PATH,
};

function fixtureText(fixture: WireFixture): string {
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

function pinText(fixture: WireFixture): string {
  const pin = {
    algorithm: "sha256",
    scope: SEMANTIC_PIN_SCOPE,
    semanticDigest: semanticDigest(fixture),
  };
  return `${JSON.stringify(pin, null, 2)}\n`;
}

type IssueLike = { path?: readonly unknown[]; message?: string; code?: string };

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const issues = (error as Error & { issues?: readonly IssueLike[] }).issues;
  if (Array.isArray(issues)) {
    return issues
      .map((issue) => {
        const path = (issue.path ?? []).map(String).join(".");
        return `${path === "" ? "<root>" : path}: ${issue.message ?? issue.code ?? "invalid"}`;
      })
      .join("; ");
  }
  return error.message;
}

/** First JSON path at which the two rendered values differ, for drift reports. */
function firstDifferingPath(expected: unknown, actual: unknown, path: string): string | null {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return path === "" ? "<root>" : path;
    for (let index = 0; index < expected.length; index += 1) {
      const childPath = `${path}[${index}]`;
      const difference = firstDifferingPath(expected[index], actual[index], childPath);
      if (difference !== null) return difference;
    }
    return null;
  }
  if (
    typeof expected === "object" &&
    expected !== null &&
    !Array.isArray(expected) &&
    typeof actual === "object" &&
    actual !== null &&
    !Array.isArray(actual)
  ) {
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    for (const key of Object.keys(expectedRecord)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      if (!(key in actualRecord)) return childPath;
      const difference = firstDifferingPath(expectedRecord[key], actualRecord[key], childPath);
      if (difference !== null) return difference;
    }
    for (const key of Object.keys(actualRecord)) {
      if (!(key in expectedRecord)) return path === "" ? key : `${path}.${key}`;
    }
    return null;
  }
  if (expected === actual) return null;
  return path === "" ? "<root>" : path;
}

function usage(): string {
  return [
    "usage: bun scripts/billing-wire-fixture.ts --check [<other-copy.json>]",
    "       bun scripts/billing-wire-fixture.ts --write",
    "",
    "--check  render from the shared schemas and compare with the tracked fixture and pin;",
    "         with a path, also compare the semantic view with that external copy",
    "--write  render the tracked fixture and its semantic pin from the shared schemas",
  ].join("\n");
}

function usageError(): number {
  console.error(usage());
  return 2;
}

async function readJsonFile(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`${label} could not be read: ${formatError(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} could not be read as JSON: ${formatError(error)}`);
  }
}

export async function run(
  argv: readonly string[],
  paths: FixturePaths = DEFAULT_PATHS,
): Promise<number> {
  const [mode, target, ...rest] = argv;
  if (mode === "--write") {
    if (target !== undefined || rest.length > 0) return usageError();
  } else if (mode === "--check") {
    if (rest.length > 0) return usageError();
  } else {
    return usageError();
  }

  let rendered: WireFixture;
  try {
    rendered = await buildWireFixture();
  } catch (error) {
    console.error(`wire fixture render refused: ${formatError(error)}`);
    return 1;
  }

  if (mode === "--write") {
    try {
      await writeFile(paths.fixturePath, fixtureText(rendered), "utf8");
      await writeFile(paths.pinPath, pinText(rendered), "utf8");
    } catch (error) {
      console.error(`write refused: ${formatError(error)}`);
      return 1;
    }
    console.log(`wrote ${paths.fixturePath} and its semantic pin`);
    return 0;
  }

  let trackedText: string;
  try {
    trackedText = await readFile(paths.fixturePath, "utf8");
  } catch (error) {
    console.error(`fixture drift: ${paths.fixturePath} could not be read: ${formatError(error)}`);
    return 1;
  }
  if (trackedText !== fixtureText(rendered)) {
    let tracked: unknown;
    let parsed = true;
    try {
      tracked = JSON.parse(trackedText);
    } catch {
      parsed = false;
    }
    const difference = parsed ? firstDifferingPath(rendered, tracked, "") : null;
    console.error(
      difference === null
        ? `fixture drift: ${paths.fixturePath} bytes differ from the rendered fixture`
        : `fixture drift: ${paths.fixturePath} differs from the rendered fixture at ${difference}`,
    );
    console.error("run `bun scripts/billing-wire-fixture.ts --write` to regenerate it");
    return 1;
  }

  let pinValue: unknown;
  try {
    pinValue = await readJsonFile(paths.pinPath, `semantic pin ${paths.pinPath}`);
  } catch (error) {
    console.error(`pin drift: ${formatError(error)}`);
    return 1;
  }
  const pin =
    typeof pinValue === "object" && pinValue !== null
      ? (pinValue as { algorithm?: unknown; scope?: unknown; semanticDigest?: unknown })
      : {};
  const digest = semanticDigest(rendered);
  if (
    pin.algorithm !== "sha256" ||
    !Array.isArray(pin.scope) ||
    JSON.stringify(pin.scope) !== JSON.stringify(SEMANTIC_PIN_SCOPE) ||
    pin.semanticDigest !== digest
  ) {
    console.error(
      `pin drift: ${paths.pinPath} does not pin the rendered semantic view (rendered sha256 ${digest})`,
    );
    console.error("run `bun scripts/billing-wire-fixture.ts --write` to regenerate the fixture and its pin");
    return 1;
  }

  if (target !== undefined) {
    const externalPath = resolve(target);
    let external: WireFixture;
    try {
      external = (await readJsonFile(externalPath, `external fixture ${target}`)) as WireFixture;
    } catch (error) {
      console.error(`wire fixture drift: ${formatError(error)}`);
      return 1;
    }
    let externalView: string;
    try {
      externalView = JSON.stringify(semanticView(external));
    } catch (error) {
      console.error(`wire fixture drift: ${target} is not a complete wire fixture: ${formatError(error)}`);
      return 1;
    }
    if (externalView !== JSON.stringify(semanticView(rendered))) {
      console.error(`wire fixture drift: ${target} no longer matches ${paths.fixturePath}`);
      return 1;
    }
  }

  console.log(`wire fixture ok: ${paths.fixturePath} (sha256 ${digest})`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2));
}
