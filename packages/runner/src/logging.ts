/**
 * why: Structured runner diagnostics live on stderr; stdout stays the result
 * carrier. The paid exec carries the attempt id in `MSTAR_ATTEMPT_ID`, so
 * stamping every structured line with `attempt_id` lets Cloudflare container
 * logs join the attempt's D1 rows. A direct CLI caller has no such env and
 * keeps the previous line shape (no key), so both shapes stay valid.
 */

/** The attempt this process runs for, when the paid exec supplied one. */
export function attemptIdFromEnv(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = env.MSTAR_ATTEMPT_ID?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** One structured stderr line, `attempt_id` last when the exec supplies it. */
export function runnerEventLine(
  event: Record<string, unknown>,
  env?: Record<string, string | undefined>,
): string {
  const attemptId = attemptIdFromEnv(env);
  return JSON.stringify(attemptId === undefined ? event : { ...event, attempt_id: attemptId });
}

/** Emit one structured event to stderr (the diagnostics channel). */
export function logRunnerEvent(
  event: Record<string, unknown>,
  env?: Record<string, string | undefined>,
): void {
  console.error(runnerEventLine(event, env));
}
