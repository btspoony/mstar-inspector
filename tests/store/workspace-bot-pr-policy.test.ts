import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  BOT_PR_ALLOWLIST_MAX_ENTRIES,
  BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH,
  DEFAULT_BOT_PR_POLICY,
  isBotLoginAllowed,
  isValidBotAllowlistEntry,
  normalizeBotLogin,
  parseBotPrPolicyInput,
  parseStoredBotPrPolicy,
  readWorkspaceBotPrPolicy,
  setWorkspaceBotPrPolicy,
} from "../../src/store/workspace-bot-pr-policy";
import { applyMigration, createMigratedTestD1, migrationNumber, wrapDb } from "./helpers";

const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations");

function createDbThrough0177() {
  const raw = new Database(":memory:");
  const through0177 = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql") && migrationNumber(name) <= 177)
    .sort((a, b) => migrationNumber(a) - migrationNumber(b) || (a < b ? -1 : a > b ? 1 : 0));
  applyMigration(raw, through0177);
  return wrapDb(raw);
}

describe("migrations/0178_workspace_bot_pr_policy.sql", () => {
  test("applies cleanly on top of 0177 with pre-existing workspace rows as NULL/undefaulted", () => {
    const db = createDbThrough0177();
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, datetime('now'), NULL)",
      )
      .run("ws-existing", "existing", "Existing Workspace");

    applyMigration(db.raw, ["0178_workspace_bot_pr_policy.sql"]);

    const columns = db.raw.query("PRAGMA table_info(workspaces)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
    }>;
    expect(columns.find((column) => column.name === "review_bot_prs")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(columns.find((column) => column.name === "review_bot_allowlist_json")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(
      db.raw
        .query("SELECT review_bot_prs, review_bot_allowlist_json FROM workspaces WHERE id = 'ws-existing'")
        .get(),
    ).toEqual({ review_bot_prs: null, review_bot_allowlist_json: null });
  });

  test("CHECK constraint accepts NULL and valid modes and rejects invalid modes", () => {
    const db = createMigratedTestD1();
    const statement = db.raw.prepare("UPDATE workspaces SET review_bot_prs = ? WHERE id = 'default'");

    for (const mode of [null, "ignore", "allow_list", "all"] as const) {
      expect(() => statement.run(mode)).not.toThrow();
      expect(
        db.raw.query("SELECT review_bot_prs FROM workspaces WHERE id = 'default'").get(),
      ).toEqual({ review_bot_prs: mode });
    }

    for (const invalid of ["allowlist", "ALL", "auto", ""]) {
      expect(() => statement.run(invalid), invalid).toThrow(/CHECK constraint failed/);
    }
  });
});

