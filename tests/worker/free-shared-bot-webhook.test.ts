import { describe, expect, test } from "bun:test";
import type { DashboardD1 } from "../../src/dashboard/users";
import { createUser } from "../../src/dashboard/users";
import {
  selectReviewBot,
  type RelayInput,
} from "../../src/worker/select-review-bot";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const TS = "2026-01-01T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

async function seedOwner(db: TestD1, daysOld: number | null): Promise<void> {
  await createUser(db, { login: "owner", role: "member" });
  db.raw.run(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT 'default', id, 'owner', datetime('now') FROM users WHERE github_login = 'owner'`);
  if (daysOld !== null) {
    db.raw
      .prepare("UPDATE users SET github_created_at = ? WHERE github_login = 'owner'")
      .run(daysAgo(daysOld));
  }
}

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(id, id, id, TS);
}

function seedApp(db: TestD1, appId: string): void {
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, deleted_at, created_at, updated_at)
       VALUES (?, ?, 1, ?, 'k', 'w', 'tester', 'active', 'owned', NULL, ?, ?)`,
    )
    .run(appId, appId, appId, TS, TS);
}

function seedBot(
  db: TestD1,
  input: { id: string; workspaceId: string; scope: "owned" | "shared"; multiplier?: number },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.id, input.workspaceId, input.id, input.scope, input.multiplier ?? 10, TS, TS);
}

function mountChain(db: TestD1, appId: string, botIds: readonly string[]): void {
  db.raw
    .prepare(
      "INSERT OR REPLACE INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, 'default', ?)",
    )
    .run(appId, TS);
  botIds.forEach((botId, index) => {
    db.raw
      .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, 'default', ?, ?)")
      .run(appId, index + 1, botId);
  });
}

function seedCatalog(db: TestD1, planId: "free" | "pro", rpPerCredit = 20): void {
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, ?, ?, ?, 5, 0, 1, 1000000000, 0, ?, 500, ?)`,
    )
    .run(`${planId}:${TS}`, planId, TS, planId === "free" ? 0 : 2900, rpPerCredit, TS);
}

function seedSubscription(db: TestD1, planId: "free" | "pro"): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES ('default', ?, 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
    )
    .run(planId, TS, TS);
}

function seedCredits(db: TestD1, micros = 1_000_000_000): void {
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, 'default', 'top_up', ?, ?, NULL, 1, NULL, NULL, ?)`,
    )
    .run(`lot-${crypto.randomUUID()}`, micros, micros, TS);
}

