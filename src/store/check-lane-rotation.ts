import type { D1Like } from "./types";

/** The two lanes a rotating M7 pass can serve first (see 0144). */
export type CheckLane = "ordinary" | "owed";

/**
 * The lane served first by the previous rotating pass, or null when no
 * rotation has happened yet (the next rotating pass serves ordinary first).
 */
export async function readCheckLaneRotation(db: D1Like): Promise<CheckLane | null> {
  const row = await db
    .prepare(`SELECT last_lane FROM check_lane_rotation WHERE id = 1`)
    .first<{ last_lane: string }>();
  if (row === null) return null;
  return row.last_lane === "ordinary" || row.last_lane === "owed" ? row.last_lane : null;
}

/** Record which lane a rotating pass served first, so the next pass flips. */
export async function writeCheckLaneRotation(db: D1Like, lane: CheckLane): Promise<void> {
  await db
    .prepare(
      `INSERT INTO check_lane_rotation (id, last_lane) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET last_lane = excluded.last_lane`,
    )
    .bind(lane)
    .run();
}
