import { describe, expect, test } from "bun:test";
import {
  CAPABILITY_ENDPOINT_PATHS,
  googleModelFromPath,
  hashCapabilityToken,
  isCapabilityTokenShape,
  mintCapabilityToken,
  resolveCapabilityAlias,
  validateCapabilityAliasRequest,
  validateCapabilityRequest,
  type CapabilityRecord,
  type ProxyAliasRecord,
  type ProxyBotRecord,
} from "../../packages/shared/src/capability-token";
import { DEFAULT_LLM_PROXY_POLICY } from "../../packages/shared/src/llm-proxy-policy";

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

function record(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
  return {
    attemptId: "attempt-1",
    botId: "bot-1",
    tokenDigest: "a".repeat(64),
    providers: [
      {
        id: "opencode",
        runtimeId: "opencode-zen",
        api: "openai-completions",
        baseUrl: "https://upstream.example.com/v1",
        models: ["model-a", "model-b"],
        custom: false,
      },
      {
        id: "custom-anthropic",
        runtimeId: "custom-anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.example.com",
        models: ["model-a"],
        custom: true,
      },
    ],
    models: ["model-a", "model-b"],
    maxCalls: 2,
    expiresAt: 10_000,
    ...overrides,
  };
}

describe("mintCapabilityToken", () => {
  test("mints distinct tokens with sha-256 digests", async () => {
    const first = await mintCapabilityToken();
    const second = await mintCapabilityToken();
    expect(first.token).not.toBe(second.token);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(second.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.digest).toBe(await hashCapabilityToken(first.token));
    expect(first.token.startsWith("!")).toBe(false);
    expect(ENV_NAME_RE.test(first.token)).toBe(false);
    expect(isCapabilityTokenShape(first.token)).toBe(true);
  });
});

describe("hashCapabilityToken", () => {
  test("is deterministic and matches the sha-256 known answer", async () => {
    expect(await hashCapabilityToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await hashCapabilityToken("abc")).toBe(await hashCapabilityToken("abc"));
    expect(await hashCapabilityToken("abd")).not.toBe(await hashCapabilityToken("abc"));
  });
});

describe("isCapabilityTokenShape", () => {
  test("rejects malformed tokens", async () => {
    const { token } = await mintCapabilityToken();
    expect(isCapabilityTokenShape(token)).toBe(true);
    for (const bad of [
      "",
      "!cmd",
      "mstcap_",
      "mstcap_short",
      `${token}x`,
      token.slice(0, -1),
      token.replace("mstcap_", "MSTCAP_"),
      "MSTCAP_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      `${token}!`,
    ]) {
      expect(isCapabilityTokenShape(bad)).toBe(false);
    }
  });
});

describe("googleModelFromPath", () => {
  test("extracts the model id from a valid generate-content pathname", () => {
    expect(googleModelFromPath("/models/gemini-2.5-flash:streamGenerateContent")).toBe(
      "gemini-2.5-flash",
    );
    expect(googleModelFromPath("/models/gemini_2.5-pro:streamGenerateContent")).toBe(
      "gemini_2.5-pro",
    );
  });

  test("returns null when the pathname does not match", () => {
    for (const pathname of [
      "/models/gemini-2.5-flash",
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
      "/models/gemini-2.5-flash:generateContent",
      "/models/:streamGenerateContent",
      "/v1/messages",
    ]) {
      expect(googleModelFromPath(pathname)).toBeNull();
    }
  });

  test("returns null for illegal model characters", () => {
    for (const pathname of [
      "/models/gemini 2.5:streamGenerateContent",
      "/models/gemini/2.5:streamGenerateContent",
      "/models/gemini*:streamGenerateContent",
      "/models/gemini%202.5:streamGenerateContent",
    ]) {
      expect(googleModelFromPath(pathname)).toBeNull();
    }
  });
});

