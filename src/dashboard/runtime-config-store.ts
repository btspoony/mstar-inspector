import { isReviewLevel, REVIEW_LEVELS, REVIEW_SEATS, type ReviewLevel } from "../../packages/shared/src/runtime";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import {
  DEFAULT_CHECK_MIN_SCORE,
  isCheckMinScoreValue,
} from "../contracts/review-gate";
import type { DashboardD1, DashboardD1Statement } from "./users";
import type { DeploymentMode } from "../worker/env";
import { SWEEP_FIELDS, type SweepField, type SweepLimits, type SweepValues } from "../contracts/sweep-settings";
import { ATTEMPT_LOG_RETENTION_DAYS } from "../contracts/log-event";
import { QUEUE_MAX_ATTEMPTS } from "../store/failure-store";
import { RECONCILE_FIELDS, RECONCILE_RULES, RECONCILE_DEFAULTS, invalidReconcileRelations, type ReconcileField, type ReconcileValues } from "../contracts/reconcile-settings";
import { CHECK_UPDATE_MIN } from "../contracts/check-budgets";
import { isFlagEnabled } from "../admin/flags";
import {
  DEFAULT_LLM_PROXY_POLICY,
  parseLlmProxyPolicy,
  type LlmProxyPolicy,
} from "../../packages/shared/src/llm-proxy-policy";

export { CHECK_UPDATE_MIN } from "../contracts/check-budgets";

/** PK of the system row in `review_runtime_settings`. */
export const SYSTEM_CONCURRENCY_KEY = "review.concurrency.system";
/** PK of the platform-owned per-workspace default row. */
export const WORKSPACE_CONCURRENCY_KEY = "review.concurrency.workspace_default";
/** Absent system row: the platform-wide quota. */
export const SYSTEM_CONCURRENCY_DEFAULT = 256;
/** Absent workspace-default row: the per-workspace admission share. */
export const WORKSPACE_CONCURRENCY_DEFAULT = 32;
/** Lower bound of a stored value; also the degraded read fallback. */
export const CONCURRENCY_MIN = 1;
/**
 * Upper bound of the system value: the platform-wide quota, independent of the
 * queue ceiling. A stored 256 is a valid quota the platform can only saturate
 * to 250 (Cloudflare's delivery limit), which the operator console states.
 */
export const SYSTEM_CONCURRENCY_MAX = 256;
/** Upper bound of the workspace-default value: the per-workspace maximum. */
export const WORKSPACE_CONCURRENCY_MAX = 32;
/** PK of the platform multi-push strategy row. */
export const MULTI_PUSH_STRATEGY_KEY = "review.multi_push.strategy";
/** PK of the platform rapid-push debounce row. */
export const RAPID_PUSH_DEBOUNCE_KEY = "review.multi_push.rapid_push_debounce_ms";

/** PK of the terminalize-hook budget row (spec §7.10). */
export const CHECK_TERMINALIZE_KEY = "review.check.terminalize_timeout_ms";
/** PK of the bounded `checks.update` budget row (spec §7.10). */
export const CHECK_UPDATE_KEY = "review.check.update_timeout_ms";
/** Absent terminalize row: the 10 s inline budget §7.10 states. */
export const CHECK_TERMINALIZE_DEFAULT = 10_000;
/** Absent update row: the 5 s bound on the one terminal `checks.update`. */
export const CHECK_UPDATE_DEFAULT = 5_000;
/** Range of a stored terminalize budget. */
export const CHECK_TERMINALIZE_MIN = 1_000;
export const CHECK_TERMINALIZE_MAX = 30_000;
/** Range of a stored update budget. */
export const CHECK_UPDATE_MAX = 15_000;
const CHECK_BUDGETS_TARGET = "review.check.budgets";

/** PK of the comment-claim outbox retry window (migration 0048). */
export const COMMENT_CLAIM_RETRY_KEY = "review.comment_claim.retry_ms";
/** PK of the comment-claim outbox attempt cap. */
export const COMMENT_CLAIM_ATTEMPTS_KEY = "review.comment_claim.max_attempts";
/** PK of the comment-claim outbox batch size. */
export const COMMENT_CLAIM_OUTBOX_KEY = "review.comment_claim.outbox_cap";
/** Absent retry row: the 5-minute protocol window (well under one sweep interval). */
export const COMMENT_CLAIM_RETRY_DEFAULT = 300_000;
/** Absent attempts row: three outbox attempts before a claim expires. */
export const COMMENT_CLAIM_ATTEMPTS_DEFAULT = 3;
/** Absent outbox row: twenty claims re-sent per sweep. */
export const COMMENT_CLAIM_OUTBOX_DEFAULT = 20;
/** Range of a stored retry window: under 30 s would duplicate an in-flight send. */
export const COMMENT_CLAIM_RETRY_MIN = 30_000;
export const COMMENT_CLAIM_RETRY_MAX = 3_600_000;
/** Range of a stored attempt cap. */
export const COMMENT_CLAIM_ATTEMPTS_MIN = 1;
export const COMMENT_CLAIM_ATTEMPTS_MAX = 10;
/** Range of a stored outbox batch size. */
export const COMMENT_CLAIM_OUTBOX_MIN = 1;
export const COMMENT_CLAIM_OUTBOX_MAX = 100;
const COMMENT_CLAIM_TARGET = "review.comment_claim.budgets";

/** PK of the review-result signal sender's retry base (architecture §4.5). */
export const REVIEW_SIGNAL_RETRY_KEY = "review.signal.retry_ms";
/** PK of the sender-attempt cap before a signal row is filed failed. */
export const REVIEW_SIGNAL_ATTEMPTS_KEY = "review.signal.max_attempts";
/** PK of the rows one sweep posts (also the per-statement backfill cap). */
export const REVIEW_SIGNAL_OUTBOX_KEY = "review.signal.outbox_cap";
/** PK of the authorized backfill window's start; absent = backfill off. */
export const REVIEW_SIGNAL_BACKFILL_FROM_KEY = "review.signal.backfill_from";
/** PK of the authorized backfill window's end; absent = backfill off. */
export const REVIEW_SIGNAL_BACKFILL_TO_KEY = "review.signal.backfill_to";
/** Absent retry row: the §4.5 one-minute backoff base. */
export const REVIEW_SIGNAL_RETRY_DEFAULT = 60_000;
/** Absent attempts row: eight attempts before a signal is filed exhausted. */
export const REVIEW_SIGNAL_ATTEMPTS_DEFAULT = 8;
/** Absent outbox row: fifty signals posted per sweep. */
export const REVIEW_SIGNAL_OUTBOX_DEFAULT = 50;
/** Range of a stored retry base: under 30 s would race an in-flight POST. */
export const REVIEW_SIGNAL_RETRY_MIN = 30_000;
export const REVIEW_SIGNAL_RETRY_MAX = 3_600_000;
/** Range of a stored attempt cap. */
export const REVIEW_SIGNAL_ATTEMPTS_MIN = 1;
export const REVIEW_SIGNAL_ATTEMPTS_MAX = 20;
/** Range of a stored outbox batch size. */
export const REVIEW_SIGNAL_OUTBOX_MIN = 1;
export const REVIEW_SIGNAL_OUTBOX_MAX = 500;
const REVIEW_SIGNAL_TARGET = "review.signal.outbox";

/** PK of the operator default review-depth row. */
export const REVIEW_LEVEL_KEY = "review.level.default";
/** Absent row: the tier every App without its own depth inherits. */
export const REVIEW_LEVEL_DEFAULT: ReviewLevel = "default";

/** PK of the small-diff threshold row: changed lines at or under it get fewer seats. */
export const SEATS_SMALL_DIFF_LINES_KEY = "review.seats.smallDiffMaxLines";
/** PK of the seat count a small diff gets. */
export const SEATS_SMALL_DIFF_SEATS_KEY = "review.seats.smallDiffSeats";
/** Absent row: diffs of 120 changed lines or fewer take the small-diff seat count. */
export const SEATS_SMALL_DIFF_LINES_DEFAULT = 120;
/** Absent row: a small diff is one seat — issue #383's 57-line diff still paid for two. */
export const SEATS_SMALL_DIFF_SEATS_DEFAULT = 1;
/** Range of a stored threshold: zero would disable the rule, 20 000 covers any diff the platform admits. */
export const SEATS_SMALL_DIFF_LINES_MIN = 1;
export const SEATS_SMALL_DIFF_LINES_MAX = 20_000;
/** Range of a stored seat count: at least one seat, at most the largest tier fan-out. */
export const SEATS_SMALL_DIFF_SEATS_MIN = 1;
export const SEATS_SMALL_DIFF_SEATS_MAX = Math.max(...Object.values(REVIEW_SEATS));

/** Both small-diff seat settings and whether the stored rows could be trusted. */
export type SeatSettingsRead = {
  smallDiffMaxLines: number;
  smallDiffSeats: number;
  degraded: boolean;
};

/**
 * Both small-diff seat settings parsed from one settings read. Only absent rows
 * are the documented defaults; an untrusted stored value or a failed read
 * answers both defaults with `degraded: true` — the attempt must still pick a
 * seat count.
 */
export function parseReviewSeatSettings(settings: RuntimeSettings | null): SeatSettingsRead {
  const degraded = (maxLines: number, seats: number): SeatSettingsRead => ({
    smallDiffMaxLines: maxLines,
    smallDiffSeats: seats,
    degraded: true,
  });
  if (settings === null) {
    return degraded(SEATS_SMALL_DIFF_LINES_DEFAULT, SEATS_SMALL_DIFF_SEATS_DEFAULT);
  }
  const linesStored = settings.has(SEATS_SMALL_DIFF_LINES_KEY)
    ? parseInRange(
        settings.get(SEATS_SMALL_DIFF_LINES_KEY),
        SEATS_SMALL_DIFF_LINES_MIN,
        SEATS_SMALL_DIFF_LINES_MAX,
      )
    : SEATS_SMALL_DIFF_LINES_DEFAULT;
  const seatsStored = settings.has(SEATS_SMALL_DIFF_SEATS_KEY)
    ? parseInRange(
        settings.get(SEATS_SMALL_DIFF_SEATS_KEY),
        SEATS_SMALL_DIFF_SEATS_MIN,
        SEATS_SMALL_DIFF_SEATS_MAX,
      )
    : SEATS_SMALL_DIFF_SEATS_DEFAULT;
  if (
    linesStored === undefined ||
    seatsStored === undefined ||
    Number.isNaN(linesStored) ||
    Number.isNaN(seatsStored)
  ) {
    return degraded(SEATS_SMALL_DIFF_LINES_DEFAULT, SEATS_SMALL_DIFF_SEATS_DEFAULT);
  }
  return {
    smallDiffMaxLines: linesStored,
    smallDiffSeats: seatsStored,
    degraded: false,
  };
}

/** Both `review.seats.*` settings in ONE statement (one read per attempt). */
export async function getReviewSeatSettings(db: DashboardD1): Promise<SeatSettingsRead> {
  try {
    const { results } = await db
      .prepare(`SELECT key, value FROM review_runtime_settings WHERE key IN (?1, ?2)`)
      .bind(SEATS_SMALL_DIFF_LINES_KEY, SEATS_SMALL_DIFF_SEATS_KEY)
      .all<{ key: string; value: unknown }>();
    return parseReviewSeatSettings(runtimeSettingsMap(results));
  } catch {
    return parseReviewSeatSettings(null);
  }
}



function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Integer 1..max — the concurrency predicate. */
export function isConcurrencyValue(value: unknown, max: number): value is number {
  return isIntegerIn(value, CONCURRENCY_MIN, max);
}

function parseInRange(value: unknown, min: number, max: number): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string" && typeof value !== "number") return Number.NaN;
  const parsed = typeof value === "number" ? value : Number(value);
  return isIntegerIn(parsed, min, max) ? parsed : Number.NaN;
}


/**
 * Every setting of one read, keyed by its PK. The parsers below take this map,
 * so a single statement can feed them all; `null` is the read itself failing,
 * which each parser answers with its documented degraded shape.
 */
export type RuntimeSettings = ReadonlyMap<string, unknown>;

/** Wrap the rows one `SELECT key, value …` answered. */
export function runtimeSettingsMap(
  rows: ReadonlyArray<{ key: string; value: unknown }>,
): RuntimeSettings {
  return new Map(rows.map(({ key, value }) => [key, value]));
}

/** One getter's `first()` row adapted for the map parsers; a missing row stays missing. */
function singleSetting(key: string, row: RuntimeSettingRow | null): RuntimeSettings {
  return row === null ? new Map() : new Map([[key, row.value]]);
}

/** An aggregate row the fake or a malformed read answered without its fields. */
function missingSettingRow(keys: readonly string[]): RuntimeSettings {
  return new Map(keys.map((key) => [key, undefined]));
}

/**
 * Why a degraded read could not trust its answer: the statement threw
 * (`read-failed`), the result row lacked a selected field (`malformed`), or the
 * stored value was present but not one the parse accepts (`untrusted`). Present
 * only when `degraded` is true — an absent setting is not a degradation.
 */
export type DegradedReason = "read-failed" | "malformed" | "untrusted";

/** One single-level read: the cap, plus whether the stored value could be trusted. */
export type ConcurrencyRead = {
  concurrency: number;
  degraded: boolean;
  reason?: DegradedReason;
};


/** Why an official-workspace SET was refused: the target is on Free, holds no
 * live stored default App, holds one it only installs, holds a disabled one, or
 * changed under the write (the pre-read admitted it, the batch's guard no longer
 * did). */
export type OfficialWorkspaceRefusal =
  | "official_workspace_requires_paid_plan"
  | "official_workspace_requires_default_app"
  | "official_workspace_default_app_not_owned"
  | "official_workspace_default_app_disabled"
  | "official_workspace_changed";

/**
 * The operator-facing sentence of each refusal. ONE source: the error carries
 * it to the route, which answers it with the code beside it.
 */
const OFFICIAL_WORKSPACE_REFUSAL_COPY: Record<OfficialWorkspaceRefusal, string> = {
  official_workspace_requires_paid_plan:
    "the Free plan reviews through the platform App, so it cannot be the official workspace — move it to a paid plan first",
  official_workspace_requires_default_app:
    "the workspace has no default App — choose one before designating it",
  official_workspace_default_app_not_owned:
    "the workspace installs its default App but does not own it, so it cannot be shared",
  official_workspace_default_app_disabled:
    "the workspace's default App is disabled — enable it before designating the workspace",
  official_workspace_changed:
    "the workspace's plan, default App or liveness changed while it was being designated — check it and try again",
};

/** Why a write was refused: a value outside the level's accepted range, a
 * workspace target that does not exist, or an official-workspace target whose
 * stored default App cannot become the platform App. A workspace write is never
 * refused for the system quota's sake — that comparison would disclose the
 * platform number.
 */
export type RuntimeConfigRefusal =
  | "invalid_value"
  | "unknown_workspace"
  | OfficialWorkspaceRefusal;

/** A refused write. The route maps `reason` to its keyed 400/404. */
export class RuntimeConfigError extends Error {
  readonly reason: RuntimeConfigRefusal;

  constructor(reason: RuntimeConfigRefusal, message: string) {
    super(message);
    this.name = "RuntimeConfigError";
    this.reason = reason;
  }
}

/** The two caps and the value they resolve to. */
export type EffectiveConcurrency = {
  system: number;
  workspace: number;
  effective: number;
  degraded: boolean;
  reason?: DegradedReason;
};

type RuntimeSettingRow = { value?: unknown };

/**
 * The system cap, parsed from one settings read. An absent row is the default,
 * anything untrusted is 1 with `degraded: true`, and a failed read answers the
 * same conservative pair (the module's read contract).
 */
export function parseSystemConcurrency(settings: RuntimeSettings | null): ConcurrencyRead {
  if (settings === null) return { concurrency: CONCURRENCY_MIN, degraded: true, reason: "read-failed" };
  if (!settings.has(SYSTEM_CONCURRENCY_KEY)) {
    return { concurrency: SYSTEM_CONCURRENCY_DEFAULT, degraded: false };
  }
  const value = settings.get(SYSTEM_CONCURRENCY_KEY);
  if (value === undefined) return { concurrency: CONCURRENCY_MIN, degraded: true, reason: "malformed" };
  const parsed = parseInRange(value, CONCURRENCY_MIN, SYSTEM_CONCURRENCY_MAX);
  if (parsed === undefined) return { concurrency: SYSTEM_CONCURRENCY_DEFAULT, degraded: false };
  return Number.isNaN(parsed)
    ? { concurrency: CONCURRENCY_MIN, degraded: true, reason: "untrusted" }
    : { concurrency: parsed, degraded: false };
}

/** The system cap on its own: one point read, fed to {@link parseSystemConcurrency}. */
export async function getSystemConcurrency(db: DashboardD1): Promise<ConcurrencyRead> {
  try {
    const row = await db
      .prepare("SELECT value FROM review_runtime_settings WHERE key = ?")
      .bind(SYSTEM_CONCURRENCY_KEY)
      .first<RuntimeSettingRow>();
    return parseSystemConcurrency(singleSetting(SYSTEM_CONCURRENCY_KEY, row));
  } catch {
    return parseSystemConcurrency(null);
  }
}

/** The platform workspace-default cap and whether its stored row could be trusted. */
export type WorkspaceConcurrencyRead = {
  value: number;
  degraded: boolean;
  reason?: DegradedReason;
};

