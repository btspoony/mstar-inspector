import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, seedBot, seedTarget, seedWorkspaceMember } from "../store/helpers";
import {
  AppPlanRefusedError,
  createReviewBotsStore,
  listBotScopes,
  resolveAddRepositoryApp,
  resolveDefaultApp,
  resolvePlatformApp,
  setAppScope,
  setDefaultApp,
  setReviewBotScope,
  visibleApps,
  type GithubAppRow,
} from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { checkEntitlement } from "../../src/dashboard/entitlement";
import {
  PRO_APP_LIMIT_KEY,
  getProAppLimit,
  setOfficialWorkspace,
} from "../../src/dashboard/runtime-config-store";
import type { D1StatementLike } from "../../src/store/types";
import type { TestD1 } from "../store/helpers";

const WS = "default";

function seedApp(
  db: TestD1,
  id: string,
  options: { githubAppId: number; deleted?: boolean; name?: string },
): void {
  // Post-split pair: the App row (credentials/metadata) and the bot row
  // (review configuration). A soft-delete stamps BOTH — the invariant the
  // migration backfills and softDeleteApp keeps.
  const stamp = options.deleted ? "datetime('now')" : "NULL";
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
          status, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, 'enc', 'enc', 'acme', 'active',
               ${stamp}, datetime('now'), datetime('now'))`,
    )
    .run(id, options.githubAppId, options.name ?? id);
  db.raw
    .prepare(
      `INSERT INTO review_bots
         (id, workspace_id, name, multiplier, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, ${stamp}, datetime('now'), datetime('now'))`,
    )
    .run(id, WS, options.name ?? id);
}

describe("app creation (D13)", () => {
  test("creates the bot and its workspace mapping, and no review target", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);

    await store.createApp({
      id: "app-created",
      githubAppId: 5010,
      githubSlug: null,
      name: "app-created",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: WS,
      maxApps: null,
    });

    const app = await store.getAppById("app-created");
    expect(app?.workspace_id).toBe(WS);
    expect(app?.status).toBe("active");
    expect(await createTargetsStore(db).listLive(WS)).toEqual([]);
  });

  test("refuses an all-digits id — it could collide with a numeric GitHub App id at the route boundary (F1)", async () => {
    const db = createMigratedTestD1();
    await expect(
      createReviewBotsStore(db).createApp({
        id: "9201",
        githubAppId: 5012,
        githubSlug: null,
        name: "app-numeric",
        privateKeyEnc: "enc",
        webhookSecretEnc: "enc",
        createdBy: "acme",
        workspaceId: WS,
        maxApps: null,
      }),
    ).rejects.toThrow(/all-digits id/);
    // Nothing was written: the refusal happens before any row exists.
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get() as { n: number }).toEqual({ n: 0 });
    // A uuid-shaped id (what migrated rows carry) passes the rule.
    const created = await createReviewBotsStore(db).createApp({
      id: "5f9c1a2e-uuid-shape",
      githubAppId: 5013,
      githubSlug: null,
      name: "app-uuid",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: WS,
      maxApps: null,
    });
    expect(created.id).toBe("5f9c1a2e-uuid-shape");
  });

  test("refuses a workspace that is not live", async () => {
    const db = createMigratedTestD1();
    await expect(
      createReviewBotsStore(db).createApp({
        id: "app-dangling",
        githubAppId: 5011,
        githubSlug: null,
        name: "app-dangling",
        privateKeyEnc: "enc",
        webhookSecretEnc: "enc",
        createdBy: "acme",
        workspaceId: "ws-missing",
        maxApps: null,
      }),
    ).rejects.toThrow(/workspace is not live/);
  });
});

describe("app delete", () => {
  test("stamps the bot and every target it owns, and the first delete wins on both", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await store.createApp({
      id: "app-delete",
      githubAppId: 5020,
      githubSlug: null,
      name: "app-delete",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: WS,
      maxApps: null,
    });
    const targets = createTargetsStore(db);
    const created = await targets.create({
      workspaceId: WS,
      botId: "app-delete",
      repoId: 900020,
      repoOwner: "acme",
      repoName: "repo",
      createdBy: "acme",
      mode: "self-hosted",
    });
    if (created.outcome !== "created") throw new Error("seed: target was refused as a duplicate");
    const target = created.target;

    // A workspace always keeps one App: a second owned App makes this one deletable.
    await store.createApp({
      id: "app-delete-keep",
      githubAppId: 5021,
      githubSlug: null,
      name: "app-delete-keep",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: WS,
      maxApps: null,
    });

    expect(await store.softDeleteApp("app-delete")).toEqual({ outcome: "deleted" });
    expect((await store.getAppById("app-delete"))?.deleted_at).not.toBeNull();
    expect(await targets.getInWorkspace(WS, target.id)).toBeNull();

    expect(await store.softDeleteApp("app-delete")).toEqual({ outcome: "not_found" });
    const stamped = db.raw
      .query("SELECT deleted_at FROM review_targets WHERE id = ?")
      .get(target.id) as { deleted_at: string | null } | null;
    expect(stamped?.deleted_at).not.toBeNull();
  });
});

describe("GitHub App visibility (migration 0045)", () => {
  test("reads 'unknown' until probed and round-trips the stored value", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-visibility", { githubAppId: 5201 });
    const store = createReviewBotsStore(db);

    expect(await store.getGithubVisibility("app-visibility")).toBe("unknown");

    expect(await store.saveGithubVisibility("app-visibility", "public")).toBe(true);
    expect(await store.getGithubVisibility("app-visibility")).toBe("public");

    expect(await store.saveGithubVisibility("app-visibility", "private")).toBe(true);
    expect(await store.getGithubVisibility("app-visibility")).toBe("private");

    expect(await store.getGithubVisibility("unknown-app")).toBeNull();
    expect(await store.saveGithubVisibility("unknown-app", "public")).toBe(false);
  });
});


const NOW = "2026-02-01T00:00:00.000Z";
const LATER = "2026-02-02T00:00:00.000Z";
const OFFICIAL_KEY = "platform.official_workspace_id";

function seedWorkspace(db: TestD1, id: string, deleted = false): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_at, deleted_at)
       VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', ${deleted ? "'2026-01-02T00:00:00.000Z'" : "NULL"})`,
    )
    .run(id, id, id);
}

function seedOfficialWorkspace(db: TestD1, workspaceId: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, 'fixture')`,
    )
    .run(OFFICIAL_KEY, workspaceId, NOW);
}

let nextGithubAppId = 6100;

function seedScopedBot(
  db: TestD1,
  id: string,
  options: {
    workspaceId?: string;
    deleted?: boolean;
    scope?: string;
    sharedAt?: string | null;
    name?: string;
  } = {},
): void {
  nextGithubAppId += 1;
  seedApp(db, id, { githubAppId: nextGithubAppId, deleted: options.deleted, name: options.name });
  if (options.workspaceId !== undefined) {
    db.raw.prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(id, options.workspaceId);
    if (options.workspaceId !== WS) {
      db.raw.prepare("UPDATE review_bots SET workspace_id = ? WHERE id = ?").run(options.workspaceId, id);
    }
  }
  if (options.scope !== undefined) {
    // Pre-split one scope row fed both columns; the migration backfilled them
    // equal, so a fixture that means "this bot is shared" stamps the pair.
    // The independent-switch behavior is covered in share-switches.test.ts.
    db.raw
      .prepare("UPDATE review_bots SET scope = ?, shared_at = ? WHERE id = ?")
      .run(options.scope, options.sharedAt ?? null, id);
    db.raw
      .prepare("UPDATE github_apps SET scope = ?, shared_at = ? WHERE id = ?")
      .run(options.scope, options.sharedAt ?? null, id);
  }
}

type ScopeAudit = { action: string; target_type: string; target_id: string; detail: unknown };

function scopeAudits(db: TestD1): ScopeAudit[] {
  return (
    db.raw
      .prepare(
        `SELECT action, target_type, target_id, detail_json
           FROM platform_audit_events ORDER BY rowid`,
      )
      .all() as Array<{ action: string; target_type: string; target_id: string; detail_json: string | null }>
  ).map((row) => ({
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    detail: JSON.parse(row.detail_json ?? "null"),
  }));
}

function storedScope(db: TestD1, botId: string): { scope: string; shared_at: string | null } {
  return db.raw.query("SELECT scope, shared_at FROM review_bots WHERE id = ?").get(botId) as {
    scope: string;
    shared_at: string | null;
  };
}

describe("bot scope transitions (contract § 7.1)", () => {
  test("owned → shared inside the official workspace writes scope, shared_at and one audit row", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-share", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    const outcome = await setReviewBotScope(db, {
      botId: "bot-share",
      scope: "shared",
      actor: "operator",
      now: NOW,
      authority: { workspaceId: WS, role: "owner" },
    });

    expect(outcome).toEqual({ outcome: "ok", scope: "shared", sharedAt: NOW });
    expect(storedScope(db, "bot-share")).toEqual({ scope: "shared", shared_at: NOW });
    expect(scopeAudits(db)).toEqual([
      {
        action: "runtime.bot_scope.set",
        target_type: "bot",
        target_id: "bot-share",
        detail: {
          before: { scope: "owned", shared_at: null },
          after: { scope: "shared", shared_at: NOW },
        },
      },
    ]);
  });

  test("shared → owned needs confirm: true", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-unshare", { workspaceId: WS, scope: "shared", sharedAt: NOW });

    for (const confirm of [undefined, false]) {
      const refused = await setReviewBotScope(db, {
        botId: "bot-unshare",
        scope: "owned",
        confirm,
        actor: "operator",
        now: LATER,
      authority: { workspaceId: WS, role: "owner" },
      });
      expect(refused).toEqual({ outcome: "confirm_required" });
    }
    expect(storedScope(db, "bot-unshare")).toEqual({ scope: "shared", shared_at: NOW });
    expect(scopeAudits(db)).toEqual([]);

    const accepted = await setReviewBotScope(db, {
      botId: "bot-unshare",
      scope: "owned",
      confirm: true,
      actor: "operator",
      now: LATER,
      authority: { workspaceId: WS, role: "owner" },
    });
    expect(accepted).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
    expect(storedScope(db, "bot-unshare")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toEqual([
      {
        action: "runtime.bot_scope.set",
        target_type: "bot",
        target_id: "bot-unshare",
        detail: {
          before: { scope: "shared", shared_at: NOW },
          after: { scope: "owned", shared_at: null },
        },
      },
    ]);
  });

  test("a same-value transition is a no-op that appends no audit row", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-owned", { workspaceId: WS });
    seedScopedBot(db, "bot-still-shared", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, WS);

    expect(
      await setReviewBotScope(db, { botId: "bot-owned", scope: "owned", actor: "operator", now: LATER , authority: { workspaceId: WS, role: "owner" } }),
    ).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
    expect(
      await setReviewBotScope(db, { botId: "bot-still-shared", scope: "shared", actor: "operator", now: LATER , authority: { workspaceId: WS, role: "owner" } }),
    ).toEqual({ outcome: "ok", scope: "shared", sharedAt: NOW });

    expect(storedScope(db, "bot-owned")).toEqual({ scope: "owned", shared_at: null });
    expect(storedScope(db, "bot-still-shared")).toEqual({ scope: "shared", shared_at: NOW });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("sharing is refused outside the official workspace, and with none designated", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "other");
    seedScopedBot(db, "bot-elsewhere", { workspaceId: "other" });
    seedScopedBot(db, "bot-home", { workspaceId: WS });

    expect(
      await setReviewBotScope(db, { botId: "bot-home", scope: "shared", actor: "operator", now: NOW , authority: { workspaceId: WS, role: "owner" } }),
    ).toEqual({ outcome: "outside_official_workspace" });

    seedOfficialWorkspace(db, WS);
    // F12: a FOREIGN bot is refused by ownership first, never by the official
    // rule — authorize as its own workspace to isolate the rule under test.
    expect(
      await setReviewBotScope(db, { botId: "bot-elsewhere", scope: "shared", actor: "operator", now: NOW , authority: { workspaceId: "other", role: "owner" } }),
    ).toEqual({ outcome: "outside_official_workspace" });

    expect(storedScope(db, "bot-home")).toEqual({ scope: "owned", shared_at: null });
    expect(storedScope(db, "bot-elsewhere")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("unsharing stays allowed after the official workspace moved away", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "other");
    seedScopedBot(db, "bot-stale-share", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, "other");

    expect(
      await setReviewBotScope(db, {
        botId: "bot-stale-share",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
      authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
    expect(storedScope(db, "bot-stale-share")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toHaveLength(1);
  });

  test("a re-share after a revoke stamps a new shared_at", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-cycle", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    await setReviewBotScope(db, { botId: "bot-cycle", scope: "shared", actor: "operator", now: NOW , authority: { workspaceId: WS, role: "owner" } });
    await setReviewBotScope(db, { botId: "bot-cycle", scope: "owned", confirm: true, actor: "operator", now: LATER , authority: { workspaceId: WS, role: "owner" } });
    const reShared = await setReviewBotScope(db, {
      botId: "bot-cycle",
      scope: "shared",
      actor: "operator",
      now: "2026-03-01T00:00:00.000Z",
      authority: { workspaceId: WS, role: "owner" },
    });

    expect(reShared).toEqual({ outcome: "ok", scope: "shared", sharedAt: "2026-03-01T00:00:00.000Z" });
    expect(storedScope(db, "bot-cycle")).toEqual({
      scope: "shared",
      shared_at: "2026-03-01T00:00:00.000Z",
    });
    expect(scopeAudits(db)).toHaveLength(3);
  });

  test("a missing or soft-deleted bot is bot_not_found and writes nothing", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-gone", { workspaceId: WS, deleted: true });
    seedOfficialWorkspace(db, WS);

    expect(
      await setReviewBotScope(db, { botId: "bot-absent", scope: "shared", actor: "operator", now: NOW , authority: { workspaceId: WS, role: "owner" } }),
    ).toEqual({ outcome: "bot_not_found" });
    expect(
      await setReviewBotScope(db, { botId: "bot-gone", scope: "shared", actor: "operator", now: NOW , authority: { workspaceId: WS, role: "owner" } }),
    ).toEqual({ outcome: "bot_not_found" });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("a bot deleted between the read and the write is bot_not_found, not a scope refusal", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-raced", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          db.raw.prepare("UPDATE review_bots SET deleted_at = ? WHERE id = 'bot-raced'").run(NOW);
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-raced",
        scope: "shared",
        actor: "operator",
        now: NOW,
        authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "bot_not_found" });
    expect(fired).toBe(true);
    expect(storedScope(db, "bot-raced")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("a designation cleared between the read and the write refuses the share", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-stale-designation", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          db.raw.prepare("DELETE FROM review_runtime_settings WHERE key = ?").run(OFFICIAL_KEY);
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-stale-designation",
        scope: "shared",
        actor: "operator",
        now: NOW,
      authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "outside_official_workspace" });
    expect(fired).toBe(true);
    expect(storedScope(db, "bot-stale-designation")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("two concurrent shares land once, keeping the first shared_at and one audit row", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-double-share", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          expect(
            await setReviewBotScope(db, {
              botId: "bot-double-share",
              scope: "shared",
              actor: "operator",
              now: NOW,
      authority: { workspaceId: WS, role: "owner" },
            }),
          ).toEqual({ outcome: "ok", scope: "shared", sharedAt: NOW });
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-double-share",
        scope: "shared",
        actor: "operator",
        now: LATER,
      authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "ok", scope: "shared", sharedAt: NOW });
    expect(fired).toBe(true);
    expect(storedScope(db, "bot-double-share")).toEqual({ scope: "shared", shared_at: NOW });
    expect(scopeAudits(db)).toEqual([
      {
        action: "runtime.bot_scope.set",
        target_type: "bot",
        target_id: "bot-double-share",
        detail: {
          before: { scope: "owned", shared_at: null },
          after: { scope: "shared", shared_at: NOW },
        },
      },
    ]);
  });

  test("two concurrent revokes land once", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-double-revoke", { workspaceId: WS, scope: "shared", sharedAt: NOW });

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          expect(
            await setReviewBotScope(db, {
              botId: "bot-double-revoke",
              scope: "owned",
              confirm: true,
              actor: "operator",
              now: NOW,
      authority: { workspaceId: WS, role: "owner" },
            }),
          ).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-double-revoke",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
      authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
    expect(fired).toBe(true);
    expect(storedScope(db, "bot-double-revoke")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toEqual([
      {
        action: "runtime.bot_scope.set",
        target_type: "bot",
        target_id: "bot-double-revoke",
        detail: {
          before: { scope: "shared", shared_at: NOW },
          after: { scope: "owned", shared_at: null },
        },
      },
    ]);
  });

  test("an archive between the read and the batch refuses the share, and audits nothing", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-archive-race", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          // The archive lands after this request read the bot as live and before
          // its share batch runs.
          db.raw.prepare("UPDATE review_bots SET archived_at = ? WHERE id = 'bot-archive-race'").run(NOW);
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-archive-race",
        scope: "shared",
        actor: "operator",
        now: LATER,
        authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "archived" });
    expect(fired).toBe(true);
    expect(storedScope(db, "bot-archive-race")).toEqual({ scope: "owned", shared_at: null });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("an archive between the read and the batch refuses the revoke, keeping the share", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-archive-revoke", { workspaceId: WS, scope: "shared", sharedAt: NOW });

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          db.raw.prepare("UPDATE review_bots SET archived_at = ? WHERE id = 'bot-archive-revoke'").run(NOW);
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-archive-revoke",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
        authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "archived" });
    expect(storedScope(db, "bot-archive-revoke")).toEqual({ scope: "shared", shared_at: NOW });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("an already-archived bot is refused before the batch, with zero writes", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-archived-read", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);
    db.raw.prepare("UPDATE review_bots SET archived_at = ? WHERE id = 'bot-archived-read'").run(NOW);

    let batched = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        batched = true;
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-archived-read",
        scope: "shared",
        actor: "operator",
        now: LATER,
        authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "archived" });
    expect(batched).toBe(false);
    expect(scopeAudits(db)).toEqual([]);
  });

  test("a bot deleted inside the batch is bot_not_found, not archived or ok", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-deleted-in-batch", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          db.raw.prepare("UPDATE review_bots SET deleted_at = ? WHERE id = 'bot-deleted-in-batch'").run(NOW);
        }
        return db.batch(statements);
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-deleted-in-batch",
        scope: "shared",
        actor: "operator",
        now: LATER,
        authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "bot_not_found" });
    expect(fired).toBe(true);
    expect(scopeAudits(db)).toEqual([]);
  });

  test("a bot deleted for the batch and restored before the read is bot_not_found, not ok", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-deleted-restored", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, WS);

    let fired = false;
    const racingDb: TestD1 = {
      raw: db.raw,
      prepare: (query: string) => db.prepare(query),
      batch: async (statements) => {
        if (!fired) {
          fired = true;
          // Deleted for the batch, restored before the call's later read: a
          // post-batch read would call the refused write `ok`.
          db.raw.prepare("UPDATE review_bots SET deleted_at = ? WHERE id = 'bot-deleted-restored'").run(NOW);
        }
        const results = await db.batch(statements);
        db.raw.prepare("UPDATE review_bots SET deleted_at = NULL WHERE id = 'bot-deleted-restored'").run();
        return results;
      },
    };

    expect(
      await setReviewBotScope(racingDb, {
        botId: "bot-deleted-restored",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
        authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "bot_not_found" });
    expect(storedScope(db, "bot-deleted-restored")).toEqual({ scope: "shared", shared_at: NOW });
    expect(scopeAudits(db)).toEqual([]);
  });

  test("a shared bot survives a designation clear: no revocation, no new share, still revocable", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-orphan-share", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    seedScopedBot(db, "bot-new", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    expect(await setOfficialWorkspace(db, { workspaceId: null, actor: "operator", now: LATER })).toBeNull();
    expect(storedScope(db, "bot-orphan-share")).toEqual({ scope: "shared", shared_at: NOW });

    expect(
      await setReviewBotScope(db, { botId: "bot-new", scope: "shared", actor: "operator", now: LATER , authority: { workspaceId: WS, role: "owner" } }),
    ).toEqual({ outcome: "outside_official_workspace" });
    expect(storedScope(db, "bot-new")).toEqual({ scope: "owned", shared_at: null });

    expect(
      await setReviewBotScope(db, {
        botId: "bot-orphan-share",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
      authority: { workspaceId: WS, role: "owner" },
      }),
    ).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
    expect(storedScope(db, "bot-orphan-share")).toEqual({ scope: "owned", shared_at: null });
  });

  test("the console list carries every live bot with its scope, ordered by name then id", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-b", { workspaceId: WS, scope: "shared", sharedAt: NOW, name: "Alpha" });
    seedScopedBot(db, "bot-a", { workspaceId: WS, name: "Zulu" });
    seedScopedBot(db, "bot-dead", { workspaceId: WS, deleted: true, name: "Alpha" });

    const { rows } = await listBotScopes(db, { page: 1, limit: 50, q: "" });
    expect(rows.map((row) => row.id)).toEqual(["bot-b", "bot-a"]);
    expect(rows[0]).toMatchObject({
      id: "bot-b",
      name: "Alpha",
      workspace_id: WS,
      scope: "shared",
      shared_at: NOW,
      deleted_at: null,
    });
    expect(rows[1]).toMatchObject({ id: "bot-a", name: "Zulu" });
  });
});


function seedTargetIn(db: TestD1, botId: string, workspaceId: string, deleted = false): void {
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, created_by, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, 'fixture', datetime('now'), datetime('now'),
               ${deleted ? "datetime('now')" : "NULL"})`,
    )
    .run(crypto.randomUUID(), workspaceId, botId, botId);
}

