import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { enabledSandboxImages } from "../../src/contracts/sandbox-images";
import {
  classifyBotSetupReadiness,
  readBotSetupReadiness,
  type BotSetupReadiness,
} from "../../src/dashboard/bot-setup-readiness";
import type { BotSetupConfig } from "../../src/dashboard/app-config-store";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const image = enabledSandboxImages().find((entry) => entry.runtime === "omp")!;
const ready = { ready: true, reason: null };
const unready = (reason: Exclude<BotSetupReadiness["reason"], null>): BotSetupReadiness => ({ ready: false, reason });

function config(overrides: Partial<BotSetupConfig> = {}): BotSetupConfig {
  return {
    chains: [{ name: "default", chain: "openai/example", is_default: 1 }],
    seats: [],
    providers: ["openai"],
    custom: [],
    verified: [],
    ...overrides,
  };
}

const custom = {
  provider_id: "private-provider",
  base_url: "https://provider.example/v1",
  api: "openai-completions" as const,
  model_ids: ["private-model", "model:high"],
  has_keys: true,
};

function customConfig(): BotSetupConfig {
  return config({
    chains: [{ name: "default", chain: "private-provider/private-model", is_default: 1 }],
    providers: [],
    custom: [custom],
  });
}

describe("Bot setup classifier", () => {
  test("name-only Bots and empty default chains are never ready", () => {
    for (const chains of [[], [{ name: "default", chain: " , , ", is_default: 1 }]]) {
      expect(classifyBotSetupReadiness(config({ chains }), image)).toEqual(unready("model_chain_missing"));
    }
  });

  test("builtin configuration does not require fresh verification or a discovered model list", () => {
    expect(classifyBotSetupReadiness(config(), image)).toEqual(ready);
    expect(classifyBotSetupReadiness(config({
      verified: [{ provider: "openai", models: [], fetched_at: "2000-01-01" }],
    }), image)).toEqual(ready);
  });

  test("custom declaration with a model and a key is ready", () => {
    expect(classifyBotSetupReadiness(customConfig(), image)).toEqual(ready);
  });

  test("keyless builtin, drained custom pool and removed provider are unready", () => {
    expect(classifyBotSetupReadiness(config({ providers: [] }), image))
      .toEqual(unready("provider_configuration_missing"));
    expect(classifyBotSetupReadiness({ ...customConfig(), custom: [{ ...custom, has_keys: false }] }, image))
      .toEqual(unready("provider_configuration_missing"));
    expect(classifyBotSetupReadiness({ ...customConfig(), custom: [] }, image))
      .toEqual(unready("provider_configuration_missing"));
    expect(classifyBotSetupReadiness(config({
      chains: [{ name: "default", chain: "removed-provider/model", is_default: 1 }],
      providers: ["removed-provider"],
    }), image)).toEqual(unready("provider_configuration_missing"));
  });

  test("a retired builtin id is satisfied by a stored key under either product id", () => {
    // The runner canonicalizes `gemini` to `google`; a chain stored under the
    // retired id and a key stored under the surviving one are the same pool.
    expect(classifyBotSetupReadiness(config({
      chains: [{ name: "default", chain: "gemini/example", is_default: 1 }],
      providers: ["google"],
    }), image)).toEqual(ready);
    expect(classifyBotSetupReadiness(config({
      chains: [{ name: "default", chain: "gemini/example", is_default: 1 }],
      providers: ["openai"],
    }), image)).toEqual(unready("provider_configuration_missing"));
  });

  test("malformed selectors and custom declarations fail closed", () => {
    for (const chain of ["model-without-provider", "/model", "openai/"]) {
      expect(classifyBotSetupReadiness(config({ chains: [{ name: "default", chain, is_default: 1 }] }), image))
        .toEqual(unready("configuration_invalid"));
    }
    for (const declaration of [
      { ...custom, base_url: "http://provider.example" },
      { ...custom, api: "unknown" as typeof custom.api },
      { ...custom, model_ids: [] },
    ]) {
      expect(classifyBotSetupReadiness({ ...customConfig(), custom: [declaration] }, image))
        .toEqual(unready("configuration_invalid"));
    }
  });

  test("verified and custom model membership reuse literal and thinking suffix semantics", () => {
    expect(classifyBotSetupReadiness(config({
      verified: [{ provider: "openai", models: ["other"], fetched_at: "2000-01-01" }],
    }), image)).toEqual(unready("configuration_invalid"));
    for (const model of ["private-model:high", "model:high"]) {
      expect(classifyBotSetupReadiness({
        ...customConfig(), chains: [{ name: "default", chain: `private-provider/${model}`, is_default: 1 }],
      }, image)).toEqual(ready);
    }
    expect(classifyBotSetupReadiness({
      ...customConfig(), custom: [{ ...custom, model_ids: ["other"] }],
    }, image)).toEqual(unready("configuration_invalid"));
  });

  test("every referenced seat chain must exist, be nonempty and have provider coverage", () => {
    const seats = [{ role: "code-reviewer", chain_name: "deep" }];
    expect(classifyBotSetupReadiness(config({ seats }), image)).toEqual(unready("configuration_invalid"));
    for (const chain of ["", " , ", "invalid"]) {
      expect(classifyBotSetupReadiness(config({
        seats, chains: [...config().chains, { name: "deep", chain, is_default: 0 }],
      }), image)).toEqual(unready("configuration_invalid"));
    }
    const withSeat = config({
      seats,
      chains: [...config().chains, { name: "deep", chain: "private-provider/private-model", is_default: 0 }],
    });
    expect(classifyBotSetupReadiness(withSeat, image)).toEqual(unready("provider_configuration_missing"));
    expect(classifyBotSetupReadiness({ ...withSeat, custom: [custom] }, image)).toEqual(ready);
  });

  test("unused named chains do not obstruct readiness; seat defaults use the default chain", () => {
    expect(classifyBotSetupReadiness(config({
      chains: [...config().chains, { name: "unused", chain: "", is_default: 0 }],
      seats: [{ role: "code-reviewer", chain_name: "default" }],
    }), image)).toEqual(ready);
  });

  test("unknown seat roles and invalid default-row flags are unready", () => {
    expect(classifyBotSetupReadiness(config({ seats: [{ role: "unknown", chain_name: "default" }] }), image))
      .toEqual(unready("configuration_invalid"));
    expect(classifyBotSetupReadiness(config({
      chains: [{ name: "default", chain: "openai/example", is_default: 0 }],
    }), image)).toEqual(unready("configuration_invalid"));
  });

  test("unknown and disabled runtimes cannot be ready", () => {
    expect(classifyBotSetupReadiness(config(), undefined)).toEqual(unready("runtime_unavailable"));
    expect(classifyBotSetupReadiness(config(), { ...image, enabled: false }))
      .toEqual(unready("runtime_unavailable"));
  });
});

