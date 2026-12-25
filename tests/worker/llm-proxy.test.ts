import { describe, expect, test } from "bun:test";
import type { D1Database, DurableObjectStorage } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import {
  mintCapabilityToken,
  type CapabilityRecord,
  type ProxyProviderRecord,
} from "../../packages/shared/src/capability-token";
import { LLM_PROXY_HOST } from "../../packages/shared/src/provider-auth";
import { PROVIDER_CATALOG } from "../../src/contracts/provider-catalog.generated";
import { createAppConfigStore } from "../../src/dashboard/app-config-store";
import { createMigratedTestD1, syncSplitPair, type TestD1 } from "../store/helpers";

// Dynamic import: the cloudflare:workers mock must register before the proxy
// module (and the WorkerEntrypoint base it extends) is evaluated.
const {
  handleLlmProxyRequest,
  LlmProxyGateway,
  LLM_PROXY_CALLS_KEY,
  LLM_PROXY_RECORD_KEY,
} = await import("../../src/worker/llm-proxy");
import type { LlmProxyDeps } from "../../src/worker/llm-proxy";

const TEST_KEY = Buffer.alloc(32, 29).toString("base64");
const BOT_ID = "bot-llm-proxy-test";
const ATTEMPT_ID = "attempt-llm-proxy-1";
const BUILTIN_KEY = 'fixture-key-"q"-\\slash-9f3a';
const ESCAPED_BUILTIN_KEY = JSON.stringify(BUILTIN_KEY).slice(1, -1);
const CUSTOM_KEY = "fixture-custom-key-7b21c9e0";

const BUILTIN_PROVIDER: ProxyProviderRecord = {
  id: "opencode-zen",
  runtimeId: "opencode-zen",
  api: "anthropic-messages",
  baseUrl: "https://opencode.example/v1",
  models: ["claude-fixture"],
  custom: false,
};

const CUSTOM_PROVIDER: ProxyProviderRecord = {
  id: "custom-lane",
  runtimeId: "custom-lane",
  api: "openai-completions",
  baseUrl: "https://api.example.com/v1",
  models: ["custom-model"],
  custom: true,
};

// Mirrors buildCapabilityProviders output: one record per catalog protocol in
// catalog order, each carrying the union model vocabulary.
const OPENCODE_ZEN_PROTOCOLS = PROVIDER_CATALOG.opencode!.protocols!;
const OPENCODE_ZEN_UNION_MODELS = [
  ...new Set(OPENCODE_ZEN_PROTOCOLS.flatMap((protocol) => protocol.models)),
];
const OPENCODE_ZEN_LANES: ProxyProviderRecord[] = OPENCODE_ZEN_PROTOCOLS.map((protocol) => ({
  id: "opencode-zen",
  runtimeId: "opencode-zen",
  api: protocol.api,
  baseUrl: protocol.baseUrl ?? "",
  models: OPENCODE_ZEN_UNION_MODELS,
  custom: false,
}));
const OPENCODE_MODEL = "deepseek-v4.1-flash";

const GOOGLE_PROVIDER: ProxyProviderRecord = {
  id: "google",
  runtimeId: "google",
  api: "google-generative-ai",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  models: ["gemini-2.5-flash"],
  custom: false,
};

const OPENROUTER_PROVIDER: ProxyProviderRecord = {
  id: "openrouter",
  runtimeId: "openrouter",
  api: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  models: ["openai/gpt-4.1"],
  custom: false,
};

const { token: TOKEN, digest: TOKEN_DIGEST } = await mintCapabilityToken();

function baseRecord(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
  return {
    attemptId: ATTEMPT_ID,
    botId: BOT_ID,
    tokenDigest: TOKEN_DIGEST,
    providers: [BUILTIN_PROVIDER],
    models: ["claude-fixture"],
    maxCalls: 5,
    expiresAt: 2_000_000_000_000,
    ...overrides,
  };
}

function makeStorage(initial: Record<string, unknown> = {}): {
  storage: DurableObjectStorage;
  map: Map<string, unknown>;
} {
  const map = new Map<string, unknown>(Object.entries(initial));
  const storage = {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      map.set(key, value);
    },
  } as unknown as DurableObjectStorage;
  return { storage, map };
}

