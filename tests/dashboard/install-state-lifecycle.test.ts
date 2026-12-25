import { afterEach, describe, expect, test } from "bun:test";
import { applyMigration, createMigratedTestD1, createTestD1, migrationsAfter, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { enabledSandboxImages } from "../../src/contracts/sandbox-images";
import { CHAIN_MULTIPLIER_MAX } from "../../src/contracts/rp-limits";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";

// The install-state lifecycle: the two writers (`createApp`, `bindInstallation`)
// and the removal sweep. The App owner's chain on an App is what the App
// brings, so a first bind copies its usable rows; nothing rewrites a chain that
// already exists, and losing one of several installations retires nothing.

const OWNER = "default";
const CONSUMER = "ws-consumer";
const OTHER = "ws-other";
const TS = "2026-01-01T00:00:00.000Z";

/**
 * The installation ATTACHMENT — the fact `installationConnectedSql` admits,
 * written the way `attachInstallations` writes it (no webhook row needed).
 */
function seedAttachment(
  db: TestD1,
  input: { appId: string; installationId: number; workspaceId: string },
): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(input.appId, input.installationId, input.workspaceId, TS);
}

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(id, id, id, TS);
}

let nextGithubAppId = 8100;

/** One App row plus its bot and ownership row — the split's pair, no install state. */
function seedApp(
  db: TestD1,
  id: string,
  opts: { workspaceId?: string; scope?: "owned" | "shared"; name?: string } = {},
): void {
  nextGithubAppId += 1;
  const workspaceId = opts.workspaceId ?? OWNER;
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
          status, scope, shared_at, created_at, updated_at)
       VALUES (?, ?, ?, 'enc', 'enc', 'fixture', 'active', ?, ?, ?, ?)`,
    )
    .run(
      id,
      nextGithubAppId,
      opts.name ?? id,
      opts.scope ?? "owned",
      opts.scope === "shared" ? TS : null,
      TS,
      TS,
    );
  db.raw
    .prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
    .run(id, workspaceId);
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(id, workspaceId, opts.name ?? id, opts.scope ?? "owned", TS, TS);
}

/** A physical installation of an App; `bound` is the workspace its bind proved. */
function seedInstallation(
  db: TestD1,
  row: { appId: string; installationId: number; bound: string | null; removed?: boolean },
): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at, removed_at, bound_workspace_id)
       VALUES (?, ?, ?, 'acme', ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      row.appId,
      row.installationId,
      TS,
      row.removed ? "2026-02-01T00:00:00.000Z" : null,
      row.bound,
    );
}

function states(db: TestD1): Array<{ github_app_id: string; workspace_id: string }> {
  return db.raw
    .query("SELECT github_app_id, workspace_id FROM app_installations ORDER BY github_app_id, workspace_id")
    .all() as Array<{ github_app_id: string; workspace_id: string }>;
}

function chain(db: TestD1): Array<{ github_app_id: string; workspace_id: string; position: number; bot_id: string }> {
  return db.raw
    .query(
      `SELECT github_app_id, workspace_id, position, bot_id FROM app_install_bots
        ORDER BY github_app_id, workspace_id, position`,
    )
    .all() as Array<{ github_app_id: string; workspace_id: string; position: number; bot_id: string }>;
}

/**
 * The verified actor a bind requires. The write re-checks this user's CURRENT
 * owner/admin membership inside its own statement, so every direct store call
 * here names a real manager of the workspace it binds into.
 */
function binder(db: TestD1, workspaceId: string, role: "owner" | "admin" | "member" = "owner"): string {
  return seedWorkspaceMember(db, workspaceId, `binder-${workspaceId}`, role);
}

function count(db: TestD1, table: string, where = ""): number {
  return (db.raw.query(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number }).n;
}

function removedAt(db: TestD1, appId: string, installationId: number): string | null {
  const row = db.raw
    .query("SELECT removed_at FROM github_app_installations WHERE app_id = ? AND installation_id = ?")
    .get(appId, installationId) as { removed_at: string | null } | null;
  return row?.removed_at ?? null;
}

describe("createApp writes the owner's install state and its first chain row", () => {
  test("one state at zero installations and one chain row at position 1 naming the created bot", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);

    await store.createApp({
      id: "app-new",
      githubAppId: 9001,
      githubSlug: null,
      name: "app-new",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: OWNER,
      maxApps: null,
    });

    expect(states(db)).toEqual([{ github_app_id: "app-new", workspace_id: OWNER }]);
    expect(chain(db)).toEqual([
      { github_app_id: "app-new", workspace_id: OWNER, position: 1, bot_id: "app-new" },
    ]);
    // An install state is not a physical installation: the App has none yet.
    expect(count(db, "github_app_installations", "WHERE app_id = 'app-new'")).toBe(0);
    db.raw.close();
  });

  test("a refused creation (cap reached) writes no state and no chain row", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await store.createApp({
      id: "app-first",
      githubAppId: 9002,
      githubSlug: null,
      name: "app-first",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: OWNER,
      maxApps: null,
    });

    await expect(
      store.createApp({
        id: "app-over-cap",
        githubAppId: 9003,
        githubSlug: null,
        name: "app-over-cap",
        privateKeyEnc: "enc",
        webhookSecretEnc: "enc",
        createdBy: "acme",
        workspaceId: OWNER,
        maxApps: 1,
      }),
    ).rejects.toThrow(/createApp refused/);

    expect(states(db)).toEqual([{ github_app_id: "app-first", workspace_id: OWNER }]);
    expect(chain(db).map((row) => row.github_app_id)).toEqual(["app-first"]);
    db.raw.close();
  });
});

describe("bindInstallation writes the install state and copies the owner's chain", () => {
  /**
   * An App owned by `owner`, shared, whose owner chain holds a shared bot and
   * an owned bot — the two rows a consumer may mount — plus a third row the
   * consumer may not (a bot owned by someone else and not shared).
   */
  function bindWorld(): TestD1 {
    const db = createMigratedTestD1();
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedApp(db, "app-shared", { workspaceId: OWNER, scope: "shared" });
    seedApp(db, "bot-shared", { workspaceId: OTHER, scope: "shared" });
    seedApp(db, "bot-private", { workspaceId: OTHER, scope: "owned" });
    // The App owner's chain on its own App: positions 1..3.
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-shared', '${OWNER}', 1, 'app-shared'),
                ('app-shared', '${OWNER}', 2, 'bot-shared'),
                ('app-shared', '${OWNER}', 3, 'bot-private');`,
    );
    seedInstallation(db, { appId: "app-shared", installationId: 501, bound: null });
    return db;
  }

  test("a first bind creates exactly one state and copies the rows the consumer may mount", async () => {
    const db = bindWorld();

    expect(await createReviewBotsStore(db).bindInstallation("app-shared", 501, CONSUMER, binder(db, CONSUMER))).toBe("bound");

    expect(states(db)).toEqual([
      { github_app_id: "app-shared", workspace_id: OWNER },
      { github_app_id: "app-shared", workspace_id: CONSUMER },
    ]);
    // The owner's chain on this App holds a shared bot at 1 and 2 and a bot
    // owned by another workspace at 3; only the shared rows cross, and their
    // positions are the owner's own — never renumbered.
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER, position: 1, bot_id: "app-shared" },
      { github_app_id: "app-shared", workspace_id: CONSUMER, position: 2, bot_id: "bot-shared" },
    ]);
    db.raw.close();
  });

  test("a second bind of the same App neither rewrites the state nor appends a position-1 row", async () => {
    const db = bindWorld();
    const store = createReviewBotsStore(db);
    seedInstallation(db, { appId: "app-shared", installationId: 502, bound: null });

    await store.bindInstallation("app-shared", 501, CONSUMER, binder(db, CONSUMER));
    const afterFirst = { states: states(db), chain: chain(db) };
    expect(await store.bindInstallation("app-shared", 502, CONSUMER, binder(db, CONSUMER))).toBe("bound");

    // The fixed point: the state row is the same one, and the chain is
    // byte-identical — in particular no SECOND row at position 1.
    expect({ states: states(db), chain: chain(db) }).toEqual(afterFirst);
    expect(count(db, "app_install_bots", `WHERE workspace_id = '${CONSUMER}' AND position = 1`)).toBe(1);
    // The second installation did bind, though: only the aggregate was left alone.
    expect(
      db.raw
        .query(
          `SELECT installation_id FROM github_app_installations
            WHERE app_id = 'app-shared' AND bound_workspace_id = '${CONSUMER}'
            ORDER BY installation_id`,
        )
        .all(),
    ).toEqual([{ installation_id: 501 }, { installation_id: 502 }]);
    db.raw.close();
  });

  test("a chain with no usable owner row is created empty", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedApp(db, "app-bare", { workspaceId: OWNER, scope: "shared" });
    seedApp(db, "bot-private", { workspaceId: OTHER, scope: "owned" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-bare', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-bare', '${OWNER}', 1, 'bot-private');`,
    );
    seedInstallation(db, { appId: "app-bare", installationId: 601, bound: null });

    await createReviewBotsStore(db).bindInstallation("app-bare", 601, CONSUMER, binder(db, CONSUMER));

    expect(states(db)).toContainEqual({ github_app_id: "app-bare", workspace_id: CONSUMER });
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    // The empty chain is what the refusal (D41) reports, never a silent bot.
    db.raw.close();
  });

  test("a refused bind (already bound elsewhere) writes no state", async () => {
    const db = bindWorld();
    seedInstallation(db, { appId: "app-shared", installationId: 502, bound: OTHER });

    expect(await createReviewBotsStore(db).bindInstallation("app-shared", 502, CONSUMER, binder(db, CONSUMER))).toBe("bound_elsewhere");

    expect(states(db)).toEqual([{ github_app_id: "app-shared", workspace_id: OWNER }]);
    db.raw.close();
  });
});

describe("uninstall removes the aggregate only when the App is no longer installed", () => {
  /**
   * A consumer with two bound installations of a shared App it does not own,
   * plus that App owner's own chain — what a reinstall would copy.
   */
  function uninstallWorld(): TestD1 {
    const db = createMigratedTestD1();
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedApp(db, "app-shared", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', '${OTHER}', '${TS}'),
                ('app-shared', '${CONSUMER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-shared', '${OTHER}', 1, 'app-shared'),
                ('app-shared', '${CONSUMER}', 1, 'app-shared');`,
    );
    seedInstallation(db, { appId: "app-shared", installationId: 701, bound: CONSUMER });
    seedInstallation(db, { appId: "app-shared", installationId: 702, bound: CONSUMER });
    return db;
  }

  test("losing one of two installations keeps the state and its chain", async () => {
    const db = uninstallWorld();
    await createReviewBotsStore(db).markInstallationRemoved("app-shared", 701);

    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER },
    ]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER, position: 1, bot_id: "app-shared" },
    ]);
    // The installation row survives with its removal stamp; the bot never dies.
    expect(count(db, "github_app_installations", "WHERE app_id = 'app-shared'")).toBe(2);
    expect(count(db, "review_bots", "WHERE id = 'app-shared'")).toBe(1);
    db.raw.close();
  });

  test("losing the last installation removes the state and its chain, and touches nothing else", async () => {
    const db = uninstallWorld();
    const store = createReviewBotsStore(db);
    await store.markInstallationRemoved("app-shared", 701);
    await store.markInstallationRemoved("app-shared", 702);

    // The consumer's aggregate is gone; the OWNER's state and chain stand.
    expect(states(db)).toEqual([{ github_app_id: "app-shared", workspace_id: OTHER }]);
    expect(chain(db)).toEqual([
      { github_app_id: "app-shared", workspace_id: OTHER, position: 1, bot_id: "app-shared" },
    ]);
    expect(count(db, "github_app_installations", "WHERE app_id = 'app-shared'")).toBe(2);
    expect(count(db, "review_bots", "WHERE id = 'app-shared'")).toBe(1);
    db.raw.close();
  });

  test("a workspace that owns the App keeps its state and chain through a full uninstall", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-owned", { workspaceId: OWNER, scope: "owned" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-owned', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-owned', '${OWNER}', 1, 'app-owned');`,
    );
    seedInstallation(db, { appId: "app-owned", installationId: 801, bound: OWNER });
    const store = createReviewBotsStore(db);

    await store.markInstallationRemoved("app-owned", 801);

    expect(states(db)).toEqual([{ github_app_id: "app-owned", workspace_id: OWNER }]);
    expect(chain(db)).toEqual([
      { github_app_id: "app-owned", workspace_id: OWNER, position: 1, bot_id: "app-owned" },
    ]);
    db.raw.close();
  });

  test("the composite foreign key still refuses a chain row whose state is gone", async () => {
    const db = uninstallWorld();
    await createReviewBotsStore(db).markInstallationRemoved("app-shared", 701);
    await createReviewBotsStore(db).markInstallationRemoved("app-shared", 702);
    expect(count(db, "app_installations", `WHERE workspace_id = '${CONSUMER}'`)).toBe(0);

    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES ('app-shared', ?, 1, 'app-shared')",
        )
        .run(CONSUMER),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.raw.close();
  });

  test("a reinstall after a full uninstall starts from a fresh copy of the owner's chain", async () => {
    const db = uninstallWorld();
    const store = createReviewBotsStore(db);
    await store.markInstallationRemoved("app-shared", 701);
    await store.markInstallationRemoved("app-shared", 702);
    seedInstallation(db, { appId: "app-shared", installationId: 703, bound: null });

    expect(await store.bindInstallation("app-shared", 703, CONSUMER, binder(db, CONSUMER))).toBe("bound");
    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER },
    ]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER, position: 1, bot_id: "app-shared" },
    ]);
    db.raw.close();
  });
});

