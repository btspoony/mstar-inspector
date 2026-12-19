import { describe, expect, test } from "bun:test";
import {
  ATTEMPT_PHASES,
  CHUNK_MAX_BYTES,
  EVENT_DATA_MAX_BYTES,
  LOG_EVENT_KEYS,
  LOG_EVENT_VERSION,
  REVIEW_HALT_STATES,
  WEBHOOK_PREPARE_STEPS,
  buildAttemptEvent,
  type AttemptEventEnvelope,
  type AttemptEventInput,
  type AttemptEventSource,
} from "../../src/contracts/log-event";
import type { ReviewHaltState } from "../../src/pipeline/consumer";
import type { AttemptPhase as PipelineAttemptPhase } from "../../src/pipeline/review-attempt-execution";

const NOW = Date.UTC(2026, 11, 5, 15, 29, 51, 535);

/**
 * Compile-time parity with the owners of the two vocabularies the contract
 * duplicates to stay pure: `HALT_SETTLEMENT`'s keys and `AttemptPhase`. A new
 * member on either side that this contract does not carry breaks typecheck.
 */
const haltParity: readonly ReviewHaltState[] = REVIEW_HALT_STATES;
const phaseParity: readonly PipelineAttemptPhase[] = ATTEMPT_PHASES;
type MissingHalt = Exclude<ReviewHaltState, (typeof REVIEW_HALT_STATES)[number]>;
type MissingPhase = Exclude<PipelineAttemptPhase, (typeof ATTEMPT_PHASES)[number]>;
const haltIsComplete: MissingHalt extends never ? true : never = true;
const phaseIsComplete: MissingPhase extends never ? true : never = true;

const BASE: AttemptEventInput = { source: "consumer", event: "consumer_delivery_finished" };

function built(input: AttemptEventInput, nowMs = NOW): AttemptEventEnvelope {
  const event = buildAttemptEvent(input, nowMs);
  if (event === null) throw new Error(`expected an envelope for ${input.event}`);
  return event;
}

