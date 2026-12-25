import { describe, expect, test } from "bun:test";
import type { DurableObjectNamespace, DurableObjectStorage } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import { DEFAULT_LLM_PROXY_POLICY, type LlmProxyPolicy } from "../../packages/shared/src/llm-proxy-policy";

// The workerd shim must be installed before modules linking cloudflare:workers load.
const {
  KeyCooldownV1,
  clampRetryAfterMs,
  cooldownDurationMs,
  cooldownShardName,
  cooldownStorageKey,
  createKeyCooldownClient,
  isCredentialRevoked403,
  recordCooldown,
} = await import("../../src/worker/key-cooldown");

const NOW = 1_700_000_000_000;

function policyWith(overrides: Partial<LlmProxyPolicy>): LlmProxyPolicy {
  return { ...DEFAULT_LLM_PROXY_POLICY, ...overrides };
}

function makeStorage() {
  const store = new Map<string, unknown>();
  const getCalls: Array<string | string[]> = [];
  const storage = {
    async get(key: string | string[]) {
      getCalls.push(key);
      if (Array.isArray(key)) {
        const found = new Map<string, unknown>();
        for (const entry of key) {
          if (store.has(entry)) found.set(entry, store.get(entry));
        }
        return found;
      }
      return store.get(key);
    },
    async put(key: string, value: unknown) {
      store.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return store.delete(key);
    },
  } as unknown as DurableObjectStorage;
  return { store, storage, getCalls };
}

function makeCtx() {
  const { store, storage, getCalls } = makeStorage();
  return {
    store,
    getCalls,
    ctx: {
      storage,
      waitUntil: () => {},
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
    },
  };
}

describe("cooldown key helpers", () => {
  test("shard name and storage key shapes", () => {
    expect(cooldownShardName("app-42")).toBe("key-cooldown:app-42");
    expect(cooldownStorageKey("openai", "0123456789abcdef")).toBe(
      "cooldown:openai:0123456789abcdef",
    );
  });
});

describe("clampRetryAfterMs", () => {
  const policy = DEFAULT_LLM_PROXY_POLICY;

  test("non-negative integer seconds convert to milliseconds", () => {
    expect(clampRetryAfterMs("5", policy, NOW)).toBe(5_000);
    expect(clampRetryAfterMs(" 12 ", policy, NOW)).toBe(12_000);
  });

  test("HTTP-date converts relative to now", () => {
    const date = new Date(NOW + 7_000).toUTCString();
    expect(clampRetryAfterMs(date, policy, NOW)).toBe(7_000);
  });

  test("null, empty and invalid values return null", () => {
    expect(clampRetryAfterMs(null, policy, NOW)).toBeNull();
    expect(clampRetryAfterMs("", policy, NOW)).toBeNull();
    expect(clampRetryAfterMs("not-a-date", policy, NOW)).toBeNull();
    expect(clampRetryAfterMs("-5", policy, NOW)).toBeNull();
    expect(clampRetryAfterMs("1.5", policy, NOW)).toBeNull();
  });

  test("clamps to policy rate-limit bounds", () => {
    expect(clampRetryAfterMs("0", policy, NOW)).toBe(policy.cooldownRateLimitMinMs);
    expect(clampRetryAfterMs("999999", policy, NOW)).toBe(policy.cooldownRateLimitMaxMs);
    const pastDate = new Date(NOW - 60_000).toUTCString();
    expect(clampRetryAfterMs(pastDate, policy, NOW)).toBe(policy.cooldownRateLimitMinMs);
  });
});

describe("isCredentialRevoked403", () => {
  test("matches revoked or invalid credential wording", () => {
    expect(isCredentialRevoked403("API key has been revoked")).toBe(true);
    expect(isCredentialRevoked403("Invalid API key")).toBe(true);
    expect(isCredentialRevoked403("invalid credential supplied")).toBe(true);
    expect(isCredentialRevoked403("INVALID TOKEN")).toBe(true);
  });

  test("ignores unrelated 403 bodies", () => {
    expect(isCredentialRevoked403("invalid request")).toBe(false);
    expect(isCredentialRevoked403("forbidden by policy")).toBe(false);
    expect(isCredentialRevoked403("")).toBe(false);
  });
});