describe("shared bots a workspace may create a target on", () => {
  test("each live shared bot carries the ADDRESSED workspace's live target count", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "bot-shared", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW, name: "Alpha" });
    db.raw
      .prepare("UPDATE github_apps SET github_slug = 'alpha-app', github_avatar_url = ? WHERE id = 'bot-shared'")
      .run("https://avatars.githubusercontent.com/in/1234?s=120&v=4");
    seedTargetIn(db, "bot-shared", WS);
    seedTargetIn(db, "bot-shared", WS, true);
    seedTargetIn(db, "bot-shared", "ws-other");
    seedTargetIn(db, "bot-shared", "ws-other");

    const store = createReviewBotsStore(db);
    // `listSharedBots` is the BOT face (the review-usage "designated bot"
    // read): bot rows, bot scopes, the caller's own target count.
    expect(await store.listSharedBots(WS)).toEqual([
      { id: "bot-shared", github_slug: "alpha-app", name: "Alpha", target_count: 1 },
    ]);
    expect(await store.listSharedBots("ws-other")).toEqual([
      { id: "bot-shared", github_slug: "alpha-app", name: "Alpha", target_count: 2 },
    ]);

    // F9: the CHOOSER is the App face — a shared GitHub App, selected by
    // `github_apps.scope`, with the App's own display chain (`github_name` is
    // absent here, so it falls back to the slug), description and owner. The
    // card also carries the numeric App id and the cached icon URL, because the
    // installation page addresses the App it was opened for by number.
    expect(await store.listSharedApps(WS)).toEqual([
      {
        id: "bot-shared",
        github_app_id: githubAppIdOf(db, "bot-shared"),
        github_avatar_url: "https://avatars.githubusercontent.com/in/1234?s=120&v=4",
        github_slug: "alpha-app",
        name: "alpha-app",
        github_description: null,
        owner_workspace_id: "ws-other",
        owner_workspace_name: "ws-other",
        capability: null,
        target_count: 1,
      },
    ]);
  });

  test("an owned, soft-deleted or absent bot is never offered", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "bot-owned", { workspaceId: WS, name: "Owned" });
    seedScopedBot(db, "bot-gone", { workspaceId: WS, deleted: true, scope: "shared", sharedAt: NOW, name: "Gone" });
    seedScopedBot(db, "bot-offered", { workspaceId: WS, scope: "shared", sharedAt: NOW, name: "Offered" });

    expect((await createReviewBotsStore(db).listSharedBots(WS)).map((row) => row.id)).toEqual(["bot-offered"]);
  });
});


function githubAppIdOf(db: TestD1, botId: string): number {
  const row = db.raw.query("SELECT github_app_id AS id FROM github_apps WHERE id = ?").get(botId) as {
    id: number;
  } | null;
  if (row === null) throw new Error(`no github_apps row ${botId}`);
  return row.id;
}

describe("the workspace-scoped App resolve", () => {
  test("resolves the workspace's own bot and any bot it holds a live target on", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "bot-own", { workspaceId: WS });
    seedScopedBot(db, "bot-foreign", { workspaceId: "ws-other" });
    seedScopedBot(db, "bot-shared", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    seedScopedBot(db, "bot-dead", { workspaceId: WS, deleted: true });

    const store = createReviewBotsStore(db);
    const own = await store.getScopedAppByGithubId(githubAppIdOf(db, "bot-own"), WS);
    expect(own?.id).toBe("bot-own");
    expect(own?.workspace_id).toBe(WS);
    expect(await store.getScopedAppByGithubId(githubAppIdOf(db, "bot-shared"), WS)).toBeNull();
    expect(await store.getScopedAppByGithubId(githubAppIdOf(db, "bot-foreign"), WS)).toBeNull();
    expect(await store.getScopedAppByGithubId(githubAppIdOf(db, "bot-dead"), WS)).toBeNull();

    seedTargetIn(db, "bot-foreign", WS);
    const revoked = await store.getScopedAppByGithubId(githubAppIdOf(db, "bot-foreign"), WS);
    expect(revoked?.id).toBe("bot-foreign");
    expect(revoked?.workspace_id).toBe("ws-other");

    seedTargetIn(db, "bot-shared", WS);
    const shared = await store.getScopedAppByGithubId(githubAppIdOf(db, "bot-shared"), WS);
    expect(shared?.id).toBe("bot-shared");
    expect(shared?.workspace_id).toBe("ws-other");
  });

  test("a shared bot whose only target here is deleted stays invisible", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "bot-shared", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    seedTargetIn(db, "bot-shared", WS, true);

    expect(await createReviewBotsStore(db).getScopedAppByGithubId(githubAppIdOf(db, "bot-shared"), WS)).toBeNull();
  });
});


function seedInstallation(db: TestD1, botId: string, installationId: number, removed = false): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
       VALUES (?, ?, ?, NULL, '2026-01-01T00:00:00.000Z', ${removed ? "datetime('now')" : "NULL"})`,
    )
    .run(crypto.randomUUID(), botId, installationId);
}

describe("pending installations of a bot", () => {
  test("lists a bindable App's live installations, newest seen first", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "bot-pending", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    seedInstallation(db, "bot-pending", 100);
    seedInstallation(db, "bot-pending", 200, true);

    const rows = await createReviewBotsStore(db).listPendingInstallations("bot-pending", true, WS);
    expect(rows.map((row) => row.installation_id)).toEqual([100]);
  });

  test("answers nothing for an App that is not bindable — an owned App never is", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "bot-foreign", { workspaceId: "ws-other" });
    seedInstallation(db, "bot-foreign", 501);
    seedScopedBot(db, "bot-shared", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    seedInstallation(db, "bot-shared", 502);

    const store = createReviewBotsStore(db);
    // Not shared: the bind route refuses it outright, so it has no pending row.
    expect(await store.listPendingInstallations("bot-foreign", true, WS)).toEqual([]);
    // Shared: bindable by App, and the row states bindability rather than hiding.
    expect((await store.listPendingInstallations("bot-shared", true, WS)).map((row) => row.installation_id)).toEqual([
      502,
    ]);
  });

  test("an App whose associated workspaces are all deleted is not bindable", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "bot-shared", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    seedInstallation(db, "bot-shared", 601);
    const store = createReviewBotsStore(db);
    expect((await store.listPendingInstallations("bot-shared", true, WS)).map((r) => r.installation_id)).toEqual([601]);

    // The App's ONLY association goes away: nothing is left to bind through, so
    // the row the route can no longer honour disappears here too.
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = 'ws-other'");
    expect(await store.listPendingInstallations("bot-shared", true, WS)).toEqual([]);
  });

  test("a repo claim hides the installation from its claimer alone, never from another workspace", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedWorkspace(db, "ws-claimer");
    seedWorkspace(db, "ws-bystander");
    seedScopedBot(db, "bot-claimed", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    seedInstallation(db, "bot-claimed", 710);
    seedInstallation(db, "bot-claimed", 711);
    // The setup flow's claim writes this row and never `bound_workspace_id`,
    // so a binding-only pending read kept offering the installation the
    // claiming workspace had just claimed — an offer that answers 409.
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES ('bot-claimed', 710, 71, 'ws-claimer', 'acme', 'repo-71', ?, datetime('now'))`,
      )
      .run(seedWorkspaceMember(db, "ws-claimer", "claimant", "owner"));
    const store = createReviewBotsStore(db);
    const workspacePending = async (workspaceId: string): Promise<number[]> =>
      (await store.listWorkspacePendingInstallationsNamed(true, workspaceId)).map((row) => row.installation_id);
    const appPending = async (workspaceId: string): Promise<number[]> =>
      (await store.listPendingInstallations("bot-claimed", true, workspaceId)).map((row) => row.installation_id);

    expect(await workspacePending("ws-claimer")).toEqual([711]);
    expect(await appPending("ws-claimer")).toEqual([711]);
    // No claim here: both installations stay pending, the claimed one included.
    expect(await workspacePending("ws-bystander")).toEqual([710, 711]);
    expect(await appPending("ws-bystander")).toEqual([710, 711]);
  });
});


function claimRow(db: TestD1, botId: string, installationId: number, workspaceId: string): void {
  db.raw
    .prepare("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = ? AND installation_id = ?")
    .run(workspaceId, botId, installationId);
}

