/**
 * The tenant billing face: the Credits/subscription read, the commercial
 * catalog, and the three subscription commands.
 *
 * Every handler runs behind the workspace tenant gate, so `requireMember` is
 * the only session question here; commands add the existing manager rule.
 * Self-hosted answers the tenant 404 before any billing read or gateway work —
 * that deployment has no commercial system, no Credits and no gateway.
 *
 * A command never writes entitlement: it claims the CLIENT's intent key in
 * `billing_gateway_commands` before the send, sends one signed generic request,
 * and records the answer, so a retry replays instead of charging twice.
 * Subscription, payment, cancellation and refund state arrives only through
 * canonical events (Tasks 5/10), never from this module.
 */
import type { BillingGatewayCommandPayload } from "../contracts/billing";
import { quoteBillingCatalog, quoteBillingPlan } from "../store/billing-catalog";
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
 * The commercial catalog. Every plan is quoted from the sale boundary, so an
 * unpriced plan is omitted instead of freezing an immutable snapshot nothing can
 * later reprice. `quoteBillingCatalog` owns that rule; this handler only maps it.
 */
export async function billingCatalogRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;

  const now = new Date();
  const quotes = await quoteBillingCatalog(member.db, now.toISOString(), now);
  return c.json({
    plans: quotes.map(({ planId, name, catalogVersion }) => ({
      id: planId,
      name,
      priceCents: catalogVersion.priceCents,
      includedCreditMicros: catalogVersion.includedCreditMicros,
      creditsUnlimited: catalogVersion.creditsUnlimited,
      includedMembers: catalogVersion.includedMembers,
      appsPerWorkspace: catalogVersion.appsPerWorkspace,
      sharedBotAllowed: catalogVersion.sharedBotAllowed,
    })),
  });
}

/**
 * The intent key a command is claimed under.
 *
 * A command is a financial request, so a retry must not become a second one.
 * The browser therefore names its INTENT: the same key resubmitted is the same
 * request, and a genuinely new action uses a new key. The claim is durable and
 * keyed by `(workspace_id, kind, intent_key)` in `billing_gateway_commands`,
 * whose derived `command_id` carries the kind and key — so the primary key is
 * the atomic claim and two simultaneous requests cannot both win it.
 *
 * `request_hash` is the hex SHA-256 of the CLIENT payload — never of the
 * outbound command, whose catalog snapshot the server re-resolves. That makes
 * an identical retry replay the recorded response even minutes later, while a
 * different payload under the same key is a 409 instead of a second command.
 *
 * A `sent` claim is answered from its stored response forever, so a lost HTTP
 * response is retried without a second checkout. A `failed` claim is reclaimed
 * in place. A `pending` claim that this request did not create is another send
 * already in flight: it answers 409 `billing_command_in_progress`, and the same
 * key retried after that send lands on the recorded response.
 */
const INTENT_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

type ClaimRow = {
  command_id: string;
  request_hash: string;
  status: string;
  response: string | null;
};

/**
 * The canonical command identity of one claim.
 *
 * The workspace is part of the id because the same intent key in two tenants
 * names two different intents, and `command_id` is the primary key: without the
 * tenant a second workspace's first command would replay the first one's answer.
 */
function commandIdOf(workspaceId: string, kind: string, intentKey: string): string {
  return `${workspaceId}:${kind}:${intentKey}`;
}

