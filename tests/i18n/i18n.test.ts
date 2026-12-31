import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { en, type Dictionary, type WorkspaceDictionary } from "../../src/i18n/en";
import { zhCN } from "../../src/i18n/zh-CN";
import { LOCALE_COOKIE, LOCALES, resolveLocale, serializeLocaleCookie, type Locale } from "../../src/i18n/resolve";
import { dictionaries, isDictionaryKey, t, type DictionaryKey } from "../../src/i18n/t";
import { NAV_ITEMS } from "../../src/i18n/nav";

function collectKeys(node: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out.push(path);
    else out.push(...collectKeys(v as Record<string, unknown>, path));
  }
  return out;
}

function requestWith(headers: Record<string, string>): Request {
  return new Request("https://worker.local/dashboard", { headers });
}

describe("dictionary parity", () => {
  test("zh-CN satisfies the WorkspaceDictionary type at compile time (missing key = error)", () => {
    const zh: WorkspaceDictionary = zhCN;
    expect(zh).toBeDefined();
  });

  test("every en leaf exists in zh-CN (runtime keyof walk)", () => {
    const zhKeys = new Set(collectKeys(zhCN));
    for (const key of collectKeys(en)) {
      expect(zhKeys.has(key), `zh-CN missing ${key}`).toBe(true);
    }
  });

  test("every zh-CN leaf exists in en (runtime keyof walk)", () => {
    const enKeys = new Set(collectKeys(en));
    for (const key of collectKeys(zhCN)) {
      expect(enKeys.has(key), `en missing ${key}`).toBe(true);
    }
  });

  test("every dictionary value is a plain string (no nested non-leaf values)", () => {
    for (const [locale, dict] of Object.entries(dictionaries) as Array<[Locale, Dictionary]>) {
      for (const key of collectKeys(dict)) {
        expect(typeof t(locale, key as DictionaryKey), `${locale} ${key}`).toBe("string");
      }
    }
  });

  test("dictionaries record covers exactly the two locales", () => {
    expect(Object.keys(dictionaries).sort()).toEqual([...LOCALES].sort());
  });

  test("en and zh-CN expose the identical leaf key set with no empty values", () => {
    const enKeys = collectKeys(en).sort();
    const zhKeys = collectKeys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const [locale, dict] of [
      ["en", en],
      ["zh_CN", zhCN],
    ] as const) {
      for (const key of collectKeys(dict)) {
        expect(t(locale, key as DictionaryKey).trim().length, `${locale} ${key}`).toBeGreaterThan(0);
      }
    }
  });

  test("no main i18n key is dead: every key is referenced by tracked source or tests", () => {
    const roots = ["src", "tests", "scripts", "packages"];
    const files: string[] = [];
    const walk = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry);
        const stat = statSync(path);
        if (stat.isDirectory()) walk(path);
        else if (/\.(ts|tsx|html)$/.test(path)) files.push(path);
      }
    };
    for (const root of roots) walk(root);

    const dictionaries = ["src/i18n/en.ts", "src/i18n/zh-CN.ts"];
    const sources = files
      .filter((file) => !dictionaries.includes(file))
      .map((file) => readFileSync(file, "utf8"));
    const corpus = sources.join("\n");
    const templatePrefixes: string[] = [];
    for (const source of sources) {
      for (const match of source.matchAll(/`([A-Za-z0-9_.]+)\.\$\{/g)) {
        templatePrefixes.push(`${match[1]}.`);
      }
    }

    const dead = collectKeys(en).filter((key) => {
      if (corpus.includes(`"${key}"`)) return false;
      if (corpus.includes(`'${key}'`)) return false;
      if (corpus.includes(`\`${key}\``)) return false;
      return !templatePrefixes.some((prefix) => key.startsWith(prefix));
    });
    expect(dead).toEqual([]);
  });
});