describe("cooldownDurationMs", () => {
  const policy = DEFAULT_LLM_PROXY_POLICY;

  test("401 and 403 generic/revoked durations", () => {
    expect(cooldownDurationMs({ reason: "http_401", nowMs: NOW, policy })).toBe(
      policy.cooldownUnauthorizedMs,
    );
    expect(cooldownDurationMs({ reason: "http_403", nowMs: NOW, policy })).toBe(
      policy.cooldownForbiddenGenericMs,
    );
    expect(
      cooldownDurationMs({
        reason: "http_403",
        bodyText: "Invalid API key",
        nowMs: NOW,
        policy,
      }),
    ).toBe(policy.cooldownForbiddenCredentialMs);
    expect(cooldownDurationMs({ reason: "http_403_revoked", nowMs: NOW, policy })).toBe(
      policy.cooldownForbiddenCredentialMs,
    );
  });

  test("429 uses Retry-After when present, default otherwise", () => {
    expect(cooldownDurationMs({ reason: "http_429", nowMs: NOW, policy })).toBe(
      policy.cooldownRateLimitDefaultMs,
    );
    expect(
      cooldownDurationMs({ reason: "http_429", retryAfterHeader: "5", nowMs: NOW, policy }),
    ).toBe(5_000);
    expect(
      cooldownDurationMs({ reason: "http_429", retryAfterHeader: "1", nowMs: NOW, policy }),
    ).toBe(policy.cooldownRateLimitMinMs);
    expect(
      cooldownDurationMs({ reason: "http_429", retryAfterHeader: "999999", nowMs: NOW, policy }),
    ).toBe(policy.cooldownRateLimitMaxMs);
    expect(
      cooldownDurationMs({ reason: "http_429", retryAfterHeader: "bogus", nowMs: NOW, policy }),
    ).toBe(policy.cooldownRateLimitDefaultMs);
  });

  test("5xx and connect_reset back off exponentially and reset after expiry", () => {
    const base = policy.cooldownServerErrorBaseMs;
    const previous = (failures: number, untilMs: number) => ({
      until_ms: untilMs,
      reason: "http_5xx" as const,
      consecutive_failures: failures,
      generation: 1,
      updated_at_ms: NOW - 1_000,
    });

    expect(cooldownDurationMs({ reason: "http_5xx", nowMs: NOW, policy })).toBe(base);
    expect(
      cooldownDurationMs({ reason: "connect_reset", nowMs: NOW, policy, previous: null }),
    ).toBe(base);
    expect(
      cooldownDurationMs({ reason: "http_5xx", nowMs: NOW, policy, previous: previous(1, NOW + 1) }),
    ).toBe(base * 2);
    expect(
      cooldownDurationMs({ reason: "http_5xx", nowMs: NOW, policy, previous: previous(2, NOW + 1) }),
    ).toBe(base * 4);
    expect(
      cooldownDurationMs({
        reason: "http_5xx",
        nowMs: NOW,
        policy,
        previous: previous(10, NOW + 1),
      }),
    ).toBe(policy.cooldownServerErrorMaxMs);
    // Expired previous record resets consecutive failures to 1.
    expect(
      cooldownDurationMs({ reason: "http_5xx", nowMs: NOW, policy, previous: previous(5, NOW) }),
    ).toBe(base);
  });

  test("exponent is capped at 20", () => {
    const huge = policyWith({
      cooldownServerErrorBaseMs: 1_000,
      cooldownServerErrorMaxMs: Number.MAX_SAFE_INTEGER,
    });
    const previous = {
      until_ms: NOW + 1,
      reason: "http_5xx" as const,
      consecutive_failures: 25,
      generation: 1,
      updated_at_ms: NOW - 1,
    };
    expect(
      cooldownDurationMs({ reason: "http_5xx", nowMs: NOW, policy: huge, previous }),
    ).toBe(1_000 * 2 ** 20);
  });
});