describe("the chain read batches its spend", () => {
  /**
   * The list route reads the chain and the spend through ONE aggregate for the
   * whole page. The assertion counts the statements the store issues for a
   * chain of N bots: with two rows it must stay the same as with one.
   */
  test("one chain query and one spend aggregate, whatever the chain length", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-a", { workspaceId: OTHER, scope: "shared" });
    seedApp(db, "app-b", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-a', '${OWNER}', '${TS}'), ('app-b', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-a', '${OWNER}', 1, 'app-a');`,
    );

    const queries: string[] = [];
    const recording = {
      prepare(query: string) {
        queries.push(query);
        return db.prepare(query);
      },
      batch: (statements: never[]) => db.batch(statements),
    };

    const one = await createReviewBotsStore(recording).listInstallChainBots(OWNER);
    expect(queries).toHaveLength(1);
    expect(one.get("app-a")).toHaveLength(1);
    // The Apps page's installation read is one statement too, never one per App.
    queries.length = 0;
    const installations = await createReviewBotsStore(recording).listBoundInstallationsByWorkspace(OWNER);
    expect(queries).toHaveLength(1);
    expect(installations.size).toBe(0);

    // A second chain row for another App changes neither count.
    db.raw.run(
      `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-b', '${OWNER}', 1, 'app-b');`,
    );
    queries.length = 0;
    const two = await createReviewBotsStore(recording).listInstallChainBots(OWNER);
    expect(queries).toHaveLength(1);
    expect(two.get("app-b")).toHaveLength(1);
    db.raw.close();
  });

  test("each chain row carries its bot's own name, provider, multiplier and availability", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-a", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-a', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-a', '${OWNER}', 1, 'app-a');
       UPDATE review_bots SET name = 'Acme Reviewer', description = 'deep passes', multiplier = 2.5
        WHERE id = 'app-a';`,
    );

    const chain = (await createReviewBotsStore(db).listInstallChainBots(OWNER)).get("app-a")!;
    expect(chain).toEqual([
      {
        position: 1,
        botId: "app-a",
        name: "Acme Reviewer",
        description: "deep passes",
        providerWorkspace: OTHER,
        owned: false,
        available: true,
        scope: "shared",
        multiplier: 2.5,
        effectiveMonthlyRp: null,
        archived: false,
        defaultChain: null,
        runtime: "omp",
      },
    ]);

    // A bot its owner stops sharing stays mounted and reads as unavailable.
    db.raw.run("UPDATE review_bots SET scope = 'owned' WHERE id = 'app-a'");
    const revoked = (await createReviewBotsStore(db).listInstallChainBots(OWNER)).get("app-a")!;
    expect(revoked[0]!.available).toBe(false);
    expect(revoked[0]!.scope).toBe("owned");
    db.raw.close();
  });

  /**
   * A retained chain row keeps the MOUNT and its history; it does not keep the
   * configuration the owner wrote after this workspace's relation ended. The
   * default selector and the runtime harness are owner configuration, so they
   * are withheld once the bot is unshared or archived.
   */
  test("a retained row withholds the default chain and the runtime once its bot is not available", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-a", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-a', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-a', '${OWNER}', 1, 'app-a');
       INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
         VALUES ('app-a', 'default', 'anthropic/claude', 1, '${TS}', '${TS}');`,
    );

    const live = (await createReviewBotsStore(db).listInstallChainBots(OWNER)).get("app-a")!;
    expect(live[0]).toMatchObject({ available: true, defaultChain: "anthropic/claude", runtime: "omp" });

    // Unshared: the mount stays, its configuration does not.
    db.raw.run("UPDATE review_bots SET scope = 'owned', sandbox_image_id = 'omp-2' WHERE id = 'app-a'");
    const unshared = (await createReviewBotsStore(db).listInstallChainBots(OWNER)).get("app-a")!;
    expect(unshared[0]).toMatchObject({
      position: 1,
      botId: "app-a",
      available: false,
      archived: false,
      // Availability and history survive; the new configuration does not.
      multiplier: 1,
      defaultChain: null,
      runtime: null,
    });
    db.raw.close();
  });

  test("an archived row lists its mount but never its configuration", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-a");
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-a', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-a', '${OWNER}', 1, 'app-a');
       INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
         VALUES ('app-a', 'default', 'anthropic/claude', 1, '${TS}', '${TS}');
       UPDATE review_bots SET archived_at = '${TS}' WHERE id = 'app-a';`,
    );

    const chain = (await createReviewBotsStore(db).listInstallChainBots(OWNER)).get("app-a")!;
    expect(chain[0]).toMatchObject({
      available: true,
      archived: true,
      defaultChain: null,
      runtime: null,
    });
    db.raw.close();
  });
});

describe("F1 — membership is the install state (D43 cutover)", () => {
  test("an owned App with no physical installation is installed", async () => {
    const db = createMigratedTestD1();
    const store = createReviewBotsStore(db);
    await store.createApp({
      id: "app-owned",
      githubAppId: 9500,
      githubSlug: null,
      name: "app-owned",
      privateKeyEnc: "enc",
      webhookSecretEnc: "enc",
      createdBy: "acme",
      workspaceId: OWNER,
      maxApps: null,
    });

    // No installation row exists, and the App is still the workspace's install.
    expect(count(db, "github_app_installations")).toBe(0);
    expect(await store.listInstalledBotIds(OWNER)).toEqual(["app-owned"]);
  });

  test("a live target with no install state is NOT installed", async () => {
    // The reverse direction: a target is a repository under an installation, so
    // it cannot be the membership authority.
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-targeted", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO review_targets (id, workspace_id, app_id, name, created_by, created_at, updated_at)
       VALUES ('t1', '${OWNER}', 'app-targeted', 'acme/widgets', 'fixture', '${TS}', '${TS}')`,
    );

    expect(await createReviewBotsStore(db).listInstalledBotIds(OWNER)).toEqual([]);
  });

  test("a bound installation with no install state is NOT installed", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER);
    seedApp(db, "app-bound", { workspaceId: OTHER, scope: "shared" });
    seedInstallation(db, { appId: "app-bound", installationId: 901, bound: OWNER });

    expect(await createReviewBotsStore(db).listInstalledBotIds(OWNER)).toEqual([]);
  });

  test("a retired workspace and a retired App contribute no membership", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-live", { workspaceId: OWNER });
    seedApp(db, "app-dead", { workspaceId: OWNER });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-live', '${OWNER}', '${TS}'), ('app-dead', '${OWNER}', '${TS}');
       UPDATE github_apps SET deleted_at = '2026-02-01T00:00:00.000Z' WHERE id = 'app-dead';`,
    );

    expect(await createReviewBotsStore(db).listInstalledBotIds(OWNER)).toEqual(["app-live"]);
  });
});

describe("F2 — a revived installation recreates its state and chain", () => {
  /** A shared App owned elsewhere, installed by CONSUMER and then fully uninstalled. */
  async function sweptWorld(): Promise<{ db: TestD1; ownerChain: string }> {
    const db = createMigratedTestD1();
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedApp(db, "app-shared", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', '${OTHER}', '${TS}'),
                ('app-shared', '${CONSUMER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-shared', '${OTHER}', 1, 'app-shared'),
                ('app-shared', '${CONSUMER}', 1, 'app-shared');`,
    );
    seedInstallation(db, { appId: "app-shared", installationId: 1501, bound: CONSUMER });
    await createReviewBotsStore(db).markInstallationRemoved("app-shared", 1501);
    expect(count(db, "app_installations", `WHERE workspace_id = '${CONSUMER}'`)).toBe(0);
    return { db, ownerChain: "app-shared" };
  }

  test("an authoritative upsert after a removal does NOT revive the row or its state", async () => {
    // GitHub mints a NEW installation id on reinstall, so a `created` event for a
    // tombstoned id is out-of-order delivery. Reviving it would let a claim bind
    // an installation GitHub no longer has.
    const { db } = await sweptWorld();
    const store = createReviewBotsStore(db);

    await store.upsertInstallation({
      appId: "app-shared",
      installationId: 1501,
      accountLogin: "acme",
      authoritative: true,
    });

    expect(removedAt(db, "app-shared", 1501)).not.toBeNull();
    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    db.raw.close();
  });

  test("a second authoritative upsert of the live row rewrites nothing", async () => {
    const { db } = await sweptWorld();
    const store = createReviewBotsStore(db);
    const input = { appId: "app-shared", installationId: 1501, accountLogin: "acme", authoritative: true };

    // The row must be live for this case; a fresh listing is what makes it so.
    db.raw.run("UPDATE github_app_installations SET removed_at = NULL WHERE app_id = 'app-shared' AND installation_id = 1501");
    await store.upsertInstallation(input);
    const afterRevival = { states: states(db), chain: chain(db) };
    await store.upsertInstallation(input);

    expect({ states: states(db), chain: chain(db) }).toEqual(afterRevival);
    db.raw.close();
  });

  test("an INFERRED upsert of a removed row writes no state", async () => {
    const { db } = await sweptWorld();

    await createReviewBotsStore(db).upsertInstallation({
      appId: "app-shared",
      installationId: 1501,
      accountLogin: "acme",
      authoritative: false,
    });

    // An inferred upsert never clears `removed_at`, so the row is not revived and
    // grants no install state.
    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    db.raw.close();
  });

  test("reconcile restores a state GitHub reports live again", async () => {
    const { db } = await sweptWorld();
    const store = createReviewBotsStore(db);
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();

    // A later page: nothing removed any more except the revival candidate.
    db.raw.run(
      `UPDATE github_app_installations
          SET removed_at = '2026-01-01T00:00:00.000Z'
        WHERE app_id = 'app-shared' AND installation_id = 1501`,
    );
    await store.reconcileInstallations("app-shared", [1501], observedAt);

    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER },
    ]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toHaveLength(1);
    db.raw.close();
  });

  test("a revived row for an App the workspace owns never duplicates the state", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-own", { workspaceId: OWNER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-own', '${OWNER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-own', '${OWNER}', 1, 'app-own');`,
    );
    seedInstallation(db, {
      appId: "app-own",
      installationId: 1601,
      bound: OWNER,
      removed: true,
    });

    await createReviewBotsStore(db).upsertInstallation({
      appId: "app-own",
      installationId: 1601,
      accountLogin: "acme",
      authoritative: true,
    });

    expect(states(db)).toEqual([{ github_app_id: "app-own", workspace_id: OWNER }]);
    expect(chain(db)).toEqual([
      { github_app_id: "app-own", workspace_id: OWNER, position: 1, bot_id: "app-own" },
    ]);
    db.raw.close();
  });
});

