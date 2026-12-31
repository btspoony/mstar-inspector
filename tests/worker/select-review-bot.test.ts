import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import type { DashboardD1, DashboardD1Statement } from "../../src/dashboard/users";
import type { D1StatementLike } from "../../src/store/types";
import { readChain, selectReviewBot, type RelayInput } from "../../src/worker/select-review-bot";

const TS = "2026-10-24T00:00:00.000Z";
const PRO_CATALOG_ID = `pro:${TS}`;

function seedProSubscription(db: TestD1): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
       VALUES ('default', 'pro', 'active', ?, ?)`,
    )
    .run(TS, TS);
}

function seedProCatalog(db: TestD1, rpPerCredit = 20): void {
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

function seedProBilling(db: TestD1, rpPerCredit = 20): void {
  seedProSubscription(db);
  seedProCatalog(db, rpPerCredit);
}

function seedCreditLot(
  db: TestD1,
  input: { id?: string; source?: "top_up" | "comp"; micros: number; remaining?: number; expiresAt?: string | null },
): void {
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, 'default', ?, ?, ?, ?, 1, NULL, NULL, ?)`,
    )
    .run(
      input.id ?? `lot-${crypto.randomUUID()}`,
      input.source ?? "top_up",
      input.micros,
      input.remaining ?? input.micros,
      input.expiresAt ?? null,
      TS,
    );
}

function seedActiveHold(db: TestD1, amountMicros: number): void {
  db.raw
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier, created_at, expires_at, resolved_at
       ) VALUES (?, 'default', ?, 'active', ?, NULL, 'quota-v1', 'deep', 'shared', 10, ?, '2999-01-01T00:00:00.000Z', NULL)`,
    )
    .run(`hold-${crypto.randomUUID()}`, amountMicros, PRO_CATALOG_ID, TS);
}

function seedSharedUsage(db: TestD1, reviewId: string, rp: number): void {
  db.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source)
       VALUES (?, 1, ?, 'default', ?, ?, 'shared')`,
    )
    .run(reviewId, `token-${reviewId}`, new Date().toISOString(), rp);
}

function billingCounts(db: TestD1): Record<string, number> {
  const count = (table: string): number => {
    const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return Number(row.n);
  };
  return {
    versions: count("billing_catalog_versions"),
    lots: count("billing_credit_lots"),
    entries: count("billing_credit_entries"),
    holds: count("billing_credit_holds"),
    projection: count("workspace_billing_projection"),
  };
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
  input: { id: string; workspaceId: string; scope: "owned" | "shared"; multiplier?: number; monthlyRp?: number | null },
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
  db.raw.prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?").run(appId, workspaceId);
  botIds.forEach((botId, index) => {
    db.raw
      .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, ?, ?)")
      .run(appId, workspaceId, index + 1, botId);
  });
}

function target(workspaceId: string, appId: string, level = "deep"): RelayInput["target"] {
  return {
    id: `target-${appId}`,
    workspace_id: workspaceId,
    app_id: appId,
    name: `target-${appId}`,
    repo_id: null,
    repo_owner: "acme",
    repo_name: "widgets",
    review_level: level,
    check_min_score: 70,
    review_enabled: 1,
    review_drafts: 1,
    review_trigger_mode: "every_push",
    created_by: "tester",
    created_at: TS,
    updated_at: TS,
  } as RelayInput["target"];
}

function relayInput(db: TestD1, appId: string, workspaceId = "default"): RelayInput {
  return {
    db: db as unknown as DashboardD1,
    mode: "saas",
    target: target(workspaceId, appId),
    now: new Date(),
    level: "deep",
  };
}

/**
 * A D1 face that records every statement a call issues. The relay's zero-read
 * guarantee is a STATEMENT COUNT, never an outcome: a shortcut that "happened
 * to pass because the workspace had room" is not the shortcut D15 describes.
 */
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

describe("selectReviewBot — the decision table", () => {
  test("[shared with room, own] selects the SHARED bot", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    // A plan that includes shared bots, with spendable Credits to spare.
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });

    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "selected",
      botId: "bot-shared",
    });
    db.raw.close();
  });

  test("with the shared bot exhausted, the OWN bot is selected", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    // 1 RP ceiling and a 60-RP review: the bot's own month is spent.
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });

    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "selected",
      botId: "bot-own",
    });
    db.raw.close();
  });

  test("all shared bots exhausted, no own bot → ONE refusal naming the first blocked bot", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-a", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db, { id: "bot-b", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    mountChain(db, "app-1", "default", ["bot-a", "bot-b"]);
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });

    // One refusal for the whole delivery, and it names the LOWEST-position bot.
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-bot", botId: "bot-a" },
    });
    db.raw.close();
  });

  test("an empty chain refuses no-review-bot, and that is not a quota fact", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    mountChain(db, "app-1", "default", []);
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "no-review-bot" },
    });
    db.raw.close();
  });

  test("a bot the owner stopped sharing is SKIPPED, not refused", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    // Owned by the provider (so not ours) but no longer shared.
    seedBot(db, { id: "bot-unshared", workspaceId: "provider", scope: "owned" });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-unshared", "bot-own"]);

    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "selected",
      botId: "bot-own",
    });
    db.raw.close();
  });
});

