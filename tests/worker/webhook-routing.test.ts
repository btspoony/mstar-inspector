
import { describe, expect, mock, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { Webhooks } from "@octokit/webhooks";
import worker, { refusalSkipSettlement, settleRefusedAfterAttach } from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { WEBHOOK_BODY_LIMIT } from "../../src/worker/webhooks";
import {
  ENTITLEMENT_UNREADABLE_SKIP_REASON,
  QUOTA_PLAN_SKIP_REASON,
  QUOTA_STAGE,
  SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON,
  SHARED_BOT_ACCOUNT_TOO_NEW_SKIP_REASON,
  SHARED_BOT_ENTITLEMENT_SKIP_REASON,
  SHARED_BOT_ENTITLEMENT_STAGE,
  SHARED_BOT_PLATFORM_DISABLED_SKIP_REASON,
} from "../../src/contracts/failure-stages";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import { quotaMonth } from "../../src/store/quota-store";
import {
  CHECK_SUMMARIES,
  attachCheckAtAcceptance,
  createChecksAdapter,
  type ChecksCreateParams,
  type ChecksOctokit,
  type ChecksUpdateParams,
} from "../../src/pipeline/checks";
import { CHECK_ATTACH_GRACE_MS, CHECK_NAME } from "../../src/store/review-checks";
import { reconcileReviewChecks } from "../../src/worker/check-reconcile";
import type { ReviewTargetRow } from "../../src/dashboard/targets-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createUser } from "../../src/dashboard/users";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { seedDefaultMemberships, syncSplitPair, seedBot, seedTarget, createMigratedTestD1, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { IDEM_DONE, idemKey } from "../../src/contracts/idem";
import { deliveryKeyOf, readAttemptHandoff, reserveAttemptHandoff } from "../../src/store/review-route-store";
import { readDeliveryEvents } from "../../src/store/attempt-log-store";
import { reconcileReviewRoute } from "../../src/pipeline/route-reconcile";
import { createConsumerHarness, loadConsumer } from "../helpers/consumer-harness";
import { createSeededTestD1, SHA, TEST_APP_ID } from "../helpers/consumer-fixtures";
import { logFields, logLine } from "../helpers/log-capture";

const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const SESSION_SECRET = ["test", "webhook", "session", "secret", "32-by"].join("-");

type TargetSeed = {
  repoId?: number | null;
  repoOwner?: string;
  repoName?: string;
  mode?: "open" | "every_push" | "manual";
  reviewEnabled?: 0 | 1;
  reviewDrafts?: 0 | 1;
};

const FIXTURE_REPO = { owner: "test-owner", name: "test-repo" };

type SeedOptions = {
  slug: string;
  secret: string;
  githubAppId?: number;
  wrongAad?: boolean;
  githubSlug?: string | null;
  scope?: "owned" | "shared";
  targets?: TargetSeed[];
};

async function seedApp(
  db: TestD1,
  opts: SeedOptions,
): Promise<{ id: string; slug: string; targetId: string; targetIds: string[] }> {
  const id = opts.slug;
  const box = createSecretbox(TEST_KEY);
  const aad = opts.wrongAad ? `github_apps.webhook_secret_enc:not-this-row` : `github_apps.webhook_secret_enc:${id}`;
  const webhookSecretEnc = await box.encryptSecret(opts.secret, aad);
  const privateKeyEnc = await box.encryptSecret("test-pem", `github_apps.private_key_enc:${id}`);
  const appCount = (db.raw.query("SELECT COUNT(*) AS n FROM review_bots").get() as { n: number }).n;
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'tester', 'active', ?, NULL, datetime('now'), datetime('now'))`,
    )
    .run(
      id,
      opts.githubSlug === undefined ? opts.slug : opts.githubSlug,
      opts.githubAppId ?? 1000 + appCount,
      opts.slug,
      privateKeyEnc,
      webhookSecretEnc,
      opts.scope ?? "owned",
    );
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  db.raw
    .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, 'default')")
    .run(id);
  // The two scope switches are independent (D31): the App's decides whether its
  // installations bind, the BOT's decides whether its capability and quota are
  // usable by another workspace. The relay reads the bot's, so a fixture that
  // sets only the App's leaves an own bot in a "shared App".
  db.raw.prepare("UPDATE review_bots SET scope = ? WHERE id = ?").run(opts.scope ?? "owned", id);
  const targetIds = (opts.targets ?? [{}]).map((target, index) => {
    const targetId = `target-${id}-${index}`;
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
            review_enabled, review_drafts, review_trigger_mode, created_by, created_at, updated_at)
         VALUES (?, 'default', ?, ?, ?, ?, ?, ?, ?, ?, 'tester', datetime('now'), datetime('now'))`,
      )
      .run(
        targetId,
        id,
        target.repoName ?? FIXTURE_REPO.name,
        target.repoId ?? null,
        target.repoOwner ?? FIXTURE_REPO.owner,
        target.repoName ?? FIXTURE_REPO.name,
        target.reviewEnabled ?? 1,
        target.reviewDrafts ?? 1,
        target.mode ?? "every_push",
      );
    return targetId;
  });
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
       VALUES ('review.route.workflow', 'on', datetime('now'))`,
    )
    .run();
  return { id, slug: opts.slug, targetId: targetIds[0]!, targetIds };
}

/**
 * Mount an EXTERNAL shared bot on `appId`'s chain for `workspaceId`, replacing
 * whatever the fixture put there. The relay reads the BOT's scope and owner, so
 * a shared bot must belong to another workspace and carry `scope = 'shared'` —
 * a fixture that sets only the App's scope leaves an own bot that the D15
 * shortcut admits with no quota read.
 */
async function mountExternalSharedBot(
  db: TestD1,
  appId: string,
  workspaceId: string,
  monthlyRp: number | null = null,
): Promise<string> {
  const botId = `bot-shared-${appId}`;
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('provider', 'provider', 'Provider', datetime('now'))")
    .run();
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO review_bots
         (id, workspace_id, name, description, scope, shared_at, sandbox_image_id,
          multiplier, monthly_rp, deleted_at, created_at, updated_at)
       VALUES (?, 'provider', ?, NULL, 'shared', datetime('now'), 'omp', 10, ?, NULL, datetime('now'), datetime('now'))`,
    )
    .run(botId, botId, monthlyRp);
  db.raw
    .prepare("INSERT OR REPLACE INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))")
    .run(appId, workspaceId);
  db.raw.prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?").run(appId, workspaceId);
  db.raw
    .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)")
    .run(appId, workspaceId, botId);
  return botId;
}

function makeQueue() {
  const sent: ReviewJobPayload[] = [];
  const queue = {
    send: mock(async (message: ReviewJobPayload) => {
      sent.push(message);
    }),
  };
  return { queue, sent };
}

type CoordinatorIntent = { payload: ReviewJobPayload; kind: "push" | "explicit"; receivedAtMs: number };

function makeCoordinator(generation = 7) {
  const pushes: CoordinatorIntent[] = [];
  const ingestPush = mock(async (intent: CoordinatorIntent) => {
    pushes.push(intent);
    return { generation, preempting: false };
  });
  const prClosed = mock(async () => {});
  const stub = { ingestPush, prClosed };
  const namespace = {
    idFromName: (name: string) => name,
    get: () => stub,
  } as never;
  return { namespace, pushes, ingestPush, prClosed };
}

function makeKv() {
  const store = new Map<string, string>();
  return {
    kv: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
    },
    store,
  };
}

type RouteEnv = Env;

function makeEnv(db: TestD1, overrides: Partial<RouteEnv> = {}): RouteEnv {
  const { kv } = makeKv();
  const { queue } = makeQueue();
  return {
    IDEMPOTENCY_KV: kv as never,
    REVIEW_QUEUE: queue as never,
    DB: db as never,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DEPLOYMENT_MODE: "self-hosted",
    ...overrides,
  };
}

async function postWebhook(
  path: string,
  body: string,
  headers: Record<string, string>,
  env: RouteEnv,
  waited?: Promise<unknown>[],
): Promise<Response> {
  const ctx = waited === undefined ? undefined : ({ waitUntil: (promise: Promise<unknown>) => void waited.push(promise) } as never);
  return worker.fetch(new Request(`https://worker.local${path}`, { method: "POST", headers, body }), env, ctx);
}

async function signatureFor(secret: string, body: string): Promise<string> {
  return new Webhooks({ secret }).sign(body);
}

async function sigHeaders(secret: string, body: string, event = "pull_request"): Promise<Record<string, string>> {
  return { "x-hub-signature-256": await signatureFor(secret, body), "x-github-event": event };
}

function setReviewGlobalOff(db: TestD1): void {
  db.raw
    .prepare("INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('review_global', 0, datetime('now'), 'fixture')")
    .run();
}

const installUpsert = (query: string): boolean => query.includes("INSERT INTO github_app_installations");
const flagRead = (query: string): boolean => query.includes("FROM server_flags");

function failingDb(db: TestD1, match: (query: string) => boolean): TestD1 {
  return {
    raw: db.raw,
    batch: db.batch.bind(db),
    prepare(query: string) {
      if (match(query)) {
        throw new Error("d1 unavailable (test injection)");
      }
      return db.prepare(query);
    },
  } as unknown as TestD1;
}

/** A DB whose FIRST matching prepare faults and whose later calls delegate. */
function onceFailingDb(db: TestD1, match: (query: string) => boolean): TestD1 {
  let fired = false;
  return {
    raw: db.raw,
    batch: db.batch.bind(db),
    prepare(query: string) {
      if (!fired && match(query)) {
        fired = true;
        throw new Error("d1 unavailable (one-shot injection)");
      }
      return db.prepare(query);
    },
  } as unknown as TestD1;
}

/** A DB whose replacement-claim UPDATE commits and then loses its reply. */
function replyLostDb(db: TestD1): TestD1 {
  return {
    raw: db.raw,
    batch: db.batch.bind(db),
    prepare(query: string) {
      const statement = db.prepare(query);
      if (!query.includes("UPDATE review_settlement_abandonments SET replacement_attach_delivery_id")) {
        return statement;
      }
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            run: async () => {
              await bound.run();
              throw new Error("d1 reply lost after the replacement committed (test injection)");
            },
          };
        },
      };
    },
  } as unknown as TestD1;
}

function captureWarn(): { warn: ReturnType<typeof mock<(msg: unknown) => void>>; stop: () => void } {
  const warn = mock((_msg: unknown) => {});
  const origWarn = console.warn;
  console.warn = warn;
  return {
    warn,
    stop: () => {
      console.warn = origWarn;
    },
  };
}

const PR_PAYLOAD = {
  action: "opened",
  number: 42,
  installation: { id: 123 },
  pull_request: { number: 42, state: "open", head: { sha: "abc123" }, user: { login: "alice" } },
  repository: { name: "test-repo", owner: { login: "test-owner" } },
};