describe("attempt event envelope", () => {
  test("carries every always-present key, with an explicit null for the unobserved ones", () => {
    const event = built(BASE);
    const alwaysPresent = LOG_EVENT_KEYS.filter((key) => key !== "content");
    expect(new Set(Object.keys(event))).toEqual(new Set(alwaysPresent));
    expect("content" in event).toBe(false);
    expect(event.v).toBe(LOG_EVENT_VERSION);
    expect(event.ts).toBe(new Date(NOW).toISOString());
    expect(event.source).toBe("consumer");
    expect(event.event).toBe("consumer_delivery_finished");
    for (const key of [
      "attempt_id",
      "delivery_key",
      "workflow_instance",
      "phase",
      "stage",
      "outcome",
      "error_code",
      "duration_ms",
    ] as const) {
      expect(event[key]).toBeNull();
    }
    expect(event.data).toEqual({});
  });

  test("consumer_delivery_retry is a catalog event with a process_message handler", () => {
    const retry = built({
      source: "consumer",
      event: "consumer_delivery_retry",
      data: { handler: "process_message", delay_s: 15 },
    });
    expect(retry.event).toBe("consumer_delivery_retry");
    expect(retry.data).toEqual({ handler: "process_message", delay_s: 15 });
    expect(
      buildAttemptEvent(
        { source: "consumer", event: "consumer_delivery_retry", data: { handler: "maintenance" } },
        NOW,
      ),
    ).toBeNull();
  });

  test("rejects an unknown top-level input key", () => {
    const input = { ...BASE, extra: true } as unknown as AttemptEventInput;
    expect(buildAttemptEvent(input, NOW)).toBeNull();
  });

  test("webhook_enqueued accepts coordinator_generation as an optional integer", () => {
    const withGeneration = built({
      source: "webhook",
      event: "webhook_enqueued",
      data: { coordinator_generation: 4 },
    });
    expect(withGeneration.data.coordinator_generation).toBe(4);
    const withoutGeneration = built({ source: "webhook", event: "webhook_enqueued", data: {} });
    expect("coordinator_generation" in withoutGeneration.data).toBe(false);
    for (const value of [1.5, -1, Number.NaN, "4"]) {
      expect(
        buildAttemptEvent(
          { source: "webhook", event: "webhook_enqueued", data: { coordinator_generation: value } },
          NOW,
        ),
      ).toBeNull();
    }
  });

  test("rejects an unknown member of any envelope enum", () => {
    expect(buildAttemptEvent({ ...BASE, source: "mystery" as AttemptEventSource }, NOW)).toBeNull();
    expect(
      buildAttemptEvent({ ...BASE, event: "mystery" as AttemptEventInput["event"] }, NOW),
    ).toBeNull();
    expect(
      buildAttemptEvent({ ...BASE, outcome: "mystery" as AttemptEventInput["outcome"] }, NOW),
    ).toBeNull();
    expect(
      buildAttemptEvent({ ...BASE, phase: "mystery" as AttemptEventInput["phase"] }, NOW),
    ).toBeNull();
    expect(
      buildAttemptEvent({ ...BASE, stage: "mystery" as AttemptEventInput["stage"] }, NOW),
    ).toBeNull();
    expect(
      buildAttemptEvent({ ...BASE, error_code: "review.mystery" as AttemptEventInput["error_code"] }, NOW),
    ).toBeNull();
  });

  test("accepts the lost-reply deferral and fault facts and the late-observation store fault", () => {
    for (const event of ["reconcile_lost_reply_deferred", "reconcile_lost_reply_failed"] as const) {
      const fact = built({
        source: "reconcile",
        event,
        attempt_id: "attempt-1",
        delivery_key: "delivery-1",
        error_code: "review.paid.reply_lost",
        data: { code: "review.paid.reply_lost" },
      });
      expect(fact.event).toBe(event);
      expect(fact.error_code).toBe("review.paid.reply_lost");
    }
    const failed = built({
      source: "reconcile",
      event: "reconcile_lost_reply_failed",
      data: { code: "review.paid.reply_lost", detail: "settlement read down" },
    });
    expect(failed.data.detail).toBe("settlement read down");
    const fault = built({
      source: "reconcile",
      event: "side_store_fault",
      attempt_id: "attempt-1",
      data: { store: "attempt_observation", op: "write", detail: "sync down" },
    });
    expect(fault.data).toEqual({ store: "attempt_observation", op: "write", detail: "sync down" });
  });

  test("rejects a negative or fractional duration_ms", () => {
    expect(buildAttemptEvent({ ...BASE, duration_ms: -1 }, NOW)).toBeNull();
    expect(buildAttemptEvent({ ...BASE, duration_ms: 1.5 }, NOW)).toBeNull();
    expect(buildAttemptEvent({ ...BASE, duration_ms: Number.NaN }, NOW)).toBeNull();
    expect(built({ ...BASE, duration_ms: 0 }).duration_ms).toBe(0);
    expect(built({ ...BASE, duration_ms: 298_671 }).duration_ms).toBe(298_671);
  });

  test("cuts an over-bound data value and names its key in data.truncated", () => {
    // Non-hex on purpose: a 40+ hex run is itself secret-shaped and would be
    // redacted before the byte bound applies.
    const event = built({ ...BASE, data: { detail: "x".repeat(EVENT_DATA_MAX_BYTES) } });
    expect(event.data.truncated).toEqual(["detail"]);
    expect(typeof event.data.detail).toBe("string");
    expect(new TextEncoder().encode(JSON.stringify(event.data)).length).toBeLessThanOrEqual(
      EVENT_DATA_MAX_BYTES,
    );
  });

  test("replaces a reserved-key value with the redaction marker", () => {
    const event = built({ ...BASE, data: { access_token: "ghp_abcdefghijklmnopqrst", detail: "kept" } });
    expect(event.data.access_token).toBe("[REDACTED]");
    expect(event.data.detail).toBe("kept");
  });

  test("removes a secret shape and an exact secret from a data string", () => {
    const shaped = built({ ...BASE, data: { detail: "token is ghp_abcdefghijklmnopqrst" } });
    expect(shaped.data.detail).not.toContain("ghp_");
    expect(shaped.data.detail).toContain("[REDACTED]");
    const exact = built({
      ...BASE,
      data: { detail: "value=exact-secret-value" },
      secrets: ["exact-secret-value"],
    });
    expect(exact.data.detail).not.toContain("exact-secret-value");
  });

  test("carries content only on sandbox_output, cut to the chunk bound", () => {
    const chunk = built({
      ...BASE,
      source: "sandbox",
      event: "sandbox_output",
      content: "x".repeat(CHUNK_MAX_BYTES + 32),
    });
    expect(typeof chunk.content).toBe("string");
    const kept = new TextEncoder().encode(chunk.content!).length;
    expect(kept).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
    expect(chunk.data.truncated).toBe(true);
    expect(chunk.data.bytes_kept).toBe(kept);
    const other = built({ ...BASE, content: "not a stream" });
    expect("content" in other).toBe(false);
  });

  test("keeps the stream's boolean truncated and names a generic cut under truncated_keys", () => {
    const event = built({
      ...BASE,
      source: "sandbox",
      event: "sandbox_output",
      data: {
        stream: "stdout",
        truncated: false,
        bytes_total: 9_000,
        bytes_kept: 9_000,
        stdout_tail: "x".repeat(9_000),
      },
    });
    expect(event.data.truncated).toBe(false);
    expect(event.data.truncated_keys).toEqual(["stdout_tail"]);
    expect(new TextEncoder().encode(JSON.stringify(event.data)).length).toBeLessThanOrEqual(
      EVENT_DATA_MAX_BYTES,
    );
  });

  test("cuts escaping-heavy text instead of dropping the event", () => {
    const event = built({ ...BASE, data: { detail: '"\n\\'.repeat(4_000) } });
    expect(event.data.truncated).toEqual(["detail"]);
    expect(typeof event.data.detail).toBe("string");
    expect((event.data.detail as string).length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(JSON.stringify(event.data)).length).toBeLessThanOrEqual(
      EVENT_DATA_MAX_BYTES,
    );
  });

  test("rejects an unknown member of a closed data enum", () => {
    expect(buildAttemptEvent({ ...BASE, data: { kind: "ok" } }, NOW)).not.toBeNull();
    expect(buildAttemptEvent({ ...BASE, data: { kind: "invented" } }, NOW)).toBeNull();

    const command: AttemptEventInput = { source: "sandbox", event: "sandbox_command_finished" };
    const commandOk = built({
      ...command,
      data: { method: "run_marked", result: "reply_lost", evidence_status: "captured" },
    });
    expect(commandOk.data.result).toBe("reply_lost");
    expect(buildAttemptEvent({ ...command, data: { result: "invented" } }, NOW)).toBeNull();

    expect(
      buildAttemptEvent(
        { source: "consumer", event: "side_store_fault", data: { store: "reviews", op: "mixed" } },
        NOW,
      ),
    ).not.toBeNull();
    expect(
      buildAttemptEvent(
        { source: "consumer", event: "side_store_fault", data: { store: "reviews", op: "invented" } },
        NOW,
      ),
    ).toBeNull();
    expect(
      buildAttemptEvent(
        { source: "workflow", event: "workflow_step_started", data: { step: "not-a-step" } },
        NOW,
      ),
    ).toBeNull();

    const succession: AttemptEventInput = { source: "consumer", event: "consumer_succession_probed" };
    for (const evidence of ["no-container", "revoked", "running", "unavailable"]) {
      expect(
        built({ ...succession, data: { prior_attempt_id: "a", evidence, probe_due: "hard_stop" } }).data
          .evidence,
      ).toBe(evidence);
    }
    expect(
      buildAttemptEvent({ ...succession, data: { prior_attempt_id: "a", evidence: "invented" } }, NOW),
    ).toBeNull();
    expect(
      buildAttemptEvent(
        { source: "consumer", event: "side_store_fault", data: { store: "attempt_log", op: "write" } },
        NOW,
      ),
    ).not.toBeNull();
    expect(
      buildAttemptEvent(
        { source: "log", event: "log_budget_exhausted", data: { cut: "backfill", limit: 512, events: 1 } },
        NOW,
      ),
    ).not.toBeNull();
    // R14: the handoff cut carries the dropped diagnostic counts.
    const handoff = buildAttemptEvent(
      {
        source: "log",
        event: "log_budget_exhausted",
        data: {
          cut: "handoff",
          limit: 262_144,
          events: 12,
          dropped_batches: 2,
          dropped_bytes: 3_000,
        },
      },
      NOW,
    );
    expect(handoff?.data).toMatchObject({
      cut: "handoff",
      limit: 262_144,
      events: 12,
      dropped_batches: 2,
      dropped_bytes: 3_000,
    });
    expect(
      buildAttemptEvent(
        { source: "log", event: "log_budget_exhausted", data: { cut: "invented", limit: 512, events: 1 } },
        NOW,
      ),
    ).toBeNull();
  });
});

