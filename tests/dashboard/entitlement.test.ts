import { describe, expect, test } from "bun:test";
import {
  checkEntitlement,
  decodeWorkspacePlanRows,
  isMcpAllowedForPlan,
  resolveWorkspacePlan,
  resolveWorkspacePlans,
  workspacePlanStatement,
} from "../../src/dashboard/entitlement";
import { FREE_SHARED_BOT_ALLOWED_KEY, setFreeSharedBotAllowed } from "../../src/dashboard/runtime-config-store";
import { t } from "../../src/i18n";
import type { WorkspaceStoreD1 } from "../../src/dashboard/workspace-store";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const WS = "default";
const TS = "2026-10-24T00:00:00.000Z";

function seedSubscription(db: TestD1, planId: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES (?, ?, 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
    )
    .run(WS, planId, TS, TS);
}

const SHAPES = [
  { plan: null, planId: "free", includedMembers: 5, sharedBotAllowed: false, appsPerWorkspace: 1 },
  { plan: "free", planId: "free", includedMembers: 5, sharedBotAllowed: false, appsPerWorkspace: 1 },
  { plan: "pro", planId: "pro", includedMembers: null, sharedBotAllowed: true, appsPerWorkspace: 10 },
  {
    plan: "unlimited",
    planId: "unlimited",
    includedMembers: null,
    sharedBotAllowed: true,
    appsPerWorkspace: null,
  },
] as const;

function migrated(shape: (typeof SHAPES)[number] | null): TestD1 {
  const db = createMigratedTestD1();
  if (shape?.plan != null) seedSubscription(db, shape.plan);
  return db;
}

const SELF_HOSTED = { planId: "unlimited", includedMembers: null, sharedBotAllowed: true, appsPerWorkspace: null };

describe("workspacePlanStatement — parity with resolveWorkspacePlans", () => {
  const NOW = new Date("2026-12-19T12:00:00.000Z");
  const BEFORE = "2026-12-19T11:00:00.000Z";
  const AFTER = "2026-12-19T13:00:00.000Z";

  type PaidRow = {
    paymentStatus: "current" | "past_due";
    graceUntil: string | null;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    subscriptionRef: string | null;
    catalogVersionId: string | null;
  };

  function seedPaidRow(db: TestD1, row: PaidRow): void {
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions
           (workspace_id, plan_id, status, created_at, updated_at, subscription_ref, catalog_version_id,
            current_period_start, current_period_end, payment_status, grace_until)
         VALUES (?, 'pro', 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        WS,
        TS,
        TS,
        row.subscriptionRef,
        row.catalogVersionId,
        row.currentPeriodStart,
        row.currentPeriodEnd,
        row.paymentStatus,
        row.graceUntil,
      );
  }

  const cases: Array<{ name: string; row: PaidRow; expected: string }> = [
    {
      name: "expired period",
      row: {
        paymentStatus: "current",
        graceUntil: null,
        currentPeriodStart: BEFORE,
        currentPeriodEnd: BEFORE,
        subscriptionRef: "sub-1",
        catalogVersionId: null,
      },
      expected: "free",
    },
    {
      name: "past_due inside its grace window",
      row: {
        paymentStatus: "past_due",
        graceUntil: AFTER,
        currentPeriodStart: BEFORE,
        currentPeriodEnd: BEFORE,
        subscriptionRef: "sub-1",
        catalogVersionId: null,
      },
      expected: "pro",
    },
    {
      name: "past_due after its grace window",
      row: {
        paymentStatus: "past_due",
        graceUntil: BEFORE,
        currentPeriodStart: BEFORE,
        currentPeriodEnd: AFTER,
        subscriptionRef: "sub-1",
        catalogVersionId: null,
      },
      expected: "free",
    },
    {
      name: "future period end",
      row: {
        paymentStatus: "current",
        graceUntil: null,
        currentPeriodStart: BEFORE,
        currentPeriodEnd: AFTER,
        subscriptionRef: "sub-1",
        catalogVersionId: null,
      },
      expected: "pro",
    },
    {
      name: "period-less operator override",
      row: {
        paymentStatus: "current",
        graceUntil: null,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        subscriptionRef: null,
        catalogVersionId: null,
      },
      expected: "pro",
    },
  ];

  for (const { name, row, expected } of cases) {
    test(`${name} resolves the same plan in a batch and in the async resolver`, async () => {
      const db = createMigratedTestD1();
      seedPaidRow(db, row);
      const rows = await workspacePlanStatement(db, WS, NOW).all();
      const batched = decodeWorkspacePlanRows(rows.results, "saas");
      const resolved = (await resolveWorkspacePlans(db, [WS], "saas", {
        now: NOW,
        includeAppCaps: false,
      })).get(WS)!;
      expect(batched).toEqual(resolved);
      expect(batched.id).toBe(expected);
      db.raw.close();
    });
  }
});

