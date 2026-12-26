import { describe, expect, test } from "bun:test";
import {
  FreeWorkspaceSlotError,
  MEMBER_CAP_REFUSAL,
  MemberCapError,
  UNLIMITED_PLAN_ID,
  resolveWorkspacePlan,
  resolveWorkspacePlans,
} from "../../src/dashboard/entitlement";
import { countFreeMembershipsForLogin, createWorkspace } from "../../src/dashboard/workspace-store";
import { createInvite } from "../../src/dashboard/invite-store";
import { isPaidRowEntitledAt } from "../../src/contracts/billing";
import { creditEntitlementRefusal } from "../../src/store/billing-entitlement";
import { createMigratedTestD1, type TestD1 } from "./helpers";

const TS = "2026-10-24T00:00:00.000Z";
const PAID_PERIOD_END = "2099-01-01T00:00:00.000Z";

function seedUser(db: TestD1, id: string, login: string): void {
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at) VALUES (?, ?, 'member', ?)")
    .run(id, login, TS);
}

function seedWorkspace(db: TestD1, id: string, deletedAt: string | null = null): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, ?)",
    )
    .run(id, id, id, TS, deletedAt);
}

function seedMembership(db: TestD1, workspaceId: string, userId: string): void {
  db.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)")
    .run(workspaceId, userId, TS);
}

function seedSubscription(
  db: TestD1,
  workspaceId: string,
  planId: string,
  status = "active",
  paid: {
    paymentStatus?: "current" | "past_due";
    graceUntil?: string | null;
    currentPeriodEnd?: string | null;
    currentPeriodStart?: string | null;
    subscriptionRef?: string | null;
    catalogVersionId?: string | null;
  } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions
         (workspace_id, plan_id, status, created_at, updated_at, subscription_ref, catalog_version_id,
          current_period_start, current_period_end, payment_status, grace_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      workspaceId,
      planId,
      status,
      TS,
      TS,
      paid.subscriptionRef === undefined ? "sub-fixture" : paid.subscriptionRef,
      paid.catalogVersionId ?? null,
      paid.currentPeriodStart ?? null,
      paid.currentPeriodEnd === undefined ? PAID_PERIOD_END : paid.currentPeriodEnd,
      paid.paymentStatus ?? "current",
      paid.graceUntil ?? null,
    );
}

function seedProAppLimit(db: TestD1, value: string): void {
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.pro_app_limit', ?, ?, NULL)",
    )
    .run(value, TS);
}

