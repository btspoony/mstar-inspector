import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import {
  appDetailFace,
  parseAppDetailFrom,
  type AppChainEntry,
  type SettingsBlockedPayload,
  type SettingsManagePayload,
  type SettingsPayload,
  type SettingsReadOnlyPayload,
} from "../../src/spa/pages/data";
import { AppDetailPage, AppDetailView, InstalledAppFace, InstalledChainSection } from "../../src/spa/pages/AppDetailPage";
import { AppInstallationsSection } from "../../src/spa/pages/SettingsPage";
import { apiBase } from "../../src/spa/workspace-base";
import { installDom, withMarkup } from "./dom";

const WORKSPACE_ID = "ws_0123456789abcdefghijkl";

const IDENTITY_APP = {
  github_slug: "woods-inspector",
  id: "app-demo",
  github_app_id: 4803300,
  status: "active",
  review_enabled: true,
  created_by: "btspoony",
  created_at: "2026-01-01 00:00:00",
  github_name: "Wood's Inspector",
  github_description: null,
  github_html_url: "https://github.com/apps/woods-inspector",
  github_avatar_url: null,
  github_metadata_synced_at: "2026-01-01 00:00:00",
};

/** One chain row with the fields the installed face renders; callers override the ones under test. */
function chainRow(overrides: Partial<AppChainEntry> & { position: number; bot_id: string }): AppChainEntry {
  return {
    name: overrides.bot_id,
    description: null,
    provider_workspace: "Wood",
    owned: true,
    available: true,
    scope: "owned",
    multiplier: 1,
    month_used_rp: 0,
    effective_monthly_rp: null,
    archived: false,
    default_chain: null,
    runtime: "omp",
    ...overrides,
  };
}

/**
 * The prototype's three-row chain at the 500 RP/Credit fixture rate: the band
 * totals ALL THREE rows (620 + 45 + 5 = 670 RP → 1.34 Credits) — an archived
 * row's recorded spend is still spend this month; the first row alone reads
 * 1.24 Credits.
 */
const CHAIN: AppChainEntry[] = [
  chainRow({
    position: 1,
    bot_id: "bot-studio",
    name: "Studio Reviewer",
    description: "Default review bot: DeepSeek first, Flash fallback.",
    month_used_rp: 620,
    default_chain: "deepseek/deepseek-chat, anthropic/claude-sonnet",
    runtime: "omp",
  }),
  chainRow({
    position: 2,
    bot_id: "bot-docs",
    name: "Docs Scanner",
    provider_workspace: "platform",
    owned: false,
    scope: "shared",
    multiplier: 4,
    month_used_rp: 45,
    effective_monthly_rp: 1000,
    default_chain: "openai/gpt-5-mini",
    runtime: "omp-1.4",
  }),
  chainRow({
    position: 3,
    bot_id: "bot-sec",
    name: "Security Scanner",
    provider_workspace: "platform",
    owned: false,
    scope: "shared",
    multiplier: 2,
    month_used_rp: 5,
    archived: true,
  }),
];

const INSTALLATIONS = [
  { installation_id: 88123456, account_login: "btspoony", seen_at: "2026-11-27 08:14" },
];

/** The manager installed face: this workspace administers the mount it did not create. */
function managerPayload(): SettingsManagePayload {
  return {
    can_manage: true,
    can_edit_chain: true,
    viewer_relation: "installed",
    rp_per_credit: 500,
    official_workspace: true,
    can_configure_bot: true,
    installation: { id: 88123456, account_login: "btspoony", removed: false },
    blocked: false,
    blocked_reason: null,
    workspace_id: WORKSPACE_ID,
    target_id: "rt-1",
    app: {
      ...IDENTITY_APP,
      last_webhook_at: null,
      scope: "shared",
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
    },
    check_gate: null,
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
    installations: INSTALLATIONS,
    chain: CHAIN,
  };
}

/** The member installed face: the read-only payload serves the chain and its own installation roster. */
function memberPayload(): SettingsReadOnlyPayload {
  return {
    can_manage: false,
    can_edit_chain: false,
    viewer_relation: "installed",
    rp_per_credit: 500,
    workspace_id: WORKSPACE_ID,
    blocked: false,
    blocked_reason: null,
    app: IDENTITY_APP,
    installations: INSTALLATIONS,
    chain: CHAIN,
  };
}

/** The Blocked manager: the bot this target runs on is no longer shared with this workspace. */
function blockedManagerPayload(): SettingsBlockedPayload {
  return {
    can_manage: true,
    can_edit_chain: false,
    blocked: true,
    blocked_reason: "bot_not_shared",
    viewer_relation: "installed",
    rp_per_credit: 500,
    workspace_id: WORKSPACE_ID,
    target_id: "rt-1",
    installation: null,
    app: {
      ...IDENTITY_APP,
      scope: "owned",
      review_enabled: true,
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
    },
    check_gate: null,
    installations: INSTALLATIONS,
    chain: CHAIN,
  };
}

/** The Blocked member: same state, no control anywhere. */
function blockedMemberPayload(): SettingsReadOnlyPayload {
  return {
    can_manage: false,
    can_edit_chain: false,
    viewer_relation: "installed",
    rp_per_credit: 500,
    workspace_id: WORKSPACE_ID,
    blocked: true,
    blocked_reason: "bot_not_shared",
    app: { ...IDENTITY_APP, created_at: "2026-01-01 00:00:00" },
    installations: INSTALLATIONS,
    chain: CHAIN,
  };
}

const SEARCH = { tab: "settings" as const, window: "30" as const, repo: "", pr: "" };
const MOUNTABLE = [{ id: "bot-extra", name: "Extra Bot", provider: "Acme" }];

function renderFace(
  payload: SettingsPayload,
  from: "installed" | "created" | null = null,
  usableBots: Array<{ id: string; name: string; provider: string }> = MOUNTABLE,
): string {
  return renderToStaticMarkup(
    createElement(AppDetailView, {
      locale: "en",
      appId: "app-demo",
      payload,
      notice: null,
      search: SEARCH,
      from,
      usableBots,
      onReload: async () => true,
      onSearch: () => {},
    }),
  );
}