const databases: TestD1[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.raw.close();
});

function world(): TestD1 {
  const db = createMigratedTestD1();
  databases.push(db);
  for (const id of ["owner", "consumer"]) {
    db.raw.prepare(`INSERT INTO workspaces (id, slug, name, created_by, created_at)
      VALUES (?, ?, ?, 'fixture', datetime('now'))`).run(id, id, id);
  }
  return db;
}

function bot(db: TestD1, id: string, scope = "owned"): void {
  db.raw.prepare(`INSERT INTO review_bots
    (id, workspace_id, name, scope, sandbox_image_id, multiplier, created_at, updated_at)
    VALUES (?, 'owner', ?, ?, ?, 1, datetime('now'), datetime('now'))`).run(id, id, scope, image.id);
}

function chain(db: TestD1, id: string, value = "openai/example"): void {
  db.raw.prepare(`INSERT INTO bot_model_chains (bot_id, name, chain, is_default, created_at, updated_at)
    VALUES (?, 'default', ?, 1, datetime('now'), datetime('now'))`).run(id, value);
}

function key(db: TestD1, id: string, keyId = "fixture", models?: string[]): void {
  db.raw.prepare(`INSERT INTO bot_provider_keys (bot_id, provider, key_id, key_enc, created_at)
    VALUES (?, 'openai', ?, 'not-an-encrypted-envelope', datetime('now'))`).run(id, keyId);
  if (models) db.raw.prepare(`INSERT INTO bot_provider_models (bot_id, provider, key_id, models_json, fetched_at)
    VALUES (?, 'openai', ?, ?, '2000-01-01')`).run(id, keyId, JSON.stringify(models));
}

