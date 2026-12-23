import { useEffect, useRef, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { initLocaleMessages } from "../../src/i18n/load";
import { t } from "../../src/i18n";
import type { Locale } from "../../src/i18n/resolve";
import type { SpaBoot } from "../../src/spa/boot";
import { Layout } from "../../src/spa/Layout";
import { clearQueryCache } from "../../src/spa/query-cache";
import { useWorkspaceBilling } from "../../src/spa/workspace-billing";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { PullRequestDetail } from "../../src/spa/pages/PullRequestDetail";

/**
 * Deterministic visual harness for Track I2. All fixtures are synthetic and
 * locally generated; all fetch reads are answered from in-memory state. Product
 * components are mounted unmodified.
 */

const params = new URLSearchParams(window.location.search);

const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
  const raw = params.get(name);
  return raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
};

type Surface =
  | "plan-usage"
  | "billing"
  | "pill"
  | "modal"
  | "modal-past-due"
  | "modal-member"
  | "pr-quota"
  | "pr-quota-bot"
  | "return-poll"
  | "return-arrived"
  | "return-timeout";

const surface = pick<Surface>(
  "surface",
  [
    "plan-usage",
    "billing",
    "pill",
    "modal",
    "modal-past-due",
    "modal-member",
    "pr-quota",
    "pr-quota-bot",
    "return-poll",
    "return-arrived",
    "return-timeout",
  ],
  "plan-usage",
);

const viewportParam = params.get("viewport") ?? "1440x900";
const viewportMatch = /^(\d+)x(\d+)$/.exec(viewportParam);
const viewport = viewportMatch
  ? { width: Number(viewportMatch[1]), height: Number(viewportMatch[2]) }
  : { width: 1440, height: 900 };

const theme = pick("theme", ["dark", "light"] as const, "dark");
const locale = pick("locale", ["en", "zh_CN"] as const, "en") as Locale;
const rawPlan = params.get("plan") ?? "pro";
const plan = ["free", "pro", "past_due", "unlimited", "self-hosted"].includes(rawPlan) ? rawPlan : "pro";
const deploymentParam = params.get("deployment");
const deploymentMode =
  plan === "self-hosted" || deploymentParam === "self-hosted" ? "self-hosted" : "saas";
const effectivePlanId =
  deploymentMode === "self-hosted" || plan === "unlimited" ? (plan === "unlimited" ? "unlimited" : null) : plan === "free" ? "free" : "pro";

const surfaceRole = surface === "modal-member" ? "member" : null;
const role = surfaceRole ?? pick("role", ["owner", "admin", "member"] as const, "owner");
const canManage = role === "owner" || role === "admin";
const pastDue = plan === "past_due" || surface === "modal-past-due";

const thresholdParam = Number(params.get("threshold") ?? "22");
const lowBalanceWarningPercent =
  Number.isInteger(thresholdParam) && thresholdParam >= 1 && thresholdParam <= 99 ? thresholdParam : 22;

const balanceParam = params.get("balance") ?? "healthy";
const computeBalance = (): { balanceMicros: number; usedMicros: number } => {
  const total = 100_000_000;
  if (/^\d+$/.test(balanceParam)) return { balanceMicros: Number(balanceParam), usedMicros: total };
  if (balanceParam === "exhausted") return { balanceMicros: 0, usedMicros: total };
  if (balanceParam === "low") {
    const used = Math.min(total - 2_000_000, Math.floor((total * lowBalanceWarningPercent) / 100) + 5_000_000);
    return { balanceMicros: total - used, usedMicros: used };
  }
  const used = Math.max(1_000_000, Math.floor((total * lowBalanceWarningPercent) / 100) - 4_000_000);
  return { balanceMicros: total - used, usedMicros: used };
};
const balances = computeBalance();

