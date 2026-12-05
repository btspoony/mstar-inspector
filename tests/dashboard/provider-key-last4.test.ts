import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createAppConfigStore, type AppConfigD1 } from "../../src/dashboard/app-config-store";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";
import { OAUTH_CLIENT_SECRET, sk } from "../helpers/fake-secrets";
import { createMigratedTestD1, seedDefaultMemberships, seedTarget, type TestD1 } from "../store/helpers";

const TEST_KEY = Buffer.alloc(32, 13).toString("base64");
const SESSION_SECRET = ["test", "last4", "session", "secret", "32-bytes!"].join("-");

const authority = (botId: string) => ({ botId, workspaceId: "default", role: "owner" as const });

async function keyIdOf(plainKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plainKey));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

async function seededWorld() {
  const db = createMigratedTestD1();
  await createUser(db, { login: "mallory", role: "member" });
  seedDefaultMemberships(db, { mallory: "owner" });
  const box = createSecretbox(TEST_KEY);
  const app = await createReviewBotsStore(db).createApp({
    id: "bot-last4",
    githubSlug: "mallorys-app",
    githubAppId: 1001,
    name: "mallorys-app",
    privateKeyEnc: await box.encryptSecret("test-pem", "github_apps.private_key_enc:bot-last4"),
    webhookSecretEnc: await box.encryptSecret("test-webhook", "github_apps.webhook_secret_enc:bot-last4"),
    createdBy: "mallory",
    workspaceId: "default",
    maxApps: null,
  });
  seedTarget(db, app.id, { name: "mallorys-app" });
  return { db, app, store: createAppConfigStore(db as AppConfigD1, TEST_KEY) };
}