describe("t() interpolation", () => {
  test("plain lookup returns the dictionary value", () => {
    expect(t("en", "nav.apps")).toBe("Apps");
    expect(t("zh_CN", "nav.apps")).toBe("应用");
  });

  test("model chain create rule and validation copy stay aligned with {name} interpolation", () => {
    expect(t("zh_CN", "settings.chainNameRule")).toBe(
      "仅支持小写字母、数字和连字符，例如 fast-triage；大写字母已自动转为小写",
    );
    expect(t("en", "settings.chainNameRule")).toContain("fast-triage");
    for (const key of [
      "settings.chainNameEmpty",
      "settings.chainNameInvalid",
      "settings.chainNameReserved",
    ] as const) {
      expect(t("en", key).length).toBeGreaterThan(0);
      expect(t("zh_CN", key).length).toBeGreaterThan(0);
      expect(t("en", key)).not.toBe(t("zh_CN", key));
    }
    expect(t("en", "settings.chainNameDuplicate", { name: "fast" })).toContain("fast");
    expect(t("zh_CN", "settings.chainNameDuplicate", { name: "fast" })).toContain("fast");
    expect(t("zh_CN", "settings.defaultChainBadge")).toBe("默认");
  });

  test("bot detail read-only default chain and go-to-config copy stay aligned", () => {
    expect(t("en", "botDetail.goToConfig")).toBe("Go to config →");
    expect(t("zh_CN", "botDetail.goToConfig")).toBe("前往配置 →");
    expect(t("en", "botDetail.defaultChainReadonly", { models: "a → b" })).toBe("Default chain: a → b");
    expect(t("zh_CN", "botDetail.defaultChainReadonly", { models: "a → b" })).toBe("默认链：a → b");
  });

  test("{placeholder} params are substituted", () => {
    expect(t("en", "notice.success.invited", { login: "octocat" })).toBe(
      "Invited octocat — they can accept from this workspace now.",
    );
    expect(t("zh_CN", "notice.success.invited", { login: "octocat" })).toBe(
      "已邀请 octocat — 对方现在可以在本工作区接受邀请。",
    );
  });

  test("numeric params are stringified", () => {
    expect(t("en", "common.time.minutesAgo", { count: 200 })).toBe("200 minutes ago");
  });

  test("two {placeholder} params are substituted in one value", () => {
    expect(t("en", "notice.success.roleChanged", { login: "octocat", role: "admin" })).toBe(
      "octocat is now admin.",
    );
    expect(t("zh_CN", "notice.success.roleChanged", { login: "octocat", role: "admin" })).toBe(
      "octocat 现在是admin。",
    );
  });

  test("a missing param leaves the {placeholder} literal in place", () => {
    expect(t("en", "notice.success.invited")).toBe("Invited {login} — they can accept from this workspace now.");
  });

  test("insights section tab labels and a11y labels resolve in both locales", () => {
    expect(t("zh_CN", "insights.section.trends")).toBe("审查趋势");
    expect(t("zh_CN", "insights.section.quality")).toBe("质量与热点");
    expect(t("zh_CN", "insights.section.usage")).toBe("用量与费用");
    expect(t("zh_CN", "insights.sectionLabel")).toBe("洞察分类");
    for (const key of ["insights.section.trends", "insights.section.quality", "insights.section.usage", "insights.sectionLabel"] as const) {
      expect(t("en", key)).not.toBe(key);
      expect(t("en", key).length).toBeGreaterThan(0);
    }
  });

  test("language toggle label pair: en shows 中文, zh_CN shows EN", () => {
    expect(t("en", "nav.language")).toBe("中文");
    expect(t("zh_CN", "nav.language")).toBe("EN");
  });
});

