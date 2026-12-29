import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FlowSection,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@design-system";
import { t } from "../../i18n";
import { fetchJson, patchJson } from "../api";
import type { SpaBoot } from "../boot";
import { MetricBand, type Metric } from "../components/MetricBand";
import { PageHeader } from "../components/PageHeader";
import { SettingsRow, type SettingsRowSaveResult } from "../components/SettingsRow";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { useActivatedTabs } from "../components/use-activated-tabs";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import {
  formatCredits,
  parseBotSettings,
  parseModels,
  splitModelChain,
  type BotOverview,
  type BotSettingsPayload,
  type ModelOptionGroup,
} from "./data";
import { effectiveMultiplier } from "./credits";
import { BotPricingSection, BotSettingsView } from "./BotSettingsPage";
import { NoticeRegion, PageNotice, type OpNotice } from "./PageNotice";
function botApiPath(botId: string): string {
  return `${apiBase()}/api/review-bots/${encodeURIComponent(botId)}`;
}
export function BotDetailPage({ boot, botId }: { boot: SpaBoot; botId: string }) {
  const { locale } = boot;
  const [payload, setPayload] = useState<BotSettingsPayload | null>(null);
  const [groups, setGroups] = useState<ModelOptionGroup[]>([]);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [modelsError, setModelsError] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [staleArchiveState, setStaleArchiveState] = useState<boolean | null>(null);
  const [tab, setTab] = useState("overview");
  const isActivated = useActivatedTabs(tab);
  const sequenceRef = useRef(0);
  const chainsEditorRef = useRef<HTMLDivElement>(null);
  const base = apiBase();
  const loadModels = useCallback(async (): Promise<void> => {
    const sequence = sequenceRef.current;
    setModelsLoading(true);
    const settle = (failed: boolean, next: ModelOptionGroup[]): void => {
      if (sequence !== sequenceRef.current) return;
      setModelsError(failed);
      setGroups(next);
      setModelsLoading(false);
    };
    try {
      const models = parseModels(
        await fetchJson(`${base}/api/review-bots/${encodeURIComponent(botId)}/models`),
      );
      if (models === null) {
        settle(true, []);
        return;
      }
      settle(false, models.groups);
    } catch {
      settle(true, []);
    }
  }, [base, botId]);
  const load = async (): Promise<boolean> => {
    const sequence = ++sequenceRef.current;
    setModelsError(false);
    const botRead = await fetchJson(`${base}/api/review-bots/${encodeURIComponent(botId)}/bot`).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
    if (sequence !== sequenceRef.current) return false;
    if (!botRead.ok) {
      setState("error");
      return false;
    }
    const parsed = parseBotSettings(botRead.value);
    if (!parsed) {
      setState("error");
      return false;
    }
    setPayload(parsed);
    setStaleArchiveState(null);
    setState("ok");
    return true;
  };
  const retryModels = loadModels;
  const reloadSection = async (): Promise<boolean> => {
    try {
      const parsed = parseBotSettings(
        await fetchJson(`${base}/api/review-bots/${encodeURIComponent(botId)}/bot`),
      );
      if (parsed === null) return false;
      setPayload(parsed);
      return true;
    } catch {
      return false;
    }
  };
  const archiveSettled = async (next: boolean): Promise<void> => {
    setStaleArchiveState(next);
    if (await reloadSection()) setStaleArchiveState(null);
  };
  useEffect(() => {
    setState("loading");
    void load();
  }, [base, botId]);
  // The model options belong to the config tab: nothing reads them while the
  // page opens on 概览, and the provider catalog stays behind the same gate.
  const configActivated = isActivated("config");
  // Opening the config face preloads the model options for its chain editor.
  const canReadModels = payload?.owned === true && payload.can_manage === true;
  useEffect(() => {
    if (!configActivated || !canReadModels) return;
    void loadModels();
  }, [configActivated, canReadModels, loadModels]);
  if (state === "loading") {
    return <PageSkeleton locale={locale} kind="forms" />;
  }
  if (state === "error" || payload === null) {
    return <ErrorState locale={locale} onRetry={() => void load()} />;
  }
  const { app, overview } = payload;
  const owned = payload.owned === true;
  const isOwner = owned && payload.can_manage;
  const archived = staleArchiveState ?? payload.archived === true;
  const configLocked = archived || staleArchiveState !== null;
  const shared = app.scope === "shared";
  const rawRate = payload.rp_per_credit;
  const rpPerCredit =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0 ? rawRate : undefined;
  const defaultChain = splitModelChain(overview?.default_chain ?? payload.model_chain);
  const namedChains = isOwner
    ? payload.model_chains
        .filter((entry) => entry.name !== "default")
        .map((entry) => ({ name: entry.name, chain: splitModelChain(entry.chain) }))
    : [];
  const monthValue = overview
    ? formatCredits(overview.month_used_rp, rpPerCredit)
    : t(locale, "bots.monthNone");
  const multiplierEffective = effectiveMultiplier(app.scope, app.multiplier ?? 1);
  const metrics: Metric[] = [
    { key: t(locale, "bots.fieldMultiplier"), value: `×${multiplierEffective}` },
    { key: t(locale, "credits.usedThisMonth"), value: monthValue },
    { key: t(locale, "bots.fieldMounted"), value: String(overview?.mounted_apps.length ?? 0) },
  ];
  const botsHref = `${base}/bots`;
  const header = (
    <PageHeader
      backLink={
        <a
          href={botsHref}
          onClick={(event) => spaClick(botsHref, event)}
          className="inline-flex w-fit items-center gap-1 text-xs text-(--text-muted) hover:text-(--text-primary)"
        >
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          {t(locale, "botDetail.backToBots")}
        </a>
      }
      title={app.name ?? appDisplayNameOf(app)}
      description={
        <span className="flex flex-col gap-1.5">
          {app.description ? <span>{app.description}</span> : null}
          <span className="flex flex-wrap items-center gap-2">
            {overview ? <span className="text-muted-foreground">{overview.provider_workspace}</span> : null}
            <span className="font-mono text-muted-foreground">{app.id}</span>
            {archived ? (
              <StatusBadge tone="neutral" strength="soft">
                {t(locale, "bots.list.archived")}
              </StatusBadge>
            ) : (
              <StatusBadge tone={shared ? "accent" : "neutral"} strength="soft">
                {t(locale, shared ? "bots.stateShared" : "bots.stateOwn")}
              </StatusBadge>
            )}
          </span>
        </span>
      }
      actions={
        <StatusBadge tone={archived ? "warn" : "success"} strength="soft">
          {t(locale, archived ? "bots.list.archived" : "botDetail.statusEnabled")}
        </StatusBadge>
      }
      metrics={<MetricBand metrics={metrics} />}
    />
  );
  const overviewGrid = (
    <div data-slot="bot-overview-grid" className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-2">
      <div className="flex flex-col gap-3.5">
        <BotUsageSection locale={locale} payload={payload} owned={owned} rpPerCredit={rpPerCredit} />
        <BotMountsSection locale={locale} overview={overview} />
      </div>
      <div className="flex flex-col gap-3.5">
        <BotCapabilitySection
          locale={locale}
          payload={payload}
          namedChains={namedChains}
          defaultChain={defaultChain}
        />
      </div>
    </div>
  );
  if (!isOwner) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        {archived ? <PageNotice kind="warn" message={t(locale, "botDetail.archive.consumerBanner")} /> : null}
        {owned ? null : (
          <p className="text-sm text-muted-foreground">{t(locale, "botDetail.consumer.readOnlyNotice")}</p>
        )}
        {overviewGrid}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      {header}
      {archived ? (
        <ArchivedOwnerBanner
          locale={locale}
          botId={app.id}
          onSettled={archiveSettled}
          stale={staleArchiveState !== null}
        />
      ) : null}
      <Tabs value={tab} onValueChange={setTab}>
        <div
          data-slot="bot-detail-tab-header"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-(--border-subtle)"
        >
          <TabsList variant="line" className="border-b-0">
            <TabsTrigger value="overview">{t(locale, "botDetail.tab.overview")}</TabsTrigger>
            <TabsTrigger value="config">{t(locale, "botDetail.tab.config")}</TabsTrigger>
          </TabsList>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setTab(tab === "overview" ? "config" : "overview")}
          >
            {tab === "overview"
              ? t(locale, "botDetail.goToConfig")
              : t(locale, "botDetail.backToOverview")}
          </Button>
        </div>
        <TabsContent value="overview" forceMount className="pt-4">
          {overviewGrid}
        </TabsContent>
        <TabsContent value="config" forceMount className="flex flex-col gap-6 pt-4">
          {configActivated ? (
            <>
              {configLocked ? (
                <PageNotice kind="warn" message={t(locale, "botDetail.archive.lockedNotice")} />
              ) : null}
              <fieldset disabled={configLocked} className="m-0 flex min-w-0 flex-col gap-6 border-0 p-0">
                <BotProfileEditor locale={locale} payload={payload} onReload={reloadSection} />
                <BotPricingSection locale={locale} payload={payload} onReload={reloadSection} />
                {modelsError ? (
                  <ErrorState
                    locale={locale}
                    message={t(locale, "bots.modelsFailed")}
                    onRetry={() => void retryModels()}
                  />
                ) : null}
                <BotSettingsView
                  locale={locale}
                  base={base}
                  payload={payload}
                  groups={groups}
                  modelsLoading={modelsLoading}
                  notice={null}
                  onReload={reloadSection}
                  chainsEditorRef={chainsEditorRef}
                />
              </fieldset>
              {archived ? null : (
                <BotArchiveSection
                  locale={locale}
                  botId={app.id}
                  onSettled={archiveSettled}
                  stale={staleArchiveState !== null}
                />
              )}
            </>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}
function BotOverviewCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <section
      data-slot="bot-overview-card"
      className="rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card) p-3.5"
    >
      <h3 className="mb-1 text-sm font-semibold text-(--text-primary)">{title}</h3>
      {subtitle ? <p className="mb-2 text-xs text-(--text-muted)">{subtitle}</p> : null}
      <div className="flex flex-col">{children}</div>
    </section>
  );
}
function KvRow({
  label,
  slot,
  valueSlot,
  children,
}: {
  label: ReactNode;
  slot?: string;
  valueSlot?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-slot={slot}
      className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-subtle) py-2 text-xs first:pt-0 last:border-b-0 last:pb-0"
    >
      <span className="text-(--text-muted)">{label}</span>
      <span data-slot={valueSlot} className="min-w-0 text-right text-(--text-primary)">
        {children}
      </span>
    </div>
  );
}
function BotUsageSection({
  locale,
  payload,
  owned,
  rpPerCredit,
}: {
  locale: SpaBoot["locale"];
  payload: BotSettingsPayload;
  owned: boolean;
  rpPerCredit?: number;
}) {
  const overview = payload.overview;
  const used = overview?.month_used_rp ?? 0;
  const cap = overview?.effective_ceiling ?? null;
  const quotaError = payload.quota_error === true;
  const none = t(locale, "bots.monthNone");
  const capValue = owned
    ? none
    : quotaError
      ? t(locale, "bots.monthUnknown")
      : cap === null
        ? none
        : formatCredits(cap, rpPerCredit);
  const remainingValue =
    !owned && !quotaError && cap !== null ? formatCredits(Math.max(0, cap - used), rpPerCredit) : none;
  return (
    <BotOverviewCard
      title={t(locale, "botDetail.usage.title")}
      subtitle={t(locale, "botDetail.usage.utcHint")}
    >
      <KvRow label={t(locale, "botDetail.usage.used")}>
        <span className="font-mono tabular-nums">{overview ? formatCredits(used, rpPerCredit) : none}</span>
      </KvRow>
      <KvRow label={t(locale, "botDetail.usage.cap")}>
        <span className="font-mono tabular-nums">{overview ? capValue : none}</span>
      </KvRow>
      <KvRow label={t(locale, "botDetail.usage.remaining")}>
        <span className="font-mono tabular-nums">{overview ? remainingValue : none}</span>
      </KvRow>
      <KvRow label={t(locale, "botDetail.usage.source")}>{overview?.provider_workspace ?? none}</KvRow>
    </BotOverviewCard>
  );
}
function BotCapabilitySection({
  locale,
  payload,
  namedChains,
  defaultChain,
}: {
  locale: SpaBoot["locale"];
  payload: BotSettingsPayload;
  namedChains: Array<{ name: string; chain: string[] }>;
  defaultChain: string[];
}) {
  const shared = payload.app.scope === "shared";
  return (
    <BotOverviewCard title={t(locale, "bots.fieldCapability")}>
      <KvRow label={t(locale, "bots.fieldMultiplier")} valueSlot="bot-multiplier-value">
        <span className="font-mono tabular-nums">
          ×{effectiveMultiplier(payload.app.scope, payload.app.multiplier ?? 1)}
        </span>
      </KvRow>
      <KvRow label={t(locale, "bots.fieldSharing")}>
        <StatusBadge tone={shared ? "accent" : "neutral"} strength="soft">
          {t(locale, shared ? "bots.stateShared" : "bots.stateOwn")}
        </StatusBadge>
      </KvRow>
      <KvRow label={t(locale, "settings.defaultChain")} slot="bot-default-chain" valueSlot="bot-default-chain-value">
        <span className="break-all font-mono">
          {defaultChain.length === 0 ? t(locale, "bots.capabilityChainUnset") : defaultChain.join(" → ")}
        </span>
      </KvRow>
      {namedChains.map((row) => (
        <KvRow key={row.name} label={row.name}>
          <span className="break-all font-mono">{row.chain.join(" → ")}</span>
        </KvRow>
      ))}
    </BotOverviewCard>
  );
}
function BotMountsSection({ locale, overview }: { locale: SpaBoot["locale"]; overview: BotOverview | undefined }) {
  return (
    <BotOverviewCard title={t(locale, "bots.fieldMounted")}>
      {overview && overview.mounted_apps.length > 0 ? (
        overview.mounted_apps.map((mounted) => {
          const href = `${apiBase()}/apps/${mounted.github_app_id}`;
          return (
            <KvRow
              key={mounted.id}
              label={
                <a
                  href={href}
                  onClick={(event) => spaClick(href, event)}
                  className="font-medium text-(--text-primary) hover:underline"
                >
                  {mounted.name}
                </a>
              }
            >
              <span className="font-mono text-(--text-muted)">{mounted.github_app_id}</span>
            </KvRow>
          );
        })
      ) : (
        <p className="py-1 text-xs text-(--text-muted)">{t(locale, "bots.mountedNone")}</p>
      )}
    </BotOverviewCard>
  );
}
function BotProfileEditor({
  locale,
  payload,
  onReload,
}: {
  locale: SpaBoot["locale"];
  payload: BotSettingsPayload;
  onReload: () => Promise<boolean>;
}) {
  const { app } = payload;
  const [description, setDescription] = useState(app.description ?? "");
  useEffect(() => {
    setDescription(app.description ?? "");
  }, [app.description]);
  async function saveProfile(nextName: string, nextDescription: string | null): Promise<SettingsRowSaveResult> {
    try {
      const { status } = await patchJson(`${botApiPath(app.id)}/profile`, {
        name: nextName,
        description: nextDescription,
      });
      if (status < 200 || status >= 300) {
        return { ok: false, message: t(locale, "common.saveFailed") };
      }
      const reloaded = await onReload();
      return {
        ok: true,
        message: reloaded
          ? t(locale, "settings.changesSaved")
          : `${t(locale, "settings.changesSaved")} ${t(locale, "bots.staleAfterSave")}`,
      };
    } catch {
      return { ok: false, message: t(locale, "common.saveFailed") };
    }
  }
  return (
    <FlowSection title={t(locale, "botDetail.identity.title")}>
      <div className="flex flex-col">
        <SettingsRow
          locale={locale}
          id="bot-profile-name"
          title={t(locale, "botDetail.identity.name")}
          description={t(locale, "botSettings.nameDescription")}
          inputLabel={t(locale, "botDetail.identity.name")}
          value={app.name ?? ""}
          onSave={(next) => saveProfile(next, app.description ?? null)}
        />
        <SettingsRow
          locale={locale}
          id="bot-profile-description"
          title={t(locale, "botDetail.identity.description")}
          description={t(locale, "botSettings.descriptionDescription")}
          value={app.description || t(locale, "bots.monthNone")}
          onCancel={() => setDescription(app.description ?? "")}
          onEditorSave={() =>
            saveProfile(app.name ?? "", description.trim() === "" ? null : description)
          }
          editor={
            <textarea
              aria-label={t(locale, "botDetail.identity.description")}
              className="min-h-20 w-full rounded-sm border border-input bg-transparent px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          }
        />
      </div>
    </FlowSection>
  );
}
function BotArchiveSection({
  locale,
  botId,
  onSettled,
  stale,
}: {
  locale: SpaBoot["locale"];
  botId: string;
  onSettled: (next: boolean) => Promise<void>;
  stale: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  async function archive(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const { status } = await patchJson(`${botApiPath(botId)}/archive`, { archived: true });
      if (status < 200 || status >= 300) {
        setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
        return;
      }
      setOpen(false);
      await onSettled(true);
    } catch {
      setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div
        data-slot="bot-archive-row"
        className="grid grid-cols-1 items-start gap-3 border-b border-(--border-subtle) py-3 last:border-b-0 md:grid-cols-[minmax(165px,230px)_minmax(0,1fr)_auto] md:gap-4"
      >
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-medium text-(--tone-danger-fg)">
            {t(locale, "botDetail.archive.dangerTitle")}
          </h3>
          <p className="text-xs leading-relaxed text-(--text-muted)">
            {t(locale, "botDetail.archive.dangerHint")}
          </p>
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <NoticeRegion notice={notice} />
          {stale ? <PageNotice kind="warn" message={t(locale, "botDetail.archive.staleAfterArchive")} /> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2 md:justify-end">
          <Button type="button" variant="destructive" size="sm" onClick={() => setOpen(true)}>
            {t(locale, "botDetail.archive.open")}
          </Button>
        </div>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(locale, "botDetail.archive.dialogTitle")}</DialogTitle>
            <DialogDescription>{t(locale, "botDetail.archive.dangerHint")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={busy}>
                {t(locale, "common.cancel")}
              </Button>
            </DialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void archive()}>
              {t(locale, "botDetail.archive.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
function ArchivedOwnerBanner({
  locale,
  botId,
  onSettled,
  stale,
}: {
  locale: SpaBoot["locale"];
  botId: string;
  onSettled: (next: boolean) => Promise<void>;
  stale: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  async function restore(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const { status } = await patchJson(`${botApiPath(botId)}/archive`, { archived: false });
      if (status < 200 || status >= 300) {
        setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
        return;
      }
      await onSettled(false);
    } catch {
      setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <PageNotice kind="warn" message={t(locale, "botDetail.archive.ownerBanner")} />
          <NoticeRegion notice={notice} />
        </div>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void restore()}>
          {t(locale, "botDetail.archive.restore")}
        </Button>
      </div>
      {stale ? <PageNotice kind="warn" message={t(locale, "botDetail.archive.staleAfterArchive")} /> : null}
    </div>
  );
}
function appDisplayNameOf(app: BotSettingsPayload["app"]): string {
  return app.github_name ?? app.github_slug ?? String(app.github_app_id ?? "");
}
