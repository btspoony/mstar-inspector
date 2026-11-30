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
import { createMigratedTestD1, seedDefaultMemberships, type TestD1 } from "../store/helpers";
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