/** Parse `review.concurrency.workspace_default` from one settings read; invalid values fail closed to 1. */
export function parseWorkspaceConcurrency(
  settings: RuntimeSettings | null,
): WorkspaceConcurrencyRead {
  if (settings === null) {
    return { value: CONCURRENCY_MIN, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(WORKSPACE_CONCURRENCY_KEY)) {
    return { value: WORKSPACE_CONCURRENCY_DEFAULT, degraded: false };
  }
  const raw = settings.get(WORKSPACE_CONCURRENCY_KEY);
  if (raw === undefined) {
    return { value: CONCURRENCY_MIN, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(raw, CONCURRENCY_MIN, WORKSPACE_CONCURRENCY_MAX);
  if (parsed === undefined || Number.isNaN(parsed)) {
    return { value: CONCURRENCY_MIN, degraded: true, reason: "untrusted" };
  }
  return { value: parsed, degraded: false };
}

function degradedConcurrency(reason: DegradedReason): EffectiveConcurrency {
  return {
    system: CONCURRENCY_MIN,
    workspace: CONCURRENCY_MIN,
    effective: CONCURRENCY_MIN,
    degraded: true,
    reason,
  };
}

/**
 * Both platform caps in ONE statement (one read per decision point), resolved
 * to the effective value `min(system, workspace_default)`. Workspace columns
 * are read/write-dead historical schema and are never consulted. Any system
 * read failure or untrusted value answers the conservative cap for both levels
 * (`degraded: true`), unchanged from the system behavior; an invalid workspace
 * default fails closed to 1 while keeping the readable system cap. It never
 * throws and never fails open to unlimited.
 */
export async function getEffectiveConcurrency(
  db: DashboardD1,
  _workspaceId?: string,
): Promise<EffectiveConcurrency> {
  try {
    const row = await db
      .prepare(
        `SELECT (SELECT value FROM review_runtime_settings WHERE key = ?1) AS system_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?2) AS workspace_value`,
      )
      .bind(SYSTEM_CONCURRENCY_KEY, WORKSPACE_CONCURRENCY_KEY)
      .first<{ system_value?: unknown; workspace_value?: unknown }>();
    if (row === null) return degradedConcurrency("malformed");
    if (row.system_value === undefined || row.workspace_value === undefined) {
      return degradedConcurrency("malformed");
    }
    const storedSystem = parseInRange(row.system_value, CONCURRENCY_MIN, SYSTEM_CONCURRENCY_MAX);
    if (Number.isNaN(storedSystem)) return degradedConcurrency("untrusted");
    const system = storedSystem ?? SYSTEM_CONCURRENCY_DEFAULT;
    let workspace = WORKSPACE_CONCURRENCY_DEFAULT;
    if (row.workspace_value !== null) {
      const parsedWorkspace = parseInRange(
        row.workspace_value,
        CONCURRENCY_MIN,
        WORKSPACE_CONCURRENCY_MAX,
      );
      if (parsedWorkspace === undefined || Number.isNaN(parsedWorkspace)) {
        return {
          system,
          workspace: CONCURRENCY_MIN,
          effective: CONCURRENCY_MIN,
          degraded: true,
          reason: "untrusted",
        };
      }
      workspace = parsedWorkspace;
    }
    return { system, workspace, effective: Math.min(system, workspace), degraded: false };
  } catch {
    return degradedConcurrency("read-failed");
  }
}


/**
 * One stored integer as SQL, under the audit ledger's trust rule: a canonical
 * min..max numeric value is that integer, anything else is `untrusted`. One
 * fragment, so the concurrency rows and the check-budget rows cannot drift
 * apart on what "trusted" means.
 *
 * It is deliberately stricter than `parseInRange`, which accepts any string
 * `Number()` turns into an in-range integer (`'8.0'`, `'1e1'`, `'+8'`): those
 * read as values but are ledgered as `before: null`. `shortcut: a non-canonical
 * numeric text is readable but not auditable, upgrade if a non-canonical
 * writer ever exists`.
 */
const trustedIntSql = (value: string, untrusted: string, min: number, max: number) => `CASE
      WHEN ${value} NOT GLOB '*[^0-9]*' AND CAST(${value} AS INTEGER) BETWEEN ${min} AND ${max}
      THEN CAST(${value} AS INTEGER) ELSE ${untrusted} END`;

const storedSystemCapSql = (keyParam: string, untrusted: string) =>
  `(SELECT ${trustedIntSql("value", untrusted, CONCURRENCY_MIN, SYSTEM_CONCURRENCY_MAX)} FROM review_runtime_settings WHERE key = ${keyParam})`;

const storedBudgetSql = (keyParam: string, untrusted: string, min: number, max: number) =>
  `(SELECT ${trustedIntSql("value", untrusted, min, max)} FROM review_runtime_settings WHERE key = ${keyParam})`;

const SYSTEM_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.concurrency.system.set', 'runtime', ?3,
          json_object('before', ${storedSystemCapSql("?6", "NULL")},
                      'after', ?4),
          ?5)`;

const SYSTEM_UPSERT_SQL = `
  INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
  VALUES (?1, ?2, ?3, ?4)
  ON CONFLICT (key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at,
    updated_by = excluded.updated_by`;


/** Set the system cap. Audited with the actor; returns the stored value. */
export async function setSystemConcurrency(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isConcurrencyValue(value, SYSTEM_CONCURRENCY_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `concurrency must be an integer in ${CONCURRENCY_MIN}..${SYSTEM_CONCURRENCY_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(SYSTEM_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, SYSTEM_CONCURRENCY_KEY, value, now, SYSTEM_CONCURRENCY_KEY),
    db.prepare(SYSTEM_UPSERT_SQL).bind(SYSTEM_CONCURRENCY_KEY, String(value), now, actor),
  ]);
  return value;
}

const WORKSPACE_CONCURRENCY_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.concurrency.workspace_default.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?6", "NULL", CONCURRENCY_MIN, WORKSPACE_CONCURRENCY_MAX)},
                      'after', ?4),
          ?5)`;

/**
 * Set the platform workspace-default cap. An out-of-range value refuses the
 * write (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned. Workspace columns are
 * never written.
 */
export async function setWorkspaceDefaultConcurrency(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isConcurrencyValue(value, WORKSPACE_CONCURRENCY_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `concurrency must be an integer in ${CONCURRENCY_MIN}..${WORKSPACE_CONCURRENCY_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(WORKSPACE_CONCURRENCY_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        WORKSPACE_CONCURRENCY_KEY,
        value,
        now,
        WORKSPACE_CONCURRENCY_KEY,
      ),
    db.prepare(SYSTEM_UPSERT_SQL).bind(WORKSPACE_CONCURRENCY_KEY, String(value), now, actor),
  ]);
  return value;
}

/**
 * The platform multi-push policy: whether a newer push preempts the running
 * attempt or waits for it, and the debounce window for rapid pushes. Absent
 * rows read as their documented defaults.
 */
export const MULTI_PUSH_STRATEGIES = ["preempt", "coalesce_wait"] as const;

export type MultiPushStrategy = (typeof MULTI_PUSH_STRATEGIES)[number];
export const RAPID_PUSH_DEBOUNCE_DEFAULT_MS = 8_000;
export const RAPID_PUSH_DEBOUNCE_MIN_MS = 0;
export const RAPID_PUSH_DEBOUNCE_MAX_MS = 60_000;
const MULTI_PUSH_STRATEGY_DEFAULT: MultiPushStrategy = "preempt";

/** The platform multi-push policy and whether its stored rows could be trusted. */
export type MultiPushSettingsRead = {
  strategy: MultiPushStrategy;
  debounceMs: number;
  degraded: boolean;
  reason?: DegradedReason;
};

function isMultiPushStrategy(value: unknown): value is MultiPushStrategy {
  return typeof value === "string" && (MULTI_PUSH_STRATEGIES as readonly string[]).includes(value);
}

function degradedMultiPush(reason: DegradedReason): MultiPushSettingsRead {
  return {
    strategy: MULTI_PUSH_STRATEGY_DEFAULT,
    debounceMs: RAPID_PUSH_DEBOUNCE_DEFAULT_MS,
    degraded: true,
    reason,
  };
}

/** Parse the two platform multi-push keys from one settings read; invalid values answer the defaults with `degraded: true`. */
export function parseMultiPushSettings(settings: RuntimeSettings | null): MultiPushSettingsRead {
  if (settings === null) return degradedMultiPush("read-failed");
  const strategyStored = settings.has(MULTI_PUSH_STRATEGY_KEY);
  const debounceStored = settings.has(RAPID_PUSH_DEBOUNCE_KEY);
  if (
    (strategyStored && settings.get(MULTI_PUSH_STRATEGY_KEY) === undefined) ||
    (debounceStored && settings.get(RAPID_PUSH_DEBOUNCE_KEY) === undefined)
  ) {
    return degradedMultiPush("malformed");
  }
  let strategy = MULTI_PUSH_STRATEGY_DEFAULT;
  if (strategyStored) {
    const raw = settings.get(MULTI_PUSH_STRATEGY_KEY);
    if (!isMultiPushStrategy(raw)) return degradedMultiPush("untrusted");
    strategy = raw;
  }
  let debounceMs = RAPID_PUSH_DEBOUNCE_DEFAULT_MS;
  if (debounceStored) {
    const parsed = parseInRange(
      settings.get(RAPID_PUSH_DEBOUNCE_KEY),
      RAPID_PUSH_DEBOUNCE_MIN_MS,
      RAPID_PUSH_DEBOUNCE_MAX_MS,
    );
    if (parsed === undefined || Number.isNaN(parsed)) return degradedMultiPush("untrusted");
    debounceMs = parsed;
  }
  return { strategy, debounceMs, degraded: false };
}

/** Both platform keys in ONE statement; absent rows answer their defaults; a failed read answers defaults with `degraded: true`. */
export async function readWorkspaceMultiPush(
  db: DashboardD1,
  _workspaceId?: string,
): Promise<MultiPushSettingsRead> {
  try {
    const { results } = await db
      .prepare("SELECT key, value FROM review_runtime_settings WHERE key IN (?1, ?2)")
      .bind(MULTI_PUSH_STRATEGY_KEY, RAPID_PUSH_DEBOUNCE_KEY)
      .all<{ key: string; value: unknown }>();
    return parseMultiPushSettings(runtimeSettingsMap(results));
  } catch {
    return parseMultiPushSettings(null);
  }
}

/** The pair one platform multi-push write carries. */
export type MultiPushSettingsWrite = { strategy: MultiPushStrategy; debounceMs: number };

const MULTI_PUSH_TARGET = "review.multi_push";

const MULTI_PUSH_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.multi_push.set', 'runtime', '${MULTI_PUSH_TARGET}',
          json_object('before', json_object(
                      'strategy', (SELECT CASE WHEN value IN ('preempt', 'coalesce_wait')
                                              THEN value ELSE NULL END
                                    FROM review_runtime_settings WHERE key = ?6),
                      'debounceMs', (SELECT ${trustedIntSql("value", "NULL", RAPID_PUSH_DEBOUNCE_MIN_MS, RAPID_PUSH_DEBOUNCE_MAX_MS)}
                                           FROM review_runtime_settings WHERE key = ?7)),
                      'after', json_object('strategy', ?3, 'debounceMs', ?4)),
          ?5)`;

/**
 * Write both platform multi-push keys. An off-vocabulary strategy or
 * out-of-range debounce refuses the whole write (`invalid_value`) with no row
 * and no audit entry; an accepted pair is audited with the actor in ONE batch
 * and returned. Workspace columns are never written.
 */
export async function setMultiPushSettings(
  db: DashboardD1,
  value: MultiPushSettingsWrite,
  actor: string,
): Promise<MultiPushSettingsWrite> {
  if (!isMultiPushStrategy(value.strategy)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `multi-push strategy must be one of ${MULTI_PUSH_STRATEGIES.join(" | ")}`,
    );
  }
  if (!isIntegerIn(value.debounceMs, RAPID_PUSH_DEBOUNCE_MIN_MS, RAPID_PUSH_DEBOUNCE_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `rapid push debounce must be an integer in ${RAPID_PUSH_DEBOUNCE_MIN_MS}..${RAPID_PUSH_DEBOUNCE_MAX_MS}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(MULTI_PUSH_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        value.strategy,
        value.debounceMs,
        now,
        MULTI_PUSH_STRATEGY_KEY,
        RAPID_PUSH_DEBOUNCE_KEY,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(MULTI_PUSH_STRATEGY_KEY, value.strategy, now, actor),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(RAPID_PUSH_DEBOUNCE_KEY, String(value.debounceMs), now, actor),
  ]);
  return { strategy: value.strategy, debounceMs: value.debounceMs };
}

/**
 * The floor a newly connected App of this workspace starts at. NULL is the
 * absent state and reads as the platform default; a stored value outside
 * 0..100 is untrusted, so the read answers the default with `degraded: true`
 * rather than inventing a floor nobody stored.
 */
export type CheckMinScoreRead = {
  minScore: number;
  degraded: boolean;
  reason?: DegradedReason;
};

function degradedCheckMinScore(reason: DegradedReason): CheckMinScoreRead {
  return { minScore: DEFAULT_CHECK_MIN_SCORE, degraded: true, reason };
}

/**
 * The one schema gap this read has copy for: `workspaces.check_min_score`
 * missing during the deploy window before migration 0049 applies. Any other
 * missing column or table is a read failure — the malformed copy would send the
 * operator to a migration that cannot repair it.
 */
export function isFloorColumnMissingError(error: unknown): boolean {
  return /no such column: check_min_score\b/i.test(
    String(error instanceof Error ? error.message : error),
  );
}

/** The tenant face's read of the workspace's default floor. */
export async function getWorkspaceCheckMinScore(
  db: DashboardD1,
  workspaceId: string,
): Promise<CheckMinScoreRead> {
  try {
    const row = await db
      .prepare("SELECT check_min_score AS value FROM workspaces WHERE id = ? AND deleted_at IS NULL")
      .bind(workspaceId)
      .first<RuntimeSettingRow>();
    if (row === null) return { minScore: DEFAULT_CHECK_MIN_SCORE, degraded: false };
    if (row.value === undefined) return degradedCheckMinScore("malformed");
    if (row.value === null) return { minScore: DEFAULT_CHECK_MIN_SCORE, degraded: false };
    return isCheckMinScoreValue(row.value)
      ? { minScore: row.value, degraded: false }
      : degradedCheckMinScore("untrusted");
  } catch (error) {
    return degradedCheckMinScore(isFloorColumnMissingError(error) ? "malformed" : "read-failed");
  }
}


/** A refused write against a workspace id that does not exist. */
export class UnknownWorkspaceError extends RuntimeConfigError {
  constructor(workspaceId: string) {
    super("unknown_workspace", `no workspace ${workspaceId}`);
    this.name = "UnknownWorkspaceError";
  }
}

/**
 * A refused official-workspace SET: the target cannot supply the platform App.
 * `reason` is the code the admin route answers with a keyed 409; `message` is
 * the operator sentence beside it.
 */
export class OfficialWorkspaceRefusalError extends RuntimeConfigError {
  constructor(reason: OfficialWorkspaceRefusal) {
    super(reason, OFFICIAL_WORKSPACE_REFUSAL_COPY[reason]);
    this.name = "OfficialWorkspaceRefusalError";
  }
}

/**
 * The two §7.10 check budgets and whether the stored rows could be trusted.
 * `degraded: true` means at least one stored value was untrusted or the read
 * failed, so BOTH answers are the documented defaults.
 */
export type CheckBudgets = {
  terminalizeMs: number;
  updateMs: number;
  degraded: boolean;
  reason?: DegradedReason;
};

/** The pair an accepted write carries. */
export type CheckBudgetValues = { terminalizeMs: number; updateMs: number };

function degradedCheckBudgets(reason: DegradedReason): CheckBudgets {
  return {
    terminalizeMs: CHECK_TERMINALIZE_DEFAULT,
    updateMs: CHECK_UPDATE_DEFAULT,
    degraded: true,
    reason,
  };
}

/**
 * Both check budgets parsed from one settings read. Only an absent row is the
 * default; a field the read could not supply is `malformed`, a present value
 * the parse cannot trust is `untrusted`, and both answer the documented
 * defaults with `degraded: true` — a Check never blocks or delays the review,
 * so there is no conservative fallback smaller than the default worth
 * inventing.
 */
export function parseCheckBudgets(settings: RuntimeSettings | null): CheckBudgets {
  if (settings === null) return degradedCheckBudgets("read-failed");
  if (
    (settings.has(CHECK_TERMINALIZE_KEY) && settings.get(CHECK_TERMINALIZE_KEY) === undefined) ||
    (settings.has(CHECK_UPDATE_KEY) && settings.get(CHECK_UPDATE_KEY) === undefined)
  ) {
    return degradedCheckBudgets("malformed");
  }
  const terminalize = parseInRange(
    settings.get(CHECK_TERMINALIZE_KEY),
    CHECK_TERMINALIZE_MIN,
    CHECK_TERMINALIZE_MAX,
  );
  const update = parseInRange(settings.get(CHECK_UPDATE_KEY), CHECK_UPDATE_MIN, CHECK_UPDATE_MAX);
  if (Number.isNaN(terminalize) || Number.isNaN(update)) {
    return degradedCheckBudgets("untrusted");
  }
  return {
    terminalizeMs: terminalize ?? CHECK_TERMINALIZE_DEFAULT,
    updateMs: update ?? CHECK_UPDATE_DEFAULT,
    degraded: false,
  };
}

/** Both check budgets in ONE statement (one read per decision point). */
export async function getCheckBudgets(db: DashboardD1): Promise<CheckBudgets> {
  try {
    const row = await db
      .prepare(
        `SELECT (SELECT value FROM review_runtime_settings WHERE key = ?1) AS terminalize_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?2) AS update_value`,
      )
      .bind(CHECK_TERMINALIZE_KEY, CHECK_UPDATE_KEY)
      .first<{ terminalize_value?: unknown; update_value?: unknown }>();
    return parseCheckBudgets(
      row === null
        ? missingSettingRow([CHECK_TERMINALIZE_KEY, CHECK_UPDATE_KEY])
        : new Map([
            [CHECK_TERMINALIZE_KEY, row.terminalize_value],
            [CHECK_UPDATE_KEY, row.update_value],
          ]),
    );
  } catch {
    return parseCheckBudgets(null);
  }
}

