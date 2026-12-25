import { describe, expect, test, vi } from "bun:test";
import type { D1Database, DurableObjectNamespace, DurableObjectStorage } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import {
  mintCapabilityToken,
  type CapabilityRecord,
  type ProxyProviderRecord,
} from "../../packages/shared/src/capability-token";
import { LLM_PROXY_HOST } from "../../packages/shared/src/provider-auth";
import { PROVIDER_CATALOG } from "../../src/contracts/provider-catalog.generated";
import { createAppConfigStore, providerKeyId } from "../../src/dashboard/app-config-store";
import { DEFAULT_LLM_PROXY_POLICY, type LlmProxyPolicy } from "../../packages/shared/src/llm-proxy-policy";
import type { AttemptEventInput } from "../../src/contracts/log-event";
import { createMigratedTestD1, syncSplitPair, type TestD1 } from "../store/helpers";

// Dynamic import: the cloudflare:workers mock must register before the proxy
// module (and the WorkerEntrypoint base it extends) is evaluated.
const {
  handleLlmProxyRequest,
  LlmProxyGateway,
  LLM_PROXY_CALLS_KEY,
  LLM_PROXY_RECORD_KEY,
  LLM_PROXY_KEY_RETRY_MS_KEY,
  SSE_FRAME_MAX_BYTES,
} = await import("../../src/worker/llm-proxy");
import type { LlmProxyDeps } from "../../src/worker/llm-proxy";
// Same mock-ordering reason: key-cooldown extends the mocked DurableObject base.
const { cooldownDurationMs } = await import("../../src/worker/key-cooldown");
import type { CooldownRecord, KeyCooldownClient } from "../../src/worker/key-cooldown";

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
  let chain: Promise<unknown> = Promise.resolve();
  const get = async <T>(key: string) => map.get(key) as T | undefined;
  const put = async (key: string, value: unknown) => {
    map.set(key, value);
  };
  const storage = {
    get,
    put,
    transaction: async <T>(
      closure: (txn: {
        get: <K>(key: string) => Promise<K | undefined>;
        put: (key: string, value: unknown) => Promise<void>;
      }) => Promise<T>,
    ): Promise<T> => {
      // Durable Object storage serializes transactions; the fake chains them
      // so concurrent callers observe an atomic read-modify-write.
      const run = chain.then(() => closure({ get, put }));
      chain = run.catch(() => undefined);
      return run;
    },
  } as unknown as DurableObjectStorage;
  return { storage, map };
}

function makeCooldownClient(active: Record<string, CooldownRecord> = {}): {
  client: KeyCooldownClient;
  calls: {
    getActiveMany: Array<{ provider: string; keyIds: readonly string[]; nowMs: number }>;
    recordFailure: Array<Record<string, unknown>>;
  };
  failures: Map<string, CooldownRecord>;
} {
  const calls = {
    getActiveMany: [] as Array<{ provider: string; keyIds: readonly string[]; nowMs: number }>,
    recordFailure: [] as Array<Record<string, unknown>>,
  };
  const failures = new Map<string, CooldownRecord>();
  const client: KeyCooldownClient = {
    async getActiveMany(provider, keyIds, nowMs) {
      calls.getActiveMany.push({ provider, keyIds, nowMs });
      return { ...active };
    },
    async recordFailure(input) {
      calls.recordFailure.push(input as unknown as Record<string, unknown>);
      const key = `${input.provider}:${input.keyId}`;
      const previous = failures.get(key) ?? null;
      const duration = cooldownDurationMs({
        reason: input.reason,
        retryAfterHeader: input.retryAfterHeader ?? null,
        previous,
        nowMs: input.nowMs,
        policy: input.policy,
      });
      const record: CooldownRecord = {
        until_ms: Math.min(input.nowMs + duration, input.expiresAtMs),
        reason: input.reason,
        consecutive_failures:
          previous !== null && previous.until_ms > input.nowMs
            ? previous.consecutive_failures + 1
            : 1,
        generation: (previous?.generation ?? 0) + 1,
        updated_at_ms: input.nowMs,
      };
      failures.set(key, record);
      return record;
    },
  };
  return { client, calls, failures };
}

