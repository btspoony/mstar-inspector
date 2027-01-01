/**
 * The real Inspector billing surface, served on a local port for the paired
 * cross-repository proof.
 *
 * The private gateway's round-trip suite spawns this module as its Inspector
 * peer: every request it sends over the wire meets the real Worker, the real
 * Hono routes and the real store on a real local Miniflare D1. No module of
 * this repository is imported by the gateway process, and no sibling checkout
 * is needed when this file is not asked to serve.
 *
 * The same module also exposes the small set of setup/read helpers the local
 * round-trip test uses directly, so the two consumers cannot diverge on which
 * authority a scenario runs against.
 *
 * Offline only: no provider, deployment, tunnel or credential is involved.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { splitSqlStatements } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

/** The synthetic wire secret, shared with the private adapter's fixture. */
export const PEER_SECRET = "synthetic-billing-gateway-secret-0001";
export const PEER_SESSION_SECRET = ["integration", "billing", "session", "secret", "32b"].join("-");
/** A fixed past instant, so a seeded snapshot covers every scenario's period. */
export const SNAPSHOT_FROM = "2025-12-01T00:00:00.000Z";
/** The shared fixture's catalog instant; sale identities pin this snapshot. */
export const SALE_CATALOG_FROM = "2026-12-01T00:00:00.000Z";
export const FREE_MICROS = 100_000_000;
export const PRO_MICROS = 1_000_000_000;
export const CHUNK = 80;

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");

/**
 * Rebuild whole statements from the test splitter's fragments. It cuts at every
 * `;`, which is right for ordinary DDL but breaks a `CREATE TRIGGER ... BEGIN
 * ... END;` body; D1 needs the body terminator back.
 *
 * shortcut: trigger bodies are merged up to the first fragment ending in END.
 * The migrations have no CASE expression inside a trigger body; one would need
 * a real SQL parser. Upgrade: when a migration adds a CASE inside a trigger body.
 */
function statementsOfMigrationFile(file: string): string[] {
  const statements: string[] = [];
  let pending: string | null = null;
  for (const fragment of splitSqlStatements(readFileSync(join(MIGRATIONS_DIR, file), "utf8"))) {
    if (pending !== null) {
      pending += `;\n${fragment}`;
      if (/\bEND$/i.test(fragment.trim())) {
        statements.push(`${pending};`);
        pending = null;
      }
      continue;
    }
    if (/CREATE\s+TRIGGER\b/i.test(fragment)) {
      if (/\bEND$/i.test(fragment.trim())) statements.push(`${fragment};`);
      else pending = fragment;
      continue;
    }
    statements.push(fragment);
  }
  if (pending !== null) throw new Error(`unterminated trigger body in ${file}`);
  return statements;
}

function migrationStatements(beforeFile?: string): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql") && (beforeFile === undefined || name < beforeFile))
    .sort()
    .flatMap((file) => statementsOfMigrationFile(file));
}

/** Statements of one migration file, as D1 executes them (trigger bodies intact). */
export function migrationFileStatements(file: string): string[] {
  return statementsOfMigrationFile(file);
}

/** Parsed once; every peer applies the same statements to its own fresh D1. */
const MIGRATION_STATEMENTS = migrationStatements();

/** A real local D1 (Miniflare/workerd), migrated statement by statement. */
export async function openBillingDb(): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
  return openD1With(MIGRATION_STATEMENTS);
}

/** A real local D1 migrated only through the migrations strictly before `beforeFile`. */
export async function openBillingDbBefore(
  beforeFile: string,
): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
  return openD1With(migrationStatements(beforeFile));
}

