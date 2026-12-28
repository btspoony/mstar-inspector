/**
 * Task 4: the SPA contract layer for the App/Bot IA — `viewer_relation` and
 * `rp_per_credit` on every App-detail face, `archived` on chain rows and the
 * bot payload, and the Credits formatter. A drifted field fails the parse
 * into the page's error face instead of rendering an undefined value.
 */
import { describe, expect, test } from "bun:test";
import {
  INSIGHTS_SECTIONS,
  appDetailSearchQuery,
  authorizationRedirectHref,
  formatCredits,
  parseAppDetailSearch,
  parseAppInstallationSetup,
  parseApps,
  parseBillingRead,
  parseBotSettings,
  parseInsightsSection,
  parseReviewUsage,
  parseSettings,
  parseTargetCreate,
  parseUsableBots,
} from "../../src/spa/pages/data";
import { CHAIN_MULTIPLIER_MAX, RP_PER_CREDIT_MAX } from "../../src/contracts/rp-limits";
import type {
  AppInstallationSetupPayload,
  BillingRead,
  ReviewUsage,
  UsableBotsPayload,
} from "../../src/spa/pages/data";

const chainRow = {
  position: 0,
  bot_id: "bot-1",
  name: "Studio Reviewer",
  description: null,
  provider_workspace: "Acme",
  owned: true,
  available: true,
  scope: "owned",
  multiplier: 1,
  month_used_rp: 40,
  effective_monthly_rp: null,
  archived: false,
  default_chain: "deepseek/deepseek-chat",
  runtime: "omp",
};

/** The smallest valid App-detail payload: the read-only (non-manager) face. */
const settingsPayload = {
  can_manage: false,
  can_edit_chain: false,
  workspace_id: "ws-1",
  viewer_relation: "installed",
  rp_per_credit: 1000,
  blocked: false,
  blocked_reason: null,
  chain: [chainRow],
  app: {
    github_app_id: 123,
    status: "active",
    created_by: "btspoony",
    created_at: "2026-01-01T00:00:00Z",
    id: "app-1",
    github_name: "Morning Star",
    github_slug: "morning-star",
    github_description: null,
    github_html_url: null,
    github_avatar_url: null,
    github_metadata_synced_at: null,
  },
};

const botPayload = {
  can_manage: true,
  owned: true,
  archived: false,
  app: {
    github_app_id: null,
    id: "bot-1",
    name: "Team bot",
    status: null,
    scope: "owned",
    sandbox_image_id: "omp",
    last_webhook_at: null,
    github_name: null,
    github_slug: null,
    github_description: null,
    github_html_url: null,
    github_avatar_url: null,
    github_metadata_synced_at: null,
  },
  installations: [],
  keys: [],
  model_chain: null,
  model_roles: {},
  model_chains: [],
  custom_providers: [],
  configured_providers: [],
  provider_catalog_version: "fixture-version",
  provider_eligibility: {},
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
};

describe("parseSettings — viewer_relation and rp_per_credit", () => {
  test("a valid payload with every relation value parses", () => {
    for (const relation of ["installed", "created", "both"] as const) {
      const parsed = parseSettings({ ...settingsPayload, viewer_relation: relation });
      expect(parsed?.viewer_relation).toBe(relation);
    }
  });

  test("a missing viewer_relation is a parse failure", () => {
    const { viewer_relation: _omitted, ...without } = settingsPayload;
    expect(parseSettings(without)).toBeNull();
  });

  test("an unknown viewer_relation value is a parse failure", () => {
    expect(parseSettings({ ...settingsPayload, viewer_relation: "owner" })).toBeNull();
  });

  test("rp_per_credit is optional: absent parses", () => {
    const { rp_per_credit: _omitted, ...without } = settingsPayload;
    expect(parseSettings(without)?.rp_per_credit).toBeUndefined();
  });

  test("a present rp_per_credit must be a positive finite number", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1000"]) {
      expect(parseSettings({ ...settingsPayload, rp_per_credit: bad })).toBeNull();
    }
    expect(parseSettings({ ...settingsPayload, rp_per_credit: 500 })?.rp_per_credit).toBe(500);
  });
});

describe("parseSettings — chain row archived", () => {
  test("a chain row with archived parses and keeps the flag", () => {
    const parsed = parseSettings({ ...settingsPayload, chain: [{ ...chainRow, archived: true }] });
    expect(parsed?.chain?.[0]?.archived).toBe(true);
  });

  test("a missing or malformed archived flag is a parse failure", () => {
    const { archived: _omitted, ...without } = chainRow;
    expect(parseSettings({ ...settingsPayload, chain: [without] })).toBeNull();
    expect(parseSettings({ ...settingsPayload, chain: [{ ...chainRow, archived: "yes" }] })).toBeNull();
  });
});

