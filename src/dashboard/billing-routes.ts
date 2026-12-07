/**
 * The tenant billing face: the Credits/subscription read, the commercial
 * catalog, and the three subscription commands.
 *
 * Every handler runs behind the workspace tenant gate, so `requireMember` is
 * the only session question here; commands add the existing manager rule.
 * Self-hosted answers the tenant 404 before any billing read or gateway work —
 * that deployment has no commercial system, no Credits and no gateway.
 *
 * A command never writes entitlement: it persists its identity in
 * `billing_gateway_commands` BEFORE the send, sends one signed generic request,
 * and records the answer. Subscription, payment, cancellation and refund state
 * arrives only through canonical events (Tasks 5/10), never from this module.
 */
import type { BillingGatewayCommandPayload } from "../contracts/billing";
import { ensureBillingCatalogSnapshot } from "../store/billing-catalog";
import { readWorkspaceBillingProjection } from "../store/billing-projection";
import { readD1Bookmark, sessionForRead } from "../store/d1-session";
import type { D1Like } from "../store/types";
import { billingGatewayConfig, createBillingGatewayClient } from "../worker/billing-gateway";
import { deploymentModeOf } from "../worker/env";
import { resolveWorkspacePlan } from "./entitlement";
import { canManageRole, requireMember, tenantNotFound, type DashboardContext } from "./index";

/** How many lot summaries and ledger entries one read returns. */
const LOT_SUMMARY_LIMIT = 25;
const LEDGER_LIMIT = 50;

type LotSummaryRow = {
  id: string;
  source: string;
  granted_micros: number;
  remaining_micros: number;
  expires_at: string | null;
  created_at: string;
};

type LedgerRow = {
  id: string;
  lot_id: string | null;
  kind: string;
  amount_micros: number;
  created_at: string;
};

/**
 * The tenant's own Credits and subscription position.
 *
 * Amounts come from the Task 5 projection, which is the display read model;
 * nothing here decides entitlement. A workspace with no projection row has had
 * no commercial activity yet, so its balances are zero. The plan is the LIVE
 * resolver's answer, exactly like the review-usage read: a replica may still
 * carry the previous plan. Only Credits are exposed — RP stays internal.
 */
export async function billingReadRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const workspaceId = member.scope.workspaceId;
  const readDb = sessionForRead(member.db, readD1Bookmark(c));

  const [plan, stored, lots, ledger] = await Promise.all([
    resolveWorkspacePlan(member.db, workspaceId, "saas", { includeAppCaps: false }),
    readWorkspaceBillingProjection(readDb, workspaceId),
    readDb
      .prepare(
        `SELECT id, source, granted_micros, remaining_micros, expires_at, created_at
           FROM billing_credit_lots
          WHERE workspace_id = ?1
          ORDER BY sequence DESC
          LIMIT ?2`,
      )
      .bind(workspaceId, LOT_SUMMARY_LIMIT)
      .all<LotSummaryRow>(),
    readDb
      .prepare(
        `SELECT id, lot_id, kind, amount_micros, created_at
           FROM billing_credit_entries
          WHERE workspace_id = ?1
          ORDER BY created_at DESC, id DESC
          LIMIT ?2`,
      )
      .bind(workspaceId, LEDGER_LIMIT)
      .all<LedgerRow>(),
  ]);

  return c.json({
    workspaceId,
    plan: { id: plan.id, name: plan.name },
    subscription: {
      status: stored?.subscriptionStatus ?? "active",
      paymentStatus: stored?.paymentStatus ?? "current",
      currentPeriodStart: stored?.currentPeriodStart ?? null,
      currentPeriodEnd: stored?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: stored?.cancelAtPeriodEnd ?? false,
      graceUntil: stored?.graceUntil ?? null,
      catalogVersionId: stored?.catalogVersionId ?? null,
    },
    credits: {
      balanceMicros: stored?.balanceMicros ?? 0,
      reservedMicros: stored?.reservedMicros ?? 0,
      includedRemainingMicros: stored?.includedRemainingMicros ?? 0,
    },
    lots: lots.results.map((row) => ({
      id: row.id,
      source: row.source,
      grantedMicros: row.granted_micros,
      remainingMicros: row.remaining_micros,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    })),
    ledger: ledger.results.map((row) => ({
      id: row.id,
      lotId: row.lot_id,
      kind: row.kind,
      amountMicros: row.amount_micros,
      createdAt: row.created_at,
    })),
    updatedAt: stored?.updatedAt ?? null,
  });
}

/**
 * The commercial catalog. Every plan is quoted from its immutable snapshot
 * resolved at the read instant, so the price and the included allowance are the
 * same frozen terms a checkout pins — never the mutable `plans`/quota rows a
 * caller could be watching. The operator-only tier has no sold seat cap and is
 * therefore not a catalog plan.
 */
