import { describe, expect, test } from "bun:test";
import {
  ATTEMPT_EVENT_SOURCES,
  EVENT_DATA_MAX_BYTES,
  PROXY_KEY_ATTEMPT_REASONS,
  buildAttemptEvent,
  type AttemptEventEnvelope,
  type AttemptEventInput,
} from "../../src/contracts/log-event";

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const KEY_ID = "0123456789abcdef";

const PROXY_BASE: AttemptEventInput = {
  source: "proxy",
  event: "proxy_key_attempt",
  attempt_id: "attempt-1",
  workflow_instance: "attempt-1",
  phase: "review",
  stage: "sandbox",
};

function built(input: AttemptEventInput, nowMs = NOW): AttemptEventEnvelope {
  const event = buildAttemptEvent(input, nowMs);
  if (event === null) throw new Error(`expected an envelope for ${input.event}`);
  return event;
}

function proxyData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: "req-1",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    key_id: KEY_ID,
    key_index: 0,
    key_attempt: 1,
    pool_size: 2,
    status: 429,
    reason: "http_429",
    first_byte_forwarded: false,
    will_retry: true,
    cooldown_until_ms: 1_800_000_000_000,
    fallback_reserve_remaining_ms: 30_000,
    scrubbed: false,
    cooldown_write_failed: false,
    ...overrides,
  };
}

describe("proxy_key_attempt telemetry contract", () => {
  test("proxy is a catalog source and proxy_key_attempt is a catalog event", () => {
    expect(ATTEMPT_EVENT_SOURCES).toContain("proxy");
    const event = built({ ...PROXY_BASE, data: proxyData() });
    expect(event.source).toBe("proxy");
    expect(event.event).toBe("proxy_key_attempt");
    expect(event.phase).toBe("review");
    expect(event.stage).toBe("sandbox");
  });

  test("a complete data payload survives with its 16-hex key_id intact", () => {
    const event = built({ ...PROXY_BASE, data: proxyData() });
    expect(event.data).toEqual(proxyData());
    // 16 hex is below the 40-char bare-hex secret shape, so key_id is never redacted.
    expect(event.data.key_id).toBe(KEY_ID);
  });

  test("key_id must be exactly 16 lowercase hex characters; null is not applicable", () => {
    for (const keyId of [
      "0123456789abcde",
      "0123456789abcdef0",
      "0123456789ABCDEF",
      "0123456789abcdeg",
      `key:${KEY_ID}`,
      `${KEY_ID}\n`,
      12345,
    ]) {
      expect(buildAttemptEvent({ ...PROXY_BASE, data: proxyData({ key_id: keyId }) }, NOW)).toBeNull();
    }
    const absent = built({ ...PROXY_BASE, data: proxyData({ key_id: null }) });
    expect(absent.data.key_id).toBeNull();
    const { key_id: _omitted, ...withoutKeyId } = proxyData();
    expect(built({ ...PROXY_BASE, data: withoutKeyId }).data).not.toHaveProperty("key_id");
  });

  test("reason is a closed set of ProxyKeyAttemptReason members", () => {
    expect(PROXY_KEY_ATTEMPT_REASONS).toContain("ok");
    expect(new Set(PROXY_KEY_ATTEMPT_REASONS).size).toBe(PROXY_KEY_ATTEMPT_REASONS.length);
    for (const reason of PROXY_KEY_ATTEMPT_REASONS) {
      expect(built({ ...PROXY_BASE, data: proxyData({ reason }) }).data.reason).toBe(reason);
    }
    for (const reason of ["http_418", "OK", "", 429]) {
      expect(buildAttemptEvent({ ...PROXY_BASE, data: proxyData({ reason }) }, NOW)).toBeNull();
    }
  });

  test("integer fields refuse negative, fractional, non-numeric values; null is allowed", () => {
    for (const field of [
      "key_index",
      "key_attempt",
      "pool_size",
      "status",
      "cooldown_until_ms",
      "fallback_reserve_remaining_ms",
    ]) {
      for (const bad of [-1, 1.5, "1", Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(
          buildAttemptEvent({ ...PROXY_BASE, data: proxyData({ [field]: bad }) }, NOW),
        ).toBeNull();
      }
      expect(built({ ...PROXY_BASE, data: proxyData({ [field]: null }) }).data[field]).toBeNull();
    }
    const event = built({
      ...PROXY_BASE,
      data: proxyData({ status: null, cooldown_until_ms: null, key_index: 0 }),
    });
    expect(event.data.status).toBeNull();
    expect(event.data.cooldown_until_ms).toBeNull();
    expect(event.data.key_index).toBe(0);
  });
});

describe("workflow_credential_pool key_ids shape", () => {
  const POOL_BASE: AttemptEventInput = { source: "workflow", event: "workflow_credential_pool" };

  test("an accepted pool carries ordered 16-hex key_ids without redaction", () => {
    const keyIds = [KEY_ID, "fedcba9876543210"];
    const event = built({
      ...POOL_BASE,
      data: {
        provider: "opencode",
        key_source: "stored",
        state: "accepted",
        key_count: 2,
        key_ids: keyIds,
      },
    });
    expect(event.data.key_ids).toEqual(keyIds);
  });

  test("a malformed key_ids element or a non-array key_ids refuses the event", () => {
    for (const keyIds of [
      [KEY_ID, "0123456789abcde"],
      [KEY_ID, "0123456789ABCDEF"],
      [KEY_ID, 12345],
      [KEY_ID, `key:${KEY_ID}`],
      "0123456789abcdef",
      [KEY_ID, `${KEY_ID}\n`],
    ]) {
      expect(
        buildAttemptEvent(
          {
            ...POOL_BASE,
            data: { provider: "opencode", state: "accepted", key_count: 2, key_ids: keyIds },
          },
          NOW,
        ),
      ).toBeNull();
    }
  });

  test("events without key_ids keep the legacy shape for accepted, empty, and dropped", () => {
    const accepted = built({
      ...POOL_BASE,
      data: { provider: "opencode", key_source: "stored", state: "accepted", key_count: 2 },
    });
    expect(accepted.data).toEqual({
      provider: "opencode",
      key_source: "stored",
      state: "accepted",
      key_count: 2,
    });
    const empty = built({
      ...POOL_BASE,
      data: { provider: "custom-1", key_source: "custom", state: "empty", key_count: 0 },
    });
    expect(empty.data.state).toBe("empty");
    const dropped = built({ ...POOL_BASE, data: { provider: "legacy", state: "dropped" } });
    expect(dropped.data).toEqual({ provider: "legacy", state: "dropped" });
  });
});

describe("proxy_key_attempt data budget", () => {
  test("oversized data is cut to EVENT_DATA_MAX_BYTES with the cut key recorded", () => {
    const event = built({
      ...PROXY_BASE,
      data: proxyData({ detail: "x".repeat(EVENT_DATA_MAX_BYTES) }),
    });
    expect(event.data.truncated).toContain("detail");
    expect(event.data.key_id).toBe(KEY_ID);
    expect(event.data.reason).toBe("http_429");
    expect(new TextEncoder().encode(JSON.stringify(event.data)).length).toBeLessThanOrEqual(
      EVENT_DATA_MAX_BYTES,
    );
  });
});