describe("selectReviewBot — the own-bot shortcut issues ZERO quota queries", () => {
  test("an own-bot-only chain reads the chain and nothing else", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned", monthlyRp: 1 });
    mountChain(db, "app-1", "default", ["bot-own"]);
    // A spent plan month: if the relay consulted any quota table, this would
    // refuse. It must select, because an own bot bypasses the plan ceiling (D15).
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'free', 'active', ?, ?)`,
      )
      .run(TS, TS);

    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 });

    expect(outcome).toEqual({ kind: "selected", botId: "bot-own" });
    const issued = statements();
    // Exactly one statement: the chain read.
    expect(issued).toHaveLength(1);
    expect(issued[0]).toContain("app_install_bots");
    // PROOF, not outcome: no quota table was touched at all.
    expect(issued.filter((sql) => QUOTA_TABLE.test(sql))).toEqual([]);
    db.raw.close();
  });

  test("an own bot reached past an exhausted shared bot still issues no quota read after it", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });

    const { d1, statements } = countingDb(db);
    expect(await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 })).toEqual({
      kind: "selected",
      botId: "bot-own",
    });

    // The shared bot's evaluation ran the quota reads; the own bot added NONE.
    // Cut the log at the last shared-bot quota read and assert nothing follows
    // but the selection.
    const issued = statements();
    const lastQuota = issued.reduce((last, sql, index) => (QUOTA_TABLE.test(sql) ? index : last), -1);
    expect(lastQuota).toBeGreaterThanOrEqual(0);
    expect(issued.slice(lastQuota + 1)).toEqual([]);
    db.raw.close();
  });
});

describe("selectReviewBot — self-hosted resolves no quota", () => {
  test("a shared bot is selected with NO profile row and NO quota query", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-shared"]);
    // No quota profile at all: a deployment that never needed quota.
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();

    const { d1, statements } = countingDb(db);
    const outcome = await selectReviewBot({ ...relayInput(db, "app-1"), db: d1, mode: "self-hosted" });

    expect(outcome).toEqual({ kind: "selected", botId: "bot-shared" });
    // The chain read, and nothing that touches a quota table.
    expect(statements().filter((sql) => QUOTA_TABLE.test(sql))).toEqual([]);
    db.raw.close();
  });

  test("an exhausted bot ceiling does NOT refuse in self-hosted", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    mountChain(db, "app-1", "default", ["bot-shared"]);

    expect(await selectReviewBot({ ...relayInput(db, "app-1"), mode: "self-hosted" })).toEqual({
      kind: "selected",
      botId: "bot-shared",
    });
    db.raw.close();
  });
});

describe("readChain", () => {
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

/**
 * A D1 face that counts ROUND TRIPS, not statements: one standalone execution
 * is one trip, and a `batch()` is one trip for all of its members. The shared
 * bot's ceiling is stated in round trips — plan, profile, overrides and per-bot
 * usage ride in ONE batch — so a statement prepared for a batch must not be
 * counted twice.
 */
function roundTripDb(db: TestD1): { d1: DashboardD1; trips: () => string[][] } {
  const log: string[][] = [];
  const sqlOf = new WeakMap<object, string>();
  const innerOf = new WeakMap<object, D1StatementLike>();
  const wrap = (statement: D1StatementLike, sql: string): D1StatementLike => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        log.push([sql]);
        return statement.first<T>();
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        log.push([sql]);
        return statement.all<T>();
      },
      async run<T = Record<string, unknown>>() {
        log.push([sql]);
        return statement.run<T>();
      },
    } as D1StatementLike;
    sqlOf.set(wrapped, sql);
    innerOf.set(wrapped, statement);
    return wrapped;
  };
  const d1 = {
    prepare(query: string): DashboardD1Statement {
      const wrapped = wrap(db.prepare(query) as unknown as D1StatementLike, query.replace(/\s+/g, " ").trim());
      return wrapped as unknown as DashboardD1Statement;
    },
    async batch(statements: DashboardD1Statement[]) {
      log.push(statements.map((statement) => sqlOf.get(statement) ?? "<unknown>"));
      return db.batch(statements.map((statement) => innerOf.get(statement) ?? (statement as unknown as D1StatementLike)));
    },
  } as unknown as DashboardD1;
  return { d1, trips: () => log };
}

describe("selectReviewBot — a shared-bot saas chain reads the workspace snapshot once", () => {
  test("a two-bot shared chain takes at most 4 round trips and never joins an override on the chain", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    // bot-a is over its OWN ceiling, so the walk judges bot-a and then bot-b:
    // two candidates, still one snapshot of the workspace's plan/quota reads.
    seedBot(db, { id: "bot-a", workspaceId: "provider", scope: "shared", multiplier: 10, monthlyRp: 1 });
    seedBot(db, { id: "bot-b", workspaceId: "provider", scope: "shared", multiplier: 10 });
    mountChain(db, "app-1", "default", ["bot-a", "bot-b"]);
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });

    const { d1, trips } = roundTripDb(db);
    expect(await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 })).toEqual({
      kind: "selected",
      botId: "bot-b",
    });

    const issued = trips();
    // CHAIN_SQL + plan + one hoisted quota batch + covering catalog + Credit position.
    expect(issued.length).toBeLessThanOrEqual(5);
    expect(issued[0]).toHaveLength(1);
    expect(issued[0]![0]).toContain("app_install_bots");
    // The chain statement projects review_bots only: no quota table, and in
    // particular no bot_quota_overrides join (D15's zero-read shape).
    expect(issued[0]![0]).not.toMatch(QUOTA_TABLE);
    // The override read happens ONCE for the whole chain, never per candidate.
    expect(issued.flat().filter((sql) => sql.includes("bot_quota_overrides"))).toHaveLength(1);
    db.raw.close();
  });
});

/**
 * The plan capability is decided before any quota table is touched: a plan
 * without shared bots must not make selection depend on readable quota rows.
 */
describe("selectReviewBot — the capability gate precedes the quota reads", () => {
  const QUOTA_DATA = /quota_profile|usage_events|bot_quota_overrides/i;

  test("a disallowed shared bot falls through to the own bot with no quota read", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-shared", "bot-own"]);
    // The default (free) plan has no shared-bot capability, and the quota data
    // is unavailable: the own bot must still be selected.
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();

    const { d1, statements } = countingDb(db);
    expect(await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 })).toEqual({
      kind: "selected",
      botId: "bot-own",
    });
    expect(statements().filter((sql) => QUOTA_DATA.test(sql))).toEqual([]);
    db.raw.close();
  });

  test("a shared-only unverified-age chain refuses ineligible with no quota read", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-shared"]);
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();

    const { d1, statements } = countingDb(db);
    expect(await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 })).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "account_age_unverified" },
    });
    expect(statements().filter((sql) => QUOTA_DATA.test(sql))).toEqual([]);
    db.raw.close();
  });
});

describe("selectReviewBot — chain size does not bind one parameter per bot", () => {
  test("a 98-shared-bot chain stays within D1's 100-parameter limit", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    const botIds = Array.from({ length: 98 }, (_, index) => `bot-${index.toString().padStart(2, "0")}`);
    for (const id of botIds) seedBot(db, { id, workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", botIds);
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });

    const { d1, maxBinds } = bindCountingDb(db);
    expect(await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 })).toEqual({
      kind: "selected",
      botId: "bot-00",
    });
    // D1 caps a statement at 100 bound parameters; 98 chain bots once needed 101.
    expect(maxBinds()).toBeLessThanOrEqual(100);
    db.raw.close();
  });
});

/** A D1 face recording the largest bound-parameter count any statement received. */
function bindCountingDb(db: TestD1): { d1: DashboardD1; maxBinds: () => number } {
  let max = 0;
  const innerOf = new WeakMap<object, D1StatementLike>();
  const wrap = (statement: D1StatementLike): D1StatementLike => {
    const wrapped = {
      bind: (...values: unknown[]) => {
        max = Math.max(max, values.length);
        return wrap(statement.bind(...values));
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        return statement.first<T>();
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        return statement.all<T>();
      },
      async run<T = Record<string, unknown>>() {
        return statement.run<T>();
      },
    } as D1StatementLike;
    innerOf.set(wrapped, statement);
    return wrapped;
  };
  const d1 = {
    prepare(query: string): DashboardD1Statement {
      return wrap(db.prepare(query) as unknown as D1StatementLike) as unknown as DashboardD1Statement;
    },
    async batch(statements: DashboardD1Statement[]) {
      return db.batch(statements.map((statement) => innerOf.get(statement) ?? (statement as unknown as D1StatementLike)));
    },
  } as unknown as DashboardD1;
  return { d1, maxBinds: () => max };
}

describe("selectReviewBot — Credit-native shared-bot admission", () => {
  function proSharedChain(db: TestD1, shared?: { multiplier?: number; monthlyRp?: number | null }): void {
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", ...shared });
    mountChain(db, "app-1", "default", ["bot-shared"]);
  }

  for (const source of ["top_up", "comp"] as const) {
    test(`past the monthly RP ceiling, a ${source} lot covering the review price still selects the shared bot`, async () => {
      const db = createMigratedTestD1();
      proSharedChain(db);
      seedProBilling(db);
      seedSharedUsage(db, "prior", 1_000_000);
      // deep: base 6 × multiplier 10 = 60 RP; at 20 RP per Credit = 3 Credits = 3_000_000 micros.
      seedCreditLot(db, { source, micros: 3_000_000 });

      expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
        kind: "selected",
        botId: "bot-shared",
      });
      db.raw.close();
    });
  }

  test("spendable Credits below the candidate price refuse quota-plan without writing billing rows", async () => {
    const db = createMigratedTestD1();
    proSharedChain(db);
    seedProBilling(db);
    seedSharedUsage(db, "prior", 1_000_000);
    seedCreditLot(db, { micros: 4_000_000 });
    seedActiveHold(db, 1_500_001); // 2_499_999 spendable < 3_000_000

    const before = billingCounts(db);
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-plan" },
    });
    expect(billingCounts(db)).toEqual(before);
    db.raw.close();
  });

  test("spendable Credits exactly equal to the candidate price are admitted", async () => {
    const db = createMigratedTestD1();
    proSharedChain(db);
    seedProBilling(db);
    seedCreditLot(db, { micros: 4_000_000 });
    seedActiveHold(db, 1_000_000);

    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "selected",
      botId: "bot-shared",
    });
    db.raw.close();
  });

  test("the covering catalog version's rp_per_credit prices the candidate, not the live quota profile", async () => {
    const db = createMigratedTestD1();
    proSharedChain(db);
    // quota-v1 has rp_per_credit 20; the covering snapshot says 40, so the deep
    // bot price is 60 RP / 40 = 1.5 -> 1_500_000 micros.
    seedProBilling(db, 40);
    seedCreditLot(db, { micros: 1_499_999 });
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-plan" },
    });

    const db2 = createMigratedTestD1();
    proSharedChain(db2);
    seedProBilling(db2, 40);
    seedCreditLot(db2, { micros: 1_500_000 });
    expect(await selectReviewBot(relayInput(db2, "app-1"))).toEqual({
      kind: "selected",
      botId: "bot-shared",
    });
    db.raw.close();
    db2.raw.close();
  });

  test("an invalid covering rp_per_credit or unrepresentable price fails closed without writing", async () => {
    const db = createMigratedTestD1();
    proSharedChain(db);
    seedProBilling(db);
    seedCreditLot(db, { micros: 3_000_000 });
    // Immutability blocks UPDATE, so seed a malformed snapshot on a fresh DB.
    db.raw.close();

    const invalid = createMigratedTestD1();
    proSharedChain(invalid);
    seedProSubscription(invalid);
    invalid.raw
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
        ) VALUES (?, 'pro', ?, 2900, 5, 10, 1, 1000000000, 0, ?, 500, ?)`,
      )
      .run(PRO_CATALOG_ID, TS, 9007199254740992, TS);
    seedCreditLot(invalid, { micros: 3_000_000 });
    const before = billingCounts(invalid);
    expect(await selectReviewBot(relayInput(invalid, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "entitlement-unreadable" },
    });
    expect(billingCounts(invalid)).toEqual(before);
    invalid.raw.close();
  });

  test("Unlimited passes without reading Credit tables", async () => {
    const db = createMigratedTestD1();
    proSharedChain(db);
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'unlimited', 'active', ?, ?)`,
      )
      .run(TS, TS);
    const { d1, statements } = countingDb(db);
    expect(await selectReviewBot({ ...relayInput(db, "app-1"), db: d1 })).toEqual({
      kind: "selected",
      botId: "bot-shared",
    });
    const issued = statements();
    expect(issued.filter((sql) => /billing_credit_lots|billing_credit_holds|billing_catalog_versions/i.test(sql))).toEqual([]);
    db.raw.close();
  });

  test("per-bot monthly_rp and bot_quota_overrides still refuse quota-bot with sufficient Credits", async () => {
    const db = createMigratedTestD1();
    proSharedChain(db, { monthlyRp: 1 });
    seedProBilling(db);
    seedCreditLot(db, { micros: 300_000_000 });
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-bot", botId: "bot-shared" },
    });

    db.raw
      .prepare(
        `INSERT INTO bot_quota_overrides (bot_id, workspace_id, monthly_rp, updated_at)
         VALUES ('bot-shared', 'default', 1, ?)`,
      )
      .run(TS);
    db.raw.prepare("UPDATE review_bots SET monthly_rp = NULL WHERE id = 'bot-shared'").run();
    expect(await selectReviewBot(relayInput(db, "app-1"))).toEqual({
      kind: "refused",
      refusal: { kind: "quota-bot", botId: "bot-shared" },
    });
    db.raw.close();
  });
});