describe("enums closed by the emit-point inventory", () => {
  test("halt is exactly HALT_SETTLEMENT's keys", () => {
    expect(REVIEW_HALT_STATES).toEqual(["paused-platform", "blocked-deployment-gate"]);
    expect(haltParity).toEqual(REVIEW_HALT_STATES);
    expect(haltIsComplete).toBe(true);
    for (const halt of REVIEW_HALT_STATES) {
      expect(
        built({ source: "consumer", event: "consumer_batch_halted", data: { halt, batch_size: 1 } }).data
          .halt,
      ).toBe(halt);
      expect(
        built({ source: "consumer", event: "consumer_halt_settle_failed", data: { halt, detail: "x" } })
          .data.halt,
      ).toBe(halt);
    }
    expect(
      buildAttemptEvent(
        { source: "consumer", event: "consumer_batch_halted", data: { halt: "halted" } },
        NOW,
      ),
    ).toBeNull();
  });

  test("sandbox_process_observed.state and the teardown disposition are closed sets", () => {
    for (const state of ["running", "exited", "lost", "unavailable"]) {
      expect(
        built({ source: "sandbox", event: "sandbox_process_observed", data: { state, pid: 1 } }).data.state,
      ).toBe(state);
    }
    expect(
      buildAttemptEvent(
        { source: "sandbox", event: "sandbox_process_observed", data: { state: "stopped" } },
        NOW,
      ),
    ).toBeNull();

    const teardown = built({
      source: "sandbox",
      event: "sandbox_teardown",
      data: {
        result: "unproven",
        retention: "unknown",
        inflight_released: false,
        process_state: "unavailable",
        stop_reason: "unavailable",
        observation_complete: false,
      },
    });
    expect(teardown.data).toMatchObject({
      process_state: "unavailable",
      stop_reason: "unavailable",
      observation_complete: false,
    });
    expect(
      buildAttemptEvent(
        { source: "sandbox", event: "sandbox_teardown", data: { stop_reason: "assumed" } },
        NOW,
      ),
    ).toBeNull();
  });

  test("webhook_prepare_failed.step is the closed set of runBeforeEnqueue labels", () => {
    expect(WEBHOOK_PREPARE_STEPS).toEqual([
      "pre-enqueue hook failed — the refusal still holds",
      "pre-enqueue hook failed — enqueueing anyway",
    ]);
    for (const step of WEBHOOK_PREPARE_STEPS) {
      expect(
        built({ source: "webhook", event: "webhook_prepare_failed", data: { step, detail: "x" } }).data
          .step,
      ).toBe(step);
    }
    expect(
      buildAttemptEvent(
        { source: "webhook", event: "webhook_prepare_failed", data: { step: "anything else" } },
        NOW,
      ),
    ).toBeNull();
  });

  test("the reconcile close-out members are catalog outcomes", () => {
    expect(
      built({
        source: "check",
        event: "check_recovery_finished",
        data: { check_id: "check-1", outcome: "deferred_recovery", desired: "in_progress" },
      }).data.outcome,
    ).toBe("deferred_recovery");
    expect(
      built({
        source: "reconcile",
        event: "reconcile_publication_finished",
        data: { lane: "publication", outcome: "applied" },
      }).data.outcome,
    ).toBe("applied");
    for (const [event, data] of [
      ["check_recovery_finished", { check_id: "check-1", outcome: "deferred" }],
      ["reconcile_publication_finished", { lane: "publication", outcome: "applied_elsewhere" }],
      ["reconcile_publication_finished", { lane: "thread", outcome: "applied" }],
    ] as const) {
      expect(buildAttemptEvent({ source: "reconcile", event, data }, NOW)).toBeNull();
    }
  });

  test("workflow_review_degraded.phase is the degraded publication phase", () => {
    for (const phase of ["confirmed", "unknown", "settlement-owned", "failed"]) {
      const event = built({
        source: "workflow",
        event: "workflow_review_degraded",
        phase: "collect",
        data: { reason: "schema_invalid", diagnostic: "x", phase, detail: "x" },
      });
      expect(event.phase).toBe("collect");
      expect(event.data.phase).toBe(phase);
    }
    expect(
      buildAttemptEvent(
        {
          source: "workflow",
          event: "workflow_review_degraded",
          outcome: "failed",
          data: { reason: "schema_invalid", phase: "collect" },
        },
        NOW,
      ),
    ).toBeNull();
    expect(
      buildAttemptEvent(
        {
          source: "workflow",
          event: "workflow_review_degraded",
          data: { reason: "schema_invalid", phase: "invented" },
        },
        NOW,
      ),
    ).toBeNull();
  });

  test("workflow_input_capture.input carries the lifecycle-target read", () => {
    const event = built({
      source: "workflow",
      event: "workflow_input_capture",
      data: {
        input: "lifecycle_targets",
        fallback: "context_unavailable",
        step: "prepare",
        reason: "capture_failed",
        detail: "x",
      },
    });
    expect(event.data.input).toBe("lifecycle_targets");
    expect(
      buildAttemptEvent(
        {
          source: "workflow",
          event: "workflow_input_capture",
          data: { input: "lifecycle", fallback: "context_unavailable" },
        },
        NOW,
      ),
    ).toBeNull();
  });
});