describe("workspace-bot-pr-policy helpers and store", () => {
  test("normalizeBotLogin trims, ASCII-lowercases, and strips one trailing [bot]", () => {
    expect(normalizeBotLogin("  Dependabot[BOT]  ")).toBe("dependabot");
    expect(normalizeBotLogin("Renovate[bot]")).toBe("renovate");
    expect(normalizeBotLogin("renovate")).toBe("renovate");
    expect(normalizeBotLogin("dependabot[bot][bot]")).toBe("dependabot[bot]");
  });

  test("isValidBotAllowlistEntry enforces raw length and slug syntax", () => {
    expect(isValidBotAllowlistEntry("a")).toBe(true);
    expect(isValidBotAllowlistEntry("dependabot[bot]")).toBe(true);
    expect(isValidBotAllowlistEntry("x".repeat(BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH))).toBe(true);
    expect(isValidBotAllowlistEntry("x".repeat(BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH + 1))).toBe(false);
    expect(isValidBotAllowlistEntry("x".repeat(BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH - 5) + "[bot]")).toBe(
      true,
    );
    expect(isValidBotAllowlistEntry("x".repeat(BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH - 4) + "[bot]")).toBe(
      false,
    );

    for (const bad of [
      "",
      "   ",
      "[bot]",
      "@dependabot",
      "a/b",
      "bot name",
      "*",
      "-dependabot",
      "dependabot-",
      "dependabot[bot][bot]",
    ]) {
      expect(isValidBotAllowlistEntry(bad), bad).toBe(false);
    }
  });

  test("parseBotPrPolicyInput normalizes, dedupes, defaults omitted allowlist, and enforces bounds", () => {
    expect(parseBotPrPolicyInput({ mode: "ignore" })).toEqual({
      ok: true,
      policy: { mode: "ignore", allowlist: [] },
    });

    expect(
      parseBotPrPolicyInput({
        mode: "allow_list",
        allowlist: [" Dependabot[bot] ", "renovate", "dependabot", "RENOVATE[BOT]"],
      }),
    ).toEqual({
      ok: true,
      policy: { mode: "allow_list", allowlist: ["dependabot", "renovate"] },
    });

    const maxEntries = Array.from({ length: BOT_PR_ALLOWLIST_MAX_ENTRIES }, (_, i) => `bot-${i}`);
    expect(parseBotPrPolicyInput({ mode: "allow_list", allowlist: maxEntries })).toMatchObject({
      ok: true,
    });
    expect(
      parseBotPrPolicyInput({ mode: "allow_list", allowlist: [...maxEntries, "bot-overflow"] }).ok,
    ).toBe(false);
  });

  test("parseBotPrPolicyInput rejects malformed payloads even when mode !== allow_list", () => {
    for (const invalid of [
      null,
      undefined,
      "ignore",
      [],
      { mode: "invalid" },
      { mode: "allow_list", allowlist: "dependabot" },
      { mode: "allow_list", allowlist: null },
      { mode: "allow_list", allowlist: [123] },
      { mode: "ignore", allowlist: ["@dependabot"] },
      { mode: "all", allowlist: ["a/b"] },
      { mode: "all", allowlist: ["bot name"] },
      { mode: "allow_list", allowlist: ["*"] },
      { mode: "allow_list", allowlist: ["x".repeat(BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH + 1)] },
    ]) {
      expect(parseBotPrPolicyInput(invalid).ok, JSON.stringify(invalid)).toBe(false);
    }
  });

  test("parseStoredBotPrPolicy returns safe fresh defaults for NULL, unknown modes, and corrupt JSON", () => {
    expect(parseStoredBotPrPolicy(null)).toEqual(DEFAULT_BOT_PR_POLICY);
    expect(
      parseStoredBotPrPolicy({ review_bot_prs: null, review_bot_allowlist_json: '["dependabot"]' }),
    ).toEqual({ mode: "ignore", allowlist: [] });
    expect(
      parseStoredBotPrPolicy({ review_bot_prs: "bogus", review_bot_allowlist_json: '["dependabot"]' }),
    ).toEqual({ mode: "ignore", allowlist: [] });
    expect(
      parseStoredBotPrPolicy({ review_bot_prs: "allow_list", review_bot_allowlist_json: "{not-json" }),
    ).toEqual({ mode: "allow_list", allowlist: [] });
    expect(
      parseStoredBotPrPolicy({
        review_bot_prs: "allow_list",
        review_bot_allowlist_json: '["dependabot", "bad/entry"]',
      }),
    ).toEqual({ mode: "allow_list", allowlist: [] });
    expect(
      parseStoredBotPrPolicy({
        review_bot_prs: "allow_list",
        review_bot_allowlist_json: '{"dependabot":true}',
      }),
    ).toEqual({ mode: "allow_list", allowlist: [] });

    const first = parseStoredBotPrPolicy(null);
    first.allowlist.push("mutated");
    expect(parseStoredBotPrPolicy(null)).toEqual({ mode: "ignore", allowlist: [] });
  });

  test("isBotLoginAllowed enforces mode rules and hard anti-self-loop guard", () => {
    expect(isBotLoginAllowed("dependabot[bot]", { mode: "ignore", allowlist: ["dependabot"] }, "my-app")).toBe(
      false,
    );
    expect(isBotLoginAllowed("Dependabot[BOT]", { mode: "allow_list", allowlist: ["dependabot"] }, "my-app")).toBe(
      true,
    );
    expect(isBotLoginAllowed("renovate[bot]", { mode: "allow_list", allowlist: ["dependabot"] }, "my-app")).toBe(
      false,
    );
    expect(isBotLoginAllowed("renovate[bot]", { mode: "all", allowlist: [] }, "my-app")).toBe(true);

    // Self-app bot is denied under every mode, even when listed.
    expect(
      isBotLoginAllowed("My-App[BOT]", { mode: "allow_list", allowlist: ["my-app"] }, "my-app"),
    ).toBe(false);
    expect(isBotLoginAllowed("my-app[bot]", { mode: "all", allowlist: [] }, "my-app")).toBe(false);
    expect(isBotLoginAllowed("my-app[bot]", { mode: "ignore", allowlist: [] }, "my-app")).toBe(false);

    // Unsynced/empty appSlug fails closed under non-ignore modes.
    expect(isBotLoginAllowed("dependabot[bot]", { mode: "all", allowlist: [] }, "")).toBe(false);
    expect(isBotLoginAllowed("dependabot[bot]", { mode: "all", allowlist: [] }, "   ")).toBe(false);
    expect(isBotLoginAllowed("dependabot[bot]", { mode: "all", allowlist: [] }, undefined)).toBe(false);
    expect(
      isBotLoginAllowed("dependabot[bot]", { mode: "allow_list", allowlist: ["dependabot"] }, ""),
    ).toBe(false);
    expect(
      isBotLoginAllowed("dependabot[bot]", { mode: "all", allowlist: [] }, "inspector-bot"),
    ).toBe(true);

    // DEFAULT_BOT_PR_POLICY and its allowlist array are frozen.
    expect(Object.isFrozen(DEFAULT_BOT_PR_POLICY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_BOT_PR_POLICY.allowlist)).toBe(true);
  });

  test("readWorkspaceBotPrPolicy and setWorkspaceBotPrPolicy round-trip and respect deleted_at", async () => {
    const db = createMigratedTestD1();
    expect(await readWorkspaceBotPrPolicy(db, "missing")).toEqual({ mode: "ignore", allowlist: [] });
    expect(await readWorkspaceBotPrPolicy(db, "default")).toEqual({ mode: "ignore", allowlist: [] });

    db.raw
      .prepare("UPDATE workspaces SET review_bot_allowlist_json = '{corrupt' WHERE id = 'default'")
      .run();
    expect(await readWorkspaceBotPrPolicy(db, "default")).toEqual({ mode: "ignore", allowlist: [] });

    const saved = await setWorkspaceBotPrPolicy(db, "default", {
      mode: "allow_list",
      allowlist: ["Dependabot[bot]", " renovate ", "dependabot"],
    });
    expect(saved).toBe(true);
    expect(await readWorkspaceBotPrPolicy(db, "default")).toEqual({
      mode: "allow_list",
      allowlist: ["dependabot", "renovate"],
    });

    await expect(
      setWorkspaceBotPrPolicy(db, "default", { mode: "allow_list", allowlist: ["@bad"] }),
    ).rejects.toThrow();

    expect(
      await setWorkspaceBotPrPolicy(db, "missing", { mode: "all", allowlist: [] }),
    ).toBe(false);

    db.raw
      .prepare("UPDATE workspaces SET deleted_at = datetime('now') WHERE id = 'default'")
      .run();
    expect(await readWorkspaceBotPrPolicy(db, "default")).toEqual({ mode: "ignore", allowlist: [] });
    expect(
      await setWorkspaceBotPrPolicy(db, "default", { mode: "all", allowlist: [] }),
    ).toBe(false);
  });
});
