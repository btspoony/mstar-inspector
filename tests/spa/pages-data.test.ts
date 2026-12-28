import { describe, expect, test } from "bun:test";
import { t } from "../../src/i18n";
import {
  activeChainTabId,
  canInviteMembers,
  configuredKeySlot,
  DEFAULT_CHAIN_NAME,
  formatCreditMicros,
  formatSignedCreditMicros,
  hasTargetFacts,
  insightsRepoFromSelect,
  insightsRepoOptions,
  insightsRepoSelectValue,
  INSIGHTS_REPO_ALL,
  inviteLoginNoticeKey,
  isPaused,
  modelChainTabs,
  modelsForProtocol,
  parseApps,
  parseAppInstallationSetup,
  parseAppChainSave,
  parseBillingHandoff,
  parseBillingLotsPage,
  parseBillingRead,
  parseInsights,
  parseInvites,
  parseInsightsSearch,
  parseMembers,
  parsePullRequestList,
  parseQuickSetupCreate,
  parseQuickSetupVerify,
  parseReviewEstimates,
  parseReviewUsage,
  parseSettings,
  parseSetupAdmitState,
  parseSetupComplete,
  parseSharedBotEligibility,
  parseTokenUsage,
  parseUsableBots,
  parseProviderCatalog,
  parseSharedBots,
  PR_VERDICTS as SPA_PR_VERDICTS,
  providerFormKind,
  providerKeyRows,
  removeChanged,
  REVIEW_LEVELS,
  REVIEW_TRIGGER_MODES,
  selectedCatalogProvider,
  type AppInstallation,
  type AppInstallationSetupPayload,
  type AppChainEntry,
  type AppChainSavePayload,
  type InstallationBotChoice,
  type QuickSetupVerifyResult,
  type SetupAdmitState,
  type SetupCompleteResult,
  type SharedBotEligibility,
  type CatalogProvider,
  type ConfiguredProvider,
  type ModelChainEntry,
  type ProviderKeyRow,
} from "../../src/spa/pages/data";
import { saveDefaultApp } from "../../src/spa/api";
import { DEFAULT_CHAIN_NAME as STORE_DEFAULT_CHAIN_NAME } from "../../src/dashboard/app-config-store";
import { PR_VERDICTS as ENGINE_PR_VERDICTS } from "@mstar-harness/engine/review-qc";

describe("workspace role guard", () => {
  test("owner and admin manage members; a plain member only reads the list", () => {
    expect(canInviteMembers("owner")).toBe(true);
    expect(canInviteMembers("admin")).toBe(true);
    expect(canInviteMembers("member")).toBe(false);
    expect(canInviteMembers(null)).toBe(false);
  });

  test("paused is active + reviews disabled (both wire forms: integer and boolean)", () => {
    expect(isPaused({ status: "active", review_enabled: 0 })).toBe(true);
    expect(isPaused({ status: "active", review_enabled: 1 })).toBe(false);
    expect(isPaused({ status: "disabled", review_enabled: 0 })).toBe(false);
    expect(isPaused({ status: "active", review_enabled: false })).toBe(true);
    expect(isPaused({ status: "active", review_enabled: true })).toBe(false);
    expect(isPaused({ status: "disabled", review_enabled: false })).toBe(false);
  });
});

describe("insights search wiring", () => {
  test("defaults window 30 and empty repo", () => {
    expect(parseInsightsSearch("")).toEqual({ window: "30", repo: "" });
    expect(parseInsightsSearch("?window=7&repo=acme/web")).toEqual({ window: "7", repo: "acme/web" });
  });

  test("the global summary URL builder is retired with the page", async () => {
    expect("insightsSummaryUrl" in (await import("../../src/spa/pages/data"))).toBe(false);
    expect("searchHref" in (await import("../../src/spa/pages/data"))).toBe(false);
  });

  test("the App-addressed read builders are retired with their routes", async () => {
    const data = await import("../../src/spa/pages/data");
    for (const retired of [
      "appInsightsSummaryUrl",
      "appPullRequestsUrl",
      "appPullRequestDetailUrl",
      "appPullRequestRecordsUrl",
    ]) {
      expect(retired in data).toBe(false);
    }
    for (const kept of [
      "scopedInsightsSummaryUrl",
      "scopedPullRequestsUrl",
      "scopedPullRequestDetailUrl",
      "scopedPullRequestRecordsUrl",
      "readScopeKey",
    ]) {
      expect(kept in data).toBe(true);
    }
  });

  test("repo Select maps 全部 ↔ empty filter and keeps out-of-set current values", () => {
    expect(INSIGHTS_REPO_ALL).toBe("all");
    expect(insightsRepoSelectValue("")).toBe("all");
    expect(insightsRepoSelectValue("acme/web")).toBe("acme/web");
    expect(insightsRepoFromSelect("all")).toBe("");
    expect(insightsRepoFromSelect("acme/web")).toBe("acme/web");
    expect(insightsRepoOptions([], "")).toEqual([]);
    expect(insightsRepoOptions(["zeta/app", "acme/web"], "")).toEqual(["acme/web", "zeta/app"]);
    expect(insightsRepoOptions(["acme/web"], "other/lib")).toEqual(["acme/web", "other/lib"]);
    expect(insightsRepoOptions(["acme/web", "acme/web"], "acme/web")).toEqual(["acme/web"]);
  });

  test("parseInsights accepts the JSON API shape and rejects junk", () => {
    const body = {
      window_days: 30,
      reviews_total: 0,
      findings_by_severity: [],
      verdict_distribution: [],
      weekly_trend: [],
      daily_trend: [],
      findings_distribution: [
        {
          bucket_start: "2026-08-17",
          granularity: "day",
          by_severity: { "must-fix": 2, "should-fix": 1, nit: 0 },
        },
      ],
      repos: [],
    };
    expect(parseInsights(body)?.reviews_total).toBe(0);
    expect(parseInsights(body)?.findings_distribution).toEqual([
      {
        bucket_start: "2026-08-17",
        granularity: "day",
        by_severity: { "must-fix": 2, "should-fix": 1, nit: 0 },
      },
    ]);
    expect(parseInsights({ ...body, repos: ["acme/web"] })?.repos).toEqual(["acme/web"]);
    expect(parseInsights({ reviews_total: 0 })).toBeNull();
    expect(parseInsights({ ...body, repos: undefined })?.repos).toBeUndefined();
    expect(parseInsights({ ...body, repos: "acme/web" })).toBeNull();
    expect(parseInsights({ ...body, repos: [1, 2] })).toBeNull();
    expect(parseInsights({ ...body, findings_distribution: undefined })).toBeNull();
    expect(parseInsights({ ...body, findings_distribution: "2026-08-17" })).toBeNull();
    expect(parseInsights({ ...body, findings_distribution: [{ bucket_start: "2026-08-17" }] })).toBeNull();
    expect(
      parseInsights({ ...body, findings_distribution: [{ bucket_start: "2026-08-17", granularity: "day" }] }),
    ).toBeNull();
    expect(
      parseInsights({
        ...body,
        findings_distribution: [{ bucket_start: "2026-08-17", granularity: "month", by_severity: {} }],
      }),
    ).toBeNull();
    expect(
      parseInsights({
        ...body,
        findings_distribution: [
          { bucket_start: "2026-08-17", granularity: "day", by_severity: { "must-fix": "2" } },
        ],
      }),
    ).toBeNull();
    expect(parseInsights({ ...body, daily_trend: undefined })).toBeNull();
    expect(parseInsights({ ...body, daily_trend: [{ day_start: 3, reviews: 0, findings: 0 }] })).toBeNull();
    expect(parseInsights({ ...body, daily_trend: [{ day_start: "2026-08-17" }] })).toBeNull();
  });
});