describe("F2 R2 — the revival decision lives inside the batch", () => {
  /**
   * The race the fix closes: a removal lands AFTER whatever the writer read and
   * BEFORE its batch runs, so a pre-batch "is this row removed?" answer is stale.
   * Each case runs the removing statement first and then the authoritative path,
   * which is the observable shape of that interleaving.
   */
  async function sweptByRemoval(): Promise<TestD1> {
    const db = createMigratedTestD1();
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedApp(db, "app-shared", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', '${OTHER}', '${TS}'), ('app-shared', '${CONSUMER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-shared', '${OTHER}', 1, 'app-shared'), ('app-shared', '${CONSUMER}', 1, 'app-shared');`,
    );
    seedInstallation(db, { appId: "app-shared", installationId: 1701, bound: CONSUMER });
    return db;
  }

  test("an authoritative upsert does not undo a removal that landed concurrently", async () => {
    const db = await sweptByRemoval();
    // The race: the removal runs between the writer's read and its batch.
    await createReviewBotsStore(db).markInstallationRemoved("app-shared", 1701);
    expect(count(db, "app_installations", `WHERE workspace_id = '${CONSUMER}'`)).toBe(0);

    await createReviewBotsStore(db).upsertInstallation({
      appId: "app-shared",
      installationId: 1701,
      accountLogin: "acme",
      authoritative: true,
    });

    // The removal stands: the batch's own predicate reads `removed_at` and grants
    // no state, so a refusal cannot be undone by a delayed event.
    expect(removedAt(db, "app-shared", 1701)).not.toBeNull();
    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    db.raw.close();
  });

  test("reconcile restores the state of a ROW THAT IS ALREADY LIVE, not a pre-read candidate", async () => {
    // This is the interleaving's end state: a removal swept the state between
    // whatever the writer read and its batch, and the row is live again by the
    // time the batch runs. A pre-batch candidate list ("removed_at IS NOT NULL")
    // would see a live row and restore nothing; the post-update predicate
    // ("removed_at IS NULL, still bound, GitHub reports it") restores it.
    const db = await sweptByRemoval();
    const store = createReviewBotsStore(db);
    await store.markInstallationRemoved("app-shared", 1701);
    expect(count(db, "app_installations", `WHERE workspace_id = '${CONSUMER}'`)).toBe(0);
    db.raw.run(
      `UPDATE github_app_installations SET removed_at = NULL
        WHERE app_id = 'app-shared' AND installation_id = 1701`,
    );
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();

    await store.reconcileInstallations("app-shared", [1701], observedAt);

    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER },
    ]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER, position: 1, bot_id: "app-shared" },
    ]);
    db.raw.close();
  });

  test("reconcile restores nothing for a row GitHub no longer reports", async () => {
    // The other side of the same predicate: a live row OUTSIDE the reported set
    // is about to be stamped removed by this very pass, so it must not get a
    // state it would only lose again.
    const db = await sweptByRemoval();
    const store = createReviewBotsStore(db);
    await store.markInstallationRemoved("app-shared", 1701);
    db.raw.run(
      `UPDATE github_app_installations SET removed_at = NULL
        WHERE app_id = 'app-shared' AND installation_id = 1701`,
    );
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();

    await store.reconcileInstallations("app-shared", [], observedAt);

    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([]);
    db.raw.close();
  });

  test("reconcile that clears nothing restores nothing and sweeps nothing", async () => {
    const db = await sweptByRemoval();
    const store = createReviewBotsStore(db);
    await store.bindInstallation("app-shared", 1701, CONSUMER, binder(db, CONSUMER));
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();
    const before = { states: states(db), chain: chain(db) };

    await store.reconcileInstallations("app-shared", [1701], observedAt);

    expect({ states: states(db), chain: chain(db) }).toEqual(before);
    db.raw.close();
  });
});

