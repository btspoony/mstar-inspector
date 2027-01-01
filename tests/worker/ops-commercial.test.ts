import { describe, expect, jest, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { BYOK_RATE_MAX_BPS } from "../../src/contracts/billing";
import { QUOTA_BASE_MAX, RP_CEILING_MAX, RP_PER_CREDIT_MAX } from "../../src/contracts/rp-limits";
import { createSecretbox } from "../../src/dashboard/secretbox";
import {
  mintOpsControlPlaneKey,
  revokeOpsControlPlaneKey,
} from "../../src/store/ops-control-plane-keys";
import { quotaMonth } from "../../src/store/quota-store";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { CSP_STATIC } from "../../src/worker/security-headers";

const SECRET = ["ops", "control", "plane", "secret", "32-bytes"].join("-");
const MASTER_KEY = btoa("0123456789abcdef0123456789abcdef");
const OTHER_MASTER_KEY = btoa("fedcba9876543210fedcba9876543210");
const AAD_PREFIX = "ops_control_plane_keys.secret_enc:";
const ACTOR = "ops.console@example";
const EXPECTED_OPS_ACTOR_PREFIX = "ops-console";
const STATE_PATH = "/api/ops/commercial/state";
const PREVIEW_PATH = "/api/ops/commercial/preview";
const PUBLISH_PATH = "/api/ops/commercial/publish";
const TOPUP_PACKS_PATH = "/api/ops/commercial/topup-packs";
const NOW = "2026-12-21T12:00:00.000Z";
const BODY_LIMIT = 65_536;
const encoder = new TextEncoder();

type OpsFetchOptions = {
  env?: Env;
  method?: string;
  path?: string;
  actor?: string | null;
  timestamp?: number | string;
  signature?: string | null;
  body?: string | Uint8Array;
  stream?: ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  secret?: string;
};

type BillingCatalogSyncBody = {
  generatedAt: string;
  receivedAt: string;
};

function envFor(db: TestD1 | undefined, extra: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    DB: db,
    ...extra,
  } as unknown as Env;
}

async function signPrefix(secret: string, prefix: string, body: Uint8Array): Promise<string> {
  const head = encoder.encode(prefix);
  const payload = new Uint8Array(head.length + body.length);
  payload.set(head, 0);
  payload.set(body, head.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signCanonical(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  actor: string,
  body: Uint8Array,
): Promise<string> {
  const pathname = new URL(path, "https://worker.local").pathname;
  return signPrefix(secret, `${timestamp}\n${method.toUpperCase()}\n${pathname}\n${actor}\n`, body);
}

async function seedActiveKey(
  db: TestD1,
  options: { secret?: string; label?: string; createdAt?: string; id?: string } = {},
): Promise<{ id: string; secret: string }> {
  const id = options.id ?? crypto.randomUUID();
  const secret = options.secret ?? SECRET;
  const secretEnc = await createSecretbox(MASTER_KEY).encryptSecret(secret, `${AAD_PREFIX}${id}`);
  seed(
    db,
    `INSERT INTO ops_control_plane_keys
       (id, label, secret_enc, fingerprint, created_by, created_at, revoked_at, revoked_by)
     VALUES (?, ?, ?, ?, 'tester', ?, NULL, NULL)`,
    id,
    options.label ?? "primary",
    secretEnc,
    "sha256:fixture",
    options.createdAt ?? NOW,
  );
  return { id, secret };
}

async function opsFetch(options: OpsFetchOptions = {}): Promise<Response> {
  const method = options.method ?? "GET";
  const path = options.path ?? STATE_PATH;
  const actor = options.actor === undefined ? ACTOR : options.actor;
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const rawBody =
    options.body === undefined
      ? new Uint8Array(0)
      : typeof options.body === "string"
        ? encoder.encode(options.body)
        : options.body;
  const signature =
    options.signature === undefined
      ? await signCanonical(options.secret ?? SECRET, timestamp, method, path, actor ?? "", rawBody)
      : options.signature;
  const headers: Record<string, string> = {
    "x-ops-timestamp": timestamp,
    ...options.headers,
  };
  if (actor !== null) headers["x-ops-actor"] = actor;
  if (signature !== null) headers["x-ops-signature"] = signature;
  if (method !== "GET" && (options.body !== undefined || options.stream !== undefined)) {
    headers["content-type"] = "application/json";
  }
  let env = options.env;
  if (!env) {
    const db = migratedDb();
    await seedActiveKey(db);
    env = envFor(db);
  }
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method,
      headers,
      body: method === "GET" ? undefined : (options.stream ?? options.body),
    }),
    env,
  );
}

function expectNoStore(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
}

// Migration 0121 seeds a quota version from the database clock, so the fixture
// removes it and the profile in force is the one 0063 wrote.
function migratedDb(): TestD1 {
  const db = createMigratedTestD1();
  db.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  db.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();
  return db;
}

async function withSystemTime<T>(instant: string, run: () => Promise<T>): Promise<T> {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(instant));
  try {
    return await run();
  } finally {
    jest.useRealTimers();
  }
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedWorkspace(db: TestD1, id: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    id,
    id,
    "2026-10-01T00:00:00.000Z",
  );
}