describe("members/apps/settings parsers", () => {
  test("parseMembers requires the viewer role, the workspace summary and id/login/role/created_at per row", () => {
    const row = { id: "u1", github_login: "octocat", role: "owner" as const, created_at: "2026-01-01 00:00:00" };
    const workspace = {
      plan: { id: "free", name: "Free" },
      memberLimit: 5,
      reviewAttemptsThisMonth: 2,
      pendingInvites: 1,
    };
    expect(parseMembers({ viewer: { role: "owner" }, workspace, members: [row] })).toEqual({
      viewer: { role: "owner" },
      workspace,
      members: [row],
    });
    expect(parseMembers({ viewer: { role: "owner" }, workspace, members: [{ ...row, role: "adminx" }] })).toBeNull();
    expect(parseMembers({ viewer: { role: "owner" }, workspace, members: [{ github_login: "octocat" }] })).toBeNull();
    expect(parseMembers({ members: [row] })).toBeNull();
    expect(parseMembers({ viewer: { role: "owner" }, members: [row] })).toBeNull();
    expect(
      parseMembers({ viewer: { role: "owner" }, workspace: { plan: { id: "free" }, memberLimit: 5 }, members: [row] }),
    ).toBeNull();
    expect(
      parseMembers({
        viewer: { role: "owner" },
        workspace: { plan: { id: "free", name: "Free" }, memberLimit: 5, reviewAttemptsThisMonth: 2 },
        members: [row],
      }),
    ).toBeNull();
  });

  test("parseMembers accepts a null memberLimit (no cap) and still rejects an absent one", () => {
    const row = { id: "u1", github_login: "octocat", role: "owner" as const, created_at: "2026-01-01 00:00:00" };
    const unlimited = {
      plan: { id: "unlimited", name: "Unlimited" },
      memberLimit: null,
      reviewAttemptsThisMonth: 0,
      pendingInvites: 0,
    };
    expect(parseMembers({ viewer: { role: "owner" }, workspace: unlimited, members: [row] })).toEqual({
      viewer: { role: "owner" },
      workspace: unlimited,
      members: [row],
    });
    const { memberLimit: _omitted, ...absent } = unlimited;
    expect(parseMembers({ viewer: { role: "owner" }, workspace: absent, members: [row] })).toBeNull();
  });

  test("parseInvites requires id/login/role/created_at/expires_at, role never owner", () => {
    const row = {
      id: "i1",
      github_login: "hubot",
      role: "admin" as const,
      created_at: "2026-01-01 00:00:00",
      expires_at: "2026-01-08 00:00:00",
    };
    expect(parseInvites({ invites: [row] })).toEqual([row]);
    expect(parseInvites({ invites: [{ ...row, role: "owner" }] })).toBeNull();
    expect(parseInvites({ invites: [{ ...row, expires_at: undefined }] })).toBeNull();
    expect(parseInvites({})).toBeNull();
  });

  test("parseApps requires viewer + apps", () => {
    const ok = parseApps({ available_apps: [], month_plan_rp: null, default_app: null, viewer: { login: "mallory", role: "member" }, apps: [] });
    expect(ok?.viewer.login).toBe("mallory");
    expect(parseApps({ apps: [] })).toBeNull();
  });

  test("parseSharedBots is all-or-nothing, and a missing block is the empty list", () => {
    const row = { id: "bot-1", github_slug: "platform-app", name: "Platform", target_count: 2 };
    expect(parseSharedBots([row])).toEqual([row]);
    expect(parseSharedBots([row, { id: "", github_slug: null, name: "x", target_count: 0 }])).toEqual([]);
    expect(parseSharedBots([{ ...row, target_count: "2" }])).toEqual([]);
    expect(parseSharedBots(undefined)).toEqual([]);
    expect(parseSharedBots({ rows: [row] })).toEqual([]);
  });

  test("parseApps normalizes the shared-bot block: absent or malformed reads as none", () => {
    expect(parseApps({ available_apps: [], month_plan_rp: null, default_app: null, viewer: { login: "mallory", role: "member" }, apps: [] })?.shared_bots).toEqual([]);
    const malformed = parseApps({ available_apps: [], month_plan_rp: null, default_app: null, viewer: { login: "mallory", role: "member" },
      apps: [],
      shared_bots: [{ id: 7 }],
    });
    expect(malformed?.shared_bots).toEqual([]);
    const ok = parseApps({ available_apps: [], month_plan_rp: null, default_app: null, viewer: { login: "mallory", role: "member" },
      apps: [],
      shared_bots: [{ id: "bot-1", github_slug: null, name: "Platform", target_count: 1 }],
    });
    expect(ok?.shared_bots).toEqual([{ id: "bot-1", github_slug: null, name: "Platform", target_count: 1 }]);
  });

  test("parseApps rows carry the D6 GitHub identity fields (github_name / github_slug / github_avatar_url)", () => {
    const ok = parseApps({ available_apps: [], month_plan_rp: null, default_app: null, viewer: { login: "mallory", role: "member" },
      apps: [
        {
          github_app_id: 1,
          github_name: "Demo",
          github_slug: "demo",
          github_avatar_url: "https://x.test/a.png",
          status: "active",
          review_enabled: 1,
          created_by: "mallory",
          health: { latest: null, rejected24h: 0 },
        },
      ],
    });
    expect(ok?.apps[0]).toMatchObject({
      github_name: "Demo",
      github_slug: "demo",
      github_avatar_url: "https://x.test/a.png",
    });
  });

  test("parseSettings requires can_manage, created_by, the collections, and chains", () => {
    const ok = parseSettings({
      can_manage: true,
      can_edit_chain: false,
      viewer_relation: "created",
      official_workspace: true,
      can_configure_bot: true,
      installation: null,
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      app: {
        github_slug: "demo",
        id: "app-demo",
        github_app_id: 1,
        status: "active",
        review_enabled: true,
        created_by: "mallory",
        last_webhook_at: null,
        scope: "owned" as const,
        sandbox_image_id: "omp",
        review_trigger_mode: "every_push",
        review_level: null,
        default_review_level: "default",
        github_visibility: "unknown",
      },
      check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
      keys: [],
      model_chain: null,
      model_roles: {},
      model_chains: [],
      custom_providers: [],
      installations: [],
      configured_providers: [],
      provider_catalog_version: "fixture-catalog",
      provider_eligibility: {},
      model_role_ids: ["mstar-review-seat"],
      custom_provider_api_ids: ["openai-completions"],
      sandbox_images: [{ id: "omp", enabled: true }],
    });
    expect(ok?.app.id).toBe("app-demo");
    expect(ok?.can_manage).toBe(true);
    expect(ok && ok.can_manage && !ok.blocked && ok.delivery_summary).toBeUndefined();
    expect(
      parseSettings({
        app: { github_slug: "demo", id: "app-demo", status: "active", review_enabled: 1, last_webhook_at: null },
        keys: [],
        configured_providers: [],
        provider_catalog_version: "fixture-catalog",
        provider_eligibility: {},
        model_role_ids: [],
        custom_provider_api_ids: [],
      }),
    ).toBeNull();
  });

  test("parseSettings requires the sandbox image selection + selector choices", () => {
    const manageBase = {
      can_manage: true,
      can_edit_chain: false,
      viewer_relation: "created",
      official_workspace: true,
      can_configure_bot: true,
      installation: null,
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      app: {
        github_slug: "demo",
        id: "app-demo",
        github_app_id: 1,
        status: "active",
        review_enabled: true,
        created_by: "mallory",
        last_webhook_at: null,
        scope: "owned" as const,
        sandbox_image_id: "omp",
        review_trigger_mode: "every_push",
        review_level: null,
        default_review_level: "default",
        github_visibility: "unknown",
      },
      check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
      keys: [],
      model_chain: null,
      model_roles: {},
      model_chains: [],
      custom_providers: [],
      installations: [],
      configured_providers: [],
      provider_catalog_version: "fixture-catalog",
      provider_eligibility: {},
      model_role_ids: [],
      custom_provider_api_ids: [],
      sandbox_images: [{ id: "omp", enabled: true }],
    };
    // F11: the sandbox image is BOT configuration. The App face no longer
    // serves it, so its absence is VALID on the App payload…
    const { sandbox_image_id: _dropped, ...appWithoutImage } = manageBase.app;
    expect(parseSettings({ ...manageBase, app: appWithoutImage })).not.toBeNull();
    // …while a malformed value is still rejected on either face.
    expect(parseSettings({ ...manageBase, app: { ...manageBase.app, sandbox_image_id: 7 } })).toBeNull();
    const { sandbox_images: _omitted, ...withoutImages } = manageBase;
    expect(parseSettings(withoutImages)).toBeNull();
    expect(parseSettings({ ...manageBase, sandbox_images: [{ id: 7, enabled: true }] })).toBeNull();
    expect(parseSettings({ ...manageBase, sandbox_images: [{ id: "omp", enabled: "yes" }] })).toBeNull();
    expect(parseSettings({ ...manageBase, sandbox_images: "omp" })).toBeNull();
    const ok = parseSettings(manageBase);
    expect(ok && ok.can_manage && !ok.blocked && ok.sandbox_images).toEqual([{ id: "omp", enabled: true }]);
  });

  test("parseSettings requires the review trigger mode and review depth on the manage face; off-vocabulary fails the parse", () => {
    const base = {
      can_manage: true,
      can_edit_chain: false,
      viewer_relation: "created",
      official_workspace: true,
      can_configure_bot: true,
      installation: null,
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      app: {
        github_slug: "demo",
        id: "app-demo",
        github_app_id: 1,
        status: "active",
        review_enabled: true,
        created_by: "mallory",
        last_webhook_at: null,
        scope: "owned" as const,
        sandbox_image_id: "omp",
        review_trigger_mode: "every_push",
        review_level: null,
        default_review_level: "default",
        github_visibility: "unknown",
      },
      check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
      keys: [],
      model_chain: null,
      model_roles: {},
      model_chains: [],
      custom_providers: [],
      configured_providers: [],
      provider_catalog_version: "fixture-catalog",
      provider_eligibility: {},
      model_role_ids: [],
      custom_provider_api_ids: [],
      sandbox_images: [{ id: "omp", enabled: true }],
      installations: [],
    };
    const { review_trigger_mode: _dropped, ...withoutMode } = base.app;
    expect(parseSettings({ ...base, app: withoutMode })).toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, review_trigger_mode: "whenever" } })).toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, review_trigger_mode: "EVERY_PUSH" } })).toBeNull();
    for (const mode of REVIEW_TRIGGER_MODES) {
      const manage = parseSettings({ ...base, app: { ...base.app, review_trigger_mode: mode } });
      expect(manage !== null && hasTargetFacts(manage) && manage.app.review_trigger_mode).toBe(mode);
    }
    const { review_level: _noLevel, ...withoutLevel } = base.app;
    expect(parseSettings({ ...base, app: withoutLevel })).toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, review_level: "turbo" } })).toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, default_review_level: "turbo" } })).toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, default_review_level: undefined } })).toBeNull();
    for (const level of REVIEW_LEVELS) {
      const manage = parseSettings({ ...base, app: { ...base.app, review_level: level } });
      expect(manage !== null && hasTargetFacts(manage) && manage.app.review_level).toBe(level);
    }
    const inherit = parseSettings(base);
    expect(inherit !== null && hasTargetFacts(inherit) && inherit.app.review_level).toBeNull();
  });

  test("parseSettings requires the review gate and visibility on the manage face; malformed values fail the parse", () => {
    const base = {
      can_manage: true,
      can_edit_chain: false,
      viewer_relation: "created",
      official_workspace: true,
      can_configure_bot: true,
      installation: null,
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      app: {
        github_slug: "demo",
        id: "app-demo",
        github_app_id: 1,
        status: "active",
        review_enabled: true,
        created_by: "mallory",
        last_webhook_at: null,
        scope: "owned" as const,
        sandbox_image_id: "omp",
        review_trigger_mode: "every_push",
        review_level: null,
        default_review_level: "default",
        github_visibility: "public",
      },
      check_gate: { min_score: 90, pass_verdicts: ["ship it", "needs fixes"] },
      keys: [],
      model_chain: null,
      model_roles: {},
      model_chains: [],
      custom_providers: [],
      installations: [],
      configured_providers: [],
      provider_catalog_version: "fixture-catalog",
      provider_eligibility: {},
      model_role_ids: [],
      custom_provider_api_ids: [],
      sandbox_images: [{ id: "omp", enabled: true }],
    };
    const ok = parseSettings(base);
    expect(ok && ok.can_manage && !ok.blocked && ok.check_gate).toEqual({ min_score: 90, pass_verdicts: ["ship it", "needs fixes"] });
    expect(ok && ok.can_manage && !ok.blocked && ok.app.github_visibility).toBe("public");
    const { check_gate: _noGate, ...withoutGate } = base;
    expect(parseSettings(withoutGate)).toBeNull();
    const { github_visibility: _noVisibility, ...withoutVisibility } = base.app;
    expect(parseSettings({ ...base, app: withoutVisibility })).toBeNull();
    for (const minScore of [101, -1, 8.5, "80"]) {
      expect(parseSettings({ ...base, check_gate: { ...base.check_gate, min_score: minScore } })).toBeNull();
    }
    expect(parseSettings({ ...base, check_gate: { ...base.check_gate, pass_verdicts: "ship it" } })).toBeNull();
    expect(
      parseSettings({ ...base, check_gate: { ...base.check_gate, pass_verdicts: ["ship it", "looks fine"] } }),
    ).toBeNull();
    expect(parseSettings({ ...base, check_gate: { min_score: 80, pass_verdicts: [] } })).not.toBeNull();
    const unreadable = parseSettings({ ...base, check_gate: null });
    expect(unreadable && unreadable.can_manage && !unreadable.blocked && unreadable.check_gate).toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, github_visibility: "hidden" } })).toBeNull();
    for (const verdict of SPA_PR_VERDICTS) {
      const parsed = parseSettings({ ...base, check_gate: { min_score: 80, pass_verdicts: [verdict] } });
      expect(parsed && parsed.can_manage && !parsed.blocked && parsed.check_gate?.pass_verdicts).toEqual([verdict]);
    }
    expect(parseSettings({ ...base, app: { ...base.app, github_visibility: "unknown" } })).not.toBeNull();
    expect(parseSettings({ ...base, app: { ...base.app, github_visibility: null } })).not.toBeNull();
  });

  const MANAGER_PAYLOAD = {
    can_manage: true,
    can_edit_chain: false,
    viewer_relation: "created",
    official_workspace: true,
    can_configure_bot: true,
    workspace_id: "ws_0123456789abcdefghijkl",
    targets_many: false,
    installation: null,
    blocked: false,
    blocked_reason: null,
    target_id: "rt-501",
    app: {
      github_app_id: 1,
      id: "app-demo",
      status: "active",
      created_by: "mallory",
      last_webhook_at: null,
      sandbox_image_id: "omp",
      scope: "owned",
      github_name: "Demo",
      github_slug: "demo",
      github_description: null,
      github_html_url: "https://github.com/apps/demo",
      github_avatar_url: null,
      github_metadata_synced_at: "2026-01-01 00:00:00",
      github_visibility: "unknown",
      review_enabled: true,
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
    },
    check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
    keys: [],
    model_chain: null,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
  };

  test("parseSettings accepts the manager payloads the worker sends: no allowlist, no owner_overlap", () => {
    const manager = MANAGER_PAYLOAD;
    expect(parseSettings(manager)).toMatchObject({ target_id: "rt-501", check_gate: { min_score: 80 } });
    const blocked = { ...manager, blocked: true, blocked_reason: "bot_not_shared" };
    expect(parseSettings(blocked)).toMatchObject({ blocked: true, target_id: "rt-501" });
    expect(parseSettings({ ...blocked, blocked_reason: null })).toBeNull();
  });

  test("parseSettings requires the share facts on the bot-readable manager face", () => {
    expect(parseSettings(MANAGER_PAYLOAD)).not.toBeNull();
    for (const key of ["official_workspace", "can_configure_bot"] as const) {
      const { [key]: _dropped, ...rest } = MANAGER_PAYLOAD;
      expect(parseSettings(rest), key).toBeNull();
      expect(parseSettings({ ...MANAGER_PAYLOAD, [key]: "yes" }), key).toBeNull();
    }
  });

  test("parseReviewUsage accepts the quota block the worker sends: no month inside quota", () => {
    const usage = {
      month: "2026-11",
      sharedReviews: 12,
      ownReviews: 3,
      sharedBot: "available",
      plan: { id: "pro", name: "Pro" },
      usageBreakdown: { sharedCreditsMicros: 1_750_000, ownCreditsMicros: 70_000 },
      quota: {
        usedRp: 750,
        limitRp: 2000,
        sharedRp: 620,
        byokRp: 130,
        rpPerCredit: 20,
        profileVersion: 2,
        profileFrom: "2026-11-01",
        resetOn: "2026-12-01",
      },
    };
    expect(parseReviewUsage(usage)?.quota).toEqual(usage.quota);
    expect(parseReviewUsage(usage)?.plan).toEqual(usage.plan);
    expect(parseReviewUsage(usage)?.usageBreakdown).toEqual(usage.usageBreakdown);
    expect(parseReviewUsage({ ...usage, quota: { ...usage.quota, limitRp: null } })?.quota?.limitRp).toBeNull();
    expect(parseReviewUsage({ ...usage, quota: { ...usage.quota, resetOn: undefined } })).toBeNull();
    const { plan: _plan, ...withoutPlan } = usage;
    const { usageBreakdown: _breakdown, ...withoutBreakdown } = usage;
    expect(parseReviewUsage(withoutPlan)).toBeNull();
    expect(parseReviewUsage(withoutBreakdown)).toBeNull();
    expect(parseReviewUsage({ ...usage, plan: { id: "", name: "Pro" } })).toBeNull();
    for (const usageBreakdown of [
      { sharedCreditsMicros: -1, ownCreditsMicros: 0 },
      { sharedCreditsMicros: 0, ownCreditsMicros: 1.5 },
      { sharedCreditsMicros: 2 ** 53, ownCreditsMicros: 0 },
    ]) {
      expect(parseReviewUsage({ ...usage, usageBreakdown })).toBeNull();
    }
  });

  describe("billing parsers", () => {
    const lot = {
      id: "lot-1",
      source: "subscription",
      grantedMicros: 100_000_000,
      remainingMicros: 83_500_000,
      expiresAt: "2026-12-15T00:00:00.000Z",
      createdAt: "2026-11-15T00:00:00.000Z",
    };
    const ledgerRow = {
      id: "entry-1",
      kind: "consume",
      amountMicros: -1_250_000,
      createdAt: "2026-11-16T08:00:00.000Z",
    };
    const billing = {
      plan: { id: "pro", name: "Pro" },
      subscription: {
        status: "active",
        paymentStatus: "current",
        currentPeriodStart: "2026-11-15T00:00:00.000Z",
        currentPeriodEnd: "2026-12-15T00:00:00.000Z",
        cancelAtPeriodEnd: false,
        graceUntil: null,
      },
      credits: {
        balanceMicros: 83_500_000,
        reservedMicros: 5_000_000,
        includedRemainingMicros: 83_500_000,
      },
      lots: [lot],
      ledger: [ledgerRow],
    };

    test("parseBillingRead accepts the served shape", () => {
      expect(parseBillingRead(billing)).not.toBeNull();
    });

    test("frozen Credit formatters keep their micro-Credit scale and explicit signs", () => {
      expect(formatCreditMicros(0)).toBe("0.00 Credits");
      expect(formatCreditMicros(1_250_000)).toBe("1.25 Credits");
      expect(formatSignedCreditMicros(2_500_000)).toBe("+2.50 Credits");
      expect(formatSignedCreditMicros(-1_250_000)).toBe("-1.25 Credits");
      expect(formatSignedCreditMicros(0)).toBe("+0.00 Credits");
    });

    test.each([true, false])("parseBillingRead preserves billingConfigured: %s", (billingConfigured) => {
      expect(parseBillingRead({ ...billing, billingConfigured })).toEqual(
        expect.objectContaining({ billingConfigured }),
      );
    });

    test("parseBillingRead defaults omitted billingConfigured to true", () => {
      expect(parseBillingRead(billing)).toEqual(expect.objectContaining({ billingConfigured: true }));
    });

    test.each(["true", 1, null])(
      "parseBillingRead rejects non-boolean billingConfigured: %s",
      (billingConfigured) => {
        expect(parseBillingRead({ ...billing, billingConfigured })).toBeNull();
      },
    );

    test("parseBillingRead parses pending Free grant and warning percent, with absent fields as null", () => {
      expect(parseBillingRead(billing)).toEqual(
        expect.objectContaining({ pendingFreeGrant: null, lowBalanceWarningPercent: null }),
      );
      expect(
        parseBillingRead({ ...billing, pendingFreeGrant: null, lowBalanceWarningPercent: null }),
      ).toEqual(expect.objectContaining({ pendingFreeGrant: null, lowBalanceWarningPercent: null }));
      const parsed = parseBillingRead({
        ...billing,
        pendingFreeGrant: {
          amountMicros: 100_000_000,
          expiresAt: "2026-12-01T00:00:00.000Z",
        },
        lowBalanceWarningPercent: 80,
      });
      expect(parsed?.pendingFreeGrant).toEqual({
        amountMicros: 100_000_000,
        expiresAt: "2026-12-01T00:00:00.000Z",
      });
      expect(parsed?.lowBalanceWarningPercent).toBe(80);
    });

    test("parseBillingRead refuses malformed pending Free grant, warning percent and RP keys", () => {
      for (const pendingFreeGrant of [
        "pending",
        [],
        { amountMicros: -1, expiresAt: "2026-12-01T00:00:00.000Z" },
        { amountMicros: 1.5, expiresAt: "2026-12-01T00:00:00.000Z" },
        { amountMicros: 2 ** 53, expiresAt: "2026-12-01T00:00:00.000Z" },
        { amountMicros: 1_000, expiresAt: 7 },
        { amountMicros: 1_000, expiresAt: "  " },
      ]) {
        expect(parseBillingRead({ ...billing, pendingFreeGrant }), JSON.stringify(pendingFreeGrant)).toBeNull();
      }
      for (const lowBalanceWarningPercent of [0, 100, -5, 80.5, "80", Number.NaN]) {
        expect(
          parseBillingRead({ ...billing, lowBalanceWarningPercent }),
          String(lowBalanceWarningPercent),
        ).toBeNull();
      }
      for (const payload of [
        { ...billing, rpBalanceMicros: 1 },
        { ...billing, billingRpPercent: 80 },
        {
          ...billing,
          pendingFreeGrant: {
            amountMicros: 1_000,
            expiresAt: "2026-12-01T00:00:00.000Z",
            RPAmount: 1,
          },
        },
      ]) {
        expect(parseBillingRead(payload)).toBeNull();
      }
    });

    test("parseBillingRead refuses negative, fractional and unsafe amounts", () => {
      for (const credits of [
        { balanceMicros: -1, reservedMicros: 0, includedRemainingMicros: 0 },
        { balanceMicros: 1.5, reservedMicros: 0, includedRemainingMicros: 0 },
        { balanceMicros: 0, reservedMicros: 0, includedRemainingMicros: 2 ** 53 },
      ]) {
        expect(parseBillingRead({ ...billing, credits }), JSON.stringify(credits)).toBeNull();
      }
      expect(
        parseBillingRead({ ...billing, ledger: [{ ...ledgerRow, amountMicros: -1.5 }] }),
      ).toBeNull();
      expect(
        parseBillingRead({ ...billing, lots: [{ ...lot, remainingMicros: 0.5 }] }),
      ).toBeNull();
      expect(parseBillingRead({ ...billing, lots: [{ ...lot, grantedMicros: -1 }] })).toBeNull();
    });

    describe("parseBillingLotsPage", () => {
      const row = {
        id: "lot-1",
        source: "comp" as const,
        grantedMicros: 1_000_000,
        remainingMicros: 250_000,
        expiresAt: null as string | null,
        createdAt: "2026-10-01T00:00:00.000Z",
        status: "active" as const,
      };
      const page = { items: [row], nextCursor: "v1.eyJzZXF1ZW5jZSI6MX0" };

      test("accepts the served shape for every status and nullable expiry", () => {
        expect(parseBillingLotsPage(page)).toEqual(page);
        const allStatuses = {
          items: [
            row,
            { ...row, id: "lot-2", remainingMicros: 0, status: "depleted" as const },
            { ...row, id: "lot-3", expiresAt: "2026-01-01T00:00:00.000Z", status: "expired" as const },
          ],
          nextCursor: null,
        };
        expect(parseBillingLotsPage(allStatuses)).toEqual(allStatuses);
      });

      test("rejects malformed payloads, row keys and RP fields", () => {
        const invalid: unknown[] = [
          null,
          { items: "nope", nextCursor: null },
          { items: [row] },
          { items: [row], nextCursor: "" },
          { items: [row], nextCursor: 5 },
          { items: [row], nextCursor: null, total: 1 },
          { items: [row], nextCursor: null, rpBalanceMicros: 1 },
          { items: [row], nextCursor: null, balanceRP: 1 },
          { items: [{}], nextCursor: null },
          { items: [{ ...row, id: "" }], nextCursor: null },
          { items: [{ ...row, id: 5 }], nextCursor: null },
          { items: [{ ...row, source: "invented" }], nextCursor: null },
          { items: [{ ...row, source: undefined }], nextCursor: null },
          { items: [{ ...row, grantedMicros: -1 }], nextCursor: null },
          { items: [{ ...row, grantedMicros: 1.5 }], nextCursor: null },
          { items: [{ ...row, grantedMicros: 2 ** 53 }], nextCursor: null },
          { items: [{ ...row, remainingMicros: -1 }], nextCursor: null },
          { items: [{ ...row, remainingMicros: 0.5 }], nextCursor: null },
          { items: [{ ...row, expiresAt: 5 }], nextCursor: null },
          { items: [{ ...row, expiresAt: undefined }], nextCursor: null },
          { items: [{ ...row, createdAt: 5 }], nextCursor: null },
          { items: [{ ...row, createdAt: undefined }], nextCursor: null },
          { items: [{ ...row, status: "inactive" }], nextCursor: null },
          { items: [{ ...row, status: undefined }], nextCursor: null },
          { items: [{ ...row, sequence: 1 }], nextCursor: null },
          { items: [{ ...row, remaining_rp_micros: 1 }], nextCursor: null },
          { items: [row], nextCursor: null, credits: { balanceMicros: 1, balanceRP: 2 } },
        ];
        for (const payload of invalid) {
          expect(parseBillingLotsPage(payload), JSON.stringify(payload)).toBeNull();
        }
      });
    });

    test("parseBillingHandoff accepts only a strict signed HTTPS handoff", () => {
      const valid = {
        commandId: "cmd-1",
        handoffUrl: "https://billing.example/handoff",
        payload: "eyJ2ZXJzaW9uIjoxLCJraW5kIjoic3Vic2NyaXB0aW9uLnBvcnRhbCJ9",
        signature: "a".repeat(64),
      };
      expect(parseBillingHandoff(JSON.stringify(valid))).toEqual(valid);

      for (const url of [
        "http://billing.example/handoff",
        "javascript:alert(1)",
        "https://",
        "ftp://billing.example/handoff",
        "/dashboard/ws_acme/settings",
      ]) {
        expect(
          parseBillingHandoff(JSON.stringify({ ...valid, handoffUrl: url })),
          url,
        ).toBeNull();
      }
      for (const patch of [
        { commandId: "" },
        { commandId: 42 },
        { handoffUrl: 123 },
        { payload: "" },
        { payload: "not base64url!" },
        { payload: "abc=" },
        { payload: 42 },
        { signature: "A".repeat(64) },
        { signature: "a".repeat(63) },
        { signature: "g".repeat(64) },
        { signature: 42 },
      ]) {
        expect(parseBillingHandoff(JSON.stringify({ ...valid, ...patch })), JSON.stringify(patch)).toBeNull();
      }
      expect(parseBillingHandoff(JSON.stringify({ commandId: "cmd" }))).toBeNull();
      expect(parseBillingHandoff(JSON.stringify({ ...valid, extra: true }))).toBeNull();
      expect(parseBillingHandoff("[]")).toBeNull();
      expect(parseBillingHandoff("not json")).toBeNull();
    });
  });

  test("parseSettings (identity-only face) requires the D4 identity set — created_at joins the required keys", () => {
    const identityBase = {
      can_manage: false,
      can_edit_chain: false,
      viewer_relation: "installed",
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      app: {
        github_slug: "demo",
        id: "app-demo",
        github_app_id: 1,
        status: "active",
        review_enabled: true,
        created_by: "mallory",
        created_at: "2026-01-01 00:00:00",
        github_name: "Demo",
        github_description: null,
        github_html_url: "https://github.com/apps/demo",
        github_avatar_url: null,
        github_metadata_synced_at: null,
      },
    };
    const ok = parseSettings(identityBase);
    expect(ok?.can_manage).toBe(false);
    expect(ok && !ok.can_manage && ok.app.created_at).toBe("2026-01-01 00:00:00");
    const { created_at: _dropped, ...withoutCreatedAt } = identityBase.app;
    expect(parseSettings({ ...identityBase, app: withoutCreatedAt })).toBeNull();
    const { github_name: _droppedName, ...withoutGithubName } = identityBase.app;
    expect(parseSettings({ ...identityBase, app: withoutGithubName })).toBeNull();
    expect(parseSettings(identityBase)).not.toBeNull();
  });

  test("parseSettings separates configured state from the catalog", () => {
    const manageBase = {
      can_manage: true,
      can_edit_chain: false,
      viewer_relation: "created",
      official_workspace: true,
      can_configure_bot: true,
      installation: null,
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      app: {
        github_slug: "demo",
        id: "app-demo",
        github_app_id: 1,
        status: "active",
        review_enabled: true,
        created_by: "mallory",
        last_webhook_at: null,
        scope: "owned" as const,
        sandbox_image_id: "omp",
        review_trigger_mode: "every_push",
        review_level: null,
        default_review_level: "default",
        github_visibility: "unknown",
      },
      check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
      keys: [],
      model_chain: null,
      model_roles: {},
      model_chains: [],
      custom_providers: [],
      installations: [],
      configured_providers: [],
      provider_catalog_version: "fixture-catalog",
      provider_eligibility: {},
      model_role_ids: [],
      custom_provider_api_ids: [],
      sandbox_images: [{ id: "omp", enabled: true }],
    };
    const catalogRow = {
      id: "anthropic",
      label: "Anthropic",
      tier: "builtin",
      base_url: null,
      api: null,
      models: ["claude-fable-5"],
      model_limits: {},
      verifiable: true,
      usage_probe: false,
      eligibility: "builtin",
      display_group: "common",
    };
    const unconfigured = parseSettings(manageBase);
    expect(unconfigured && unconfigured.can_manage && !unconfigured.blocked && unconfigured.configured_providers).toEqual([]);
    expect(unconfigured).not.toHaveProperty("provider_catalog");
    expect(unconfigured).not.toHaveProperty("model_limits_snapshot");
    const { configured_providers: _droppedConfigured, ...withoutConfigured } = manageBase;
    expect(parseSettings(withoutConfigured)).toBeNull();
    const { provider_catalog_version: _droppedVersion, ...withoutVersion } = manageBase;
    expect(parseSettings(withoutVersion)).toBeNull();
    const { provider_eligibility: _droppedEligibility, ...withoutEligibility } = manageBase;
    expect(parseSettings(withoutEligibility)).toBeNull();
    expect(parseSettings({ ...manageBase, provider_eligibility: { anthropic: "maybe" } })).toBeNull();
    expect(parseSettings({ ...manageBase, provider_catalog_version: "" })).toBeNull();
    expect(parseSettings({ ...manageBase, configured_providers: [{ ...catalogRow }] })).toBeNull();
    expect(
      parseSettings({
        ...manageBase,
        configured_providers: [
          {
            kind: "key",
            provider: "anthropic",
            key_id: "a".repeat(16),
            last4: "9988",
            updated_at: null,
            verified_at: null,
            verified_status: null,
          },
        ],
      }),
    ).not.toBeNull();
    expect(
      parseSettings({ ...manageBase, configured_providers: [{ kind: "key", provider: "anthropic" }] }),
    ).toBeNull();
    expect(
      parseSettings({
        ...manageBase,
        configured_providers: [{ kind: "key", provider: "anthropic", last4: "9988", updated_at: null }],
      }),
    ).toBeNull();
    expect(
      parseSettings({
        ...manageBase,
        configured_providers: [
          { kind: "custom", provider_id: "my-custom", base_url: "https://example.com/v1", api: "openai-completions", model_ids: ["local-7b"] },
        ],
      }),
    ).not.toBeNull();
    expect(
      parseSettings({
        ...manageBase,
        configured_providers: [
          { kind: "custom", provider_id: "my-custom", base_url: "https://example.com/v1", api: "openai-completions", model_ids: "local-7b" },
        ],
      }),
    ).toBeNull();
    expect(
      parseSettings({ ...manageBase, configured_providers: [{ kind: "template", provider_id: "workers-ai" }] }),
    ).toBeNull();
  });

  test("parseSettings accepts the identity-only non-manager face (no ops stores, no settings zones)", () => {
    const identityApp = {
      github_slug: "demo",
      id: "app-demo",
      github_app_id: 1,
      status: "active",
      review_enabled: true,
      created_by: "mallory",
      created_at: "2026-01-01 00:00:00",
      github_name: "Demo",
      github_description: null,
      github_html_url: "https://github.com/apps/demo",
      github_avatar_url: null,
      github_metadata_synced_at: null,
    };
    const readOnly = parseSettings({
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      can_manage: false,
      can_edit_chain: false,
      viewer_relation: "installed",
      app: identityApp,
    });
    expect(readOnly?.can_manage).toBe(false);
    expect(readOnly && !readOnly.can_manage && readOnly.app.created_at).toBe("2026-01-01 00:00:00");
    expect(readOnly && "keys" in readOnly).toBe(false);
    expect(readOnly && "sandbox_images" in readOnly).toBe(false);
    expect(readOnly && "installations" in readOnly).toBe(false);
    const { created_at: _dropped, ...withoutCreated } = identityApp;
    expect(parseSettings({
      workspace_id: "ws_0123456789abcdefghijkl",
      target_id: "rt-501",
      blocked: false as const,
      blocked_reason: null,
      can_manage: false,
      can_edit_chain: false,
      viewer_relation: "installed",
      app: withoutCreated,
    })).toBeNull();
    expect(
      parseSettings({
        can_manage: true,
        can_edit_chain: false,
        viewer_relation: "created",
        official_workspace: true,
        can_configure_bot: true,
        installation: null,
        workspace_id: "ws_0123456789abcdefghijkl",
        target_id: "rt-501",
        blocked: false as const,
        blocked_reason: null,
        app: {
          github_slug: "demo",
          id: "app-demo",
          github_app_id: 1,
          status: "active",
          review_enabled: true,
          created_by: "mallory",
          last_webhook_at: null,
          scope: "owned" as const,
          sandbox_image_id: "omp",
          review_trigger_mode: "every_push",
          review_level: null,
          default_review_level: "default",
        },
        installations: [],
      }),
    ).toBeNull();
  });
});