function makeEnv(db: AppConfigD1): Env {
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

function recordPreparedQueries(db: TestD1): { db: AppConfigD1; queries: string[] } {
  const queries: string[] = [];
  const wrapped: AppConfigD1 = {
    prepare(query: string) {
      queries.push(query);
      return db.prepare(query);
    },
    batch: (statements) => db.batch(statements),
  };
  return { db: wrapped, queries };
}

describe("provider key non-secret last4 cache", () => {
  let decryptSpy: ReturnType<typeof spyOn> | undefined;
  let fetchSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    decryptSpy?.mockRestore();
    decryptSpy = undefined;
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });

  test("addKey and upsertCustomProvider populate last4; listProviderKeys / listCustomProviderKeys perform 0 decrypt calls", async () => {
    const { db, app, store } = await seededWorld();
    const builtinKey = sk("openai-last4-9876");
    const shortKey = "abcd";
    const customKey = sk("custom-last4-5432");

    await store.addProviderKey(authority(app.id), app.id, "openai", builtinKey);
    await store.addProviderKey(authority(app.id), app.id, "groq", shortKey);
    await store.upsertCustomProvider(
      authority(app.id),
      app.id,
      {
        provider_id: "acme-llm",
        base_url: "https://llm.acme.example/v1",
        api: "openai-completions",
        model_ids: ["acme-1"],
      },
      customKey,
    );

    const builtinRows = db.raw
      .query("SELECT provider, last4 FROM bot_provider_keys WHERE bot_id = ? ORDER BY provider ASC")
      .all(app.id) as Array<{ provider: string; last4: string | null }>;
    expect(builtinRows).toEqual([
      { provider: "groq", last4: "" },
      { provider: "openai", last4: "9876" },
    ]);

    const customRows = db.raw
      .query("SELECT provider, last4 FROM bot_custom_provider_keys WHERE bot_id = ?")
      .all(app.id) as Array<{ provider: string; last4: string | null }>;
    expect(customRows).toEqual([{ provider: "acme-llm", last4: "5432" }]);

    // Re-submitting an existing key refreshes last4 via ON CONFLICT DO UPDATE.
    const rotatedSameId = await store.saveVerifiedKey(authority(app.id), app.id, "openai", builtinKey, ["gpt-5"]);
    expect(rotatedSameId).toBeUndefined();

    decryptSpy = spyOn(crypto.subtle, "decrypt");
    const listedBuiltin = await store.listProviderKeys(app.id);
    const listedCustom = await store.listCustomProviderKeys(app.id);

    expect(decryptSpy).not.toHaveBeenCalled();
    expect(listedBuiltin.map((k) => ({ provider: k.provider, last4: k.last4 }))).toEqual([
      { provider: "groq", last4: "" },
      { provider: "openai", last4: "9876" },
    ]);
    expect(listedCustom.map((k) => ({ provider: k.provider, last4: k.last4 }))).toEqual([
      { provider: "acme-llm", last4: "5432" },
    ]);
  });

  test("legacy NULL last4 rows fall back to decryptSecret while populated rows skip decryption", async () => {
    const { db, app, store } = await seededWorld();
    const legacyPlain = sk("anthropic-legacy-1122");
    const cachedPlain = sk("openai-cached-3344");
    const customLegacyPlain = sk("custom-legacy-5566");

    await store.addProviderKey(authority(app.id), app.id, "anthropic", legacyPlain);
    await store.addProviderKey(authority(app.id), app.id, "openai", cachedPlain);
    await store.upsertCustomProvider(
      authority(app.id),
      app.id,
      {
        provider_id: "acme-llm",
        base_url: "https://llm.acme.example/v1",
        api: "openai-completions",
        model_ids: ["acme-1"],
      },
      customLegacyPlain,
    );

    db.raw.prepare("UPDATE bot_provider_keys SET last4 = NULL WHERE bot_id = ? AND provider = 'anthropic'").run(app.id);
    db.raw.prepare("UPDATE bot_custom_provider_keys SET last4 = NULL WHERE bot_id = ?").run(app.id);

    decryptSpy = spyOn(crypto.subtle, "decrypt");
    const builtin = await store.listProviderKeys(app.id);
    expect(decryptSpy).toHaveBeenCalledTimes(1);
    expect(builtin.map((k) => ({ provider: k.provider, last4: k.last4 }))).toEqual([
      { provider: "anthropic", last4: "1122" },
      { provider: "openai", last4: "3344" },
    ]);

    decryptSpy.mockClear();
    const custom = await store.listCustomProviderKeys(app.id);
    expect(decryptSpy).toHaveBeenCalledTimes(1);
    expect(custom.map((k) => ({ provider: k.provider, last4: k.last4 }))).toEqual([
      { provider: "acme-llm", last4: "5566" },
    ]);
  });

  test("promoteLegacyKeyRow computes and persists last4 alongside key_id and key_enc", async () => {
    const { db, app, store } = await seededWorld();
    const box = createSecretbox(TEST_KEY);
    const legacyBuiltin = sk("legacy-promote-7788");
    const legacyCustom = sk("legacy-custom-9900");

    const builtinEnc = await box.encryptSecret(legacyBuiltin, `app_provider_keys.key_enc:${app.id}:anthropic`);
    db.raw
      .prepare(
        `INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, last4, created_at, updated_at)
         VALUES (?, 'anthropic', '', ?, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
      )
      .run(app.id, builtinEnc);

    await store.upsertCustomProvider(
      authority(app.id),
      app.id,
      {
        provider_id: "acme-llm",
        base_url: "https://llm.acme.example/v1",
        api: "openai-completions",
        model_ids: ["acme-1"],
      },
      sk("seed-key-0000"),
    );
    db.raw.prepare("DELETE FROM bot_custom_provider_keys WHERE bot_id = ?").run(app.id);
    const customEnc = await box.encryptSecret(legacyCustom, `app_custom_providers.api_key_enc:${app.id}:acme-llm`);
    db.raw
      .prepare(
        `INSERT INTO bot_custom_provider_keys (bot_id, provider, key_id, key_enc, last4, created_at, updated_at)
         VALUES (?, 'acme-llm', '', ?, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
      )
      .run(app.id, customEnc);

    decryptSpy = spyOn(crypto.subtle, "decrypt");
    const builtinList = await store.listProviderKeys(app.id);
    const customList = await store.listCustomProviderKeys(app.id);

    // 1 decrypt each during promoteLegacyKeyRow; summarizeKeyRow must NOT decrypt a second time.
    expect(decryptSpy).toHaveBeenCalledTimes(2);
    expect(builtinList[0]).toMatchObject({ keyId: await keyIdOf(legacyBuiltin), last4: "7788" });
    expect(customList[0]).toMatchObject({ keyId: await keyIdOf(legacyCustom), last4: "9900" });

    const storedBuiltin = db.raw
      .query("SELECT key_id, last4 FROM bot_provider_keys WHERE bot_id = ?")
      .get(app.id) as { key_id: string; last4: string | null };
    const storedCustom = db.raw
      .query("SELECT key_id, last4 FROM bot_custom_provider_keys WHERE bot_id = ?")
      .get(app.id) as { key_id: string; last4: string | null };
    expect(storedBuiltin).toEqual({ key_id: await keyIdOf(legacyBuiltin), last4: "7788" });
    expect(storedCustom).toEqual({ key_id: await keyIdOf(legacyCustom), last4: "9900" });

    // Subsequent reads use persisted last4 with zero decrypt calls.
    decryptSpy.mockClear();
    await store.listProviderKeys(app.id);
    await store.listCustomProviderKeys(app.id);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  test("loadDeclaredVocabulary reads and decrypts only a single key row (LIMIT 1)", async () => {
    const { db, app, store } = await seededWorld();
    const firstKey = sk("first-vocab-1111");
    const secondKey = sk("second-vocab-2222");
    const thirdKey = sk("third-vocab-3333");

    await store.upsertCustomProvider(
      authority(app.id),
      app.id,
      {
        provider_id: "acme-llm",
        base_url: "https://llm.acme.example/v1",
        api: "openai-completions",
        model_ids: ["stale-model"],
      },
      firstKey,
    );
    await store.addCustomProviderKey(authority(app.id), app.id, "acme-llm", secondKey, {
      base_url: "https://llm.acme.example/v1",
      api: "openai-completions",
    });
    await store.addCustomProviderKey(authority(app.id), app.id, "acme-llm", thirdKey, {
      base_url: "https://llm.acme.example/v1",
      api: "openai-completions",
    });

    // Clear last4 and tamper ciphertext on non-first keys to prove only the single oldest key is read/decrypted.
    const firstKeyId = await keyIdOf(firstKey);
    db.raw
      .prepare("UPDATE bot_custom_provider_keys SET created_at = '2026-01-01 00:00:00' WHERE bot_id = ? AND key_id = ?")
      .run(app.id, firstKeyId);
    db.raw
      .prepare(
        `UPDATE bot_custom_provider_keys
            SET created_at = '2026-01-02 00:00:00', last4 = NULL, key_enc = 'v1.primary.aXZpdi.dGFtcGVyZWQ='
          WHERE bot_id = ? AND key_id <> ?`,
      )
      .run(app.id, firstKeyId);

    const seenAuth: Array<string | null> = [];
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_url: string, init?: RequestInit) => {
      seenAuth.push(new Headers(init?.headers).get("authorization"));
      return new Response(
        JSON.stringify({
          data: [{ id: "acme-1", supported_endpoints: ["/chat/completions"] }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch);

    const recorded = recordPreparedQueries(db);
    const cookie = `${SESSION_COOKIE}=${await createSessionValue("mallory", null, SESSION_SECRET)}`;
    decryptSpy = spyOn(crypto.subtle, "decrypt");

    const res = await worker.fetch(
      new Request(
        `https://worker.local/dashboard/default/api/review-bots/${app.id}/provider-models/preview?provider=acme-llm`,
        { headers: { Cookie: cookie } },
      ),
      makeEnv(recorded.db),
    );

    expect(res.status).toBe(200);
    expect(seenAuth).toEqual([`Bearer ${firstKey}`]);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    const keyQueries = recorded.queries.filter(
      (q) => /FROM\s+bot_custom_provider_keys\b/i.test(q) && !q.includes("FROM bot_custom_providers"),
    );
    expect(keyQueries).toHaveLength(1);
    expect(keyQueries[0]).toMatch(/LIMIT\s+1/i);
    expect(recorded.queries.some((q) => q.includes("bot_provider_keys"))).toBe(false);
  });
});
