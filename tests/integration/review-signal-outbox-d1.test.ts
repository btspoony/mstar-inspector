/**
 * The review signal outbox on a REAL local D1 (Miniflare/workerd), not
 * bun:sqlite: this is the proof of record for architecture §4.3 / A-1.
 *
 * The triggers run inside the statement that settles a review, so D1 must
 * accept the whole body — scalar subqueries over `review_failures`,
 * `json_extract` on `payload_json`, `instr`, `julianday` arithmetic, and an
 * insert into another table — and it must not raise for any row the real
 * writers produce. `openBillingDb` is the suite's existing "fresh Miniflare D1
 * migrated by the real chain" fixture; applying the chain also proves migration
 * `0167` is accepted by D1, trigger bodies included.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { openBillingDb } from "./peer-server";

const OWNER = "Acme";
const REPO = "Widgets";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const CREATED_MS = 1_760_000_000_000;
const SETTLED_MS = CREATED_MS + 43_000;

const PAYLOAD = JSON.stringify({
  installation_id: 123,
  owner: OWNER,
  repo: REPO,
  pr_number: 7,
  head_sha: HEAD,
  action: "created",
  triggered_by: "pull_request",
  botRef: { appId: "app", botId: "bot" },
  targetId: "target",
});

type OutboxRow = {
  event_id: string;
  kind: string;
  cause: string | null;
  stage: string | null;
  app_version: string;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  occurred_ms: number;
  recorded_ms: number;
  settlement: string;
  origin: string;
  state: string;
  created_ms: number;
};

let disposeDb: (() => Promise<void>) | null = null;

afterEach(async () => {
  await disposeDb?.();
  disposeDb = null;
});

async function migratedDb(): Promise<D1Database> {
  const opened = await openBillingDb();
  await disposeDb?.();
  disposeDb = opened.dispose;
  return opened.db;
}

async function outbox(db: D1Database): Promise<OutboxRow[]> {
  const { results } = await db.prepare("SELECT * FROM review_signal_outbox ORDER BY event_id").all<OutboxRow>();
  return results;
}

/** One handoff row, as `reserveAttemptHandoff` writes it. */
async function reserve(
  db: D1Database,
  attemptId: string,
  options: { payload?: string; appVersion?: string | null } = {},
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO review_attempt_handoffs
         (delivery_key, attempt_id, payload_json, state, deadline_ms, enqueued_ms, created_ms, updated_ms, app_version)
       VALUES (?, ?, ?, 'owed', ?, ?, ?, ?, ?)`,
    )
    .bind(
      `delivery-${attemptId}`,
      attemptId,
      options.payload ?? PAYLOAD,
      CREATED_MS + 3_600_000,
      CREATED_MS,
      CREATED_MS,
      CREATED_MS,
      options.appVersion === undefined ? "1.5.1" : options.appVersion,
    )
    .run();
}

/** One `review_failures` row, as `settlementRecordInsertStatement` writes it. */
async function failureRecord(
  db: D1Database,
  id: string,
  options: { trackId?: string; stage?: string; code?: string | null; headSha?: string } = {},
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO review_failures
         (id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, app_version)
       VALUES (?, 123, ?, ?, 7, ?, ?, 'detail', ?, ?, '1.5.1')`,
    )
    .bind(
      id,
      OWNER,
      REPO,
      options.headSha ?? HEAD,
      options.stage ?? "runner",
      options.code === undefined ? "review.container.lost_after_claim" : options.code,
      options.trackId ?? id,
    )
    .run();
}

function settle(
  db: D1Database,
  attemptId: string,
  effects: string[],
  settledMs: number = SETTLED_MS,
): Promise<unknown> {
  return db
    .prepare(
      `UPDATE review_attempt_handoffs SET settled_effects = ?, settled_ms = ?, updated_ms = ?
        WHERE attempt_id = ? AND settled_ms IS NULL AND settlement_dead_letter IS NULL`,
    )
    .bind(JSON.stringify(effects), settledMs, settledMs, attemptId)
    .run();
}