describe("parseSettings — chain row scope", () => {
  test("a chain row preserves owned and shared scopes", () => {
    for (const scope of ["owned", "shared"] as const) {
      const parsed = parseSettings({ ...settingsPayload, chain: [{ ...chainRow, scope }] });
      expect(parsed?.chain?.[0]?.scope).toBe(scope);
    }
  });

  test("a missing or invalid scope fails the parse", () => {
    const { scope: _omitted, ...without } = chainRow;
    expect(parseSettings({ ...settingsPayload, chain: [without] })).toBeNull();
    for (const bad of ["public", "private", "", null, 1, true]) {
      expect(
        parseSettings({ ...settingsPayload, chain: [{ ...chainRow, scope: bad }] }),
        String(bad),
      ).toBeNull();
    }
  });
});

describe("parseSettings — chain row effective ceiling", () => {
  test("an override, a default and none all parse", () => {
    for (const effective of [5000, null]) {
      const parsed = parseSettings({
        ...settingsPayload,
        chain: [{ ...chainRow, effective_monthly_rp: effective }],
      });
      expect(parsed?.chain?.[0]?.effective_monthly_rp).toBe(effective);
    }
  });

  test("a missing, zero or non-integer effective ceiling fails the parse", () => {
    const { effective_monthly_rp: _omitted, ...without } = chainRow;
    expect(parseSettings({ ...settingsPayload, chain: [without] })).toBeNull();
    for (const bad of [0, -1, 1.5, Number.NaN, "5000"]) {
      expect(
        parseSettings({ ...settingsPayload, chain: [{ ...chainRow, effective_monthly_rp: bad }] }),
        String(bad),
      ).toBeNull();
    }
  });
});

describe("parseBotSettings — archived", () => {
  test("a valid bot payload parses with the archived state", () => {
    expect(parseBotSettings(botPayload)?.archived).toBe(false);
    expect(parseBotSettings({ ...botPayload, archived: true })?.archived).toBe(true);
  });

  test("a missing or malformed archived flag is a parse failure", () => {
    const { archived: _omitted, ...without } = botPayload;
    expect(parseBotSettings(without)).toBeNull();
    expect(parseBotSettings({ ...botPayload, archived: 1 })).toBeNull();
  });
});

describe("parseApps — list chain rows", () => {
  const listPayload = {
    viewer: { login: "mallory", role: "member" },
    month_plan_rp: null,
    default_app: null,
    available_apps: [],
    apps: [
      {
        github_app_id: 123,
        github_name: "Morning Star",
        github_slug: "morning-star",
        github_avatar_url: null,
        status: "active",
        review_enabled: 1,
        created_by: "btspoony",
        health: { latest: null, rejected24h: 0 },
        chain: [chainRow],
      },
    ],
  };

  test("a list row whose chain entries carry archived parses", () => {
    const parsed = parseApps(listPayload);
    expect(parsed?.apps[0]?.chain?.[0]?.archived).toBe(false);
  });

  test("a chain row's month spend must be a recorded RP amount — no negative, no fraction", () => {
    for (const bad of [-1, 1.5, Number.NaN, "40"]) {
      expect(
        parseApps({ ...listPayload, apps: [{ ...listPayload.apps[0], chain: [{ ...chainRow, month_used_rp: bad }] }] }),
        `spend ${String(bad)}`,
      ).toBeNull();
    }
    // Zero is a recorded amount: the month started and nothing was spent.
    expect(
      parseApps({ ...listPayload, apps: [{ ...listPayload.apps[0], chain: [{ ...chainRow, month_used_rp: 0 }] }] }),
    ).not.toBeNull();
  });

  test("the plan ceiling's known state requires the field: absence without quota_error is a failure", () => {
    // The server omits the ceiling ONLY in the declared unknown branch. An
    // absence otherwise would read as a KNOWN unlimited plan through `?? null`,
    // so the payload fails the parse instead of lying about the plan.
    const absent = parseApps({ viewer: listPayload.viewer, apps: [], available_apps: [], default_app: null });
    expect(absent).toBeNull();
    // The declared unknown state parses and carries its flag.
    expect(parseApps({ viewer: listPayload.viewer, apps: [], available_apps: [], quota_error: true, default_app: null })?.quota_error).toBe(true);
    // `null` is the KNOWN unlimited spelling and stays valid.
    expect(
      parseApps({ viewer: listPayload.viewer, apps: [], available_apps: [], month_plan_rp: null, default_app: null }),
    ).not.toBeNull();
  });

  test("a missing or non-boolean archived in a list chain row fails the parse", () => {
    const { archived: _omitted, ...without } = chainRow;
    expect(parseApps({ ...listPayload, apps: [{ ...listPayload.apps[0], chain: [without] }] })).toBeNull();
    expect(
      parseApps({ ...listPayload, apps: [{ ...listPayload.apps[0], chain: [{ ...chainRow, archived: "yes" }] }] }),
    ).toBeNull();
  });
});

