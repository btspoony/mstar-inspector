import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { App as AdminApp } from "../../src/spa/admin/main";
import { FixPromptDrawer } from "../../src/spa/components/FixPromptDrawer";
import { HomePage } from "../../src/spa/pages/HomePage";
import { PullRequestDetail, PullRequestDetailView, type RecordSections } from "../../src/spa/pages/PullRequestDetail";
import type {
  PullRequestDetail as PullRequestDetailPayload,
  PullRequestFailure,
  PullRequestFinding,
  PullRequestHead,
  PullRequestReview,
  ReadScope,
} from "../../src/spa/pages/data";
import { clearQueryCache } from "../../src/spa/query-cache";

export const ATELIER_U2_VIEWS = ["pr-detail", "fix-prompt-drawer", "home", "admin"] as const;
export type AtelierU2View = (typeof ATELIER_U2_VIEWS)[number];

export const ATELIER_U2_THEMES = ["dark", "light"] as const;
export type AtelierU2Theme = (typeof ATELIER_U2_THEMES)[number];

export const ATELIER_U2_LOCALES = ["en", "zh_CN"] as const;
export type AtelierU2Locale = (typeof ATELIER_U2_LOCALES)[number];

export const ATELIER_U2_VIEWPORTS = ["1440x900", "375x812"] as const;
export type AtelierU2Viewport = (typeof ATELIER_U2_VIEWPORTS)[number];

export type AtelierU2Config = {
  view: AtelierU2View;
  theme: AtelierU2Theme;
  locale: AtelierU2Locale;
  viewport: AtelierU2Viewport;
};

export type AtelierU2ScenarioEntry = AtelierU2Config & { search: string };

export type AtelierU2Measure = {
  documentOverflow: number;
  containerOverflows: Array<{ slot: string; overflow: number }>;
};

export type AtelierU2Environment = {
  config: AtelierU2Config;
  boot: SpaBoot;
  restore: () => void;
};

declare global {
  interface Window {
    __ATELIER_U2_HARNESS__?: {
      config: AtelierU2Config;
      measure: () => AtelierU2Measure;
    };
  }
}

const pick = <T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T =>
  raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

export function parseAtelierU2Config(search: string): AtelierU2Config {
  const params = new URLSearchParams(search);
  return {
    view: pick(params.get("view"), ATELIER_U2_VIEWS, "pr-detail"),
    theme: pick(params.get("theme"), ATELIER_U2_THEMES, "dark"),
    locale: pick(params.get("locale"), ATELIER_U2_LOCALES, "en"),
    viewport: pick(params.get("viewport"), ATELIER_U2_VIEWPORTS, "1440x900"),
  };
}

function buildAtelierU2ScenarioTable(): AtelierU2ScenarioEntry[] {
  const table: AtelierU2ScenarioEntry[] = [];
  for (const view of ATELIER_U2_VIEWS) {
    for (const theme of ATELIER_U2_THEMES) {
      for (const locale of ATELIER_U2_LOCALES) {
        for (const viewport of ATELIER_U2_VIEWPORTS) {
          const config: AtelierU2Config = { view, theme, locale, viewport };
          table.push({ ...config, search: `?${new URLSearchParams(config).toString()}` });
        }
      }
    }
  }
  return table;
}

export const ATELIER_U2_SCENARIO_TABLE: readonly AtelierU2ScenarioEntry[] =
  buildAtelierU2ScenarioTable();

export function measureAtelierU2(doc: Document = document): AtelierU2Measure {
  const root = doc.documentElement;
  const probes = Array.from(
    doc.querySelectorAll('[data-overflow-probe], [data-slot="fix-prompt-drawer"]'),
  );
  return {
    documentOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    containerOverflows: probes.map((el, index) => {
      const explicit = el.getAttribute("data-overflow-probe");
      const named = explicit !== null && explicit !== "" && explicit !== "true" ? explicit : null;
      const slot = named ?? el.getAttribute("data-slot") ?? `probe-${index}`;
      return { slot, overflow: Math.max(0, el.scrollWidth - el.clientWidth) };
    }),
  };
}

const WORKSPACE_REF = "atelier-synth";
const OWNER = "synth-labs";
const REPO = "web";
const NUMBER = 418;
const HEAD_SHA = "b7c9d2e418ab";
const PR_KEY = `${OWNER}/${REPO}/${NUMBER}`;
const SCOPE: ReadScope = { kind: "target", targetId: "tgt_1" };

const PR_ROW: PullRequestHead = {
  number: NUMBER,
  owner: OWNER,
  repo: REPO,
  title: "Bind session tokens and parameterize workspace export queries",
  state: "open",
  head_sha: HEAD_SHA,
  first_seen_at: "2026-12-27 10:00:00",
  last_seen_at: "2026-12-28 09:30:00",
  reviewing: { state: "none" },
};