describe("review signal outbox on D1", () => {
  test("the real migration chain applies and registers the three triggers", async () => {
    const db = await migratedDb();
    const { results } = await db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'review_signal_on_%' ORDER BY name`,
      )
      .all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual([
      "review_signal_on_attempt_settled",
      "review_signal_on_settlement_dead_letter",
      "review_signal_on_unowned_failure",
    ]);
  });

  test("a terminal failure settlement writes one self-contained row", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-1");
    await failureRecord(db, "attempt-1");

    await settle(db, "attempt-1", ["failure-row"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: "attempt-1",
      kind: "failure",
      cause: "review.container.lost_after_claim",
      stage: "runner",
      app_version: "1.5.1",
      owner: "acme",
      repo: "widgets",
      pr_number: 7,
      head_sha: HEAD,
      occurred_ms: CREATED_MS,
      recorded_ms: SETTLED_MS,
      settlement: "settled",
      origin: "live",
      state: "pending",
      attempts: 0,
      next_attempt_ms: SETTLED_MS,
      created_ms: SETTLED_MS,
      sent_ms: null,
      last_error: null,
    });
  });

  test("a terminal success is one row with no cause and no head; a skip writes nothing", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-ok", { payload: JSON.stringify({ ...JSON.parse(PAYLOAD), head_sha: null }) });
    await reserve(db, "attempt-skip");

    await settle(db, "attempt-ok", ["publication"]);
    await settle(db, "attempt-skip", ["skip"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event_id: "attempt-ok",
      kind: "success",
      cause: null,
      stage: null,
      head_sha: "",
      settlement: "settled",
    });
  });

  test("the settlement dead letter and the unowned failure row are two distinct shapes", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-dead", { appVersion: null });
    await failureRecord(db, "attempt-dead");
    await failureRecord(db, "paused:comment:target:41", {
      trackId: `acme/widgets#7@${HEAD}`,
      stage: "pipeline",
      code: "review.paused.platform",
      headSha: "",
    });

    await db
      .prepare(
        `UPDATE review_attempt_handoffs SET settlement_dead_letter = 'claim-stamp-unowned', updated_ms = ?
          WHERE attempt_id = 'attempt-dead'`,
      )
      .bind(CREATED_MS)
      .run();

    const written = await outbox(db);
    expect(written.map((row) => [row.event_id, row.settlement, row.app_version, row.cause])).toEqual([
      ["attempt-dead", "dead-lettered", "unknown", "review.container.lost_after_claim"],
      ["rf:paused:comment:target:41", "unowned", "1.5.1", "review.paused.platform"],
    ]);
  });

  test("an attempt-owned failure row and a maintenance_deferred row write no unowned signal", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-owned");

    // The settlement record, its `<attemptId>:recheck` sub-row, and a deferred row.
    await failureRecord(db, "attempt-owned");
    await failureRecord(db, "attempt-owned:recheck", { trackId: "attempt-owned", stage: "recheck" });
    await failureRecord(db, "deferred:comment:target:42", { stage: "maintenance_deferred" });

    expect(await outbox(db)).toEqual([]);
  });

  test("a payload with no owner/repo/pr_number writes a refused-by-sender row instead of failing", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-malformed", { payload: "{}" });

    await settle(db, "attempt-malformed", ["failure-row"]);

    const written = await outbox(db);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ owner: "", repo: "", pr_number: 0, head_sha: "", cause: null });
  });

  test("the triggers run inside a D1 batch: record + mark settle in one step", async () => {
    const db = await migratedDb();
    await reserve(db, "attempt-batch");

    const settled = await db.batch([
      db
        .prepare(
          `INSERT INTO review_failures
             (id, installation_id, owner, repo, pr_number, head_sha, stage, error, error_code, track_id, app_version)
           VALUES ('attempt-batch', 123, ?, ?, 7, ?, 'pipeline', 'detail', 'review.output.invalid', 'attempt-batch', '1.5.1')`,
        )
        .bind(OWNER, REPO, HEAD),
      db
        .prepare(
          `UPDATE review_attempt_handoffs SET settled_effects = '["failure-row"]', settled_ms = ?, updated_ms = ?
            WHERE attempt_id = 'attempt-batch' AND settled_ms IS NULL`,
        )
        .bind(SETTLED_MS, SETTLED_MS),
    ]);

    // D1's `meta.changes` counts the trigger's insert too, so it is 2 for this
    // mark, never 1 — the durable evidence is the row, not the count.
    expect(settled[1]?.meta.changes).toBeGreaterThanOrEqual(1);
    expect((await outbox(db))[0]).toMatchObject({ event_id: "attempt-batch", cause: "review.output.invalid" });
  });
});