const CHECK_BUDGETS_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.check_budgets.set', 'runtime', '${CHECK_BUDGETS_TARGET}',
          json_object('before', json_object(
                      'terminalizeMs', ${storedBudgetSql("?6", "NULL", CHECK_TERMINALIZE_MIN, CHECK_TERMINALIZE_MAX)},
                      'updateMs', ${storedBudgetSql("?7", "NULL", CHECK_UPDATE_MIN, CHECK_UPDATE_MAX)}),
                      'after', json_object('terminalizeMs', ?3, 'updateMs', ?4)),
          ?5)`;

/**
 * Write both check budgets. A value outside its own range refuses the whole
 * write (`invalid_value`) with no row and no audit entry; an accepted pair is
 * audited with the actor in ONE batch and returned.
 */
export async function setCheckBudgets(
  db: DashboardD1,
  value: CheckBudgetValues,
  actor: string,
): Promise<CheckBudgetValues> {
  if (!isIntegerIn(value.terminalizeMs, CHECK_TERMINALIZE_MIN, CHECK_TERMINALIZE_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `terminalize timeout must be an integer in ${CHECK_TERMINALIZE_MIN}..${CHECK_TERMINALIZE_MAX}`,
    );
  }
  if (!isIntegerIn(value.updateMs, CHECK_UPDATE_MIN, CHECK_UPDATE_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `check update budget must be an integer in ${CHECK_UPDATE_MIN}..${CHECK_UPDATE_MAX}`,
    );
  }
  if (value.terminalizeMs <= value.updateMs) {
    throw new RuntimeConfigError(
      "invalid_value",
      "the terminalize timeout must be greater than the check update budget",
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(CHECK_BUDGETS_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        value.terminalizeMs,
        value.updateMs,
        now,
        CHECK_TERMINALIZE_KEY,
        CHECK_UPDATE_KEY,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(CHECK_TERMINALIZE_KEY, String(value.terminalizeMs), now, actor),
    db.prepare(SYSTEM_UPSERT_SQL).bind(CHECK_UPDATE_KEY, String(value.updateMs), now, actor),
  ]);
  return value;
}

/** PK of the end-to-end review attempt cap (the Workflow route's hard stop). */
export const REVIEW_ATTEMPT_CAP_KEY = "review.attempt.duration_cap_ms";
/**
 * Absent row: 20 minutes. The 30-day successful-review sample (n = 1 361) had
 * p50 304 584 ms, p90 508 800 ms and max 647 553 ms; 20 minutes leaves those
 * tails room for queue wait, execution and publication while still bounding
 * capacity. Absent must mean neither "no cap" nor "cap of zero".
 */
export const REVIEW_ATTEMPT_CAP_DEFAULT_MS = 1_200_000;
/**
 * Range of a stored cap. Below the retired 900 000 ms Queue wall clock a cap
 * would cut reviews the platform was already completing; one hour is the most
 * capacity one attempt may hold.
 */
export const REVIEW_ATTEMPT_CAP_MIN_MS = 900_000;
export const REVIEW_ATTEMPT_CAP_MAX_MS = 3_600_000;

/** One cap read: the effective value, plus whether the stored row could be trusted. */
export type ReviewAttemptCap = {
  capMs: number;
  degraded: boolean;
  reason?: DegradedReason;
};

/**
 * The cap plus WHERE its number came from. `saved` is true only when a stored
 * row parsed in range, so the operator surface can show an absent row as the
 * default instead of claiming a value the store does not hold.
 */
export type ReviewAttemptCapSetting = ReviewAttemptCap & { saved: boolean };

/**
 * The end-to-end attempt cap parsed from one settings read, plus whether a
 * stored row produced it. Only an absent row is the default; a present value
 * the parse cannot trust or a failed read answers the default with
 * `degraded: true` — admission REFUSES a degraded answer (retrying the
 * delivery) and the operator surface reports it as unreadable instead of
 * showing a number.
 */
export function parseReviewAttemptCapSetting(
  settings: RuntimeSettings | null,
): ReviewAttemptCapSetting {
  if (settings === null) {
    return { capMs: REVIEW_ATTEMPT_CAP_DEFAULT_MS, saved: false, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(REVIEW_ATTEMPT_CAP_KEY)) {
    return { capMs: REVIEW_ATTEMPT_CAP_DEFAULT_MS, saved: false, degraded: false };
  }
  const value = settings.get(REVIEW_ATTEMPT_CAP_KEY);
  if (value === undefined) {
    return {
      capMs: REVIEW_ATTEMPT_CAP_DEFAULT_MS,
      saved: false,
      degraded: true,
      reason: "malformed",
    };
  }
  const capMs = parseInRange(value, REVIEW_ATTEMPT_CAP_MIN_MS, REVIEW_ATTEMPT_CAP_MAX_MS);
  if (Number.isNaN(capMs)) {
    return {
      capMs: REVIEW_ATTEMPT_CAP_DEFAULT_MS,
      saved: false,
      degraded: true,
      reason: "untrusted",
    };
  }
  return capMs === undefined
    ? { capMs: REVIEW_ATTEMPT_CAP_DEFAULT_MS, saved: false, degraded: false }
    : { capMs, saved: true, degraded: false };
}

/** The end-to-end attempt cap in ONE read, plus whether a stored row produced it. */
export async function getReviewAttemptCapSetting(
  db: DashboardD1,
): Promise<ReviewAttemptCapSetting> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(REVIEW_ATTEMPT_CAP_KEY)
      .first<RuntimeSettingRow>();
    return parseReviewAttemptCapSetting(singleSetting(REVIEW_ATTEMPT_CAP_KEY, row));
  } catch {
    return parseReviewAttemptCapSetting(null);
  }
}

/** The enforcement read: the effective cap of {@link getReviewAttemptCapSetting}. */
export async function getReviewAttemptCap(db: DashboardD1): Promise<ReviewAttemptCap> {
  const { capMs, degraded, reason } = await getReviewAttemptCapSetting(db);
  return reason === undefined ? { capMs, degraded } : { capMs, degraded, reason };
}

/** The review route's operating switch: `on` admits a queue delivery to a Workflow. */
export const REVIEW_ROUTE_WORKFLOW_KEY = "review.route.workflow";

/** PK of the lost-reply observation window (the paid exec's reply never arrived). */
export const LOST_REPLY_SETTLE_KEY = "review.lostReply.settle_ms";
/**
 * Absent row: 15 minutes PAST the attempt's own deadline. The window anchors on
 * the attempt's hard stop — the runner budget and the kill grace already live
 * inside the deadline, so this default only buys a generous post-deadline
 * grace; a longer window costs a slot held longer, never a live paid child.
 */
export const LOST_REPLY_SETTLE_DEFAULT_MS = 900_000;
/**
 * Range of a stored window: the POST-DEADLINE grace only. The attempt deadline
 * already kills the container, so the floor must cover just what may still run
 * after it — the up-to-four 30 s post-runner reads (`POST_RUNNER_READ_TIMEOUT_MS`,
 * kept as a literal because `review-budget` imports this module) plus a 60 s
 * hand-off margin for this pass to reach the same store. Anything above the
 * floor is harmless to a live child; one hour is the most grace an operator
 * may want to grant.
 */
export const LOST_REPLY_SETTLE_MIN_MS = 180_000;
export const LOST_REPLY_SETTLE_MAX_MS = 3_600_000;

/** The window and whether the stored value could be trusted. */
export type LostReplySettleRead = { settleMs: number; degraded: boolean; reason?: DegradedReason };

/**
 * The lost-reply window parsed from one settings read. Only an absent row is
 * the default; an untrusted value or a failed read answers the default with
 * `degraded: true` — the reconciliation pass must still run.
 */
export function parseLostReplySettle(settings: RuntimeSettings | null): LostReplySettleRead {
  if (settings === null) {
    return { settleMs: LOST_REPLY_SETTLE_DEFAULT_MS, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(LOST_REPLY_SETTLE_KEY)) {
    return { settleMs: LOST_REPLY_SETTLE_DEFAULT_MS, degraded: false };
  }
  const value = settings.get(LOST_REPLY_SETTLE_KEY);
  if (value === undefined) {
    return { settleMs: LOST_REPLY_SETTLE_DEFAULT_MS, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(value, LOST_REPLY_SETTLE_MIN_MS, LOST_REPLY_SETTLE_MAX_MS);
  if (Number.isNaN(parsed)) {
    return { settleMs: LOST_REPLY_SETTLE_DEFAULT_MS, degraded: true, reason: "untrusted" };
  }
  return { settleMs: parsed ?? LOST_REPLY_SETTLE_DEFAULT_MS, degraded: false };
}

/** The lost-reply window on its own. */
export async function getLostReplySettleMs(db: DashboardD1): Promise<LostReplySettleRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(LOST_REPLY_SETTLE_KEY)
      .first<RuntimeSettingRow>();
    return parseLostReplySettle(singleSetting(LOST_REPLY_SETTLE_KEY, row));
  } catch {
    return parseLostReplySettle(null);
  }
}

const LOST_REPLY_SETTLE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.lost_reply_settle.set', 'runtime', ?3,
          json_object('before', json_object('settleMs', ${storedBudgetSql("?5", "NULL", LOST_REPLY_SETTLE_MIN_MS, LOST_REPLY_SETTLE_MAX_MS)}),
                      'after', json_object('settleMs', ?4)),
          ?6)`;

/**
 * Set the lost-reply window. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setLostReplySettleMs(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, LOST_REPLY_SETTLE_MIN_MS, LOST_REPLY_SETTLE_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `the lost-reply window must be an integer in ${LOST_REPLY_SETTLE_MIN_MS}..${LOST_REPLY_SETTLE_MAX_MS} ms`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(LOST_REPLY_SETTLE_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, LOST_REPLY_SETTLE_KEY, value, LOST_REPLY_SETTLE_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(LOST_REPLY_SETTLE_KEY, String(value), now, actor),
  ]);
  return value;
}

/** PK of the preemption grace window (how long a preempted runner may drain). */
export const PREEMPTION_GRACE_KEY = "review.preemption.grace_ms";
/** Absent row: five seconds for a preempted runner to stop before force-kill. */
export const PREEMPTION_GRACE_DEFAULT_MS = 5_000;
/** Range of a stored grace window. */
export const PREEMPTION_GRACE_MIN_MS = 1_000;
export const PREEMPTION_GRACE_MAX_MS = 15_000;
const PREEMPTION_GRACE_TARGET = "review.preemption.grace";

/** The grace window and whether the stored value could be trusted. */
export type PreemptionGraceRead = { graceMs: number; degraded: boolean; reason?: DegradedReason };

/**
 * The preemption grace window parsed from one settings read. Only an absent
 * row is the default; an untrusted value or a failed read answers the default
 * with `degraded: true` — a preemption must still proceed.
 */
export function parsePreemptionGrace(settings: RuntimeSettings | null): PreemptionGraceRead {
  if (settings === null) {
    return { graceMs: PREEMPTION_GRACE_DEFAULT_MS, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(PREEMPTION_GRACE_KEY)) {
    return { graceMs: PREEMPTION_GRACE_DEFAULT_MS, degraded: false };
  }
  const value = settings.get(PREEMPTION_GRACE_KEY);
  if (value === undefined) {
    return { graceMs: PREEMPTION_GRACE_DEFAULT_MS, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(value, PREEMPTION_GRACE_MIN_MS, PREEMPTION_GRACE_MAX_MS);
  if (Number.isNaN(parsed)) {
    return { graceMs: PREEMPTION_GRACE_DEFAULT_MS, degraded: true, reason: "untrusted" };
  }
  return { graceMs: parsed ?? PREEMPTION_GRACE_DEFAULT_MS, degraded: false };
}

/** The preemption grace window on its own. */
export async function getPreemptionGraceMs(db: DashboardD1): Promise<PreemptionGraceRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(PREEMPTION_GRACE_KEY)
      .first<RuntimeSettingRow>();
    return parsePreemptionGrace(singleSetting(PREEMPTION_GRACE_KEY, row));
  } catch {
    return parsePreemptionGrace(null);
  }
}

const PREEMPTION_GRACE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.preemption_grace.set', 'runtime', ?3,
          json_object('before', json_object('graceMs', ${storedBudgetSql("?5", "NULL", PREEMPTION_GRACE_MIN_MS, PREEMPTION_GRACE_MAX_MS)}),
                      'after', json_object('graceMs', ?4)),
          ?6)`;

/**
 * Set the preemption grace window. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setPreemptionGraceMs(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, PREEMPTION_GRACE_MIN_MS, PREEMPTION_GRACE_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `the preemption grace window must be an integer in ${PREEMPTION_GRACE_MIN_MS}..${PREEMPTION_GRACE_MAX_MS} ms`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(PREEMPTION_GRACE_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, PREEMPTION_GRACE_TARGET, value, PREEMPTION_GRACE_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(PREEMPTION_GRACE_KEY, String(value), now, actor),
  ]);
  return value;
}

/** PK of the review liveness heartbeat timeout (how long silence lasts before a runner is presumed dead). */
export const LIVENESS_HEARTBEAT_TIMEOUT_KEY = "review.liveness.heartbeat_timeout_ms";
/** Absent row: two minutes of silence before a runner is presumed dead. */
export const LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS = 120_000;
/** Range of a stored heartbeat timeout. */
export const LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS = 60_000;
export const LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS = 300_000;
const LIVENESS_HEARTBEAT_TARGET = "review.liveness.heartbeat";

/** The heartbeat timeout and whether the stored value could be trusted. */
export type LivenessHeartbeatTimeoutRead = {
  heartbeatTimeoutMs: number;
  degraded: boolean;
  reason?: DegradedReason;
};

/**
 * The liveness heartbeat timeout parsed from one settings read. Only an absent
 * row is the default; an untrusted value or a failed read answers the default
 * with `degraded: true` — liveness detection must still proceed.
 */
export function parseLivenessHeartbeatTimeout(
  settings: RuntimeSettings | null,
): LivenessHeartbeatTimeoutRead {
  if (settings === null) {
    return {
      heartbeatTimeoutMs: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
      degraded: true,
      reason: "read-failed",
    };
  }
  if (!settings.has(LIVENESS_HEARTBEAT_TIMEOUT_KEY)) {
    return { heartbeatTimeoutMs: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS, degraded: false };
  }
  const value = settings.get(LIVENESS_HEARTBEAT_TIMEOUT_KEY);
  if (value === undefined) {
    return {
      heartbeatTimeoutMs: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
      degraded: true,
      reason: "malformed",
    };
  }
  const parsed = parseInRange(
    value,
    LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS,
    LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS,
  );
  if (Number.isNaN(parsed)) {
    return {
      heartbeatTimeoutMs: LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
      degraded: true,
      reason: "untrusted",
    };
  }
  return {
    heartbeatTimeoutMs: parsed ?? LIVENESS_HEARTBEAT_TIMEOUT_DEFAULT_MS,
    degraded: false,
  };
}

/** The liveness heartbeat timeout on its own. */
export async function getLivenessHeartbeatTimeoutMs(
  db: DashboardD1,
): Promise<LivenessHeartbeatTimeoutRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(LIVENESS_HEARTBEAT_TIMEOUT_KEY)
      .first<RuntimeSettingRow>();
    return parseLivenessHeartbeatTimeout(singleSetting(LIVENESS_HEARTBEAT_TIMEOUT_KEY, row));
  } catch {
    return parseLivenessHeartbeatTimeout(null);
  }
}

const LIVENESS_HEARTBEAT_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.liveness_heartbeat.set', 'runtime', ?3,
          json_object('before', json_object('heartbeatTimeoutMs', ${storedBudgetSql("?5", "NULL", LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS, LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS)}),
                      'after', json_object('heartbeatTimeoutMs', ?4)),
          ?6)`;

/**
 * Set the liveness heartbeat timeout. A value outside its range refuses the
 * write (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setLivenessHeartbeatTimeoutMs(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS, LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `the liveness heartbeat timeout must be an integer in ${LIVENESS_HEARTBEAT_TIMEOUT_MIN_MS}..${LIVENESS_HEARTBEAT_TIMEOUT_MAX_MS} ms`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(LIVENESS_HEARTBEAT_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        LIVENESS_HEARTBEAT_TARGET,
        value,
        LIVENESS_HEARTBEAT_TIMEOUT_KEY,
        now,
      ),
    db.prepare(SYSTEM_UPSERT_SQL).bind(LIVENESS_HEARTBEAT_TIMEOUT_KEY, String(value), now, actor),
  ]);
  return value;
}

/** PK of the preemption drain cushion (per-identity concurrent preemptions the platform absorbs). */
export const DRAIN_CUSHION_KEY = "review.preemption.drain_cushion";
/** Absent row: one preemption at a time before admission waits. */
export const DRAIN_CUSHION_DEFAULT = 1;
/** Range of a stored drain cushion. */
export const DRAIN_CUSHION_MIN = 0;
export const DRAIN_CUSHION_MAX = 4;
const DRAIN_CUSHION_TARGET = "review.preemption.drain";

/** The drain cushion and whether the stored value could be trusted. */
export type DrainCushionRead = { cushion: number; degraded: boolean; reason?: DegradedReason };

/**
 * The preemption drain cushion parsed from one settings read. Only an absent
 * row is the default; an untrusted value or a failed read answers the default
 * with `degraded: true` — preemption must still proceed.
 */
export function parseDrainCushion(settings: RuntimeSettings | null): DrainCushionRead {
  if (settings === null) {
    return { cushion: DRAIN_CUSHION_DEFAULT, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(DRAIN_CUSHION_KEY)) {
    return { cushion: DRAIN_CUSHION_DEFAULT, degraded: false };
  }
  const value = settings.get(DRAIN_CUSHION_KEY);
  if (value === undefined) {
    return { cushion: DRAIN_CUSHION_DEFAULT, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(value, DRAIN_CUSHION_MIN, DRAIN_CUSHION_MAX);
  if (Number.isNaN(parsed)) {
    return { cushion: DRAIN_CUSHION_DEFAULT, degraded: true, reason: "untrusted" };
  }
  return { cushion: parsed ?? DRAIN_CUSHION_DEFAULT, degraded: false };
}

/** The preemption drain cushion on its own. */
export async function getPreemptionDrainCushion(db: DashboardD1): Promise<DrainCushionRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(DRAIN_CUSHION_KEY)
      .first<RuntimeSettingRow>();
    return parseDrainCushion(singleSetting(DRAIN_CUSHION_KEY, row));
  } catch {
    return parseDrainCushion(null);
  }
}

const DRAIN_CUSHION_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.drain_cushion.set', 'runtime', ?3,
          json_object('before', json_object('cushion', ${storedBudgetSql("?5", "NULL", DRAIN_CUSHION_MIN, DRAIN_CUSHION_MAX)}),
                      'after', json_object('cushion', ?4)),
          ?6)`;

/**
 * Set the preemption drain cushion. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setDrainCushion(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, DRAIN_CUSHION_MIN, DRAIN_CUSHION_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `the preemption drain cushion must be an integer in ${DRAIN_CUSHION_MIN}..${DRAIN_CUSHION_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(DRAIN_CUSHION_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, DRAIN_CUSHION_TARGET, value, DRAIN_CUSHION_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(DRAIN_CUSHION_KEY, String(value), now, actor),
  ]);
  return value;
}

/** PK of the check progress interval (how often a running check reports progress). */
export const CHECK_PROGRESS_KEY = "review.check.progress_interval_ms";
/** Absent row: progress every 45 seconds. */
export const CHECK_PROGRESS_DEFAULT_MS = 45_000;
/** Range of a stored progress interval. */
export const CHECK_PROGRESS_MIN_MS = 15_000;
export const CHECK_PROGRESS_MAX_MS = 120_000;
const CHECK_PROGRESS_TARGET = "review.check.progress";

/** The check progress interval and whether the stored value could be trusted. */
export type CheckProgressRead = { progressIntervalMs: number; degraded: boolean; reason?: DegradedReason };

/**
 * The check progress interval parsed from one settings read. Only an absent row
 * is the default; an untrusted value or a failed read answers the default with
 * `degraded: true` — progress reporting must still proceed.
 */
export function parseCheckProgress(settings: RuntimeSettings | null): CheckProgressRead {
  if (settings === null) {
    return {
      progressIntervalMs: CHECK_PROGRESS_DEFAULT_MS,
      degraded: true,
      reason: "read-failed",
    };
  }
  if (!settings.has(CHECK_PROGRESS_KEY)) {
    return { progressIntervalMs: CHECK_PROGRESS_DEFAULT_MS, degraded: false };
  }
  const value = settings.get(CHECK_PROGRESS_KEY);
  if (value === undefined) {
    return {
      progressIntervalMs: CHECK_PROGRESS_DEFAULT_MS,
      degraded: true,
      reason: "malformed",
    };
  }
  const parsed = parseInRange(value, CHECK_PROGRESS_MIN_MS, CHECK_PROGRESS_MAX_MS);
  if (Number.isNaN(parsed)) {
    return {
      progressIntervalMs: CHECK_PROGRESS_DEFAULT_MS,
      degraded: true,
      reason: "untrusted",
    };
  }
  return {
    progressIntervalMs: parsed ?? CHECK_PROGRESS_DEFAULT_MS,
    degraded: false,
  };
}