describe("model chain tab model", () => {
  const entry = (name: string, chain: string): ModelChainEntry => ({
    name,
    chain,
    is_default: name === "default",
    created_at: "2026-09-04 00:00:00",
    updated_at: "2026-09-04 00:00:00",
  });

  test("Default is always the first tab — even for an empty or default-less payload", () => {
    expect(modelChainTabs([])).toEqual([{ id: "default", isDefault: true, chain: null }]);
    const tabs = modelChainTabs([entry("alpha", "a/one"), entry("beta", "b/one")]);
    expect(tabs.map((tab) => tab.id)).toEqual(["default", "alpha", "beta"]);
    expect(tabs[0]).toEqual({ id: "default", isDefault: true, chain: null });
    expect(tabs.slice(1).every((tab) => !tab.isDefault)).toBe(true);
  });

  test("a payload row named 'default' collapses into the Default tab and never becomes a named tab", () => {
    const tabs = modelChainTabs([entry("alpha", "a/one"), entry("default", "provider/model")]);
    expect(tabs.map((tab) => tab.id)).toEqual(["default", "alpha"]);
    expect(tabs[0]?.chain).toBeNull();
    expect(tabs.some((tab) => tab.id === "default" && !tab.isDefault)).toBe(false);
  });

  test("named tab ids are the stored names; duplicate names collapse (first row wins)", () => {
    const tabs = modelChainTabs([entry("alpha", "a/one"), entry("alpha", "a/two"), entry("beta", "b/one")]);
    expect(tabs.filter((tab) => !tab.isDefault)).toEqual([
      { id: "alpha", isDefault: false, chain: "a/one" },
      { id: "beta", isDefault: false, chain: "b/one" },
    ]);
  });

  test("activeChainTabId coerces a stale or unknown selection to the Default tab", () => {
    const tabs = modelChainTabs([entry("alpha", "a/one")]);
    expect(activeChainTabId(tabs, "alpha")).toBe("alpha");
    expect(activeChainTabId(tabs, "removed-chain")).toBe("default");
    expect(activeChainTabId(tabs, undefined)).toBe("default");
    expect(activeChainTabId(tabs, null)).toBe("default");
    expect(activeChainTabId(tabs, "")).toBe("default");
    expect(activeChainTabId(modelChainTabs([]), "default")).toBe("default");
  });

  test("DEFAULT_CHAIN_NAME equals the store's reserved name (duplication lock)", () => {
    expect(DEFAULT_CHAIN_NAME).toBe(STORE_DEFAULT_CHAIN_NAME);
    expect(DEFAULT_CHAIN_NAME).toBe("default");
  });
});