describe("POST /webhook/:workspaceId/:appId (per-App routing)", () => {
  test("a job is handed to the coordinator, never to the queue", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const coordinator = makeCoordinator(7);
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, PR_COORDINATOR: coordinator.namespace });
    const body = JSON.stringify(PR_PAYLOAD);
    const waited: Promise<unknown>[] = [];

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env, waited);
    await Promise.all(waited);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(queue.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(coordinator.ingestPush).toHaveBeenCalledTimes(1);
    const intent = coordinator.pushes[0]!;
    expect(intent.kind).toBe("push");
    expect(intent.receivedAtMs).toEqual(expect.any(Number));
    expect(intent.payload).toMatchObject({
      installation_id: 123,
      owner: "test-owner",
      repo: "test-repo",
      pr_number: 42,
      head_sha: "abc123",
      triggered_by: "pull_request",
      botRef: { appId: appRow.id, botId: appRow.id },
      targetId: appRow.targetId,
    });

    const events = db.raw
      .query("SELECT data_json FROM review_attempt_events WHERE event = 'webhook_enqueued'")
      .all() as Array<{ data_json: string }>;
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.data_json)).toMatchObject({ coordinator_generation: 7 });
  });

  test("without the binding the queue send is unchanged", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);
    const waited: Promise<unknown>[] = [];

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env, waited);
    await Promise.all(waited);

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ pr_number: 42, head_sha: "abc123", triggered_by: "pull_request" });
    const events = db.raw
      .query("SELECT data_json FROM review_attempt_events WHERE event = 'webhook_enqueued'")
      .all() as Array<{ data_json: string }>;
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.data_json)).not.toHaveProperty("coordinator_generation");
  });

  test("pull_request closed calls prClosed and answers 200", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const coordinator = makeCoordinator();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, PR_COORDINATOR: coordinator.namespace });
    const body = JSON.stringify({
      ...PR_PAYLOAD,
      action: "closed",
      pull_request: { ...PR_PAYLOAD.pull_request, state: "closed" },
    });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(coordinator.prClosed).toHaveBeenCalledTimes(1);
    expect(coordinator.ingestPush).not.toHaveBeenCalled();
    expect(queue.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    const delivery = db.raw
      .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(appRow.id) as { outcome: string };
    expect(delivery.outcome).toBe("ignored");
  });

  test("a prClosed throw is a warn and the delivery still answers 200", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue } = makeQueue();
    const coordinator = makeCoordinator();
    coordinator.prClosed.mockRejectedValueOnce(new Error("coordinator down"));
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, PR_COORDINATOR: coordinator.namespace });
    const body = JSON.stringify({ ...PR_PAYLOAD, action: "closed" });
    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(
      warn.mock.calls.some((call) => logFields(call[0]).event === "coordinator_pr_closed_failed"),
    ).toBe(true);
  });

  test("valid signature with the App's own secret → 200 accepted, enqueued with botRef + targetId", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    const { attachDeliveryId, ...queued } = sent[0]!;
    expect(queued).toEqual({
      installation_id: 123,
      owner: "test-owner",
      repo: "test-repo",
      pr_number: 42,
      head_sha: "abc123",
      action: "opened",
      triggered_by: "pull_request",
      botRef: { appId: appRow.id, botId: appRow.id },
      targetId: appRow.targetId,
    });
    expect(attachDeliveryId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const ledger = db.raw
      .query("SELECT owner, repo, pr_number, state, head_sha FROM pull_requests WHERE app_id = ?")
      .all(appRow.id) as Array<{ owner: string; repo: string; pr_number: number; state: string; head_sha: string | null }>;
    expect(ledger).toEqual([
      { owner: "test-owner", repo: "test-repo", pr_number: 42, state: "open", head_sha: "abc123" },
    ]);
  });

  test("an abandonment read fault answers 503 and sends nothing", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(failingDb(db, (query) => query.includes("FROM review_settlement_abandonments")), {
      REVIEW_QUEUE: queue as never,
    });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  test("saas: a plan without the shared bot skips the delivery — 200, outcome skipped, no send, one entitlement failure", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", scope: "shared" });
    // An external shared bot: the plan gates apply to a bot the workspace does
    // not own, never to its own (D15).
    await mountExternalSharedBot(db, appRow.id, "default");
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);

    const delivery = db.raw
      .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(appRow.id) as { outcome: string };
    expect(delivery.outcome).toBe("skipped");

    const failures = db.raw
      .query("SELECT stage, target_id, error FROM review_failures ORDER BY rowid")
      .all() as Array<{ stage: string; target_id: string; error: string }>;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    expect(failures[0]!.target_id).toBe(appRow.targetId);
    expect(failures[0]!.error).toBe(
      CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON),
    );
  });

  test("saas: a Free age-gated shared bot records the real account-age failure code and message", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", scope: "shared" });
    await mountExternalSharedBot(db, appRow.id, "default");
    await createUser(db, { login: "free-owner", role: "member" });
    db.raw
      .prepare("UPDATE users SET github_created_at = ? WHERE github_login = 'free-owner'")
      .run(new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString());
    seedDefaultMemberships(db, { "free-owner": "owner" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const failure = db.raw
      .query("SELECT stage, error_code, error, message FROM review_failures ORDER BY rowid")
      .get() as { stage: string; error_code: string; error: string; message: string };
    expect(failure.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    expect(failure.error_code).toBe("review.delivery.shared_bot_account_age");
    expect(failure.message).toBe(FAILURE_SUMMARIES["review.delivery.shared_bot_account_age"]);
    expect(failure.message).not.toBe(FAILURE_SUMMARIES["review.delivery.deferred"]);
    expect(failure.error).toBe(
      CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_ACCOUNT_TOO_NEW_SKIP_REASON),
    );
  });

  test("saas: a Free platform-disabled shared bot records the real platform failure code and message", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", scope: "shared" });
    await mountExternalSharedBot(db, appRow.id, "default");
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.free_shared_bot_allowed', '0', datetime('now'), 'fixture')`,
      )
      .run();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const failure = db.raw
      .query("SELECT stage, error_code, error, message FROM review_failures ORDER BY rowid")
      .get() as { stage: string; error_code: string; error: string; message: string };
    expect(failure.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    expect(failure.error_code).toBe("review.delivery.shared_bot_platform_disabled");
    expect(failure.message).toBe(FAILURE_SUMMARIES["review.delivery.shared_bot_platform_disabled"]);
    expect(failure.message).not.toBe(FAILURE_SUMMARIES["review.delivery.deferred"]);
    expect(failure.error).toBe(
      CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_PLATFORM_DISABLED_SKIP_REASON),
    );
  });

  test("saas: a plan downgraded AFTER the target was created enqueues nothing and settles the Check neutral", async () => {
    const db = createMigratedTestD1();
    // The App is a shared one this workspace's chain mounts an EXTERNAL shared
    // bot on, so `pro` is the only thing that admits creation.
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", scope: "shared" });
    const box = createSecretbox(TEST_KEY);
    db.raw
      .prepare("UPDATE github_apps SET private_key_enc = ? WHERE id = ?")
      .run(
        await box.encryptSecret(await testAppPem(), `github_apps.private_key_enc:${appRow.id}`),
        appRow.id,
      );
    const appIdentity = db.raw.query("SELECT github_app_id FROM github_apps WHERE id = ?").get(appRow.id);
    if (appIdentity === null || typeof appIdentity !== "object" || !("github_app_id" in appIdentity)) {
      throw new Error("fixture: the seeded App row is missing its github_app_id");
    }
    const ghAppId = Number(appIdentity.github_app_id);
    await mountExternalSharedBot(db, appRow.id, "default");
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, current_period_end, created_at, updated_at)
         VALUES ('default', 'pro', 'active', '2099-01-01T00:00:00.000Z', datetime('now'), datetime('now'))`,
      )
      .run();
    await createUser(db, { login: "mallory", role: "member" });
    seedDefaultMemberships(db, { mallory: "owner" });
    // A shared App's walk reads the installation through its workspace binding,
    // so the row is written first and bound after.
    await createReviewBotsStore(db).upsertInstallation({
      appId: appRow.id,
      installationId: 123,
      accountLogin: "org-acme",
      authoritative: true,
    });
    db.raw
      .prepare("UPDATE github_app_installations SET bound_workspace_id = 'default' WHERE app_id = ?")
      .run(appRow.id);

    // The target is CREATED THROUGH THE ROUTE while the workspace is entitled,
    // so a regression that blocks an entitled shared-bot creation fails here.
    const TARGET_REPO = { repo_id: 555001, owner: "acme", name: "api" };
    const origFetch = globalThis.fetch;
    let created: Response;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/access_tokens")) {
          return new Response(JSON.stringify({ token: "ghs_walk" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            total_count: 1,
            repositories: [
              { id: TARGET_REPO.repo_id, name: TARGET_REPO.name, owner: { login: TARGET_REPO.owner } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      created = await worker.fetch(
        new Request("https://worker.local/dashboard/default/api/targets", {
          method: "POST",
          headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue("mallory", null, SESSION_SECRET)}`, "Content-Type": "application/json" },
          body: JSON.stringify({ bot_id: appRow.id, repositories: [TARGET_REPO] }),
        }),
        makeEnv(db, {
          DEPLOYMENT_MODE: "saas",
          GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
          GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
          DASHBOARD_SESSION_SECRET: SESSION_SECRET,
        }),
      );
    } finally {
      globalThis.fetch = origFetch;
    }
    const createdText = await created.text();
    expect(created.status).toBe(201);
    const createdBody = JSON.parse(createdText) as {
      created: Array<{ target_id: string; repo_id: number }>;
      duplicates: unknown[];
    };
    expect(createdBody.created.map((row) => row.repo_id)).toEqual([TARGET_REPO.repo_id]);
    expect(createdBody.duplicates).toEqual([]);
    const targetId = createdBody.created[0]!.target_id;

    // The downgrade: the plan the workspace resolves loses the capability. The
    // delivery re-decides, and that re-read is the authoritative one.
    db.raw.prepare("UPDATE plans SET shared_bot_allowed = 0 WHERE id = 'pro'").run();

    // A Checks surface the delivery can actually attach through: the credential
    // mints and the create run echoes the identity the request carried.
    const checksRun = { id: 4242 };
    let delivered: Response;
    const handed: Promise<unknown>[] = [];
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/access_tokens")) {
          return new Response(
            JSON.stringify({
              token: "ghs_deliver",
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write", checks: "write" },
              repository_selection: "selected",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        const sent = JSON.parse(String(init?.body ?? "{}")) as { name?: string; head_sha?: string; external_id?: string };
        return new Response(
          JSON.stringify({
            id: checksRun.id,
            name: sent.name,
            head_sha: sent.head_sha,
            external_id: sent.external_id,
            status: "queued",
            conclusion: null,
            app: { id: ghAppId },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      const body = JSON.stringify({
        ...PR_PAYLOAD,
        pull_request: {
          ...PR_PAYLOAD.pull_request,
          head: { sha: PR_PAYLOAD.pull_request.head.sha },
        },
        repository: { name: TARGET_REPO.name, id: TARGET_REPO.repo_id, owner: { login: TARGET_REPO.owner } },
      });
      const { kv, store } = makeKv();
      const { queue, sent } = makeQueue();
      delivered = await worker.fetch(
        new Request("https://worker.local/webhook/default/app-x", {
          method: "POST",
          headers: {
            "x-hub-signature-256": await signatureFor("secret-x", body),
            "x-github-event": "pull_request",
          },
          body,
        }),
        makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never, DEPLOYMENT_MODE: "saas" }),
        { waitUntil: (promise: Promise<unknown>) => void handed.push(promise) } as never,
      );
      await Promise.all(handed);
      // No job, and the idempotency surface a refusal never reaches.
      expect(sent).toHaveLength(0);
      expect(store.size).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(delivered.status).toBe(200);
    expect(await delivered.text()).toBe("accepted");
    expect(db.raw.query("SELECT COUNT(*) AS n FROM comment_trigger_claims").get()).toEqual({ n: 0 });

    const failures = db.raw
      .query("SELECT stage, target_id, error FROM review_failures ORDER BY rowid")
      .all() as Array<{ stage: string; target_id: string; error: string }>;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    expect(failures[0]!.target_id).toBe(targetId);
    expect(failures[0]!.error).toBe(CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_ENTITLEMENT_SKIP_REASON));

    // The delivery attached the run and froze the neutral intent; the refusal
    // lane owns no adapter, so the settlement itself is the reconciler's.
    const attached = db.raw
      .query("SELECT id, head_sha, external_id, check_run_id, desired, desired_summary FROM review_checks")
      .get() as {
      id: string;
      head_sha: string;
      external_id: string;
      check_run_id: number | null;
      desired: string;
      desired_summary: string | null;
    };
    expect(attached.check_run_id).toBe(checksRun.id);
    expect(attached.desired).toBe("neutral");
    expect(attached.desired_summary).toBe(
      CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_ENTITLEMENT_SKIP_REASON),
    );

    // Settle it through the reconciler on the REAL adapter, stubbing only the
    // Octokit transport: a neutral intent is not a remote conclusion until the
    // completed update lands and the row records the observation.
    const updates: Array<{ conclusion?: string | null; summary?: string | null }> = [];
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          create: async () => {
            throw new Error("the settlement lane must never create a second run");
          },
          get: async () => ({
            data: {
              id: checksRun.id,
              name: CHECK_NAME,
              head_sha: attached.head_sha,
              external_id: attached.external_id,
              status: "in_progress",
              conclusion: null,
              app: { id: ghAppId },
            },
          }),
          update: async (params) => {
            if (!("status" in params) || params.status !== "completed") {
              throw new Error("the settlement lane must only send a terminal update");
            }
            // Guarded above: a terminal update is the only shape this lane sends,
            // and the union carries no common `conclusion` member to narrow by.
            const terminal = params as ChecksUpdateParams;
            updates.push({ conclusion: terminal.conclusion, summary: terminal.output?.summary ?? null });
            return {
              data: {
                id: checksRun.id,
                name: CHECK_NAME,
                head_sha: attached.head_sha,
                external_id: attached.external_id,
                status: "completed",
                conclusion: terminal.conclusion,
                output: { title: terminal.output?.title ?? null, summary: terminal.output?.summary ?? null },
                app: { id: ghAppId },
              },
            };
          },
          listForRef: async () => {
            throw new Error("the settlement lane must never list runs");
          },
        },
      },
    };
    const reconcileAt = Date.now() + CHECK_ATTACH_GRACE_MS + 60_000;
    const summary = await reconcileReviewChecks(
      { DB: db as never, REVIEW_QUEUE: { send: async () => {} } as never },
      {
        now: () => reconcileAt,
        log: { warn: () => {}, info: () => {} },
        credentials: async ({ db: credentialDb }) => ({
          kind: "ok",
          paused: false,
          adapter: createChecksAdapter({
            db: credentialDb,
            nowMs: () => reconcileAt,
            getOctokit: async () => octokit,
          }),
        }),
      },
    );
    expect(summary.completed).toBe(1);
    expect(updates).toEqual([
      {
        conclusion: "neutral",
        summary: CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_ENTITLEMENT_SKIP_REASON),
      },
    ]);

    const settled = db.raw
      .query("SELECT desired, observed, terminal_ms, check_run_id FROM review_checks WHERE id = ?")
      .get(attached.id) as {
      desired: string;
      observed: string;
      terminal_ms: number | null;
      check_run_id: number | null;
    };
    expect(settled.desired).toBe("neutral");
    expect(settled.observed).toBe("neutral");
    expect(settled.terminal_ms).not.toBeNull();
    expect(settled.check_run_id).toBe(checksRun.id);
  });

  test("saas: an UNREADABLE gate is a recorded skip, not a 500 — the failure names the cause", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    // Own-bot deliveries never reach the quota gate (D15), so a gate-fault test
    // must mount an external shared bot AND hold a plan that INCLUDES shared
    // bots — otherwise the capability check refuses first and the unreadable
    // ceiling is never reached.
    await mountExternalSharedBot(db, appRow.id, "default");
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'pro', 'active', datetime('now'), datetime('now'))`,
      )
      .run();
    db.raw.prepare(`DELETE FROM quota_profile_plans WHERE plan_id = 'pro'`).run();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    const failures = db.raw
      .query("SELECT stage, target_id, error FROM review_failures ORDER BY rowid")
      .all() as Array<{ stage: string; target_id: string; error: string }>;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    expect(failures[0]!.target_id).toBe(appRow.targetId);
    expect(failures[0]!.error).toBe(CHECK_SUMMARIES.skippedByDelivery(ENTITLEMENT_UNREADABLE_SKIP_REASON));
    expect(failures[0]!.error).not.toContain("does not include the shared bot");
    const delivery = db.raw
      .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(appRow.id) as { outcome: string };
    expect(delivery.outcome).toBe("skipped");
  });

  test("saas: an empty quota profile table is the same recorded skip, not a 500", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    // Same shape: an external shared bot under a plan that includes one, so the
    // missing profile row is what the gate trips on.
    await mountExternalSharedBot(db, appRow.id, "default");
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'pro', 'active', datetime('now'), datetime('now'))`,
      )
      .run();
    db.raw.prepare("DELETE FROM quota_profile_plans").run();
    db.raw.prepare("DELETE FROM quota_profiles").run();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const failures = db.raw.query("SELECT stage FROM review_failures").all() as Array<{ stage: string }>;
    expect(failures).toEqual([{ stage: SHARED_BOT_ENTITLEMENT_STAGE }]);
    const delivery = db.raw
      .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(appRow.id) as { outcome: string };
    expect(delivery.outcome).toBe("skipped");
  });

  test("saas: a Free workspace's OWN bot is not the shared bot — the delivery enqueues normally", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.targetId).toBe(appRow.targetId);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 0 });
    const delivery = db.raw
      .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(appRow.id) as { outcome: string };
    expect(delivery.outcome).toBe("ok");
  });

  test("the queued head_at is byte-identical to the ledger's head_at (offset normalized)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      ...PR_PAYLOAD,
      action: "synchronize",
      pull_request: { ...PR_PAYLOAD.pull_request, updated_at: "2026-03-01T12:00:00+02:00" },
    });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    const { head_at } = sent[0] as ReviewJobPayload;
    const row = db.raw
      .query("SELECT head_at FROM pull_requests WHERE app_id = ?")
      .get(appRow.id) as { head_at: string | null };
    expect({ queued: head_at, ledger: row.head_at }).toEqual({
      queued: "2026-03-01T10:00:00.000Z",
      ledger: "2026-03-01T10:00:00.000Z",
    });
  });

  test("the Check attaches BEFORE the enqueue, and a refused attach still answers accepted with one warn", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const sent: ReviewJobPayload[] = [];
    let rowsAtSend = -1;
    const queue = {
      send: mock(async (message: ReviewJobPayload) => {
        rowsAtSend = (db.raw.query("SELECT COUNT(*) AS n FROM review_checks").get() as { n: number }).n;
        sent.push(message);
      }),
    };
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
        env,
      );
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(rowsAtSend).toBe(1);
    const logged = warn.mock.calls.map((call) => logLine(call[0])).join("\n");
    expect(logged).toContain("check_attach_failed");

    const rows = db.raw
      .query("SELECT head_sha, holder, lease_until_ms, check_run_id FROM review_checks")
      .all() as Array<{ head_sha: string; holder: string | null; lease_until_ms: number | null; check_run_id: number | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.head_sha).toBe("abc123");
    expect(rows[0]!.holder).toBeNull();
    expect(rows[0]!.lease_until_ms).toBeNull();
    expect(rows[0]!.check_run_id).toBeNull();
  });

  test("a closed route gate refuses at acceptance — no Check, no enqueue, one line with the PR identity", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw.prepare(`DELETE FROM review_runtime_settings WHERE key = 'review.route.workflow'`).run();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);
    const waited: Promise<unknown>[] = [];

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: unknown) => {
      lines.push(logLine(msg));
    };
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
        env,
        waited,
      );
    } finally {
      console.log = origLog;
    }
    await Promise.all(waited);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const checks = db.raw.query("SELECT COUNT(*) AS n FROM review_checks").get() as { n: number };
    expect(checks.n).toBe(0);
    const failures = db.raw.query("SELECT COUNT(*) AS n FROM review_failures").get() as { n: number };
    expect(failures.n).toBe(0);

    // One route-gate line; the supplemental attempt-event mirror may also log.
    const gateLines = lines
      .map((entry) => logFields(entry))
      .filter((entry) => entry.event === "review_route_gate_closed");
    expect(gateLines).toHaveLength(1);
    const line = gateLines[0]!;
    expect(line.event).toBe("review_route_gate_closed");
    expect(line.review_route_workflow).toBe("off");
    expect(line.pr_number).toBe(42);
    expect(line.owner).toBe("test-owner");
    expect(line.repo).toBe("test-repo");
    expect(line.installation_id).toBe(123);

    const keys = db.raw
      .query("SELECT DISTINCT delivery_key FROM review_attempt_events WHERE event = 'webhook_delivery_refused'")
      .all() as Array<{ delivery_key: string }>;
    expect(keys).toHaveLength(1);
    const events = await readDeliveryEvents(db, keys[0]!.delivery_key);
    expect(events).toHaveLength(1);
    expect(events[0]!.attempt_id).toBeNull();
    expect(events[0]!.data).toMatchObject({
      outcome: "skipped",
      reason: "review.route.workflow off",
      gate_degraded: false,
      delivery_outcome: "refused",
    });
  });

  test("wrong-App secret signature → 401, zero enqueue (sibling-App isolation, AC-B5-isolation)", async () => {
    const db = createMigratedTestD1();
    const appX = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const appY = await seedApp(db, { slug: "app-y", secret: "secret-y" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const resXY = await postWebhook(
      `/webhook/default/${appX.slug}`,
      body,
      { "x-hub-signature-256": await signatureFor("secret-y", body), "x-github-event": "pull_request" },
      env,
    );
    const resYX = await postWebhook(
      `/webhook/default/${appY.slug}`,
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(resXY.status).toBe(401);
    expect(resYX.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test("invalid signature → 401, zero enqueue, delivery row rejected — never ok", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      `/webhook/default/${appRow.slug}`,
      body,
      { "x-hub-signature-256": await signatureFor("not-the-secret", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appRow.id) as Array<{ outcome: string; status_code: number | null }>;
    expect(rows).toEqual([{ outcome: "rejected", status_code: 401 }]);
  });

  test("unknown webhook path → 404, zero enqueue", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/no-such-app",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  test("disabled app → 404, zero enqueue", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    expect(await createReviewBotsStore(db).setAppStatus(appRow.id, "disabled")).toEqual({ outcome: "ok" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  test("soft-deleted app → 404, zero enqueue", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    // A workspace keeps at least one visible App; the keeper makes app-x deletable.
    await seedApp(db, { slug: "app-keep", secret: "secret-keep" });
    expect(await createReviewBotsStore(db).softDeleteApp(appRow.id)).toEqual({ outcome: "deleted" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  test("body-size cap precedes the webhook-path lookup → 413, zero enqueue (spec ordering)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

    const res = await postWebhook(
      "/webhook/default/app-x",
      "",
      { "content-length": String(1_000_001), "x-github-event": "ping" },
      env,
    );

    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
  });

  test("truthful content-length header over the limit → 413 fast path, zero enqueue", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const oversized = "a".repeat(WEBHOOK_BODY_LIMIT + 1);

    const warn = mock((_msg: unknown) => {});
    const origWarn = console.warn;
    console.warn = warn;
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        oversized,
        { "content-length": String(oversized.length), "x-github-event": "ping" },
        env,
      );
    } finally {
      console.warn = origWarn;
    }

    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
    const fields = warn.mock.calls
      .map((call) => logFields(call[0]))
      .find((entry) => entry.event === "webhook_body_too_large");
    expect(fields).toBeDefined();
    expect(fields).toMatchObject({
      event: "webhook_body_too_large",
      reason: "webhook_body_too_large",
      detail: `content_length=${WEBHOOK_BODY_LIMIT + 1}`,
    });
  });

  test("lying short content-length + oversized body → 413 (byte count, not the header), zero enqueue", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const oversized = "a".repeat(WEBHOOK_BODY_LIMIT + 1);

    const warn = mock((_msg: unknown) => {});
    const origWarn = console.warn;
    console.warn = warn;
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        oversized,
        { "content-length": "10", "x-github-event": "ping" },
        env,
      );
    } finally {
      console.warn = origWarn;
    }

    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
    const fields = warn.mock.calls
      .map((call) => logFields(call[0]))
      .find((entry) => entry.event === "webhook_body_too_large");
    expect(fields).toBeDefined();
    expect(fields).toMatchObject({
      event: "webhook_body_too_large",
      reason: "webhook_body_too_large",
      detail: `read_bytes>${WEBHOOK_BODY_LIMIT}`,
    });
  });

  test("headerless chunked oversized body → 413 + webhook_body_too_large warn, zero enqueue", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const half = new Uint8Array(WEBHOOK_BODY_LIMIT / 2).fill(97);
    const request = new Request("https://worker.local/webhook/default/app-x", {
      method: "POST",
      headers: { "x-github-event": "ping" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(half);
          controller.enqueue(half);
          controller.enqueue(new Uint8Array([97]));
          controller.close();
        },
      }),
      duplex: "half",
    });

    const warn = mock((_msg: unknown) => {});
    const origWarn = console.warn;
    console.warn = warn;
    let res: Response;
    try {
      res = await worker.fetch(request, env);
    } finally {
      console.warn = origWarn;
    }

    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
    const fields = warn.mock.calls
      .map((call) => logFields(call[0]))
      .find((entry) => entry.event === "webhook_body_too_large");
    expect(fields).toBeDefined();
    expect(fields).toMatchObject({
      event: "webhook_body_too_large",
      reason: "webhook_body_too_large",
      detail: `read_bytes>${WEBHOOK_BODY_LIMIT}`,
    });
  });

  test("at-limit body (exactly WEBHOOK_BODY_LIMIT bytes) → 200 accepted, enqueued (HMAC verifies the streamed rawBody)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const base = JSON.stringify({ ...PR_PAYLOAD, pad: "" });
    const body = JSON.stringify({ ...PR_PAYLOAD, pad: "x".repeat(WEBHOOK_BODY_LIMIT - base.length) });
    expect(body.length).toBe(WEBHOOK_BODY_LIMIT);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ pr_number: 42, botRef: { appId: appRow.id, botId: appRow.id }, targetId: appRow.targetId });
  });

  test("at-limit multi-byte UTF-8 body (exactly WEBHOOK_BODY_LIMIT bytes) → 200 accepted, enqueued (HMAC verifies)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const emptyPad = JSON.stringify({ ...PR_PAYLOAD, pad: "" });
    const padBytes = WEBHOOK_BODY_LIMIT - Buffer.byteLength(emptyPad);
    const pad = "漢".repeat(Math.floor(padBytes / 3)) + "x".repeat(padBytes % 3);
    const body = JSON.stringify({ ...PR_PAYLOAD, pad });
    expect(Buffer.byteLength(body)).toBe(WEBHOOK_BODY_LIMIT);
    expect(body.length).toBeLessThan(WEBHOOK_BODY_LIMIT);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ pr_number: 42, botRef: { appId: appRow.id, botId: appRow.id }, targetId: appRow.targetId });
  });

  test("small valid webhook unchanged by the streamed cap → 200 accepted, enqueued", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
  });

  test("missing signature header → 401, zero enqueue", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, { "x-github-event": "pull_request" }, env);

    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test("DASHBOARD_ENCRYPTION_KEY missing → 500 fail-closed, zero enqueue (AC-SEC)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DASHBOARD_ENCRYPTION_KEY: undefined });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(500);
    expect(sent).toHaveLength(0);
  });

  test("tampered webhook-secret envelope (wrong AAD) → 500 fail-closed, zero enqueue", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x", wrongAad: true });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(500);
    expect(sent).toHaveLength(0);
  });

  test("DB binding unbound → 500 fail-closed, zero enqueue (T4 Env fold)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DB: undefined });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(500);
    expect(sent).toHaveLength(0);
  });

  test("bot mention via the per-App route enqueues the issue_comment payload with both ids", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ repoOwner: "alice" }] });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-x please take another look", id: 900000001 },
      issue: { number: 7, pull_request: {}, user: { login: "alice" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "issue_comment" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      installation_id: 123,
      owner: "alice",
      repo: "test-repo",
      pr_number: 7,
      head_sha: null,
      comment_id: 900000001,
      action: "created",
      triggered_by: "issue_comment",
      botRef: { appId: appRow.id, botId: appRow.id },
      targetId: appRow.targetId,
    });
  });

  test("mode threading: a manual-mode App ignores pull_request.opened but a bot mention still enqueues", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      targets: [{ mode: "manual", repoOwner: "alice" }],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const prBody = JSON.stringify(PR_PAYLOAD);

    const prRes = await postWebhook(
      "/webhook/default/app-x",
      prBody,
      { "x-hub-signature-256": await signatureFor("secret-x", prBody), "x-github-event": "pull_request" },
      env,
    );

    expect(prRes.status).toBe(200);
    expect(sent).toHaveLength(0);

    const mentionBody = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-x", id: 900000002 },
      issue: { number: 7, pull_request: {}, user: { login: "alice" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });
    const mentionRes = await postWebhook(
      "/webhook/default/app-x",
      mentionBody,
      { "x-hub-signature-256": await signatureFor("secret-x", mentionBody), "x-github-event": "issue_comment" },
      env,
    );

    expect(mentionRes.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      pr_number: 7,
      head_sha: null,
      comment_id: 900000002,
      triggered_by: "issue_comment",
      botRef: { appId: appRow.id, botId: appRow.id },
      targetId: appRow.targetId,
    });
  });

  describe("draft review gate (migration 0070) on the delivery path", () => {
    const DRAFT_SHA = "abc123";
    const idemOf = (sha: string) => `idem:123:test-owner/test-repo:42:${sha}`;

    const delivery = (action: string, opts: { sha?: string } = {}) => ({
      ...PR_PAYLOAD,
      action,
      pull_request: { ...PR_PAYLOAD.pull_request, draft: true, head: { sha: opts.sha ?? DRAFT_SHA } },
    });

    async function post(env: RouteEnv, payload: unknown): Promise<Response> {
      const body = JSON.stringify(payload);
      return postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
        env,
      );
    }

    test("switch off: a draft synchronize writes no job, no Check, no failure row and no KV claim", async () => {
      const db = createMigratedTestD1();
      const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewDrafts: 0 }] });
      const { kv, store } = makeKv();
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });

      const res = await post(env, delivery("synchronize"));

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ignored");
      expect(sent).toHaveLength(0);
      expect(store.size).toBe(0);
      expect(db.raw.query("SELECT COUNT(*) AS n FROM review_checks").get()).toEqual({ n: 0 });
      expect(db.raw.query("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 0 });
      const recorded = db.raw
        .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(appRow.id) as { outcome: string };
      expect(recorded.outcome).toBe("ignored");
    });

    test("switch off: ready_for_review on the same head enqueues once, and a live claim keeps the redelivery out", async () => {
      const db = createMigratedTestD1();
      await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewDrafts: 0 }] });
      const { kv, store } = makeKv();
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });

      expect(await (await post(env, delivery("synchronize"))).text()).toBe("ignored");
      const ready = await post(env, delivery("ready_for_review"));
      expect(ready.status).toBe(200);
      expect(await ready.text()).toBe("accepted");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ action: "ready_for_review", pr_number: 42, head_sha: DRAFT_SHA });
      expect(store.get(idemOf(DRAFT_SHA))).toBe("1");
      expect(db.raw.query("SELECT COUNT(*) AS n FROM review_checks").get()).toEqual({ n: 1 });

      expect(await (await post(env, delivery("ready_for_review"))).text()).toBe("accepted");
      expect(sent).toHaveLength(1);

      expect(await (await post(env, delivery("ready_for_review", { sha: "def456" }))).text()).toBe("accepted");
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ head_sha: "def456" });
    });

    test("switch off: a 'done' claim for the same head suppresses the ready delivery", async () => {
      const db = createMigratedTestD1();
      await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewDrafts: 0 }] });
      const { kv, store } = makeKv();
      store.set(idemOf(DRAFT_SHA), "done");
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });

      const res = await post(env, delivery("ready_for_review"));

      expect(res.status).toBe(200);
      expect(sent).toHaveLength(0);
      expect(store.get(idemOf(DRAFT_SHA))).toBe("done");
    });

    test("switch off: a faulting KV admits the ready delivery — the D1/consumer guard is the backstop", async () => {
      const db = createMigratedTestD1();
      await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewDrafts: 0 }] });
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, {
        REVIEW_QUEUE: queue as never,
        IDEMPOTENCY_KV: {
          get: async () => {
            throw new Error("kv unavailable (test injection)");
          },
          put: async () => {},
        } as never,
      });

      expect(await (await post(env, delivery("ready_for_review"))).text()).toBe("accepted");
      expect(await (await post(env, delivery("ready_for_review"))).text()).toBe("accepted");
      expect(sent).toHaveLength(2);
    });

    test("switch on: the same draft synchronize enqueues — the switch decides, not the action", async () => {
      const db = createMigratedTestD1();
      await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewDrafts: 1 }] });
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

      const res = await post(env, delivery("synchronize"));

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("accepted");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ action: "synchronize", pr_number: 42, head_sha: DRAFT_SHA });
    });

    test("a following target inherits the workspace's draft switch over its own row", async () => {
      const db = createMigratedTestD1();
      await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewDrafts: 1 }] });
      db.raw.prepare("UPDATE review_targets SET follow_workspace_defaults = 1").run();
      db.raw.prepare("UPDATE workspaces SET default_review_drafts = 0 WHERE id = 'default'").run();
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

      const res = await post(env, delivery("synchronize"));

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ignored");
      expect(sent).toHaveLength(0);
    });
  });

  test("an unsynced App (github_slug NULL) logs mention_unresolved for a mention, still enqueues nothing", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      githubSlug: null,
      targets: [{ mode: "manual", repoOwner: "alice" }],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-x please take another look" },
      issue: { number: 7, pull_request: {}, user: { login: "alice" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });

    const warn = mock((_msg: unknown) => {});
    const origWarn = console.warn;
    console.warn = warn;
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "issue_comment" },
        env,
      );
    } finally {
      console.warn = origWarn;
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const fields = warn.mock.calls
      .map((call) => logFields(call[0]))
      .find((entry) => entry.event === "mention_unresolved");
    expect(fields).toBeDefined();
    expect(fields).toMatchObject({
      event: "mention_unresolved",
      reason: "mention_unresolved",
    });
    expect(fields!.detail).toContain("workspace_id=default");
    expect(fields!.detail).toContain("app_id=app-x");
    const deliveries = db.raw
      .query("SELECT outcome FROM webhook_deliveries")
      .all() as Array<{ outcome: string }>;
    expect(deliveries).toEqual([{ outcome: "ignored" }]);
  });

  test("a comment with no bot mention on an unsynced App stays a silent ignore (no mention_unresolved)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x", githubSlug: null });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

    const warn = mock((_msg: unknown) => {});
    const origWarn = console.warn;
    console.warn = warn;
    try {
      for (const [label, payload] of [
        ["no mention at all", { comment: { body: "looks good to me" } }],
        ["mention on an edited comment", { action: "edited", comment: { body: "@app-x look again" } }],
      ] as const) {
        const body = JSON.stringify({
          action: "created",
          installation: { id: 123 },
          issue: { number: 7, pull_request: {}, user: { login: "alice" } },
          repository: { name: "test-repo", owner: { login: "alice" } },
          sender: { type: "User", login: "alice" },
          ...payload,
        });
        const res = await postWebhook(
          "/webhook/default/app-x",
          body,
          { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "issue_comment" },
          env,
        );
        expect(res.status, label).toBe(200);
      }
    } finally {
      console.warn = origWarn;
    }

    expect(sent).toHaveLength(0);
    const lines = warn.mock.calls.map((call) => logFields(call[0]));
    expect(lines.some((entry) => entry.event === "mention_unresolved")).toBe(false);
  });

  test("a mention on a [bot]-authored PR on an unsynced App stays silent (no mention_unresolved)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x", githubSlug: null });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-x please review" },
      issue: { number: 7, pull_request: {}, user: { login: "dependabot[bot]" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "issue_comment" },
        env,
      );
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const lines = warn.mock.calls.map((call) => logFields(call[0]));
    expect(lines.some((entry) => entry.event === "mention_unresolved")).toBe(false);
  });

  test("a mention on a plain issue (no PR thread) stays silent (no mention_unresolved)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x", githubSlug: null });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-x please review" },
      issue: { number: 7, user: { login: "alice" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "issue_comment" },
        env,
      );
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const lines = warn.mock.calls.map((call) => logFields(call[0]));
    expect(lines.some((entry) => entry.event === "mention_unresolved")).toBe(false);
  });

  test("a sibling App's mention does not trigger this App (GitHub-slug-keyed matching)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-y look here" },
      issue: { number: 7, pull_request: {}, user: { login: "alice" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "issue_comment" },
        env,
      );
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const lines = warn.mock.calls.map((call) => logFields(call[0]));
    expect(lines.some((entry) => entry.event === "mention_unresolved")).toBe(false);
  });

  test("idempotency: a second identical delivery is KV-skipped", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { kv, store } = makeKv();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });
    const body = JSON.stringify(PR_PAYLOAD);
    const headers = { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    const second = await postWebhook("/webhook/default/app-x", body, headers, env);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(1);
    const key = `idem:123:test-owner/test-repo:42:abc123`;
    expect(store.get(key)).toBe("1");
  });
});