/** The check progress interval on its own. */
export async function getCheckProgressIntervalMs(db: DashboardD1): Promise<CheckProgressRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(CHECK_PROGRESS_KEY)
      .first<RuntimeSettingRow>();
    return parseCheckProgress(singleSetting(CHECK_PROGRESS_KEY, row));
  } catch {
    return parseCheckProgress(null);
  }
}

const CHECK_PROGRESS_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.check_progress.set', 'runtime', ?3,
          json_object('before', json_object('progressIntervalMs', ${storedBudgetSql("?5", "NULL", CHECK_PROGRESS_MIN_MS, CHECK_PROGRESS_MAX_MS)}),
                      'after', json_object('progressIntervalMs', ?4)),
          ?6)`;

/**
 * Set the check progress interval. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setCheckProgressIntervalMs(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, CHECK_PROGRESS_MIN_MS, CHECK_PROGRESS_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `the check progress interval must be an integer in ${CHECK_PROGRESS_MIN_MS}..${CHECK_PROGRESS_MAX_MS} ms`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(CHECK_PROGRESS_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, CHECK_PROGRESS_TARGET, value, CHECK_PROGRESS_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(CHECK_PROGRESS_KEY, String(value), now, actor),
  ]);
  return value;
}

/**
 * The gate's answer. `off` is the answer for an ABSENT row, a stored `off`, an
 * untrusted value and an unreadable row alike — the modes are deliberately not
 * a boolean, because "the operator has not turned this on" and "the row cannot
 * be trusted" are different operating facts with the same refusal.
 */
export type ReviewRouteWorkflowGate = {
  mode: "on" | "off";
  saved: boolean;
  degraded: boolean;
  reason?: "malformed" | "untrusted" | "read-failed";
  rejected?: string;
};

/**
 * May a queue delivery create a Workflow instance? The setting is the gate:
 * absent is OFF (a fresh deploy must not route live reviews just because the
 * migration shipped), a stored `on` is the only admission, and every
 * unreadable shape is OFF — a refusal, never permission.
 */
export function parseReviewRouteWorkflowGate(
  settings: RuntimeSettings | null,
): ReviewRouteWorkflowGate {
  if (settings === null) {
    return { mode: "off", saved: false, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(REVIEW_ROUTE_WORKFLOW_KEY)) {
    return { mode: "off", saved: false, degraded: false };
  }
  const raw = settings.get(REVIEW_ROUTE_WORKFLOW_KEY);
  if (raw === undefined) {
    return { mode: "off", saved: false, degraded: true, reason: "malformed" };
  }
  if (raw === "on") return { mode: "on", saved: true, degraded: false };
  if (raw === "off") return { mode: "off", saved: true, degraded: false };
  return {
    mode: "off",
    saved: false,
    degraded: true,
    reason: "untrusted",
    rejected: typeof raw === "string" ? JSON.stringify(raw) : String(raw),
  };
}

/** The consumer's per-batch read of {@link parseReviewRouteWorkflowGate}. */
export async function getReviewRouteWorkflowGate(
  db: DashboardD1,
): Promise<ReviewRouteWorkflowGate> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(REVIEW_ROUTE_WORKFLOW_KEY)
      .first<RuntimeSettingRow>();
    return parseReviewRouteWorkflowGate(singleSetting(REVIEW_ROUTE_WORKFLOW_KEY, row));
  } catch {
    return parseReviewRouteWorkflowGate(null);
  }
}

/** The platform switch as both the queue and the operator answer read it. */
export type ReviewPlatformRead = { enabled: boolean; unreadable: boolean };

/**
 * The ONE answer to "are reviews running": a deliberate pause, a deployment
 * that has not opened the route, a closed maintenance window, running, or a
 * state that could not be read. Never a boolean, and never two states folded
 * together — each one names a different operator action (or none at all).
 * The vocabulary itself lives in `contracts/review-answer.ts` (server and SPA
 * share it); this re-export keeps the existing import site.
 */
export type { ReviewsRunAnswer } from "../contracts/review-answer";

import type { ReviewsRunAnswer } from "../contracts/review-answer";

/** The answer plus the raw facts it was derived from. */
export type ReviewRunState = {
  state: ReviewsRunAnswer;
  gate: ReviewRouteWorkflowGate;
  platform: ReviewPlatformRead;
  unreadableSource?: "gate" | "platform" | "maintenance";
};

/**
 * The state machine BOTH the queue batch and the operator answer read, so they
 * can never name different causes for the same deployment.
 *
 * Precedence is the queue's, because the queue is the thing that acts:
 *
 * 1. An UNKNOWABLE fact is `unreadable-state`: the gate read itself failed
 *    (`read-failed` — the row could not be asked), the platform switch read
 *    threw, or the maintenance read answered unreadable. `unreadableSource`
 *    names which read failed so the card and the worker never blame the gate
 *    while printing it healthy. The queue throws and the delivery is
 *    redelivered, so nothing was settled and the answer must not claim a cause.
 * 2. A gate that is not `on` is `blocked-deployment-gate`, and that includes a
 *    readable-but-untrusted or malformed row: the gate's documented answer for
 *    those is the safe default `off` (`degraded` says the value could not be
 *    read as on/off, not that the outcome is unknown). The queue settles them
 *    visibly, so they are a fact about the deployment, not a fault.
 * 3. A readable `off` platform switch is `paused-platform`, after the gate —
 *    with both closed the deliveries are settled by the gate, so the answer
 *    must not name the platform pause instead.
 * 4. Only a proven `running` is overlaid by the maintenance window into
 *    `paused-maintenance`: every delivery defers, so the answer cannot claim
 *    reviews flow. It stays BELOW the halt states — a real pause still names
 *    the switch, and the pause's settlement is what the queue performs.
 */
export async function reviewRunState(db: DashboardD1, knownMaintenance?: MaintenanceMode): Promise<ReviewRunState> {
  const gate = await getReviewRouteWorkflowGate(db);
  let platform: ReviewPlatformRead;
  try {
    platform = { enabled: await isFlagEnabled(db, "review_global"), unreadable: false };
  } catch {
    platform = { enabled: false, unreadable: true };
  }
  // These answers precede the maintenance overlay, so a paused platform must not
  // pay for the window read either — the paused branch resolves before it looks.
  if (gate.reason === "read-failed" || platform.unreadable || gate.mode !== "on" || !platform.enabled) {
    return resolveReviewRunState(gate, platform, OPEN_MAINTENANCE);
  }
  const maintenance = knownMaintenance ?? (await getMaintenanceMode(db));
  return resolveReviewRunState(gate, platform, maintenance);
}

/** The open window the early (maintenance-independent) branches resolve with. */
const OPEN_MAINTENANCE: MaintenanceMode = {
  enabled: false,
  reason: null,
  since: null,
  unreadable: false,
};

/**
 * The same precedence over facts already read, so a caller holding the gate,
 * the platform switch and the maintenance window in one read answers exactly
 * what the queue acts on. Branches that precede the maintenance overlay do not
 * consult `maintenance`.
 */
export function resolveReviewRunState(
  gate: ReviewRouteWorkflowGate,
  platform: ReviewPlatformRead,
  maintenance: MaintenanceMode,
): ReviewRunState {
  if (gate.reason === "read-failed") {
    return { state: "unreadable-state", gate, platform, unreadableSource: "gate" };
  }
  if (platform.unreadable) {
    return { state: "unreadable-state", gate, platform, unreadableSource: "platform" };
  }
  if (gate.mode !== "on") return { state: "blocked-deployment-gate", gate, platform };
  if (!platform.enabled) return { state: "paused-platform", gate, platform };
  if (maintenance.unreadable) {
    return { state: "unreadable-state", gate, platform, unreadableSource: "maintenance" };
  }
  return { state: maintenanceClosed(maintenance) ? "paused-maintenance" : "running", gate, platform };
}

const REVIEW_ATTEMPT_CAP_TARGET = "review.attempt.duration_cap";

const REVIEW_ATTEMPT_CAP_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.attempt_cap.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", REVIEW_ATTEMPT_CAP_MIN_MS, REVIEW_ATTEMPT_CAP_MAX_MS)},
                      'after', ?4),
          ?6)`;

/**
 * Set the end-to-end attempt cap. A value outside its range refuses the write
 * (`invalid_value`, the accepted range named in the message) with no row and
 * no audit entry; an accepted value is audited with the actor in ONE batch and
 * returned.
 */
export async function setReviewAttemptCap(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, REVIEW_ATTEMPT_CAP_MIN_MS, REVIEW_ATTEMPT_CAP_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `the attempt cap must be an integer in ${REVIEW_ATTEMPT_CAP_MIN_MS}..${REVIEW_ATTEMPT_CAP_MAX_MS} ms`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(REVIEW_ATTEMPT_CAP_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, REVIEW_ATTEMPT_CAP_TARGET, value, REVIEW_ATTEMPT_CAP_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(REVIEW_ATTEMPT_CAP_KEY, String(value), now, actor),
  ]);
  return value;
}

/**
 * The comment-claim outbox settings (migration 0048) and whether the stored
 * rows could be trusted. Global like the check budgets — one outbox per
 * deployment. `degraded: true` means at least one stored value was untrusted
 * or the read failed, so ALL answers are the documented defaults.
 */
export type CommentClaimSettings = {
  retryMs: number;
  maxAttempts: number;
  outboxCap: number;
  degraded: boolean;
};

/** The trio an accepted write carries. */
export type CommentClaimValues = { retryMs: number; maxAttempts: number; outboxCap: number };

function degradedCommentClaimSettings(): CommentClaimSettings {
  return {
    retryMs: COMMENT_CLAIM_RETRY_DEFAULT,
    maxAttempts: COMMENT_CLAIM_ATTEMPTS_DEFAULT,
    outboxCap: COMMENT_CLAIM_OUTBOX_DEFAULT,
    degraded: true,
  };
}

/**
 * All three comment-claim settings parsed from one settings read. Only an
 * absent row is the default; a field the read could not supply, a present
 * value the parse cannot trust or a failed read answers the defaults with
 * `degraded: true` — a broken settings read must not stop the cron from
 * recovering a claim, and there is no safer fallback than the documented
 * window/cap.
 */
export function parseCommentClaimSettings(
  settings: RuntimeSettings | null,
): CommentClaimSettings {
  if (settings === null) return degradedCommentClaimSettings();
  if (
    (settings.has(COMMENT_CLAIM_RETRY_KEY) && settings.get(COMMENT_CLAIM_RETRY_KEY) === undefined) ||
    (settings.has(COMMENT_CLAIM_ATTEMPTS_KEY) &&
      settings.get(COMMENT_CLAIM_ATTEMPTS_KEY) === undefined) ||
    (settings.has(COMMENT_CLAIM_OUTBOX_KEY) && settings.get(COMMENT_CLAIM_OUTBOX_KEY) === undefined)
  ) {
    return degradedCommentClaimSettings();
  }
  const retryMs = parseInRange(
    settings.get(COMMENT_CLAIM_RETRY_KEY),
    COMMENT_CLAIM_RETRY_MIN,
    COMMENT_CLAIM_RETRY_MAX,
  );
  const maxAttempts = parseInRange(
    settings.get(COMMENT_CLAIM_ATTEMPTS_KEY),
    COMMENT_CLAIM_ATTEMPTS_MIN,
    COMMENT_CLAIM_ATTEMPTS_MAX,
  );
  const outboxCap = parseInRange(
    settings.get(COMMENT_CLAIM_OUTBOX_KEY),
    COMMENT_CLAIM_OUTBOX_MIN,
    COMMENT_CLAIM_OUTBOX_MAX,
  );
  if (Number.isNaN(retryMs) || Number.isNaN(maxAttempts) || Number.isNaN(outboxCap)) {
    return degradedCommentClaimSettings();
  }
  return {
    retryMs: retryMs ?? COMMENT_CLAIM_RETRY_DEFAULT,
    maxAttempts: maxAttempts ?? COMMENT_CLAIM_ATTEMPTS_DEFAULT,
    outboxCap: outboxCap ?? COMMENT_CLAIM_OUTBOX_DEFAULT,
    degraded: false,
  };
}

/** All three comment-claim settings in ONE statement (one read per sweep). */
export async function getCommentClaimSettings(db: DashboardD1): Promise<CommentClaimSettings> {
  try {
    const row = await db
      .prepare(
        `SELECT (SELECT value FROM review_runtime_settings WHERE key = ?1) AS retry_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?2) AS attempts_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?3) AS outbox_value`,
      )
      .bind(COMMENT_CLAIM_RETRY_KEY, COMMENT_CLAIM_ATTEMPTS_KEY, COMMENT_CLAIM_OUTBOX_KEY)
      .first<{ retry_value?: unknown; attempts_value?: unknown; outbox_value?: unknown }>();
    return parseCommentClaimSettings(
      row === null
        ? missingSettingRow([COMMENT_CLAIM_RETRY_KEY, COMMENT_CLAIM_ATTEMPTS_KEY, COMMENT_CLAIM_OUTBOX_KEY])
        : new Map([
            [COMMENT_CLAIM_RETRY_KEY, row.retry_value],
            [COMMENT_CLAIM_ATTEMPTS_KEY, row.attempts_value],
            [COMMENT_CLAIM_OUTBOX_KEY, row.outbox_value],
          ]),
    );
  } catch {
    return parseCommentClaimSettings(null);
  }
}

/** PK of the recheck seat's ask-budget row. */
export const RECHECK_ASSIGNMENT_KEY = "review.recheck.assignment_max_bytes";
/** Absent row: the seat's documented ask budget (the runner's default). */
export const RECHECK_ASSIGNMENT_DEFAULT = 65_536;
/**
 * Range of a stored budget. Below the floor the ask cannot even carry its own
 * prose plus a target core, so every round would skip; above the ceiling the
 * ask is larger than any supported window can hold.
 */
export const RECHECK_ASSIGNMENT_MIN = 8_192;
export const RECHECK_ASSIGNMENT_MAX = 262_144;

/** The ask budget and whether the stored value could be trusted. */
export type RecheckAssignmentRead = { maxBytes: number; degraded: boolean };

/**
 * The recheck seat's ask budget parsed from one settings read. Only an absent
 * row is the default; an untrusted value or a failed read answers the default
 * with `degraded: true` — a round must still be asked.
 */
export function parseRecheckAssignmentMaxBytes(
  settings: RuntimeSettings | null,
): RecheckAssignmentRead {
  if (settings === null) return { maxBytes: RECHECK_ASSIGNMENT_DEFAULT, degraded: true };
  if (!settings.has(RECHECK_ASSIGNMENT_KEY)) {
    return { maxBytes: RECHECK_ASSIGNMENT_DEFAULT, degraded: false };
  }
  const value = settings.get(RECHECK_ASSIGNMENT_KEY);
  if (value === undefined) return { maxBytes: RECHECK_ASSIGNMENT_DEFAULT, degraded: true };
  const parsed = parseInRange(value, RECHECK_ASSIGNMENT_MIN, RECHECK_ASSIGNMENT_MAX);
  if (Number.isNaN(parsed)) return { maxBytes: RECHECK_ASSIGNMENT_DEFAULT, degraded: true };
  return { maxBytes: parsed ?? RECHECK_ASSIGNMENT_DEFAULT, degraded: false };
}

/** The recheck seat's ask budget on its own. */
export async function getRecheckAssignmentMaxBytes(db: DashboardD1): Promise<RecheckAssignmentRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(RECHECK_ASSIGNMENT_KEY)
      .first<RuntimeSettingRow>();
    return parseRecheckAssignmentMaxBytes(singleSetting(RECHECK_ASSIGNMENT_KEY, row));
  } catch {
    return parseRecheckAssignmentMaxBytes(null);
  }
}

const COMMENT_CLAIM_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.comment_claim.set', 'runtime', '${COMMENT_CLAIM_TARGET}',
          json_object('before', json_object(
                      'retryMs', ${storedBudgetSql("?7", "NULL", COMMENT_CLAIM_RETRY_MIN, COMMENT_CLAIM_RETRY_MAX)},
                      'maxAttempts', ${storedBudgetSql("?8", "NULL", COMMENT_CLAIM_ATTEMPTS_MIN, COMMENT_CLAIM_ATTEMPTS_MAX)},
                      'outboxCap', ${storedBudgetSql("?9", "NULL", COMMENT_CLAIM_OUTBOX_MIN, COMMENT_CLAIM_OUTBOX_MAX)}),
                      'after', json_object('retryMs', ?3, 'maxAttempts', ?4, 'outboxCap', ?5)),
          ?6)`;

/**
 * Write all three comment-claim settings. A value outside its own range
 * refuses the whole write (`invalid_value`) with no row and no audit entry; an
 * accepted trio is audited with the actor in ONE batch and returned. There is
 * no cross-field relation to enforce: unlike the Check pair, these three bound
 * independent resources (wait, attempts, batch size).
 */
export async function setCommentClaimSettings(
  db: DashboardD1,
  value: CommentClaimValues,
  actor: string,
): Promise<CommentClaimValues> {
  if (!isIntegerIn(value.retryMs, COMMENT_CLAIM_RETRY_MIN, COMMENT_CLAIM_RETRY_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `comment claim retry window must be an integer in ${COMMENT_CLAIM_RETRY_MIN}..${COMMENT_CLAIM_RETRY_MAX}`,
    );
  }
  if (!isIntegerIn(value.maxAttempts, COMMENT_CLAIM_ATTEMPTS_MIN, COMMENT_CLAIM_ATTEMPTS_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `comment claim attempts must be an integer in ${COMMENT_CLAIM_ATTEMPTS_MIN}..${COMMENT_CLAIM_ATTEMPTS_MAX}`,
    );
  }
  if (!isIntegerIn(value.outboxCap, COMMENT_CLAIM_OUTBOX_MIN, COMMENT_CLAIM_OUTBOX_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `comment claim outbox cap must be an integer in ${COMMENT_CLAIM_OUTBOX_MIN}..${COMMENT_CLAIM_OUTBOX_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(COMMENT_CLAIM_AUDIT_SQL).bind(
      crypto.randomUUID(),
      actor,
      value.retryMs,
      value.maxAttempts,
      value.outboxCap,
      now,
      COMMENT_CLAIM_RETRY_KEY,
      COMMENT_CLAIM_ATTEMPTS_KEY,
      COMMENT_CLAIM_OUTBOX_KEY,
    ),
    db.prepare(SYSTEM_UPSERT_SQL).bind(COMMENT_CLAIM_RETRY_KEY, String(value.retryMs), now, actor),
    db.prepare(SYSTEM_UPSERT_SQL).bind(COMMENT_CLAIM_ATTEMPTS_KEY, String(value.maxAttempts), now, actor),
    db.prepare(SYSTEM_UPSERT_SQL).bind(COMMENT_CLAIM_OUTBOX_KEY, String(value.outboxCap), now, actor),
  ]);
  return value;
}

/**
 * The review-result signal sender settings (architecture §4.5) and whether the
 * stored rows could be trusted. Global like the comment-claim trio — one outbox
 * per deployment. `degraded: true` means at least one stored value was untrusted
 * or the read failed, so ALL answers are the documented defaults and the backfill
 * window is OFF: a broken read must never widen a retry bound or authorize a
 * backfill.
 */