describe("provider catalog rows + add selection", () => {
  const manageBase = {
    can_manage: true,
    can_edit_chain: false,
    viewer_relation: "created",
    official_workspace: true,
    can_configure_bot: true,
    installation: null,
    workspace_id: "ws_0123456789abcdefghijkl",
    target_id: "rt-501",
    blocked: false as const,
    blocked_reason: null,
    app: {
      github_slug: "demo",
      id: "app-demo",
      github_app_id: 1,
      status: "active",
      review_enabled: true,
      created_by: "mallory",
      last_webhook_at: null,
      scope: "owned" as const,
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
    },
    check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
    keys: [],
    model_chain: null,
    model_limits_snapshot: "2026-01-01",
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    installations: [],
    configured_providers: [],
    provider_catalog: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
  };
  const catalogRow: CatalogProvider = {
    id: "anthropic",
    label: "Anthropic",
    tier: "builtin",
    base_url: null,
    api: null,
    models: ["claude-fable-5"],
    model_limits: {},
    verifiable: true,
    usage_probe: false,
    eligibility: "builtin",
    display_group: "common",
  };

  test("catalog rows are row-validated on models/verifiable/base_url/api (guards)", () => {
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [catalogRow] })).not.toBeNull();
    const { models: _droppedModels, ...withoutModels } = catalogRow;
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [withoutModels] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, models: "claude-fable-5" }] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, verifiable: "yes" }] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, verifiable: null }] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, usage_probe: "yes" }] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, base_url: 5 }] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, api: [] }] })).toBeNull();
    const { display_group: _droppedDisplayGroup, ...withoutDisplayGroup } = catalogRow;
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [withoutDisplayGroup] })).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, display_group: "builtin" }] })).toBeNull();
    const { model_limits: _droppedLimits, ...withoutLimits } = catalogRow;
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [withoutLimits] })).toBeNull();
    expect(
      parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, model_limits: { m: { contextWindow: 0, maxTokens: 1 } } }] }),
    ).toBeNull();
    expect(
      parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...catalogRow, model_limits: { m: { contextWindow: 10 } } }] }),
    ).toBeNull();
    const { model_limits_snapshot: _droppedSnapshot, ...withoutSnapshot } = manageBase;
    expect(parseProviderCatalog(withoutSnapshot)).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, model_limits_snapshot: "" })).toBeNull();
  });

  test("a merged catalog row's protocol options are row-validated; a single-protocol row omits them", () => {
    const merged: CatalogProvider = {
      ...catalogRow,
      tier: "template",
      base_url: "https://api.merged.test/v1",
      api: "openai-completions",
      protocols: [
        { api: "openai-completions", base_url: "https://api.merged.test/v1", models: ["a"] },
        { api: "anthropic-messages", base_url: "https://api.merged.test/anthropic", models: ["b"] },
      ],
    };
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [merged] })).not.toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [catalogRow] })).not.toBeNull();
    expect(
      parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...merged, protocols: [{ api: "anthropic-messages", base_url: 5, models: ["b"] }] }] }),
    ).toBeNull();
    expect(
      parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...merged, protocols: [{ base_url: "https://x.test", models: [] }] }] }),
    ).toBeNull();
    expect(
      parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...merged, protocols: [{ api: "anthropic-messages", base_url: null, models: "b" }] }] }),
    ).toBeNull();
    expect(parseProviderCatalog({ ...manageBase, provider_catalog: [{ ...merged, protocols: [] }] })).toBeNull();
  });

  test("the protocol lookups: a declaration's vocabulary", () => {
    const merged: CatalogProvider = {
      ...catalogRow,
      tier: "template",
      base_url: "https://api.merged.test/v1",
      api: "openai-completions",
      models: ["a"],
      protocols: [
        { api: "openai-completions", base_url: "https://api.merged.test/v1", models: ["a"] },
        { api: "anthropic-messages", base_url: "https://api.merged.test/anthropic", models: ["b"] },
      ],
    };
    expect(modelsForProtocol(merged, "anthropic-messages")).toEqual(["b"]);
    expect(modelsForProtocol(merged, "openai-completions")).toEqual(["a"]);
    expect(modelsForProtocol(merged, "typesafe")).toEqual(["a"]);
    expect(modelsForProtocol(merged, null)).toEqual(["a"]);
    expect(modelsForProtocol(undefined, "anthropic-messages")).toEqual([]);
  });

  test("add selection maps the picked catalog id to its configuration form kind", () => {
    const builtinRow: CatalogProvider = catalogRow;
    const templateRow: CatalogProvider = {
      ...catalogRow,
      id: "workers-ai",
      label: "Workers AI",
      tier: "template",
      eligibility: "template",
    };
    const consoleRow: CatalogProvider = { ...catalogRow, id: "azure-openai", verifiable: false };
    const catalogOnlyRow: CatalogProvider = {
      ...catalogRow,
      id: "google",
      label: "Google",
      tier: "template",
      eligibility: "template",
      verifiable: false,
      catalog_only: true,
    };
    const catalog: CatalogProvider[] = [builtinRow, templateRow, consoleRow, catalogOnlyRow];
    expect(selectedCatalogProvider(catalog, "workers-ai")?.id).toBe("workers-ai");
    expect(selectedCatalogProvider(catalog, "not-in-catalog")).toBeNull();
    expect(selectedCatalogProvider(catalog, undefined)).toBeNull();
    expect(selectedCatalogProvider(catalog, null)).toBeNull();
    expect(selectedCatalogProvider(catalog, "")).toBeNull();
    expect(providerFormKind(builtinRow)).toBe("key");
    expect(providerFormKind(templateRow)).toBe("template");
    expect(providerFormKind(consoleRow)).toBe("console");
    expect(providerFormKind(catalogOnlyRow)).toBe("console");
  });

  test("saved provider refresh: stored keys and custom declarations parse as the configured list", () => {
    const { provider_catalog: _catalog, model_limits_snapshot: _snapshot, ...settings } = manageBase;
    const saved = parseSettings({
      ...settings,
      keys: [
        {
          provider: "anthropic",
          keyId: "a".repeat(16),
          last4: "9988",
          updatedAt: "2026-09-04 10:00:00",
          verifiedAt: "2026-09-04 10:05:00",
          verifiedStatus: "ok",
        },
      ],
      configured_providers: [
        {
          kind: "key",
          provider: "anthropic",
          key_id: "a".repeat(16),
          last4: "9988",
          updated_at: "2026-09-04 10:00:00",
          verified_at: "2026-09-04 10:05:00",
          verified_status: "ok",
        },
        {
          kind: "custom",
          provider_id: "workers-ai",
          base_url: "https://api.cloudflare.com/client/v4/accounts/acct/ai-gateway/openai",
          api: "openai-completions",
          model_ids: ["@cf/meta/llama-3-8b-instruct"],
        },
      ],
    });
    const rows = saved && saved.can_manage && !saved.blocked ? saved.configured_providers : [];
    expect(rows).toHaveLength(2);
    const [keyRow, customRow] = rows;
    expect(keyRow).toMatchObject({ kind: "key", provider: "anthropic", last4: "9988" });
    expect(customRow && customRow.kind === "custom" && customRow.provider_id).toBe("workers-ai");
    expect(saved).not.toHaveProperty("provider_catalog");
  });

  test("multi-key rows stay one row each — a second key of one provider never overwrites the first", () => {
    const first: ProviderKeyRow = {
      provider: "anthropic",
      keyId: "a".repeat(16),
      last4: "1111",
      updatedAt: "2026-09-04 10:00:00",
      verifiedAt: null,
      verifiedStatus: null,
    };
    const second: ProviderKeyRow = { ...first, keyId: "b".repeat(16), last4: "2222" };
    const other: ProviderKeyRow = { ...first, provider: "openai", keyId: "c".repeat(16), last4: "3333" };
    expect(providerKeyRows([first, second, other], "anthropic").map((row) => row.keyId)).toEqual([
      first.keyId,
      second.keyId,
    ]);
    expect(providerKeyRows([first, second, other], "anthropic").map((row) => row.last4)).toEqual(["1111", "2222"]);
    expect(providerKeyRows([first, second, other], "never-stored")).toEqual([]);
  });

  test("parseSettings row-validates the keys face: identity, mask and both nullable bookkeeping columns", () => {
    const keyRow: ProviderKeyRow = {
      provider: "anthropic",
      keyId: "a".repeat(16),
      last4: "1111",
      updatedAt: null,
      verifiedAt: null,
      verifiedStatus: null,
    };
    expect(parseSettings({ ...manageBase, keys: [keyRow] })).not.toBeNull();
    const { keyId: _droppedId, ...withoutId } = keyRow;
    expect(parseSettings({ ...manageBase, keys: [withoutId] })).toBeNull();
    expect(parseSettings({ ...manageBase, keys: [{ provider: "anthropic", last4: "1111" }] })).toBeNull();
    expect(
      parseSettings({ ...manageBase, keys: [{ ...keyRow, verifiedStatus: "maybe" }] }),
    ).toBeNull();
    expect(parseSettings({ ...manageBase, keys: [{ ...keyRow, verifiedStatus: "failed" }] })).not.toBeNull();
    expect(parseSettings({ ...manageBase, keys: [{ ...keyRow, verifiedStatus: "reachable" }] })).not.toBeNull();
  });

  test("a custom pool's key row parses through the same configured key-row guard", () => {
    const customKeyRow = {
      kind: "key" as const,
      provider: "workers-ai",
      key_id: "d".repeat(16),
      last4: "2211",
      updated_at: "2026-10-14 10:00:00",
      verified_at: null,
      verified_status: null,
    };
    const parsed = parseSettings({ ...manageBase, configured_providers: [customKeyRow] });
    expect(parsed === null || !parsed.can_manage || parsed.blocked ? null : parsed.configured_providers).toEqual([customKeyRow]);
  });

  test("removal feedback locates the row by the full (provider, key_id) identity, not the id alone", () => {
    const shared = "a".repeat(16);
    const rows: ConfiguredProvider[] = [
      {
        kind: "key",
        provider: "anthropic",
        key_id: shared,
        last4: "1111",
        updated_at: null,
        verified_at: null,
        verified_status: null,
      },
      {
        kind: "key",
        provider: "openai",
        key_id: shared,
        last4: "2222",
        updated_at: null,
        verified_at: null,
        verified_status: null,
      },
      {
        kind: "custom",
        provider_id: "workers-ai",
        base_url: "https://example.test/v1",
        api: "openai-completions",
        model_ids: ["m"],
      },
    ];
    const slot = configuredKeySlot(rows, "openai", shared);
    expect(slot).toBe(1);
    expect(rows[slot]).toMatchObject({ kind: "key", provider: "openai", key_id: shared });
    expect(configuredKeySlot(rows, "anthropic", shared)).toBe(0);
    expect(configuredKeySlot(rows, "openai", "b".repeat(16))).toBe(-1);
    expect(configuredKeySlot(rows, "google", shared)).toBe(-1);
    expect(configuredKeySlot(rows, "workers-ai", shared)).toBe(-1);
  });

  test("removeChanged reads the remove routes' outcome flag — a no-op never resolves as a change", () => {
    expect(
      removeChanged(JSON.stringify({ changed: false, message: "No stored anthropic key — nothing changed." })),
    ).toBe(false);
    expect(removeChanged(JSON.stringify({ changed: true, message: "Removed the stored anthropic key." }))).toBe(true);
    expect(removeChanged("ok")).toBeNull();
    expect(removeChanged("")).toBeNull();
    expect(removeChanged(JSON.stringify({ message: "no flag here" }))).toBeNull();
    expect(removeChanged(JSON.stringify({ changed: "false" }))).toBeNull();
  });
});