describe("face selection — the served relation is the authority", () => {
  test("parseAppDetailFrom accepts only the two valid values", () => {
    expect(parseAppDetailFrom("?from=installed")).toBe("installed");
    expect(parseAppDetailFrom("?from=created")).toBe("created");
    expect(parseAppDetailFrom("?from=bogus")).toBeNull();
    expect(parseAppDetailFrom("")).toBeNull();
  });

  test("from picks a face only when BOTH relations hold", () => {
    expect(appDetailFace("both", null)).toBe("creator");
    expect(appDetailFace("both", "installed")).toBe("installed");
    expect(appDetailFace("both", "created")).toBe("creator");
    expect(appDetailFace("installed", null)).toBe("installed");
    expect(appDetailFace("created", null)).toBe("creator");
    expect(appDetailFace("installed", "created")).toBe("installed");
    expect(appDetailFace("created", "installed")).toBe("creator");
  });

  /**
   * The wayfinding param is not an authorization: an admitted installer who
   * opens `?from=created` must NOT receive the creator face (tabs, share,
   * credentials, enable/delete), and an owner who opens `?from=installed` must
   * not be downgraded into the consumer mount.
   */
  test("installed-only + from=created still renders the installed face", async () => {
    const html = renderFace(managerPayload(), "created");
    await withMarkup(html, (container) => {
      expect(container.querySelector('[data-slot="tabs"]')).toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).not.toBeNull();
      // The creator-only controls are absent, not merely disabled.
      expect(container.querySelector('[data-slot="app-share"]')).toBeNull();
    });
    expect(html).not.toContain("Credentials");
    expect(html).not.toContain("Share this app");
    expect(html).not.toContain("Delete");
    expect(html).not.toContain("24h");
  });

  test("created-only + from=installed still renders the creator face", async () => {
    const payload: SettingsManagePayload = {
      ...managerPayload(),
      viewer_relation: "created",
      installation: null,
      };
    const html = renderFace(payload, "installed");
    await withMarkup(html, (container) => {
      expect(container.querySelector('[data-slot="tabs"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).toBeNull();
    });
    expect(html).toContain(t("en", "appDetail.credentialsTitle"));
    expect(html).toContain(t("en", "appDetail.credentialsPrivateKey"));
    // The share block marks the creator face; since this fixture is shared,
    // its toggle offers the stop-sharing action.
    expect(html).toContain(t("en", "apps.shareAppStop"));
  });
});

describe("installed face — manager", () => {
  const markup = renderFace(managerPayload());

  test("no tab bar, no credentials, no share, no delete, no 24h refusal metric", async () => {
    expect(markup).not.toContain("Credentials");
    expect(markup).not.toContain("Share this app");
    expect(markup).not.toContain("Delete");
    expect(markup).not.toContain("24h");
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="tabs"]')).toBeNull();
      expect(container.querySelector('[data-slot="tabs-list"]')).toBeNull();
    });
  });

  test("the read-only identity header names the App, its creator and its GitHub App ID once", () => {
    expect(markup).toContain("Wood&#x27;s Inspector");
    expect(markup).toContain("by btspoony");
    expect(markup.match(/GitHub App ID/g)).toHaveLength(1);
    expect(markup).toContain("4803300");
  });

  test("the metric band is the mounted-bot count and this month's spend — no installation count", async () => {
    const keys = await withMarkup(markup, (container) =>
      [...container.querySelectorAll('[data-slot="metric-key"]')].map((node) => node.textContent),
    );
    // The payload's one installation belongs to THIS workspace, but the count
    // it fed totalled every workspace's installs — another face's fact.
    expect(keys).toEqual([
      t("en", "appDetail.installed.metricMounted"),
      t("en", "appDetail.installed.metricSpend"),
    ]);
    expect(markup).toContain("Mounted bots");
    expect(markup).toContain("Used this month");
    // The word belongs to the roster section below, not to the metric band.
    expect(markup).toContain('data-slot="installed-roster"');
    // 620 + 45 + 5 RP at 500 RP/Credit: the archived row's past spend is still
    // this month's spend (archiving stops selection, not accounting).
    expect(markup).toContain("1.34 Credits");
    // The band states the number only — no ceiling pair, no unlimited suffix.
    expect(markup).not.toContain("1.34 Credits /");
    expect(markup).not.toContain("1.34 Credits ·");
  });








  test("the owner installations section renders the workspace association beside the installation", () => {
    const html = renderToStaticMarkup(
      createElement(AppInstallationsSection, {
        locale: "en",
        installations: [
          {
            installation_id: 7001,
            account_login: "consumer-org",
            seen_at: "2026-01-01T00:00:00.000Z",
            installed_workspaces: "Consumer, Default",
          },
        ],
      }),
    );
    expect(html).toContain(t("en", "settings.installationsWorkspaces"));
    expect(html).toContain("Consumer, Default");
    expect(html).toContain("consumer-org");
  });

  test("the consumer roster renders this workspace's own installation account and id", () => {
    expect(markup).toContain('data-slot="installed-roster"');
    expect(markup).toContain("btspoony");
    expect(markup).toContain("88123456");
    // No other workspace's association fact is served to a consumer.
    expect(markup).not.toContain("installed_workspaces");
  });

  test("a manager WITHOUT the install row (target-only) reads the rows with the controls absent", async () => {
    // `can_manage` alone is not the chain authority: the server answers
    // can_edit_chain false when there is no install row, because the chain
    // write would 404 `not_installer`. The face offers nothing it cannot write.
    const targetOnly = renderFace({
      ...managerPayload(),
      can_edit_chain: false,
      installation: null,
    });
    await withMarkup(targetOnly, (container) => {
      expect(container.querySelector('[data-slot="installed-chain"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="app-chain-add"]')).toBeNull();
      expect(container.querySelector('[aria-label="Move Studio Reviewer earlier"]')).toBeNull();
      expect(container.querySelector('[aria-label="Remove Security Scanner from the chain"]')).toBeNull();
      // The rows themselves still read.
      expect(container.textContent).toContain("Studio Reviewer");
    });
  });

  test("the chain has ONE control surface: a primary 添加机器人 Button in the section header, reorder/remove controls on the rows", async () => {
    await withMarkup(markup, (container) => {
      const section = container.querySelector('[data-slot="installed-chain"]');
      expect(section).not.toBeNull();
      // The add affordance is a plain primary Button, not a details/summary
      // disclosure; its right-edge position is measured in the visual capture.
      const header = section!.firstElementChild!;
      expect(header.querySelector("summary")).toBeNull();
      const add = header.querySelector('[data-slot="app-chain-add"]');
      expect(add?.tagName).toBe("BUTTON");
      expect(add?.textContent).toBe(t("en", "appDetail.installed.addBot"));
      expect(container.querySelectorAll('[data-slot="app-chain-add"]')).toHaveLength(1);
      // The accessible controls, counted: exactly one move/remove affordance
      // per bot per action — any duplicated reorder surface would double them.
      const controls = (verb: string) =>
        [...section!.querySelectorAll("button[aria-label]")].filter((button) =>
          button.getAttribute("aria-label")?.startsWith(verb),
        );
      expect(controls("Move ")).toHaveLength(6);
      expect(controls("Remove ")).toHaveLength(3);
      expect(container.querySelector('[aria-label="Move Studio Reviewer earlier"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="Move Docs Scanner later"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="Remove Security Scanner from the chain"]')).not.toBeNull();
    });
  });

  test("chain sits in a .pn card, uses Lucide reorder icons and destructive remove, and soft badges", async () => {
    await withMarkup(markup, (container) => {
      const section = container.querySelector('[data-slot="installed-chain"]');
      expect(section?.getAttribute("class")).toContain("bg-(--surface-card)");
      expect(section?.getAttribute("class")).toContain("border-(--border-subtle)");
      expect(section?.textContent).not.toMatch(/[↑↓✕]/);
      const moveUp = container.querySelector('[aria-label="Move Studio Reviewer earlier"]');
      expect(moveUp?.querySelector("svg.lucide-arrow-up")).not.toBeNull();
      const moveDown = container.querySelector('[aria-label="Move Docs Scanner later"]');
      expect(moveDown?.querySelector("svg.lucide-arrow-down")).not.toBeNull();
      const remove = container.querySelector('[aria-label="Remove Security Scanner from the chain"]');
      expect(remove?.querySelector("svg.lucide-x")).not.toBeNull();
      expect(remove?.getAttribute("class")).toContain("bg-(--button-danger-bg)");
      const badges = [...container.querySelectorAll('[data-slot="status-badge"]')];
      expect(badges.length).toBeGreaterThan(0);
      for (const badge of badges) {
        expect(badge.getAttribute("data-strength")).toBe("soft");
      }
    });
  });

  test("each row links the bot, states its Credits through the payload rate, and marks the archived row", async () => {
    expect(markup).toContain(t("en", "credits.usedThisMonthColumn"));
    expect(markup).not.toMatch(/\bRP\b/);
    await withMarkup(markup, (container) => {
      const link = container.querySelector('a[href$="/bots/bot-studio"]');
      expect(link?.textContent).toBe("Studio Reviewer");
      // The mount identity is name in the summary, description and the muted
      // internal id in the row's own disclosure.
      const row = Array.from(container.querySelectorAll('[data-slot="installed-chain"] li')).find((tr) =>
        tr.textContent?.includes("Studio Reviewer"),
      );
      expect(row?.textContent).toContain("bot-studio");
      expect(row?.textContent).toContain("Default review bot: DeepSeek first, Flash fallback.");
      const spendCell = row?.querySelector("summary .tabular-nums");
      const srOnly = spendCell?.querySelector(".sr-only")?.textContent ?? "";
      expect((spendCell?.textContent ?? "").split(srOnly).join("")).toBe("1.24");
      expect(srOnly.trim()).toBe(t("en", "credits.unit"));
    });
    expect(markup).toContain("Archived — skipped");
  });

  // Finding E: the workspace that MOUNTS the bot — not its owner — must see the
  // retirement in its own chain. The owner archives in another workspace; this
  // workspace's read is the same row with `archived: true`, and a plain member
  // reads it too (the chain is served to every member).
  test("a mounting workspace sees 已归档 in its chain, member and manager alike", () => {
    const retired = [
      chainRow({ position: 1, bot_id: "bot-live", name: "Live", month_used_rp: 10 }),
      chainRow({ position: 2, bot_id: "bot-retired", name: "Retired", owned: false, available: false, archived: true }),
    ];
    for (const locale of ["en", "zh_CN"] as const) {
      const label = t(locale, "appDetail.installed.archivedSkipped");
      for (const payload of [
        { ...memberPayload(), chain: retired },
        { ...managerPayload(), chain: retired },
      ]) {
        const html = renderToStaticMarkup(
          createElement(InstalledChainSection, {
            locale,
            appId: "app-demo",
            chain: payload.chain,
            // A member gets the same rows with every control absent.
            canEditChain: "can_edit_chain" in payload ? payload.can_edit_chain : false,
            usableBots: [],
            rpPerCredit: 500,
            onReordered: async () => true,
          }),
        );
        expect(html).toContain("Retired");
        expect(html).toContain(label);
        // The live row stays unmarked: the badge is the retired row's own fact.
        expect(html.split(label).length - 1).toBe(1);
      }
    }
    expect(t("zh_CN", "appDetail.installed.archivedSkipped")).toContain("已归档");
  });

  test("each row states its default model chain without the hidden runtime harness", async () => {
    expect(markup).toContain("Default chain");
    expect(markup).not.toContain("Runtime harness");
    expect(markup).toContain("deepseek/deepseek-chat, anthropic/claude-sonnet");
    expect(markup).toContain("openai/gpt-5-mini");
    expect(markup).not.toContain("omp-1.4");
    // A bot with no default chain configured reads the dash, not a blank cell.
    await withMarkup(markup, (container) => {
      const row = Array.from(container.querySelectorAll('[data-slot="installed-chain"] li')).find((tr) =>
        tr.textContent?.includes("Security Scanner"),
      );
      expect(row?.textContent).toContain("—");
    });
  });

  test("each summary row states the spend alone; the ceiling rides its disclosure", async () => {
    expect(markup).toContain(t("en", "credits.usedThisMonthColumn"));
    expect(markup).toContain(t("en", "apps.chain.detailCeiling"));
    expect(markup).not.toMatch(/\bRP\b/);
    await withMarkup(markup, (container) => {
      const rowFor = (name: string) =>
        Array.from(container.querySelectorAll('[data-slot="installed-chain"] li')).find((row) =>
          row.textContent?.includes(name),
        );
      // Row 1 is this workspace's own bot: the summary is the bare figure with
      // its screen-reader unit, never a suffix.
      const studio = rowFor("Studio Reviewer");
      expect(studio?.querySelector("summary .tabular-nums")?.textContent).toBe(
        `1.24 ${t("en", "credits.unit")}`,
      );
      expect(studio?.querySelector("summary .tabular-nums")?.textContent).not.toContain(
        t("en", "credits.unboundedOwn"),
      );
      // Row 2 is shared with a 1,000 RP cap: the cap is its disclosure's fact,
      // pure under the unit-headed label.
      const docs = rowFor("Docs Scanner");
      expect(docs?.querySelector("summary .tabular-nums")?.textContent).toBe(
        `0.09 ${t("en", "credits.unit")}`,
      );
      const docsCeilingLabel = [...(docs?.querySelectorAll("dl dt") ?? [])].at(-1);
      expect(docsCeilingLabel?.textContent).toBe(t("en", "apps.chain.detailCeiling"));
      expect(docsCeilingLabel?.textContent).toContain("(Credits)");
      expect(docsCeilingLabel?.nextElementSibling?.textContent).toBe("2.00");
      // Row 3 is shared with no cap of its own.
      const security = rowFor("Security Scanner");
      expect(security?.querySelector("summary .tabular-nums")?.textContent).toBe(
        `0.01 ${t("en", "credits.unit")}`,
      );
      expect(security?.textContent).toContain(t("en", "credits.unbounded"));
    });
  });

  /**
   * The relay enforces the VIEWER's workspace ceiling: its
   * `bot_quota_overrides` row when one exists, else the bot's default
   * (`readBotCeiling`). The disclosure must state that number, not
   * `monthly_rp`. Fixture rate: 500 RP/Credit.
   */
  const spendAndCeiling = (
    rows: AppChainEntry[],
  ): Promise<{
    spend: string;
    spendUnit: string;
    header: string;
    ceilingLabel: string;
    ceiling: string;
  }> =>
    withMarkup(renderFace({ ...managerPayload(), chain: rows }), (container) => {
      const row = container.querySelector('[data-slot="installed-chain"] li')!;
      const spendCell = row.querySelector("summary .tabular-nums");
      const srOnly = spendCell?.querySelector(".sr-only")?.textContent ?? "";
      const detail = [...row.querySelectorAll("dl dd")].map((node) => node.textContent ?? "");
      const labels = [...row.querySelectorAll("dl dt")].map((node) => node.textContent ?? "");
      return {
        spend: (spendCell?.textContent ?? "").split(srOnly).join(""),
        spendUnit: srOnly.trim(),
        header: container.querySelector('[data-slot="installed-chain-header"]')?.textContent ?? "",
        ceilingLabel: labels.at(-1) ?? "",
        ceiling: detail.at(-1) ?? "",
      };
    });

  test("an override replaces the bot's default in the disclosure", async () => {
    const row = await spendAndCeiling([
      chainRow({
        position: 1,
        bot_id: "bot-overridden",
        name: "Overridden",
        owned: false,
        month_used_rp: 45,
        effective_monthly_rp: 5000,
      }),
    ]);
    // 45 RP used in the summary; the 5,000 RP override — never the 1,000 default.
    expect(row.header).toContain(t("en", "credits.usedThisMonthColumn"));
    expect(row.spend).toBe("0.09");
    expect(row.spendUnit).toBe(t("en", "credits.unit"));
    expect(row.ceilingLabel).toBe(t("en", "apps.chain.detailCeiling"));
    expect(row.ceilingLabel).toContain("(Credits)");
    expect(row.ceiling).toBe("10.00");
  });

  test("an override applies even when the bot itself has no default", async () => {
    const row = await spendAndCeiling([
      chainRow({
        position: 1,
        bot_id: "bot-override-only",
        name: "Override only",
        owned: false,
        month_used_rp: 45,
        effective_monthly_rp: 5000,
      }),
    ]);
    expect(row.header).toContain(t("en", "credits.usedThisMonthColumn"));
    expect(row.spend).toBe("0.09");
    expect(row.spendUnit).toBe(t("en", "credits.unit"));
    expect(row.ceilingLabel).toContain("(Credits)");
    expect(row.ceiling).toBe("10.00");
  });

  test("no override and no default reads as no ceiling", async () => {
    const row = await spendAndCeiling([
      chainRow({
        position: 1,
        bot_id: "bot-uncapped",
        name: "Uncapped",
        owned: false,
        month_used_rp: 45,
        effective_monthly_rp: null,
      }),
    ]);
    expect(row.spend).toBe("0.09");
    expect(row.spendUnit).toBe(t("en", "credits.unit"));
    expect(row.ceilingLabel).toContain("(Credits)");
    expect(row.ceiling).toBe(t("en", "credits.unbounded"));
  });

  test("an unavailable shared bot reads no ceiling, never own-bot wording", async () => {
    const row = await spendAndCeiling([
      chainRow({
        position: 1,
        bot_id: "bot-withdrawn",
        name: "Withdrawn",
        owned: false,
        available: false,
        month_used_rp: 45,
        effective_monthly_rp: null,
      }),
    ]);
    expect(row.spend).toBe("0.09");
    expect(row.spendUnit).toBe(t("en", "credits.unit"));
    expect(row.ceilingLabel).toContain("(Credits)");
    expect(row.ceiling).toBe(t("en", "credits.unbounded"));
    expect(row.ceiling).not.toBe(t("en", "credits.unboundedOwn"));
  });

  test("the App name is stated once, and the install entry survives that", async () => {
    await withMarkup(markup, (container) => {
      const header = container.querySelector('[data-slot="page-header"] h1');
      expect(header?.textContent).toBe("Wood's Inspector");
      // The install block keeps its bind state but not a second identity row.
      const section = container.querySelector('[data-slot="flow-section"]')!;
      expect(section.textContent).toContain("Bound installation account: btspoony");
      expect(section.querySelector("p.font-semibold")).toBeNull();
      // The install entry is NOT part of the identity row: an unblocked
      // manager still opens GitHub's install page from this block.
      expect(section.querySelector('a[href*="installations/new"]')).not.toBeNull();
    });
  });

  test("an unblocked manager with nothing bound still has the install entry", async () => {
    const unbound = renderFace({ ...managerPayload(), installation: null });
    await withMarkup(unbound, (container) => {
      const section = container.querySelector('[data-slot="flow-section"]')!;
      expect(section.querySelector('a[href*="installations/new"]')).not.toBeNull();
      expect(section.querySelector("p.font-semibold")).toBeNull();
    });
  });
});

