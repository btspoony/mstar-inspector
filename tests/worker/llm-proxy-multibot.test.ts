import { describe, expect, test } from "bun:test";
import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectStorage,
} from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import {
  mintCapabilityToken,
  type CapabilityRecord,
  type ProxyAliasRecord,
  type ProxyBotRecord,
} from "../../packages/shared/src/capability-token";
import { LLM_PROXY_HOST } from "../../packages/shared/src/provider-auth";
import { createAppConfigStore, providerKeyId } from "../../src/dashboard/app-config-store";
import type { AttemptEventInput } from "../../src/contracts/log-event";
import { createMigratedTestD1, syncSplitPair, type TestD1 } from "../store/helpers";
import type { D1StatementLike } from "../../src/store/types";

const {
  handleLlmProxyRequest,
  LLM_PROXY_CALLS_KEY,
  LLM_PROXY_RECORD_KEY,
  LLM_PROXY_SEGMENTS_KEY,
  LLM_PROXY_CALL_SEQ_KEY,
} = await import("../../src/worker/llm-proxy");
import type { LlmProxyDeps } from "../../src/worker/llm-proxy";
const { cooldownDurationMs } = await import("../../src/worker/key-cooldown");
import type { CooldownRecord, KeyCooldownClient } from "../../src/worker/key-cooldown";

const TEST_KEY = Buffer.alloc(32, 37).toString("base64");
const WORKSPACE = "default";
const ATTEMPT_ID = "attempt-multibot-1";
const REVIEW_ID = "review-multibot-1";
const BOT1 = "bot-multibot-1";
const BOT2 = "bot-multibot-2";
const ALIAS1 = "b0-opencode-zen";
const ALIAS2 = "b1-opencode-zen";
const CONFIG_DIGEST = "c".repeat(64);
const KEY1 = "fixture-bot1-key-1111aaaa";
const KEY1B = "fixture-bot1-key-3333cccc";
const KEY2 = "fixture-bot2-key-2222bbbb";
const MODEL = "claude-fixture";
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const PERIOD_START = "2020-01-01T00:00:00.000Z";
const PERIOD_END = "2999-01-01T00:00:00.000Z";

const { token: TOKEN, digest: TOKEN_DIGEST } = await mintCapabilityToken();
const KEY1_ID = await providerKeyId(KEY1);
const KEY1B_ID = await providerKeyId(KEY1B);
const KEY2_ID = await providerKeyId(KEY2);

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
  return { client, calls };
}

type WorldOptions = {
  bot1Keys?: string[];
  bot2Keys?: string[];
  handoffDigest?: string;
  entitled?: boolean;
  expiredSubscription?: boolean;
};

