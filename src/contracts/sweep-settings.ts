export const SWEEP_FIELDS = [
  "failureThreshold",
  "windowHours",
  "webhookTimeoutMs",
  "retentionDays",
  "retentionCap",
  "inviteLapseCap",
  "pullRequestRetentionDays",
  "pullRequestRetentionCap",
  "inflightPruneCap",
  "attemptLogRetentionDays",
  "gateSecretsRetentionCap",
] as const;

export type SweepField = (typeof SWEEP_FIELDS)[number];
export type SweepValues = Record<SweepField, number>;
export type SweepLimits = Record<SweepField, { min: number; max: number }>;

/**
 * The sweep settings read: effective values, their bounds, and the fields whose
 * stored row is invalid. `invalid` is empty when the read itself failed, so a
 * degraded answer with no named field means nothing could be read.
 */
export type SweepConfig = {
  values: SweepValues;
  limits: SweepLimits;
  degraded: boolean;
  invalid: SweepField[];
};
