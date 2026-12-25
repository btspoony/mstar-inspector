import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LLM_PROXY_POLICY,
  LLM_PROXY_POLICY_FIELDS,
  parseLlmProxyPolicy,
  type LlmProxyPolicy,
} from "../../packages/shared/src/llm-proxy-policy";

const TABLE: Array<{ key: keyof LlmProxyPolicy; value: number; min: number; max: number }> = [
  { key: "maxCallsPerAttempt", value: 10_000, min: 1, max: 100_000 },
  { key: "maxKeyAttempts", value: 3, min: 1, max: 10 },
  { key: "preFirstByteAttemptTimeoutMs", value: 30_000, min: 1_000, max: 120_000 },
  { key: "preFirstByteTotalBudgetPerRequestMs", value: 60_000, min: 1_000, max: 300_000 },
  { key: "keyRetryTotalBudgetPerReviewAttemptMs", value: 120_000, min: 0, max: 600_000 },
  { key: "fallbackReserveCapMs", value: 120_000, min: 1_000, max: 300_000 },
  { key: "fallbackReservePct", value: 25, min: 0, max: 90 },
  { key: "maxRequestBodyBytes", value: 8_388_608, min: 65_536, max: 33_554_432 },
  { key: "cooldownUnauthorizedMs", value: 300_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownForbiddenGenericMs", value: 30_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownForbiddenCredentialMs", value: 300_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownRateLimitDefaultMs", value: 30_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownRateLimitMinMs", value: 1_000, min: 100, max: 60_000 },
  { key: "cooldownRateLimitMaxMs", value: 3_600_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownServerErrorBaseMs", value: 30_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownServerErrorMaxMs", value: 900_000, min: 1_000, max: 3_600_000 },
  { key: "cooldownRetentionMs", value: 86_400_000, min: 0, max: 604_800_000 },
];

describe("DEFAULT_LLM_PROXY_POLICY", () => {
  test("matches the policy table value for value", () => {
    expect(Object.keys(DEFAULT_LLM_PROXY_POLICY).length).toBe(17);
    for (const { key, value } of TABLE) {
      expect(DEFAULT_LLM_PROXY_POLICY[key]).toBe(value);
    }
  });
});

describe("LLM_PROXY_POLICY_FIELDS", () => {
  test("covers all 17 policy keys in type order with the table bounds", () => {
    expect(LLM_PROXY_POLICY_FIELDS.map((field) => field.key)).toEqual(TABLE.map((entry) => entry.key));
    expect(new Set(LLM_PROXY_POLICY_FIELDS.map((field) => field.key)).size).toBe(17);
    for (const [index, field] of LLM_PROXY_POLICY_FIELDS.entries()) {
      const expected = TABLE[index];
      expect(expected).toBeDefined();
      if (expected === undefined) continue;
      expect(field.min).toBe(expected.min);
      expect(field.max).toBe(expected.max);
    }
  });
});

describe("parseLlmProxyPolicy", () => {
  test("accepts the default policy", () => {
    expect(parseLlmProxyPolicy(DEFAULT_LLM_PROXY_POLICY)).toEqual({
      ok: true,
      policy: DEFAULT_LLM_PROXY_POLICY,
    });
  });

  test("rejects non-plain-object inputs", () => {
    for (const raw of [null, undefined, [], "policy", 7, true, new Date()]) {
      expect(parseLlmProxyPolicy(raw)).toEqual({ ok: false, reason: "invalid_object" });
    }
  });

  test("rejects unknown extra keys", () => {
    expect(parseLlmProxyPolicy({ ...DEFAULT_LLM_PROXY_POLICY, extra: 1 })).toEqual({
      ok: false,
      reason: "unknown_field",
    });
  });

  for (const { key, min, max } of TABLE) {
    test(`rejects out-of-range, non-integer, non-number and missing values for ${key}`, () => {
      expect(parseLlmProxyPolicy({ ...DEFAULT_LLM_PROXY_POLICY, [key]: min - 1 })).toEqual({
        ok: false,
        reason: "invalid_field",
      });
      expect(parseLlmProxyPolicy({ ...DEFAULT_LLM_PROXY_POLICY, [key]: max + 1 })).toEqual({
        ok: false,
        reason: "invalid_field",
      });
      expect(parseLlmProxyPolicy({ ...DEFAULT_LLM_PROXY_POLICY, [key]: min + 0.5 })).toEqual({
        ok: false,
        reason: "invalid_field",
      });
      expect(parseLlmProxyPolicy({ ...DEFAULT_LLM_PROXY_POLICY, [key]: String(min) })).toEqual({
        ok: false,
        reason: "invalid_field",
      });
      const missing: Record<string, unknown> = { ...DEFAULT_LLM_PROXY_POLICY };
      delete missing[key];
      expect(parseLlmProxyPolicy(missing)).toEqual({ ok: false, reason: "missing_field" });
    });

    test(`accepts the inclusive bounds for ${key}`, () => {
      const withValue = (value: number) => {
        const next = { ...DEFAULT_LLM_PROXY_POLICY, [key]: value };
        if (next.cooldownRateLimitMinMs > next.cooldownRateLimitMaxMs) {
          next.cooldownRateLimitMinMs = next.cooldownRateLimitMaxMs;
        }
        if (next.cooldownServerErrorBaseMs > next.cooldownServerErrorMaxMs) {
          next.cooldownServerErrorBaseMs = next.cooldownServerErrorMaxMs;
        }
        return next;
      };
      expect(parseLlmProxyPolicy(withValue(min)).ok).toBe(true);
      expect(parseLlmProxyPolicy(withValue(max)).ok).toBe(true);
    });
  }

  test("rejects cross-field range inversions", () => {
    expect(
      parseLlmProxyPolicy({
        ...DEFAULT_LLM_PROXY_POLICY,
        cooldownRateLimitMinMs: 60_000,
        cooldownRateLimitMaxMs: 1_000,
      }),
    ).toEqual({ ok: false, reason: "invalid_range" });
    expect(
      parseLlmProxyPolicy({
        ...DEFAULT_LLM_PROXY_POLICY,
        cooldownServerErrorBaseMs: 3_600_000,
        cooldownServerErrorMaxMs: 1_000,
      }),
    ).toEqual({ ok: false, reason: "invalid_range" });
  });
});