describe("SHA identity redaction", () => {
  const SHA40 = "0123456789abcdef0123456789abcdef01234567";
  const SHA64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  test("a bare 40- or 64-hex value under a SHA-named data key survives", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { keyed_head_sha: SHA40, live_head_sha: SHA64 },
    });
    expect(event.data.keyed_head_sha).toBe(SHA40);
    expect(event.data.live_head_sha).toBe(SHA64);
  });

  test("an exact secret still redacts a SHA-named value", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { keyed_head_sha: SHA40 },
      secrets: [SHA40],
    });
    expect(event.data.keyed_head_sha).toBe("[REDACTED]");
  });

  test("free text and non-SHA keys keep the hex redaction", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { detail: `head ${SHA40}`, head_sha_reason: SHA40 },
    });
    expect(event.data.detail).toBe("head [REDACTED]");
    expect(event.data.head_sha_reason).toBe("[REDACTED]");
  });

  test("a malformed identity value keeps the normal hex redaction", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { held_head_sha: `sha:${SHA40}` },
    });
    expect(event.data.held_head_sha).toBe("sha:[REDACTED]");
  });
});

describe("SHA identity redaction — exact, top-level, scalar", () => {
  const SHA40 = "0123456789abcdef0123456789abcdef01234567";
  const SHA64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  test("a trailing newline or CR is not a bare SHA and keeps the hex redaction", () => {
    const lf = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { head_sha: `${SHA40}\n` },
    });
    expect(lf.data.head_sha).toBe("[REDACTED]\n");
    const crlf = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { base_sha: `${SHA64}\r\n` },
    });
    expect(crlf.data.base_sha).toBe("[REDACTED]\r\n");
  });

  test("a nested object never inherits the parent SHA key", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { head_sha: { detail: SHA40, head_sha: SHA40 } },
    });
    expect(event.data.head_sha).toEqual({ detail: "[REDACTED]", head_sha: "[REDACTED]" });
  });

  test("a nested array never inherits the parent SHA key", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { head_sha: [SHA40, SHA64] },
    });
    expect(event.data.head_sha).toEqual(["[REDACTED]", "[REDACTED]"]);
  });

  test("an exact secret nested under a SHA key is still redacted", () => {
    const event = built({
      source: "consumer",
      event: "consumer_delivery_probe",
      data: { head_sha: { detail: "topsecretvalue" } },
      secrets: ["topsecretvalue"],
    });
    expect(event.data.head_sha).toEqual({ detail: "[REDACTED]" });
  });
});