describe("checkEntitlement — shared-bot, the decision table", () => {
  for (const mode of ["saas", "self-hosted"] as const) {
    for (const shape of SHAPES) {
      const expected =
        mode === "self-hosted"
          ? SELF_HOSTED
          : shape.planId === "free"
            ? { ...shape, sharedBotAllowed: true }
            : shape;
      const allowed = expected.sharedBotAllowed;
      test(`${mode} + ${shape.plan ?? "no subscription"} → ${allowed ? "allowed" : `refused (${expected.planId})`}`, async () => {
        const db = migrated(shape);
        const verdict = await checkEntitlement({ db, mode, workspaceId: WS, kind: "shared-bot", botScope: "shared" });
        expect(verdict.plan.id).toBe(expected.planId);
        expect(verdict.ok).toBe(allowed);
        if (!verdict.ok) expect(verdict.refusal).toEqual({ kind: "shared-bot", planId: expected.planId });
        db.raw.close();
      });
    }
  }

  test("an own bot is never a plan question, though the verdict still carries the plan", async () => {
    const db = migrated(SHAPES[0]!);
    const verdict = await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "shared-bot", botScope: "own" });
    expect(verdict.ok).toBe(true);
    expect(verdict.plan.id).toBe("free");
    db.raw.close();
  });
});

describe("free shared-bot runtime overlay", () => {
  test("defaults Free to allowed and flips on the next call when the switch is off", async () => {
    const db = migrated(SHAPES[1]!);
    const shared = () =>
      checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "shared-bot", botScope: "shared" });

    expect((await resolveWorkspacePlan(db, WS, "saas")).sharedBotAllowed).toBe(true);
    expect((await shared()).ok).toBe(true);

    await setFreeSharedBotAllowed(db, false, "operator");
    const resolved = (await resolveWorkspacePlans(db, [WS], "saas")).get(WS)!;
    expect(resolved.sharedBotAllowed).toBe(false);
    expect(decodeWorkspacePlanRows((await workspacePlanStatement(db, WS, new Date()).all()).results, "saas")).toEqual(
      resolved,
    );
    const refused = await shared();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.refusal).toEqual({ kind: "shared-bot", planId: "free" });

    await setFreeSharedBotAllowed(db, true, "operator");
    expect((await resolveWorkspacePlan(db, WS, "saas")).sharedBotAllowed).toBe(true);
    expect(decodeWorkspacePlanRows((await workspacePlanStatement(db, WS, new Date()).all()).results, "saas").sharedBotAllowed).toBe(true);
    expect((await shared()).ok).toBe(true);
    expect(db.raw.query("SELECT shared_bot_allowed AS v FROM plans WHERE id = 'free'").get()).toEqual({ v: 0 });
    db.raw.close();
  });

  test("the switch never changes Pro or Unlimited", async () => {
    const db = migrated(SHAPES[2]!);
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '0', ?, NULL)")
      .run(FREE_SHARED_BOT_ALLOWED_KEY, TS);
    expect((await resolveWorkspacePlan(db, WS, "saas")).sharedBotAllowed).toBe(true);
    expect((await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "shared-bot", botScope: "shared" })).ok).toBe(true);

    db.raw.prepare("UPDATE workspace_subscriptions SET plan_id = 'unlimited' WHERE workspace_id = ?").run(WS);
    expect((await resolveWorkspacePlan(db, WS, "saas")).sharedBotAllowed).toBe(true);
    db.raw.close();
  });

  test("self-hosted stays unlimited even when the Free switch is stored off", async () => {
    const db = migrated(SHAPES[1]!);
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '0', ?, NULL)")
      .run(FREE_SHARED_BOT_ALLOWED_KEY, TS);
    expect(await resolveWorkspacePlan(db, WS, "self-hosted")).toEqual({
      id: "unlimited",
      name: "Unlimited",
      includedMembers: null,
      sharedBotAllowed: true,
      appsPerWorkspace: null,
    });
    db.raw.close();
  });
});