const FINDINGS_ITEMS: PullRequestFinding[] = [
  {
    finding_id: "f-synth-1",
    severity: "must-fix",
    title: "Use a parameterized query for workspace export filter",
    file_path: "src/export/query.ts",
    line: 42,
    body: "String interpolation reaches the SQL engine when the filter is user supplied.",
    review_round: 2,
  },
  {
    finding_id: "f-synth-2",
    severity: "must-fix",
    title: "Verify webhook signature before mutating workspace state",
    file_path: "src/webhooks/handler.ts",
    line: 88,
    body: "Unsigned requests can currently reach the state transition branch.",
    review_round: 2,
  },
  {
    finding_id: "f-synth-3",
    severity: "should-fix",
    title: "Set HttpOnly and SameSite on session cookie",
    file_path: "src/auth/session.ts",
    line: 104,
    body: "The refresh cookie is set with secure only.",
    review_round: 1,
  },
  {
    finding_id: "f-synth-4",
    severity: "nit",
    title: "Rename tmp variable to pendingToken",
    file_path: "src/auth/token.ts",
    line: 19,
    body: "Clearer local name for readers.",
    review_round: 1,
  },
];

const REVIEW_ITEMS: PullRequestReview[] = [
  {
    verdict: "needs fixes",
    model: "synth-model",
    provider: "openrouter",
    reviewed_at: "2026-12-28 09:30:00",
    head_sha: HEAD_SHA,
    round: 2,
    duration_ms: 48_000,
    severity_counts: { "must-fix": 2, "should-fix": 1, nit: 1 },
  },
];

const FAILURE_ITEMS: PullRequestFailure[] = [];

const DETAIL_BODY: PullRequestDetailPayload = {
  pull_request: PR_ROW,
  counts: { findings: 4, reviews: REVIEW_ITEMS.length, failures: 0, must_fix: 2 },
  latest_review: {
    verdict: REVIEW_ITEMS[0]!.verdict,
    model: REVIEW_ITEMS[0]!.model,
    provider: REVIEW_ITEMS[0]!.provider,
    reviewed_at: REVIEW_ITEMS[0]!.reviewed_at,
    head_sha: REVIEW_ITEMS[0]!.head_sha,
  },
};

const sectionPage = <T,>(items: readonly T[], limit = 10) => ({
  items: items.slice(0, limit),
  total: items.length,
  dropped: 0,
});

