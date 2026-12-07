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
import { effectiveAppCap, PRO_PLAN_ID, resolveWorkspacePlan } from "./entitlement";
import { canManageRole, requireMember, tenantNotFound, type DashboardContext } from "./index";
import { getProAppLimit } from "./runtime-config-store";

/** How many lot summaries and ledger entries one read returns. */
const LOT_SUMMARY_LIMIT = 25;
const LEDGER_LIMIT = 50;

/**
 * The tenant's recent ledger page. Exported so the index-shape test explains
 * the exact statement the route runs instead of a copy of it.
 */
export const LEDGER_HISTORY_SQL = `SELECT id, lot_id, kind, amount_micros, created_at
           FROM billing_credit_entries
          WHERE workspace_id = ?1
          ORDER BY created_at DESC, id DESC
          LIMIT ?2`;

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
      .prepare(LEDGER_HISTORY_SQL)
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
  // Pro's App capability is the live operator setting admission enforces; the
  // frozen catalogue column is deliberately not what this plan sells today.
  const proApps = quotes.some((quote) => quote.planId === PRO_PLAN_ID)
    ? (await getProAppLimit(member.db)).value
    : null;
  return c.json({
    plans: quotes.map(({ planId, name, catalogVersion }) => ({
      id: planId,
      name,
      priceCents: catalogVersion.priceCents,
      includedCreditMicros: catalogVersion.includedCreditMicros,
      creditsUnlimited: catalogVersion.creditsUnlimited,
      includedMembers: catalogVersion.includedMembers,
      appsPerWorkspace: effectiveAppCap(planId, catalogVersion.appsPerWorkspace, proApps),
      sharedBotAllowed: catalogVersion.sharedBotAllowed,
    })),
  });
}

/**
 * The intent key a command is claimed under.
 *
 * A command is a financial request, so a retry must not become a second one.
 * The browser names its INTENT: the same key resubmitted is the same request,
 * and a genuinely new action uses a new key. The claim is durable and keyed by
 * `(workspace, kind, intent_key)` in `billing_gateway_commands`, whose derived
 * `command_id` carries all three — so the primary key IS the atomic claim and
 * two simultaneous requests cannot both win it.
 *
 * `request_hash` is the hex SHA-256 of the CLIENT payload — never of the
 * outbound command, whose catalog snapshot the server re-resolves. An identical
 * retry replays the recorded response; a different payload under the same key is
 * a conflict instead of a second command.
 *
 * `request` is the ORIGINAL persisted command, and it is what every resend uses.
 * Reclaiming therefore cannot present the gateway new terms under an id it has
 * already seen: a timeout followed by a quota/catalog change keeps the pinned
 * snapshot in both the journal and the retried request.
 *
 * The lease is the recovery half. A claim is committed `pending` before the
 * send, so a worker killed between those steps — or between a gateway success
 * and recording it — would otherwise leave the intent in progress with no live
 * sender. `lease_token` names the attempt and `lease_until` says when it may be
 * presumed dead; an expired lease or a `failed` row is reclaimed by a
 * compare-and-set, which is what keeps exactly one live sender. Every result
 * write is fenced on the winning token, so a stale sender can never overwrite it.
 *
 * Recovering a claim whose gateway call MIGHT have succeeded is safe because the
 * gateway sees the same `command_id` with the same pinned request: an idempotent
 * gateway answers its original command, which is exactly the intent's identity.
 */
const INTENT_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * How long a sender may hold a claim before another request may take it over.
 * It bounds the gateway call (10s) plus the result write, with room for a slow
 * D1 round trip; a longer lease only delays recovery, never risks a double send,
 * because the takeover reuses the same command id.
 */
const CLAIM_LEASE_SEC = 60;

/**
 * The database's own clock, in the stored ISO-8601 shape. Lease deadlines and
 * expiry predicates are evaluated by SQLite at the statement, never compared to
 * a Worker timestamp: a value read before an await describes a moment that has
 * already passed by the time the write lands.
 */