export type ReviewSignalSettings = {
  retryMs: number;
  maxAttempts: number;
  outboxCap: number;
  /** Normalized RFC 3339 UTC instant, or `null` (window off). */
  backfillFrom: string | null;
  backfillTo: string | null;
  degraded: boolean;
};

/** The group an accepted write carries; `null` on either instant means off. */
export type ReviewSignalValues = Omit<ReviewSignalSettings, "degraded">;

const REVIEW_SIGNAL_KEYS = [
  REVIEW_SIGNAL_RETRY_KEY,
  REVIEW_SIGNAL_ATTEMPTS_KEY,
  REVIEW_SIGNAL_OUTBOX_KEY,
  REVIEW_SIGNAL_BACKFILL_FROM_KEY,
  REVIEW_SIGNAL_BACKFILL_TO_KEY,
] as const;

function degradedReviewSignalSettings(): ReviewSignalSettings {
  return {
    retryMs: REVIEW_SIGNAL_RETRY_DEFAULT,
    maxAttempts: REVIEW_SIGNAL_ATTEMPTS_DEFAULT,
    outboxCap: REVIEW_SIGNAL_OUTBOX_DEFAULT,
    backfillFrom: null,
    backfillTo: null,
    degraded: true,
  };
}

/**
 * One stored instant. `present: false` is an absent row (the documented "off");
 * `instant: null` with `present: true` is a stored value the parse cannot trust.
 */
function parseStoredInstant(value: unknown): { present: boolean; instant: string | null } {
  if (value === undefined || value === null) return { present: false, instant: null };
  if (typeof value !== "string") return { present: true, instant: null };
  return { present: true, instant: normalizeRfc3339(value) ?? null };
}

/**
 * All five signal settings parsed from one settings read. Only absent rows are
 * the defaults; a field the read could not supply, a present value the parse
 * cannot trust, a half-configured backfill window or a window whose start is
 * after its end answers the documented defaults with `degraded: true` and the
 * backfill OFF — the sweep must still send live signals, and nothing may
 * authorize a backfill the operator did not state.
 */
export function parseReviewSignalSettings(
  settings: RuntimeSettings | null,
): ReviewSignalSettings {
  if (settings === null) return degradedReviewSignalSettings();
  if (REVIEW_SIGNAL_KEYS.some((key) => settings.has(key) && settings.get(key) === undefined)) {
    return degradedReviewSignalSettings();
  }
  const retryMs = parseInRange(
    settings.get(REVIEW_SIGNAL_RETRY_KEY),
    REVIEW_SIGNAL_RETRY_MIN,
    REVIEW_SIGNAL_RETRY_MAX,
  );
  const maxAttempts = parseInRange(
    settings.get(REVIEW_SIGNAL_ATTEMPTS_KEY),
    REVIEW_SIGNAL_ATTEMPTS_MIN,
    REVIEW_SIGNAL_ATTEMPTS_MAX,
  );
  const outboxCap = parseInRange(
    settings.get(REVIEW_SIGNAL_OUTBOX_KEY),
    REVIEW_SIGNAL_OUTBOX_MIN,
    REVIEW_SIGNAL_OUTBOX_MAX,
  );
  if (Number.isNaN(retryMs) || Number.isNaN(maxAttempts) || Number.isNaN(outboxCap)) {
    return degradedReviewSignalSettings();
  }

  const from = parseStoredInstant(settings.get(REVIEW_SIGNAL_BACKFILL_FROM_KEY));
  const to = parseStoredInstant(settings.get(REVIEW_SIGNAL_BACKFILL_TO_KEY));
  // A window is both ends or neither; a lone end and an unreadable stored value
  // are degradations, and an inverted window authorizes nothing.
  if (from.present !== to.present) return degradedReviewSignalSettings();
  if ((from.present && from.instant === null) || (to.present && to.instant === null)) {
    return degradedReviewSignalSettings();
  }
  if (from.instant !== null && to.instant !== null && from.instant > to.instant) {
    return degradedReviewSignalSettings();
  }

  return {
    retryMs: retryMs ?? REVIEW_SIGNAL_RETRY_DEFAULT,
    maxAttempts: maxAttempts ?? REVIEW_SIGNAL_ATTEMPTS_DEFAULT,
    outboxCap: outboxCap ?? REVIEW_SIGNAL_OUTBOX_DEFAULT,
    backfillFrom: from.instant,
    backfillTo: to.instant,
    degraded: false,
  };
}

/** All five signal settings in ONE statement (one read per sweep). */
export async function getReviewSignalSettings(db: DashboardD1): Promise<ReviewSignalSettings> {
  try {
    const row = await db
      .prepare(
        `SELECT (SELECT value FROM review_runtime_settings WHERE key = ?1) AS retry_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?2) AS attempts_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?3) AS outbox_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?4) AS backfill_from_value,
                (SELECT value FROM review_runtime_settings WHERE key = ?5) AS backfill_to_value`,
      )
      .bind(
        REVIEW_SIGNAL_RETRY_KEY,
        REVIEW_SIGNAL_ATTEMPTS_KEY,
        REVIEW_SIGNAL_OUTBOX_KEY,
        REVIEW_SIGNAL_BACKFILL_FROM_KEY,
        REVIEW_SIGNAL_BACKFILL_TO_KEY,
      )
      .first<{
        retry_value?: unknown;
        attempts_value?: unknown;
        outbox_value?: unknown;
        backfill_from_value?: unknown;
        backfill_to_value?: unknown;
      }>();
    return parseReviewSignalSettings(
      row === null
        ? missingSettingRow([...REVIEW_SIGNAL_KEYS])
        : new Map([
            [REVIEW_SIGNAL_RETRY_KEY, row.retry_value],
            [REVIEW_SIGNAL_ATTEMPTS_KEY, row.attempts_value],
            [REVIEW_SIGNAL_OUTBOX_KEY, row.outbox_value],
            [REVIEW_SIGNAL_BACKFILL_FROM_KEY, row.backfill_from_value],
            [REVIEW_SIGNAL_BACKFILL_TO_KEY, row.backfill_to_value],
          ]),
    );
  } catch {
    return parseReviewSignalSettings(null);
  }
}

const REVIEW_SIGNAL_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.review_signal.set', 'runtime', '${REVIEW_SIGNAL_TARGET}',
          json_object('before', json_object(
                      'retryMs', ${storedBudgetSql("?9", "NULL", REVIEW_SIGNAL_RETRY_MIN, REVIEW_SIGNAL_RETRY_MAX)},
                      'maxAttempts', ${storedBudgetSql("?10", "NULL", REVIEW_SIGNAL_ATTEMPTS_MIN, REVIEW_SIGNAL_ATTEMPTS_MAX)},
                      'outboxCap', ${storedBudgetSql("?11", "NULL", REVIEW_SIGNAL_OUTBOX_MIN, REVIEW_SIGNAL_OUTBOX_MAX)},
                      'backfillFrom', (SELECT value FROM review_runtime_settings WHERE key = ?12),
                      'backfillTo', (SELECT value FROM review_runtime_settings WHERE key = ?13)),
                      'after', json_object('retryMs', ?3, 'maxAttempts', ?4, 'outboxCap', ?5,
                                           'backfillFrom', ?6, 'backfillTo', ?7)),
          ?8)`;

/**
 * Write all five signal settings. An out-of-range number, an unreadable instant,
 * a lone window end or a window whose start is after its end refuses the whole
 * write (`invalid_value`) with no row and no audit entry. An accepted group is
 * audited with the actor in ONE batch; a `null` instant DELETES its row, which
 * is how the operator turns the backfill off.
 */
export async function setReviewSignalSettings(
  db: DashboardD1,
  value: ReviewSignalValues,
  actor: string,
): Promise<ReviewSignalValues> {
  if (!isIntegerIn(value.retryMs, REVIEW_SIGNAL_RETRY_MIN, REVIEW_SIGNAL_RETRY_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `signal retry window must be an integer in ${REVIEW_SIGNAL_RETRY_MIN}..${REVIEW_SIGNAL_RETRY_MAX}`,
    );
  }
  if (!isIntegerIn(value.maxAttempts, REVIEW_SIGNAL_ATTEMPTS_MIN, REVIEW_SIGNAL_ATTEMPTS_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `signal attempts must be an integer in ${REVIEW_SIGNAL_ATTEMPTS_MIN}..${REVIEW_SIGNAL_ATTEMPTS_MAX}`,
    );
  }
  if (!isIntegerIn(value.outboxCap, REVIEW_SIGNAL_OUTBOX_MIN, REVIEW_SIGNAL_OUTBOX_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `signal outbox cap must be an integer in ${REVIEW_SIGNAL_OUTBOX_MIN}..${REVIEW_SIGNAL_OUTBOX_MAX}`,
    );
  }
  const instants = [value.backfillFrom, value.backfillTo];
  for (const instant of instants) {
    if (instant !== null && normalizeRfc3339(instant) === undefined) {
      throw new RuntimeConfigError(
        "invalid_value",
        "a backfill bound must be an RFC 3339 instant, or empty to turn the backfill off",
      );
    }
  }
  const backfillFrom = value.backfillFrom === null ? null : normalizeRfc3339(value.backfillFrom) ?? null;
  const backfillTo = value.backfillTo === null ? null : normalizeRfc3339(value.backfillTo) ?? null;
  if ((backfillFrom === null) !== (backfillTo === null)) {
    throw new RuntimeConfigError(
      "invalid_value",
      "the backfill window needs both bounds, or neither to turn it off",
    );
  }
  if (backfillFrom !== null && backfillTo !== null && backfillFrom > backfillTo) {
    throw new RuntimeConfigError("invalid_value", "the backfill window start must not be after its end");
  }
  const now = new Date().toISOString();
  // A null instant turns its row off; keeping the row would leave a window half
  // stated after the operator cleared it.
  const instantStatement = (key: string, instant: string | null): DashboardD1Statement =>
    instant === null
      ? db.prepare(`DELETE FROM review_runtime_settings WHERE key = ?`).bind(key)
      : db.prepare(SYSTEM_UPSERT_SQL).bind(key, instant, now, actor);
  const statements = [
    db.prepare(REVIEW_SIGNAL_AUDIT_SQL).bind(
      crypto.randomUUID(),
      actor,
      value.retryMs,
      value.maxAttempts,
      value.outboxCap,
      backfillFrom,
      backfillTo,
      now,
      REVIEW_SIGNAL_RETRY_KEY,
      REVIEW_SIGNAL_ATTEMPTS_KEY,
      REVIEW_SIGNAL_OUTBOX_KEY,
      REVIEW_SIGNAL_BACKFILL_FROM_KEY,
      REVIEW_SIGNAL_BACKFILL_TO_KEY,
    ),
    db.prepare(SYSTEM_UPSERT_SQL).bind(REVIEW_SIGNAL_RETRY_KEY, String(value.retryMs), now, actor),
    db.prepare(SYSTEM_UPSERT_SQL).bind(REVIEW_SIGNAL_ATTEMPTS_KEY, String(value.maxAttempts), now, actor),
    db.prepare(SYSTEM_UPSERT_SQL).bind(REVIEW_SIGNAL_OUTBOX_KEY, String(value.outboxCap), now, actor),
    instantStatement(REVIEW_SIGNAL_BACKFILL_FROM_KEY, backfillFrom),
    instantStatement(REVIEW_SIGNAL_BACKFILL_TO_KEY, backfillTo),
  ];
  await db.batch(statements);
  return {
    retryMs: value.retryMs,
    maxAttempts: value.maxAttempts,
    outboxCap: value.outboxCap,
    backfillFrom,
    backfillTo,
  };
}

const RECHECK_ASSIGNMENT_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.recheck_assignment.set', 'runtime', '${RECHECK_ASSIGNMENT_KEY}',
          json_object('before', json_object('maxBytes', ${storedBudgetSql("?4", "NULL", RECHECK_ASSIGNMENT_MIN, RECHECK_ASSIGNMENT_MAX)}),
                      'after', json_object('maxBytes', ?3)),
          ?5)`;

/**
 * Set the ask budget. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setRecheckAssignmentMaxBytes(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, RECHECK_ASSIGNMENT_MIN, RECHECK_ASSIGNMENT_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `recheck assignment budget must be an integer in ${RECHECK_ASSIGNMENT_MIN}..${RECHECK_ASSIGNMENT_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(RECHECK_ASSIGNMENT_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, value, RECHECK_ASSIGNMENT_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(RECHECK_ASSIGNMENT_KEY, String(value), now, actor),
  ]);
  return value;
}

/** The two small-diff values one write carries. */
export type SeatSettingsWrite = { smallDiffMaxLines: number; smallDiffSeats: number };

const SEAT_SETTINGS_TARGET = "review.seats";

const SEAT_SETTINGS_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.seat_settings.set', 'runtime', '${SEAT_SETTINGS_TARGET}',
          json_object('before', json_object(
                      'smallDiffMaxLines', ${storedBudgetSql("?6", "NULL", SEATS_SMALL_DIFF_LINES_MIN, SEATS_SMALL_DIFF_LINES_MAX)},
                      'smallDiffSeats', ${storedBudgetSql("?7", "NULL", SEATS_SMALL_DIFF_SEATS_MIN, SEATS_SMALL_DIFF_SEATS_MAX)}),
                      'after', json_object('smallDiffMaxLines', ?3, 'smallDiffSeats', ?4)),
          ?5)`;

/**
 * Write both small-diff settings. Either value outside its own range refuses
 * the whole write (`invalid_value`) with no row and no audit entry; an
 * accepted pair is audited with the actor in ONE batch and returned. There is
 * no cross-field relation to enforce: the threshold bounds a diff's line
 * count, the seat count is bounded by the largest tier fan-out on its own
 * (the selection still clamps it to the level's count at use time).
 */
export async function setReviewSeatSettings(
  db: DashboardD1,
  value: SeatSettingsWrite,
  actor: string,
): Promise<SeatSettingsWrite> {
  if (!isIntegerIn(value.smallDiffMaxLines, SEATS_SMALL_DIFF_LINES_MIN, SEATS_SMALL_DIFF_LINES_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `small-diff line threshold must be an integer in ${SEATS_SMALL_DIFF_LINES_MIN}..${SEATS_SMALL_DIFF_LINES_MAX}`,
    );
  }
  if (!isIntegerIn(value.smallDiffSeats, SEATS_SMALL_DIFF_SEATS_MIN, SEATS_SMALL_DIFF_SEATS_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `small-diff seat count must be an integer in ${SEATS_SMALL_DIFF_SEATS_MIN}..${SEATS_SMALL_DIFF_SEATS_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(SEAT_SETTINGS_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        value.smallDiffMaxLines,
        value.smallDiffSeats,
        now,
        SEATS_SMALL_DIFF_LINES_KEY,
        SEATS_SMALL_DIFF_SEATS_KEY,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(SEATS_SMALL_DIFF_LINES_KEY, String(value.smallDiffMaxLines), now, actor),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(SEATS_SMALL_DIFF_SEATS_KEY, String(value.smallDiffSeats), now, actor),
  ]);
  return value;
}

/** The operator default and whether the stored value could be trusted. */
export type DefaultReviewLevelRead = { value: ReviewLevel; degraded: boolean };
/**
 * The operator default review depth on its own. Only an absent row is the
 * default; a present value off the shared vocabulary, a malformed result row or
 * a read failure answers the default with `degraded: true` and never throws —
 * a review must run, so there is no stricter fallback worth inventing. This is
 * the ONE read an App with no depth of its own costs.
 */
export function defaultReviewLevelStatement(db: Pick<DashboardD1, "prepare">) {
  return db.prepare("SELECT value FROM review_runtime_settings WHERE key = ?").bind(REVIEW_LEVEL_KEY);
}

/** The operator default review depth parsed from one settings read. */
export function parseDefaultReviewLevel(settings: RuntimeSettings | null): DefaultReviewLevelRead {
  if (settings === null) return { value: REVIEW_LEVEL_DEFAULT, degraded: true };
  if (!settings.has(REVIEW_LEVEL_KEY)) return { value: REVIEW_LEVEL_DEFAULT, degraded: false };
  const value = settings.get(REVIEW_LEVEL_KEY);
  return isReviewLevel(value)
    ? { value, degraded: false }
    : { value: REVIEW_LEVEL_DEFAULT, degraded: true };
}

export function parseDefaultReviewLevelRows(rows: readonly unknown[]): DefaultReviewLevelRead {
  const row = rows[0] as RuntimeSettingRow | undefined;
  return row === undefined
    ? parseDefaultReviewLevel(new Map())
    : parseDefaultReviewLevel(new Map([[REVIEW_LEVEL_KEY, row.value]]));
}

export async function readDefaultReviewLevel(db: DashboardD1): Promise<DefaultReviewLevelRead> {
  try {
    const row = await defaultReviewLevelStatement(db).first<RuntimeSettingRow>();
    return parseDefaultReviewLevelRows(row === null ? [] : [row]);
  } catch {
    return parseDefaultReviewLevel(null);
  }
}

const REVIEW_LEVEL_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.review_level.set', 'runtime', '${REVIEW_LEVEL_KEY}',
          json_object('before', (SELECT CASE
                      WHEN value IN (${REVIEW_LEVELS.map((level) => `'${level}'`).join(", ")}) THEN value
                      ELSE NULL END
                    FROM review_runtime_settings WHERE key = ?5),
                      'after', ?3),
          ?4)`;

/**
 * Set the operator default review depth. An off-vocabulary value refuses the
 * write (`invalid_value`) with no row and no audit entry; an accepted level is
 * audited with the actor in ONE batch and returned.
 */
export async function setDefaultReviewLevel(
  db: DashboardD1,
  value: ReviewLevel,
  actor: string,
): Promise<ReviewLevel> {
  if (!isReviewLevel(value)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `review level must be one of ${REVIEW_LEVELS.join(" | ")}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(REVIEW_LEVEL_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, value, now, REVIEW_LEVEL_KEY),
    db.prepare(SYSTEM_UPSERT_SQL).bind(REVIEW_LEVEL_KEY, value, now, actor),
  ]);
  return value;
}

const RECONCILE_KEYS = RECONCILE_FIELDS.map((field) => RECONCILE_RULES[field].key);

type ReconcileSettingsIssue = { kind: "read_failed" } | { kind: "invalid_rows"; keys: string[] };

/** The reconcile budgets parsed from one settings read. */
export function parseReconcileSettings(settings: RuntimeSettings | null): {
  values: ReconcileValues;
  issue: ReconcileSettingsIssue | null;
} {
  if (settings === null) return { values: { ...RECONCILE_DEFAULTS }, issue: { kind: "read_failed" } };
  const values = { ...RECONCILE_DEFAULTS };
  const invalid: ReconcileField[] = [];
  for (const field of RECONCILE_FIELDS) {
    const { key, min, max } = RECONCILE_RULES[field];
    if (!settings.has(key)) continue;
    const parsed = parseInRange(settings.get(key), min, max);
    if (parsed === undefined || Number.isNaN(parsed)) invalid.push(field);
    else values[field] = parsed;
  }
  invalid.push(...invalidReconcileRelations(values));
  if (invalid.length > 0) {
    return { values: { ...RECONCILE_DEFAULTS }, issue: { kind: "invalid_rows", keys: [...new Set(invalid.map((field) => RECONCILE_RULES[field].key))] } };
  }
  return { values, issue: null };
}