export async function billingCatalogRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;

  const rows = await member.db
    .prepare(`SELECT id, name FROM plans WHERE included_members IS NOT NULL ORDER BY id`)
    .all<{ id: string; name: string }>();
  const now = new Date();
  const plans = [];
  for (const row of rows.results) {
    const version = await ensureBillingCatalogSnapshot(member.db, row.id, now.toISOString(), now);
    plans.push({
      id: row.id,
      name: row.name,
      priceCents: version.priceCents,
      includedCreditMicros: version.includedCreditMicros,
      creditsUnlimited: version.creditsUnlimited,
      includedMembers: version.includedMembers,
      appsPerWorkspace: version.appsPerWorkspace,
      sharedBotAllowed: version.sharedBotAllowed,
    });
  }
  return c.json({ plans });
}

/**
 * Persist the command, send it once, record the answer.
 *
 * Identity is written BEFORE the send, so a retry of a pending or failed
 * command reuses the same `commandId` instead of asking the gateway for a
 * second checkout. A command that already succeeded is not reused: a later
 * click is a new intent, and the previous link may already be stale.
 *
 * shortcut: two requests that race the lookup both mint a fresh id, so the
 * gateway may see two pending checkouts; nothing here charges, so upgrade only
 * if a duplicate link ever becomes a duplicate payment.
 */
async function dispatchCommand(
  c: DashboardContext,
  db: D1Like,
  workspaceId: string,
  command: BillingGatewayCommandPayload,
): Promise<Response> {
  const config = billingGatewayConfig(c.env);
  if (config === null) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  const request = JSON.stringify(command);
  const reusable = await db
    .prepare(
      `SELECT command_id FROM billing_gateway_commands
        WHERE workspace_id = ?1 AND kind = ?2 AND request = ?3 AND status IN ('pending', 'failed')
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .bind(workspaceId, command.kind, request)
    .first<{ command_id: string }>();
  const commandId = reusable?.command_id ?? crypto.randomUUID();
  if (reusable === null) {
    await db
      .prepare(
        `INSERT INTO billing_gateway_commands
           (command_id, workspace_id, kind, request, status, response, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'pending', NULL, ?5, ?5)`,
      )
      .bind(commandId, workspaceId, command.kind, request, new Date().toISOString())
      .run();
  }

  const result = await createBillingGatewayClient(config).send({ workspaceId, command, commandId });
  const recorded = result.ok
    ? JSON.stringify({ url: result.url })
    : JSON.stringify({ code: result.code, status: result.status ?? null });
  await db
    .prepare(
      `UPDATE billing_gateway_commands
          SET status = ?1, response = ?2, updated_at = ?3
        WHERE command_id = ?4`,
    )
    .bind(result.ok ? "sent" : "failed", recorded, new Date().toISOString(), commandId)
    .run();

  if (!result.ok) {
    return c.json({ error: "billing_gateway_unavailable", commandId, code: result.code }, 502);
  }
  return c.json({ commandId, url: result.url });
}

/**
 * Checkout: the client names a plan and nothing else. The server resolves that
 * plan's frozen snapshot at this instant, refuses a plan it does not sell, and
 * pins the snapshot id into the command, so no client-supplied price or catalog
 * id is ever trusted.
 */
export async function billingCheckoutRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageRole(member.scope.role)) return c.json({ error: "forbidden" }, 403);

  const body = (await c.req.json().catch(() => null)) as { planId?: unknown } | null;
  const planId = typeof body?.planId === "string" ? body.planId : "";
  if (planId === "") return c.json({ error: "invalid_plan" }, 400);
  const plan = await member.db
    .prepare(`SELECT id FROM plans WHERE id = ?1 AND included_members IS NOT NULL`)
    .bind(planId)
    .first<{ id: string }>();
  if (plan === null) return c.json({ error: "unknown_plan" }, 404);

  const now = new Date();
  const version = await ensureBillingCatalogSnapshot(member.db, plan.id, now.toISOString(), now);
  if (version.priceCents === null) return c.json({ error: "billing_price_unconfigured" }, 409);

  return await dispatchCommand(c, member.db, member.scope.workspaceId, {
    kind: "subscription.checkout",
    planId: plan.id,
    catalogVersionId: version.id,
  });
}

/** Portal: one generic link to the gateway's own subscription management. */
export async function billingPortalRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageRole(member.scope.role)) return c.json({ error: "forbidden" }, 403);
  return await dispatchCommand(c, member.db, member.scope.workspaceId, {
    kind: "subscription.portal",
  });
}

/**
 * Cancel: the request may only ask for period-end cancellation, and it changes
 * no local state. `cancel_at_period_end` moves when the canonical event lands.
 */
export async function billingCancelRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageRole(member.scope.role)) return c.json({ error: "forbidden" }, 403);

  const body = (await c.req.json().catch(() => null)) as { atPeriodEnd?: unknown } | null;
  if (body?.atPeriodEnd !== true) return c.json({ error: "at_period_end_required" }, 400);
  return await dispatchCommand(c, member.db, member.scope.workspaceId, {
    kind: "subscription.cancel",
    atPeriodEnd: true,
  });
}