function seedSubscription(db: TestD1, workspaceId: string, planId: string): void {
  seed(
    db,
    "INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    workspaceId,
    planId,
    "2026-10-01T00:00:00.000Z",
    "2026-10-01T00:00:00.000Z",
  );
}

function seedUsage(db: TestD1, workspaceId: string, rp: number): void {
  const reviewId = `prior-${workspaceId}-${rp}`;
  seed(
    db,
    `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source)
     VALUES (?, 1, ?, ?, ?, ?, 'byok')`,
    reviewId,
    `token-${reviewId}`,
    workspaceId,
    new Date().toISOString(),
    rp,
  );
}

function seedCatalogVersion(
  db: TestD1,
  input: {
    planId: string;
    effectiveFrom: string;
    priceCents: number | null;
    includedCreditMicros: number | null;
    creditsUnlimited?: boolean;
    rpPerCredit?: number;
    byokRateBps?: number;
  },
): void {
  seed(
    db,
    `INSERT INTO billing_catalog_versions (
       id, plan_id, effective_from, price_cents, included_members,
       apps_per_workspace, shared_bot_allowed, included_credit_micros,
       credits_unlimited, rp_per_credit, byok_rate_bps, created_at
     ) VALUES (?, ?, ?, ?, 5, 10, 1, ?, ?, ?, ?, ?)`,
    `${input.planId}:${input.effectiveFrom}`,
    input.planId,
    input.effectiveFrom,
    input.priceCents,
    input.includedCreditMicros,
    input.creditsUnlimited ? 1 : 0,
    input.rpPerCredit ?? 20,
    input.byokRateBps ?? 500,
    input.effectiveFrom,
  );
}