async function seedWorld(
  opts: {
    builtinKey?: string | null;
    builtinProvider?: string;
    customKey?: string | null;
    launch?: { state: string; revoked_ms: number | null } | null;
  } = {},
): Promise<TestD1> {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
          status, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
    )
    .run(BOT_ID, 4242, BOT_ID);
  syncSplitPair(db);
  const store = createAppConfigStore(db, TEST_KEY);
  const authority = { botId: BOT_ID, workspaceId: "default", role: "owner" as const };
  if (opts.builtinKey !== null) {
    // The App stores built-in keys under the product id (`opencode`); the
    // proxy record carries the runner-facing runtime id (`opencode-zen`).
    await store.addProviderKey(
      authority,
      BOT_ID,
      opts.builtinProvider ?? "opencode",
      opts.builtinKey ?? BUILTIN_KEY,
    );
  }
  if (typeof opts.customKey === "string") {
    await store.upsertCustomProvider(
      authority,
      BOT_ID,
      {
        provider_id: "custom-lane",
        base_url: "https://api.example.com/v1",
        api: "openai-completions",
        model_ids: ["custom-model"],
      },
      opts.customKey,
    );
  }
  const launch =
    opts.launch === undefined ? { state: "launched", revoked_ms: null } : opts.launch;
  if (launch !== null) {
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, revoked_ms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        ATTEMPT_ID,
        launch.state,
        1_000,
        launch.state === "launched" ? 1_000 : null,
        launch.revoked_ms,
      );
  }
  return db;
}

type DepsOverrides = {
  db?: TestD1 | null | D1Database;
  record?: CapabilityRecord | null;
  calls?: number;
  revoked?: boolean;
  encryptionKey?: string | undefined;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
};

function makeDeps(
  db: TestD1 | null,
  overrides: DepsOverrides = {},
): { deps: LlmProxyDeps; map: Map<string, unknown>; storage: DurableObjectStorage } {
  const record = overrides.record === undefined ? baseRecord() : overrides.record;
  const initial: Record<string, unknown> = {
    [LLM_PROXY_CALLS_KEY]: overrides.calls ?? 0,
  };
  if (record !== null) initial[LLM_PROXY_RECORD_KEY] = record;
  const { storage, map } = makeStorage(initial);
  const resolvedDb = overrides.db === undefined ? db : overrides.db;
  const database =
    resolvedDb === null
      ? undefined
      : (resolvedDb as unknown as D1Database);
  const deps: LlmProxyDeps = {
    storage,
    revoked: overrides.revoked ?? false,
    db: database,
    encryptionKey: "encryptionKey" in overrides ? overrides.encryptionKey : TEST_KEY,
    fetchImpl: overrides.fetchImpl,
    nowMs: overrides.nowMs,
  };
  return { deps, map, storage };
}

function proxyRequest(
  opts: {
    providerId?: string;
    path?: string;
    method?: string;
    token?: string | null;
    model?: string | null;
    search?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const providerId = opts.providerId ?? BUILTIN_PROVIDER.id;
  const path = opts.path ?? "/v1/messages";
  const headers = new Headers(opts.headers);
  if (opts.token !== null) headers.set("authorization", `Bearer ${opts.token ?? TOKEN}`);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  const method = opts.method ?? "POST";
  const model = opts.model === null ? undefined : (opts.model ?? BUILTIN_PROVIDER.models[0]);
  const body =
    method === "GET"
      ? undefined
      : JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] });
  return new Request(
    `https://${LLM_PROXY_HOST}/${providerId}${path}${opts.search ?? ""}`,
    { method, headers, body },
  );
}

