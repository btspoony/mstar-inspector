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
 * canonical events, never from this module. See
 * docs/specs/architecture/billing-and-credits.md.
 */
import type {
  BillingEntryKind,
  BillingGatewayCommandPayload,
  BillingLotSource,
} from "../contracts/billing";
import { buildBillingHandoffPayload } from "../contracts/billing-wire";
import { isFlagEnabled } from "../admin/flags";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import {
  materializeFreeSharedBotAllowed,
  quoteBillingCatalog,
  quoteBillingPlan,
} from "../store/billing-catalog";
import { quoteTopupPacks } from "../store/billing-topup-packs";
import { resolveEffectiveCreditPosition } from "../store/billing-credits";
import { readWorkspaceBillingProjection } from "../store/billing-projection";
import { readD1Bookmark, sessionForRead } from "../store/d1-session";
import type { D1Like } from "../store/types";
import {
  billingHandoffConfig,
  billingLivemode,
  encodeBillingHandoffPayload,
  signBillingHandoffPayload,
} from "../worker/billing-gateway";
import { deploymentModeOf } from "../worker/env";
import { effectiveAppCap, FREE_PLAN_ID, PRO_PLAN_ID, resolveWorkspacePlan } from "./entitlement";
import { canManageRole, requireMember, tenantNotFound, type DashboardContext } from "./index";
import { readReviewEstimateBasis, reviewEstimatesFor } from "./quota-faces";
import {
  getBillingLowBalanceWarnPercent,
  getFreeSharedBotAllowed,
  getProAppLimit,
} from "./runtime-config-store";
import { base64urlDecode, base64urlEncode } from "./session";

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

/** Default and maximum `limit` of the keyset-paginated tenant ledger. */
const BILLING_LEDGER_DEFAULT_LIMIT = 50;
const BILLING_LEDGER_MAX_LIMIT = 100;

/**
 * First page of the tenant's ledger, newest first. Exported with the cursor
 * variant so the index-shape test explains the exact statement the route runs.
 */
export const BILLING_LEDGER_PAGE_SQL = `SELECT e.id, e.lot_id, l.source AS lot_source, e.kind, e.amount_micros, e.created_at
           FROM billing_credit_entries e
           LEFT JOIN billing_credit_lots l ON l.id = e.lot_id AND l.workspace_id = e.workspace_id
          WHERE e.workspace_id = ?1
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT ?2`;

/** One page after `(createdAt, id)`: the keyset predicate replaces OFFSET. */
export const BILLING_LEDGER_PAGE_CURSOR_SQL = `SELECT e.id, e.lot_id, l.source AS lot_source, e.kind, e.amount_micros, e.created_at
           FROM billing_credit_entries e
           LEFT JOIN billing_credit_lots l ON l.id = e.lot_id AND l.workspace_id = e.workspace_id
          WHERE e.workspace_id = ?1
            AND (e.created_at < ?2 OR (e.created_at = ?2 AND e.id < ?3))
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT ?4`;

type BillingLedgerCursor = { createdAt: string; id: string };
export type BillingLedgerPageRow = {
  id: string;
  lotId: string | null;
  lotSource: BillingLotSource | null;
  kind: BillingEntryKind;
  amountMicros: number;
  createdAt: string;
};
export type BillingLedgerPage = {
  items: BillingLedgerPageRow[];
  nextCursor: string | null;
};

type LedgerPageDbRow = {
  id: string;
  lot_id: string | null;
  lot_source: BillingLotSource | null;
  kind: BillingEntryKind;
  amount_micros: number;
  created_at: string;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function encodeBillingLedgerCursor(cursor: BillingLedgerCursor): string {
  return `v1.${base64urlEncode(textEncoder.encode(JSON.stringify(cursor)))}`;
}

/** `v1.base64url({createdAt,id})` with an RFC3339 instant and a non-empty id, or null. */
function decodeBillingLedgerCursor(value: string): BillingLedgerCursor | null {
  if (!value.startsWith("v1.")) return null;
  const bytes = base64urlDecode(value.slice(3));
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { createdAt, id, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length !== 0) return null;
  if (typeof createdAt !== "string" || typeof id !== "string" || id.length === 0) return null;
  const normalized = normalizeRfc3339(createdAt);
  if (normalized === undefined) return null;
  return { createdAt: normalized, id };
}

type LedgerQueryResult =
  | { ok: true; limit: number; cursor: BillingLedgerCursor | null }
  | { ok: false; error: "unknown_query" | "invalid_query" | "invalid_limit" | "invalid_cursor" };

function parseBillingLedgerQuery(url: URL): LedgerQueryResult {
  let limit = BILLING_LEDGER_DEFAULT_LIMIT;
  let cursor: BillingLedgerCursor | null = null;
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (key !== "cursor" && key !== "limit") return { ok: false, error: "unknown_query" };
    if (seen.has(key)) return { ok: false, error: "invalid_query" };
    seen.add(key);
    if (key === "limit") {
      if (!/^\d+$/.test(value)) return { ok: false, error: "invalid_limit" };
      const parsed = Number(value);
      if (parsed < 1 || parsed > BILLING_LEDGER_MAX_LIMIT) return { ok: false, error: "invalid_limit" };
      limit = parsed;
    } else {
      const parsed = decodeBillingLedgerCursor(value);
      if (parsed === null) return { ok: false, error: "invalid_cursor" };
      cursor = parsed;
    }
  }
  return { ok: true, limit, cursor };
}

