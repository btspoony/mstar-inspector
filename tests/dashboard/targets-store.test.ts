import { describe, expect, test } from "bun:test";
import { seedWorkspaceMember, syncSplitPair, createMigratedTestD1 } from "../store/helpers";
import type { TestD1 } from "../store/helpers";
import {
  checkGateOf,
  createTargetsStore,
  createTargetStatements,
  effectiveTargetSettings,
  getWorkspaceReviewDefaults,
  parseTargetReviewLevel,
  readEffectiveTargetSettings,
  reviewConfigOverrideMask,
  reviewConfigOverrides,
  REVIEW_CONFIG_OVERRIDE_ALL,
  REVIEW_CONFIG_OVERRIDE_BITS,
  setWorkspaceReviewDefaults,
} from "../../src/dashboard/targets-store";
import { UnknownWorkspaceError } from "../../src/dashboard/runtime-config-store";
import { REVIEW_LEVELS } from "../../packages/shared/src/runtime";

const WS = "default";
const OTHER_WS = "ws-other";

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at)
       VALUES (?, ?, ?, 'acme', datetime('now'))`,
    )
    .run(id, id, id);
}

function seedBot(db: TestD1, botId: string, workspaceId = WS): void {
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
          status, created_at, updated_at)
       VALUES (?, ?, ?, 'enc', 'enc', 'acme', 'active', datetime('now'), datetime('now'))`,
    )
    .run(botId, botId.replace(/\D/g, "") || 1, botId);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  db.raw.prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(botId, workspaceId);
}