describe("installed face — member", () => {
  const markup = renderFace(memberPayload());

  test("same rows, no controls present (absent, not disabled), no tab bar", async () => {
    expect(markup).toContain("Studio Reviewer");
    expect(markup).toContain("Security Scanner");
    expect(markup).toContain("Archived — skipped");
    expect(markup).toContain(t("en", "credits.usedThisMonthColumn"));
    await withMarkup(markup, (container) => {
      const studio = Array.from(container.querySelectorAll('[data-slot="installed-chain"] summary')).find(
        (summary) => summary.textContent?.includes("Studio Reviewer"),
      );
      expect(studio?.querySelector(".tabular-nums")?.textContent).toBe(
        `1.24 ${t("en", "credits.unit")}`,
      );
      expect(container.querySelector('[data-slot="tabs-list"]')).toBeNull();
      expect(container.querySelector('[aria-label^="Move "]')).toBeNull();
      expect(container.querySelector('[aria-label^="Remove "]')).toBeNull();
      expect(container.querySelector('[data-slot="app-chain-add"]')).toBeNull();
    });
  });

  test("the member reads the same chain rows and no installation roster", async () => {
    expect(markup).toContain("Studio Reviewer");
    await withMarkup(markup, (container) => {
      expect(container.querySelector("table")).toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).not.toBeNull();
    });
  });

  test("an empty chain with mountable bots available still gives the member no add affordance", async () => {
    const empty = renderFace({ ...memberPayload(), chain: [] });
    await withMarkup(empty, (container) => {
      expect(container.querySelector('[data-slot="app-chain-add"]')).toBeNull();
    });
  });
});