describe("readBotSetupReadiness", () => {
  test("name-only is unready; configured builtin is ready without decrypt, network, or writes", async () => {
    const db = world();
    bot(db, "empty");
    bot(db, "configured");
    chain(db, "configured");
    key(db, "configured", "");
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      () => { throw new Error("no network"); },
      { preconnect: () => { throw new Error("no network"); } },
    ));
    const decryptSpy = spyOn(crypto.subtle, "decrypt").mockImplementation(() => { throw new Error("no decrypt"); });
    const before = db.raw.query("SELECT total_changes() AS n").get();
    try {
      const result = await readBotSetupReadiness(db, "owner", ["empty", "configured"]);
      expect(result.get("empty")).toEqual(unready("model_chain_missing"));
      expect(result.get("configured")).toEqual(ready);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(db.raw.query("SELECT total_changes() AS n").get()).toEqual(before);
    } finally {
      fetchSpy.mockRestore();
      decryptSpy.mockRestore();
    }
  });

  test("stored custom metadata and key presence are sufficient; draining its pool removes readiness", async () => {
    const db = world();
    bot(db, "custom", "shared");
    chain(db, "custom", "private-provider/private-model");
    db.raw.prepare(`INSERT INTO bot_custom_providers
      (bot_id, provider_id, base_url, api, model_ids, models_meta, created_at, updated_at)
      VALUES ('custom', ?, ?, ?, ?, '{}', datetime('now'), datetime('now'))`)
      .run(custom.provider_id, custom.base_url, custom.api, JSON.stringify(custom.model_ids));
    db.raw.run(`INSERT INTO bot_custom_provider_keys (bot_id, provider, key_id, key_enc, created_at)
      VALUES ('custom', 'private-provider', '', 'not-an-encrypted-envelope', datetime('now'))`);
    expect((await readBotSetupReadiness(db, "consumer", ["custom"])).get("custom")).toEqual(ready);
    db.raw.run("DELETE FROM bot_custom_provider_keys WHERE bot_id = 'custom'");
    expect((await readBotSetupReadiness(db, "owner", ["custom"])).get("custom"))
      .toEqual(unready("provider_configuration_missing"));
    expect((await readBotSetupReadiness(db, "consumer", ["custom"])).get("custom"))
      .toEqual(unready("shared_unconfigured"));
  });

  test("shared consumers receive one non-leaking reason for unfinished owner configuration", async () => {
    const db = world();
    for (const id of ["empty", "missing-key", "bad-chain", "runtime", "archive"]) bot(db, id, "shared");
    chain(db, "missing-key");
    chain(db, "bad-chain", "no-provider");
    db.raw.run("UPDATE review_bots SET sandbox_image_id = 'unknown' WHERE id = 'runtime'");
    db.raw.run("UPDATE review_bots SET archived_at = datetime('now') WHERE id = 'archive'");
    const result = await readBotSetupReadiness(db, "consumer", ["empty", "missing-key", "bad-chain", "runtime", "archive"]);
    for (const id of ["empty", "missing-key", "bad-chain"]) {
      expect(result.get(id)).toEqual(unready("shared_unconfigured"));
    }
    for (const id of ["runtime", "archive"]) expect(result.get(id)).toEqual(unready("unavailable"));
    expect(JSON.stringify([...result])).not.toMatch(/model_chain_missing|provider_configuration_missing|configuration_invalid/);
    expect((await readBotSetupReadiness(db, "owner", ["archive"])).get("archive")).toEqual(unready("archived"));
  });

  test("unshare, deletion, missing Bot and deleted owner remove accessibility", async () => {
    const db = world();
    bot(db, "shared", "shared");
    chain(db, "shared");
    key(db, "shared");
    expect((await readBotSetupReadiness(db, "consumer", ["shared"])).get("shared")).toEqual(ready);
    db.raw.run("UPDATE review_bots SET scope = 'owned' WHERE id = 'shared'");
    expect((await readBotSetupReadiness(db, "consumer", ["shared", "missing"])).get("shared"))
      .toEqual(unready("unavailable"));
    expect((await readBotSetupReadiness(db, "owner", ["missing"])).get("missing")).toEqual(unready("unavailable"));
    db.raw.run("UPDATE review_bots SET scope = 'shared', deleted_at = datetime('now') WHERE id = 'shared'");
    expect((await readBotSetupReadiness(db, "owner", ["shared"])).get("shared")).toEqual(unready("unavailable"));
    db.raw.run("UPDATE review_bots SET deleted_at = NULL WHERE id = 'shared'");
    db.raw.run("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = 'owner'");
    expect((await readBotSetupReadiness(db, "consumer", ["shared"])).get("shared")).toEqual(unready("unavailable"));
  });

  test("stored default and seat configuration errors remain unready", async () => {
    const db = world();
    bot(db, "seat");
    chain(db, "seat");
    key(db, "seat");
    db.raw.run("INSERT INTO bot_model_chain_seats (bot_id, role, chain_name) VALUES ('seat', 'code-reviewer', 'missing')");
    expect((await readBotSetupReadiness(db, "owner", ["seat"])).get("seat"))
      .toEqual(unready("configuration_invalid"));
  });

  test("builtin evidence follows the current pool intersection, not a removed or unverified sibling", async () => {
    const db = world();
    bot(db, "pool");
    chain(db, "pool");
    key(db, "pool", "first", ["example", "other"]);
    key(db, "pool", "second", ["other"]);
    expect((await readBotSetupReadiness(db, "owner", ["pool"])).get("pool"))
      .toEqual(unready("configuration_invalid"));
    db.raw.run("DELETE FROM bot_provider_keys WHERE key_id = 'second'");
    expect((await readBotSetupReadiness(db, "owner", ["pool"])).get("pool")).toEqual(ready);
    key(db, "pool", "unverified");
    expect((await readBotSetupReadiness(db, "owner", ["pool"])).get("pool")).toEqual(ready);
  });

  test("malformed metadata invalidates only its Bot and does not expose the parse error", async () => {
    const db = world();
    for (const id of ["bad", "good"]) {
      bot(db, id, "shared");
      chain(db, id);
      key(db, id, "first", ["example"]);
    }
    db.raw.run("UPDATE bot_provider_models SET models_json = 'private malformed data' WHERE bot_id = 'bad'");
    const result = await readBotSetupReadiness(db, "owner", ["bad", "good"]);
    expect(result.get("bad")).toEqual(unready("configuration_invalid"));
    expect(result.get("good")).toEqual(ready);
    expect((await readBotSetupReadiness(db, "consumer", ["bad"])).get("bad")).toEqual(unready("shared_unconfigured"));
  });

  test("failed access reads reject instead of reporting Bot unavailability", async () => {
    const db = world();
    bot(db, "bot");
    chain(db, "bot");
    key(db, "bot");
    const accessError = new Error("unavailable database");
    const failedAccess = { ...db, prepare: () => { throw accessError; } };
    await expect(readBotSetupReadiness(failedAccess, "owner", ["bot"])).rejects.toBe(accessError);
  });

  test("failed metadata reads reject instead of reporting Bot unavailability", async () => {
    const db = world();
    bot(db, "bot");
    chain(db, "bot");
    key(db, "bot");
    const metadataError = new Error("unavailable metadata");
    const failedMetadata = { ...db, batch: async () => { throw metadataError; } };
    await expect(readBotSetupReadiness(failedMetadata, "owner", ["bot"])).rejects.toBe(metadataError);
  });

  test("distinct IDs are batched beyond D1's bind ceiling; an empty input needs no database", async () => {
    const db = world();
    const ids = Array.from({ length: 125 }, (_, index) => `bot-${index}`);
    for (const id of ids) { bot(db, id); chain(db, id); key(db, id); }
    const result = await readBotSetupReadiness(db, "owner", [...ids, ...ids]);
    expect(result.size).toBe(ids.length);
    for (const value of result.values()) expect(value).toEqual(ready);
    expect(db.boundValueCounts!.every((count) => count <= 100)).toBe(true);
    const noReads = { ...db, prepare: () => { throw new Error("must not read"); } };
    expect((await readBotSetupReadiness(noReads, "owner", [])).size).toBe(0);
  });
});