export async function getReconcileSettings(db: DashboardD1): Promise<{ values: ReconcileValues; issue: ReconcileSettingsIssue | null }> {
  try {
    const { results } = await db.prepare(`SELECT key, value FROM review_runtime_settings WHERE key IN (${RECONCILE_KEYS.map(() => "?").join(", ")})`)
      .bind(...RECONCILE_KEYS).all<{ key: string; value: unknown }>();
    return parseReconcileSettings(runtimeSettingsMap(results));
  } catch {
    return parseReconcileSettings(null);
  }
}

const RECONCILE_BEFORE_SQL = RECONCILE_FIELDS.map((field, index) => {
  const { min, max } = RECONCILE_RULES[field];
  return `'${field}', ${storedBudgetSql(`?${index + 5}`, "NULL", min, max)}`;
}).join(", ");

const RECONCILE_AUDIT_SQL = `INSERT INTO platform_audit_events
  (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'platform.reconcile.set', 'runtime', 'platform.reconcile',
    json_object('before', json_object(${RECONCILE_BEFORE_SQL}), 'after', json(?3)), ?4)`;

export async function setReconcileSettings(db: DashboardD1, input: unknown, actor: string): Promise<ReconcileValues> {
  const source = input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const values = {} as ReconcileValues;
  for (const field of RECONCILE_FIELDS) {
    const { min, max } = RECONCILE_RULES[field];
    const value = source[field];
    if (!isIntegerIn(value, min, max)) {
      throw new RuntimeConfigError("invalid_value", `reconcile.${field} must be an integer in ${min}..${max}; correct the field in Admin > Runtime and save again`);
    }
    values[field] = value;
  }
  const invalid = invalidReconcileRelations(values);
  if (invalid.length > 0) {
    throw new RuntimeConfigError("invalid_value", `reconcile budgets must satisfy per-request <= run budget, publication lane + thread operation (including cold credentials for a different App pair) <= lifecycle total requests, row <= Check total requests; correct ${invalid.join(", ")} in Admin > Runtime and save again`);
  }
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(RECONCILE_AUDIT_SQL).bind(crypto.randomUUID(), actor, JSON.stringify(values), now, ...RECONCILE_KEYS),
    ...RECONCILE_FIELDS.map((field) => db.prepare(SYSTEM_UPSERT_SQL).bind(RECONCILE_RULES[field].key, String(values[field]), now, actor)),
  ]);
  return values;
}

/** Shared rule for the attempt-log retention setting (consumed by the cron prune). */
export const ATTEMPT_LOG_RETENTION_RULE = {
  key: "platform.sweep.attempt_log_retention_days",
  fallback: ATTEMPT_LOG_RETENTION_DAYS,
  min: 1,
  max: 365,
};

const SWEEP_RULES = {
  failureThreshold: { key: "platform.sweep.failure_threshold", fallback: QUEUE_MAX_ATTEMPTS + 1, min: 1, max: 10_000 },
  windowHours: { key: "platform.sweep.window_hours", fallback: 24, min: 1, max: 168 },
  webhookTimeoutMs: { key: "platform.sweep.webhook_timeout_ms", fallback: 3_000, min: 100, max: 15_000 },
  retentionDays: { key: "platform.sweep.retention_days", fallback: 30, min: 1, max: 365 },
  retentionCap: { key: "platform.sweep.retention_cap", fallback: 500, min: 1, max: 500 },
  inviteLapseCap: { key: "platform.sweep.invite_lapse_cap", fallback: 500, min: 1, max: 500 },
  pullRequestRetentionDays: { key: "platform.sweep.pull_request_retention_days", fallback: 90, min: 1, max: 365 },
  pullRequestRetentionCap: { key: "platform.sweep.pull_request_retention_cap", fallback: 500, min: 1, max: 500 },
  inflightPruneCap: { key: "platform.sweep.inflight_prune_cap", fallback: 100, min: 1, max: 500 },
  attemptLogRetentionDays: ATTEMPT_LOG_RETENTION_RULE,
  gateSecretsRetentionCap: { key: "platform.sweep.gate_secrets_retention_cap", fallback: 500, min: 1, max: 500 },
} satisfies Record<SweepField, { key: string; fallback: number; min: number; max: number }>;

export const SWEEP_LIMITS = Object.fromEntries(
  SWEEP_FIELDS.map((field) => {
    const { min, max } = SWEEP_RULES[field];
    return [field, { min, max }];
  }),
) as SweepLimits;

const SWEEP_KEYS = SWEEP_FIELDS.map((field) => SWEEP_RULES[field].key);

type SweepSettingsIssue =
  | { kind: "read_failed"; error: unknown }
  | { kind: "invalid_rows"; keys: string[]; fields: SweepField[] };

/** The sweep budgets parsed from one settings read. */
export function parseSweepSettings(
  settings: RuntimeSettings | null,
  failure?: unknown,
): { values: SweepValues; issue: SweepSettingsIssue | null } {
  const rows = settings ?? new Map<string, unknown>();
  let issue: SweepSettingsIssue | null =
    settings === null ? { kind: "read_failed", error: failure } : null;
  const values = {} as SweepValues;
  const invalidFields: SweepField[] = [];
  for (const field of SWEEP_FIELDS) {
    const { key, fallback, min, max } = SWEEP_RULES[field];
    const stored = parseInRange(rows.get(key), min, max);
    const trusted = stored !== undefined && !Number.isNaN(stored);
    if (rows.has(key) && !trusted) invalidFields.push(field);
    values[field] = trusted ? stored : fallback;
  }
  if (invalidFields.length > 0) {
    issue = { kind: "invalid_rows", keys: invalidFields.map((field) => SWEEP_RULES[field].key), fields: invalidFields };
  }
  return { values, issue };
}

export async function getSweepSettings(
  db: DashboardD1,
): Promise<{ values: SweepValues; issue: SweepSettingsIssue | null }> {
  try {
    const { results } = await db
      .prepare(`SELECT key, value FROM review_runtime_settings WHERE key IN (${SWEEP_KEYS.map(() => "?").join(", ")})`)
      .bind(...SWEEP_KEYS)
      .all<{ key: string; value: string }>();
    return parseSweepSettings(runtimeSettingsMap(results));
  } catch (error) {
    return parseSweepSettings(null, error);
  }
}

const SWEEP_BEFORE_SQL = SWEEP_FIELDS.map((field, index) => {
  const { min, max } = SWEEP_RULES[field];
  return `'${field}', ${storedBudgetSql(`?${index + 5}`, "NULL", min, max)}`;
}).join(", ");

const SWEEP_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'platform.sweep.set', 'runtime', 'platform.sweep',
          json_object('before', json_object(${SWEEP_BEFORE_SQL}), 'after', json(?3)), ?4)`;

export async function setSweepSettings(
  db: DashboardD1,
  input: unknown,
  actor: string,
): Promise<SweepValues> {
  const source = input !== null && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const values = {} as SweepValues;
  for (const field of SWEEP_FIELDS) {
    const { min, max } = SWEEP_RULES[field];
    const value = source[field];
    if (!isIntegerIn(value, min, max)) {
      throw new RuntimeConfigError("invalid_value", `sweep.${field} must be an integer in ${min}..${max}`);
    }
    values[field] = value;
  }
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(SWEEP_AUDIT_SQL).bind(crypto.randomUUID(), actor, JSON.stringify(values), now, ...SWEEP_KEYS),
    ...SWEEP_FIELDS.map((field) =>
      db.prepare(SYSTEM_UPSERT_SQL).bind(SWEEP_RULES[field].key, String(values[field]), now, actor),
    ),
  ]);
  return values;
}

/** PK of the operator Pro App cap: how many Apps a Pro workspace may own. */
export const PRO_APP_LIMIT_KEY = "platform.pro_app_limit";
/** Absent row: a Pro workspace owns five Apps. */
export const PRO_APP_LIMIT_DEFAULT = 5;
/** Range of a stored cap. */
export const PRO_APP_LIMIT_MIN = 1;
export const PRO_APP_LIMIT_MAX = 100;

/** The Pro App cap and whether the stored row could be trusted. */
export type ProAppLimitRead = { value: number; degraded: boolean; reason?: DegradedReason };

/**
 * The one statement a platform setting read needs — `prepare().bind().first()`.
 * Narrower than `DashboardD1` on purpose: the entitlement resolver's workspace
 * store face satisfies it, so the cap is read there without a cast.
 */
type SettingReadD1 = {
  prepare(query: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
    };
  };
};

/** The Pro App cap parsed from one settings read. */
export function parseProAppLimit(settings: RuntimeSettings | null): ProAppLimitRead {
  if (settings === null) {
    return { value: PRO_APP_LIMIT_DEFAULT, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(PRO_APP_LIMIT_KEY)) return { value: PRO_APP_LIMIT_DEFAULT, degraded: false };
  const value = settings.get(PRO_APP_LIMIT_KEY);
  if (value === undefined) {
    return { value: PRO_APP_LIMIT_DEFAULT, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(value, PRO_APP_LIMIT_MIN, PRO_APP_LIMIT_MAX);
  if (parsed === undefined || Number.isNaN(parsed)) {
    // A present row that is not a stored integer — NULL, empty text, out of range — is not the absent default.
    return { value: PRO_APP_LIMIT_DEFAULT, degraded: true, reason: "untrusted" };
  }
  return { value: parsed, degraded: false };
}

/**
 * The Pro App cap on its own. Only an absent row is the default; an untrusted
 * stored value or a read failure answers the default with `degraded: true` and
 * never throws — an entitlement comparison must still run.
 */
export async function getProAppLimit(db: SettingReadD1): Promise<ProAppLimitRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(PRO_APP_LIMIT_KEY)
      .first<RuntimeSettingRow>();
    return parseProAppLimit(singleSetting(PRO_APP_LIMIT_KEY, row));
  } catch {
    return parseProAppLimit(null);
  }
}

const PRO_APP_LIMIT_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.pro_app_limit.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", PRO_APP_LIMIT_MIN, PRO_APP_LIMIT_MAX)},
                      'after', ?4),
          ?6)`;

/**
 * Set the Pro App cap. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setProAppLimit(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, PRO_APP_LIMIT_MIN, PRO_APP_LIMIT_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `pro_app_limit must be an integer in ${PRO_APP_LIMIT_MIN}..${PRO_APP_LIMIT_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(PRO_APP_LIMIT_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, PRO_APP_LIMIT_KEY, value, PRO_APP_LIMIT_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(PRO_APP_LIMIT_KEY, String(value), now, actor),
  ]);
  return value;
}

/** PK of the operator switch that offers the shared bot to Free workspaces. */
export const FREE_SHARED_BOT_ALLOWED_KEY = "platform.free_shared_bot_allowed";
/** Absent row: Free workspaces may review through the shared bot. */
export const FREE_SHARED_BOT_ALLOWED_DEFAULT = true;

/** The Free shared-bot switch and whether the stored row could be trusted. */
export type FreeSharedBotAllowedRead = {
  value: boolean;
  degraded: boolean;
  reason?: DegradedReason;
};

/** The Free shared-bot switch parsed from one settings read. */
export function parseFreeSharedBotAllowed(
  settings: RuntimeSettings | null,
): FreeSharedBotAllowedRead {
  if (settings === null) {
    return { value: FREE_SHARED_BOT_ALLOWED_DEFAULT, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(FREE_SHARED_BOT_ALLOWED_KEY)) {
    return { value: FREE_SHARED_BOT_ALLOWED_DEFAULT, degraded: false };
  }
  const value = settings.get(FREE_SHARED_BOT_ALLOWED_KEY);
  if (value === undefined) {
    return { value: FREE_SHARED_BOT_ALLOWED_DEFAULT, degraded: true, reason: "malformed" };
  }
  if (value === "1") return { value: true, degraded: false };
  if (value === "0") return { value: false, degraded: false };
  return { value: FREE_SHARED_BOT_ALLOWED_DEFAULT, degraded: true, reason: "untrusted" };
}

/** The Free shared-bot switch on its own. */
export async function getFreeSharedBotAllowed(
  db: SettingReadD1,
): Promise<FreeSharedBotAllowedRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(FREE_SHARED_BOT_ALLOWED_KEY)
      .first<RuntimeSettingRow>();
    return parseFreeSharedBotAllowed(singleSetting(FREE_SHARED_BOT_ALLOWED_KEY, row));
  } catch {
    return parseFreeSharedBotAllowed(null);
  }
}

const FREE_SHARED_BOT_ALLOWED_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.free_shared_bot_allowed.set', 'runtime', ?3,
          json_object('before', json((SELECT CASE value
                      WHEN '1' THEN 'true'
                      WHEN '0' THEN 'false'
                      ELSE NULL END
                    FROM review_runtime_settings WHERE key = ?5)),
                      'after', json(?4)),
          ?6)`;

/**
 * Set the Free shared-bot switch. A non-boolean value refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * stored as `"1"` / `"0"` and audited with boolean before/after in ONE batch.
 */
export async function setFreeSharedBotAllowed(
  db: DashboardD1,
  value: boolean,
  actor: string,
): Promise<boolean> {
  if (typeof value !== "boolean") {
    throw new RuntimeConfigError("invalid_value", "free_shared_bot_allowed must be a boolean");
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(FREE_SHARED_BOT_ALLOWED_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        FREE_SHARED_BOT_ALLOWED_KEY,
        value ? "true" : "false",
        FREE_SHARED_BOT_ALLOWED_KEY,
        now,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(FREE_SHARED_BOT_ALLOWED_KEY, value ? "1" : "0", now, actor),
  ]);
  return value;
}

/** PK of the operator switch that routes review model traffic through the platform LLM proxy. */
export const LLM_PROXY_ENABLED_KEY = "platform.llm_proxy_enabled";
/** Absent row: reviews keep using provider keys directly. */
export const LLM_PROXY_ENABLED_DEFAULT = false;

/** The LLM proxy switch and whether the stored row could be trusted. */
export type LlmProxyEnabledRead = {
  value: boolean;
  degraded: boolean;
  reason?: DegradedReason;
};

/** The LLM proxy switch parsed from one settings read. */
export function parseLlmProxyEnabled(settings: RuntimeSettings | null): LlmProxyEnabledRead {
  if (settings === null) {
    return { value: LLM_PROXY_ENABLED_DEFAULT, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(LLM_PROXY_ENABLED_KEY)) {
    return { value: LLM_PROXY_ENABLED_DEFAULT, degraded: false };
  }
  const value = settings.get(LLM_PROXY_ENABLED_KEY);
  if (value === undefined) {
    return { value: LLM_PROXY_ENABLED_DEFAULT, degraded: true, reason: "malformed" };
  }
  if (value === "1") return { value: true, degraded: false };
  if (value === "0") return { value: false, degraded: false };
  return { value: LLM_PROXY_ENABLED_DEFAULT, degraded: true, reason: "untrusted" };
}

/** The LLM proxy switch on its own. */
export async function getLlmProxyEnabled(db: SettingReadD1): Promise<LlmProxyEnabledRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(LLM_PROXY_ENABLED_KEY)
      .first<RuntimeSettingRow>();
    return parseLlmProxyEnabled(singleSetting(LLM_PROXY_ENABLED_KEY, row));
  } catch {
    return parseLlmProxyEnabled(null);
  }
}

const LLM_PROXY_ENABLED_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.llm_proxy_enabled.set', 'runtime', ?3,
          json_object('before', json((SELECT CASE value
                      WHEN '1' THEN 'true'
                      WHEN '0' THEN 'false'
                      ELSE NULL END
                    FROM review_runtime_settings WHERE key = ?5)),
                      'after', json(?4)),
          ?6)`;

/**
 * Set the LLM proxy switch. A non-boolean value refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * stored as `"1"` / `"0"` and audited with boolean before/after in ONE batch.
 */
export async function setLlmProxyEnabled(
  db: DashboardD1,
  value: boolean,
  actor: string,
): Promise<boolean> {
  if (typeof value !== "boolean") {
    throw new RuntimeConfigError("invalid_value", "llm_proxy_enabled must be a boolean");
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(LLM_PROXY_ENABLED_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        LLM_PROXY_ENABLED_KEY,
        value ? "true" : "false",
        LLM_PROXY_ENABLED_KEY,
        now,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(LLM_PROXY_ENABLED_KEY, value ? "1" : "0", now, actor),
  ]);
  return value;
}

/** PK of the operator-tunable LLM proxy retry, cooldown and budget policy (JSON row). */
export const LLM_PROXY_POLICY_KEY = "platform.llm_proxy_policy";

/** The LLM proxy policy and whether the stored row could be trusted. */
export type LlmProxyPolicyRead = {
  value: LlmProxyPolicy;
  degraded: boolean;
  reason?: DegradedReason;
};

/** The LLM proxy policy parsed from one settings read. */
export function parseLlmProxyPolicySetting(settings: RuntimeSettings | null): LlmProxyPolicyRead {
  if (settings === null) {
    return { value: DEFAULT_LLM_PROXY_POLICY, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(LLM_PROXY_POLICY_KEY)) {
    return { value: DEFAULT_LLM_PROXY_POLICY, degraded: false };
  }
  const raw = settings.get(LLM_PROXY_POLICY_KEY);
  if (raw === undefined) {
    return { value: DEFAULT_LLM_PROXY_POLICY, degraded: true, reason: "malformed" };
  }
  if (typeof raw !== "string") {
    return { value: DEFAULT_LLM_PROXY_POLICY, degraded: true, reason: "untrusted" };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { value: DEFAULT_LLM_PROXY_POLICY, degraded: true, reason: "untrusted" };
  }
  const parsed = parseLlmProxyPolicy(decoded);
  if (!parsed.ok) {
    return { value: DEFAULT_LLM_PROXY_POLICY, degraded: true, reason: "untrusted" };
  }
  return { value: parsed.policy, degraded: false };
}

/** The LLM proxy policy on its own. */
export async function getLlmProxyPolicy(db: SettingReadD1): Promise<LlmProxyPolicyRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(LLM_PROXY_POLICY_KEY)
      .first<RuntimeSettingRow>();
    return parseLlmProxyPolicySetting(singleSetting(LLM_PROXY_POLICY_KEY, row));
  } catch {
    return parseLlmProxyPolicySetting(null);
  }
}