describe("tenant attribution on the webhook read face", () => {
  function dropWorkspaceMapping(db: TestD1, appId: string): void {
    db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = ?").run(appId);
  }

  test("an unmapped (orphan) App answers 404 with zero decrypt, zero delivery row, zero enqueue", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    dropWorkspaceMapping(db, appRow.id);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DASHBOARD_ENCRYPTION_KEY: undefined });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(404);
    expect(await res.text()).toBe("unknown webhook path");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE app_id = ?")
      .get(appRow.id) as { n: number };
    expect(rows.n).toBe(0);
  });

  test("a workspace-mapped App serves and enqueues", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.botRef).toEqual({ appId: appRow.id, botId: appRow.id });
    expect(sent[0]!.targetId).toBe(appRow.targetId);
  });
});

describe("installations upsert wiring", () => {
  test("per-App webhook with installation_id → github_app_installations row INSERTED (seen_at set, login from the delivery)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    const rows = db.raw
      .query("SELECT app_id, installation_id, account_login, seen_at FROM github_app_installations")
      .all() as Array<{ app_id: string; installation_id: number; account_login: string | null; seen_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.app_id).toBe(appRow.id);
    expect(rows[0]!.installation_id).toBe(123);
    expect(rows[0]!.account_login).toBe("test-owner");
    expect(typeof rows[0]!.seen_at).toBe("string");
  });

  test("second delivery touches the SAME row — seen_at refreshed, stored login left alone (inferred never overwrites)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

    const body1 = JSON.stringify(PR_PAYLOAD);
    await postWebhook(
      "/webhook/default/app-x",
      body1,
      { "x-hub-signature-256": await signatureFor("secret-x", body1), "x-github-event": "pull_request" },
      env,
    );
    db.raw
      .prepare("UPDATE github_app_installations SET seen_at = '2000-01-01 00:00:00', account_login = 'alice'")
      .run();

    const body2 = JSON.stringify({ ...PR_PAYLOAD, number: 43, pull_request: { number: 43, head: { sha: "def456" }, user: { login: "alice" } } });
    const res2 = await postWebhook(
      "/webhook/default/app-x",
      body2,
      { "x-hub-signature-256": await signatureFor("secret-x", body2), "x-github-event": "pull_request" },
      env,
    );

    expect(res2.status).toBe(200);
    expect(sent).toHaveLength(2);
    const rows = db.raw
      .query("SELECT installation_id, account_login, seen_at FROM github_app_installations")
      .all() as Array<{ installation_id: number; account_login: string | null; seen_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.installation_id).toBe(123);
    expect(rows[0]!.account_login).toBe("alice");
    expect(rows[0]!.seen_at).not.toBe("2000-01-01 00:00:00");
  });

  test("a review delivery carrying installation.account still only fills an empty login", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const seedBody = JSON.stringify(PR_PAYLOAD);
    await postWebhook("/webhook/default/app-x", seedBody, await sigHeaders("secret-x", seedBody), env);
    db.raw
      .prepare("UPDATE github_app_installations SET seen_at = '2000-01-01 00:00:00', account_login = 'alice'")
      .run();

    const body = JSON.stringify({
      ...PR_PAYLOAD,
      number: 43,
      pull_request: { number: 43, state: "open", head: { sha: "def456" }, user: { login: "alice" } },
      installation: { id: 123, account: { login: "octo-org" } },
    });
    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    const rows = db.raw
      .query("SELECT account_login, seen_at FROM github_app_installations")
      .all() as Array<{ account_login: string | null; seen_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.account_login).toBe("alice");
    expect(rows[0]!.seen_at).not.toBe("2000-01-01 00:00:00");
  });

  test("KV-skipped duplicate delivery (identical body) still refreshes seen_at (QC F-006: upsert on ANY webhook)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { kv, store } = makeKv();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });

    const body = JSON.stringify(PR_PAYLOAD);
    const headers = { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" };
    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(first.status).toBe(200);
    db.raw
      .prepare("UPDATE github_app_installations SET seen_at = '2000-01-01 00:00:00', account_login = 'alice'")
      .run();

    const second = await postWebhook("/webhook/default/app-x", body, headers, env);

    expect(second.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(store.get(`idem:123:test-owner/test-repo:42:abc123`)).toBe("1");
    const rows = db.raw
      .query("SELECT installation_id, account_login, seen_at FROM github_app_installations")
      .all() as Array<{ installation_id: number; account_login: string | null; seen_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.account_login).toBe("alice");
    expect(rows[0]!.seen_at).not.toBe("2000-01-01 00:00:00");
  });

  test("a later delivery that omits the login preserves the stored one (COALESCE bare touch)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ repoOwner: "alice" }] });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

    const prBody = JSON.stringify({
      ...PR_PAYLOAD,
      repository: { name: "test-repo", owner: { login: "alice" } },
    });
    await postWebhook("/webhook/default/app-x", prBody, await sigHeaders("secret-x", prBody), env);
    db.raw.prepare("UPDATE github_app_installations SET seen_at = '2000-01-01 00:00:00'").run();

    const bareBody = JSON.stringify({ action: "created", installation: { id: 123 } });
    const bare = await postWebhook("/webhook/default/app-x", bareBody, await sigHeaders("secret-x", bareBody, "installation"), env);

    expect(bare.status).toBe(200);
    expect(sent).toHaveLength(1);
    const rows = db.raw
      .query("SELECT installation_id, account_login, seen_at FROM github_app_installations")
      .all() as Array<{ installation_id: number; account_login: string | null; seen_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.installation_id).toBe(123);
    expect(rows[0]!.account_login).toBe("alice");
    expect(rows[0]!.seen_at).not.toBe("2000-01-01 00:00:00");
  });

  test("the installation's own account is persisted, not the inferred repository owner", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ ...PR_PAYLOAD, installation: { id: 123, account: { login: "octo-org" } } });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    const rows = db.raw
      .query("SELECT app_id, account_login FROM github_app_installations")
      .all() as Array<{ app_id: string; account_login: string | null }>;
    expect(rows).toEqual([{ app_id: appRow.id, account_login: "octo-org" }]);
    expect(sent[0]!.owner).toBe("test-owner");
  });

  test("paused App still records the login from a review-type delivery (bookkeeping is gate-independent)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    expect(await createReviewBotsStore(db).setReviewEnabled(appRow.id, false)).toBe(true);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ ...PR_PAYLOAD, installation: { id: 123, account: { login: "octo-org" } } });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT app_id, account_login FROM github_app_installations")
      .all() as Array<{ app_id: string; account_login: string | null }>;
    expect(rows).toEqual([{ app_id: appRow.id, account_login: "octo-org" }]);
  });

  test("review_global OFF still records the login from a review-type delivery (the flag gates enqueue only)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    setReviewGlobalOff(db);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ ...PR_PAYLOAD, installation: { id: 123, account: { login: "octo-org" } } });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT app_id, account_login FROM github_app_installations")
      .all() as Array<{ app_id: string; account_login: string | null }>;
    expect(rows).toEqual([{ app_id: appRow.id, account_login: "octo-org" }]);
  });

  test("upsert failure → structured warn, enqueue still succeeds (fire-and-forget bookkeeping)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const failing = failingDb(db, installUpsert);
    const env = makeEnv(failing, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
        env,
      );
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    const logged = warn.mock.calls.map((call) => logLine(call[0])).join("\n");
    expect(logged).toContain("installation_upsert_failed");
    expect((db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get() as { n: number }).n).toBe(0);
  });
});

