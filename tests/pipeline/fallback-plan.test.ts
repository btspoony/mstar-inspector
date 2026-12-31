import { describe, expect, mock, test } from "bun:test";
import * as realSandboxImages from "../../src/contracts/sandbox-images";
import type { SandboxImageDefinition } from "../../src/contracts/sandbox-images";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import {
  createAppConfigStore,
  providerKeyId,
  type AppCustomProvider,
} from "../../src/dashboard/app-config-store";

const realGetSandboxImage = realSandboxImages.getSandboxImage.bind(realSandboxImages);
const realEnabledSandboxImages = realSandboxImages.enabledSandboxImages.bind(realSandboxImages);
const ompImage = realGetSandboxImage("omp")!;
const NON_OMP_ID = "legacy-runtime";
const ALT_OMP_ID = "omp-alt";
const nonOmpImage = { ...ompImage, id: NON_OMP_ID, runtime: "other" } as unknown as SandboxImageDefinition;
const altOmpImage: SandboxImageDefinition = { ...ompImage, id: ALT_OMP_ID };

mock.module("../../src/contracts/sandbox-images", () => ({
  ...realSandboxImages,
  getSandboxImage: (id: string) =>
    id === NON_OMP_ID ? nonOmpImage : id === ALT_OMP_ID ? altOmpImage : realGetSandboxImage(id),
  enabledSandboxImages: () => [...realEnabledSandboxImages(), nonOmpImage, altOmpImage],
}));

import "../helpers/cloudflare-workers-mock";

// Dynamic import: the sandbox-image mock above must land before review-attempt
// (and the readiness/store modules it imports) is evaluated.
const {
  ConfigUnresolvedError,
  buildFallbackPlan,
  proxySupportRefusal,
  revalidateFallbackPlanDigest,
} = await import("../../src/pipeline/review-attempt");

const TS = "2026-10-24T00:00:00.000Z";
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const ATTEMPT_ID = "attempt-fallback-0001";
const KEY_OWN_1 = "sk-fixture-own-key-0001";
const KEY_OWN_2 = "sk-fixture-own-key-0002";
const KEY_SHARED_1 = "sk-fixture-shared-key-0001";
const KEY_SHARED_2 = "sk-fixture-shared-key-0002";
const KEY_LEGACY = "sk-fixture-legacy-key-0001";
const KEY_CUSTOM_3 = "sk-fixture-custom-key-0003";

const CUSTOM_DECL: AppCustomProvider = {
  provider_id: "my-custom",
  base_url: "https://custom.example.com/v1",
  api: "openai-completions",
  model_ids: ["custom-model", "custom-fast"],
  models_meta: {
    "custom-model": {
      contextWindow: 128000,
      maxTokens: 8192,
      name: "Custom Model",
      reasoning: true,
      input: ["text"],
    },
  },
};

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(id, id, id, TS);
}