function countingFetch(response: () => Response): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return response();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("handleLlmProxyRequest — 2xx pass-through", () => {
  test("streams the first SSE chunk before the upstream closes and drops sensitive response headers", async () => {
    const db = await seedWorld();
    let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        upstreamController = controller;
      },
    });
    const seenCallsAtFetch: unknown[] = [];
    const fetchImpl = (async () => {
      seenCallsAtFetch.push(map.get(LLM_PROXY_CALLS_KEY));
      return new Response(upstreamBody, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": "req-123",
          "cf-ray": "ray-1",
          "retry-after": "5",
          "x-ratelimit-requests-remaining": "9",
          "cache-control": "no-store",
          "x-should-retry": "true",
          "set-cookie": "sid=secret",
          authorization: "Bearer upstream-leak",
          "x-api-key": "upstream-leak",
          "x-secret": "hidden",
          "www-authenticate": "Basic realm=x",
          "proxy-authenticate": "Basic realm=x",
        },
      });
    }) as unknown as typeof fetch;
    const { deps, map } = makeDeps(db, { fetchImpl });
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(200);
    expect(seenCallsAtFetch).toEqual([1]);

    const reader = response.body!.getReader();
    upstreamController.enqueue(encoder.encode("data: first\n\n"));
    // A buffered handler would await upstream end here and never resolve this
    // read; receiving the chunk while the upstream is still open proves pass-through.
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("data: first\n\n");

    upstreamController.enqueue(encoder.encode("data: second\n\n"));
    upstreamController.close();
    const second = await reader.read();
    expect(decoder.decode(second.value)).toBe("data: second\n\n");
    expect((await reader.read()).done).toBe(true);

    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-request-id")).toBe("req-123");
    expect(response.headers.get("cf-ray")).toBe("ray-1");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("x-ratelimit-requests-remaining")).toBe("9");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-should-retry")).toBe("true");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("authorization")).toBeNull();
    expect(response.headers.get("x-api-key")).toBeNull();
    expect(response.headers.get("x-secret")).toBeNull();
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(response.headers.get("proxy-authenticate")).toBeNull();
  });

  test("injects the real upstream auth for opencode-zen and strips the capability token from headers and query", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() =>
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { deps, map } = makeDeps(db, { fetchImpl });
    const request = proxyRequest({
      search: `?key=${encodeURIComponent(TOKEN)}&beta=true`,
      headers: { "x-api-key": TOKEN, "anthropic-version": "2023-06-01" },
    });

    const response = await handleLlmProxyRequest(request, deps);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://opencode.example/v1/messages?beta=true");
    expect(call.init.redirect).toBe("manual");
    expect(call.init.method).toBe("POST");
    const upstreamHeaders = new Headers(call.init.headers);
    expect(upstreamHeaders.get("x-api-key")).toBe(BUILTIN_KEY);
    expect(upstreamHeaders.get("authorization")).toBeNull();
    expect(upstreamHeaders.get("x-goog-api-key")).toBeNull();
    expect(upstreamHeaders.get("api-key")).toBeNull();
    expect(upstreamHeaders.get("anthropic-version")).toBe("2023-06-01");
    expect(String(call.init.body)).not.toContain(TOKEN);
    expect(String(call.init.body)).not.toContain(BUILTIN_KEY);
    expect(call.url).not.toContain(TOKEN);
    expect(map.get(LLM_PROXY_CALLS_KEY)).toBe(1);
  });

  test("injects Bearer real auth for the custom-provider lane", async () => {
    const db = await seedWorld({ builtinKey: null, customKey: CUSTOM_KEY });
    const { fetchImpl, calls } = countingFetch(() =>
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const record = baseRecord({
      providers: [CUSTOM_PROVIDER],
      models: ["custom-model"],
    });
    const { deps } = makeDeps(db, { record, fetchImpl });
    const request = proxyRequest({
      providerId: "custom-lane",
      path: "/chat/completions",
      model: "custom-model",
      token: null,
      headers: { "x-api-key": TOKEN },
    });

    const response = await handleLlmProxyRequest(request, deps);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.example.com/v1/chat/completions");
    expect(call.init.redirect).toBe("manual");
    const upstreamHeaders = new Headers(call.init.headers);
    expect(upstreamHeaders.get("authorization")).toBe(`Bearer ${CUSTOM_KEY}`);
    expect(upstreamHeaders.get("x-api-key")).toBeNull();
  });
});