describe("invite grammar + page copy", () => {
  test("invite login grammar matches the legacy route", () => {
    expect(inviteLoginNoticeKey("")).toBe("notice.error.enterLogin");
    expect(inviteLoginNoticeKey("   ")).toBe("notice.error.enterLogin");
    expect(inviteLoginNoticeKey("not a login")).toBe("notice.error.invalidLogin");
    expect(inviteLoginNoticeKey("octocat")).toBeNull();
  });

  test("resident pages interpolate bilingual keys in both dictionaries", () => {
    const keys = [
      "members.pendingHeading",
      "members.role.owner",
      "apps.status.paused",
      "login.signIn",
      "settings.roleHintDeep",
      "common.loading",
      "notice.success.invited",
    ] as const;
    for (const key of keys) {
      const en = t("en", key);
      const zh = t("zh_CN", key);
      expect(en.length).toBeGreaterThan(0);
      expect(zh.length).toBeGreaterThan(0);
      expect(zh).not.toBe(en);
    }
  });
});

describe("review gate verdict mirror", () => {
  test("the SPA PR_VERDICTS mirror equals the engine tuple, in order", () => {
    expect([...SPA_PR_VERDICTS]).toEqual([...ENGINE_PR_VERDICTS]);
  });
});

describe("R2 — the usable-bot parser accepts the producer's own payload", () => {
  /**
   * The EXACT shape `usableBotsRead` (`src/dashboard/index.ts`) sends — no
   * `monthly_rp` on a usable bot (that column is the owner's stored default),
   * only the viewer's `effective_ceiling`. A nonempty list must parse.
   */
  const PRODUCER_PAYLOAD = {
    workspace_id: "ws_0123456789abcdefghijkl",
    plan_monthly_rp: 20000,
    shared_bot_allowed: true,
    bots: [
      {
        id: "app-a",
        name: "Acme Reviewer",
        description: null,
        workspace_id: "ws_0123456789abcdefghijkl",
        workspace_name: "Acme",
        owned: true,
        can_manage: true,
        scope: "owned",
        multiplier: 1,
        month_used_rp: 40,
        effective_ceiling: null,
        archived: false,
      },
      {
        id: "app-b",
        name: "Mstar Standard",
        description: "shared depth",
        workspace_id: "ws_other",
        workspace_name: "Platform",
        owned: false,
        can_manage: false,
        scope: "shared",
        multiplier: 1.5,
        month_used_rp: 1240,
        effective_ceiling: 20000,
        archived: false,
      },
    ],
  };

  test("a nonempty usable-bot list with no per-bot monthly_rp parses", () => {
    const parsed = parseUsableBots(PRODUCER_PAYLOAD);
    expect(parsed).not.toBeNull();
    expect(parsed!.bots).toHaveLength(2);
    expect(parsed!.bots.map((bot) => bot.id)).toEqual(["app-a", "app-b"]);
  });

  test("shared_bot_allowed round-trips and must be a boolean", () => {
    expect(parseUsableBots(PRODUCER_PAYLOAD)?.shared_bot_allowed).toBe(true);
    expect(parseUsableBots({ ...PRODUCER_PAYLOAD, shared_bot_allowed: false })?.shared_bot_allowed).toBe(false);
    const { shared_bot_allowed: _omitted, ...withoutFlag } = PRODUCER_PAYLOAD;
    expect(parseUsableBots(withoutFlag)).toBeNull();
    for (const bogus of [null, 0, 1, "true", undefined]) {
      expect(parseUsableBots({ ...PRODUCER_PAYLOAD, shared_bot_allowed: bogus }), String(bogus)).toBeNull();
    }
  });

  test("a quota error payload parses and carries the flag, not a fabricated ceiling", () => {
    const parsed = parseUsableBots({ ...PRODUCER_PAYLOAD, plan_monthly_rp: null, quota_error: true });
    expect(parsed?.quota_error).toBe(true);
    expect(parsed?.plan_monthly_rp).toBeNull();
  });

  // `archived` decides whether a row is offered for selection, so an absent or
  // malformed value must fail the parse — never read as "live".
  test("a row with NO archived field rejects the whole payload", () => {
    const { archived: _omitted, ...first } = PRODUCER_PAYLOAD.bots[0]!;
    expect(parseUsableBots({ ...PRODUCER_PAYLOAD, bots: [first] })).toBeNull();
  });

  test("a row whose archived is not a boolean rejects the whole payload", () => {
    const [first] = PRODUCER_PAYLOAD.bots;
    for (const bogus of ["false", 0, null, undefined]) {
      expect(
        parseUsableBots({ ...PRODUCER_PAYLOAD, bots: [{ ...first!, archived: bogus }] }),
        String(bogus),
      ).toBeNull();
    }
  });

  // The row's ceiling is a served RP amount: it must sit in the same domain the
  // writer accepts, and an ABSENT one is a payload the producer never sends.
  test("the row's effective ceiling must be a real ceiling or explicit null", () => {
    const [first] = PRODUCER_PAYLOAD.bots;
    expect(parseUsableBots(PRODUCER_PAYLOAD)?.bots[1]?.effective_ceiling).toBe(20000);
    for (const bogus of [0, -1, 1.5, "3000", undefined, Number.MAX_SAFE_INTEGER + 2]) {
      expect(
        parseUsableBots({ ...PRODUCER_PAYLOAD, bots: [{ ...first!, effective_ceiling: bogus }] }),
        String(bogus),
      ).toBeNull();
    }
  });

  // A stored override authored before the write bound existed: the directory
  // must open on it rather than fail every row of the list.
  test("a legacy ceiling past the WRITE bound loads", () => {
    const [first] = PRODUCER_PAYLOAD.bots;
    expect(
      parseUsableBots({ ...PRODUCER_PAYLOAD, bots: [{ ...first!, effective_ceiling: 1_000_000_001 }] })?.bots[0]
        ?.effective_ceiling,
    ).toBe(1_000_000_001);
    expect(parseUsableBots({ ...PRODUCER_PAYLOAD, plan_monthly_rp: 1_000_000_001 })).not.toBeNull();
  });
});