describe("resolveWorkspacePlan", () => {
  test("a workspace without a subscription row resolves the seeded free limits, with a zero App cap", async () => {
    const db = createMigratedTestD1();
    // The catalogue column does not decide the live cap: Free is 0 even when
    // its row is configured to allow Apps.
    db.raw.prepare("UPDATE plans SET apps_per_workspace = 42 WHERE id = 'free'").run();
    expect(await resolveWorkspacePlan(db, "default", "saas")).toEqual({
      id: "free",
      name: "Free",
      includedMembers: 5,
      sharedBotAllowed: true,
      appsPerWorkspace: 0,
    });
    db.raw.close();
  });

  test("platform.free_shared_bot_allowed turns Free's shared bot off and back on without touching plans", async () => {
    const db = createMigratedTestD1();
    const setSwitch = (value: string) =>
      db.raw
        .prepare(
          `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
           VALUES ('platform.free_shared_bot_allowed', ?, ?, NULL)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        )
        .run(value, TS);

    expect(await resolveWorkspacePlan(db, "default", "saas")).toMatchObject({
      id: "free",
      sharedBotAllowed: true,
    });
    setSwitch("0");
    expect(await resolveWorkspacePlan(db, "default", "saas")).toMatchObject({
      id: "free",
      sharedBotAllowed: false,
    });
    setSwitch("1");
    expect(await resolveWorkspacePlan(db, "default", "saas")).toMatchObject({
      id: "free",
      sharedBotAllowed: true,
    });
    expect(db.raw.query("SELECT shared_bot_allowed AS v FROM plans WHERE id = 'free'").get()).toEqual({
      v: 0,
    });
    db.raw.close();
  });

  test("an active pro subscription resolves the operator's default App cap, not the catalogue column", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro");
    // A configured catalogue value must not leak through: an absent setting is 5.
    db.raw.prepare("UPDATE plans SET apps_per_workspace = 37 WHERE id = 'pro'").run();
    expect(await resolveWorkspacePlan(db, "default", "saas")).toEqual({
      id: "pro",
      name: "Pro",
      includedMembers: null,
      sharedBotAllowed: true,
      appsPerWorkspace: 5,
    });
    db.raw.close();
  });

  test("an active pro subscription resolves the operator's stored App cap", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro");
    seedProAppLimit(db, "8");
    expect((await resolveWorkspacePlan(db, "default", "saas")).appsPerWorkspace).toBe(8);
    db.raw.close();
  });

  test("an active unlimited subscription resolves to a null seat limit, not a number", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", UNLIMITED_PLAN_ID);
    expect(await resolveWorkspacePlan(db, "default", "saas")).toEqual({
      id: "unlimited",
      name: "Unlimited",
      includedMembers: null,
      sharedBotAllowed: true,
      appsPerWorkspace: null,
    });
    db.raw.close();
  });

  test("a non-active subscription resolves to free", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro", "canceled");
    expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe("free");
    db.raw.close();
  });

  test("a missing seeded free row is an error, not invented limits", async () => {
    const db = createMigratedTestD1();
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM plans WHERE id = 'free'").run();
    await expect(resolveWorkspacePlan(db, "default", "saas")).rejects.toThrow(/seeded 'free' row/);
    db.raw.close();
  });
});

describe("resolveWorkspacePlan — paid window enforcement", () => {
  const now = Date.now();
  const past = new Date(now - 60_000).toISOString();
  const future = new Date(now + 60_000).toISOString();

  test("past_due inside grace_until resolves to the paid plan", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro", "active", {
      paymentStatus: "past_due",
      graceUntil: future,
      currentPeriodEnd: past,
    });
    expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe("pro");
    db.raw.close();
  });

  test("past_due with null grace_until falls back to free", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro", "active", {
      paymentStatus: "past_due",
      graceUntil: null,
      currentPeriodEnd: future,
    });
    expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe("free");
    db.raw.close();
  });

  test("past_due at or past grace_until falls back to free", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro", "active", {
      paymentStatus: "past_due",
      graceUntil: past,
      currentPeriodEnd: future,
    });
    expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe("free");
    db.raw.close();
  });

  test("active with null or past current_period_end falls back to free", async () => {
    for (const currentPeriodEnd of [null, past]) {
      const db = createMigratedTestD1();
      seedSubscription(db, "default", "pro", "active", { currentPeriodEnd });
      expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe("free");
      db.raw.close();
    }
  });

  test("active with a future current_period_end resolves to the paid plan", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro", "active", { currentPeriodEnd: future });
    expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe("pro");
    db.raw.close();
  });

  test("a period-less operator override stays on its paid plan", async () => {
    for (const planId of ["pro", UNLIMITED_PLAN_ID]) {
      const db = createMigratedTestD1();
      seedSubscription(db, "default", planId, "active", {
        currentPeriodEnd: null,
        currentPeriodStart: null,
        subscriptionRef: null,
        catalogVersionId: null,
      });
      expect((await resolveWorkspacePlan(db, "default", "saas")).id).toBe(planId);
      db.raw.close();
    }
  });
});

describe("isPaidRowEntitledAt", () => {
  const at = "2026-12-19T12:00:00.000Z";
  const before = "2026-12-19T11:00:00.000Z";
  const after = "2026-12-19T13:00:00.000Z";

  test("past_due rows are admitted only inside grace_until", () => {
    expect(
      isPaidRowEntitledAt({ payment_status: "past_due", grace_until: after, current_period_end: before }, at),
    ).toBe(true);
    expect(
      isPaidRowEntitledAt({ payment_status: "past_due", grace_until: at, current_period_end: after }, at),
    ).toBe(false);
    expect(
      isPaidRowEntitledAt({ payment_status: "past_due", grace_until: before, current_period_end: after }, at),
    ).toBe(false);
    expect(
      isPaidRowEntitledAt({ payment_status: "past_due", grace_until: null, current_period_end: after }, at),
    ).toBe(false);
  });

  test("other statuses are admitted only inside current_period_end", () => {
    expect(
      isPaidRowEntitledAt({ payment_status: "current", grace_until: null, current_period_end: after }, at),
    ).toBe(true);
    expect(
      isPaidRowEntitledAt({ payment_status: "current", grace_until: null, current_period_end: at }, at),
    ).toBe(false);
    expect(
      isPaidRowEntitledAt({ payment_status: "current", grace_until: null, current_period_end: before }, at),
    ).toBe(false);
    expect(
      isPaidRowEntitledAt({ payment_status: "current", grace_until: after, current_period_end: null }, at),
    ).toBe(false);
  });

  test("a period-less operator override is admitted unless past_due grace has expired", () => {
    const override = {
      subscription_ref: null,
      catalog_version_id: null,
      current_period_start: null,
      current_period_end: null,
    };
    expect(isPaidRowEntitledAt({ ...override, payment_status: "current", grace_until: null }, at)).toBe(true);
    expect(
      isPaidRowEntitledAt({ ...override, payment_status: "past_due", grace_until: after }, at),
    ).toBe(true);
    expect(
      isPaidRowEntitledAt({ ...override, payment_status: "past_due", grace_until: before }, at),
    ).toBe(false);
  });

  test("a provider-bound row with a null period end is not entitled", () => {
    expect(
      isPaidRowEntitledAt(
        {
          payment_status: "current",
          grace_until: null,
          current_period_end: null,
          subscription_ref: "sub-1",
          catalog_version_id: null,
          current_period_start: null,
        },
        at,
      ),
    ).toBe(false);
  });
});

describe("creditEntitlementRefusal — unchanged reservation rule", () => {
  const at = "2026-12-19T12:00:00.000Z";
  const before = "2026-12-19T11:00:00.000Z";
  const after = "2026-12-19T13:00:00.000Z";
  const pinned = {
    periodStart: "2026-11-19T00:00:00.000Z",
    subscriptionRef: "sub-1",
    catalogVersionId: "cat-1",
  };
  const row = {
    plan_id: "pro",
    payment_status: "current",
    grace_until: null,
    current_period_start: pinned.periodStart,
    current_period_end: after,
    catalog_version_id: pinned.catalogVersionId,
    subscription_ref: pinned.subscriptionRef,
  };

  test("an in-period paid row admits its pinned period", () => {
    expect(creditEntitlementRefusal(row, pinned, at)).toBeNull();
  });

  test("a past_due row is admitted only inside grace_until", () => {
    const pastDue = { ...row, payment_status: "past_due", current_period_end: before };
    expect(creditEntitlementRefusal({ ...pastDue, grace_until: after }, pinned, at)).toBeNull();
    expect(creditEntitlementRefusal({ ...pastDue, grace_until: at }, pinned, at)).toBe("not-entitled");
    expect(creditEntitlementRefusal({ ...pastDue, grace_until: before }, pinned, at)).toBe("not-entitled");
    expect(creditEntitlementRefusal({ ...pastDue, grace_until: null }, pinned, at)).toBe("not-entitled");
  });

  test("a lapsed period refuses paid reservations while a Free reservation still ignores it", () => {
    expect(creditEntitlementRefusal({ ...row, current_period_end: before }, pinned, at)).toBe("not-entitled");
    expect(
      creditEntitlementRefusal(
        { ...row, plan_id: "free", current_period_end: null },
        { periodStart: null, subscriptionRef: null, catalogVersionId: pinned.catalogVersionId },
        at,
      ),
    ).toBeNull();
  });
});

describe("resolveWorkspacePlan — the mode decides before any read", () => {
  test("self-hosted resolves unlimited even when the workspace holds an active free row", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "free");
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES ('platform.free_shared_bot_allowed', '0', ?, NULL)",
      )
      .run(TS);
    expect(await resolveWorkspacePlan(db, "default", "self-hosted")).toEqual({
      id: UNLIMITED_PLAN_ID,
      name: "Unlimited",
      includedMembers: null,
      sharedBotAllowed: true,
      appsPerWorkspace: null,
    });
    db.raw.close();
  });

  test("self-hosted resolves unlimited for a workspace with no subscription row", async () => {
    const db = createMigratedTestD1();
    expect((await resolveWorkspacePlan(db, "default", "self-hosted")).id).toBe(UNLIMITED_PLAN_ID);
    db.raw.close();
  });

  test("self-hosted reads no catalogue row, so a missing free row cannot fail it", async () => {
    const db = createMigratedTestD1();
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM plans WHERE id = 'free'").run();
    expect((await resolveWorkspacePlan(db, "default", "self-hosted")).includedMembers).toBeNull();
    db.raw.close();
  });

  test("self-hosted never reads the operator's Pro cap, even with an active pro row", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, "default", "pro");
    const queries: string[] = [];
    const observed = {
      ...db,
      prepare(query: string) {
        queries.push(query);
        return db.prepare(query);
      },
    } as TestD1;
    const resolved = await resolveWorkspacePlans(observed, ["default"], "self-hosted");
    expect(resolved.get("default")?.appsPerWorkspace).toBeNull();
    expect(queries).toEqual([]);
    db.raw.close();
  });
});

describe("countFreeMembershipsForLogin", () => {
  test("counts live free memberships only, matching the login case-insensitively", async () => {
    const db = createMigratedTestD1();
    seedUser(db, "u1", "octocat");
    seedUser(db, "u2", "someone-else");
    seedWorkspace(db, "ws-absent");
    seedWorkspace(db, "ws-free");
    seedWorkspace(db, "ws-pro");
    seedWorkspace(db, "ws-gone", "2026-10-24T00:00:00.000Z");
    seedMembership(db, "ws-absent", "u1");
    seedMembership(db, "ws-free", "u1");
    seedSubscription(db, "ws-free", "free");
    seedMembership(db, "ws-pro", "u1");
    seedSubscription(db, "ws-pro", "pro");
    seedMembership(db, "ws-gone", "u1");
    seedMembership(db, "ws-absent", "u2");

    expect(await countFreeMembershipsForLogin(db, "octocat")).toBe(2);
    expect(await countFreeMembershipsForLogin(db, "OCTOCAT")).toBe(2);
    db.raw.close();
  });

  test("a non-active subscription is free, so it consumes a free slot like the resolver says", async () => {
    const db = createMigratedTestD1();
    seedUser(db, "u1", "octocat");
    seedWorkspace(db, "ws-pro-inactive");
    seedMembership(db, "ws-pro-inactive", "u1");
    seedSubscription(db, "ws-pro-inactive", "pro", "canceled");
    seedWorkspace(db, "ws-free-inactive");
    seedMembership(db, "ws-free-inactive", "u1");
    seedSubscription(db, "ws-free-inactive", "free", "canceled");

    expect((await resolveWorkspacePlan(db, "ws-pro-inactive", "saas")).id).toBe("free");
    expect(await countFreeMembershipsForLogin(db, "octocat")).toBe(2);
    db.raw.close();
  });
});

describe("in-write guards", () => {
  test("createWorkspace refuses a login already in a live free workspace and writes zero rows", async () => {
    const db = createMigratedTestD1();
    seedUser(db, "u1", "octocat");
    seedWorkspace(db, "ws-free");
    seedMembership(db, "ws-free", "u1");
    seedSubscription(db, "ws-free", "free");

    await expect(
      createWorkspace(db, {
        id: "ws-new",
        name: "New",
        userId: "u1",
        githubLogin: "OCTOCAT",
        createdAt: TS,
      }, "saas"),
    ).rejects.toThrow(FreeWorkspaceSlotError);

    const count = (sql: string): number => db.raw.query<{ n: number }, []>(sql).get()?.n ?? 0;
    expect(count("SELECT COUNT(*) AS n FROM workspaces WHERE id = 'ws-new'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = 'ws-new'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM workspace_subscriptions WHERE workspace_id = 'ws-new'")).toBe(0);
    db.raw.close();
  });

  test("self-hosted creation is always allowed and still writes the free subscription row", async () => {
    const db = createMigratedTestD1();
    seedUser(db, "u1", "octocat");
    seedWorkspace(db, "ws-free");
    seedMembership(db, "ws-free", "u1");
    seedSubscription(db, "ws-free", "free");

    expect(
      await createWorkspace(
        db,
        { id: "ws-new", name: "New", userId: "u1", githubLogin: "octocat", createdAt: TS },
        "self-hosted",
      ),
    ).toBe(true);

    expect(
      db.raw
        .query<{ plan_id: string; status: string }, []>(
          "SELECT plan_id, status FROM workspace_subscriptions WHERE workspace_id = 'ws-new'",
        )
        .get(),
    ).toEqual({ plan_id: "free", status: "active" });
    db.raw.close();
  });

  test("createInvite refuses at the plan's cap and writes zero rows", async () => {
    const db = createMigratedTestD1();
    for (let i = 0; i < 5; i += 1) {
      seedUser(db, `u${i}`, `user${i}`);
      seedMembership(db, "default", `u${i}`);
    }

    await expect(
      createInvite(db, {
        workspaceId: "default",
        login: "newcomer",
        role: "member",
        invitedBy: "u0",
        now: TS,
        expiresAt: "2026-10-24T00:05:00.000Z",
      }, "saas"),
    ).rejects.toThrow(MEMBER_CAP_REFUSAL(5));

    expect(
      db.raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM workspace_invites").get()?.n ?? 0,
    ).toBe(0);
    db.raw.close();
  });

  test("a null seat limit admits the invite a five-seat plan refuses", async () => {
    const db = createMigratedTestD1();
    for (let i = 0; i < 5; i += 1) {
      seedUser(db, `u${i}`, `user${i}`);
      seedMembership(db, "default", `u${i}`);
    }
    seedSubscription(db, "default", UNLIMITED_PLAN_ID);

    const created = await createInvite(db, {
      workspaceId: "default",
      login: "newcomer",
      role: "member",
      invitedBy: "u0",
      now: TS,
      expiresAt: "2026-10-24T00:05:00.000Z",
    }, "saas");

    expect(created.status).toBe("pending");
    expect(
      db.raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM workspace_invites").get()?.n ?? 0,
    ).toBe(1);
    db.raw.close();
  });

  test("pro's null seat limit admits the invite a five-seat plan refuses", async () => {
    const db = createMigratedTestD1();
    for (let i = 0; i < 5; i += 1) {
      seedUser(db, `u${i}`, `user${i}`);
      seedMembership(db, "default", `u${i}`);
    }
    seedSubscription(db, "default", "pro");

    const created = await createInvite(db, {
      workspaceId: "default",
      login: "newcomer",
      role: "member",
      invitedBy: "u0",
      now: TS,
      expiresAt: "2026-10-24T00:05:00.000Z",
    }, "saas");

    expect(created.status).toBe("pending");
    expect(
      db.raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM workspace_invites").get()?.n ?? 0,
    ).toBe(1);
    db.raw.close();
  });
});

describe("refusals", () => {
  test("each refusal keeps its class name and the exact 409 body", () => {
    const slot = new FreeWorkspaceSlotError("free slot body");
    expect(slot.name).toBe("FreeWorkspaceSlotError");
    expect(slot.message).toBe("free slot body");
    const cap = new MemberCapError("member cap body");
    expect(cap.name).toBe("MemberCapError");
    expect(cap.message).toBe("member cap body");
  });

  test("the member-cap copy names the plan's actual seat limit", () => {
    expect(MEMBER_CAP_REFUSAL(5)).toContain("already has 5 people");
    expect(MEMBER_CAP_REFUSAL(20)).toContain("already has 20 people");
  });
});

describe("resolveWorkspacePlans — a membership list larger than one D1 statement", () => {
  function countingDb(
    db: TestD1,
  ): { observed: TestD1; bindCounts: Array<{ sql: string; binds: number; firstBind: unknown }> } {
    const bindCounts: Array<{ sql: string; binds: number; firstBind: unknown }> = [];
    const observed = {
      ...db,
      prepare(query: string) {
        const stmt = db.prepare(query);
        return {
          bind(...values: unknown[]) {
            bindCounts.push({ sql: query, binds: values.length, firstBind: values[0] });
            return stmt.bind(...values);
          },
          first: () => stmt.first(),
          all: () => stmt.all(),
          run: () => stmt.run(),
        };
      },
    } as TestD1;
    return { observed, bindCounts };
  }

  test("resolves all 101 memberships across two reads and never binds over the cap", async () => {
    const db = createMigratedTestD1();
    const userId = "user-multi";
    db.raw
      .prepare("INSERT INTO users (id, github_login, role, created_at) VALUES (?, 'multi', 'member', ?)")
      .run(userId, TS);
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) {
      const id = `ws-${String(i).padStart(3, "0")}`;
      seedWorkspace(db, id);
      seedMembership(db, id, userId);
      ids.push(id);
    }
    const proIds = [...ids.slice(0, 60), ids[100]!];
    for (const id of proIds) seedSubscription(db, id, "pro");

    const { observed, bindCounts } = countingDb(db);
    const plans = await resolveWorkspacePlans(observed, ids, "saas");

    expect(plans.size).toBe(101);
    expect([...plans.keys()].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect(plans.get(id)?.id).toBe(proIds.includes(id) ? "pro" : "free");
    }

    const subscriptionReads = bindCounts.filter((entry) => entry.sql.includes("FROM workspace_subscriptions"));
    expect(subscriptionReads.map((entry) => entry.binds)).toEqual([90, 11]);
    expect(Math.max(...bindCounts.map((entry) => entry.binds))).toBeLessThanOrEqual(100);
    expect(bindCounts.filter((entry) => entry.sql.includes("FROM plans WHERE id = ?"))).toHaveLength(1);
    // One Free shared-bot read and one Pro cap read answer the whole list.
    const runtimeReads = bindCounts.filter((entry) => entry.sql.includes("review_runtime_settings"));
    expect(runtimeReads.map((entry) => entry.firstBind).sort()).toEqual([
      "platform.free_shared_bot_allowed",
      "platform.pro_app_limit",
    ]);
    expect(plans.get(proIds[0]!)?.appsPerWorkspace).toBe(5);
    expect(plans.get(ids[60]!)?.appsPerWorkspace).toBe(0);
    db.raw.close();
  });

  test("a list with no pro row reads the Free switch but never the Pro cap setting", async () => {
    const db = createMigratedTestD1();
    const { observed, bindCounts } = countingDb(db);
    const plans = await resolveWorkspacePlans(observed, ["ws-free"], "saas");
    expect(plans.get("ws-free")?.appsPerWorkspace).toBe(0);
    const runtimeReads = bindCounts.filter((entry) => entry.sql.includes("review_runtime_settings"));
    expect(runtimeReads.map((entry) => entry.firstBind)).toEqual(["platform.free_shared_bot_allowed"]);
    db.raw.close();
  });
});

describe("migration 0032 (unlimited plan)", () => {
  test("the rebuilt plans table keeps both seeded rows, the FK and a nullable seat limit", () => {
    const db = createMigratedTestD1();
    const seeded = {
      monthly_price_cents: null,
      extra_member_price_cents: null,
      created_at: "2026-10-24T00:00:00.000Z",
    };

    expect(db.raw.prepare("SELECT * FROM plans WHERE id <> 'unlimited' ORDER BY id").all()).toEqual([
      { ...seeded, id: "free", name: "Free", monthly_price_cents: 0, included_members: 5, apps_per_workspace: 1, shared_bot_allowed: 0, sellable: 1 },
      { ...seeded, id: "pro", name: "Pro", included_members: null, apps_per_workspace: 10, shared_bot_allowed: 1, sellable: 1 },
    ]);

    expect(
      db.raw
        .prepare(
          `SELECT type, "notnull" FROM pragma_table_info('plans') WHERE name = 'included_members'`,
        )
        .get(),
    ).toEqual({ type: "INTEGER", notnull: 0 });
    expect(
      db.raw.prepare("SELECT included_members FROM plans WHERE id = 'unlimited'").get(),
    ).toEqual({ included_members: null });

    expect(
      db.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM pragma_foreign_key_list('workspace_subscriptions')
            WHERE "table" = 'plans' AND "from" = 'plan_id' AND "to" = 'id'`,
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
           VALUES ('default', 'no-such-plan', 'active', ?, ?)`,
        )
        .run(TS, TS),
    ).toThrow(/FOREIGN KEY/);

    db.raw.close();
  });
});