describe("F2 round 3 — several installations, one state, and only the chains this batch created", () => {
  /** A shared App owned elsewhere, with `count` installations bound to CONSUMER. */
  function multiInstallWorld(installations: readonly number[]): TestD1 {
    const db = createMigratedTestD1();
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedApp(db, "app-shared", { workspaceId: OTHER, scope: "shared" });
    db.raw.run(
      `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', '${OTHER}', '${TS}'),
                ('app-shared', '${CONSUMER}', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-shared', '${OTHER}', 1, 'app-shared'),
                ('app-shared', '${CONSUMER}', 1, 'app-shared');`,
    );
    for (const installationId of installations) {
      seedInstallation(db, { appId: "app-shared", installationId, bound: CONSUMER });
    }
    return db;
  }

  test("two revived installations of one App/workspace yield ONE state and one length-1 chain", async () => {
    const db = multiInstallWorld([1801, 1802]);
    const store = createReviewBotsStore(db);
    // Both removed in one pass: the sweep retires the aggregate, and the source
    // set for the revival then holds TWO rows for the same (App, workspace).
    await store.markInstallationRemoved("app-shared", 1801);
    await store.markInstallationRemoved("app-shared", 1802);
    expect(count(db, "app_installations", `WHERE workspace_id = '${CONSUMER}'`)).toBe(0);
    db.raw.run(
      `UPDATE github_app_installations SET removed_at = NULL
        WHERE app_id = 'app-shared' AND bound_workspace_id = '${CONSUMER}'`,
    );
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();

    // The batch must COMMIT: an undeduplicated insert would emit the same key
    // twice and abort on the composite primary key.
    await store.reconcileInstallations("app-shared", [1801, 1802], observedAt);

    expect(states(db).filter((row) => row.workspace_id === CONSUMER)).toEqual([
      { github_app_id: "app-shared", workspace_id: CONSUMER },
    ]);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toHaveLength(1);
    db.raw.close();
  });

  test("a workspace whose chain is intentionally EMPTY keeps it empty in the same batch", async () => {
    const db = multiInstallWorld([1901]);
    const store = createReviewBotsStore(db);
    await store.markInstallationRemoved("app-shared", 1901);
    // A third workspace holds a state with NO chain at all — a legal state (D35),
    // not a missing one — plus a live installation, so its row is in this pass
    // alongside CONSUMER's revival. It must receive no copy.
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-empty', 'ws-empty', 'E', '${TS}');
       INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', 'ws-empty', '${TS}');`,
    );
    seedInstallation(db, { appId: "app-shared", installationId: 1902, bound: "ws-empty" });
    expect(chain(db).filter((row) => row.workspace_id === "ws-empty")).toEqual([]);
    db.raw.run(
      `UPDATE github_app_installations SET removed_at = NULL
        WHERE app_id = 'app-shared' AND bound_workspace_id = '${CONSUMER}'`,
    );
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();

    await store.reconcileInstallations("app-shared", [1901, 1902], observedAt);

    // CONSUMER revived and got its copy; `ws-empty`'s chain stayed empty because
    // its state already existed. A borrowed `changes() > 0` count wrote into it.
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toHaveLength(1);
    expect(chain(db).filter((row) => row.workspace_id === "ws-empty")).toEqual([]);
    expect(states(db).filter((row) => row.workspace_id === "ws-empty")).toEqual([
      { github_app_id: "app-shared", workspace_id: "ws-empty" },
    ]);
    db.raw.close();
  });

  test("a pre-existing non-empty chain is left exactly as it was", async () => {
    const db = multiInstallWorld([2001]);
    const store = createReviewBotsStore(db);
    await store.markInstallationRemoved("app-shared", 2001);
    // A third workspace with a state and a CONFIGURED chain, plus its own live
    // installation so the sweep keeps it.
    db.raw.run(
      `INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-configured', 'ws-configured', 'C', '${TS}');
       INSERT INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-shared', 'ws-configured', '${TS}');
       INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-shared', 'ws-configured', 1, 'app-shared');`,
    );
    seedInstallation(db, { appId: "app-shared", installationId: 2002, bound: "ws-configured" });
    const before = chain(db).filter((row) => row.workspace_id === "ws-configured");
    expect(before).toHaveLength(1);
    db.raw.run(
      `UPDATE github_app_installations SET removed_at = NULL
        WHERE app_id = 'app-shared' AND bound_workspace_id = '${CONSUMER}'`,
    );
    await Bun.sleep(2);
    const observedAt = await store.currentTimestamp();

    await store.reconcileInstallations("app-shared", [2001, 2002], observedAt);

    // The configured chain is unchanged: a chain its workspace owns is never
    // rewritten by a revival elsewhere in the same batch.
    expect(chain(db).filter((row) => row.workspace_id === "ws-configured")).toEqual(before);
    expect(chain(db).filter((row) => row.workspace_id === CONSUMER)).toHaveLength(1);
    db.raw.close();
  });
});