/**
 * Every App-detail face carries `viewer_relation`: the manage, untargeted,
 * blocked and blocked-many payloads below mirror the production shapes pinned
 * in `tests/spa/app-detail.test.tsx` (copied, not imported).
 */
describe("parseSettings — viewer_relation on every App-detail face", () => {
  const manageFace = {
    can_manage: true,
    can_edit_chain: false,
    official_workspace: true,
    can_configure_bot: true,
    installation: null,
    viewer_relation: "created",
    workspace_id: "ws-1",
    target_id: "rt-1",
    blocked: false,
    blocked_reason: null,
    chain: [chainRow],
    app: {
      github_app_id: 123,
      id: "app-1",
      status: "active",
      created_by: "btspoony",
      last_webhook_at: null,
      scope: "owned",
      sandbox_image_id: "omp",
      review_enabled: true,
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
      github_name: "Morning Star",
      github_slug: "morning-star",
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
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

  const untargetedFace = {
    ...manageFace,
    target_id: undefined,
    app: {
      github_app_id: manageFace.app.github_app_id,
      id: manageFace.app.id,
      status: manageFace.app.status,
      created_by: manageFace.app.created_by,
      last_webhook_at: null,
      scope: "owned",
      sandbox_image_id: "omp",
      github_visibility: "unknown",
      github_name: manageFace.app.github_name,
      github_slug: manageFace.app.github_slug,
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
      github_metadata_synced_at: null,
    },
  };

  const blockedFace = {
    can_manage: true,
    can_edit_chain: false,
    blocked: true,
    blocked_reason: "bot_not_shared",
    viewer_relation: "created",
    workspace_id: "ws-1",
    target_id: "rt-1",
    chain: [chainRow],
    app: {
      github_app_id: manageFace.app.github_app_id,
      id: manageFace.app.id,
      status: manageFace.app.status,
      created_by: manageFace.app.created_by,
      review_enabled: true,
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      scope: "owned",
      github_name: manageFace.app.github_name,
      github_slug: manageFace.app.github_slug,
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
      github_visibility: "unknown",
    },
    installation: null,
    check_gate: manageFace.check_gate,
  };

  const blockedManyFace = {
    ...blockedFace,
    target_id: null,
    targets_many: true,
    app: {
      github_app_id: manageFace.app.github_app_id,
      id: manageFace.app.id,
      status: "active",
      created_by: "btspoony",
      scope: "owned",
      github_name: null,
      github_slug: "morning-star",
      github_description: null,
      github_html_url: null,
      github_avatar_url: null,
      github_visibility: "unknown",
    },
    installation: null,
  };

  const faces = [
    ["manage", manageFace],
    ["untargeted", untargetedFace],
    ["blocked", blockedFace],
    ["blocked-many", blockedManyFace],
  ] as const;

  test("each face parses with a valid viewer_relation", () => {
    for (const [name, face] of faces) {
      const parsed = parseSettings(face);
      expect(parsed, name).not.toBeNull();
      expect(parsed?.viewer_relation, name).toBe("created");
    }
  });

  test("each face fails the parse without viewer_relation", () => {
    for (const [name, face] of faces) {
      const { viewer_relation: _omitted, ...without } = face;
      expect(parseSettings(without), name).toBeNull();
    }
  });

  test("each face fails the parse on an unknown viewer_relation value", () => {
    for (const [name, face] of faces) {
      expect(parseSettings({ ...face, viewer_relation: "owner" }), name).toBeNull();
    }
  });

  test("each face fails the parse when a chain row loses its archived flag", () => {
    const { archived: _omitted, ...without } = chainRow;
    for (const [name, face] of faces) {
      expect(parseSettings({ ...face, chain: [without] }), name).toBeNull();
    }
  });

  test("each face fails the parse when a chain row's archived flag is not a boolean", () => {
    for (const [name, face] of faces) {
      expect(parseSettings({ ...face, chain: [{ ...chainRow, archived: "yes" }] }), name).toBeNull();
    }
  });

  test("each face parses a chain row's default chain and runtime, keeping a null chain", () => {
    for (const [name, face] of faces) {
      const parsed = parseSettings({ ...face, chain: [{ ...chainRow, default_chain: null }] });
      expect(parsed, name).not.toBeNull();
      expect(parsed?.chain?.[0]?.default_chain, name).toBeNull();
      expect(parsed?.chain?.[0]?.runtime, name).toBe("omp");
    }
  });

  test("a withheld default chain and runtime parse as null (the row outlived its relation)", () => {
    for (const [name, face] of faces) {
      const parsed = parseSettings({
        ...face,
        chain: [{ ...chainRow, available: false, default_chain: null, runtime: null }],
      });
      expect(parsed, name).not.toBeNull();
      expect(parsed?.chain?.[0]?.runtime, name).toBeNull();
    }
  });

  test("each face fails the parse when a chain row's default chain or runtime is malformed", () => {
    for (const [name, face] of faces) {
      const { default_chain: _noChain, ...withoutChain } = chainRow;
      expect(parseSettings({ ...face, chain: [withoutChain] }), name).toBeNull();
      expect(
        parseSettings({ ...face, chain: [{ ...chainRow, default_chain: 7 }] }),
        name,
      ).toBeNull();
      const { runtime: _noRuntime, ...withoutRuntime } = chainRow;
      expect(parseSettings({ ...face, chain: [withoutRuntime] }), name).toBeNull();
      expect(parseSettings({ ...face, chain: [{ ...chainRow, runtime: "" }] }), name).toBeNull();
    }
  });
});

describe("formatCredits", () => {
  test("defaults to the ADR-documented rate of 1 Credit = 1,000 RP", () => {
    expect(formatCredits(1240)).toBe("1.24 Credits");
    expect(formatCredits(0)).toBe("0.00 Credits");
  });

  test("uses the profile's rate when the payload carries one", () => {
    expect(formatCredits(1240, 500)).toBe("2.48 Credits");
  });
});

/**
 * QC F4-17: every new amount field is guarded to its WIRE domain, and a
 * missing REQUIRED ceiling is not "unlimited".
 *
 * The producer's own shapes are the input: `overview.effective_ceiling` is
 * computed on every successful bot read, `rp_per_credit` is a positive whole
 * number (the admin route bounds new ones; a stored legacy row may exceed that
 * bound and still has to open), and each list row is an object.
 * A payload that slips a fraction through would render a wrong figure instead
 * of the page's error face, which is the one outcome a type guard exists to
 * prevent.
 */
describe("amount guards — the parsers apply the writer's domain", () => {
  const botsPayload = (overrides: Record<string, unknown> = {}) => ({
    workspace_id: "ws-1",
    plan_monthly_rp: 20000,
    rp_per_credit: 1000,
    shared_bot_allowed: true,
    bots: [
      {
        id: "bot-1",
        name: "Acme",
        description: null,
        workspace_id: "ws-1",
        workspace_name: "Acme",
        owned: true,
        can_manage: true,
        scope: "owned",
        multiplier: 1,
        month_used_rp: 40,
        effective_ceiling: null,
        archived: false,
      },
    ],
    ...overrides,
  });

  test("a malformed rp_per_credit fails every payload that carries one", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1000"]) {
      expect(parseUsableBots(botsPayload({ rp_per_credit: bad })), `bots ${String(bad)}`).toBeNull();
      expect(parseSettings({ ...settingsPayload, rp_per_credit: bad }), `settings ${String(bad)}`).toBeNull();
      expect(
        parseBotSettings({ ...botPayload, rp_per_credit: bad }),
        `bot ${String(bad)}`,
      ).toBeNull();
    }
    // An absent rate stays valid: that is the documented 1,000 fallback.
    const { rp_per_credit: _omitted, ...withoutRate } = botsPayload();
    expect(parseUsableBots(withoutRate)).not.toBeNull();
  });

  // The WRITE domain is bounded; the READ domain is not. A row authored before
  // the bound existed (`rp_per_credit > 0` was its only CHECK) must still open:
  // refusing it would turn the page into a load error for data nobody migrated.
  // The cost is that such a rate scales amounts towards 0.00 — stated in the
  // spec on the faces that read it, and fixed by authoring a new version.
  test("a stored rate past the write bound still parses, so a legacy row opens", () => {
    for (const stored of [RP_PER_CREDIT_MAX, 2 ** 60]) {
      expect(parseUsableBots(botsPayload({ rp_per_credit: stored }))?.rp_per_credit, `bots ${String(stored)}`).toBe(
        stored,
      );
      expect(
        parseSettings({ ...settingsPayload, rp_per_credit: stored })?.rp_per_credit,
        `settings ${String(stored)}`,
      ).toBe(stored);
      expect(
        parseBotSettings({ ...botPayload, rp_per_credit: stored })?.rp_per_credit,
        `bot ${String(stored)}`,
      ).toBe(stored);
    }
  });

  test("the usable-bots plan ceiling obeys the same absence rule", () => {
    const { plan_monthly_rp: _omitted, ...withoutPlan } = botsPayload();
    expect(parseUsableBots(withoutPlan)).toBeNull();
    expect(parseUsableBots({ ...withoutPlan, quota_error: true })?.quota_error).toBe(true);
    expect(parseUsableBots({ ...withoutPlan, plan_monthly_rp: null })).not.toBeNull();
  });

  test("a malformed plan ceiling or recorded spend fails the list parse", () => {
    for (const bad of [0, -1, 1.5, "20000"]) {
      expect(parseUsableBots(botsPayload({ plan_monthly_rp: bad })), `plan ${String(bad)}`).toBeNull();
    }
    for (const bad of [-1, 1.5, Number.NaN, "40"]) {
      expect(
        parseUsableBots(botsPayload({ bots: [{ ...botsPayload().bots[0], month_used_rp: bad }] })),
        `spend ${String(bad)}`,
      ).toBeNull();
    }
  });

  test("a non-object list row is refused, not rendered", () => {
    const { viewer } = { viewer: { login: "alice", role: "member" } };
    for (const bad of ["row", 7, null, [], undefined]) {
      expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [bad] }), String(bad)).toBeNull();
    }
    // A well-formed row beside a malformed one still fails the whole parse.
    const good = {
      github_app_id: 1,
      github_name: null,
      github_slug: null,
      github_avatar_url: null,
      status: "active",
      review_enabled: 1,
      created_by: "alice",
      health: { latest: null, rejected24h: 0 },
    };
    expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [good, 42] })).toBeNull();
    expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [good] })).not.toBeNull();
  });

  test("a list row's month block must carry a recorded spend and a price-bounded chain product", () => {
    const viewer = { login: "alice", role: "member" };
    const row = {
      github_app_id: 1,
      github_name: null,
      github_slug: null,
      github_avatar_url: null,
      status: "active",
      review_enabled: 1,
      created_by: "alice",
      health: { latest: null, rejected24h: 0 },
      month: { used_rp: 40, owned: false, multiplier: 1 },
    };
    expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [row] })).not.toBeNull();
    // The multiplier here is the CHAIN's product and the READ domain is any
    // positive finite number: a legal price edit or a sub-1 removal can lift an
    // admitted chain past the WRITE bound, and that must never fail the list.
    expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [{ ...row, month: { ...row.month, multiplier: 100 * 100 } }] })).not.toBeNull();
    expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [{ ...row, month: { ...row.month, multiplier: 10_000_000 } }] })).not.toBeNull();
    expect(
      parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [{ ...row, month: { ...row.month, multiplier: CHAIN_MULTIPLIER_MAX + 1 } }] }),
    ).not.toBeNull();
    expect(
      parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [{ ...row, month: { ...row.month, multiplier: CHAIN_MULTIPLIER_MAX } }] }),
    ).not.toBeNull();
    for (const bad of [
      { used_rp: 1.5, owned: false, multiplier: 1 },
      { used_rp: 40, owned: false, multiplier: 0 },
      { used_rp: 40, owned: false, multiplier: -1 },
      { used_rp: 40, owned: false, multiplier: Number.POSITIVE_INFINITY },
      { used_rp: 40, owned: "no", multiplier: 1 },
      "month",
    ]) {
      expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [{ ...row, month: bad }] }), JSON.stringify(bad)).toBeNull();
    }
    // `null` is the "no chain mounted" fact the dash renders.
    expect(parseApps({ viewer, month_plan_rp: null, default_app: null, available_apps: [], apps: [{ ...row, month: null }] })).not.toBeNull();
  });

  test("an overview without effective_ceiling is a failure, while explicit null is 'no ceiling'", () => {
    const overview = (patch: Record<string, unknown>) => ({
      provider_workspace: "Acme",
      month_used_rp: 40,
      plan_monthly_rp: null,
      effective_ceiling: null,
      default_chain: null,
      mounted_apps: [],
      ...patch,
    });
    expect(parseBotSettings({ ...botPayload, overview: overview({}) })).not.toBeNull();

    const { effective_ceiling: _omitted, ...withoutCeiling } = overview({});
    // A missing REQUIRED ceiling is NOT unlimited: it fails the parse.
    expect(parseBotSettings({ ...botPayload, overview: withoutCeiling })).toBeNull();
    for (const bad of [0, -1, 1.5, "3000", Number.MAX_SAFE_INTEGER + 2]) {
      expect(parseBotSettings({ ...botPayload, overview: overview({ effective_ceiling: bad }) })).toBeNull();
    }
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(parseBotSettings({ ...botPayload, overview: overview({ month_used_rp: bad }) })).toBeNull();
    }
  });

  test("the bot payload's own pricing fields stay inside the shared domains", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        parseBotSettings({ ...botPayload, app: { ...botPayload.app, multiplier: bad } }),
        `multiplier ${String(bad)}`,
      ).toBeNull();
    }
    for (const bad of [0, -1, 1.5]) {
      expect(
        parseBotSettings({ ...botPayload, app: { ...botPayload.app, monthly_rp: bad } }),
        `monthly_rp ${String(bad)}`,
      ).toBeNull();
    }
    // A STORED factor and a STORED ceiling are READ here: a value past either
    // WRITE bound must open the owner's page, not fail it.
    expect(
      parseBotSettings({ ...botPayload, app: { ...botPayload.app, multiplier: 5000 } }),
    ).not.toBeNull();
    expect(
      parseBotSettings({ ...botPayload, app: { ...botPayload.app, monthly_rp: 1_000_000_001 } }),
    ).not.toBeNull();
    // The consumer payload omits both: absence is not a malformed value.
    const app: Record<string, unknown> = { ...botPayload.app };
    delete app.multiplier;
    delete app.monthly_rp;
    expect(parseBotSettings({ ...botPayload, app })).not.toBeNull();
  });

  // The owner's per-workspace exception layer rides the same page: a legacy
  // override must not hide the row that carries its own Clear action.
  test("a legacy override row loads on the owner's bot page", () => {
    const parsed = parseBotSettings({
      ...botPayload,
      quota_overrides: [{ workspaceId: "ws-2", monthlyRp: 1_000_000_001 }],
    });
    expect(parsed?.quota_overrides).toEqual([{ workspaceId: "ws-2", monthlyRp: 1_000_000_001 }]);
    // Only what no reader can represent fails.
    expect(
      parseBotSettings({ ...botPayload, quota_overrides: [{ workspaceId: "ws-2", monthlyRp: 0 }] }),
    ).toBeNull();
  });
});

