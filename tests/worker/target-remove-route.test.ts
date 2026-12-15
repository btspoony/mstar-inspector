import { describe, expect, mock, test, type Mock } from "bun:test";
import { Webhooks } from "@octokit/webhooks";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import {
  createMigratedTestD1,
  seedDefaultMemberships,
  seedTarget,
  syncReviewBotColumn,
  syncSplitPair,
  type TestD1,
} from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import type { Env } from "../../src/worker/env";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";

const SESSION_SECRET = ["test", "remove", "session", "secret", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const APP_ID = 9401;
const INSTALLATION = 9001;
const REPO_ID = 555001;
const OTHER_WS = "ws-foreign";
const WEBHOOK_SECRET = "test-webhook";

type Sent = { send: Mock<(message: ReviewJobPayload) => Promise<void>>; payloads: ReviewJobPayload[] };

function makeEnv(db: TestD1, options: { beforeRemoveBatch?: () => void } = {}): { env: Env; sent: Sent } {
  const payloads: ReviewJobPayload[] = [];
  const send = mock(async (message: ReviewJobPayload) => {
    payloads.push(message);
  });
  const hook = options.beforeRemoveBatch;
  const wrappedDb = hook === undefined
    ? db
    : {
        raw: db.raw,
        prepare: (query: string) => {
          // The detach UPDATE is prepared only after the route's live-target
          // lookup; fire the concurrent writer before the batch can run it.
          if (query.includes("UPDATE review_targets SET deleted_at")) hook();
          return db.prepare(query);
        },
        batch: db.batch.bind(db),
      } as unknown as TestD1;
  const env = {
    REVIEW_QUEUE: { send } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: wrappedDb,
  } as unknown as Env;
  return { env, sent: { send, payloads } };
}

async function sessionHeaders(login: string): Promise<Record<string, string>> {
  return {
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
    Accept: "application/json",
  };
}

function post(path: string, login: string, env: Env): Promise<Response> {
  return sessionHeaders(login).then((headers) =>
    worker.fetch(
      new Request(`https://worker.local${path}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: "{}",
      }),
      env,
    ),
  );
}

type World = {
  db: TestD1;
  env: Env;
  sent: Sent;
  appId: string;
  targetId: string;
  foreignTargetId: string;
  malloryUserId: string;
};

async function world(
  options: { beforeRemoveBatch?: (w: { db: TestD1; appId: string; targetId: string; malloryUserId: string }) => void } = {},
): Promise<World> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "mallory", role: "member" });
  await createUser(db, { login: "trudy", role: "member" });
  seedDefaultMemberships(db, { mallory: "owner", trudy: "member" });
  const malloryRow = db.raw.query("SELECT id FROM users WHERE github_login = 'mallory'").get() as { id: string };
  const malloryUserId = malloryRow.id;
  const appId = crypto.randomUUID();
  const box = createSecretbox(TEST_KEY);
  await createReviewBotsStore(db).createApp({
    id: appId,
    githubSlug: "repo-bot",
    githubAppId: APP_ID,
    name: "repo-bot",
    privateKeyEnc: await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${appId}`),
    webhookSecretEnc: await box.encryptSecret(WEBHOOK_SECRET, `github_apps.webhook_secret_enc:${appId}`),
    createdBy: malloryUserId,
    workspaceId: "default",
    maxApps: null,
  });
  syncSplitPair(db);
  await createReviewBotsStore(db).upsertInstallation({
    appId,
    installationId: INSTALLATION,
    accountLogin: "org-9001",
    authoritative: true,
  });
  db.raw
    .prepare(
      "INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, 'default', datetime('now'))",
    )
    .run(appId, INSTALLATION);
  const targetId = seedTarget(db, appId, {
    workspaceId: "default",
    repoId: REPO_ID,
    repoOwner: "acme",
    repoName: "api",
  });
  db.raw
    .prepare(
      "UPDATE review_targets SET review_enabled = 1, review_drafts = 1, review_trigger_mode = 'every_push' WHERE id = ?",
    )
    .run(targetId);
  // A pre-existing legacy claim row: kept for rollback only, preserved by every
  // route, and it grants no admission.
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES (?, ?, ?, 'default', 'acme', 'api', ?, datetime('now'))`,
    )
    .run(appId, INSTALLATION, REPO_ID, malloryUserId);
  // One historical review the detach must keep attached to the target.
  db.raw
    .prepare(
      `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, app_id, target_id)
       VALUES ('rev-1', ?, 'acme', 'api', 7, 'sha-1', datetime('now'), 'pass', ?, ?)`,
    )
    .run(INSTALLATION, appId, targetId);
  syncReviewBotColumn(db);
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, ?, datetime('now'))")
    .run(OTHER_WS, OTHER_WS, OTHER_WS, malloryUserId);
  db.raw
    .prepare(
      `INSERT INTO github_apps (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
                                created_by, status, scope, created_at, updated_at)
       VALUES ('bot-foreign', 'foreign-bot', 9402, 'foreign-bot', 'enc', 'enc', ?, 'active', 'owned', datetime('now'), datetime('now'))`,
    )
    .run(malloryUserId);
  db.raw
    .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES ('bot-foreign', ?)")
    .run(OTHER_WS);
  const foreignTargetId = seedTarget(db, "bot-foreign", {
    workspaceId: OTHER_WS,
    repoId: 777001,
    repoOwner: "foreign",
    repoName: "repo",
  });
  db.raw
    .prepare(
      "INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at) VALUES ('review.route.workflow', 'on', datetime('now'))",
    )
    .run();
  const onRemoveBatch = options.beforeRemoveBatch;
  const { env, sent } = makeEnv(db, {
    beforeRemoveBatch:
      onRemoveBatch === undefined ? undefined : () => onRemoveBatch({ db, appId, targetId, malloryUserId }),
  });
  return { db, env, sent, appId, targetId, foreignTargetId, malloryUserId };
}

const removePath = (targetId: string) => `/dashboard/default/api/targets/${targetId}/remove`;

const targetRow = (db: TestD1, targetId: string) => {
  const row = db.raw.query("SELECT * FROM review_targets WHERE id = ?").get(targetId) as {
    deleted_at: string | null;
  };
  return row;
};

/** The legacy claim table stays runtime-unused: no route writes or deletes its rows. */
const claimCount = (db: TestD1, appId: string) => {
  const row = db.raw.query("SELECT COUNT(*) AS n FROM installation_repo_claims WHERE app_id = ?").get(appId) as {
    n: number;
  };
  return row.n;
};

const reviewCount = (db: TestD1, targetId: string) => {
  const row = db.raw.query("SELECT COUNT(*) AS n FROM reviews WHERE target_id = ?").get(targetId) as { n: number };
  return row.n;
};

const installationFactCount = (db: TestD1, appId: string) => {
  const row = db.raw
    .query("SELECT COUNT(*) AS n FROM workspace_installations WHERE app_id = ? AND workspace_id = 'default'")
    .get(appId) as { n: number };
  return row.n;
};

async function signAndDeliver(env: Env, appId: string): Promise<Response> {
  const body = JSON.stringify({
    action: "opened",
    number: 42,
    installation: { id: INSTALLATION },
    pull_request: { number: 42, state: "open", head: { sha: "abc123" }, user: { login: "alice" } },
    repository: { id: REPO_ID, name: "api", owner: { login: "acme" } },
  });
  const signature = await new Webhooks({ secret: WEBHOOK_SECRET }).sign(body);
  return worker.fetch(
    new Request(`https://worker.local/webhook/default/${appId}`, {
      method: "POST",
      headers: { "x-hub-signature-256": signature, "x-github-event": "pull_request" },
      body,
    }),
    env,
  );
}

