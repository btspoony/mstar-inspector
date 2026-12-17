/**
 * Billing-path `AlertEventV2` push emitter (Ops Console `POST /alerts`).
 *
 * Reuses the existing notification surfaces — the Ops Console signal
 * credentials (`OPS_CONSOLE_SIGNAL_URL` / `OPS_CONSOLE_SIGNAL_TOKEN`) and the
 * generic `ALERT_WEBHOOK_URL` — so no new secret or binding is introduced.
 * The Console endpoint is the signal URL's origin with the canonical `/alerts`
 * path; the signal credential is a `mos_` source token and the event declares
 * that same source scope.
 *
 * Every push is bounded and fire-and-forget: a slow or failed delivery logs
 * one redacted warn and never changes a billing response or a cron tick, and
 * never swallows the billing failure the caller already recorded.
 *
 * No request data reaches the event: only a closed reason token, the
 * deployment environment and fresh opaque UUIDs. Secrets, payloads, signed
 * headers, tenant identities and driver messages cannot appear here.
 */
import { writeWorkerLog } from "../observability/workers-log";

/**
 * Hard fail-safe ceiling for one alert POST. Deliberately not read from D1
 * runtime settings: this emitter also fires while D1 is failing
 * (`storage_fault`), so reading settings here would add the faulting
 * dependency to the alert path.
 */
export const BILLING_ALERT_TIMEOUT_MS = 3_000;
export const BILLING_ALERT_PRODUCT = "inspector";
/** The `mos_` source credential already provisioned for the Console signal lane. */
export const BILLING_ALERT_SOURCE = "review-result";
export const BILLING_ALERT_ERROR_CLASS = "billing-failed";

export type BillingAlertReason =
  | "intake_conflict"
  | "intake_refused"
  | "intake_storage_fault"
  | "deferred_reconcile_failed";

const SUMMARIES: Record<BillingAlertReason, string> = {
  intake_conflict: "billing-failed: canonical event intake returned conflict (409)",
  intake_refused: "billing-failed: canonical event intake refused the delivery (500)",
  intake_storage_fault: "billing-failed: canonical event intake storage fault (500)",
  deferred_reconcile_failed: "billing-failed: deferred billing event reconciliation failed",
};

export type BillingAlertEnv = {
  ALERT_WEBHOOK_URL?: string;
  OPS_CONSOLE_SIGNAL_URL?: string;
  OPS_CONSOLE_SIGNAL_TOKEN?: string;
  ENVIRONMENT?: string;
  DEPLOYMENT_MODE?: string;
};

export type BillingAlertEventV2 = {
  schema_version: "2";
  event_id: string;
  episode_id: string;
  product: string;
  environment: string;
  source: string;
  error_class: typeof BILLING_ALERT_ERROR_CLASS;
  state: "active";
  occurred_at: string;
  sequence: number;
  counts: { occurrences: number; failures: number };
  summary: string;
};

export type BillingAlertOptions = {
  fetchImpl?: typeof fetch;
  now?: Date;
};

/** The deployment environment name, or null when this Worker cannot prove it. */
export function billingAlertEnvironment(env: BillingAlertEnv): "staging" | "production" | null {
  return env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "production" ? env.ENVIRONMENT : null;
}

/** Build one active AlertEventV2 from closed tokens and fresh opaque ids. */
export function buildBillingAlertEvent(
  reason: BillingAlertReason,
  environment: string,
  now: Date = new Date(),
): BillingAlertEventV2 {
  return {
    schema_version: "2",
    event_id: crypto.randomUUID(),
    episode_id: crypto.randomUUID(),
    product: BILLING_ALERT_PRODUCT,
    environment,
    source: BILLING_ALERT_SOURCE,
    error_class: BILLING_ALERT_ERROR_CLASS,
    state: "active",
    occurred_at: now.toISOString(),
    sequence: 1,
    counts: { occurrences: 1, failures: 1 },
    summary: SUMMARIES[reason],
  };
}

/** The Console `/alerts` endpoint on the configured signal origin. */
function consoleAlertsUrl(signalUrl: string): string | null {
  try {
    const url = new URL("/alerts", signalUrl);
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

type Sink = { name: "console" | "webhook"; url: string; token: string | null };

function sinksOf(env: BillingAlertEnv): Sink[] {
  const sinks: Sink[] = [];
  const signalUrl = env.OPS_CONSOLE_SIGNAL_URL;
  const token = env.OPS_CONSOLE_SIGNAL_TOKEN;
  if (signalUrl !== undefined && signalUrl !== "" && token !== undefined && token !== "") {
    const url = consoleAlertsUrl(signalUrl);
    if (url !== null) sinks.push({ name: "console", url, token });
  }
  const webhook = env.ALERT_WEBHOOK_URL;
  if (webhook !== undefined && webhook !== "") {
    sinks.push({ name: "webhook", url: webhook, token: null });
  }
  return sinks;
}

async function postAlert(
  sink: Sink,
  body: BillingAlertEventV2,
  fetchImpl: typeof fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(sink.url, {
      method: "POST",
      // A redirect could forward the Bearer source credential to another host.
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        ...(sink.token === null ? {} : { authorization: `Bearer ${sink.token}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BILLING_ALERT_TIMEOUT_MS),
    });
  } catch (error) {
    const detail = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network";
    writeWorkerLog(
      "warn",
      { event: "ops_billing_alert_failed", sink: sink.name, detail },
      "billing alert delivery failed",
    );
    return;
  }
  // Release the unread response body so workerd does not warn or hold the
  // connection open after this fire-and-forget post.
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    writeWorkerLog(
      "warn",
      { event: "ops_billing_alert_failed", sink: sink.name, detail: `http ${response.status}` },
      "billing alert delivery failed",
    );
  }
}

/**
 * Emit one billing-failed AlertEventV2 to every configured sink. Never throws,
 * never runs longer than `BILLING_ALERT_TIMEOUT_MS`, and is a no-op while the
 * deployment environment or a sink's configuration is absent.
 */
export async function emitBillingAlert(
  env: BillingAlertEnv,
  reason: BillingAlertReason,
  options: BillingAlertOptions = {},
): Promise<void> {
  // Fail closed: a deployment that cannot prove its environment, or that is
  // not a SaaS instance, has no scope to report under.
  if (env.DEPLOYMENT_MODE === "self-hosted") return;
  const environment = billingAlertEnvironment(env);
  if (environment === null) return;
  const sinks = sinksOf(env);
  if (sinks.length === 0) return;
  const event = buildBillingAlertEvent(reason, environment, options.now ?? new Date());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  await Promise.all(sinks.map((sink) => postAlert(sink, event, fetchImpl)));
}

/**
 * Fire-and-forget entry point. A `waitUntil` keeps the bounded push alive after
 * the response/cron returns without awaiting it; absent one the promise still
 * never rejects.
 */
export function dispatchBillingAlert(
  env: BillingAlertEnv,
  reason: BillingAlertReason,
  waitUntil?: (promise: Promise<unknown>) => void,
  options: BillingAlertOptions = {},
): void {
  const task = emitBillingAlert(env, reason, options);
  if (waitUntil !== undefined) {
    try {
      waitUntil(task);
      return;
    } catch {
      // Fall through to the detached promise.
    }
  }
  void task;
}
