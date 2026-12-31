import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import type { DashboardD1, DashboardD1Statement } from "../../src/dashboard/users";
import type { D1StatementLike } from "../../src/store/types";
import {
  readChain,
  selectReviewBot,
  selectReviewBotChain,
  type RelayInput,
} from "../../src/worker/select-review-bot";
import {
  FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY,
} from "../../src/dashboard/runtime-config-store";

const TS = "2026-10-24T00:00:00.000Z";
const PRO_CATALOG_ID = `pro:${TS}`;
const FREE_CATALOG_ID = `free:${TS}`;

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
  input: {
    id: string;
    workspaceId: string;
    scope: "owned" | "shared";
    multiplier?: number;
    monthlyRp?: number | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, multiplier, monthly_rp, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.id,
      input.scope,
      input.multiplier ?? 10,
      input.monthlyRp ?? null,
      TS,
      TS,
    );
}

function mountChain(db: TestD1, appId: string, workspaceId: string, botIds: readonly string[]): void {
  db.raw
    .prepare(
      "INSERT OR REPLACE INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, ?)",
    )
    .run(appId, workspaceId, TS);
  db.raw
    .prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?")
    .run(appId, workspaceId);
  botIds.forEach((botId, index) => {
    db.raw
      .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, ?, ?)")
      .run(appId, workspaceId, index + 1, botId);
  });
}

function relayInput(db: TestD1, appId: string, workspaceId = "default"): RelayInput {
  return {
    db: db as unknown as DashboardD1,
    mode: "saas",
    target: {
      id: `target-${appId}`,
      workspace_id: workspaceId,
      app_id: appId,
      name: `target-${appId}`,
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

function seedProBilling(db: TestD1, rpPerCredit = 20): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
       VALUES ('default', 'pro', 'active', ?, ?)`,
    )
    .run(TS, TS);
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, 'pro', ?, 2900, 5, 10, 1, 1000000000, 0, ?, 500, ?)`,
    )
    .run(PRO_CATALOG_ID, TS, rpPerCredit, TS);
}

function seedFreeCatalog(db: TestD1, rpPerCredit = 20): void {
  db.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, 'free', ?, 0, 5, 1, 1, 100000000, 0, ?, 500, ?)`,
    )
    .run(FREE_CATALOG_ID, TS, rpPerCredit, TS);
}

function seedCreditLot(db: TestD1, micros: number): void {
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, 'default', 'top_up', ?, ?, NULL, 1, NULL, NULL, ?)`,
    )
    .run(`lot-${crypto.randomUUID()}`, micros, micros, TS);
}