/**
 * One bounded keyset page of the tenant's ledger. Fetches `limit + 1` rows so
 * `nextCursor` reflects only a real following row, and returns no total.
 */
export async function listBillingLedgerPage(
  db: D1Like,
  workspaceId: string,
  query: { limit: number; cursor: BillingLedgerCursor | null },
): Promise<BillingLedgerPage> {
  const fetchLimit = query.limit + 1;
  const statement =
    query.cursor === null
      ? db.prepare(BILLING_LEDGER_PAGE_SQL).bind(workspaceId, fetchLimit)
      : db
          .prepare(BILLING_LEDGER_PAGE_CURSOR_SQL)
          .bind(workspaceId, query.cursor.createdAt, query.cursor.id, fetchLimit);
  const { results } = await statement.all<LedgerPageDbRow>();
  const items = results.slice(0, query.limit).map((row) => ({
    id: row.id,
    lotId: row.lot_id,
    lotSource: row.lot_source,
    kind: row.kind,
    amountMicros: row.amount_micros,
    createdAt: row.created_at,
  }));
  const last = items.at(-1);
  const nextCursor =
    results.length > query.limit && last !== undefined
      ? encodeBillingLedgerCursor({ createdAt: last.createdAt, id: last.id })
      : null;
  return { items, nextCursor };
}

/**
 * The tenant's ledger page. Same member and SaaS-only guards as
 * `/api/billing`, with malformed query input refused before any read.
 */
export async function billingLedgerReadRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const query = parseBillingLedgerQuery(new URL(c.req.url));
  if (!query.ok) return c.json({ error: query.error }, 400);
  const readDb = sessionForRead(member.db, readD1Bookmark(c));
  return c.json(await listBillingLedgerPage(readDb, member.scope.workspaceId, query));
}

/** Default and maximum `limit` of the keyset-paginated tenant lots. */
export const BILLING_LOTS_DEFAULT_LIMIT = 25;
export const BILLING_LOTS_MAX_LIMIT = 100;

const LOTS_PAGE_COLUMNS = `id, source, granted_micros, remaining_micros, expires_at, created_at, sequence`;

/**
 * First page of the tenant's Credit lots, newest allocated first. Exported with
 * the cursor variant so the index-shape test explains the exact statement the
 * route runs.
 */
export const BILLING_LOTS_PAGE_SQL = `SELECT ${LOTS_PAGE_COLUMNS}
           FROM billing_credit_lots
          WHERE workspace_id = ?1
          ORDER BY sequence DESC
          LIMIT ?2`;

/** One page after a sequence cursor: the keyset predicate replaces OFFSET. */
export const BILLING_LOTS_PAGE_CURSOR_SQL = `SELECT ${LOTS_PAGE_COLUMNS}
           FROM billing_credit_lots
          WHERE workspace_id = ?1
            AND sequence < ?2
          ORDER BY sequence DESC
          LIMIT ?3`;

type BillingLotsCursor = { sequence: number };
type BillingLotsStatusFilter = "all" | "active" | "inactive";
type BillingLotStatus = "active" | "depleted" | "expired";
type BillingLotsQuery = {
  limit: number;
  cursor: BillingLotsCursor | null;
  status: BillingLotsStatusFilter;
};
export type BillingLotPageRow = {
  id: string;
  source: BillingLotSource;
  grantedMicros: number;
  remainingMicros: number;
  expiresAt: string | null;
  createdAt: string;
  status: BillingLotStatus;
};
export type BillingLotPage = {
  items: BillingLotPageRow[];
  nextCursor: string | null;
};