describe("validateCapabilityRequest", () => {
  const base = {
    method: "POST",
    providerId: "opencode",
    pathname: "/v1/chat/completions",
    model: "model-a",
  };

  test("carries an optional policy snapshot without changing validation", () => {
    expect(record().policy).toBeUndefined();
    const withPolicy = record({ policy: DEFAULT_LLM_PROXY_POLICY });
    expect(withPolicy.policy).toEqual(DEFAULT_LLM_PROXY_POLICY);
    expect(validateCapabilityRequest(withPolicy, 1_000, 0, base)).toEqual({ ok: true });
    expect(validateCapabilityRequest(withPolicy, 10_000, 0, base)).toEqual({
      ok: false,
      code: "expired",
    });
    expect(validateCapabilityRequest(withPolicy, 1_000, 2, base)).toEqual({
      ok: false,
      code: "max_calls",
    });
  });

  test("passes a scoped request, with or without a model", () => {
    expect(validateCapabilityRequest(record(), 1_000, 0, base)).toEqual({ ok: true });
    expect(
      validateCapabilityRequest(record(), 1_000, 1, {
        method: "POST",
        providerId: "custom-anthropic",
        pathname: "/v1/messages",
      }),
    ).toEqual({ ok: true });
  });

  test.each(CAPABILITY_ENDPOINT_PATHS)("accepts POST %s", (pathname) => {
    expect(validateCapabilityRequest(record(), 1_000, 0, { ...base, pathname })).toEqual({
      ok: true,
    });
  });

  test("rejects every failure code in precedence order", () => {
    expect(validateCapabilityRequest(null, 1_000, 0, base)).toEqual({
      ok: false,
      code: "not_armed",
    });
    expect(validateCapabilityRequest(record(), 10_000, 0, base)).toEqual({
      ok: false,
      code: "expired",
    });
    expect(validateCapabilityRequest(record(), 10_001, 0, base)).toEqual({
      ok: false,
      code: "expired",
    });
    expect(validateCapabilityRequest(record(), 1_000, 2, base)).toEqual({
      ok: false,
      code: "max_calls",
    });
    expect(
      validateCapabilityRequest(record(), 1_000, 0, { ...base, providerId: "unknown" }),
    ).toEqual({ ok: false, code: "scope" });
    expect(
      validateCapabilityRequest(record(), 1_000, 0, { ...base, model: "model-other" }),
    ).toEqual({ ok: false, code: "model" });
    expect(
      validateCapabilityRequest(record(), 1_000, 0, {
        method: "POST",
        providerId: "custom-anthropic",
        pathname: "/v1/messages",
        model: "model-b",
      }),
    ).toEqual({ ok: false, code: "model" });
    expect(
      validateCapabilityRequest(record(), 1_000, 0, { ...base, method: "GET" }),
    ).toEqual({ ok: false, code: "endpoint" });
    expect(
      validateCapabilityRequest(record(), 1_000, 0, { ...base, pathname: "/v1/models" }),
    ).toEqual({ ok: false, code: "endpoint" });
    expect(
      validateCapabilityRequest(record(), 1_000, 0, { ...base, pathname: "/v1/chat/completions/" }),
    ).toEqual({ ok: false, code: "endpoint" });
  });

  test("precedence: expired beats max_calls and scope; max_calls beats scope", () => {
    expect(
      validateCapabilityRequest(record({ expiresAt: 0 }), 0, 99, {
        ...base,
        providerId: "unknown",
      }),
    ).toEqual({ ok: false, code: "expired" });
    expect(
      validateCapabilityRequest(record(), 1_000, 5, { ...base, providerId: "unknown" }),
    ).toEqual({ ok: false, code: "max_calls" });
  });

  test("accepts the google generate-content shape and checks the pathname model when body model is absent", () => {
    const googleRecord = record({
      providers: [
        {
          id: "google",
          runtimeId: "google",
          api: "google-generative-ai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          models: ["gemini-2.5-flash"],
          custom: false,
        },
      ],
      models: ["gemini-2.5-flash"],
    });
    expect(
      validateCapabilityRequest(googleRecord, 1_000, 0, {
        method: "POST",
        providerId: "google",
        pathname: "/models/gemini-2.5-flash:streamGenerateContent",
      }),
    ).toEqual({ ok: true });
    expect(
      validateCapabilityRequest(googleRecord, 1_000, 0, {
        method: "POST",
        providerId: "google",
        pathname: "/models/not-allowed:streamGenerateContent",
      }),
    ).toEqual({ ok: false, code: "model" });
    expect(
      validateCapabilityRequest(googleRecord, 1_000, 0, {
        method: "POST",
        providerId: "google",
        pathname: "/models/not-allowed:streamGenerateContent",
        model: "gemini-2.5-flash",
      }),
    ).toEqual({ ok: false, code: "model" });
    expect(
      validateCapabilityRequest(googleRecord, 1_000, 0, {
        method: "GET",
        providerId: "google",
        pathname: "/models/gemini-2.5-flash:streamGenerateContent",
      }),
    ).toEqual({ ok: false, code: "endpoint" });
    expect(
      validateCapabilityRequest(googleRecord, 1_000, 0, {
        method: "POST",
        providerId: "google",
        pathname: "/models/gemini-2.5-flash",
      }),
    ).toEqual({ ok: false, code: "endpoint" });
  });
});