function setFreeSharedBotSetting(db: TestD1, key: string, value: string): void {
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, 'tester')`,
    )
    .run(key, value, TS);
}

/** Records every statement a call issues, for zero-read statement counting. */
function countingDb(db: TestD1): { d1: DashboardD1; statements: () => string[] } {
  const log: string[] = [];
  const d1: DashboardD1 = {
    prepare(query: string): DashboardD1Statement {
      log.push(query.replace(/\s+/g, " ").trim());
      const inner = db.prepare(query) as unknown as D1StatementLike;
      return inner as unknown as DashboardD1Statement;
    },
    async batch(statements: D1StatementLike[]) {
      log.push(`batch(${statements.length})`);
      return db.batch(statements as unknown as D1StatementLike[]);
    },
  } as unknown as DashboardD1;
  return { d1, statements: () => log };
}

const QUOTA_TABLE =
  /quota_profile|usage_events|workspace_quota_binding|bot_quota_overrides|workspace_subscriptions|plans|billing_credit_lots|billing_credit_holds|billing_catalog_versions/i;

describe("selectReviewBotChain — ordering and window options", () => {
  test("collects every eligible candidate in chain order", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared-a", workspaceId: "provider", scope: "shared" });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    seedBot(db, { id: "bot-shared-b", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-shared-a", "bot-own", "bot-shared-b"]);
    seedProBilling(db);
    seedCreditLot(db, 3_000_000);

    const outcome = await selectReviewBotChain(relayInput(db, "app-1"));
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") {
      expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-shared-a", "bot-own", "bot-shared-b"]);
      expect(outcome.bots.map((bot) => bot.position)).toEqual([1, 2, 3]);
    }
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "selected",
      botId: "bot-shared-a",
    });
    db.raw.close();
  });

  test("afterBotId skips rows at or before that bot's position", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    for (const id of ["bot-a", "bot-b", "bot-c"]) {
      seedBot(db, { id, workspaceId: "default", scope: "owned" });
    }
    mountChain(db, "app-1", "default", ["bot-a", "bot-b", "bot-c"]);

    const after = await selectReviewBotChain(relayInput(db, "app-1"), { afterBotId: "bot-a" });
    expect(after.kind).toBe("selected");
    if (after.kind === "selected") expect(after.bots.map((bot) => bot.botId)).toEqual(["bot-b", "bot-c"]);

    expect(await selectReviewBotChain(relayInput(db, "app-1"), { afterBotId: "bot-c" })).toEqual({
      kind: "refused",
      refusal: { kind: "no-review-bot" },
    });
    expect(await selectReviewBotChain(relayInput(db, "app-1"), { afterBotId: "bot-missing" })).toEqual({
      kind: "refused",
      refusal: { kind: "no-review-bot" },
    });
    db.raw.close();
  });

  test("excludeBotIds skips excluded bots and an all-excluded chain refuses", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    for (const id of ["bot-a", "bot-b", "bot-c"]) {
      seedBot(db, { id, workspaceId: "default", scope: "owned" });
    }
    mountChain(db, "app-1", "default", ["bot-a", "bot-b", "bot-c"]);

    const outcome = await selectReviewBotChain(relayInput(db, "app-1"), {
      excludeBotIds: new Set(["bot-b"]),
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-a", "bot-c"]);

    expect(
      await selectReviewBotChain(relayInput(db, "app-1"), {
        excludeBotIds: new Set(["bot-a", "bot-b", "bot-c"]),
      }),
    ).toEqual({ kind: "refused", refusal: { kind: "no-review-bot" } });
    db.raw.close();
  });

  test("combines afterBotId and excludeBotIds", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    for (const id of ["bot-a", "bot-b", "bot-c"]) {
      seedBot(db, { id, workspaceId: "default", scope: "owned" });
    }
    mountChain(db, "app-1", "default", ["bot-a", "bot-b", "bot-c"]);

    const outcome = await selectReviewBotChain(relayInput(db, "app-1"), {
      afterBotId: "bot-a",
      excludeBotIds: new Set(["bot-c"]),
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-b"]);
    db.raw.close();
  });
});

describe("selectReviewBotChain — own-bot zero-read shortcut", () => {
  test("an own-bot-only chain reads the chain and nothing else", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned", monthlyRp: 1 });
    seedBot(db, { id: "bot-own-2", workspaceId: "default", scope: "owned", monthlyRp: 1 });
    mountChain(db, "app-1", "default", ["bot-own", "bot-own-2"]);
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'free', 'active', ?, ?)`,
      )
      .run(TS, TS);

    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBotChain({ ...relayInput(db, "app-1"), db: d1 });

    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-own", "bot-own-2"]);
    const issued = statements();
    expect(issued).toHaveLength(1);
    expect(issued[0]).toContain("app_install_bots");
    expect(issued.filter((sql) => QUOTA_TABLE.test(sql))).toEqual([]);
    db.raw.close();
  });

  test("an own bot reached past an exhausted shared bot issues no quota read after it", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    seedProBilling(db);
    seedCreditLot(db, 3_000_000);

    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBotChain({ ...relayInput(db, "app-1"), db: d1 });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-own"]);

    const issued = statements();
    const lastQuota = issued.reduce((last, sql, index) => (QUOTA_TABLE.test(sql) ? index : last), -1);
    expect(lastQuota).toBeGreaterThanOrEqual(0);
    expect(issued.slice(lastQuota + 1)).toEqual([]);
    db.raw.close();
  });

  test("self-hosted selects every own and shared candidate without a quota read", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", monthlyRp: 1 });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();

    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBotChain({ ...relayInput(db, "app-1"), db: d1, mode: "self-hosted" });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-shared", "bot-own"]);
    expect(statements().filter((sql) => QUOTA_TABLE.test(sql))).toEqual([]);
    db.raw.close();
  });
});