describe("handleLlmProxyRequest — multi-lane provider routing", () => {
  const LANES: Array<{
    suffix: string;
    upstreamUrl: string;
    authHeader: string;
    authValue: string;
  }> = [
    {
      suffix: "/chat/completions",
      upstreamUrl: "https://opencode.ai/inference/v1/chat/completions",
      authHeader: "authorization",
      authValue: `Bearer ${BUILTIN_KEY}`,
    },
    {
      suffix: "/v1/messages",
      upstreamUrl: "https://opencode.ai/inference/v1/messages",
      authHeader: "x-api-key",
      authValue: BUILTIN_KEY,
    },
    {
      suffix: "/responses",
      upstreamUrl: "https://opencode.ai/inference/v1/responses",
      authHeader: "authorization",
      authValue: `Bearer ${BUILTIN_KEY}`,
    },
    {
      suffix: "/v1/systemone",
      upstreamUrl: "https://opencode.ai/inference/systemone/v1/systemone",
      authHeader: "authorization",
      authValue: `Bearer ${BUILTIN_KEY}`,
    },
  ];

  test.each(LANES)(
    "routes $suffix to its opencode-zen lane with the lane auth header",
    async ({ suffix, upstreamUrl, authHeader, authValue }) => {
      const db = await seedWorld();
      const { fetchImpl, calls } = countingFetch(
        () =>
          new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
      );
      const record = baseRecord({
        providers: OPENCODE_ZEN_LANES,
        models: OPENCODE_ZEN_UNION_MODELS,
      });
      const { deps } = makeDeps(db, { record, fetchImpl });

      const response = await handleLlmProxyRequest(
        proxyRequest({ path: suffix, model: OPENCODE_MODEL }),
        deps,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("x-should-retry")).toBeNull();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(upstreamUrl);
      const upstreamHeaders = new Headers(calls[0]!.init.headers);
      expect(upstreamHeaders.get(authHeader)).toBe(authValue);
      if (authHeader !== "authorization") {
        expect(upstreamHeaders.get("authorization")).toBeNull();
      }
      if (authHeader !== "x-api-key") {
        expect(upstreamHeaders.get("x-api-key")).toBeNull();
      }
    },
  );

  test("refuses an unknown suffix on a multi-lane provider with 403 endpoint and zero upstream calls", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const record = baseRecord({
      providers: OPENCODE_ZEN_LANES,
      models: OPENCODE_ZEN_UNION_MODELS,
    });
    const { deps } = makeDeps(db, { record, fetchImpl });

    const response = await handleLlmProxyRequest(
      proxyRequest({ path: "/v1/embeddings", model: OPENCODE_MODEL }),
      deps,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(await response.text())).toEqual({ error: "endpoint" });
    expect(calls).toHaveLength(0);
  });

  test("refuses a known endpoint suffix that matches no lane of the provider", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const record = baseRecord({
      providers: [OPENCODE_ZEN_LANES[0]!],
      models: OPENCODE_ZEN_UNION_MODELS,
    });
    const { deps } = makeDeps(db, { record, fetchImpl });

    const response = await handleLlmProxyRequest(
      proxyRequest({ path: "/v1/messages", model: OPENCODE_MODEL }),
      deps,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(await response.text())).toEqual({ error: "endpoint" });
    expect(calls).toHaveLength(0);
  });

  test("routes the google lane generate-content path, injects x-goog-api-key, and rejects a non-allowlisted model", async () => {
    const googleKey = "fixture-google-key-0042";
    const db = await seedWorld({ builtinProvider: "gemini", builtinKey: googleKey });
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const record = baseRecord({
      providers: [GOOGLE_PROVIDER],
      models: ["gemini-2.5-flash"],
    });
    const { deps } = makeDeps(db, { record, fetchImpl });

    const response = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "google",
        path: "/models/gemini-2.5-flash:streamGenerateContent",
        search: "?alt=sse",
        model: null,
        token: null,
        headers: { "x-goog-api-key": TOKEN },
      }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    const upstreamHeaders = new Headers(calls[0]!.init.headers);
    expect(upstreamHeaders.get("x-goog-api-key")).toBe(googleKey);
    expect(upstreamHeaders.get("authorization")).toBeNull();

    const rejected = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "google",
        path: "/models/not-allowed:streamGenerateContent",
        search: "?alt=sse",
        model: null,
        token: null,
        headers: { "x-goog-api-key": TOKEN },
      }),
      makeDeps(db, { record, fetchImpl }).deps,
    );
    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(await rejected.text())).toEqual({ error: "model" });
    expect(calls).toHaveLength(1);
  });

  test("routes the openrouter lane /responses with Bearer auth", async () => {
    const openrouterKey = "fixture-openrouter-key-0077";
    const db = await seedWorld({ builtinProvider: "openrouter", builtinKey: openrouterKey });
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const record = baseRecord({
      providers: [OPENROUTER_PROVIDER],
      models: ["openai/gpt-4.1"],
    });
    const { deps } = makeDeps(db, { record, fetchImpl });

    const response = await handleLlmProxyRequest(
      proxyRequest({ providerId: "openrouter", path: "/responses", model: "openai/gpt-4.1" }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/responses");
    const upstreamHeaders = new Headers(calls[0]!.init.headers);
    expect(upstreamHeaders.get("authorization")).toBe(`Bearer ${openrouterKey}`);
    expect(upstreamHeaders.get("x-api-key")).toBeNull();
  });
});