function seedRuntime(db: TestD1, key: string, value: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, 'fixture')`,
    )
    .run(key, value, TS);
}

function relayInput(db: TestD1, mode: "saas" | "self-hosted" = "saas"): RelayInput {
  return {
    db: db as unknown as DashboardD1,
    mode,
    target: {
      id: "target-1",
      workspace_id: "default",
      app_id: "app-1",
      name: "target-1",
      repo_id: null,
      repo_owner: "acme",
      repo_name: "widgets",
      review_level: "deep",
      check_min_score: 70,
      review_enabled: 1,
      review_drafts: 1,
      review_trigger_mode: "every_push",
      created_by: "tester",
      created_at: TS,
      updated_at: TS,
    } as RelayInput["target"],
    now: new Date(),
    level: "deep",
  };
}

async function freeWorld(ownerDays: number | null, chain: readonly string[]): Promise<TestD1> {
  const db = createMigratedTestD1();
  await seedOwner(db, ownerDays);
  seedWorkspace(db, "provider");
  seedApp(db, "app-1");
  for (const botId of chain) {
    if (botId === "own-bot") seedBot(db, { id: botId, workspaceId: "default", scope: "owned" });
    else seedBot(db, { id: botId, workspaceId: "provider", scope: "shared" });
  }
  mountChain(db, "app-1", chain);
  seedCatalog(db, "free");
  seedCredits(db);
  return db;
}

function proWorld(ownerDays: number | null, chain: readonly string[]): Promise<TestD1> {
  const db = createMigratedTestD1();
  return (async () => {
    await seedOwner(db, ownerDays);
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    for (const botId of chain) {
      if (botId === "own-bot") seedBot(db, { id: botId, workspaceId: "default", scope: "owned" });
      else seedBot(db, { id: botId, workspaceId: "provider", scope: "shared" });
    }
    mountChain(db, "app-1", chain);
    seedSubscription(db, "pro");
    seedCatalog(db, "pro");
    seedCredits(db);
    return db;
  })();
}

describe("selectReviewBot — Free shared-bot GitHub age gate", () => {
  test("Free 5-day owner is refused the shared bot and falls through to an own bot", async () => {
    const sharedOnly = await freeWorld(5, ["shared-bot"]);
    expect(await selectReviewBot(relayInput(sharedOnly))).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "account_too_new" },
    });
    sharedOnly.raw.close();

    const ownFallback = await freeWorld(5, ["shared-bot", "own-bot"]);
    expect(await selectReviewBot(relayInput(ownFallback))).toEqual({
      kind: "selected",
      botId: "own-bot",
    });
    ownFallback.raw.close();
  });

  test("Free unverified owner (null github_created_at) is refused the shared bot", async () => {
    const db = await freeWorld(null, ["shared-bot"]);
    expect(await selectReviewBot(relayInput(db))).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "account_age_unverified" },
    });
    db.raw.close();
  });

  test("age refusal precedes quota reads: missing quota rows still refuse cleanly", async () => {
    const db = await freeWorld(5, ["shared-bot"]);
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();
    expect(await selectReviewBot(relayInput(db))).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "account_too_new" },
    });
    db.raw.close();
  });

  test("Free 30-day owner is admitted; threshold 0 admits a 5-day owner", async () => {
    const eligible = await freeWorld(30, ["shared-bot"]);
    expect(await selectReviewBot(relayInput(eligible))).toEqual({
      kind: "selected",
      botId: "shared-bot",
    });
    eligible.raw.close();

    const disabledAge = await freeWorld(5, ["shared-bot"]);
    seedRuntime(disabledAge, "platform.free_shared_bot_min_github_age_days", "0");
    expect(await selectReviewBot(relayInput(disabledAge))).toEqual({
      kind: "selected",
      botId: "shared-bot",
    });
    disabledAge.raw.close();
  });

  test("platform switch off refuses Free shared bots even for an old owner; own still selected", async () => {
    const db = await freeWorld(30, ["shared-bot", "own-bot"]);
    seedRuntime(db, "platform.free_shared_bot_allowed", "0");
    expect(await selectReviewBot(relayInput(db))).toEqual({
      kind: "selected",
      botId: "own-bot",
    });
    db.raw.close();
  });

  test("platform switch off refuses a shared-only Free chain with the platform-disabled reason", async () => {
    const db = await freeWorld(30, ["shared-bot"]);
    seedRuntime(db, "platform.free_shared_bot_allowed", "0");
    expect(await selectReviewBot(relayInput(db))).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "disabled_by_platform" },
    });
    db.raw.close();
  });

  test("own-only chains are never gated", async () => {
    const db = await freeWorld(5, ["own-bot"]);
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();
    expect(await selectReviewBot(relayInput(db))).toEqual({
      kind: "selected",
      botId: "own-bot",
    });
    db.raw.close();
  });
});

describe("selectReviewBot — Pro and self-hosted never age-blocked", () => {
  test("Pro owner with a 5-day-old account still selects the shared bot", async () => {
    const db = await proWorld(5, ["shared-bot"]);
    expect(await selectReviewBot(relayInput(db))).toEqual({
      kind: "selected",
      botId: "shared-bot",
    });
    db.raw.close();
  });

  test("self-hosted owner with a 5-day-old account still selects the shared bot", async () => {
    const db = await freeWorld(5, ["shared-bot"]);
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();
    expect(await selectReviewBot(relayInput(db, "self-hosted"))).toEqual({
      kind: "selected",
      botId: "shared-bot",
    });
    db.raw.close();
  });
});