function seedTarget(
  db: TestD1,
  input: {
    id: string;
    botId: string;
    workspaceId?: string;
    repoId?: number | null;
    repoOwner?: string | null;
    repoName?: string | null;
    follow?: 0 | 1;
    reviewEnabled?: number;
    triggerMode?: string;
    level?: string | null;
    minScore?: number;
    verdicts?: string;
    deleted?: boolean;
  },
): string {
  db.raw
    .prepare(
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
          follow_workspace_defaults, review_enabled, review_trigger_mode, review_level,
          check_min_score, check_pass_verdicts, created_by, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'acme',
               datetime('now'), datetime('now'), ?)`,
    )
    .run(
      input.id,
      input.workspaceId ?? WS,
      input.botId,
      input.repoName ?? input.id,
      input.repoId ?? null,
      input.repoOwner ?? null,
      input.repoName ?? null,
      input.follow ?? 0,
      input.reviewEnabled ?? 1,
      input.triggerMode ?? "every_push",
      input.level ?? null,
      input.minScore ?? 70,
      input.verdicts ?? '["ship it"]',
      input.deleted ? "2026-01-01 00:00:00" : null,
    );
  return input.id;
}

type TargetRowSnapshot = {
  repo_id: number | null;
  repo_owner: string | null;
  repo_name: string | null;
  follow_workspace_defaults: number;
  review_config_override_mask: number;
  review_enabled: number;
  review_drafts: number;
  review_trigger_mode: string;
  review_level: string | null;
  check_min_score: number;
  check_pass_verdicts: string;
  deleted_at: string | null;
};

function targetRow(db: TestD1, targetId: string): TargetRowSnapshot {
  const row = db.raw
    .query(
      `SELECT repo_id, repo_owner, repo_name, follow_workspace_defaults, review_config_override_mask,
              review_enabled, review_drafts, review_trigger_mode, review_level, check_min_score,
              check_pass_verdicts, deleted_at
         FROM review_targets WHERE id = ?`,
    )
    .get(targetId) as TargetRowSnapshot | null;
  if (row === null) throw new Error(`review target ${targetId} is missing`);
  return row;
}

function targetUpdatedAt(db: TestD1, targetId: string): string {
  return (db.raw.query("SELECT updated_at FROM review_targets WHERE id = ?").get(targetId) as {
    updated_at: string;
  }).updated_at;
}

function targetCount(db: TestD1): number {
  return (db.raw.query("SELECT COUNT(*) AS n FROM review_targets").get() as { n: number }).n;
}

describe("tenant reads bind workspace_id", () => {
  test("another workspace's target reads absent", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-tenant");
    const targetId = seedTarget(db, { id: "t-tenant", botId: "bot-tenant", repoId: 9001, repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    expect(await store.getInWorkspace(OTHER_WS, targetId)).toBeNull();
    expect(await store.listLive(OTHER_WS)).toEqual([]);
    expect((await store.getInWorkspace(WS, targetId))?.repo_id).toBe(9001);
    expect((await store.listLive(WS)).map((target) => target.id)).toEqual([targetId]);
  });

  test("a soft-deleted target is no target for a tenant read", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-deleted");
    const targetId = seedTarget(db, { id: "t-del", botId: "bot-deleted", repoId: 9002, repoOwner: "acme", repoName: "gone", deleted: true });
    const store = createTargetsStore(db);

    expect(await store.getInWorkspace(WS, targetId)).toBeNull();
    expect(await store.listLive(WS)).toEqual([]);
    expect(await store.getForExecution(targetId)).toBeNull();
  });

  test("writes against a foreign workspace target change nothing", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-foreign", OTHER_WS);
    const targetId = seedTarget(db, {
      id: "t-foreign",
      botId: "bot-foreign",
      workspaceId: OTHER_WS,
      repoId: 9003,
      repoOwner: "acme",
      repoName: "remote",
    });
    const store = createTargetsStore(db);
    const actorId = seedWorkspaceMember(db, WS, "mallory", "owner");

    expect(await store.setReviewEnabled(WS, targetId, false)).toBe(false);
    expect(await store.remove(WS, targetId, actorId, targetUpdatedAt(db, targetId))).toBe("not_found");
    expect(await store.setReviewConfig(WS, targetId, { triggerMode: "manual" })).toBe(false);
    expect(await store.setReviewConfig(WS, targetId, { follow: 1 })).toBe(false);
    expect(await store.getInWorkspace(WS, targetId)).toBeNull();

    const row = targetRow(db, targetId);
    expect(row.review_enabled).toBe(1);
    expect(row.review_trigger_mode).toBe("every_push");
    expect(row.deleted_at).toBeNull();
  });
});

describe("listLiveByWorkspaceBot", () => {
  test("the workspace-scoped read never returns another workspace's rows", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-scoped");
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES ('ws-other', 'ws-other', 'Other', 'x', datetime('now'))")
      .run();
    seedTarget(db, { id: "t-own", botId: "bot-scoped", repoId: 9700, repoOwner: "acme", repoName: "own" });
    seedTarget(db, {
      id: "t-foreign",
      workspaceId: "ws-other",
      botId: "bot-scoped",
      repoId: 9701,
      repoOwner: "acme",
      repoName: "foreign",
    });

    const scoped = await createTargetsStore(db).listLiveByWorkspaceBot("bot-scoped", "default");

    expect(scoped.map((target) => target.id)).toEqual(["t-own"]);
  });
});

describe("listLiveByBot", () => {
  test("a bot holding two live targets in one workspace answers both in creation order", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-two");
    const older = seedTarget(db, { id: "t-older", botId: "bot-two", repoId: 9600, repoOwner: "acme", repoName: "widgets" });
    const newer = seedTarget(db, { id: "t-newer", botId: "bot-two", repoId: 9601, repoOwner: "acme", repoName: "gadgets" });
    db.raw.prepare("UPDATE review_targets SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(older);
    db.raw.prepare("UPDATE review_targets SET created_at = '2026-01-02 00:00:00' WHERE id = ?").run(newer);
    const store = createTargetsStore(db);

    expect((await store.listLiveByBot("bot-two")).map((target) => target.id)).toEqual([older, newer]);
  });
});

describe("create (one repository, one workspace)", () => {
  test("a created target binds the repository, inherits the workspace and carries the caches", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-create");
    const store = createTargetsStore(db);

    const result = await store.create({
      workspaceId: WS,
      botId: "bot-create",
      repoId: 9100,
      repoOwner: "acme",
      repoName: "widgets",
      createdBy: "octocat",
      mode: "self-hosted",
    });
    expect(result.outcome).toBe("created");
    if (result.outcome !== "created") throw new Error("unreachable");
    expect(result.target).toMatchObject({
      workspace_id: WS,
      app_id: "bot-create",
      repo_id: 9100,
      repo_owner: "acme",
      repo_name: "widgets",
      follow_workspace_defaults: 1,
      review_enabled: 1,
      deleted_at: null,
    });
  });

  test("the same repository twice in one workspace is one refusal and one row", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-dup");
    const store = createTargetsStore(db);
    const input = {
      workspaceId: WS,
      botId: "bot-dup",
      repoId: 9200,
      repoOwner: "acme",
      repoName: "widgets",
      createdBy: "octocat",
      mode: "self-hosted" as const,
    };

    expect((await store.create(input)).outcome).toBe("created");
    expect(await store.create(input)).toEqual({ outcome: "duplicate" });
    expect(targetCount(db)).toBe(1);
  });

  test("a free plan with no platform App refuses as unavailable, and a duplicate stays a duplicate", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-refuse");
    const store = createTargetsStore(db);
    const input = {
      workspaceId: WS,
      botId: "bot-refuse",
      repoId: 9600,
      repoOwner: "acme",
      repoName: "widgets",
      createdBy: "octocat",
    };

    expect(await store.create({ ...input, mode: "saas" })).toEqual({ outcome: "platform_app_unavailable" });
    expect(targetCount(db)).toBe(0);

    expect((await store.create({ ...input, mode: "self-hosted" })).outcome).toBe("created");
    // The gate fails again here, but the row already exists: the classifier
    // reports the duplicate, not the plan refusal.
    expect(await store.create({ ...input, mode: "saas" })).toEqual({ outcome: "duplicate" });
  });

  test("a free request must be the platform App AND still visible here", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    // Raw rows, not seedBot: the split-pair helper maps every unowned App to
    // the default workspace, which would make this one visible here.
    db.raw
      .prepare(
        `INSERT INTO github_apps
           (id, github_app_id, github_slug, name, private_key_enc, webhook_secret_enc,
            created_by, status, scope, shared_at, created_at, updated_at)
         VALUES ('app-platform-7', 77, 'platform', 'platform', 'enc', 'enc',
                 'acme', 'active', 'shared', datetime('now'), datetime('now'), datetime('now'))`,
      )
      .run();
    db.raw
      .prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES ('app-platform-7', ?)")
      .run(OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', ?, datetime('now'), 'fixture')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(OTHER_WS);
    db.raw
      .prepare("UPDATE workspaces SET default_app_id = 'app-platform-7' WHERE id = ?")
      .run(OTHER_WS);
    seedBot(db, "app-own", WS);
    const store = createTargetsStore(db);
    const base = { workspaceId: WS, repoId: 9700, repoOwner: "acme", repoName: "widgets", createdBy: "octocat" };

    expect(await store.create({ ...base, botId: "app-platform-7", mode: "saas" })).toEqual({
      outcome: "platform_app_not_installed",
    });
    // Same precedence as the pre-check: an unusable platform App names that,
    // before the "wrong App" answer.
    expect(await store.create({ ...base, repoId: 9702, botId: "app-own", mode: "saas" })).toEqual({
      outcome: "platform_app_not_installed",
    });
    expect(targetCount(db)).toBe(0);

    db.raw
      .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))")
      .run("app-platform-7", WS);
    // A live legacy binding of installation 777 admits its repositories.
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-platform-777', 'app-platform-7', 777, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(WS);
    expect(
      (await store.create({ ...base, botId: "app-platform-7", mode: "saas", installationId: 777 })).outcome,
    ).toBe("created");

    expect(await store.create({ ...base, repoId: 9701, botId: "app-own", mode: "saas" })).toEqual({
      outcome: "platform_app_required",
    });
  });

  test("a disabled platform App is unavailable, even when installed here", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "app-own", WS);
    db.raw
      .prepare(
        `INSERT INTO github_apps
           (id, github_app_id, github_slug, name, private_key_enc, webhook_secret_enc,
            created_by, status, scope, shared_at, created_at, updated_at)
         VALUES ('app-platform-8', 78, 'platform', 'platform', 'enc', 'enc',
                 'acme', 'active', 'shared', datetime('now'), datetime('now'), datetime('now'))`,
      )
      .run();
    db.raw
      .prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES ('app-platform-8', ?)")
      .run(OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', ?, datetime('now'), 'fixture')`,
      )
      .run(OTHER_WS);
    db.raw
      .prepare("UPDATE workspaces SET default_app_id = 'app-platform-8' WHERE id = ?")
      .run(OTHER_WS);
    db.raw
      .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))")
      .run("app-platform-8", WS);
    // The disabled-App refusal still outranks the legacy admission (the plan
    // gate answers before the admission gate).
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-platform-778', 'app-platform-8', 778, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(WS);
    const store = createTargetsStore(db);
    const base = {
      workspaceId: WS,
      repoId: 9800,
      repoOwner: "acme",
      repoName: "widgets",
      createdBy: "octocat",
      installationId: 778,
    };

    expect((await store.create({ ...base, botId: "app-platform-8", mode: "saas" })).outcome).toBe("created");

    db.raw.prepare("UPDATE github_apps SET status = 'disabled' WHERE id = 'app-platform-8'").run();
    expect(await store.create({ ...base, repoId: 9801, botId: "app-platform-8", mode: "saas" })).toEqual({
      outcome: "platform_app_unavailable",
    });
    expect(targetCount(db)).toBe(1);
  });

  test("a migrated unclaimed row of the same repository is a duplicate", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-legacy");
    seedTarget(db, { id: "legacy-1", botId: "bot-legacy", repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    expect(
      await store.create({
        workspaceId: WS,
        botId: "bot-legacy",
        repoId: 9300,
        repoOwner: "acme",
        repoName: "widgets",
        createdBy: "octocat",
        mode: "self-hosted",
      }),
    ).toEqual({ outcome: "duplicate" });
    expect(targetCount(db)).toBe(1);
  });

  test("a sibling workspace's row on the SAME bot is the same claim; a soft-deleted row releases it", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-scope");
    seedTarget(db, {
      id: "elsewhere",
      botId: "bot-scope",
      workspaceId: OTHER_WS,
      repoId: 9400,
      repoOwner: "acme",
      repoName: "widgets",
    });
    seedTarget(db, {
      id: "removed",
      botId: "bot-scope",
      repoId: 9401,
      repoOwner: "acme",
      repoName: "old",
      deleted: true,
    });
    const store = createTargetsStore(db);

    expect(
      await store.create({
        workspaceId: WS,
        botId: "bot-scope",
        repoId: 9400,
        repoOwner: "acme",
        repoName: "widgets",
        createdBy: "octocat",
        mode: "self-hosted",
      }),
    ).toEqual({ outcome: "duplicate" });
    expect(
      (await store.create({
        workspaceId: WS,
        botId: "bot-scope",
        repoId: 9401,
        repoOwner: "acme",
        repoName: "old",
        createdBy: "octocat",
        mode: "self-hosted",
      })).outcome,
    ).toBe("created");
  });

  test("the same repository under ANOTHER bot is a separate claim", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-1");
    seedBot(db, "bot-2");
    const store = createTargetsStore(db);
    const input = { workspaceId: WS, repoId: 9410, repoOwner: "acme", repoName: "widgets", createdBy: "octocat", mode: "self-hosted" as const };

    expect((await store.create({ ...input, botId: "bot-1" })).outcome).toBe("created");
    expect((await store.create({ ...input, botId: "bot-2" })).outcome).toBe("created");
    expect(targetCount(db)).toBe(2);
  });

  test("an identity the resolver could never find is refused before any write", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-bad");
    const store = createTargetsStore(db);

    await expect(
      store.create({
        workspaceId: WS,
        botId: "bot-bad",
        repoId: 0,
        repoOwner: "acme",
        repoName: "widgets",
        createdBy: "octocat",
        mode: "self-hosted",
      }),
    ).rejects.toThrow(/repo id/);
    await expect(
      store.create({
        workspaceId: WS,
        botId: "bot-bad",
        repoId: 9500,
        repoOwner: " ",
        repoName: "widgets",
        createdBy: "octocat",
        mode: "self-hosted",
      }),
    ).rejects.toThrow(/owner and name/);
    expect(targetCount(db)).toBe(0);
  });
});

