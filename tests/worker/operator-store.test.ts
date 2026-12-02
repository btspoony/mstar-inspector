import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { seedSupportGrant } from "../helpers/support-grants";
import {
  deleteSupportGrantWithAudit,
  hasValidGrant,
  insertAuditEvent,
  listActiveSupportGrants,
  listAllActiveSupportGrants,
  listAuditEvents,
  type SupportGrantRow,
} from "../../src/dashboard/operator-store";

const W1 = "default";
const W2 = "other-workspace";
const OPERATOR = "Support-Bot";
const NOW = "2026-10-22T00:00:00.000Z";
const LATER = "2026-10-29T00:00:00.000Z";
const PAST = "2026-10-21T00:00:00.000Z";

function createFixture(): TestD1 {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?, ?, ?, NULL, ?, NULL)`,
    )
    .run(W2, W2, "Other", NOW);
  return db;
}

function grant(db: TestD1, workspaceId: string, expiresAt: string, login = OPERATOR): Promise<SupportGrantRow> {
  return seedSupportGrant(db, {
    workspaceId,
    operatorLogin: login,
    reason: "investigating webhook delivery",
    grantedBy: "deploy-operator",
    now: NOW,
    expiresAt,
  });
}

describe("migration 0029 DDL", () => {
  test("a workspace holding grants and audit rows cannot be hard-deleted (NO ACTION, never cascade)", () => {
    const db = createFixture();
    db.raw.prepare("PRAGMA foreign_keys = ON").run();
    void grant(db, W1, LATER);
    void insertAuditEvent(db, {
      workspaceId: W1,
      actorLogin: OPERATOR,
      action: "support.read",
      now: NOW,
    });
    expect(() => db.raw.prepare("DELETE FROM workspaces WHERE id = ?").run(W1)).toThrow();
  });
});

describe("hasValidGrant", () => {
  test("a live grant validates, case-insensitively", async () => {
    const db = createFixture();
    await grant(db, W1, LATER);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(true);
    expect(await hasValidGrant(db, W1, OPERATOR.toUpperCase(), NOW)).toBe(true);
    expect(await hasValidGrant(db, W1, OPERATOR.toLowerCase(), NOW)).toBe(true);
  });

  test("an expired grant answers false — expiry is read from expires_at, not flipped", async () => {
    const db = createFixture();
    await grant(db, W1, PAST);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(false);
    const count = db.raw.prepare("SELECT COUNT(*) AS n FROM support_grants").get() as { n: number };
    expect(count.n).toBe(1);
  });

  test("a second grant outliving a lapsed one still validates", async () => {
    const db = createFixture();
    await grant(db, W1, PAST);
    await grant(db, W1, LATER);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(true);
  });

  test("a grant on W1 grants nothing on W2", async () => {
    const db = createFixture();
    await grant(db, W1, LATER);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(true);
    expect(await hasValidGrant(db, W2, OPERATOR, NOW)).toBe(false);
  });

  // Revocation is an append (`docs/deploy.md` § Opening a support window): the
  // superseding row must be able to close a window its predecessor still
  // claims, or the documented path silently leaves the grant live.
  test("an appended already-over row revokes the window; both rows stay stored", async () => {
    const db = createFixture();
    await grant(db, W1, LATER);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(true);
    expect(await listActiveSupportGrants(db, W1, NOW)).toHaveLength(1);

    await seedSupportGrant(db, {
      workspaceId: W1,
      operatorLogin: OPERATOR,
      reason: "revoked: request withdrawn",
      grantedBy: "deploy-operator",
      now: NOW,
      expiresAt: NOW,
    });

    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(false);
    expect(await hasValidGrant(db, W1, OPERATOR, "2026-11-01T00:00:00.000Z")).toBe(false);
    expect(await listActiveSupportGrants(db, W1, NOW)).toEqual([]);
    const rows = db.raw.prepare("SELECT reason FROM support_grants ORDER BY rowid").all() as Array<{
      reason: string;
    }>;
    expect(rows.map((row) => row.reason)).toEqual(["investigating webhook delivery", "revoked: request withdrawn"]);
  });

  test("a new window appended after a revocation re-opens access", async () => {
    const db = createFixture();
    await grant(db, W1, PAST);
    await grant(db, W1, PAST);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(false);

    await grant(db, W1, LATER);

    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(true);
    expect((await listActiveSupportGrants(db, W1, NOW)).map((row) => row.expires_at)).toEqual([LATER]);
  });

  test("no grant at all, or a grant for another login, answers false", async () => {
    const db = createFixture();
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(false);
    await grant(db, W1, LATER, "someone-else");
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(false);
  });
});

describe("listActiveSupportGrants", () => {
  test("lists only unexpired rows of that workspace, longest-lived first", async () => {
    const db = createFixture();
    await grant(db, W1, PAST);
    await grant(db, W1, LATER, "second-bot");
    await grant(db, W2, LATER, "third-bot");

    const rows = await listActiveSupportGrants(db, W1, NOW);
    expect(rows.map((row) => row.operator_login)).toEqual(["second-bot"]);
    expect(rows[0]?.expires_at).toBe(LATER);
    expect(rows[0]?.reason).toBe("investigating webhook delivery");
    expect(rows[0]?.granted_by).toBe("deploy-operator");
    expect((await listActiveSupportGrants(db, W2, NOW)).map((row) => row.operator_login)).toEqual([
      "third-bot",
    ]);
  });

  test("the notice is gone once the window closes", async () => {
    const db = createFixture();
    await grant(db, W1, LATER);
    expect(await listActiveSupportGrants(db, W1, NOW)).toHaveLength(1);
    expect(await listActiveSupportGrants(db, W1, LATER)).toHaveLength(0);
  });
});

describe("audit events", () => {
  test("newest first, workspace-scoped, bounded by limit", async () => {
    const db = createFixture();
    await insertAuditEvent(db, {
      workspaceId: W1,
      actorLogin: "Support-Bot",
      action: "support.read",
      now: "2026-10-22T00:00:01.000Z",
    });
    await insertAuditEvent(db, {
      workspaceId: W1,
      actorLogin: "Support-Bot",
      action: "support.forbidden",
      now: "2026-10-22T00:00:02.000Z",
    });
    await insertAuditEvent(db, {
      workspaceId: W1,
      actorLogin: "unknown-bot",
      action: "support.denied",
      now: "2026-10-22T00:00:03.000Z",
    });
    await insertAuditEvent(db, {
      workspaceId: W2,
      actorLogin: "Support-Bot",
      action: "support.read",
      now: "2026-10-22T00:00:04.000Z",
    });

    const rows = await listAuditEvents(db, W1, 10);
    expect(rows.map((row) => row.action)).toEqual([
      "support.denied",
      "support.forbidden",
      "support.read",
    ]);
    expect(rows.map((row) => row.actor_login)).toEqual(["unknown-bot", "Support-Bot", "Support-Bot"]);
    expect(rows.every((row) => row.workspace_id === W1)).toBe(true);

    expect((await listAuditEvents(db, W1, 1)).map((row) => row.action)).toEqual(["support.denied"]);
    expect((await listAuditEvents(db, W2, 10)).map((row) => row.action)).toEqual(["support.read"]);
  });
});

describe("listAllActiveSupportGrants", () => {
  test("across workspaces: live windows only, one per operator, newest append decides", async () => {
    const db = createFixture();
    await grant(db, W1, LATER);
    await grant(db, W1, PAST);
    await grant(db, W1, "2026-11-05T00:00:00.000Z", "Other-Bot");
    await grant(db, W2, LATER);

    const rows = await listAllActiveSupportGrants(db, NOW);
    expect(rows.map((row) => [row.workspace_id, row.operator_login])).toEqual([
      [W1, "Other-Bot"],
      [W2, OPERATOR],
    ]);
  });
});

describe("deleteSupportGrantWithAudit", () => {
  test("removes the whole (workspace, operator) window, never hands it back to an older row, and audits it", async () => {
    const db = createFixture();
    await grant(db, W1, LATER);
    const newest = await grant(db, W1, "2026-11-05T00:00:00.000Z");
    await grant(db, W2, LATER);
    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(true);

    const removed = await deleteSupportGrantWithAudit(db, {
      id: newest.id,
      actorLogin: "deploy-operator",
      now: NOW,
    });
    expect(removed).toEqual({ workspaceId: W1 });

    expect(await hasValidGrant(db, W1, OPERATOR, NOW)).toBe(false);
    expect(await listActiveSupportGrants(db, W1, NOW)).toEqual([]);
    const remaining = db.raw
      .prepare("SELECT COUNT(*) AS n FROM support_grants WHERE workspace_id = ?")
      .get(W1) as { n: number };
    expect(remaining.n).toBe(0);
    expect(await hasValidGrant(db, W2, OPERATOR, NOW)).toBe(true);
    expect(
      (await listAuditEvents(db, W1, 10)).map((row) => [row.action, row.workspace_id, row.actor_login]),
    ).toEqual([["support.grant.delete", W1, "deploy-operator"]]);

    expect(
      await deleteSupportGrantWithAudit(db, { id: "no-such-grant", actorLogin: "deploy-operator", now: NOW }),
    ).toBeNull();
    expect(await hasValidGrant(db, W2, OPERATOR, NOW)).toBe(true);
    expect(await listAuditEvents(db, W2, 10)).toEqual([]);
  });
});

describe("listAuditEvents limit guard", () => {
  test("a negative, fractional or non-finite limit is refused instead of reading unbounded", async () => {
    const db = createFixture();
    for (const limit of [-1, -1000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(listAuditEvents(db, W1, limit)).rejects.toThrow(RangeError);
    }
    expect(await listAuditEvents(db, W1, 0)).toEqual([]);
  });
});