describe("recordCooldown", () => {
  test("writes only the five record fields, clamps to expiresAtMs and bumps generation", async () => {
    const { store, storage } = makeStorage();
    const expiresAtMs = NOW + 1_000;
    const first = await recordCooldown(storage, "openai", "0123456789abcdef", {
      reason: "http_401",
      bodyText: "Invalid API key sk-secret-123",
      retryAfterHeader: "5",
      nowMs: NOW,
      policy: DEFAULT_LLM_PROXY_POLICY,
      expiresAtMs,
    });

    expect(Object.keys(first).sort()).toEqual([
      "consecutive_failures",
      "generation",
      "reason",
      "until_ms",
      "updated_at_ms",
    ]);
    expect(first).toEqual({
      until_ms: expiresAtMs,
      reason: "http_401",
      consecutive_failures: 1,
      generation: 1,
      updated_at_ms: NOW,
    });
    expect(first.until_ms).toBeLessThanOrEqual(expiresAtMs);
    const key = "cooldown:openai:0123456789abcdef";
    expect(store.get(key)).toEqual(first);
    expect(JSON.stringify(store.get(key))).not.toContain("sk-secret");
    expect(JSON.stringify(store.get(key))).not.toContain("Invalid");

    const second = await recordCooldown(storage, "openai", "0123456789abcdef", {
      reason: "http_5xx",
      nowMs: NOW + 500,
      policy: DEFAULT_LLM_PROXY_POLICY,
      expiresAtMs: NOW + 1_000_000,
    });
    expect(second.generation).toBe(2);
    expect(second.consecutive_failures).toBe(2);
    expect(second.until_ms).toBe(NOW + 500 + DEFAULT_LLM_PROXY_POLICY.cooldownServerErrorBaseMs * 2);
  });

  test("drops an expired record beyond retention and restarts generation", async () => {
    const { store, storage } = makeStorage();
    const key = "cooldown:openai:0123456789abcdef";
    store.set(key, {
      until_ms: NOW - 1_000,
      reason: "http_401",
      consecutive_failures: 4,
      generation: 7,
      updated_at_ms: NOW - DEFAULT_LLM_PROXY_POLICY.cooldownRetentionMs - 1,
    });

    const record = await recordCooldown(storage, "openai", "0123456789abcdef", {
      reason: "http_401",
      nowMs: NOW,
      policy: DEFAULT_LLM_PROXY_POLICY,
      expiresAtMs: NOW + 10_000_000,
    });
    expect(record.generation).toBe(1);
    expect(record.consecutive_failures).toBe(1);
    expect(store.get(key)).toEqual(record);
  });
});

describe("KeyCooldownV1 Durable Object", () => {
  test("getActiveMany filters expired records and deletes only beyond retention", async () => {
    const { store, ctx, getCalls } = makeCtx();
    const retentionMs = 10_000;
    store.set("cooldown:openai:active", {
      until_ms: NOW + 5_000,
      reason: "http_401",
      consecutive_failures: 1,
      generation: 1,
      updated_at_ms: NOW - 100,
    });
    store.set("cooldown:openai:expired-recent", {
      until_ms: NOW - 100,
      reason: "http_401",
      consecutive_failures: 1,
      generation: 1,
      updated_at_ms: NOW - 1_000,
    });
    store.set("cooldown:openai:expired-stale", {
      until_ms: NOW - 100,
      reason: "http_401",
      consecutive_failures: 1,
      generation: 1,
      updated_at_ms: NOW - 20_000,
    });

    const cooldown = new KeyCooldownV1(ctx as never, {} as never);
    const active = await cooldown.getActiveMany(
      "openai",
      ["active", "expired-recent", "expired-stale", "missing"],
      NOW,
      retentionMs,
    );

    expect(Object.keys(active)).toEqual(["active"]);
    expect(active.active?.until_ms).toBe(NOW + 5_000);
    expect(getCalls).toEqual([
      [
        "cooldown:openai:active",
        "cooldown:openai:expired-recent",
        "cooldown:openai:expired-stale",
        "cooldown:openai:missing",
      ],
    ]);
    expect(store.has("cooldown:openai:active")).toBe(true);
    expect(store.has("cooldown:openai:expired-recent")).toBe(true);
    expect(store.has("cooldown:openai:expired-stale")).toBe(false);
  });

  test("recordFailure delegates to recordCooldown and stores the record", async () => {
    const { store, ctx } = makeCtx();
    const cooldown = new KeyCooldownV1(ctx as never, {} as never);
    const record = await cooldown.recordFailure({
      provider: "openai",
      keyId: "0123456789abcdef",
      reason: "http_429",
      retryAfterHeader: "5",
      nowMs: NOW,
      policy: DEFAULT_LLM_PROXY_POLICY,
      expiresAtMs: NOW + 60_000,
    });

    expect(record).toEqual({
      until_ms: NOW + 5_000,
      reason: "http_429",
      consecutive_failures: 1,
      generation: 1,
      updated_at_ms: NOW,
    });
    expect(store.get("cooldown:openai:0123456789abcdef")).toEqual(record);
  });
});