const SQL_NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const SQL_LEASE_UNTIL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${CLAIM_LEASE_SEC} seconds')`;

type ClaimRow = {
  command_id: string;
  request_hash: string;
  request: string;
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

/** A recorded answer, replayed verbatim for an identical retry. */
function recordedAnswer(claim: ClaimRow): Response {
  return Response.json({ commandId: claim.command_id, ...(JSON.parse(claim.response ?? "{}") as object) });
}

/**
 * Claim the intent, send it at most once per lease, and record the answer.
 *
 * The INSERT is the concurrency control: `ON CONFLICT DO NOTHING` reports zero
 * changed rows to every loser, which then answers from the winner's row instead
 * of sending. A loser takes the claim over only when the winner can no longer be
 * live — `failed`, or `pending` with an expired lease — and that takeover is
 * itself a compare-and-set over the exact state it read, so two recoverers
 * cannot both win it.
 *
 * Every deadline and every expiry predicate is SQLITE's clock, evaluated by the
 * statement that acts on it. A timestamp captured in the Worker before an await
 * would describe a moment that has already passed when the write lands, so a
 * delayed renewal could certify a lease that expired in the meantime.
 *
 * After the renewal awaits, the claim is read back and its usability is decided
 * by the database again: a lease that expired (or was taken over) during that
 * await refuses the send. That, plus the same `command_id` on every attempt, is
 * what keeps the residual overlap to a gateway that is idempotent by that id —
 * nothing here can prevent two requests from reaching it, so the fence exists to
 * make the second one refuse rather than race.
 *
 * Nothing here writes to the subscription: the gateway's canonical events own
 * that state.
 */
async function dispatchCommand(
  c: DashboardContext,
  db: D1Like,
  workspaceId: string,
  kind: BillingGatewayCommandPayload["kind"],
  intentKey: string,
  intentPayload: unknown,
  quote: () => Promise<BillingGatewayCommandPayload | null>,
): Promise<Response> {
  const config = billingGatewayConfig(c.env);
  if (config === null) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  const requestHash = await digestOf(JSON.stringify(intentPayload));
  const commandId = commandIdOf(workspaceId, kind, intentKey);
  const leaseToken = crypto.randomUUID();

  const readClaim = () =>
    db
      .prepare(
        `SELECT command_id, request_hash, request, status, response
           FROM billing_gateway_commands WHERE command_id = ?1`,
      )
      .bind(commandId)
      .first<ClaimRow>();

  const inProgress = () => c.json({ error: "billing_command_in_progress", commandId }, 409);

  let claim = await readClaim();
  if (claim !== null) {
    if (claim.request_hash !== requestHash) {
      return c.json({ error: "billing_intent_conflict", commandId }, 409);
    }
    if (claim.status === "sent") return recordedAnswer(claim);
    const reclaimed =
      claim.status === "failed"
        ? await db
            .prepare(
              `UPDATE billing_gateway_commands
                  SET status = 'pending', response = NULL, lease_token = ?2,
                      lease_until = ${SQL_LEASE_UNTIL}, updated_at = ${SQL_NOW}
                WHERE command_id = ?1 AND status = 'failed'`,
            )
            .bind(commandId, leaseToken)
            .run()
        : await db
            .prepare(
              `UPDATE billing_gateway_commands
                  SET lease_token = ?2, lease_until = ${SQL_LEASE_UNTIL}, updated_at = ${SQL_NOW}
                WHERE command_id = ?1 AND status = 'pending' AND lease_until < ${SQL_NOW}`,
            )
            .bind(commandId, leaseToken)
            .run();
    // A live `pending` lease is another sender; a losing reclaim raced one.
    if (reclaimed.meta.changes === 0) return inProgress();
  } else {
    // A retry resends what the journal already pinned: only a NEW claim
    // quotes, so a retry never depends on today's price.
    const quoted = await quote();
    if (quoted === null) return c.json({ error: "billing_plan_not_sellable" }, 409);
    const inserted = await db
      .prepare(
        `INSERT INTO billing_gateway_commands
           (command_id, workspace_id, kind, request_hash, request, status, response,
            lease_token, lease_until, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', NULL, ?6,
                 ${SQL_LEASE_UNTIL}, ${SQL_NOW}, ${SQL_NOW})
         ON CONFLICT (command_id) DO NOTHING`,
      )
      .bind(commandId, workspaceId, kind, requestHash, JSON.stringify(quoted), leaseToken)
      .run();
    claim = await readClaim();
    if (claim === null) return c.json({ error: "billing_command_unavailable" }, 500);
    if (inserted.meta.changes === 0) {
      // A concurrent sender claimed it first; answer from that row, not a send.
      if (claim.request_hash !== requestHash) {
        return c.json({ error: "billing_intent_conflict", commandId }, 409);
      }
      return claim.status === "sent" ? recordedAnswer(claim) : inProgress();
    }
  }

  // Renew for the send, fenced on ownership AND on unexpired-ness, both decided
  // by the database at this statement.
  await db
    .prepare(
      `UPDATE billing_gateway_commands
          SET lease_until = ${SQL_LEASE_UNTIL}, updated_at = ${SQL_NOW}
        WHERE command_id = ?1 AND lease_token = ?2 AND status = 'pending'
          AND lease_until >= ${SQL_NOW}`,
    )
    .bind(commandId, leaseToken)
    .run();

  // Read the claim back AFTER that await: a lease that expired (or was taken
  // over) while the renewal was in flight must not send, whatever the update
  // reported.
  const usable = await db
    .prepare(
      `SELECT request, status, lease_token,
              (lease_until IS NOT NULL AND lease_until >= ${SQL_NOW}) AS usable
         FROM billing_gateway_commands WHERE command_id = ?1`,
    )
    .bind(commandId)
    .first<{ request: string; status: string; lease_token: string | null; usable: number }>();
  if (usable === null) return c.json({ error: "billing_command_unavailable" }, 500);
  if (usable.usable === 0 || usable.status !== "pending" || usable.lease_token !== leaseToken) {
    return inProgress();
  }

  // The ORIGINAL persisted command is what every send uses, so a retry after a
  // quota or catalog change cannot move the pinned terms under the same id.
  const pinned = JSON.parse(usable.request) as BillingGatewayCommandPayload;
  const result = await createBillingGatewayClient(config).send({
    workspaceId,
    command: pinned,
    commandId,
  });
  const recorded = result.ok
    ? JSON.stringify({ url: result.url })
    : JSON.stringify({ code: result.code, status: result.status ?? null });
  // Fenced on this attempt's token: a sender whose lease was taken over records
  // nothing, so it cannot overwrite the winner's answer.
  await db
    .prepare(
      `UPDATE billing_gateway_commands
          SET status = ?1, response = ?2, updated_at = ?3, lease_until = NULL
        WHERE command_id = ?4 AND lease_token = ?5`,
    )
    .bind(result.ok ? "sent" : "failed", recorded, new Date().toISOString(), commandId, leaseToken)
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

  return await dispatchCommand(
    c,
    member.db,
    member.scope.workspaceId,
    "subscription.checkout",
    intentKey,
    { planId },
    async () => {
      const now = new Date();
      const version = await quoteBillingPlan(member.db, planId, now.toISOString(), now);
      return version === null
        ? null
        : { kind: "subscription.checkout", planId: version.planId, catalogVersionId: version.id };
    },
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
  return await dispatchCommand(
    c,
    member.db,
    member.scope.workspaceId,
    "subscription.portal",
    intentKey,
    {},
    async () => ({ kind: "subscription.portal" }),
  );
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
  return await dispatchCommand(
    c,
    member.db,
    member.scope.workspaceId,
    "subscription.cancel",
    intentKey,
    { atPeriodEnd: true },
    async () => ({ kind: "subscription.cancel", atPeriodEnd: true }),
  );
}