type LotsPageDbRow = {
  id: string;
  source: BillingLotSource;
  granted_micros: number;
  remaining_micros: number;
  expires_at: string | null;
  created_at: string;
  sequence: number;
};

function encodeBillingLotsCursor(cursor: BillingLotsCursor): string {
  return `v1.${base64urlEncode(textEncoder.encode(JSON.stringify(cursor)))}`;
}

/** `v1.base64url({sequence})` with a positive safe integer sequence, or null. */
function decodeBillingLotsCursor(value: string): BillingLotsCursor | null {
  if (!value.startsWith("v1.")) return null;
  const bytes = base64urlDecode(value.slice(3));
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { sequence, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length !== 0) return null;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return null;
  return { sequence };
}

type LotsQueryResult =
  | {
      ok: true;
      limit: number;
      cursor: BillingLotsCursor | null;
      status: BillingLotsStatusFilter;
    }
  | {
      ok: false;
      error: "unknown_query" | "invalid_query" | "invalid_limit" | "invalid_status" | "invalid_cursor";
    };

function isBillingLotsStatusFilter(value: string): value is BillingLotsStatusFilter {
  return value === "all" || value === "active" || value === "inactive";
}

function parseBillingLotsQuery(url: URL): LotsQueryResult {
  let limit = BILLING_LOTS_DEFAULT_LIMIT;
  let cursor: BillingLotsCursor | null = null;
  let status: BillingLotsStatusFilter = "all";
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (key !== "cursor" && key !== "limit" && key !== "status") {
      return { ok: false, error: "unknown_query" };
    }
    if (seen.has(key)) return { ok: false, error: "invalid_query" };
    seen.add(key);
    if (key === "limit") {
      if (!/^\d+$/.test(value)) return { ok: false, error: "invalid_limit" };
      const parsed = Number(value);
      if (parsed < 1 || parsed > BILLING_LOTS_MAX_LIMIT) {
        return { ok: false, error: "invalid_limit" };
      }
      limit = parsed;
    } else if (key === "status") {
      if (!isBillingLotsStatusFilter(value)) return { ok: false, error: "invalid_status" };
      status = value;
    } else {
      const parsed = decodeBillingLotsCursor(value);
      if (parsed === null) return { ok: false, error: "invalid_cursor" };
      cursor = parsed;
    }
  }
  return { ok: true, limit, cursor, status };
}

function filteredLotsSql(
  status: Exclude<BillingLotsStatusFilter, "all">,
  hasCursor: boolean,
  nowParam: number,
): string {
  const predicate =
    status === "active"
      ? `remaining_micros > 0 AND (expires_at IS NULL OR expires_at > ?${nowParam})`
      : `(remaining_micros <= 0 OR (expires_at IS NOT NULL AND expires_at <= ?${nowParam}))`;
  const limitParam = nowParam + 1;
  return hasCursor
    ? `SELECT ${LOTS_PAGE_COLUMNS}
           FROM billing_credit_lots
          WHERE workspace_id = ?1
            AND sequence < ?2
            AND ${predicate}
          ORDER BY sequence DESC
          LIMIT ?${limitParam}`
    : `SELECT ${LOTS_PAGE_COLUMNS}
           FROM billing_credit_lots
          WHERE workspace_id = ?1
            AND ${predicate}
          ORDER BY sequence DESC
          LIMIT ?${limitParam}`;
}

function billingLotStatus(
  row: Pick<LotsPageDbRow, "expires_at" | "remaining_micros">,
  nowIso: string,
): BillingLotStatus {
  if (row.expires_at !== null && row.expires_at <= nowIso) return "expired";
  return row.remaining_micros <= 0 ? "depleted" : "active";
}

/**
 * One bounded keyset page of the tenant's Credit lots. Fetches `limit + 1` rows
 * so `nextCursor` reflects only a real following row, and returns no total.
 */