describe("selectReviewBotChain — shared capability, eligibility, Credit and quota skips", () => {
  test("a plan without shared-bot capability skips shared bots and reaches the own bot with no quota read", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    setFreeSharedBotSetting(db, "platform.free_shared_bot_allowed", "0");

    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBotChain({ ...relayInput(db, "app-1"), db: d1 });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-own"]);
    expect(statements().filter((sql) => /quota_profile|usage_events|bot_quota_overrides/i.test(sql))).toEqual([]);
    db.raw.close();
  });

  test("a shared-only Free chain with the platform switch off refuses platform-disabled", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-shared"]);
    setFreeSharedBotSetting(db, "platform.free_shared_bot_allowed", "0");

    expect(await selectReviewBotChain(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "disabled_by_platform" },
    });
    db.raw.close();
  });

  test("Free eligibility: an unverified owner age skips shared bots, a zero minimum age admits them", async () => {
    const blocked = createMigratedTestD1();
    seedWorkspace(blocked, "provider");
    seedApp(blocked, "app-1");
    seedBot(blocked, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    seedBot(blocked, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(blocked, "app-1", "default", ["bot-shared", "bot-own"]);

    const blockedOutcome = await selectReviewBotChain(relayInput(blocked, "app-1"));
    expect(blockedOutcome.kind).toBe("selected");
    if (blockedOutcome.kind === "selected") expect(blockedOutcome.bots.map((bot) => bot.botId)).toEqual(["bot-own"]);
    blocked.raw.close();

    const allowed = createMigratedTestD1();
    seedWorkspace(allowed, "provider");
    seedApp(allowed, "app-1");
    seedBot(allowed, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(allowed, "app-1", "default", ["bot-shared"]);
    setFreeSharedBotSetting(allowed, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, "0");
    seedFreeCatalog(allowed);
    seedCreditLot(allowed, 3_000_000);

    const allowedOutcome = await selectReviewBotChain(relayInput(allowed, "app-1"));
    expect(allowedOutcome.kind).toBe("selected");
    if (allowedOutcome.kind === "selected") {
      expect(allowedOutcome.bots.map((bot) => bot.botId)).toEqual(["bot-shared"]);
    }
    allowed.raw.close();
  });

  test("Credit admission skips a shared candidate and refuses quota-plan when nothing else is eligible", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    seedProBilling(db);
    seedCreditLot(db, 2_999_999);

    const outcome = await selectReviewBotChain(relayInput(db, "app-1"));
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-own"]);

    db.raw.prepare("DELETE FROM app_install_bots WHERE bot_id = 'bot-own'").run();
    expect(await selectReviewBotChain(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-plan" },
    });
    db.raw.close();
  });

  test("monthly RP ceiling skips a blocked shared candidate but keeps later eligible ones", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-a", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db, { id: "bot-b", workspaceId: "provider", scope: "shared", multiplier: 10 });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-a", "bot-b", "bot-own"]);
    seedProBilling(db);
    seedCreditLot(db, 300_000_000);

    const outcome = await selectReviewBotChain(relayInput(db, "app-1"));
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-b", "bot-own"]);
    db.raw.close();
  });

  test("refusal precedence: planBlocked beats botBlocked, and botBlocked names the first blocked bot", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    // bot-a (multiplier 1) is cheap enough for the Credits but over its ceiling;
    // bot-b (multiplier 10) is too expensive for the spendable Credits.
    seedBot(db, { id: "bot-a", workspaceId: "provider", scope: "shared", multiplier: 1, monthlyRp: 1 });
    seedBot(db, { id: "bot-b", workspaceId: "provider", scope: "shared", multiplier: 10 });
    mountChain(db, "app-1", "default", ["bot-a", "bot-b"]);
    seedProBilling(db);
    seedCreditLot(db, 500_000);

    expect(await selectReviewBotChain(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-plan" },
    });

    const db2 = createMigratedTestD1();
    seedWorkspace(db2, "provider");
    seedApp(db2, "app-2");
    seedBot(db2, { id: "bot-a", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db2, { id: "bot-b", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    mountChain(db2, "app-2", "default", ["bot-a", "bot-b"]);
    seedProBilling(db2);
    seedCreditLot(db2, 300_000_000);

    expect(await selectReviewBotChain(relayInput(db2, "app-2"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-bot", botId: "bot-a" },
    });
    db.raw.close();
    db2.raw.close();
  });
});

describe("selectReviewBot — own-bot short-circuit and unreadable-entitlement preservation", () => {
  function ownThenSharedDb(chain: readonly string[], withOwn: boolean): TestD1 {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    if (withOwn) seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", chain);
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'pro', 'active', ?, ?)`,
      )
      .run(TS, TS);
    // A catalog version that does not cover "now" leaves rp_per_credit unreadable.
    db.raw
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
         ) VALUES ('cat-pro-future', 'pro', '2999-01-01T00:00:00.000Z', 2900, 5, 10, 1, 1000000000, 0, 20, 500, ?)`,
      )
      .run(TS);
    seedCreditLot(db, 3_000_000);
    return db;
  }

  test("selectReviewBot returns the own bot without reading a later shared candidate", async () => {
    const db = ownThenSharedDb(["bot-own", "bot-shared"], true);
    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 });
    expect(outcome).toEqual({ kind: "selected", botId: "bot-own" });
    expect(statements()).toHaveLength(1);
    db.raw.close();
  });

  test("full-chain evaluation keeps an already collected bot when a later candidate is unreadable", async () => {
    const db = ownThenSharedDb(["bot-own", "bot-shared"], true);
    const outcome = await selectReviewBotChain(relayInput(db, "app-1"));
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-own"]);
    db.raw.close();
  });

  test("refuses entitlement-unreadable when no eligible bot was collected", async () => {
    const db = ownThenSharedDb(["bot-shared"], false);
    expect(await selectReviewBotChain(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "entitlement-unreadable" },
    });
    db.raw.close();
  });

  test("full-chain evaluation keeps a collected bot when a later shared read throws", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-own", "bot-shared"]);
    seedProBilling(db);
    seedCreditLot(db, 3_000_000);
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();

    const outcome = await selectReviewBotChain(relayInput(db, "app-1"));
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.bots.map((bot) => bot.botId)).toEqual(["bot-own"]);
    db.raw.close();
  });
});

describe("readChain remains the ordered chain source", () => {
  test("answers the chain in position order", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-b", workspaceId: "provider", scope: "shared" });
    seedBot(db, { id: "bot-a", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-b", "bot-a"]);

    expect((await readChain(db as unknown as DashboardD1, "app-1", "default")).map((bot) => bot.botId)).toEqual([
      "bot-b",
      "bot-a",
    ]);
    db.raw.close();
  });
});
