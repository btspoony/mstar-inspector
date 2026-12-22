/**
 * The tenant Top-Up checkout face.
 *
 * Same guards as the subscription commands plus Top-Up eligibility (Free and
 * active Pro may buy; Unlimited and paid past-due past grace may not). The
 * client supplies identity, quantity, intent key and an optional same-workspace
 * return path; price, Credits and pack version come only from the server-side
 * pack snapshot pinned into the command journal.
 */
import type { BillingGatewayCommandPayload } from "../contracts/billing";
import { isPaidRowEntitledAt } from "../contracts/billing";
import { isFlagEnabled } from "../admin/flags";
import { readActiveSubscription } from "../store/billing-entitlement";
import { quoteTopupPack } from "../store/billing-topup-packs";
import { billingHandoffConfig } from "../worker/billing-gateway";
import { deploymentModeOf } from "../worker/env";
import {
  canManageRole,
  requireMember,
  tenantNotFound,
  type DashboardContext,
} from "./index";
import { dispatchCommand, intentKeyOf } from "./billing-routes";
import { isFreeTierPlan, UNLIMITED_PLAN_ID } from "./entitlement";

/**
 * Validate the optional return path. It must be a same-origin, same-workspace
 * `/dashboard/<encoded ref>/...` path: no scheme/host, no protocol-relative
 * prefix, no backslash, no CR/LF (raw or percent-encoded), and no `..` segment
 * (raw or percent-encoded). Returns the normalized path or null.
 */
function validReturnPath(
  value: unknown,
  workspaceRef: string,
): string | null {
  if (value === undefined) return `/dashboard/${encodeURIComponent(workspaceRef)}/settings`;
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  if (/[\r\n\\\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.startsWith("//") || value.includes("://") || !value.startsWith("/dashboard/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (decoded.includes("..") || decoded.includes("\\") || /[\r\n]/.test(decoded)) return null;
  if (decoded.includes("://") || decoded.startsWith("//")) return null;
  const prefix = `/dashboard/${encodeURIComponent(workspaceRef)}/`;
  const decodedPrefix = `/dashboard/${workspaceRef}/`;
  if (!value.startsWith(prefix) && !decoded.startsWith(decodedPrefix)) return null;
  return value;
}

export async function billingTopupCheckoutRoute(c: DashboardContext): Promise<Response> {
  if (deploymentModeOf(c.env.DEPLOYMENT_MODE) !== "saas") return await tenantNotFound(c);
  const member = await requireMember(c);
  if (!member.ok) return member.response;
  if (!canManageRole(member.scope.role)) return c.json({ error: "forbidden" }, 403);
  if (!(await isFlagEnabled(member.db, "billing_checkout_open"))) {
    return c.json({ error: "billing_checkout_closed" }, 403);
  }
  if (billingHandoffConfig(c.env) === null) {
    return c.json({ error: "billing_gateway_unconfigured" }, 503);
  }

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (body === null || typeof body !== "object") {
    return c.json({ error: "invalid_pack" }, 400);
  }
  const packId = typeof body.packId === "string" ? body.packId.trim() : "";
  if (packId === "" || packId.length > 256) return c.json({ error: "invalid_pack" }, 400);
  const intentKey = intentKeyOf(body);
  if (intentKey === null) return c.json({ error: "invalid_intent_key" }, 400);

  const rawQuantity = body.quantity;
  const quantity = rawQuantity === undefined ? 1 : rawQuantity;
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1) {
    return c.json({ error: "invalid_quantity" }, 400);
  }

  const workspaceRef = c.get("tenant")?.ref ?? member.scope.workspaceId;
  const returnPath = validReturnPath(body.returnPath, workspaceRef);
  if (returnPath === null) return c.json({ error: "invalid_return_path" }, 400);

  const workspaceId = member.scope.workspaceId;
  const now = new Date();
  const nowIso = now.toISOString();
  const subscription = await readActiveSubscription(member.db, workspaceId);
  if (subscription !== null && subscription.plan_id === UNLIMITED_PLAN_ID) {
    return c.json({ error: "billing_topup_not_applicable" }, 409);
  }
  if (
    subscription !== null &&
    !isFreeTierPlan(subscription.plan_id) &&
    subscription.payment_status === "past_due" &&
    !isPaidRowEntitledAt(subscription, nowIso)
  ) {
    return c.json({ error: "billing_subscription_past_due" }, 409);
  }

  return await dispatchCommand(
    c,
    member.db,
    workspaceId,
    "credit.top_up_checkout",
    intentKey,
    { packId, quantity, returnPath },
    async (): Promise<BillingGatewayCommandPayload | Response> => {
      const quote = await quoteTopupPack(member.db, packId, nowIso);
      if (quote === null) return c.json({ error: "billing_pack_not_sellable" }, 409);
      if (quantity > quote.maxQuantity) return c.json({ error: "invalid_quantity" }, 400);
      return {
        kind: "credit.top_up_checkout",
        packId: quote.packId,
        packVersionId: quote.packVersionId,
        quantity,
      };
    },
    { returnPath, notSellableError: "billing_pack_not_sellable" },
  );
}