const setupDatabases: TestD1[] = [];
afterEach(() => {
  for (const db of setupDatabases.splice(0)) db.raw.close();
});

function setupDb(): TestD1 {
  const db = createMigratedTestD1();
  setupDatabases.push(db);
  return db;
}

function readyBot(db: TestD1, id: string, workspaceId = OWNER, scope: "owned" | "shared" = "owned"): void {
  const image = enabledSandboxImages().find((entry) => entry.runtime === "omp")!;
  db.raw.prepare(`INSERT INTO review_bots
    (id, workspace_id, name, scope, sandbox_image_id, multiplier, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)`).run(id, workspaceId, id, scope, image.id, TS, TS);
  db.raw.prepare(`INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
    VALUES (?, 'default', 'openai/example', 1, ?, ?)`).run(id, TS, TS);
  db.raw.prepare(`INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, created_at)
    VALUES (?, 'openai', 'fixture', 'not-an-envelope', ?)`).run(id, TS);
}

function selection(db: TestD1, workspaceId = OWNER) {
  const state = db.raw.query(`SELECT bot_selection_confirmed_at FROM app_installations
    WHERE github_app_id = 'app' AND workspace_id = ?`).get(workspaceId) as { bot_selection_confirmed_at: string | null } | null;
  return {
    marker: state?.bot_selection_confirmed_at ?? null,
    bots: chain(db).filter((row) => row.github_app_id === "app" && row.workspace_id === workspaceId)
      .map((row) => row.bot_id),
  };
}

