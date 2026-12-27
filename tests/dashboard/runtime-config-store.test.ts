import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import {
  BILLING_PAST_DUE_GRACE_DEFAULT,
  BILLING_PAST_DUE_GRACE_KEY,
  BILLING_PAST_DUE_GRACE_MAX,
  BILLING_PAST_DUE_GRACE_MIN,
  CHECK_TERMINALIZE_KEY,
  GATE_SECRETS_RETENTION_AUDIT_SQL,
  GATE_SECRETS_RETENTION_HOURS_DEFAULT,
  GATE_SECRETS_RETENTION_HOURS_KEY,
  GATE_SECRETS_RETENTION_HOURS_MAX,
  GATE_SECRETS_RETENTION_HOURS_MIN,
  CHECK_UPDATE_KEY,
  COMMENT_CLAIM_ATTEMPTS_KEY,
  COMMENT_CLAIM_OUTBOX_KEY,
  COMMENT_CLAIM_RETRY_KEY,
  MAINTENANCE_ENABLED_KEY,
  MAINTENANCE_REASON_KEY,
  MAINTENANCE_SINCE_KEY,
  OFFICIAL_WORKSPACE_KEY,
  PUBLIC_ORIGIN_KEY,
  RECHECK_ASSIGNMENT_KEY,
  REVIEW_LEVEL_KEY,
  REVIEW_ROUTE_WORKFLOW_KEY,
  RUNTIME_SETTING_DOMAINS,
  SYSTEM_CONCURRENCY_KEY,
  UnknownWorkspaceError,
  getBillingPastDueGrace,
  getGateSecretsRetentionHours,
  getMaintenanceMode,
  isRuntimeSettingKey,
  readOfficialWorkspaceId,
  reviewRunState,
  parseBillingPastDueGrace,
  parseGateSecretsRetention,
  setBillingPastDueGrace,
  setGateSecretsRetentionHours,
  setMaintenanceMode,
  setOfficialWorkspace,
} from "../../src/dashboard/runtime-config-store";

const NOW = "2026-02-01T00:00:00.000Z";
const LATER = "2026-02-02T00:00:00.000Z";

function seedWorkspace(db: TestD1, id: string, deleted = false): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_at, deleted_at)
       VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', ${deleted ? "'2026-01-02T00:00:00.000Z'" : "NULL"})`,
    )
    .run(id, id, id);
}

function seedOfficialRow(db: TestD1, value: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, 'fixture')`,
    )
    .run(OFFICIAL_WORKSPACE_KEY, value, NOW);
}

/** An ACTIVE subscription on `planId`; a workspace with no row resolves Free. */
function seedPlan(db: TestD1, workspaceId: string, planId = "pro"): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?)`,
    )
    .run(workspaceId, planId, NOW, NOW);
}

function storedValue(db: TestD1): string | null {
  const row = db.raw
    .query("SELECT value FROM review_runtime_settings WHERE key = ?")
    .get(OFFICIAL_WORKSPACE_KEY) as { value: string } | null;
  return row?.value ?? null;
}

type Audit = { action: string; target_type: string; target_id: string; detail: unknown };

function audits(db: TestD1): Audit[] {
  return (
    db.raw
      .prepare(
        `SELECT action, target_type, target_id, detail_json
           FROM platform_audit_events ORDER BY rowid`,
      )
      .all() as Array<{ action: string; target_type: string; target_id: string; detail_json: string | null }>
  ).map((row) => ({
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    detail: JSON.parse(row.detail_json ?? "null"),
  }));
}

describe("official workspace read (contract § 7.2.1)", () => {
  test("an absent row means no official workspace", async () => {
    const db = createMigratedTestD1();
    expect(await readOfficialWorkspaceId(db)).toBeNull();
  });

  test("a live workspace id round-trips", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedOfficialRow(db, "acme");
    expect(await readOfficialWorkspaceId(db)).toBe("acme");
  });

  test("an unknown, soft-deleted or unusable value degrades to null", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "retired", true);

    for (const value of ["nope", "retired", "", "default "]) {
      db.raw.prepare("DELETE FROM review_runtime_settings WHERE key = ?").run(OFFICIAL_WORKSPACE_KEY);
      seedOfficialRow(db, value);
      expect(await readOfficialWorkspaceId(db), `value ${JSON.stringify(value)}`).toBeNull();
    }
  });
});