describe("resolveLocale decision matrix", () => {
  const cases: Array<{
    name: string;
    cookie?: string;
    acceptLanguage?: string;
    expected: Locale;
  }> = [
    { name: "cookie en + AL zh → en", cookie: "en", acceptLanguage: "zh-CN,zh;q=0.9", expected: "en" },
    { name: "cookie en + AL en → en", cookie: "en", acceptLanguage: "en-US,en;q=0.9", expected: "en" },
    { name: "cookie en + AL neither → en", cookie: "en", acceptLanguage: "fr-FR,fr;q=0.9", expected: "en" },
    { name: "cookie zh_CN + AL zh → zh_CN", cookie: "zh_CN", acceptLanguage: "zh-CN,zh;q=0.9", expected: "zh_CN" },
    { name: "cookie zh_CN + AL en → zh_CN", cookie: "zh_CN", acceptLanguage: "en-US,en;q=0.9", expected: "zh_CN" },
    { name: "cookie zh_CN + AL neither → zh_CN", cookie: "zh_CN", acceptLanguage: "fr-FR,fr;q=0.9", expected: "zh_CN" },
    { name: "cookie invalid + AL zh → zh_CN", cookie: "fr", acceptLanguage: "zh-TW,zh;q=0.9", expected: "zh_CN" },
    { name: "cookie invalid + AL en → en", cookie: "fr", acceptLanguage: "en-US,en;q=0.9", expected: "en" },
    { name: "cookie invalid + AL neither → en", cookie: "fr", acceptLanguage: "fr-FR,fr;q=0.9", expected: "en" },
    { name: "no cookie + AL zh → zh_CN", acceptLanguage: "zh-Hans-CN,zh;q=0.9,en;q=0.8", expected: "zh_CN" },
    { name: "no cookie + AL en → en", acceptLanguage: "en-US,en;q=0.9", expected: "en" },
    { name: "no cookie + AL neither → en", acceptLanguage: "fr-FR,fr;q=0.9", expected: "en" },
    { name: "no cookie + no AL → en", expected: "en" },
    { name: "no cookie + AL ZH-CN uppercase → zh_CN", acceptLanguage: "ZH-CN,zh;q=0.9", expected: "zh_CN" },
    { name: "no cookie + AL en-first with later zh → en", acceptLanguage: "en-US,en;q=0.9,zh-CN;q=0.8", expected: "en" },
    { name: "no cookie + AL low-q zh first still wins (no q-value parsing)", acceptLanguage: "zh-CN;q=0.1,en;q=1.0", expected: "zh_CN" },
    { name: "no cookie + AL bare zh → zh_CN", acceptLanguage: "zh", expected: "zh_CN" },
    { name: "no cookie + AL zh_CN underscore → zh_CN", acceptLanguage: "zh_CN", expected: "zh_CN" },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const headers: Record<string, string> = {};
      if (c.cookie !== undefined) headers.Cookie = `${LOCALE_COOKIE}=${c.cookie}`;
      if (c.acceptLanguage !== undefined) headers["Accept-Language"] = c.acceptLanguage;
      expect(resolveLocale(requestWith(headers))).toBe(c.expected);
    });
  }

  test("cookie wins even when other cookies are present", () => {
    const req = requestWith({
      Cookie: `__Host-mstar-session=abc; ${LOCALE_COOKIE}=zh_CN; other=1`,
      "Accept-Language": "en-US,en;q=0.9",
    });
    expect(resolveLocale(req)).toBe("zh_CN");
  });

  test("first-tag-only: q-values are not parsed (zh;q=0.1 beats later en;q=1.0)", () => {
    expect(
      resolveLocale(requestWith({ "Accept-Language": "zh-CN;q=0.1,en;q=1.0" })),
    ).toBe("zh_CN");
    expect(
      resolveLocale(requestWith({ "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8" })),
    ).toBe("en");
  });
});

describe("mstar_locale cookie serialization", () => {
  test("attribute set mirrors session.ts conventions with Path=/ (console shares the cookie)", () => {
    const value = serializeLocaleCookie("zh_CN");
    expect(value).toContain(`${LOCALE_COOKIE}=zh_CN`);
    expect(value).toContain("HttpOnly");
    expect(value).toContain("Secure");
    expect(value).toContain("SameSite=Lax");
    expect(value).toContain("Path=/");
    expect(value).toContain("Max-Age=");
  });
});

