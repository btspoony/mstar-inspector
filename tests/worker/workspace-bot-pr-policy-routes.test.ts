import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { Webhooks } from "@octokit/webhooks";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { REVIEW_CONFIG_OVERRIDE_ALL } from "../../src/dashboard/targets-store";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, syncSplitPair, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "bot-pr", "policy", "session", "32b!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const WEBHOOK_SECRET = ["test", "bot-pr", "webhook", "secret", "32"].join("-");

function makeKv() {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function envFor(db: TestD1, queueSend: (message: ReviewJobPayload) => Promise<void> = async () => {}): Env {
  return {
    REVIEW_QUEUE: { send: queueSend },
    IDEMPOTENCY_KV: makeKv(),
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    DB: db,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    id,
    login,
    new Date().toISOString(),
  );
  return id;
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    slug,
    slug,
    new Date().toISOString(),
  );
}

function seedMembership(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    userId,
    role,
    new Date().toISOString(),
  );
}

function fixture() {
  const db = createMigratedTestD1();
  const owner = seedUser(db, "owner-user");
  const admin = seedUser(db, "admin-user");
  const member = seedUser(db, "member-user");
  seedUser(db, "outsider-user");
  seedWorkspace(db, "ws-acme", "acme");
  seedMembership(db, "ws-acme", owner, "owner");
  seedMembership(db, "ws-acme", admin, "admin");
  seedMembership(db, "ws-acme", member, "member");
  return { db };
}

async function getPolicy(db: TestD1, ref: string, login: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/bot-pr-policy`, {
      method: "GET",
      headers: {
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
        Accept: "application/json",
      },
    }),
    withSpaAssets(envFor(db)),
  );
}

async function putPolicy(db: TestD1, ref: string, login: string, body: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/bot-pr-policy`, {
      method: "PUT",
      headers: {
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body,
    }),
    withSpaAssets(envFor(db)),
  );
}

describe("GET/PUT /dashboard/<ref>/api/settings/bot-pr-policy", () => {
  test("owner and admin read default and round-trip normalized updates", async () => {
    const { db } = fixture();

    const initial = await getPolicy(db, "ws-acme", "owner-user");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ mode: "ignore", allowlist: [] });

    const putByAdmin = await putPolicy(
      db,
      "acme",
      "admin-user",
      JSON.stringify({
        mode: "allow_list",
        allowlist: [" Dependabot[bot] ", "renovate", "dependabot"],
      }),
    );
    expect(putByAdmin.status).toBe(200);
    expect(await putByAdmin.json()).toEqual({
      mode: "allow_list",
      allowlist: ["dependabot", "renovate"],
    });

    const readBack = await getPolicy(db, "ws-acme", "owner-user");
    expect(readBack.status).toBe(200);
    expect(await readBack.json()).toEqual({
      mode: "allow_list",
      allowlist: ["dependabot", "renovate"],
    });

    const switchAll = await putPolicy(
      db,
      "ws-acme",
      "owner-user",
      JSON.stringify({ mode: "all" }),
    );
    expect(switchAll.status).toBe(200);
    expect(await switchAll.json()).toEqual({ mode: "all", allowlist: [] });
  });

  test("member receives 403 on GET and PUT; outsider and unknown ref receive 404", async () => {
    const { db } = fixture();

    expect((await getPolicy(db, "ws-acme", "member-user")).status).toBe(403);
    expect(
      (await putPolicy(db, "ws-acme", "member-user", JSON.stringify({ mode: "all", allowlist: [] })))
        .status,
    ).toBe(403);

    expect((await getPolicy(db, "ws-acme", "outsider-user")).status).toBe(404);
    expect((await getPolicy(db, "ws-missing", "owner-user")).status).toBe(404);
    expect(
      (await putPolicy(db, "ws-acme", "outsider-user", JSON.stringify({ mode: "all" }))).status,
    ).toBe(404);
  });

  test("invalid JSON and invalid policy payloads return 400 without overwriting stored policy", async () => {
    const { db } = fixture();
    await putPolicy(
      db,
      "ws-acme",
      "owner-user",
      JSON.stringify({ mode: "allow_list", allowlist: ["dependabot"] }),
    );

    for (const badBody of [
      "{not-json",
      JSON.stringify({ mode: "unknown" }),
      JSON.stringify({ mode: "allow_list", allowlist: ["@dependabot"] }),
      JSON.stringify({ mode: "ignore", allowlist: "dependabot" }),
    ]) {
      const res = await putPolicy(db, "ws-acme", "owner-user", badBody);
      expect(res.status, badBody).toBe(400);
    }

    const readBack = await getPolicy(db, "ws-acme", "owner-user");
    expect(await readBack.json()).toEqual({ mode: "allow_list", allowlist: ["dependabot"] });
  });
});