describe("delivery resolution (select, then bind)", () => {
  /** The worker's sequence with the admission between the halves elided: select read-only, then bind. */
  async function resolveVia(
    store: ReturnType<typeof createTargetsStore>,
    botId: string,
    repo: { id: number | null; owner: string; name: string },
    installationId: number | null = null,
  ) {
    const candidate = await store.selectByRepo(botId, repo);
    if (candidate === null) return null;
    return store.bindRepoIdentity(botId, candidate, repo, installationId);
  }

  test("a delivery resolves by repository id and answers null for an unknown one", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-resolve");
    const targetId = seedTarget(db, { id: "t-resolve", botId: "bot-resolve", repoId: 9600, repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    expect((await resolveVia(store, "bot-resolve", { id: 9600, owner: "acme", name: "widgets" }))?.id).toBe(targetId);
    expect(await resolveVia(store, "bot-resolve", { id: 9999, owner: "acme", name: "widgets" })).toBeNull();
    expect(await resolveVia(store, "bot-absent", { id: 9600, owner: "acme", name: "widgets" })).toBeNull();
  });

  test("a rename refreshes the caches and keeps the identity", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-rename");
    const targetId = seedTarget(db, { id: "t-rename", botId: "bot-rename", repoId: 9700, repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    const resolved = await resolveVia(store, "bot-rename", { id: 9700, owner: "acme", name: "gadgets" });
    expect(resolved?.id).toBe(targetId);
    expect(targetRow(db, targetId)).toMatchObject({ repo_id: 9700, repo_owner: "acme", repo_name: "gadgets" });
  });

  test("a first delivery onto a legacy row claims repo_id and the names", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-claim");
    const targetId = seedTarget(db, { id: "t-claim", botId: "bot-claim", repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    const resolved = await resolveVia(store, "bot-claim", { id: 9800, owner: "acme", name: "widgets" });
    expect(resolved?.id).toBe(targetId);
    expect(resolved?.repo_id).toBe(9800);
    expect(targetRow(db, targetId)).toMatchObject({ repo_id: 9800, repo_owner: "acme", repo_name: "widgets" });

    expect((await resolveVia(store, "bot-claim", { id: 9800, owner: "acme", name: "widgets" }))?.id).toBe(targetId);
  });

  test("an all-null placeholder binds only under owner or legacy standing admission", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-placeholder", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES ('bot-placeholder', 97, ?, datetime('now'))`,
      )
      .run(WS);
    const placeholderId = seedTarget(db, { id: "t-placeholder", botId: "bot-placeholder", workspaceId: WS });
    const store = createTargetsStore(db);
    const repo = { id: 9930 as number | null, owner: "acme", name: "widgets" };
    const candidate = await store.selectByRepo("bot-placeholder", repo);
    expect(candidate?.binding).toBe("claim");

    // Attached, but no standing admission: the placeholder keeps its null identity.
    expect(await store.bindRepoIdentity("bot-placeholder", candidate!, repo, 97)).toBeNull();
    expect(targetRow(db, placeholderId)).toMatchObject({ repo_id: null, repo_owner: null, repo_name: null });

    // A live legacy binding of the delivery installation admits the bind.
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-placeholder', 'bot-placeholder', 97, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(WS);
    const bound = await store.bindRepoIdentity("bot-placeholder", candidate!, repo, 97);
    expect(bound?.repo_id).toBe(9930);
    expect(targetRow(db, placeholderId)).toMatchObject({ repo_id: 9930, repo_owner: "acme", repo_name: "widgets" });
  });

  test("a first delivery binds a name-only row through an attached installation", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-first-bind", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES ('bot-first-bind', 93, ?, datetime('now'))`,
      )
      .run(WS);
    const targetId = seedTarget(db, {
      id: "t-first-bind",
      botId: "bot-first-bind",
      workspaceId: WS,
      repoOwner: "acme",
      repoName: "widgets",
    });
    const store = createTargetsStore(db);
    const repo = { id: 9910, owner: "acme", name: "widgets" };
    const candidate = await store.selectByRepo("bot-first-bind", repo);
    expect(candidate?.binding).toBe("claim");

    const bound = await store.bindRepoIdentity("bot-first-bind", candidate!, repo, 93);
    expect(bound?.id).toBe(targetId);
    expect((targetRow(db, targetId) as { repo_id: number | null }).repo_id).toBe(9910);
  });

  test("a delivery without an id resolves the legacy row and claims nothing", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-noid");
    const targetId = seedTarget(db, { id: "t-noid", botId: "bot-noid", repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    expect((await resolveVia(store, "bot-noid", { id: null, owner: "acme", name: "widgets" }))?.id).toBe(targetId);
    expect(targetRow(db, targetId).repo_id).toBeNull();
  });

  test("the bot's ONE all-NULL row is claimed on its first delivery (the migrated shape)", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-first");
    const targetId = seedTarget(db, { id: "t-first", botId: "bot-first" });
    const store = createTargetsStore(db);

    const resolved = await resolveVia(store, "bot-first", { id: 9810, owner: "acme", name: "widgets" });
    expect(resolved?.id).toBe(targetId);
    expect(targetRow(db, targetId)).toMatchObject({
      repo_id: 9810,
      repo_owner: "acme",
      repo_name: "widgets",
    });
    expect((await resolveVia(store, "bot-first", { id: 9810, owner: "acme", name: "widgets" }))?.id).toBe(targetId);
  });

  test("two all-NULL rows name no repository, so neither is claimed", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-two-null");
    seedTarget(db, { id: "t-null-a", botId: "bot-two-null" });
    seedTarget(db, { id: "t-null-b", botId: "bot-two-null" });
    const store = createTargetsStore(db);

    expect(await resolveVia(store, "bot-two-null", { id: 9820, owner: "acme", name: "widgets" })).toBeNull();
    expect(targetRow(db, "t-null-a").repo_id).toBeNull();
    expect(targetRow(db, "t-null-b").repo_id).toBeNull();
  });

  test("owner/name compare case-insensitively, like the index", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-case");
    const targetId = seedTarget(db, { id: "t-case", botId: "bot-case", repoOwner: "Acme", repoName: "Widgets" });
    const store = createTargetsStore(db);

    const resolved = await resolveVia(store, "bot-case", { id: 9830, owner: "acme", name: "widgets" });
    expect(resolved?.id).toBe(targetId);
    expect(targetRow(db, targetId)).toMatchObject({ repo_id: 9830, repo_owner: "acme", repo_name: "widgets" });

    seedBot(db, "bot-case-2");
    seedTarget(db, { id: "t-case-unclaimed", botId: "bot-case-2", repoOwner: "Acme", repoName: "Widgets" });
    expect(
      (
        await store.create({
          workspaceId: WS,
          botId: "bot-case-2",
          repoId: 9831,
          repoOwner: "ACME",
          repoName: "WIDGETS",
          createdBy: "octocat",
          mode: "self-hosted",
        })
      ).outcome,
    ).toBe("duplicate");
  });

  test("an id already held by a live row wins over a legacy name match", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-clash");
    seedTarget(db, { id: "t-claimed", botId: "bot-clash", repoId: 9900, repoOwner: "acme", repoName: "widgets" });
    seedTarget(db, { id: "t-legacy", botId: "bot-clash", repoOwner: "acme", repoName: "widgets-legacy" });
    const store = createTargetsStore(db);

    expect((await resolveVia(store, "bot-clash", { id: 9900, owner: "acme", name: "widgets" }))?.id).toBe(
      "t-claimed",
    );
    expect(targetRow(db, "t-legacy").repo_id).toBeNull();
  });

  test("a soft-deleted target resolves to nothing; two unclaimed names are ambiguous", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-amb");
    seedTarget(db, { id: "t-gone", botId: "bot-amb", repoId: 9950, repoOwner: "acme", repoName: "gone", deleted: true });
    const store = createTargetsStore(db);
    expect(await resolveVia(store, "bot-amb", { id: 9950, owner: "acme", name: "gone" })).toBeNull();

    seedTarget(db, { id: "t-dup-a", botId: "bot-amb", repoOwner: "acme", repoName: "two" });
    seedTarget(db, { id: "t-dup-b", botId: "bot-amb", repoOwner: "acme", repoName: "two" });
    expect(await resolveVia(store, "bot-amb", { id: null, owner: "acme", name: "two" })).toBeNull();
    expect(targetRow(db, "t-dup-a").repo_id).toBeNull();
    expect(targetRow(db, "t-dup-b").repo_id).toBeNull();
  });

  test("bindRepoIdentity re-checks admission and removal at the write", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    // A foreign-owned App whose installation 91 this workspace attached.
    seedBot(db, "bot-bind-guard", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-bind', 'bot-bind-guard', 91, 'acme', datetime('now'), NULL, NULL)`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES ('bot-bind-guard', 91, ?, datetime('now'))`,
      )
      .run(WS);
    seedTarget(db, {
      id: "t-bind-legacy",
      botId: "bot-bind-guard",
      workspaceId: WS,
      repoId: undefined,
      repoOwner: "acme",
      repoName: "widgets",
    });
    db.raw.prepare("UPDATE review_targets SET repo_id = NULL WHERE id = 't-bind-legacy'").run();
    const store = createTargetsStore(db);
    const repo = { id: 9801 as number | null, owner: "acme", name: "widgets" };
    const candidate = await store.selectByRepo("bot-bind-guard", repo);
    expect(candidate?.binding).toBe("claim");

    // GitHub removes the installation AFTER the admission check passed and
    // BEFORE the write: the guarded UPDATE re-checks the same predicate and
    // binds nothing — the legacy row keeps its null identity.
    db.raw
      .prepare("UPDATE github_app_installations SET removed_at = datetime('now') WHERE installation_id = 91")
      .run();
    expect(await store.bindRepoIdentity("bot-bind-guard", candidate!, repo, 91)).toBeNull();
    expect((targetRow(db, "t-bind-legacy") as { repo_id: number | null }).repo_id).toBeNull();

    // With the installation live again, the same binding goes through.
    db.raw.prepare("UPDATE github_app_installations SET removed_at = NULL WHERE installation_id = 91").run();
    const bound = await store.bindRepoIdentity("bot-bind-guard", candidate!, repo, 91);
    expect(bound?.repo_id).toBe(9801);
    expect((targetRow(db, "t-bind-legacy") as { repo_id: number | null }).repo_id).toBe(9801);
  });
});

