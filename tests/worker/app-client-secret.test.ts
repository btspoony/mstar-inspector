/**
 * v130 Task 3: the creator-only client-secret route and the payload flags it
 * feeds.
 *
 * The route's two refusals are proven on the ROW (nothing written), not just
 * on the status code: `client_secret_enc` and `client_id` are read back after
 * every failed call. GitHub is stubbed at `globalThis.fetch` — no live call,
 * per the assignment's constraint.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { createMigratedTestD1, seedDefaultMemberships, seedTarget, type TestD1 } from "../store/helpers";
import { testAppPem } from "../helpers/rsa-key";
import { OAUTH_CLIENT_SECRET } from "../helpers/fake-secrets";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "client-secret", "session", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 13).toString("base64");
const APP_ROW = "app-secret";
const GITHUB_APP_ID = 8101;
const SECRET_PATH = `/dashboard/default/api/apps/${GITHUB_APP_ID}/client-secret`;
const DETAIL_PATH = `/dashboard/default/api/apps/${GITHUB_APP_ID}`;
const AAD = (appId: string) => `github_apps.private_key_enc:${appId}`;
const SECRET_AAD = `github_apps.client_secret_enc:${APP_ROW}`;

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

/** `dana` created the App and is an owner; `mallory` is an owner who did not. */
async function world(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: "dana", role: "member" });
  await createUser(db, { login: "mallory", role: "member" });
  await createUser(db, { login: "ada", role: "member" });
  seedDefaultMemberships(db, { dana: "owner", mallory: "owner", ada: "member" });
  await createReviewBotsStore(db).createApp({
    id: APP_ROW,
    githubSlug: "secret-app",
    githubAppId: GITHUB_APP_ID,
    name: "secret-app",
    privateKeyEnc: await createSecretbox(TEST_KEY).encryptSecret(await testAppPem(), AAD(APP_ROW)),
    webhookSecretEnc: "enc",
    createdBy: "dana",
    workspaceId: "default",
    maxApps: null,
  });
  return db;
}