describe("insights section URL state", () => {
  test("INSIGHTS_SECTIONS and parseInsightsSection resolve valid values and fall back to trends", () => {
    expect(INSIGHTS_SECTIONS).toEqual(["trends", "quality", "usage"]);
    expect(parseInsightsSection("")).toBe("trends");
    expect(parseInsightsSection("?section=trends")).toBe("trends");
    expect(parseInsightsSection("?section=quality")).toBe("quality");
    expect(parseInsightsSection("?section=usage")).toBe("usage");
    expect(parseInsightsSection("?section=bogus")).toBe("trends");
    expect(parseInsightsSection("?window=7&section=usage&repo=acme%2Fweb")).toBe("usage");
  });

  test("parseAppDetailSearch carries section alongside window/repo and defaults invalid or absent to trends", () => {
    expect(parseAppDetailSearch("?section=quality&window=7&repo=acme%2Fweb")).toEqual({
      tab: "settings",
      window: "7",
      repo: "acme/web",
      pr: "",
      section: "quality",
    });
    expect(parseAppDetailSearch("")).toEqual({
      tab: "settings",
      window: "30",
      repo: "",
      pr: "",
      section: "trends",
    });
    expect(parseAppDetailSearch("?section=bogus&window=90")).toEqual({
      tab: "settings",
      window: "90",
      repo: "",
      pr: "",
      section: "trends",
    });
  });

  test("appDetailSearchQuery omits trends and roundtrips non-default sections with window/repo", () => {
    expect(appDetailSearchQuery({ tab: "settings", window: "7", repo: "acme/web", pr: "", section: "trends" })).toBe(
      "?window=7&repo=acme%2Fweb",
    );
    expect(appDetailSearchQuery({ tab: "settings", window: "7", repo: "acme/web", pr: "" })).toBe(
      "?window=7&repo=acme%2Fweb",
    );
    for (const section of ["quality", "usage"] as const) {
      const query = appDetailSearchQuery({
        tab: "settings",
        window: "7",
        repo: "acme/web",
        pr: "",
        section,
      });
      expect(query).toBe(`?window=7&repo=acme%2Fweb&section=${section}`);
      expect(parseAppDetailSearch(query)).toEqual({
        tab: "settings",
        window: "7",
        repo: "acme/web",
        pr: "",
        section,
      });
    }
    expect(appDetailSearchQuery({ tab: "settings", window: "30", repo: "", pr: "", section: "usage" })).toBe(
      "?section=usage",
    );
  });
});

