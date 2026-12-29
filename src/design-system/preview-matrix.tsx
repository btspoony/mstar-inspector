import type { ReactElement, ReactNode } from "react";

import { t, type DictionaryKey, type Locale } from "../i18n";
import { DataTable } from "../spa/components/DataTable";
import { GroupCard, GroupCardBody, GroupCardHeader } from "../spa/components/GroupCard";
import { LongListPagination } from "../spa/components/LongListPagination";
import { MetricBand } from "../spa/components/MetricBand";
import { PageHeader } from "../spa/components/PageHeader";
import { SettingsRow } from "../spa/components/SettingsRow";
import { Button } from "./primitives";
import { SettingsCard, StatusBadge, type StatusTone } from "./patterns";

const PREVIEW_PROTOTYPES = [
  "list",
  "settings-row",
  "subscription-usage",
  "entity-detail",
] as const;
type PreviewPrototype = (typeof PREVIEW_PROTOTYPES)[number];

const PREVIEW_PLAN_STATES = ["free", "pro", "unlimited", "self-hosted"] as const;
type PreviewPlanState = (typeof PREVIEW_PLAN_STATES)[number];

const PREVIEW_THEMES = ["light", "dark"] as const;
type PreviewTheme = (typeof PREVIEW_THEMES)[number];

type PreviewCell = {
  readonly id: string;
  readonly prototype: PreviewPrototype;
  readonly planState: PreviewPlanState;
  readonly theme: PreviewTheme;
  readonly label: string;
};

const PROTOTYPE_TITLES: Readonly<Record<PreviewPrototype, string>> = {
  list: "List page",
  "settings-row": "Settings-row page",
  "subscription-usage": "Subscription and usage page",
  "entity-detail": "Entity-detail page",
};

const PLAN_TITLES: Readonly<Record<PreviewPlanState, string>> = {
  free: "Free",
  pro: "Pro",
  unlimited: "Unlimited",
  "self-hosted": "Self-hosted",
};

const THEME_TITLES: Readonly<Record<PreviewTheme, string>> = {
  light: "Light",
  dark: "Dark",
};

const previewCellId = (
  prototype: PreviewPrototype,
  planState: PreviewPlanState,
  theme: PreviewTheme,
): string => `${prototype}:${planState}:${theme}`;

const previewCellLabel = (
  prototype: PreviewPrototype,
  planState: PreviewPlanState,
  theme: PreviewTheme,
): string => `${PROTOTYPE_TITLES[prototype]} · ${PLAN_TITLES[planState]} · ${THEME_TITLES[theme]}`;

export const PREVIEW_MATRIX_CELLS: readonly PreviewCell[] = PREVIEW_PROTOTYPES.flatMap((prototype) =>
  PREVIEW_PLAN_STATES.flatMap((planState) =>
    PREVIEW_THEMES.map((theme) => ({
      id: previewCellId(prototype, planState, theme),
      prototype,
      planState,
      theme,
      label: previewCellLabel(prototype, planState, theme),
    })),
  ),
);

const LOCALE: Locale = "en";
const CREDIT_MICROS_PER_CREDIT = 1_000_000;
const NOOP = (): void => {};

const formatCreditMicros = (micros: number): string =>
  `${(micros / CREDIT_MICROS_PER_CREDIT).toFixed(2)} Credits`;

const creditNumber = (micros: number): string => formatCreditMicros(micros).replace(/ Credits$/, "");

const formatSignedCreditMicros = (micros: number): string =>
  `${micros < 0 ? "-" : "+"}${formatCreditMicros(Math.abs(micros))}`;