function nextFirst(): string {
  const end = new Date(quotaMonth(new Date()).endIso);
  return new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

function candidate(effectiveFrom = nextFirst()): Record<string, unknown> {
  return {
    effectiveFrom,
    base: { quick: 1, default: 2, deep: 6 },
    rpPerCredit: 20,
    byokRateBps: 500,
    monthlyRp: { free: 2000, pro: 20000, unlimited: null },
    notes: "ops fixture",
  };
}

function faultDb(): TestD1 {
  return {
    prepare() {
      throw new Error("store prepare fault");
    },
    async batch() {
      throw new Error("store batch fault");
    },
  } as unknown as TestD1;
}

function profileCount(db: TestD1): number {
  return (db.raw.query("SELECT COUNT(*) AS n FROM quota_profiles").get() as { n: number }).n;
}

function auditCount(db: TestD1): number {
  return (db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get() as { n: number }).n;
}

describe("Ops commercial admission", () => {
  test("self-hosted returns an empty 404 before DB or key reads", async () => {
    let keyReads = 0;
    let dbReads = 0;
    const env = {
      DEPLOYMENT_MODE: "self-hosted",
      get DASHBOARD_ENCRYPTION_KEY() {
        keyReads += 1;
        throw new Error("the master key must not be read");
      },
      get DB() {
        dbReads += 1;
        throw new Error("the Ops store must not be read");
      },
    } as unknown as Env;

    for (const [method, path] of [
      ["GET", STATE_PATH],
      ["POST", PREVIEW_PATH],
      ["POST", PUBLISH_PATH],
    ] as const) {
      const response = await opsFetch({ env, method, path, body: method === "GET" ? undefined : "{}" });
      expect(response.status).toBe(404);
      expectNoStore(response);
      expect(await response.text()).toBe("");
    }
    expect(keyReads).toBe(0);
    expect(dbReads).toBe(0);
  });

  test("every non-SaaS deployment mode is refused before configuration", async () => {
    for (const mode of [undefined, "", "SaaS", "prod"]) {
      const response = await opsFetch({ env: envFor(migratedDb(), { DEPLOYMENT_MODE: mode }) });
      expect(response.status, String(mode)).toBe(404);
      expectNoStore(response);
      expect(await response.text()).toBe("");
    }
  });

  test("SaaS without a DB, zero active keys or a missing/malformed master key returns unconfigured", async () => {
    const emptyDb = migratedDb();
    const seededDb = migratedDb();
    await seedActiveKey(seededDb);
    const cases: Array<{ label: string; env: Env }> = [
      { label: "missing DB", env: envFor(undefined) },
      { label: "zero active keys", env: envFor(emptyDb) },
      { label: "missing master key", env: envFor(seededDb, { DASHBOARD_ENCRYPTION_KEY: undefined }) },
      { label: "empty master key", env: envFor(seededDb, { DASHBOARD_ENCRYPTION_KEY: "" }) },
      { label: "malformed master key", env: envFor(seededDb, { DASHBOARD_ENCRYPTION_KEY: "not-base64!!!" }) },
      { label: "short master key", env: envFor(seededDb, { DASHBOARD_ENCRYPTION_KEY: btoa("short") }) },
    ];
    for (const { label, env } of cases) {
      const response = await opsFetch({ env });
      expect(response.status, label).toBe(503);
      expectNoStore(response);
      expect(await response.json()).toEqual({ error: "ops_control_plane_unconfigured" });
    }
  });

  test("a Gateway secret does not configure the Ops boundary", async () => {
    const response = await opsFetch({
      env: envFor(migratedDb(), {
        BILLING_GATEWAY_SECRET: ["gateway", "only", "secret"].join("-"),
      }),
    });
    expect(response.status).toBe(503);
    expectNoStore(response);
    expect(await response.json()).toEqual({ error: "ops_control_plane_unconfigured" });
  });

  test("corrupt ciphertext, a wrong master key and DB faults return unavailable", async () => {
    const wrongKeyDb = migratedDb();
    await seedActiveKey(wrongKeyDb);
    const wrongKey = await opsFetch({
      env: envFor(wrongKeyDb, { DASHBOARD_ENCRYPTION_KEY: OTHER_MASTER_KEY }),
    });
    expect(wrongKey.status).toBe(503);
    expectNoStore(wrongKey);
    expect(await wrongKey.json()).toEqual({ error: "ops_control_plane_unavailable" });

    const corruptDb = migratedDb();
    await seedActiveKey(corruptDb);
    seed(corruptDb, "UPDATE ops_control_plane_keys SET secret_enc = 'garbage'");
    const corrupt = await opsFetch({ env: envFor(corruptDb) });
    expect(corrupt.status).toBe(503);
    expectNoStore(corrupt);
    expect(await corrupt.json()).toEqual({ error: "ops_control_plane_unavailable" });

    const unknownKeyDb = migratedDb();
    await seedActiveKey(unknownKeyDb);
    const stored = unknownKeyDb.raw.query("SELECT secret_enc FROM ops_control_plane_keys").get() as {
      secret_enc: string;
    };
    const segments = stored.secret_enc.split(".");
    segments[1] = "secondary";
    seed(unknownKeyDb, "UPDATE ops_control_plane_keys SET secret_enc = ?", segments.join("."));
    const unknownKey = await opsFetch({ env: envFor(unknownKeyDb) });
    expect(unknownKey.status).toBe(503);
    expectNoStore(unknownKey);
    expect(await unknownKey.json()).toEqual({ error: "ops_control_plane_unavailable" });

    const fault = await opsFetch({ env: envFor(faultDb()) });
    expect(fault.status).toBe(503);
    expectNoStore(fault);
    expect(await fault.json()).toEqual({ error: "ops_control_plane_unavailable" });
  });

  test("unknown Ops paths still carry no-store", async () => {
    const response = await opsFetch({ path: "/api/ops/commercial/unknown" });
    expect(response.status).toBe(404);
    expectNoStore(response);
  });

  test("admission keeps 503 before query, body cap, signature and actor", async () => {
    const seededDb = migratedDb();
    await seedActiveKey(seededDb);
    const env = envFor(seededDb);
    const badSignature = "0".repeat(64);
    const overCap = String(BODY_LIMIT + 1);

    const queryPrecedence: Array<{ label: string; env: Env }> = [
      { label: "DB fault", env: envFor(faultDb()) },
      { label: "zero keys", env: envFor(migratedDb()) },
      {
        label: "missing master key",
        env: envFor(seededDb, { DASHBOARD_ENCRYPTION_KEY: undefined }),
      },
    ];
    for (const { label, env: failingEnv } of queryPrecedence) {
      const response = await opsFetch({
        env: failingEnv,
        path: `${STATE_PATH}?actor=someone-else`,
      });
      expect(response.status, label).toBe(503);
      expectNoStore(response);
      expect(await response.json(), label).toEqual({
        error: label === "DB fault" ? "ops_control_plane_unavailable" : "ops_control_plane_unconfigured",
      });
    }

    const queryBeforeBodyAndSignature = await opsFetch({
      method: "POST",
      path: `${PREVIEW_PATH}?actor=someone-else`,
      body: "{}",
      headers: { "content-length": overCap },
      signature: badSignature,
      actor: "bad actor",
      env,
    });
    expect(queryBeforeBodyAndSignature.status).toBe(400);
    expectNoStore(queryBeforeBodyAndSignature);
    expect(await queryBeforeBodyAndSignature.json()).toEqual({ error: "ops_query_refused" });

    const bodyBeforeSignature = await opsFetch({
      method: "POST",
      path: PREVIEW_PATH,
      body: "{}",
      headers: { "content-length": overCap },
      signature: badSignature,
      actor: "bad actor",
      env,
    });
    expect(bodyBeforeSignature.status).toBe(413);
    expectNoStore(bodyBeforeSignature);
    expect(await bodyBeforeSignature.json()).toEqual({ error: "payload_too_large" });

    const signatureBeforeActor = await opsFetch({
      actor: "bad actor",
      signature: badSignature,
      env,
    });
    expect(signatureBeforeActor.status).toBe(401);
    expectNoStore(signatureBeforeActor);
    expect(await signatureBeforeActor.json()).toEqual({ error: "invalid_signature" });
  });

  test("two active keys both authenticate and a revoked key stops authenticating", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      const first = await mintOpsControlPlaneKey(db, {
        label: "first",
        createdBy: "alice",
        now: NOW,
        masterKey: MASTER_KEY,
      });
      const second = await mintOpsControlPlaneKey(db, {
        label: "second",
        createdBy: "alice",
        now: "2026-12-21T12:01:00.000Z",
        masterKey: MASTER_KEY,
      });
      if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");
      const env = envFor(db);

      for (const secret of [first.secret, second.secret]) {
        const response = await opsFetch({ env, secret });
        expect(response.status).toBe(200);
        expectNoStore(response);
      }

      await revokeOpsControlPlaneKey(db, {
        id: first.key.id,
        revokedBy: "bob",
        now: "2026-12-21T12:02:00.000Z",
      });
      const revoked = await opsFetch({ env, secret: first.secret });
      expect(revoked.status).toBe(401);
      expectNoStore(revoked);
      expect(await revoked.json()).toEqual({ error: "invalid_signature" });

      const remaining = await opsFetch({ env, secret: second.secret });
      expect(remaining.status).toBe(200);
      expectNoStore(remaining);
    });
  });
});