async function seedWorld(opts: WorldOptions = {}): Promise<TestD1> {
  const db = createMigratedTestD1();
  const bots: Array<{ botId: string; appId: number; keys: string[] }> = [
    { botId: BOT1, appId: 6101, keys: opts.bot1Keys ?? [KEY1] },
    { botId: BOT2, appId: 6102, keys: opts.bot2Keys ?? [KEY2] },
  ];
  for (const bot of bots) {
    db.raw
      .prepare(
        `INSERT INTO github_apps
           (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
            status, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
      )
      .run(bot.botId, bot.appId, bot.botId);
  }
  syncSplitPair(db);
  const store = createAppConfigStore(db, TEST_KEY);
  for (const bot of bots) {
    const authority = { botId: bot.botId, workspaceId: WORKSPACE, role: "owner" as const };
    for (const key of bot.keys) {
      await store.addProviderKey(authority, bot.botId, "opencode", key);
    }
  }
  db.raw
    .prepare(
      `INSERT INTO review_launches
         (attempt_id, state, claimed_at_ms, launched_at_ms, revoked_ms)
       VALUES (?, 'launched', ?, ?, NULL)`,
    )
    .run(ATTEMPT_ID, NOW, NOW);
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
        knownInputAdmission: { providerConfigDigest: opts.handoffDigest ?? CONFIG_DIGEST },
      }),
      NOW,
      NOW,
    );
  if (opts.entitled === true || opts.expiredSubscription === true) {
    const expired = opts.expiredSubscription === true;
    const at = new Date(NOW).toISOString();
    const periodStart = expired ? "2020-01-01T00:00:00.000Z" : PERIOD_START;
    const periodEnd = expired ? "2020-02-01T00:00:00.000Z" : PERIOD_END;
    db.raw
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
         ) VALUES ('cat-pro', 'pro', '2020-01-01T00:00:00.000Z', 0, 5, 0, 1, 100000000, 0, 20, 500, ?)`,
      )
      .run(at);
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at,
           catalog_version_id, current_period_start, current_period_end
         ) VALUES (?, 'pro', 'active', ?, ?, 'cat-pro', ?, ?)`,
      )
      .run(WORKSPACE, at, at, periodStart, periodEnd);
    if (!expired) {
      db.raw
        .prepare(
          `INSERT INTO billing_credit_lots (
             id, workspace_id, source, granted_micros, remaining_micros, expires_at,
             sequence, catalog_version_id, source_ref, created_at
           ) VALUES ('lot-comp', ?, 'comp', 1000000, 1000000, NULL, 1, NULL, NULL, ?)`,
        )
        .run(WORKSPACE, at);
    }
  }
  return db;
}

function makeBots(overrides: { configDigest?: string } = {}): ProxyBotRecord[] {
  const configDigest = overrides.configDigest ?? CONFIG_DIGEST;
  return [
    {
      botId: BOT1,
      workspaceId: WORKSPACE,
      scope: "own",
      source: "byok",
      multiplier: 1,
      configDigest,
      keyIds: { "opencode-zen": [KEY1_ID] },
    },
    {
      botId: BOT2,
      workspaceId: WORKSPACE,
      scope: "shared",
      source: "shared",
      multiplier: 2,
      configDigest,
      keyIds: { "opencode-zen": [KEY2_ID] },
    },
  ];
}

function guardedD1(db: TestD1, shouldThrow: (sql: string) => boolean): TestD1 {
  const sqlByStatement = new WeakMap<object, string>();
  const tag = (sql: string, statement: D1StatementLike): D1StatementLike => {
    const wrapped: D1StatementLike = {
      bind: (...values: unknown[]) => tag(sql, statement.bind(...values)),
      first: <T>() => statement.first<T>(),
      all: <T>() => statement.all<T>(),
      run: <T>() => statement.run<T>(),
    };
    sqlByStatement.set(wrapped, sql);
    return wrapped;
  };
  return {
    prepare(sql: string) {
      if (shouldThrow(sql)) throw new Error("d1 prepare fault");
      return tag(sql, db.prepare(sql));
    },
    async batch(statements: D1StatementLike[]) {
      if (statements.some((statement) => shouldThrow(sqlByStatement.get(statement) ?? ""))) {
        throw new Error("d1 batch fault");
      }
      return db.batch(statements);
    },
  } as unknown as TestD1;
}

function makeAlias(overrides: Partial<ProxyAliasRecord> = {}): ProxyAliasRecord {
  return {
    alias: ALIAS1,
    botId: BOT1,
    providerId: "opencode-zen",
    runtimeId: "opencode-zen",
    custom: false,
    lanes: [{ api: "anthropic-messages", baseUrl: "https://opencode.example/v1" }],
    models: [MODEL],
    scope: "own",
    source: "byok",
    multiplier: 1,
    configDigest: CONFIG_DIGEST,
    workspaceId: WORKSPACE,
    ...overrides,
  };
}

function makeAlias2(overrides: Partial<ProxyAliasRecord> = {}): ProxyAliasRecord {
  return makeAlias({
    alias: ALIAS2,
    botId: BOT2,
    scope: "shared",
    source: "shared",
    multiplier: 2,
    ...overrides,
  });
}

function makeRecord(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
  return {
    attemptId: ATTEMPT_ID,
    botId: BOT1,
    tokenDigest: TOKEN_DIGEST,
    providers: [],
    models: [MODEL],
    maxCalls: 20,
    expiresAt: NOW + 3_600_000,
    workspaceId: WORKSPACE,
    appId: "app-multibot",
    reviewId: REVIEW_ID,
    level: "quick",
    deploymentMode: "self-hosted",
    configDigest: CONFIG_DIGEST,
    bots: makeBots(),
    aliases: [makeAlias(), makeAlias2()],
    ...overrides,
  };
}

type DepsOverrides = {
  db?: TestD1 | null;
  record?: CapabilityRecord | null;
  calls?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  cooldown?: KeyCooldownClient;
  cooldownNamespace?: DurableObjectNamespace;
  deploymentMode?: "saas" | "self-hosted";
  recordEvent?: (event: AttemptEventInput) => Promise<void>;
  log?: (fields: Record<string, unknown>, msg?: string) => void;
};

function makeDeps(
  db: TestD1 | null,
  overrides: DepsOverrides = {},
): { deps: LlmProxyDeps; map: Map<string, unknown>; storage: DurableObjectStorage } {
  const record = overrides.record === undefined ? makeRecord() : overrides.record;
  const initial: Record<string, unknown> = {
    [LLM_PROXY_CALLS_KEY]: overrides.calls ?? 0,
  };
  if (record !== null) initial[LLM_PROXY_RECORD_KEY] = record;
  const { storage, map } = makeStorage(initial);
  const resolvedDb = overrides.db === undefined ? db : overrides.db;
  const deps: LlmProxyDeps = {
    storage,
    revoked: false,
    db: resolvedDb === null ? undefined : (resolvedDb as unknown as D1Database),
    encryptionKey: TEST_KEY,
    fetchImpl: overrides.fetchImpl,
    nowMs: overrides.nowMs ?? (() => NOW),
    ...(overrides.cooldown === undefined ? {} : { cooldown: overrides.cooldown }),
    ...(overrides.cooldownNamespace === undefined
      ? {}
      : { cooldownNamespace: overrides.cooldownNamespace }),
    ...(overrides.deploymentMode === undefined
      ? {}
      : { deploymentMode: overrides.deploymentMode }),
    ...(overrides.recordEvent === undefined ? {} : { recordEvent: overrides.recordEvent }),
    ...(overrides.log === undefined ? {} : { log: overrides.log }),
  };
  return { deps, map, storage };
}

function aliasRequest(
  alias: string,
  opts: { model?: string; path?: string; headers?: Record<string, string> } = {},
): Request {
  return new Request(`https://${LLM_PROXY_HOST}/${alias}${opts.path ?? "/v1/messages"}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...opts.headers,
    },
    body: JSON.stringify({
      model: opts.model ?? MODEL,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
}

function okResponse(): Response {
  return new Response(JSON.stringify({ ok: true, usage: { input_tokens: 3, output_tokens: 5 } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function countingFetch(
  respond: (index: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond(calls.length);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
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

function ledgerRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw.query("SELECT * FROM proxy_call_ledger ORDER BY call_seq").all() as Array<
    Record<string, unknown>
  >;
}

function usageRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .query(
      `SELECT review_id, seq, execution_token, workspace_id, occurred_at, rp, source, bot_id
         FROM usage_events ORDER BY review_id, seq`,
    )
    .all() as Array<Record<string, unknown>>;
}

function countOf(db: TestD1, table: string): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

describe("alias routing and tenant isolation", () => {
  test("preserves a caller-supplied x-opencode-session header on alias requests", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const { deps } = makeDeps(db, { fetchImpl });
    const response = await handleLlmProxyRequest(
      aliasRequest(ALIAS1, { headers: { "x-opencode-session": "caller-session" } }),
      deps,
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0]!.init.headers).get("x-opencode-session")).toBe("caller-session");
  });

  test("routes an alias to its real bot, provider lane, key pool and per-bot cooldown shard", async () => {
    const db = await seedWorld();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const shardNames: string[] = [];
    const namespace = {
      getByName(name: string) {
        shardNames.push(name);
        return {
          getActiveMany: async () => ({}),
          recordFailure: async () => {
            throw new Error("not called");
          },
        };
      },
    } as unknown as DurableObjectNamespace;
    const { deps } = makeDeps(db, {
      fetchImpl,
      recordEvent,
      cooldownNamespace: namespace,
    });

    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ ok: true, usage: { input_tokens: 3, output_tokens: 5 } });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://opencode.example/v1/messages");
    const upstreamHeaders = new Headers(calls[0]!.init.headers);
    expect(upstreamHeaders.get("x-api-key")).toBe(KEY1);
    expect(upstreamHeaders.get("x-opencode-session")).toBe(`mstar-${ATTEMPT_ID}`);
    expect(shardNames).toEqual([`key-cooldown:${BOT1}`]);

    const attemptEvents = events.filter((event) => event.event === "proxy_key_attempt");
    expect(attemptEvents).toHaveLength(1);
    expect(attemptEvents[0]!.data).toMatchObject({
      provider: "opencode-zen",
      model: MODEL,
      bot_id: BOT1,
      alias: ALIAS1,
      reason: "ok",
    });
    expect(JSON.stringify(events)).not.toContain(KEY1);
    expect(JSON.stringify(events)).not.toContain(KEY2);

    const rows = ledgerRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attempt_id: ATTEMPT_ID,
      call_seq: 1,
      segment_id: `${ATTEMPT_ID}:${BOT1}`,
      workspace_id: WORKSPACE,
      bot_id: BOT1,
      source: "byok",
      multiplier: 1,
      provider: "opencode-zen",
      model: MODEL,
      key_id: await providerKeyId(KEY1),
      config_digest: CONFIG_DIGEST,
      started_at: new Date(NOW).toISOString(),
      outcome: "ok",
    });
    expect(JSON.parse(String(rows[0]!.token_usage_json))).toEqual({
      input_tokens: 3,
      output_tokens: 5,
    });
    expect(JSON.stringify(rows)).not.toContain(KEY1);
    expect(JSON.stringify(rows)).not.toContain(KEY2);

    expect(usageRows(db)).toEqual([
      {
        review_id: REVIEW_ID,
        seq: 1,
        execution_token: `usage-segment:${ATTEMPT_ID}:${BOT1}`,
        workspace_id: WORKSPACE,
        occurred_at: new Date(NOW).toISOString(),
        rp: 1,
        source: "byok",
        bot_id: BOT1,
      },
    ]);
  });

  test("refuses unknown alias, foreign bot, workspace mismatch, out-of-alias model and endpoint mismatch with zero upstream, charge or ledger", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => okResponse());

    const cases: Array<{
      label: string;
      request: Request;
      record: CapabilityRecord;
      status: number;
      code: string;
    }> = [
      {
        label: "unknown alias",
        request: aliasRequest("alias-unknown"),
        record: makeRecord(),
        status: 403,
        code: "scope",
      },
      {
        label: "foreign bot",
        request: aliasRequest("alias-foreign"),
        record: makeRecord({
          aliases: [makeAlias({ alias: "alias-foreign", botId: "bot-foreign" })],
        }),
        status: 403,
        code: "scope",
      },
      {
        label: "workspace mismatch",
        request: aliasRequest("alias-ws"),
        record: makeRecord({
          aliases: [makeAlias({ alias: "alias-ws", workspaceId: "other-workspace" })],
        }),
        status: 403,
        code: "scope",
      },
      {
        label: "model outside alias models",
        request: aliasRequest(ALIAS1, { model: "other-model" }),
        record: makeRecord(),
        status: 403,
        code: "model",
      },
      {
        label: "endpoint mismatch",
        request: aliasRequest(ALIAS1, { path: "/v1/responses" }),
        record: makeRecord({
          aliases: [
            makeAlias({ lanes: [{ api: "openai-completions", baseUrl: "https://opencode.example/v1" }] }),
            makeAlias2(),
          ],
        }),
        status: 403,
        code: "endpoint",
      },
    ];

    for (const entry of cases) {
      const { deps } = makeDeps(db, { fetchImpl, record: entry.record });
      const response = await handleLlmProxyRequest(entry.request, deps);
      expect(response.status).toBe(entry.status);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(await response.json()).toEqual({ error: entry.code });
    }

    expect(calls).toHaveLength(0);
    expect(countOf(db, "usage_events")).toBe(0);
    expect(countOf(db, "proxy_call_ledger")).toBe(0);
    expect(countOf(db, "billing_credit_holds")).toBe(0);
  });

  test("never merges key pools across bots", async () => {
    const emptyBot2 = await seedWorld({ bot2Keys: [] });
    const emptyFetch = countingFetch(() => okResponse());
    const emptyDeps = makeDeps(emptyBot2, { fetchImpl: emptyFetch.fetchImpl });
    const refused = await handleLlmProxyRequest(aliasRequest(ALIAS2), emptyDeps.deps);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("x-should-retry")).toBe("false");
    expect(await refused.json()).toEqual({ error: "config_drift" });
    expect(emptyFetch.calls).toHaveLength(0);
    expect(countOf(emptyBot2, "usage_events")).toBe(0);
    expect(countOf(emptyBot2, "proxy_call_ledger")).toBe(0);

    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const { deps } = makeDeps(db, { fetchImpl });
    const first = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(first.status).toBe(200);
    await first.text();
    const second = await handleLlmProxyRequest(aliasRequest(ALIAS2), deps);
    expect(second.status).toBe(200);
    await second.text();
    expect(calls).toHaveLength(2);
    expect(new Headers(calls[0]!.init.headers).get("x-api-key")).toBe(KEY1);
    expect(new Headers(calls[1]!.init.headers).get("x-api-key")).toBe(KEY2);
  });
});

