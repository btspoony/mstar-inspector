/**
 * The one Worker log sink helper: Cloudflare Workers Logs indexes a logged
 * object's fields, so every call emits the object itself, never a JSON string.
 *
 * Diagnostic only: a failing sink must never change a review outcome.
 */
export type WorkerLogLevel = "info" | "warn" | "error";

/**
 * Emit one structured object to the Worker log sink. Diagnostic only: a failing
 * sink never escapes into a decision path. Workers Logs indexes an object's
 * fields and documents `console.log` as its level-info method.
 */
export function writeWorkerLog(
  level: WorkerLogLevel,
  fields: Record<string, unknown>,
  msg?: string,
): void {
  const record = msg === undefined ? fields : { ...fields, msg };
  try {
    if (level === "error") console.error(record);
    else if (level === "warn") console.warn(record);
    else console.log(record);
  } catch {
  }
}
