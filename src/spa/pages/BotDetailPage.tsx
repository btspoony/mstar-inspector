import { useCallback, useEffect, useRef, useState } from "react";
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
import { fetchJson, patchJson, postForm } from "../api";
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
import { ChainEditor } from "./SettingsPage";
import { NoticeRegion, PageNotice, type OpNotice } from "./PageNotice";
import { settingsOpOutcome } from "./settings-helpers";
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
  const [defaultChainEditing, setDefaultChainEditing] = useState(false);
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
  // Opening the config face still preloads the model options; the top strip's
  // inline default-chain editor loads them on demand when opened first.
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
  const header = (
    <>
      <PageHeader
        title={app.name ?? appDisplayNameOf(app)}
        description={
          <span className="flex flex-col gap-1.5">
            {app.description ? <span>{app.description}</span> : null}
            <span className="flex flex-wrap items-center gap-2">
              {overview ? <span className="text-muted-foreground">{overview.provider_workspace}</span> : null}
              <span className="font-mono text-muted-foreground">{app.id}</span>
              {archived ? (
                <StatusBadge tone="neutral">{t(locale, "bots.list.archived")}</StatusBadge>
              ) : (
                <StatusBadge tone={shared ? "accent" : "neutral"}>
                  {t(locale, shared ? "bots.stateShared" : "bots.stateOwn")}
                </StatusBadge>
              )}
            </span>
          </span>
        }
        metrics={<MetricBand metrics={metrics} />}
      />
      <div data-slot="bot-default-chain">
        <SettingsRow
          locale={locale}
          id="bot-default-chain-row"
          title={t(locale, "settings.defaultChain")}
          description={t(locale, "botSettings.defaultChainHint")}
          value={
            <span data-slot="bot-default-chain-value" className="font-mono">
              {defaultChain.length === 0 ? t(locale, "bots.capabilityChainUnset") : defaultChain.join(" → ")}
            </span>
          }
          editing={isOwner ? defaultChainEditing : undefined}
          onEdit={
            isOwner
              ? () => {
                  setDefaultChainEditing(true);
                  void loadModels();
                }
              : undefined
          }
          onCancel={() => setDefaultChainEditing(false)}
          editorActions={false}
          editor={
            isOwner ? (
              <ChainEditor
                locale={locale}
                groups={groups}
                stored={overview?.default_chain ?? payload.model_chain}
                onSave={async (chain) => {
                  const outcome = await submitDefaultChain(app.id, chain);
                  if (outcome.kind === "success") setDefaultChainEditing(false);
                  return outcome;
                }}
                actions={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setDefaultChainEditing(false)}
                  >
                    {t(locale, "common.cancel")}
                  </Button>
                }
              />
            ) : undefined
          }
        />
      </div>
    </>
  );
  async function submitDefaultChain(botId: string, chain: string): Promise<OpNotice> {
    let res: { status: number; body: string };
    try {
      res = await postForm(`${base}/review-bots/${encodeURIComponent(botId)}/settings`, {
        op: "save-chain",
        model_chain: chain,
      });
    } catch {
      return { kind: "error", message: t(locale, "common.saveFailed") };
    }
    const outcome = settingsOpOutcome(locale, res.status, res.body);
    if (outcome.kind !== "success") return outcome;
    const reloaded = await reloadSection();
    return reloaded
      ? outcome
      : { kind: "warn", message: `${outcome.message} ${t(locale, "bots.staleAfterSave")}` };
  }
  const readOnlySections = (
    <>
      <BotUsageSection locale={locale} payload={payload} owned={owned} rpPerCredit={rpPerCredit} />
      <BotCapabilitySection locale={locale} payload={payload} namedChains={namedChains} />
      <BotMountsSection locale={locale} overview={overview} />
    </>
  );
  if (!isOwner) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        {archived ? <PageNotice kind="warn" message={t(locale, "botDetail.archive.consumerBanner")} /> : null}
        {owned ? null : (
          <p className="text-sm text-muted-foreground">{t(locale, "botDetail.consumer.readOnlyNotice")}</p>
        )}
        {readOnlySections}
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
        <TabsList>
          <TabsTrigger value="overview">{t(locale, "botDetail.tab.overview")}</TabsTrigger>
          <TabsTrigger value="config">{t(locale, "botDetail.tab.config")}</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" forceMount className="flex flex-col gap-6 pt-4">
          {readOnlySections}
          <FlowSection title={t(locale, "bots.fieldSharing")}>
            <p>
              <StatusBadge tone={shared ? "accent" : "neutral"}>
                {t(locale, shared ? "bots.stateShared" : "bots.stateOwn")}
              </StatusBadge>
            </p>
          </FlowSection>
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
                  showDefaultChain={false}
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
    <FlowSection title={t(locale, "botDetail.usage.title")} subtitle={t(locale, "botDetail.usage.utcHint")}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">{t(locale, "botDetail.usage.used")}</dt>
        <dd className="tabular-nums">{overview ? formatCredits(used, rpPerCredit) : none}</dd>
        <dt className="text-muted-foreground">{t(locale, "botDetail.usage.cap")}</dt>
        <dd className="tabular-nums">{overview ? capValue : none}</dd>
        <dt className="text-muted-foreground">{t(locale, "botDetail.usage.remaining")}</dt>
        <dd className="tabular-nums">{overview ? remainingValue : none}</dd>
        <dt className="text-muted-foreground">{t(locale, "botDetail.usage.source")}</dt>
        <dd>{overview?.provider_workspace ?? none}</dd>
      </dl>
    </FlowSection>
  );
}
function BotCapabilitySection({
  locale,
  payload,
  namedChains,
}: {
  locale: SpaBoot["locale"];
  payload: BotSettingsPayload;
  namedChains: Array<{ name: string; chain: string[] }>;
}) {
  return (
    <FlowSection title={t(locale, "bots.fieldCapability")}>
      <ul className="flex flex-col gap-1 text-sm">
        <li>
          {t(locale, "bots.fieldMultiplier")}: ×
          {effectiveMultiplier(payload.app.scope, payload.app.multiplier ?? 1)}
        </li>
        {namedChains.map((row) => (
          <li key={row.name} className="text-muted-foreground">
            {row.name}: {row.chain.join(", ")}
          </li>
        ))}
      </ul>
    </FlowSection>
  );
}
function BotMountsSection({ locale, overview }: { locale: SpaBoot["locale"]; overview: BotOverview | undefined }) {
  return (
    <FlowSection title={t(locale, "bots.fieldMounted")}>
      {overview && overview.mounted_apps.length > 0 ? (
        <ul className="flex flex-wrap gap-2 text-sm">
          {overview.mounted_apps.map((mounted) => (
            <li key={mounted.id}>
              <a
                href={`${apiBase()}/apps/${mounted.github_app_id}`}
                onClick={(event) => spaClick(`${apiBase()}/apps/${mounted.github_app_id}`, event)}
              >
                {mounted.name}
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t(locale, "bots.mountedNone")}</p>
      )}
    </FlowSection>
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
      <FlowSection title={t(locale, "botDetail.archive.dangerTitle")} subtitle={t(locale, "botDetail.archive.dangerHint")}>
        <div className="flex items-center gap-3">
          <Button type="button" variant="destructive-outline" onClick={() => setOpen(true)}>
            {t(locale, "botDetail.archive.open")}
          </Button>
          <NoticeRegion notice={notice} />
        </div>
        {stale ? <PageNotice kind="warn" message={t(locale, "botDetail.archive.staleAfterArchive")} /> : null}
      </FlowSection>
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