export async function listBillingLotsPage(
  db: D1Like,
  workspaceId: string,
  query: BillingLotsQuery,
  now: Date = new Date(),
): Promise<BillingLotPage> {
  const fetchLimit = query.limit + 1;
  const nowIso = now.toISOString();
  let sql: string;
  let binds: Array<string | number>;
  if (query.status === "all") {
    if (query.cursor === null) {
      sql = BILLING_LOTS_PAGE_SQL;
      binds = [workspaceId, fetchLimit];
    } else {
      sql = BILLING_LOTS_PAGE_CURSOR_SQL;
      binds = [workspaceId, query.cursor.sequence, fetchLimit];
    }
  } else {
    sql = filteredLotsSql(query.status, query.cursor !== null, query.cursor === null ? 2 : 3);
    binds =
      query.cursor === null
        ? [workspaceId, nowIso, fetchLimit]
        : [workspaceId, query.cursor.sequence, nowIso, fetchLimit];
  }
  const { results } = await db.prepare(sql).bind(...binds).all<LotsPageDbRow>();
  const rows = results.slice(0, query.limit);
  const items = rows.map((row) => ({
    id: row.id,
    source: row.source,
    grantedMicros: row.granted_micros,
    remainingMicros: row.remaining_micros,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    status: billingLotStatus(row, nowIso),
  }));
  const last = rows.at(-1);
  const nextCursor =
    results.length > query.limit && last !== undefined
      ? encodeBillingLotsCursor({ sequence: last.sequence })
      : null;
  return { items, nextCursor };
}

/**
 * The tenant's paginated Credit lots page. Same member and SaaS-only guards as
 * `/api/billing`, with malformed query input refused before any read.
 */
export async function billingLotsReadRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const query = parseBillingLotsQuery(new URL(c.req.url));
  if (!query.ok) return c.json({ error: query.error }, 400);
  const readDb = sessionForRead(member.db, readD1Bookmark(c));
  return c.json(await listBillingLotsPage(readDb, member.scope.workspaceId, query));
}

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
 * The Credits are the effective position read live through the same planner
 * preflight uses, so a Free workspace whose current-month lot is not minted
 * still shows its pending allowance — and nothing here writes. The projection
 * remains the source for subscription display fields and `updatedAt`. The plan
 * is the LIVE resolver's answer, exactly like the review-usage read: a replica
 * may still carry the previous plan. Only Credits are exposed — RP stays
 * internal.
 */