describe("multi-bot fallback across alias requests", () => {
  const failures: Array<{
    label: string;
    respond: () => Response;
    expectedStatus: number;
    outcome: string;
  }> = [
    {
      label: "401",
      respond: () => new Response("unauthorized", { status: 401 }),
      expectedStatus: 401,
      outcome: "http_401",
    },
    {
      label: "403",
      respond: () => new Response("forbidden", { status: 403 }),
      expectedStatus: 403,
      outcome: "http_403",
    },
    {
      label: "429",
      respond: () => new Response("slow down", { status: 429 }),
      expectedStatus: 429,
      outcome: "http_429",
    },
    {
      label: "5xx",
      respond: () => new Response("server error", { status: 503 }),
      expectedStatus: 503,
      outcome: "http_5xx",
    },
  ];

  for (const failure of failures) {
    test(`bot1 ${failure.label} exhaustion then bot2 alias succeeds with bot2 pool`, async () => {
      const db = await seedWorld({ bot1Keys: [KEY1, KEY1B], bot2Keys: [KEY2] });
      const { fetchImpl, calls } = countingFetch((index) =>
        index <= 2 ? failure.respond() : okResponse(),
      );
      const storedIds = (
        db.raw
          .query(
            "SELECT key_id FROM bot_provider_keys WHERE bot_id = ? AND provider = 'opencode' ORDER BY created_at, key_id",
          )
          .all(BOT1) as Array<{ key_id: string }>
      ).map((row) => row.key_id);
      expect([...storedIds].sort()).toEqual([KEY1_ID, KEY1B_ID].sort());
      const record = makeRecord({
        bots: makeBots().map((bot) =>
          bot.botId === BOT1 ? { ...bot, keyIds: { "opencode-zen": storedIds } } : bot,
        ),
      });
      const { deps } = makeDeps(db, { fetchImpl, cooldown: makeCooldownClient().client, record });

      const failed = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
      expect(failed.status).toBe(failure.expectedStatus);
      expect(failed.headers.get("x-should-retry")).toBe("false");
      await failed.text();

      const succeeded = await handleLlmProxyRequest(aliasRequest(ALIAS2), deps);
      expect(succeeded.status).toBe(200);
      await succeeded.text();

      expect(calls).toHaveLength(3);
      const bot1AttemptKeys = [
        new Headers(calls[0]!.init.headers).get("x-api-key"),
        new Headers(calls[1]!.init.headers).get("x-api-key"),
      ].sort();
      expect(bot1AttemptKeys).toEqual([KEY1, KEY1B].sort());
      expect(new Headers(calls[2]!.init.headers).get("x-api-key")).toBe(KEY2);

      const rows = ledgerRows(db);
      expect(rows.map((row) => [row.bot_id, row.outcome])).toEqual([
        [BOT1, failure.outcome],
        [BOT1, failure.outcome],
        [BOT2, "ok"],
      ]);
      expect(rows.map((row) => row.call_seq)).toEqual([1, 2, 3]);

      const usage = usageRows(db);
      expect(usage.map((row) => [row.bot_id, row.source, row.rp])).toEqual([
        [BOT1, "byok", 1],
        [BOT2, "shared", 2],
      ]);
    });
  }

  test("bot1 connect reset exhaustion then bot2 alias succeeds with bot2 pool", async () => {
    const db = await seedWorld({ bot1Keys: [KEY1], bot2Keys: [KEY2] });
    const { fetchImpl, calls } = countingFetch((index) => {
      if (index === 1) throw new Error("socket reset");
      return okResponse();
    });
    const { deps } = makeDeps(db, { fetchImpl, cooldown: makeCooldownClient().client });

    const failed = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "upstream_error" });

    const succeeded = await handleLlmProxyRequest(aliasRequest(ALIAS2), deps);
    expect(succeeded.status).toBe(200);
    await succeeded.text();

    expect(calls).toHaveLength(2);
    expect(new Headers(calls[1]!.init.headers).get("x-api-key")).toBe(KEY2);
    expect(ledgerRows(db).map((row) => [row.bot_id, row.outcome])).toEqual([
      [BOT1, "connect_reset"],
      [BOT2, "ok"],
    ]);
    expect(usageRows(db).map((row) => row.bot_id)).toEqual([BOT1, BOT2]);
  });
});