describe("installation claim", () => {
  const OWNER = "ws-owner";
  const FOREIGN = "ws-foreign";

  /**
   * An App of OWNER with the install state and chain row `createApp` writes for
   * an owner, plus one live installation nobody has claimed. `scope: "shared"`
   * is the same App offered platform-wide.
   */
  function claimWorld(options: { scope?: "owned" | "shared"; id?: string } = {}): TestD1 {
    const db = createMigratedTestD1();
    seedWorkspace(db, OWNER);
    seedWorkspace(db, FOREIGN);
    const id = options.id ?? "app-claim";
    seedScopedBot(db, id, { workspaceId: OWNER, scope: options.scope ?? "owned" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('${id}', '${OWNER}', '2026-01-01T00:00:00.000Z');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('${id}', '${OWNER}', 1, '${id}');`,
    );
    seedInstallation(db, id, 701);
    return db;
  }

  const binder = (db: TestD1, workspaceId: string): string =>
    seedWorkspaceMember(db, workspaceId, `claim-${workspaceId}`, "owner");

  const boundTo = (db: TestD1, installationId: number): unknown =>
    db.raw
      .query("SELECT bound_workspace_id FROM github_app_installations WHERE app_id = 'app-claim' AND installation_id = ?")
      .get(installationId);

  const statesFor = (db: TestD1, workspaceId: string): unknown =>
    db.raw
      .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = 'app-claim' AND workspace_id = ?")
      .get(workspaceId);

  const chainFor = (db: TestD1, workspaceId: string): unknown =>
    db.raw
      .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = 'app-claim' AND workspace_id = ?")
      .all(workspaceId);

  test("the owner workspace claims its owned App's installation; a repeat is a fixed point", async () => {
    const db = claimWorld();
    const store = createReviewBotsStore(db);
    const actor = binder(db, OWNER);

    expect(await store.bindInstallation("app-claim", 701, OWNER, actor)).toBe("bound");
    expect(boundTo(db, 701)).toEqual({ bound_workspace_id: OWNER });
    // The owner's state and chain already exist (createApp wrote them), so the
    // batch's guards leave them alone — one row each, never a duplicate.
    expect(statesFor(db, OWNER)).toEqual({ present: 1 });
    expect(chainFor(db, OWNER)).toEqual([{ position: 1, bot_id: "app-claim" }]);

    expect(await store.bindInstallation("app-claim", 701, OWNER, actor)).toBe("bound");
    expect(chainFor(db, OWNER)).toEqual([{ position: 1, bot_id: "app-claim" }]);
  });

  test("a workspace that neither owns the App nor sees it shared cannot claim its installation", async () => {
    const db = claimWorld();
    const store = createReviewBotsStore(db);

    // An App the caller may not reach is refused exactly like one that stopped
    // being claimable mid-flight — the store's existing refusal vocabulary.
    expect(await store.bindInstallation("app-claim", 701, FOREIGN, binder(db, FOREIGN))).toBe("app_unavailable");
    expect(boundTo(db, 701)).toEqual({ bound_workspace_id: null });
    expect(statesFor(db, FOREIGN)).toBeNull();
    expect(chainFor(db, FOREIGN)).toEqual([]);
  });

  test("a shared App still claims for another workspace, which gets the state and the owner's chain", async () => {
    const db = claimWorld({ scope: "shared" });

    expect(await createReviewBotsStore(db).bindInstallation("app-claim", 701, FOREIGN, binder(db, FOREIGN))).toBe(
      "bound",
    );
    expect(boundTo(db, 701)).toEqual({ bound_workspace_id: FOREIGN });
    expect(statesFor(db, FOREIGN)).toEqual({ present: 1 });
    expect(chainFor(db, FOREIGN)).toEqual([{ position: 1, bot_id: "app-claim" }]);
  });

  test("an installation bound to another live workspace answers bound_elsewhere", async () => {
    const db = claimWorld({ scope: "shared" });
    const store = createReviewBotsStore(db);
    expect(await store.bindInstallation("app-claim", 701, FOREIGN, binder(db, FOREIGN))).toBe("bound");

    // The App's owner tries the same installation: first binder wins.
    expect(await store.bindInstallation("app-claim", 701, OWNER, binder(db, OWNER))).toBe("bound_elsewhere");
    expect(boundTo(db, 701)).toEqual({ bound_workspace_id: FOREIGN });
  });

  test("getBoundInstallationForWorkspace answers the claimed row, and null when nothing is claimed", async () => {
    const db = claimWorld();
    claimRow(db, "app-claim", 701, FOREIGN);
    const store = createReviewBotsStore(db);

    expect(await store.getBoundInstallationForWorkspace("app-claim", FOREIGN)).toEqual({
      installation_id: 701,
      account_login: null,
      removed_at: null,
    });
    expect(await store.getBoundInstallationForWorkspace("app-claim", OWNER)).toBeNull();
    // A target keeps its binding through an uninstall: the row says so.
    await store.markInstallationRemoved("app-claim", 701);
    expect((await store.getBoundInstallationForWorkspace("app-claim", FOREIGN))?.removed_at).not.toBeNull();
  });

  test("a live claim outranks a more recently seen removed claim, and a retired claimer is unbound", async () => {
    const db = claimWorld();
    const store = createReviewBotsStore(db);
    seedInstallation(db, "app-claim", 702);
    // Both rows were claimed here; the newer one has since been uninstalled.
    claimRow(db, "app-claim", 701, OWNER);
    claimRow(db, "app-claim", 702, OWNER);
    db.raw.run(
      "UPDATE github_app_installations SET seen_at = '2026-03-01T00:00:00.000Z', removed_at = datetime('now') WHERE app_id = 'app-claim' AND installation_id = 702",
    );
    db.raw.run(
      "UPDATE github_app_installations SET seen_at = '2026-02-01T00:00:00.000Z' WHERE app_id = 'app-claim' AND installation_id = 701",
    );

    // The newest row is the REMOVED one; the live claim is what this answers.
    expect(await store.getBoundInstallationForWorkspace("app-claim", OWNER)).toEqual({
      installation_id: 701,
      account_login: null,
      removed_at: null,
    });

    // Retiring the claiming workspace drops its claim here too — the same
    // "not live means unbound" rule `getInstallationBinding` and the bind write
    // already apply.
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?", [OWNER]);
    expect(await store.getBoundInstallationForWorkspace("app-claim", OWNER)).toBeNull();
  });

  test("a retired claimer's installation can be claimed again, writing the new binding and install state", async () => {
    const db = claimWorld({ scope: "shared" });
    const store = createReviewBotsStore(db);
    seedWorkspace(db, "ws-later");
    expect(await store.bindInstallation("app-claim", 701, FOREIGN, binder(db, FOREIGN))).toBe("bound");

    // The first claimant goes away: the installation is claimable again.
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?", [FOREIGN]);
    expect(await store.bindInstallation("app-claim", 701, "ws-later", binder(db, "ws-later"))).toBe("bound");
    expect(boundTo(db, 701)).toEqual({ bound_workspace_id: "ws-later" });
    expect(statesFor(db, "ws-later")).toEqual({ present: 1 });
    expect(chainFor(db, "ws-later")).toEqual([{ position: 1, bot_id: "app-claim" }]);
  });

  test("recordIfMissing makes the claim atomic: a landed bind keeps the insert, a refused bind compensates it", async () => {
    const rows = (db: TestD1): unknown =>
      db.raw
        .query(
          `SELECT app_id, installation_id, account_login, bound_workspace_id
             FROM github_app_installations WHERE app_id = 'app-claim' ORDER BY installation_id`,
        )
        .all();
    const tables = (db: TestD1): string =>
      JSON.stringify({
        installations: db.raw
          .query(
            `SELECT id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at
               FROM github_app_installations WHERE app_id = 'app-claim' ORDER BY id`,
          )
          .all(),
        states: db.raw
          .query("SELECT github_app_id, workspace_id FROM app_installations ORDER BY workspace_id")
          .all(),
        chain: db.raw
          .query("SELECT github_app_id, workspace_id, position, bot_id FROM app_install_bots ORDER BY workspace_id")
          .all(),
      });

    // The insert lands and the bind lands: one row, bound, account from GitHub.
    const claimed = claimWorld({ scope: "shared" });
    const claimer = binder(claimed, FOREIGN);
    const stamp = await createReviewBotsStore(claimed).currentTimestamp();
    expect(
      await createReviewBotsStore(claimed).bindInstallation("app-claim", 701, FOREIGN, claimer, {
        id: "claim-row-701",
        accountLogin: "acme-org",
        stamp,
      }),
    ).toBe("bound");
    expect(rows(claimed)).toContainEqual({
      app_id: "app-claim",
      installation_id: 701,
      account_login: null,
      bound_workspace_id: FOREIGN,
    });

    // A MISSING installation: the batch inserts it AND binds it in one unit.
    const fresh = claimWorld({ scope: "shared" });
    const freshClaimer = binder(fresh, FOREIGN);
    const freshStamp = await createReviewBotsStore(fresh).currentTimestamp();
    expect(
      await createReviewBotsStore(fresh).bindInstallation("app-claim", 702, FOREIGN, freshClaimer, {
        id: "claim-row-702",
        accountLogin: "acme-org",
        stamp: freshStamp,
      }),
    ).toBe("bound");
    expect(rows(fresh)).toContainEqual({
      app_id: "app-claim",
      installation_id: 702,
      account_login: "acme-org",
      bound_workspace_id: FOREIGN,
    });

    // The install is recorded, the bind is REFUSED (a foreign workspace on an
    // owned App): the compensating DELETE removes the inserted id, so all three
    // tables are byte-identical and the claim answers the missing-install
    // vocabulary (`unknown`).
    const refused = claimWorld();
    const stranger = binder(refused, FOREIGN);
    // The binder wrote a membership row, not an installation one; snapshot after it.
    const beforeInstall = tables(refused);
    const refusedStamp = await createReviewBotsStore(refused).currentTimestamp();
    expect(
      await createReviewBotsStore(refused).bindInstallation("app-claim", 703, FOREIGN, stranger, {
        id: "claim-row-703",
        accountLogin: "acme-org",
        stamp: refusedStamp,
      }),
    ).toBe("unknown");
    expect(tables(refused)).toBe(beforeInstall);
    expect(
      refused.raw.query("SELECT COUNT(*) AS n FROM github_app_installations WHERE id = 'claim-row-703'").get(),
    ).toEqual({ n: 0 });
    expect(statesFor(refused, FOREIGN)).toBeNull();
  });

  test("the compensating delete never targets a webhook row, even on an equal seen_at", async () => {
    const db = claimWorld({ scope: "shared" });
    const claimer = binder(db, FOREIGN);
    const store = createReviewBotsStore(db);
    const stamp = await store.currentTimestamp();
    // The webhook writes the row first, in the SAME millisecond the claim picked,
    // and it is already retired: only the primary key can tell them apart.
    db.raw.run(
      `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
       VALUES ('webhook-row', 'app-claim', 704, 'acme-org', '${stamp}', '2026-01-02T00:00:00.000Z')`,
    );
    const before = db.raw
      .query(
        "SELECT id, seen_at, removed_at, bound_workspace_id FROM github_app_installations WHERE installation_id = 704",
      )
      .all();

    expect(
      await store.bindInstallation("app-claim", 704, FOREIGN, claimer, {
        id: "claim-row-704",
        accountLogin: "acme-org",
        stamp,
      }),
    ).toBe("unknown");
    // DO NOTHING on the insert, no bind, and the DELETE matches only `claim-row-704`
    // — which was never written — so the webhook's row survives byte for byte.
    expect(
      db.raw
        .query(
          "SELECT id, seen_at, removed_at, bound_workspace_id FROM github_app_installations WHERE installation_id = 704",
        )
        .all(),
    ).toEqual(before);
  });

  test("a removal webhook with no row leaves a tombstone, so a later claim cannot bind it", async () => {
    const db = claimWorld({ scope: "shared" });
    const store = createReviewBotsStore(db);
    const claimer = binder(db, FOREIGN);

    // `installation.removed` arrives before any `installation.created` row exists.
    await store.markInstallationRemoved("app-claim", 705);
    const tombstone = db.raw
      .query(
        "SELECT account_login, seen_at, removed_at, bound_workspace_id FROM github_app_installations WHERE app_id = 'app-claim' AND installation_id = 705",
      )
      .get() as { account_login: string | null; seen_at: string; removed_at: string | null; bound_workspace_id: string | null };
    expect(tombstone.account_login).toBeNull();
    expect(tombstone.bound_workspace_id).toBeNull();
    expect(tombstone.removed_at).toBe(tombstone.seen_at as string | null);

    // A later claim records the probed installation with DO NOTHING (the conflict
    // no-ops), and `bindUpdate` requires `removed_at IS NULL`: it fails closed.
    const stamp = await store.currentTimestamp();
    expect(
      await store.bindInstallation("app-claim", 705, FOREIGN, claimer, {
        id: "claim-row-705",
        accountLogin: "acme-org",
        stamp,
      }),
    ).toBe("unknown");
    // The tombstone is untouched and the compensating DELETE found nothing.
    expect(
      db.raw
        .query(
          "SELECT account_login, removed_at, bound_workspace_id FROM github_app_installations WHERE installation_id = 705",
        )
        .all(),
    ).toEqual([
      { account_login: null, removed_at: tombstone.removed_at, bound_workspace_id: null },
    ]);
    expect(
      db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations WHERE id = 'claim-row-705'").get(),
    ).toEqual({ n: 0 });
  });

  test("an out-of-order created event never revives a tombstoned id, so the claim still fails closed", async () => {
    const db = claimWorld({ scope: "shared" });
    const store = createReviewBotsStore(db);
    const claimer = binder(db, FOREIGN);

    // Removal webhook first (no row existed), then the delayed created event.
    await store.markInstallationRemoved("app-claim", 706);
    const removedAt = (
      db.raw
        .query("SELECT removed_at FROM github_app_installations WHERE installation_id = 706")
        .get() as { removed_at: string | null }
    ).removed_at;
    expect(removedAt).not.toBeNull();
    await store.upsertInstallation({
      appId: "app-claim",
      installationId: 706,
      accountLogin: "acme-org",
      authoritative: true,
    });

    // The account fills in, the removal stamp stands, and nothing is bound.
    expect(
      db.raw
        .query("SELECT account_login, removed_at, bound_workspace_id FROM github_app_installations WHERE installation_id = 706")
        .get(),
    ).toEqual({ account_login: "acme-org", removed_at: removedAt, bound_workspace_id: null });

    const stamp = await store.currentTimestamp();
    expect(
      await store.bindInstallation("app-claim", 706, FOREIGN, claimer, {
        id: "claim-row-706",
        accountLogin: "acme-org",
        stamp,
      }),
    ).toBe("unknown");
    expect(
      db.raw
        .query("SELECT account_login, removed_at, bound_workspace_id FROM github_app_installations WHERE installation_id = 706")
        .get(),
    ).toEqual({ account_login: "acme-org", removed_at: removedAt, bound_workspace_id: null });
  });

  test("getClaimableAppById admits the App for its owner, and for anyone once it is shared", async () => {
    const db = claimWorld();
    const store = createReviewBotsStore(db);
    const numeric = githubAppIdOf(db, "app-claim");

    expect((await store.getClaimableAppById("app-claim", numeric, OWNER))?.id).toBe("app-claim");
    expect(await store.getClaimableAppById("app-claim", numeric, FOREIGN)).toBeNull();
    // The numeric id is GitHub's, so a mismatched one is never the same App.
    expect(await store.getClaimableAppById("app-claim", numeric + 1, OWNER)).toBeNull();

    db.raw.run("UPDATE github_apps SET scope = 'shared' WHERE id = 'app-claim'");
    expect((await store.getClaimableAppById("app-claim", numeric, FOREIGN))?.id).toBe("app-claim");
    db.raw.run("UPDATE github_apps SET deleted_at = datetime('now') WHERE id = 'app-claim'");
    expect(await store.getClaimableAppById("app-claim", numeric, OWNER)).toBeNull();
  });
});

describe("failure attribution follows the ledger head", () => {
  test("only the current head's failures count; history keeps the rest reachable", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "bot-fail", { githubAppId: 9901 });
    db.raw
      .prepare(
        `INSERT INTO review_targets (id, workspace_id, app_id, name, created_by, created_at, updated_at)
         VALUES ('t-fail', ?, 'bot-fail', 'widgets', 'fixture', datetime('now'), datetime('now'))`,
      )
      .run(WS);
    db.raw
      .prepare(
        `INSERT INTO pull_requests
           (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at)
         VALUES ('pr-7', 'bot-fail', 't-fail', 'acme', 'widgets', 7, 'PR', 'open', 'sha-now',
                 datetime('now'), datetime('now'))`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, target_id)
         VALUES ('fa', 1, 'acme', 'widgets', 7, 'sha-now', 'runner', 'new head', 't-fail'),
                ('fb', 1, 'acme', 'widgets', 7, 'sha-old', 'runner', 'old head', 't-fail'),
                ('fc', 1, 'acme', 'widgets', 7, '', 'runner', 'headless', 't-fail')`,
      )
      .run();

    const scope = { kind: "workspace", workspaceId: WS } as const;
    const store = createReviewBotsStore(db);
    expect(await store.countPullRequestRecords(scope, "acme", "widgets", 7)).toEqual({
      findings: 0,
      reviews: 0,
      failures: 1,
      must_fix: 0,
    });
    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, { offset: 0, limit: 10 }))!
        .items.map((row) => row.error),
    ).toEqual(["new head"]);
    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, {
        offset: 0,
        limit: 10,
        history: true,
      }))!.total,
    ).toBe(3);
  });
});

describe("pending unknown settlements", () => {
  const scope = { kind: "workspace", workspaceId: WS } as const;
  const settle = { settleMs: 900_000, settleDegraded: false };

  function pendingWorld() {
    const db = createMigratedTestD1();
    seedBot(db, "bot-pending", 9911);
    const targetId = seedTarget(db, "bot-pending", {
      workspaceId: WS,
      repoOwner: "acme",
      repoName: "widgets",
    });
    seedPullRequest(db, "pr-7", targetId, "bot-pending");
    return { db, store: createReviewBotsStore(db), targetId };
  }

  function seedPullRequest(db: TestD1, id: string, targetId: string, appId: string): void {
    db.raw
      .prepare(
        `INSERT INTO pull_requests
           (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, 'acme', 'widgets', 7, 'PR', 'open', 'sha-1', datetime('now'), datetime('now'))`,
      )
      .run(id, appId, targetId);
  }

  function seedPendingAttempt(
    db: TestD1,
    attemptId: string,
    targetId: string | null,
    options: {
      deadlineMs?: number | null;
      settlingMs?: number | null;
      settledMs?: number | null;
      launch?: "launched" | "failed";
      observation?: { code: string; message: string };
      inflightExpiresAt?: string;
      botId?: string;
    } = {},
  ): void {
    const payload = {
      installation_id: 42,
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: "sha-1",
      botRef: { appId: options.botId ?? "bot-pending" },
      ...(targetId === null ? {} : { targetId }),
      ...(options.observation === undefined ? {} : { attemptObservation: options.observation }),
    };
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, deadline_ms, settling_ms, settled_ms)
         VALUES (?, ?, ?, 'owed', 1000, 1500, ?, ?, ?)`,
      )
      .run(
        `key-${attemptId}`,
        attemptId,
        JSON.stringify(payload),
        options.deadlineMs === undefined ? 2_000 : options.deadlineMs,
        options.settlingMs === undefined ? 1_500 : options.settlingMs,
        options.settledMs ?? null,
      );
    db.raw
      .prepare(
        (options.launch ?? "launched") === "launched"
          ? `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
             VALUES (?, 'launched', 900, 1000)`
          : `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms, failed_at_ms, result_outcome)
             VALUES (?, 'failed', 900, 1000, 1500, 'failed')`,
      )
      .run(attemptId);
    if (options.inflightExpiresAt !== undefined) {
      db.raw
        .prepare(
          `INSERT INTO review_inflight
             (installation_id, owner, repo, pr_number, workspace_id, attempt_id, acquired_at, expires_at)
           VALUES (42, 'acme', 'widgets', 7, ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
        )
        .run(WS, attemptId, options.inflightExpiresAt);
    }
  }

  function seedWorkspace(db: TestD1, id: string): void {
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, '2026-10-01T00:00:00.000Z', NULL)",
      )
      .run(id, id, id);
  }

  test("a pending unknown settlement is listed with its observation, deadline, eligible instant and held capacity", async () => {
    const { db, store, targetId } = pendingWorld();
    seedPendingAttempt(db, "attempt-pending", targetId, {
      observation: { code: "review.internal.unclassified", message: "Attempt failed due to internal workflows error" },
      inflightExpiresAt: "2026-01-01T00:10:00.000Z",
    });

    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, { offset: 0, limit: 10 }, settle))!
        .pending,
    ).toEqual([
      {
        attempt_id: "attempt-pending",
        observation_code: "review.internal.unclassified",
        observation_message: "Attempt failed due to internal workflows error",
        observation_cause: null,
        launched_at_ms: 1000,
        deadline_ms: 2000,
        settling_ms: 1500,
        settle_ms: 900_000,
        settle_degraded: false,
        settlement_eligible_at_ms: 902_000,
        capacity_held: true,
        inflight_expires_at: "2026-01-01T00:10:00.000Z",
      },
    ]);
  });

  test("a healthy in-flight attempt and a settled failure are not pending", async () => {
    const { db, store, targetId } = pendingWorld();
    seedPendingAttempt(db, "attempt-healthy", targetId, { settlingMs: null });
    seedPendingAttempt(db, "attempt-settled", targetId, { launch: "failed", settledMs: 1_600_000 });

    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, { offset: 0, limit: 10 }, settle))!
        .pending,
    ).toEqual([]);
  });

  test("a legacy unanchored pending row with an original target reports no eligible instant", async () => {
    const { db, store, targetId } = pendingWorld();
    seedPendingAttempt(db, "attempt-legacy", targetId, { deadlineMs: null });

    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, { offset: 0, limit: 10 }, settle))!
        .pending,
    ).toEqual([
      {
        attempt_id: "attempt-legacy",
        observation_code: "",
        observation_message: "",
        observation_cause: null,
        launched_at_ms: 1000,
        deadline_ms: null,
        settling_ms: 1500,
        settle_ms: 900_000,
        settle_degraded: false,
        settlement_eligible_at_ms: null,
        capacity_held: false,
        inflight_expires_at: null,
      },
    ]);
  });

  test("a target-less legacy handoff is excluded from the workspace-scoped pending projection", async () => {
    const { db, store } = pendingWorld();
    seedPendingAttempt(db, "attempt-targetless", null);

    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, { offset: 0, limit: 10 }, settle))!
        .pending,
    ).toEqual([]);

    // A target created afterwards carries the same App and repository names, and
    // still may not authorize the old row: only the payload's own target can.
    seedTarget(db, "bot-pending", { workspaceId: WS, repoOwner: "acme", repoName: "widgets" });
    expect(
      (await store.listPullRequestFailures(scope, "acme", "widgets", 7, { offset: 0, limit: 10 }, settle))!
        .pending,
    ).toEqual([]);
  });

  test("a soft-deleted target re-added under another workspace does not leak its pending row", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-a");
    seedWorkspace(db, "ws-b");
    seedBot(db, "bot-shared", 9922);
    const original = seedTarget(db, "bot-shared", {
      workspaceId: "ws-a",
      repoId: 7001,
      repoOwner: "acme",
      repoName: "widgets",
    });
    seedPullRequest(db, "pr-original", original, "bot-shared");
    seedPendingAttempt(db, "attempt-readded", original, {
      inflightExpiresAt: "2026-01-01T00:10:00.000Z",
      botId: "bot-shared",
    });

    db.raw
      .prepare("UPDATE review_targets SET deleted_at = datetime('now') WHERE id = ?")
      .run(original);
    const readded = seedTarget(db, "bot-shared", {
      workspaceId: "ws-b",
      repoId: 7001,
      repoOwner: "acme",
      repoName: "widgets",
    });
    seedPullRequest(db, "pr-readded", readded, "bot-shared");

    const store = createReviewBotsStore(db);
    expect(
      (
        await store.listPullRequestFailures(
          { kind: "workspace", workspaceId: "ws-b" },
          "acme",
          "widgets",
          7,
          { offset: 0, limit: 10 },
          settle,
        )
      )!.pending,
    ).toEqual([]);
    expect(
      (
        await store.listPullRequestFailures(
          { kind: "target", targetId: readded, workspaceId: "ws-b" },
          "acme",
          "widgets",
          7,
          { offset: 0, limit: 10 },
          settle,
        )
      )!.pending,
    ).toEqual([]);
    // Its own workspace lists nothing either: the target it was admitted under is gone.
    expect(
      await store.listPullRequestFailures(
        { kind: "workspace", workspaceId: "ws-a" },
        "acme",
        "widgets",
        7,
        { offset: 0, limit: 10 },
        settle,
      ),
    ).toBeNull();
  });
});

