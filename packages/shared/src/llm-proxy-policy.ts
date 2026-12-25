/**
 * why: Shared LLM proxy policy contract — the operator-tunable retry, cooldown
 * and budget knobs frozen into each capability record. Zero-dependency by
 * construction: consumed by the Worker proxy, Durable Object, Admin API and
 * runtime config store, and admitted to the runner image graph.
 */

export type LlmProxyPolicy = {
  maxCallsPerAttempt: number;
  maxKeyAttempts: number;
  preFirstByteAttemptTimeoutMs: number;
  preFirstByteTotalBudgetPerRequestMs: number;
  keyRetryTotalBudgetPerReviewAttemptMs: number;
  fallbackReserveCapMs: number;
  fallbackReservePct: number;
  maxRequestBodyBytes: number;
  cooldownUnauthorizedMs: number;
  cooldownForbiddenGenericMs: number;
  cooldownForbiddenCredentialMs: number;
  cooldownRateLimitDefaultMs: number;
  cooldownRateLimitMinMs: number;
  cooldownRateLimitMaxMs: number;
  cooldownServerErrorBaseMs: number;
  cooldownServerErrorMaxMs: number;
  cooldownRetentionMs: number;
};

export const DEFAULT_LLM_PROXY_POLICY: LlmProxyPolicy = Object.freeze({
  maxCallsPerAttempt: 10_000,
  maxKeyAttempts: 3,
  preFirstByteAttemptTimeoutMs: 30_000,
  preFirstByteTotalBudgetPerRequestMs: 60_000,
  keyRetryTotalBudgetPerReviewAttemptMs: 120_000,
  fallbackReserveCapMs: 120_000,
  fallbackReservePct: 25,
  maxRequestBodyBytes: 8_388_608,
  cooldownUnauthorizedMs: 300_000,
  cooldownForbiddenGenericMs: 30_000,
  cooldownForbiddenCredentialMs: 300_000,
  cooldownRateLimitDefaultMs: 30_000,
  cooldownRateLimitMinMs: 1_000,
  cooldownRateLimitMaxMs: 3_600_000,
  cooldownServerErrorBaseMs: 30_000,
  cooldownServerErrorMaxMs: 900_000,
  cooldownRetentionMs: 86_400_000,
});

export type LlmProxyPolicyField = {
  key: keyof LlmProxyPolicy;
  min: number;
  max: number;
};

/** Field order matches the `LlmProxyPolicy` type definition. */
export const LLM_PROXY_POLICY_FIELDS: readonly LlmProxyPolicyField[] = Object.freeze([
  { key: "maxCallsPerAttempt", min: 1, max: 100_000 },
  { key: "maxKeyAttempts", min: 1, max: 10 },
  { key: "preFirstByteAttemptTimeoutMs", min: 1_000, max: 120_000 },
  { key: "preFirstByteTotalBudgetPerRequestMs", min: 1_000, max: 300_000 },
  { key: "keyRetryTotalBudgetPerReviewAttemptMs", min: 0, max: 600_000 },
  { key: "fallbackReserveCapMs", min: 1_000, max: 300_000 },
  { key: "fallbackReservePct", min: 0, max: 90 },
  { key: "maxRequestBodyBytes", min: 65_536, max: 33_554_432 },
  { key: "cooldownUnauthorizedMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownForbiddenGenericMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownForbiddenCredentialMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownRateLimitDefaultMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownRateLimitMinMs", min: 100, max: 60_000 },
  { key: "cooldownRateLimitMaxMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownServerErrorBaseMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownServerErrorMaxMs", min: 1_000, max: 3_600_000 },
  { key: "cooldownRetentionMs", min: 0, max: 604_800_000 },
]);

export type LlmProxyPolicyParse =
  | { ok: true; policy: LlmProxyPolicy }
  | { ok: false; reason: string };

const FIELD_KEYS: ReadonlySet<string> = new Set(LLM_PROXY_POLICY_FIELDS.map((field) => field.key));

/** Validate one stored policy value: plain object, 17 safe integers in range, ordered cooldown bounds. */
export function parseLlmProxyPolicy(raw: unknown): LlmProxyPolicyParse {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "invalid_object" };
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: "invalid_object" };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!FIELD_KEYS.has(key)) return { ok: false, reason: "unknown_field" };
  }
  const policy = {} as Record<keyof LlmProxyPolicy, number>;
  for (const field of LLM_PROXY_POLICY_FIELDS) {
    if (!Object.hasOwn(record, field.key)) return { ok: false, reason: "missing_field" };
    const value = record[field.key];
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < field.min ||
      value > field.max
    ) {
      return { ok: false, reason: "invalid_field" };
    }
    policy[field.key] = value;
  }
  if (
    policy.cooldownRateLimitMinMs > policy.cooldownRateLimitMaxMs ||
    policy.cooldownServerErrorBaseMs > policy.cooldownServerErrorMaxMs
  ) {
    return { ok: false, reason: "invalid_range" };
  }
  return { ok: true, policy: policy as LlmProxyPolicy };
}