describe("repository authorization handoff", () => {

  test("parseTargetCreate reads the authorization handoff, and refuses a malformed one", () => {
    expect(
      parseTargetCreate(
        JSON.stringify({
          authorization_required: true,
          authorize_url: "https://github.com/login/oauth/authorize?state=s",
          repo_ids: [1, 2],
        }),
      ),
    ).toEqual({
      created: [],
      duplicates: [],
      refused: [],
      unclaimedRepoIds: [],
      authorization: {
        authorizeUrl: "https://github.com/login/oauth/authorize?state=s",
        repoIds: [1, 2],
      },
      error: null,
      refusal: false,
    });
    expect(
      parseTargetCreate(JSON.stringify({ authorization_required: true, authorize_url: "", repo_ids: [1] })),
    ).toBeNull();
    expect(
      parseTargetCreate(JSON.stringify({ authorization_required: true, authorize_url: "x", repo_ids: ["1"] })),
    ).toBeNull();
    expect(parseTargetCreate(JSON.stringify({ authorization_required: "yes" }))).toBeNull();
  });

  test("the navigation guard accepts only GitHub's authorization endpoint under this workspace's base", () => {
    const base = "/dashboard/acme";
    expect(
      authorizationRedirectHref(base, "https://github.com/login/oauth/authorize?client_id=x&state=s"),
    ).toBe("https://github.com/login/oauth/authorize?client_id=x&state=s");
    for (const [workspaceBase, url] of [
      [base, "https://evil.example/login/oauth/authorize?state=s"],
      [base, "https://github.com/other/path?state=s"],
      [base, "https://github.com/login/oauth/authorize"],
      [base, "javascript:alert(1)"],
      ["https://evil.example/dashboard/acme", "https://github.com/login/oauth/authorize?state=s"],
      ["/dashboard", "https://github.com/login/oauth/authorize?state=s"],
    ] as const) {
      expect(authorizationRedirectHref(workspaceBase, url), `${workspaceBase} ${url}`).toBeNull();
    }
  });
});