describe("createKeyCooldownClient", () => {
  test("addresses the app shard and forwards RPC calls", async () => {
    const shardNames: string[] = [];
    const calls: unknown[] = [];
    const activeRecord = {
      until_ms: NOW + 1_000,
      reason: "http_401" as const,
      consecutive_failures: 1,
      generation: 1,
      updated_at_ms: NOW,
    };
    const storedRecord = {
      until_ms: NOW + 5_000,
      reason: "http_429" as const,
      consecutive_failures: 1,
      generation: 2,
      updated_at_ms: NOW,
    };
    const stub = {
      async getActiveMany(provider: string, keyIds: readonly string[], nowMs: number) {
        calls.push(["getActiveMany", provider, keyIds, nowMs]);
        return { "0123456789abcdef": activeRecord };
      },
      async recordFailure(input: unknown) {
        calls.push(["recordFailure", input]);
        return storedRecord;
      },
    };
    const namespace = {
      getByName(name: string) {
        shardNames.push(name);
        return stub;
      },
    } as unknown as DurableObjectNamespace;

    const client = createKeyCooldownClient(namespace, "app-42");
    expect(shardNames).toEqual(["key-cooldown:app-42"]);

    const active = await client.getActiveMany("openai", ["0123456789abcdef"], NOW);
    expect(active).toEqual({ "0123456789abcdef": activeRecord });

    const input = {
      provider: "openai",
      keyId: "0123456789abcdef",
      reason: "http_429" as const,
      retryAfterHeader: "5",
      nowMs: NOW,
      policy: DEFAULT_LLM_PROXY_POLICY,
      expiresAtMs: NOW + 60_000,
    };
    const recorded = await client.recordFailure(input);
    expect(recorded).toEqual(storedRecord);
    expect(calls).toEqual([
      ["getActiveMany", "openai", ["0123456789abcdef"], NOW],
      ["recordFailure", input],
    ]);
  });

  test("forwards an explicit retentionMs and keeps the 3-arg call when omitted", async () => {
    const calls: unknown[][] = [];
    const stub = {
      async getActiveMany(...args: unknown[]) {
        calls.push(args);
        return {};
      },
      async recordFailure() {
        throw new Error("not called");
      },
    };
    const namespace = { getByName: () => stub } as unknown as DurableObjectNamespace;

    await createKeyCooldownClient(namespace, "app-42", 5_000).getActiveMany(
      "openai",
      ["0123456789abcdef"],
      NOW,
    );
    await createKeyCooldownClient(namespace, "app-42").getActiveMany(
      "openai",
      ["0123456789abcdef"],
      NOW,
    );
    expect(calls).toEqual([
      ["openai", ["0123456789abcdef"], NOW, 5_000],
      ["openai", ["0123456789abcdef"], NOW],
    ]);
  });
});