describe("installation event path", () => {
  function installationRows(
    db: TestD1,
  ): Array<{ app_id: string; installation_id: number; account_login: string | null }> {
    return db.raw
      .query("SELECT app_id, installation_id, account_login FROM github_app_installations")
      .all() as Array<{ app_id: string; installation_id: number; account_login: string | null }>;
  }

  function deliveryRows(
    db: TestD1,
    appId: string,
  ): Array<{ event_name: string | null; outcome: string; status_code: number | null }> {
    return db.raw
      .query("SELECT event_name, outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appId) as Array<{ event_name: string | null; outcome: string; status_code: number | null }>;
  }

  const INSTALL_PAYLOAD = {
    action: "created",
    installation: { id: 555, account: { login: "octo-org" } },
  };

  test.each(["created", "new_permissions_accepted"])(
    "installation.%s with account.login → row written with that login, zero enqueue, delivery ignored",
    async (action) => {
      const db = createMigratedTestD1();
      const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
      const body = JSON.stringify({ ...INSTALL_PAYLOAD, action });

      const res = await postWebhook(
        "/webhook/default/app-x",
        body,
        await sigHeaders("secret-x", body, "installation"),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("accepted");
      expect(sent).toHaveLength(0);
      expect(installationRows(db)).toEqual([
        { app_id: appRow.id, installation_id: 555, account_login: "octo-org" },
      ]);
      expect(deliveryRows(db, appRow.id)).toEqual([
        { event_name: "installation", outcome: "ignored", status_code: null },
      ]);
      const ops = db.raw
        .query("SELECT last_webhook_at FROM github_apps WHERE id = ?")
        .get(appRow.id) as { last_webhook_at: string | null };
      expect(ops.last_webhook_at).not.toBeNull();
    },
  );

  test("an install event OVERWRITES a stored login — the route passes the authoritative source", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw
      .prepare(
        "INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at) VALUES ('seed-1', ?, 555, 'alice', datetime('now'))",
      )
      .run(appRow.id);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(INSTALL_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    expect(installationRows(db)).toEqual([
      { app_id: appRow.id, installation_id: 555, account_login: "octo-org" },
    ]);
  });

  test("paused App (review_enabled=0) still records the installation — the pause gate does not apply", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    expect(await createReviewBotsStore(db).setReviewEnabled(appRow.id, false)).toBe(true);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(INSTALL_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    expect(installationRows(db)).toHaveLength(1);
    expect(deliveryRows(db, appRow.id)[0]!.outcome).toBe("ignored");
  });

  test("global review_global flag OFF still records the installation — the flag gates enqueue only", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    setReviewGlobalOff(db);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(INSTALL_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    expect(installationRows(db)).toEqual([
      { app_id: appRow.id, installation_id: 555, account_login: "octo-org" },
    ]);
    expect(deliveryRows(db, appRow.id)[0]!.outcome).toBe("ignored");
  });

  test("installation.deleted → 200 accepted, the (app, installation) row is stamped removed, zero enqueue", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw
      .prepare(
        "INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at) VALUES ('seed-1', ?, 555, 'octo-org', datetime('now'))",
      )
      .run(appRow.id);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ ...INSTALL_PAYLOAD, action: "deleted" });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT installation_id, account_login, removed_at FROM github_app_installations")
      .all() as Array<{ installation_id: number; account_login: string | null; removed_at: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.installation_id).toBe(555);
    expect(rows[0]!.account_login).toBe("octo-org");
    expect(rows[0]!.removed_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?$/);
    expect(await createReviewBotsStore(db).listInstallations(appRow.id)).toHaveLength(0);
    expect(deliveryRows(db, appRow.id)).toEqual([
      { event_name: "installation", outcome: "ignored", status_code: null },
    ]);
  });

  test("installation.deleted for an installation we never stored → 200 accepted, a tombstone row", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ ...INSTALL_PAYLOAD, action: "deleted" });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    // The marker is what stops a later claim from binding an installation
    // GitHub no longer has: no account, and the removal stamp in both places.
    const rows = db.raw
      .query("SELECT account_login, seen_at, removed_at, bound_workspace_id FROM github_app_installations")
      .all() as Array<{
      account_login: string | null;
      seen_at: string;
      removed_at: string | null;
      bound_workspace_id: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.account_login).toBeNull();
    expect(rows[0]!.bound_workspace_id).toBeNull();
    expect(rows[0]!.removed_at).toBe(rows[0]!.seen_at);
    expect(rows[0]!.removed_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?$/);
    // The tombstone does not make the installation visible to any panel.
    expect(await createReviewBotsStore(db).listInstallations(appRow.id)).toHaveLength(0);
  });

  test("a delayed installation.created does not revive a tombstoned id", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const post = async (action: string): Promise<Response> => {
      const body = JSON.stringify({ ...INSTALL_PAYLOAD, action });
      return postWebhook(
        "/webhook/default/app-x",
        body,
        await sigHeaders("secret-x", body, "installation"),
        env,
      );
    };

    // The removal webhook lands first, then the (delayed) created event.
    expect((await post("deleted")).status).toBe(200);
    const beforeCreated = db.raw
      .query("SELECT removed_at FROM github_app_installations WHERE installation_id = 555")
      .get() as { removed_at: string | null };
    expect(beforeCreated.removed_at).not.toBeNull();
    expect((await post("created")).status).toBe(200);

    const row = db.raw
      .query("SELECT account_login, removed_at, bound_workspace_id FROM github_app_installations WHERE installation_id = 555")
      .get() as { account_login: string | null; removed_at: string | null; bound_workspace_id: string | null };
    // The account login fills in, the removal stamp stands, nothing is bound.
    expect(row.account_login).toBe("octo-org");
    expect(row.removed_at).toBe(beforeCreated.removed_at);
    expect(row.bound_workspace_id).toBeNull();
    expect(await createReviewBotsStore(db).listInstallations(appRow.id)).toHaveLength(0);
  });

  test.each(["suspended", "unsuspended", "added", "removed"])(
    "installation.%s stays ignored — only created / new_permissions_accepted / deleted are classified",
    async (action) => {
      const db = createMigratedTestD1();
      const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
      const body = JSON.stringify({ ...INSTALL_PAYLOAD, action });

      const res = await postWebhook(
        "/webhook/default/app-x",
        body,
        await sigHeaders("secret-x", body, "installation"),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ignored");
      expect(sent).toHaveLength(0);
      expect(installationRows(db)).toHaveLength(0);
      expect(deliveryRows(db, appRow.id)[0]).toEqual({
        event_name: "installation",
        outcome: "ignored",
        status_code: null,
      });
    },
  );

  test("installation.deleted without installation.id → 400 reject (the sibling malformed rule)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ action: "deleted", installation: { account: { login: "octo-org" } } });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("installation payload missing required fields");
    expect(sent).toHaveLength(0);
    expect(installationRows(db)).toHaveLength(0);
    expect(deliveryRows(db, appRow.id)).toEqual([
      { event_name: "installation", outcome: "rejected", status_code: 400 },
    ]);
  });

  test("malformed installation body (no installation.id) → 400, delivery rejected", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ action: "created", installation: { account: { login: "octo-org" } } });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      env,
    );

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("installation payload missing required fields");
    expect(sent).toHaveLength(0);
    expect(installationRows(db)).toHaveLength(0);
    expect(deliveryRows(db, appRow.id)).toEqual([
      { event_name: "installation", outcome: "rejected", status_code: 400 },
    ]);
  });

  test("upsert failure → structured warn, still 200 accepted, zero enqueue (fire-and-forget bookkeeping)", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const failing = failingDb(db, installUpsert);
    const env = makeEnv(failing, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(INSTALL_PAYLOAD);

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body, "installation"), env);
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    const logged = warn.mock.calls.map((call) => logLine(call[0])).join("\n");
    expect(logged).toContain("installation_upsert_failed");
    expect((db.raw.query("SELECT COUNT(*) AS n FROM github_app_installations").get() as { n: number }).n).toBe(0);
  });
});

describe("per-App pause gate + last_webhook_at (spec 语义锁 B3 / L5)", () => {
  function appOps(
    db: TestD1,
    id: string,
  ): { review_enabled: number; last_webhook_at: string | null; updated_at: string } {
    return db.raw
      .query("SELECT review_enabled, last_webhook_at, updated_at FROM github_apps WHERE id = ?")
      .get(id) as { review_enabled: number; last_webhook_at: string | null; updated_at: string };
  }

  test("enabled App → job enqueued AND last_webhook_at touched (2xx job outcome)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(appOps(db, appRow.id).review_enabled).toBe(1);
    expect(appOps(db, appRow.id).last_webhook_at).not.toBeNull();
  });

  test("paused App (review_enabled=0) → 2xx ignored, ZERO enqueue, last_webhook_at STILL touched", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    expect(await createReviewBotsStore(db).setReviewEnabled(appRow.id, false)).toBe(true);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const info = mock((_msg: unknown) => {});
    const origLog = console.log;
    console.log = info;
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
    } finally {
      console.log = origLog;
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(appOps(db, appRow.id).last_webhook_at).not.toBeNull();
    const fields = info.mock.calls
      .map((call) => logFields(call[0]))
      .find((entry) => entry.event === "review_paused");
    expect(fields).toBeDefined();
    expect(fields!.event).toBe("review_paused");
  });

  test("review_global OFF → 2xx ignored, ZERO enqueue, delivery recorded `paused` (never `ok`)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    setReviewGlobalOff(db);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(appOps(db, appRow.id).review_enabled).toBe(1);
    const rows = db.raw
      .query("SELECT event_name, outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appRow.id) as Array<{ event_name: string | null; outcome: string; status_code: number | null }>;
    expect(rows).toEqual([{ event_name: "pull_request", outcome: "paused", status_code: null }]);
  });

  test("ignore delivery never depends on the review_global flag → 2xx ignored + delivery row recorded", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw.run("DROP TABLE server_flags");
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({ ...PR_PAYLOAD, action: "closed" });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT event_name, outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appRow.id) as Array<{ event_name: string | null; outcome: string; status_code: number | null }>;
    expect(rows).toEqual([{ event_name: "pull_request", outcome: "ignored", status_code: null }]);
    const ledger = db.raw
      .query("SELECT pr_number, state FROM pull_requests WHERE app_id = ?")
      .all(appRow.id) as Array<{ pr_number: number; state: string }>;
    expect(ledger).toEqual([{ pr_number: 42, state: "open" }]);
  });

  test("bot-authored PR → 2xx ignored, ZERO enqueue, delivery row recorded `ignored`", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      ...PR_PAYLOAD,
      pull_request: { ...PR_PAYLOAD.pull_request, user: { login: "dependabot[bot]" } },
    });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT event_name, outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appRow.id) as Array<{ event_name: string | null; outcome: string; status_code: number | null }>;
    expect(rows).toEqual([{ event_name: "pull_request", outcome: "ignored", status_code: null }]);
    const ledger = db.raw
      .query("SELECT pr_number, state FROM pull_requests WHERE app_id = ?")
      .all(appRow.id) as Array<{ pr_number: number; state: string }>;
    expect(ledger).toEqual([{ pr_number: 42, state: "open" }]);
  });

  test("malformed issue_comment (no installation.id) → 400, delivery row rejected", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      action: "created",
      installation: null,
      comment: { body: "@app-x please review" },
      issue: { number: 7, user: { login: "alice" } },
      repository: { name: "test-repo", owner: { login: "alice" } },
      sender: { type: "User", login: "alice" },
    });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body, "issue_comment"), env);

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("issue_comment payload missing required fields");
    expect(sent).toHaveLength(0);
    const rows = db.raw
      .query("SELECT event_name, outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appRow.id) as Array<{ event_name: string | null; outcome: string; status_code: number | null }>;
    expect(rows).toEqual([{ event_name: "issue_comment", outcome: "rejected", status_code: 400 }]);
  });

  test("flag read failure on a `job` delivery → 2xx ignored, ZERO enqueue, `paused`, all diagnostics kept", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const broken = failingDb(db, flagRead);
    const env = makeEnv(broken, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const deliveries = db.raw
      .query("SELECT event_name, outcome, status_code FROM webhook_deliveries WHERE app_id = ?")
      .all(appRow.id) as Array<{ event_name: string | null; outcome: string; status_code: number | null }>;
    expect(deliveries).toEqual([{ event_name: "pull_request", outcome: "paused", status_code: null }]);
    const ledger = db.raw
      .query("SELECT pr_number, state FROM pull_requests WHERE app_id = ?")
      .all(appRow.id) as Array<{ pr_number: number; state: string }>;
    expect(ledger).toEqual([{ pr_number: 42, state: "open" }]);
    expect(appOps(db, appRow.id).last_webhook_at).not.toBeNull();
    const logged = warn.mock.calls.map((call) => logLine(call[0])).join("\n");
    expect(logged).toContain("review_global_read_failed");
  });

  test("paused App, non-whitelisted event → 2xx ignored + touched (ignore outcome also counts)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    await createReviewBotsStore(db).setReviewEnabled(appRow.id, false);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body, "ping"), env);

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    expect(appOps(db, appRow.id).last_webhook_at).not.toBeNull();
  });

  test("reject path (bad signature → 401) never touches last_webhook_at", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("wrong-secret", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
    expect(appOps(db, appRow.id).last_webhook_at).toBeNull();
    expect(db.raw.query("SELECT pr_number FROM pull_requests WHERE app_id = ?").all(appRow.id)).toEqual([]);
  });

  test("disabled / soft-deleted Apps → 404 never touch last_webhook_at (gate matrix)", async () => {
    const db = createMigratedTestD1();
    const disabledRow = await seedApp(db, { slug: "app-disabled", secret: "secret-d" });
    const deletedRow = await seedApp(db, { slug: "app-deleted", secret: "secret-r" });
    await createReviewBotsStore(db).setAppStatus(disabledRow.id, "disabled");
    await createReviewBotsStore(db).softDeleteApp(deletedRow.id);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const resDisabled = await postWebhook(
      "/webhook/default/app-disabled",
      body,
      await sigHeaders("secret-d", body),
      env,
    );
    const resDeleted = await postWebhook("/webhook/default/app-deleted", body, await sigHeaders("secret-r", body), env);

    expect(resDisabled.status).toBe(404);
    expect(resDeleted.status).toBe(404);
    expect(sent).toHaveLength(0);
    expect(appOps(db, disabledRow.id).last_webhook_at).toBeNull();
    expect(appOps(db, deletedRow.id).last_webhook_at).toBeNull();
  });

  test("touchLastWebhook writes ONLY last_webhook_at — updated_at stays the operator timestamp (L5)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw
      .prepare("UPDATE github_apps SET updated_at = '2000-01-01 00:00:00', last_webhook_at = '2000-01-01 00:00:00' WHERE id = ?")
      .run(appRow.id);

    await createReviewBotsStore(db).touchLastWebhook(appRow.id);

    const ops = appOps(db, appRow.id);
    expect(ops.last_webhook_at).not.toBe("2000-01-01 00:00:00");
    expect(ops.updated_at).toBe("2000-01-01 00:00:00");
  });

  test("setReviewEnabled toggles review_enabled, writes updated_at, and refuses soft-deleted rows (setAppStatus precedent)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const store = createReviewBotsStore(db);
    db.raw.prepare("UPDATE review_bots SET updated_at = '2000-01-01 00:00:00' WHERE id = ?").run(appRow.id);

    expect(await store.setReviewEnabled(appRow.id, false)).toBe(true);
    let ops = appOps(db, appRow.id);
    expect(ops.review_enabled).toBe(0);
    expect(ops.updated_at).not.toBe("2000-01-01 00:00:00");

    expect(await store.setReviewEnabled(appRow.id, true)).toBe(true);
    expect(appOps(db, appRow.id).review_enabled).toBe(1);

    await seedApp(db, { slug: "app-keep", secret: "secret-keep" });
    expect(await store.softDeleteApp(appRow.id)).toEqual({ outcome: "deleted" });
    expect(await store.setReviewEnabled(appRow.id, false)).toBe(false);
    expect(appOps(db, appRow.id).review_enabled).toBe(1);

    expect(await store.setReviewEnabled("no-such-app", false)).toBe(false);
  });

  test("listInstallations returns THIS App's installations, most recently seen first (panel read face)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const sibling = await seedApp(db, { slug: "app-y", secret: "secret-y" });
    const store = createReviewBotsStore(db);
    await store.upsertInstallation({ appId: appRow.id, installationId: 1, accountLogin: "old" });
    await store.upsertInstallation({ appId: appRow.id, installationId: 2, accountLogin: "recent" });
    await store.upsertInstallation({ appId: sibling.id, installationId: 3, accountLogin: "other-app" });
    db.raw.prepare("UPDATE github_app_installations SET seen_at = '2000-01-01 00:00:00' WHERE installation_id = 1").run();

    const rows = await store.listInstallations(appRow.id);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ installation_id: 2, account_login: "recent" });
    expect(rows[1]).toMatchObject({ installation_id: 1, account_login: "old" });
    expect(typeof rows[0]!.seen_at).toBe("string");
    expect(await store.listInstallations("no-such-app")).toEqual([]);
  });
});