async function digestOf(request: string): Promise<string> {
  const bytes = new TextEncoder().encode(request);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Claim the intent, send it at most once, and record the answer.
 *
 * The INSERT is the concurrency control: `ON CONFLICT DO NOTHING` reports zero
 * changed rows to every loser, which then answers from the winner's row instead
 * of sending. A `failed` claim is the one reclaimable state, and the reclaim is
 * itself a compare-and-set, so two retries of it still cannot both send.
 *
 * `request_hash` is compared on every read path, so a different payload under
 * the same key is refused rather than sent. Nothing here writes to the
 * subscription: the gateway's canonical events own that state.
 */
async function dispatchCommand(
  c: DashboardContext,
  db: D1Like,
  workspaceId: string,
  intentKey: string,
  intentPayload: unknown,
  command: BillingGatewayCommandPayload,
): Promise<Response> {
  const config = billingGatewayConfig(c.env);
  if (config === null) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  const kind = command.kind;
  const request = JSON.stringify(command);
  const requestHash = await digestOf(JSON.stringify(intentPayload));
  const commandId = commandIdOf(workspaceId, kind, intentKey);
  const at = new Date().toISOString();
  const inserted = await db
    .prepare(
      `INSERT INTO billing_gateway_commands
         (command_id, workspace_id, kind, request_hash, request, status, response, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', NULL, ?6, ?6)
       ON CONFLICT (command_id) DO NOTHING`,
    )
    .bind(commandId, workspaceId, kind, requestHash, request, at)
    .run();

  if (inserted.meta.changes === 0) {
    const existing = await db
      .prepare(
        `SELECT command_id, request_hash, status, response
           FROM billing_gateway_commands WHERE command_id = ?1`,
      )
      .bind(commandId)
      .first<ClaimRow>();
    if (existing === null) return c.json({ error: "billing_command_unavailable" }, 500);
    if (existing.request_hash !== requestHash) {
      return c.json({ error: "billing_intent_conflict", commandId }, 409);
    }
    if (existing.status === "sent" || existing.status === "pending") {
      if (existing.status === "sent") {
        return c.json({ commandId, ...(JSON.parse(existing.response ?? "{}") as object) });
      }
      return c.json({ error: "billing_command_in_progress", commandId }, 409);
    }
    // `failed`: the only reclaimable state, and the CAS is what keeps two
    // retries from both taking it.
    const reclaimed = await db
      .prepare(
        `UPDATE billing_gateway_commands
            SET status = 'pending', response = NULL, updated_at = ?2
          WHERE command_id = ?1 AND status = 'failed'`,
      )
      .bind(commandId, new Date().toISOString())
      .run();
    if (reclaimed.meta.changes === 0) {
      return c.json({ error: "billing_command_in_progress", commandId }, 409);
    }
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
 * The caller-supplied intent key of one command body.
 *
 * Absent or malformed is a 400 rather than a silently minted key: the whole
 * point of the identity is that the CLIENT owns it, so a request that names
 * none cannot be retried safely.
 */
function intentKeyOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const key = (body as { intentKey?: unknown }).intentKey;
  return typeof key === "string" && INTENT_KEY_PATTERN.test(key) ? key : null;
}

/**
 * Checkout: the client names a plan and an intent key, and nothing else. The
 * server resolves that plan's frozen snapshot at this instant, refuses a plan it
 * does not sell, and pins the snapshot id into the command, so no client-supplied
 * price or catalog id is ever trusted.
 */
export async function billingCheckoutRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageRole(member.scope.role)) return c.json({ error: "forbidden" }, 403);

  const body = (await c.req.json().catch(() => null)) as { planId?: unknown } | null;
  const planId = typeof body?.planId === "string" ? body.planId : "";
  if (planId === "") return c.json({ error: "invalid_plan" }, 400);
  const intentKey = intentKeyOf(body);
  if (intentKey === null) return c.json({ error: "invalid_intent_key" }, 400);

  const now = new Date();
  const version = await quoteBillingPlan(member.db, planId, now.toISOString(), now);
  if (version === null) return c.json({ error: "billing_plan_not_sellable" }, 409);

  return await dispatchCommand(
    c,
    member.db,
    member.scope.workspaceId,
    intentKey,
    { planId },
    { kind: "subscription.checkout", planId: version.planId, catalogVersionId: version.id },
  );
}

/** Portal: one generic link to the gateway's own subscription management. */
export async function billingPortalRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageRole(member.scope.role)) return c.json({ error: "forbidden" }, 403);

  const body = (await c.req.json().catch(() => null)) as unknown;
  const intentKey = intentKeyOf(body);
  if (intentKey === null) return c.json({ error: "invalid_intent_key" }, 400);
  return await dispatchCommand(c, member.db, member.scope.workspaceId, intentKey, {}, {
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
  const intentKey = intentKeyOf(body);
  if (intentKey === null) return c.json({ error: "invalid_intent_key" }, 400);
  return await dispatchCommand(c, member.db, member.scope.workspaceId, intentKey, { atPeriodEnd: true }, {
    kind: "subscription.cancel",
    atPeriodEnd: true,
  });
}