describe("Ops commercial signature boundary", () => {
  test("missing, malformed, stale and mismatched signatures share one 401", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      const env = envFor(db);
      const nowSec = Math.floor(Date.now() / 1000);
      const cases: OpsFetchOptions[] = [
        { signature: null },
        { signature: "deadbeef" },
        { signature: "A".repeat(64) },
        { signature: "G".repeat(64) },
        { signature: "0".repeat(64) },
        { timestamp: "not-a-timestamp" },
        { timestamp: nowSec + 301 },
        { timestamp: nowSec - 301 },
      ];
      for (const options of cases) {
        const response = await opsFetch({ ...options, env });
        expect(response.status, JSON.stringify(options)).toBe(401);
        expectNoStore(response);
        expect(await response.json()).toEqual({ error: "invalid_signature" });
      }

      const missingTimestamp = await worker.fetch(
        new Request(`https://worker.local${STATE_PATH}`, {
          headers: { "x-ops-actor": ACTOR, "x-ops-signature": "0".repeat(64) },
        }),
        env,
      );
      expect(missingTimestamp.status).toBe(401);
      expectNoStore(missingTimestamp);
      expect(await missingTimestamp.json()).toEqual({ error: "invalid_signature" });
    });
  });

  test("the 300-second skew boundary is inclusive in both directions", async () => {
    await withSystemTime(NOW, async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      for (const timestamp of [nowSec - 300, nowSec + 300]) {
        const response = await opsFetch({ timestamp });
        expect(response.status, String(timestamp)).toBe(200);
        expectNoStore(response);
      }
    });
  });

  test("canonical bytes require newlines, uppercase method, pathname and actor", async () => {
    await withSystemTime(NOW, async () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const valid = await opsFetch();
      expect(valid.status).toBe(200);
      expectNoStore(valid);

      const wrongPrefixes = [
        `${timestamp}.GET.${STATE_PATH}.${ACTOR}.`,
        `${timestamp}\nGET\n${STATE_PATH}\n${ACTOR}`,
        `${timestamp}\nget\n${STATE_PATH}\n${ACTOR}\n`,
        `${timestamp}\nGET\nhttps://worker.local${STATE_PATH}\n${ACTOR}\n`,
        `${timestamp}\nGET\n${STATE_PATH}\n\n`,
      ];
      for (const prefix of wrongPrefixes) {
        const response = await opsFetch({ timestamp, signature: await signPrefix(SECRET, prefix, new Uint8Array(0)) });
        expect(response.status, prefix).toBe(401);
        expectNoStore(response);
        expect(await response.json()).toEqual({ error: "invalid_signature" });
      }
    });
  });

  test("the signature covers the exact raw POST bytes", async () => {
    await withSystemTime(NOW, async () => {
      const raw = JSON.stringify(candidate(), null, 2);
      const accepted = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: raw });
      expect(accepted.status).toBe(200);
      expectNoStore(accepted);

      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await signCanonical(SECRET, timestamp, "POST", PREVIEW_PATH, ACTOR, encoder.encode(raw));
      const tampered = raw.replace('"rpPerCredit": 20', '"rpPerCredit": 21');
      const refused = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: tampered, timestamp, signature });
      expect(refused.status).toBe(401);
      expectNoStore(refused);
      expect(await refused.json()).toEqual({ error: "invalid_signature" });
    });
  });

  test("a non-empty query is refused before signature or handler work", async () => {
    const db = migratedDb();
    await seedActiveKey(db);
    const response = await opsFetch({
      path: `${STATE_PATH}?actor=someone-else`,
      signature: "0".repeat(64),
      env: envFor(db),
    });
    expect(response.status).toBe(400);
    expectNoStore(response);
    expect(await response.json()).toEqual({ error: "ops_query_refused" });
  });

  test("actor validation happens only after a valid signature", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      const env = envFor(db);
      for (const actor of ["", "bad actor", "bad#actor", "a".repeat(97), null]) {
        const response = await opsFetch({ actor, env });
        expect(response.status, String(actor)).toBe(400);
        expectNoStore(response);
        expect(await response.json()).toEqual({ error: "invalid_actor" });
      }

      const invalidActorBadSignature = await opsFetch({
        actor: "bad actor",
        signature: "0".repeat(64),
        env,
      });
      expect(invalidActorBadSignature.status).toBe(401);
      expectNoStore(invalidActorBadSignature);
      expect(await invalidActorBadSignature.json()).toEqual({ error: "invalid_signature" });

      const maxActor = "a".repeat(96);
      const valid = await opsFetch({ actor: maxActor, env });
      expect(valid.status).toBe(200);
      expectNoStore(valid);
    });
  });

  test("declared and streamed bodies over 65,536 bytes are refused unread", async () => {
    const declared = await opsFetch({
      method: "POST",
      path: PREVIEW_PATH,
      body: "{}",
      headers: { "content-length": String(BODY_LIMIT + 1) },
    });
    expect(declared.status).toBe(413);
    expectNoStore(declared);
    expect(await declared.json()).toEqual({ error: "payload_too_large" });

    const big = new Uint8Array(BODY_LIMIT + 1).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big);
        controller.close();
      },
    });
    const streamed = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: big, stream });
    expect(streamed.status).toBe(413);
    expectNoStore(streamed);
    expect(await streamed.json()).toEqual({ error: "payload_too_large" });
  });

  test("a streamed body exactly at the cap is accepted", async () => {
    await withSystemTime(NOW, async () => {
      const emptyPadding = JSON.stringify({ ...candidate(), padding: "" });
      const padding = "x".repeat(BODY_LIMIT - encoder.encode(emptyPadding).length);
      const raw = JSON.stringify({ ...candidate(), padding });
      expect(encoder.encode(raw).length).toBe(BODY_LIMIT);
      const bytes = encoder.encode(raw);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 32_768));
          controller.enqueue(bytes.slice(32_768));
          controller.close();
        },
      });
      const response = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: raw, stream });
      expect(response.status).toBe(200);
      expectNoStore(response);
    });
  });
});