function seedApp(db: TestD1, appId: string): void {
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, scope, deleted_at, created_at, updated_at)
       VALUES (?, ?, 1, ?, 'k', 'w', 'tester', 'active', 'owned', NULL, ?, ?)`,
    )
    .run(appId, appId, appId, TS, TS);
}

function seedBot(
  db: TestD1,
  input: {
    id: string;
    workspaceId: string;
    scope: "owned" | "shared";
    multiplier?: number;
    sandboxImageId?: string;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_bots (id, workspace_id, name, scope, sandbox_image_id, multiplier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.id,
      input.scope,
      input.sandboxImageId ?? "omp",
      input.multiplier ?? 10,
      TS,
      TS,
    );
}

function mountChain(db: TestD1, appId: string, workspaceId: string, botIds: readonly string[]): void {
  db.raw
    .prepare(
      "INSERT OR REPLACE INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, ?)",
    )
    .run(appId, workspaceId, TS);
  db.raw
    .prepare("DELETE FROM app_install_bots WHERE github_app_id = ? AND workspace_id = ?")
    .run(appId, workspaceId);
  botIds.forEach((botId, index) => {
    db.raw
      .prepare("INSERT INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, ?, ?)")
      .run(appId, workspaceId, index + 1, botId);
  });
}

function authority(botId: string, workspaceId = "default") {
  return { botId, workspaceId, role: "owner" as const };
}

async function configureBot(
  db: TestD1,
  input: {
    botId: string;
    workspaceId?: string;
    chain?: string;
    keys?: Record<string, string[]>;
    override?: { role: string; chainName: string; chain: string };
    custom?: { decl: AppCustomProvider; keys: string[] };
  },
): Promise<void> {
  const store = createAppConfigStore(db, TEST_KEY);
  const auth = authority(input.botId, input.workspaceId ?? "default");
  if (input.chain !== undefined) await store.setModelChain(auth, input.botId, input.chain);
  for (const [provider, keys] of Object.entries(input.keys ?? {})) {
    for (const key of keys) await store.addProviderKey(auth, input.botId, provider, key);
  }
  if (input.override !== undefined) {
    await store.upsertModelChain(auth, input.botId, input.override.chainName, input.override.chain);
    await store.setModelChainSeat(auth, input.botId, input.override.role, input.override.chainName);
  }
  if (input.custom !== undefined) {
    const { decl, keys } = input.custom;
    await store.upsertCustomProvider(auth, input.botId, decl, keys[0]!);
    for (const key of keys.slice(1)) {
      await store.addCustomProviderKey(auth, input.botId, decl.provider_id, key, {
        base_url: decl.base_url,
        api: decl.api,
      });
    }
  }
}

async function seedMainApp(db: TestD1): Promise<void> {
  seedWorkspace(db, "provider");
  seedApp(db, "app-1");
  seedBot(db, { id: "bot-non-omp", workspaceId: "default", scope: "owned", sandboxImageId: NON_OMP_ID });
  seedBot(db, { id: "bot-own", workspaceId: "default", scope: "owned", multiplier: 1 });
  seedBot(db, { id: "bot-not-ready", workspaceId: "default", scope: "owned" });
  seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared", multiplier: 10 });
  seedBot(db, { id: "bot-no-chain", workspaceId: "default", scope: "owned" });
  seedBot(db, { id: "bot-legacy", workspaceId: "default", scope: "owned" });
  mountChain(db, "app-1", "default", [
    "bot-non-omp",
    "bot-own",
    "bot-not-ready",
    "bot-shared",
    "bot-no-chain",
    "bot-legacy",
  ]);
  await configureBot(db, {
    botId: "bot-non-omp",
    chain: "opencode/deepseek-v4.1-flash",
    keys: { opencode: [KEY_OWN_1] },
  });
  await configureBot(db, {
    botId: "bot-own",
    chain: "opencode/deepseek-v4.1-flash",
    keys: { opencode: [KEY_OWN_1, KEY_OWN_2] },
    override: { role: "code-reviewer", chainName: "deep-alt", chain: "opencode/deepseek-v4.1-flash" },
  });
  await configureBot(db, {
    botId: "bot-not-ready",
    chain: "opencode/deepseek-v4.1-flash",
  });
  await configureBot(db, {
    botId: "bot-shared",
    workspaceId: "provider",
    chain: "my-custom/custom-model",
    custom: { decl: CUSTOM_DECL, keys: [KEY_SHARED_1, KEY_SHARED_2] },
  });
  await configureBot(db, {
    botId: "bot-no-chain",
    keys: { opencode: [KEY_OWN_1] },
  });
  await configureBot(db, {
    botId: "bot-legacy",
    chain: "azure/gpt-4.1",
    keys: { "azure-openai": [KEY_LEGACY] },
  });
}

async function buildMainPlan(db: TestD1, encryptionKey: string | undefined = TEST_KEY) {
  return buildFallbackPlan({
    db,
    mode: "self-hosted",
    appId: "app-1",
    workspaceId: "default",
    level: "deep",
    now: new Date(),
    encryptionKey,
    attemptId: ATTEMPT_ID,
  });
}

async function plannedPlan(db: TestD1) {
  const result = await buildMainPlan(db);
  if (result.kind !== "planned") throw new Error(`expected planned, got ${result.kind}`);
  return result.plan;
}

describe("buildFallbackPlan — frozen multi-bot plan", () => {
  test("freezes eligible bots in chain order and skips non-omp, not-ready, no-chain and legacy bots", async () => {
    const db = createMigratedTestD1();
    await seedMainApp(db);

    const result = await buildMainPlan(db);
    expect(result.kind).toBe("planned");
    if (result.kind !== "planned") return;
    const { plan } = result;

    expect(plan.attemptId).toBe(ATTEMPT_ID);
    expect(plan.workspaceId).toBe("default");
    expect(plan.appId).toBe("app-1");
    expect(plan.configDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.bots.map((bot) => bot.botId)).toEqual(["bot-own", "bot-shared"]);
    expect(plan.bots[0]).toEqual({
      botId: "bot-own",
      position: 2,
      scope: "own",
      workspaceId: "default",
      source: "byok",
      multiplier: 1,
      modelChain: "opencode/deepseek-v4.1-flash",
      modelOverrides: { "code-reviewer": "opencode/deepseek-v4.1-flash" },
      customProviders: [],
      keyIds: { opencode: [await providerKeyId(KEY_OWN_1), await providerKeyId(KEY_OWN_2)].sort() },
      sandboxImageId: "omp",
    });
    expect(plan.bots[1]).toEqual({
      botId: "bot-shared",
      position: 4,
      scope: "shared",
      workspaceId: "provider",
      source: "shared",
      multiplier: 10,
      modelChain: "my-custom/custom-model",
      modelOverrides: {},
      customProviders: [
        {
          provider_id: "my-custom",
          base_url: "https://custom.example.com/v1",
          api: "openai-completions",
          model_ids: ["custom-model", "custom-fast"],
          models_meta: {
            "custom-model": {
              contextWindow: 128000,
              maxTokens: 8192,
              name: "Custom Model",
              reasoning: true,
              input: ["text"],
            },
          },
        },
      ],
      keyIds: { "my-custom": [await providerKeyId(KEY_SHARED_1), await providerKeyId(KEY_SHARED_2)].sort() },
      sandboxImageId: "omp",
    });

    const serialized = JSON.stringify(plan);
    for (const secret of [KEY_OWN_1, KEY_OWN_2, KEY_SHARED_1, KEY_SHARED_2, KEY_LEGACY, KEY_CUSTOM_3]) {
      expect(serialized).not.toContain(secret);
    }
    db.raw.close();
  });

  test("returns no-proxy-supported-bot when no candidate survives", async () => {
    const db = createMigratedTestD1();
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-no-chain", workspaceId: "default", scope: "owned" });
    mountChain(db, "app-1", "default", ["bot-no-chain"]);
    await configureBot(db, { botId: "bot-no-chain", keys: { opencode: [KEY_OWN_1] } });

    expect(await buildMainPlan(db)).toEqual({
      kind: "refused",
      refusal: { kind: "no-proxy-supported-bot" },
    });
    db.raw.close();
  });

  test("propagates the chain evaluator refusal unchanged", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "provider");
    seedApp(db, "app-1");
    seedBot(db, { id: "bot-shared", workspaceId: "provider", scope: "shared" });
    mountChain(db, "app-1", "default", ["bot-shared"]);
    await configureBot(db, {
      botId: "bot-shared",
      workspaceId: "provider",
      chain: "opencode/deepseek-v4.1-flash",
      keys: { opencode: [KEY_SHARED_1] },
    });

    expect(
      await buildFallbackPlan({
        db,
        mode: "saas",
        appId: "app-1",
        workspaceId: "default",
        level: "deep",
        now: new Date(),
        encryptionKey: TEST_KEY,
        attemptId: ATTEMPT_ID,
      }),
    ).toEqual({
      kind: "refused",
      refusal: { kind: "shared-bot-ineligible", reason: "account_age_unverified" },
    });
    db.raw.close();
  });

  test("skips a bot whose config cannot be decrypted instead of leaking or throwing", async () => {
    const db = createMigratedTestD1();
    await seedMainApp(db);
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(await buildMainPlan(db, Buffer.alloc(32, 9).toString("base64"))).toEqual({
        kind: "refused",
        refusal: { kind: "no-proxy-supported-bot" },
      });
    } finally {
      console.warn = warn;
      db.raw.close();
    }
  });

  test("fails closed when the admission bot's chain is proxy-unsupported", async () => {
    const db = createMigratedTestD1();
    await seedMainApp(db);
    await expect(
      buildFallbackPlan({
        db,
        mode: "self-hosted",
        appId: "app-1",
        workspaceId: "default",
        level: "deep",
        now: new Date(),
        encryptionKey: TEST_KEY,
        attemptId: ATTEMPT_ID,
        admissionBotId: "bot-legacy",
      }),
    ).rejects.toThrow(ConfigUnresolvedError);
    await expect(
      buildFallbackPlan({
        db,
        mode: "self-hosted",
        appId: "app-1",
        workspaceId: "default",
        level: "deep",
        now: new Date(),
        encryptionKey: TEST_KEY,
        attemptId: ATTEMPT_ID,
        admissionBotId: "bot-legacy",
      }),
    ).rejects.toThrow(
      `attempt ${ATTEMPT_ID}: provider azure is not supported by the LLM proxy (invalid_base_url)`,
    );
    db.raw.close();
  });

  test("refuses an unsupported admission bot even when eligibility would skip it", async () => {
    const db = createMigratedTestD1();
    await seedMainApp(db);
    await configureBot(db, {
      botId: "bot-non-omp",
      chain: "azure/gpt-4.1",
      keys: { "azure-openai": [KEY_LEGACY] },
    });
    await expect(
      buildFallbackPlan({
        db,
        mode: "self-hosted",
        appId: "app-1",
        workspaceId: "default",
        level: "deep",
        now: new Date(),
        encryptionKey: TEST_KEY,
        attemptId: ATTEMPT_ID,
        admissionBotId: "bot-non-omp",
      }),
    ).rejects.toThrow(
      `attempt ${ATTEMPT_ID}: provider azure is not supported by the LLM proxy (invalid_base_url)`,
    );
    db.raw.close();
  });
});

describe("buildFallbackPlan — configDigest sensitivity", () => {
  test("changes when any bot's chain, override, custom declaration, key pool or image changes", async () => {
    const baselineDb = createMigratedTestD1();
    await seedMainApp(baselineDb);
    const baseline = await plannedPlan(baselineDb);
    baselineDb.raw.close();

    const mutations: Array<{ name: string; mutate: (db: TestD1) => Promise<void> }> = [
      {
        name: "chain",
        mutate: (db) =>
          configureBot(db, {
            botId: "bot-own",
            chain: "opencode/deepseek-v4-pro",
            override: { role: "code-reviewer", chainName: "deep-alt", chain: "opencode/deepseek-v4.1-flash" },
          }),
      },
      {
        name: "override",
        mutate: async (db) => {
          await createAppConfigStore(db, TEST_KEY).clearModelChainSeat(
            authority("bot-own"),
            "bot-own",
            "code-reviewer",
          );
        },
      },
      {
        name: "custom declaration",
        mutate: (db) =>
          createAppConfigStore(db, TEST_KEY).upsertCustomProvider(
            authority("bot-shared", "provider"),
            "bot-shared",
            {
              ...CUSTOM_DECL,
              models_meta: {
                "custom-model": { ...CUSTOM_DECL.models_meta!["custom-model"]!, name: "Renamed Model" },
              },
            },
            KEY_SHARED_1,
          ),
      },
      {
        name: "key pool",
        mutate: (db) =>
          createAppConfigStore(db, TEST_KEY).addCustomProviderKey(
            authority("bot-shared", "provider"),
            "bot-shared",
            "my-custom",
            KEY_CUSTOM_3,
            { base_url: CUSTOM_DECL.base_url, api: CUSTOM_DECL.api },
          ),
      },
      {
        name: "image",
        mutate: async (db) => {
          db.raw.prepare("UPDATE review_bots SET sandbox_image_id = ? WHERE id = 'bot-own'").run(ALT_OMP_ID);
        },
      },
    ];

    for (const mutation of mutations) {
      const db = createMigratedTestD1();
      await seedMainApp(db);
      await mutation.mutate(db);
      const plan = await plannedPlan(db);
      expect(plan.configDigest, mutation.name).not.toBe(baseline.configDigest);
      db.raw.close();
    }
  });
});

describe("revalidateFallbackPlanDigest", () => {
  test("returns ok when live state still matches the frozen plan", async () => {
    const db = createMigratedTestD1();
    await seedMainApp(db);
    const plan = await plannedPlan(db);
    expect(await revalidateFallbackPlanDigest({ db, encryptionKey: TEST_KEY, plan })).toEqual({ ok: true });
    db.raw.close();
  });

  test("returns bot_missing when a planned bot is archived or leaves the chain", async () => {
    const archivedDb = createMigratedTestD1();
    await seedMainApp(archivedDb);
    const archivedPlan = await plannedPlan(archivedDb);
    archivedDb.raw.prepare("UPDATE review_bots SET archived_at = ? WHERE id = 'bot-own'").run(TS);
    expect(await revalidateFallbackPlanDigest({ db: archivedDb, encryptionKey: TEST_KEY, plan: archivedPlan })).toEqual({
      ok: false,
      reason: "bot_missing",
    });
    archivedDb.raw.close();

    const removedDb = createMigratedTestD1();
    await seedMainApp(removedDb);
    const removedPlan = await plannedPlan(removedDb);
    removedDb.raw.prepare("DELETE FROM app_install_bots WHERE bot_id = 'bot-shared'").run();
    expect(await revalidateFallbackPlanDigest({ db: removedDb, encryptionKey: TEST_KEY, plan: removedPlan })).toEqual({
      ok: false,
      reason: "bot_missing",
    });
    removedDb.raw.close();
  });

  test("returns bot_not_omp when a planned bot's image is no longer an enabled omp image", async () => {
    const db = createMigratedTestD1();
    await seedMainApp(db);
    const plan = await plannedPlan(db);
    db.raw.prepare("UPDATE review_bots SET sandbox_image_id = ? WHERE id = 'bot-shared'").run(NON_OMP_ID);
    expect(await revalidateFallbackPlanDigest({ db, encryptionKey: TEST_KEY, plan })).toEqual({
      ok: false,
      reason: "bot_not_omp",
    });
    db.raw.close();
  });

  test("returns config_changed when chain, override, custom declaration, key pool or image changes", async () => {
    const mutations: Array<{ name: string; mutate: (db: TestD1) => Promise<void> }> = [
      {
        name: "chain",
        mutate: (db) =>
          configureBot(db, {
            botId: "bot-own",
            chain: "opencode/deepseek-v4-pro",
            override: { role: "code-reviewer", chainName: "deep-alt", chain: "opencode/deepseek-v4.1-flash" },
          }),
      },
      {
        name: "override",
        mutate: (db) =>
          createAppConfigStore(db, TEST_KEY).clearModelChainSeat(authority("bot-own"), "bot-own", "code-reviewer"),
      },
      {
        name: "custom declaration",
        mutate: (db) =>
          createAppConfigStore(db, TEST_KEY).upsertCustomProvider(
            authority("bot-shared", "provider"),
            "bot-shared",
            {
              ...CUSTOM_DECL,
              models_meta: {
                "custom-model": { ...CUSTOM_DECL.models_meta!["custom-model"]!, name: "Renamed Model" },
              },
            },
            KEY_SHARED_1,
          ),
      },
      {
        name: "key pool",
        mutate: (db) =>
          createAppConfigStore(db, TEST_KEY).addCustomProviderKey(
            authority("bot-shared", "provider"),
            "bot-shared",
            "my-custom",
            KEY_CUSTOM_3,
            { base_url: CUSTOM_DECL.base_url, api: CUSTOM_DECL.api },
          ),
      },
      {
        name: "image",
        mutate: async (db) => {
          db.raw.prepare("UPDATE review_bots SET sandbox_image_id = ? WHERE id = 'bot-own'").run(ALT_OMP_ID);
        },
      },
    ];

    for (const mutation of mutations) {
      const db = createMigratedTestD1();
      await seedMainApp(db);
      const plan = await plannedPlan(db);
      await mutation.mutate(db);
      expect(
        await revalidateFallbackPlanDigest({ db, encryptionKey: TEST_KEY, plan }),
        mutation.name,
      ).toEqual({ ok: false, reason: "config_changed" });
      db.raw.close();
    }
  });
});

describe("proxySupportRefusal", () => {
  test("returns null for a supported chain and the first unsupported provider otherwise", () => {
    expect(
      proxySupportRefusal({ keys: {}, modelChain: "opencode/deepseek-v4.1-flash" }, undefined),
    ).toBeNull();
    expect(
      proxySupportRefusal({ keys: {}, modelChain: "opencode/deepseek-v4.1-flash" }, undefined, {
        "code-reviewer": "azure/gpt-4.1",
      }),
    ).toEqual({ provider: "azure", reason: "invalid_base_url" });
    expect(
      proxySupportRefusal(
        { keys: {}, modelChain: "my-custom/custom-model" },
        [
          {
            provider_id: "my-custom",
            base_url: "https://custom.example.com/v1",
            api: "openai-completions",
            model_ids: ["custom-model"],
            api_keys: [],
          },
        ],
      ),
    ).toBeNull();
  });
});