describe("official workspace write (contract § 7.2.2)", () => {
  /**
   * One App owned by `workspaceId`: the App row plus its ownership mapping.
   * `installedOnly` skips the mapping and records an installation instead — the
   * shape an App has when the workspace merely installs someone else's.
   */
  function seedApp(
    db: TestD1,
    id: string,
    workspaceId: string,
    githubAppId: number,
    installedOnly = false,
  ): void {
    db.raw
      .prepare(
        `INSERT INTO github_apps
           (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
            status, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'enc', 'enc', 'acme', 'active', NULL, ?, ?)`,
      )
      .run(id, githubAppId, id, NOW, NOW);
    if (installedOnly) {
      db.raw
        .prepare(
          `INSERT INTO app_installations (github_app_id, workspace_id, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(id, workspaceId, NOW);
      return;
    }
    db.raw
      .prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
      .run(id, workspaceId);
  }

  function setStoredDefault(db: TestD1, workspaceId: string, appId: string): void {
    db.raw.prepare("UPDATE workspaces SET default_app_id = ? WHERE id = ?").run(appId, workspaceId);
  }

  function scopeOf(db: TestD1, appId: string): { scope: string; shared_at: string | null } {
    return db.raw
      .prepare("SELECT scope, shared_at FROM github_apps WHERE id = ?")
      .get(appId) as { scope: string; shared_at: string | null };
  }

  test("an accepted id is stored, publishes its default App, and audits both", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedWorkspace(db, "other");
    seedPlan(db, "other");
    seedApp(db, "app-acme", "acme", 6101);
    seedApp(db, "app-other", "other", 6102);
    setStoredDefault(db, "acme", "app-acme");
    setStoredDefault(db, "other", "app-other");

    expect(await setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: NOW })).toBe("acme");
    expect(storedValue(db)).toBe("acme");
    expect(await readOfficialWorkspaceId(db)).toBe("acme");
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "shared", shared_at: NOW });

    expect(await setOfficialWorkspace(db, { workspaceId: "other", actor: "operator", now: LATER })).toBe("other");
    expect(storedValue(db)).toBe("other");

    expect(audits(db)).toEqual([
      {
        action: "runtime.official_workspace.set",
        target_type: "runtime",
        target_id: OFFICIAL_WORKSPACE_KEY,
        detail: { before: null, after: "acme" },
      },
      {
        action: "runtime.app_scope.set",
        target_type: "app",
        target_id: "app-acme",
        detail: {
          before: { scope: "owned", shared_at: null },
          after: { scope: "shared", shared_at: NOW },
        },
      },
      {
        action: "runtime.official_workspace.set",
        target_type: "runtime",
        target_id: OFFICIAL_WORKSPACE_KEY,
        detail: { before: "acme", after: "other" },
      },
      {
        action: "runtime.app_scope.set",
        target_type: "app",
        target_id: "app-other",
        detail: {
          before: { scope: "owned", shared_at: null },
          after: { scope: "shared", shared_at: LATER },
        },
      },
    ]);
  });

  test("a padded id is stored trimmed", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-acme", "acme", 6111);
    setStoredDefault(db, "acme", "app-acme");

    expect(await setOfficialWorkspace(db, { workspaceId: " acme ", actor: "operator", now: NOW })).toBe("acme");
    expect(storedValue(db)).toBe("acme");
    expect(await readOfficialWorkspaceId(db)).toBe("acme");
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "shared", shared_at: NOW });
  });

  test("an already-shared App is not re-audited", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-acme", "acme", 6121);
    db.raw
      .prepare("UPDATE github_apps SET scope = 'shared', shared_at = '2026-01-05T00:00:00.000Z' WHERE id = ?")
      .run("app-acme");
    setStoredDefault(db, "acme", "app-acme");

    expect(await setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: NOW })).toBe("acme");
    expect(audits(db).map((row) => row.action)).toEqual(["runtime.official_workspace.set"]);
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "shared", shared_at: "2026-01-05T00:00:00.000Z" });
  });

  test("an unknown, retired or malformed id is refused with no row and no audit row", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "retired", true);

    for (const workspaceId of ["nope", "retired", "a b", "x".repeat(65), "acme/dev"]) {
      await expect(
        setOfficialWorkspace(db, { workspaceId, actor: "operator", now: NOW }),
        `workspaceId ${JSON.stringify(workspaceId)}`,
      ).rejects.toThrow(UnknownWorkspaceError);
    }

    expect(storedValue(db)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("a target with no stored default App is refused with zero writes", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");

    await expect(
      setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_requires_default_app" });
    expect(storedValue(db)).toBeNull();
    expect(audits(db)).toEqual([]);
  });

  test("a Free target is refused before anything else, with zero writes", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "free");
    seedPlan(db, "free", "free");
    seedApp(db, "app-free", "free", 6121);
    setStoredDefault(db, "free", "app-free");

    await expect(
      setOfficialWorkspace(db, { workspaceId: "free", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_requires_paid_plan" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-free")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("an absent subscription is Free: the target is refused with zero writes", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "unpaid");
    seedApp(db, "app-unpaid", "unpaid", 6122);
    setStoredDefault(db, "unpaid", "app-unpaid");

    await expect(
      setOfficialWorkspace(db, { workspaceId: "unpaid", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_requires_paid_plan" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-unpaid")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("a workspace that downgrades to Free after choosing its default is refused", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-acme", "acme", 6123);
    setStoredDefault(db, "acme", "app-acme");

    // The downgrade keeps the stored id on purpose (resolution ignores it), so the
    // designation must re-check the plan rather than trust the App's presence.
    db.raw
      .prepare("UPDATE workspace_subscriptions SET plan_id = 'free', updated_at = ? WHERE workspace_id = 'acme'")
      .run(LATER);

    await expect(
      setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: LATER }),
    ).rejects.toMatchObject({ reason: "official_workspace_requires_paid_plan" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("a disabled stored default cannot be designated", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-acme", "acme", 6127);
    setStoredDefault(db, "acme", "app-acme");
    db.raw.prepare("UPDATE github_apps SET status = 'disabled' WHERE id = 'app-acme'").run();

    // The pre-read names the App's state so the refusal tells the operator to
    // enable it, rather than reporting a generic change under the write.
    await expect(
      setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_default_app_disabled" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("self-hosted skips the plan gate: no subscription still designates", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedApp(db, "app-acme", "acme", 6124);
    setStoredDefault(db, "acme", "app-acme");

    expect(
      await setOfficialWorkspace(db, {
        workspaceId: "acme",
        actor: "operator",
        now: NOW,
        mode: "self-hosted",
      }),
    ).toBe("acme");
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "shared", shared_at: NOW });
  });

  /**
   * The database with one hook: `after` runs once, right after the FIRST read
   * returns — the facts row `setOfficialWorkspace` opens with. Keyed on
   * statement order, never on SQL text, so a renamed alias cannot disarm it.
   */
  function factsReadRacedWith(db: TestD1, after: () => void): TestD1 {
    let fired = false;
    return {
      raw: db.raw,
      prepare(query: string) {
        const statement = db.prepare(query);
        return {
          ...statement,
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              ...bound,
              async first<T = Record<string, unknown>>(): Promise<T | null> {
                const row = await bound.first<T>();
                if (!fired) {
                  fired = true;
                  after();
                }
                return row;
              },
            };
          },
        };
      },
      batch: async (statements) => db.batch(statements),
    };
  }

  test("a default App gained after the refusal read cannot relabel the refusal", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");

    // The App and its ownership mapping land right after the pre-read returns —
    // the moment a post-batch classification would have seen them.
    const racingDb = factsReadRacedWith(db, () => {
      seedApp(db, "app-late", "acme", 6125);
      setStoredDefault(db, "acme", "app-late");
    });

    await expect(
      setOfficialWorkspace(racingDb, { workspaceId: "acme", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_requires_default_app" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-late")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("a downgrade to Free between the refusal read and the batch is caught by the batch guard", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-acme", "acme", 6126);
    setStoredDefault(db, "acme", "app-acme");

    // The pre-read sees a paid workspace owning its default; the downgrade lands
    // before the batch runs. Only the plan condition INSIDE the batch statements
    // can catch this — a pre-read-only guard would write the share and the row.
    const racingDb = factsReadRacedWith(db, () => {
      db.raw
        .prepare("UPDATE workspace_subscriptions SET plan_id = 'free', updated_at = ? WHERE workspace_id = 'acme'")
        .run(LATER);
    });

    await expect(
      setOfficialWorkspace(racingDb, { workspaceId: "acme", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_changed" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("a target whose default App it only installs is refused with zero writes", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-installed", "acme", 6131, true);
    setStoredDefault(db, "acme", "app-installed");

    await expect(
      setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: NOW }),
    ).rejects.toMatchObject({ reason: "official_workspace_default_app_not_owned" });
    expect(storedValue(db)).toBeNull();
    expect(scopeOf(db, "app-installed")).toEqual({ scope: "owned", shared_at: null });
    expect(audits(db)).toEqual([]);
  });

  test("clearing deletes the row, audits it once and is idempotent", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "acme");
    seedPlan(db, "acme");
    seedApp(db, "app-acme", "acme", 6141);
    setStoredDefault(db, "acme", "app-acme");
    await setOfficialWorkspace(db, { workspaceId: "acme", actor: "operator", now: NOW });
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "shared", shared_at: NOW });

    expect(await setOfficialWorkspace(db, { workspaceId: null, actor: "operator", now: LATER })).toBeNull();
    expect(storedValue(db)).toBeNull();
    // Clearing never unshares: the App keeps the share the SET gave it.
    expect(scopeOf(db, "app-acme")).toEqual({ scope: "shared", shared_at: NOW });
    expect(audits(db).at(-1)).toEqual({
      action: "runtime.official_workspace.set",
      target_type: "runtime",
      target_id: OFFICIAL_WORKSPACE_KEY,
      detail: { before: "acme", after: null },
    });

    const auditCount = audits(db).length;
    expect(
      await setOfficialWorkspace(db, { workspaceId: null, actor: "operator", now: "2026-03-01T00:00:00.000Z" }),
    ).toBeNull();
    expect(audits(db)).toHaveLength(auditCount);
  });

  test("clearing an already-absent row writes nothing and appends nothing", async () => {
    const db = createMigratedTestD1();
    expect(await setOfficialWorkspace(db, { workspaceId: null, actor: "operator", now: NOW })).toBeNull();
    expect(storedValue(db)).toBeNull();
    expect(audits(db)).toEqual([]);
  });
});

describe("maintenance mode (delivery-compass D20)", () => {
  function storedMaintenance(db: TestD1): Record<string, string> {
    const rows = db.raw
      .prepare("SELECT key, value FROM review_runtime_settings ORDER BY key")
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  test("an absent trio means the platform is open", async () => {
    const db = createMigratedTestD1();
    expect(await getMaintenanceMode(db)).toEqual({
      enabled: false,
      reason: null,
      since: null,
      unreadable: false,
    });
  });

  test("an unreadable window is flagged, never answered as open", async () => {
    const db = createMigratedTestD1();
    const broken = {
      prepare() {
        throw new Error("settings unavailable");
      },
    } as unknown as TestD1;
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (line: string) => void warns.push(line);
    try {
      expect(await getMaintenanceMode(broken)).toEqual({
        enabled: false,
        reason: null,
        since: null,
        unreadable: true,
      });
    } finally {
      console.warn = originalWarn;
    }
    expect(warns).toHaveLength(1);
    expect(JSON.parse(warns[0]!)).toMatchObject({ event: "maintenance_read_failed" });
    expect(storedMaintenance(db)).toEqual({});
  });

  test("enabling writes the flag, the reason, the start time and one audit row", async () => {
    const db = createMigratedTestD1();
    await setMaintenanceMode(db, { enabled: true, reason: "repository backfill", actor: "operator" }, NOW);

    expect(storedMaintenance(db)).toEqual({
      [MAINTENANCE_ENABLED_KEY]: "1",
      [MAINTENANCE_REASON_KEY]: "repository backfill",
      [MAINTENANCE_SINCE_KEY]: NOW,
    });
    expect(await getMaintenanceMode(db)).toEqual({
      enabled: true,
      reason: "repository backfill",
      since: NOW,
      unreadable: false,
    });
    expect(audits(db)).toEqual([
      {
        action: "platform.maintenance.set",
        target_type: "runtime",
        target_id: "platform.maintenance",
        detail: {
          before: { enabled: false, reason: null, since: null },
          after: { enabled: true, reason: "repository backfill", since: NOW },
        },
      },
    ]);
  });

  test("a blank or omitted reason is stored as none", async () => {
    const db = createMigratedTestD1();
    for (const reason of [undefined, null, "", "   "]) {
      await setMaintenanceMode(db, { enabled: true, reason, actor: "operator" }, NOW);
      expect(await getMaintenanceMode(db), `reason ${JSON.stringify(reason)}`).toEqual({
        enabled: true,
        reason: null,
        since: NOW,
        unreadable: false,
      });
    }
  });

  test("disabling deletes the reason and the start time", async () => {
    const db = createMigratedTestD1();
    await setMaintenanceMode(db, { enabled: true, reason: "backfill", actor: "operator" }, NOW);
    await setMaintenanceMode(db, { enabled: false, reason: "ignored on disable", actor: "operator" }, LATER);

    expect(storedMaintenance(db)).toEqual({ [MAINTENANCE_ENABLED_KEY]: "0" });
    expect(await getMaintenanceMode(db)).toEqual({
      enabled: false,
      reason: null,
      since: null,
      unreadable: false,
    });
    expect(audits(db).at(-1)).toEqual({
      action: "platform.maintenance.set",
      target_type: "runtime",
      target_id: "platform.maintenance",
      detail: {
        before: { enabled: true, reason: "backfill", since: NOW },
        after: { enabled: false, reason: null, since: null },
      },
    });
  });

  test("re-enabling restarts the window at the new start time", async () => {
    const db = createMigratedTestD1();
    await setMaintenanceMode(db, { enabled: true, reason: "first", actor: "operator" }, NOW);
    await setMaintenanceMode(db, { enabled: false, actor: "operator" }, NOW);
    await setMaintenanceMode(db, { enabled: true, actor: "operator" }, LATER);

    expect(await getMaintenanceMode(db)).toEqual({
      enabled: true,
      reason: null,
      since: LATER,
      unreadable: false,
    });
    expect(audits(db)).toHaveLength(3);
  });
});

describe("key domain registry (contract § 7.2.5)", () => {
  const EXISTING_KEYS = [
    SYSTEM_CONCURRENCY_KEY,
    CHECK_TERMINALIZE_KEY,
    CHECK_UPDATE_KEY,
    COMMENT_CLAIM_RETRY_KEY,
    COMMENT_CLAIM_ATTEMPTS_KEY,
    COMMENT_CLAIM_OUTBOX_KEY,
    REVIEW_LEVEL_KEY,
    RECHECK_ASSIGNMENT_KEY,
    OFFICIAL_WORKSPACE_KEY,
    MAINTENANCE_ENABLED_KEY,
    MAINTENANCE_REASON_KEY,
    MAINTENANCE_SINCE_KEY,
    BILLING_PAST_DUE_GRACE_KEY,
    GATE_SECRETS_RETENTION_HOURS_KEY,
    PUBLIC_ORIGIN_KEY,
  ];

  test("every registered domain is a prefix of at least one accepted key", () => {
    for (const domain of RUNTIME_SETTING_DOMAINS) {
      expect(isRuntimeSettingKey(`${domain}sample_key`), domain).toBe(true);
      expect(isRuntimeSettingKey(`${domain}nested.key_1`), domain).toBe(true);
      expect(isRuntimeSettingKey(domain.slice(0, -1)), domain).toBe(false);
      expect(isRuntimeSettingKey(domain), domain).toBe(false);
    }
  });

  test("every existing writer key is on the registry", () => {
    for (const key of EXISTING_KEYS) {
      expect(isRuntimeSettingKey(key), key).toBe(true);
    }
    expect(EXISTING_KEYS.filter((key) => !key.startsWith("review."))).toEqual([
      OFFICIAL_WORKSPACE_KEY,
      MAINTENANCE_ENABLED_KEY,
      MAINTENANCE_REASON_KEY,
      MAINTENANCE_SINCE_KEY,
      BILLING_PAST_DUE_GRACE_KEY,
      GATE_SECRETS_RETENTION_HOURS_KEY,
      PUBLIC_ORIGIN_KEY,
    ]);
    expect(isRuntimeSettingKey(OFFICIAL_WORKSPACE_KEY)).toBe(true);
  });

  test("a bare domain, an empty segment and an unregistered prefix are refused", () => {
    for (const key of [
      "nope.x",
      "platform.X",
      "platform.official-workspace-id",
      "Platform.official_workspace_id",
      "review..x",
      "review.a.",
      "",
      42,
      null,
      undefined,
      {},
    ]) {
      expect(isRuntimeSettingKey(key), JSON.stringify(key) ?? String(key)).toBe(false);
    }
  });
});

describe("reviewRunState's lazy maintenance read", () => {
  function seedSetting(db: TestD1, key: string, value: string): void {
    db.raw
      .prepare(`INSERT INTO review_runtime_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(key, value, NOW);
  }

  function seedFlag(db: TestD1, key: string, enabled: 0 | 1): void {
    db.raw
      .prepare(`INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES (?, ?, ?, 'fixture')`)
      .run(key, enabled, NOW);
  }

  /** Counts statements that bind the maintenance flag — the window read's own shape. */
  function spyOnWindowReads(db: TestD1): { db: TestD1; reads: () => number } {
    let reads = 0;
    const spy = {
      ...db,
      prepare(query: string) {
        const statement = db.prepare(query);
        return new Proxy(statement, {
          get(target, property, receiver) {
            if (property === "bind") {
              return (...values: unknown[]) => {
                if (values[0] === MAINTENANCE_ENABLED_KEY) reads += 1;
                return target.bind(...values);
              };
            }
            return Reflect.get(target, property, receiver);
          },
        });
      },
    } as unknown as TestD1;
    return { db: spy, reads: () => reads };
  }

  test("a paused platform answers paused-platform without reading the window", async () => {
    const db = createMigratedTestD1();
    seedSetting(db, REVIEW_ROUTE_WORKFLOW_KEY, "on");
    seedFlag(db, "review_global", 0);
    const spy = spyOnWindowReads(db);

    expect(await reviewRunState(spy.db)).toMatchObject({ state: "paused-platform" });
    expect(spy.reads()).toBe(0);
  });

  test("a running platform still reads the window it must overlay", async () => {
    const db = createMigratedTestD1();
    seedSetting(db, REVIEW_ROUTE_WORKFLOW_KEY, "on");
    seedSetting(db, MAINTENANCE_ENABLED_KEY, "1");
    const spy = spyOnWindowReads(db);

    expect(await reviewRunState(spy.db)).toMatchObject({ state: "paused-maintenance" });
    expect(spy.reads()).toBe(1);
  });
});

describe("past-due grace setting", () => {
  function seedGrace(db: TestD1, value: string | null): void {
    db.raw
      .prepare("DELETE FROM review_runtime_settings WHERE key = ?")
      .run(BILLING_PAST_DUE_GRACE_KEY);
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, NULL)",
      )
      .run(BILLING_PAST_DUE_GRACE_KEY, value, NOW);
  }

  test("an absent row reads the documented 72-hour default", async () => {
    const db = createMigratedTestD1();
    expect(await getBillingPastDueGrace(db)).toEqual({ hours: 72, degraded: false });
    expect(parseBillingPastDueGrace(new Map())).toEqual({ hours: 72, degraded: false });
  });

  test("the floor and ceiling are the boundary the writer enforces", async () => {
    const db = createMigratedTestD1();
    await expect(setBillingPastDueGrace(db, BILLING_PAST_DUE_GRACE_MIN - 1, "operator")).rejects.toThrow();
    await expect(setBillingPastDueGrace(db, BILLING_PAST_DUE_GRACE_MAX + 1, "operator")).rejects.toThrow();
    expect(await setBillingPastDueGrace(db, BILLING_PAST_DUE_GRACE_MIN, "operator")).toBe(
      BILLING_PAST_DUE_GRACE_MIN,
    );
    expect(await setBillingPastDueGrace(db, BILLING_PAST_DUE_GRACE_MAX, "operator")).toBe(
      BILLING_PAST_DUE_GRACE_MAX,
    );
  });

  test("both bounds are stored and read back", async () => {
    const db = createMigratedTestD1();
    expect(await setBillingPastDueGrace(db, 1, "operator")).toBe(1);
    expect(await getBillingPastDueGrace(db)).toEqual({ hours: 1, degraded: false });
    expect(await setBillingPastDueGrace(db, 720, "operator")).toBe(720);
    expect(await getBillingPastDueGrace(db)).toEqual({ hours: 720, degraded: false });
  });

  test("a value outside the range writes neither a row nor an audit entry", async () => {
    const db = createMigratedTestD1();
    const before = audits(db).length;
    for (const value of [0, 721, 7.5, Number.NaN]) {
      await expect(setBillingPastDueGrace(db, value, "operator")).rejects.toThrow();
    }
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM review_runtime_settings WHERE key = ?")
        .get(BILLING_PAST_DUE_GRACE_KEY),
    ).toEqual({ n: 0 });
    expect(audits(db)).toHaveLength(before);
  });

  test("an accepted write audits the before/after pair with the actor", async () => {
    const db = createMigratedTestD1();
    seedGrace(db, "48");
    await setBillingPastDueGrace(db, 24, "Support-Bot");
    expect(audits(db).at(-1)).toEqual({
      action: "runtime.billing_past_due_grace.set",
      target_type: "runtime",
      target_id: BILLING_PAST_DUE_GRACE_KEY,
      detail: { before: 48, after: 24 },
    });
  });

  test("an untrusted stored value answers the default with a degraded reason", async () => {
    const db = createMigratedTestD1();
    for (const value of ["0", "721", "7.5", ""]) {
      seedGrace(db, value);
      expect(await getBillingPastDueGrace(db), value).toEqual({
        hours: BILLING_PAST_DUE_GRACE_DEFAULT,
        degraded: true,
        reason: "untrusted",
      });
    }
    // An aggregate read that selected the key but answered no value.
    expect(
      parseBillingPastDueGrace(new Map([[BILLING_PAST_DUE_GRACE_KEY, undefined]])),
    ).toEqual({ hours: BILLING_PAST_DUE_GRACE_DEFAULT, degraded: true, reason: "malformed" });
  });

  test("a failed read answers the default rather than throwing", async () => {
    const broken = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as Parameters<typeof getBillingPastDueGrace>[0];
    expect(await getBillingPastDueGrace(broken)).toEqual({
      hours: 72,
      degraded: true,
      reason: "read-failed",
    });
  });
});