describe("the two names a completed Check prints (migration 0126)", () => {
  test("the App name follows appDisplayName's resolution, and the Bot name comes from review_bots", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-names", { githubAppId: 6010, name: "row-name" });
    db.raw.prepare(`UPDATE review_bots SET name = 'infra-review' WHERE id = ?`).run("app-names");
    db.raw.prepare(`UPDATE github_apps SET github_name = 'acme-bot' WHERE id = ?`).run("app-names");

    expect(await createReviewBotsStore(db).readExecutorNames("app-names", "app-names")).toEqual({
      appName: "acme-bot",
      botName: "infra-review",
    });

    // GitHub's own name wins; without it the slug, then the row's name.
    db.raw.prepare(`UPDATE github_apps SET github_name = NULL, github_slug = 'acme-slug' WHERE id = ?`).run("app-names");
    expect((await createReviewBotsStore(db).readExecutorNames("app-names", "app-names"))?.appName).toBe("acme-slug");
    db.raw.prepare(`UPDATE github_apps SET github_slug = NULL WHERE id = ?`).run("app-names");
    expect((await createReviewBotsStore(db).readExecutorNames("app-names", "app-names"))?.appName).toBe("row-name");
  });

  test("a deleted or unknown Bot leaves botName null, and a missing App leaves no row at all", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-gone-bot", { githubAppId: 6011, deleted: true });

    expect(await createReviewBotsStore(db).readExecutorNames("app-gone-bot", "app-gone-bot")).toEqual({
      appName: "app-gone-bot",
      botName: null,
    });
    expect(await createReviewBotsStore(db).readExecutorNames("app-gone-bot", "no-such-bot")).toMatchObject({
      botName: null,
    });
    expect(await createReviewBotsStore(db).readExecutorNames("no-such-app", null)).toBeNull();
  });
});


function seedSubscription(db: TestD1, workspaceId: string, planId: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
       VALUES (?, ?, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(workspaceId, planId);
}

/** Pin the resolution order's first key: `created_at` (tests seed within one second). */
function stampCreatedAt(db: TestD1, appId: string, at: string): void {
  db.raw.prepare("UPDATE github_apps SET created_at = ? WHERE id = ?").run(at, appId);
}

function installState(db: TestD1, appId: string, workspaceId: string): void {
  db.raw
    .prepare(`INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, ?)`)
    .run(appId, workspaceId, NOW);
}

function storedDefaultApp(db: TestD1, workspaceId: string): string | null {
  return (
    db.raw.query("SELECT default_app_id FROM workspaces WHERE id = ?").get(workspaceId) as {
      default_app_id: string | null;
    }
  ).default_app_id;
}

/** Live App rows in the fixture database (the entitlement's app-count input). */
function appCount(db: TestD1): number {
  const row = db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get();
  return row !== null && typeof row === "object" && "n" in row && typeof row.n === "number" ? row.n : 0;
}

/** SQLite's cumulative row-change counter — the "did anything write?" probe. */
function totalChanges(db: TestD1): number {
  const row = db.raw.query("SELECT total_changes() AS n").get() as { n: number } | null;
  return row?.n ?? 0;
}

function seedPlatformApp(db: TestD1, options: { shared?: boolean } = {}): void {
  seedWorkspace(db, "ws-other");
  seedScopedBot(db, "app-platform", {
    workspaceId: "ws-other",
    scope: options.shared === false ? "owned" : "shared",
    sharedAt: options.shared === false ? null : NOW,
  });
  db.raw.prepare("UPDATE github_apps SET github_slug = 'mstar-inspector' WHERE id = ?").run("app-platform");
  seedOfficialWorkspace(db, "ws-other");
  db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-platform' WHERE id = 'ws-other'").run();
}

describe("default App resolution (contract § 7.2)", () => {
  test("Free resolves the platform App and ignores a stored value", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    seedScopedBot(db, "app-own", { workspaceId: WS });
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-own' WHERE id = ?").run(WS);

    const resolved = await resolveDefaultApp(db, WS, "saas");
    expect(resolved.plan.id).toBe("free");
    expect(resolved.app?.id).toBe("app-platform");
    expect(resolved.platform).toEqual({
      app: { id: "app-platform", githubAppId: githubAppIdOf(db, "app-platform"), slug: "mstar-inspector", name: "app-platform" },
      visible: false,
    });
  });

  test("a stale stored id falls back to the oldest visible App", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-older", { workspaceId: WS });
    seedScopedBot(db, "app-newer", { workspaceId: WS });
    stampCreatedAt(db, "app-older", "2026-01-01T00:00:00.000Z");
    stampCreatedAt(db, "app-newer", "2026-01-02T00:00:00.000Z");

    // The stored App was soft-deleted: the reference stays legal, the App does not.
    seedScopedBot(db, "app-stale", { workspaceId: WS, deleted: true });
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-stale' WHERE id = ?").run(WS);
    expect((await resolveDefaultApp(db, WS, "saas")).app?.id).toBe("app-older");

    // The stored id may still be a live row the workspace no longer sees.
    seedWorkspace(db, "ws-third");
    seedScopedBot(db, "app-foreign", { workspaceId: "ws-third" });
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-foreign' WHERE id = ?").run(WS);
    expect((await resolveDefaultApp(db, WS, "saas")).app?.id).toBe("app-older");
  });

  test("the stored id wins while it is still visible", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-older", { workspaceId: WS });
    seedScopedBot(db, "app-newer", { workspaceId: WS });
    stampCreatedAt(db, "app-older", "2026-01-01T00:00:00.000Z");
    stampCreatedAt(db, "app-newer", "2026-01-02T00:00:00.000Z");
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-newer' WHERE id = ?").run(WS);

    expect((await resolveDefaultApp(db, WS, "saas")).app?.id).toBe("app-newer");
  });

  test("zero visible Apps resolves null and never fabricates one", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    const resolved = await resolveDefaultApp(db, WS, "saas");
    expect(resolved.app).toBeNull();
    expect(resolved.platform).toBeNull();
  });

  test("an App the workspace only installs is visible and selectable", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "app-installed", { workspaceId: "ws-other" });
    installState(db, "app-installed", WS);

    const visible = await visibleApps(db, WS);
    expect(visible.map((app) => [app.id, app.workspace_id ?? null])).toEqual([["app-installed", null]]);
    expect((await resolveDefaultApp(db, WS, "saas")).app?.id).toBe("app-installed");

    const outcome = await setDefaultApp(db, { workspaceId: WS, appId: "app-installed", mode: "saas" });
    expect(outcome.outcome).toBe("ok");
    expect(storedDefaultApp(db, WS)).toBe("app-installed");
  });
});

describe("the default-App write (contract § 7.2)", () => {
  test("writes the chosen App and answers it back", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-older", { workspaceId: WS });
    seedScopedBot(db, "app-newer", { workspaceId: WS });

    const outcome = await setDefaultApp(db, { workspaceId: WS, appId: "app-newer", mode: "saas" });
    expect(outcome.outcome).toBe("ok");
    expect(outcome.outcome === "ok" ? outcome.app.id : null).toBe("app-newer");
    expect(outcome.outcome === "ok" ? outcome.official : null).toBe(false);
    expect(storedDefaultApp(db, WS)).toBe("app-newer");
  });

  test("refuses an App outside the visible set and writes nothing", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "app-foreign", { workspaceId: "ws-other" });

    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-foreign", mode: "saas" })).toEqual({
      outcome: "app_not_visible",
    });
    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-ghost", mode: "saas" })).toEqual({
      outcome: "app_not_visible",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("refuses a Free workspace even when the App is visible", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-own", { workspaceId: WS });

    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "plan_default_app_fixed",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("refuses an App while the workspace is the official one, until it is shared", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });
    seedOfficialWorkspace(db, WS);

    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "official_app_not_shared",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
    expect(await resolvePlatformApp(db)).toBeNull();

    db.raw.prepare("UPDATE github_apps SET scope = 'shared', shared_at = ? WHERE id = 'app-own'").run(NOW);
    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-own", mode: "saas" })).toMatchObject({
      outcome: "ok",
      official: true,
    });
    expect((await resolvePlatformApp(db))?.id).toBe("app-own");
  });

  test("a disabled shared App cannot become the official workspace's default", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    seedSubscription(db, "ws-other", "pro");
    seedScopedBot(db, "app-disabled", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });
    db.raw.prepare("UPDATE github_apps SET status = 'disabled' WHERE id = 'app-disabled'").run();

    expect(await setDefaultApp(db, { workspaceId: "ws-other", appId: "app-disabled", mode: "saas" })).toEqual({
      outcome: "official_app_disabled",
    });
    // The existing platform App is untouched: no silent removal.
    expect(storedDefaultApp(db, "ws-other")).toBe("app-platform");
    expect((await resolvePlatformApp(db))?.id).toBe("app-platform");
  });

  test("refuses an App the official workspace only installs, even while it is shared", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedWorkspace(db, "ws-owner");
    seedScopedBot(db, "app-foreign", { workspaceId: "ws-owner", scope: "shared", sharedAt: NOW });
    installState(db, "app-foreign", WS);
    seedOfficialWorkspace(db, WS);

    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-foreign", mode: "saas" })).toEqual({
      outcome: "official_app_not_owned",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
    expect(await resolvePlatformApp(db)).toBeNull();
  });

  test("a visibility change after the facts read cannot turn into official_app_not_owned", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedWorkspace(db, "ws-owner");
    seedScopedBot(db, "app-foreign", { workspaceId: "ws-owner", scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, WS);

    // At the facts read the official workspace is neither the owner nor able to
    // see the App; the install relation lands right after it, so a later
    // visible-set read would find the App. Official and visible never held
    // together, so the refusal must stay `app_not_visible`.
    const raced = factsCapturingD1(db, () => installState(db, "app-foreign", WS));

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-foreign", mode: "saas" })).toEqual({
      outcome: "app_not_visible",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("a downgrade that also costs visibility answers plan_default_app_fixed", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });

    // Paid and visible at the facts read; Free with the App no longer visible by
    // the time anything else could read. The plan refusal outranks visibility.
    const raced = factsCapturingD1(db, () => {
      db.raw.prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = ?").run(WS);
      db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = 'app-own'").run();
    });

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "plan_default_app_fixed",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("an App deleted right after the write still answers ok with the batch's own row", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });
    seedScopedBot(db, "app-keep", { workspaceId: WS });

    // The write commits, then another request deletes the App before anything
    // outside the batch could read it back.
    const raced = racingD1(db, () => {}, () =>
      db.raw.prepare("UPDATE github_apps SET deleted_at = '2026-03-01 00:00:00' WHERE id = 'app-own'").run(),
    );

    const outcome = await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" });

    expect(outcome.outcome).toBe("ok");
    expect(outcome.outcome === "ok" ? outcome.app.id : null).toBe("app-own");
    expect(outcome.outcome === "ok" ? outcome.app.deleted_at : null).toBeNull();
    expect(storedDefaultApp(db, WS)).toBe("app-own");
  });

  test("answers workspace_not_found for a missing or retired workspace", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });
    seedWorkspace(db, "ws-retired", true);

    expect(await setDefaultApp(db, { workspaceId: "ws-unknown", appId: "app-own", mode: "saas" })).toEqual({
      outcome: "workspace_not_found",
    });
    expect(await setDefaultApp(db, { workspaceId: "ws-retired", appId: "app-own", mode: "saas" })).toEqual({
      outcome: "workspace_not_found",
    });
  });
});

describe("the platform App (contract § 7.2)", () => {
  test("is the official workspace's stored shared default App", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);

    expect(await resolvePlatformApp(db)).toEqual({
      id: "app-platform",
      githubAppId: githubAppIdOf(db, "app-platform"),
      slug: "mstar-inspector",
      name: "app-platform",
    });
  });

  test("is null without an official workspace row", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-shared", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-shared' WHERE id = ?").run(WS);

    expect(await resolvePlatformApp(db)).toBeNull();
  });

  test("is null while the stored default is owned, and while it is soft-deleted", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db, { shared: false });
    expect(await resolvePlatformApp(db)).toBeNull();

    db.raw.prepare("UPDATE github_apps SET scope = 'shared', shared_at = ? WHERE id = 'app-platform'").run(NOW);
    expect((await resolvePlatformApp(db))?.id).toBe("app-platform");

    db.raw.prepare("UPDATE github_apps SET deleted_at = ? WHERE id = 'app-platform'").run(NOW);
    expect(await resolvePlatformApp(db)).toBeNull();
  });

  test("is null when the official workspace was soft-deleted", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'ws-other'").run(NOW);

    expect(await resolvePlatformApp(db)).toBeNull();
  });

  test("a disabled App is no platform App, even while live and shared", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    expect((await resolvePlatformApp(db))?.id).toBe("app-platform");

    db.raw.prepare("UPDATE github_apps SET status = 'disabled' WHERE id = 'app-platform'").run();

    expect(await resolvePlatformApp(db)).toBeNull();
    // The Free add-repository gate reads the same resolution.
    expect(await resolveAddRepositoryApp(db, WS, "saas", "app-platform")).toEqual({
      ok: false,
      reason: "platform_app_unavailable",
    });
  });
});

describe("App status (contract § 7.2)", () => {
  test("the official workspace's stored default cannot be disabled", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);

    expect(await createReviewBotsStore(db).setAppStatus("app-platform", "disabled")).toEqual({
      outcome: "official_default_app",
    });
    expect(db.raw.query("SELECT status FROM github_apps WHERE id = 'app-platform'").get()).toEqual({
      status: "active",
    });
    expect((await resolvePlatformApp(db))?.id).toBe("app-platform");
  });

  test("an ordinary App still disables, and an unknown one answers not_found", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-plain", { workspaceId: WS });
    const store = createReviewBotsStore(db);

    expect(await store.setAppStatus("app-plain", "disabled")).toEqual({ outcome: "ok" });
    expect(
      db.raw.query("SELECT status FROM github_apps WHERE id = 'app-plain'").get(),
    ).toEqual({ status: "disabled" });
    expect(await store.setAppStatus("no-such-app", "disabled")).toEqual({ outcome: "not_found" });
  });
});