describe("installed face — the from param only chooses between two faces", () => {
  test("a both-relation App opened with from=installed renders the mount (no tab bar)", async () => {
    const markup = renderFace({ ...managerPayload(), viewer_relation: "both" }, "installed");
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="tabs-list"]')).toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).not.toBeNull();
    });
  });

  test("a both-relation App opened with from=created renders the creator face (tab bar)", async () => {
    const markup = renderFace({ ...managerPayload(), viewer_relation: "both" }, "created");
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="tabs-list"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).toBeNull();
    });
  });

  test("a both-relation App opened with no from renders the creator face (tab bar)", async () => {
    const markup = renderFace({ ...managerPayload(), viewer_relation: "both" });
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="tabs-list"]')).not.toBeNull();
    });
  });
});

describe("installed face — a Blocked App stays a mount, never the creator face", () => {
  test("a blocked manager sees the installed face, the blocked warning and no creator tabs", async () => {
    const markup = renderFace(blockedManagerPayload());
    expect(markup).toContain("no longer shared with this workspace");
    // The read-only identity still names the App once.
    expect(markup).toContain("Wood&#x27;s Inspector");
    expect(markup.match(/GitHub App ID/g)).toHaveLength(1);
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="tabs-list"]')).toBeNull();
      expect(container.querySelector('[data-slot="tabs"]')).toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).not.toBeNull();
      // No creator-only surface reaches the page, in any form.
      expect(container.querySelector('[data-slot="app-credentials"]')).toBeNull();
      expect(container.querySelector('[data-slot="app-share"]')).toBeNull();
    });
    expect(markup).not.toContain("Credentials");
    expect(markup).not.toContain("Share this app");
  });

  test("a blocked member gets the same face with every chain control absent", async () => {
    const markup = renderFace(blockedMemberPayload());
    expect(markup).toContain("no longer shared with this workspace");
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="tabs-list"]')).toBeNull();
      expect(container.querySelector('[data-slot="installed-chain"]')).not.toBeNull();
      expect(container.querySelector('[aria-label^="Move "]')).toBeNull();
      expect(container.querySelector('[aria-label^="Remove "]')).toBeNull();
      expect(container.querySelector('[data-slot="app-chain-add"]')).toBeNull();
    });
  });

});

/**
 * The chain write path, ported from the retired app-chain-editor suite: the
 * editor's behaviour (whole-order PATCH, re-read, add/remove, refusal) now
 * lives only in the installed face's {@link InstalledChainSection}.
 */