describe("effective settings and inheritance", () => {
  test("the workspace defaults answer while inheriting, the row's own columns otherwise", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `UPDATE workspaces SET check_min_score = 45, default_review_trigger_mode = 'open',
                default_review_level = 'quick', default_check_pass_verdicts = '["ship it","blocked"]'
          WHERE id = ?`,
      )
      .run(WS);
    seedBot(db, "bot-inherit");
    seedTarget(db, {
      id: "t-follow",
      botId: "bot-inherit",
      repoId: 10001,
      repoOwner: "acme",
      repoName: "a",
      follow: 1,
      triggerMode: "manual",
      level: "deep",
      minScore: 90,
      verdicts: '["ship it"]',
    });
    seedTarget(db, {
      id: "t-own",
      botId: "bot-inherit",
      repoId: 10002,
      repoOwner: "acme",
      repoName: "b",
      follow: 0,
      triggerMode: "manual",
      level: "deep",
      minScore: 90,
    });
    const store = createTargetsStore(db);
    const defaults = await getWorkspaceReviewDefaults(db, WS);
    expect(defaults).toEqual({
      triggerMode: "open",
      level: "quick",
      checkMinScore: 45,
      checkPassVerdicts: ["ship it", "blocked"],
      checkPassVerdictsReadable: true,
      reviewDrafts: true,
      reviewEnabled: true,
    });

    const following = (await store.getInWorkspace(WS, "t-follow"))!;
    expect(effectiveTargetSettings(following, defaults)).toEqual({
      triggerMode: "open",
      level: "quick",
      checkMinScore: 45,
      checkPassVerdicts: ["ship it", "blocked"],
      checkPassVerdictsReadable: true,
      reviewDrafts: true,
      reviewEnabled: true,
    });
    const own = (await store.getInWorkspace(WS, "t-own"))!;
    expect(effectiveTargetSettings(own, defaults)).toEqual({
      triggerMode: "manual",
      level: "deep",
      checkMinScore: 90,
      checkPassVerdicts: ["ship it"],
      checkPassVerdictsReadable: true,
      reviewDrafts: true,
      reviewEnabled: true,
    });
  });

  test("a legacy NULL account depth reads as standard and an inheriting target runs standard", async () => {
    const db = createMigratedTestD1();
    db.raw.prepare("UPDATE workspaces SET default_review_level = NULL WHERE id = ?").run(WS);
    seedBot(db, "bot-null-default");
    seedTarget(db, {
      id: "t-null-default",
      botId: "bot-null-default",
      repoId: 10005,
      repoOwner: "acme",
      repoName: "null-default",
      follow: 1,
    });
    const defaults = await getWorkspaceReviewDefaults(db, WS);
    expect(defaults.level).toBe("default");
    const following = (await createTargetsStore(db).getInWorkspace(WS, "t-null-default"))!;
    expect(effectiveTargetSettings(following, defaults).level).toBe("default");
  });

  test("the two admission answers come from the defaults while inheriting, from the row otherwise", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `UPDATE workspaces SET default_review_drafts = 0, default_review_enabled = 0 WHERE id = ?`,
      )
      .run(WS);
    seedBot(db, "bot-admission");
    const following = seedTarget(db, {
      id: "t-admission-follow",
      botId: "bot-admission",
      repoId: 10500,
      repoOwner: "acme",
      repoName: "follow",
      follow: 1,
    });
    const own = seedTarget(db, {
      id: "t-admission-own",
      botId: "bot-admission",
      repoId: 10501,
      repoOwner: "acme",
      repoName: "own",
      follow: 0,
    });
    db.raw.prepare("UPDATE review_targets SET review_drafts = 0, review_enabled = 0 WHERE id = ?").run(own);
    const store = createTargetsStore(db);

    expect(await readEffectiveTargetSettings(db, (await store.getInWorkspace(WS, following))!)).toMatchObject({
      reviewDrafts: false,
      reviewEnabled: false,
    });
    const ownSettings = await readEffectiveTargetSettings(db, (await store.getInWorkspace(WS, own))!);
    expect(ownSettings).toMatchObject({ reviewDrafts: false, reviewEnabled: false });

    expect(await store.setReviewConfig(WS, following, { follow: 0, reviewDrafts: false, reviewEnabled: false })).toBe(
      true,
    );
    expect(targetRow(db, following)).toMatchObject({
      follow_workspace_defaults: 0,
      review_drafts: 0,
      review_enabled: 0,
    });

    db.raw
      .prepare(`UPDATE workspaces SET default_review_drafts = 1, default_review_enabled = 1 WHERE id = ?`)
      .run(WS);
    expect(await readEffectiveTargetSettings(db, (await store.getInWorkspace(WS, following))!)).toMatchObject({
      reviewDrafts: false,
      reviewEnabled: false,
    });
    expect(await readEffectiveTargetSettings(db, (await store.getInWorkspace(WS, own))!)).toMatchObject({
      reviewDrafts: false,
      reviewEnabled: false,
    });
  });

  test("inheriting never copies the defaults into the row", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `UPDATE workspaces SET check_min_score = 45, default_review_trigger_mode = 'open',
                default_review_level = 'quick'
          WHERE id = ?`,
      )
      .run(WS);
    seedBot(db, "bot-toggle");
    const targetId = seedTarget(db, {
      id: "t-toggle",
      botId: "bot-toggle",
      repoId: 10100,
      repoOwner: "acme",
      repoName: "widgets",
      follow: 1,
      triggerMode: "every_push",
      level: "deep",
      minScore: 90,
    });

    db.raw.prepare("UPDATE workspaces SET default_review_trigger_mode = 'manual' WHERE id = ?").run(WS);
    expect((await getWorkspaceReviewDefaults(db, WS)).triggerMode).toBe("manual");
    expect(targetRow(db, targetId).review_trigger_mode).toBe("every_push");
  });

  test("an unreadable stored verdict array fails closed instead of admitting nobody's gate", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-gate");
    seedTarget(db, {
      id: "t-gate",
      botId: "bot-gate",
      repoId: 10200,
      repoOwner: "acme",
      repoName: "widgets",
      verdicts: '["lgtm"]',
    });
    const store = createTargetsStore(db);

    const target = (await store.getInWorkspace(WS, "t-gate"))!;
    expect(effectiveTargetSettings(target, await getWorkspaceReviewDefaults(db, WS)).checkPassVerdicts).toEqual([]);
    expect(await store.setReviewConfig(WS, "t-gate", { checkPassVerdicts: ["ship it"] })).toBe(true);
    expect(targetRow(db, "t-gate").check_pass_verdicts).toBe('["ship it"]');
  });

  test("the on-vocabulary levels parse back and an off-vocabulary stored value reads as absent", () => {
    for (const level of REVIEW_LEVELS) expect(parseTargetReviewLevel(level)).toBe(level);
    for (const value of [null, undefined, "turbo", "", "DEEP", 3, ["deep"]]) {
      expect(parseTargetReviewLevel(value)).toBeNull();
    }
  });
});