describe("available App catalog parsing", () => {
  const card = {
    id: "app-platform", github_app_id: 4243, name: "Platform", slug: null,
    avatar_url: null, description: null, owner_workspace_name: "Official",
    owned: false, is_platform: true,
    installation: { state: "not_installed" as const, next_step: "github" as const, confirmed: false, ready_bot_count: 0 },
    };
  const base = { available_apps: [card], month_plan_rp: null, default_app: null,
    viewer: { login: "reader", role: "member" }, apps: [] };

  test("requires an all-or-nothing available catalog instead of an empty fallback", () => {
    expect(parseApps(base)?.available_apps).toEqual([card]);
    expect(parseApps({ ...base, available_apps: [] })?.available_apps).toEqual([]);
    for (const available_apps of [undefined, null, {}, [card, { ...card, id: 1 }]]) {
      expect(parseApps({ ...base, available_apps })).toBeNull();
    }
  });

  test.each([
    { id: "" }, { github_app_id: "4243" }, { github_app_id: 0 }, { github_app_id: 1.5 },
    { name: null }, { slug: undefined }, { avatar_url: 1 }, { description: undefined },
    { owner_workspace_name: false }, { owned: 1 }, { is_platform: undefined },
    { installation: undefined }, { installation: { ...card.installation, state: "ready" } },
    { installation: { ...card.installation, next_step: "settings" } },
    { installation: { ...card.installation, confirmed: 1 } },
    { installation: { ...card.installation, ready_bot_count: -1 } },
    { installation: { ...card.installation, ready_bot_count: 0.5 } },
    { installation: { ...card.installation, state: "installed", next_step: null } },
    { installation: { ...card.installation, next_step: null } },
  ])("rejects malformed card %j", (patch) => {
    expect(parseApps({ ...base, available_apps: [{ ...card, ...patch }] })).toBeNull();
  });


  test("accepts confirmed ready and confirmed-but-incomplete server states", () => {
    for (const installation of [
      { state: "installed", next_step: null, confirmed: true, ready_bot_count: 2 },
      { state: "pending", next_step: "bots", confirmed: true, ready_bot_count: 1 },
    ] as const) {
      expect(parseApps({ ...base, available_apps: [{ ...card, installation }] })?.available_apps[0]?.installation)
        .toEqual(installation);
    }
  });
});