const proxyBot: ProxyBotRecord = {
  botId: "bot-1",
  workspaceId: "ws-1",
  scope: "own",
  source: "byok",
  multiplier: 1,
  configDigest: "c".repeat(64),
  keyIds: { "opencode-zen": ["key-id-1", "key-id-2"] },
};

const proxyAlias: ProxyAliasRecord = {
  alias: "b0-opencode",
  botId: "bot-1",
  providerId: "opencode",
  runtimeId: "opencode-zen",
  custom: false,
  lanes: [{ api: "openai-completions", baseUrl: "https://upstream.example.com/v1" }],
  models: ["model-a", "model-b"],
  scope: "own",
  source: "byok",
  multiplier: 1,
  configDigest: "c".repeat(64),
  workspaceId: "ws-1",
};

function aliasCapability(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
  return record({
    workspaceId: "ws-1",
    bots: [proxyBot],
    aliases: [proxyAlias],
    ...overrides,
  });
}

describe("resolveCapabilityAlias", () => {
  test("carries the optional frozen keyIds on a bot record", () => {
    expect(aliasCapability().bots?.[0]?.keyIds).toEqual({
      "opencode-zen": ["key-id-1", "key-id-2"],
    });
  });

  test("resolves an alias declared on the record and ignores unknown aliases", () => {
    const record = aliasCapability();
    expect(resolveCapabilityAlias(record, "b0-opencode")).toEqual(proxyAlias);
    expect(resolveCapabilityAlias(record, "b1-opencode")).toBeNull();
  });

  test("returns null for a legacy record without aliases", () => {
    expect(resolveCapabilityAlias(record(), "b0-opencode")).toBeNull();
  });
});