const workspaceRef = "ws_synth_visual";
const PR_NUMBER = 42;
const PR_KEY = `synth/web/${PR_NUMBER}`;
const VALID_FROM = `/dashboard/${encodeURIComponent(workspaceRef)}/repos/1?tab=pull-requests&pr=synth%2Fweb%2F${PR_NUMBER}`;

const targetUrlForSurface = (): string => {
  if (surface === "billing") return `/dashboard/${workspaceRef}/settings?tab=billing`;
  if (surface === "pr-quota" || surface === "pr-quota-bot") {
    return `/dashboard/${workspaceRef}/repos/1?tab=pull-requests&pr=${encodeURIComponent(PR_KEY)}`;
  }
  if (surface.startsWith("return-")) {
    return `/dashboard/${workspaceRef}/settings?tab=plan-usage&billing=topup_complete&from=${encodeURIComponent(VALID_FROM)}`;
  }
  return `/dashboard/${workspaceRef}/settings?tab=plan-usage`;
};

const targetPathAndSearch = targetUrlForSurface();
window.history.replaceState(null, "", targetPathAndSearch);

const boot: SpaBoot = {
  locale,
  login: "synthetic.visual",
  name: "Synthetic Visual User",
  workspaceRef: deploymentMode === "self-hosted" ? undefined : workspaceRef,
  deploymentMode,
  supportGrants: [],
  memberships:
    effectivePlanId === null
      ? []
      : [
          {
            id: workspaceRef,
            slug: "synth-visual",
            name: "Synth Visual Workspace",
            role,
            plan: effectivePlanId === "free" ? "Free" : effectivePlanId === "unlimited" ? "Unlimited" : "Pro",
            planId: effectivePlanId,
          },
        ],
};
(window as unknown as { __BOOT__: SpaBoot }).__BOOT__ = boot;

document.documentElement.dataset.theme = theme;
document.documentElement.dataset.surface = "workspace";
document.documentElement.dataset.viewport = `${viewport.width}x${viewport.height}`;
document.documentElement.lang = locale === "zh_CN" ? "zh-CN" : "en";
Object.defineProperty(window, "innerWidth", { configurable: true, value: viewport.width });
Object.defineProperty(window, "innerHeight", { configurable: true, value: viewport.height });

const PACKS = [
  {
    id: "pack_visual_entry",
    name: "Starter Bundle",
    priceCents: 1300,
    creditMicros: 44_000_000,
    maxQuantity: 9,
    sortOrder: 20,
    packVersionId: "pack_visual_entry:v1",
  },
  {
    id: "pack_visual_core",
    name: "Studio Bundle",
    priceCents: 3200,
    creditMicros: 128_000_000,
    maxQuantity: 6,
    sortOrder: 5,
    packVersionId: "pack_visual_core:v1",
  },
  {
    id: "pack_visual_scale",
    name: "Team Bundle",
    priceCents: 5800,
    creditMicros: 260_000_000,
    maxQuantity: 3,
    sortOrder: 10,
    packVersionId: "pack_visual_scale:v1",
  },
];

const billingBody = (balanceMicros: number) => ({
  workspaceId: workspaceRef,
  plan: {
    id: effectivePlanId ?? "pro",
    name: effectivePlanId === "free" ? "Free" : effectivePlanId === "unlimited" ? "Unlimited" : "Pro",
  },
  billingConfigured: true,
  subscription: {
    status: "active",
    paymentStatus: pastDue ? "past_due" : "current",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    graceUntil: pastDue ? new Date(Date.now() - 3_600_000).toISOString() : null,
  },
  credits: { balanceMicros, reservedMicros: 0, includedRemainingMicros: balanceMicros },
  lowBalanceWarningPercent,
  pendingFreeGrant: null,
  lots: [],
  ledger: [],
});