describe("setReviewConfig", () => {
  test("writes only the columns the caller names", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-config");
    const targetId = seedTarget(db, {
      id: "t-config",
      botId: "bot-config",
      repoId: 10300,
      repoOwner: "acme",
      repoName: "widgets",
      triggerMode: "every_push",
      level: "deep",
      minScore: 70,
    });
    const store = createTargetsStore(db);

    expect(await store.setReviewConfig(WS, targetId, { triggerMode: "manual" })).toBe(true);
    expect(targetRow(db, targetId)).toMatchObject({
      review_trigger_mode: "manual",
      review_level: "deep",
      check_min_score: 70,
    });

    expect(
      await store.setReviewConfig(WS, targetId, { checkMinScore: 55, checkPassVerdicts: ["ship it", "blocked"] }),
    ).toBe(true);
    expect(targetRow(db, targetId)).toMatchObject({
      review_trigger_mode: "manual",
      check_min_score: 55,
      check_pass_verdicts: '["ship it","blocked"]',
    });

    expect(await store.setReviewConfig(WS, targetId, { level: null })).toBe(true);
    expect(targetRow(db, targetId).review_level).toBeNull();
  });

  test("off-vocabulary values throw before any write", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-invalid");
    const targetId = seedTarget(db, { id: "t-invalid", botId: "bot-invalid", repoId: 10400, repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);

    await expect(
      store.setReviewConfig(WS, targetId, { triggerMode: "sometimes" as never }),
    ).rejects.toThrow(/trigger mode/);
    await expect(store.setReviewConfig(WS, targetId, { level: "turbo" as never })).rejects.toThrow(/review level/);
    await expect(store.setReviewConfig(WS, targetId, { checkMinScore: 101 })).rejects.toThrow(/outside 0..100/);
    await expect(
      store.setReviewConfig(WS, targetId, { checkPassVerdicts: ["lgtm" as never] }),
    ).rejects.toThrow(/PR_VERDICTS/);

    expect(targetRow(db, targetId)).toMatchObject({
      review_trigger_mode: "every_push",
      review_level: null,
      check_min_score: 70,
    });
  });

  test("an explicit save flips the row off inheritance in the same statement", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `UPDATE workspaces SET check_min_score = 45 WHERE id = ?`,
      )
      .run(WS);
    seedBot(db, "bot-explicit");
    const targetId = seedTarget(db, {
      id: "t-explicit",
      botId: "bot-explicit",
      repoId: 10700,
      repoOwner: "acme",
      repoName: "widgets",
      follow: 1,
      minScore: 90,
    });
    const store = createTargetsStore(db);

    expect(checkGateOf(await readEffectiveTargetSettings(db, (await store.getInWorkspace(WS, targetId))!))).toEqual({
      minScore: 45,
      passVerdicts: ["ship it"],
    });

    expect(await store.setReviewConfig(WS, targetId, { checkMinScore: 90, follow: 0 })).toBe(true);
    expect(targetRow(db, targetId)).toMatchObject({ follow_workspace_defaults: 0, check_min_score: 90 });
    expect(checkGateOf(await readEffectiveTargetSettings(db, (await store.getInWorkspace(WS, targetId))!))).toEqual({
      minScore: 90,
      passVerdicts: ["ship it"],
    });
  });

  test("the pause writes the target flag", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-pause");
    const targetId = seedTarget(db, { id: "t-pause", botId: "bot-pause", repoId: 10500, repoOwner: "acme", repoName: "widgets", follow: 1 });
    const store = createTargetsStore(db);

    expect(await store.setReviewEnabled(WS, targetId, false)).toBe(true);
    expect(targetRow(db, targetId)).toMatchObject({
      review_enabled: 0,
      review_config_override_mask: REVIEW_CONFIG_OVERRIDE_BITS.review_enabled,
    });
    expect(await store.setReviewEnabled(WS, targetId, true)).toBe(true);
    expect(targetRow(db, targetId).review_enabled).toBe(1);
  });

  test("remove is a soft delete that stamps deleted_at once", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-delete");
    const targetId = seedTarget(db, { id: "t-remove", botId: "bot-delete", repoId: 10600, repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);
    const actorId = seedWorkspaceMember(db, WS, "mallory", "owner");

    const stamp = targetUpdatedAt(db, targetId);
    expect(await store.remove(WS, targetId, actorId, stamp)).toBe("removed");
    expect(targetRow(db, targetId).deleted_at).not.toBeNull();
    expect(await store.getInWorkspace(WS, targetId)).toBeNull();
    expect(await store.remove(WS, targetId, actorId, stamp)).toBe("not_found");
  });

  test("a stale remove stamp cannot delete a row revived within the same second", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-stale-remove");
    const targetId = seedTarget(db, { id: "t-stale-remove", botId: "bot-stale-remove", repoId: 10601, repoOwner: "acme", repoName: "widgets" });
    const store = createTargetsStore(db);
    const actorId = seedWorkspaceMember(db, WS, "mallory", "owner");
    // The stale lookup stamp is the second-precision wall clock; the detach and
    // the production revival below land inside that same second.
    db.raw.prepare("UPDATE review_targets SET updated_at = datetime('now') WHERE id = ?").run(targetId);
    const stamp = targetUpdatedAt(db, targetId);
    expect(stamp).not.toMatch(/\.\d{3}$/);

    db.raw
      .prepare("UPDATE review_targets SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
      .run(targetId);
    const revived = await store.create({
      workspaceId: WS,
      botId: "bot-stale-remove",
      repoId: 10601,
      repoOwner: "acme",
      repoName: "widgets",
      createdBy: "octocat",
      mode: "self-hosted",
    });
    expect(revived.outcome).toBe("created");
    const revivedStamp = targetUpdatedAt(db, targetId);
    expect(revivedStamp).toMatch(/\.\d{3}$/);
    expect(revivedStamp).not.toBe(stamp);

    expect(await store.remove(WS, targetId, actorId, stamp)).toBe("not_found");
    expect(targetRow(db, targetId).deleted_at).toBeNull();
  });

  test("detach keeps the legacy binding row and the target's history", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-detach-legacy");
    const targetId = seedTarget(db, {
      id: "t-detach-legacy",
      botId: "bot-detach-legacy",
      repoId: 10610,
      repoOwner: "acme",
      repoName: "widgets",
    });
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-detach', 'bot-detach-legacy', 95, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(WS);
    db.raw
      .prepare(
        `INSERT INTO reviews
           (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, target_id)
         VALUES ('review-detach', 95, 'acme', 'widgets', 3,
                 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '2026-04-01 00:00:00', 'comment', 'ok', ?)`,
      )
      .run(targetId);
    const store = createTargetsStore(db);
    const actorId = seedWorkspaceMember(db, WS, "mallory", "owner");

    expect(await store.remove(WS, targetId, actorId, targetUpdatedAt(db, targetId))).toBe("removed");
    expect(targetRow(db, targetId).deleted_at).not.toBeNull();
    // The installation binding is an installation fact: detach never touches it.
    expect(
      db.raw
        .query("SELECT bound_workspace_id, removed_at FROM github_app_installations WHERE installation_id = 95")
        .get(),
    ).toEqual({ bound_workspace_id: WS, removed_at: null });
    // History keeps its target_id, and the retired claim table is untouched.
    expect(
      (db.raw.query("SELECT target_id FROM reviews WHERE id = 'review-detach'").get() as { target_id: string })
        .target_id,
    ).toBe(targetId);
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims").get() as { n: number }).n,
    ).toBe(0);
  });
});