describe("Ops commercial state", () => {
  test("the state response carries the strict security headers", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      const response = await opsFetch({ env: envFor(db) });
      expect(response.status).toBe(200);
      expectNoStore(response);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(CSP_STATIC);
      const scriptSrc =
        csp
          .split(";")
          .map((part) => part.trim())
          .find((part) => part.startsWith("script-src ")) ?? "";
      expect(scriptSrc).not.toContain("'unsafe-inline'");
    });
  });

  test("state includes covering null-price rows, sync state and domain limits", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      seedCatalogVersion(db, {
        planId: "free",
        effectiveFrom: "2026-10-01T00:00:00.000Z",
        priceCents: 0,
        includedCreditMicros: 100_000_000,
      });
      seedCatalogVersion(db, {
        planId: "free",
        effectiveFrom: "2026-12-01T00:00:00.000Z",
        priceCents: 0,
        includedCreditMicros: 150_000_000,
        rpPerCredit: 25,
        byokRateBps: 400,
      });
      seedCatalogVersion(db, {
        planId: "pro",
        effectiveFrom: "2026-12-01T00:00:00.000Z",
        priceCents: null,
        includedCreditMicros: null,
        creditsUnlimited: true,
        rpPerCredit: 30,
        byokRateBps: 300,
      });
      seed(
        db,
        `INSERT INTO billing_catalog_sync (id, generated_at, payload_digest, received_at)
         VALUES ('catalog', ?, ?, ?)`,
        "2026-12-20T00:00:00.000Z",
        "fixture-digest",
        "2026-12-20T00:00:01.000Z",
      );

      const response = await opsFetch({ env: envFor(db) });
      expect(response.status).toBe(200);
      expectNoStore(response);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        version: 1,
        judgingVersion: 1,
        nextVersion: 2,
        plans: [{ id: "free" }, { id: "pro" }, { id: "unlimited" }],
        limits: {
          quotaBaseMax: QUOTA_BASE_MAX,
          rpCeilingMax: RP_CEILING_MAX,
          rpPerCreditMax: RP_PER_CREDIT_MAX,
          byokRateMaxBps: BYOK_RATE_MAX_BPS,
        },
      });
      const billingCatalogSync = body.billingCatalogSync as BillingCatalogSyncBody | null;
      expect(billingCatalogSync).toEqual({
        generatedAt: "2026-12-20T00:00:00.000Z",
        receivedAt: "2026-12-20T00:00:01.000Z",
      });
      expect(Object.keys(billingCatalogSync ?? {}).sort()).toEqual(["generatedAt", "receivedAt"]);
      expect(body.topupPacks).toEqual([
        {
          id: "topup_100",
          name: "100 Credits",
          creditMicros: 100_000_000,
          maxQuantity: 10,
          sortOrder: 10,
          active: true,
          createdAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
      ]);
      expect(body.topupCatalog).toEqual([]);
      expect(body.catalog).toEqual([
        {
          planId: "free",
          catalogVersionId: "free:2026-12-01T00:00:00.000Z",
          effectiveFrom: "2026-12-01T00:00:00.000Z",
          priceCents: 0,
          includedCreditMicros: 150_000_000,
          creditsUnlimited: false,
          rpPerCredit: 25,
          byokRateBps: 400,
        },
        {
          planId: "pro",
          catalogVersionId: "pro:2026-12-01T00:00:00.000Z",
          effectiveFrom: "2026-12-01T00:00:00.000Z",
          priceCents: null,
          includedCreditMicros: null,
          creditsUnlimited: true,
          rpPerCredit: 30,
          byokRateBps: 300,
        },
      ]);

      seed(db, "DELETE FROM billing_catalog_sync");
      const absent = await opsFetch({ env: envFor(db) });
      expect(absent.status).toBe(200);
      expectNoStore(absent);
      const absentBody = (await absent.json()) as { billingCatalogSync: unknown };
      expect(absentBody.billingCatalogSync).toBeNull();
    });
  });

  test("state includes topupPacks and topupCatalog snapshot versions", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      seed(
        db,
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES ('topup_100:2026-12-01T00:00:00.000Z', 'topup_100', ?, 1000, 100000000, 10, ?)`,
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      );
      const response = await opsFetch({ env: envFor(db) });
      expect(response.status).toBe(200);
      expectNoStore(response);
      const body = (await response.json()) as {
        topupPacks: Array<{ id: string }>;
        topupCatalog: Array<Record<string, unknown>>;
      };
      expect(body.topupPacks.map((pack) => pack.id)).toEqual(["topup_100"]);
      expect(body.topupCatalog).toEqual([
        {
          id: "topup_100:2026-12-01T00:00:00.000Z",
          packId: "topup_100",
          effectiveFrom: "2026-12-01T00:00:00.000Z",
          priceCents: 1000,
          creditMicros: 100_000_000,
          maxQuantity: 10,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ]);
    });
  });
});

describe("Ops commercial Top-Up packs", () => {
  test("self-hosted refuses topup-packs before DB or key reads", async () => {
    const env = {
      DEPLOYMENT_MODE: "self-hosted",
      get DASHBOARD_ENCRYPTION_KEY() {
        throw new Error("the master key must not be read");
      },
      get DB() {
        throw new Error("the Ops store must not be read");
      },
    } as unknown as Env;
    const response = await opsFetch({
      env,
      method: "POST",
      path: TOPUP_PACKS_PATH,
      body: JSON.stringify({ id: "topup_250", name: "250 Credits", creditMicros: 250_000_000, maxQuantity: 5 }),
    });
    expect(response.status).toBe(404);
    expectNoStore(response);
    expect(await response.text()).toBe("");
  });

  test("an unsigned upsert is 401 and writes nothing", async () => {
    const db = migratedDb();
    await seedActiveKey(db);
    const response = await opsFetch({
      env: envFor(db),
      method: "POST",
      path: TOPUP_PACKS_PATH,
      body: JSON.stringify({ id: "topup_250", name: "250 Credits", creditMicros: 250_000_000, maxQuantity: 5 }),
      signature: "0".repeat(64),
    });
    expect(response.status).toBe(401);
    expectNoStore(response);
    expect(await response.json()).toEqual({ error: "invalid_signature" });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_topup_packs").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
  });

  test("upsert creates then updates with the exact signed Ops audit actor", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      const createBody = {
        id: "topup_250",
        name: "250 Credits",
        creditMicros: 250_000_000,
        maxQuantity: 5,
        sortOrder: 20,
      };
      const created = await opsFetch({
        env: envFor(db),
        method: "POST",
        path: TOPUP_PACKS_PATH,
        body: JSON.stringify(createBody),
      });
      expect(created.status).toBe(200);
      expectNoStore(created);
      expect(await created.json()).toEqual({
        ok: true,
        created: true,
        pack: {
          id: "topup_250",
          name: "250 Credits",
          creditMicros: 250_000_000,
          maxQuantity: 5,
          sortOrder: 20,
          active: true,
          createdAt: NOW,
          updatedAt: NOW,
        },
      });

      jest.setSystemTime(new Date("2026-12-21T12:01:00.000Z"));
      const updated = await opsFetch({
        env: envFor(db),
        method: "POST",
        path: TOPUP_PACKS_PATH,
        body: JSON.stringify({ id: "topup_250", name: "250 Credits Promo", active: false }),
      });
      expect(updated.status).toBe(200);
      expectNoStore(updated);
      expect(await updated.json()).toEqual({
        ok: true,
        created: false,
        pack: {
          id: "topup_250",
          name: "250 Credits Promo",
          creditMicros: 250_000_000,
          maxQuantity: 5,
          sortOrder: 20,
          active: false,
          createdAt: NOW,
          updatedAt: "2026-12-21T12:01:00.000Z",
        },
      });

      expect(
        db.raw
          .query(
            "SELECT actor_login, action, target_type, target_id FROM platform_audit_events ORDER BY rowid",
          )
          .all(),
      ).toEqual([
        {
          actor_login: `${EXPECTED_OPS_ACTOR_PREFIX}:${ACTOR}`,
          action: "topup_pack.create",
          target_type: "topup_pack",
          target_id: "topup_250",
        },
        {
          actor_login: `${EXPECTED_OPS_ACTOR_PREFIX}:${ACTOR}`,
          action: "topup_pack.update",
          target_type: "topup_pack",
          target_id: "topup_250",
        },
      ]);
    });
  });

  test("an upsert changing creditMicros appends an immutable priced snapshot at the prior price", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      seed(
        db,
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES ('topup_100:2026-12-01T00:00:00.000Z', 'topup_100', ?, 1000, 100000000, 10, ?)`,
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      );
      const response = await opsFetch({
        env: envFor(db),
        method: "POST",
        path: TOPUP_PACKS_PATH,
        body: JSON.stringify({ id: "topup_100", creditMicros: 150_000_000 }),
      });
      expect(response.status).toBe(200);
      expectNoStore(response);
      expect(
        db.raw
          .query(
            "SELECT id, pack_id, effective_from, price_cents, credit_micros, max_quantity FROM billing_topup_catalog_versions ORDER BY effective_from",
          )
          .all(),
      ).toEqual([
        {
          id: "topup_100:2026-12-01T00:00:00.000Z",
          pack_id: "topup_100",
          effective_from: "2026-12-01T00:00:00.000Z",
          price_cents: 1000,
          credit_micros: 100_000_000,
          max_quantity: 10,
        },
        {
          id: `topup_100:${NOW}`,
          pack_id: "topup_100",
          effective_from: NOW,
          price_cents: 1000,
          credit_micros: 150_000_000,
          max_quantity: 10,
        },
      ]);
      expect(
        db.raw.query("SELECT actor_login, action FROM platform_audit_events").all(),
      ).toEqual([
        { actor_login: `${EXPECTED_OPS_ACTOR_PREFIX}:${ACTOR}`, action: "topup_pack.update" },
      ]);
    });
  });

  test("a same-millisecond second upsert returns 409 and writes no second audit or snapshot", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      seed(
        db,
        `INSERT INTO billing_topup_catalog_versions (
           id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
         ) VALUES ('topup_100:2026-12-01T00:00:00.000Z', 'topup_100', ?, 1000, 100000000, 10, ?)`,
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      );
      const first = await opsFetch({
        env: envFor(db),
        method: "POST",
        path: TOPUP_PACKS_PATH,
        body: JSON.stringify({ id: "topup_100", creditMicros: 150_000_000 }),
      });
      expect(first.status).toBe(200);
      const second = await opsFetch({
        env: envFor(db),
        method: "POST",
        path: TOPUP_PACKS_PATH,
        body: JSON.stringify({ id: "topup_100", maxQuantity: 5 }),
      });
      expect(second.status).toBe(409);
      expectNoStore(second);
      const audit = db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get() as {
        n: number;
      };
      const versions = db.raw
        .query("SELECT COUNT(*) AS n FROM billing_topup_catalog_versions")
        .get() as { n: number };
      expect({ audit: audit.n, versions: versions.n }).toEqual({ audit: 1, versions: 2 });
    });
  });

  test("invalid upsert bodies return 400 and write nothing", async () => {
    const db = migratedDb();
    await seedActiveKey(db);
    for (const body of [
      {},
      { id: "", name: "x" },
      { id: "bad id!", name: "x" },
      { id: "topup_x", name: "", creditMicros: 1_000_000, maxQuantity: 1 },
      { id: "topup_x", name: "x", creditMicros: 0 },
      { id: "topup_x", name: "x", maxQuantity: 101 },
      { id: "topup_x", name: "x", sortOrder: 1.5 },
      { id: "topup_x", name: "x", active: "yes" },
      { id: "topup_x", name: "x", priceCents: 500 },
      { id: "topup_100", name: "x", priceCents: 500 },
    ]) {
      const response = await opsFetch({
        env: envFor(db),
        method: "POST",
        path: TOPUP_PACKS_PATH,
        body: JSON.stringify(body),
      });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expectNoStore(response);
    }
    expect(db.raw.query("SELECT COUNT(*) AS n FROM billing_topup_packs").get()).toEqual({ n: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
  });
});