const failureRow =
  surface === "pr-quota-bot"
    ? {
        stage: "quota",
        error:
          "Review was skipped for this head: the shared review bot that reviews this repository has used up this month's allowance for this workspace. No review was published.",
        message: "Review delivery stopped at the quota.",
        error_code: "review.delivery.quota_exhausted",
        track_id: "synth/web#42@abc1234",
        created_at: "2026-12-20T10:00:00.000Z",
      }
    : {
        stage: "quota",
        error:
          "Review was skipped for this head: the workspace's Credits are exhausted; a workspace admin can top up Credits or manage billing in Mstar Inspector. No review was published.",
        message: "Review delivery stopped at the workspace quota.",
        error_code: "review.delivery.quota_exhausted",
        track_id: "synth/web#42@abc1234",
        created_at: "2026-12-20T10:00:00.000Z",
      };

let billingReads = 0;
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  const url = new URL(raw, window.location.origin);
  const path = url.pathname;
  const method = (init?.method ?? "GET").toUpperCase();

  if (method === "POST" && path.endsWith("/api/billing/top-up/checkout")) {
    return json({
      commandId: "cmd_visual_handoff",
      handoffUrl: "https://billing.example.test/handoff",
      payload: "eyJ2ZXJzaW9uIjoxLCJraW5kIjoidG9wdXAifQ",
      signature: "e".repeat(64),
    });
  }
  if (method === "POST" && path.endsWith("/api/billing/subscription/portal")) {
    return json({
      commandId: "cmd_visual_portal",
      handoffUrl: "https://billing.example.test/portal",
      payload: "eyJ2ZXJzaW9uIjoxLCJraW5kIjoicG9ydGFsIn0",
      signature: "f".repeat(64),
    });
  }
  if (path.endsWith("/api/billing/catalog")) {
    return json({ checkoutOpen: true, plans: [], packs: PACKS });
  }
  if (path.endsWith("/api/settings/review-usage")) {
    return json({
      month: "2026-12",
      sharedReviews: 4,
      ownReviews: 1,
      sharedBot: effectivePlanId === "free" ? "not-in-plan" : "available",
      plan: {
        id: effectivePlanId ?? "pro",
        name: effectivePlanId === "unlimited" ? "Unlimited" : effectivePlanId === "free" ? "Free" : "Pro",
      },
      usageBreakdown: { sharedCreditsMicros: balances.usedMicros, ownCreditsMicros: 0 },
      quota: null,
    });
  }
  if (path.endsWith("/api/billing/lots")) {
    return json({
      items: [
        {
          id: "lot_visual_topup",
          source: "top_up",
          grantedMicros: 64_000_000,
          remainingMicros: 50_000_000,
          expiresAt: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          status: "active",
        },
      ],
      nextCursor: null,
    });
  }
  if (path.endsWith("/api/billing/ledger")) return json({ items: [], nextCursor: null });
  if (path.endsWith("/api/billing")) {
    billingReads += 1;
    // Arrival surface: baseline 40 Credits on first read, +28 Credits on subsequent poll reads.
    const balance =
      surface === "return-arrived" && billingReads > 1
        ? balances.balanceMicros + 28_000_000
        : surface.startsWith("return-") && surface !== "return-arrived"
          ? 40_000_000
          : balances.balanceMicros;
    return json(billingBody(balance));
  }

  if (path.includes("/pull-requests/")) {
    if (path.endsWith("/failures")) return json({ items: [failureRow], total: 1, limit: 10 });
    if (path.endsWith("/findings")) return json({ items: [], total: 0, limit: 10 });
    if (path.endsWith("/reviews")) return json({ items: [], total: 0, limit: 10 });
    return json({
      pull_request: {
        number: PR_NUMBER,
        owner: "synth",
        repo: "web",
        title: "Add export button for reports",
        state: "open",
        head_sha: "aaa111bbb222",
        first_seen_at: "2026-12-20 08:00:00",
        last_seen_at: "2026-12-20 09:00:00",
        reviewing: { state: "none" },
      },
      counts: { findings: 0, reviews: 0, failures: 1, must_fix: 0 },
      latest_review: null,
    });
  }
  return json({ items: [], nextCursor: null });
}) as typeof fetch;