describe("segment charging", () => {
  test("same-bot requests charge once and bot2 opens a new segment with its source and multiplier", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const { deps, map } = makeDeps(db, { fetchImpl });

    for (const alias of [ALIAS1, ALIAS1, ALIAS2]) {
      const response = await handleLlmProxyRequest(aliasRequest(alias), deps);
      expect(response.status).toBe(200);
      await response.text();
    }

    expect(calls).toHaveLength(3);
    expect(usageRows(db)).toEqual([
      {
        review_id: REVIEW_ID,
        seq: 1,
        execution_token: `usage-segment:${ATTEMPT_ID}:${BOT1}`,
        workspace_id: WORKSPACE,
        occurred_at: new Date(NOW).toISOString(),
        rp: 1,
        source: "byok",
        bot_id: BOT1,
      },
      {
        review_id: REVIEW_ID,
        seq: 2,
        execution_token: `usage-segment:${ATTEMPT_ID}:${BOT2}`,
        workspace_id: WORKSPACE,
        occurred_at: new Date(NOW).toISOString(),
        rp: 2,
        source: "shared",
        bot_id: BOT2,
      },
    ]);
    expect(map.get(LLM_PROXY_SEGMENTS_KEY)).toEqual({
      [BOT1]: { segmentId: `${ATTEMPT_ID}:${BOT1}`, chargedAtMs: NOW },
      [BOT2]: { segmentId: `${ATTEMPT_ID}:${BOT2}`, chargedAtMs: NOW },
    });
    expect(map.get(LLM_PROXY_CALL_SEQ_KEY)).toBe(3);
    expect(ledgerRows(db).map((row) => row.call_seq)).toEqual([1, 2, 3]);
  });

  test("SaaS authorizes a bot-scoped segment hold and settles it once", async () => {
    const db = await seedWorld({ entitled: true });
    const saasNow = Date.now();
    const { fetchImpl } = countingFetch(() => okResponse());
    const { deps, map } = makeDeps(db, {
      fetchImpl,
      nowMs: () => saasNow,
      record: makeRecord({
        deploymentMode: "saas",
        expiresAt: saasNow + 3_600_000,
      }),
    });

    const response = await handleLlmProxyRequest(aliasRequest(ALIAS2), deps);
    expect(response.status).toBe(200);
    await response.text();

    const token = `usage-segment:${ATTEMPT_ID}:${BOT2}`;
    expect(
      db.raw
        .query(
          `SELECT status, bot_id, segment_id FROM billing_credit_holds WHERE execution_token = ?`,
        )
        .get(token),
    ).toEqual({ status: "consumed", bot_id: BOT2, segment_id: `${ATTEMPT_ID}:${BOT2}` });
    const usage = usageRows(db);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      review_id: REVIEW_ID,
      seq: 1,
      execution_token: token,
      source: "shared",
      bot_id: BOT2,
    });
    expect(Number(usage[0]!.rp)).toBeGreaterThan(0);
    expect(countOf(db, "billing_credit_entries")).toBe(1);
    expect(map.get(LLM_PROXY_SEGMENTS_KEY)).toEqual({
      [BOT2]: { segmentId: `${ATTEMPT_ID}:${BOT2}`, chargedAtMs: saasNow },
    });
    expect(ledgerRows(db)).toHaveLength(1);
  });

  test("SaaS charge failure releases the hold and refuses with zero upstream", async () => {
    const db = await seedWorld({ entitled: true, handoffDigest: "d".repeat(64) });
    const saasNow = Date.now();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const { deps, map } = makeDeps(db, {
      fetchImpl,
      nowMs: () => saasNow,
      record: makeRecord({
        deploymentMode: "saas",
        expiresAt: saasNow + 3_600_000,
      }),
    });

    const response = await handleLlmProxyRequest(aliasRequest(ALIAS2), deps);
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({ error: "billing_unavailable" });

    expect(calls).toHaveLength(0);
    expect(ledgerRows(db)).toHaveLength(0);
    expect(usageRows(db)).toHaveLength(0);
    expect(countOf(db, "billing_credit_entries")).toBe(0);
    expect(
      db.raw
        .query(
          `SELECT status, bot_id, segment_id FROM billing_credit_holds WHERE execution_token = ?`,
        )
        .get(`usage-segment:${ATTEMPT_ID}:${BOT2}`),
    ).toEqual({ status: "released", bot_id: BOT2, segment_id: `${ATTEMPT_ID}:${BOT2}` });
    expect(map.has(LLM_PROXY_SEGMENTS_KEY)).toBe(false);
  });

  test("makes zero upstream calls, charges and ledger rows when pre-upstream guards refuse", async () => {
    const keyId1 = await providerKeyId(KEY1);

    const poolEmptyDb = await seedWorld({ bot1Keys: [] });
    const poolEmptyFetch = countingFetch(() => okResponse());
    const poolEmpty = makeDeps(poolEmptyDb, {
      fetchImpl: poolEmptyFetch.fetchImpl,
      record: makeRecord({
        bots: makeBots().map((bot) =>
          bot.botId === BOT1 ? { ...bot, keyIds: { "opencode-zen": [] } } : bot,
        ),
      }),
    });
    const poolEmptyResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), poolEmpty.deps);
    expect(poolEmptyResponse.status).toBe(502);
    expect(poolEmptyFetch.calls).toHaveLength(0);
    expect(countOf(poolEmptyDb, "usage_events")).toBe(0);
    expect(countOf(poolEmptyDb, "proxy_call_ledger")).toBe(0);

    const cooldownDb = await seedWorld();
    const cooldownFetch = countingFetch(() => okResponse());
    const active: Record<string, CooldownRecord> = {
      [keyId1]: {
        until_ms: NOW + 60_000,
        reason: "http_401",
        consecutive_failures: 1,
        generation: 1,
        updated_at_ms: NOW - 1_000,
      },
    };
    const cooldown = makeDeps(cooldownDb, {
      fetchImpl: cooldownFetch.fetchImpl,
      cooldown: makeCooldownClient(active).client,
    });
    const cooldownResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), cooldown.deps);
    expect(cooldownResponse.status).toBe(429);
    expect(cooldownResponse.headers.get("x-should-retry")).toBe("false");
    expect(await cooldownResponse.json()).toEqual({ error: "cooldown" });
    expect(cooldownFetch.calls).toHaveLength(0);
    expect(countOf(cooldownDb, "usage_events")).toBe(0);
    expect(countOf(cooldownDb, "proxy_call_ledger")).toBe(0);

    const deadlineDb = await seedWorld();
    const deadlineFetch = countingFetch(() => okResponse());
    const deadline = makeDeps(deadlineDb, {
      fetchImpl: deadlineFetch.fetchImpl,
      record: makeRecord({ expiresAt: NOW + 500 }),
    });
    const deadlineResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), deadline.deps);
    expect(deadlineResponse.status).toBe(504);
    expect(deadlineResponse.headers.get("x-should-retry")).toBe("false");
    expect(await deadlineResponse.json()).toEqual({ error: "deadline" });
    expect(deadlineFetch.calls).toHaveLength(0);
    expect(countOf(deadlineDb, "usage_events")).toBe(0);
    expect(countOf(deadlineDb, "proxy_call_ledger")).toBe(0);

    const invalidDb = await seedWorld();
    const invalidFetch = countingFetch(() => okResponse());
    const invalid = makeDeps(invalidDb, { fetchImpl: invalidFetch.fetchImpl });
    const invalidResponse = await handleLlmProxyRequest(aliasRequest("alias-unknown"), invalid.deps);
    expect(invalidResponse.status).toBe(403);
    expect(invalidResponse.headers.get("x-should-retry")).toBe("false");
    expect(invalidFetch.calls).toHaveLength(0);
    expect(countOf(invalidDb, "usage_events")).toBe(0);
    expect(countOf(invalidDb, "proxy_call_ledger")).toBe(0);

    const billingDb = await seedWorld({ expiredSubscription: true });
    const billingFetch = countingFetch(() => okResponse());
    const billing = makeDeps(billingDb, {
      fetchImpl: billingFetch.fetchImpl,
      record: makeRecord({ deploymentMode: "saas" }),
    });
    const billingResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), billing.deps);
    expect(billingResponse.status).toBe(402);
    expect(billingResponse.headers.get("x-should-retry")).toBe("false");
    expect(await billingResponse.json()).toEqual({ error: "billing_refused" });
    expect(billingFetch.calls).toHaveLength(0);
    expect(countOf(billingDb, "usage_events")).toBe(0);
    expect(countOf(billingDb, "proxy_call_ledger")).toBe(0);
    expect(countOf(billingDb, "billing_credit_holds")).toBe(0);
  });

  test("deployment mode falls back to deps when the record omits it and the record wins on conflict", async () => {
    const expiredDb = await seedWorld({ expiredSubscription: true, handoffDigest: "d".repeat(64) });
    const saasFetch = countingFetch(() => okResponse());
    const envSaas = makeDeps(expiredDb, {
      fetchImpl: saasFetch.fetchImpl,
      record: makeRecord({ deploymentMode: undefined }),
      deploymentMode: "saas",
    });
    const envSaasResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), envSaas.deps);
    expect(envSaasResponse.status).toBe(402);
    expect(await envSaasResponse.json()).toEqual({ error: "billing_refused" });

    const envSelf = makeDeps(expiredDb, {
      fetchImpl: saasFetch.fetchImpl,
      record: makeRecord({ deploymentMode: undefined }),
      deploymentMode: "self-hosted",
    });
    const envSelfResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), envSelf.deps);
    expect(envSelfResponse.status).toBe(503);
    expect(await envSelfResponse.json()).toEqual({ error: "billing_unavailable" });

    const recordSaas = makeDeps(expiredDb, {
      fetchImpl: saasFetch.fetchImpl,
      record: makeRecord({ deploymentMode: "saas" }),
      deploymentMode: "self-hosted",
    });
    const recordSaasResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), recordSaas.deps);
    expect(recordSaasResponse.status).toBe(402);

    const recordSelf = makeDeps(expiredDb, {
      fetchImpl: saasFetch.fetchImpl,
      record: makeRecord({ deploymentMode: "self-hosted" }),
      deploymentMode: "saas",
    });
    const recordSelfResponse = await handleLlmProxyRequest(aliasRequest(ALIAS1), recordSelf.deps);
    expect(recordSelfResponse.status).toBe(503);
    expect(saasFetch.calls).toHaveLength(0);
  });
});

