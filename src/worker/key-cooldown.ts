/**
 * Per-app LLM proxy key cooldown Durable Object and its pure TTL/key helpers.
 * Cooldown records carry only keyId-scoped metadata — never plaintext keys,
 * headers or response bodies.
 */

import { DurableObject } from "cloudflare:workers";
import type { DurableObjectNamespace, DurableObjectStorage } from "@cloudflare/workers-types";
import type { LlmProxyPolicy } from "../../packages/shared/src/llm-proxy-policy";

export type CooldownFailureReason =
  | "http_401"
  | "http_403"
  | "http_403_revoked"
  | "http_429"
  | "http_5xx"
  | "connect_reset";

export type CooldownRecord = {
  until_ms: number;
  reason: CooldownFailureReason;
  consecutive_failures: number;
  generation: number;
  updated_at_ms: number;
};

export type KeyCooldownClient = {
  getActiveMany(
    provider: string,
    keyIds: readonly string[],
    nowMs: number,
  ): Promise<Record<string, CooldownRecord>>;
  recordFailure(input: CooldownFailureInput): Promise<CooldownRecord>;
};

type CooldownFailureInput = {
  provider: string;
  keyId: string;
  reason: CooldownFailureReason;
  bodyText?: string;
  retryAfterHeader?: string | null;
  nowMs: number;
  policy: LlmProxyPolicy;
  expiresAtMs: number;
};

type CooldownDurationInput = {
  reason: CooldownFailureReason;
  bodyText?: string;
  retryAfterHeader?: string | null;
  previous?: CooldownRecord | null;
  nowMs: number;
  policy: LlmProxyPolicy;
};

type RecordCooldownInput = Omit<CooldownFailureInput, "provider" | "keyId">;

export function cooldownShardName(appId: string): string {
  return `key-cooldown:${appId}`;
}

export function cooldownStorageKey(providerId: string, keyId: string): string {
  return `cooldown:${providerId}:${keyId}`;
}

export function clampRetryAfterMs(
  value: string | null,
  policy: LlmProxyPolicy,
  nowMs: number,
): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let ms: number;
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else if (/^[A-Za-z]/.test(trimmed)) {
    // HTTP-date starts with a day name; reject numeric legacy Date.parse forms like "1.5".
    const parsed = Date.parse(trimmed);
    if (Number.isNaN(parsed)) return null;
    ms = parsed - nowMs;
  } else {
    return null;
  }
  return Math.max(policy.cooldownRateLimitMinMs, Math.min(policy.cooldownRateLimitMaxMs, ms));
}

export function isCredentialRevoked403(bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  if (lower.includes("revoked")) return true;
  return (
    lower.includes("invalid") &&
    (lower.includes("key") || lower.includes("credential") || lower.includes("token"))
  );
}

export function cooldownDurationMs(input: CooldownDurationInput): number {
  const { reason, policy } = input;
  switch (reason) {
    case "http_401":
      return policy.cooldownUnauthorizedMs;
    case "http_403":
      return isCredentialRevoked403(input.bodyText ?? "")
        ? policy.cooldownForbiddenCredentialMs
        : policy.cooldownForbiddenGenericMs;
    case "http_403_revoked":
      return policy.cooldownForbiddenCredentialMs;
    case "http_429": {
      const retryAfterMs = clampRetryAfterMs(input.retryAfterHeader ?? null, policy, input.nowMs);
      return retryAfterMs ?? policy.cooldownRateLimitDefaultMs;
    }
    case "http_5xx":
    case "connect_reset": {
      const previous = input.previous ?? null;
      const failures =
        previous !== null && previous.until_ms > input.nowMs
          ? previous.consecutive_failures + 1
          : 1;
      const exponent = Math.max(0, Math.min(20, failures - 1));
      return Math.min(
        policy.cooldownServerErrorMaxMs,
        policy.cooldownServerErrorBaseMs * 2 ** exponent,
      );
    }
  }
}

export async function recordCooldown(
  storage: DurableObjectStorage,
  providerId: string,
  keyId: string,
  input: RecordCooldownInput,
): Promise<CooldownRecord> {
  const storageKey = cooldownStorageKey(providerId, keyId);
  let previous = (await storage.get<CooldownRecord>(storageKey)) ?? null;
  if (
    previous !== null &&
    previous.until_ms <= input.nowMs &&
    input.nowMs - previous.updated_at_ms > input.policy.cooldownRetentionMs
  ) {
    await storage.delete(storageKey);
    previous = null;
  }

  const durationMs = cooldownDurationMs({
    reason: input.reason,
    bodyText: input.bodyText,
    retryAfterHeader: input.retryAfterHeader,
    previous,
    nowMs: input.nowMs,
    policy: input.policy,
  });
  const consecutiveFailures =
    previous !== null && previous.until_ms > input.nowMs
      ? previous.consecutive_failures + 1
      : 1;
  const record: CooldownRecord = {
    until_ms: Math.min(input.nowMs + durationMs, input.expiresAtMs),
    reason: input.reason,
    consecutive_failures: consecutiveFailures,
    generation: (previous?.generation ?? 0) + 1,
    updated_at_ms: input.nowMs,
  };
  await storage.put(storageKey, record);
  return record;
}

export function createKeyCooldownClient(
  namespace: DurableObjectNamespace,
  appId: string,
  retentionMs?: number,
): KeyCooldownClient {
  const stub = namespace.getByName(cooldownShardName(appId)) as unknown as {
    getActiveMany(
      provider: string,
      keyIds: readonly string[],
      nowMs: number,
      retentionMs?: number,
    ): Promise<Record<string, CooldownRecord>>;
    recordFailure(input: CooldownFailureInput): Promise<CooldownRecord>;
  };
  return {
    getActiveMany: (provider, keyIds, nowMs) =>
      retentionMs === undefined
        ? stub.getActiveMany(provider, keyIds, nowMs)
        : stub.getActiveMany(provider, keyIds, nowMs, retentionMs),
    recordFailure: (input) => stub.recordFailure(input),
  };
}

export class KeyCooldownV1 extends DurableObject {
  async getActiveMany(
    provider: string,
    keyIds: readonly string[],
    nowMs: number,
    // RPC clients call with three args; omitted retention keeps expired records until a write prunes them.
    retentionMs: number = Number.POSITIVE_INFINITY,
  ): Promise<Record<string, CooldownRecord>> {
    const active: Record<string, CooldownRecord> = {};
    const storageKeys = keyIds.map((keyId) => cooldownStorageKey(provider, keyId));
    const records = await this.ctx.storage.get<CooldownRecord>(storageKeys);
    for (let i = 0; i < keyIds.length; i += 1) {
      const keyId = keyIds[i]!;
      const storageKey = storageKeys[i]!;
      const record = records.get(storageKey);
      if (record === undefined) continue;
      if (record.until_ms <= nowMs) {
        if (nowMs - record.updated_at_ms > retentionMs) {
          await this.ctx.storage.delete(storageKey);
        }
        continue;
      }
      active[keyId] = record;
    }
    return active;
  }

  async recordFailure(input: CooldownFailureInput): Promise<CooldownRecord> {
    return recordCooldown(this.ctx.storage, input.provider, input.keyId, input);
  }
}