export async function billingReadRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  const workspaceId = member.scope.workspaceId;
  const readDb = sessionForRead(member.db, readD1Bookmark(c));
  const now = new Date();
  const plan = await resolveWorkspacePlan(member.db, workspaceId, "saas", { includeAppCaps: false });

  const [stored, position, lots, ledger, lowBalanceWarn, reviewEstimates] = await Promise.all([
    readWorkspaceBillingProjection(readDb, workspaceId),
    resolveEffectiveCreditPosition(readDb, workspaceId, plan.id, now),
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
    getBillingLowBalanceWarnPercent(readDb),
    readReviewEstimateBasis(member.db, workspaceId, plan.id, "saas", now).then(reviewEstimatesFor),
  ]);

  return c.json({
    workspaceId,
    billingConfigured: billingHandoffConfig(c.env) !== null,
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
      balanceMicros: position.balanceMicros,
      reservedMicros: position.reservedMicros,
      includedRemainingMicros: position.includedRemainingMicros,
    },
    pendingFreeGrant: position.pendingFreeGrant,
    lowBalanceWarningPercent: lowBalanceWarn.percent,
    review_estimates: reviewEstimates,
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
  if (billingHandoffConfig(c.env) === null) {
    return c.json({ error: "billing_gateway_unconfigured" }, 503);
  }

  const now = new Date();
  // Free's shared-bot capability follows the live runtime switch; a clean read
  // freezes a change as a new immutable catalog version before the quote is
  // read. A degraded read cannot prove the switch, so it appends nothing.
  const freeSharedBot = await getFreeSharedBotAllowed(member.db);
  const freeSharedBotAllowed = freeSharedBot.value;
  const materialized = freeSharedBot.degraded
    ? null
    : await materializeFreeSharedBotAllowed(member.db, freeSharedBotAllowed, now);
  const quoteAt = new Date(
    Math.max(
      now.getTime(),
      materialized === null || materialized.effectiveFrom === null
        ? 0
        : Date.parse(materialized.effectiveFrom),
    ),
  ).toISOString();
  const [quotes, packs] = await Promise.all([
    quoteBillingCatalog(member.db, quoteAt),
    quoteTopupPacks(member.db, quoteAt),
  ]);
  // Pro's App capability is the live operator setting admission enforces; the
  // frozen catalogue column is deliberately not what this plan sells today.
  const proApps = quotes.some((quote) => quote.planId === PRO_PLAN_ID)
    ? (await getProAppLimit(member.db)).value
    : null;
  return c.json({
    checkoutOpen: await isFlagEnabled(member.db, "billing_checkout_open"),
    plans: quotes.map(({ planId, name, catalogVersion }) => ({
      id: planId,
      name,
      priceCents: catalogVersion.priceCents,
      includedCreditMicros: catalogVersion.includedCreditMicros,
      creditsUnlimited: catalogVersion.creditsUnlimited,
      includedMembers: catalogVersion.includedMembers,
      appsPerWorkspace: effectiveAppCap(planId, catalogVersion.appsPerWorkspace, proApps),
      sharedBotAllowed:
        planId === FREE_PLAN_ID ? freeSharedBotAllowed : catalogVersion.sharedBotAllowed,
    })),
    packs: packs.map(({ packId, name, priceCents, creditMicros, maxQuantity, sortOrder, packVersionId }) => ({
      id: packId,
      name,
      priceCents,
      creditMicros,
      maxQuantity,
      sortOrder,
      packVersionId,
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
 * signed browser handoff, whose catalog snapshot the server re-resolves. An
 * identical retry reuses the original persisted request; a different payload
 * under the same key is a conflict instead of a second command.
 */
const INTENT_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

type CommandRow = {
  request_hash: string | null;
  request: string;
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
 * Claim the intent locally and answer with one signed browser handoff.
 *
 * The journal pins the server-resolved payload before anything leaves the
 * Worker, so a retry after a lost handoff reuses the original terms instead of
 * quoting again. Nothing here writes to the subscription: the gateway's
 * canonical events own that state.
 */
export async function dispatchCommand(
  c: DashboardContext,
  db: D1Like,
  workspaceId: string,
  kind: BillingGatewayCommandPayload["kind"],
  intentKey: string,
  intentPayload: unknown,
  quote: () => Promise<BillingGatewayCommandPayload | null | Response>,
  options: { returnPath?: string; notSellableError?: string } = {},
): Promise<Response> {
  const config = billingHandoffConfig(c.env);
  if (config === null) return c.json({ error: "billing_gateway_unconfigured" }, 503);

  const requestHash = await digestOf(JSON.stringify(intentPayload));
  const commandId = commandIdOf(workspaceId, kind, intentKey);
  const readClaim = () =>
    db
      .prepare("SELECT request_hash, request FROM billing_gateway_commands WHERE command_id = ?1")
      .bind(commandId)
      .first<CommandRow>();

  let claim = await readClaim();
  if (claim !== null && claim.request_hash !== requestHash) {
    return c.json({ error: "billing_intent_conflict", commandId }, 409);
  }
  if (claim === null) {
    const quoted = await quote();
    if (quoted instanceof Response) return quoted;
    if (quoted === null) {
      return c.json({ error: options.notSellableError ?? "billing_plan_not_sellable" }, 409);
    }
    await db
      .prepare(
        `INSERT INTO billing_gateway_commands
           (command_id, workspace_id, kind, request_hash, request, status, response,
            created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'sent', NULL,
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (command_id) DO NOTHING`,
      )
      .bind(commandId, workspaceId, kind, requestHash, JSON.stringify(quoted))
      .run();
    claim = await readClaim();
    if (claim === null) return c.json({ error: "billing_command_unavailable" }, 500);
    if (claim.request_hash !== requestHash) {
      return c.json({ error: "billing_intent_conflict", commandId }, 409);
    }
  }

  const pinned = JSON.parse(claim.request) as BillingGatewayCommandPayload;
  const origin = new URL(c.req.url).origin;
  const workspaceRef = c.get("tenant")?.ref ?? workspaceId;
  const returnUrl = `${origin}${options.returnPath ?? `/dashboard/${encodeURIComponent(workspaceRef)}/settings`}`;
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 300;

  const payload = encodeBillingHandoffPayload(
    buildBillingHandoffPayload({
      commandId,
      workspaceId,
      command: pinned,
      returnUrl,
      iat,
      exp,
      livemode: billingLivemode(c.env),
    }),
  );
  const signature = await signBillingHandoffPayload(config.secret, payload);
  return c.json(
    { commandId, handoffUrl: config.handoffUrl, payload, signature },
    200,
    { "cache-control": "no-store" },
  );
}

/**
 * The caller-supplied intent key of one command body.
 *
 * Absent or malformed is a 400 rather than a silently minted key: the whole
 * point of the identity is that the CLIENT owns it, so a request that names
 * none cannot be retried safely.
 */
export function intentKeyOf(body: unknown): string | null {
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
  if (!(await isFlagEnabled(member.db, "billing_checkout_open"))) {
    return c.json({ error: "billing_checkout_closed" }, 403);
  }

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
      const version = await quoteBillingPlan(member.db, planId, now.toISOString());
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