function confirmationWorld() {
  const db = setupDb();
  seedApp(db, "app");
  readyBot(db, "a");
  readyBot(db, "b");
  db.raw.prepare(`INSERT INTO app_installations (github_app_id, workspace_id, created_at)
    VALUES ('app', ?, ?)`).run(OWNER, TS);
  db.raw.prepare(`INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
    VALUES ('app', ?, 1, 'a')`).run(OWNER);
  seedInstallation(db, { appId: "app", installationId: 3001, bound: OWNER });
  const input = {
    appId: "app", workspaceId: OWNER, botIds: ["b", "a"],
    sharedBotEligibility: { allowed: true },
    confirmInstallation: true as const, actorUserId: binder(db, OWNER),
  };
  return { db, input, store: createReviewBotsStore(db) };
}

function beforeChainBatch(db: TestD1, action: () => void): TestD1 {
  let writing = false;
  return {
    ...db,
    prepare(sql) {
      if (sql.includes("DELETE FROM app_install_chain_guard")) writing = true;
      return db.prepare(sql);
    },
    async batch(statements) {
      if (writing) {
        writing = false;
        action();
      }
      return db.batch(statements);
    },
  };
}

describe("installation setup connection facts", () => {
  test("migration preserves existing state and ordered mounts without asserting consent", () => {
    const db = createTestD1();
    setupDatabases.push(db);
    const migration = "0134_app_installation_confirmation.sql";
    applyMigration(db.raw, migrationsAfter(2).filter((name) => Number(name.slice(0, 4)) < Number(migration.slice(0, 4))));
    seedApp(db, "app");
    readyBot(db, "a");
    db.raw.prepare(`INSERT INTO app_installations (github_app_id, workspace_id, created_at)
      VALUES ('app', ?, ?)`).run(OWNER, TS);
    db.raw.prepare(`INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
      VALUES ('app', ?, 7, 'a')`).run(OWNER);
    applyMigration(db.raw, [migration]);
    expect(selection(db)).toEqual({ marker: null, bots: ["a"] });
    expect(chain(db)[0]?.position).toBe(7);
    expect(db.raw.query("SELECT created_at FROM app_installations").get()).toEqual({ created_at: TS });
  });

  test("owner state is not connected; live owned and shared unbound candidates grant no authority", async () => {
    const { db, store } = confirmationWorld();
    db.raw.run("DELETE FROM github_app_installations");
    seedWorkspace(db, OTHER);
    seedApp(db, "shared", { workspaceId: OTHER, scope: "shared" });
    seedApp(db, "private", { workspaceId: OTHER });
    for (const appId of ["app", "shared", "private"]) {
      seedInstallation(db, { appId, installationId: 3101, bound: null });
    }
    seedInstallation(db, { appId: "app", installationId: 3102, bound: OTHER });
    seedInstallation(db, { appId: "app", installationId: 3103, bound: null, removed: true });
    const facts = await store.readInstallationSetupFacts(OWNER);
    expect(facts.get("app")).toMatchObject({ connected: false, botIds: ["a"], botSelectionConfirmedAt: null });
    expect(facts.get("app")?.connected).toBe(false);
    expect(facts.get("shared")?.connected).toBe(false);
    expect(facts.has("private")).toBe(false);
    expect(await store.replaceInstallChain({ appId: "shared", workspaceId: OWNER, botIds: ["a"], sharedBotEligibility: { allowed: true }, confirmInstallation: true, actorUserId: binder(db, OWNER) })).toBe("not_installer");
  });

  test("a bound or attached installation connects without a webhook; removed or foreign ones do not", async () => {
    const { db, store } = confirmationWorld();
    seedWorkspace(db, OTHER);
    expect((await store.readInstallationSetupFacts(OWNER)).get("app")?.connected).toBe(true);
    db.raw.run("DELETE FROM github_app_installations");
    seedAttachment(db, { appId: "app", installationId: 3201, workspaceId: OWNER });
    expect((await store.readInstallationSetupFacts(OWNER)).get("app")?.connected).toBe(true);
    expect(count(db, "github_app_installations")).toBe(0);
    seedInstallation(db, { appId: "app", installationId: 3201, bound: null, removed: true });
    expect((await store.readInstallationSetupFacts(OWNER)).get("app")?.connected).toBe(false);
    db.raw.prepare("UPDATE workspace_installations SET workspace_id = ?").run(OTHER);
    db.raw.run("DELETE FROM github_app_installations");
    expect((await store.readInstallationSetupFacts(OWNER)).get("app")?.connected).toBe(false);
    expect(selection(db).marker).toBeNull();
  });

  test("facts batch all Apps and retain raw mount IDs when display joins omit retired Bots", async () => {
    const { db } = confirmationWorld();
    seedApp(db, "second");
    db.raw.prepare("UPDATE review_bots SET deleted_at = ? WHERE id = 'a'").run(TS);
    let reads = 0;
    const observed = { ...db, prepare(sql: string) { reads += 1; return db.prepare(sql); } };
    const store = createReviewBotsStore(observed);
    const facts = await store.readInstallationSetupFacts(OWNER);
    const firstReads = reads;
    expect(facts.get("app")?.botIds).toEqual(["a"]);
    expect((await store.listInstallChainBots(OWNER)).get("app")).toBeUndefined();
    seedApp(db, "third");
    reads = 0;
    expect((await store.readInstallationSetupFacts(OWNER)).has("third")).toBe(true);
    expect(reads).toBe(firstReads);
    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = ?").run(TS, OWNER);
    expect((await store.readInstallationSetupFacts(OWNER)).size).toBe(0);
  });

  test("create, bind and attachment copies stay unconfirmed", async () => {
    const db = setupDb();
    const store = createReviewBotsStore(db);
    await store.createApp({ id: "app", githubAppId: 9901, githubSlug: null, name: "app",
      privateKeyEnc: "enc", webhookSecretEnc: "enc", createdBy: "fixture", workspaceId: OWNER, maxApps: null });
    expect(selection(db)).toEqual({ marker: null, bots: ["app"] });
    db.raw.run("UPDATE github_apps SET scope = 'shared'; UPDATE review_bots SET scope = 'shared'");
    seedWorkspace(db, CONSUMER);
    seedWorkspace(db, OTHER);
    seedInstallation(db, { appId: "app", installationId: 3301, bound: null });
    expect(await store.bindInstallation("app", 3301, CONSUMER, binder(db, CONSUMER))).toBe("bound");
    expect(selection(db, CONSUMER)).toEqual({ marker: null, bots: ["app"] });
    // An attachment row written outside `attachInstallations` copies no chain:
    // only that batch creates the state and the mounts.
    seedAttachment(db, { appId: "app", installationId: 3302, workspaceId: OTHER });
    expect(selection(db, OTHER)).toEqual({ marker: null, bots: [] });
  });
});