const SYNTH_FINDINGS_PAGE = sectionPage(FINDINGS_ITEMS);
const SYNTH_REVIEWS_PAGE = sectionPage(REVIEW_ITEMS);
const SYNTH_FAILURES_PAGE = sectionPage(FAILURE_ITEMS);
const HARNESS_RECORDS: RecordSections = {
  findings: { offset: 0, severity: "", status: "ok", page: SYNTH_FINDINGS_PAGE, newest: SYNTH_FINDINGS_PAGE },
  reviews: { offset: 0, severity: "", status: "ok", page: SYNTH_REVIEWS_PAGE, newest: SYNTH_REVIEWS_PAGE },
  failures: { offset: 0, severity: "", status: "ok", page: SYNTH_FAILURES_PAGE, newest: SYNTH_FAILURES_PAGE },
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function pageSlice<T>(items: readonly T[], url: URL, defaultLimit: number) {
  const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
  const limit = Math.max(1, Number(url.searchParams.get("limit") ?? String(defaultLimit)) || defaultLimit);
  return { items: items.slice(offset, offset + limit), total: items.length, limit };
}

function buildBoot(config: AtelierU2Config): SpaBoot {
  return {
    locale: config.locale as Locale,
    login: "synth-dana",
    name: "Synth Dana",
    workspaceRef: WORKSPACE_REF,
    deploymentMode: "saas",
    supportGrants: [],
    memberships: [
      {
        id: WORKSPACE_REF,
        slug: WORKSPACE_REF,
        name: "Atelier Synth Workspace",
        role: "owner",
        plan: "Pro",
        planId: "pro",
      },
    ],
  };
}

export function installAtelierU2Environment(search: string): AtelierU2Environment {
  const config = parseAtelierU2Config(search);
  const boot = buildBoot(config);
  const [width, height] = config.viewport.split("x").map(Number);

  window.history.replaceState(
    null,
    "",
    config.view === "home"
      ? "/"
      : config.view === "admin"
        ? "/_internal_admin/flags"
        : `/dashboard/${WORKSPACE_REF}/prs?pr=${encodeURIComponent(PR_KEY)}`,
  );
  const bootWindow = window as unknown as { __BOOT__?: SpaBoot };
  bootWindow.__BOOT__ = boot;
  clearQueryCache();

  document.documentElement.dataset.theme = config.theme;
  document.documentElement.dataset.surface = config.view === "admin" ? "ops" : "workspace";
  document.documentElement.dataset.viewport = config.viewport;
  document.documentElement.lang = config.locale === "zh_CN" ? "zh-CN" : "en";
  try {
    window.localStorage.setItem("mstar-theme", config.theme);
    window.localStorage.setItem("mstar.dashboard.theme", config.theme);
  } catch {
    // Storage unavailable: data-theme already carries the choice.
  }
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw, "http://127.0.0.1");
    const path = url.pathname;
    if (path.endsWith("/feedback")) return json({ items: [] });
    if (path.endsWith("/findings")) {
      const severity = url.searchParams.get("severity");
      const rows = severity ? FINDINGS_ITEMS.filter((row) => row.severity === severity) : FINDINGS_ITEMS;
      return json(pageSlice(rows, url, 10));
    }
    if (path.endsWith("/reviews")) return json(pageSlice(REVIEW_ITEMS, url, 10));
    if (path.endsWith("/failures")) return json(pageSlice(FAILURE_ITEMS, url, 10));
    if (/pull-requests\/[^/]+\/[^/]+\/\d+$/.test(path)) return json(DETAIL_BODY);
    if (path.endsWith("/api/billing/catalog")) return json({ packs: [] });
    if (path.endsWith("/api/billing")) return json({});
    if (path === "/_internal_admin/api/flags") {
      return json({
        flags: [
          { key: "review_global", enabled: true },
          { key: "signup_open", enabled: true },
          { key: "workspace_creation_open", enabled: false },
        ],
      });
    }
    return json({});
  }) as typeof fetch;

  const prevWindowFetch = window.fetch;
  const prevGlobalFetch = globalThis.fetch;
  window.fetch = fetchImpl;
  globalThis.fetch = fetchImpl;

  window.__ATELIER_U2_HARNESS__ = {
    config,
    measure: () => measureAtelierU2(),
  };

  return {
    config,
    boot,
    restore() {
      window.fetch = prevWindowFetch;
      globalThis.fetch = prevGlobalFetch;
      delete window.__ATELIER_U2_HARNESS__;
    },
  };
}

function DrawerViewFixture({ config }: { config: AtelierU2Config }) {
  const [drawerOpen, setDrawerOpen] = useState(true);
  return (
    <div data-overflow-probe="pr-detail" className="flex min-w-0 flex-col">
      <PullRequestDetailView
        locale={config.locale}
        detail={DETAIL_BODY}
        scope={SCOPE}
        records={HARNESS_RECORDS}
        onEnsureSection={() => {}}
        onLoadPage={() => {}}
      />
      <FixPromptDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        locale={config.locale}
        pr={{ owner: OWNER, repo: REPO, number: NUMBER, headSha: HEAD_SHA }}
        scope={SCOPE}
        counts={DETAIL_BODY.counts}
      />
    </div>
  );
}

export function AtelierU2HarnessApp({ boot, config }: { boot: SpaBoot; config: AtelierU2Config }) {
  if (config.view === "home") {
    return (
      <div data-overflow-probe="home-page" className="min-w-0">
        <HomePage boot={boot} />
      </div>
    );
  }
  if (config.view === "admin") {
    return (
      <div data-overflow-probe="admin-shell" className="min-w-0">
        <AdminApp />
      </div>
    );
  }

  let body: ReactNode;
  switch (config.view) {
    case "pr-detail":
      body = (
        <PullRequestDetail
          locale={boot.locale}
          scope={SCOPE}
          prKey={PR_KEY}
          prRef={{ owner: OWNER, repo: REPO, number: NUMBER }}
          onBack={() => {}}
        />
      );
      break;
    case "fix-prompt-drawer":
      body = <DrawerViewFixture config={config} />;
      break;
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-6xl flex-col p-4 sm:p-6">
      <div data-overflow-probe="page-content" className="flex min-w-0 flex-col">
        {body}
      </div>
    </main>
  );
}

if (typeof document !== "undefined" && document.getElementById("harness-root") !== null) {
  const env = installAtelierU2Environment(window.location.search);
  void initLocaleMessages(env.boot.locale, env.config.view === "admin" ? "admin" : "workspace").then(() => {
    const container = document.getElementById("harness-root")!;
    createRoot(container).render(<AtelierU2HarnessApp boot={env.boot} config={env.config} />);
  });
}