describe("app creation re-resolves the plan and cap at write time", () => {
  const input = () =>
    ({
      id: "app-write-time",
      githubSlug: null,
      githubAppId: 5300,
      name: "app-write-time",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: WS,
      maxApps: 5,
    }) as const;

  test("a Free workspace is refused from the live plan, not the caller's snapshot", async () => {
    const db = createMigratedTestD1();

    await expect(
      createReviewBotsStore(db).createApp({ ...input(), mode: "saas" }),
    ).rejects.toBeInstanceOf(AppPlanRefusedError);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get()).toEqual({ n: 0 });
  });

  test("a Pro cap lowered after the start verdict refuses at the live number", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-owned", { workspaceId: WS });
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.pro_app_limit', '1', ?, 'fixture')`,
      )
      .run(NOW);

    // The caller's start-time snapshot says five; the live cap is one.
    await expect(
      createReviewBotsStore(db).createApp({ ...input(), mode: "saas" }),
    ).rejects.toMatchObject({ name: "AppCountExceededError", limit: 1 });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get()).toEqual({ n: 1 });
  });

  test("a paid workspace under its live cap lands", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");

    expect((await createReviewBotsStore(db).createApp({ ...input(), mode: "saas" })).id).toBe(
      "app-write-time",
    );
  });

  test("a subscription with no catalogue plan row is capped at zero, never uncapped", async () => {
    const db = createMigratedTestD1();
    db.raw.prepare("PRAGMA foreign_keys = OFF").run();
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES (?1, 'ghost-plan', 'active', ?, ?)`,
      )
      .run(WS, NOW, NOW);

    await expect(
      createReviewBotsStore(db).createApp({ ...input(), mode: "saas" }),
    ).rejects.toMatchObject({ name: "AppCountExceededError", limit: 0 });
    expect(appCount(db)).toBe(0);
  });

  test("a catalogue plan with a NULL cap stays uncapped", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `INSERT INTO plans (id, name, included_members, apps_per_workspace, created_at)
         VALUES ('platinum', 'Platinum', 10, NULL, ?)`,
      )
      .run(NOW);
    seedSubscription(db, WS, "platinum");

    expect((await createReviewBotsStore(db).createApp({ ...input(), mode: "saas" })).id).toBe(
      "app-write-time",
    );
  });

  test("the write-time Pro cap is the entitlement's trusted parse, not a SQL CAST", async () => {
    // `1junk` is untrusted (the default 5) and `1e1` is ten; a CAST would read
    // both as 1 and let the write decision diverge from the entitlement.
    for (const stored of ["1junk", "1e1"]) {
      const probe = createMigratedTestD1();
      seedSubscription(probe, WS, "pro");
      probe.raw
        .prepare(
          `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
           VALUES (?1, ?2, ?, 'fixture')`,
        )
        .run(PRO_APP_LIMIT_KEY, stored, NOW);
      const trusted = (await getProAppLimit(probe)).value;
      expect(trusted).toBe(stored === "1junk" ? 5 : 10);

      for (const count of [trusted - 1, trusted]) {
        const db = createMigratedTestD1();
        seedSubscription(db, WS, "pro");
        db.raw
          .prepare(
            `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
             VALUES (?1, ?2, ?, 'fixture')`,
          )
          .run(PRO_APP_LIMIT_KEY, stored, NOW);
        for (let at = 0; at < count; at += 1) {
          seedScopedBot(db, `app-seed-${at}`, { workspaceId: WS });
        }
        const verdict = await checkEntitlement({
          db,
          mode: "saas",
          workspaceId: WS,
          kind: "app-count",
          liveAppCount: async () => appCount(db),
        });
        expect(verdict.ok).toBe(count < trusted);

        const id = `app-${stored}-${count}`;
        const write = createReviewBotsStore(db).createApp({
          ...input(),
          id,
          githubAppId: 5400 + count,
          mode: "saas",
          maxApps: 99,
        });
        if (verdict.ok) {
          expect((await write).id).toBe(id);
        } else {
          await expect(write).rejects.toMatchObject({ name: "AppCountExceededError", limit: trusted });
        }
      }
    }
  });
});


/**
 * A D1 double that runs `afterFacts` once, immediately after the FIRST read of
 * the call returns — the facts row `setDefaultApp` opens with. Keyed on
 * statement order, never on SQL text: a renamed alias must not silently disarm
 * the race this test exists to create.
 */
function factsCapturingD1(db: TestD1, afterFacts: () => void): TestD1 {
  let captured = false;
  const intercept = (statement: D1StatementLike): D1StatementLike =>
    ({
      bind: (...values: unknown[]) => intercept(statement.bind(...values)),
      first: async <T>() => {
        const row = await statement.first<T>();
        if (!captured) {
          captured = true;
          afterFacts();
        }
        return row;
      },
      all: <T>() => statement.all<T>(),
      run: <T>() => statement.run<T>(),
    });
  return {
    raw: db.raw,
    prepare: (query: string) => intercept(db.prepare(query)),
    batch: (statements) => db.batch(statements),
  } as TestD1;
}

/**
 * A D1 double that runs `race` once, immediately before the first `batch()` —
 * the window between a resolver's pre-read and its guarded write — and `after`
 * once that batch has settled: a blocker that clears the moment the write is
 * refused, or a delete that lands right after the write commits.
 */
function racingD1(db: TestD1, race: () => void, after?: () => void): TestD1 {
  let raced = false;
  return {
    raw: db.raw,
    prepare: (query: string) => db.prepare(query),
    batch: async (statements) => {
      if (!raced) {
        raced = true;
        race();
      }
      const results = await db.batch(statements);
      if (after !== undefined) after();
      return results;
    },
  } as TestD1;
}

describe("the default-App write is guarded at mutation time (contract § 7.2)", () => {
  test("a Free downgrade between the pre-read and the UPDATE cannot be written", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });

    // Pro is what the pre-read sees; the downgrade lands before the batch runs.
    const raced = racingD1(db, () => {
      db.raw.prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = ?").run(WS);
    });

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "plan_default_app_fixed",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("self-hosted is never gated by a subscription row", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-own", { workspaceId: WS });

    expect(await setDefaultApp(db, { workspaceId: WS, appId: "app-own", mode: "self-hosted" })).toMatchObject({
      outcome: "ok",
    });
    expect(storedDefaultApp(db, WS)).toBe("app-own");
  });

  test("an App whose ownership and install relation both vanish before the batch cannot be written", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });
    seedWorkspace(db, "ws-other");
    seedScopedBot(db, "app-installed", { workspaceId: "ws-other" });
    installState(db, "app-installed", WS);

    // The pre-read sees both Apps; the App being written loses every relation.
    const raced = racingD1(db, () => {
      db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = 'app-own'").run();
      db.raw.prepare("DELETE FROM app_installations WHERE github_app_id = 'app-own' AND workspace_id = ?").run(WS);
    });

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "app_not_visible",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
    // The other App is untouched and still resolvable.
    expect((await resolveDefaultApp(db, WS, "saas")).app?.id).toBe("app-installed");
  });

  test("an unshare between the pre-read and the UPDATE is reported as official_app_not_shared", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, WS);

    const raced = racingD1(db, () => {
      db.raw.prepare("UPDATE github_apps SET scope = 'owned', shared_at = NULL WHERE id = 'app-own'").run();
    });

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "official_app_not_shared",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("an owner row that vanishes between the pre-read and the UPDATE is official_app_not_owned", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-owned", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    // The install relation keeps the App visible, so only ownership is gone.
    installState(db, "app-owned", WS);
    seedOfficialWorkspace(db, WS);

    const raced = racingD1(db, () => {
      db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = 'app-owned'").run();
    });

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-owned", mode: "saas" })).toEqual({
      outcome: "official_app_not_owned",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });

  test("a refusal keeps its reason when the blocker clears right after the batch", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS });

    // Free when the UPDATE runs, Pro again the moment the batch returns: the
    // reason was read inside that batch, so the restored plan cannot rewrite it.
    const raced = racingD1(
      db,
      () =>
        db.raw
          .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = ?")
          .run(WS),
      () =>
        db.raw
          .prepare("UPDATE workspace_subscriptions SET plan_id = 'pro' WHERE workspace_id = ?")
          .run(WS),
    );

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "plan_default_app_fixed",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
    expect(
      db.raw.query("SELECT plan_id FROM workspace_subscriptions WHERE workspace_id = ?").get(WS),
    ).toEqual({ plan_id: "pro" });
  });
});


describe("zero-change classification precedence (contract § 7.2)", () => {
  test("a simultaneous disappearance and unshare reports app_not_visible", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-own", { workspaceId: WS, scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, WS);

    const raced = racingD1(db, () => {
      db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = 'app-own'").run();
      db.raw.prepare("DELETE FROM app_installations WHERE github_app_id = 'app-own' AND workspace_id = ?").run(WS);
      db.raw.prepare("UPDATE github_apps SET scope = 'owned', shared_at = NULL WHERE id = 'app-own'").run();
    });

    expect(await setDefaultApp(raced, { workspaceId: WS, appId: "app-own", mode: "saas" })).toEqual({
      outcome: "app_not_visible",
    });
    expect(storedDefaultApp(db, WS)).toBeNull();
  });
});


/**
 * The resolved `github_apps` row carries `scope` / `shared_at`; `GithubAppRow`'s
 * declared shape omits the latter, so the assertions widen only at their site.
 */
type AppRowWithShare = GithubAppRow & { shared_at: string | null };

/**
 * A D1 double that intercepts the platform-row statement: it counts EVERY such
 * read and runs `afterCapture` once, immediately after the first row comes back
 * — i.e. after the platform App was read and before anything else can be read.
 */
function platformRowCapturingD1(
  db: TestD1,
  afterCapture: () => void,
): { handle: TestD1; reads: () => number } {
  type Prepared = ReturnType<TestD1["prepare"]>;
  let reads = 0;
  const intercept = (statement: Prepared): Prepared =>
    ({
      bind: (...values: unknown[]) => intercept(statement.bind(...values)),
      first: async <T>() => {
        const row = await statement.first<T>();
        reads += 1;
        if (reads === 1) afterCapture();
        return row;
      },
      all: <T>() => statement.all<T>(),
      run: <T>() => statement.run<T>(),
    }) as Prepared;
  const handle: TestD1 = {
    raw: db.raw,
    prepare(query: string) {
      const statement = db.prepare(query);
      return query.includes("JOIN workspaces w ON w.id = s.value") ? intercept(statement) : statement;
    },
    batch: (statements) => db.batch(statements),
  } as TestD1;
  return { handle, reads: () => reads };
}

/**
 * Move the platform App out from under a resolver that already read it. The
 * unshare case keeps the captured row LIVE, so nothing can pass merely because
 * a read came back empty — only the row's `scope` changed.
 *
 * - `unshare`: `scope = 'owned'`, the official default still names it.
 * - `retire`: the same unshare, then the official default moves to
 *   `replacementId` and the captured App is soft-deleted.
 */
function racePlatformApp(
  db: TestD1,
  race: "unshare" | "retire",
  capturedId: string,
  replacementId: string,
): void {
  db.raw
    .prepare("UPDATE github_apps SET scope = 'owned', shared_at = NULL WHERE id = ?")
    .run(capturedId);
  if (race === "retire") {
    db.raw
      .prepare("UPDATE workspaces SET default_app_id = ? WHERE id = 'ws-other'")
      .run(replacementId);
    db.raw.prepare("UPDATE github_apps SET deleted_at = ? WHERE id = ?").run(NOW, capturedId);
  }
}

describe("the platform App is read once per resolution (contract § 7.2)", () => {
  test("an unshare after the first platform read cannot split the two faces", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);

    const { handle, reads } = platformRowCapturingD1(db, () =>
      racePlatformApp(db, "unshare", "app-platform", "app-platform-b"),
    );

    const resolved = await resolveDefaultApp(handle, WS, "saas");

    // The App is still live; only its share went away, after the capture.
    expect(
      db.raw.query("SELECT scope, shared_at, deleted_at FROM github_apps WHERE id = 'app-platform'").get(),
    ).toEqual({ scope: "owned", shared_at: null, deleted_at: null });

    // One platform statement, and both faces describe the captured SHARED row.
    expect(reads()).toBe(1);
    expect(resolved.platform?.app.id).toBe("app-platform");
    expect(resolved.platform?.app.slug).toBe("mstar-inspector");
    expect(resolved.app?.id).toBe("app-platform");
    // The RESULT row is the captured shared snapshot, not the unshared row.
    expect(resolved.app as AppRowWithShare).toMatchObject({ scope: "shared", shared_at: NOW });
  });

  test("a default switch plus retire after the first platform read cannot split the two faces", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    seedScopedBot(db, "app-platform-b", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });

    const { handle, reads } = platformRowCapturingD1(db, () =>
      racePlatformApp(db, "retire", "app-platform", "app-platform-b"),
    );

    const resolved = await resolveDefaultApp(handle, WS, "saas");

    // The mutation landed, after the capture.
    expect(
      (db.raw.query("SELECT default_app_id AS id FROM workspaces WHERE id = 'ws-other'").get() as {
        id: string;
      }).id,
    ).toBe("app-platform-b");
    expect(
      db.raw.query("SELECT scope, shared_at, deleted_at FROM github_apps WHERE id = 'app-platform'").get(),
    ).toEqual({ scope: "owned", shared_at: null, deleted_at: NOW });

    expect(reads()).toBe(1);
    expect(resolved.platform?.app.id).toBe("app-platform");
    expect(resolved.platform?.app.slug).toBe("mstar-inspector");
    expect(resolved.app?.id).toBe("app-platform");
    expect(resolved.app as AppRowWithShare).toMatchObject({ scope: "shared", shared_at: NOW });
  });

  test("resolvePlatformApp maps the captured row and reads the platform statement once", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    seedScopedBot(db, "app-platform-b", { workspaceId: "ws-other", scope: "shared", sharedAt: NOW });

    const { handle, reads } = platformRowCapturingD1(db, () =>
      racePlatformApp(db, "retire", "app-platform", "app-platform-b"),
    );

    expect(await resolvePlatformApp(handle)).toEqual({
      id: "app-platform",
      githubAppId: githubAppIdOf(db, "app-platform"),
      slug: "mstar-inspector",
      name: "app-platform",
    });
    expect(reads()).toBe(1);
  });
});

describe("delete guard: a workspace keeps one App, the official default stays", () => {
  test("the last visible App of its owning workspace is refused last_app, with zero writes", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-only", { workspaceId: WS });
    seedTargetIn(db, "app-only", WS);

    expect(await createReviewBotsStore(db).softDeleteApp("app-only")).toEqual({ outcome: "last_app" });
    expect(db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-only'").get()).toEqual({
      deleted_at: null,
    });
    expect(
      db.raw.query("SELECT deleted_at FROM review_bots WHERE id = 'app-only'").get(),
    ).toEqual({ deleted_at: null });
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE deleted_at IS NULL").get() as { n: number }).n,
    ).toBe(1);
  });

  test("an App a workspace only INSTALLS is refused too, even though another App owns it", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-other");
    seedWorkspace(db, "ws-installer");
    seedScopedBot(db, "app-installed", { workspaceId: "ws-other" });
    seedScopedBot(db, "app-owner-second", { workspaceId: "ws-other" });
    installState(db, "app-installed", "ws-installer");

    expect(await createReviewBotsStore(db).softDeleteApp("app-installed")).toEqual({ outcome: "last_app" });
    expect(
      db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-installed'").get(),
    ).toEqual({ deleted_at: null });
  });

  test("an installed-only holder with a second INSTALLED App does not veto the delete", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-owner");
    seedWorkspace(db, "ws-installer");
    seedScopedBot(db, "app-a", { workspaceId: "ws-owner" });
    seedScopedBot(db, "app-b", { workspaceId: "ws-owner" });
    // The installer owns neither App; its second visible App is an install.
    installState(db, "app-a", "ws-installer");
    installState(db, "app-b", "ws-installer");

    expect(await createReviewBotsStore(db).softDeleteApp("app-a")).toEqual({ outcome: "deleted" });
    expect(
      db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-a'").get(),
    ).not.toEqual({ deleted_at: null });
  });

  test("a last-App refusal keeps its reason when the second App returns after the batch", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-kept", { workspaceId: WS });
    seedScopedBot(db, "app-returning", { workspaceId: WS });

    // The second App is gone when the batch runs (so `app-kept` is the last
    // visible one) and back as soon as it returns.
    const raced = racingD1(
      db,
      () =>
        db.raw
          .prepare("UPDATE github_apps SET deleted_at = '2026-01-01 00:00:00' WHERE id = 'app-returning'")
          .run(),
      () => db.raw.prepare("UPDATE github_apps SET deleted_at = NULL WHERE id = 'app-returning'").run(),
    );

    expect(await createReviewBotsStore(raced).softDeleteApp("app-kept")).toEqual({ outcome: "last_app" });
    expect(db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-kept'").get()).toEqual({
      deleted_at: null,
    });
  });

  test("the official workspace's stored default is refused official_default_app", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-official");
    seedScopedBot(db, "app-official", { workspaceId: "ws-official", scope: "shared", sharedAt: NOW });
    seedScopedBot(db, "app-other", { workspaceId: "ws-official" });
    seedOfficialWorkspace(db, "ws-official");
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-official' WHERE id = 'ws-official'").run();

    expect(await createReviewBotsStore(db).softDeleteApp("app-official")).toEqual({
      outcome: "official_default_app",
    });
    expect(db.raw.query("SELECT deleted_at FROM github_apps WHERE id = 'app-official'").get()).toEqual({
      deleted_at: null,
    });
    expect(await resolvePlatformApp(db)).not.toBeNull();
  });

  test("a normal delete clears the stored default and cascades bot + targets in the same batch", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-doomed", { workspaceId: WS });
    seedScopedBot(db, "app-kept", { workspaceId: WS });
    seedTargetIn(db, "app-doomed", WS);
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-doomed' WHERE id = ?").run(WS);

    expect(await createReviewBotsStore(db).softDeleteApp("app-doomed")).toEqual({ outcome: "deleted" });
    expect(storedDefaultApp(db, WS)).toBeNull();
    expect(
      db.raw.query("SELECT deleted_at FROM review_bots WHERE id = 'app-doomed'").get(),
    ).not.toEqual({ deleted_at: null });
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE deleted_at IS NULL").get() as { n: number }).n,
    ).toBe(0);
  });

  test("unsharing the official default is refused official_default_app and audits nothing", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-official");
    seedScopedBot(db, "app-official", { workspaceId: "ws-official", scope: "shared", sharedAt: NOW });
    seedScopedBot(db, "app-plain", { workspaceId: "ws-official", scope: "shared", sharedAt: NOW });
    seedOfficialWorkspace(db, "ws-official");
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-official' WHERE id = 'ws-official'").run();

    expect(
      await setAppScope(db, {
        appId: "app-official",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
      }),
    ).toEqual({ outcome: "official_default_app" });
    expect(
      db.raw.query("SELECT scope FROM github_apps WHERE id = 'app-official'").get(),
    ).toEqual({ scope: "shared" });
    expect(scopeAudits(db)).toEqual([]);

    // Any other App still unshares, with its audit row.
    expect(
      await setAppScope(db, {
        appId: "app-plain",
        scope: "owned",
        confirm: true,
        actor: "operator",
        now: LATER,
      }),
    ).toEqual({ outcome: "ok", scope: "owned", sharedAt: null });
    expect(db.raw.query("SELECT scope FROM github_apps WHERE id = 'app-plain'").get()).toEqual({
      scope: "owned",
    });
    expect(scopeAudits(db).map((audit) => audit.target_id)).toEqual(["app-plain"]);
  });

  test("the target cascade does not ride on the bot update: an App with no bot row still deletes its targets", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-nobot", { workspaceId: WS });
    seedScopedBot(db, "app-keeper", { workspaceId: WS });
    seedTargetIn(db, "app-nobot", WS);
    // No bot row at all: the `changes()`-gated cascade would skip the targets.
    db.raw.prepare("DELETE FROM review_bots WHERE id = 'app-nobot'").run();

    expect(await createReviewBotsStore(db).softDeleteApp("app-nobot")).toEqual({ outcome: "deleted" });
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE app_id = 'app-nobot' AND deleted_at IS NULL").get() as {
        n: number;
      }).n,
    ).toBe(0);
  });

  test("repeating a delete an earlier request already committed writes nothing", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-earlier", { workspaceId: WS });
    seedScopedBot(db, "app-keeper", { workspaceId: WS });
    seedTargetIn(db, "app-earlier", WS);
    // The App was stamped and its bot, target and workspace default were left
    // behind by something that is not this batch (the batch is atomic).
    db.raw.prepare("UPDATE github_apps SET deleted_at = '2026-01-01 00:00:00' WHERE id = 'app-earlier'").run();
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-earlier' WHERE id = ?").run(WS);

    const before = totalChanges(db);
    expect(await createReviewBotsStore(db).softDeleteApp("app-earlier")).toEqual({ outcome: "not_found" });
    // Not one row moves: a repeat delete is no cleanup pass.
    expect(totalChanges(db)).toBe(before);
    expect(
      db.raw.query("SELECT deleted_at FROM review_bots WHERE id = 'app-earlier'").get(),
    ).toEqual({ deleted_at: null });
    expect(
      db.raw.query("SELECT deleted_at FROM review_targets WHERE app_id = 'app-earlier'").get(),
    ).toEqual({ deleted_at: null });
    expect(storedDefaultApp(db, WS)).toBe("app-earlier");
    // The keeper and its own rows are untouched.
    expect(db.raw.query("SELECT deleted_at FROM review_bots WHERE id = 'app-keeper'").get()).toEqual({
      deleted_at: null,
    });
  });

  test("an unknown or already-deleted App answers not_found", async () => {
    const db = createMigratedTestD1();
    seedScopedBot(db, "app-gone", { workspaceId: WS, deleted: true });
    const store = createReviewBotsStore(db);

    expect(await store.softDeleteApp("no-such-app")).toEqual({ outcome: "not_found" });
    expect(await store.softDeleteApp("app-gone")).toEqual({ outcome: "not_found" });
  });
});

describe("the add-repository gate reads only what it needs (F5)", () => {
  /**
   * A D1 double that fails when the verdict prepares more statements than
   * `allowed`. The guarantee is the read SET — the plan facts, then at most the
   * one platform row — so it is keyed on statement position, not SQL text: a
   * renamed join must not disarm it, and an added visible-App-set read trips it.
   */
  function readsAtMost(db: TestD1, allowed: number): TestD1 {
    let prepared = 0;
    // A row shaped like `github_apps` is the visible App set (or a full App
    // read): the verdict's allowed reads return plan and platform-link rows.
    const rejectAppRows = (rows: unknown[]): void => {
      for (const row of rows) {
        if (typeof row === "object" && row !== null && "github_app_id" in row) {
          throw new Error("the verdict read App rows, not just the platform link");
        }
      }
    };
    const guard = (statement: D1StatementLike): D1StatementLike => ({
      bind: (...values: unknown[]) => guard(statement.bind(...values)),
      first: async <T>() => {
        const row = await statement.first<T>();
        if (row !== null) rejectAppRows([row]);
        return row;
      },
      all: async <T>() => {
        const result = await statement.all<T>();
        rejectAppRows(result.results);
        return result;
      },
      run: <T>() => statement.run<T>(),
    });
    return {
      raw: db.raw,
      prepare(query: string) {
        prepared += 1;
        if (prepared > allowed) {
          throw new Error(`the verdict prepared read ${prepared}; at most ${allowed} are allowed`);
        }
        return guard(db.prepare(query));
      },
      batch: (statements: Parameters<TestD1["batch"]>[0]) => db.batch(statements),
    } as unknown as TestD1;
  }

  test("a paid workspace's verdict never touches the visible App set", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WS, "pro");
    seedScopedBot(db, "app-visible", { workspaceId: WS });

    // Two reads: the subscription, then the operator's Pro cap.
    expect(await resolveAddRepositoryApp(readsAtMost(db, 2), WS, "saas", "app-anything")).toEqual({ ok: true });
  });

  test("a free workspace's verdict asks only the platform row", async () => {
    const db = createMigratedTestD1();
    seedPlatformApp(db);
    // Three reads: the absent subscription, the seeded Free plan, the platform row.
    const gate = () => readsAtMost(db, 3);

    expect(await resolveAddRepositoryApp(gate(), WS, "saas", "app-platform")).toEqual({
      ok: false,
      reason: "platform_app_not_installed",
    });

    installState(db, "app-platform", WS);
    expect(await resolveAddRepositoryApp(gate(), WS, "saas", "app-platform")).toEqual({ ok: true });
    expect(await resolveAddRepositoryApp(gate(), WS, "saas", "app-other")).toEqual({
      ok: false,
      reason: "platform_app_required",
    });
  });
});

describe("client credentials (migration 0130)", () => {
  const KEY_32 = btoa("c".repeat(32));
  const secretAad = (appId: string) => `github_apps.client_secret_enc:${appId}`;

  /** The guarded write re-checks a live owner/admin membership, so the actor needs one. */
  function seedManager(db: TestD1, login: string, role: "owner" | "admin" | "member" = "owner"): void {
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO users (id, github_login, role, created_at, invited_by)
         VALUES (?, ?, 'member', '2026-01-01T00:00:00.000Z', NULL)`,
      )
      .run(`user-${login}`, login);
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at)
         VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(WS, `user-${login}`, role);
  }

  async function createWithCredentials(
    db: TestD1,
    id: string,
    githubAppId: number,
    secret: string,
  ): Promise<{ clientId: string; clientSecretEnc: string }> {
    seedManager(db, "acme");
    const credentials = {
      clientId: `Iv1.${id}`,
      clientSecretEnc: await createSecretbox(KEY_32).encryptSecret(secret, secretAad(id)),
    };
    await createReviewBotsStore(db).createApp({
      id,
      githubAppId,
      githubSlug: null,
      name: id,
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: WS,
      maxApps: null,
      ...credentials,
    });
    return credentials;
  }

  test("the stored secret round-trips through its App's AAD and the column holds no plaintext", async () => {
    const db = createMigratedTestD1();
    const secret = "s3cr3t-plaintext-value";
    const credentials = await createWithCredentials(db, "app-cred", 6001, secret);

    const row = await createReviewBotsStore(db).getAppById("app-cred");
    expect(row?.client_id).toBe("Iv1.app-cred");
    expect(row?.client_secret_enc).toBe(credentials.clientSecretEnc);
    expect(row?.client_secret_enc).not.toContain(secret);
    expect(await createSecretbox(KEY_32).decryptSecret(row!.client_secret_enc!, secretAad("app-cred"))).toBe(
      secret,
    );
  });

  test("a second set replaces the secret and never overwrites the stored client_id", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await createWithCredentials(db, "app-cred", 6002, "first-secret");

    const rotated = await createSecretbox(KEY_32).encryptSecret("second-secret", secretAad("app-cred"));
    expect(
      await store.setAppClientCredentials(
        "app-cred",
        WS,
        { clientId: "Iv1.other-client", clientSecretEnc: rotated },
        "acme",
      ),
    ).toBe("set");

    const row = await store.getAppById("app-cred");
    expect(row?.client_id).toBe("Iv1.app-cred");
    expect(await createSecretbox(KEY_32).decryptSecret(row!.client_secret_enc!, secretAad("app-cred"))).toBe(
      "second-secret",
    );
  });

  test("a null client_id fills the gap on set, and only then", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await createWithCredentials(db, "app-cred", 6003, "first-secret");
    // An App that predates the credential columns reads NULL.
    db.raw.prepare(`UPDATE github_apps SET client_id = NULL WHERE id = 'app-cred'`).run();

    const enc = await createSecretbox(KEY_32).encryptSecret("filled-secret", secretAad("app-cred"));
    expect(await store.setAppClientCredentials("app-cred", WS, { clientId: "Iv1.filled", clientSecretEnc: enc }, "acme")).toBe(
      "set",
    );
    expect((await store.getAppById("app-cred"))?.client_id).toBe("Iv1.filled");
  });

  test("another App's AAD cannot decrypt the stored value (fail closed)", async () => {
    const db = createMigratedTestD1();
    const credentials = await createWithCredentials(db, "app-cred", 6004, "app-own-secret");

    await expect(
      createSecretbox(KEY_32).decryptSecret(credentials.clientSecretEnc, secretAad("app-other")),
    ).rejects.toThrow(/decrypt failed/);
  });

  test("the creator rule is case-insensitive, and anyone else is not_creator with the row untouched", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    const before = await createWithCredentials(db, "app-cred", 6005, "first-secret");
    const authorized = await createSecretbox(KEY_32).encryptSecret("hijacked", secretAad("app-cred"));
    const unauthorized = await createSecretbox(KEY_32).encryptSecret("mallory-secret", secretAad("app-cred"));

    expect(
      await store.setAppClientCredentials("app-cred", WS, { clientId: null, clientSecretEnc: authorized }, "ACME"),
    ).toBe("set");
    const snapshot = await store.getAppById("app-cred");

    // A refused write submits DIFFERENT values, so any write landing before the
    // refusal shows up as a changed column rather than matching the snapshot.
    expect(
      await store.setAppClientCredentials(
        "app-cred",
        WS,
        { clientId: "Iv1.mallory-client", clientSecretEnc: unauthorized },
        "mallory",
      ),
    ).toBe("not_creator");
    const row = await store.getAppById("app-cred");
    expect(row?.client_secret_enc).toBe(snapshot!.client_secret_enc);
    expect(row?.client_id).toBe(snapshot!.client_id);
    expect(row?.updated_at).toBe(snapshot!.updated_at);
    expect(row?.client_secret_enc).not.toBe(before.clientSecretEnc);
    expect(await createSecretbox(KEY_32).decryptSecret(row!.client_secret_enc!, secretAad("app-cred"))).toBe(
      "hijacked",
    );
  });

  test("an absent or soft-deleted App is unknown_app and writes nothing", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    const enc = await createSecretbox(KEY_32).encryptSecret("x", secretAad("app-gone"));
    const unauthorized = await createSecretbox(KEY_32).encryptSecret("mallory-secret", secretAad("app-gone"));

    expect(await store.setAppClientCredentials("app-never", WS, { clientId: null, clientSecretEnc: enc }, "acme")).toBe(
      "unknown_app",
    );

    await createWithCredentials(db, "app-gone", 6006, "first-secret");
    db.raw.prepare(`UPDATE github_apps SET deleted_at = datetime('now') WHERE id = 'app-gone'`).run();
    const snapshot = db.raw
      .prepare(`SELECT client_id, client_secret_enc, updated_at FROM github_apps WHERE id = 'app-gone'`)
      .get() as { client_id: string | null; client_secret_enc: string | null; updated_at: string };

    expect(
      await store.setAppClientCredentials(
        "app-gone",
        WS,
        { clientId: "Iv1.mallory-client", clientSecretEnc: unauthorized },
        "acme",
      ),
    ).toBe("unknown_app");
    expect(
      db.raw.prepare(`SELECT client_id, client_secret_enc, updated_at FROM github_apps WHERE id = 'app-gone'`).get(),
    ).toEqual(snapshot);
  });

  test("a manager role revoked before the write is not_manager and writes nothing", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await createWithCredentials(db, "app-cred", 6008, "first-secret");
    const snapshot = await store.getAppById("app-cred");
    const rotated = await createSecretbox(KEY_32).encryptSecret("late-secret", secretAad("app-cred"));

    // The route checked while this viewer was an admin; the demotion lands
    // before the guarded UPDATE, which is the window the guard exists for.
    db.raw.prepare(`UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND user_id = 'user-acme'`).run(WS);

    expect(
      await store.setAppClientCredentials(
        "app-cred",
        WS,
        { clientId: "Iv1.late-client", clientSecretEnc: rotated },
        "acme",
      ),
    ).toBe("not_manager");

    const row = await store.getAppById("app-cred");
    expect(row?.client_id).toBe(snapshot!.client_id);
    expect(row?.client_secret_enc).toBe(snapshot!.client_secret_enc);
    expect(row?.updated_at).toBe(snapshot!.updated_at);
    expect(await createSecretbox(KEY_32).decryptSecret(row!.client_secret_enc!, secretAad("app-cred"))).toBe(
      "first-secret",
    );
  });

  test("no membership row at all is not_manager, and an admin membership is admitted", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await createWithCredentials(db, "app-cred", 6009, "first-secret");
    const enc = await createSecretbox(KEY_32).encryptSecret("admin-secret", secretAad("app-cred"));

    db.raw.prepare(`DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = 'user-acme'`).run(WS);
    expect(await store.setAppClientCredentials("app-cred", WS, { clientId: null, clientSecretEnc: enc }, "acme")).toBe(
      "not_manager",
    );

    seedManager(db, "acme", "admin");
    expect(await store.setAppClientCredentials("app-cred", WS, { clientId: null, clientSecretEnc: enc }, "acme")).toBe(
      "set",
    );
    // The membership is per-workspace: another workspace's owner is not this one's.
    db.raw.prepare(`INSERT OR IGNORE INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', '2026-01-01T00:00:00.000Z')`).run();
    db.raw.prepare(`UPDATE workspace_members SET workspace_id = 'ws-other' WHERE user_id = 'user-acme'`).run();
    expect(await store.setAppClientCredentials("app-cred", WS, { clientId: null, clientSecretEnc: enc }, "acme")).toBe(
      "not_manager",
    );
  });

  test("a non-owning workspace is not_owner_workspace even for the creator manager", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await createWithCredentials(db, "app-cred", 6010, "first-secret");
    const snapshot = await store.getAppById("app-cred");
    const rotated = await createSecretbox(KEY_32).encryptSecret("other-ws", secretAad("app-cred"));

    // The same login, an owner of ANOTHER workspace that merely reaches the App.
    seedWorkspace(db, "ws-consumer");
    seedManager(db, "acme");
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at)
         VALUES ('ws-consumer', 'user-acme', 'owner', '2026-01-01T00:00:00.000Z')`,
      )
      .run();

    expect(
      await store.setAppClientCredentials(
        "app-cred",
        "ws-consumer",
        { clientId: "Iv1.consumer", clientSecretEnc: rotated },
        "acme",
      ),
    ).toBe("not_owner_workspace");

    const row = await store.getAppById("app-cred");
    expect(row?.client_id).toBe(snapshot!.client_id);
    expect(row?.client_secret_enc).toBe(snapshot!.client_secret_enc);
    expect(row?.updated_at).toBe(snapshot!.updated_at);
  });

  test("the row's client_secret_enc is the one configured-state source, before and after a set", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await createWithCredentials(db, "app-cred", 6007, "first-secret");
    db.raw.prepare(`UPDATE github_apps SET client_secret_enc = NULL WHERE id = 'app-cred'`).run();

    expect((await store.getAppById("app-cred"))?.client_secret_enc).toBeNull();
    const enc = await createSecretbox(KEY_32).encryptSecret("later", secretAad("app-cred"));
    await store.setAppClientCredentials("app-cred", WS, { clientId: null, clientSecretEnc: enc }, "acme");
    expect((await store.getAppById("app-cred"))?.client_secret_enc).not.toBeNull();
    expect(await store.getAppById("app-never")).toBeNull();
  });
});

describe("repo claims (migration 0131)", () => {
  const OWNER = "ws-owner";
  const OTHER = "ws-other";
  const INSTALL = 901;

  function repoClaimsWorld(): { db: TestD1; store: ReturnType<typeof createReviewBotsStore>; actor: string } {
    const db = createMigratedTestD1();
    seedWorkspace(db, OWNER);
    seedWorkspace(db, OTHER);
    seedScopedBot(db, "app-repo", { workspaceId: OWNER, scope: "shared" });
    // The owner's state and chain, exactly as `createApp` writes them: the
    // claim batch copies this chain for a new claiming workspace.
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-repo', '${OWNER}', '2026-01-01T00:00:00.000Z');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-repo', '${OWNER}', 1, 'app-repo');`,
    );
    seedInstallation(db, "app-repo", INSTALL);
    return {
      db,
      store: createReviewBotsStore(db),
      actor: seedWorkspaceMember(db, OWNER, "repo-manager", "owner"),
    };
  }

  const ref = (repoId: number) => ({ repoId, owner: "acme", name: `repo-${repoId}` });

  type ClaimRow = {
    repo_id: number;
    workspace_id: string;
    repo_owner: string;
    repo_name: string;
    claimed_at: string;
  };

  const claimRows = (db: TestD1): ClaimRow[] =>
    db.raw
      .query(
        `SELECT repo_id, workspace_id, repo_owner, repo_name, claimed_at
           FROM installation_repo_claims WHERE app_id = 'app-repo' ORDER BY repo_id`,
      )
      .all() as ClaimRow[];

  const chainRows = (db: TestD1, workspaceId: string): Array<{ position: number; bot_id: string }> =>
    db.raw
      .query("SELECT position, bot_id FROM app_install_bots WHERE workspace_id = ? ORDER BY position")
      .all(workspaceId) as Array<{ position: number; bot_id: string }>;

  test("claims every candidate for the workspace, and one repo has one owner", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const stamp = await store.currentTimestamp();

    const result = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11), ref(12)],
      stamp,
    });

    expect(result).toEqual({ claimed: [ref(11), ref(12)], skipped: [], refused: null });
    expect(claimRows(db)).toEqual([
      { repo_id: 11, workspace_id: OWNER, repo_owner: "acme", repo_name: "repo-11", claimed_at: stamp },
      { repo_id: 12, workspace_id: OWNER, repo_owner: "acme", repo_name: "repo-12", claimed_at: stamp },
    ]);
  });

  test("two workspaces claim disjoint sets; a third sees the owner named and its row unchanged", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const otherActor = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    const stamp = await store.currentTimestamp();

    const first = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11), ref(12)],
      stamp,
    });
    expect(first.claimed).toEqual([ref(11), ref(12)]);
    const ownerRows = claimRows(db);

    const second = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OTHER,
      actorUserId: otherActor,
      repos: [ref(13)],
      stamp,
    });
    expect(second).toEqual({ claimed: [ref(13)], skipped: [], refused: null });

    // A later batch that collides on 11 claims only its own repository and
    // reports the owner of the rest — never taking the row.
    const third = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OTHER,
      actorUserId: otherActor,
      repos: [ref(11), ref(14)],
      stamp,
    });
    expect(third.claimed).toEqual([ref(14)]);
    expect(third.skipped).toEqual([{ ...ref(11), workspaceId: OWNER, workspaceName: OWNER }]);
    expect(third.refused).toBeNull();

    // The first workspace's rows are byte-for-byte what they were.
    expect(claimRows(db).slice(0, 2)).toEqual(ownerRows);
  });

  test("a same-workspace replay is idempotent and reads back as claimed", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const stamp = await store.currentTimestamp();

    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11)],
      stamp,
    });
    const rows = claimRows(db);

    const replay = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11)],
      stamp,
    });
    expect(replay).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
    expect(claimRows(db)).toEqual(rows);
  });

  test("two claims create the install state and the owner's chain once, and bound_workspace_id is never written", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const stamp = await store.currentTimestamp();
    const otherActor = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    const bindings = (): unknown =>
      db.raw.query("SELECT installation_id, bound_workspace_id FROM github_app_installations").all();
    const statesFor = (): unknown =>
      db.raw.query("SELECT github_app_id, workspace_id FROM app_installations WHERE workspace_id = ?").all(OTHER);
    const chainFor = (): unknown =>
      db.raw.query("SELECT position, bot_id FROM app_install_bots WHERE workspace_id = ? ORDER BY position").all(OTHER);

    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OTHER,
        actorUserId: otherActor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
    expect(statesFor()).toEqual([{ github_app_id: "app-repo", workspace_id: OTHER }]);
    expect(chainFor()).toEqual([{ position: 1, bot_id: "app-repo" }]);

    // Mutate the copied chain away from the owner's shape: a second claim that
    // re-copied or replaced it would erase this row, and a duplicated chain
    // copy would add the owner's position 1 back beside it.
    db.raw.query("DELETE FROM app_install_bots WHERE github_app_id = 'app-repo' AND workspace_id = ?").run(OTHER);
    db.raw
      .query(
        `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-repo', ?, 7, 'app-repo')`,
      )
      .run(OTHER);
    const chain = chainFor();

    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OTHER,
        actorUserId: otherActor,
        repos: [ref(12)],
        stamp,
      }),
    ).toEqual({ claimed: [ref(12)], skipped: [], refused: null });

    expect(statesFor()).toEqual([{ github_app_id: "app-repo", workspace_id: OTHER }]);
    expect(chainFor()).toEqual(chain);
    expect(chainRows(db, OTHER)).toEqual([{ position: 7, bot_id: "app-repo" }]);
    expect(claimRows(db).filter((row) => row.workspace_id === OTHER)).toHaveLength(2);

    // The legacy binding is a different claim surface; this path never touches it.
    expect(bindings()).toEqual([{ installation_id: INSTALL, bound_workspace_id: null }]);
    expect(actor).not.toBeNull();
  });

  test("a guard refusal never reports a pre-existing claim as claimed", async () => {
    // Demotion between the callback's check and the batch: the insert's guard
    // admits nothing, so the row already on file is not this batch's result.
    const demoted = repoClaimsWorld();
    const stamp = await demoted.store.currentTimestamp();
    await demoted.store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: demoted.actor,
      repos: [ref(11)],
      stamp,
    });
    const before = claimRows(demoted.db);
    demoted.db.raw.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ?", [OWNER]);

    expect(
      await demoted.store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: demoted.actor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "workspace_gone" });
    expect(claimRows(demoted.db)).toEqual(before);

    // A live legacy binding landing between POST and callback: the guard names
    // it, so the callback answers the CONFLICT (409) instead of a permission
    // denial — and the pre-existing claim still reads back untouched.
    const bound = repoClaimsWorld();
    const boundStamp = await bound.store.currentTimestamp();
    const otherActor = seedWorkspaceMember(bound.db, OTHER, "other-manager", "admin");
    await bound.store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OTHER,
      actorUserId: otherActor,
      repos: [ref(21)],
      stamp: boundStamp,
    });
    const ownerRows = claimRows(bound.db);
    claimRow(bound.db, "app-repo", INSTALL, OWNER);

    expect(
      await bound.store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OTHER,
        actorUserId: otherActor,
        repos: [ref(21)],
        stamp: boundStamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "legacy_bound" });
    expect(claimRows(bound.db)).toEqual(ownerRows);
  });

  test("a same-installation replay is a byte-identical no-op; a move rewrites the row with the new actor", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const stamp = await store.currentTimestamp();
    const laterActor = seedWorkspaceMember(db, OWNER, "later-manager", "admin");
    seedInstallation(db, "app-repo", INSTALL + 1);
    const row = (): unknown =>
      db.raw.query("SELECT * FROM installation_repo_claims WHERE app_id = 'app-repo' AND repo_id = 11").get();

    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11)],
      stamp,
    });
    const first = row();

    // Same installation, another actor and another instant: nothing may change.
    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: laterActor,
        repos: [ref(11)],
        stamp: "2027-01-01T00:00:00.000Z",
      }),
    ).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
    expect(row()).toEqual(first);

    // The repository moves to the other installation: same row, new attributes.
    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL + 1,
        workspaceId: OWNER,
        actorUserId: laterActor,
        repos: [ref(11)],
        stamp: "2027-01-01T00:00:00.000Z",
      }),
    ).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
    expect(row()).toMatchObject({
      repo_id: 11,
      installation_id: INSTALL + 1,
      workspace_id: OWNER,
      claimed_by: laterActor,
      claimed_at: "2027-01-01T00:00:00.000Z",
    });
    expect(db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims").get()).toEqual({ n: 1 });
  });

  test("a repository moved to another installation keeps one row and names it", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const stamp = await store.currentTimestamp();
    seedInstallation(db, "app-repo", INSTALL + 1);

    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11)],
      stamp,
    });
    const moved = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL + 1,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11)],
      stamp,
    });

    expect(moved).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
    expect(db.raw.query("SELECT repo_id, installation_id, workspace_id FROM installation_repo_claims").all()).toEqual([
      { repo_id: 11, installation_id: INSTALL + 1, workspace_id: OWNER },
    ]);
    // Re-pointing the same workspace's row never takes another workspace's row:
    // that case is the conflict path above, which leaves the owner untouched.
    expect(await store.listRepoClaims("app-repo", INSTALL)).toEqual([]);
    expect(await store.listRepoClaims("app-repo", INSTALL + 1)).toHaveLength(1);
  });

  test("a live legacy-bound installation refuses repo claims; a retired binding's workspace does not", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const otherActor = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    // The binding belongs to a workspace that neither owns nor claims the App,
    // so retiring it can only retire the BINDING — the App's claimability and
    // the D9 unclaimed verdict must stay separable.
    const HOLDER = "ws-binding-holder";
    seedWorkspace(db, HOLDER);
    const stamp = await store.currentTimestamp();
    claimRow(db, "app-repo", INSTALL, HOLDER);

    const refused = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OTHER,
      actorUserId: otherActor,
      repos: [ref(11)],
      stamp,
    });
    expect(refused).toEqual({ claimed: [], skipped: [], refused: "legacy_bound" });
    expect(claimRows(db)).toEqual([]);

    // The binding's workspace is retired: the installation reads as unclaimed.
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?", [HOLDER]);
    const admitted = await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OTHER,
      actorUserId: otherActor,
      repos: [ref(11)],
      stamp,
    });
    expect(admitted).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
    expect(actor).not.toBeNull();
  });

  test("a shared App's owner workspace retiring mid-flow writes zero rows on all three surfaces", async () => {
    // The callback read the App as claimable while its owner was live; the
    // owner retires before the batch. The literal `scope = 'shared'` reading
    // would still admit this write — the canonical claimability rule (a LIVE
    // owner association) is what refuses it, on the claim rows, the install
    // state and the copied chain alike.
    const { db, store } = repoClaimsWorld();
    const otherActor = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    const stamp = await store.currentTimestamp();
    const surfaces = (): string =>
      JSON.stringify({
        claims: claimRows(db),
        states: db.raw.query("SELECT github_app_id, workspace_id FROM app_installations ORDER BY 1, 2").all(),
        chain: db.raw
          .query("SELECT github_app_id, workspace_id, position, bot_id FROM app_install_bots ORDER BY 1, 2, 3")
          .all(),
      });
    const before = surfaces();
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?", [OWNER]);
    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OTHER,
        actorUserId: otherActor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "workspace_gone" });
    expect(surfaces()).toBe(before);
  });

  test("a retired workspace or a demoted manager writes zero rows", async () => {
    const retired = repoClaimsWorld();
    const stamp = await retired.store.currentTimestamp();
    retired.db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?", [OWNER]);
    expect(
      await retired.store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: retired.actor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "workspace_gone" });
    expect(claimRows(retired.db)).toEqual([]);

    const demoted = repoClaimsWorld();
    demoted.db.raw.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ?", [OWNER]);
    expect(
      await demoted.store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: demoted.actor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "workspace_gone" });
    expect(claimRows(demoted.db)).toEqual([]);
  });

  test("an empty candidate list writes nothing and is not a refusal", async () => {
    const { db, store, actor } = repoClaimsWorld();
    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: actor,
        repos: [],
        stamp: await store.currentTimestamp(),
      }),
    ).toEqual({ claimed: [], skipped: [], refused: null });
    expect(claimRows(db)).toEqual([]);
    // The fixture's owner state is the only one; an empty batch creates nothing.
    expect(db.raw.query("SELECT workspace_id FROM app_installations").all()).toEqual([{ workspace_id: OWNER }]);
  });

  test("a repo-only claim loses its install state when reconcile retires the installation", async () => {
    // The claim batch creates the consumer's install state and chain. Once a
    // reconcile no longer sees the installation, the claim keeps no live
    // installation to vouch for that state: it is an orphan and sweeps with its
    // chain. The claim row and its workspace stay; the App's own workspace keeps
    // the state `createApp` wrote.
    const { db, store } = repoClaimsWorld();
    const consumer = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    const stamp = await store.currentTimestamp();
    // OTHER owns nothing here: its install state and chain exist only because
    // the claim batch created them (no App ownership, no bound installation).
    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OTHER,
      actorUserId: consumer,
      repos: [ref(11)],
      stamp,
    });
    expect(chainRows(db, OTHER)).toEqual([{ position: 1, bot_id: "app-repo" }]);

    await store.reconcileInstallations("app-repo", [], stamp);

    expect(
      db.raw.query("SELECT 1 AS present FROM app_installations WHERE workspace_id = ?").all(OTHER),
    ).toEqual([]);
    expect(chainRows(db, OTHER)).toEqual([]);
    // Neither the claim nor the claiming workspace is what the sweep retires.
    expect(claimRows(db).map((row) => row.workspace_id)).toEqual([OTHER]);
    expect(db.raw.query("SELECT deleted_at FROM workspaces WHERE id = ?").get(OTHER)).toEqual({ deleted_at: null });
    // The own workspace's state and chain stand: ownership is its own reason.
    expect(
      db.raw.query("SELECT github_app_id, workspace_id FROM app_installations WHERE workspace_id = ?").all(OWNER),
    ).toEqual([{ github_app_id: "app-repo", workspace_id: OWNER }]);
    expect(chainRows(db, OWNER)).toEqual([{ position: 1, bot_id: "app-repo" }]);
  });

  test("a shared App turning owned mid-flow refuses the claim and writes nothing", async () => {
    // Step 10 read a shared App; the owner unshares before the batch. The
    // canonical claimability predicate is in the write, so it lands nothing.
    const { db, store, actor } = repoClaimsWorld();
    const otherActor = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    const stamp = await store.currentTimestamp();
    db.raw.run("UPDATE github_apps SET scope = 'owned' WHERE id = 'app-repo'");
    db.raw.run("UPDATE review_bots SET scope = 'owned', shared_at = NULL WHERE id = 'app-repo'");

    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OTHER,
        actorUserId: otherActor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "workspace_gone" });
    expect(claimRows(db)).toEqual([]);
    expect(db.raw.query("SELECT workspace_id FROM app_installations").all()).toEqual([{ workspace_id: OWNER }]);
    expect(chainRows(db, OWNER)).toEqual([{ position: 1, bot_id: "app-repo" }]);
    expect(chainRows(db, OTHER)).toEqual([]);

    // The App's own workspace keeps the claimability the predicate grants it.
    expect(
      await store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: actor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
  });

  test("a removal tombstone written after step 10 refuses the claim; an absent row still admits it", async () => {
    const tombstoned = repoClaimsWorld();
    const stamp = await tombstoned.store.currentTimestamp();
    tombstoned.db.raw.run(
      "UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = 'app-repo' AND installation_id = ?",
      [INSTALL],
    );
    expect(
      await tombstoned.store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: tombstoned.actor,
        repos: [ref(11)],
        stamp,
      }),
    ).toEqual({ claimed: [], skipped: [], refused: "workspace_gone" });
    expect(claimRows(tombstoned.db)).toEqual([]);

    // The install race: no installation row at all is admitted, because the
    // caller already proved the installation through the App JWT.
    const absent = repoClaimsWorld();
    const absentStamp = await absent.store.currentTimestamp();
    absent.db.raw.run("DELETE FROM github_app_installations WHERE app_id = 'app-repo'");
    expect(
      await absent.store.claimInstallationRepos({
        appId: "app-repo",
        installationId: INSTALL,
        workspaceId: OWNER,
        actorUserId: absent.actor,
        repos: [ref(11)],
        stamp: absentStamp,
      }),
    ).toEqual({ claimed: [ref(11)], skipped: [], refused: null });
  });

  test("a manual bind is refused while the installation holds a repo claim", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const stamp = await store.currentTimestamp();
    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11)],
      stamp,
    });

    expect(await store.bindInstallation("app-repo", INSTALL, OWNER, actor)).toBe("repo_claimed");
    expect(
      db.raw.query("SELECT bound_workspace_id FROM github_app_installations").all(),
    ).toEqual([{ bound_workspace_id: null }]);
    expect(claimRows(db)).toHaveLength(1);
  });

  test("the reads name an installation's claims, a workspace's installations and its repo ids", async () => {
    const { db, store, actor } = repoClaimsWorld();
    const otherActor = seedWorkspaceMember(db, OTHER, "other-manager", "admin");
    const stamp = await store.currentTimestamp();
    seedInstallation(db, "app-repo", INSTALL + 1);

    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(11), ref(12)],
      stamp,
    });
    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL + 1,
      workspaceId: OTHER,
      actorUserId: otherActor,
      repos: [ref(21)],
      stamp,
    });

    expect(await store.listRepoClaims("app-repo", INSTALL)).toEqual([
      { repoId: 11, repoOwner: "acme", repoName: "repo-11", workspaceId: OWNER, workspaceName: OWNER },
      { repoId: 12, repoOwner: "acme", repoName: "repo-12", workspaceId: OWNER, workspaceName: OWNER },
    ]);
    expect(await store.listRepoClaims("app-repo", INSTALL + 1)).toEqual([
      { repoId: 21, repoOwner: "acme", repoName: "repo-21", workspaceId: OTHER, workspaceName: OTHER },
    ]);

    expect(await store.listRepoClaimInstallations("app-repo", OWNER)).toEqual([INSTALL]);
    expect(await store.listRepoClaimInstallations("app-repo", OTHER)).toEqual([INSTALL + 1]);
    expect(await store.listRepoClaimInstallations("app-repo", "ws-nobody")).toEqual([]);

    expect(await store.listWorkspaceRepoClaimIds("app-repo", OWNER)).toEqual(new Set([11, 12]));
    expect(await store.listWorkspaceRepoClaimIds("app-repo", OTHER)).toEqual(new Set([21]));
    expect(await store.listWorkspaceRepoClaimIds("app-repo", "ws-nobody")).toEqual(new Set());

    // A claim whose installation GitHub removed never joins the walk: the
    // removal tombstones the installation row and leaves the claim, but the
    // removed row must not mint a token or fail a live sibling's listing.
    seedInstallation(db, "app-repo", INSTALL + 2);
    await store.claimInstallationRepos({
      appId: "app-repo",
      installationId: INSTALL + 2,
      workspaceId: OWNER,
      actorUserId: actor,
      repos: [ref(31)],
      stamp: await store.currentTimestamp(),
    });
    expect(await store.listRepoClaimInstallations("app-repo", OWNER)).toEqual([INSTALL, INSTALL + 2]);
    db.raw
      .prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE installation_id = ?")
      .run(INSTALL + 2);
    expect(await store.listRepoClaimInstallations("app-repo", OWNER)).toEqual([INSTALL]);
    expect(await store.listWorkspaceRepoClaimIds("app-repo", OWNER)).toEqual(new Set([11, 12, 31]));
    // A claim completed BEFORE the App's webhook row exists (installation 33
    // was never seen) still names the installation: the walk mints through
    // the App JWT until a KNOWN removal says otherwise.
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES ('app-repo', ?, 41, ?, 'acme', 'repo-41', ?, datetime('now'))`,
      )
      .run(INSTALL + 3, OWNER, actor);
    expect(await store.listRepoClaimInstallations("app-repo", OWNER)).toEqual([INSTALL, INSTALL + 3]);
  });
});

describe("the Apps list visible set (Task 4)", () => {
  const OTHER = "ws-other";

  function mapApp(db: TestD1, appId: string, workspaceId: string): void {
    db.raw
      .prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
      .run(appId, workspaceId);
  }

  function installApp(db: TestD1, appId: string, workspaceId: string): void {
    db.raw
      .prepare(
        `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES (?, ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(appId, workspaceId);
  }

  test("an App mapped here and installed here is listed ONCE, owned and installed", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-both", { githubAppId: 7001 });
    // The install-only arm must not re-list an App the mapping arm already
    // answered: `app_workspaces` is one row per App, so the arms overlap here.
    mapApp(db, "app-both", WS);
    installApp(db, "app-both", WS);

    const rows = await createReviewBotsStore(db).listWorkspaceApps(WS);
    expect(rows.filter((row) => row.id === "app-both")).toHaveLength(1);
    expect(rows.find((row) => row.id === "app-both")).toMatchObject({
      id: "app-both",
      workspace_id: WS,
      installed: 1,
    });
  });

  test("an install-only App owned by another workspace is consumed, never duplicated", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-installed", { githubAppId: 7002 });
    mapApp(db, "app-installed", OTHER);
    installApp(db, "app-installed", WS);

    const rows = await createReviewBotsStore(db).listWorkspaceApps(WS);
    expect(rows.filter((row) => row.id === "app-installed")).toHaveLength(1);
    // The old visible-set query answered NULL here: this workspace neither
    // owns nor maps the App.
    expect(rows.find((row) => row.id === "app-installed")).toMatchObject({
      id: "app-installed",
      workspace_id: null,
      installed: 1,
    });
  });

  test("an installed App with no workspace mapping at all stays visible", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-orphan", { githubAppId: 7003 });
    installApp(db, "app-orphan", WS);

    const rows = await createReviewBotsStore(db).listWorkspaceApps(WS);
    expect(rows.map((row) => row.id)).toContain("app-orphan");
    expect(rows.find((row) => row.id === "app-orphan")).toMatchObject({
      workspace_id: null,
      installed: 1,
    });
  });

  test("a mapped App that is not installed is listed as owned and not installed", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-owned-only", { githubAppId: 7004 });
    mapApp(db, "app-owned-only", WS);

    const rows = await createReviewBotsStore(db).listWorkspaceApps(WS);
    expect(rows.filter((row) => row.id === "app-owned-only")).toHaveLength(1);
    expect(rows.find((row) => row.id === "app-owned-only")).toMatchObject({
      workspace_id: WS,
      installed: 0,
    });
  });

  test("another tenant's mapping and installation stay out of this workspace's list", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-other", { githubAppId: 7005 });
    mapApp(db, "app-other", OTHER);
    installApp(db, "app-other", OTHER);

    const rows = await createReviewBotsStore(db).listWorkspaceApps(WS);
    expect(rows.map((row) => row.id)).not.toContain("app-other");
  });
});