describe("gate secrets retention setting", () => {
  function seedRetention(db: TestD1, value: string | null): void {
    db.raw
      .prepare("DELETE FROM review_runtime_settings WHERE key = ?")
      .run(GATE_SECRETS_RETENTION_HOURS_KEY);
    db.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, NULL)",
      )
      .run(GATE_SECRETS_RETENTION_HOURS_KEY, value, NOW);
  }

  test("the audit statement names the runtime action, key and target", () => {
    expect(GATE_SECRETS_RETENTION_AUDIT_SQL).toContain("runtime.gate_secrets_retention_hours.set");
    expect(GATE_SECRETS_RETENTION_AUDIT_SQL).toContain("'runtime'");
    expect(GATE_SECRETS_RETENTION_AUDIT_SQL).toContain("'before'");
    expect(GATE_SECRETS_RETENTION_AUDIT_SQL).toContain("'after'");
  });

  test("an absent row reads the documented 168-hour default", async () => {
    const db = createMigratedTestD1();
    expect(await getGateSecretsRetentionHours(db)).toEqual({ hours: 168, degraded: false });
    expect(parseGateSecretsRetention(new Map())).toEqual({ hours: 168, degraded: false });
  });

  test("the floor and ceiling are the boundary the writer enforces", async () => {
    const db = createMigratedTestD1();
    await expect(
      setGateSecretsRetentionHours(db, GATE_SECRETS_RETENTION_HOURS_MIN - 1, "operator"),
    ).rejects.toThrow();
    await expect(
      setGateSecretsRetentionHours(db, GATE_SECRETS_RETENTION_HOURS_MAX + 1, "operator"),
    ).rejects.toThrow();
    expect(
      await setGateSecretsRetentionHours(db, GATE_SECRETS_RETENTION_HOURS_MIN, "operator"),
    ).toBe(GATE_SECRETS_RETENTION_HOURS_MIN);
    expect(
      await setGateSecretsRetentionHours(db, GATE_SECRETS_RETENTION_HOURS_MAX, "operator"),
    ).toBe(GATE_SECRETS_RETENTION_HOURS_MAX);
  });

  test("both bounds are stored and read back", async () => {
    const db = createMigratedTestD1();
    expect(await setGateSecretsRetentionHours(db, 1, "operator")).toBe(1);
    expect(await getGateSecretsRetentionHours(db)).toEqual({ hours: 1, degraded: false });
    expect(await setGateSecretsRetentionHours(db, 720, "operator")).toBe(720);
    expect(await getGateSecretsRetentionHours(db)).toEqual({ hours: 720, degraded: false });
  });

  test("a value outside the range writes neither a row nor an audit entry", async () => {
    const db = createMigratedTestD1();
    const before = audits(db).length;
    for (const value of [0, 721, 1.5, Number.NaN, "abc" as unknown as number]) {
      await expect(setGateSecretsRetentionHours(db, value, "operator")).rejects.toThrow();
    }
    expect(
      db.raw
        .query("SELECT COUNT(*) AS n FROM review_runtime_settings WHERE key = ?")
        .get(GATE_SECRETS_RETENTION_HOURS_KEY),
    ).toEqual({ n: 0 });
    expect(audits(db)).toHaveLength(before);
  });

  test("an accepted write audits the before/after pair with the actor", async () => {
    const db = createMigratedTestD1();
    seedRetention(db, "48");
    await setGateSecretsRetentionHours(db, 24, "Support-Bot");
    expect(audits(db).at(-1)).toEqual({
      action: "runtime.gate_secrets_retention_hours.set",
      target_type: "runtime",
      target_id: GATE_SECRETS_RETENTION_HOURS_KEY,
      detail: { before: 48, after: 24 },
    });
  });

  test("an untrusted stored value answers the default with a degraded reason", async () => {
    const db = createMigratedTestD1();
    for (const value of ["0", "721", "7.5", "", "abc"]) {
      seedRetention(db, value);
      expect(await getGateSecretsRetentionHours(db), value).toEqual({
        hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT,
        degraded: true,
        reason: "untrusted",
      });
    }
    expect(
      parseGateSecretsRetention(new Map([[GATE_SECRETS_RETENTION_HOURS_KEY, undefined]])),
    ).toEqual({ hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT, degraded: true, reason: "malformed" });
    expect(parseGateSecretsRetention(undefined)).toEqual({
      hours: GATE_SECRETS_RETENTION_HOURS_DEFAULT,
      degraded: true,
      reason: "read-failed",
    });
  });

  test("a failed read answers the default rather than throwing", async () => {
    const broken = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as Parameters<typeof getGateSecretsRetentionHours>[0];
    expect(await getGateSecretsRetentionHours(broken)).toEqual({
      hours: 168,
      degraded: true,
      reason: "read-failed",
    });
  });
});
