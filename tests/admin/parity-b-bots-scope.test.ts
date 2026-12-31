import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, seedBot, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "parity", "bots", "session", "32-bytes!"].join("-");
const OPERATOR = "Parity-Bots-Operator";
const TS = "2026-12-08T00:00:00.000Z";
const OFFICIAL_KEY = "platform.official_workspace_id";

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
  } as unknown as Env;
}

function insertOperator(db: TestD1): void {
  db.raw
    .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)")
    .run(crypto.randomUUID(), OPERATOR, TS);
}

function seedWorkspace(db: TestD1, id: string, name = id): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_at)
       VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, id, name);
}

function seedOfficialWorkspace(db: TestD1, workspaceId: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'fixture')`,
    )
    .run(OFFICIAL_KEY, workspaceId);
}

/** A standalone Review Bot: a `review_bots` row with no matching `github_apps` row. */
function seedStandaloneBot(
  db: TestD1,
  input: { id: string; workspaceId: string; name: string; scope?: "owned" | "shared"; sharedAt?: string | null },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_bots
         (id, workspace_id, name, scope, shared_at, multiplier, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
    )
    .run(input.id, input.workspaceId, input.name, input.scope ?? "owned", input.sharedAt ?? null, TS, TS);
}

async function adminRequest(
  db: TestD1,
  path: string,
  init: { method: "GET" | "PATCH"; body?: unknown },
): Promise<Response> {
  const headers: Record<string, string> = {
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
  };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    envFor(db),
  );
}

type BotsPayload = {
  bots: Array<Record<string, unknown>>;
  pagination: { page: number; limit: number; total: number; totalPages: number };
};

describe("GET /_internal_admin/api/bots with standalone Review Bots", () => {
  test("lists standalone review_bots rows and keeps App scope distinct from Review Bot scope", async () => {
    const db = createMigratedTestD1();
    insertOperator(db);
    seedWorkspace(db, "ws-standalone", "Standalone Workspace");
    seedOfficialWorkspace(db, "ws-standalone");
    seedBot(db, "app-bot", 7001, { workspaceId: "default" });
    db.raw.prepare("UPDATE github_apps SET name = 'Alpha App Bot' WHERE id = 'app-bot'").run();
    db.raw.prepare("UPDATE review_bots SET name = 'Alpha App Bot' WHERE id = 'app-bot'").run();
    db.raw
      .prepare("UPDATE review_bots SET scope = 'owned', shared_at = NULL WHERE id = 'app-bot'")
      .run();
    seedStandaloneBot(db, {
      id: "bot-standalone",
      workspaceId: "ws-standalone",
      name: "Zulu Review Bot",
      scope: "shared",
      sharedAt: "2026-11-15T12:03:00.000Z",
    });

    const res = await adminRequest(db, "/api/bots", { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BotsPayload;
    expect(body.bots).toHaveLength(2);
    expect(body.pagination.total).toBe(2);

    const appRow = body.bots.find((row) => row.botId === "app-bot");
    expect(appRow).toMatchObject({
      botId: "app-bot",
      githubAppId: 7001,
      isOfficial: false,
      scope: "owned",
      sharedAt: null,
      botScope: "owned",
      botSharedAt: null,
    });

    const standalone = body.bots.find((row) => row.botId === "bot-standalone");
    expect(standalone).toBeDefined();
    expect(standalone).toMatchObject({
      botId: "bot-standalone",
      name: "Zulu Review Bot",
      githubAppId: null,
      workspaceId: "ws-standalone",
      workspaceName: "Standalone Workspace",
      isOfficial: true,
      // The Bot carries its own scope; there is no App scope to claim.
      scope: null,
      sharedAt: null,
      botScope: "shared",
      botSharedAt: "2026-11-15T12:03:00.000Z",
      installationCount: 0,
      liveTargetCount: 0,
      deletedAt: null,
    });
  });
});

describe("PATCH /_internal_admin/api/review-bots/:botId/scope", () => {
  test("a standalone bot remains editable through the Review Bot scope route", async () => {
    const db = createMigratedTestD1();
    insertOperator(db);
    seedWorkspace(db, "ws-standalone");
    seedOfficialWorkspace(db, "ws-standalone");
    seedStandaloneBot(db, { id: "bot-standalone", workspaceId: "ws-standalone", name: "Solo Bot" });

    const shared = await adminRequest(db, "/api/review-bots/bot-standalone/scope", {
      method: "PATCH",
      body: { scope: "shared" },
    });
    expect(shared.status).toBe(200);
    const sharedBody = (await shared.json()) as { botId: string; scope: string; sharedAt: string | null };
    expect(sharedBody.botId).toBe("bot-standalone");
    expect(sharedBody.scope).toBe("shared");
    expect(typeof sharedBody.sharedAt).toBe("string");
    expect(
      db.raw.query("SELECT scope, shared_at FROM review_bots WHERE id = 'bot-standalone'").get(),
    ).toEqual({ scope: "shared", shared_at: sharedBody.sharedAt });

    const unshared = await adminRequest(db, "/api/review-bots/bot-standalone/scope", {
      method: "PATCH",
      body: { scope: "owned", confirm: true },
    });
    expect(unshared.status).toBe(200);
    expect(await unshared.json()).toEqual({ botId: "bot-standalone", scope: "owned", sharedAt: null });
    expect(
      db.raw.query("SELECT scope, shared_at FROM review_bots WHERE id = 'bot-standalone'").get(),
    ).toEqual({ scope: "owned", shared_at: null });

    const audits = db.raw
      .query("SELECT action, target_type, target_id, actor_login FROM platform_audit_events ORDER BY rowid")
      .all() as Array<{ action: string; target_type: string; target_id: string; actor_login: string }>;
    expect(audits).toEqual([
      {
        action: "runtime.bot_scope.set",
        target_type: "bot",
        target_id: "bot-standalone",
        actor_login: OPERATOR,
      },
      {
        action: "runtime.bot_scope.set",
        target_type: "bot",
        target_id: "bot-standalone",
        actor_login: OPERATOR,
      },
    ]);
  });

  test("an App-backed row keeps its App scope editing path and leaves the Bot scope untouched", async () => {
    const db = createMigratedTestD1();
    insertOperator(db);
    seedOfficialWorkspace(db, "default");
    seedBot(db, "app-bot", 7002, { workspaceId: "default" });

    const res = await adminRequest(db, "/api/bots/app-bot/scope", {
      method: "PATCH",
      body: { scope: "shared" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { botId: string; scope: string; sharedAt: string | null };
    expect(body.botId).toBe("app-bot");
    expect(body.scope).toBe("shared");

    expect(db.raw.query("SELECT scope FROM github_apps WHERE id = 'app-bot'").get()).toEqual({
      scope: "shared",
    });
    expect(db.raw.query("SELECT scope FROM review_bots WHERE id = 'app-bot'").get()).toEqual({
      scope: "owned",
    });
    expect(
      db.raw
        .query("SELECT action, target_type, target_id FROM platform_audit_events ORDER BY rowid")
        .all(),
    ).toEqual([{ action: "runtime.app_scope.set", target_type: "app", target_id: "app-bot" }]);
  });
});