describe("POST /dashboard/:workspaceRef/api/targets/:targetId/remove", () => {
  test("a manager detaches the target: installation fact and history retained", async () => {
    const w = await world();

    const res = await post(removePath(w.targetId), "mallory", w.env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(targetRow(w.db, w.targetId).deleted_at).not.toBeNull();
    // The legacy claim row survives untouched; detach writes no claim row.
    expect(claimCount(w.db, w.appId)).toBe(1);
    // The installation fact stays: detach is not an uninstall.
    expect(installationFactCount(w.db, w.appId)).toBe(1);
    // History keeps its target_id.
    expect(reviewCount(w.db, w.targetId)).toBe(1);
  });

  test("a repeat remove of the already-removed target answers 404", async () => {
    const w = await world();
    expect((await post(removePath(w.targetId), "mallory", w.env)).status).toBe(200);

    const res = await post(removePath(w.targetId), "mallory", w.env);

    expect(res.status).toBe(404);
  });

  test("a member is refused with 403 and the refusal writes nothing", async () => {
    const w = await world();

    const res = await post(removePath(w.targetId), "trudy", w.env);

    expect(res.status).toBe(403);
    expect(targetRow(w.db, w.targetId).deleted_at).toBeNull();
    expect(claimCount(w.db, w.appId)).toBe(1);
  });

  test("another workspace's target answers 404 with zero writes", async () => {
    const w = await world();

    const res = await post(removePath(w.foreignTargetId), "mallory", w.env);

    expect(res.status).toBe(404);
    expect(targetRow(w.db, w.foreignTargetId).deleted_at).toBeNull();
  });

  test("a removed target admits no new delivery: the same webhook enqueues before detach and nothing after", async () => {
    const w = await world();

    const before = await signAndDeliver(w.env, w.appId);
    expect(before.status).toBe(200);
    expect(w.sent.payloads).toHaveLength(1);
    expect(w.sent.payloads[0]!.targetId).toBe(w.targetId);

    expect((await post(removePath(w.targetId), "mallory", w.env)).status).toBe(200);

    const after = await signAndDeliver(w.env, w.appId);
    expect(after.status).toBe(200);
    expect(w.sent.payloads).toHaveLength(1);
    const delivery = w.db.raw
      .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(w.appId) as { outcome: string };
    expect(delivery.outcome).toBe("ignored");
  });

  test("a stale detach cannot delete a target revived within the same second after its lookup", async () => {
    let interleaved = false;
    let revivedUpdatedAt = "";
    const w = await world({
      beforeRemoveBatch: ({ db, targetId }) => {
        // This request already passed the route's live-target lookup. Now the
        // first request's detach lands and a re-add revives the SAME target id
        // inside the same wall-clock second, before this stale batch runs.
        interleaved = true;
        db.raw
          .prepare("UPDATE review_targets SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
          .run(targetId);
        db.raw
          .prepare(
            "UPDATE review_targets SET deleted_at = NULL, updated_at = strftime('%Y-%m-%d %H:%M:%f','now') WHERE id = ?",
          )
          .run(targetId);
        revivedUpdatedAt = (
          db.raw.query("SELECT updated_at FROM review_targets WHERE id = ?").get(targetId) as { updated_at: string }
        ).updated_at;
      },
    });
    // The stale lookup stamp is the second-precision wall clock: the revival
    // above lands inside that same second and must still supersede it.
    w.db.raw.prepare("UPDATE review_targets SET updated_at = datetime('now') WHERE id = ?").run(w.targetId);
    const staleStamp = (
      w.db.raw.query("SELECT updated_at FROM review_targets WHERE id = ?").get(w.targetId) as { updated_at: string }
    ).updated_at;

    const stale = await post(removePath(w.targetId), "mallory", w.env);

    expect(interleaved).toBe(true);
    expect(staleStamp).not.toMatch(/\.\d{3}$/);
    expect(revivedUpdatedAt).toMatch(/\.\d{3}$/);
    expect(revivedUpdatedAt).not.toBe(staleStamp);
    expect(stale.status).toBe(404);
    // The revived row stays live: a stale detach never deletes the new state.
    expect(targetRow(w.db, w.targetId).deleted_at).toBeNull();
    expect(claimCount(w.db, w.appId)).toBe(1);
    expect(installationFactCount(w.db, w.appId)).toBe(1);
  });

  test("a demotion landing between the route check and the batch refuses 403 with zero writes", async () => {
    const w = await world({
      beforeRemoveBatch: ({ db, malloryUserId }) => {
        db.raw
          .prepare("UPDATE workspace_members SET role = 'member' WHERE workspace_id = 'default' AND user_id = ?")
          .run(malloryUserId);
      },
    });

    const res = await post(removePath(w.targetId), "mallory", w.env);

    expect(res.status).toBe(403);
    expect(targetRow(w.db, w.targetId).deleted_at).toBeNull();
    expect(claimCount(w.db, w.appId)).toBe(1);
  });

  test("re-adding after detach revives the same target id with its history", async () => {
    const w = await world();
    expect((await post(removePath(w.targetId), "mallory", w.env)).status).toBe(200);

    // The full re-add walks GitHub authorization again; the store half proves
    // the detach/revive contract: the newest removed row comes back live,
    // keeping its id and its history.
    const outcome = await createTargetsStore(w.db).create({
      workspaceId: "default",
      botId: w.appId,
      repoId: REPO_ID,
      repoOwner: "acme",
      repoName: "api",
      createdBy: w.malloryUserId,
      installationId: INSTALLATION,
      mode: "self-hosted",
    });

    expect(outcome.outcome).toBe("created");
    if (outcome.outcome !== "created") throw new Error("unreachable: outcome narrowed above");
    expect(outcome.target.id).toBe(w.targetId);
    expect(outcome.target.deleted_at).toBeNull();
    expect(reviewCount(w.db, w.targetId)).toBe(1);
    // The revival write stamp carries milliseconds, so a detach+revival in the
    // same second cannot collide with a stale lookup stamp.
    const revived = w.db.raw.query("SELECT updated_at FROM review_targets WHERE id = ?").get(w.targetId) as {
      updated_at: string;
    };
    expect(revived.updated_at).toMatch(/\.\d{3}$/);
  });
});