async function openD1With(
  statements: readonly string[],
): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
  const instance = new Miniflare(
    convertV4MiniflareOptions({
      script: "export default { fetch() { return new Response('ok') } }",
      modules: true,
      d1Databases: { DB: "billing-roundtrip" },
    }),
  );
  try {
    const db = await instance.getD1Database("DB");
    for (let index = 0; index < statements.length; index += CHUNK) {
      await db.batch(
        statements.slice(index, index + CHUNK).map((sql) => db.prepare(sql)),
      );
    }
    return { db: db as unknown as D1Database, dispose: () => instance.dispose() };
  } catch (error) {
    await instance.dispose();
    throw error;
  }
}

type SnapshotSeed = {
  planId: string;
  name: string;
  priceCents: number;
  includedMembers: number;
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  appsPerWorkspace: number | null;
};

/** The sellable tiers every scenario starts from: a bounded Pro and an unlimited Scale. */
export const SEEDED_PLANS: readonly SnapshotSeed[] = [
  {
    planId: "pro",
    name: "Pro",
    priceCents: 2000,
    includedMembers: 5,
    includedCreditMicros: PRO_MICROS,
    creditsUnlimited: false,
    appsPerWorkspace: null,
  },
  {
    planId: "scale",
    name: "Scale",
    priceCents: 9000,
    includedMembers: 20,
    includedCreditMicros: null,
    creditsUnlimited: true,
    appsPerWorkspace: null,
  },
];

/**
 * One owner, one workspace and the sellable tiers. Both `free` and the seeded
 * tiers carry a covering immutable snapshot, so every quoted allowance is the
 * frozen one.
 */