async function seedWorld(
  opts: {
    builtinKey?: string | null;
    builtinKeys?: string[];
    builtinProvider?: string;
    customKey?: string | null;
    launch?: { state: string; revoked_ms: number | null } | null;
    handoffDigest?: string;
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
  if (opts.builtinKeys !== undefined) {
    for (const key of opts.builtinKeys) {
      await store.addProviderKey(authority, BOT_ID, opts.builtinProvider ?? "opencode", key);
    }
  } else if (opts.builtinKey !== null) {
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
  if (opts.handoffDigest !== undefined) {
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
         VALUES (?, ?, ?, 'created', ?, ?)`,
      )
      .run(
        `delivery-${ATTEMPT_ID}`,
        ATTEMPT_ID,
        JSON.stringify({
          knownInputAdmission: { providerConfigDigest: opts.handoffDigest },
        }),
        1_000,
        1_000,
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
  cooldown?: KeyCooldownClient;
  cooldownNamespace?: DurableObjectNamespace;
  log?: (fields: Record<string, unknown>, msg?: string) => void;
  recordEvent?: (event: AttemptEventInput) => Promise<void>;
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
    ...(overrides.cooldown === undefined ? {} : { cooldown: overrides.cooldown }),
    ...(overrides.cooldownNamespace === undefined
      ? {}
      : { cooldownNamespace: overrides.cooldownNamespace }),
    ...(overrides.log === undefined ? {} : { log: overrides.log }),
    ...(overrides.recordEvent === undefined ? {} : { recordEvent: overrides.recordEvent }),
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

    // The handler commits only once the first complete SSE frame is ready; the
    // upstream is still open after that frame, so receiving it proves pass-through.
    const responsePromise = handleLlmProxyRequest(proxyRequest(), deps);
    upstreamController.enqueue(encoder.encode("data: first\n\n"));
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(seenCallsAtFetch).toEqual([1]);

    const reader = response.body!.getReader();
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
    expect(response.headers.get("x-should-retry")).toBe("false");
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
    expect(response.headers.get("x-should-retry")).toBe("false");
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
    expect(response.headers.get("x-should-retry")).toBe("false");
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

  test("preserves 400 without x-should-retry and marks exhausted 401/429/500 with x-should-retry: false", async () => {
    const db = await seedWorld();
    for (const status of [400, 401, 429, 500]) {
      const { fetchImpl, calls } = countingFetch(
        () => new Response("upstream said no", { status, headers: { "content-type": "text/plain" } }),
      );
      const { deps } = makeDeps(db, { fetchImpl });
      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(status);
      expect(response.headers.get("x-should-retry")).toBe(status === 400 ? null : "false");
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

describe("handleLlmProxyRequest — multi-key rotation, cooldown, budgets and telemetry", () => {
  const NOW = 1_700_000_000_000;

  function policyWith(overrides: Partial<LlmProxyPolicy>): LlmProxyPolicy {
    return { ...DEFAULT_LLM_PROXY_POLICY, ...overrides };
  }

  function captureEvents(): {
    events: AttemptEventInput[];
    recordEvent: (event: AttemptEventInput) => Promise<void>;
  } {
    const events: AttemptEventInput[] = [];
    return {
      events,
      recordEvent: async (event) => {
        events.push(event);
      },
    };
  }

  function controlledSse(): {
    stream: ReadableStream<Uint8Array>;
    controller: () => ReadableStreamDefaultController<Uint8Array>;
    isCanceled: () => boolean;
  } {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        canceled = true;
      },
    });
    return { stream, controller: () => controller, isCanceled: () => canceled };
  }

  function failingStreamResponse(
    status: number,
    headers: Record<string, string>,
    error: unknown,
  ): Response {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(error);
        },
      }),
      { status, headers },
    );
  }

  test("rotates on 401 to the next key, records cooldown for the failed key, and emits key_id-only telemetry", async () => {
    const key1 = "fixture-pool-key-one-1111";
    const key2 = "fixture-pool-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls, failures } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let index = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      index += 1;
      if (index === 1) {
        return new Response(`invalid key ${key1}`, {
          status: 401,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify({ ok: true }));
    expect(calls).toHaveLength(2);
    const firstUsed = new Headers(calls[0]!.init.headers).get("x-api-key")!;
    const secondUsed = new Headers(calls[1]!.init.headers).get("x-api-key")!;
    expect([firstUsed, secondUsed].sort()).toEqual([key1, key2].sort());

    const firstId = await providerKeyId(firstUsed);
    const secondId = await providerKeyId(secondUsed);
    expect(cooldownCalls.recordFailure).toHaveLength(1);
    expect(cooldownCalls.recordFailure[0]).toMatchObject({
      provider: "opencode-zen",
      keyId: firstId,
      reason: "http_401",
    });
    expect(cooldownCalls.getActiveMany[0]!.provider).toBe("opencode-zen");
    expect([...(cooldownCalls.getActiveMany[0]!.keyIds)].sort()).toEqual([firstId, secondId].sort());

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.source).toBe("proxy");
      expect(event.event).toBe("proxy_key_attempt");
      expect(event.phase).toBe("review");
      expect(event.stage).toBe("sandbox");
      expect(event.attempt_id).toBe(ATTEMPT_ID);
      expect(event.workflow_instance).toBe(ATTEMPT_ID);
    }
    const data0 = events[0]!.data!;
    for (const field of [
      "request_id",
      "provider",
      "model",
      "key_id",
      "key_index",
      "key_attempt",
      "pool_size",
      "status",
      "reason",
      "first_byte_forwarded",
      "will_retry",
      "cooldown_until_ms",
      "fallback_reserve_remaining_ms",
      "scrubbed",
    ]) {
      expect(data0).toHaveProperty(field);
    }
    expect(data0.provider).toBe("opencode-zen");
    expect(data0.model).toBe("claude-fixture");
    expect(typeof data0.request_id).toBe("string");
    expect(data0.key_id).toBe(firstId);
    expect(String(data0.key_id)).toMatch(/^[0-9a-f]{16}$/);
    expect(data0.key_index).toBe(0);
    expect(data0.key_attempt).toBe(1);
    expect(data0.pool_size).toBe(2);
    expect(data0.status).toBe(401);
    expect(data0.reason).toBe("http_401");
    expect(data0.first_byte_forwarded).toBe(false);
    expect(data0.will_retry).toBe(true);
    expect(typeof data0.cooldown_until_ms).toBe("number");
    expect(typeof data0.fallback_reserve_remaining_ms).toBe("number");
    expect(data0.scrubbed).toBe(true);

    const data1 = events[1]!.data!;
    expect(data1.key_id).toBe(secondId);
    expect(data1.key_index).toBe(1);
    expect(data1.key_attempt).toBe(2);
    expect(data1.status).toBe(200);
    expect(data1.reason).toBe("ok");
    expect(data1.first_byte_forwarded).toBe(true);
    expect(data1.will_retry).toBe(false);
    expect(data1.cooldown_until_ms).toBeNull();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(key1);
    expect(serialized).not.toContain(key2);
    const stored = JSON.stringify([...failures.values()]);
    expect(stored).not.toContain(key1);
    expect(stored).not.toContain(key2);
    expect(stored).not.toContain("invalid key");
  });

  test("rotates on 403 and picks the generic vs revoked credential cooldown TTL", async () => {
    const key1 = "fixture-403-key-one-1111";
    const key2 = "fixture-403-key-two-2222";
    const cases = [
      ["forbidden by policy", DEFAULT_LLM_PROXY_POLICY.cooldownForbiddenGenericMs, "http_403"],
      ["API key has been revoked", DEFAULT_LLM_PROXY_POLICY.cooldownForbiddenCredentialMs, "http_403_revoked"],
    ] as const;
    for (const [body, expectedDuration, expectedReason] of cases) {
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const { client, calls: cooldownCalls, failures } = makeCooldownClient();
      let index = 0;
      const fetchImpl = (async () => {
        index += 1;
        if (index === 1) {
          return new Response(body, { status: 403, headers: { "content-type": "text/plain" } });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const { deps } = makeDeps(db, { fetchImpl, cooldown: client, nowMs: () => NOW });

      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(200);
      expect(cooldownCalls.recordFailure).toHaveLength(1);
      const input = cooldownCalls.recordFailure[0]!;
      expect(input.reason).toBe(expectedReason);
      expect("bodyText" in input).toBe(false);
      const record = failures.get(`opencode-zen:${String(input.keyId)}`)!;
      expect(record.until_ms - NOW).toBe(expectedDuration);
    }
  });

  test("rotates on 429 and clamps Retry-After into the policy bounds", async () => {
    const key1 = "fixture-429-key-one-1111";
    const key2 = "fixture-429-key-two-2222";
    const cases: Array<[string, number]> = [
      ["2", 2_000],
      ["0", DEFAULT_LLM_PROXY_POLICY.cooldownRateLimitMinMs],
      ["999999", DEFAULT_LLM_PROXY_POLICY.cooldownRateLimitMaxMs],
    ];
    for (const [retryAfter, expectedDuration] of cases) {
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const { client, calls: cooldownCalls, failures } = makeCooldownClient();
      let index = 0;
      const fetchImpl = (async () => {
        index += 1;
        if (index === 1) {
          return new Response("slow down", {
            status: 429,
            headers: { "content-type": "text/plain", "retry-after": retryAfter },
          });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const { deps } = makeDeps(db, { fetchImpl, cooldown: client, nowMs: () => NOW });

      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(200);
      expect(cooldownCalls.recordFailure).toHaveLength(1);
      const input = cooldownCalls.recordFailure[0]!;
      expect(input.reason).toBe("http_429");
      expect(input.retryAfterHeader).toBe(retryAfter);
      const record = failures.get(`opencode-zen:${String(input.keyId)}`)!;
      expect(record.until_ms - NOW).toBe(expectedDuration);
    }
  });

  test("rotates on 5xx and backs off exponentially for a repeated key failure", async () => {
    const key1 = "fixture-5xx-key-one-1111";
    const key2 = "fixture-5xx-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls, failures } = makeCooldownClient();
    let index = 0;
    const fetchImpl = (async () => {
      index += 1;
      if (index === 1) return new Response("boom", { status: 500, headers: { "content-type": "text/plain" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client, nowMs: () => NOW });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(200);
    expect(cooldownCalls.recordFailure).toHaveLength(1);
    const firstInput = cooldownCalls.recordFailure[0]!;
    expect(firstInput.reason).toBe("http_5xx");
    const firstRecord = failures.get(`opencode-zen:${String(firstInput.keyId)}`)!;
    expect(firstRecord.until_ms - NOW).toBe(DEFAULT_LLM_PROXY_POLICY.cooldownServerErrorBaseMs);

    const singleDb = await seedWorld({ builtinKey: key1 });
    const single = makeCooldownClient();
    const singleFetch = (async () =>
      new Response("boom", { status: 500, headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const singleDeps = makeDeps(singleDb, {
      fetchImpl: singleFetch,
      cooldown: single.client,
      nowMs: () => NOW,
      record: baseRecord({ maxCalls: 5 }),
    });
    expect((await handleLlmProxyRequest(proxyRequest(), singleDeps.deps)).status).toBe(500);
    const firstKeyId = await providerKeyId(key1);
    expect(single.failures.get(`opencode-zen:${firstKeyId}`)!.until_ms - NOW).toBe(
      DEFAULT_LLM_PROXY_POLICY.cooldownServerErrorBaseMs,
    );
    expect((await handleLlmProxyRequest(proxyRequest(), singleDeps.deps)).status).toBe(500);
    const second = single.failures.get(`opencode-zen:${firstKeyId}`)!;
    expect(second.consecutive_failures).toBe(2);
    expect(second.until_ms - NOW).toBe(DEFAULT_LLM_PROXY_POLICY.cooldownServerErrorBaseMs * 2);
  });

  test("rotates on fetch throws and timeouts", async () => {
    const key1 = "fixture-throw-key-one-1111";
    const key2 = "fixture-throw-key-two-2222";
    for (const error of [
      new TypeError("fetch failed"),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    ]) {
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const { client, calls: cooldownCalls } = makeCooldownClient();
      const { events, recordEvent } = captureEvents();
      let index = 0;
      const fetchImpl = (async () => {
        index += 1;
        if (index === 1) throw error;
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent, nowMs: () => NOW });

      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(200);
      expect(cooldownCalls.recordFailure).toHaveLength(1);
      expect(cooldownCalls.recordFailure[0]!.reason).toBe("connect_reset");
      expect(events).toHaveLength(2);
      expect(events[0]!.data!.reason).toBe("connect_reset");
      expect(events[0]!.data!.status).toBeNull();
      expect(events[0]!.data!.will_retry).toBe(true);
    }
  });

  test("rotates when a 2xx response drops before the first byte", async () => {
    const key1 = "fixture-drop-key-one-1111";
    const key2 = "fixture-drop-key-two-2222";
    const responses = [
      () =>
        failingStreamResponse(
          200,
          { "content-type": "application/json" },
          new TypeError("connection reset"),
        ),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ];
    for (const firstResponse of responses) {
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const { client, calls: cooldownCalls } = makeCooldownClient();
      const { events, recordEvent } = captureEvents();
      let index = 0;
      const fetchImpl = (async () => {
        index += 1;
        if (index === 1) return firstResponse();
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent, nowMs: () => NOW });

      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(200);
      expect(cooldownCalls.recordFailure).toHaveLength(1);
      expect(cooldownCalls.recordFailure[0]!.reason).toBe("connect_reset");
      expect(events[0]!.data!.reason).toBe("connect_reset");
      expect(events[0]!.data!.status).toBe(200);
      expect(events[0]!.data!.first_byte_forwarded).toBe(false);
      expect(events[0]!.data!.will_retry).toBe(true);
    }
  });

  test("keeps a long 2xx SSE stream open past preFirstByteAttemptTimeoutMs after the first frame", async () => {
    const db = await seedWorld();
    const { client, calls: cooldownCalls } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let aborted = false;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) {
        throw new Error("expected upstream abort signal");
      }
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(encoder.encode("data: first\n\n"));
          setTimeout(() => {
            if (aborted) return;
            c.enqueue(encoder.encode("data: second\n\n"));
            c.close();
          }, 80);
        },
      });
      signal.addEventListener("abort", () => {
        aborted = true;
        controller.error(signal.reason ?? new Error("aborted"));
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const { deps } = makeDeps(db, {
      fetchImpl,
      cooldown: client,
      recordEvent,
      nowMs: () => NOW,
      record: baseRecord({ policy: policyWith({ preFirstByteAttemptTimeoutMs: 30 }) }),
    });

    vi.useFakeTimers();
    try {
      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(decoder.decode((await reader.read()).value)).toBe("data: first\n\n");
      // The pre-first-byte window has elapsed; the committed stream must still be live.
      vi.advanceTimersByTime(30);
      await Promise.resolve();
      expect(aborted).toBe(false);
      vi.advanceTimersByTime(50);
      expect(decoder.decode((await reader.read()).value)).toBe("data: second\n\n");
      expect((await reader.read()).done).toBe(true);
      expect(aborted).toBe(false);
      expect(cooldownCalls.recordFailure).toHaveLength(0);
      expect(events.map((event) => event.data!.reason)).toEqual(["ok"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("aborts an attempt whose first frame misses preFirstByteAttemptTimeoutMs", async () => {
    const key1 = "fixture-timeout-key-one-1111";
    const key2 = "fixture-timeout-key-two-2222";
    const policy = policyWith({ preFirstByteAttemptTimeoutMs: 30 });
    const hangingResponse = (init: RequestInit | undefined, started: () => void): Response => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) {
        throw new Error("expected upstream abort signal");
      }
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      signal.addEventListener("abort", () => {
        controller.error(signal.reason ?? new Error("aborted"));
      });
      started();
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    vi.useFakeTimers();
    try {
      // Single-key pool: the pre-first-byte timeout surfaces as 504 upstream_timeout.
      const singleDb = await seedWorld({ builtinKey: key1 });
      const singleCooldown = makeCooldownClient();
      const singleEvents = captureEvents();
      const singleStarted = Promise.withResolvers<void>();
      const singleFetch = (async (_url: string | URL | Request, init?: RequestInit) =>
        hangingResponse(init, singleStarted.resolve)) as unknown as typeof fetch;
      const single = makeDeps(singleDb, {
        fetchImpl: singleFetch,
        cooldown: singleCooldown.client,
        recordEvent: singleEvents.recordEvent,
        record: baseRecord({ policy }),
        nowMs: () => NOW,
      });
      const singlePending = handleLlmProxyRequest(proxyRequest(), single.deps);
      await singleStarted.promise;
      vi.advanceTimersByTime(30);
      const timedOut = await singlePending;
      expect(timedOut.status).toBe(504);
      expect(timedOut.headers.get("x-should-retry")).toBe("false");
      expect(JSON.parse(await timedOut.text())).toEqual({ error: "upstream_timeout" });
      expect(singleCooldown.calls.recordFailure).toHaveLength(1);
      expect(singleCooldown.calls.recordFailure[0]!.reason).toBe("connect_reset");
      expect(singleEvents.events).toHaveLength(1);
      expect(singleEvents.events[0]!.data!.reason).toBe("connect_reset");
      expect(singleEvents.events[0]!.data!.first_byte_forwarded).toBe(false);
      expect(singleEvents.events[0]!.data!.will_retry).toBe(false);

      // Two-key pool: the timed-out attempt rotates to the next key.
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const cooldown = makeCooldownClient();
      const { events, recordEvent } = captureEvents();
      const started = Promise.withResolvers<void>();
      let index = 0;
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        index += 1;
        if (index === 1) return hangingResponse(init, started.resolve);
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      const { deps } = makeDeps(db, {
        fetchImpl,
        cooldown: cooldown.client,
        recordEvent,
        record: baseRecord({ policy }),
        nowMs: () => NOW,
      });

      const rotatedPending = handleLlmProxyRequest(proxyRequest(), deps);
      await started.promise;
      vi.advanceTimersByTime(30);
      const rotated = await rotatedPending;
      expect(rotated.status).toBe(200);
      expect(await rotated.text()).toBe("{}");
      expect(index).toBe(2);
      expect(cooldown.calls.recordFailure).toHaveLength(1);
      expect(cooldown.calls.recordFailure[0]!.reason).toBe("connect_reset");
      expect(events).toHaveLength(2);
      expect(events[0]!.data!.reason).toBe("connect_reset");
      expect(events[0]!.data!.first_byte_forwarded).toBe(false);
      expect(events[0]!.data!.will_retry).toBe(true);
      expect(events[1]!.data!.reason).toBe("ok");
      expect(events[1]!.data!.first_byte_forwarded).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("passes through a bodyless 204 as success without rotation or cooldown", async () => {
    const key1 = "fixture-204-key-one-1111";
    const key2 = "fixture-204-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(() => new Response(null, { status: 204 }));
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(calls).toHaveLength(1);
    expect(cooldownCalls.recordFailure).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.data!.status).toBe(204);
    expect(events[0]!.data!.reason).toBe("ok");
    expect(events[0]!.data!.first_byte_forwarded).toBe(false);
    expect(events[0]!.data!.will_retry).toBe(false);
  });

  test("passes through a bodyless 205 as success without rotation or cooldown", async () => {
    const key1 = "fixture-205-key-one-1111";
    const key2 = "fixture-205-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(() => new Response(null, { status: 205 }));
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    expect(calls).toHaveLength(1);
    expect(cooldownCalls.recordFailure).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.data!.status).toBe(205);
    expect(events[0]!.data!.reason).toBe("ok");
    expect(events[0]!.data!.first_byte_forwarded).toBe(false);
    expect(events[0]!.data!.will_retry).toBe(false);
  });

  test("accumulates per-attempt key-retry time atomically across concurrent requests", async () => {
    const key1 = "fixture-concurrent-retry-one-1111";
    const key2 = "fixture-concurrent-retry-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    let currentNow = NOW;
    let fetchCount = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const fetchImpl = (async () => {
      fetchCount += 1;
      if (fetchCount <= 2) {
        if (fetchCount === 2) {
          currentNow = NOW + 10;
          release();
        }
        await gate;
        return new Response("denied", { status: 401, headers: { "content-type": "text/plain" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const { deps, map } = makeDeps(db, {
      fetchImpl,
      cooldown: client,
      recordEvent,
      nowMs: () => currentNow,
      record: baseRecord({ policy: policyWith({ keyRetryTotalBudgetPerReviewAttemptMs: 15 }) }),
    });

    const responses = await Promise.all([
      handleLlmProxyRequest(proxyRequest(), deps),
      handleLlmProxyRequest(proxyRequest(), deps),
    ]);
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 401]);
    expect(fetchCount).toBe(3);
    expect(cooldownCalls.recordFailure).toHaveLength(2);
    expect(map.get(LLM_PROXY_KEY_RETRY_MS_KEY)).toBe(10);
    const firstAttempts = events.filter((event) => event.data!.key_attempt === 1);
    expect(firstAttempts).toHaveLength(2);
    expect(firstAttempts.map((event) => event.data!.will_retry).sort()).toEqual([false, true]);
  });

  test("does not rotate on 400 (including context-length) and adds no x-should-retry", async () => {
    const key1 = "fixture-400-key-one-1111";
    const key2 = "fixture-400-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(
      () =>
        new Response("maximum context length exceeded", {
          status: 400,
          headers: { "content-type": "text/plain" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(400);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(cooldownCalls.recordFailure).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.data!.reason).toBe("context_length");
    expect(events[0]!.data!.will_retry).toBe(false);
  });

  test("does not rotate on other non-retryable 4xx statuses", async () => {
    const key1 = "fixture-4xx-key-one-1111";
    const key2 = "fixture-4xx-key-two-2222";
    for (const status of [402, 404, 422]) {
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const { client, calls: cooldownCalls } = makeCooldownClient();
      const { events, recordEvent } = captureEvents();
      const { fetchImpl, calls } = countingFetch(
        () => new Response("nope", { status, headers: { "content-type": "text/plain" } }),
      );
      const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent });

      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(status);
      expect(response.headers.get("x-should-retry")).toBeNull();
      expect(await response.text()).toBe("nope");
      expect(calls).toHaveLength(1);
      expect(cooldownCalls.recordFailure).toHaveLength(0);
      expect(events[0]!.data!.reason).toBe("bad_request");
    }
  });

  test("does not rotate or cool down after the first SSE byte; emits post_first_byte telemetry", async () => {
    const key1 = "fixture-sse-key-one-1111";
    const key2 = "fixture-sse-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const sse = controlledSse();
    const { fetchImpl, calls } = countingFetch(
      () =>
        new Response(sse.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent });

    const pending = handleLlmProxyRequest(proxyRequest(), deps);
    sse.controller().enqueue(new TextEncoder().encode("data: ok\n\n"));
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: ok\n\n");

    sse.controller().error(new Error("upstream reset"));
    await expect(reader.read()).rejects.toThrow();

    expect(calls).toHaveLength(1);
    expect(cooldownCalls.recordFailure).toHaveLength(0);
    expect(events).toHaveLength(2);
    expect(events[0]!.data!.reason).toBe("ok");
    expect(events[1]!.data!.reason).toBe("post_first_byte");
    expect(events[1]!.data!.first_byte_forwarded).toBe(true);
    expect(events[1]!.data!.will_retry).toBe(false);
    expect(events[1]!.data!.scrubbed).toBe(true);
  });

  test("emits scrubbed: false for a non-SSE post-first-byte stream failure", async () => {
    const db = await seedWorld();
    const { events, recordEvent } = captureEvents();
    const body = controlledSse();
    const { fetchImpl, calls } = countingFetch(
      () =>
        new Response(body.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl, recordEvent });

    const pending = handleLlmProxyRequest(proxyRequest(), deps);
    body.controller().enqueue(new TextEncoder().encode('{"partial":'));
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('{"partial":');

    body.controller().error(new Error("upstream reset"));
    await expect(reader.read()).rejects.toThrow();

    expect(calls).toHaveLength(1);
    expect(events).toHaveLength(2);
    expect(events[0]!.data!.reason).toBe("ok");
    expect(events[0]!.data!.scrubbed).toBe(false);
    expect(events[1]!.data!.reason).toBe("post_first_byte");
    expect(events[1]!.data!.first_byte_forwarded).toBe(true);
    expect(events[1]!.data!.scrubbed).toBe(false);
  });

  test("returns the last real status with x-should-retry: false when the pool is exhausted", async () => {
    const key1 = "fixture-exhaust-key-one-1111";
    const key2 = "fixture-exhaust-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const { client, calls: cooldownCalls } = makeCooldownClient();
    let index = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      index += 1;
      const used = new Headers(init?.headers).get("x-api-key");
      return new Response(`upstream rejected ${used}`, {
        status: 401,
        headers: { "content-type": "text/plain" },
      });
    }) as unknown as typeof fetch;
    const { deps } = makeDeps(db, { fetchImpl, cooldown: client });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const text = await response.text();
    expect(text).not.toContain(key1);
    expect(text).not.toContain(key2);
    expect(text).toContain("[REDACTED]");
    expect(index).toBe(2);
    expect(cooldownCalls.recordFailure).toHaveLength(2);
  });

  test("returns 429 with the earliest Retry-After when every key is cooled", async () => {
    const key1 = "fixture-cooled-key-one-1111";
    const key2 = "fixture-cooled-key-two-2222";
    const db = await seedWorld({ builtinKeys: [key1, key2] });
    const id1 = await providerKeyId(key1);
    const id2 = await providerKeyId(key2);
    const active: Record<string, CooldownRecord> = {
      [id1]: {
        until_ms: NOW + 5_000,
        reason: "http_401",
        consecutive_failures: 1,
        generation: 1,
        updated_at_ms: NOW - 100,
      },
      [id2]: {
        until_ms: NOW + 3_000,
        reason: "http_429",
        consecutive_failures: 1,
        generation: 1,
        updated_at_ms: NOW - 100,
      },
    };
    const { client, calls: cooldownCalls } = makeCooldownClient(active);
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const { deps } = makeDeps(db, {
      fetchImpl,
      cooldown: client,
      recordEvent,
      nowMs: () => NOW,
    });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBe("3");
    expect(JSON.parse(await response.text())).toEqual({ error: "cooldown" });
    expect(calls).toHaveLength(0);
    expect(cooldownCalls.recordFailure).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.data!.reason).toBe("cooldown");
    expect(events[0]!.data!.cooldown_until_ms).toBe(NOW + 3_000);
  });

  test("refuses with 504 deadline and zero upstream calls when remaining_ms <= 1000", async () => {
    const db = await seedWorld();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    const { deps } = makeDeps(db, {
      fetchImpl,
      recordEvent,
      nowMs: () => NOW,
      record: baseRecord({ expiresAt: NOW + 1000 }),
    });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(await response.text())).toEqual({ error: "deadline" });
    expect(calls).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.data!.reason).toBe("deadline");
    expect(events[0]!.data!.key_attempt).toBe(0);
  });

  test("stops rotating when the per-attempt key-retry budget is spent", async () => {
    const key1 = "fixture-budget-key-one-1111";
    const key2 = "fixture-budget-key-two-2222";
    for (const variant of ["zero-policy", "spent-storage"] as const) {
      const db = await seedWorld({ builtinKeys: [key1, key2] });
      const { client, calls: cooldownCalls } = makeCooldownClient();
      const { events, recordEvent } = captureEvents();
      const { fetchImpl, calls } = countingFetch(
        () => new Response("denied", { status: 401, headers: { "content-type": "text/plain" } }),
      );
      const record =
        variant === "zero-policy"
          ? baseRecord({ policy: policyWith({ keyRetryTotalBudgetPerReviewAttemptMs: 0 }) })
          : baseRecord();
      const { deps, map } = makeDeps(db, { fetchImpl, cooldown: client, recordEvent, record });
      if (variant === "spent-storage") {
        map.set(
          LLM_PROXY_KEY_RETRY_MS_KEY,
          DEFAULT_LLM_PROXY_POLICY.keyRetryTotalBudgetPerReviewAttemptMs,
        );
      }

      const response = await handleLlmProxyRequest(proxyRequest(), deps);
      expect(response.status).toBe(401);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(calls).toHaveLength(1);
      expect(cooldownCalls.recordFailure).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(events[0]!.data!.will_retry).toBe(false);
    }
  });

  test("caps upstream calls at maxKeyAttempts", async () => {
    const keys = ["fixture-cap-key-one-1111", "fixture-cap-key-two-2222", "fixture-cap-key-three-3333"];
    const db = await seedWorld({ builtinKeys: keys });
    const { client } = makeCooldownClient();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(
      () => new Response("denied", { status: 401, headers: { "content-type": "text/plain" } }),
    );
    const { deps } = makeDeps(db, {
      fetchImpl,
      cooldown: client,
      recordEvent,
      record: baseRecord({ policy: policyWith({ maxKeyAttempts: 2 }) }),
    });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(calls).toHaveLength(2);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.data!.key_attempt)).toEqual([1, 2]);
  });

  test("increments maxCalls atomically so only one concurrent request wins", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { deps, map } = makeDeps(db, {
      fetchImpl,
      record: baseRecord({ maxCalls: 1 }),
    });

    const responses = await Promise.all([
      handleLlmProxyRequest(proxyRequest(), deps),
      handleLlmProxyRequest(proxyRequest(), deps),
    ]);
    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429]);
    const rejected = responses.find((response) => response.status === 429)!;
    expect(rejected.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(await rejected.text())).toEqual({ error: "max_calls" });
    expect(calls).toHaveLength(1);
    expect(map.get(LLM_PROXY_CALLS_KEY)).toBe(1);
  });

  test("rejects an oversized request body by Content-Length and by streamed bytes with 413", async () => {
    const db = await seedWorld();
    const limit = 65_536;
    const policy = policyWith({ maxRequestBodyBytes: limit });
    const requestUrl = `https://${LLM_PROXY_HOST}/${BUILTIN_PROVIDER.id}/v1/messages`;
    const big = "x".repeat(limit + 10);

    const makeRequests: Array<() => Request> = [
      () =>
        new Request(requestUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
            "content-length": String(limit + 10),
          },
          body: big,
        }),
      () =>
        new Request(requestUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(big));
              controller.close();
            },
          }),
          duplex: "half",
        } as RequestInit) as unknown as Request,
    ];

    for (const makeRequest of makeRequests) {
      const { fetchImpl, calls } = countingFetch(() => new Response("never"));
      const { deps, map } = makeDeps(db, { fetchImpl, record: baseRecord({ policy }) });
      const response = await handleLlmProxyRequest(makeRequest(), deps);
      expect(response.status).toBe(413);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(JSON.parse(await response.text())).toEqual({ error: "request_too_large" });
      expect(calls).toHaveLength(0);
      expect(map.get(LLM_PROXY_CALLS_KEY)).toBe(0);
    }
  });

  test("scrubs real keys used as JSON object keys as well as values", async () => {
    const db = await seedWorld();
    const payload = `{"error":{"message":"bad"},"${ESCAPED_BUILTIN_KEY}":"v","nested":{"${ESCAPED_BUILTIN_KEY}":"w"}}`;
    const { fetchImpl } = countingFetch(
      () => new Response(payload, { status: 400, headers: { "content-type": "application/json" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toContain(BUILTIN_KEY);
    expect(text).not.toContain(ESCAPED_BUILTIN_KEY);
    expect(text).toContain("[REDACTED]");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["[REDACTED]"]).toBe("v");
    expect(parsed.nested).toEqual({ "[REDACTED]": "w" });
  });

  test("forwards content-encoding on 2xx and drops it on non-2xx error bodies", async () => {
    const db = await seedWorld();
    const ok = countingFetch(
      () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
        }),
    );
    const okResponse = await handleLlmProxyRequest(
      proxyRequest(),
      makeDeps(db, { fetchImpl: ok.fetchImpl }).deps,
    );
    expect(okResponse.status).toBe(200);
    expect(okResponse.headers.get("content-encoding")).toBe("gzip");
    await okResponse.text();

    const failed = countingFetch(
      () =>
        new Response("denied", {
          status: 401,
          headers: { "content-type": "text/plain", "content-encoding": "gzip" },
        }),
    );
    const failedResponse = await handleLlmProxyRequest(
      proxyRequest(),
      makeDeps(db, { fetchImpl: failed.fetchImpl }).deps,
    );
    expect(failedResponse.status).toBe(401);
    expect(failedResponse.headers.get("content-encoding")).toBeNull();
  });

  test("scrubs SSE frames per complete frame: exact keys normally, exact plus shapes on error frames", async () => {
    const db = await seedWorld();
    const normalFrame = `data: ${JSON.stringify({ content: `key ${BUILTIN_KEY}` })}\n\n`;
    const eventErrorFrame = `event: error\ndata: ${JSON.stringify({
      error: `key ${BUILTIN_KEY} sk-ssefixture12345678`,
    })}\n\n`;
    const dataErrorFrame = `data: ${JSON.stringify({ error: "sk-ssefixture99999999" })}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of [normalFrame, eventErrorFrame, dataErrorFrame]) {
          controller.enqueue(new TextEncoder().encode(frame));
        }
        controller.close();
      },
    });
    const { fetchImpl } = countingFetch(
      () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(BUILTIN_KEY);
    expect(text).not.toContain(ESCAPED_BUILTIN_KEY);
    expect(text).not.toContain("sk-ssefixture12345678");
    expect(text).not.toContain("sk-ssefixture99999999");
    expect(text).toContain("[REDACTED]");
    expect(text.endsWith("\n\n")).toBe(true);
  });

  test("errors and cancels the SSE stream when a post-first-byte frame exceeds SSE_FRAME_MAX_BYTES", async () => {
    const db = await seedWorld();
    const { events, recordEvent } = captureEvents();
    const sse = controlledSse();
    const { fetchImpl, calls } = countingFetch(
      () => new Response(sse.stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl, recordEvent });

    const pending = handleLlmProxyRequest(proxyRequest(), deps);
    sse.controller().enqueue(new TextEncoder().encode("data: first\n\n"));
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");

    sse.controller().enqueue(new TextEncoder().encode(`data: ${"x".repeat(SSE_FRAME_MAX_BYTES)}`));
    await expect(reader.read()).rejects.toThrow();
    expect(sse.isCanceled()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(events.some((event) => event.data!.reason === "post_first_byte")).toBe(true);
  });

  test("errors the SSE stream when the first frame exceeds SSE_FRAME_MAX_BYTES", async () => {
    const db = await seedWorld();
    const { events, recordEvent } = captureEvents();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${"y".repeat(SSE_FRAME_MAX_BYTES)}\n\n`),
        );
        controller.close();
      },
    });
    const { fetchImpl, calls } = countingFetch(
      () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl, recordEvent });

    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(200);
    await expect(response.body!.getReader().read()).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(events[0]!.data!.reason).toBe("scrub_failed");
  });

  test("fails open when cooldown reads or writes throw and records the failure", async () => {
    const key1 = "fixture-cdfail-key-one-1111";
    const key2 = "fixture-cdfail-key-two-2222";

    const readLogs: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
    const readDb = await seedWorld();
    const readClient: KeyCooldownClient = {
      async getActiveMany() {
        throw new Error("cooldown shard down");
      },
      async recordFailure() {
        throw new Error("not called");
      },
    };
    const readOk = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const readDeps = makeDeps(readDb, {
      fetchImpl: readOk.fetchImpl,
      cooldown: readClient,
      log: (fields, msg) => readLogs.push({ fields, ...(msg === undefined ? {} : { msg }) }),
    });
    const readResponse = await handleLlmProxyRequest(proxyRequest(), readDeps.deps);
    expect(readResponse.status).toBe(200);
    await readResponse.text();
    expect(readLogs.some((entry) => entry.fields.event === "cooldown_read_failed")).toBe(true);

    const writeLogs: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
    const writeDb = await seedWorld({ builtinKeys: [key1, key2] });
    const writeClient: KeyCooldownClient = {
      async getActiveMany() {
        return {};
      },
      async recordFailure() {
        throw new Error("cooldown write failed");
      },
    };
    const { events, recordEvent } = captureEvents();
    let index = 0;
    const writeFetch = (async () => {
      index += 1;
      if (index === 1) {
        return new Response("denied", { status: 401, headers: { "content-type": "text/plain" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const writeDeps = makeDeps(writeDb, {
      fetchImpl: writeFetch,
      cooldown: writeClient,
      recordEvent,
      log: (fields, msg) => writeLogs.push({ fields, ...(msg === undefined ? {} : { msg }) }),
    });
    const writeResponse = await handleLlmProxyRequest(proxyRequest(), writeDeps.deps);
    expect(writeResponse.status).toBe(200);
    await writeResponse.text();
    expect(writeLogs.some((entry) => entry.fields.event === "cooldown_write_failed")).toBe(true);
    expect(events[0]!.data!.cooldown_write_failed).toBe(true);
    expect(events[0]!.data!.cooldown_until_ms).toBeNull();
    expect(events[0]!.data!.will_retry).toBe(true);
  });

  test("rejects a token that is not in the minted capability shape with 401 and zero upstream calls", async () => {
    const { fetchImpl, calls } = countingFetch(() => new Response("never"));
    for (const token of ["not-a-capability-token", "mstcap_short"]) {
      const { deps } = makeDeps(null, { fetchImpl });
      const response = await handleLlmProxyRequest(proxyRequest({ token }), deps);
      expect(response.status).toBe(401);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(JSON.parse(await response.text())).toEqual({ error: "unauthorized" });
    }
    expect(calls).toHaveLength(0);
  });

  test("uses an injected cooldownNamespace when no client is supplied", async () => {
    const db = await seedWorld();
    const shardNames: string[] = [];
    const namespace = {
      getByName(name: string) {
        shardNames.push(name);
        return {
          getActiveMany: async () => ({}),
          recordFailure: async () => ({
            until_ms: NOW + 1000,
            reason: "http_401",
            consecutive_failures: 1,
            generation: 1,
            updated_at_ms: NOW,
          }),
        };
      },
    } as unknown as DurableObjectNamespace;
    const { fetchImpl } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl, cooldownNamespace: namespace, nowMs: () => NOW });
    const response = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(response.status).toBe(200);
    await response.text();
    expect(shardNames).toEqual([`key-cooldown:${BOT_ID}`]);
  });
});

describe("handleLlmProxyRequest — x-opencode-session injection", () => {
  const OPENCODE_GO_PROVIDER: ProxyProviderRecord = {
    id: "opencode-go",
    runtimeId: "opencode-go",
    api: "openai-completions",
    baseUrl: "https://opencode.example/go/v1",
    models: ["go-model"],
    custom: false,
  };
  const GO_ALIAS = {
    alias: "b0-opencode-go",
    botId: BOT_ID,
    providerId: "opencode-go",
    runtimeId: "opencode-go",
    custom: false,
    lanes: [{ api: "openai-completions", baseUrl: "https://opencode.example/go/v1" }],
    models: ["go-model"],
    scope: "own" as const,
    source: "byok" as const,
    multiplier: 1,
    configDigest: "digest-fixture",
    workspaceId: "default",
  };

  test("injects mstar-attemptId for non-alias opencode-zen and opencode-go when absent", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl });
    const zenResponse = await handleLlmProxyRequest(proxyRequest(), deps);
    expect(zenResponse.status).toBe(200);
    await zenResponse.text();
    expect(new Headers(calls[0]!.init.headers).get("x-opencode-session")).toBe(
      `mstar-${ATTEMPT_ID}`,
    );

    const goDb = await seedWorld({ builtinProvider: "opencode-go" });
    const goFetch = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const goRecord = baseRecord({ providers: [OPENCODE_GO_PROVIDER], models: ["go-model"] });
    const goDeps = makeDeps(goDb, { record: goRecord, fetchImpl: goFetch.fetchImpl }).deps;
    const goResponse = await handleLlmProxyRequest(
      proxyRequest({ providerId: "opencode-go", path: "/chat/completions", model: "go-model" }),
      goDeps,
    );
    expect(goResponse.status).toBe(200);
    await goResponse.text();
    expect(new Headers(goFetch.calls[0]!.init.headers).get("x-opencode-session")).toBe(
      `mstar-${ATTEMPT_ID}`,
    );
  });

  test("preserves a caller-supplied x-opencode-session header", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl });
    const response = await handleLlmProxyRequest(
      proxyRequest({ headers: { "X-OpenCode-Session": "caller-session" } }),
      deps,
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(new Headers(calls[0]!.init.headers).get("x-opencode-session")).toBe("caller-session");
  });

  test("does not inject x-opencode-session for other non-alias providers", async () => {
    const customDb = await seedWorld({ builtinKey: null, customKey: CUSTOM_KEY });
    const customFetch = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const customRecord = baseRecord({ providers: [CUSTOM_PROVIDER], models: ["custom-model"] });
    const customResponse = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "custom-lane",
        path: "/chat/completions",
        model: "custom-model",
        token: null,
        headers: { "x-api-key": TOKEN },
      }),
      makeDeps(customDb, { record: customRecord, fetchImpl: customFetch.fetchImpl }).deps,
    );
    expect(customResponse.status).toBe(200);
    await customResponse.text();
    expect(new Headers(customFetch.calls[0]!.init.headers).get("x-opencode-session")).toBeNull();

    const googleKey = "fixture-google-key-session";
    const googleDb = await seedWorld({ builtinProvider: "gemini", builtinKey: googleKey });
    const googleFetch = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const googleRecord = baseRecord({
      providers: [GOOGLE_PROVIDER],
      models: ["gemini-2.5-flash"],
    });
    const googleResponse = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "google",
        path: "/models/gemini-2.5-flash:streamGenerateContent",
        search: "?alt=sse",
        model: null,
        token: null,
        headers: { "x-goog-api-key": TOKEN },
      }),
      makeDeps(googleDb, { record: googleRecord, fetchImpl: googleFetch.fetchImpl }).deps,
    );
    expect(googleResponse.status).toBe(200);
    await googleResponse.text();
    expect(new Headers(googleFetch.calls[0]!.init.headers).get("x-opencode-session")).toBeNull();
  });

  test("injects and preserves x-opencode-session on the alias path for opencode-go", async () => {
    const db = await seedWorld({
      builtinProvider: "opencode-go",
      handoffDigest: "digest-fixture",
    });
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const record = baseRecord({
      providers: [],
      models: ["go-model"],
      workspaceId: "default",
      reviewId: "review-fixture",
      level: "default",
      deploymentMode: "self-hosted",
      configDigest: "digest-fixture",
      bots: [
        {
          botId: BOT_ID,
          workspaceId: "default",
          scope: "own",
          source: "byok",
          multiplier: 1,
          configDigest: "digest-fixture",
          keyIds: { "opencode-go": [await providerKeyId(BUILTIN_KEY)] },
        },
      ],
      aliases: [GO_ALIAS],
    });
    const { deps } = makeDeps(db, { record, fetchImpl });
    const injected = await handleLlmProxyRequest(
      proxyRequest({ providerId: "b0-opencode-go", path: "/chat/completions", model: "go-model" }),
      deps,
    );
    expect(injected.status).toBe(200);
    await injected.text();
    expect(new Headers(calls[0]!.init.headers).get("x-opencode-session")).toBe(
      `mstar-${ATTEMPT_ID}`,
    );

    const preserved = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "b0-opencode-go",
        path: "/chat/completions",
        model: "go-model",
        headers: { "x-opencode-session": "caller-alias-session" },
      }),
      makeDeps(db, { record, fetchImpl }).deps,
    );
    expect(preserved.status).toBe(200);
    await preserved.text();
    expect(new Headers(calls[1]!.init.headers).get("x-opencode-session")).toBe(
      "caller-alias-session",
    );
  });

  test("does not inject x-opencode-session on the alias path for a custom provider", async () => {
    const db = await seedWorld({
      builtinKey: null,
      customKey: CUSTOM_KEY,
      handoffDigest: "digest-fixture",
    });
    const { fetchImpl, calls } = countingFetch(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const record = baseRecord({
      providers: [],
      models: ["custom-model"],
      workspaceId: "default",
      reviewId: "review-fixture",
      level: "default",
      deploymentMode: "self-hosted",
      configDigest: "digest-fixture",
      bots: [
        {
          botId: BOT_ID,
          workspaceId: "default",
          scope: "own",
          source: "byok",
          multiplier: 1,
          configDigest: "digest-fixture",
          keyIds: { "custom-lane": [await providerKeyId(CUSTOM_KEY)] },
        },
      ],
      aliases: [
        {
          alias: "b0-custom-lane",
          botId: BOT_ID,
          providerId: "custom-lane",
          runtimeId: "custom-lane",
          custom: true,
          lanes: [{ api: "openai-completions", baseUrl: "https://api.example.com/v1" }],
          models: ["custom-model"],
          scope: "own",
          source: "byok",
          multiplier: 1,
          configDigest: "digest-fixture",
          workspaceId: "default",
        },
      ],
    });
    const response = await handleLlmProxyRequest(
      proxyRequest({
        providerId: "b0-custom-lane",
        path: "/chat/completions",
        model: "custom-model",
      }),
      makeDeps(db, { record, fetchImpl }).deps,
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(new Headers(calls[0]!.init.headers).get("x-opencode-session")).toBeNull();
  });
});
