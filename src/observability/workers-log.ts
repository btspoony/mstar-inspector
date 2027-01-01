/**
 * The one Worker log sink helper: Cloudflare Workers Logs indexes a logged
 * object's fields, so every call emits the object itself, never a JSON string.
 *
 * Diagnostic only: a failing sink must never change a review outcome.
 */
export type WorkerLogLevel = "info" | "warn" | "error";

export function writeWorkerLog(
  level: WorkerLogLevel,
  fields: Record<string, unknown>,
  msg?: string,
): void {
  const record = msg === undefined ? fields : { ...fields, msg };
  try {
    // `console.log` is the level-info method Workers Logs documents; `info`
    // and `log` land in the same dataset level.
    if (level === "error") console.error(record);
    else if (level === "warn") console.warn(record);
    else console.log(record);
  } catch {
    // Never let a diagnostic sink failure escape into a decision path.
  }
}