describe("checkEntitlement — member-slot", () => {
  test("fills up to, not including, the plan's included members", async () => {
    const db = migrated(SHAPES[0]!);
    for (const seats of [0, 4]) {
      const verdict = await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "member-slot", seats });
      expect(verdict.ok).toBe(true);
      expect(verdict.plan.includedMembers).toBe(5);
    }
    for (const seats of [5, 6]) {
      const verdict = await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "member-slot", seats });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.refusal).toEqual({ kind: "member-slot", limit: 5, seats });
    }
    db.raw.close();
  });

  test("a null limit is no cap, and an unlimited plan carries no refusal to mint", async () => {
    const db = migrated({ ...SHAPES[3]! });
    const verdict = await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "member-slot", seats: 600 });
    expect(verdict.ok).toBe(true);
    expect(verdict.plan.includedMembers).toBeNull();
    db.raw.close();
  });

  test("pro's null seat limit is no cap: past five seats is allowed with no refusal", async () => {
    const db = migrated(SHAPES[2]!);
    const verdict = await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "member-slot", seats: 600 });
    expect(verdict.ok).toBe(true);
    expect(verdict.plan.id).toBe("pro");
    expect(verdict.plan.includedMembers).toBeNull();
    db.raw.close();
  });

  test("`seats: null` never refuses: the caller's guarded SQL is the authority", async () => {
    const db = migrated(SHAPES[0]!);
    const verdict = await checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "member-slot", seats: null });
    expect(verdict.ok).toBe(true);
    expect(verdict.plan.includedMembers).toBe(5);
    db.raw.close();
  });
});

describe("checkEntitlement — free-workspace-slot", () => {
  const freeSlot = (
    db: ReturnType<typeof migrated>,
    workspaceId: string | null,
    count: number,
    mode: "saas" | "self-hosted" = "saas",
  ) =>
    checkEntitlement({
      db,
      mode,
      workspaceId,
      kind: "free-workspace-slot",
      freeMembershipCount: async () => count,
    });

  test("one free workspace per login: the first is allowed, the second is not", async () => {
    const db = migrated(null);
    expect((await freeSlot(db, null, 0)).ok).toBe(true);
    for (const count of [1, 2]) {
      const verdict = await freeSlot(db, null, count);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.refusal).toEqual({ kind: "free-workspace-slot" });
    }
    db.raw.close();
  });

  test("a question naming no workspace reads no plan: the rule is per LOGIN", async () => {
    const noPlanRead: WorkspaceStoreD1 = {
      prepare() {
        throw new Error("a question naming no workspace must not read the catalogue");
      },
    };
    expect((await freeSlot(noPlanRead as never, null, 1)).ok).toBe(false);
    expect((await freeSlot(migrated(SHAPES[3]!), WS, 9)).ok).toBe(true);
  });

  test("a named workspace is gated only when it resolves to the free tier", async () => {
    const free = migrated(SHAPES[0]!);
    expect((await freeSlot(free, WS, 0)).ok).toBe(true);
    const refused = await freeSlot(free, WS, 1);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.plan?.id).toBe("free");

    let counted = 0;
    const paid = migrated(SHAPES[3]!);
    const verdict = await checkEntitlement({
      db: paid,
      mode: "saas",
      workspaceId: WS,
      kind: "free-workspace-slot",
      freeMembershipCount: async () => {
        counted += 1;
        return 9;
      },
    });
    expect(verdict.ok).toBe(true);
    expect(counted).toBe(0);
  });
});