describe("webhook resolver reads workspace bot-PR policy independently of target override mask", () => {
  test("a target overriding all 6 bits still enforces the workspace bot-PR policy", async () => {
    const db = createMigratedTestD1();
    const box = createSecretbox(TEST_ENCRYPTION_KEY);
    const appId = "override-app";
    const webhookSecretEnc = await box.encryptSecret(
      WEBHOOK_SECRET,
      `github_apps.webhook_secret_enc:${appId}`,
    );
    const privateKeyEnc = await box.encryptSecret(
      "test-pem",
      `github_apps.private_key_enc:${appId}`,
    );

    seed(
      db,
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'tester', 'active', 'owned', NULL, datetime('now'), datetime('now'))`,
      appId,
      "inspector-bot",
      9001,
      appId,
      privateKeyEnc,
      webhookSecretEnc,
    );
    syncSplitPair(db);
    seed(db, "INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, 'default')", appId);
    seed(
      db,
      `INSERT INTO review_targets
         (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
          follow_workspace_defaults, review_config_override_mask,
          review_enabled, review_drafts, review_trigger_mode, created_by, created_at, updated_at)
       VALUES (?, 'default', ?, 'test-repo', 101, 'test-owner', 'test-repo',
               0, ?, 1, 1, 'every_push', 'tester', datetime('now'), datetime('now'))`,
      "target-all-overrides",
      appId,
      REVIEW_CONFIG_OVERRIDE_ALL,
    );
    seed(
      db,
      `INSERT OR REPLACE INTO review_runtime_settings (key, value, updated_at)
       VALUES ('review.route.workflow', 'off', datetime('now'))`,
    );

    // Enable allow_list for dependabot on workspace default.
    seed(
      db,
      "UPDATE workspaces SET review_bot_prs = 'allow_list', review_bot_allowlist_json = ? WHERE id = 'default'",
      JSON.stringify(["dependabot"]),
    );

    const deliver = async (authorLogin: string, deliveryId: string) => {
      const body = JSON.stringify({
        action: "opened",
        number: 42,
        installation: { id: 123 },
        pull_request: {
          number: 42,
          head: { sha: "0123456789abcdef0123456789abcdef01234567" },
          user: { login: authorLogin },
        },
        repository: { id: 101, name: "test-repo", owner: { login: "test-owner" } },
      });
      const sig = await new Webhooks({ secret: WEBHOOK_SECRET }).sign(body);
      const res = await worker.fetch(
        new Request(`https://worker.local/webhook/default/${appId}`, {
          method: "POST",
          headers: {
            "x-hub-signature-256": sig,
            "x-github-event": "pull_request",
            "x-github-delivery": deliveryId,
          },
          body,
        }),
        envFor(db),
      );
      expect(res.status).toBe(200);
      const row = db.raw
        .query(
          "SELECT outcome FROM webhook_deliveries WHERE app_id = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(appId) as { outcome: string } | null;
      return row?.outcome ?? null;
    };

    // Allowed bot passes classification and reaches the route gate ("refused" because workflow gate is off).
    expect(await deliver("dependabot[bot]", "deliv-allowed")).toBe("refused");

    // Unlisted bot is stopped at classification by the workspace bot-PR policy.
    expect(await deliver("renovate[bot]", "deliv-denied")).toBe("ignored");

    // Even if explicitly allowlisted, this App's own bot login is always stopped.
    seed(
      db,
      "UPDATE workspaces SET review_bot_allowlist_json = ? WHERE id = 'default'",
      JSON.stringify(["dependabot", "inspector-bot"]),
    );
    expect(await deliver("inspector-bot[bot]", "deliv-self")).toBe("ignored");
  });
});