describe("handleLlmProxyRequest — non-2xx scrubbing", () => {
  test("scrubs raw and JSON-escaped keys from JSON error bodies and keeps allowlisted headers only", async () => {
    const db = await seedWorld();
    const upstreamPayload = JSON.stringify({
      error: {
        message: `rejected key ${BUILTIN_KEY}`,
        escaped: `literal ${ESCAPED_BUILTIN_KEY}`,
        bearer: "Bearer sk-fixturesecret12345678",
      },
      list: [BUILTIN_KEY, "sk-anotherfixture12345678"],
      nested: { deep: { echo: BUILTIN_KEY } },
    });
    const { fetchImpl } = countingFetch(
      () =>
        new Response(upstreamPayload, {
          status: 401,
          headers: {
            "content-type": "application/json",
            "retry-after": "7",
            "x-ratelimit-tokens-reset": "12",
            "cf-ray": "ray-9",
            "set-cookie": "sid=x",
            "www-authenticate": "Bearer x",
            authorization: "Bearer x",
            "x-api-key": "x",
            "proxy-authenticate": "x",
            "x-internal": "drop",
          },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-should-retry")).toBeNull();
    const text = await response.text();
    expect(text).not.toContain(BUILTIN_KEY);
    expect(text).not.toContain(ESCAPED_BUILTIN_KEY);
    expect(text).not.toContain("sk-fixturesecret12345678");
    expect(text).not.toContain("sk-anotherfixture12345678");
    expect(text).toContain("[REDACTED]");
    const parsed = JSON.parse(text) as { error: { message: string }; nested: { deep: { echo: string } } };
    expect(typeof parsed.error.message).toBe("string");
    expect(parsed.nested.deep.echo).toBe("[REDACTED]");

    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("retry-after")).toBe("7");
    expect(response.headers.get("x-ratelimit-tokens-reset")).toBe("12");
    expect(response.headers.get("cf-ray")).toBe("ray-9");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(response.headers.get("authorization")).toBeNull();
    expect(response.headers.get("x-api-key")).toBeNull();
    expect(response.headers.get("proxy-authenticate")).toBeNull();
    expect(response.headers.get("x-internal")).toBeNull();
  });

  test("scrubs raw and JSON-escaped key forms from non-JSON error text", async () => {
    const db = await seedWorld();
    const { fetchImpl } = countingFetch(
      () =>
        new Response(
          `error raw=${BUILTIN_KEY} escaped=${ESCAPED_BUILTIN_KEY} bearer=Bearer sk-textfixture12345678`,
          { status: 400, headers: { "content-type": "text/plain" } },
        ),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(400);
    expect(response.headers.get("x-should-retry")).toBeNull();
    const text = await response.text();
    expect(text).not.toContain(BUILTIN_KEY);
    expect(text).not.toContain(ESCAPED_BUILTIN_KEY);
    expect(text).not.toContain("sk-textfixture12345678");
    expect(text).toContain("[REDACTED]");
  });

  test("bounds error body reads to 64 KiB and still scrubs the prefix", async () => {
    const db = await seedWorld();
    const huge = `prefix ${BUILTIN_KEY} ${"x".repeat(70_000)}`;
    const { fetchImpl } = countingFetch(
      () => new Response(huge, { status: 500, headers: { "content-type": "text/plain" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(500);
    expect(response.headers.get("x-should-retry")).toBeNull();
    const text = await response.text();
    expect(text.length).toBeLessThanOrEqual(64 * 1024);
    expect(text.startsWith("prefix [REDACTED]")).toBe(true);
    expect(text).not.toContain(BUILTIN_KEY);
  });

  test("preserves the upstream status and scrubs both key forms when a JSON error body is malformed", async () => {
    const db = await seedWorld();
    const { fetchImpl } = countingFetch(
      () =>
        new Response(`{broken raw=${BUILTIN_KEY} escaped=${ESCAPED_BUILTIN_KEY}`, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(400);
    expect(response.headers.get("x-should-retry")).toBeNull();
    const text = await response.text();
    expect(text).toContain("broken");
    expect(text).not.toContain(BUILTIN_KEY);
    expect(text).not.toContain(ESCAPED_BUILTIN_KEY);
    expect(text).toContain("[REDACTED]");
  });

  test("preserves the upstream status and scrubs keys when a >64 KiB JSON error body is truncated", async () => {
    const db = await seedWorld();
    const truncated = `{"error":"raw ${BUILTIN_KEY} escaped ${ESCAPED_BUILTIN_KEY}","padding":"${"x".repeat(70_000)}"}`;
    const { fetchImpl } = countingFetch(
      () =>
        new Response(truncated, {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(500);
    expect(response.headers.get("x-should-retry")).toBeNull();
    const text = await response.text();
    expect(text.length).toBeLessThanOrEqual(64 * 1024);
    expect(text).not.toContain(BUILTIN_KEY);
    expect(text).not.toContain(ESCAPED_BUILTIN_KEY);
    expect(text).toContain("[REDACTED]");
  });

  test("fails closed with 504 and no original bytes when reading the error body times out", async () => {
    const db = await seedWorld();
    const timeoutError = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { fetchImpl } = countingFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(timeoutError);
            },
          }),
          { status: 500, headers: { "content-type": "text/plain" } },
        ),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const text = await response.text();
    expect(text).not.toContain("timed out");
    expect(JSON.parse(text)).toEqual({ error: "upstream_timeout" });
  });

  test("preserves upstream 400/401/429/500 statuses without adding x-should-retry", async () => {
    const db = await seedWorld();
    for (const status of [400, 401, 429, 500]) {
      const { fetchImpl, calls } = countingFetch(
        () => new Response("upstream said no", { status, headers: { "content-type": "text/plain" } }),
      );
      const { deps } = makeDeps(db, { fetchImpl });
      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(status);
      expect(response.headers.get("x-should-retry")).toBeNull();
      expect(await response.text()).toBe("upstream said no");
      expect(calls).toHaveLength(1);
    }
  });

  test("does not follow a 302 redirect and drops location and set-cookie", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(
      () =>
        new Response("moved", {
          status: 302,
          headers: { location: "https://evil.example/", "set-cookie": "sid=1" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(302);
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(await response.text()).toBe("moved");
  });

  test("maps network failure to 502 and fetch timeout to 504 with x-should-retry: false", async () => {
    const db = await seedWorld();
    const networkFetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const networkDeps = makeDeps(db, { fetchImpl: networkFetch });
    const networkResponse = await handleLlmProxyRequest(proxyRequest(), networkDeps.deps);
    expect(networkResponse.status).toBe(502);
    expect(networkResponse.headers.get("x-should-retry")).toBe("false");

    const timeoutFetch = (async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    const timeoutDeps = makeDeps(db, { fetchImpl: timeoutFetch });
    const timeoutResponse = await handleLlmProxyRequest(proxyRequest(), timeoutDeps.deps);
    expect(timeoutResponse.status).toBe(504);
    expect(timeoutResponse.headers.get("x-should-retry")).toBe("false");
  });
});

describe("handleLlmProxyRequest — refusals before upstream", () => {
  test("rejects non-POST with 405 and zero upstream calls", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const { deps } = makeDeps(null, { fetchImpl });
    const response = await handleLlmProxyRequest(proxyRequest({ method: "GET" }), deps);
    expect(response.status).toBe(405);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(calls).toHaveLength(0);
  });

  test("rejects unknown hosts with 404 and malformed paths with 400", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const { deps } = makeDeps(null, { fetchImpl });

    const unknownHost = new Request("https://evil.example/opencode-zen/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{}",
    });
    const hostResponse = await handleLlmProxyRequest(unknownHost, deps);
    expect(hostResponse.status).toBe(404);
    expect(hostResponse.headers.get("x-should-retry")).toBe("false");

    const noEndpoint = new Request(`https://${LLM_PROXY_HOST}/opencode-zen`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{}",
    });
    const noEndpointResponse = await handleLlmProxyRequest(noEndpoint, deps);
    expect(noEndpointResponse.status).toBe(400);
    expect(noEndpointResponse.headers.get("x-should-retry")).toBe("false");

    const badEncoding = new Request(`https://${LLM_PROXY_HOST}/%E0%A4%A/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{}",
    });
    const badEncodingResponse = await handleLlmProxyRequest(badEncoding, deps);
    expect(badEncodingResponse.status).toBe(400);
    expect(badEncodingResponse.headers.get("x-should-retry")).toBe("false");

    expect(calls).toHaveLength(0);
  });

  test("rejects missing or conflicting capability tokens with 401 and zero upstream calls", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const { deps } = makeDeps(null, { fetchImpl });

    const missing = await handleLlmProxyRequest(proxyRequest({ token: null }), deps);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("x-should-retry")).toBe("false");

    const conflicting = await handleLlmProxyRequest(
      proxyRequest({ headers: { "x-api-key": "a-different-token" } }),
      deps,
    );
    expect(conflicting.status).toBe(401);
    expect(conflicting.headers.get("x-should-retry")).toBe("false");
    expect(calls).toHaveLength(0);
  });

  test("rejects unarmed or wrong-digest records with 403 and zero upstream calls", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));

    const unarmed = makeDeps(null, { record: null, fetchImpl });
    const unarmedResponse = await handleLlmProxyRequest(proxyRequest(), unarmed.deps);
    expect(unarmedResponse.status).toBe(403);
    expect(unarmedResponse.headers.get("x-should-retry")).toBe("false");

    const wrongDigest = makeDeps(null, {
      record: baseRecord({ tokenDigest: "0".repeat(64) }),
      fetchImpl,
    });
    const wrongDigestResponse = await handleLlmProxyRequest(proxyRequest(), wrongDigest.deps);
    expect(wrongDigestResponse.status).toBe(403);
    expect(wrongDigestResponse.headers.get("x-should-retry")).toBe("false");
    expect(calls).toHaveLength(0);
  });

  test("rejects DO revoked, D1 revoked, non-launched, missing row, and missing or failing D1", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const launchedDb = await seedWorld();

    const doRevoked = makeDeps(launchedDb, { revoked: true, fetchImpl });
    const doRevokedResponse = await handleLlmProxyRequest(proxyRequest(), doRevoked.deps);
    expect(doRevokedResponse.status).toBe(403);
    expect(doRevokedResponse.headers.get("x-should-retry")).toBe("false");

    const notLaunchedDb = await seedWorld({ launch: { state: "provisioned", revoked_ms: null } });
    const notLaunched = makeDeps(notLaunchedDb, { fetchImpl });
    const notLaunchedResponse = await handleLlmProxyRequest(proxyRequest(), notLaunched.deps);
    expect(notLaunchedResponse.status).toBe(403);
    expect(notLaunchedResponse.headers.get("x-should-retry")).toBe("false");

    const revokedRowDb = await seedWorld({ launch: { state: "launched", revoked_ms: 12_345 } });
    const revokedRow = makeDeps(revokedRowDb, { fetchImpl });
    const revokedRowResponse = await handleLlmProxyRequest(proxyRequest(), revokedRow.deps);
    expect(revokedRowResponse.status).toBe(403);
    expect(revokedRowResponse.headers.get("x-should-retry")).toBe("false");

    const missingRowDb = await seedWorld({ launch: null });
    const missingRow = makeDeps(missingRowDb, { fetchImpl });
    const missingRowResponse = await handleLlmProxyRequest(proxyRequest(), missingRow.deps);
    expect(missingRowResponse.status).toBe(403);
    expect(missingRowResponse.headers.get("x-should-retry")).toBe("false");

    const missingDb = makeDeps(null, { fetchImpl });
    const missingDbResponse = await handleLlmProxyRequest(proxyRequest(), missingDb.deps);
    expect(missingDbResponse.status).toBe(503);
    expect(missingDbResponse.headers.get("x-should-retry")).toBe("false");

    const failingDb = {
      prepare() {
        throw new Error("d1 down");
      },
    };
    const failingDeps = makeDeps(null, { db: failingDb as unknown as D1Database, fetchImpl });
    const failingDbResponse = await handleLlmProxyRequest(proxyRequest(), failingDeps.deps);
    expect(failingDbResponse.status).toBe(503);
    expect(failingDbResponse.headers.get("x-should-retry")).toBe("false");

    expect(calls).toHaveLength(0);
  });

  test("rejects expired, max_calls, out-of-scope provider, disallowed model, and endpoint mismatches", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));

    const expired = makeDeps(db, { record: baseRecord({ expiresAt: 1 }), nowMs: () => 1_000, fetchImpl });
    const expiredResponse = await handleLlmProxyRequest(proxyRequest(), expired.deps);
    expect(expiredResponse.status).toBe(403);
    expect(expiredResponse.headers.get("x-should-retry")).toBe("false");

    const maxCalls = makeDeps(db, { record: baseRecord({ maxCalls: 2 }), calls: 2, fetchImpl });
    const maxCallsResponse = await handleLlmProxyRequest(proxyRequest(), maxCalls.deps);
    expect(maxCallsResponse.status).toBe(429);
    expect(maxCallsResponse.headers.get("x-should-retry")).toBe("false");

    const scope = makeDeps(db, { fetchImpl });
    const scopeResponse = await handleLlmProxyRequest(
      proxyRequest({ providerId: "other-provider" }),
      scope.deps,
    );
    expect(scopeResponse.status).toBe(403);
    expect(scopeResponse.headers.get("x-should-retry")).toBe("false");

    const model = makeDeps(db, { fetchImpl });
    const modelResponse = await handleLlmProxyRequest(
      proxyRequest({ model: "not-allowed" }),
      model.deps,
    );
    expect(modelResponse.status).toBe(403);
    expect(modelResponse.headers.get("x-should-retry")).toBe("false");

    const unknownEndpoint = makeDeps(db, { fetchImpl });
    const unknownEndpointResponse = await handleLlmProxyRequest(
      proxyRequest({ path: "/v1/unknown" }),
      unknownEndpoint.deps,
    );
    expect(unknownEndpointResponse.status).toBe(403);
    expect(unknownEndpointResponse.headers.get("x-should-retry")).toBe("false");

    const providerMismatch = makeDeps(db, { fetchImpl });
    const providerMismatchResponse = await handleLlmProxyRequest(
      proxyRequest({ path: "/chat/completions" }),
      providerMismatch.deps,
    );
    expect(providerMismatchResponse.status).toBe(403);
    expect(providerMismatchResponse.headers.get("x-should-retry")).toBe("false");
    expect(providerMismatch.map.get(LLM_PROXY_CALLS_KEY)).toBe(0);

    expect(calls).toHaveLength(0);
  });

  test("returns 502 when the provider key is missing and never calls upstream", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));

    const builtinMissingDb = await seedWorld({ builtinKey: null });
    const builtinMissing = makeDeps(builtinMissingDb, { fetchImpl });
    const builtinResponse = await handleLlmProxyRequest(proxyRequest(), builtinMissing.deps);
    expect(builtinResponse.status).toBe(502);
    expect(builtinResponse.headers.get("x-should-retry")).toBe("false");

    const customMissingDb = await seedWorld({ builtinKey: null });
    const customMissing = makeDeps(customMissingDb, {
      record: baseRecord({ providers: [CUSTOM_PROVIDER], models: ["custom-model"] }),
      fetchImpl,
    });
    const customResponse = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "custom-lane",
        path: "/chat/completions",
        model: "custom-model",
      }),
      customMissing.deps,
    );
    expect(customResponse.status).toBe(502);
    expect(customResponse.headers.get("x-should-retry")).toBe("false");
    expect(calls).toHaveLength(0);
  });

  test("enforces maxCalls across calls through the DO storage counter", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => new Response("{}", { status: 200 }));
    const { deps, map } = makeDeps(db, { record: baseRecord({ maxCalls: 1 }), fetchImpl });

    const first = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(first.status).toBe(200);
    expect(map.get(LLM_PROXY_CALLS_KEY)).toBe(1);

    const second = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(second.status).toBe(429);
    expect(second.headers.get("x-should-retry")).toBe("false");
    expect(calls).toHaveLength(1);
    expect(map.get(LLM_PROXY_CALLS_KEY)).toBe(1);
  });
});

describe("LlmProxyGateway", () => {
  test("forwards to the sandbox DO named by props.sandboxId", async () => {
    const names: string[] = [];
    const forwarded = new Request(`https://${LLM_PROXY_HOST}/opencode-zen/v1/messages`, {
      method: "POST",
    });
    const stub = {
      fetch: async (request: Request) => {
        expect(request).toBe(forwarded);
        return new Response("ok", { status: 200 });
      },
    };
    const namespace = {
      getByName: (name: string) => {
        names.push(name);
        return stub;
      },
    };
    const gateway = new LlmProxyGateway(
      { props: { sandboxId: "review-attempt-xyz" } } as never,
      { SANDBOX: namespace } as never,
    );

    const response = await gateway.fetch(forwarded);
    expect(names).toEqual(["review-attempt-xyz"]);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  test("fails closed with 502 and x-should-retry: false when the sandbox namespace is absent", async () => {
    const gateway = new LlmProxyGateway(
      { props: { sandboxId: "review-attempt-xyz" } } as never,
      {} as never,
    );
    const response = await gateway.fetch(
      new Request(`https://${LLM_PROXY_HOST}/opencode-zen/v1/messages`, { method: "POST" }),
    );
    expect(response.status).toBe(502);
    expect(response.headers.get("x-should-retry")).toBe("false");
  });
});