describe("verifier cache — rotation + cacheKey isolation (L1)", () => {
  test("rotated webhook secret verifies with the NEW secret only (secret mismatch → rebuild + replace)", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-v1" });
    const body = JSON.stringify(PR_PAYLOAD);

    const firstQueue = makeQueue();
    const firstEnv = makeEnv(db, { REVIEW_QUEUE: firstQueue.queue as never });
    const first = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-v1", body), firstEnv);
    expect(first.status).toBe(200);
    expect(firstQueue.sent).toHaveLength(1);

    const box = createSecretbox(TEST_KEY);
    db.raw
      .prepare("UPDATE github_apps SET webhook_secret_enc = ? WHERE id = ?")
      .run(await box.encryptSecret("secret-v2", `github_apps.webhook_secret_enc:${appRow.id}`), appRow.id);

    const secondQueue = makeQueue();
    const secondEnv = makeEnv(db, { REVIEW_QUEUE: secondQueue.queue as never });
    const second = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-v2", body), secondEnv);
    expect(second.status).toBe(200);
    expect(secondQueue.sent).toHaveLength(1);

    const staleQueue = makeQueue();
    const staleEnv = makeEnv(db, { REVIEW_QUEUE: staleQueue.queue as never });
    const stale = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-v1", body), staleEnv);
    expect(stale.status).toBe(401);
    expect(staleQueue.sent).toHaveLength(0);
  });

});

describe("target resolution (webhook → review_targets by repository)", () => {
  function deliveries(db: TestD1, botId: string): Array<{ event_name: string | null; outcome: string }> {
    return db.raw
      .query("SELECT event_name, outcome FROM webhook_deliveries WHERE app_id = ?")
      .all(botId) as Array<{ event_name: string | null; outcome: string }>;
  }

  function ledgerCount(db: TestD1, botId: string): number {
    return (db.raw.query("SELECT COUNT(*) AS n FROM pull_requests WHERE app_id = ?").get(botId) as { n: number }).n;
  }

  function lastWebhookAt(db: TestD1, botId: string): string | null {
    return (db.raw.query("SELECT last_webhook_at FROM github_apps WHERE id = ?").get(botId) as {
      last_webhook_at: string | null;
    }).last_webhook_at;
  }

  function bodyFor(repository: { id: number; owner: string; name: string }, action = "opened"): string {
    return JSON.stringify({
      ...PR_PAYLOAD,
      action,
      repository: { id: repository.id, name: repository.name, owner: { login: repository.owner } },
    });
  }

  test("a delivery resolves the target of its own repository, not another one of the bot", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      targets: [
        { repoId: 111, repoOwner: "acme", repoName: "open-repo", mode: "open" },
        { repoId: 222, repoOwner: "acme", repoName: "push-repo", mode: "every_push" },
      ],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

    const openBody = bodyFor({ id: 111, owner: "acme", name: "open-repo" }, "synchronize");
    const ignored = await postWebhook("/webhook/default/app-x", openBody, await sigHeaders("secret-x", openBody), env);
    expect(ignored.status).toBe(200);
    expect(await ignored.text()).toBe("ignored");
    expect(sent).toHaveLength(0);

    const pushBody = bodyFor({ id: 222, owner: "acme", name: "push-repo" }, "synchronize");
    const accepted = await postWebhook("/webhook/default/app-x", pushBody, await sigHeaders("secret-x", pushBody), env);
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.targetId).toBe(appRow.targetIds[1]!);
  });

  test("two repositories under one installation both review", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      targets: [
        { repoId: 111, repoOwner: "acme", repoName: "first" },
        { repoId: 222, repoOwner: "acme", repoName: "second" },
      ],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });

    for (const repo of [
      { id: 111, owner: "acme", name: "first" },
      { id: 222, owner: "acme", name: "second" },
    ]) {
      const body = bodyFor(repo);
      const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
      expect(await res.text()).toBe("accepted");
    }

    expect(sent.map((message) => message.targetId)).toEqual(appRow.targetIds);
  });

  test("a renamed repository keeps its ONE target and refreshes the display caches", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      targets: [{ repoId: 111, repoOwner: "acme", repoName: "old-name" }],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = bodyFor({ id: 111, owner: "acme-org", name: "new-name" });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(await res.text()).toBe("accepted");
    expect(sent[0]!.targetId).toBe(appRow.targetId);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_targets WHERE app_id = ?").get(appRow.id)).toEqual({ n: 1 });
    expect(
      db.raw.query("SELECT repo_owner, repo_name FROM review_targets WHERE id = ?").get(appRow.targetId),
    ).toEqual({ repo_owner: "acme-org", repo_name: "new-name" });
  });

  test("a repository with no target is ignored with 200 — zero enqueue, no ledger row", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = bodyFor({ id: 9999, owner: "other", name: "unknown-repo" });

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(deliveries(db, appRow.id)).toEqual([{ event_name: "pull_request", outcome: "ignored" }]);
    expect(ledgerCount(db, appRow.id)).toBe(0);
    expect(lastWebhookAt(db, appRow.id)).not.toBeNull();
    const fields = warn.mock.calls
      .map((call) => logFields(call[0]))
      .find((entry) => entry.event === "no_target_for_repo");
    expect(fields).toBeDefined();
    expect(fields!.detail).toContain("installation_id=123");
  });

  test("a bot with NO target ignores the delivery the same way", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [] });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(deliveries(db, appRow.id)).toEqual([{ event_name: "pull_request", outcome: "ignored" }]);
    expect(ledgerCount(db, appRow.id)).toBe(0);
    expect(warn.mock.calls.map((call) => logLine(call[0])).join("\n")).toContain("no_target_for_repo");
  });

  test("a first delivery onto a historical (NULL repo_id) row CLAIMS the id", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      targets: [{ repoId: null, repoOwner: "acme", repoName: "widgets" }],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = bodyFor({ id: 777, owner: "acme", name: "widgets" });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(await res.text()).toBe("accepted");
    expect(sent[0]!.targetId).toBe(appRow.targetId);
    expect(
      db.raw.query("SELECT repo_id, repo_owner, repo_name FROM review_targets WHERE id = ?").get(appRow.targetId),
    ).toEqual({ repo_id: 777, repo_owner: "acme", repo_name: "widgets" });
  });

  test("a payload without repository.id resolves by owner/name and claims nothing", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      targets: [{ repoId: null, repoOwner: "acme", repoName: "widgets" }],
    });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify({
      ...PR_PAYLOAD,
      repository: { name: "widgets", owner: { login: "acme" } },
    });

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(await res.text()).toBe("accepted");
    expect(sent[0]!.targetId).toBe(appRow.targetId);
    expect(db.raw.query("SELECT repo_id FROM review_targets WHERE id = ?").get(appRow.targetId)).toEqual({
      repo_id: null,
    });
  });

  test("the target's business pause suppresses the enqueue without reading the global flag", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewEnabled: 0 }] });
    db.raw.run("DROP TABLE server_flags");
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(deliveries(db, appRow.id)).toEqual([{ event_name: "pull_request", outcome: "paused" }]);
    expect(lastWebhookAt(db, appRow.id)).not.toBeNull();
    expect(warn.mock.calls.map((call) => logLine(call[0])).join("\n")).not.toContain("review_global_read_failed");
    const bot = db.raw.query("SELECT review_enabled FROM github_apps WHERE id = ?").get(appRow.id) as {
      review_enabled: number;
    };
    expect(bot.review_enabled).toBe(1);
  });

  test("a following target inherits the workspace pause over its own row", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{ reviewEnabled: 1 }] });
    db.raw.run("UPDATE review_targets SET follow_workspace_defaults = 1");
    db.raw.run("UPDATE workspaces SET default_review_enabled = 0 WHERE id = 'default'");
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect(deliveries(db, appRow.id)).toEqual([{ event_name: "pull_request", outcome: "paused" }]);
  });
});

describe("webhook install bookkeeping", () => {
  async function seedSharedBot(db: TestD1, slug: string): Promise<{ id: string; targetId: string }> {
    const row = await seedApp(db, { slug, secret: "secret-x" });
    db.raw.prepare("UPDATE review_bots SET scope = 'shared' WHERE id = ?").run(row.id);
    return { id: row.id, targetId: row.targetId };
  }

  function installationRows(
    db: TestD1,
  ): Array<{ app_id: string; installation_id: number; account_login: string | null; removed_at: string | null }> {
    return db.raw
      .query("SELECT app_id, installation_id, account_login, removed_at FROM github_app_installations")
      .all() as Array<{
      app_id: string;
      installation_id: number;
      account_login: string | null;
      removed_at: string | null;
    }>;
  }

  test("installation.created records the install for the bot and touches no target", async () => {
    const db = createMigratedTestD1();
    const app = await seedSharedBot(db, "app-x");
    const { queue, sent } = makeQueue();
    const body = JSON.stringify({ action: "created", installation: { id: 4242, account: { login: "acme" } } });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body, "installation"),
      makeEnv(db, { REVIEW_QUEUE: queue as never }),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(0);
    expect(installationRows(db)).toEqual([
      { app_id: app.id, installation_id: 4242, account_login: "acme", removed_at: null },
    ]);
  });

  test("a delivery under an installation with no matching repository is ignored", async () => {
    const db = createMigratedTestD1();
    await seedSharedBot(db, "app-x");
    const { queue, sent } = makeQueue();
    const body = JSON.stringify({
      ...PR_PAYLOAD,
      installation: { id: 9999 },
      repository: { id: 9999, name: "elsewhere", owner: { login: "stranger" } },
    });

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      await sigHeaders("secret-x", body),
      makeEnv(db, { REVIEW_QUEUE: queue as never }),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
  });
});

describe("settleRefusedAfterAttach — the settlement follows the attach", () => {
  test("settles nothing while the attach is still in flight, then settles once", async () => {
    let finishAttach!: () => void;
    const attach = new Promise<void>((resolve) => {
      finishAttach = resolve;
    });
    const settle = mock(async () => true);
    const warn = mock((_detail: string) => {});

    const settled = settleRefusedAfterAttach({ attach, settle, warn });

    expect(settle).toHaveBeenCalledTimes(0);
    expect(warn).toHaveBeenCalledTimes(0);

    finishAttach();
    await settled;

    expect(settle).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(0);
  });

  test("an already-finished attach settles immediately, and a settlement fault is one warn", async () => {
    const settle = mock(async () => {
      throw new Error("store down");
    });
    const warn = mock((_detail: string) => {});

    await settleRefusedAfterAttach({ attach: Promise.resolve(), settle, warn });

    expect(settle).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("store down");
  });

  test("a refusal settles from the head's confirmed proof against the App's real gate, with no adapter call", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", targets: [{}] });
    const target = db.raw
      .query("SELECT * FROM review_targets WHERE id = ?")
      .get(appRow.targetId) as ReviewTargetRow;
    const bot = db.raw.query("SELECT github_app_id FROM github_apps WHERE id = ?").get(appRow.id) as {
      github_app_id: number;
    };
    const scope = {
      appId: appRow.id,
      installationId: 123,
      owner: FIXTURE_REPO.owner,
      repo: FIXTURE_REPO.name,
      prNumber: 42,
    };
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    db.raw
      .prepare(
        `INSERT INTO review_publications
           (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
            payload_json, proof_json, attempts, recovery_state, created_ms, updated_ms, confirmed_ms)
         VALUES ('refused-proof', ?, 123, ?, ?, 42, ?, 'review', 'confirmed', ?, ?, 1, 'done', 1000, 1000, 1000)`,
      )
      .run(
        appRow.id,
        scope.owner,
        scope.repo,
        HEAD,
        JSON.stringify({ version: 1, artifact: { payload: { verdict: "ship it", tally: { scorePct: 85 } } } }),
        JSON.stringify({
          publicationId: "refused-proof",
          scope,
          headSha: HEAD,
          kind: "review",
          round: 1,
          commentId: 7,
          bodySha256: "b".repeat(64),
          confirmedMs: 1000,
        }),
      );
    let updateCalls = 0;
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          create: async (params: ChecksCreateParams) => ({
            data: {
              id: 4242,
              name: params.name,
              head_sha: params.head_sha,
              external_id: params.external_id,
              status: "queued",
              conclusion: null,
              app: { id: bot.github_app_id },
            },
          }),
          update: async () => {
            updateCalls += 1;
            throw new Error("the refusal lane must never call GitHub");
          },
          get: async () => {
            throw new Error("the refusal lane must never call GitHub");
          },
          listForRef: async () => {
            throw new Error("the refusal lane must never call GitHub");
          },
        },
      },
    };
    const adapter = createChecksAdapter({
      db: db as never,
      nowMs: () => Date.now(),
      getOctokit: async () => octokit,
    });
    const attached = await attachCheckAtAcceptance(
      { db: db as never, adapter, nowMs: () => Date.now() },
      {
        scope,
        githubAppId: bot.github_app_id,
        headSha: HEAD,
        triggeredBy: "pull_request",
        action: "opened",
        deliveryId: "refused-delivery",
      },
    );
    expect(attached.kind).toBe("attached");

    const settled = await refusalSkipSettlement({ db: db as never, target }).settleSkipped({
      scope,
      headSha: HEAD,
      triggeredBy: "pull_request",
      action: "opened",
      attachDeliveryId: "refused-delivery",
      reason: "review admission refused: pr-held",
    });

    expect(settled).toBe(true);
    const row = db.raw.query("SELECT * FROM review_checks WHERE head_sha = ?").get(HEAD) as {
      desired: string;
      observed: string;
      terminal_ms: number | null;
      holder: string | null;
    };
    expect(row.desired).toBe("success");
    expect(row.observed).toBe("unknown");
    expect(row.terminal_ms).toBeNull();
    expect(row.holder).toBeNull();
    expect(updateCalls).toBe(0);
  });
});

