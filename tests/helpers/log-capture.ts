/**
 * Worker log captures for tests. The sinks now emit one structured object per
 * call; older captures may still hold the legacy JSON string. Tests read
 * fields, never a raw console argument.
 */

/** Fields of one captured log argument (structured object, or a legacy JSON string). */
export function logFields(argument: unknown): Record<string, unknown> {
  if (typeof argument !== "string") return argument as Record<string, unknown>;
  try {
    return JSON.parse(argument) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** A captured log argument as a line for substring assertions (objects are serialized). */
export function logLine(argument: unknown): string {
  return typeof argument === "string" ? argument : JSON.stringify(argument);
}