describe("the chain rows' effective multiplier (item 13)", () => {
  test("shared available rows show their stored multiplier for owner and consumer alike; unshared and unavailable read ×1", () => {
    const html = renderToStaticMarkup(
      createElement(InstalledChainSection, {
        locale: "en" as const,
        appId: "app-1",
        chain: [
          // Owner-shared bot: stored multiplier is displayed to owner and consumer alike.
          chainRow({ position: 1, bot_id: "bot-own-shared", name: "Own Shared", owned: true, scope: "shared", multiplier: 0.6 }),
          // Owner-unshared bot: no consumer, reads ×1.
          chainRow({ position: 2, bot_id: "bot-own", name: "Own Unshared", owned: true, scope: "owned", multiplier: 3 }),
          // Consumer-shared bot: stored multiplier is displayed.
          chainRow({ position: 3, bot_id: "bot-shared", name: "Consumer Shared", owned: false, scope: "shared", multiplier: 4 }),
          // Unavailable shared bot: mounted but skipped — reads ×1.
          chainRow({ position: 4, bot_id: "bot-gone", name: "Gone Shared", owned: false, available: false, scope: "shared", multiplier: 9 }),
        ],
        canEditChain: false,
        usableBots: [],
        onReordered: async () => {},
      }),
    );
    const items = html.split("<li ").slice(1);
    const rowFor = (name: string) => items.find((part) => part.includes(`>${name}<`)) ?? "";
    expect(items).toHaveLength(4);
    expect(rowFor("Own Shared")).toContain("×0.6");
    expect(rowFor("Own Unshared")).toContain("×1");
    expect(rowFor("Own Unshared")).not.toContain("×3");
    expect(rowFor("Consumer Shared")).toContain("×4");
    expect(rowFor("Gone Shared")).toContain("×1");
    expect(rowFor("Gone Shared")).not.toContain("×9");
  });
});