describe("Ops commercial quota commands", () => {
  test("preview and publish share the impact contract and audit the Ops actor", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      seedWorkspace(db, "ws-over");
      seedSubscription(db, "ws-over", "free");
      seedUsage(db, "ws-over", 2001);
      const before = { profiles: profileCount(db), audit: auditCount(db) };
      const liveWorkspaces = db.raw.query("SELECT COUNT(*) AS n FROM workspaces WHERE deleted_at IS NULL").get() as {
        n: number;
      };
      const body = candidate();

      const preview = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: JSON.stringify(body), env: envFor(db) });
      expect(preview.status).toBe(200);
      expectNoStore(preview);
      const impact = (await preview.json()) as Record<string, unknown>;
      expect(impact).toEqual({ count: 1, total: liveWorkspaces.n, startsOn: nextFirst(), byokRateBps: 500 });
      expect({ profiles: profileCount(db), audit: auditCount(db) }).toEqual(before);

      const published = await opsFetch({
        method: "POST",
        path: PUBLISH_PATH,
        body: JSON.stringify({ ...body, impact }),
        env: envFor(db),
      });
      expect(published.status).toBe(200);
      expectNoStore(published);
      expect(await published.json()).toEqual({
        ok: true,
        version: 2,
        startsOn: nextFirst(),
        materializedPlans: [],
      });
      expect(
        db.raw.query("SELECT actor_login, action, target_type FROM platform_audit_events").all(),
      ).toEqual([
        {
          actor_login: `${EXPECTED_OPS_ACTOR_PREFIX}:${ACTOR}`,
          action: "quota.profile.create",
          target_type: "quota_profile",
        },
      ]);
      expect(
        db.raw.query("SELECT created_by FROM quota_profiles WHERE version = 2").get(),
      ).toEqual({ created_by: `${EXPECTED_OPS_ACTOR_PREFIX}:${ACTOR}` });

      const duplicate = await opsFetch({
        method: "POST",
        path: PUBLISH_PATH,
        body: JSON.stringify({ ...body, impact }),
        env: envFor(db),
      });
      expect(duplicate.status).toBe(409);
      expectNoStore(duplicate);
      expect(await duplicate.json()).toEqual({ error: expect.stringContaining("already starts at") });
      expect(profileCount(db)).toBe(before.profiles + 1);
      expect(auditCount(db)).toBe(before.audit + 1);
    });
  });

  test("an immediate publish returns materialized plans without moving Gateway sync state", async () => {
    await withSystemTime("2026-12-01T00:00:00.000Z", async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      for (const [planId, priceCents, includedCreditMicros] of [
        ["free", 0, 100_000_000],
        ["pro", 2000, 1_000_000_000],
      ] as const) {
        seedCatalogVersion(db, {
          planId,
          effectiveFrom: "2026-10-24T00:00:00.000Z",
          priceCents,
          includedCreditMicros,
        });
      }
      const syncBefore = db.raw.query("SELECT * FROM billing_catalog_sync").all();
      const body = {
        ...candidate("2026-12-01"),
        rpPerCredit: 1000,
        byokRateBps: 300,
      };
      const preview = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: JSON.stringify(body), env: envFor(db) });
      expect(preview.status).toBe(200);
      expectNoStore(preview);
      const impact = await preview.json();

      const published = await opsFetch({
        method: "POST",
        path: PUBLISH_PATH,
        body: JSON.stringify({ ...body, impact }),
        env: envFor(db),
      });
      expect(published.status).toBe(200);
      expectNoStore(published);
      expect(await published.json()).toEqual({
        ok: true,
        version: 2,
        startsOn: "2026-12-01",
        materializedPlans: [
          { planId: "free", catalogVersionId: "free:2026-12-01T00:00:00.000Z", effectiveFrom: "2026-12-01T00:00:00.000Z" },
          { planId: "pro", catalogVersionId: "pro:2026-12-01T00:00:00.000Z", effectiveFrom: "2026-12-01T00:00:00.000Z" },
        ],
      });
      expect(db.raw.query("SELECT * FROM billing_catalog_sync").all()).toEqual(syncBefore);
    });
  });

  test("a moved impact is a 409 and writes nothing", async () => {
    await withSystemTime(NOW, async () => {
      const db = migratedDb();
      await seedActiveKey(db);
      seedWorkspace(db, "ws-moving");
      seedSubscription(db, "ws-moving", "free");
      const body = candidate();
      const preview = await opsFetch({ method: "POST", path: PREVIEW_PATH, body: JSON.stringify(body), env: envFor(db) });
      expect(preview.status).toBe(200);
      expectNoStore(preview);
      const impact = (await preview.json()) as Record<string, unknown>;
      expect(impact.count).toBe(0);

      seedUsage(db, "ws-moving", 5000);
      const before = { profiles: profileCount(db), audit: auditCount(db) };
      const stale = await opsFetch({
        method: "POST",
        path: PUBLISH_PATH,
        body: JSON.stringify({ ...body, impact }),
        env: envFor(db),
      });
      expect(stale.status).toBe(409);
      expectNoStore(stale);
      expect(await stale.json()).toEqual({ error: expect.stringContaining("impact moved") });
      expect({ profiles: profileCount(db), audit: auditCount(db) }).toEqual(before);
    });
  });

  test("store faults on state, preview and publish return the generic 503", async () => {
    await withSystemTime(NOW, async () => {
      const base = migratedDb();
      await seedActiveKey(base);
      let admissionReads = 0;
      let handlerFaults = 0;
      const db = {
        raw: base.raw,
        prepare(query: string) {
          if (query.includes("FROM ops_control_plane_keys")) {
            admissionReads += 1;
            return base.prepare(query);
          }
          handlerFaults += 1;
          throw new Error("handler store fault");
        },
        batch(statements: Parameters<TestD1["batch"]>[0]) {
          return base.batch(statements);
        },
      } as unknown as TestD1;
      const env = envFor(db);
      for (const [method, path, body] of [
        ["GET", STATE_PATH, undefined],
        ["POST", PREVIEW_PATH, JSON.stringify(candidate())],
        ["POST", PUBLISH_PATH, JSON.stringify(candidate())],
      ] as const) {
        const admissionBefore = admissionReads;
        const faultsBefore = handlerFaults;
        const response = await opsFetch({ method, path, body, env });
        expect(response.status, path).toBe(503);
        expectNoStore(response);
        expect(await response.json(), path).toEqual({ error: "ops_control_plane_unavailable" });
        expect(admissionReads, path).toBeGreaterThan(admissionBefore);
        expect(handlerFaults, path).toBeGreaterThan(faultsBefore);
      }
    });
  });
});
