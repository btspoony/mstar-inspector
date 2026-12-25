import { describe, expect, mock, test } from "bun:test";
import * as realSandboxImages from "../../src/contracts/sandbox-images";
import type { SandboxImageDefinition } from "../../src/contracts/sandbox-images";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import type { Env } from "../../src/worker/env";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import { createMigratedTestD1, seedTarget, type TestD1 } from "../store/helpers";

const TEST_KEY = Buffer.alloc(32, 11).toString("base64");
const SESSION_SECRET = ["test", "dashboard", "session", "secret", "32-bytes!"].join("-");
const NON_OMP_ID = "legacy-runtime";

const ompImage = realSandboxImages.getSandboxImage("omp")!;
const nonOmpImage = { ...ompImage, id: NON_OMP_ID, runtime: "other" } as unknown as SandboxImageDefinition;

mock.module("../../src/contracts/sandbox-images", () => ({
  ...realSandboxImages,
  getSandboxImage: (id: string) =>
    id === NON_OMP_ID ? nonOmpImage : realSandboxImages.getSandboxImage(id),
  enabledSandboxImages: () => [...realSandboxImages.enabledSandboxImages(), nonOmpImage],
}));

// Dynamic imports: the mock.module registration above must land before any module
// that imports the sandbox-image registry is evaluated.
const { createReviewBotsStore } = await import("../../src/dashboard/apps-store");
const { default: worker } = await import("../../src/worker/index");
const { createConsumerHarness, loadConsumer, makePayload } = await import("../helpers/consumer-harness");
const { createSeededTestD1, TEST_APP_ID } = await import("../helpers/consumer-fixtures");
const { createReviewConsumer, QUEUE_MAX_ATTEMPTS } = await loadConsumer();

function makeEnv(db: unknown): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as Env;
}

async function seedApp(db: TestD1): Promise<string> {
  const id = crypto.randomUUID();
  const box = createSecretbox(TEST_KEY);
  await createUser(db, { login: "mallory", role: "member" });
  db.raw
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       SELECT 'default', id, 'owner', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'mallory'`,
    )
    .run();
  await createReviewBotsStore(db).createApp({
    id,
    githubSlug: "mallorys-app",
    githubAppId: 1001,
    name: "mallorys-app",
    privateKeyEnc: await box.encryptSecret("test-pem", `github_apps.private_key_enc:${id}`),
    webhookSecretEnc: await box.encryptSecret("test-webhook-secret", `github_apps.webhook_secret_enc:${id}`),
    createdBy: "mallory",
    workspaceId: "default",
    maxApps: null,
  });
  seedTarget(db, id, { name: "mallorys-app", repoName: "mallorys-app" });
  return id;
}

describe("runtime hard lock — non-omp registry image", () => {
  test("setSandboxImage refuses a non-omp runtime entry before any write", async () => {
    const db = createMigratedTestD1();
    const appId = await seedApp(db);
    db.raw.prepare("UPDATE review_bots SET updated_at = '2026-01-01 00:00:00' WHERE id = ?").run(appId);

    await expect(createReviewBotsStore(db).setSandboxImage(appId, NON_OMP_ID)).rejects.toThrow(
      `apps-store: sandbox image ${JSON.stringify(NON_OMP_ID)} is not an omp runtime entry — zero rows written`,
    );

    const row = db.raw
      .query("SELECT sandbox_image_id, updated_at FROM review_bots WHERE id = ?")
      .get(appId) as { sandbox_image_id: string; updated_at: string };
    expect(row.sandbox_image_id).toBe("omp");
    expect(row.updated_at).toBe("2026-01-01 00:00:00");
  });

  test("save-sandbox-image returns 400 runtimeHarnessUnknown for a non-omp runtime entry", async () => {
    const db = createMigratedTestD1();
    const appId = await seedApp(db);
    db.raw.prepare("UPDATE review_bots SET updated_at = '2026-01-01 00:00:00' WHERE id = ?").run(appId);
    const cookie = `${SESSION_COOKIE}=${await createSessionValue("mallory", null, SESSION_SECRET)}`;

    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/default/review-bots/${appId}/settings`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ op: "save-sandbox-image", sandbox_image_id: NON_OMP_ID }).toString(),
      }),
      makeEnv(db),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { key: string; message: string };
    expect(body.key).toBe("settings.error.runtimeHarnessUnknown");
    expect(body.message).toContain("Unknown or disabled runtime harness");
    const row = db.raw
      .query("SELECT sandbox_image_id, updated_at FROM review_bots WHERE id = ?")
      .get(appId) as { sandbox_image_id: string; updated_at: string };
    expect(row.sandbox_image_id).toBe("omp");
    expect(row.updated_at).toBe("2026-01-01 00:00:00");
  });

  test("consumer resolveSandboxImage fails closed with the per-App prefix for a non-omp runtime entry", async () => {
    const harness = createConsumerHarness();
    const db = await createSeededTestD1();
    db.raw.prepare("UPDATE review_bots SET sandbox_image_id = ? WHERE id = ?").run(NON_OMP_ID, TEST_APP_ID);
    const consumer = createReviewConsumer(await harness.makeEnv({ DB: db as never }), harness.testLog, harness.overrides);
    harness.queueState.attempts = QUEUE_MAX_ATTEMPTS;

    await expect(consumer(harness.makeBatch(makePayload()))).rejects.toThrow(
      `per-App sandbox image resolution failed: bot ${TEST_APP_ID}: sandbox image id ${JSON.stringify(NON_OMP_ID)} is not an omp runtime`,
    );
    expect(harness.sandbox.calls).toHaveLength(0);
  });
});