describe("the installed chain's write path", () => {
  const realFetch = globalThis.fetch;
  const EDITOR_CHAIN: AppChainEntry[] = [
    chainRow({ position: 1, bot_id: "bot-a", name: "Alpha", owned: false, scope: "shared", multiplier: 1.5 }),
    chainRow({ position: 2, bot_id: "bot-b", name: "Beta" }),
  ];

  type Sent = { url: string; method: string; body: unknown };

  async function mountEditor(input: {
    canEditChain: boolean;
    chain?: AppChainEntry[];
    usableBots?: Array<{ id: string; name: string; provider: string }>;
    usableBotsStatus?: "loading" | "ok" | "error";
    sharedBotAllowed?: boolean;
    canManage?: boolean;
    locale?: "en" | "zh_CN";
    deploymentMode?: "self-hosted" | "saas";
    onRetryUsableBots?: () => void;
    pendingPatches?: boolean;
  }) {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/apps/app-1");
    const sent: Sent[] = [];
    const patchGate = Promise.withResolvers<Response>();
    globalThis.fetch = (async (target: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      sent.push({
        url: String(target),
        method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      if (method === "PATCH" && input.pendingPatches) return patchGate.promise;
      return new Response(JSON.stringify({ chain: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    let reloads = 0;
    await act(async () => {
      root.render(
        createElement(InstalledChainSection, {
          locale: input.locale ?? ("en" as const),
          appId: "app-1",
          chain: input.chain ?? EDITOR_CHAIN,
          canEditChain: input.canEditChain,
          sharedBotAllowed: input.sharedBotAllowed,
          canManage: input.canManage,
          // The page passes the COMPLETE usable inventory; mounted ids are
          // disabled inside the add dialog, not subtracted by the parent.
          usableBots: input.usableBots ?? [],
          usableBotsStatus: input.usableBotsStatus ?? "ok",
          onRetryUsableBots: input.onRetryUsableBots,
          deploymentMode: input.deploymentMode,
          onReordered: async () => {
            reloads += 1;
          },
        }),
      );
    });
    await act(async () => {});

    const buttons = () => [...(container.querySelectorAll("button") as unknown as HTMLButtonElement[])];
    const labelled = (label: string) => buttons().filter((button) => button.getAttribute("aria-label") === label);
    const dialog = () => win.document.querySelector('[data-slot="dialog-content"]') as unknown as HTMLElement | null;
    const dialogButtons = () =>
      [...(dialog()?.querySelectorAll("button") ?? []) as unknown as HTMLButtonElement[]];
    const buttonByText = (text: string) => dialogButtons().find((button) => button.textContent === text);
    const option = (id: string) =>
      dialog()?.querySelector(`[data-slot="bot-option"][data-bot-id="${id}"]`) as unknown as HTMLElement | null;
    const click = async (target: { click: () => void } | null | undefined) => {
      await act(async () => {
        target?.click();
      });
      await act(async () => {});
    };
    const openAdd = async () => {
      await click(container.querySelector('[data-slot="app-chain-add"]') as unknown as { click: () => void });
    };
    const search = async (value: string) => {
      const input = dialog()?.querySelector('[data-slot="bot-search"]') as unknown as HTMLInputElement | null;
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, value);
        input?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {});
    };
    const press = async (key: string, target?: HTMLElement | null) => {
      const node = target ?? dialog()?.querySelector('[data-slot="bot-search"]');
      await act(async () => {
        node?.dispatchEvent(
          new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      await act(async () => {});
    };

    return {
      sent,
      labelled,
      click,
      container,
      dialog,
      dialogButtons,
      buttonByText,
      option,
      openAdd,
      search,
      press,
      activeElement: () => win.document.activeElement as unknown as HTMLElement | null,
      elementText: (id: string) => win.document.getElementById(id)?.textContent ?? null,
      // Radix restores focus in a macrotask after the focus scope unmounts.
      async focusOn(target: HTMLElement | null) {
        const deadline = Date.now() + 500;
        do {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 0);
          await act(async () => {
            await promise;
          });
          if ((win.document.activeElement as unknown as Element) === (target as unknown as Element)) return;
        } while (Date.now() < deadline);
      },
      async tick() {
        for (let round = 0; round < 2; round += 1) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 0);
          await act(async () => {
            await promise;
          });
        }
      },
      async resolvePatch() {
        patchGate.resolve(
          new Response(JSON.stringify({ chain: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        await act(async () => {});
        await act(async () => {});
      },
      reloads: () => reloads,
      text: () => container.textContent ?? "",
      async close() {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("moving a bot down PATCHes the WHOLE order and re-reads the chain", async () => {
    const surface = await mountEditor({ canEditChain: true });
    await surface.click(surface.labelled(t("en", "apps.chain.moveDown", { bot: "Alpha" }))[0]!);

    const patch = surface.sent.find((request) => request.method === "PATCH");
    expect(patch?.url).toContain("/api/apps/app-1/chain");
    // The whole order, not a single position: the store rewrites every position.
    expect(patch?.body).toEqual({ botIds: ["bot-b", "bot-a"] });
    // Re-read the chain, not the page.
    expect(surface.reloads()).toBe(1);
    await surface.close();
  });

  test("the first row cannot move up and the last cannot move down; a single row disables both", async () => {
    const surface = await mountEditor({ canEditChain: true });
    expect(surface.labelled(t("en", "apps.chain.moveUp", { bot: "Alpha" }))[0]!.hasAttribute("disabled")).toBe(true);
    expect(surface.labelled(t("en", "apps.chain.moveDown", { bot: "Beta" }))[0]!.hasAttribute("disabled")).toBe(true);
    await surface.close();

    const single = await mountEditor({ canEditChain: true, chain: [EDITOR_CHAIN[0]!] });
    expect(single.labelled(t("en", "apps.chain.moveUp", { bot: "Alpha" }))[0]!.hasAttribute("disabled")).toBe(true);
    expect(single.labelled(t("en", "apps.chain.moveDown", { bot: "Alpha" }))[0]!.hasAttribute("disabled")).toBe(true);
    await single.close();
  });

  test("the add dialog filters by query and appends the keyboard-selected bot on Add", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      usableBots: [
        { id: "bot-c", name: "Gamma", provider: "Acme" },
        { id: "bot-d", name: "Delta", provider: "Official" },
      ],
    });
    await surface.openAdd();
    expect(surface.dialog()?.textContent).toContain(t("en", "appDetail.installed.addDialogTitle"));
    const addButton = () => surface.buttonByText(t("en", "appDetail.installed.confirmAdd"));
    expect(addButton()?.hasAttribute("disabled")).toBe(true);

    await surface.search("official");
    expect(surface.option("bot-c")).toBeNull();
    expect(surface.option("bot-d")).not.toBeNull();
    await surface.search("gam");
    expect(surface.option("bot-d")).toBeNull();
    await surface.press("ArrowDown");
    await surface.press("Enter");
    expect(surface.option("bot-c")?.getAttribute("aria-selected")).toBe("true");
    expect(addButton()?.hasAttribute("disabled")).toBe(false);

    await surface.click(addButton());
    expect(surface.dialog()).toBeNull();
    expect(surface.sent.find((request) => request.method === "PATCH")?.body).toEqual({
      botIds: ["bot-a", "bot-b", "bot-c"],
    });
    expect(surface.reloads()).toBe(1);
    await surface.close();
  });

  test("Free AddBotDialog shows the manager footer note and preserves combobox and write behavior", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      canManage: true,
      sharedBotAllowed: false,
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    await surface.openAdd();
    const dialog = surface.dialog();
    expect(dialog).not.toBeNull();
    const note = dialog?.querySelector('[data-slot="add-bot-free-note"]');
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain(t("en", "bots.sharedFree.upgradeBody"));
    const link = note?.querySelector("a");
    expect(link?.textContent).toBe(t("en", "bots.sharedFree.upgradeAction"));
    expect(link?.getAttribute("href")).toBe(`${apiBase()}/settings?tab=plan-usage`);
    expect(note?.textContent).not.toContain(t("en", "bots.sharedFree.memberHint"));
    // The footer note sits right above the dialog footer, inside the dialog.
    expect(note?.nextElementSibling?.getAttribute("data-slot")).toBe("dialog-footer");

    // Combobox keyboard selection and Escape behavior stay unchanged.
    await surface.press("Escape", surface.dialog());
    expect(surface.dialog()).not.toBeNull();
    expect(surface.dialog()?.querySelector('[data-slot="bot-combobox-popover"]')).toBeNull();
    await surface.press("Escape", surface.dialog());
    expect(surface.dialog()).toBeNull();

    await surface.openAdd();
    await surface.press("ArrowDown");
    await surface.press("Enter");
    expect(surface.option("bot-c")?.getAttribute("aria-selected")).toBe("true");
    const addButton = surface.buttonByText(t("en", "appDetail.installed.confirmAdd"));
    expect(addButton?.hasAttribute("disabled")).toBe(false);
    await surface.click(addButton);
    expect(surface.sent.find((request) => request.method === "PATCH")?.body).toEqual({
      botIds: ["bot-a", "bot-b", "bot-c"],
    });
    await surface.close();
  });

  test("Free AddBotDialog member variant is read-only and Pro/default omit the note", async () => {
    const member = await mountEditor({
      canEditChain: true,
      canManage: false,
      sharedBotAllowed: false,
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    await member.openAdd();
    const note = member.dialog()?.querySelector('[data-slot="add-bot-free-note"]');
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain(t("en", "bots.sharedFree.memberHint"));
    expect(note?.textContent).toContain(t("en", "bots.sharedFree.upgradeBody"));
    expect(note?.querySelector("a")).toBeNull();
    await member.close();

    for (const flag of [true, undefined]) {
      const pro = await mountEditor({
        canEditChain: true,
        sharedBotAllowed: flag,
        usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
      });
      await pro.openAdd();
      expect(pro.dialog()?.querySelector('[data-slot="add-bot-free-note"]')).toBeNull();
      expect(pro.dialog()?.textContent).not.toContain(t("en", "bots.sharedFree.upgradeBody"));
      await pro.close();
    }
  });

  test("Free AddBotDialog renders zh_CN footer copy", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      canManage: true,
      sharedBotAllowed: false,
      locale: "zh_CN",
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    await surface.openAdd();
    const note = surface.dialog()?.querySelector('[data-slot="add-bot-free-note"]');
    expect(note?.textContent).toContain(t("zh_CN", "bots.sharedFree.upgradeBody"));
    expect(note?.textContent).toContain(t("zh_CN", "bots.sharedFree.upgradeAction"));
    await surface.close();
  });

  test("Escape collapses the add list first and closes the dialog only on the next press", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    await surface.openAdd();
    expect(surface.dialog()?.querySelector('[data-slot="bot-combobox-popover"]')).not.toBeNull();
    await surface.press("Escape", surface.dialog());
    expect(surface.dialog()).not.toBeNull();
    expect(surface.dialog()?.querySelector('[data-slot="bot-combobox-popover"]')).toBeNull();
    await surface.press("Escape", surface.dialog());
    expect(surface.dialog()).toBeNull();
    await surface.close();
  });

  test("a query that hides the selected bot clears the selection and cannot submit it", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      usableBots: [
        { id: "bot-c", name: "Gamma", provider: "Acme" },
        { id: "bot-d", name: "Delta", provider: "Official" },
      ],
    });
    await surface.openAdd();
    await surface.click(surface.option("bot-c"));
    const addButton = () => surface.buttonByText(t("en", "appDetail.installed.confirmAdd"));
    expect(addButton()?.hasAttribute("disabled")).toBe(false);

    await surface.search("delta");
    expect(surface.option("bot-c")).toBeNull();
    expect(addButton()?.hasAttribute("disabled")).toBe(true);
    await surface.click(addButton());
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);

    await surface.search("zzz");
    expect(addButton()?.hasAttribute("disabled")).toBe(true);
    await surface.search("");
    expect(surface.option("bot-c")?.getAttribute("aria-selected")).toBe("false");
    expect(addButton()?.hasAttribute("disabled")).toBe(true);
    await surface.close();
  });


  test("closing the add and removal dialogs restores focus to a usable control", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    const addControl = surface.container.querySelector(
      '[data-slot="app-chain-add"]',
    ) as unknown as HTMLElement | null;
    const title = surface.container.querySelector(
      '[data-slot="installed-chain"] h2',
    ) as unknown as HTMLElement | null;

    await surface.openAdd();
    await surface.press("Escape", surface.dialog());
    await surface.press("Escape", surface.dialog());
    await surface.focusOn(addControl);
    expect(surface.dialog()).toBeNull();
    expect(surface.activeElement()).toBe(addControl);

    const remove = () => surface.labelled(t("en", "apps.chain.removeBot", { bot: "Alpha" }))[0]!;
    const cancel = () => surface.buttonByText(t("en", "common.cancel"));
    const confirm = () => surface.buttonByText(t("en", "appDetail.installed.removeConfirm"));

    // Every dismissal that writes nothing returns to the row control that
    // opened the confirmation.
    const cancelTrigger = remove();
    await surface.click(cancelTrigger);
    await surface.click(cancel());
    await surface.focusOn(cancelTrigger);
    expect(surface.activeElement()).toBe(cancelTrigger);

    const escapeTrigger = remove();
    await surface.click(escapeTrigger);
    await surface.press("Escape", surface.dialog());
    await surface.focusOn(escapeTrigger);
    expect(surface.dialog()).toBeNull();
    expect(surface.activeElement()).toBe(escapeTrigger);

    const closeTrigger = remove();
    await surface.click(closeTrigger);
    await surface.click(
      surface.dialog()?.querySelector('[data-slot="dialog-close"]') as unknown as { click: () => void } | undefined,
    );
    await surface.focusOn(closeTrigger);
    expect(surface.activeElement()).toBe(closeTrigger);

    // A backdrop dismissal travels the same unwritten close path (Radix
    // onOpenChange → onCloseAutoFocus) as cancel/Esc/close above; the global
    // document harness makes a synthetic overlay press order-dependent, so it
    // is left to the browser capture rather than asserted here.

    // A confirmed removal writes, so the stable section title takes focus.
    await surface.click(remove());
    await surface.click(confirm());
    await surface.focusOn(title);
    expect(surface.dialog()).toBeNull();
    expect(surface.activeElement()).toBe(title);
    await surface.close();
  });



  test("a no-result query and an empty inventory read distinct states", async () => {
    const noResult = await mountEditor({
      canEditChain: true,
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    await noResult.openAdd();
    await noResult.search("zzz");
    expect(noResult.dialog()?.textContent).toContain(
      t("en", "appDetail.installed.noResult", { query: "zzz" }),
    );
    await noResult.close();

    const empty = await mountEditor({ canEditChain: true, usableBots: [] });
    await empty.openAdd();
    expect(empty.dialog()?.textContent).toContain(t("en", "appDetail.installed.noMountable"));
    await empty.close();
  });

  test("the chevron collapses and reopens the list through native activation", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    await surface.openAdd();
    const toggle = () =>
      surface.dialog()?.querySelector(
        `[aria-label="${t("en", "appDetail.installed.toggleList")}"]`,
      ) as unknown as HTMLElement;
    const search = () =>
      surface.dialog()?.querySelector('[data-slot="bot-search"]') as unknown as HTMLElement;

    // A native button click is the same DOM activation Enter/Space produce in
    // a browser; no synthetic keydown handler participates.
    await surface.click(toggle());
    expect(surface.dialog()?.querySelector('[data-slot="bot-combobox-popover"]')).toBeNull();
    expect(surface.activeElement()).toBe(toggle());

    await surface.click(toggle());
    expect(surface.dialog()?.querySelector('[data-slot="bot-combobox-popover"]')).not.toBeNull();
    expect(surface.activeElement()).toBe(search());
    await surface.close();
  });

  test("the ✕ only opens confirmation: cancel, close and Escape send no PATCH", async () => {
    const surface = await mountEditor({ canEditChain: true });
    const remove = () => surface.labelled(t("en", "apps.chain.removeBot", { bot: "Alpha" }))[0]!;
    const patches = () => surface.sent.filter((request) => request.method === "PATCH");

    await surface.click(remove());
    expect(patches()).toHaveLength(0);
    expect(surface.dialog()?.textContent).toContain(t("en", "appDetail.installed.removeTitle"));
    expect(surface.dialog()?.textContent).toContain(t("en", "appDetail.installed.removeBody", { bot: "Alpha" }));
    expect(surface.dialog()?.textContent).not.toContain(t("en", "appDetail.installed.removeWarn"));
    await surface.click(surface.buttonByText(t("en", "common.cancel")));
    expect(surface.dialog()).toBeNull();
    expect(patches()).toHaveLength(0);

    await surface.click(remove());
    await surface.click(
      surface.dialog()?.querySelector('[data-slot="dialog-close"]') as unknown as { click: () => void } | undefined,
    );
    expect(patches()).toHaveLength(0);

    await surface.click(remove());
    await surface.press("Escape", surface.dialog());
    expect(surface.dialog()).toBeNull();
    expect(patches()).toHaveLength(0);
    await surface.close();
  });

  test("removal PATCHes only on confirm; the last bot's confirmation carries the warn line", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      chain: [EDITOR_CHAIN[0]!],
    });
    await surface.click(surface.labelled(t("en", "apps.chain.removeBot", { bot: "Alpha" }))[0]!);
    expect(surface.dialog()?.textContent).toContain(t("en", "appDetail.installed.removeWarn"));
    const describedBy = surface.dialog()?.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const description = surface.elementText(describedBy!);
    expect(description).toContain(t("en", "appDetail.installed.removeBody", { bot: "Alpha" }));
    expect(description).toContain(t("en", "appDetail.installed.removeWarn"));
    await surface.click(surface.buttonByText(t("en", "appDetail.installed.removeConfirm")));
    expect(surface.dialog()).toBeNull();
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(1);
    expect(surface.sent.find((request) => request.method === "PATCH")?.body).toEqual({ botIds: [] });
    await surface.close();

    const twoRows = await mountEditor({ canEditChain: true });
    await twoRows.click(twoRows.labelled(t("en", "apps.chain.removeBot", { bot: "Alpha" }))[0]!);
    await twoRows.click(twoRows.buttonByText(t("en", "appDetail.installed.removeConfirm")));
    expect(twoRows.sent.find((request) => request.method === "PATCH")?.body).toEqual({ botIds: ["bot-b"] });
    await twoRows.close();
  });

  test("an EMPTY chain still offers the add affordance to a manager and adds the first bot", async () => {
    const surface = await mountEditor({
      canEditChain: true,
      chain: [],
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    expect(surface.text()).toContain(t("en", "apps.chain.empty"));
    expect(
      surface.container.querySelector('[data-slot="installed-chain"] [data-slot="status-badge"]')?.getAttribute("data-tone"),
    ).toBe("warn");
    await surface.openAdd();
    await surface.click(surface.option("bot-c"));
    await surface.click(surface.buttonByText(t("en", "appDetail.installed.confirmAdd")));
    // The FIRST bot: an empty list becomes one id.
    expect(surface.sent.find((request) => request.method === "PATCH")?.body).toEqual({ botIds: ["bot-c"] });
    await surface.close();
  });

  test("self-hosted move/remove/add keep hidden shared rows in full-chain PATCH botIds", async () => {
    const shChain: AppChainEntry[] = [
      chainRow({ position: 1, bot_id: "bot-own-a", name: "Own Alpha", owned: true }),
      chainRow({ position: 2, bot_id: "bot-shared", name: "Shared Hidden", owned: false, scope: "shared" }),
      chainRow({ position: 3, bot_id: "bot-own-b", name: "Own Beta", owned: true }),
    ];
    const surface = await mountEditor({
      canEditChain: true,
      chain: shChain,
      deploymentMode: "self-hosted",
      usableBots: [{ id: "bot-c", name: "Gamma", provider: "Acme" }],
    });
    try {
      expect(surface.text()).toContain("Own Alpha");
      expect(surface.text()).toContain("Own Beta");
      expect(surface.text()).not.toContain("Shared Hidden");
      expect(surface.labelled(t("en", "apps.chain.removeBot", { bot: "Shared Hidden" }))).toHaveLength(0);

      await surface.click(surface.labelled(t("en", "apps.chain.moveUp", { bot: "Own Beta" }))[0]!);
      await surface.click(surface.labelled(t("en", "apps.chain.removeBot", { bot: "Own Alpha" }))[0]!);
      await surface.click(surface.buttonByText(t("en", "appDetail.installed.removeConfirm")));
      await surface.openAdd();
      await surface.click(surface.option("bot-c"));
      await surface.click(surface.buttonByText(t("en", "appDetail.installed.confirmAdd")));

      const patches = surface.sent.filter((request) => request.method === "PATCH");
      expect(patches.map((request) => request.body)).toEqual([
        { botIds: ["bot-own-b", "bot-shared", "bot-own-a"] },
        { botIds: ["bot-shared", "bot-own-b"] },
        { botIds: ["bot-own-a", "bot-shared", "bot-own-b", "bot-c"] },
      ]);
    } finally {
      await surface.close();
    }
  });

  test("InstalledAppFace self-hosted header counts owned rows and hides Credits spend; SaaS unchanged", async () => {
    const base = managerPayload();
    const payload: SettingsManagePayload = {
      ...base,
      chain: [
        chainRow({ position: 1, bot_id: "bot-own-1", name: "Own One", owned: true, month_used_rp: 1000 }),
        chainRow({ position: 2, bot_id: "bot-sh-1", name: "Shared One", owned: false, scope: "shared", month_used_rp: 500 }),
      ],
    };
    const mountFace = async (deploymentMode: "self-hosted" | "saas") => {
      const { win, cleanup } = installDom("http://localhost/dashboard/ws/apps/app-demo");
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ chain: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(InstalledAppFace, {
            locale: "en",
            appId: "app-demo",
            payload,
            notice: null,
            deploymentMode,
            onReload: async () => true,
          }),
        );
      });
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      return {
        container,
        async close() {
          await act(async () => root.unmount());
          globalThis.fetch = realFetch;
          cleanup();
        },
      };
    };

    const sh = await mountFace("self-hosted");
    try {
      const metrics = sh.container.querySelectorAll('[data-slot="metric"]');
      expect(metrics).toHaveLength(1);
      expect(sh.container.querySelector('[data-slot="metric-value"]')?.textContent).toBe("1");
      expect(sh.container.querySelector('[data-slot="metric-band"]')?.textContent).not.toContain(
        t("en", "appDetail.installed.metricSpend"),
      );
      expect(sh.container.textContent).not.toContain("Credits");
      // Hidden shared row is still absent from the chain section below.
      expect(sh.container.querySelector('[data-slot="installed-chain"]')?.textContent).not.toContain("Shared One");
    } finally {
      await sh.close();
    }

    const saas = await mountFace("saas");
    try {
      const metrics = saas.container.querySelectorAll('[data-slot="metric"]');
      expect(metrics).toHaveLength(2);
      expect(saas.container.querySelectorAll('[data-slot="metric-value"]')[0]?.textContent).toBe("2");
      expect(saas.container.querySelector('[data-slot="metric-band"]')?.textContent).toContain("3.00 Credits");
    } finally {
      await saas.close();
    }
  });

  test("a refused reorder says so and re-reads nothing", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws/apps/app-1");
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "unknown app" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    let reloads = 0;
    await act(async () => {
      root.render(
        createElement(InstalledChainSection, {
          locale: "en" as const,
          appId: "app-1",
          chain: EDITOR_CHAIN,
          canEditChain: true,
          usableBots: [],
          onReordered: async () => {
            reloads += 1;
          },
        }),
      );
    });
    await act(async () => {});
    const button = [...(container.querySelectorAll("button") as unknown as HTMLButtonElement[])].find(
      (candidate) => candidate.getAttribute("aria-label") === t("en", "apps.chain.moveDown", { bot: "Alpha" }),
    );
    await act(async () => button?.click());
    await act(async () => {});

    expect(container.textContent).toContain(t("en", "apps.chain.reorderFailed"));
    expect(reloads).toBe(0);
    await act(async () => root.unmount());
    globalThis.fetch = realFetch;
    cleanup();
  });
});