describe("checkEntitlement — app-count", () => {
  test("Free resolves a 0 App cap and refuses any live count, even zero", async () => {
    const db = migrated(null);
    let reads = 0;
    const verdict = await checkEntitlement({
      db,
      mode: "saas",
      workspaceId: WS,
      kind: "app-count",
      liveAppCount: async () => {
        reads += 1;
        return 0;
      },
    });
    expect(verdict.plan.id).toBe("free");
    expect(verdict.plan.appsPerWorkspace).toBe(0);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.refusal).toEqual({ kind: "app-count", limit: 0, count: 0 });
    // Free's zero cap refuses every count, so the counter is creation-specific
    // work the refusal must never depend on.
    expect(reads).toBe(0);
    db.raw.close();
  });

  test("Pro follows the operator's saved cap: seven Apps fit, the eighth does not", async () => {
    const db = migrated(SHAPES[2]!);
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.pro_app_limit', '8', ?, NULL)",
      )
      .run(TS);
    const at = (n: number) =>
      checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "app-count", liveAppCount: async () => n });

    expect((await at(7)).ok).toBe(true);
    const verdict = await at(8);
    expect(verdict.plan.appsPerWorkspace).toBe(8);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.refusal).toEqual({ kind: "app-count", limit: 8, count: 8 });
    db.raw.close();
  });

  test("a null cap admits any count without reading it — absence is never 'zero Apps'", async () => {
    const db = migrated({ ...SHAPES[3]! });
    let reads = 0;
    const verdict = await checkEntitlement({
      db,
      mode: "saas",
      workspaceId: WS,
      kind: "app-count",
      liveAppCount: async () => {
        reads += 1;
        return 500;
      },
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.plan.appsPerWorkspace).toBeNull();
    expect(reads).toBe(0);
    db.raw.close();
  });
});

describe("checkEntitlement — self-hosted answers before any read", () => {
  const neverRead: WorkspaceStoreD1 = {
    prepare() {
      throw new Error("self-hosted must not read the catalogue");
    },
  };

  for (const ctx of [
    { kind: "shared-bot", botScope: "shared" },
    { kind: "member-slot", seats: 1000 },
    { kind: "app-count", liveAppCount: async () => 1000 },
  ] as const) {
    test(`${ctx.kind} is allowed with zero reads`, async () => {
      const verdict = await checkEntitlement({ db: neverRead, mode: "self-hosted", workspaceId: WS, ...ctx });
      expect(verdict.ok).toBe(true);
      expect(verdict.plan.id).toBe("unlimited");
    });
  }

  test("free-workspace-slot is a per-login rule, so the mode does not change it", async () => {
    const verdict = await checkEntitlement({
      db: neverRead,
      mode: "self-hosted",
      workspaceId: null,
      kind: "free-workspace-slot",
      freeMembershipCount: async () => 5,
    });
    expect(verdict.ok).toBe(false);
  });
});

describe("checkEntitlement — the plan is read per call", () => {
  test("a plan change takes effect on the next attempt — no restart, no cache", async () => {
    const db = migrated(null);
    db.raw
      .prepare("INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '0', ?, NULL)")
      .run(FREE_SHARED_BOT_ALLOWED_KEY, TS);
    const sharedBot = async () =>
      checkEntitlement({ db, mode: "saas", workspaceId: WS, kind: "shared-bot", botScope: "shared" });

    expect((await sharedBot()).ok).toBe(false);

    seedSubscription(db, "pro");
    expect((await sharedBot()).ok).toBe(true);

    db.raw.prepare("UPDATE workspace_subscriptions SET status = 'canceled' WHERE workspace_id = ?").run(WS);
    expect((await sharedBot()).ok).toBe(false);
    db.raw.close();
  });
});

/**
 * The refusal is copy, so it lives in the dictionary beside the other add-dialog
 * faces — not in a server constant. The sentence is the retired `en` one
 * verbatim, with the plan interpolated, so no information is lost.
 */
describe("the shared-bot refusal copy", () => {
  test("names the plan this reader can change, verbatim, in both locales", () => {
    expect(t("en", "targets.addDialog.sharedBotNotInPlan", { plan: "free" })).toBe(
      "This target was not created on the shared bot. The shared bot is not included in this workspace's plan (free). Move the workspace to a plan that includes the shared bot and try again.",
    );
    expect(t("zh_CN", "targets.addDialog.sharedBotNotInPlan", { plan: "free" })).toContain("free");
  });
});

describe("isMcpAllowedForPlan", () => {
  test("self-hosted allows every plan id, including free, null and undefined", () => {
    for (const planId of ["free", null, undefined, "pro", "unlimited"]) {
      expect(isMcpAllowedForPlan(planId, "self-hosted"), String(planId)).toBe(true);
    }
  });

  test("saas allows paid plans and refuses free, null and undefined", () => {
    expect(isMcpAllowedForPlan("pro", "saas")).toBe(true);
    expect(isMcpAllowedForPlan("unlimited", "saas")).toBe(true);
    expect(isMcpAllowedForPlan("free", "saas")).toBe(false);
    expect(isMcpAllowedForPlan(null, "saas")).toBe(false);
    expect(isMcpAllowedForPlan(undefined, "saas")).toBe(false);
  });
});