describe("runner result digest redaction", () => {
  // sha256("test"): a real digest, not a repeated character.
  const DIGEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const SHA40 = "0123456789abcdef0123456789abcdef01234567";

  function resultEvent(data: Record<string, unknown>, secrets?: readonly string[]) {
    return built({
      source: "runner",
      event: "runner_result",
      data: { result_kind: "review_envelope", ...data },
      secrets,
    });
  }

  test("a bare 64-hex digest on runner_result survives", () => {
    expect(resultEvent({ sha256: DIGEST }).data.sha256).toBe(DIGEST);
  });

  test("a 40-hex, prefixed, or trailing-newline value keeps the hex redaction", () => {
    expect(resultEvent({ sha256: SHA40 }).data.sha256).toBe("[REDACTED]");
    expect(resultEvent({ sha256: `sha256:${DIGEST}` }).data.sha256).toBe("sha256:[REDACTED]");
    expect(resultEvent({ sha256: `${DIGEST}\n` }).data.sha256).toBe("[REDACTED]\n");
  });

  test("a nested digest never inherits the top-level exemption", () => {
    expect(resultEvent({ sha256: { sha256: DIGEST } }).data.sha256).toEqual({
      sha256: "[REDACTED]",
    });
    expect(resultEvent({ sha256: [DIGEST] }).data.sha256).toEqual(["[REDACTED]"]);
  });

  test("an exact secret still redacts the digest", () => {
    expect(resultEvent({ sha256: DIGEST }, [DIGEST]).data.sha256).toBe("[REDACTED]");
  });

  test("the exemption is runner_result only, and never free text", () => {
    expect(
      built({ source: "sandbox", event: "sandbox_command_finished", data: { sha256: DIGEST } }).data
        .sha256,
    ).toBe("[REDACTED]");
    expect(resultEvent({ detail: DIGEST }).data.detail).toBe("[REDACTED]");
  });
});

describe("the classified-review catalog", () => {
  test("the oversized adoption input is a catalog class; an unknown class is refused", () => {
    const accepted = built({
      source: "workflow",
      event: "workflow_review_classified",
      phase: "prepare",
      outcome: "refused",
      error_code: "review.input.oversized",
      data: {
        class: "adoption_input_overflow",
        max_bytes: 1,
        required_bytes: 2_048,
        overflow_sections: ["diffText"],
      },
    });
    expect(accepted.data).toMatchObject({ class: "adoption_input_overflow", max_bytes: 1, required_bytes: 2_048 });
    expect(
      buildAttemptEvent(
        { source: "workflow", event: "workflow_review_classified", data: { class: "not_a_catalog_class" } },
        NOW,
      ),
    ).toBeNull();
  });
});