describe("validateCapabilityAliasRequest", () => {
  const base = {
    method: "POST",
    alias: "b0-opencode",
    pathname: "/v1/chat/completions",
    model: "model-a",
  };

  test("accepts a scoped alias request with or without a model", () => {
    expect(validateCapabilityAliasRequest(aliasCapability(), 1_000, 0, base)).toEqual({ ok: true });
    expect(
      validateCapabilityAliasRequest(aliasCapability(), 1_000, 1, {
        method: "POST",
        alias: "b0-opencode",
        pathname: "/v1/chat/completions",
      }),
    ).toEqual({ ok: true });
  });

  test.each(CAPABILITY_ENDPOINT_PATHS)("accepts POST %s", (pathname) => {
    expect(validateCapabilityAliasRequest(aliasCapability(), 1_000, 0, { ...base, pathname })).toEqual({
      ok: true,
    });
  });

  test("rejects every failure code in precedence order", () => {
    expect(validateCapabilityAliasRequest(null, 1_000, 0, base)).toEqual({
      ok: false,
      code: "not_armed",
    });
    expect(validateCapabilityAliasRequest(aliasCapability({ expiresAt: 1_000 }), 1_000, 0, base)).toEqual({
      ok: false,
      code: "expired",
    });
    expect(validateCapabilityAliasRequest(aliasCapability({ maxCalls: 2 }), 1_000, 2, base)).toEqual({
      ok: false,
      code: "max_calls",
    });
    expect(
      validateCapabilityAliasRequest(aliasCapability(), 1_000, 0, { ...base, alias: "b9-unknown" }),
    ).toEqual({ ok: false, code: "scope" });
    expect(
      validateCapabilityAliasRequest(aliasCapability({ bots: [] }), 1_000, 0, base),
    ).toEqual({ ok: false, code: "scope" });
    expect(
      validateCapabilityAliasRequest(aliasCapability({ bots: [{ ...proxyBot, botId: "bot-2" }] }), 1_000, 0, base),
    ).toEqual({ ok: false, code: "scope" });
    expect(
      validateCapabilityAliasRequest(aliasCapability({ workspaceId: "ws-2" }), 1_000, 0, base),
    ).toEqual({ ok: false, code: "scope" });
    expect(
      validateCapabilityAliasRequest(aliasCapability(), 1_000, 0, { ...base, model: "model-other" }),
    ).toEqual({ ok: false, code: "model" });
    expect(
      validateCapabilityAliasRequest(aliasCapability(), 1_000, 0, { ...base, method: "GET" }),
    ).toEqual({ ok: false, code: "endpoint" });
    expect(
      validateCapabilityAliasRequest(aliasCapability(), 1_000, 0, { ...base, pathname: "/v1/models" }),
    ).toEqual({ ok: false, code: "endpoint" });
  });

  test("checks the google generate-content pathname model against the alias models", () => {
    const googleRecord = aliasCapability({
      aliases: [{ ...proxyAlias, models: ["gemini-2.5-flash"] }],
    });
    expect(
      validateCapabilityAliasRequest(googleRecord, 1_000, 0, {
        method: "POST",
        alias: "b0-opencode",
        pathname: "/models/gemini-2.5-flash:streamGenerateContent",
      }),
    ).toEqual({ ok: true });
    expect(
      validateCapabilityAliasRequest(googleRecord, 1_000, 0, {
        method: "POST",
        alias: "b0-opencode",
        pathname: "/models/not-allowed:streamGenerateContent",
        model: "gemini-2.5-flash",
      }),
    ).toEqual({ ok: false, code: "model" });
  });

  test("precedence: expired beats max_calls and scope; max_calls beats scope", () => {
    expect(
      validateCapabilityAliasRequest(aliasCapability({ expiresAt: 0 }), 0, 99, {
        ...base,
        alias: "b9-unknown",
      }),
    ).toEqual({ ok: false, code: "expired" });
    expect(
      validateCapabilityAliasRequest(aliasCapability(), 1_000, 5, { ...base, alias: "b9-unknown" }),
    ).toEqual({ ok: false, code: "max_calls" });
  });

  test("legacy records without new optional fields stay valid and alias validation refuses them as scope", () => {
    const legacy = record();
    expect(legacy.workspaceId).toBeUndefined();
    expect(legacy.aliases).toBeUndefined();
    expect(validateCapabilityRequest(legacy, 1_000, 0, {
      method: "POST",
      providerId: "opencode",
      pathname: "/v1/chat/completions",
      model: "model-a",
    })).toEqual({ ok: true });
    expect(validateCapabilityAliasRequest(legacy, 1_000, 0, base)).toEqual({
      ok: false,
      code: "scope",
    });
  });
});
