/**
 * Behavioural proof for the two manager-only 1-Paste BYOK Quick Setup routes
 * (AC-B1-6): the materializable-provider gate, GET-only verification, the
 * catalogOnly keyed 400s, the defaultModel suitability pick, and the atomic
 * ready-Bot creation with rollback.
 * Provider traffic is stubbed at `globalThis.fetch`; storage is the in-memory
 * migrated D1 double.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import worker from "../../src/worker/index";
import { APP_ROUTES } from "../../src/dashboard/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { PROVIDER_CATALOG } from "../../src/contracts/provider-catalog.generated";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "quick", "setup", "session", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 17).toString("base64");
const API_KEY = "sk-quick-setup-secret-1234";
const NON_CHAT_MODEL_PATTERN = /image|embed|audio|tts|whisper|moderation|realtime|search/i;

function firstChatModel(models: readonly string[]): string {
  return models.find((id) => !NON_CHAT_MODEL_PATTERN.test(id)) ?? models[0]!;
}

const CATALOG_ONLY_PROVIDERS = [
  "google",
  "openrouter",
  "cloudflare-ai-gateway",
  "liquid",
  "ollama-cloud",
  "azure",
] as const;

type CapturedCall = {
  url: string;
  method: string | undefined;
  headers: Record<string, string> | undefined;
  body: string | null;
};

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

const originalFetch = globalThis.fetch;
let calls: CapturedCall[] = [];
let fetchHandler: FetchHandler = () => json(200, { data: [] });

beforeEach(() => {
  calls = [];
  fetchHandler = () => json(200, { data: [] });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      headers: init?.headers as Record<string, string> | undefined,
      body:
        typeof init?.body === "string"
          ? init.body
          : init?.body === undefined || init?.body === null
            ? null
            : String(init.body),
    });
    return fetchHandler(String(input), init);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeEnv(db: unknown): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

function world(): TestD1 {
  const db = createMigratedTestD1();
  seedWorkspaceMember(db, "default", "dana", "owner");
  seedWorkspaceMember(db, "default", "ada", "admin");
  seedWorkspaceMember(db, "default", "morgan", "member");
  return db;
}

async function post(
  dbOrEnv: TestD1 | Env,
  path: string,
  login: string | null,
  body: unknown,
): Promise<Response> {
  const env = "REVIEW_QUEUE" in dbOrEnv ? dbOrEnv : withSpaAssets(makeEnv(dbOrEnv));
  const cookie =
    login === null ? "" : `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(cookie === "" ? {} : { Cookie: cookie }),
      },
      body: JSON.stringify(body),
    }),
    env,
  );
}

function count(db: TestD1, table: string): number {
  return (db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function quickSetupCounts(db: TestD1) {
  return {
    bots: count(db, "review_bots"),
    providerKeys: count(db, "bot_provider_keys"),
    providerModels: count(db, "bot_provider_models"),
    customProviders: count(db, "bot_custom_providers"),
    customKeys: count(db, "bot_custom_provider_keys"),
    chains: count(db, "bot_model_chains"),
  };
}

function zeroQuickSetupCounts() {
  return {
    bots: 0,
    providerKeys: 0,
    providerModels: 0,
    customProviders: 0,
    customKeys: 0,
    chains: 0,
  };
}

async function decryptStoredKey(
  db: TestD1,
  table: "bot_provider_keys" | "bot_custom_provider_keys",
  botId: string,
  provider: string,
): Promise<string> {
  const row = db.raw
    .query(`SELECT key_id, key_enc FROM ${table} WHERE bot_id = ? AND provider = ?`)
    .get(botId, provider) as { key_id: string; key_enc: string } | null;
  expect(row, `${table} row for ${provider}`).not.toBeNull();
  const aadPrefix =
    table === "bot_provider_keys" ? "app_provider_keys.key_enc" : "app_custom_provider_keys.key_enc";
  return createSecretbox(TEST_KEY).decryptSecret(
    row!.key_enc,
    `${aadPrefix}:${botId}:${provider}:${row!.key_id}`,
  );
}

function verifyPath(): string {
  return "default/api/review-bots/quick-setup/verify";
}

function createPath(): string {
  return "default/api/review-bots/quick-setup";
}

function envWithBatchFailure(db: TestD1, needle: string): Env {
  const queryOf = new WeakMap<object, string>();
  let failed = false;
  const wrapped = {
    prepare(query: string) {
      const statement = db.prepare(query);
      queryOf.set(statement as object, query);
      return statement;
    },
    async batch(statements: unknown[]) {
      if (!failed && statements.some((statement) => (queryOf.get(statement as object) ?? "").includes(needle))) {
        failed = true;
        throw new Error("injected quick setup DB failure");
      }
      return db.batch(statements as never);
    },
  };
  return makeEnv(wrapped);
}

describe("Quick Setup manager-only authorization", () => {
  test("a workspace member is refused 403 on both routes without provider traffic or writes", async () => {
    const db = world();
    for (const [path, body] of [
      [verifyPath(), { providerId: "opencode", apiKey: API_KEY }],
      [createPath(), { providerId: "opencode", apiKey: API_KEY }],
    ] as const) {
      const res = await post(db, path, "morgan", body);
      expect(res.status).toBe(403);
    }
    expect(calls).toHaveLength(0);
    expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
  });

  test("owners and admins may verify", async () => {
    fetchHandler = () => json(200, { data: [{ id: "auto-model" }] });
    const db = world();
    for (const login of ["dana", "ada"]) {
      const res = await post(db, verifyPath(), login, { providerId: "opencode", apiKey: API_KEY });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    }
  });
});

describe("POST quick-setup/verify success and model discovery", () => {
  test("opencode builtin returns the provider's fetched models and first as defaultModel", async () => {
    fetchHandler = () => json(200, { data: [{ id: "auto-alpha" }, { id: "auto-beta" }] });
    const db = world();
    const res = await post(db, verifyPath(), "dana", { providerId: "opencode", apiKey: API_KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      models: ["auto-alpha", "auto-beta"],
      defaultModel: "auto-alpha",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.objectContaining({
        url: "https://opencode.ai/zen/v1/models",
        method: "GET",
        body: null,
      }),
    );
    expect(calls[0]!.headers).toEqual(
      expect.objectContaining({ authorization: `Bearer ${API_KEY}`, accept: "application/json" }),
    );
    expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
  });

  test("templates openai/anthropic/deepseek return their catalog model list, first chat model as defaultModel", async () => {
    for (const providerId of ["openai", "anthropic", "deepseek"] as const) {
      calls = [];
      fetchHandler = () => json(200, {});
      const db = world();
      const models = [...PROVIDER_CATALOG[providerId]!.models];
      const res = await post(db, verifyPath(), "dana", { providerId, apiKey: API_KEY });
      expect(res.status, providerId).toBe(200);
      expect(await res.json()).toEqual({ ok: true, models, defaultModel: firstChatModel(models) });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe("GET");
      expect(calls[0]!.body).toBeNull();
      const baseUrl = PROVIDER_CATALOG[providerId]!.baseUrl!;
      const expectedUrl = `${baseUrl.replace(/\/+$/, "")}/models`;
      expect(calls[0]!.url).toBe(
        expectedUrl.endsWith("/v1/models") ? expectedUrl : `${baseUrl.replace(/\/+$/, "")}/v1/models`,
      );
      expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
    }
  });

  test("custom openai-completions and anthropic-messages discover the real models over GET", async () => {
    for (const api of ["openai-completions", "anthropic-messages"] as const) {
      calls = [];
      fetchHandler = () => json(200, { data: [{ id: "gw-model-a" }, { id: "gw-model-b" }] });
      const db = world();
      const res = await post(db, verifyPath(), "dana", {
        providerId: "acme-gateway",
        apiKey: API_KEY,
        custom: { api, baseUrl: "https://gateway.example/v1" },
      });
      expect(res.status, api).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        models: ["gw-model-a", "gw-model-b"],
        defaultModel: "gw-model-a",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual(
        expect.objectContaining({
          url: "https://gateway.example/v1/models",
          method: "GET",
          body: null,
        }),
      );
      if (api === "anthropic-messages") {
        expect(calls[0]!.headers).toEqual(
          expect.objectContaining({
            "x-api-key": API_KEY,
            "anthropic-version": "2023-06-01",
          }),
        );
      } else {
        expect(calls[0]!.headers).toEqual(
          expect.objectContaining({ authorization: `Bearer ${API_KEY}` }),
        );
      }
      expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
    }
  });

  test("defaultModel skips non-chat models and falls back to the first model when none look like chat", async () => {
    fetchHandler = () => json(200, { data: [{ id: "text-embedding-3-large" }, { id: "gpt-chat" }] });
    const db = world();
    const res = await post(db, verifyPath(), "dana", { providerId: "opencode", apiKey: API_KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      models: ["text-embedding-3-large", "gpt-chat"],
      defaultModel: "gpt-chat",
    });

    fetchHandler = () => json(200, { data: [{ id: "auto-image-1" }, { id: "auto-tts-1" }] });
    const fallback = await post(db, verifyPath(), "dana", { providerId: "opencode", apiKey: API_KEY });
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toEqual({
      ok: true,
      models: ["auto-image-1", "auto-tts-1"],
      defaultModel: "auto-image-1",
    });
  });

  test("invalid custom declarations are keyed 400 before any provider traffic", async () => {
    const db = world();
    for (const body of [
      { providerId: "acme-gateway", apiKey: API_KEY, custom: { api: "openai-responses", baseUrl: "https://gateway.example/v1" } },
      { providerId: "acme-gateway", apiKey: API_KEY, custom: { api: "openai-completions", baseUrl: "http://gateway.example/v1" } },
      { providerId: "not a valid id", apiKey: API_KEY, custom: { api: "openai-completions", baseUrl: "https://gateway.example/v1" } },
      { providerId: "unknown-provider", apiKey: API_KEY },
    ]) {
      const res = await post(db, verifyPath(), "dana", body);
      expect(res.status).toBe(400);
      const payload = (await res.json()) as { key?: string; message?: string };
      expect(typeof payload.key).toBe("string");
      expect(typeof payload.message).toBe("string");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("catalogOnly providers are refused with a keyed 400 on both routes", () => {
  test("the fixture list is every catalogOnly catalog entry", () => {
    const ids = Object.entries(PROVIDER_CATALOG)
      .filter(([, entry]) => entry.catalogOnly === true)
      .map(([id]) => id)
      .sort();
    expect(ids).toEqual([...CATALOG_ONLY_PROVIDERS].sort());
  });

  for (const providerId of CATALOG_ONLY_PROVIDERS) {
    test(`${providerId} verify and create answer keyed 400 with no fetch and no rows`, async () => {
      const db = world();
      for (const [path, body] of [
        [verifyPath(), { providerId, apiKey: API_KEY }],
        [createPath(), { providerId, apiKey: API_KEY }],
      ] as const) {
        const res = await post(db, path, "dana", body);
        expect(res.status, `${path} ${providerId}`).toBe(400);
        const payload = (await res.json()) as {
          key?: unknown;
          message?: unknown;
          params?: unknown;
        };
        expect(payload.key).toBe("settings.error.catalogOnlyUnsupported");
        expect(typeof payload.message).toBe("string");
        expect(payload.params).toEqual({ provider: providerId });
      }
      expect(calls).toHaveLength(0);
      expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
    });
  }
});

describe("POST quick-setup/verify failure reasons", () => {
  test("HTTP and transport failures return the existing VerifyFailureReason union", async () => {
    const db = world();
    const cases: Array<{ handler: FetchHandler; reason: string }> = [
      { handler: () => json(401, {}), reason: "invalid_key" },
      { handler: () => json(402, {}), reason: "quota_exhausted" },
      { handler: () => json(429, {}), reason: "rate_limited" },
      { handler: () => json(500, { error: { message: "internal server error" } }), reason: "unexpected_response" },
      { handler: () => json(500, { error: { message: "insufficient quota" } }), reason: "quota_exhausted" },
      {
        handler: () => {
          throw new TypeError("fetch failed");
        },
        reason: "unreachable",
      },
    ];
    for (const entry of cases) {
      fetchHandler = entry.handler;
      const res = await post(db, verifyPath(), "dana", { providerId: "opencode", apiKey: API_KEY });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: false, reason: entry.reason });
    }
    expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
  });
});

describe("POST quick-setup creates a ready Bot atomically", () => {
  test("opencode builtin stores the encrypted key, verified models and default chain", async () => {
    fetchHandler = () => json(200, { data: [{ id: "auto-alpha" }, { id: "auto-beta" }] });
    const db = world();
    const res = await post(db, createPath(), "dana", {
      name: "My Quick Bot",
      providerId: "opencode",
      apiKey: API_KEY,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      name: string;
      readiness: { ready: boolean; reason: string | null };
      defaultChain: string;
    };
    expect(body.name).toBe("My Quick Bot");
    expect(body.readiness).toEqual({ ready: true, reason: null });
    expect(body.defaultChain).toBe("opencode/auto-alpha");

    const bot = db.raw
      .query("SELECT id, workspace_id, name, scope, sandbox_image_id FROM review_bots WHERE id = ?")
      .get(body.id) as { id: string; workspace_id: string; name: string; scope: string; sandbox_image_id: string };
    expect(bot).toEqual({
      id: body.id,
      workspace_id: "default",
      name: "My Quick Bot",
      scope: "owned",
      sandbox_image_id: "omp",
    });
    expect(await decryptStoredKey(db, "bot_provider_keys", body.id, "opencode")).toBe(API_KEY);
    const evidence = db.raw
      .query("SELECT models_json FROM bot_provider_models WHERE bot_id = ? AND provider = 'opencode'")
      .get(body.id) as { models_json: string };
    expect(JSON.parse(evidence.models_json)).toEqual(["auto-alpha", "auto-beta"]);
    const chain = db.raw
      .query("SELECT name, chain, is_default FROM bot_model_chains WHERE bot_id = ?")
      .all(body.id) as Array<{ name: string; chain: string; is_default: number }>;
    expect(chain).toEqual([{ name: "default", chain: "opencode/auto-alpha", is_default: 1 }]);
    expect(calls.every((call) => call.method === "GET" && call.body === null)).toBe(true);
  });

  test("create picks the first chat model for the default chain when a non-chat model comes first", async () => {
    fetchHandler = () => json(200, { data: [{ id: "auto-embed" }, { id: "auto-chat" }] });
    const db = world();
    const res = await post(db, createPath(), "dana", { providerId: "opencode", apiKey: API_KEY });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { defaultChain: string };
    expect(body.defaultChain).toBe("opencode/auto-chat");
  });

  test("an explicit modelId writes that model into the default chain", async () => {
    fetchHandler = () => json(200, { data: [{ id: "auto-alpha" }, { id: "auto-beta" }] });
    const db = world();
    const res = await post(db, createPath(), "dana", {
      providerId: "opencode",
      apiKey: API_KEY,
      modelId: "auto-beta",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      name: string;
      defaultChain: string;
      readiness: { ready: boolean; reason: string | null };
    };
    expect(body.defaultChain).toBe("opencode/auto-beta");
    expect(body.name).toBe(PROVIDER_CATALOG["opencode"]!.label);
    expect(body.readiness).toEqual({ ready: true, reason: null });
  });

  test("templates openai/anthropic/deepseek materialize custom declarations with encrypted custom keys", async () => {
    for (const providerId of ["openai", "anthropic", "deepseek"] as const) {
      calls = [];
      fetchHandler = () => json(200, {});
      const db = world();
      const models = [...PROVIDER_CATALOG[providerId]!.models];
      const res = await post(db, createPath(), "dana", {
        providerId,
        apiKey: API_KEY,
      });
      expect(res.status, providerId).toBe(201);
      const body = (await res.json()) as {
        id: string;
        name: string;
        readiness: { ready: boolean; reason: string | null };
        defaultChain: string;
      };
      expect(body.readiness).toEqual({ ready: true, reason: null });
      expect(body.defaultChain).toBe(`${providerId}/${firstChatModel(models)}`);
      const declaration = db.raw
        .query("SELECT provider_id, base_url, api, model_ids FROM bot_custom_providers WHERE bot_id = ?")
        .get(body.id) as { provider_id: string; base_url: string; api: string; model_ids: string };
      expect(declaration.provider_id).toBe(providerId);
      expect(declaration.base_url).toBe(PROVIDER_CATALOG[providerId]!.baseUrl!);
      expect(declaration.api).toBe(PROVIDER_CATALOG[providerId]!.api!);
      expect(JSON.parse(declaration.model_ids)).toEqual(models);
      expect(await decryptStoredKey(db, "bot_custom_provider_keys", body.id, providerId)).toBe(API_KEY);
      const chain = db.raw
        .query("SELECT chain, is_default FROM bot_model_chains WHERE bot_id = ? AND name = 'default'")
        .get(body.id) as { chain: string; is_default: number };
      expect(chain).toEqual({ chain: `${providerId}/${firstChatModel(models)}`, is_default: 1 });
      expect(calls.every((call) => call.method === "GET" && call.body === null)).toBe(true);
    }
  });

  test("custom openai-completions and anthropic-messages create ready Bots from discovered models", async () => {
    for (const api of ["openai-completions", "anthropic-messages"] as const) {
      calls = [];
      fetchHandler = () => json(200, { data: [{ id: "acme-fast" }, { id: "acme-strong" }] });
      const db = world();
      const res = await post(db, createPath(), "dana", {
        providerId: "acme-gateway",
        apiKey: API_KEY,
        custom: { api, baseUrl: "https://gateway.example/v1" },
      });
      expect(res.status, api).toBe(201);
      const body = (await res.json()) as {
        id: string;
        name: string;
        readiness: { ready: boolean; reason: string | null };
        defaultChain: string;
      };
      expect(body.name).toBe("acme-gateway");
      expect(body.readiness).toEqual({ ready: true, reason: null });
      expect(body.defaultChain).toBe("acme-gateway/acme-fast");
      const declaration = db.raw
        .query("SELECT provider_id, base_url, api, model_ids FROM bot_custom_providers WHERE bot_id = ?")
        .get(body.id) as { provider_id: string; base_url: string; api: string; model_ids: string };
      expect(declaration).toEqual({
        provider_id: "acme-gateway",
        base_url: "https://gateway.example/v1",
        api,
        model_ids: JSON.stringify(["acme-fast", "acme-strong"]),
      });
      expect(await decryptStoredKey(db, "bot_custom_provider_keys", body.id, "acme-gateway")).toBe(API_KEY);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe("GET");
      expect(calls[0]!.body).toBeNull();
    }
  });

  test("a failed verification writes no Bot or key rows and never logs the plaintext key", async () => {
    fetchHandler = () => json(401, {});
    const db = world();
    const warnSpy = spyOn(console, "warn");
    const logSpy = spyOn(console, "log");
    const errorSpy = spyOn(console, "error");
    try {
      const res = await post(db, createPath(), "dana", {
        providerId: "opencode",
        apiKey: API_KEY,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, reason: "invalid_key" });
      expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
      const logged = JSON.stringify([
        ...warnSpy.mock.calls,
        ...logSpy.mock.calls,
        ...errorSpy.mock.calls,
      ]);
      expect(logged).not.toContain(API_KEY);
    } finally {
      warnSpy.mockRestore();
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test("a failure after the key write rolls back the Bot, key, evidence and chain rows", async () => {
    fetchHandler = () => json(200, { data: [{ id: "auto-alpha" }] });
    const db = world();
    const env = withSpaAssets(envWithBatchFailure(db, "INSERT INTO bot_model_chains"));
    const res = await post(env, createPath(), "dana", {
      providerId: "opencode",
      apiKey: API_KEY,
    });
    expect(res.status).toBe(500);
    expect(quickSetupCounts(db)).toEqual(zeroQuickSetupCounts());
  });
});

describe("Quick Setup route registration", () => {
  test("both routes are declared in APP_ROUTES with write access", () => {
    for (const path of [
      "/api/review-bots/quick-setup/verify",
      "/api/review-bots/quick-setup",
    ]) {
      const route = APP_ROUTES.find((row) => row.method === "post" && row.path === path);
      expect(route, path).toBeDefined();
      expect(route?.access).toBe("write");
    }
  });
});