const cookieFor = async (login: string): Promise<string> =>
  `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;

async function post(
  db: TestD1,
  login: string,
  body: unknown,
  path = SECRET_PATH,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      method: "POST",
      headers: { Cookie: await cookieFor(login), "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    makeEnv(db),
  );
}

async function get(db: TestD1, login: string, path = DETAIL_PATH): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, { headers: { Cookie: await cookieFor(login) } }),
    makeEnv(db),
  );
}

function row(db: TestD1): { client_id: string | null; client_secret_enc: string | null } | null {
  return db.raw
    .query("SELECT client_id, client_secret_enc FROM github_apps WHERE id = ?")
    .get(APP_ROW) as { client_id: string | null; client_secret_enc: string | null } | null;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

/** GitHub's `GET /app`: `answer` null models a failure. */
function stubGithub(answer: Record<string, unknown> | null, calls: string[] = []): string[] {
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    if (answer === null) return new Response("{}", { status: 500 });
    return Response.json(answer);
  }) as unknown as typeof fetch;
  return calls;
}

describe("POST /api/apps/:appId/client-secret — the creator's one-time save", () => {
  test("the creator stores the secret, fills client_id from GET /app, and is never echoed the value", async () => {
    const db = await world();
    const calls = stubGithub({ client_id: "Iv1.from-github" });

    const res = await post(db, "dana", { client_secret: "  s3cr3t-value  " });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ configured: true });
    expect(text).not.toContain("s3cr3t-value");
    expect(calls.length).toBe(1);

    const stored = row(db);
    expect(stored?.client_id).toBe("Iv1.from-github");
    expect(stored?.client_secret_enc).not.toBeNull();
    expect(stored?.client_secret_enc).not.toContain("s3cr3t-value");
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(stored!.client_secret_enc!, SECRET_AAD),
    ).toBe("s3cr3t-value");
  });

  test("a second save replaces the secret, keeps client_id and makes no GitHub call", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "first-secret" });

    const calls = stubGithub({ client_id: "Iv1.must-not-land" });
    const res = await post(db, "dana", { client_secret: "second-secret" });
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);

    const stored = row(db);
    expect(stored?.client_id).toBe("Iv1.first");
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(stored!.client_secret_enc!, SECRET_AAD),
    ).toBe("second-secret");
  });

  test("a manager who is not the creator gets 403 not_app_creator and the row is unchanged", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "original" });
    const before = row(db);

    const calls = stubGithub({ client_id: "Iv1.other" });
    const res = await post(db, "mallory", { client_secret: "impostor" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_app_creator" });
    expect(calls).toEqual([]);
    expect(row(db)).toEqual(before);
  });

  test("a non-manager who created nothing gets 403 forbidden", async () => {
    const db = await world();
    const res = await post(db, "ada", { client_secret: "member-secret" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(row(db)?.client_secret_enc).toBeNull();
  });

  test("an unknown App answers 404 with no write anywhere", async () => {
    const db = await world();
    const res = await post(db, "dana", { client_secret: "x" }, `/dashboard/default/api/apps/999999/client-secret`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown app" });
    expect(row(db)?.client_secret_enc).toBeNull();
  });

  test("an empty, oversized or control-character secret is 400 and writes nothing", async () => {
    const db = await world();
    for (const bad of ["", "   ", "x".repeat(257), "bad\u0007char", 42, null]) {
      const res = await post(db, "dana", { client_secret: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid client secret" });
    }
    expect(row(db)?.client_secret_enc).toBeNull();
    expect(row(db)?.client_id).toBeNull();
  });

  test("a failed GET /app answers 502 and stores neither value", async () => {
    const db = await world();
    stubGithub(null);
    const res = await post(db, "dana", { client_secret: "unreachable-secret" });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "app_unreachable" });
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("a GET /app answer without a client_id is a 502 too", async () => {
    const db = await world();
    stubGithub({ name: "secret-app" });
    const res = await post(db, "dana", { client_secret: "unreachable-secret" });
    expect(res.status).toBe(502);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("no response body ever carries the plaintext or the ciphertext", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    const plaintext = "never-in-a-body-secret";
    const saved = await post(db, "dana", { client_secret: plaintext });
    const ciphertext = row(db)!.client_secret_enc!;
    const detail = await get(db, "dana");

    for (const body of [await saved.text(), await detail.text()]) {
      expect(body).not.toContain(plaintext);
      expect(body).not.toContain(ciphertext);
      expect(body).not.toContain("client_secret_enc");
    }
  });
});

describe("GET /api/apps/:appId — client secret payload flags", () => {
  test("the creator-manager reads settable before and configured after", async () => {
    const db = await world();
    const before = (await (await get(db, "dana")).json()) as Record<string, unknown>;
    expect(before.client_secret_configured).toBe(false);
    expect(before.client_secret_settable).toBe(true);

    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });

    const after = (await (await get(db, "dana")).json()) as Record<string, unknown>;
    expect(after.client_secret_configured).toBe(true);
    expect(after.client_secret_settable).toBe(true);
  });

  test("another manager reads the status but never the control", async () => {
    const db = await world();
    const body = (await (await get(db, "mallory")).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
  });

  test("the App creator who is not a manager reads settable false", async () => {
    const db = await world();
    db.raw.prepare(`UPDATE workspace_members SET role = 'member'
                     WHERE user_id = (SELECT id FROM users WHERE github_login = 'dana')`).run();
    const body = (await (await get(db, "dana")).json()) as Record<string, unknown>;
    expect(body.client_secret_settable).toBe(false);
  });
});

/**
 * F-001: the route's first check is not the last word. The guarded store
 * UPDATE re-reads the actor's live owner/admin membership inside the same
 * statement, so a demotion that lands while the request waits on the GitHub
 * read writes nothing.
 */
describe("POST /api/apps/:appId/client-secret — the manager role is re-checked at the write", () => {
  test("a demotion between the route's check and the guarded write answers 403 and stores nothing", async () => {
    const db = await world();
    let demoted = false;
    // The GitHub read is the route's own await window: drop the membership
    // while it is in flight, i.e. after the route's canManageApp check.
    globalThis.fetch = (async () => {
      if (!demoted) {
        demoted = true;
        db.raw
          .prepare(
            `UPDATE workspace_members SET role = 'member'
              WHERE workspace_id = 'default'
                AND user_id = (SELECT id FROM users WHERE github_login = 'dana')`,
          )
          .run();
      }
      return Response.json({ client_id: "Iv1.late" });
    }) as unknown as typeof fetch;

    const res = await post(db, "dana", { client_secret: "late-secret" });
    expect(demoted).toBe(true);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("a membership removed outright before the write is refused the same way", async () => {
    const db = await world();
    let removed = false;
    globalThis.fetch = (async () => {
      if (!removed) {
        removed = true;
        db.raw
          .prepare(
            `DELETE FROM workspace_members
              WHERE workspace_id = 'default'
                AND user_id = (SELECT id FROM users WHERE github_login = 'dana')`,
          )
          .run();
      }
      return Response.json({ client_id: "Iv1.late" });
    }) as unknown as typeof fetch;

    const res = await post(db, "dana", { client_secret: "late-secret" });
    expect(removed).toBe(true);
    expect(res.status).toBe(403);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });
});

/**
 * F-002: every branch of the bot settings read carries the two credential
 * facts, so the bot page's viewer can state the App's credential status.
 */
describe("GET /api/review-bots/:botId/settings — client secret payload flags", () => {
  const SETTINGS_PATH = `/dashboard/default/api/review-bots/${APP_ROW}/settings`;

  test("the creator-manager reads settable, and configured once a secret is stored", async () => {
    const db = await world();
    const before = (await (await get(db, "dana", SETTINGS_PATH)).json()) as Record<string, unknown>;
    expect(before.can_manage).toBe(true);
    expect(before.client_secret_configured).toBe(false);
    expect(before.client_secret_settable).toBe(true);
    // The bot face's own `app.github_app_id` is null, so the payload must name
    // the numeric App the save targets while the control is settable.
    expect(before.client_secret_github_app_id).toBe(GITHUB_APP_ID);

    stubGithub({ client_id: "Iv1.first" });
    expect((await post(db, "dana", { client_secret: "creator-secret" })).status).toBe(200);

    const after = (await (await get(db, "dana", SETTINGS_PATH)).json()) as Record<string, unknown>;
    expect(after.client_secret_configured).toBe(true);
    expect(after.client_secret_settable).toBe(true);
  });

  test("another manager reads the status and settable false", async () => {
    const db = await world();
    const body = (await (await get(db, "mallory", SETTINGS_PATH)).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
  });

  test("a plain member reads both facts on the non-manager face", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });

    const body = (await (await get(db, "ada", SETTINGS_PATH)).json()) as Record<string, unknown>;
    expect(body.can_manage).toBe(false);
    expect(body.client_secret_configured).toBe(true);
    expect(body.client_secret_settable).toBe(false);
  });

  test("a blocked manager reads both facts, and only the creator may set it", async () => {
    const db = await world();
    // The App turns owned-but-installed-elsewhere: another workspace's manager
    // sees the blocked face, with no control over the owning App's credentials.
    db.raw.prepare(`UPDATE github_apps SET scope = 'owned' WHERE id = '${APP_ROW}'`).run();
    db.raw
      .prepare(`INSERT OR IGNORE INTO workspaces (id, slug, name, created_at) VALUES ('ws-tenant', 'ws-tenant', 'Tenant', '2026-01-01T00:00:00.000Z')`)
      .run();
    // The tenant's own target is what makes the bot blocked-but-visible there.
    seedTarget(db, APP_ROW, { workspaceId: "ws-tenant", id: "target-tenant" });
    await createUser(db, { login: "carol", role: "member" });
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT 'ws-tenant', id, 'admin', '2026-01-01T00:00:00.000Z' FROM users WHERE github_login = 'carol'`,
      )
      .run();

    const body = (await (
      await get(db, "carol", `/dashboard/ws-tenant/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.blocked).toBe(true);
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
  });
});

/**
 * QC3 F-001: the credential surface belongs to the App's OWNING workspace.
 * Managing a consumer workspace that merely installs the App — even as the
 * App's creator login — grants nothing.
 */
describe("POST /api/apps/:appId/client-secret — owning workspace only", () => {
  const TENANT = "ws-tenant";

  /** The App installed (not owned) by `TENANT`, whose manager is the creator login. */
  async function consumerWorld(): Promise<TestD1> {
    const db = await world();
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('${TENANT}', '${TENANT}', 'Tenant', 'dana', datetime('now'))`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT '${TENANT}', id, 'owner', datetime('now') FROM users WHERE github_login = 'dana'`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('${APP_ROW}', '${TENANT}', datetime('now'))`,
      )
      .run();
    seedTarget(db, APP_ROW, { workspaceId: TENANT, id: "target-tenant" });
    return db;
  }

  test("the creator managing only the consumer workspace gets 403 and writes nothing", async () => {
    const db = await consumerWorld();
    const calls = stubGithub({ client_id: "Iv1.consumer" });

    const res = await post(db, "dana", { client_secret: "consumer-secret" }, `/dashboard/${TENANT}/api/apps/${GITHUB_APP_ID}/client-secret`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(calls).toEqual([]);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("the same login writing through the OWNER workspace is allowed", async () => {
    const db = await consumerWorld();
    stubGithub({ client_id: "Iv1.owner" });

    const res = await post(db, "dana", { client_secret: "owner-secret" });
    expect(res.status).toBe(200);
    expect(row(db)?.client_id).toBe("Iv1.owner");
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(row(db)!.client_secret_enc!, SECRET_AAD),
    ).toBe("owner-secret");
  });

  test("the consumer face never reports settable", async () => {
    const db = await consumerWorld();
    const body = (await (
      await get(db, "dana", `/dashboard/${TENANT}/api/apps/${GITHUB_APP_ID}`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_settable).toBe(false);
    expect(body.client_secret_configured).toBe(false);
  });
});

/**
 * QC1 F-001: the bot settings read resolves its App through the real MOUNT
 * (`app_install_bots`), so an independently created bot mounted on a
 * configured App states that App's credential — and an ambiguous or absent
 * mount states none.
 */
describe("GET /api/review-bots/:botId/settings — the App comes from the mount", () => {
  test("an independently created bot mounted on a configured App reads its status", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    expect((await post(db, "dana", { client_secret: "creator-secret" })).status).toBe(200);

    // A bot of its own, mounted on the App: same workspace, different id, and
    // its own id names no App at all — only the mount links the two.
    expect(
      await createReviewBotsStore(db).createBot({
        id: "bot-own",
        workspaceId: "default",
        name: "own bot",
        description: null,
      }),
    ).toBe(true);
    db.raw
      .prepare(
        `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('${APP_ROW}', 'default', 2, 'bot-own')`,
      )
      .run();

    const body = (await (
      await get(db, "dana", "/dashboard/default/api/review-bots/bot-own/settings")
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(true);
    expect(body.client_secret_settable).toBe(true);
    // The bot face's github_app_id is null by contract, so the write target
    // has to be named separately — and it is the NUMERIC GitHub App id the
    // credential route resolves, never the local row id.
    expect(body.github_app_id ?? null).toBeNull();
    expect(body.client_secret_github_app_id).toBe(GITHUB_APP_ID);
    expect(body.client_secret_github_app_id).not.toBe(APP_ROW);
  });

  test("a bot with no mount states neither fact", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });
    db.raw.prepare(`DELETE FROM app_install_bots WHERE workspace_id = 'default'`).run();

    const body = (await (
      await get(db, "dana", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
    expect(body.client_secret_github_app_id).toBeNull();
  });

  test("two mounts naming different Apps are ambiguous and state neither fact", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });
    for (const [id, ghId] of [["app-second", 8102]] as const) {
      await createReviewBotsStore(db).createApp({
        id,
        githubSlug: "second",
        githubAppId: ghId,
        name: "second",
        privateKeyEnc: "enc",
        webhookSecretEnc: "enc",
        createdBy: "dana",
        workspaceId: "default",
        maxApps: null,
      });
    }
    // The same bot mounted from a SECOND App in this workspace.
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-second', 'default', datetime('now'))`,
      )
      .run();
    // The same bot mounted from a SECOND App in this workspace — the mount
    // record no longer names one App, so the read cannot state either fact.
    db.raw
      .prepare(
        `UPDATE app_install_bots SET position = 2
          WHERE github_app_id = '${APP_ROW}' AND workspace_id = 'default' AND bot_id = '${APP_ROW}'`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-second', 'default', 5, '${APP_ROW}')`,
      )
      .run();

    const body = (await (
      await get(db, "dana", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
  });
});

/**
 * QC3 F-002: two rules on the two values they belong to — the control-character
 * rule on the RAW submission (so a leading tab or trailing newline is refused,
 * not trimmed away), and the 1–256 bound on the TRIMMED secret (so ordinary
 * surrounding whitespace never eats the length budget).
 */
describe("POST /api/apps/:appId/client-secret — control characters vs the length bound", () => {
  test("a leading tab alone and a trailing newline alone are 400", async () => {
    const db = await world();
    const calls = stubGithub({ client_id: "Iv1.first" });
    for (const bad of ["\tsecret", "secret\n", "\nsecret", "secret\t"]) {
      const res = await post(db, "dana", { client_secret: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid client secret" });
    }
    expect(calls).toEqual([]);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("a C1 control character anywhere is refused too", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    for (const bad of ["sec\u0085ret", "\u009bsecret", "secret\u007f"]) {
      expect((await post(db, "dana", { client_secret: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("a 256-character secret wrapped in ordinary spaces is accepted and stored trimmed", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    const body = "z".repeat(256);
    const res = await post(db, "dana", { client_secret: `  ${body}  ` });
    expect(res.status).toBe(200);
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(row(db)!.client_secret_enc!, SECRET_AAD),
    ).toBe(body);
  });

  test("a 257-character TRIMMED secret is 400, and 256 is the inclusive bound", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    expect((await post(db, "dana", { client_secret: `  ${"y".repeat(257)}  ` })).status).toBe(400);
    expect((await post(db, "dana", { client_secret: "x".repeat(256) })).status).toBe(200);
  });

  test("an all-whitespace value is refused", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    expect((await post(db, "dana", { client_secret: "    " })).status).toBe(400);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });
});

/**
 * QC3 F-001: the credential surface belongs to the App's OWNING workspace.
 * Managing a consumer workspace that merely installs the App — even as the
 * App's creator login — grants nothing.
 */
describe("POST /api/apps/:appId/client-secret — owning workspace only", () => {
  const TENANT = "ws-tenant";

  /** The App installed (not owned) by `TENANT`, whose manager is the creator login. */
  async function consumerWorld(): Promise<TestD1> {
    const db = await world();
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO workspaces (id, slug, name, created_by, created_at)
         VALUES ('${TENANT}', '${TENANT}', 'Tenant', 'dana', datetime('now'))`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at)
         SELECT '${TENANT}', id, 'owner', datetime('now') FROM users WHERE github_login = 'dana'`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('${APP_ROW}', '${TENANT}', datetime('now'))`,
      )
      .run();
    seedTarget(db, APP_ROW, { workspaceId: TENANT, id: "target-tenant" });
    return db;
  }

  test("the creator managing only the consumer workspace gets 403 and writes nothing", async () => {
    const db = await consumerWorld();
    const calls = stubGithub({ client_id: "Iv1.consumer" });

    const res = await post(db, "dana", { client_secret: "consumer-secret" }, `/dashboard/${TENANT}/api/apps/${GITHUB_APP_ID}/client-secret`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(calls).toEqual([]);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("the same login writing through the OWNER workspace is allowed", async () => {
    const db = await consumerWorld();
    stubGithub({ client_id: "Iv1.owner" });

    const res = await post(db, "dana", { client_secret: "owner-secret" });
    expect(res.status).toBe(200);
    expect(row(db)?.client_id).toBe("Iv1.owner");
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(row(db)!.client_secret_enc!, SECRET_AAD),
    ).toBe("owner-secret");
  });

  test("the consumer face never reports settable", async () => {
    const db = await consumerWorld();
    const body = (await (
      await get(db, "dana", `/dashboard/${TENANT}/api/apps/${GITHUB_APP_ID}`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_settable).toBe(false);
    expect(body.client_secret_configured).toBe(false);
  });
});

/**
 * QC1 F-001: the bot settings read resolves its App through the real MOUNT
 * (`app_install_bots`), so an independently created bot mounted on a
 * configured App states that App's credential — and an ambiguous or absent
 * mount states none.
 */
describe("GET /api/review-bots/:botId/settings — the App comes from the mount", () => {
  test("an independently created bot mounted on a configured App reads its status", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    expect((await post(db, "dana", { client_secret: "creator-secret" })).status).toBe(200);

    // A bot of its own, mounted on the App: same workspace, different id, and
    // its own id names no App at all — only the mount links the two.
    expect(
      await createReviewBotsStore(db).createBot({
        id: "bot-own",
        workspaceId: "default",
        name: "own bot",
        description: null,
      }),
    ).toBe(true);
    db.raw
      .prepare(
        `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('${APP_ROW}', 'default', 2, 'bot-own')`,
      )
      .run();

    const body = (await (
      await get(db, "dana", "/dashboard/default/api/review-bots/bot-own/settings")
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(true);
    expect(body.client_secret_settable).toBe(true);
    // The bot face's github_app_id is null by contract, so the write target
    // has to be named separately — and it is the NUMERIC GitHub App id the
    // credential route resolves, never the local row id.
    expect(body.github_app_id ?? null).toBeNull();
    expect(body.client_secret_github_app_id).toBe(GITHUB_APP_ID);
    expect(body.client_secret_github_app_id).not.toBe(APP_ROW);
  });

  test("a bot with no mount states neither fact", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });
    db.raw.prepare(`DELETE FROM app_install_bots WHERE workspace_id = 'default'`).run();

    const body = (await (
      await get(db, "dana", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
    expect(body.client_secret_github_app_id).toBeNull();
  });

  test("two mounts naming different Apps are ambiguous and state neither fact", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });
    for (const [id, ghId] of [["app-second", 8102]] as const) {
      await createReviewBotsStore(db).createApp({
        id,
        githubSlug: "second",
        githubAppId: ghId,
        name: "second",
        privateKeyEnc: "enc",
        webhookSecretEnc: "enc",
        createdBy: "dana",
        workspaceId: "default",
        maxApps: null,
      });
    }
    // The same bot mounted from a SECOND App in this workspace.
    db.raw
      .prepare(
        `INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at)
         VALUES ('app-second', 'default', datetime('now'))`,
      )
      .run();
    // The same bot mounted from a SECOND App in this workspace — the mount
    // record no longer names one App, so the read cannot state either fact.
    db.raw
      .prepare(
        `UPDATE app_install_bots SET position = 2
          WHERE github_app_id = '${APP_ROW}' AND workspace_id = 'default' AND bot_id = '${APP_ROW}'`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id)
         VALUES ('app-second', 'default', 5, '${APP_ROW}')`,
      )
      .run();

    const body = (await (
      await get(db, "dana", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
  });
});

/**
 * QC3 F-002: the wire shape is judged on the value AS SUBMITTED. A control
 * character at the head or tail — where trimming would hide it — is refused;
 * only the documented surrounding whitespace is stripped for the stored value.
 */
describe("POST /api/apps/:appId/client-secret — validation before trimming", () => {
  test("a control character at the head or tail is 400 even though trim would hide it", async () => {
    const db = await world();
    const calls = stubGithub({ client_id: "Iv1.first" });
    for (const bad of ["\u0001secret", "secret\u0001", "\t\u0000secret\u0000", " \u001fsecret "]) {
      const res = await post(db, "dana", { client_secret: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid client secret" });
    }
    expect(calls).toEqual([]);
    expect(row(db)).toEqual({ client_id: null, client_secret_enc: null });
  });

  test("surrounding spaces are documented whitespace: the stored value is the trimmed secret", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    const res = await post(db, "dana", { client_secret: "   padded-secret   " });
    expect(res.status).toBe(200);
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(row(db)!.client_secret_enc!, SECRET_AAD),
    ).toBe("padded-secret");
  });

  test("an all-whitespace value is refused, and 256 characters is the inclusive bound", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    expect((await post(db, "dana", { client_secret: "    " })).status).toBe(400);
    expect((await post(db, "dana", { client_secret: "x".repeat(257) })).status).toBe(400);
    expect((await post(db, "dana", { client_secret: "y".repeat(256) })).status).toBe(200);
  });
});

/**
 * QC1 F-001 (bot settings response): a retired mounted App is no surface, and
 * the response names the write target only when the write is allowed.
 */
describe("GET /api/review-bots/:botId/settings — retired App and write target", () => {
  test("a mount pointing at a RETIRED App states neither fact and no app id", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    await post(db, "dana", { client_secret: "creator-secret" });
    db.raw.prepare(`UPDATE github_apps SET deleted_at = datetime('now') WHERE id = '${APP_ROW}'`).run();

    const body = (await (
      await get(db, "dana", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_configured).toBe(false);
    expect(body.client_secret_settable).toBe(false);
    expect(body.client_secret_github_app_id).toBeNull();
  });

  test("a non-creator manager reads no app id even on a live unique mount", async () => {
    const db = await world();
    const body = (await (
      await get(db, "mallory", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    expect(body.client_secret_settable).toBe(false);
    expect(body.client_secret_github_app_id).toBeNull();
  });

  test("the returned id is the one the credential route accepts for the owning workspace", async () => {
    const db = await world();
    stubGithub({ client_id: "Iv1.first" });
    const settings = (await (
      await get(db, "dana", `/dashboard/default/api/review-bots/${APP_ROW}/settings`)
    ).json()) as Record<string, unknown>;
    const target = settings.client_secret_github_app_id as number;
    // The value must be the NUMERIC GitHub App id the route's path parses: a
    // local row id here would not have a valid route to POST to at all.
    expect(target).toBe(GITHUB_APP_ID);

    const res = await post(
      db,
      "dana",
      { client_secret: "from-payload-id" },
      `/dashboard/default/api/apps/${String(target)}/client-secret`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: true });
    // The write landed on the App the payload named — and only that row moved.
    const stored = (await createReviewBotsStore(db).getAppById(APP_ROW))!;
    expect(
      await createSecretbox(TEST_KEY).decryptSecret(stored.client_secret_enc!, SECRET_AAD),
    ).toBe("from-payload-id");
    expect(stored.github_app_id).toBe(target);
  });
});