const LLM_PROXY_POLICY_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.llm_proxy_policy.set', 'runtime', ?3,
          json_object('before', json(?5), 'after', json(?4)),
          ?6)`;

/**
 * Set the LLM proxy policy. A value the shared parser rejects refuses the
 * write (`invalid_value`) with no row and no audit entry; an accepted policy
 * is stored as its JSON text and audited with JSON before/after in ONE batch.
 */
export async function setLlmProxyPolicy(
  db: DashboardD1,
  value: unknown,
  actor: string,
): Promise<LlmProxyPolicy> {
  const parsed = parseLlmProxyPolicy(value);
  if (!parsed.ok) {
    throw new RuntimeConfigError("invalid_value", `llm_proxy_policy: ${parsed.reason}`);
  }
  const stored = JSON.stringify(parsed.policy);
  const now = new Date().toISOString();
  const current = await db
    .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
    .bind(LLM_PROXY_POLICY_KEY)
    .first<{ value?: unknown }>()
    .catch(() => null);
  // Only valid JSON audits as a parsed `before`; absent or malformed rows audit as null.
  let before: string | null = null;
  if (typeof current?.value === "string") {
    try {
      JSON.parse(current.value);
      before = current.value;
    } catch {
      before = null;
    }
  }
  await db.batch([
    db
      .prepare(LLM_PROXY_POLICY_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, LLM_PROXY_POLICY_KEY, stored, before, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(LLM_PROXY_POLICY_KEY, stored, now, actor),
  ]);
  return parsed.policy;
}

/** PK of the minimum GitHub account age that qualifies a Free workspace. */
export const FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY =
  "platform.free_shared_bot_min_github_age_days";
/** Absent row: a Free owner's GitHub account must be at least 30 days old. */
export const FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT = 30;
/** Range of a stored minimum age: 0 admits any account, 3650 is ten years. */
export const FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN = 0;
export const FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX = 3650;

/** The minimum GitHub age and whether the stored row could be trusted. */
export type FreeSharedBotMinGithubAgeDaysRead = {
  value: number;
  degraded: boolean;
  reason?: DegradedReason;
};

/** The minimum GitHub age parsed from one settings read. */
export function parseFreeSharedBotMinGithubAgeDays(
  settings: RuntimeSettings | null,
): FreeSharedBotMinGithubAgeDaysRead {
  if (settings === null) {
    return {
      value: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT,
      degraded: true,
      reason: "read-failed",
    };
  }
  if (!settings.has(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY)) {
    return { value: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT, degraded: false };
  }
  const value = settings.get(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY);
  if (value === undefined) {
    return {
      value: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT,
      degraded: true,
      reason: "malformed",
    };
  }
  const parsed = parseInRange(
    value,
    FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN,
    FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX,
  );
  if (parsed === undefined || Number.isNaN(parsed)) {
    return {
      value: FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_DEFAULT,
      degraded: true,
      reason: "untrusted",
    };
  }
  return { value: parsed, degraded: false };
}

/** The minimum GitHub age on its own. */
export async function getFreeSharedBotMinGithubAgeDays(
  db: SettingReadD1,
): Promise<FreeSharedBotMinGithubAgeDaysRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY)
      .first<RuntimeSettingRow>();
    return parseFreeSharedBotMinGithubAgeDays(
      singleSetting(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, row),
    );
  } catch {
    return parseFreeSharedBotMinGithubAgeDays(null);
  }
}

const FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.free_shared_bot_min_github_age_days.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN, FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX)},
                      'after', ?4),
          ?6)`;

/**
 * Set the minimum GitHub account age for the Free shared bot. A value outside
 * its range refuses the write (`invalid_value`) with no row and no audit
 * entry; an accepted value is audited in ONE batch and returned.
 */
export async function setFreeSharedBotMinGithubAgeDays(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (
    !isIntegerIn(
      value,
      FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN,
      FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX,
    )
  ) {
    throw new RuntimeConfigError(
      "invalid_value",
      `free_shared_bot_min_github_age_days must be an integer in ${FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MIN}..${FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY,
        value,
        FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY,
        now,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(FREE_SHARED_BOT_MIN_GITHUB_AGE_DAYS_KEY, String(value), now, actor),
  ]);
  return value;
}

/**
 * PK of the past-due grace window: how long a `subscription.past_due` event
 * keeps access before expiry. The canonical billing event reads this key, so
 * the operator setting and the pinning rule cannot name two different keys.
 */
export const BILLING_PAST_DUE_GRACE_KEY = "billing.past_due_grace_hours";
/** Absent row: a past-due tenant keeps access for 72 hours. */
export const BILLING_PAST_DUE_GRACE_DEFAULT = 72;
/** Range of a stored window: one hour at the floor, 30 days at the ceiling. */
export const BILLING_PAST_DUE_GRACE_MIN = 1;
export const BILLING_PAST_DUE_GRACE_MAX = 720;

/** The past-due grace window and whether the stored row could be trusted. */
export type BillingPastDueGraceRead = { hours: number; degraded: boolean; reason?: DegradedReason };

/** The past-due grace window parsed from one settings read. */
export function parseBillingPastDueGrace(settings: RuntimeSettings | null): BillingPastDueGraceRead {
  if (settings === null) {
    return { hours: BILLING_PAST_DUE_GRACE_DEFAULT, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(BILLING_PAST_DUE_GRACE_KEY)) {
    return { hours: BILLING_PAST_DUE_GRACE_DEFAULT, degraded: false };
  }
  const value = settings.get(BILLING_PAST_DUE_GRACE_KEY);
  if (value === undefined) {
    return { hours: BILLING_PAST_DUE_GRACE_DEFAULT, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(value, BILLING_PAST_DUE_GRACE_MIN, BILLING_PAST_DUE_GRACE_MAX);
  if (parsed === undefined || Number.isNaN(parsed)) {
    // A present row that is not an in-range integer falls back to the default
    // rather than pinning a deadline no operator asked for.
    return { hours: BILLING_PAST_DUE_GRACE_DEFAULT, degraded: true, reason: "untrusted" };
  }
  return { hours: parsed, degraded: false };
}

/** The past-due grace window on its own. */
export async function getBillingPastDueGrace(
  db: SettingReadD1,
): Promise<BillingPastDueGraceRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(BILLING_PAST_DUE_GRACE_KEY)
      .first<RuntimeSettingRow>();
    return parseBillingPastDueGrace(singleSetting(BILLING_PAST_DUE_GRACE_KEY, row));
  } catch {
    return parseBillingPastDueGrace(null);
  }
}

const BILLING_PAST_DUE_GRACE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.billing_past_due_grace.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", BILLING_PAST_DUE_GRACE_MIN, BILLING_PAST_DUE_GRACE_MAX)},
                      'after', ?4),
          ?6)`;

/**
 * Set the past-due grace window. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned. Already-pinned
 * `grace_until` deadlines are untouched: they belong to the event that pinned
 * them.
 */
export async function setBillingPastDueGrace(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, BILLING_PAST_DUE_GRACE_MIN, BILLING_PAST_DUE_GRACE_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `past_due_grace_hours must be an integer in ${BILLING_PAST_DUE_GRACE_MIN}..${BILLING_PAST_DUE_GRACE_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(BILLING_PAST_DUE_GRACE_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        BILLING_PAST_DUE_GRACE_KEY,
        value,
        BILLING_PAST_DUE_GRACE_KEY,
        now,
      ),
    db.prepare(SYSTEM_UPSERT_SQL).bind(BILLING_PAST_DUE_GRACE_KEY, String(value), now, actor),
  ]);
  return value;
}

/**
 * PK of the gate-secrets retention window: how long a terminal attempt keeps
 * its sealed gate credential set before the sweep clears it.
 */
export const GATE_SECRETS_RETENTION_HOURS_KEY = "platform.gate_secrets_retention_hours";
/** Absent row: a terminal attempt keeps its sealed set for 7 days. */
export const GATE_SECRETS_RETENTION_HOURS_DEFAULT = 168;
/** Range of a stored window: one hour at the floor, 30 days at the ceiling. */
export const GATE_SECRETS_RETENTION_HOURS_MIN = 1;
export const GATE_SECRETS_RETENTION_HOURS_MAX = 720;

/** The gate-secrets retention window and whether the stored row could be trusted. */
export type GateSecretsRetentionRead = { hours: number; degraded: boolean; reason?: DegradedReason };

/** The gate-secrets retention window parsed from one settings read. */
export function parseGateSecretsRetention(
  raw: RuntimeSettings | null | undefined,
): GateSecretsRetentionRead {
  if (raw === null || raw === undefined) {
    return { hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT, degraded: true, reason: "read-failed" };
  }
  if (!raw.has(GATE_SECRETS_RETENTION_HOURS_KEY)) {
    return { hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT, degraded: false };
  }
  const value = raw.get(GATE_SECRETS_RETENTION_HOURS_KEY);
  if (value === undefined) {
    return { hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(
    value,
    GATE_SECRETS_RETENTION_HOURS_MIN,
    GATE_SECRETS_RETENTION_HOURS_MAX,
  );
  if (parsed === undefined || Number.isNaN(parsed)) {
    // A present row that is not an in-range integer falls back to the default
    // rather than pinning a window no operator asked for.
    return { hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT, degraded: true, reason: "untrusted" };
  }
  return { hours: parsed, degraded: false };
}

/** The gate-secrets retention window on its own. */
export async function getGateSecretsRetentionHours(
  db: SettingReadD1,
): Promise<GateSecretsRetentionRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(GATE_SECRETS_RETENTION_HOURS_KEY)
      .first<RuntimeSettingRow>();
    return parseGateSecretsRetention(singleSetting(GATE_SECRETS_RETENTION_HOURS_KEY, row));
  } catch {
    return parseGateSecretsRetention(null);
  }
}

export const GATE_SECRETS_RETENTION_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.gate_secrets_retention_hours.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", GATE_SECRETS_RETENTION_HOURS_MIN, GATE_SECRETS_RETENTION_HOURS_MAX)},
                      'after', ?4),
          ?6)`;

/**
 * Set the gate-secrets retention window. A value outside its range refuses the
 * write (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setGateSecretsRetentionHours(
  db: DashboardD1,
  hours: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(hours, GATE_SECRETS_RETENTION_HOURS_MIN, GATE_SECRETS_RETENTION_HOURS_MAX)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `gate_secrets_retention_hours must be an integer in ${GATE_SECRETS_RETENTION_HOURS_MIN}..${GATE_SECRETS_RETENTION_HOURS_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(GATE_SECRETS_RETENTION_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        GATE_SECRETS_RETENTION_HOURS_KEY,
        hours,
        GATE_SECRETS_RETENTION_HOURS_KEY,
        now,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(GATE_SECRETS_RETENTION_HOURS_KEY, String(hours), now, actor),
  ]);
  return hours;
}

/** PK of the operator CI-status fetch timeout row. */
export const CI_STATUS_TIMEOUT_KEY = "review.ci_status.timeout_ms";
/** Absent row: the 2.5 s prepare CI-status fetch window. */
export const CI_STATUS_TIMEOUT_DEFAULT_MS = 2_500;
/** Range of a stored timeout: 500 ms floor, 15 s ceiling. */
export const CI_STATUS_TIMEOUT_MIN_MS = 500;
export const CI_STATUS_TIMEOUT_MAX_MS = 15_000;

/** The CI-status timeout and whether the stored row could be trusted. */
export type CiStatusTimeoutRead = { timeoutMs: number; degraded: boolean; reason?: DegradedReason };

/** The CI-status timeout parsed from one settings read. */
export function parseCiStatusTimeout(settings: RuntimeSettings | null): CiStatusTimeoutRead {
  if (settings === null) {
    return { timeoutMs: CI_STATUS_TIMEOUT_DEFAULT_MS, degraded: true, reason: "read-failed" };
  }
  if (!settings.has(CI_STATUS_TIMEOUT_KEY)) {
    return { timeoutMs: CI_STATUS_TIMEOUT_DEFAULT_MS, degraded: false };
  }
  const value = settings.get(CI_STATUS_TIMEOUT_KEY);
  if (value === undefined) {
    return { timeoutMs: CI_STATUS_TIMEOUT_DEFAULT_MS, degraded: true, reason: "malformed" };
  }
  const parsed = parseInRange(value, CI_STATUS_TIMEOUT_MIN_MS, CI_STATUS_TIMEOUT_MAX_MS);
  if (parsed === undefined || Number.isNaN(parsed)) {
    return { timeoutMs: CI_STATUS_TIMEOUT_DEFAULT_MS, degraded: true, reason: "untrusted" };
  }
  return { timeoutMs: parsed, degraded: false };
}

/** The CI-status timeout on its own. */
export async function getCiStatusTimeoutMs(db: SettingReadD1): Promise<CiStatusTimeoutRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(CI_STATUS_TIMEOUT_KEY)
      .first<RuntimeSettingRow>();
    return parseCiStatusTimeout(singleSetting(CI_STATUS_TIMEOUT_KEY, row));
  } catch {
    return parseCiStatusTimeout(null);
  }
}

export const CI_STATUS_TIMEOUT_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.ci_status_timeout_ms.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", CI_STATUS_TIMEOUT_MIN_MS, CI_STATUS_TIMEOUT_MAX_MS)},
                      'after', ?4),
          ?6)`;

/**
 * Set the CI-status timeout. A value outside its range refuses the write
 * (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setCiStatusTimeoutMs(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (!isIntegerIn(value, CI_STATUS_TIMEOUT_MIN_MS, CI_STATUS_TIMEOUT_MAX_MS)) {
    throw new RuntimeConfigError(
      "invalid_value",
      `ciStatusTimeout must be an integer in ${CI_STATUS_TIMEOUT_MIN_MS}..${CI_STATUS_TIMEOUT_MAX_MS}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(CI_STATUS_TIMEOUT_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, CI_STATUS_TIMEOUT_KEY, value, CI_STATUS_TIMEOUT_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(CI_STATUS_TIMEOUT_KEY, String(value), now, actor),
  ]);
  return value;
}

/** PK of the low-balance warning threshold: used plus reserved share percentage. */
export const BILLING_LOW_BALANCE_WARN_PERCENT_KEY = "billing.low_balance_warn_percent";
/** Absent row: warn once the used plus reserved share reaches 80 percent. */
export const BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT = 80;
/** Range of a stored threshold: one percent at the floor, 99 at the ceiling. */
export const BILLING_LOW_BALANCE_WARN_PERCENT_MIN = 1;
export const BILLING_LOW_BALANCE_WARN_PERCENT_MAX = 99;

/** The low-balance warning threshold and whether the stored row could be trusted. */
export type BillingLowBalanceWarnRead = { percent: number; degraded: boolean; reason?: DegradedReason };

/** The low-balance warning threshold parsed from one settings read. */
export function parseBillingLowBalanceWarnPercent(
  settings: RuntimeSettings | null,
): BillingLowBalanceWarnRead {
  if (settings === null) {
    return {
      percent: BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT,
      degraded: true,
      reason: "read-failed",
    };
  }
  if (!settings.has(BILLING_LOW_BALANCE_WARN_PERCENT_KEY)) {
    return { percent: BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT, degraded: false };
  }
  const value = settings.get(BILLING_LOW_BALANCE_WARN_PERCENT_KEY);
  if (value === undefined) {
    return {
      percent: BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT,
      degraded: true,
      reason: "malformed",
    };
  }
  const parsed = parseInRange(
    value,
    BILLING_LOW_BALANCE_WARN_PERCENT_MIN,
    BILLING_LOW_BALANCE_WARN_PERCENT_MAX,
  );
  if (parsed === undefined || Number.isNaN(parsed)) {
    return {
      percent: BILLING_LOW_BALANCE_WARN_PERCENT_DEFAULT,
      degraded: true,
      reason: "untrusted",
    };
  }
  return { percent: parsed, degraded: false };
}

/** The low-balance warning threshold on its own. */
export async function getBillingLowBalanceWarnPercent(
  db: SettingReadD1,
): Promise<BillingLowBalanceWarnRead> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(BILLING_LOW_BALANCE_WARN_PERCENT_KEY)
      .first<RuntimeSettingRow>();
    return parseBillingLowBalanceWarnPercent(singleSetting(BILLING_LOW_BALANCE_WARN_PERCENT_KEY, row));
  } catch {
    return parseBillingLowBalanceWarnPercent(null);
  }
}