describe("installation setup and saved chain parsers", () => {
  const bot: InstallationBotChoice = { id: "bot-ready", name: "Ready", description: null, owned: true, can_manage: true,
    readiness: { ready: true, reason: null } };
  const installed: AppInstallation = { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 };
  const setup: AppInstallationSetupPayload = { app: { id: "app", github_app_id: 1001, name: "App", slug: null, avatar_url: null,
    description: null, owner_workspace_name: null, owned: true, is_platform: false,
    installation: installed, }, can_manage: true,
    connect_available: true, legacy_bind_available: false, shared_bot_allowed: true,
    selected_bot_ids: [bot.id], bots: [bot], retained_bots: [], };
  const chainRow: AppChainEntry = { position: 1, bot_id: bot.id, name: bot.name, description: null, provider_workspace: "Mine",
    owned: true, available: true, scope: "owned", multiplier: 1, month_used_rp: 0, effective_monthly_rp: null,
    archived: false, default_chain: "openai/example", runtime: "omp" };
  const fresh: AppChainSavePayload = { saved: true, refresh_needed: false, chain: [chainRow], installation: installed };
  const stale: AppChainSavePayload = { saved: true, refresh_needed: true, key: "apps.installation.savedRefreshNeeded", message: "Saved. Refresh status; do not resubmit." };

  test("accepts complete setup, absent raw mounts, member reads and owned draft repair", () => {
    expect(parseAppInstallationSetup(setup)).toEqual(setup);
    const draft: InstallationBotChoice = { ...bot, readiness: { ready: false, reason: "model_chain_missing" } };
    const repair: AppInstallationSetupPayload = { ...setup, selected_bot_ids: ["missing", bot.id], bots: [draft],
      app: { ...setup.app, installation: { state: "pending", next_step: "bots", confirmed: true, ready_bot_count: 0 } } };
    expect(parseAppInstallationSetup(repair)).toEqual(repair);
    const member = { ...setup, can_manage: false, bots: [{ ...bot, can_manage: false }] };
    expect(parseAppInstallationSetup(member)).toEqual(member);
  });

  test("accepts retained bots separately from addable choices and counts their readiness", () => {
    const retainedBot: InstallationBotChoice = { id: "shared-ready", name: "Shared", description: null,
      owned: false, can_manage: false, readiness: { ready: true, reason: null } };
    const retained: AppInstallationSetupPayload = {
      ...setup,
      app: { ...setup.app, installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 2 } },
      selected_bot_ids: [bot.id, retainedBot.id],
      retained_bots: [retainedBot],
    };
    expect(parseAppInstallationSetup(retained)).toEqual(retained);
    const omitted: Record<string, unknown> = { ...setup }; delete omitted.retained_bots;
    expect(parseAppInstallationSetup(omitted)).toEqual(setup);
    const ownedRetained = { ...bot, id: "bot-retained" };
    for (const patch of [
      { retained_bots: null },
      { retained_bots: [{}] },
      { retained_bots: [retainedBot, retainedBot] },
      { retained_bots: [bot] },
      { retained_bots: [{ ...retainedBot, id: "unselected" }] },
      { app: { ...retained.app, installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 } } },
      { app: { ...retained.app, installation: { state: "installed", next_step: null, confirmed: true, ready_bot_count: 1 } } },
      { can_manage: false, bots: [{ ...bot, can_manage: false }], selected_bot_ids: [ownedRetained.id],
        retained_bots: [ownedRetained] },
    ]) expect(parseAppInstallationSetup({ ...retained, ...patch })).toBeNull();
  });

  test("setup parser accepts a shared Bot whose owner has not finished configuring it", () => {
    const shared: InstallationBotChoice = {
      id: "shared-unconfigured",
      name: "Shared",
      description: null,
      owned: false,
      can_manage: false,
      readiness: { ready: false, reason: "shared_unconfigured" },
    };
    const payload: AppInstallationSetupPayload = {
      ...setup,
      app: {
        ...setup.app,
        installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 1 },
      },
      selected_bot_ids: [bot.id, shared.id],
      bots: [bot, shared],
    };
    expect(parseAppInstallationSetup(payload)).toEqual(payload);
    expect(parseAppInstallationSetup({
      ...setup,
      bots: [{ ...shared, readiness: { ready: false, reason: "provider_configuration_missing" } }],
    })).toBeNull();
  });

  test("setup parser requires a boolean shared_bot_allowed", () => {
    expect(parseAppInstallationSetup(setup)?.shared_bot_allowed).toBe(true);
    expect(parseAppInstallationSetup({ ...setup, shared_bot_allowed: false })?.shared_bot_allowed).toBe(false);
    const { shared_bot_allowed: _omitted, ...withoutFlag } = setup;
    expect(parseAppInstallationSetup(withoutFlag)).toBeNull();
    for (const bogus of ["true", 1, 0, null, undefined, [], {}]) {
      expect(
        parseAppInstallationSetup({ ...setup, shared_bot_allowed: bogus }),
        String(bogus),
      ).toBeNull();
    }
  });

  test("setup rejects missing, malformed or inconsistent blocks instead of filtering", () => {
    for (const key of Object.keys(setup)) {
      if (key === "retained_bots") continue;
      const partial: Record<string, unknown> = { ...setup }; delete partial[key];
      expect(parseAppInstallationSetup(partial)).toBeNull();
    }
    for (const patch of [
      { app: { ...setup.app, slug: undefined } }, { app: { ...setup.app, github_app_id: "1001" } },
      { shared_bot_allowed: "true" }, { shared_bot_allowed: 1 }, { shared_bot_allowed: null },
      { can_manage: 1 }, { selected_bot_ids: [""] }, { selected_bot_ids: ["  "] },
      { selected_bot_ids: [bot.id, bot.id] }, { selected_bot_ids: [] },
      { bots: null }, { bots: [bot, {}] }, { bots: [bot, bot] }, { bots: [{ ...bot, description: undefined }] },
      { bots: [{ ...bot, readiness: { ready: true, reason: "unavailable" } }] },
      { bots: [{ ...bot, readiness: { ready: false, reason: null } }] },
      { bots: [{ ...bot, readiness: { ready: false, reason: "unknown" } }] },
      { bots: [{ ...bot, readiness: undefined }] }, { bots: [{ ...bot, owned: false }] },
      { bots: [{ ...bot, owned: false, can_manage: false, readiness: { ready: false, reason: "model_chain_missing" } }] },
      { bots: [{ ...bot, readiness: { ready: false, reason: "archived" } }] },
      { can_manage: false },
      { app: { ...setup.app, installation: { ...installed, ready_bot_count: 2 } } },
      { app: { ...setup.app, installation: { ...installed, state: "pending", next_step: "bots" } } },
    ]) expect(parseAppInstallationSetup({ ...setup, ...patch })).toBeNull();
  });

  test("fresh and saved-stale successes are distinct; neither invents installation from commit", () => {
    expect(parseAppChainSave(fresh)).toEqual(fresh);
    expect(parseAppChainSave(stale)).toEqual(stale);
    const empty: AppChainSavePayload = { ...fresh, chain: [], installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 } };
    expect(parseAppChainSave(empty)).toEqual(empty);
    const unavailable: AppChainSavePayload = { ...fresh, chain: [{ ...chainRow, available: false }],
      installation: { state: "pending", next_step: "bots", confirmed: true, ready_bot_count: 0 } };
    expect(parseAppChainSave(unavailable)).toEqual(unavailable);
  });

  test("save parser rejects partial, mixed, malformed and inconsistent successes", () => {
    for (const value of [null, {}, { chain: [] }, { ...fresh, saved: false }, { ...fresh, saved: undefined },
      { ...fresh, refresh_needed: undefined }, { ...fresh, refresh_needed: "false" },
      { ...fresh, chain: undefined }, { ...fresh, installation: undefined },
      { ...fresh, chain: [{}] }, { ...fresh, chain: [chainRow, chainRow] },
      { ...fresh, chain: [{ ...chainRow, position: 0 }] }, { ...fresh, chain: [{ ...chainRow, bot_id: "" }] },
      { ...fresh, chain: [{ ...chainRow, scope: undefined }] }, { ...fresh, chain: [{ ...chainRow, scope: "invalid" }] },
      { ...fresh, chain: [{ ...chainRow, available: false }] }, { ...fresh, chain: [{ ...chainRow, archived: true }] },
      { ...fresh, chain: [] }, { ...fresh, installation: { ...installed, ready_bot_count: 2 } },
      { ...fresh, key: stale.key }, { ...stale, chain: [] }, { ...stale, installation: installed },
      { ...stale, key: undefined }, { ...stale, key: "other" }, { ...stale, message: undefined }, { ...stale, message: "" },
      { ...stale, saved: false },
    ]) expect(parseAppChainSave(value)).toBeNull();
  });
});

describe("default App payload block", () => {
  const base = { available_apps: [], month_plan_rp: null, default_app: null, viewer: { login: "mallory", role: "member" }, apps: [] };
  const block = { bot_id: "bot-1", github_app_id: 4242, platform_app: { id: "app-platform", github_app_id: 4243, name: "Platform", slug: "platform-app", installed: true } };

  test("default_app is required: an explicit null reads as none, an absence fails the payload", () => {
    const { default_app: _omitted, ...withoutBlock } = base;
    expect(parseApps(withoutBlock)).toBeNull();
    expect(parseApps(base)?.default_app).toBeNull();
    expect(parseApps({ ...base, default_app: block })?.default_app).toEqual(block);
    const bare = { bot_id: null, github_app_id: null, platform_app: null };
    expect(parseApps({ ...base, default_app: bare })?.default_app).toEqual(bare);
    expect(parseApps({ ...base, default_app: { ...block, bot_id: 7 } })).toBeNull();
    expect(parseApps({ ...base, default_app: { ...block, github_app_id: "4242" } })).toBeNull();
    expect(parseApps({ ...base, default_app: { ...block, official_workspace: "yes" } })).toBeNull();
    expect(parseApps({ ...base, default_app: { ...block, official_workspace: true } })?.default_app).toEqual({
      ...block,
      official_workspace: true,
    });
    expect(parseApps({ ...base, apps: [{ github_app_id: 1, scope: "shared" }] })?.apps[0]?.scope).toBe("shared");
    expect(parseApps({ ...base, apps: [{ github_app_id: 1, scope: "public" }] })).toBeNull();
    expect(parseApps({ ...base, default_app: { ...block, platform_app: { slug: "platform-app" } } })).toBeNull();
    expect(parseApps({ ...base, default_app: { bot_id: null, github_app_id: null } })).toBeNull();
    expect(parseApps({ ...base, default_app: "platform-app" })).toBeNull();
  });

  test("platform identity is required and numeric IDs are positive safe integers", () => {
    for (const patch of [{ id: undefined }, { id: "" }, { github_app_id: undefined },
      { github_app_id: "4243" }, { github_app_id: 0 }, { github_app_id: NaN }, { name: undefined }]) {
      expect(parseApps({ ...base, default_app: { ...block, platform_app: { ...block.platform_app, ...patch } } }))
        .toBeNull();
    }
  });

  test("saveDefaultApp PATCHes the default-App route with the App row id", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ default_app: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const answer = await saveDefaultApp("/dashboard/default", "bot-1");
      expect(answer.status).toBe(200);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls[0]?.url).toBe("/dashboard/default/api/default-app");
    expect(calls[0]?.init.method).toBe("PATCH");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ bot_id: "bot-1" }));
  });
});