describe("setWorkspaceReviewDefaults (defaults + floor, one writer)", () => {
  const ACTION = "workspace.check_min_score.set";

  const floorAudits = (db: TestD1): Array<{ before: unknown; after: unknown }> =>
    (
      db.raw
        .prepare("SELECT detail_json FROM platform_audit_events WHERE action = ?1 ORDER BY rowid")
        .all(ACTION) as Array<{ detail_json: string }>
    ).map((row) => JSON.parse(row.detail_json) as { before: unknown; after: unknown });

  const workspaceRow = (db: TestD1) =>
    db.raw
      .prepare(
        `SELECT default_review_trigger_mode, default_review_level,
                default_check_pass_verdicts, check_min_score,
                default_review_drafts, default_review_enabled
           FROM workspaces WHERE id = ?`,
      )
      .get(WS) as Record<string, unknown>;

  test("writes the three defaults and the floor in one call, and ledgers the floor", async () => {
    const db = createMigratedTestD1();

    expect(
      await setWorkspaceReviewDefaults(
        db,
        WS,
        {
          triggerMode: "open",
          level: "deep",
          checkPassVerdicts: ["ship it", "blocked"],
          checkMinScore: 45,
          reviewDrafts: false,
          reviewEnabled: false,
        },
        "operator",
      ),
    ).toBe(true);
    expect(workspaceRow(db)).toEqual({
      default_review_trigger_mode: "open",
      default_review_level: "deep",
      default_check_pass_verdicts: '["ship it","blocked"]',
      check_min_score: 45,
      default_review_drafts: 0,
      default_review_enabled: 0,
    });
    expect(floorAudits(db)).toEqual([{ before: null, after: 45 }]);
  });

  test("each later floor save ledgers the value it replaced", async () => {
    const db = createMigratedTestD1();

    for (const value of [45, 0, 100]) {
      await setWorkspaceReviewDefaults(db, WS, { checkMinScore: value }, "operator");
    }

    expect(workspaceRow(db).check_min_score).toBe(100);
    expect(floorAudits(db)).toEqual([
      { before: null, after: 45 },
      { before: 45, after: 0 },
      { before: 0, after: 100 },
    ]);
  });

  test("an off-vocabulary value is refused before any write", async () => {
    const db = createMigratedTestD1();

    for (const bad of [-1, 101, 60.5, Number.NaN]) {
      await expect(
        setWorkspaceReviewDefaults(db, WS, { checkMinScore: bad }, "operator"),
      ).rejects.toThrow(/min score/);
    }
    await expect(
      setWorkspaceReviewDefaults(db, WS, { triggerMode: "sometimes" as never }, "operator"),
    ).rejects.toThrow(/trigger mode/);
    await expect(
      setWorkspaceReviewDefaults(db, WS, { checkPassVerdicts: ["lgtm" as never] }, "operator"),
    ).rejects.toThrow(/PR_VERDICTS/);

    expect(workspaceRow(db)).toEqual({
      default_review_trigger_mode: "every_push",
      default_review_level: "default",
      default_check_pass_verdicts: '["ship it"]',
      check_min_score: null,
      default_review_drafts: 1,
      default_review_enabled: 1,
    });
    expect(floorAudits(db)).toEqual([]);
  });

  test("a legacy null level write normalizes to the concrete standard default", async () => {
    const db = createMigratedTestD1();
    await setWorkspaceReviewDefaults(db, WS, { level: "deep" }, "operator");
    expect(await setWorkspaceReviewDefaults(db, WS, { level: null }, "operator")).toBe(true);
    expect(workspaceRow(db).default_review_level).toBe("default");
    expect((await getWorkspaceReviewDefaults(db, WS)).level).toBe("default");
  });

  test("a patch that names nothing writes nothing", async () => {
    const db = createMigratedTestD1();

    expect(await setWorkspaceReviewDefaults(db, WS, {}, "operator")).toBe(false);
    expect(floorAudits(db)).toEqual([]);
  });

  test("an unknown workspace is refused as such", async () => {
    const db = createMigratedTestD1();

    await expect(
      setWorkspaceReviewDefaults(db, "ws_missing", { checkMinScore: 50 }, "operator"),
    ).rejects.toBeInstanceOf(UnknownWorkspaceError);
  });

  test("an untrusted stored floor is ledgered as absent, not as the default", async () => {
    const db = createMigratedTestD1();
    db.raw.run("PRAGMA ignore_check_constraints = ON");
    db.raw.prepare("UPDATE workspaces SET check_min_score = 150 WHERE id = ?").run(WS);
    db.raw.run("PRAGMA ignore_check_constraints = OFF");

    await setWorkspaceReviewDefaults(db, WS, { checkMinScore: 75 }, "operator");

    expect(floorAudits(db)).toEqual([{ before: null, after: 75 }]);
  });
});

describe("create (installation admission)", () => {
  function admissionInput(botId: string, repoId: number, installationId: number | null = null) {
    return {
      workspaceId: WS,
      botId,
      repoId,
      repoOwner: "acme",
      repoName: "widgets",
      createdBy: "octocat",
      installationId,
      mode: "self-hosted" as const,
    };
  }

  /** A live legacy installation binding: the one non-owner admission fact. */
  function seedBinding(db: TestD1, botId: string, installationId: number, workspaceId = WS): void {
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES (?, ?, ?, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(`inst-${installationId}`, botId, installationId, workspaceId);
  }

  /** An attachment: proves the installation is VISIBLE, never that a repo is ours. */
  function seedAttachment(db: TestD1, botId: string, installationId: number, workspaceId = WS): void {
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES (?, ?, ?, datetime('now'))`,
      )
      .run(botId, installationId, workspaceId);
  }

  const claimRows = (db: TestD1): number => {
    const row = db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims").get() as
      | { n: number }
      | null;
    return row?.n ?? 0;
  };

  test("a live legacy binding admits; a repository nothing admits is repo_unclaimed", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    // The App belongs to ANOTHER workspace, so only the legacy branch admits.
    seedBot(db, "bot-bound", OTHER_WS);
    seedBinding(db, "bot-bound", 66);
    const store = createTargetsStore(db);

    expect((await store.create(admissionInput("bot-bound", 9703, 66))).outcome).toBe("created");
    // A binding of that installation admits its other repositories too…
    expect((await store.create(admissionInput("bot-bound", 9704, 66))).outcome).toBe("created");
    // …while an installation this workspace holds no fact for admits nothing.
    expect(await store.create(admissionInput("bot-bound", 9705, 67))).toEqual({ outcome: "repo_unclaimed" });
    expect(targetCount(db)).toBe(2);
    expect(claimRows(db)).toBe(0);
  });

  test("a binding removed between walk and write is refused by the write itself", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-race", OTHER_WS);
    seedBinding(db, "bot-race", 55);
    db.raw.prepare("UPDATE github_app_installations SET bound_workspace_id = NULL").run();
    const store = createTargetsStore(db);

    expect(await store.create(admissionInput("bot-race", 9701, 55))).toEqual({ outcome: "repo_unclaimed" });
    expect(targetCount(db)).toBe(0);
  });

  test("an installation attachment alone never admits a new target", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-attached", OTHER_WS);
    seedAttachment(db, "bot-attached", 67);
    const store = createTargetsStore(db);

    expect(await store.create(admissionInput("bot-attached", 9706, 67))).toEqual({
      outcome: "repo_unclaimed",
    });
    expect(targetCount(db)).toBe(0);
  });

  test("a workspace that owns neither the App nor a binding is repo_unclaimed", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-foreign-owned", OTHER_WS);
    const store = createTargetsStore(db);

    expect(await store.create(admissionInput("bot-foreign-owned", 9705))).toEqual({ outcome: "repo_unclaimed" });
    expect(targetCount(db)).toBe(0);
  });

  test("a legacy binding on installation A never admits a repository of installation B", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-two-installations", OTHER_WS);
    seedBinding(db, "bot-two-installations", 71);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-b', 'bot-two-installations', 72, 'acme', datetime('now'), NULL, NULL)`,
      )
      .run();
    const store = createTargetsStore(db);

    // A's own repository stays admitted through A's live legacy binding.
    expect((await store.create(admissionInput("bot-two-installations", 9712, 71))).outcome).toBe("created");
    // B names no binding of this workspace: nothing admits its repository.
    expect(await store.create(admissionInput("bot-two-installations", 9713, 72))).toEqual({
      outcome: "repo_unclaimed",
    });
    expect(targetCount(db)).toBe(1);
  });

  test("a known-removed installation refuses the legacy branch; a live one admits", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-removed-current", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-live', 'bot-removed-current', 81, 'acme', datetime('now'), ?, NULL),
                ('inst-gone', 'bot-removed-current', 82, 'acme', datetime('now'), ?, datetime('now'))`,
      )
      .run(WS, WS);
    const store = createTargetsStore(db);

    expect(await store.create(admissionInput("bot-removed-current", 9720, 82))).toEqual({
      outcome: "repo_unclaimed",
    });
    expect((await store.create(admissionInput("bot-removed-current", 9721, 81))).outcome).toBe("created");
    expect(targetCount(db)).toBe(1);
  });

  test("a retired claim row admits nothing and the create writes no claim", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-retired-claim", OTHER_WS);
    db.raw
      .prepare("INSERT INTO users (id, github_login, role, created_at) VALUES ('holder', 'holder', 'member', datetime('now'))")
      .run();
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES ('bot-retired-claim', 90, 9730, ?, 'acme', 'widgets', 'holder', datetime('now'))`,
      )
      .run(WS);
    const store = createTargetsStore(db);

    expect(await store.create(admissionInput("bot-retired-claim", 9730, 90))).toEqual({
      outcome: "repo_unclaimed",
    });
    expect(targetCount(db)).toBe(0);
    expect(claimRows(db)).toBe(1);
  });
});