describe("explicit installation confirmation", () => {
  test("confirms ordered ready mounts, safely replays and survives additional installations", async () => {
    const { db, store, input } = confirmationWorld();
    expect(await store.replaceInstallChain(input)).toBe("ok");
    expect(selection(db).bots).toEqual(["b", "a"]);
    expect(selection(db).marker).not.toBeNull();
    const confirmed = selection(db);
    expect(await store.replaceInstallChain(input)).toBe("ok");
    expect(selection(db)).toEqual(confirmed);
    seedInstallation(db, { appId: "app", installationId: 3002, bound: OWNER });
    await store.markInstallationRemoved("app", 3001);
    expect((await store.readInstallationSetupFacts(OWNER)).get("app")).toMatchObject({
      connected: true, botSelectionConfirmedAt: confirmed.marker, botIds: ["b", "a"],
    });
    await store.markInstallationRemoved("app", 3002);
    expect((await store.readInstallationSetupFacts(OWNER)).get("app")?.connected).toBe(false);
    expect(selection(db)).toEqual(confirmed);
  });

  test("an attachment before the webhook permits confirmation", async () => {
    const { db, store, input } = confirmationWorld();
    db.raw.run("DELETE FROM github_app_installations");
    seedAttachment(db, { appId: "app", installationId: 3401, workspaceId: OWNER });
    expect(await store.replaceInstallChain(input)).toBe("ok");
    expect(selection(db).marker).not.toBeNull();
  });

  test.each([
    ["empty", [], "invalid_selection"],
    ["duplicate", ["a", "a"], "invalid_selection"],
    ["blank", [""], "invalid_selection"],
    ["name-only", ["app"], "bot_not_ready"],
    ["missing", ["missing"], "bot_not_ready"],
  ] as const)("%s selection preserves the previous mounts and marker", async (_name, botIds, result) => {
    const { db, store, input } = confirmationWorld();
    expect(await store.replaceInstallChain(input)).toBe("ok");
    const before = selection(db);
    expect(await store.replaceInstallChain({ ...input, botIds })).toBe(result);
    expect(selection(db)).toEqual(before);
  });

  test.each(["archived", "unshared", "keyless"] as const)("already mounted %s Bot cannot be reconfirmed", async (condition) => {
    const { db, store, input } = confirmationWorld();
    seedWorkspace(db, OTHER);
    expect(await store.replaceInstallChain(input)).toBe("ok");
    const before = selection(db);
    if (condition === "archived") db.raw.prepare("UPDATE review_bots SET archived_at = ? WHERE id = 'b'").run(TS);
    if (condition === "unshared") db.raw.prepare("UPDATE review_bots SET workspace_id = ? WHERE id = 'b'").run(OTHER);
    if (condition === "keyless") db.raw.run("DELETE FROM bot_provider_keys WHERE bot_id = 'b'");
    expect(await store.replaceInstallChain(input)).toBe("bot_not_ready");
    expect(selection(db)).toEqual(before);
  });

  test("confirmation applies the cap even to previously mounted rows; ordinary retention still works", async () => {
    const { db, store, input } = confirmationWorld();
    expect(await store.replaceInstallChain(input)).toBe("ok");
    db.raw.prepare("UPDATE review_bots SET multiplier = ? WHERE id IN ('a', 'b')").run(CHAIN_MULTIPLIER_MAX);
    const before = selection(db);
    expect(await store.replaceInstallChain(input)).toBe("chain_too_large");
    expect(selection(db)).toEqual(before);
    expect(await store.replaceInstallChain({ appId: "app", workspaceId: OWNER, botIds: input.botIds, sharedBotEligibility: { allowed: true } })).toBe("ok");
    expect(selection(db)).toEqual(before);
  });

  test.each([
    ["demotion", "UPDATE workspace_members SET role = 'member'", "not_manager"],
    ["retired workspace", `UPDATE workspaces SET deleted_at = '${TS}' WHERE id = '${OWNER}'`, "not_manager"],
    ["lost connection", `UPDATE github_app_installations SET removed_at = '${TS}'`, "not_connected"],
    ["foreign binding", `UPDATE github_app_installations SET bound_workspace_id = '${OTHER}'`, "not_connected"],
    ["retired App", `UPDATE github_apps SET deleted_at = '${TS}' WHERE id = 'app'`, "not_installer"],
    ["archived Bot", `UPDATE review_bots SET archived_at = '${TS}' WHERE id = 'b'`, "bot_unavailable"],
    ["lost Bot access", `UPDATE review_bots SET workspace_id = '${OTHER}' WHERE id = 'b'`, "bot_unavailable"],
    ["retired Bot owner", `UPDATE workspaces SET deleted_at = '${TS}' WHERE id = '${OTHER}'`, "bot_unavailable"],
    ["cap changed", `UPDATE review_bots SET multiplier = ${CHAIN_MULTIPLIER_MAX} WHERE id IN ('a', 'b')`, "chain_too_large"],
  ] as const)("%s between readiness and write cannot partially replace or stamp", async (name, sql, result) => {
    const { db, store, input } = confirmationWorld();
    seedWorkspace(db, OTHER);
    if (name === "retired Bot owner") db.raw.prepare("UPDATE review_bots SET workspace_id = ?, scope = 'shared' WHERE id = 'b'").run(OTHER);
    expect(await store.replaceInstallChain({ ...input, botIds: ["a"] })).toBe("ok");
    const before = selection(db);
    const raced = createReviewBotsStore(beforeChainBatch(db, () => db.raw.run(sql!)));
    expect(await raced.replaceInstallChain(input)).toBe(result);
    expect(selection(db)).toEqual(before);
    expect(count(db, "app_install_chain_guard")).toBe(0);
  });

  test("missing install state and foreign workspace cannot stamp", async () => {
    const { db, store, input } = confirmationWorld();
    seedWorkspace(db, OTHER);
    const before = selection(db);
    expect(await store.replaceInstallChain({ ...input, workspaceId: OTHER })).toBe("not_manager");
    expect(await store.replaceInstallChain({ ...input, workspaceId: OTHER, actorUserId: binder(db, OTHER) })).toBe("not_installer");
    expect(selection(db)).toEqual(before);
    const raced = createReviewBotsStore(beforeChainBatch(db, () => {
      db.raw.run("DELETE FROM app_install_bots");
      db.raw.run("DELETE FROM app_installations");
    }));
    expect(await raced.replaceInstallChain(input)).toBe("not_installer");
    expect(count(db, "app_installations")).toBe(0);
    expect(chain(db)).toEqual([]);
  });

  test("losing the last attachment inside the write boundary refuses confirmation", async () => {
    const { db, store, input } = confirmationWorld();
    db.raw.run("DELETE FROM github_app_installations");
    seedAttachment(db, { appId: "app", installationId: 3501, workspaceId: OWNER });
    expect(await store.replaceInstallChain({ ...input, botIds: ["a"] })).toBe("ok");
    const before = selection(db);
    const raced = createReviewBotsStore(
      beforeChainBatch(db, () => db.raw.run("DELETE FROM workspace_installations")),
    );
    expect(await raced.replaceInstallChain(input)).toBe("not_connected");
    expect(selection(db)).toEqual(before);
  });

  test("readiness infrastructure errors reject rather than returning unavailable", async () => {
    const { db, input } = confirmationWorld();
    const before = selection(db);
    const failure = new Error("readiness storage failed");
    const store = createReviewBotsStore({ ...db, prepare(sql) {
      if (sql.includes("SELECT b.id, b.workspace_id, b.sandbox_image_id")) throw failure;
      return db.prepare(sql);
    } });
    await expect(store.replaceInstallChain(input)).rejects.toBe(failure);
    expect(selection(db)).toEqual(before);
  });

  test("write failure after marker update rolls back both marker and mounts", async () => {
    const { db, store, input } = confirmationWorld();
    const before = selection(db);
    db.raw.run(`CREATE TRIGGER reject_mount BEFORE INSERT ON app_install_bots
      BEGIN SELECT RAISE(ABORT, 'mount storage failed'); END`);
    await expect(store.replaceInstallChain(input)).rejects.toThrow("mount storage failed");
    expect(selection(db)).toEqual(before);
  });

  test("ordinary same-order resave keeps confirmation, while reorder, addition and removal clear it", async () => {
    const { db, store, input } = confirmationWorld();
    expect(await store.replaceInstallChain(input)).toBe("ok");
    const before = selection(db);
    db.raw.run("UPDATE app_install_bots SET position = position + 10");
    expect(await store.replaceInstallChain({ appId: "app", workspaceId: OWNER, botIds: input.botIds, sharedBotEligibility: { allowed: true } })).toBe("ok");
    expect(selection(db)).toEqual(before);
    for (const botIds of [["a", "b"], ["a"], []]) {
      expect(await store.replaceInstallChain(input)).toBe("ok");
      expect(await store.replaceInstallChain({ appId: "app", workspaceId: OWNER, botIds, sharedBotEligibility: { allowed: true } })).toBe("ok");
      expect(selection(db)).toEqual({ marker: null, bots: botIds });
    }
    expect(await store.replaceInstallChain({ ...input, botIds: ["a"] })).toBe("ok");
    expect(await store.replaceInstallChain({ appId: "app", workspaceId: OWNER, botIds: ["a", "b"], sharedBotEligibility: { allowed: true } })).toBe("ok");
    expect(selection(db)).toEqual({ marker: null, bots: ["a", "b"] });
  });

  test("ordinary retained unavailable rows can be reordered or removed, but not added", async () => {
    const { db, store, input } = confirmationWorld();
    seedWorkspace(db, OTHER);
    expect(await store.replaceInstallChain(input)).toBe("ok");
    db.raw.prepare("UPDATE review_bots SET workspace_id = ? WHERE id = 'b'").run(OTHER);
    db.raw.prepare("UPDATE review_bots SET archived_at = ? WHERE id = 'a'").run(TS);
    const edit = (botIds: string[]) => store.replaceInstallChain({ appId: "app", workspaceId: OWNER, botIds, sharedBotEligibility: { allowed: true } });
    expect(await edit(["a", "b"])).toBe("ok");
    expect(selection(db)).toEqual({ marker: null, bots: ["a", "b"] });
    expect(await edit(["a"])).toBe("ok");
    const before = selection(db);
    expect(await edit(["a", "b"])).toBe("bot_unavailable");
    expect(selection(db)).toEqual(before);
    expect(await edit([])).toBe("ok");
    expect(selection(db).bots).toEqual([]);
  });
});