describe("POST /webhook/:workspaceId/:appId — the monthly RP ceiling", () => {
  const month = quotaMonth(new Date());

  function seedPro(db: TestD1): void {
    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES ('default', 'pro', 'active', datetime('now'), datetime('now'))`,
      )
      .run();
  }

  function seedUsage(db: TestD1, reviewId: string, rp: number, occurredAt = new Date().toISOString()): void {
    // `source = 'shared'`: the plan month now sums SHARED RP only, so a BYOK row
    // would not count against the shared bot's allowance.
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp, source)
         VALUES (?, 1, ?, 'default', ?, ?, 'shared')`,
      )
      .run(reviewId, `token-${reviewId}`, occurredAt, rp);
  }

  function setCeiling(db: TestD1, monthlyRp: number | null): void {
    db.raw.prepare("UPDATE quota_profile_plans SET monthly_rp = ? WHERE profile_id = 'quota-v1' AND plan_id = 'pro'").run(monthlyRp);
  }

  function seedCoveringCatalog(db: TestD1): void {
    db.raw
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
         ) VALUES ('cat-pro', 'pro', ?, 2900, 5, 10, 1, 1000000000, 0, 20, 500, ?)`,
      )
      .run("2026-10-24T00:00:00.000Z", "2026-10-24T00:00:00.000Z");
  }

  function seedCredits(db: TestD1, micros: number): void {
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('lot-topup', 'default', 'top_up', ?, ?, NULL, 1, NULL, NULL, '2026-10-24T00:00:00.000Z')`,
      )
      .run(micros, micros);
  }

  test("past the monthly RP ceiling, spendable Credits admit the shared bot; exhausted Credits refuse quota-plan", async () => {
    for (const [creditsMicros, expected] of [
      [3_000_000, "enqueued"],
      [0, "refused"],
    ] as const) {
      const db = createMigratedTestD1();
      seedPro(db);
      seedCoveringCatalog(db);
      setCeiling(db, 120);
      const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
      // A shared bot the workspace does not own: the monthly RP ceiling does not
      // refuse a shared candidate; Credits do.
      await mountExternalSharedBot(db, appRow.id, "default");
      db.raw.prepare("UPDATE review_targets SET review_level = 'deep' WHERE id = ?").run(appRow.targetId);
      seedUsage(db, "prior", 200);
      if (creditsMicros > 0) seedCredits(db, creditsMicros);
      const { queue, sent } = makeQueue();
      const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
      const body = JSON.stringify(PR_PAYLOAD);

      const res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
        env,
      );

      expect(res.status).toBe(200);
      if (expected === "enqueued") {
        expect(sent).toHaveLength(1);
        expect(db.raw.query("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 0 });
      } else {
        expect(sent).toHaveLength(0);
        expect(db.raw.query("SELECT COUNT(*) AS n FROM comment_trigger_claims").get()).toEqual({ n: 0 });
        expect(db.raw.query("SELECT COUNT(*) AS n FROM usage_events WHERE review_id <> 'prior'").get()).toEqual({ n: 0 });
        const failures = db.raw
          .query("SELECT stage, error, target_id FROM review_failures ORDER BY rowid")
          .all() as Array<{ stage: string; error: string; target_id: string }>;
        expect(failures).toHaveLength(1);
        expect(failures[0]!.stage).toBe(QUOTA_STAGE);
        expect(failures[0]!.target_id).toBe(appRow.targetId);
        expect(failures[0]!.error).toBe(CHECK_SUMMARIES.skippedByDelivery(QUOTA_PLAN_SKIP_REASON));
        const delivery = db.raw
          .query("SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
          .get(appRow.id) as { outcome: string };
        expect(delivery.outcome).toBe("skipped");
      }
    }
  });

  test("a target inheriting workspace default depth deep selects the deep-capable bot", async () => {
    const db = createMigratedTestD1();
    seedPro(db);
    seedCoveringCatalog(db);
    seedCredits(db, 3_000_000);
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    // Base deep 6 × multiplier 10 = 60 RP: the first bot's 30 RP ceiling admits
    // a standard review (20 RP) but not a deep one.
    const shallowBotId = await mountExternalSharedBot(db, appRow.id, "default", 30);
    const deepBotId = `bot-deep-${appRow.id}`;
    db.raw
      .prepare(
        `INSERT INTO review_bots
           (id, workspace_id, name, description, scope, shared_at, sandbox_image_id,
            multiplier, monthly_rp, deleted_at, created_at, updated_at)
         VALUES (?, 'provider', ?, NULL, 'shared', datetime('now'), 'omp', 10, 1000, NULL, datetime('now'), datetime('now'))`,
      )
      .run(deepBotId, deepBotId);
    db.raw
      .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, 'default', 2, ?)")
      .run(appRow.id, deepBotId);
    db.raw.prepare("UPDATE workspaces SET default_review_level = 'deep' WHERE id = 'default'").run();
    db.raw
      .prepare("UPDATE review_targets SET follow_workspace_defaults = 1 WHERE id = ?")
      .run(appRow.targetId);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook("/webhook/default/app-x", body, await sigHeaders("secret-x", body), env);

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.botRef).toEqual({ appId: appRow.id, botId: deepBotId });
    expect(sent[0]!.botRef.botId).not.toBe(shallowBotId);
  });

  test("a NULL ceiling is unlimited: no sum is read and nothing refuses", async () => {
    const db = createMigratedTestD1();
    seedPro(db);
    setCeiling(db, null);
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    seedUsage(db, "prior", 1_000_000);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 0 });
  });

  test("a pre-metering row (rp 0) contributes nothing to the ceiling", async () => {
    const db = createMigratedTestD1();
    seedPro(db);
    setCeiling(db, 6);
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw.prepare("UPDATE review_targets SET review_level = 'deep' WHERE id = ?").run(appRow.targetId);
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('pre-metering', 1, 'token-pre', 'default', ?)`,
      )
      .run(new Date().toISOString());
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("a previous month's spend never counts against this one", async () => {
    const db = createMigratedTestD1();
    seedPro(db);
    setCeiling(db, 6);
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x" });
    db.raw.prepare("UPDATE review_targets SET review_level = 'deep' WHERE id = ?").run(appRow.targetId);
    const before = new Date(Date.parse(month.startIso) - 1).toISOString();
    seedUsage(db, "last-month", 1000, before);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("a delivery that would fail BOTH gates records exactly ONE failure, of the ENTITLEMENT stage", async () => {
    const db = createMigratedTestD1();
    // Both gates fail for a shared bot: the Free workspace is not eligible for
    // one, and the month is spent. The relay checks eligibility first, so the
    // refusal is the eligibility one — and there is exactly one, never two rows.
    db.raw.prepare("UPDATE quota_profile_plans SET monthly_rp = 1 WHERE profile_id = 'quota-v1' AND plan_id = 'free'").run();
    seedUsage(db, "prior", 1000);
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", scope: "shared" });
    await mountExternalSharedBot(db, appRow.id, "default");
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const failures = db.raw
      .query("SELECT stage, error FROM review_failures ORDER BY rowid")
      .all() as Array<{ stage: string; error: string }>;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.stage).toBe(SHARED_BOT_ENTITLEMENT_STAGE);
    expect(failures[0]!.error).toBe(
      CHECK_SUMMARIES.skippedByDelivery(SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON),
    );
    // And the delivery row carries the same cause, not null.
    const delivery = db.raw
      .query("SELECT outcome, reason FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(appRow.id) as { outcome: string; reason: string | null };
    expect(delivery).toEqual({
      outcome: "skipped",
      reason: SHARED_BOT_ACCOUNT_AGE_UNVERIFIED_SKIP_REASON,
    });
  });

  test("a workspace that is BOTH out of Credits and capability-allowed records the quota stage", async () => {
    // The quota-only case, kept separate from the capability-first one above.
    const db = createMigratedTestD1();
    seedPro(db);
    seedCoveringCatalog(db);
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", scope: "shared" });
    await mountExternalSharedBot(db, appRow.id, "default");
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, DEPLOYMENT_MODE: "saas" });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const failures = db.raw.query("SELECT stage FROM review_failures ORDER BY rowid").all() as Array<{
      stage: string;
    }>;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.stage).toBe(QUOTA_STAGE);
  });

  test("self-hosted never meters and never refuses, even with a spent month", async () => {
    const db = createMigratedTestD1();
    setCeiling(db, 1);
    seedUsage(db, "prior", 1_000_000);
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = JSON.stringify(PR_PAYLOAD);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "pull_request" },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM review_failures").get()).toEqual({ n: 0 });
  });
});

describe("POST /webhook/:workspaceId/:appId — check_run.rerequested", () => {
  const RERUN_HEAD = "0123456789abcdef0123456789abcdef01234567";
  const RERUN_CHECK_RUN_ID = 4242;

  function checkRunPayload(
    checkRunId = RERUN_CHECK_RUN_ID,
    repo = FIXTURE_REPO,
    installationId = 123,
  ): string {
    return JSON.stringify({
      action: "rerequested",
      installation: { id: installationId },
      repository: { name: repo.name, owner: { login: repo.owner }, id: 555 },
      check_run: {
        id: checkRunId,
        head_sha: RERUN_HEAD,
        app: { id: 1000 },
        pull_requests: [{ number: 42 }],
      },
    });
  }

  async function seedAttachedCheck(
    db: TestD1,
    appRow: { id: string },
    repo: { owner: string; name: string } = FIXTURE_REPO,
  ): Promise<void> {
    const bot = db.raw.query("SELECT github_app_id FROM github_apps WHERE id = ?").get(appRow.id) as {
      github_app_id: number;
    };
    const octokit: ChecksOctokit = {
      rest: {
        checks: {
          create: async (params: ChecksCreateParams) => ({
            data: {
              id: RERUN_CHECK_RUN_ID,
              name: params.name,
              head_sha: params.head_sha,
              external_id: params.external_id,
              status: "queued",
              conclusion: null,
              app: { id: bot.github_app_id },
            },
          }),
          update: async () => {
            throw new Error("seed must never update");
          },
          get: async () => {
            throw new Error("seed must never get");
          },
          listForRef: async () => {
            throw new Error("seed must never list");
          },
        },
      },
    };
    const adapter = createChecksAdapter({
      db: db as never,
      nowMs: () => Date.now(),
      getOctokit: async () => octokit,
    });
    const attached = await attachCheckAtAcceptance(
      { db: db as never, adapter, nowMs: () => Date.now() },
      {
        scope: {
          appId: appRow.id,
          installationId: 123,
          owner: repo.owner,
          repo: repo.name,
          prNumber: 42,
        },
        githubAppId: bot.github_app_id,
        headSha: RERUN_HEAD,
        triggeredBy: "pull_request",
        action: "opened",
        deliveryId: "seed-delivery",
      },
    );
    if (attached.kind !== "attached") throw new Error(`check seed failed: ${JSON.stringify(attached)}`);
  }

  test("a mention and a rerequest are explicit intents", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const coordinator = makeCoordinator(3);
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, PR_COORDINATOR: coordinator.namespace });

    const mentionBody = JSON.stringify({
      action: "created",
      installation: { id: 123 },
      comment: { body: "@app-x please take another look", id: 900000001 },
      issue: { number: 42, pull_request: {}, user: { login: "test-owner" } },
      repository: { name: "test-repo", owner: { login: "test-owner" } },
      sender: { type: "User", login: "test-owner" },
    });
    const mentionRes = await postWebhook(
      "/webhook/default/app-x",
      mentionBody,
      { "x-hub-signature-256": await signatureFor("secret-x", mentionBody), "x-github-event": "issue_comment" },
      env,
    );
    expect(mentionRes.status).toBe(200);

    const rerunBody = checkRunPayload();
    const rerunRes = await postWebhook(
      "/webhook/default/app-x",
      rerunBody,
      { "x-hub-signature-256": await signatureFor("secret-x", rerunBody), "x-github-event": "check_run" },
      env,
    );
    expect(rerunRes.status).toBe(200);

    expect(coordinator.pushes.map((intent) => intent.kind)).toEqual(["explicit", "explicit"]);
    expect(coordinator.pushes[0]!.payload.triggered_by).toBe("issue_comment");
    expect(coordinator.pushes[1]!.payload.triggered_by).toBe("check_run");
    expect(queue.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  test("a rerequested run backed by a review_checks row enqueues a check_run job and attaches a fresh attempt", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "check_run" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    const { attachDeliveryId, ...queued } = sent[0]!;
    expect(attachDeliveryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(queued).toEqual({
      installation_id: 123,
      owner: "test-owner",
      repo: "test-repo",
      pr_number: 42,
      head_sha: RERUN_HEAD,
      action: "rerequested",
      triggered_by: "check_run",
      rerun_check_run_id: RERUN_CHECK_RUN_ID,
      botRef: { appId: appRow.id, botId: appRow.id },
      targetId: appRow.targetId,
    });
    const attempts = db.raw
      .query("SELECT triggered_by, action, check_run_id FROM review_checks ORDER BY created_ms")
      .all() as Array<{ triggered_by: string; action: string; check_run_id: number | null }>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ triggered_by: "pull_request", check_run_id: RERUN_CHECK_RUN_ID });
    expect(attempts[1]).toMatchObject({ triggered_by: "check_run", action: "rerequested" });
  });

  test("a rerequested run with a newer watermark head enqueues the watermark head, not the run's own", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const NEWER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, target_id, owner, repo, pr_number, state, head_sha, head_at)
         VALUES ('pr-rerun-42', ?, ?, ?, ?, 42, 'open', ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(appRow.id, appRow.targetId, FIXTURE_REPO.owner, FIXTURE_REPO.name, NEWER_HEAD);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "check_run" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      pr_number: 42,
      head_sha: NEWER_HEAD,
      rerun_check_run_id: RERUN_CHECK_RUN_ID,
      triggered_by: "check_run",
    });
    const attempts = db.raw
      .query("SELECT triggered_by, head_sha FROM review_checks ORDER BY created_ms")
      .all() as Array<{ triggered_by: string; head_sha: string }>;
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({ triggered_by: "check_run", head_sha: NEWER_HEAD });
  });

  test("a redelivered rerequested event never enqueues twice — even after the PR head moves", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-1",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);

    // The PR head advances, then GitHub redelivers the ORIGINAL Re-run delivery:
    // the resolved head now differs, so only the delivery id can dedup it.
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, target_id, owner, repo, pr_number, state, head_sha, head_at)
         VALUES ('pr-rerun-redelivery', ?, ?, ?, ?, 42, 'open', 'fedcba9876543210fedcba9876543210fedcba98', '2099-01-01T00:00:00.000Z')`,
      )
      .run(appRow.id, appRow.targetId, FIXTURE_REPO.owner, FIXTURE_REPO.name);

    const second = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("ignored");
    expect(sent).toHaveLength(1);
  });

  test("an abandoned rerun passes the delivery guard and enqueues its replacement", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-abandoned",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);

    // The settlement lane abandons THIS rerun delivery after its enqueue.
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(sent[0]!), "attempt-rerun-abandoned", 1_000);

    // The header guard must NOT skip: the abandoned rerun reaches admission and
    // starts the delivery's one replacement generation.
    const second = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("accepted");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.attachDeliveryId).toStartWith("replacement:");
    expect(deliveryKeyOf(sent[1]!)).not.toBe(deliveryKeyOf(sent[0]!));
  });

  test("a rerun guard abandonment read fault cannot skip on the stored header", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-fault",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);

    // The header key IS stored; only the abandonment read faults. The guard may
    // not answer 200 ignored — admission owns the retry.
    const faulty: RouteEnv = {
      ...env,
      DB: failingDb(db, (query) => query.includes("FROM review_settlement_abandonments")) as never,
    };
    const second = await postWebhook("/webhook/default/app-x", body, headers, faulty);
    expect(second.status).toBe(503);
    expect(sent).toHaveLength(1);
  });

  // F-021: the marker, not the request's freshly resolved head, names the
  // delivery that was admitted.
  test("an abandoned rerun redelivered under a watermark fault recovers the admitted head", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const NEWER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, target_id, owner, repo, pr_number, state, head_sha, head_at)
         VALUES ('pr-rerun-head-b', ?, ?, ?, ?, 42, 'open', ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(appRow.id, appRow.targetId, FIXTURE_REPO.owner, FIXTURE_REPO.name, NEWER_HEAD);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-head-b",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent[0]).toMatchObject({ head_sha: NEWER_HEAD });
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(sent[0]!), "attempt-rerun-head-b", 1_000);

    // The redelivery cannot read the watermark and falls back to the run's own
    // head (A): the admitted head B is still the abandoned delivery.
    const faulty: RouteEnv = {
      ...env,
      DB: failingDb(db, (query) => query.includes("SELECT head_sha, head_at FROM pull_requests")) as never,
    };
    const second = await postWebhook("/webhook/default/app-x", body, headers, faulty);

    expect(second.status).toBe(200);
    expect(await second.text()).toBe("accepted");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.head_sha).toBe(NEWER_HEAD);
    expect(sent[1]!.attachDeliveryId).toStartWith("replacement:");
  });

  test("an abandoned rerun redelivered after the watermark advances recovers the admitted head, and the replacement then skips", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const NEWER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
    const ADVANCED_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, target_id, owner, repo, pr_number, state, head_sha, head_at)
         VALUES ('pr-rerun-advance', ?, ?, ?, ?, 42, 'open', ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(appRow.id, appRow.targetId, FIXTURE_REPO.owner, FIXTURE_REPO.name, NEWER_HEAD);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-advance",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent[0]).toMatchObject({ head_sha: NEWER_HEAD });
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(sent[0]!), "attempt-rerun-advance", 1_000);
    db.raw
      .prepare("UPDATE pull_requests SET head_sha = ? WHERE target_id = ? AND pr_number = 42")
      .run(ADVANCED_HEAD, appRow.targetId);

    const second = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("accepted");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.head_sha).toBe(NEWER_HEAD);
    expect(sent[1]!.attachDeliveryId).toStartWith("replacement:");

    // The marker now names the replacement generation; a healthy redelivery of
    // it skips instead of minting another.
    const third = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(third.status).toBe(200);
    expect(await third.text()).toBe("ignored");
    expect(sent).toHaveLength(2);
  });

  // F-022: a one-shot D1 fault must not let a signed healthy duplicate send.
  test("a one-shot rerun guard read fault sends nothing and answers 503", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const kvStore = new Map<string, string>();
    const env: RouteEnv = {
      IDEMPOTENCY_KV: {
        get: async (key: string) => kvStore.get(key) ?? null,
        put: async (key: string, value: string) => {
          kvStore.set(key, value);
        },
      } as never,
      REVIEW_QUEUE: queue as never,
      DB: db as never,
      DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
      DEPLOYMENT_MODE: "self-hosted",
    };
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-one-shot",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    // The head-wide claim is gone; only the rerun marker remains, and its one
    // abandonment read faults.
    for (const key of [...kvStore.keys()]) {
      if (!key.startsWith("check-rerun-delivery:")) kvStore.delete(key);
    }
    const faulty: RouteEnv = {
      ...env,
      DB: onceFailingDb(db, (query) => query.includes("FROM review_settlement_abandonments")) as never,
    };

    const second = await postWebhook("/webhook/default/app-x", body, headers, faulty);

    expect(second.status).toBe(503);
    expect(await second.text()).toContain("redeliver");
    expect(sent).toHaveLength(1);
  });

  // F-022 (legacy): a bare "1" may only skip on a SUCCESSFUL abandonment read;
  // a fault must retry instead of falling through to admission's second read.
  test("a one-shot legacy marker abandonment fault sends nothing and answers 503", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const kvStore = new Map<string, string>();
    const env: RouteEnv = {
      IDEMPOTENCY_KV: {
        get: async (key: string) => kvStore.get(key) ?? null,
        put: async (key: string, value: string) => {
          kvStore.set(key, value);
        },
      } as never,
      REVIEW_QUEUE: queue as never,
      DB: db as never,
      DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
      DEPLOYMENT_MODE: "self-hosted",
    };
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-legacy-fault",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    // Downgrade the marker to the pre-versioning value and drop the head-wide
    // claim, so admission would find no KV hit and a second (successful) read.
    for (const key of [...kvStore.keys()]) {
      if (key.startsWith("check-rerun-delivery:")) kvStore.set(key, "1");
      else kvStore.delete(key);
    }
    const faulty: RouteEnv = {
      ...env,
      DB: onceFailingDb(db, (query) => query.includes("FROM review_settlement_abandonments")) as never,
    };

    const second = await postWebhook("/webhook/default/app-x", body, headers, faulty);

    expect(second.status).toBe(503);
    expect(await second.text()).toContain("redeliver");
    expect(sent).toHaveLength(1);
  });

  // F-023: a supported-version marker missing any identity field is unreadable.
  test("a signed v1 marker missing an identity field answers 503 with no send", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const kvStore = new Map<string, string>();
    const env: RouteEnv = {
      IDEMPOTENCY_KV: {
        get: async (key: string) => kvStore.get(key) ?? null,
        put: async (key: string, value: string) => {
          kvStore.set(key, value);
        },
      } as never,
      REVIEW_QUEUE: queue as never,
      DB: db as never,
      DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
      DEPLOYMENT_MODE: "self-hosted",
    };
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-incomplete-marker",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    const markerKey = [...kvStore.keys()].find((key) => key.startsWith("check-rerun-delivery:"));
    expect(markerKey).toBeDefined();
    const complete = kvStore.get(markerKey!)!;

    for (const field of ["head_sha", "attachDeliveryId", "botRef"] as const) {
      const marker = JSON.parse(complete) as { v: number; payload: Record<string, unknown> };
      if (field === "botRef") marker.payload.botRef = {};
      else delete marker.payload[field];
      kvStore.set(markerKey!, JSON.stringify(marker));

      const res = await postWebhook("/webhook/default/app-x", body, headers, env);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("redeliver");
      expect(sent).toHaveLength(1);
    }
  });

  // F-025: the marker must carry the signed rerun id, and the replay must
  // prove it equals THIS event's id; otherwise admission can lose the rerun
  // claim key and let the ordinary head's `done` suppress the replacement.
  test("a signed v1 marker missing or mismatching the rerun id answers 503 with no send", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const kvStore = new Map<string, string>();
    const env: RouteEnv = {
      IDEMPOTENCY_KV: {
        get: async (key: string) => kvStore.get(key) ?? null,
        put: async (key: string, value: string) => {
          kvStore.set(key, value);
        },
      } as never,
      REVIEW_QUEUE: queue as never,
      DB: db as never,
      DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
      DEPLOYMENT_MODE: "self-hosted",
    };
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-missing-id",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    // The admitted rerun is abandoned, and the ordinary head-wide claim is
    // DONE: a marker that loses the rerun id would be skipped at admission.
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(sent[0]!), "attempt-rerun-missing-id", 1_000);
    kvStore.set(
      idemKey({
        installation_id: sent[0]!.installation_id,
        owner: sent[0]!.owner,
        repo: sent[0]!.repo,
        pr_number: sent[0]!.pr_number,
        head_sha: sent[0]!.head_sha!,
      }),
      IDEM_DONE,
    );
    const markerKey = [...kvStore.keys()].find((key) => key.startsWith("check-rerun-delivery:"));
    expect(markerKey).toBeDefined();
    const complete = kvStore.get(markerKey!)!;

    for (const rerunId of [undefined, RERUN_CHECK_RUN_ID + 1]) {
      const marker = JSON.parse(complete) as { v: number; payload: Record<string, unknown> };
      if (rerunId === undefined) delete marker.payload.rerun_check_run_id;
      else marker.payload.rerun_check_run_id = rerunId;
      kvStore.set(markerKey!, JSON.stringify(marker));

      const res = await postWebhook("/webhook/default/app-x", body, headers, env);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("redeliver");
      expect(sent).toHaveLength(1);
    }
  });

  // F-024: the admitted head survives a head advance; the newly selected bot runs.
  test("a bot switched before redelivery keeps the admitted head and enqueues the current bot", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    seedBot(db, "app-y", 1001);
    const NEWER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
    const ADVANCED_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    db.raw
      .prepare(
        `INSERT INTO pull_requests (id, app_id, target_id, owner, repo, pr_number, state, head_sha, head_at)
         VALUES ('pr-rerun-bot-switch', ?, ?, ?, ?, 42, 'open', ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(appRow.id, appRow.targetId, FIXTURE_REPO.owner, FIXTURE_REPO.name, NEWER_HEAD);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-bot-switch",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent[0]).toMatchObject({ head_sha: NEWER_HEAD, botRef: { appId: appRow.id, botId: appRow.id } });
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(sent[0]!), "attempt-rerun-bot-switch", 1_000);
    // The route now selects another bot for the same App and target, and the
    // watermark advances so only the marker can name the admitted head.
    db.raw
      .prepare("UPDATE app_install_bots SET bot_id = ? WHERE github_app_id = ? AND workspace_id = 'default'")
      .run("app-y", appRow.id);
    db.raw
      .prepare("UPDATE pull_requests SET head_sha = ? WHERE target_id = ? AND pr_number = 42")
      .run(ADVANCED_HEAD, appRow.targetId);

    const second = await postWebhook("/webhook/default/app-x", body, headers, env);

    expect(second.status).toBe(200);
    expect(await second.text()).toBe("accepted");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.head_sha).toBe(NEWER_HEAD);
    expect(sent[1]!.botRef).toEqual({ appId: appRow.id, botId: "app-y" });
    expect(sent[1]!.attachDeliveryId).toStartWith("replacement:");
  });

  // F-019: the replacement UPDATE commits, its reply is lost, and the manual
  // redelivery must reuse the persisted id.
  test("a replacement UPDATE whose reply is lost answers 503, and the redelivery reuses the persisted id", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
      "x-github-delivery": "delivery-rerun-reply-lost",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(await first.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    db.raw
      .prepare(
        `INSERT INTO review_settlement_abandonments (delivery_key, attempt_id, created_ms)
         VALUES (?, ?, ?)`,
      )
      .run(deliveryKeyOf(sent[0]!), "attempt-rerun-reply-lost", 1_000);

    const faulty: RouteEnv = { ...env, DB: replyLostDb(db) as never };
    const second = await postWebhook("/webhook/default/app-x", body, headers, faulty);

    expect(second.status).toBe(503);
    expect(await second.text()).toContain("redeliver");
    expect(sent).toHaveLength(1);
    const persistedRow = db.raw
      .prepare("SELECT replacement_attach_delivery_id FROM review_settlement_abandonments WHERE delivery_key = ?")
      .get(deliveryKeyOf(sent[0]!)) as { replacement_attach_delivery_id: string | null } | null;
    const persisted = persistedRow?.replacement_attach_delivery_id;
    if (persisted === null || persisted === undefined) throw new Error("the replacement id was not persisted");

    const third = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(third.status).toBe(200);
    expect(await third.text()).toBe("accepted");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.attachDeliveryId).toBe(persisted);
  });

  test("a rerun of a renamed repository enqueues under the delivery's current owner/repo", async () => {
    const db = createMigratedTestD1();
    const current = { owner: "new-owner", name: "new-name" };
    const appRow = await seedApp(db, {
      slug: "app-x",
      secret: "secret-x",
      githubAppId: 1000,
      targets: [{ repoId: 555, repoOwner: current.owner, repoName: current.name }],
    });
    // The Check was created before the rename; the delivery names today's repo.
    await seedAttachedCheck(db, appRow, { owner: "old-owner", name: "old-name" });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload(RERUN_CHECK_RUN_ID, current);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "check_run" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      owner: current.owner,
      repo: current.name,
      pr_number: 42,
      head_sha: RERUN_HEAD,
      triggered_by: "check_run",
      rerun_check_run_id: RERUN_CHECK_RUN_ID,
      targetId: appRow.targetId,
    });
  });

  test("a rerun whose attempt row predates a reinstall enqueues under the DELIVERY's installation_id", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    // The Check was created under installation 123; the App has since been
    // reinstalled and this delivery arrives under installation 999.
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload(RERUN_CHECK_RUN_ID, FIXTURE_REPO, 999);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "check_run" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      installation_id: 999,
      owner: FIXTURE_REPO.owner,
      repo: FIXTURE_REPO.name,
      pr_number: 42,
      head_sha: RERUN_HEAD,
      triggered_by: "check_run",
      rerun_check_run_id: RERUN_CHECK_RUN_ID,
    });
  });

  test("a rerequested run with no review_checks row is 200 ignored — zero enqueue, delivery recorded ignored", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload(9999);

    const res = await postWebhook(
      "/webhook/default/app-x",
      body,
      { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "check_run" },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const delivery = db.raw
      .query("SELECT event_name, outcome FROM webhook_deliveries WHERE app_id = ?")
      .get(appRow.id) as { event_name: string; outcome: string };
    expect(delivery).toEqual({ event_name: "check_run", outcome: "ignored" });
  });

  test("a redelivery of the same check_run id enqueues once — the rerun claim dedups it", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never });
    const body = checkRunPayload();
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "check_run",
    };

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    const second = await postWebhook("/webhook/default/app-x", body, headers, env);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("a faulted review_checks lookup is 200 ignored with only check_rerun_lookup_failed — never reported as no_attempt", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: "app-x", secret: "secret-x", githubAppId: 1000 });
    await seedAttachedCheck(db, appRow);
    const { queue, sent } = makeQueue();
    const env = makeEnv(
      failingDb(db, (query) => query.includes("WHERE github_app_id = ? AND check_run_id = ?")),
      { REVIEW_QUEUE: queue as never },
    );
    const body = checkRunPayload();

    const { warn, stop } = captureWarn();
    let res: Response;
    try {
      res = await postWebhook(
        "/webhook/default/app-x",
        body,
        { "x-hub-signature-256": await signatureFor("secret-x", body), "x-github-event": "check_run" },
        env,
      );
    } finally {
      stop();
    }

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored");
    expect(sent).toHaveLength(0);
    const lines = warn.mock.calls.map((call) => logFields(call[0]));
    expect(lines.some((entry) => entry.event === "check_rerun_lookup_failed")).toBe(true);
    expect(lines.some((entry) => entry.event === "check_rerun_no_attempt")).toBe(false);
    const delivery = db.raw
      .query("SELECT event_name, outcome FROM webhook_deliveries WHERE app_id = ?")
      .get(appRow.id) as { event_name: string; outcome: string };
    expect(delivery).toEqual({ event_name: "check_run", outcome: "ignored" });
  });
});

describe("webhook ingress identity — a redelivery reads its own abandonment (F-013)", () => {
  test("the delivery header is the key admission and the queued handoff share", async () => {
    const db = createMigratedTestD1();
    await seedApp(db, { slug: "app-x", secret: "secret-x" });
    const { kv, store } = makeKv();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });
    const body = JSON.stringify(PR_PAYLOAD);
    const headers = {
      "x-hub-signature-256": await signatureFor("secret-x", body),
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-1",
    };
    const claimKey = idemKey({
      installation_id: 123,
      owner: "test-owner",
      repo: "test-repo",
      pr_number: 42,
      head_sha: "abc123",
    });

    const first = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(first.status).toBe(200);
    expect(sent).toHaveLength(1);
    // The hook does NOT mint a fresh UUID for a webhook: the queued identity is
    // the delivery id GitHub will send again on a redelivery.
    expect(sent[0]!.attachDeliveryId).toBe("delivery-1");
    expect(store.get(claimKey)).toBe("1");

    // The delivery's attempt is frozen from THAT queue body, then abandoned: its
    // settlement started and its host died before the effects landed.
    const attemptId = "attempt-ingress";
    const queued = sent[0]!;
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(queued),
      attemptId,
      payload: queued,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 2_000,
    });
    db.raw.prepare("UPDATE review_attempt_handoffs SET settling_ms = 3000 WHERE attempt_id = ?").run(attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES (?, 'persisted', 1000, 2000, 2500, '{"run":{"stdout":"","exitCode":0}}', 'persisted')`,
      )
      .run(attemptId);
    const routeQueue = { send: async () => {} };
    await reconcileReviewRoute({ ...env, DB: db as never, REVIEW_QUEUE: routeQueue as never }, 3_000 + 5 * 60_000 + 1);

    const abandonment = db.raw
      .query("SELECT COUNT(*) AS n FROM review_settlement_abandonments WHERE delivery_key = ?")
      .get(deliveryKeyOf(queued)) as { n: number };
    expect(abandonment.n).toBe(1);
    expect(store.get(claimKey)).toBe("1");

    // GitHub redelivers the SAME event over the stale `1`: the abandonment is the
    // delivery's own, so admission lets it through — under the delivery's ONE
    // replacement generation, never the abandoned delivery's own key.
    const second = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.attachDeliveryId).toStartWith("replacement:");
    expect(deliveryKeyOf(sent[1]!)).not.toBe(deliveryKeyOf(queued));

    // A second redelivery reuses that same replacement id: repeated deliveries
    // name ONE replacement delivery, so the consumer cannot start a second attempt.
    const repeated = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(repeated.status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.attachDeliveryId).toBe(sent[1]!.attachDeliveryId);

    // An UNRELATED delivery of the same head carries a different id: its key has
    // no abandonment, so the stale claim still skips it.
    const unrelated = { ...headers, "x-github-delivery": "delivery-2" };
    const third = await postWebhook("/webhook/default/app-x", body, unrelated, env);
    expect(third.status).toBe(200);
    expect(sent).toHaveLength(3);

    // `done` still outranks any abandonment: a completed review is never re-run.
    store.set(claimKey, "done");
    const done = await postWebhook("/webhook/default/app-x", body, headers, env);
    expect(done.status).toBe(200);
    expect(sent).toHaveLength(3);
  });

  test("one replacement generation reaches the consumer start seam; a duplicate delivery starts no second attempt", async () => {
    // The seeded App (id = TEST_APP_ID, webhook secret `whsec-consumer-test`)
    // serves this webhook AND the consumer, so the captured queue payload is run
    // through the real start seam on the same D1.
    const db = await createSeededTestD1();
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
         VALUES ('review.route.workflow', 'on', datetime('now'))`,
      )
      .run();
    const { kv, store } = makeKv();
    const { queue, sent } = makeQueue();
    const env = makeEnv(db, { REVIEW_QUEUE: queue as never, IDEMPOTENCY_KV: kv as never });
    const body = JSON.stringify({
      action: "opened",
      number: 42,
      installation: { id: 123 },
      pull_request: { number: 42, state: "open", head: { sha: SHA }, user: { login: "alice" } },
      repository: { id: 4242, name: "widgets", owner: { login: "acme" } },
    });
    const headers = {
      "x-hub-signature-256": await signatureFor("whsec-consumer-test", body),
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-seam",
    };
    const claimKey = idemKey({ installation_id: 123, owner: "acme", repo: "widgets", pr_number: 42, head_sha: SHA });

    const first = await postWebhook(`/webhook/default/${TEST_APP_ID}`, body, headers, env);
    expect(first.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachDeliveryId).toBe("delivery-seam");

    // The delivery's attempt is frozen from THAT queue body, then abandoned: its
    // settlement started and its host died before the effects landed.
    const attemptId = "attempt-seam";
    const abandoned = sent[0]!;
    await reserveAttemptHandoff(db as never, {
      deliveryKey: deliveryKeyOf(abandoned),
      attemptId,
      payload: abandoned,
      nowMs: 1_000,
      createdMs: 1_000,
      enqueuedMs: 0,
      deadlineMs: 2_000,
    });
    db.raw.prepare("UPDATE review_attempt_handoffs SET settling_ms = 3000 WHERE attempt_id = ?").run(attemptId);
    db.raw
      .prepare(
        `INSERT INTO review_launches
           (attempt_id, state, claimed_at_ms, launched_at_ms, persisted_at_ms, result_json, result_outcome)
         VALUES (?, 'persisted', 1000, 2000, 2500, '{"run":{"stdout":"","exitCode":0}}', 'persisted')`,
      )
      .run(attemptId);
    await reconcileReviewRoute(
      { ...env, DB: db as never, REVIEW_QUEUE: { send: async () => {} } as never },
      3_000 + 5 * 60_000 + 1,
    );
    expect(store.get(claimKey)).toBe("1");

    const redelivery = await postWebhook(`/webhook/default/${TEST_APP_ID}`, body, headers, env);
    expect(redelivery.status).toBe(200);
    expect(sent).toHaveLength(2);
    const replacement = sent[1]!;
    expect(replacement.attachDeliveryId).toStartWith("replacement:");
    expect(deliveryKeyOf(replacement)).not.toBe(deliveryKeyOf(abandoned));

    // The captured replacement reaches the start seam ONCE.
    const h = createConsumerHarness();
    const { createReviewConsumer } = await loadConsumer();
    const starts: string[] = [];
    const consumer = createReviewConsumer(await h.makeEnv({ DB: db as never }), h.testLog, {
      ...h.overrides,
      startAttempt: async (_deps, ref) => {
        starts.push(ref.attemptId);
      },
    });
    await consumer(h.makeBatch(replacement));
    expect(starts).toHaveLength(1);
    expect(h.messageAckCalls).toHaveLength(1);
    expect(h.sandbox.calls).toHaveLength(0);
    const created = await readAttemptHandoff(db as never, deliveryKeyOf(replacement));
    expect(created?.state).toBe("created");
    expect(created?.attemptId).not.toBe(attemptId);

    // A duplicate queue delivery of the SAME replacement payload finds the
    // `created` handoff and acks without a second paid start.
    await consumer(h.makeBatch(replacement));
    expect(starts).toHaveLength(1);
    expect(h.messageAckCalls).toHaveLength(2);

    // The abandoned handoff keeps its own identity: recovery finished that
    // settlement, and the replacement never reused or rewrote its row.
    const original = await readAttemptHandoff(db as never, deliveryKeyOf(abandoned));
    expect(original?.attemptId).toBe(attemptId);
    expect(original?.settledMs).not.toBeNull();

    // An unrelated same-head delivery still skips on the stale claim, and `done`
    // still outranks the abandonment — neither re-enqueues.
    const unrelated = { ...headers, "x-github-delivery": "delivery-unrelated" };
    const unrelatedRes = await postWebhook(`/webhook/default/${TEST_APP_ID}`, body, unrelated, env);
    expect(unrelatedRes.status).toBe(200);
    expect(sent).toHaveLength(2);
    store.set(claimKey, "done");
    const doneRes = await postWebhook(`/webhook/default/${TEST_APP_ID}`, body, headers, env);
    expect(doneRes.status).toBe(200);
    expect(sent).toHaveLength(2);
  });
});

const INLINE_APP = "app-x";
const INLINE_SECRET = "secret-x";
const INLINE_PARENT_ID = 1111;
const INLINE_REPLY_ID = 2222;

type FetchCall = { url: string; init?: RequestInit };

function seedInlineThread(
  db: TestD1,
  appId: string,
  targetId: string,
  opts: {
    commentId?: number;
    publicationId?: string;
    findingRowId?: string;
    findingId?: string;
    threadId?: string;
  } = {},
): void {
  const commentId = opts.commentId ?? INLINE_PARENT_ID;
  const publicationId = opts.publicationId ?? "pub-inline-route";
  const findingRowId = opts.findingRowId ?? "row-inline-route";
  const findingId = opts.findingId ?? "finding-inline-route";
  const threadId = opts.threadId ?? "thread-inline-route";
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, ?, 123, ?, ?, 42, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(publicationId, appId, FIXTURE_REPO.owner, FIXTURE_REPO.name, SHA);
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 123, ?, ?, 42, ?, '{}', ?, ?, ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(
      findingRowId,
      appId,
      FIXTURE_REPO.owner,
      FIXTURE_REPO.name,
      findingId,
      publicationId,
      publicationId,
      SHA,
      SHA,
      targetId,
    );
  db.raw
    .prepare(
      `INSERT INTO review_threads
         (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
          original_sha, round, intent_json, comment_id, resolution_state, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, 123, ?, ?, 42, ?, 1, '{}', ?, 'pending', 1000, 1000)`,
    )
    .run(
      threadId,
      findingRowId,
      publicationId,
      appId,
      FIXTURE_REPO.owner,
      FIXTURE_REPO.name,
      SHA,
      commentId,
    );
}

function inlineCommentBody(
  overrides: {
    body?: string;
    authorAssociation?: string | null;
    sender?: { type?: string; login?: string };
    prAuthorLogin?: string | null;
    ownerLogin?: string;
    repoName?: string;
  } = {},
): string {
  return JSON.stringify({
    action: "created",
    installation: { id: 123 },
    repository: {
      name: overrides.repoName ?? FIXTURE_REPO.name,
      owner: { login: overrides.ownerLogin ?? FIXTURE_REPO.owner },
    },
    pull_request: {
      number: 42,
      user: overrides.prAuthorLogin === null ? null : { login: overrides.prAuthorLogin ?? "alice" },
    },
    comment: {
      id: INLINE_REPLY_ID,
      body: overrides.body ?? `@${INLINE_APP} false-positive fix typo`,
      in_reply_to_id: INLINE_PARENT_ID,
      author_association:
        overrides.authorAssociation === undefined ? "MEMBER" : overrides.authorAssociation,
    },
    sender: overrides.sender ?? { type: "User", login: "alice" },
  });
}

async function setValidPrivateKey(db: TestD1, appId: string): Promise<void> {
  const box = createSecretbox(TEST_KEY);
  const pem = await testAppPem();
  db.raw
    .prepare("UPDATE github_apps SET private_key_enc = ? WHERE id = ?")
    .run(await box.encryptSecret(pem, `github_apps.private_key_enc:${appId}`), appId);
}

function stubInlineGitHubFetch(reactionStatus: number, calls: FetchCall[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    if (url.endsWith("/access_tokens")) {
      return new Response(
        JSON.stringify({
          token: "ghs_inline",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: {
            contents: "write",
            metadata: "read",
            pull_requests: "write",
            issues: "write",
            checks: "write",
          },
          repository_selection: "selected",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith(`/pulls/comments/${INLINE_REPLY_ID}/reactions`)) {
      const payload =
        reactionStatus >= 200 && reactionStatus < 300
          ? { content: "+1" }
          : { message: "reaction failed" };
      return new Response(JSON.stringify(payload), {
        status: reactionStatus,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

async function withStubbedFetch<T>(fetchImpl: typeof fetch, work: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await work();
  } finally {
    globalThis.fetch = original;
  }
}

function inlineFeedbackRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .query(
      `SELECT workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
              signal, note, created_by
         FROM finding_feedback
        ORDER BY rowid`,
    )
    .all() as Array<Record<string, unknown>>;
}

function latestInlineDelivery(
  db: TestD1,
  appId: string,
): { event_name: string; outcome: string; reason: string | null } | null {
  return (
    (db.raw
      .query("SELECT event_name, outcome, reason FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(appId) as { event_name: string; outcome: string; reason: string | null } | null) ?? null
  );
}

describe("POST /webhook/:workspaceId/:appId — pull_request_review_comment inline feedback", () => {
  test("valid signed reply records feedback, attempts +1 reaction and records delivery ok", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: INLINE_APP, secret: INLINE_SECRET });
    await setValidPrivateKey(db, appRow.id);
    seedInlineThread(db, appRow.id, appRow.targetId);
    const calls: FetchCall[] = [];
    const body = inlineCommentBody();
    const headers = await sigHeaders(INLINE_SECRET, body, "pull_request_review_comment");

    const res = await withStubbedFetch(stubInlineGitHubFetch(201, calls), () =>
      postWebhook(`/webhook/default/${INLINE_APP}`, body, headers, makeEnv(db)),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(inlineFeedbackRows(db)).toEqual([
      {
        workspace_id: "default",
        target_id: appRow.targetId,
        review_finding_id: "row-inline-route",
        owner: FIXTURE_REPO.owner,
        repo: FIXTURE_REPO.name,
        pr_number: 42,
        finding_id: "finding-inline-route",
        signal: "false_positive",
        note: "fix typo",
        created_by: "github:alice",
      },
    ]);
    expect(latestInlineDelivery(db, appRow.id)).toEqual({
      event_name: "pull_request_review_comment",
      outcome: "ok",
      reason: null,
    });
    const accessCall = calls.find((call) => call.url.endsWith("/access_tokens"));
    expect(accessCall).toBeDefined();
    // Repository-scoped review-write grant: only this repository and the review-write permission set.
    expect(accessCall!.url).toBe(
      "https://api.github.com/app/installations/123/access_tokens",
    );
    expect(JSON.parse(String(accessCall!.init?.body))).toMatchObject({
      repositories: [FIXTURE_REPO.name],
      permissions: {
        contents: "write",
        metadata: "read",
        pull_requests: "write",
        issues: "write",
        checks: "write",
      },
    });
    const reaction = calls.find((call) =>
      call.url.endsWith(`/pulls/comments/${INLINE_REPLY_ID}/reactions`),
    );
    expect(reaction).toBeDefined();
    expect(reaction!.url).toBe(
      `https://api.github.com/repos/${FIXTURE_REPO.owner}/${FIXTURE_REPO.name}/pulls/comments/${INLINE_REPLY_ID}/reactions`,
    );
    expect(reaction!.init?.method).toBe("POST");
    const reactionHeaders = new Headers(reaction!.init?.headers);
    expect(reactionHeaders.get("authorization")).toBe("Bearer ghs_inline");
    expect(reactionHeaders.get("user-agent")).toBe("mstar-inspector");
    expect(JSON.parse(String(reaction!.init?.body))).toEqual({ content: "+1" });
  });

  test("reaction failure still records feedback, answers 200 and delivery ok", async () => {
    const db = createMigratedTestD1();
    const appRow = await seedApp(db, { slug: INLINE_APP, secret: INLINE_SECRET });
    await setValidPrivateKey(db, appRow.id);
    seedInlineThread(db, appRow.id, appRow.targetId);
    const calls: FetchCall[] = [];
    const body = inlineCommentBody();
    const headers = await sigHeaders(INLINE_SECRET, body, "pull_request_review_comment");

    const res = await withStubbedFetch(stubInlineGitHubFetch(500, calls), () =>
      postWebhook(`/webhook/default/${INLINE_APP}`, body, headers, makeEnv(db)),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("accepted");
    expect(inlineFeedbackRows(db)).toHaveLength(1);
    expect(inlineFeedbackRows(db)[0]).toMatchObject({
      signal: "false_positive",
      created_by: "github:alice",
    });
    expect(latestInlineDelivery(db, appRow.id)).toEqual({
      event_name: "pull_request_review_comment",
      outcome: "ok",
      reason: null,
    });
    expect(
      calls.some((call) => call.url.endsWith(`/pulls/comments/${INLINE_REPLY_ID}/reactions`)),
    ).toBe(true);
  });

  const ignoredCases: Array<{
    name: string;
    setup?: (db: TestD1, appRow: { id: string; targetId: string }) => void | Promise<void>;
    body: () => string;
    responseText: "accepted" | "ignored";
    reason: string | null;
  }> = [
    {
      name: "unauthorized passer-by",
      setup: (db, appRow) => seedInlineThread(db, appRow.id, appRow.targetId),
      body: () =>
        inlineCommentBody({
          authorAssociation: "NONE",
          sender: { type: "User", login: "passer-by" },
        }),
      responseText: "accepted",
      reason: "inline feedback unauthorized",
    },
    {
      name: "bot sender",
      body: () => inlineCommentBody({ sender: { type: "Bot", login: "app-x[bot]" } }),
      responseText: "ignored",
      reason: null,
    },
    {
      name: "non-mention reply",
      body: () => inlineCommentBody({ body: "thanks for the review" }),
      responseText: "ignored",
      reason: null,
    },
    {
      name: "unknown instruction",
      body: () => inlineCommentBody({ body: "@app-x please fix this" }),
      responseText: "ignored",
      reason: null,
    },
    {
      name: "foreign-App parent thread",
      setup: (db, appRow) => {
        seedBot(db, "app-other", 9602, { workspaceId: "default" });
        seedInlineThread(db, "app-other", appRow.targetId, {
          publicationId: "pub-foreign",
          findingRowId: "row-foreign",
          findingId: "finding-foreign",
          threadId: "thread-foreign",
        });
      },
      body: () => inlineCommentBody(),
      responseText: "accepted",
      reason: "inline feedback thread_not_found",
    },
    {
      name: "thread not found",
      body: () => inlineCommentBody(),
      responseText: "accepted",
      reason: "inline feedback thread_not_found",
    },
    {
      name: "target mismatch",
      setup: (db, appRow) => {
        seedTarget(db, appRow.id, {
          id: "target-other",
          workspaceId: "default",
          repoOwner: FIXTURE_REPO.owner,
          repoName: "other-repo",
        });
        seedInlineThread(db, appRow.id, "target-other");
      },
      body: () => inlineCommentBody(),
      responseText: "accepted",
      reason: "inline feedback scope_mismatch",
    },
    {
      name: "key decrypt failure",
      setup: async (db, appRow) => {
        const box = createSecretbox(TEST_KEY);
        db.raw
          .prepare("UPDATE github_apps SET private_key_enc = ? WHERE id = ?")
          .run(await box.encryptSecret("test-pem", "github_apps.private_key_enc:wrong-row"), appRow.id);
      },
      body: () => inlineCommentBody(),
      responseText: "accepted",
      reason: "inline feedback error",
    },
    {
      name: "unknown repository",
      body: () => inlineCommentBody({ repoName: "elsewhere", ownerLogin: "stranger" }),
      responseText: "ignored",
      reason: null,
    },
  ];

  for (const ignoredCase of ignoredCases) {
    test(`${ignoredCase.name} answers 200, writes zero feedback and records delivery ignored`, async () => {
      const db = createMigratedTestD1();
      const appRow = await seedApp(db, { slug: INLINE_APP, secret: INLINE_SECRET });
      await ignoredCase.setup?.(db, appRow);
      const body = ignoredCase.body();
      const headers = await sigHeaders(INLINE_SECRET, body, "pull_request_review_comment");
      const calls: FetchCall[] = [];

      const res = await withStubbedFetch(
        (async (input: string | URL | Request, init?: RequestInit) => {
          calls.push({
            url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            init,
          });
          throw new Error("unexpected GitHub fetch for ignored inline feedback");
        }) as unknown as typeof fetch,
        () => postWebhook(`/webhook/default/${INLINE_APP}`, body, headers, makeEnv(db)),
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe(ignoredCase.responseText);
      expect(inlineFeedbackRows(db)).toHaveLength(0);
      expect(latestInlineDelivery(db, appRow.id)).toEqual({
        event_name: "pull_request_review_comment",
        outcome: "ignored",
        reason: ignoredCase.reason,
      });
      expect(calls).toHaveLength(0);
    });
  }
});