describe("shared navbar contract", () => {
  test("every labelKey resolves to a real dictionary string in both locales", () => {
    for (const item of NAV_ITEMS) {
      for (const locale of LOCALES) {
        const label = t(locale, item.labelKey);
        expect(label, `${locale} ${item.labelKey}`).not.toBe(item.labelKey);
        expect(label.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("document title + login copy", () => {
  test("common.pageTitle interpolates nav.brand, never the mstar-inspector slug", () => {
    expect(t("en", "nav.brand")).toBe("Morning Star Inspector");
    expect(t("zh_CN", "nav.brand")).toBe("Morning Star Inspector");
    expect(t("en", "common.pageTitle", { page: "Dashboard", brand: t("en", "nav.brand") })).toBe(
      "Dashboard — Morning Star Inspector",
    );
    expect(t("zh_CN", "common.pageTitle", { page: "Dashboard", brand: t("zh_CN", "nav.brand") })).toBe(
      "Dashboard — Morning Star Inspector",
    );
    expect(t("en", "common.pageTitle", { page: "Dashboard", brand: t("en", "nav.brand") })).not.toContain(
      "mstar-inspector",
    );
  });

  test("login-page zh copy is the dictionary source for the SPA", () => {
    expect(t("zh_CN", "login.heading")).toBe("登录");
    expect(t("zh_CN", "login.signIn")).toBe("使用 GitHub 登录");
    expect(t("en", "login.heading")).toBe("Sign in");
    expect(t("en", "login.signIn")).toBe("Sign in with GitHub");
  });
});

describe("App detail IA copy", () => {
  test("the App detail's two tab labels exist atomically in both locales — 应用设置 / 已安装", () => {
    expect(t("en", "appDetail.tabSettings")).toBe("App settings");
    expect(t("zh_CN", "appDetail.tabSettings")).toBe("应用设置");
    expect(t("en", "appDetail.tabInstallations")).toBe("Installed");
    expect(t("zh_CN", "appDetail.tabInstallations")).toBe("已安装");
    expect(t("en", "appDetail.noRepository").length).toBeGreaterThan(0);
    expect(t("zh_CN", "appDetail.noRepository").length).toBeGreaterThan(0);
  });

  test("the repository surface copy exists atomically in both locales", () => {
    expect(t("en", "nav.targets")).toBe("Repositories");
    expect(t("zh_CN", "nav.targets")).toBe("仓库");
    expect(t("en", "targets.heading")).toBe("Repositories");
    expect(t("zh_CN", "targets.heading")).toBe("仓库");
    expect(t("en", "targets.emptyTitle")).toBe("No repositories yet");
    expect(t("en", "targets.allRepositories")).toBe("All repositories");
    expect(t("zh_CN", "targets.allRepositories")).toBe("所有仓库");
    expect(t("en", "targets.addDialog.noInstallationRepos")).toBe(
      "This App is installed, but grants no repository.",
    );
    expect(t("zh_CN", "targets.addDialog.duplicates").length).toBeGreaterThan(0);
    const steppedFlowKeys = [
      "targets.addDialog.stepApp",
      "targets.addDialog.stepRepos",
      "targets.addDialog.manageApps",
      "targets.addDialog.cardInstall",
      "targets.addDialog.cardContinue",
      "targets.addDialog.cardMetaAccountRepos",
      "targets.addDialog.cardMetaPending",
      "targets.addDialog.cardMetaNotInstalled",
      "targets.addDialog.noneInstalledHint",
      "targets.addDialog.waitingForApp",
      "targets.addDialog.waitingForAppHint",
      "targets.addDialog.noAppsDescription",
      "targets.addDialog.clearSearch",
      "targets.addDialog.toggleList",
      "targets.addDialog.selectedCount",
      "targets.addDialog.availableCount",
      "targets.addDialog.availableCountTruncated",
      "targets.addDialog.resultsCount",
      "targets.addDialog.resultsTruncated",
      "targets.addDialog.dropdownNarrowHint",
      "targets.addDialog.dropdownHint",
      "targets.addDialog.emptyTrayHint",
      "targets.addDialog.removeSelected",
      "targets.addDialog.footerHint",
      "targets.addDialog.confirmCount",
      "targets.metricReviews",
      "targets.metricReviews7d",
      "targets.filterAvailable",
      "targets.status.reviewable",
      "targets.filterUninstalled",
      "targets.columnReviews",
      "targets.columnReviews7d",
      "targets.settings.inheritedBadge",
      "targets.settings.overriddenBadge",
      "targets.settings.restore",
    ] as const satisfies readonly DictionaryKey[];
    for (const key of steppedFlowKeys) {
      expect(isDictionaryKey(key), key).toBe(true);
      for (const locale of LOCALES) {
        const value = t(locale, key);
        expect(value, `${locale} ${key} resolved to its own key`).not.toBe(key);
        expect(value.length, `${locale} ${key}`).toBeGreaterThan(0);
      }
    }
    expect(t("en", "targets.addDialog.stepApp")).toBe("1 · App");
    expect(t("zh_CN", "targets.addDialog.stepApp")).toBe("1 · 选择应用");
    expect(t("en", "targets.addDialog.stepRepos")).toBe("2 · Repositories");
    expect(t("zh_CN", "targets.addDialog.stepRepos")).toBe("2 · 选择仓库");
    expect(t("en", "targets.addDialog.confirmCount", { count: 2 })).toBe("Add (2)");
    expect(t("zh_CN", "targets.addDialog.confirmCount", { count: 2 })).toBe("添加 (2)");
    expect(t("en", "targets.addDialog.resultsTruncated", { count: 30, cap: 10 })).toBe(
      "30 matching, showing first 10",
    );
    expect(t("zh_CN", "targets.addDialog.resultsTruncated", { count: 30, cap: 10 })).toBe(
      "匹配 30 个，显示前 10 个",
    );
    expect(t("en", "targets.filterUninstalled", { count: 3 })).toBe("Awaiting install (3)");
    expect(t("zh_CN", "targets.filterUninstalled", { count: 3 })).toBe("待安装（3）");
    expect(t("en", "targets.filterAvailable")).toBe("Available");
    expect(t("zh_CN", "targets.filterAvailable")).toBe("可用仓库");
    expect(t("en", "targets.status.reviewable")).toBe("Reviewable");
    expect(t("zh_CN", "targets.status.reviewable")).toBe("可审查");
    expect(isDictionaryKey("targets.filterAll")).toBe(false);
    expect(isDictionaryKey("targets.status.reviewing")).toBe(false);
    expect(t("en", "targets.filterEmptyAvailable")).toBe("No repository is available yet.");
    expect(t("zh_CN", "targets.filterEmptyAvailable")).toBe("还没有可审查的仓库。");
    expect(isDictionaryKey("targets.filterEmpty")).toBe(false);
    expect(t("en", "targets.tabInsights")).toBe("Insights");
    expect(t("zh_CN", "targets.tabPullRequests")).toBe("拉取请求");
    expect(t("en", "targets.settings.heading")).toBe("Review configuration");
    expect(t("zh_CN", "targets.settings.heading")).toBe("评审配置");
    expect(t("en", "targets.connection.heading")).toBe("Repository settings");
    expect(t("zh_CN", "targets.connection.heading")).toBe("仓库设置");
    expect(t("en", "targets.settings.restore")).toBe("Restore inheritance");
    expect(t("zh_CN", "targets.settings.restore").length).toBeGreaterThan(0);
    expect(t("zh_CN", "common.edit")).toBe("修改");
    for (const retired of [
      "targets.settings.follow",
      "targets.settings.following",
      "targets.settings.boundApp",
      "targets.settings.boundAppPlanned",
    ]) {
      expect(isDictionaryKey(retired), retired).toBe(false);
    }
    expect(isDictionaryKey("appDetail.tabInsights")).toBe(false);
    expect(isDictionaryKey("appDetail.tabPullRequests")).toBe(false);
    for (const retired of [
      "targets.addDialog.stepInstall",
      "targets.addDialog.loadingInstallations",
      "targets.addDialog.loadInstallationsFailed",
      "targets.addDialog.noInstallations",
      "targets.addDialog.recheck",
      "targets.addDialog.installationRow",
      "targets.addDialog.sharedScopeComing",
    ] as const) {
      expect(isDictionaryKey(retired), retired).toBe(false);
    }
  });

  test("the back-to-apps wayfinding key lives under appDetail atomically; the old settings key is removed, not aliased", () => {
    expect(t("en", "appDetail.backToApps")).toBe("Back to Apps");
    expect(t("zh_CN", "appDetail.backToApps")).toBe("返回应用");
    expect(isDictionaryKey("appDetail.backToApps")).toBe(true);
    expect(isDictionaryKey("settings.backToApps")).toBe(false);
  });

  test("the creator face's retired keys are removed, not aliased", () => {
    for (const key of ["appDetail.botSettingsLink", "appDetail.tabBots"] as const) {
      expect(isDictionaryKey(key), key).toBe(false);
    }
  });

  test("the bot settings view's retired scope and read-only keys are removed, not aliased", () => {
    // The consumer face renders botDetail.consumer.readOnlyNotice at page level
    // (BotDetailPage), and the bot header carries bots.stateShared/stateOwn;
    // BotSettingsView itself has no non-manager copy of its own.
    for (const key of [
      "botSettings.readOnly",
      "botSettings.scopeShared",
      "botSettings.scopeOwned",
    ] as const) {
      expect(isDictionaryKey(key), key).toBe(false);
    }
  });

  test("the installations section keys exist atomically; the retired eyebrow and sentence keys are removed, not aliased", () => {
    for (const key of [
      "settings.installations",
      "settings.installationsAccount",
      "settings.installationsId",
      "settings.installationsLastSync",
      "settings.installationsCount",
      "settings.installationsCountOne",
      "settings.installationsState",
      "settings.installationsLive",
      "settings.noInstallations",
    ] as const) {
      expect(isDictionaryKey(key), key).toBe(true);
      expect(t("en", key).length, key).toBeGreaterThan(0);
      expect(t("zh_CN", key).length, key).toBeGreaterThan(0);
    }
    for (const locale of ["en", "zh_CN"] as const) {
      expect(t(locale, "settings.installationsId"), locale).not.toBe(
        t(locale, "settings.installations"),
      );
    }
    for (const key of [
      "settings.group.appInfo",
      "settings.group.configuration",
      "settings.installation",
      "settings.lastSeen",
      "settings.installationsAvailability",
      "settings.availabilityValid",
      "settings.availabilityInvalid",
      "settings.installationsNotVisible",
      "settings.allowlist",
      "settings.allowlistCopy",
      "settings.allowlistEnable",
      "settings.allowlistOwners",
      "settings.allowlistFailClosed",
      "settings.allowlistPrivateStillApplies",
      "settings.allowlistSave",
    ] as const) {
      expect(isDictionaryKey(key), key).toBe(false);
    }
  });

  test("the insights tab copy returns with the per-App view — window segments keep the 7/30/90 semantics", () => {
    expect(t("en", "insights.daysShort", { count: 7 })).toBe("7d");
    expect(t("zh_CN", "insights.daysShort", { count: 7 })).toBe("7 天");
    expect(t("en", "insights.filterRepoAll")).toBe("All");
    expect(t("zh_CN", "insights.filterRepoAll")).toBe("全部");
  });

  test("the token-usage chart copy ships in both locales", () => {
    expect(t("en", "insights.tokenUsage.tokensHeading")).toBe("Tokens");
    expect(t("zh_CN", "insights.tokenUsage.tokensHeading")).toBe("Token 数");
    expect(t("en", "insights.tokenUsage.costHeading")).toBe("Estimated cost (USD)");
    expect(t("zh_CN", "insights.tokenUsage.costHeading")).toBe("预估费用（USD）");
    expect(
      t("en", "insights.tokenUsage.chartSummary", { tokens: 10, cost: "0.5000", attempts: 2 }),
    ).toBe("Window total: 10 tokens · $0.5000 estimated · 2 attempts with recorded usage");
    expect(t("zh_CN", "insights.tokenUsage.perAttempt", { tokens: 5, cost: "0.2500" })).toBe(
      "平均每次有用量记录的尝试：5 个 Token · $0.2500",
    );
    expect(t("en", "insights.tokenUsage.estimateNote")).toContain("estimate");
    expect(t("zh_CN", "insights.tokenUsage.estimateNote")).toContain("估算");
    expect(t("en", "insights.tokenUsage.viewData")).toBe("View chart data");
    expect(t("zh_CN", "insights.tokenUsage.viewData")).toBe("查看图表数据");
    expect(t("en", "insights.tokenUsage.attemptsRecorded")).toBe("Attempts (recorded usage)");
    expect(t("zh_CN", "insights.tokenUsage.attemptsRecorded")).toBe("尝试次数（有用量记录）");
  });
});

describe("the retired creation chooser copy", () => {
  test("every chooser key is removed from both locales, not aliased", () => {
    // The chooser itself is gone: the creation entry is the manifest-start
    // form inside MY CREATED, and the marketplace list is `available_apps`.
    for (const key of [
      "apps.createDialog.githubTitle",
      "apps.createDialog.description",
      "apps.createDialog.botTargets",
      "apps.createDialog.noSharedBots",
      "apps.createDialog.selfHostedSubmit",
      "apps.createDialog.shared",
      "apps.createDialog.modeOfficial",
      "apps.createDialog.modeSelfHosted",
      "apps.createDialog.botLabel",
      "apps.createDialog.botPlaceholder",
      "apps.createDialog.botTargetOne",
      "apps.createDialog.submit",
      "apps.createDialog.failed",
    ] as const) {
      expect(isDictionaryKey(key), key).toBe(false);
    }
  });

  test("the existing Create label and its unavailable reasons are not reworded", () => {
    expect(t("en", "apps.create")).toBe("Create GitHub App");
    expect(t("zh_CN", "apps.create")).toBe("创建 GitHub App");
    expect(t("en", "apps.createUnavailable.role")).toContain("owner or admin");
  });
});

describe("the shared-bot surfaces' copy", () => {
  const CONSOLE_CARD_KEYS = [
    "admin.workspaces.officialTitle",
    "admin.workspaces.officialDescription",
    "admin.workspaces.officialCurrent",
    "admin.workspaces.officialNone",
    "admin.workspaces.officialSelectLabel",
    "admin.workspaces.officialSelectAria",
    "admin.workspaces.officialSave",
    "admin.workspaces.officialClear",
    "admin.workspaces.officialSaved",
    "admin.workspaces.officialCleared",
    "admin.workspaces.officialSaveFailed",
    "admin.workspaces.officialLoadFailed",
  ] as const satisfies readonly DictionaryKey[];
  const BOTS_PAGE_KEYS = [
    "admin.bots.description",
    "admin.bots.loadFailed",
    "admin.bots.emptyTitle",
    "admin.bots.emptyDescription",
    "admin.bots.botColumn",
    "admin.bots.appMeta",
    "admin.bots.workspaceColumn",
    "admin.bots.workspaceOfficial",
    "admin.bots.scopeColumn",
    "admin.bots.sharedColumn",
    "admin.bots.installationsColumn",
    "admin.bots.targetsColumn",
    "admin.bots.shareAction",
    "admin.bots.unshareAction",
    "admin.bots.shareUnavailable",
    "admin.bots.notOfficialReason",
    "admin.bots.shareConfirmTitle",
    "admin.bots.shareConsequence",
    "admin.bots.unshareConfirmTitle",
    "admin.bots.unshareConsequence",
    "admin.bots.confirmAction",
    "admin.bots.cancelAction",
    "admin.bots.scopeChangeFailed",
  ] as const satisfies readonly DictionaryKey[];
  const SHARE_SWITCH_KEYS = [
    "botSettings.shareTitle",
    "botSettings.shareCopy",
    "botSettings.shareAction",
    "botSettings.unshareAction",
    "botSettings.shareSaved",
    "botSettings.unshareSaved",
    "botSettings.confirmShareTitle",
    "botSettings.confirmShareBody",
    "botSettings.confirmUnshareTitle",
    "botSettings.confirmUnshareBody",
    "botSettings.shareOutsideOfficial",
    "botSettings.shareForbidden",
  ] as const satisfies readonly DictionaryKey[];

  test("every key the two new console surfaces use exists in both locales", () => {
    for (const key of [...CONSOLE_CARD_KEYS, ...BOTS_PAGE_KEYS]) {
      expect(isDictionaryKey(key), key).toBe(true);
      for (const locale of LOCALES) {
        expect(t(locale, key), locale + " " + key).not.toBe(key);
        expect(t(locale, key).length).toBeGreaterThan(0);
      }
    }
  });

  test("the workspace bot page's share switch keys exist in both locales", () => {
    for (const key of SHARE_SWITCH_KEYS) {
      expect(isDictionaryKey(key), key).toBe(true);
      for (const locale of LOCALES) {
        expect(t(locale, key), locale + " " + key).not.toBe(key);
        expect(t(locale, key).length).toBeGreaterThan(0);
      }
    }
  });

  test("the nav label for the Bots page is registered and localized", () => {
    for (const locale of LOCALES) {
      const label = t(locale, "admin.nav.bots");
      expect(label).not.toBe("admin.nav.bots");
      expect(label.length).toBeGreaterThan(0);
    }
  });
});

describe("App/Bot IA contract keys (Task 4)", () => {
  /**
   * The Credits copy is the one new vocabulary a reader cannot infer from a
   * label: the ADR bans the legacy unit on every user-facing amount. The key
   * list is the test's own input, not a pin on dictionary internals.
   */
  const CREDIT_KEYS = [
    "appDetail.installed.metricSpend",
    "credits.unit",
    "credits.usedThisMonth",
    "credits.unbounded",
    "credits.unboundedOwn",
  ] as const;

  test("the new Credits copy never prints the legacy RP unit", () => {
    for (const key of CREDIT_KEYS) {
      for (const locale of LOCALES) {
        expect(t(locale, key as DictionaryKey), `${locale} ${key}`).not.toMatch(/\bRP\b/);
      }
    }
  });
});

describe("admin quota BYOK rate copy", () => {
  // The operator sets a decimal, the wire stores basis points; the decimal is
  // the only form the console may print back.
  test("both locales state the rate as a decimal within the 0.15 ceiling", () => {
    for (const locale of LOCALES) {
      expect(t(locale, "admin.quotaVersions.detailsByokRate", { rate: "0.05" })).toContain("0.05");
      const hint = t(locale, "admin.quotaVersions.byokRateHint");
      expect(hint).toContain("0.15");
      // The smallest positive rate is the precision the console promises; 0 is
      // a legal rate of its own and is not what this sentence bounds.
      expect(t(locale, "admin.quotaVersions.byokRatePrecision")).toContain("0.0001");
    }
  });
});

describe("admin quota Credits-first and effective-date copy", () => {
  test("monthly allowance inputs and details are Credits-first, with RP only as helper or failure detail", () => {
    for (const locale of LOCALES) {
      const field = t(locale, "admin.quotaVersions.fieldMonthlyCredits", { plan: "Pro" });
      expect(field).toContain("Pro");
      expect(field).toContain("Credits");
      expect(field).not.toContain("RP");
      const ceiling = t(locale, "admin.quotaVersions.detailsCeiling", { plan: "Pro", credits: 1000 });
      expect(ceiling).toContain("1000");
      expect(ceiling).toContain("Credits");
      expect(ceiling).not.toContain("RP");
      expect(t(locale, "admin.quotaVersions.monthlyCreditsDerived", { rp: 20000 })).toContain("20000");
      expect(t(locale, "admin.quotaVersions.detailsCeilingRp", { rp: 20000 })).toContain("RP");
      expect(t(locale, "admin.quotaVersions.monthlyCreditsHint")).not.toHaveLength(0);
      expect(t(locale, "admin.quotaVersions.monthlyCreditsWhole")).not.toHaveLength(0);
      expect(t(locale, "admin.quotaVersions.monthlyCreditsDomain")).not.toHaveLength(0);
      expect(t(locale, "admin.quotaVersions.monthlyCreditsUncovered", { plan: "Pro" })).toContain("Pro");
      expect(t(locale, "admin.quotaVersions.monthlyCreditsLegacy", { rp: 2001, rate: 20 })).toContain("2001");
      const unrepresentable = t(locale, "admin.quotaVersions.detailsCeilingUnrepresentable", {
        plan: "Pro",
        rp: 2001,
        rate: 20,
      });
      expect(unrepresentable).toContain("Pro");
      expect(unrepresentable).toContain("2001");
    }
    expect(t("en", "admin.quotaVersions.fieldMonthlyCredits", { plan: "Pro" })).not.toBe(
      t("zh_CN", "admin.quotaVersions.fieldMonthlyCredits", { plan: "Pro" }),
    );
  });

  test("effective-date copy explains immediate quotes versus next UTC month adoption in EN and ZH", () => {
    const enHint = t("en", "admin.quotaVersions.effectiveFromHint");
    expect(enHint).toContain("today or earlier");
    expect(enHint).toContain("Free");
    expect(enHint).toContain("renewed");
    expect(enHint).toContain("UTC month");
    expect(enHint).toContain("next");
    const zhHint = t("zh_CN", "admin.quotaVersions.effectiveFromHint");
    expect(zhHint).toContain("今天或更早");
    expect(zhHint).toContain("Free");
    expect(zhHint).toContain("续费");
    expect(zhHint).toContain("UTC");
    for (const locale of LOCALES) {
      const preview = t(locale, "admin.quotaVersions.previewStartsOn", { date: "2027-01-01" });
      expect(preview).toContain("2027-01-01");
      expect(preview).not.toContain("current month keeps");
      expect(t(locale, "admin.quotaVersions.effectiveFromJudges", { date: "2027-01-01" })).toContain(
        "2027-01-01",
      );
    }
  });
});

describe("workspace MCP borderless FlowSection copy", () => {
  test("section headings, hints, client tab labels, and copy a11y labels resolve in both locales", () => {
    const keys = [
      "workspace.mcpTokensEndpointLabel",
      "workspace.mcpTokensEndpointHint",
      "workspace.mcpTokensConnectHeading",
      "workspace.mcpTokensConnectCopyAria",
      "workspace.mcpTokensApiKeyHeading",
      "workspace.mcpTokensApiKeyDescription",
      "workspace.mcpTokensLabelField",
    ] as const;
    for (const key of keys) {
      for (const locale of LOCALES) {
        const value = t(locale, key, key === "workspace.mcpTokensConnectCopyAria" ? { client: "Cursor" } : undefined);
        expect(value.trim().length, `${locale} ${key}`).toBeGreaterThan(0);
      }
      expect(t("en", key, { client: "Cursor" })).not.toBe(t("zh_CN", key, { client: "Cursor" }));
    }
    const enClients = [
      t("en", "workspace.mcpTokensConnectClaudeLabel"),
      t("en", "workspace.mcpTokensConnectCursorLabel"),
      t("en", "workspace.mcpTokensConnectCodexLabel"),
    ];
    expect(new Set(enClients).size).toBe(3);
    expect(t("zh_CN", "workspace.mcpTokensEndpointLabel")).toContain("MCP");
  });
});