describe("token usage payload parser", () => {
  const TOTALS = { requests: 1, input: 10, cache_read: 2, cache_write: 1, output: 5, total: 18, cost_usd: 0.25 };
  const VALID = {
    window_days: 30,
    buckets: [{ provider: "ark", model: "deepseek-v4-flash", ...TOTALS }],
    total: TOTALS,
    attempts: 1,
    trend: {
      granularity: "day" as const,
      buckets: [{ bucket_start: "2026-08-17", attempts: 1, ...TOTALS }],
    },
  };

  test("accepts a valid payload with attempts and a day/week trend", () => {
    expect(parseTokenUsage(VALID)).toEqual(VALID);
    expect(
      parseTokenUsage({ ...VALID, trend: { granularity: "week", buckets: [] } }),
    ).not.toBeNull();
  });

  test("rejects malformed rows instead of half-rendering them", () => {
    expect(parseTokenUsage(null)).toBeNull();
    expect(parseTokenUsage({ ...VALID, attempts: "1" })).toBeNull();
    expect(parseTokenUsage({ ...VALID, trend: { granularity: "month", buckets: [] } })).toBeNull();
    expect(parseTokenUsage({ ...VALID, trend: { granularity: "day", buckets: "no" } })).toBeNull();
    expect(
      parseTokenUsage({
        ...VALID,
        trend: { granularity: "day", buckets: [{ ...TOTALS, attempts: 1 }] },
      }),
    ).toBeNull();
    expect(
      parseTokenUsage({
        ...VALID,
        trend: { granularity: "day", buckets: [{ bucket_start: "2026-08-17", ...TOTALS }] },
      }),
    ).toBeNull();
    expect(parseTokenUsage({ ...VALID, buckets: [{ provider: "ark", ...TOTALS }] })).toBeNull();
  });
});

describe("onboarding contract parsers", () => {
  const estimates = {
    byokRateBps: 800,
    shared: {
      quick: { costMicros: 50_000, reviews: 200 },
      standard: { costMicros: 100_000, reviews: 100 },
      deep: { costMicros: 400_000, reviews: 25 },
    },
    byok: {
      quick: { costMicros: 10_000, reviews: 1000 },
      standard: { costMicros: 40_000, reviews: 250 },
      deep: { costMicros: 160_000, reviews: 62 },
    },
  };
  const eligibility: SharedBotEligibility = {
    allowed: false,
    reason: "account_too_new",
    minGithubAgeDays: 30,
    currentAccountAgeDays: 5,
    remainingDays: 25,
  };
  const admitRepo = { repo_id: 101, owner: "acme", name: "web", alreadyAdded: false };
  const admitState: SetupAdmitState = {
    status: "ready",
    repositories: [admitRepo],
    excludedNonAdminCount: 2,
    excludedOtherWorkspaceCount: 1,
    precheckDefault: true,
  };
  const installation: AppInstallation = {
    state: "installed",
    next_step: null,
    confirmed: true,
    ready_bot_count: 1,
  };

  test("parseReviewEstimates accepts null (no estimates) and valid tier numbers including zero", () => {
    expect(parseReviewEstimates(null)).toBeNull();
    expect(parseReviewEstimates(estimates)).toEqual(estimates);
    const zero = {
      byokRateBps: 0,
      shared: {
        quick: { costMicros: 0, reviews: 0 },
        standard: { costMicros: 0, reviews: 0 },
        deep: { costMicros: 0, reviews: 0 },
      },
      byok: estimates.byok,
    };
    expect(parseReviewEstimates(zero)).toEqual(zero);
  });

  test("parseReviewEstimates rejects missing tiers and negative, fractional or unsafe integers", () => {
    expect(parseReviewEstimates({ ...estimates, byok: { ...estimates.byok, deep: undefined } })).toBeNull();
    for (const bad of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "100", NaN]) {
      expect(parseReviewEstimates({ ...estimates, byokRateBps: bad }), `byokRateBps ${bad}`).toBeNull();
      expect(
        parseReviewEstimates({
          ...estimates,
          shared: { ...estimates.shared, standard: { costMicros: bad, reviews: 1 } },
        }),
        `costMicros ${bad}`,
      ).toBeNull();
      expect(
        parseReviewEstimates({
          ...estimates,
          byok: { ...estimates.byok, quick: { costMicros: 1, reviews: bad } },
        }),
        `reviews ${bad}`,
      ).toBeNull();
    }
    for (const bad of [undefined, true, "estimates", [], { ...estimates, shared: null }]) {
      expect(parseReviewEstimates(bad), String(bad)).toBeNull();
    }
  });

  test("parseReviewEstimates recursively rejects RP keys in camelCase, snake_case and acronym runs", () => {
    for (const payload of [
      { ...estimates, rp_per_credit: 1000 },
      { ...estimates, byokRateBps: 800, rp: 1 },
      { ...estimates, shared: { ...estimates.shared, standard: { ...estimates.shared.standard, baseRp: 5 } } },
      {
        ...estimates,
        byok: {
          ...estimates.byok,
          quick: { ...estimates.byok.quick, extra: [{ RPMicros: 10 }] },
        },
      },
    ]) {
      expect(parseReviewEstimates(payload)).toBeNull();
    }
  });

  test("parseSharedBotEligibility accepts the full reason matrix and null age fields", () => {
    for (const reason of [
      "eligible",
      "disabled_by_platform",
      "account_too_new",
      "account_age_unverified",
      "not_in_plan",
    ] as const) {
      const allowed = reason === "eligible";
      const input: SharedBotEligibility = {
        allowed,
        reason,
        minGithubAgeDays: 30,
        currentAccountAgeDays: reason === "account_age_unverified" ? null : 5,
        remainingDays: reason === "account_too_new" ? 25 : null,
      };
      expect(parseSharedBotEligibility(input)).toEqual(input);
    }
    const selfHosted: SharedBotEligibility = { allowed: true, reason: "not_in_plan", minGithubAgeDays: 0, currentAccountAgeDays: null, remainingDays: null };
    expect(parseSharedBotEligibility(selfHosted)).toEqual(selfHosted);
    expect(parseSharedBotEligibility(eligibility)).toEqual(eligibility);
  });

  test("parseSharedBotEligibility rejects malformed fields", () => {
    for (const bad of [
      null,
      [],
      { ...eligibility, allowed: "false" },
      { ...eligibility, reason: "too_young" },
      { ...eligibility, minGithubAgeDays: -1 },
      { ...eligibility, minGithubAgeDays: 30.5 },
      { ...eligibility, currentAccountAgeDays: -1 },
      { ...eligibility, remainingDays: -2 },
      { ...eligibility, remainingDays: undefined },
    ]) {
      expect(parseSharedBotEligibility(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  test("parseSetupAdmitState accepts ready, expired and fallback_required states", () => {
    for (const status of ["ready", "expired", "fallback_required"] as const) {
      const input = {
        ...admitState,
        status,
        repositories: [admitRepo, { ...admitRepo, repo_id: 102, alreadyAdded: true }],
        precheckDefault: status === "ready",
      };
      expect(parseSetupAdmitState(input)).toEqual(input);
    }
    expect(parseSetupAdmitState({ ...admitState, repositories: [] })).toEqual({
      ...admitState,
      repositories: [],
    });
  });

  test("parseSetupAdmitState rejects malformed status, repositories and counters", () => {
    for (const bad of [
      { ...admitState, status: "pending" },
      { ...admitState, repositories: [{ ...admitRepo, repo_id: 0 }] },
      { ...admitState, repositories: [{ ...admitRepo, repo_id: 1.5 }] },
      { ...admitState, repositories: [{ ...admitRepo, owner: 7 }] },
      { ...admitState, repositories: [{ ...admitRepo, alreadyAdded: 1 }] },
      { ...admitState, repositories: {} },
      { ...admitState, excludedNonAdminCount: -1 },
      { ...admitState, excludedOtherWorkspaceCount: 1.5 },
      { ...admitState, precheckDefault: "true" },
      null,
    ]) {
      expect(parseSetupAdmitState(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  test("parseQuickSetupVerify accepts success and failure envelopes", () => {
    const ok: QuickSetupVerifyResult = { ok: true, models: ["gpt-5.4-mini", "gpt-5.4"], defaultModel: "gpt-5.4-mini" };
    expect(parseQuickSetupVerify(ok)).toEqual(ok);
    const fail: QuickSetupVerifyResult = { ok: false, reason: "invalid_key" };
    expect(parseQuickSetupVerify(fail)).toEqual(fail);
    for (const bad of [
      { ok: true, models: [], defaultModel: "gpt-5.4-mini" },
      { ok: true, models: ["ok", 1], defaultModel: "ok" },
      { ok: true, models: ["ok"], defaultModel: "" },
      { ok: true, defaultModel: "ok" },
      { ok: false },
      { ok: false, reason: "" },
      { ok: "true", models: ["ok"], defaultModel: "ok" },
      null,
    ]) {
      expect(parseQuickSetupVerify(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  test("parseQuickSetupCreate accepts bot readiness envelope and rejects drift", () => {
    const created = {
      id: "bot-123",
      name: "OpenAI Bot",
      readiness: { ready: true, reason: null },
      defaultChain: "openai/gpt-5.4-mini",
    };
    expect(parseQuickSetupCreate(created)).toEqual(created);
    for (const bad of [
      { ...created, id: " " },
      { ...created, name: 42 },
      { ...created, defaultChain: "" },
      { ...created, readiness: { ready: true, reason: "unavailable" } },
      { ...created, readiness: { ready: false, reason: "nope" } },
      { ...created, readiness: undefined },
      null,
    ]) {
      expect(parseQuickSetupCreate(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  test("parseSetupComplete accepts completed envelope and rejects drift", () => {
    const complete: SetupCompleteResult = {
      completed: true,
      installation,
      created: [{ target_id: "t1", repo_id: 101, repo_owner: "acme", repo_name: "web" }],
      duplicates: [],
      refused: [],
    };
    expect(parseSetupComplete(complete)).toEqual(complete);
    for (const bad of [
      { ...complete, completed: false },
      { ...complete, installation: { ...installation, state: "ready" } },
      { ...complete, installation: null },
      { ...complete, created: {} },
      { ...complete, duplicates: null },
      { ...complete, refused: "none" },
      null,
    ]) {
      expect(parseSetupComplete(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("parsePullRequestList latest_review.score (optional B1 field)", () => {
  function parseWithReview(latestReview: unknown) {
    const parsed = parsePullRequestList({
      pull_requests: [
        {
          number: 7,
          owner: "acme",
          repo: "api",
          title: "Score parser",
          state: "open",
          head_sha: "sha7",
          first_seen_at: "2026-12-28 08:00:00",
          last_seen_at: "2026-12-28 09:00:00",
          reviewing: { state: "none" },
          failure_count: 0,
          latest_review: latestReview,
        },
      ],
      repos: ["acme/api"],
    });
    expect(parsed).not.toBeNull();
    return parsed!.rows[0]?.latest_review ?? null;
  }

  test("finite scores (including 0) are kept; missing, null and invalid values are omitted safely", () => {
    const base = { verdict: "ship it", reviewed_at: "2026-12-28 09:00:00" };
    expect(parseWithReview({ ...base, score: 0 })?.score).toBe(0);
    expect(parseWithReview({ ...base, score: 87.5 })?.score).toBe(87.5);
    expect(parseWithReview(base)?.score).toBeUndefined();
    expect(parseWithReview({ ...base, score: null })?.score ?? null).toBeNull();
    for (const bad of ["90", Number.NaN, Number.POSITIVE_INFINITY, true, {}]) {
      const review = parseWithReview({ ...base, score: bad });
      expect(review?.score).toBeUndefined();
      expect(review?.verdict).toBe("ship it");
    }
    expect(parseWithReview(null)).toBeNull();
  });
});
