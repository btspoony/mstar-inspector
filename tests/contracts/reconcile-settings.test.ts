import { describe, expect, test } from "bun:test";
import {
  PUBLICATION_SCAN_RESERVED_PAGES,
  RECONCILE_DEFAULTS,
  RECONCILE_FIELDS,
  RECONCILE_LIMITS,
  RECONCILE_RULES,
  publicationScanReservationRequests,
  publicationTriggerBudgetOf,
  type ReconcileValues,
} from "../../src/contracts/reconcile-settings";

describe("operator-controlled recovery bounds (Task 6)", () => {
  test("trigger retry max/cooldown are settings with documented absent-row defaults", () => {
    expect(RECONCILE_FIELDS).toContain("lifecycleTriggerMaxAttempts" as never);
    expect(RECONCILE_FIELDS).toContain("lifecycleTriggerCooldownMs" as never);
    expect(RECONCILE_RULES.lifecycleTriggerMaxAttempts).toEqual({
      key: "platform.reconcile.lifecycle.trigger_max_attempts", fallback: 2, min: 1, max: 10,
    });
    expect(RECONCILE_RULES.lifecycleTriggerCooldownMs).toEqual({
      key: "platform.reconcile.lifecycle.trigger_cooldown_ms", fallback: 300_000, min: 60_000, max: 3_600_000,
    });
    expect(publicationTriggerBudgetOf(RECONCILE_DEFAULTS)).toEqual({ maxAttempts: 2, cooldownMs: 300_000 });
    const override = { ...RECONCILE_DEFAULTS, lifecycleTriggerMaxAttempts: 1, lifecycleTriggerCooldownMs: 60_000 };
    expect(publicationTriggerBudgetOf(override)).toEqual({ maxAttempts: 1, cooldownMs: 60_000 });
  });

  test("the complete-scan reservation covers the walk, its stability pass and the direct reads", () => {
    expect(publicationScanReservationRequests(PUBLICATION_SCAN_RESERVED_PAGES)).toBe(3);
    expect(publicationScanReservationRequests(3)).toBe(7);
    expect(publicationScanReservationRequests(0)).toBe(3);
    // A target-bearing (update) publication also pays for its direct target read.
    expect(publicationScanReservationRequests(PUBLICATION_SCAN_RESERVED_PAGES, true)).toBe(4);
    expect(publicationScanReservationRequests(3, true)).toBe(8);
    expect(publicationScanReservationRequests(0, true)).toBe(4);
    // A reservation alone must never exceed the run allowance the operator set.
    expect(publicationScanReservationRequests(PUBLICATION_SCAN_RESERVED_PAGES)).toBeLessThanOrEqual(
      (RECONCILE_DEFAULTS as ReconcileValues).lifecyclePublicationLaneMaxRequests,
    );
    expect(RECONCILE_LIMITS.lifecycleTriggerCooldownMs.min).toBeGreaterThan(0);
  });
});