clearQueryCache();

function HarnessEffects() {
  const ctx = useWorkspaceBilling();
  const openedOnce = useRef(false);
  const tabClicked = useRef(false);

  useEffect(() => {
    const shouldOpenModal =
      surface === "modal" ||
      surface === "modal-past-due" ||
      params.get("modal") === "1";
    if (shouldOpenModal && !openedOnce.current) {
      openedOnce.current = true;
      ctx.openModal();
    }
  }, [ctx]);

  useEffect(() => {
    if (surface !== "pr-quota" && surface !== "pr-quota-bot") return;
    const timer = window.setTimeout(() => {
      if (tabClicked.current) return;
      const tab = [...document.querySelectorAll('[role="tab"]')].find((node) =>
        node.textContent?.includes(t(locale, "pullRequests.failures")),
      );
      if (tab instanceof HTMLButtonElement) {
        tabClicked.current = true;
        tab.click();
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, []);

  return null;
}

const prDetailProps = {
  locale,
  scope: { kind: "target", targetId: "1" },
  prKey: PR_KEY,
  prRef: { owner: "synth", repo: "web", number: PR_NUMBER },
  onBack: () => {},
  // Added by Task 4 (optional props on PullRequestDetail):
  deploymentMode,
  planId: effectivePlanId,
  canManage,
} as unknown as ComponentProps<typeof PullRequestDetail>;

function SurfaceBody() {
  const workspaceOnlyBoot = { ...boot, workspaceRef };
  if (surface === "pr-quota" || surface === "pr-quota-bot") {
    return (
      <div data-overflow-probe="pr-detail">
        <PullRequestDetail {...prDetailProps} />
      </div>
    );
  }
  const slot = surface === "billing" ? "billing-settings" : "plan-usage-settings";
  return (
    <div data-overflow-probe={slot}>
      <WorkspaceSettingsPage boot={workspaceOnlyBoot} />
    </div>
  );
}

function App() {
  return (
    <div data-overflow-probe="harness-root" className="min-h-svh bg-(--surface-page) text-(--text-primary)">
      <Layout boot={boot} pathname={window.location.pathname} flash={null}>
        <HarnessEffects />
        <SurfaceBody />
      </Layout>
    </div>
  );
}

const state = {
  surface,
  viewport,
  theme,
  locale,
  plan,
  deploymentMode,
  role,
  balance: balanceParam,
  lowBalanceWarningPercent,
};

(window as unknown as {
  __TOPUP_HARNESS__: {
    state: typeof state;
    measure: () => {
      viewport: { width: number; height: number };
      pageClientWidth: number;
      pageScrollWidth: number;
      pageOverflowPx: number;
      overflowProbeCount: number;
      overflowingProbes: Array<{ probe: string; clientWidth: number; scrollWidth: number; overflowPx: number }>;
    };
  };
}).__TOPUP_HARNESS__ = {
  state,
  measure: () => {
    const root = document.documentElement;
    const clientWidth = root.clientWidth || window.innerWidth;
    const probeNodes = [...document.querySelectorAll<HTMLElement>("[data-overflow-probe]")];
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      pageClientWidth: clientWidth,
      pageScrollWidth: root.scrollWidth,
      pageOverflowPx: Math.max(0, root.scrollWidth - clientWidth),
      overflowProbeCount: probeNodes.length,
      overflowingProbes: probeNodes
        .map((node) => ({
          probe: node.dataset["overflowProbe"] ?? "",
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          overflowPx: Math.max(0, node.scrollWidth - node.clientWidth),
        }))
        .filter((entry) => entry.overflowPx > 0),
    };
  },
};

await initLocaleMessages(locale, "workspace");

const container = document.getElementById("harness-root")!;
createRoot(container).render(<App />);
