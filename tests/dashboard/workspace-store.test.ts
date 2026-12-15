import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createUser } from "../../src/dashboard/users";
import {
  RuntimeConfigError,
  UnknownWorkspaceError,
  readWorkspaceMultiPush,
  setWorkspaceMultiPush,
  type MultiPushStrategy,
} from "../../src/dashboard/runtime-config-store";
import { createWorkspace } from "../../src/dashboard/workspace-store";
import {
  applyMigration,
  createMigratedTestD1,
  migrationsAfter,
  type TestD1,
} from "../store/helpers";

describe("workspace review-depth default", () => {
  test("migration 0166 normalizes existing NULL account defaults without touching explicit choices", () => {
    const db = new Database(":memory:");
    applyMigration(
      db,
      migrationsAfter(0).filter((name) => Number.parseInt(name, 10) < 166),
    );
    const now = new Date().toISOString();
    db.prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-null', 'ws-null', 'Null', ?)").run(now);
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, created_at, default_review_level) VALUES ('ws-deep', 'ws-deep', 'Deep', ?, 'deep')",
    ).run(now);

    applyMigration(db, ["0166_workspace_standard_review_depth.sql"]);

    const rows = db
      .query("SELECT id, default_review_level FROM workspaces ORDER BY id")
      .all() as Array<{ id: string; default_review_level: string | null }>;
    expect(rows.find((row) => row.id === "ws-null")?.default_review_level).toBe("default");
    expect(rows.find((row) => row.id === "ws-deep")?.default_review_level).toBe("deep");
    expect(rows.find((row) => row.id === "default")?.default_review_level).toBe("default");
    db.close();
  });

  test("createWorkspace stores the concrete standard default in both deployment modes", async () => {
    for (const mode of ["saas", "self-hosted"] as const) {
      const db = createMigratedTestD1();
      const user = await createUser(db, { login: `creator-${mode}`, role: "member" });
      expect(
        await createWorkspace(
          db,
          {
            id: `ws-${mode}`,
            name: "New workspace",
            userId: user.id,
            githubLogin: user.github_login,
            createdAt: new Date().toISOString(),
          },
          mode,
        ),
      ).toBe(true);
      expect(
        db.raw.query("SELECT default_review_level FROM workspaces WHERE id = ?").get(`ws-${mode}`),
      ).toEqual({ default_review_level: "default" });
      db.raw.close();
    }
  });
});

function seedMultiPushWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')",
    )
    .run(id, id, id);
}

describe("workspace multi-push settings", () => {
  test("multi-push absent columns answer the documented defaults", async () => {
    const db = createMigratedTestD1();
    expect(await readWorkspaceMultiPush(db, "default")).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: false,
    });
    seedMultiPushWorkspace(db, "ws-new");
    expect(await readWorkspaceMultiPush(db, "ws-new")).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: false,
    });
  });

  test("multi-push read of a deleted workspace answers the defaults degraded", async () => {
    const db = createMigratedTestD1();
    seedMultiPushWorkspace(db, "ws-gone");
    db.raw
      .prepare("UPDATE workspaces SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE id = 'ws-gone'")
      .run();
    expect(await readWorkspaceMultiPush(db, "ws-gone")).toEqual({
      strategy: "preempt",
      debounceMs: 8000,
      degraded: true,
      reason: "malformed",
    });
  });

  test("multi-push patch updates only the named columns, audits once, and returns the stored pair", async () => {
    const db = createMigratedTestD1();
    seedMultiPushWorkspace(db, "ws-acme");

    expect(
      await setWorkspaceMultiPush(db, "ws-acme", { debounceMs: 4000 }, "operator"),
    ).toEqual({
      strategy: "preempt",
      debounceMs: 4000,
      degraded: false,
    });
    expect(
      db.raw
        .query(
          "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'ws-acme'",
        )
        .get(),
    ).toEqual({ multi_push_strategy: null, rapid_push_debounce_ms: 4000 });

    expect(
      await setWorkspaceMultiPush(db, "ws-acme", { strategy: "coalesce_wait" }, "operator"),
    ).toEqual({
      strategy: "coalesce_wait",
      debounceMs: 4000,
      degraded: false,
    });
    expect(
      db.raw
        .query(
          "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'ws-acme'",
        )
        .get(),
    ).toEqual({ multi_push_strategy: "coalesce_wait", rapid_push_debounce_ms: 4000 });

    const audits = db.raw
      .prepare(
        "SELECT action, target_type, target_id, actor_login, detail_json FROM platform_audit_events ORDER BY rowid",
      )
      .all() as Array<{
      action: string;
      target_type: string;
      target_id: string;
      actor_login: string;
      detail_json: string;
    }>;
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      action: "workspace.multi_push.set",
      target_type: "workspace",
      target_id: "ws-acme",
      actor_login: "operator",
    });
    expect(audits.map((row) => JSON.parse(row.detail_json))).toEqual([
      {
        before: { multiPushStrategy: null, rapidPushDebounceMs: null },
        after: { multiPushStrategy: "preempt", rapidPushDebounceMs: 4000 },
      },
      {
        before: { multiPushStrategy: null, rapidPushDebounceMs: 4000 },
        after: { multiPushStrategy: "coalesce_wait", rapidPushDebounceMs: 4000 },
      },
    ]);
  });

  test("multi-push off-vocabulary strategy or out-of-range debounce throws with zero rows written", async () => {
    const db = createMigratedTestD1();
    seedMultiPushWorkspace(db, "ws-acme");
    db.raw
      .prepare(
        "UPDATE workspaces SET multi_push_strategy = 'coalesce_wait', rapid_push_debounce_ms = 9000 WHERE id = 'ws-acme'",
      )
      .run();

    await expect(
      setWorkspaceMultiPush(
        db,
        "ws-acme",
        { strategy: "cancel" as MultiPushStrategy, debounceMs: 4000 },
        "operator",
      ),
    ).rejects.toBeInstanceOf(RuntimeConfigError);
    await expect(
      setWorkspaceMultiPush(db, "ws-acme", { strategy: "preempt", debounceMs: 60001 }, "operator"),
    ).rejects.toBeInstanceOf(RuntimeConfigError);

    expect(
      db.raw
        .query(
          "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'ws-acme'",
        )
        .get(),
    ).toEqual({ multi_push_strategy: "coalesce_wait", rapid_push_debounce_ms: 9000 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({
      n: 0,
    });
  });

  test("multi-push write against a missing workspace throws UnknownWorkspaceError with no audit", async () => {
    const db = createMigratedTestD1();
    await expect(
      setWorkspaceMultiPush(db, "ws-missing", { strategy: "preempt" }, "operator"),
    ).rejects.toBeInstanceOf(UnknownWorkspaceError);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({
      n: 0,
    });
  });
});