describe("create revives a removed target", () => {
  const input = (botId: string, repoId: number, repoName = "widgets") => ({
    workspaceId: WS,
    botId,
    repoId,
    repoOwner: "acme",
    repoName,
    createdBy: "octocat",
    mode: "self-hosted" as const,
  });

  const rawTarget = (db: TestD1, targetId: string) =>
    db.raw
      .query("SELECT created_at, created_by, deleted_at FROM review_targets WHERE id = ?")
      .get(targetId) as { created_at: string; created_by: string; deleted_at: string | null };

  test("a re-added repository revives its removed row: same id and history, refreshed names, kept policy", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-revive");
    const removedId = seedTarget(db, {
      id: "t-revive",
      botId: "bot-revive",
      repoId: 9800,
      repoOwner: "acme",
      repoName: "widgets",
      follow: 0,
      reviewEnabled: 0,
      triggerMode: "manual",
      level: "deep",
      minScore: 42,
      verdicts: '["ship it","blocked"]',
      deleted: true,
    });
    // The row's own creation record is what a re-add must not rewrite: reviews,
    // pull requests and findings all hang off this id.
    db.raw
      .prepare("UPDATE review_targets SET created_at = '2026-01-01 00:00:00', created_by = 'original' WHERE id = ?")
      .run(removedId);
    const store = createTargetsStore(db);

    const result = await store.create(input("bot-revive", 9800, "renamed"));
    expect(result.outcome).toBe("created");
    if (result.outcome !== "created") throw new Error("unreachable");
    expect(result.target.id).toBe(removedId);
    expect(result.target).toMatchObject({
      repo_id: 9800,
      repo_owner: "acme",
      repo_name: "renamed",
      name: "renamed",
      deleted_at: null,
      follow_workspace_defaults: 0,
      review_enabled: 0,
      review_trigger_mode: "manual",
      review_level: "deep",
      check_min_score: 42,
      check_pass_verdicts: '["ship it","blocked"]',
    });
    expect(rawTarget(db, removedId)).toEqual({
      created_at: "2026-01-01 00:00:00",
      created_by: "original",
      deleted_at: null,
    });
    expect(targetCount(db)).toBe(1);
  });

  test("the newest removed row for the repository is the one revived", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-newest");
    const older = seedTarget(db, {
      id: "t-removed-older",
      botId: "bot-newest",
      repoId: 9810,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    const newer = seedTarget(db, {
      id: "t-removed-newer",
      botId: "bot-newest",
      repoId: 9810,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    db.raw.prepare("UPDATE review_targets SET deleted_at = '2026-01-01 00:00:00' WHERE id = ?").run(older);
    db.raw.prepare("UPDATE review_targets SET deleted_at = '2026-02-01 00:00:00' WHERE id = ?").run(newer);

    const result = await createTargetsStore(db).create(input("bot-newest", 9810));
    if (result.outcome !== "created") throw new Error("unreachable");
    expect(result.target.id).toBe(newer);
    expect(targetRow(db, older).deleted_at).toBe("2026-01-01 00:00:00");
    expect(targetRow(db, newer).deleted_at).toBeNull();
  });

  test("a sibling workspace's live row still refuses: the removed row stays removed", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-competing");
    const removedId = seedTarget(db, {
      id: "t-competed",
      botId: "bot-competing",
      repoId: 9820,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    // The same App already reviews this repository for another workspace: one
    // live target per (App, repository) is global, so revival is refused exactly
    // like the insert path.
    seedTarget(db, {
      id: "t-holder",
      botId: "bot-competing",
      workspaceId: OTHER_WS,
      repoId: 9820,
      repoOwner: "acme",
      repoName: "widgets",
    });

    expect(await createTargetsStore(db).create(input("bot-competing", 9820))).toEqual({ outcome: "duplicate" });
    expect(targetRow(db, removedId).deleted_at).not.toBeNull();
    expect(db.raw.query("SELECT id FROM review_targets WHERE deleted_at IS NULL").all()).toEqual([
      { id: "t-holder" },
    ]);
  });

  test("revival re-checks the admission gate: a vanished binding leaves the row removed", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    // The App belongs to another workspace, so only a legacy binding admits.
    seedBot(db, "bot-revive-binding", OTHER_WS);
    const removedId = seedTarget(db, {
      id: "t-revive-binding",
      botId: "bot-revive-binding",
      repoId: 9830,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-revive', 'bot-revive-binding', 77, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(WS);
    // The binding is unbound between the walk and the write.
    db.raw.prepare("UPDATE github_app_installations SET bound_workspace_id = NULL").run();

    expect(await createTargetsStore(db).create(input("bot-revive-binding", 9830))).toEqual({
      outcome: "repo_unclaimed",
    });
    expect(targetRow(db, removedId).deleted_at).not.toBeNull();
  });

  const claimRowsIn = (db: TestD1): number => {
    const row = db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims").get() as
      | { n: number }
      | null;
    return row?.n ?? 0;
  };

  test("a revived target keeps its review history readable", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-history");
    const targetId = seedTarget(db, {
      id: "t-history",
      botId: "bot-history",
      repoId: 9850,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    db.raw
      .prepare(
        `INSERT INTO reviews
           (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, target_id)
         VALUES ('review-history', 55, 'acme', 'widgets', 7,
                 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-04-01 00:00:00', 'comment', 'ok', ?)`,
      )
      .run(targetId);
    const store = createTargetsStore(db);
    // Removed: the target is gone from every list, so its history reads as none.
    expect(await store.listLiveWithApp(WS)).toEqual([]);

    const result = await store.create(input("bot-history", 9850));
    if (result.outcome !== "created") throw new Error("unreachable");
    expect(result.target.id).toBe(targetId);
    // The same target id is what keeps the review row attached, so the list's
    // history columns read it again after the revival.
    expect((await store.listLiveWithApp(WS)).map((row) => [row.id, row.reviews_total, row.last_reviewed_at])).toEqual([
      [targetId, 1, "2026-04-01 00:00:00"],
    ]);
  });

  test("an attachment alone cannot revive a removed row", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-attach-block", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES ('bot-attach-block', 88, ?, datetime('now'))`,
      )
      .run(WS);
    const removedId = seedTarget(db, {
      id: "t-attach-blocked",
      botId: "bot-attach-block",
      repoId: 9860,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    const store = createTargetsStore(db);

    // WS attached installation 88 but holds no target and owns nothing: the
    // attachment is visibility, not admission.
    expect(await store.create(input("bot-attach-block", 9860))).toEqual({ outcome: "repo_unclaimed" });
    expect(targetRow(db, removedId).deleted_at).not.toBeNull();
    expect(claimRowsIn(db)).toBe(0);
  });

  test("a proven add revives a removed row and keeps its id", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-proven-revive", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES ('bot-proven-revive', 94, ?, datetime('now'))`,
      )
      .run(WS);
    const removedId = seedTarget(db, {
      id: "t-proven-revive",
      botId: "bot-proven-revive",
      repoId: 9895,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });
    const { write, classify } = createTargetStatements(
      db,
      { ...input("bot-proven-revive", 9895), installationId: 94 },
      null,
      { repositoryProven: true },
    );
    const [revive, insert] = await db.batch([...write, classify]);

    expect(revive!.meta.changes).toBe(1);
    expect(insert!.meta.changes).toBe(0);
    expect(targetRow(db, removedId).deleted_at).toBeNull();
    expect(
      (db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims").get() as { n: number }).n,
    ).toBe(0);
  });

  test("a proven add still needs an installation fact and writes no claim row", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-proven-add", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-proven', 'bot-proven-add', 92, 'acme', datetime('now'), NULL, NULL)`,
      )
      .run();
    // No fact yet: the route's GitHub repository-admin answer alone does not
    // land a target in a workspace holding no installation of this App.
    const refused = createTargetStatements(
      db,
      { ...input("bot-proven-add", 9870), installationId: 92 },
      null,
      { repositoryProven: true },
    );
    const [refusedRevive, refusedInsert, refusedFacts] = await db.batch([
      ...refused.write,
      refused.classify,
    ]);
    expect(refusedRevive!.meta.changes).toBe(0);
    expect(refusedInsert!.meta.changes).toBe(0);
    expect(refusedFacts!.results[0]).toMatchObject({ duplicate: 0, unclaimed: 1 });
    expect(targetCount(db)).toBe(0);

    // With the installation attached the same proven write lands — and still
    // writes no claim row.
    db.raw
      .prepare(
        `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
         VALUES ('bot-proven-add', 92, ?, datetime('now'))`,
      )
      .run(WS);
    const admitted = createTargetStatements(
      db,
      { ...input("bot-proven-add", 9870), installationId: 92 },
      null,
      { repositoryProven: true },
    );
    const [revive, insert] = await db.batch([...admitted.write, admitted.classify]);
    expect(revive!.meta.changes + insert!.meta.changes).toBe(1);
    const created = db.raw
      .query(
        "SELECT repo_id FROM review_targets WHERE app_id = 'bot-proven-add' AND repo_id = 9870 AND deleted_at IS NULL",
      )
      .get() as { repo_id: number } | null;
    expect(created?.repo_id).toBe(9870);
    expect(claimRowsIn(db)).toBe(0);
  });

  test("revival keeps the plan gate: a free saas request leaves the row removed", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-plan");
    const removedId = seedTarget(db, {
      id: "t-plan-removed",
      botId: "bot-plan",
      repoId: 9880,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });

    expect(await createTargetsStore(db).create({ ...input("bot-plan", 9880), mode: "saas" })).toEqual({
      outcome: "platform_app_unavailable",
    });
    expect(targetRow(db, removedId).deleted_at).not.toBeNull();
  });

  test("revival refuses a known-removed installation, like the insert path", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WS);
    seedBot(db, "bot-gone-installation", OTHER_WS);
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
         VALUES ('inst-gone', 'bot-gone-installation', 89, 'acme', datetime('now'), ?, NULL)`,
      )
      .run(WS);
    db.raw
      .prepare(
        "UPDATE github_app_installations SET removed_at = datetime('now') WHERE app_id = 'bot-gone-installation' AND installation_id = 89",
      )
      .run();
    const removedId = seedTarget(db, {
      id: "t-gone-installation",
      botId: "bot-gone-installation",
      repoId: 9890,
      repoOwner: "acme",
      repoName: "widgets",
      deleted: true,
    });

    expect(
      await createTargetsStore(db).create({ ...input("bot-gone-installation", 9890), installationId: 89 }),
    ).toEqual({ outcome: "repo_unclaimed" });
    expect(targetRow(db, removedId).deleted_at).not.toBeNull();
  });

  /** One installation row already tombstoned by GitHub. */
  function seedInstallationIsRemoved(db: TestD1, appId: string, installationId: number): void {
    db.raw
      .prepare(
        `INSERT INTO github_app_installations
           (id, app_id, installation_id, account_login, seen_at, removed_at)
         VALUES (?, ?, ?, 'acme', datetime('now'), datetime('now'))`,
      )
      .run(`inst-${installationId}`, appId, installationId);
  }
});

describe("per-setting review configuration overrides", () => {
  async function seededWorld() {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `UPDATE workspaces
            SET default_review_trigger_mode = 'open', default_review_level = 'deep',
                check_min_score = 45, default_check_pass_verdicts = '["blocked"]',
                default_review_drafts = 0, default_review_enabled = 0
          WHERE id = ?`,
      )
      .run(WS);
    seedBot(db, "bot-mask");
    const targetId = seedTarget(db, {
      id: "t-mask",
      botId: "bot-mask",
      repoId: 10800,
      repoOwner: "acme",
      repoName: "widgets",
      follow: 1,
      triggerMode: "every_push",
      level: "quick",
      minScore: 90,
      verdicts: '["ship it"]',
    });
    const store = createTargetsStore(db);
    const defaults = await getWorkspaceReviewDefaults(db, WS);
    const settings = async () =>
      effectiveTargetSettings((await store.getInWorkspace(WS, targetId))!, defaults);
    return { db, store, targetId, defaults, settings };
  }

  test("each setting resolves independently from its own bit", async () => {
    const { db, targetId, settings } = await seededWorld();

    expect(await settings()).toEqual({
      triggerMode: "open",
      level: "deep",
      checkMinScore: 45,
      checkPassVerdicts: ["blocked"],
      checkPassVerdictsReadable: true,
      reviewDrafts: false,
      reviewEnabled: false,
    });

    // trigger (1) and drafts (16) owned; everything else still inherits.
    db.raw.prepare("UPDATE review_targets SET review_config_override_mask = 17 WHERE id = ?").run(targetId);
    expect(await settings()).toEqual({
      triggerMode: "every_push",
      level: "deep",
      checkMinScore: 45,
      checkPassVerdicts: ["blocked"],
      checkPassVerdictsReadable: true,
      reviewDrafts: true,
      reviewEnabled: false,
    });

    // The gate is one setting: the score and the verdicts switch together.
    db.raw.prepare("UPDATE review_targets SET review_config_override_mask = 29 WHERE id = ?").run(targetId);
    expect(await settings()).toEqual({
      triggerMode: "every_push",
      level: "deep",
      checkMinScore: 90,
      checkPassVerdicts: ["ship it"],
      checkPassVerdictsReadable: true,
      reviewDrafts: true,
      reviewEnabled: false,
    });
  });

  test("a write sets only its own bit, and the gate writes set both gate bits", async () => {
    const { db, store, targetId } = await seededWorld();

    expect(await store.setReviewConfig(WS, targetId, { triggerMode: "manual" })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(1);
    expect(await store.setReviewConfig(WS, targetId, { level: null })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(3);
    expect(await store.setReviewConfig(WS, targetId, { checkMinScore: 70 })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(15);
    expect(await store.setReviewConfig(WS, targetId, { checkPassVerdicts: [] })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(15);
    expect(await store.setReviewConfig(WS, targetId, { reviewDrafts: true })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(31);
    expect(await store.setReviewConfig(WS, targetId, { reviewEnabled: true })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(63);
  });

  test("restore clears only the named bits and never rewrites a column", async () => {
    const { db, store, targetId } = await seededWorld();

    expect(await store.setReviewConfig(WS, targetId, { follow: 0 })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(63);

    expect(await store.setReviewConfig(WS, targetId, { restore: ["trigger_mode"] })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(62);
    expect(targetRow(db, targetId)).toMatchObject({ review_trigger_mode: "every_push" });

    // Either gate half clears both bits, so the gate can never half-inherit.
    expect(await store.setReviewConfig(WS, targetId, { restore: ["check_min_score"] })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(50);
    expect(targetRow(db, targetId)).toMatchObject({ check_min_score: 90, check_pass_verdicts: '["ship it"]' });

    await expect(
      store.setReviewConfig(WS, targetId, { restore: ["gate" as never] }),
    ).rejects.toThrow(/restore key/);
    // An inherited `Object.prototype` name is not an override key.
    await expect(
      store.setReviewConfig(WS, targetId, { restore: ["toString" as never] }),
    ).rejects.toThrow(/restore key/);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(50);
  });

  test("legacy follow 1 clears every bit and follow 0 sets every bit, writing no column", async () => {
    const { db, store, targetId, settings, defaults } = await seededWorld();

    expect(await store.setReviewConfig(WS, targetId, { follow: 1 })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(0);
    expect(targetRow(db, targetId)).toMatchObject({
      review_trigger_mode: "every_push",
      review_level: "quick",
      check_min_score: 90,
    });
    expect(await settings()).toEqual(defaults);

    expect(await store.setReviewConfig(WS, targetId, { follow: 0 })).toBe(true);
    expect(targetRow(db, targetId).review_config_override_mask).toBe(REVIEW_CONFIG_OVERRIDE_ALL);
    expect(await settings()).toMatchObject({
      triggerMode: "every_push",
      level: "quick",
      checkMinScore: 90,
      reviewDrafts: true,
    });
  });

  test("the overrides map reports one flag per wire key", async () => {
    const { db, store, targetId } = await seededWorld();
    expect(reviewConfigOverrides((await store.getInWorkspace(WS, targetId))!)).toEqual({
      trigger_mode: false,
      review_level: false,
      check_min_score: false,
      check_pass_verdicts: false,
      review_drafts: false,
      review_enabled: false,
    });

    db.raw.prepare("UPDATE review_targets SET review_config_override_mask = 13 WHERE id = ?").run(targetId);
    const target = (await store.getInWorkspace(WS, targetId))!;
    expect(reviewConfigOverrideMask(target)).toBe(13);
    expect(reviewConfigOverrides(target)).toEqual({
      trigger_mode: true,
      review_level: false,
      check_min_score: true,
      check_pass_verdicts: true,
      review_drafts: false,
      review_enabled: false,
    });
  });
});
