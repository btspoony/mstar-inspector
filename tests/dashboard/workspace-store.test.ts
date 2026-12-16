import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createUser } from "../../src/dashboard/users";
import { createWorkspace } from "../../src/dashboard/workspace-store";
import {
  applyMigration,
  createMigratedTestD1,
  migrationsAfter,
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