const BILLING_LOW_BALANCE_WARN_PERCENT_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.billing_low_balance_warn_percent.set', 'runtime', ?3,
          json_object('before', ${storedBudgetSql("?5", "NULL", BILLING_LOW_BALANCE_WARN_PERCENT_MIN, BILLING_LOW_BALANCE_WARN_PERCENT_MAX)},
                      'after', ?4),
          ?6)`;

/**
 * Set the low-balance warning threshold. A value outside its range refuses the
 * write (`invalid_value`) with no row and no audit entry; an accepted value is
 * audited with the actor in ONE batch and returned.
 */
export async function setBillingLowBalanceWarnPercent(
  db: DashboardD1,
  value: number,
  actor: string,
): Promise<number> {
  if (
    !isIntegerIn(
      value,
      BILLING_LOW_BALANCE_WARN_PERCENT_MIN,
      BILLING_LOW_BALANCE_WARN_PERCENT_MAX,
    )
  ) {
    throw new RuntimeConfigError(
      "invalid_value",
      `low_balance_warn_percent must be an integer in ${BILLING_LOW_BALANCE_WARN_PERCENT_MIN}..${BILLING_LOW_BALANCE_WARN_PERCENT_MAX}`,
    );
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(BILLING_LOW_BALANCE_WARN_PERCENT_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        BILLING_LOW_BALANCE_WARN_PERCENT_KEY,
        value,
        BILLING_LOW_BALANCE_WARN_PERCENT_KEY,
        now,
      ),
    db
      .prepare(SYSTEM_UPSERT_SQL)
      .bind(BILLING_LOW_BALANCE_WARN_PERCENT_KEY, String(value), now, actor),
  ]);
  return value;
}

/**
 * The platform's official workspace: the one tenant whose bots may be offered
 * platform-wide. It is a global parameter, not a switch and not a tenant
 * column, so it rides this table as `platform.official_workspace_id`. An
 * ABSENT row is the legal steady state "no official workspace": it disables new
 * shares and nothing else.
 */
export const OFFICIAL_WORKSPACE_KEY = "platform.official_workspace_id";

const OFFICIAL_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The designation and its live workspace's name: the console card names a
 * designation that is not on the current table page.
 */
const OFFICIAL_WORKSPACE_READ_SQL = `
  SELECT w.id AS id, w.name AS name
    FROM review_runtime_settings s
    JOIN workspaces w ON w.id = s.value AND w.deleted_at IS NULL
   WHERE s.key = ?`;

export function officialWorkspaceIdStatement(db: Pick<DashboardD1, "prepare">) {
  return db.prepare(OFFICIAL_WORKSPACE_READ_SQL).bind(OFFICIAL_WORKSPACE_KEY);
}

export async function readOfficialWorkspaceId(db: DashboardD1): Promise<string | null> {
  const row = await officialWorkspaceIdStatement(db).first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * Every setting row in ONE statement, plus the live workspace its official
 * designation resolves to, so the operator's runtime read touches
 * `review_runtime_settings` once and still answers `null` for a deleted or
 * unknown target exactly as {@link officialWorkspaceIdStatement} does.
 */
const RUNTIME_SETTINGS_SQL = `
  SELECT s.key, s.value,
         CASE WHEN s.key = ?1
              THEN (SELECT w.id FROM workspaces w
                     WHERE w.id = s.value AND w.deleted_at IS NULL)
         END AS official_workspace_id
    FROM review_runtime_settings s`;

export function runtimeSettingsStatement(db: Pick<DashboardD1, "prepare">): DashboardD1Statement {
  return db.prepare(RUNTIME_SETTINGS_SQL).bind(OFFICIAL_WORKSPACE_KEY);
}

/** What one settings statement answers: the parsers' input plus the designation. */
export type RuntimeSettingsSnapshot = {
  settings: RuntimeSettings;
  officialWorkspaceId: string | null;
};

export function parseRuntimeSettingsRows(
  rows: ReadonlyArray<{ key: string; value: unknown; official_workspace_id?: string | null }>,
): RuntimeSettingsSnapshot {
  return {
    settings: runtimeSettingsMap(rows),
    officialWorkspaceId:
      rows.find((row) => row.key === OFFICIAL_WORKSPACE_KEY)?.official_workspace_id ?? null,
  };
}

/**
 * The plan gate: `saas` admits only a workspace with an ACTIVE subscription on a
 * non-Free plan (an absent active row is Free); `self-hosted` is unlimited, so
 * `?4 = 1` admits everything. This is the SAME rule as `paidPlanConditionSql`
 * in `apps-store.ts` (`?3 = 1 OR <active non-free subscription>`) — that module
 * imports this one, so the fragment cannot be shared; the two spellings are one
 * rule and must change together.
 *
 * It is not redundant with the stored-default guard: a Free workspace that held
 * a default App while paid keeps it through the downgrade (resolution ignores
 * it), so without this gate a Free workspace could become the official one.
 */
const officialPaidPlanSql = (workspaceRef: string, selfHostedRef: string) => `(${selfHostedRef} = 1 OR EXISTS (
           SELECT 1 FROM workspace_subscriptions s
            WHERE s.workspace_id = ${workspaceRef} AND s.status = 'active'
              AND s.plan_id <> 'free'))`;

/**
 * The one condition a SET needs: the workspace is live, on a plan that may hold
 * a default App, and stores a live default App it OWNS. An installed-only App
 * can never be shared, so it can never become the platform App. Stated once and
 * carried by every statement of the batch, so a refused set writes no audit row
 * and the share cannot land on a workspace the settings upsert then rejects.
 */
const officialDefaultAppSql = (workspaceRef: string, selfHostedRef: string) => `(EXISTS (
           SELECT 1 FROM workspaces w
             JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                                AND a.status = 'active'
             JOIN app_workspaces aw ON aw.app_id = a.id AND aw.workspace_id = w.id
            WHERE w.id = ${workspaceRef} AND w.deleted_at IS NULL)
       AND ${officialPaidPlanSql(workspaceRef, selfHostedRef)})`;

/**
 * The pre-batch classification of a refused SET, read BEFORE the batch so a
 * concurrent gain of a default App cannot rewrite the reason after the fact.
 * Zero changes are then explained by these facts, never by a later read.
 *
 * Precedence: liveness, the plan gate, then the stored App (present? owned?
 * active?).
 */
const OFFICIAL_WORKSPACE_FACTS_SQL = `
  SELECT EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND deleted_at IS NULL) AS live,
         ${officialPaidPlanSql("?1", "?2")} AS plan_open,
         EXISTS (SELECT 1 FROM workspaces w
                   JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                  WHERE w.id = ?1 AND w.deleted_at IS NULL) AS has_app,
         EXISTS (SELECT 1 FROM workspaces w
                   JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                   JOIN app_workspaces aw ON aw.app_id = a.id AND aw.workspace_id = w.id
                  WHERE w.id = ?1 AND w.deleted_at IS NULL) AS owned,
         EXISTS (SELECT 1 FROM workspaces w
                   JOIN github_apps a ON a.id = w.default_app_id AND a.deleted_at IS NULL
                                      AND a.status = 'active'
                  WHERE w.id = ?1 AND w.deleted_at IS NULL) AS active`;

/** Liveness alone, for the post-batch read: it decides only `unknown_workspace`. */
const OFFICIAL_WORKSPACE_LIVE_SQL = `
  SELECT EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND deleted_at IS NULL) AS live`;

/**
 * Publishing the stored default in the same batch: App sharing is gated to the
 * official workspace's own Apps, so requiring an already-shared App would be
 * unsatisfiable on a fresh deployment. This row is the same audit action the
 * App share switch writes — one vocabulary for one transition.
 *
 * `?2` is the workspace id, `?3`/`?4` the share and audit stamps, `?5` the actor
 * and `?6` the `self-hosted` flag.
 */
const OFFICIAL_WORKSPACE_SHARE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?5, 'runtime.app_scope.set', 'app', a.id,
         json_object('before', json_object('scope', a.scope, 'shared_at', a.shared_at),
                     'after', json_object('scope', 'shared', 'shared_at', ?3)),
         ?4
    FROM github_apps a
   WHERE a.id = (SELECT default_app_id FROM workspaces WHERE id = ?2 AND deleted_at IS NULL)
     AND a.deleted_at IS NULL AND a.scope <> 'shared'
     AND ${officialDefaultAppSql("?2", "?6")}`;

const OFFICIAL_WORKSPACE_SHARE_SQL = `
  UPDATE github_apps SET scope = 'shared', shared_at = ?2
   WHERE id = (SELECT default_app_id FROM workspaces WHERE id = ?1 AND deleted_at IS NULL)
     AND deleted_at IS NULL AND scope <> 'shared'
     AND ${officialDefaultAppSql("?1", "?3")}`;

const OFFICIAL_WORKSPACE_SET_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'runtime.official_workspace.set', 'runtime',
         '${OFFICIAL_WORKSPACE_KEY}',
         json_object('before', (SELECT value FROM review_runtime_settings
                                 WHERE key = '${OFFICIAL_WORKSPACE_KEY}'),
                     'after', ?3),
         ?4
   WHERE ${officialDefaultAppSql("?3", "?5")}`;

const OFFICIAL_WORKSPACE_SET_SQL = `
  INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
  SELECT ?1, ?2, ?3, ?4
   WHERE ${officialDefaultAppSql("?2", "?5")}
  ON CONFLICT (key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at,
    updated_by = excluded.updated_by`;

const OFFICIAL_WORKSPACE_CLEAR_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'runtime.official_workspace.set', 'runtime',
         '${OFFICIAL_WORKSPACE_KEY}',
         json_object('before', (SELECT value FROM review_runtime_settings
                                 WHERE key = '${OFFICIAL_WORKSPACE_KEY}'),
                     'after', NULL),
         ?3
   WHERE EXISTS (SELECT 1 FROM review_runtime_settings
                  WHERE key = '${OFFICIAL_WORKSPACE_KEY}')`;

const OFFICIAL_WORKSPACE_CLEAR_SQL = `DELETE FROM review_runtime_settings WHERE key = ?1`;

/**
 * Set or clear the official workspace. `null` clears the designation — always,
 * including when the stored default App is already broken: clearing is the
 * operator's escape hatch and never unshares anything.
 *
 * An id must name a live workspace on a paid plan (on `saas`; `self-hosted` is
 * unlimited) whose stored default App is live and OWNED by it. That App is
 * flipped to `shared` with its own audit row in the same batch, so one action
 * reaches the state the platform App resolver needs.
 *
 * A refusal is classified from the facts read BEFORE the batch — the same
 * moment the guard decides — so a default App gained concurrently cannot relabel
 * the answer; the post-batch read only detects a workspace that went away.
 *
 * `mode` is optional: omitting it applies the `saas` rule, the stricter of the
 * two, so a caller that forgets it is refused rather than wrongly admitted.
 */
export async function setOfficialWorkspace(
  db: DashboardD1,
  input: { workspaceId: string | null; actor: string; now: string; mode?: DeploymentMode },
): Promise<string | null> {
  const { workspaceId, actor, now, mode } = input;

  if (workspaceId === null) {
    await db.batch([
      db.prepare(OFFICIAL_WORKSPACE_CLEAR_AUDIT_SQL).bind(crypto.randomUUID(), actor, now),
      db.prepare(OFFICIAL_WORKSPACE_CLEAR_SQL).bind(OFFICIAL_WORKSPACE_KEY),
    ]);
    return null;
  }

  const id = workspaceId.trim();
  if (!OFFICIAL_WORKSPACE_ID_PATTERN.test(id)) throw new UnknownWorkspaceError(workspaceId);
  const selfHosted = mode === "self-hosted" ? 1 : 0;
  const facts = await db
    .prepare(OFFICIAL_WORKSPACE_FACTS_SQL)
    .bind(id, selfHosted)
    .first<{ live: number; plan_open: number; has_app: number; owned: number; active: number }>();
  let refusal: OfficialWorkspaceRefusal | null = null;
  if (facts !== null && facts.live === 1) {
    if (facts.plan_open !== 1) refusal = "official_workspace_requires_paid_plan";
    else if (facts.has_app !== 1) refusal = "official_workspace_requires_default_app";
    else if (facts.owned !== 1) refusal = "official_workspace_default_app_not_owned";
    else if (facts.active !== 1) refusal = "official_workspace_default_app_disabled";
  }
  // Refuse before the batch: the reason is the state read above, and a state
  // that improves in between must not rewrite it (nor write anything).
  if (refusal !== null) throw new OfficialWorkspaceRefusalError(refusal);

  const [,,, upsert] = await db.batch([
    db.prepare(OFFICIAL_WORKSPACE_SET_AUDIT_SQL).bind(crypto.randomUUID(), actor, id, now, selfHosted),
    db
      .prepare(OFFICIAL_WORKSPACE_SHARE_AUDIT_SQL)
      .bind(crypto.randomUUID(), id, now, now, actor, selfHosted),
    db.prepare(OFFICIAL_WORKSPACE_SHARE_SQL).bind(id, now, selfHosted),
    db.prepare(OFFICIAL_WORKSPACE_SET_SQL).bind(OFFICIAL_WORKSPACE_KEY, id, now, actor, selfHosted),
  ]);
  if ((upsert?.meta.changes ?? 0) > 0) return id;

  // The pre-read admitted this write and the batch's own guard then refused it:
  // the workspace went away or lost one of its facts under the write. Only
  // liveness is re-read; the plan and App conditions are not re-judged.
  const persisted = await db
    .prepare(OFFICIAL_WORKSPACE_LIVE_SQL)
    .bind(id)
    .first<{ live: number }>();
  if (persisted === null || persisted.live !== 1) throw new UnknownWorkspaceError(workspaceId);
  throw new OfficialWorkspaceRefusalError("official_workspace_changed");
}

/** The maintenance toggle: `'1'` while the platform is closed, `'0'` otherwise. */
export const MAINTENANCE_ENABLED_KEY = "platform.maintenance.enabled";
/** Why it is closed, as the Operator typed it. Absent = no reason given. */
export const MAINTENANCE_REASON_KEY = "platform.maintenance.reason";
/** When it closed, ISO-8601 UTC. Absent = never closed. */
export const MAINTENANCE_SINCE_KEY = "platform.maintenance.since";
const MAINTENANCE_TARGET = "platform.maintenance";

/**
 * Whether the platform is closed, and the window it was closed in.
 *
 * `unreadable` is the third state: the read failed, so nobody knows whether the
 * window is open. `enabled` stays `false` (nothing stated a close), but every
 * gate treats this as CLOSED — the window is the only fence around the
 * destructive backfill, and an unknowable fence is not an open one.
 */
export type MaintenanceMode = {
  enabled: boolean;
  reason: string | null;
  since: string | null;
  unreadable: boolean;
};

/**
 * The one predicate every traffic gate asks: is the platform closed? An
 * unreadable window counts as closed, so the backfill's only fence never
 * disappears because a settings read broke.
 */
export function maintenanceClosed(mode: MaintenanceMode): boolean {
  return mode.enabled || mode.unreadable;
}

export const MAINTENANCE_MODE_SQL =
  "SELECT key, value FROM review_runtime_settings WHERE key IN (?1, ?2, ?3)";

export function maintenanceModeStatement(db: Pick<DashboardD1, "prepare">): DashboardD1Statement {
  return db
    .prepare(MAINTENANCE_MODE_SQL)
    .bind(MAINTENANCE_ENABLED_KEY, MAINTENANCE_REASON_KEY, MAINTENANCE_SINCE_KEY);
}

export function parseMaintenanceModeRows(
  rows: ReadonlyArray<{ key: string; value: string }>,
): MaintenanceMode {
  return parseMaintenanceSettings(runtimeSettingsMap(rows));
}

/** The window parsed from one settings read; `null` is the failed read. */
export function parseMaintenanceSettings(settings: RuntimeSettings | null): MaintenanceMode {
  if (settings === null) {
    return { enabled: false, reason: null, since: null, unreadable: true };
  }
  const reason = settings.get(MAINTENANCE_REASON_KEY);
  const since = settings.get(MAINTENANCE_SINCE_KEY);
  return {
    enabled: settings.get(MAINTENANCE_ENABLED_KEY) === "1",
    reason: typeof reason === "string" ? reason : null,
    since: typeof since === "string" ? since : null,
    unreadable: false,
  };
}

/**
 * The maintenance window in ONE statement. Only an ABSENT `enabled` row is the
 * documented default — off. `reason` / `since` describe a running window only,
 * and the writer deletes both on disable, so a closed platform carries neither.
 *
 * It never throws, and it does not answer OPEN on a fault either: a read error
 * answers `unreadable: true` (with `enabled: false`) and logs one
 * `maintenance_read_failed` line, leaving the fail-closed decision to the gate.
 * Answering "open" here would let a settings outage unlock traffic mid-backfill
 * — the one thing the window exists to prevent.
 */
export async function getMaintenanceMode(db: DashboardD1): Promise<MaintenanceMode> {
  try {
    const rows = await maintenanceModeStatement(db).all<{ key: string; value: string }>();
    return parseMaintenanceModeRows(rows.results);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "maintenance_read_failed",
        detail: error instanceof Error ? error.message : String(error),
      }),
    );
    return parseMaintenanceSettings(null);
  }
}

const MAINTENANCE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'platform.maintenance.set', 'runtime', '${MAINTENANCE_TARGET}',
          json_object('before', json_object(
                      'enabled', json(CASE WHEN (SELECT value FROM review_runtime_settings
                                                  WHERE key = '${MAINTENANCE_ENABLED_KEY}') = '1'
                                          THEN 'true' ELSE 'false' END),
                      'reason', (SELECT value FROM review_runtime_settings
                                  WHERE key = '${MAINTENANCE_REASON_KEY}'),
                      'since', (SELECT value FROM review_runtime_settings
                                 WHERE key = '${MAINTENANCE_SINCE_KEY}')),
                      'after', json_object('enabled', json(?3), 'reason', ?4, 'since', ?5)),
          ?6)`;

const MAINTENANCE_CLEAR_SQL = "DELETE FROM review_runtime_settings WHERE key = ?1";

/**
 * Open or close the maintenance window. Enabling stamps `since` with `now` and
 * keeps `reason` when one was given; disabling DELETEs both, so a closed
 * platform never carries a stale window into the next one. A blank reason is
 * no reason. The flag, its two companions and the audit row share one batch:
 * the caller's actor names the save, and a write error appends nothing.
 */
export async function setMaintenanceMode(
  db: DashboardD1,
  input: { enabled: boolean; reason?: string | null; actor: string },
  now: string,
): Promise<void> {
  const { enabled, actor } = input;
  const reason = enabled ? (input.reason?.trim() || null) : null;
  const put = (key: string, value: string | null) =>
    value === null
      ? db.prepare(MAINTENANCE_CLEAR_SQL).bind(key)
      : db.prepare(SYSTEM_UPSERT_SQL).bind(key, value, now, actor);
  await db.batch([
    db
      .prepare(MAINTENANCE_AUDIT_SQL)
      .bind(
        crypto.randomUUID(),
        actor,
        enabled ? "true" : "false",
        reason,
        enabled ? now : null,
        now,
      ),
    put(MAINTENANCE_ENABLED_KEY, enabled ? "1" : "0"),
    put(MAINTENANCE_SINCE_KEY, enabled ? now : null),
    put(MAINTENANCE_REASON_KEY, reason),
  ]);
}

/** PK of the public origin used for dashboard links in GitHub comments. */
export const PUBLIC_ORIGIN_KEY = "dashboard.public_origin";
/** Absent row in `saas` mode: the production dashboard origin. */
export const PUBLIC_ORIGIN_SAAS_DEFAULT = "https://inspector.mstar.page";

/**
 * A valid public origin is a canonical `https://` origin: no path, query,
 * fragment, userinfo or trailing slash. `URL.origin` round-trips exactly only
 * for that canonical form, so one comparison rejects every other shape.
 */
export function isValidPublicOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > 2048) return false;
  if (!value.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.origin === value;
}

/**
 * Parse a stored `dashboard.public_origin` value. An absent row (`undefined`)
 * answers the deployment-mode default (saas origin, self-hosted none); a stored
 * empty string is the explicit "disabled" marker and answers null in both
 * modes; any other unreadable value fails safe to null.
 */
export function parsePublicOrigin(value: unknown, mode: DeploymentMode): string | null {
  if (value === undefined) return mode === "saas" ? PUBLIC_ORIGIN_SAAS_DEFAULT : null;
  if (value === null || value === "") return null;
  return isValidPublicOrigin(value) ? value : null;
}

/** The public origin in ONE `review_runtime_settings` read. */
export async function readPublicOrigin(
  db: DashboardD1,
  mode: DeploymentMode,
): Promise<string | null> {
  try {
    const row = await db
      .prepare(`SELECT value FROM review_runtime_settings WHERE key = ?1`)
      .bind(PUBLIC_ORIGIN_KEY)
      .first<RuntimeSettingRow>();
    return parsePublicOrigin(row === null ? undefined : row.value, mode);
  } catch {
    return parsePublicOrigin(undefined, mode);
  }
}

const PUBLIC_ORIGIN_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, 'runtime.public_origin.set', 'runtime', ?3,
          json_object('before', (SELECT value FROM review_runtime_settings WHERE key = ?5),
                      'after', ?4),
          ?6)`;

/**
 * Persist the public origin. `null` explicitly disables it (stored as the empty
 * string so it differs from an absent row); any other value must be a canonical
 * `https://` origin, or the write refuses with `invalid_value` and touches
 * nothing. The setting and its audit row share one batch.
 */
export async function setPublicOrigin(
  db: DashboardD1,
  value: string | null,
  actor: string,
  now: string,
): Promise<string | null> {
  if (value !== null && !isValidPublicOrigin(value)) {
    throw new RuntimeConfigError(
      "invalid_value",
      "public origin must be an https:// origin without a path, query, fragment or trailing slash",
    );
  }
  const stored = value ?? "";
  await db.batch([
    db
      .prepare(PUBLIC_ORIGIN_AUDIT_SQL)
      .bind(crypto.randomUUID(), actor, PUBLIC_ORIGIN_KEY, value, PUBLIC_ORIGIN_KEY, now),
    db.prepare(SYSTEM_UPSERT_SQL).bind(PUBLIC_ORIGIN_KEY, stored, now, actor),
  ]);
  return value;
}