describe("onboarding optional payload fields on existing faces", () => {
  const reviewEstimates = {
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
  const sharedEligibility = {
    allowed: false,
    reason: "disabled_by_platform",
    minGithubAgeDays: 30,
    currentAccountAgeDays: null,
    remainingDays: null,
  } as const;
  const usableBot = {
    id: "bot-1",
    name: "Shared Reviewer",
    description: null,
    workspace_id: "ws-other",
    workspace_name: "Platform",
    owned: false,
    can_manage: false,
    scope: "shared" as const,
    multiplier: 1,
    month_used_rp: 10,
    effective_ceiling: null,
    archived: false,
  };
  const usableBotsBase: UsableBotsPayload = {
    workspace_id: "ws-1",
    plan_monthly_rp: 2000,
    shared_bot_allowed: false,
    bots: [usableBot],
  };
  const setupBot = {
    id: "bot-1",
    name: "Shared Reviewer",
    description: null,
    owned: false,
    can_manage: false,
    readiness: { ready: true as const, reason: null },
  };
  const setupBase: AppInstallationSetupPayload = {
    app: {
      id: "app-1",
      github_app_id: 1234,
      name: "Demo App",
      slug: "demo",
      avatar_url: null,
      description: null,
      owner_workspace_name: null,
      owned: false,
      is_platform: true,
      installation: { state: "pending", next_step: "bots", confirmed: false, ready_bot_count: 0 },
    },
    can_manage: true,
    connect_available: true,
    legacy_bind_available: false,
    shared_bot_allowed: false,
    selected_bot_ids: [],
    bots: [setupBot],
    retained_bots: [],
  };
  const usageBase: ReviewUsage = {
    month: "2026-12",
    sharedReviews: 3,
    ownReviews: 1,
    sharedBot: "not-in-plan",
    plan: { id: "free", name: "Free" },
    usageBreakdown: { sharedCreditsMicros: 100_000, ownCreditsMicros: 20_000 },
    quota: null,
  };
  const billingBase = {
    plan: { id: "free", name: "Free" },
    subscription: {
      status: "active" as const,
      paymentStatus: "current" as const,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      graceUntil: null,
    },
    credits: { balanceMicros: 1_000_000, reservedMicros: 0, includedRemainingMicros: 1_000_000 },
    lots: [],
    ledger: [],
  };

  test("absence of new fields preserves existing parse outputs without adding keys", () => {
    const bots = parseUsableBots(usableBotsBase);
    expect(bots).toEqual(usableBotsBase);
    expect(bots && "review_estimates" in bots).toBe(false);
    expect(bots && "shared_bot_eligibility" in bots).toBe(false);

    const setup = parseAppInstallationSetup(setupBase);
    expect(setup).toEqual(setupBase);

    const usage = parseReviewUsage(usageBase);
    expect(usage).toEqual(usageBase);
    expect(usage && "review_estimates" in usage).toBe(false);

    const billing = parseBillingRead(billingBase);
    expect(billing).not.toBeNull();
    expect(billing && "review_estimates" in billing).toBe(false);
  });

  test("parseUsableBots validates and preserves per-row eligible/standardCostMicros and top-level estimates/eligibility", () => {
    const extended = {
      ...usableBotsBase,
      review_estimates: reviewEstimates,
      shared_bot_eligibility: sharedEligibility,
      bots: [{ ...usableBot, eligible: false, standardCostMicros: 100_000 }],
    };
    const parsed = parseUsableBots(extended);
    expect(parsed).toEqual(extended);

    const nullEstimates = { ...extended, review_estimates: null, bots: [{ ...usableBot, standardCostMicros: null }] };
    expect(parseUsableBots(nullEstimates)).toEqual(nullEstimates);

    expect(parseUsableBots({ ...extended, bots: [{ ...extended.bots[0], eligible: "yes" }] })).toBeNull();
    expect(parseUsableBots({ ...extended, bots: [{ ...extended.bots[0], standardCostMicros: -5 }] })).toBeNull();
    expect(parseUsableBots({ ...extended, review_estimates: { ...reviewEstimates, byokRateBps: -1 } })).toBeNull();
    expect(
      parseUsableBots({
        ...extended,
        review_estimates: { ...reviewEstimates, shared: { ...reviewEstimates.shared, standard: { ...reviewEstimates.shared.standard, rp: 1 } } },
      }),
    ).toBeNull();
    expect(parseUsableBots({ ...extended, shared_bot_eligibility: { ...sharedEligibility, reason: "bad" } })).toBeNull();
  });

  test("parseAppInstallationSetup accepts a shared Bot whose owner has not finished configuring it", () => {
    const shared = {
      id: "shared-unconfigured",
      name: "Shared Reviewer",
      description: null,
      owned: false,
      can_manage: false,
      readiness: { ready: false as const, reason: "shared_unconfigured" as const },
    };
    const payload = { ...setupBase, bots: [shared] };
    expect(parseAppInstallationSetup(payload)).toEqual(payload);
    expect(parseAppInstallationSetup({
      ...setupBase,
      bots: [{ ...shared, readiness: { ready: true, reason: null } }],
    })).not.toBeNull();
    expect(parseAppInstallationSetup({
      ...setupBase,
      bots: [{ ...shared, readiness: { ready: false, reason: "model_chain_missing" } }],
    })).toBeNull();
  });

  test("parseAppInstallationSetup validates and preserves row eligible and top-level estimates/eligibility", () => {
    const extended = {
      ...setupBase,
      review_estimates: reviewEstimates,
      shared_bot_eligibility: sharedEligibility,
      bots: [{ ...setupBot, eligible: false }],
    };
    expect(parseAppInstallationSetup(extended)).toEqual(extended);
    expect(parseAppInstallationSetup({ ...extended, review_estimates: null })).toEqual({ ...extended, review_estimates: null });
    expect(parseAppInstallationSetup({ ...extended, bots: [{ ...extended.bots[0], eligible: 1 }] })).toBeNull();
    expect(parseAppInstallationSetup({ ...extended, review_estimates: { bad: true } })).toBeNull();
    expect(parseAppInstallationSetup({ ...extended, shared_bot_eligibility: null })).toBeNull();
  });

  test("parseAppInstallationSetup accepts absent, null, or non-negative integer spendable_credit_micros and rejects malformed values", () => {
    expect(parseAppInstallationSetup(setupBase)?.spendable_credit_micros).toBeUndefined();
    expect(parseAppInstallationSetup({ ...setupBase, spendable_credit_micros: null })?.spendable_credit_micros).toBeNull();
    expect(parseAppInstallationSetup({ ...setupBase, spendable_credit_micros: 0 })?.spendable_credit_micros).toBe(0);
    expect(
      parseAppInstallationSetup({ ...setupBase, spendable_credit_micros: 10_000_000 })?.spendable_credit_micros,
    ).toBe(10_000_000);
    for (const bad of ["10000000", 10.5, -1, Number.NaN, true, {}]) {
      expect(parseAppInstallationSetup({ ...setupBase, spendable_credit_micros: bad })).toBeNull();
    }
  });

  test("parseReviewUsage validates and preserves review_estimates and shared_bot_eligibility", () => {
    const extended = { ...usageBase, review_estimates: reviewEstimates, shared_bot_eligibility: sharedEligibility };
    expect(parseReviewUsage(extended)).toEqual(extended);
    expect(parseReviewUsage({ ...extended, review_estimates: null })).toEqual({ ...extended, review_estimates: null });
    expect(parseReviewUsage({ ...extended, review_estimates: { ...reviewEstimates, extra: { base_rp: 1 } } })).toBeNull();
    expect(parseReviewUsage({ ...extended, shared_bot_eligibility: { allowed: true } })).toBeNull();
  });

  test("parseBillingRead validates and preserves review_estimates", () => {
    const expected: BillingRead = {
      ...billingBase,
      billingConfigured: true,
      pendingFreeGrant: null,
      lowBalanceWarningPercent: null,
      review_estimates: reviewEstimates,
    };
    expect(parseBillingRead({ ...billingBase, review_estimates: reviewEstimates })).toEqual(expected);
    expect(parseBillingRead({ ...billingBase, review_estimates: null })?.review_estimates).toBeNull();
    expect(parseBillingRead({ ...billingBase, review_estimates: { byokRateBps: 800 } })).toBeNull();
  });
});