describe("per-call ledger and telemetry privacy", () => {
  test("records one row per upstream call with required fields and no plaintext key", async () => {
    const db = await seedWorld();
    const { events, recordEvent } = captureEvents();
    const { fetchImpl } = countingFetch((index) =>
      index === 1
        ? new Response("unauthorized", { status: 401 })
        : okResponse(),
    );
    const { deps } = makeDeps(db, { fetchImpl, recordEvent });

    const first = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(first.status).toBe(401);
    await first.text();
    const second = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(second.status).toBe(200);
    await second.text();

    const rows = ledgerRows(db);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => [row.call_seq, row.outcome])).toEqual([
      [1, "http_401"],
      [2, "ok"],
    ]);
    const expectedKeyId = await providerKeyId(KEY1);
    for (const row of rows) {
      expect(row.attempt_id).toBe(ATTEMPT_ID);
      expect(row.segment_id).toBe(`${ATTEMPT_ID}:${BOT1}`);
      expect(row.workspace_id).toBe(WORKSPACE);
      expect(row.bot_id).toBe(BOT1);
      expect(row.source).toBe("byok");
      expect(row.multiplier).toBe(1);
      expect(row.provider).toBe("opencode-zen");
      expect(row.model).toBe(MODEL);
      expect(row.key_id).toBe(expectedKeyId);
      expect(String(row.key_id)).toMatch(/^[0-9a-f]{16}$/);
      expect(row.config_digest).toBe(CONFIG_DIGEST);
      expect(row.started_at).toBe(new Date(NOW).toISOString());
      expect(typeof row.outcome).toBe("string");
      expect(row.token_usage_json === null || typeof row.token_usage_json === "string").toBe(true);
    }
    expect(JSON.stringify(rows)).not.toContain(KEY1);
    expect(JSON.stringify(rows)).not.toContain(KEY1B);
    expect(JSON.stringify(rows)).not.toContain(KEY2);

    const attemptEvents = events.filter((event) => event.event === "proxy_key_attempt");
    expect(attemptEvents).toHaveLength(2);
    for (const event of attemptEvents) {
      expect(event.data).toMatchObject({ bot_id: BOT1, alias: ALIAS1, provider: "opencode-zen" });
    }
    expect(JSON.stringify(events)).not.toContain(KEY1);
    expect(JSON.stringify(events)).not.toContain(KEY2);
  });

  test("records a post-first-byte stream failure as one ledger row with that outcome", async () => {
    const db = await seedWorld();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const { fetchImpl } = countingFetch(
      () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const { deps } = makeDeps(db, { fetchImpl });

    const pending = handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    controller.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [], usage: { input_tokens: 2, output_tokens: 4 } })}\n\n`,
      ),
    );
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("input_tokens");
    controller.error(new Error("stream reset"));
    await expect(reader.read()).rejects.toThrow();

    const rows = ledgerRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("post_first_byte");
    expect(JSON.parse(String(rows[0]!.token_usage_json))).toEqual({
      input_tokens: 2,
      output_tokens: 4,
    });
  });

  test("persists only numeric token-usage fields and never upstream strings", async () => {
    const db = await seedWorld();
    const { fetchImpl } = countingFetch(
      () =>
        new Response(
          JSON.stringify({
            ok: true,
            usage: {
              input_tokens: 3,
              output_tokens: 5,
              echo: KEY1,
              nested: { prompt_tokens: 7, leaked: KEY1 },
              prompt_tokens_details: { cached_tokens: 2, leaked: KEY1, list: [KEY1] },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const { deps } = makeDeps(db, { fetchImpl });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(200);
    await response.text();

    const rows = ledgerRows(db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]!.token_usage_json))).toEqual({
      input_tokens: 3,
      output_tokens: 5,
      prompt_tokens_details: { cached_tokens: 2 },
    });
    expect(JSON.stringify(rows)).not.toContain(KEY1);
  });
});

describe("frozen key ids drift", () => {
  test("refuses config_drift when the live pool differs from the frozen key ids", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const cases: Array<{ label: string; bots: ProxyBotRecord[] }> = [
      {
        label: "mismatched ids",
        bots: makeBots().map((bot) =>
          bot.botId === BOT1 ? { ...bot, keyIds: { "opencode-zen": ["0".repeat(16)] } } : bot,
        ),
      },
      {
        label: "missing frozen ids",
        bots: makeBots().map((bot) => {
          if (bot.botId !== BOT1) return bot;
          const { keyIds: _keyIds, ...rest } = bot;
          return rest;
        }),
      },
    ];
    for (const entry of cases) {
      const { deps } = makeDeps(db, { fetchImpl, record: makeRecord({ bots: entry.bots }) });
      const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
      expect(response.status, entry.label).toBe(403);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(await response.json()).toEqual({ error: "config_drift" });
    }
    expect(calls).toHaveLength(0);
    expect(countOf(db, "usage_events")).toBe(0);
    expect(countOf(db, "proxy_call_ledger")).toBe(0);
  });

  test("ignores whitespace-only stored keys so they cannot drift the frozen pool", async () => {
    const db = await seedWorld({ bot1Keys: [KEY1, "   "] });
    const { events, recordEvent } = captureEvents();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const { deps } = makeDeps(db, { fetchImpl, recordEvent });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(200);
    await response.text();
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0]!.init.headers).get("x-api-key")).toBe(KEY1);
    const attempt = events.find((event) => event.event === "proxy_key_attempt");
    expect(attempt?.data).toMatchObject({ pool_size: 1, reason: "ok" });
  });
});

describe("alias non-SSE response scrubbing", () => {
  test("scrubs exact secrets across JSON chunks and requests identity encoding", async () => {
    const db = await seedWorld();
    const payload = JSON.stringify({ ok: true, echo: KEY1, nested: { auth: `Bearer ${KEY1}` } });
    const bytes = new TextEncoder().encode(payload);
    const cut = payload.indexOf(KEY1) + Math.floor(KEY1.length / 2);
    const { fetchImpl, calls } = countingFetch(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, cut));
          controller.enqueue(bytes.slice(cut));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    const { deps } = makeDeps(db, { fetchImpl });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(200);
    expect(new Headers(calls[0]!.init.headers).get("accept-encoding")).toBe("identity");
    const text = await response.text();
    expect(text).not.toContain(KEY1);
    expect(JSON.parse(text)).toEqual({
      ok: true,
      echo: "[REDACTED]",
      nested: { auth: "Bearer [REDACTED]" },
    });
  });

  test("fails closed on a compressed non-SSE 2xx before forwarding any byte", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(
      () =>
        new Response(JSON.stringify({ echo: KEY1 }), {
          status: 200,
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
        }),
    );
    const { deps } = makeDeps(db, { fetchImpl });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(502);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const bodyText = await response.text();
    expect(JSON.parse(bodyText)).toEqual({ error: "unscrubbable_encoding" });
    expect(bodyText).not.toContain(KEY1);
    expect(calls).toHaveLength(1);
    expect(ledgerRows(db).map((row) => row.outcome)).toEqual(["scrub_failed"]);
  });
});

describe("segment billing guard hardening", () => {
  test("refuses 503 without marking the segment charged when a non-charge is unproven", async () => {
    const db = await seedWorld();
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const { deps, map } = makeDeps(db, { fetchImpl });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({ error: "billing_unavailable" });
    expect(calls).toHaveLength(0);
    expect(countOf(db, "usage_events")).toBe(0);
    expect(countOf(db, "proxy_call_ledger")).toBe(0);
    expect(map.has(LLM_PROXY_SEGMENTS_KEY)).toBe(false);
  });

  test("checks budget feasibility before charging a segment", async () => {
    const db = await seedWorld();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    let callsToNow = 0;
    const { deps, map } = makeDeps(db, {
      fetchImpl,
      nowMs: () => (callsToNow++ === 0 ? NOW : NOW + 10_000_000),
    });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({ error: "deadline" });
    expect(calls).toHaveLength(0);
    expect(countOf(db, "usage_events")).toBe(0);
    expect(countOf(db, "proxy_call_ledger")).toBe(0);
    expect(map.has(LLM_PROXY_SEGMENTS_KEY)).toBe(false);
  });

  test("logs billing exceptions without secrets and returns billing_unavailable", async () => {
    const db = await seedWorld();
    const failing = guardedD1(db, (sql) => /INSERT INTO usage_events/.test(sql));
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const logs: Array<Record<string, unknown>> = [];
    const { deps } = makeDeps(failing, {
      fetchImpl,
      log: (fields) => {
        logs.push(fields);
      },
    });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS1), deps);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing_unavailable" });
    expect(calls).toHaveLength(0);
    expect(
      logs.some(
        (entry) =>
          entry.event === "proxy_segment_billing_failed" &&
          entry.attempt_id === ATTEMPT_ID &&
          entry.bot_id === BOT1 &&
          entry.segment_id === `${ATTEMPT_ID}:${BOT1}`,
      ),
    ).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(KEY1);
    expect(JSON.stringify(logs)).not.toContain(KEY2);
  });

  test("a hold-release fault does not escape the refusal response", async () => {
    const db = await seedWorld({ entitled: true, handoffDigest: "d".repeat(64) });
    const failing = guardedD1(db, (sql) => sql.includes("SET status = 'released'"));
    const saasNow = Date.now();
    const { fetchImpl, calls } = countingFetch(() => okResponse());
    const logs: Array<Record<string, unknown>> = [];
    const { deps } = makeDeps(failing, {
      fetchImpl,
      nowMs: () => saasNow,
      record: makeRecord({ deploymentMode: "saas", expiresAt: saasNow + 3_600_000 }),
      log: (fields) => {
        logs.push(fields);
      },
    });
    const response = await handleLlmProxyRequest(aliasRequest(ALIAS2), deps);
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({ error: "billing_unavailable" });
    expect(calls).toHaveLength(0);
    expect(
      logs.some(
        (entry) =>
          entry.event === "proxy_credit_hold_release_failed" &&
          entry.attempt_id === ATTEMPT_ID &&
          entry.bot_id === BOT2 &&
          entry.segment_id === `${ATTEMPT_ID}:${BOT2}`,
      ),
    ).toBe(true);
  });
});