describe("installed face — the usable inventory read", () => {
  const BOOT = { locale: "en" as const, login: "mallory", name: "Mallory" };
  const MOUNTABLE_PAYLOAD = {
    workspace_id: WORKSPACE_ID,
    plan_monthly_rp: null,
    rp_per_credit: 500,
    shared_bot_allowed: true,
    bots: [
      {
        id: "bot-extra",
        name: "Extra Bot",
        description: "Reviews the extras.",
        workspace_id: WORKSPACE_ID,
        workspace_name: "Acme",
        owned: true,
        can_manage: true,
        scope: "owned",
        multiplier: 1,
        month_used_rp: 0,
        effective_ceiling: null,
        archived: false,
      },
    ],
  };


  test("a schema-invalid fresh answer is refetched by retry, never reused from cache", async () => {
    const { win, cleanup } = installDom("https://worker.local/dashboard/default/apps/app-demo");
    const realFetch = globalThis.fetch;
    let reviewBotsCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/apps/app-demo")) {
        return Response.json({ ...managerPayload(), installation: null, });
      }
      if (url.endsWith("/api/review-bots")) {
        reviewBotsCalls += 1;
        // A 200 whose body fails the shared schema: the raw answer is cached,
        // so only a forced retry can reach the network again.
        return reviewBotsCalls === 1
          ? Response.json({ workspace_id: WORKSPACE_ID })
          : Response.json(MOUNTABLE_PAYLOAD);
      }
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const flush = async () => {
      for (let round = 0; round < 6; round += 1) await act(async () => {});
    };
    const panel = () => win.document.querySelector('[data-slot="dialog-content"]') as unknown as HTMLElement | null;
    const open = async () => {
      await act(async () => {
        container
          .querySelector('[data-slot="app-chain-add"]')
          ?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await flush();
    };
    try {
      await act(async () => root.render(createElement(AppDetailPage, { boot: BOOT, appId: "app-demo" })));
      await flush();
      expect(reviewBotsCalls).toBe(1);
      await open();
      expect(panel()?.textContent).toContain(t("en", "appDetail.installed.mountableFailed"));

      const retry = [...(panel()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "common.retry"),
      );
      await act(async () => retry!.click());
      await flush();
      expect(reviewBotsCalls).toBe(2);
      expect(panel()?.textContent).toContain("Extra Bot");
      expect(panel()?.textContent).not.toContain(t("en", "appDetail.installed.mountableFailed"));
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  async function openInventory(payload: Record<string, unknown>) {
    const { win, cleanup } = installDom("https://worker.local/dashboard/default/apps/app-demo");
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith("/api/apps/app-demo")) {
        return Response.json({ ...managerPayload(), installation: null });
      }
      if (url.endsWith("/api/review-bots")) return Response.json(payload);
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(AppDetailPage, { boot: BOOT, appId: "app-demo" })));
    for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
    await act(async () => {
      container
        .querySelector('[data-slot="app-chain-add"]')
        ?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
    return {
      win,
      requested,
      async close() {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      },
    };
  }

  test("shared_bot_allowed false offers only owned bots and an empty inventory renders cleanly", async () => {
    const owned = await openInventory({ ...MOUNTABLE_PAYLOAD, shared_bot_allowed: false });
    try {
      expect(owned.requested.some((url) => url.endsWith("/api/review-bots"))).toBe(true);
      const dialog = owned.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog?.textContent).toContain("Extra Bot");
      expect(dialog?.querySelector('[data-slot="bot-option"][data-bot-id="bot-extra"]')).not.toBeNull();
      expect(dialog?.textContent).not.toContain(t("en", "appDetail.installed.mountableFailed"));
      const note = dialog?.querySelector('[data-slot="add-bot-free-note"]');
      expect(note).not.toBeNull();
      expect(note?.textContent).toContain(t("en", "bots.sharedFree.upgradeBody"));
      expect(note?.querySelector("a")?.getAttribute("href")).toBe(
        `${apiBase()}/settings?tab=plan-usage`,
      );
    } finally {
      await owned.close();
    }

    const empty = await openInventory({ ...MOUNTABLE_PAYLOAD, shared_bot_allowed: false, bots: [] });
    try {
      const dialog = empty.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog?.textContent).toContain(t("en", "appDetail.installed.noMountable"));
      expect(dialog?.textContent).not.toContain(t("en", "appDetail.installed.mountableFailed"));
      expect(dialog?.querySelector('[data-slot="add-bot-free-note"]')).not.toBeNull();
    } finally {
      await empty.close();
    }

    const pro = await openInventory(MOUNTABLE_PAYLOAD);
    try {
      const dialog = pro.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.querySelector('[data-slot="add-bot-free-note"]')).toBeNull();
    } finally {
      await pro.close();
    }
  });
});
