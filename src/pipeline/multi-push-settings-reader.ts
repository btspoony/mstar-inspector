import {
  readWorkspaceMultiPush,
  type DegradedReason,
  type MultiPushSettingsRead,
  type MultiPushStrategy,
} from "../dashboard/runtime-config-store";
import type { DashboardD1 } from "../dashboard/users";

/** The store's degraded cause, re-exported for the consumer's log schema. */
export type { DegradedReason, MultiPushSettingsRead, MultiPushStrategy };

/** The one warn payload this reader emits. */
export type MultiPushSettingsLogFields = {
  event: "review_multi_push_degraded";
  workspace_id: string;
  strategy: MultiPushStrategy;
  debounce_ms: number;
  degraded_reason?: DegradedReason;
};

/** Warn-only view of the consumer's log channel; the fields are this module's payload (see the header). */
export type MultiPushSettingsLog = {
  warn: (fields: MultiPushSettingsLogFields, msg?: string) => void;
};

/**
 * The workspace's multi-push policy: ONE row read, no cache. A read failure or
 * an untrusted stored value answers the documented defaults with
 * `degraded: true`, never throws, and logs one structured warn; an absent
 * column answers its default silently.
 */
export async function readMultiPushSettings(
  db: DashboardD1,
  workspaceId: string,
  log: MultiPushSettingsLog,
): Promise<MultiPushSettingsRead> {
  const settings = await readWorkspaceMultiPush(db, workspaceId);
  if (settings.degraded) {
    log.warn(
      {
        event: "review_multi_push_degraded",
        workspace_id: workspaceId,
        strategy: settings.strategy,
        debounce_ms: settings.debounceMs,
        degraded_reason: settings.reason,
      },
      "multi-push settings read degraded — using the documented defaults",
    );
  }
  return settings;
}