function formatAbsoluteUtc(stamp: string): string {
  const normalized = stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return stamp;
  return `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function nextUtcMonthStart(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (match === null) return month;
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (monthNumber === 12) return `${year + 1}-01-01`;
  return `${year}-${String(monthNumber + 1).padStart(2, "0")}-01`;
}

type PlanFixture = {
  readonly label: string;
  readonly memberLimit: number | null;
  readonly deploymentMode: "saas" | "self-hosted";
  readonly headerTone: StatusTone | null;
};

const PLAN_FIXTURES: Readonly<Record<PreviewPlanState, PlanFixture>> = {
  free: { label: "Free", memberLimit: 15, deploymentMode: "saas", headerTone: "neutral" },
  pro: { label: "Pro", memberLimit: 50, deploymentMode: "saas", headerTone: "accent" },
  unlimited: { label: "Unlimited", memberLimit: null, deploymentMode: "saas", headerTone: "success" },
  "self-hosted": {
    label: "Self-hosted",
    memberLimit: null,
    deploymentMode: "self-hosted",
    headerTone: null,
  },
};

function PreviewCellFrame({
  cell,
  children,
}: {
  readonly cell: PreviewCell;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <article
      data-preview-cell={cell.id}
      data-prototype={cell.prototype}
      data-plan-state={cell.planState}
      data-theme={cell.theme}
      data-preview-label={cell.label}
      className="preview-cell"
    >
      <p className="preview-cell-label" data-preview-label-text={cell.label}>
        {cell.label}
      </p>
      {children}
    </article>
  );
}

type MemberPreview = {
  readonly login: string;
  readonly roleKey: DictionaryKey;
  readonly joined: string;
  readonly isYou?: boolean;
};

const MEMBER_COUNT = 12;
const MEMBERS: readonly MemberPreview[] = [
  { login: "bibi", roleKey: "members.role.owner", joined: "2026-09-01", isYou: true },
  { login: "lin-dev", roleKey: "members.role.admin", joined: "2026-10-04" },
  { login: "octo-review", roleKey: "members.role.member", joined: "2026-11-18" },
];

function seatChipLabel(planState: PreviewPlanState): string {
  const plan = PLAN_FIXTURES[planState];
  if (plan.deploymentMode === "saas" && plan.memberLimit !== null && plan.memberLimit > 0) {
    return t(LOCALE, "members.memberSeats", { count: MEMBER_COUNT, limit: plan.memberLimit });
  }
  return String(MEMBER_COUNT);
}

function renderListPage(cell: PreviewCell): ReactElement {
  const seatLabel = seatChipLabel(cell.planState);
  return (
    <PreviewCellFrame cell={cell}>
      <div className="flex min-h-full flex-col">
        <PageHeader
          title={t(LOCALE, "members.heading")}
          description={t(LOCALE, "members.visibleToMembers")}
        />
        <div className="flex flex-col gap-(--spacing-4) p-(--spacing-6)">
          <SettingsCard
            dataRegion="list-members"
            title={t(LOCALE, "members.membersLabel")}
            badge={
              <span data-slot="seat-chip">
                <StatusBadge tone="neutral" strength="soft" className="tabular-nums">
                  {seatLabel}
                </StatusBadge>
              </span>
            }
            action={
              <Button type="button" size="sm">
                {t(LOCALE, "members.inviteButton")}
              </Button>
            }
            flush
          >
            <DataTable<MemberPreview>
              bare
              scrollable
              columns={[
                {
                  header: t(LOCALE, "members.membersLabel"),
                  cell: (member) => (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-medium text-(--text-primary)">
                        {member.login}
                      </span>
                      {member.isYou ? (
                        <span className="text-xs text-(--text-muted)">
                          ({t(LOCALE, "members.you")})
                        </span>
                      ) : null}
                    </span>
                  ),
                },
                {
                  header: t(LOCALE, "members.roleLabel"),
                  cell: (member) => (
                    <StatusBadge
                      tone={member.roleKey === "members.role.owner" ? "accent" : "neutral"}
                      strength="quiet"
                    >
                      {t(LOCALE, member.roleKey)}
                    </StatusBadge>
                  ),
                },
                {
                  header: t(LOCALE, "members.tableJoined"),
                  align: "right",
                  cell: (member) => (
                    <span className="font-mono text-xs tabular-nums">{member.joined}</span>
                  ),
                },
                {
                  header: t(LOCALE, "members.tableActions"),
                  align: "right",
                  cell: () => <span className="text-xs text-(--text-muted)">—</span>,
                },
              ]}
              rows={MEMBERS.slice(0, 3)}
              rowKey={(member) => member.login}
            />
          </SettingsCard>
        </div>
      </div>
    </PreviewCellFrame>
  );
}

const saveWorkspaceName = async (next: string) => ({
  ok: true as const,
  message: t(LOCALE, "workspace.nameSaved"),
  value: next,
});

function renderSettingsRowPage(cell: PreviewCell): ReactElement {
  const plan = PLAN_FIXTURES[cell.planState];
  return (
    <PreviewCellFrame cell={cell}>
      <div className="flex min-h-full flex-col">
        <PageHeader
          title={t(LOCALE, "workspace.settingsHeading")}
          description="Workspace identity, default review policy and danger zone."
          actions={
            plan.headerTone === null ? undefined : (
              <StatusBadge tone={plan.headerTone} strength="soft">
                {plan.label}
              </StatusBadge>
            )
          }
        />
        <div className="flex flex-col gap-(--spacing-4) p-(--spacing-6)">
          <SettingsCard
            title={t(LOCALE, "workspace.settingsHeading")}
            subtitle="Unified .pn settings card grammar."
            badge={
              <StatusBadge tone={plan.headerTone ?? "neutral"} strength="soft">
                {plan.label}
              </StatusBadge>
            }
            action={
              <Button type="button" variant="outline" size="sm">
                {t(LOCALE, "common.save")}
              </Button>
            }
            flush
          >
            <SettingsRow
              locale={LOCALE}
              id="preview-workspace-name"
              title={t(LOCALE, "workspace.nameHeading")}
              description={t(LOCALE, "workspace.nameDescription")}
              value="Northstar"
              onSave={saveWorkspaceName}
            />
            <SettingsRow
              locale={LOCALE}
              id="preview-workspace-default-policy"
              title={t(LOCALE, "workspace.defaultPolicyHeading")}
              description={t(LOCALE, "workspace.defaultPolicyDescription")}
              value={t(LOCALE, "targets.allRepositories")}
              action={
                <a
                  href="#workspace-default-policy"
                  className="text-sm font-medium text-(--tone-accent-fg) hover:underline"
                >
                  {t(LOCALE, "workspace.defaultPolicyLink")}
                </a>
              }
            />
          </SettingsCard>
          <SettingsCard
            title="Review history"
            subtitle="px-4 py-3.5 rows, spaced severity counts, inline Shared badge."
            flush
          >
            <ul className="m-0 flex list-none flex-col p-0">
              <li className="flex flex-wrap items-center justify-between gap-3.5 border-b border-(--border-subtle) px-4 py-3.5 last:border-b-0 max-sm:flex-col max-sm:items-start max-sm:gap-2.5">
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="rounded-(--radius-control) border border-(--border-subtle) px-1.5 py-0.5 font-mono text-xs text-(--text-secondary)">
                      Round 2
                    </span>
                    <StatusBadge tone="success" strength="soft">
                      ship it
                    </StatusBadge>
                    <div
                      data-slot="review-counts"
                      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-(--text-secondary)"
                    >
                      <span>
                        Must fix <span className="font-mono tabular-nums">0</span>
                      </span>
                      <span>
                        Should fix <span className="font-mono tabular-nums">0</span>
                      </span>
                      <span className="text-(--tone-accent-fg)">
                        May fix <span className="font-mono tabular-nums">2</span>
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-(--text-muted)">
                    <span className="font-mono">a4c9f12</span>
                    <span>·</span>
                    <span className="font-mono">opencode-go/deepseek-v4.1-flash</span>
                    <span>·</span>
                    <span>1m 5s</span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3 max-sm:w-full max-sm:justify-between">
                  <span className="inline-flex min-w-8 items-center justify-center rounded-(--radius-control) border border-(--tone-success-border) bg-(--tone-success-bg) px-1.5 py-0.5 font-mono text-xs font-semibold text-(--tone-success-fg) tabular-nums">
                    94
                  </span>
                  <span className="min-w-12 text-right text-xs text-(--text-faint)">Just now</span>
                </div>
              </li>
            </ul>
          </SettingsCard>
          <SettingsCard
            title="Members"
            badge={
              <span className="inline-flex items-center rounded-(--radius-pill) border border-(--border-default) bg-(--surface-inset) px-2 py-0.5 font-mono text-xs tabular-nums text-(--text-secondary)">
                3 / 10
              </span>
            }
            action={
              <Button type="button" size="sm">
                Invite member
              </Button>
            }
            flush
          >
            <DataTable<MemberPreview>
              bare
              scrollable
              columns={[
                {
                  header: "Member",
                  cell: (member) => (
                    <span className="font-mono text-sm font-medium text-(--text-primary)">
                      {member.login}
                    </span>
                  ),
                },
                {
                  header: "Role",
                  cell: (member) => (
                    <StatusBadge
                      tone={member.roleKey === "members.role.owner" ? "accent" : "neutral"}
                      strength="quiet"
                    >
                      {t(LOCALE, member.roleKey)}
                    </StatusBadge>
                  ),
                },
                { header: "Joined", cell: (member) => member.joined, align: "right" },
                {
                  header: "Actions",
                  cell: () => <span className="text-xs text-(--text-muted)">—</span>,
                  align: "right",
                },
              ]}
              rows={MEMBERS.slice(0, 2)}
              rowKey={(member) => member.login}
            />
          </SettingsCard>
          <SettingsCard title="Shared bots" subtitle="Inline soft badge only on shared bots." flush>
            <div className="flex flex-col">
              <div className="flex items-center justify-between gap-2 border-b border-(--border-subtle) px-5 py-3.5">
                <span className="flex flex-wrap items-center gap-2 text-sm text-(--text-primary)">
                  Deepseek v41f
                  <StatusBadge tone="accent" strength="soft">
                    Shared
                  </StatusBadge>
                </span>
                <span className="text-xs text-(--text-muted)">Wood</span>
              </div>
              <div className="flex items-center justify-between gap-2 px-5 py-3.5">
                <span className="text-sm text-(--text-primary)">Atelier Reviewer</span>
                <span className="text-xs text-(--text-muted)">Atelier Synth</span>
              </div>
            </div>
          </SettingsCard>
          <SettingsCard
            tone="danger"
            title={t(LOCALE, "workspace.deleteHeading")}
            subtitle={t(LOCALE, "workspace.deleteDescription")}
            flush
          >
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 max-sm:px-3.5 max-sm:py-3">
              <span className="text-sm text-(--tone-danger-fg)">
                {t(LOCALE, "workspace.deleteNameLabel", { name: "Northstar" })}
              </span>
              <Button type="button" variant="destructive" size="sm">
                {t(LOCALE, "workspace.deleteButton")}
              </Button>
            </div>
          </SettingsCard>
        </div>
      </div>
    </PreviewCellFrame>
  );
}

type LedgerKind = "grant" | "consume" | "expire" | "revoke" | "adjust";
type LotSource = "free" | "subscription" | "comp" | "top_up";

type PreviewLedgerRow = {
  readonly id: string;
  readonly kind: LedgerKind;
  readonly amountMicros: number;
  readonly lotSource: LotSource | null;
  readonly createdAt: string;
};

type PreviewLotRow = {
  readonly id: string;
  readonly source: LotSource;
  readonly remainingMicros: number;
  readonly grantedMicros: number;
  readonly expiresAt: string | null;
};

type SubscriptionStatus = "active" | "canceled" | "expired" | "refunded";

type SubscriptionFixture = {
  readonly planName: string;
  readonly month: string;
  readonly ownReviews: number;
  readonly sharedBot: "available" | "not-in-plan" | "not-designated";
  readonly sharedReviews: number;
  readonly sharedCreditsMicros: number;
  readonly ownCreditsMicros: number;
  readonly subscription: {
    readonly status: SubscriptionStatus;
    readonly paymentStatus: "past_due" | "ok";
    readonly cancelAtPeriodEnd: boolean;
    readonly currentPeriodStart: string | null;
    readonly currentPeriodEnd: string | null;
    readonly graceUntil: string | null;
  };
  readonly credits: {
    readonly balanceMicros: number;
    readonly reservedMicros: number;
  };
  readonly lots: readonly PreviewLotRow[];
  readonly ledger: readonly PreviewLedgerRow[];
};

const LEDGER_KIND_COPY: Readonly<Record<LedgerKind, DictionaryKey>> = {
  grant: "workspace.billingLedgerKindGrant",
  consume: "workspace.billingLedgerKindConsume",
  expire: "workspace.billingLedgerKindExpire",
  revoke: "workspace.billingLedgerKindRevoke",
  adjust: "workspace.billingLedgerKindAdjust",
};

const LOT_SOURCE_COPY: Readonly<Record<LotSource, DictionaryKey>> = {
  free: "workspace.billingLotSourceFree",
  subscription: "workspace.billingLotSourceSubscription",
  comp: "workspace.billingLotSourceComp",
  top_up: "workspace.billingLotSourceTopUp",
};

const SHARED_STATUS_COPY: Readonly<
  Record<SubscriptionFixture["sharedBot"], { readonly statusKey: DictionaryKey; readonly hintKey: DictionaryKey }>
> = {
  available: { statusKey: "workspace.usageAvailable", hintKey: "workspace.usageAvailable" },
  "not-in-plan": {
    statusKey: "workspace.usageNotInPlan",
    hintKey: "workspace.usageNotInPlanHint",
  },
  "not-designated": {
    statusKey: "workspace.usageNotDesignated",
    hintKey: "workspace.usageNotDesignatedHint",
  },
};

const STATUS_FACE: Readonly<
  Record<SubscriptionStatus, { readonly tone: StatusTone; readonly copy: DictionaryKey }>
> = {
  active: { tone: "success", copy: "workspace.billingStatusActive" },
  canceled: { tone: "warn", copy: "workspace.billingStatusCanceled" },
  expired: { tone: "danger", copy: "workspace.billingStatusExpired" },
  refunded: { tone: "danger", copy: "workspace.billingStatusRefunded" },
};

const SUBSCRIPTION_FIXTURES: Readonly<Record<PreviewPlanState, SubscriptionFixture>> = {
  free: {
    planName: "Free",
    month: "2026-12",
    ownReviews: 640,
    sharedBot: "not-in-plan",
    sharedReviews: 0,
    sharedCreditsMicros: 0,
    ownCreditsMicros: 32_000_000,
    subscription: {
      status: "active",
      paymentStatus: "ok",
      cancelAtPeriodEnd: false,
      currentPeriodStart: "2026-12-01",
      currentPeriodEnd: "2026-12-31",
      graceUntil: null,
    },
    credits: { balanceMicros: 68_000_000, reservedMicros: 0 },
    lots: [
      {
        id: "lot-free-2026-12",
        source: "free",
        remainingMicros: 68_000_000,
        grantedMicros: 100_000_000,
        expiresAt: "2027-01-01T00:00:00Z",
      },
    ],
    ledger: [
      {
        id: "ledger-free-1",
        kind: "grant",
        amountMicros: 100_000_000,
        lotSource: "free",
        createdAt: "2026-12-01T00:00:00Z",
      },
      {
        id: "ledger-free-2",
        kind: "consume",
        amountMicros: -50_000,
        lotSource: "free",
        createdAt: "2026-12-15T14:10:00Z",
      },
      {
        id: "ledger-free-3",
        kind: "consume",
        amountMicros: -50_000,
        lotSource: null,
        createdAt: "2026-12-16T09:30:00Z",
      },
    ],
  },
  pro: {
    planName: "Pro",
    month: "2026-12",
    ownReviews: 40,
    sharedBot: "available",
    sharedReviews: 1512,
    sharedCreditsMicros: 378_000_000,
    ownCreditsMicros: 2_000_000,
    subscription: {
      status: "active",
      paymentStatus: "past_due",
      cancelAtPeriodEnd: true,
      currentPeriodStart: "2026-12-01",
      currentPeriodEnd: "2026-12-31",
      graceUntil: "2026-12-19",
    },
    credits: { balanceMicros: 0, reservedMicros: 20_000_000 },
    lots: [
      {
        id: "lot-pro-2026-12",
        source: "subscription",
        remainingMicros: 0,
        grantedMicros: 400_000_000,
        expiresAt: "2027-01-01T00:00:00Z",
      },
    ],
    ledger: [
      {
        id: "ledger-pro-1",
        kind: "grant",
        amountMicros: 400_000_000,
        lotSource: "subscription",
        createdAt: "2026-12-01T00:00:00Z",
      },
      {
        id: "ledger-pro-2",
        kind: "consume",
        amountMicros: -250_000,
        lotSource: "subscription",
        createdAt: "2026-12-15T14:10:00Z",
      },
      {
        id: "ledger-pro-3",
        kind: "consume",
        amountMicros: -50_000,
        lotSource: "subscription",
        createdAt: "2026-12-16T09:30:00Z",
      },
    ],
  },
  unlimited: {
    planName: "Unlimited",
    month: "2026-12",
    ownReviews: 40,
    sharedBot: "available",
    sharedReviews: 1512,
    sharedCreditsMicros: 0,
    ownCreditsMicros: 0,
    subscription: {
      status: "active",
      paymentStatus: "ok",
      cancelAtPeriodEnd: false,
      currentPeriodStart: "2026-12-01",
      currentPeriodEnd: "2026-12-31",
      graceUntil: null,
    },
    credits: { balanceMicros: 0, reservedMicros: 0 },
    lots: [],
    ledger: [],
  },
  "self-hosted": {
    planName: "Self-hosted",
    month: "2026-12",
    ownReviews: 80,
    sharedBot: "not-in-plan",
    sharedReviews: 0,
    sharedCreditsMicros: 0,
    ownCreditsMicros: 0,
    subscription: {
      status: "active",
      paymentStatus: "ok",
      cancelAtPeriodEnd: false,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      graceUntil: null,
    },
    credits: { balanceMicros: 0, reservedMicros: 0 },
    lots: [],
    ledger: [],
  },
};

type AllowanceSummary = {
  readonly availableMicros: number;
  readonly usedMicros: number;
  readonly reservedMicros: number;
  readonly totalMicros: number;
  readonly usedFraction: number;
  readonly reservedFraction: number;
  readonly exhausted: boolean;
};

function deriveAllowance(fixture: SubscriptionFixture): AllowanceSummary {
  const usedMicros = fixture.sharedCreditsMicros + fixture.ownCreditsMicros;
  const reservedMicros = fixture.credits.reservedMicros;
  const availableMicros = Math.max(0, fixture.credits.balanceMicros - reservedMicros);
  const totalMicros = availableMicros + reservedMicros + usedMicros;
  const usedFraction = totalMicros > 0 ? Math.min(1, usedMicros / totalMicros) : 0;
  const reservedFraction =
    totalMicros > 0 ? Math.min(1 - usedFraction, reservedMicros / totalMicros) : 0;
  return {
    availableMicros,
    usedMicros,
    reservedMicros,
    totalMicros,
    usedFraction,
    reservedFraction,
    exhausted: availableMicros === 0,
  };
}

function deriveBreakdown(kind: "free" | "metered" | "unlimited", fixture: SubscriptionFixture) {
  const unlimited = kind === "unlimited";
  const metered = kind === "metered";
  const sharedAvailable = fixture.sharedBot === "available";
  const showCredits = !unlimited;
  return {
    showTooltip: metered,
    shared: {
      status: fixture.sharedBot,
      available: sharedAvailable,
      count: !sharedAvailable ? null : fixture.sharedReviews,
      creditsMicros: metered && sharedAvailable ? fixture.sharedCreditsMicros : null,
      showHint: !sharedAvailable,
    },
    own: {
      count: fixture.ownReviews,
      creditsMicros: showCredits ? fixture.ownCreditsMicros : null,
    },
  };
}

const NOTICE_CLASS: Readonly<Record<"warn" | "error", string>> = {
  warn: "border-(--tone-warn-border) bg-(--tone-warn-bg) text-(--tone-warn-fg)",
  error: "border-(--tone-danger-border) bg-(--tone-danger-bg) text-(--tone-danger-fg)",
};

function PreviewNotice({
  kind,
  message,
}: {
  readonly kind: "warn" | "error";
  readonly message: string;
}): ReactElement {
  return (
    <p
      role={kind === "error" ? "alert" : "status"}
      data-slot="notice"
      data-tone={kind}
      className={`m-0 rounded-(--radius-control) border p-(--spacing-4) text-(length:--typo-copy-14-size) leading-(--typo-copy-14-line) ${NOTICE_CLASS[kind]}`}
    >
      {message}
    </p>
  );
}

function PlanHero({
  fixture,
  subtitle,
  actions,
}: {
  readonly fixture: SubscriptionFixture;
  readonly subtitle: string;
  readonly actions?: ReactNode;
}): ReactElement {
  const face = STATUS_FACE[fixture.subscription.status];
  return (
    <SettingsCard
      dataRegion="plan-usage-hero"
      title={fixture.planName}
      badge={
        <StatusBadge tone={face.tone} strength="soft">
          {t(LOCALE, face.copy)}
        </StatusBadge>
      }
      subtitle={subtitle}
      action={actions}
    />
  );
}

function AllowanceCard({
  allowance,
}: {
  readonly allowance: AllowanceSummary;
}): ReactElement {
  const heading = t(LOCALE, "workspace.planUsageAllowanceHeading");
  const totalPercent = Math.round((allowance.usedFraction + allowance.reservedFraction) * 100);
  return (
    <SettingsCard
      dataRegion="plan-usage-allowance"
      title={heading}
      action={
        <strong className="whitespace-nowrap text-(length:--typo-heading-24-size) leading-(--typo-heading-24-line) font-(weight:--typo-heading-24-weight) tabular-nums text-(--text-primary)">
          {formatCreditMicros(allowance.availableMicros)}
        </strong>
      }
    >
      <div className="flex flex-col gap-(--spacing-3)">
          <div
            role="progressbar"
            aria-label={heading}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={totalPercent}
            className="flex h-(--spacing-2) w-full overflow-hidden rounded-(--radius-pill) bg-(--surface-inset)"
          >
            {allowance.usedFraction > 0 ? (
              <span
                className="h-full bg-(--tone-accent-solid)"
                style={{ width: `${Math.round(allowance.usedFraction * 100)}%` }}
              />
            ) : null}
            {allowance.reservedFraction > 0 ? (
              <span
                className="h-full bg-(--tone-warn-solid)"
                style={{ width: `${Math.round(allowance.reservedFraction * 100)}%` }}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-(--spacing-3)">
            <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) tabular-nums text-(--text-muted)">
              {t(LOCALE, "workspace.planUsageUsedOfTotal", {
                used: creditNumber(allowance.usedMicros),
                total: creditNumber(allowance.totalMicros),
              })}
            </span>
            {allowance.reservedMicros > 0 ? (
              <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                {t(LOCALE, "workspace.planUsageReservedNote", {
                  amount: formatCreditMicros(allowance.reservedMicros),
                })}
              </span>
            ) : null}
          </div>
      </div>
    </SettingsCard>
  );
}

function UsageBreakdownCard({
  kind,
  fixture,
}: {
  readonly kind: "free" | "metered" | "unlimited";
  readonly fixture: SubscriptionFixture;
}): ReactElement {
  const model = deriveBreakdown(kind, fixture);
  const sharedCopy = SHARED_STATUS_COPY[model.shared.status];
  return (
    <SettingsCard
      dataRegion="plan-usage-breakdown"
      title={t(LOCALE, "workspace.planUsageBreakdownHeading")}
      action={
        model.showTooltip ? (
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted) underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)"
            title={t(LOCALE, "workspace.planUsageAccountingTooltip")}
          >
            {t(LOCALE, "workspace.planUsageAccountingButton")}
          </button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-(--spacing-3)">
          <div className="flex flex-col gap-(--spacing-1)">
            <div className="flex flex-wrap items-baseline gap-(--spacing-3)">
              <span className="text-sm font-medium text-(--text-primary)">
                {t(LOCALE, "workspace.planUsageSharedLabel")}
              </span>
              <StatusBadge tone={model.shared.available ? "success" : "neutral"} strength="soft">
                {t(LOCALE, sharedCopy.statusKey)}
              </StatusBadge>
              <span className="ml-auto flex items-baseline gap-(--spacing-3) tabular-nums">
                {model.shared.count !== null ? (
                  <span className="text-sm text-(--text-muted)">
                    {t(LOCALE, "workspace.planUsageReviewCount", { count: model.shared.count })}
                  </span>
                ) : null}
                {model.shared.creditsMicros !== null ? (
                  <strong className="text-sm text-(--text-primary)">
                    {formatCreditMicros(model.shared.creditsMicros)}
                  </strong>
                ) : null}
              </span>
            </div>
            {model.shared.showHint ? (
              <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
                {t(LOCALE, sharedCopy.hintKey)}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-baseline gap-(--spacing-3)">
            <span className="text-sm font-medium text-(--text-primary)">
              {t(LOCALE, "workspace.planUsageOwnLabel")}
            </span>
            <span className="ml-auto flex items-baseline gap-(--spacing-3) tabular-nums">
              <span className="text-sm text-(--text-muted)">
                {t(LOCALE, "workspace.planUsageReviewCount", { count: model.own.count })}
              </span>
              {model.own.creditsMicros !== null ? (
                <strong className="text-sm text-(--text-primary)">
                  {formatCreditMicros(model.own.creditsMicros)}
                </strong>
              ) : null}
            </span>
          </div>
      </div>
    </SettingsCard>
  );
}

function RecordsCard({ fixture }: { readonly fixture: SubscriptionFixture }): ReactElement {
  return (
    <SettingsCard dataRegion="plan-usage-records" title={t(LOCALE, "workspace.planUsageRecordsHeading")}>
      <div className="flex flex-col gap-(--spacing-4)">
          <div className="flex flex-col gap-(--spacing-2)">
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {t(LOCALE, "workspace.billingLotsHeading")}
            </p>
            {fixture.lots.length === 0 ? (
              <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
                {t(LOCALE, "workspace.billingLotsEmpty")}
              </p>
            ) : (
              <ul className="m-0 flex list-none flex-col p-0">
                {fixture.lots.map((lot) => (
                  <li
                    key={lot.id}
                    className="flex flex-wrap items-baseline gap-(--spacing-3) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
                  >
                    <span className="text-sm text-(--text-primary)">
                      {t(LOCALE, LOT_SOURCE_COPY[lot.source])}
                    </span>
                    <span className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                      {t(LOCALE, "workspace.billingLotAmounts", {
                        remaining: creditNumber(lot.remainingMicros),
                        granted: creditNumber(lot.grantedMicros),
                      })}
                    </span>
                    <span className="ml-auto text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)">
                      {`${t(LOCALE, "workspace.billingLotExpires")} ${
                        lot.expiresAt === null
                          ? t(LOCALE, "workspace.billingLotNever")
                          : lot.expiresAt.slice(0, 10)
                      }`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex flex-col gap-(--spacing-2)">
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {t(LOCALE, "workspace.billingLedgerHeading")}
            </p>
            <LongListPagination<PreviewLedgerRow>
              mode="load-more"
              items={fixture.ledger}
              getItemKey={(row) => row.id}
              renderItem={(row) => {
                const kindLabel = t(LOCALE, LEDGER_KIND_COPY[row.kind]);
                const lotLabel =
                  row.lotSource === null ? null : t(LOCALE, LOT_SOURCE_COPY[row.lotSource]);
                const signedLabel = formatSignedCreditMicros(row.amountMicros);
                const signedAmount = signedLabel.slice(0, -" Credits".length);
                return (
                  <div
                    data-slot="ledger-row"
                    className="flex flex-wrap items-baseline gap-(--spacing-3) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
                  >
                    <span
                      className="min-w-0 flex-1 truncate text-sm text-(--text-primary)"
                      title={kindLabel}
                    >
                      {kindLabel}
                    </span>
                    <time
                      dateTime={row.createdAt}
                      className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tabular-nums text-(--text-muted)"
                    >
                      {formatAbsoluteUtc(row.createdAt)}
                    </time>
                    <span className="w-28 text-right text-sm font-medium tabular-nums text-(--text-primary)">
                      <span aria-hidden="true">{signedAmount}</span>
                      <span className="sr-only">{signedLabel}</span>
                    </span>
                    {lotLabel !== null ? (
                      <span
                        className="basis-full truncate text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)"
                        title={lotLabel}
                      >
                        {lotLabel}
                      </span>
                    ) : null}
                  </div>
                );
              }}
              loading={false}
              loadingMore={false}
              hasMore={fixture.ledger.length > 0}
              onLoadMore={NOOP}
              error={null}
              onRetry={NOOP}
              emptyState={
                <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) text-(--text-muted)">
                  {t(LOCALE, "workspace.billingLedgerEmpty")}
                </p>
              }
              ariaLabel={t(LOCALE, "common.longList.navLabel")}
            />
          </div>
      </div>
    </SettingsCard>
  );
}

function renderSubscriptionUsagePage(cell: PreviewCell): ReactElement {
  const fixture = SUBSCRIPTION_FIXTURES[cell.planState];

  if (cell.planState === "self-hosted") {
    return (
      <PreviewCellFrame cell={cell}>
        <div className="flex min-h-full flex-col">
          <PageHeader
            title={t(LOCALE, "workspace.usageHeading")}
            description="Reviews completed by this workspace's own bot in the current UTC month."
          />
          <div className="flex flex-col gap-(--spacing-4) p-(--spacing-6)">
            <SettingsCard
              dataRegion="plan-usage-self-hosted"
              title={t(LOCALE, "workspace.usageHeading")}
              subtitle={t(LOCALE, "workspace.usageWindow", { month: fixture.month })}
            >
              <div className="flex items-baseline gap-(--spacing-3)">
                <span className="text-sm text-(--text-muted)">
                  {t(LOCALE, "workspace.usageOwnReviews")}
                </span>
                <span className="ml-auto text-sm font-medium tabular-nums text-(--text-primary)">
                  {fixture.ownReviews}
                </span>
              </div>
            </SettingsCard>
          </div>
        </div>
      </PreviewCellFrame>
    );
  }

  const kind =
    cell.planState === "unlimited" ? "unlimited" : cell.planState === "free" ? "free" : "metered";
  const metered = kind === "metered";
  const allowance = deriveAllowance(fixture);
  const subscription = fixture.subscription;
  const periodStart = subscription.currentPeriodStart;
  const periodEnd = subscription.currentPeriodEnd;
  const graceUntil = subscription.graceUntil;

  const heroSubtitle =
    kind === "free"
      ? t(LOCALE, "workspace.planUsageResetOn", { date: nextUtcMonthStart(fixture.month) })
      : kind === "unlimited"
        ? t(LOCALE, "workspace.planUsageNoLimit")
        : periodStart === null || periodEnd === null
          ? t(LOCALE, "workspace.billingPeriodNone")
          : t(LOCALE, "workspace.billingPeriodValue", {
              start: periodStart.slice(0, 10),
              end: periodEnd.slice(0, 10),
            });

  const heroActions = metered ? (
    <div className="flex items-center gap-(--spacing-2)">
      <Button type="button" variant="outline" size="sm">
        {t(LOCALE, "workspace.billingManage")}
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={subscription.cancelAtPeriodEnd}>
        {t(LOCALE, "workspace.billingCancel")}
      </Button>
    </div>
  ) : undefined;

  return (
    <PreviewCellFrame cell={cell}>
      <div className="flex min-h-full flex-col">
        <PageHeader title={t(LOCALE, "workspace.tabPlanUsage")} />
        <div data-slot="plan-usage" className="flex flex-col gap-(--spacing-4) p-(--spacing-6)">
          <PlanHero fixture={fixture} subtitle={heroSubtitle} actions={heroActions} />
          {metered ? (
            <div className="flex flex-col gap-(--spacing-3)">
              {subscription.paymentStatus === "past_due" ? (
                <PreviewNotice
                  kind="warn"
                  message={
                    graceUntil === null
                      ? t(LOCALE, "workspace.billingPastDueNoDate")
                      : t(LOCALE, "workspace.billingPastDue", { date: graceUntil.slice(0, 10) })
                  }
                />
              ) : null}
              {subscription.cancelAtPeriodEnd ? (
                <PreviewNotice
                  kind="warn"
                  message={
                    periodEnd === null
                      ? t(LOCALE, "workspace.billingCancelsNoDate")
                      : t(LOCALE, "workspace.billingCancelsAt", { date: periodEnd.slice(0, 10) })
                  }
                />
              ) : null}
              {allowance.exhausted ? (
                <PreviewNotice kind="error" message={t(LOCALE, "workspace.planUsageExhausted")} />
              ) : null}
            </div>
          ) : null}
          {kind === "unlimited" ? null : <AllowanceCard allowance={allowance} />}
          <UsageBreakdownCard kind={kind} fixture={fixture} />
          {kind === "unlimited" ? null : <RecordsCard fixture={fixture} />}
        </div>
      </div>
    </PreviewCellFrame>
  );
}

type EntityPlanChip = { readonly label: string; readonly tone: StatusTone };

const ENTITY_PLAN_CHIPS: Readonly<Record<PreviewPlanState, EntityPlanChip>> = {
  free: { label: "Free plan", tone: "neutral" },
  pro: { label: "Pro plan", tone: "accent" },
  unlimited: { label: "Unlimited plan", tone: "success" },
  "self-hosted": { label: "Self-hosted deployment", tone: "neutral" },
};

const ENTITY_CHECKS = [
  { name: "Build", status: "Passed", tone: "success" as StatusTone },
  { name: "Typecheck", status: "Passed", tone: "success" as StatusTone },
  { name: "UX gate", status: "Needs review", tone: "warn" as StatusTone },
] as const;

type EntityCheck = (typeof ENTITY_CHECKS)[number];

type EntityFinding = {
  readonly id: string;
  readonly title: string;
  readonly severity: "must-fix" | "should-fix" | "nit";
  readonly file: string;
};

const SEVERITY_TONE: Readonly<Record<EntityFinding["severity"], StatusTone>> = {
  "must-fix": "danger",
  "should-fix": "warn",
  nit: "neutral",
};

const ENTITY_FINDINGS: readonly EntityFinding[] = [
  {
    id: "finding-1",
    title: "Load-more failure preserves loaded rows and cursor",
    severity: "must-fix",
    file: "src/spa/components/LongListPagination.tsx:120",
  },
  {
    id: "finding-2",
    title: "Omit missing lot context instead of fabricating a source",
    severity: "should-fix",
    file: "src/spa/pages/WorkspacePlanUsage.tsx:152",
  },
  {
    id: "finding-3",
    title: "Format ledger timestamps as absolute UTC",
    severity: "nit",
    file: "src/spa/pages/WorkspacePlanUsage.tsx:80",
  },
];

function renderEntityDetailPage(cell: PreviewCell): ReactElement {
  const chip = ENTITY_PLAN_CHIPS[cell.planState];
  return (
    <PreviewCellFrame cell={cell}>
      <div className="flex min-h-full flex-col">
        <PageHeader
          backLink={
            <a
              href="#pull-requests"
              className="text-sm font-medium text-(--tone-accent-fg) hover:underline"
            >
              Back to pull requests
            </a>
          }
          title={
            <span className="inline-flex flex-wrap items-center gap-(--spacing-3)">
              <span>Add billing ledger pagination</span>
              <StatusBadge tone="success" strength="soft">
                Open
              </StatusBadge>
              <StatusBadge tone={chip.tone} strength="soft">
                {chip.label}
              </StatusBadge>
              <code className="font-mono text-sm text-(--text-muted)">a1b2c3d</code>
            </span>
          }
          description="northstar/inspector · PR #128 · opened 2026-12-15"
          actions={
            <Button type="button" variant="outline" size="sm">
              Re-run review
            </Button>
          }
          metrics={
            <MetricBand
              metrics={[
                { key: "Findings", value: "6" },
                { key: "Reviews", value: "3" },
                { key: "Files", value: "12" },
              ]}
            />
          }
        />
        <div className="flex flex-col gap-(--spacing-4) p-(--spacing-6)">
          <GroupCard data-slot="entity-checks">
            <GroupCardHeader title="Checks" summary="Latest review run" />
            <GroupCardBody>
              <DataTable<EntityCheck>
                columns={[
                  { header: "Check", cell: (row) => row.name },
                  {
                    header: "Status",
                    cell: (row) => (
                      <StatusBadge tone={row.tone} strength="soft">
                        {row.status}
                      </StatusBadge>
                    ),
                  },
                ]}
                rows={ENTITY_CHECKS}
                rowKey={(row) => row.name}
              />
            </GroupCardBody>
          </GroupCard>
          <GroupCard data-slot="entity-findings">
            <GroupCardHeader title="Findings" summary="Must-fix, should-fix and nit" />
            <GroupCardBody>
              <LongListPagination<EntityFinding>
                mode="paged"
                page={1}
                pageSize={3}
                total={8}
                items={ENTITY_FINDINGS}
                getItemKey={(finding) => finding.id}
                renderItem={(finding) => (
                  <div
                    role="listitem"
                    data-slot="finding-row"
                    className="flex flex-wrap items-baseline gap-(--spacing-3) border-b border-(--border-subtle) py-(--spacing-3) last:border-b-0"
                  >
                    <span
                      className="min-w-0 flex-1 truncate text-sm text-(--text-primary)"
                      title={finding.title}
                    >
                      {finding.title}
                    </span>
                    <StatusBadge tone={SEVERITY_TONE[finding.severity]} strength="soft">
                      {finding.severity}
                    </StatusBadge>
                    <code className="font-mono text-xs text-(--text-muted)">{finding.file}</code>
                  </div>
                )}
                loading={false}
                error={null}
                onRetry={NOOP}
                emptyState={
                  <p className="m-0 text-sm text-(--text-muted)">No findings recorded.</p>
                }
                ariaLabel={t(LOCALE, "common.longList.navLabel")}
                onPageChange={NOOP}
              />
            </GroupCardBody>
          </GroupCard>
        </div>
      </div>
    </PreviewCellFrame>
  );
}

type PreviewRenderer = (cell: PreviewCell) => ReactElement;

export const PREVIEW_RENDERERS: Readonly<Record<PreviewPrototype, PreviewRenderer>> = {
  list: renderListPage,
  "settings-row": renderSettingsRowPage,
  "subscription-usage": renderSubscriptionUsagePage,
  "entity-detail": renderEntityDetailPage,
};