export async function seedBillingAuthority(
  db: D1Database,
  options: { workspaceId: string; ownerLogin?: string; snapshotFrom?: string } = {
    workspaceId: "ws-acme",
  },
): Promise<void> {
  const workspaceId = options.workspaceId;
  const ownerLogin = options.ownerLogin ?? "dana";
  const at = options.snapshotFrom ?? SNAPSHOT_FROM;
  const snapshotInstants =
    options.snapshotFrom !== undefined || at === SALE_CATALOG_FROM
      ? [at]
      : [at, SALE_CATALOG_FROM];
  const created = new Date().toISOString();
  // The migrated quota profile is preferred over the seeded snapshot at the
  // write clock; removing it leaves 0063's profile so the snapshot below is the
  // one the quote freezes.
  await db.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  await db.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();

  for (const seed of SEEDED_PLANS) {
    await db
      .prepare(
        `INSERT INTO plans (id, name, monthly_price_cents, included_members, created_at, sellable)
         VALUES (?1, ?2, ?3, ?4, ?5, 1)
         ON CONFLICT (id) DO UPDATE SET monthly_price_cents = ?3, included_members = ?4, sellable = 1`,
      )
      .bind(seed.planId, seed.name, seed.priceCents, seed.includedMembers, created)
      .run();
    for (const effectiveFrom of snapshotInstants) {
      await db
        .prepare(
          `INSERT INTO billing_catalog_versions (
             id, plan_id, effective_from, price_cents, included_members,
             apps_per_workspace, shared_bot_allowed, included_credit_micros,
             credits_unlimited, rp_per_credit, byok_rate_bps, created_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 20, 500, ?3)`,
        )
        .bind(
          `${seed.planId}:${effectiveFrom}`,
          seed.planId,
          effectiveFrom,
          seed.priceCents,
          seed.includedMembers,
          seed.appsPerWorkspace,
          seed.planId === "scale" ? 1 : 0,
          seed.includedCreditMicros,
          seed.creditsUnlimited ? 1 : 0,
        )
        .run();
    }
  }
  await db
    .prepare(
      "INSERT OR IGNORE INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-v1', 'scale', NULL)",
    )
    .run();
  // `free` keeps its migrated row; its snapshot is the zero-price covering one.
  for (const effectiveFrom of snapshotInstants) {
    await db
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members,
           apps_per_workspace, shared_bot_allowed, included_credit_micros,
           credits_unlimited, rp_per_credit, byok_rate_bps, created_at
         ) VALUES (?1, 'free', ?2, 0, 5, 0, 0, ?3, 0, 20, 500, ?2)`,
      )
      .bind(`free:${effectiveFrom}`, effectiveFrom, FREE_MICROS)
      .run();
  }

  await db
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?1, ?1, ?1, ?2)")
    .bind(workspaceId, created)
    .run();
  await db
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES ('user-dana', ?1, 'member', ?2, NULL)",
    )
    .bind(ownerLogin, created)
    .run();
  await db
    .prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?1, 'user-dana', 'owner', ?2)",
    )
    .bind(workspaceId, created)
    .run();
}

/** The SaaS bindings the billing routes read; everything else is inert. */
export function billingEnv(
  db: D1Database,
  options: { handoffUrl?: string; secret?: string; sessionSecret?: string } = {},
): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: options.sessionSecret ?? PEER_SESSION_SECRET,
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    BILLING_HANDOFF_URL: options.handoffUrl ?? "https://gateway.example.com/api/billing/handoff",
    BILLING_GATEWAY_SECRET: options.secret ?? PEER_SECRET,
    DB: db,
  } as unknown as Env);
}

export type BillingPeerState = {
  events: Array<{
    version: number;
    source: string;
    sourceEventId: string;
    sequence: number;
    type: string;
    outcome: string;
  }>;
  counters: Array<{ source: string; nextSequence: number }>;
  subscription: {
    planId: string;
    status: string;
    subscriptionRef: string | null;
    catalogVersionId: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    paymentStatus: string;
    graceUntil: string | null;
    refundedCents: number;
  } | null;
  lots: Array<{
    source: string;
    grantedMicros: number;
    remainingMicros: number;
    expiresAt: string | null;
    catalogVersionId: string | null;
  }>;
  periodRefunds: Array<{
    subscriptionRef: string;
    periodStart: string;
    refundId: string;
    cumulativeAmountCents: number;
  }>;
  deferrals: Array<{ dueAt: string; appliedAt: string | null; supersededAt: string | null }>;
  commands: Array<{ commandId: string; kind: string; status: string }>;
  catalog: {
    generatedAt: string | null;
    packVersions: Array<{
      id: string;
      packId: string;
      effectiveFrom: string;
      priceCents: number | null;
      creditMicros: number;
      maxQuantity: number;
    }>;
  };
  topUpPurchases: Array<{
    purchaseRef: string;
    packId: string;
    packVersionId: string;
    quantity: number;
    amountCents: number;
    refundedCents: number;
  }>;
};

/** The durable commercial facts a peer exposes; no provider or transport detail. */
export async function readBillingState(
  db: D1Database,
  workspaceId: string,
): Promise<BillingPeerState> {
  const events = await db
    .prepare(
      `SELECT version, source, source_event_id, sequence, type, outcome
         FROM billing_events WHERE workspace_id = ?1 ORDER BY sequence, source`,
    )
    .bind(workspaceId)
    .all<{
      version: number;
      source: string;
      source_event_id: string;
      sequence: number;
      type: string;
      outcome: string;
    }>();
  const counters = await db
    .prepare(
      "SELECT source, next_sequence FROM billing_event_sequence_counters WHERE workspace_id = ?1 ORDER BY source",
    )
    .bind(workspaceId)
    .all<{ source: string; next_sequence: number }>();
  const subscription = await db
    .prepare(
      `SELECT plan_id, status, subscription_ref, catalog_version_id, current_period_start,
              current_period_end, payment_status, grace_until, refunded_cents
         FROM workspace_subscriptions WHERE workspace_id = ?1`,
    )
    .bind(workspaceId)
    .first<{
      plan_id: string;
      status: string;
      subscription_ref: string | null;
      catalog_version_id: string | null;
      current_period_start: string | null;
      current_period_end: string | null;
      payment_status: string;
      grace_until: string | null;
      refunded_cents: number;
    }>();
  const lots = await db
    .prepare(
      `SELECT source, granted_micros, remaining_micros, expires_at, catalog_version_id
         FROM billing_credit_lots WHERE workspace_id = ?1 ORDER BY sequence`,
    )
    .bind(workspaceId)
    .all<{
      source: string;
      granted_micros: number;
      remaining_micros: number;
      expires_at: string | null;
      catalog_version_id: string | null;
    }>();
  const periodRefunds = await db
    .prepare(
      `SELECT subscription_ref, period_start, refund_id, cumulative_amount_cents
         FROM billing_period_refunds WHERE workspace_id = ?1 ORDER BY period_start, refund_id`,
    )
    .bind(workspaceId)
    .all<{
      subscription_ref: string;
      period_start: string;
      refund_id: string;
      cumulative_amount_cents: number;
    }>();
  const deferrals = await db
    .prepare(
      `SELECT due_at, applied_at, superseded_at FROM billing_deferred_events
        WHERE workspace_id = ?1 ORDER BY due_at, source_event_id`,
    )
    .bind(workspaceId)
    .all<{ due_at: string; applied_at: string | null; superseded_at: string | null }>();
  const commands = await db
    .prepare(
      `SELECT command_id, kind, status FROM billing_gateway_commands
        WHERE workspace_id = ?1 ORDER BY command_id`,
    )
    .bind(workspaceId)
    .all<{ command_id: string; kind: string; status: string }>();
  const catalogSync = await db
    .prepare("SELECT generated_at FROM billing_catalog_sync WHERE id = 'catalog'")
    .first<{ generated_at: string }>();
  const packVersions = await db
    .prepare(
      `SELECT id, pack_id, effective_from, price_cents, credit_micros, max_quantity
         FROM billing_topup_catalog_versions ORDER BY pack_id, effective_from`,
    )
    .all<{
      id: string;
      pack_id: string;
      effective_from: string;
      price_cents: number | null;
      credit_micros: number;
      max_quantity: number;
    }>();
  const topUpPurchases = await db
    .prepare(
      `SELECT purchase_ref, pack_id, pack_version_id, quantity, amount_cents, refunded_cents
         FROM billing_topup_purchases WHERE workspace_id = ?1 ORDER BY purchase_ref`,
    )
    .bind(workspaceId)
    .all<{
      purchase_ref: string;
      pack_id: string;
      pack_version_id: string;
      quantity: number;
      amount_cents: number;
      refunded_cents: number;
    }>();

  return {
    events: events.results.map((row) => ({
      version: row.version,
      source: row.source,
      sourceEventId: row.source_event_id,
      sequence: row.sequence,
      type: row.type,
      outcome: row.outcome,
    })),
    counters: counters.results.map((row) => ({
      source: row.source,
      nextSequence: row.next_sequence,
    })),
    subscription:
      subscription === null
        ? null
        : {
            planId: subscription.plan_id,
            status: subscription.status,
            subscriptionRef: subscription.subscription_ref,
            catalogVersionId: subscription.catalog_version_id,
            periodStart: subscription.current_period_start,
            periodEnd: subscription.current_period_end,
            paymentStatus: subscription.payment_status,
            graceUntil: subscription.grace_until,
            refundedCents: subscription.refunded_cents,
          },
    lots: lots.results.map((row) => ({
      source: row.source,
      grantedMicros: row.granted_micros,
      remainingMicros: row.remaining_micros,
      expiresAt: row.expires_at,
      catalogVersionId: row.catalog_version_id,
    })),
    periodRefunds: periodRefunds.results.map((row) => ({
      subscriptionRef: row.subscription_ref,
      periodStart: row.period_start,
      refundId: row.refund_id,
      cumulativeAmountCents: row.cumulative_amount_cents,
    })),
    deferrals: deferrals.results.map((row) => ({
      dueAt: row.due_at,
      appliedAt: row.applied_at,
      supersededAt: row.superseded_at,
    })),
    commands: commands.results.map((row) => ({
      commandId: row.command_id,
      kind: row.kind,
      status: row.status,
    })),
    catalog: {
      generatedAt: catalogSync?.generated_at ?? null,
      packVersions: packVersions.results.map((row) => ({
        id: row.id,
        packId: row.pack_id,
        effectiveFrom: row.effective_from,
        priceCents: row.price_cents,
        creditMicros: row.credit_micros,
        maxQuantity: row.max_quantity,
      })),
    },
    topUpPurchases: topUpPurchases.results.map((row) => ({
      purchaseRef: row.purchase_ref,
      packId: row.pack_id,
      packVersionId: row.pack_version_id,
      quantity: row.quantity,
      amountCents: row.amount_cents,
      refundedCents: row.refunded_cents,
    })),
  };
}

export type BillingPeer = {
  /** The live local origin the sibling gateway delivers to. */
  url: string;
  db: D1Database;
  env: Env;
  fetch: (request: Request) => Promise<Response>;
  state: () => Promise<BillingPeerState>;
  dispose: () => Promise<void>;
};

const HARNESS_PREFIX = "/_harness/";

/**
 * Boot the real Worker on an ephemeral local port plus the harness the sibling
 * process uses to observe durable state and mint a session for the seeded
 * owner's tenant routes. The harness path is authenticated by the caller's run
 * token, so no other local client can read the peer's commercial rows.
 */
export async function startBillingPeer(options: {
  workspaceId?: string;
  token?: string;
  handoffUrl?: string;
  secret?: string;
  sessionSecret?: string;
  seed?: boolean;
} = {}): Promise<BillingPeer> {
  const workspaceId = options.workspaceId ?? "ws-acme";
  const token = options.token ?? "";
  const database = await openBillingDb();
  try {
    if (options.seed !== false) {
      await seedBillingAuthority(database.db, { workspaceId });
    }
    const sessionSecret = options.sessionSecret ?? PEER_SESSION_SECRET;
    const env = billingEnv(database.db, options);
    const fetchWorker = async (request: Request) => await worker.fetch(request, env);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (!path.startsWith(HARNESS_PREFIX)) return fetchWorker(request);
        if (token === "" || request.headers.get("x-peer-token") !== token) {
          return new Response("not found", { status: 404 });
        }
        if (request.method !== "POST") return new Response("not found", { status: 404 });
        if (path === `${HARNESS_PREFIX}state`) {
          return Response.json(await readBillingState(database.db, workspaceId));
        }
        if (path !== `${HARNESS_PREFIX}session`) return new Response("not found", { status: 404 });
        const owner = await database.db
          .prepare(
            `SELECT u.github_login AS login
               FROM workspace_members m
               JOIN users u ON u.id = m.user_id
              WHERE m.workspace_id = ?1 AND m.role = 'owner'
              ORDER BY m.created_at, m.user_id LIMIT 1`,
          )
          .bind(workspaceId)
          .first<{ login: string }>();
        if (owner === null) return new Response("not found", { status: 404 });
        const cookie = `${SESSION_COOKIE}=${await createSessionValue(owner.login, null, sessionSecret)}`;
        return Response.json({ cookie, login: owner.login, workspaceId });
      },
    });
    return {
      url: `http://127.0.0.1:${server.port}`,
      db: database.db,
      env,
      fetch: fetchWorker,
      state: () => readBillingState(database.db, workspaceId),
      dispose: async () => {
        server.stop(true);
        await database.dispose();
      },
    };
  } catch (error) {
    await database.dispose();
    throw error;
  }
}

if (import.meta.main) {
  const peer = await startBillingPeer({
    workspaceId: process.env.PEER_WORKSPACE ?? "ws-acme",
    token: process.env.PEER_TOKEN ?? "",
  });
  console.log(`PEER_READY ${JSON.stringify({ url: peer.url })}`);
  const stop = () => {
    void peer.dispose().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