describe("installation facts (attach, read, sweep)", () => {
  const OWNER = "ws-owner";
  const CONSUMER = "ws-consumer";
  const STAMP = "2026-05-01T00:00:00.000Z";

  /**
   * An App of OWNER with the owner's state and chain `createApp` writes, plus
   * one live installation. `shared` is how CONSUMER may reach it; `owned` is
   * how it may not.
   */
  function factWorld(scope: "owned" | "shared" = "shared"): TestD1 {
    const db = createMigratedTestD1();
    seedWorkspace(db, OWNER);
    seedWorkspace(db, CONSUMER);
    seedScopedBot(db, "app-facts", { workspaceId: OWNER, scope });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-facts', '${OWNER}', '2026-01-01T00:00:00.000Z');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-facts', '${OWNER}', 1, 'app-facts');`,
    );
    seedInstallation(db, "app-facts", 7301);
    return db;
  }

  const facts = (db: TestD1): unknown =>
    db.raw
      .query("SELECT app_id, installation_id, workspace_id, installed_at FROM workspace_installations ORDER BY 3, 2")
      .all();

  const states = (db: TestD1, workspaceId: string): unknown =>
    db.raw
      .query("SELECT 1 AS present FROM app_installations WHERE github_app_id = 'app-facts' AND workspace_id = ?")
      .all(workspaceId);

  const chain = (db: TestD1, workspaceId: string): unknown =>
    db.raw
      .query("SELECT position, bot_id FROM app_install_bots WHERE github_app_id = 'app-facts' AND workspace_id = ?")
      .all(workspaceId);

  const counts = (db: TestD1): unknown => ({
    claims: (db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims").get() as { n: number }).n,
    targets: (db.raw.query("SELECT COUNT(*) AS n FROM review_targets").get() as { n: number }).n,
  });

  test("attach writes the fact, the state and the chain — never a claim or a target", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    const store = createReviewBotsStore(db);

    expect(
      await store.attachInstallations({
        appId: "app-facts",
        installationIds: [7301],
        workspaceId: CONSUMER,
        actorUserId: actor,
        stamp: STAMP,
      }),
    ).toEqual({ attached: [7301], refused: [] });
    expect(facts(db)).toEqual([
      { app_id: "app-facts", installation_id: 7301, workspace_id: CONSUMER, installed_at: STAMP },
    ]);
    expect(states(db, CONSUMER)).toEqual([{ present: 1 }]);
    expect(chain(db, CONSUMER)).toEqual([{ position: 1, bot_id: "app-facts" }]);
    expect(counts(db)).toEqual({ claims: 0, targets: 0 });

    // A replay is a fixed point: one fact, one state, one chain.
    expect(
      await store.attachInstallations({
        appId: "app-facts",
        installationIds: [7301],
        workspaceId: CONSUMER,
        actorUserId: actor,
        stamp: STAMP,
      }),
    ).toEqual({ attached: [7301], refused: [] });
    expect(facts(db)).toHaveLength(1);
    expect(states(db, CONSUMER)).toHaveLength(1);
    expect(chain(db, CONSUMER)).toHaveLength(1);
  });

  const attachRefused = (db: TestD1, actor: string) =>
    createReviewBotsStore(db).attachInstallations({
      appId: "app-facts",
      installationIds: [7301],
      workspaceId: CONSUMER,
      actorUserId: actor,
      stamp: STAMP,
    });

  const expectNothingWritten = (db: TestD1): void => {
    expect(facts(db)).toEqual([]);
    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
    expect(counts(db)).toEqual({ claims: 0, targets: 0 });
  };

  test("a member cannot attach: not_manager, zero rows", async () => {
    const db = factWorld();
    expect(await attachRefused(db, seedWorkspaceMember(db, CONSUMER, "consumer-member", "member"))).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "not_manager" }],
    });
    expectNothingWritten(db);
  });

  test("an App the workspace cannot reach: app_unavailable, zero rows", async () => {
    const db = factWorld("owned");
    expect(await attachRefused(db, seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner"))).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "app_unavailable" }],
    });
    expectNothingWritten(db);
  });

  test("an installation legacy-bound to another live workspace: legacy_bound, zero rows", async () => {
    const db = factWorld();
    db.raw.run("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = 'app-facts'", [OWNER]);
    expect(await attachRefused(db, seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner"))).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "legacy_bound" }],
    });
    expectNothingWritten(db);
  });

  test("a binding to the attaching workspace is not a competing binding", async () => {
    const db = factWorld();
    db.raw.run("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = 'app-facts'", [CONSUMER]);
    expect(await attachRefused(db, seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner"))).toEqual({
      attached: [7301],
      refused: [],
    });
    expect(facts(db)).toHaveLength(1);
  });

  test("a removal tombstone: removed, zero rows", async () => {
    const db = factWorld();
    await createReviewBotsStore(db).markInstallationRemoved("app-facts", 7301);
    expect(await attachRefused(db, seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner"))).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "removed" }],
    });
    expect(facts(db)).toEqual([]);
  });

  test("a state kept alive only by its installation fact survives a reconcile", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    const store = createReviewBotsStore(db);
    await store.attachInstallations({
      appId: "app-facts",
      installationIds: [7301],
      workspaceId: CONSUMER,
      actorUserId: actor,
      stamp: STAMP,
    });

    // No ownership, no binding, no claim — only the attachment. The sweep must
    // keep the consumer's state and chain, or attaching would lose the App.
    await store.reconcileInstallations("app-facts", [7301], STAMP);

    expect(states(db, CONSUMER)).toEqual([{ present: 1 }]);
    expect(chain(db, CONSUMER)).toEqual([{ position: 1, bot_id: "app-facts" }]);

    // The installation is gone: the attachment no longer vouches for anything.
    await store.markInstallationRemoved("app-facts", 7301);
    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
  });

  test("the installation reads answer accounts and drop known-removed ids", async () => {
    const db = factWorld();
    seedInstallation(db, "app-facts", 7302);
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    const store = createReviewBotsStore(db);
    await store.attachInstallations({
      appId: "app-facts",
      installationIds: [7301, 7302],
      workspaceId: CONSUMER,
      actorUserId: actor,
      stamp: STAMP,
    });
    db.raw.run(
      "UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = 'app-facts' AND installation_id = 7302",
    );

    expect((await store.listWorkspaceInstallations("app-facts", CONSUMER)).map((row) => row.installation_id)).toEqual([
      7301, 7302,
    ]);
    expect(await store.listWorkspaceInstallationIds("app-facts", CONSUMER)).toEqual([7301]);
    expect(await store.listWorkspaceInstallationIds("app-facts", OWNER)).toEqual([]);
  });

  test("taken repositories are every other workspace's claim or live target", async () => {
    const db = factWorld();
    const ownerActor = seedWorkspaceMember(db, OWNER, "owner-manager", "owner");
    const consumerActor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES ('app-facts', 7301, 9101, ?, 'acme', 'claimed', ?, datetime('now'))`,
      )
      .run(OWNER, ownerActor);
    seedTarget(db, "app-facts", { workspaceId: OWNER, repoId: 9102, repoOwner: "acme", repoName: "targeted" });
    // This workspace's own rows are not taken — they are its own.
    seedTarget(db, "app-facts", { workspaceId: CONSUMER, repoId: 9103, repoOwner: "acme", repoName: "mine" });
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES ('app-facts', 7301, 9104, ?, 'acme', 'mine-claim', ?, datetime('now'))`,
      )
      .run(CONSUMER, consumerActor);

    expect([...(await createReviewBotsStore(db).listTakenRepoIds("app-facts", CONSUMER))].sort()).toEqual([
      9101, 9102,
    ]);
  });

  /**
   * Attach once, then delete the state and chain: a replay has nothing to
   * repair by accident, so any state it writes came from its own guards.
   */
  const attachThenForgetState = async (db: TestD1, actor: string): Promise<void> => {
    await createReviewBotsStore(db).attachInstallations({
      appId: "app-facts",
      installationIds: [7301],
      workspaceId: CONSUMER,
      actorUserId: actor,
      stamp: STAMP,
    });
    db.raw.run("DELETE FROM app_install_bots WHERE github_app_id = 'app-facts' AND workspace_id = ?", [CONSUMER]);
    db.raw.run("DELETE FROM app_installations WHERE github_app_id = 'app-facts' AND workspace_id = ?", [CONSUMER]);
    expect(states(db, CONSUMER)).toEqual([]);
  };

  test("a replay after the actor was demoted attaches nothing and recreates no state", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    await attachThenForgetState(db, actor);
    db.raw.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND user_id = ?", [
      CONSUMER,
      actor,
    ]);

    expect(await attachRefused(db, actor)).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "not_manager" }],
    });
    // The old fact stands — a refusal is not a removal — but it authorizes
    // nothing: no install state, no chain.
    expect(facts(db)).toHaveLength(1);
    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
  });

  test("a replay after the installation was removed attaches nothing and recreates no state", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    await attachThenForgetState(db, actor);
    await createReviewBotsStore(db).markInstallationRemoved("app-facts", 7301);

    expect(await attachRefused(db, actor)).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "removed" }],
    });
    expect(facts(db)).toHaveLength(1);
    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
  });

  test("a replay after the installation was bound to another workspace attaches nothing", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    await attachThenForgetState(db, actor);
    db.raw.run("UPDATE github_app_installations SET bound_workspace_id = ? WHERE app_id = 'app-facts'", [OWNER]);

    expect(await attachRefused(db, actor)).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "legacy_bound" }],
    });
    expect(facts(db)).toHaveLength(1);
    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
  });

  test("a replay after the App stopped being reachable attaches nothing and recreates no state", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    await attachThenForgetState(db, actor);
    db.raw.run("UPDATE github_apps SET scope = 'owned', shared_at = NULL WHERE id = 'app-facts'");
    db.raw.run("UPDATE review_bots SET scope = 'owned', shared_at = NULL WHERE id = 'app-facts'");

    expect(await attachRefused(db, actor)).toEqual({
      attached: [],
      refused: [{ installationId: 7301, reason: "app_unavailable" }],
    });
    expect(facts(db)).toHaveLength(1);
    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
  });

  test("mixed candidates attach the eligible subset and leave every stale fact out of the answer", async () => {
    const db = factWorld();
    seedInstallation(db, "app-facts", 7302);
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    // A fact written while 7302 was live; GitHub then removed the installation.
    db.raw
      .prepare(
        "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES ('app-facts', 7302, ?, ?)",
      )
      .run(CONSUMER, STAMP);
    db.raw.run(
      "UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = 'app-facts' AND installation_id = 7302",
    );

    expect(
      await createReviewBotsStore(db).attachInstallations({
        appId: "app-facts",
        installationIds: [7301, 7302],
        workspaceId: CONSUMER,
        actorUserId: actor,
        stamp: STAMP,
      }),
    ).toEqual({ attached: [7301], refused: [{ installationId: 7302, reason: "removed" }] });
    expect((facts(db) as Array<{ installation_id: number }>).map((row) => row.installation_id)).toEqual([7301, 7302]);
    expect(states(db, CONSUMER)).toEqual([{ present: 1 }]);
    expect(chain(db, CONSUMER)).toEqual([{ position: 1, bot_id: "app-facts" }]);
  });

  test("a retired workspace's install-only state is an orphan", async () => {
    const db = factWorld();
    const actor = seedWorkspaceMember(db, CONSUMER, "consumer-manager", "owner");
    const store = createReviewBotsStore(db);
    await store.attachInstallations({
      appId: "app-facts",
      installationIds: [7301],
      workspaceId: CONSUMER,
      actorUserId: actor,
      stamp: STAMP,
    });
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = ?", [CONSUMER]);

    await store.reconcileInstallations("app-facts", [7301], STAMP);

    expect(states(db, CONSUMER)).toEqual([]);
    expect(chain(db, CONSUMER)).toEqual([]);
    // The fact is not what the sweep deletes; it just stops vouching.
    expect(facts(db)).toHaveLength(1);
  });
});
