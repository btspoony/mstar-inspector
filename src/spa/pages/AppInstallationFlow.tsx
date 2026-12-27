import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { Button, FlowSection, StatusBadge, type StatusTone } from "@design-system";
import { fetchJson, patchJson, postForm } from "../api";
import { requestOwnership } from "../request-ownership";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { readBoot, type SpaBoot } from "../boot";
import { effectiveMembership } from "../workspace-memberships";
import { ErrorState } from "../components/state/ErrorState";
import { PageNotice, type NoticeKind } from "./PageNotice";
import { settingsErrorMessage } from "./settings-helpers";
import { appInstallHref } from "../components/AppInstallIdentity";
import { CreateBotDialog } from "./BotsPage";
import { BotSettingsView } from "./BotSettingsPage";
import { BotCompareCards } from "../components/onboarding/BotCompareCards";
import { QuickSetupPanel } from "../components/onboarding/QuickSetupPanel";
import {
  installationStepFacts,
  parseAppChainSave,
  parseAppInstallationSetup,
  parseBotSettings,
  parseModels,
  type AppInstallationSetupPayload,
  type BotSettingsPayload,
  type BotSetupReadiness,
  type InstallationBotChoice,
  type InstallationStep,
  type ModelOptionGroup,
  type QuickSetupCreateResult,
  type SharedBotEligibility,
} from "./data";
import { defaultBotChoice, isGithubAuthorizeUrl, type BotChoice } from "./onboarding-model";
import { installationContinueHref } from "./app-install-intent";
import { onboardingNavigation } from "./OnboardingPage";
/**
 * The C4 setup read: what this App's installation needs NEXT and the Bots the
 * workspace may mount. A body that does not parse is a failed read — never an
 * empty success, because an empty success would read as "nothing to do".
 */
export async function loadInstallationSetup(
  base: string,
  githubAppId: number,
): Promise<AppInstallationSetupPayload | null> {
  try {
    const body = await fetchJson(`${base}/api/apps/${githubAppId}/installation-setup`);
    return parseAppInstallationSetup(body);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------- copy

const STEP_STATUS_TONES: Record<InstallationStep, StatusTone> = {
  proven: "success",
  current: "accent",
  upcoming: "neutral",
};

const STEP_STATUS_KEYS = {
  proven: "apps.installFlow.statusProven",
  current: "apps.installFlow.statusCurrent",
  upcoming: "apps.installFlow.statusUpcoming",
} as const;

/** The panel's heading states the server's installation fact, never a guess. */
const INSTALLATION_TITLE_KEYS = {
  not_installed: "apps.installFlow.titleNotInstalled",
  pending: "apps.installFlow.title",
  installed: "apps.installFlow.titleInstalled",
} as const;

const INSTALLATION_SUMMARY_KEYS = {
  not_installed: "apps.installFlow.summaryNotInstalled",
  pending: "apps.installFlow.summaryPending",
  installed: "apps.installFlow.summaryInstalled",
} as const;

/**
 * What a Bot's own readiness fact names, and therefore what the reader can do
 * about it. `unavailable`/`archived` are the owner's to fix; the rest are
 * configuration the owner of an owned Bot completes here.
 */
const READINESS_KEYS: Record<NonNullable<BotSetupReadiness["reason"]>, DictionaryKey> = {
  archived: "apps.installFlow.readiness.archived",
  unavailable: "apps.installFlow.readiness.unavailable",
  shared_unconfigured: "apps.installFlow.readiness.sharedUnconfigured",
  runtime_unavailable: "apps.installFlow.readiness.runtimeUnavailable",
  model_chain_missing: "apps.installFlow.readiness.modelChainMissing",
  provider_configuration_missing: "apps.installFlow.readiness.providerMissing",
  configuration_invalid: "apps.installFlow.readiness.configurationInvalid",
};

// ------------------------------------------------------------------ the step

function InstallationStep({
  locale,
  step,
  status,
  title,
  children,
}: {
  locale: Locale;
  step: "github" | "bots";
  status: InstallationStep;
  title: string;
  children?: ReactNode;
}) {
  return (
    <li
      data-slot="install-step"
      data-step={step}
      data-status={status}
      className="flex flex-col gap-2.5 border-t border-(--border-subtle) py-3.5 first:border-t-0 first:pt-1 last:pb-1"
    >
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-(--text-primary)">{title}</span>
        <StatusBadge tone={STEP_STATUS_TONES[status]} strength="quiet">
          {t(locale, STEP_STATUS_KEYS[status])}
        </StatusBadge>
      </span>
      {children}
    </li>
  );
}

/**
 * The ids a served setup payload reports as ready — the set a refresh compares
 * itself against to tell a Bot that JUST became ready from one the reader
 * already chose not to draft.
 */
function readyIdsOf(payload: AppInstallationSetupPayload): string[] {
  return [...payload.bots, ...payload.retained_bots]
    .filter((bot) => bot.readiness.ready).map((bot) => bot.id);
}

/**
 * Merge visible owned draft rows back into the server's `selected_bot_ids` so
 * hidden non-owned rows on self-hosted keep their original positions without
 * duplicates. Newly added owned rows follow after the served slots.
 */
export function mergeHiddenSelectedIds(
  payload: AppInstallationSetupPayload,
  visibleDraft: readonly string[],
  hiddenIdsOverride?: ReadonlySet<string>,
): string[] {
  const ownedIds = new Set(
    [...payload.bots, ...payload.retained_bots]
      .filter((bot) => bot.owned)
      .map((bot) => bot.id),
  );
  const hiddenIds =
    hiddenIdsOverride ?? new Set(payload.selected_bot_ids.filter((id) => !ownedIds.has(id)));
  const uniqueDraft: string[] = [];
  const draftSeen = new Set<string>();
  for (const id of visibleDraft) {
    if (!draftSeen.has(id)) {
      draftSeen.add(id);
      uniqueDraft.push(id);
    }
  }
  if (hiddenIds.size === 0) return uniqueDraft;
  const draftQueue = uniqueDraft.filter((id) => !hiddenIds.has(id));
  const merged: string[] = [];
  const seen = new Set<string>();
  let draftIndex = 0;
  for (const id of payload.selected_bot_ids) {
    if (hiddenIds.has(id)) {
      if (!seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
      continue;
    }
    const next = draftQueue[draftIndex++];
    if (next !== undefined && !seen.has(next)) {
      seen.add(next);
      merged.push(next);
    }
  }
  while (draftIndex < draftQueue.length) {
    const next = draftQueue[draftIndex++];
    if (next !== undefined && !seen.has(next)) {
      seen.add(next);
      merged.push(next);
    }
  }
  return merged;
}

/**
 * On a fresh streamlined SaaS install the default shared card preselects its draft
 * id. Self-hosted never mounts a shared Bot: only served owned ids enter the draft,
 * defaulting to an already-ready owned Bot when the served chain is empty.
 */
function initialInstallationDraft(payload: AppInstallationSetupPayload, selfHosted = false): string[] {
  if (selfHosted) {
    const ownedIds = new Set(
      [...payload.bots, ...payload.retained_bots]
        .filter((bot) => bot.owned)
        .map((bot) => bot.id),
    );
    const selected = payload.selected_bot_ids.filter((id) => ownedIds.has(id));
    if (selected.length > 0) return selected;
    const readyOwned = payload.bots.find((bot) => bot.owned && bot.readiness.ready);
    return readyOwned !== undefined ? [readyOwned.id] : selected;
  }
  if (payload.selected_bot_ids.length > 0) return payload.selected_bot_ids;
  const readyOwned = payload.bots.find((bot) => bot.owned && bot.readiness.ready);
  if (payload.shared_bot_eligibility?.allowed !== true) {
    return readyOwned !== undefined ? [readyOwned.id] : payload.selected_bot_ids;
  }
  const shared = payload.bots.find(
    (bot) => !bot.owned && bot.eligible !== false && bot.readiness.ready,
  );
  return shared !== undefined ? [shared.id] : payload.selected_bot_ids;
}

// ------------------------------------------------------------------ the view

export type InstallationFlowNotice = { kind: NoticeKind; message: string; retry: boolean };

/**
 * The panel's markup, with every decision passed in. Split out of the
 * controller so the steps can be asserted on rendered markup and so a
 * member's read-only face is the same component with `can_manage` false.
 */
export function InstallationFlowView({
  locale,
  payload,
  draft,
  busy,
  notice,
  createEntry = null,
  configPanel = null,
  deploymentMode: deploymentModeProp,
  planId: planIdProp,
  onAdd,
  onRemove,
  onMove,
  onDraftChange,
  onConfigure,
  onConfirm,
  onRetryRead,
  onClose,
  base: baseProp,
}: {
  locale: Locale;
  payload: AppInstallationSetupPayload;
  base?: string;
  deploymentMode?: SpaBoot["deploymentMode"];
  planId?: string | null;
  draft: string[];
  busy: boolean;
  notice: InstallationFlowNotice | null;
  /**
   * The creation entry — the reusable create dialog plus one resume action per
   * owned Bot this workspace can still configure. Rendered inside the empty
   * ready set, because creating is what an empty ready set asks for.
   */
  createEntry?: ReactNode;
  /**
   * The Bot being configured in place, or null. While it is open the create
   * entry is not offered again: the reader is already on the next step.
   */
  configPanel?: ReactNode;
  onAdd: (botId: string) => void;
  onRemove: (botId: string) => void;
  onMove: (from: number, to: number) => void;
  onDraftChange?: (next: string[]) => void;
  /** Open the in-place configuration of a draft row this workspace may still fix. */
  onConfigure: (botId: string) => void;
  onConfirm: () => void;
  onRetryRead: () => void;
  onClose: () => void;
}) {
  const { app, can_manage: canManage } = payload;
  const installation = app.installation;
  // The unconnected recovery entries: the App-user connect start and the
  // retained secret-less org-admin bind. Both are manager-only, and both only
  // matter while the GitHub step is still the current one.
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryFailed, setRecoveryFailed] = useState(false);
  const [bindInstallationId, setBindInstallationId] = useState("");
  // Self-hosted parity with OnboardingPage: an existing ready owned Bot is
  // selected by default and the new-Bot form stays collapsed until toggled.
  const [useExistingByok, setUseExistingByok] = useState(true);
  const [showNewByokForm, setShowNewByokForm] = useState(false);
  const base = baseProp ?? apiBase();
  const boot = readBoot();
  const deploymentMode = deploymentModeProp ?? boot.deploymentMode;
  const isSelfHosted = deploymentMode === "self-hosted";
  const workspaceRef = base.startsWith("/dashboard/") ? base.slice("/dashboard/".length) : null;
  const planId =
    planIdProp !== undefined
      ? planIdProp
      : isSelfHosted
        ? null
        : (effectiveMembership(boot, workspaceRef)?.planId ?? null);
  const streamlined =
    payload.shared_bot_eligibility !== undefined || payload.review_estimates !== undefined;
  const sharedEligibility: SharedBotEligibility = payload.shared_bot_eligibility ?? {
    allowed: payload.shared_bot_allowed,
    reason: payload.shared_bot_allowed ? "eligible" : "not_in_plan",
    minGithubAgeDays: 0,
    currentAccountAgeDays: null,
    remainingDays: null,
  };
  const [botChoice, setBotChoice] = useState<BotChoice>(() =>
    isSelfHosted ? "byok" : defaultBotChoice(sharedEligibility),
  );
  const activeChoice: BotChoice = isSelfHosted ? "byok" : botChoice;
  const [createdBot, setCreatedBot] = useState<QuickSetupCreateResult | null>(null);
  const authorizeHref = (body: string, key: "authorize_url"): string | null => {
    try {
      const value = (JSON.parse(body) as Record<string, unknown>)[key];
      return isGithubAuthorizeUrl(value) ? value : null;
    } catch {
      return null;
    }
  };
  async function startConnect(): Promise<void> {
    if (recoveryBusy) return;
    setRecoveryBusy(true);
    setRecoveryFailed(false);
    try {
      const { status, body: answer } = await postForm(
        `${apiBase()}/api/apps/${app.github_app_id}/connect-installations`,
        {},
      );
      const href = status === 200 ? authorizeHref(answer, "authorize_url") : null;
      if (href === null) {
        setRecoveryFailed(true);
        return;
      }
      window.location.assign(href);
    } catch {
      setRecoveryFailed(true);
    } finally {
      setRecoveryBusy(false);
    }
  }
  async function bindExisting(): Promise<void> {
    const installationId = Number(bindInstallationId);
    if (recoveryBusy || !Number.isSafeInteger(installationId) || installationId <= 0) return;
    setRecoveryBusy(true);
    setRecoveryFailed(false);
    try {
      const { status, body: answer } = await postForm(
        `${apiBase()}/api/apps/${app.github_app_id}/bind-installation`,
        { installationId: String(installationId) },
      );
      if (status === 200) {
        const href = authorizeHref(answer, "authorize_url");
        if (href !== null) {
          window.location.assign(href);
          return;
        }
        // A completed legacy bind writes the installation; re-read the setup.
        try {
          if ((JSON.parse(answer) as { bound?: unknown }).bound === true) {
            onRetryRead();
            return;
          }
        } catch {
          // fall through to the failure face
        }
      }
      setRecoveryFailed(true);
    } catch {
      setRecoveryFailed(true);
    } finally {
      setRecoveryBusy(false);
    }
  }
  const steps = installationStepFacts(installation);
  // The credential-derived recovery entries belong to the step that is still
  // current; a proven GitHub step is informational.
  const githubRecovery =
    steps.github === "current" &&
    canManage &&
    (payload.connect_available || payload.legacy_bind_available);
  const installHref = appInstallHref(app.slug);
  const readyBots = payload.bots.filter((bot) => bot.readiness.ready);
  const isLockedShared = (bot: InstallationBotChoice): boolean =>
    !bot.owned &&
    payload.shared_bot_eligibility !== undefined &&
    (payload.shared_bot_eligibility.allowed === false || bot.eligible === false);
  const existingByokBot = payload.bots.find((bot) => bot.owned && bot.readiness.ready) ?? null;
  const addable = readyBots.filter(
    (bot) =>
      !draft.includes(bot.id) &&
      !isLockedShared(bot) &&
      (!isSelfHosted || bot.owned) &&
      !(isSelfHosted && existingByokBot !== null && bot.id === existingByokBot.id),
  );
  const confirmReadyIds = new Set(
    [...payload.bots, ...payload.retained_bots]
      .filter((bot) => bot.readiness.ready && (!isSelfHosted || bot.owned))
      .map((bot) => bot.id),
  );
  // A just-created 1-Paste Bot is ready by its create response; its id joins the
  // server's list on the refresh onRetryRead starts, without gating on that read.
  if (createdBot !== null && createdBot.readiness.ready) confirmReadyIds.add(createdBot.id);
  const confirmable =
    canManage && !busy && draft.length > 0 && draft.every((id) => confirmReadyIds.has(id));
  const byId = new Map([...payload.bots, ...payload.retained_bots].map((bot) => [bot.id, bot]));
  const firstSharedBot = payload.bots.find((bot) => !bot.owned) ?? null;
  const configurableOwnedBot = payload.bots.find((bot) => bot.owned && bot.can_manage) ?? null;
  const replaceDraft = (next: string[]): void => {
    if (!canManage) return;
    if (onDraftChange !== undefined) {
      onDraftChange(next);
      return;
    }
    for (const id of draft) if (!next.includes(id)) onRemove(id);
    for (const id of next) if (!draft.includes(id)) onAdd(id);
  };
  return (
    <div
      data-slot="installation-flow"
      data-app-id={app.id}
      data-state={installation.state}
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-(--border-subtle) pb-3">
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-(--text-primary)">{app.name}</span>
            {app.is_platform ? (
              <span className="font-mono text-xs text-(--text-faint)">{t(locale, "apps.cardPlatform")}</span>
            ) : null}
            {app.owner_workspace_name !== null ? (
              <span className="text-xs text-(--text-muted)">
                {t(locale, "apps.cardOwner", { workspace: app.owner_workspace_name })}
              </span>
            ) : null}
          </span>
          <span className="font-mono text-xs text-(--text-muted) tabular-nums">
            {t(locale, "apps.appId", { id: app.github_app_id })}
          </span>
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {t(locale, "common.cancel")}
        </Button>
      </div>
      <ol className="flex flex-col gap-3">
        <InstallationStep
          locale={locale}
          step="github"
          status={steps.github}
          title={t(locale, "apps.installFlow.stepGithub")}
        >
          {steps.github === "proven" ? (
            <p className="text-sm text-muted-foreground">
              {t(locale, "apps.installFlow.githubDone")}
            </p>
          ) : installHref === null ? (
            // An unsynced App cannot start an install: name the metadata
            // recovery instead of a link GitHub would reject.
            <p data-slot="install-metadata-missing" className="text-sm text-muted-foreground">
              {t(locale, "apps.cardMetadata")}
            </p>
          ) : (
            <span className="flex flex-wrap items-center gap-2">
              <a
                data-slot="install-github"
                href={installHref}
                className="inline-flex w-fit items-center gap-1.5 text-sm text-(--focus-ring) hover:underline"
                aria-label={t(locale, "settings.installLinkAria", {
                  link: t(locale, "settings.installLink"),
                  name: app.name,
                })}
              >
                {t(locale, "settings.installLink")}
              </a>
              <span className="text-xs text-muted-foreground">
                {t(locale, "apps.installReturnHint")}
              </span>
            </span>
          )}
          {githubRecovery ? (
            <div data-slot="install-recovery" className="mt-2 flex flex-col gap-2">
              {payload.connect_available ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={recoveryBusy}
                    onClick={() => void startConnect()}
                  >
                    {t(locale, "settings.installConnect")}
                  </Button>
                  <span className="text-xs text-muted-foreground">{t(locale, "settings.installConnectBody")}</span>
                </div>
              ) : null}
              {payload.legacy_bind_available ? (
                <div className="flex flex-col gap-1">
                  <span className="text-sm font-medium">{t(locale, "settings.installBindExisting")}</span>
                  <span className="text-xs text-muted-foreground">{t(locale, "settings.installBindHint")}</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      value={bindInstallationId}
                      aria-label={t(locale, "settings.installationsId")}
                      placeholder={t(locale, "settings.installationsId")}
                      onChange={(event) => setBindInstallationId(event.target.value)}
                      className="w-40 rounded-sm border border-(--field-border) bg-(--field-bg) px-2 py-1 font-mono text-sm text-(--text-primary) tabular-nums"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={recoveryBusy || bindInstallationId.trim() === ""}
                      onClick={() => void bindExisting()}
                    >
                      {t(locale, "settings.installBindAction")}
                    </Button>
                  </div>
                </div>
              ) : null}
              {recoveryFailed ? (
                <p role="status" className="text-sm text-(--tone-warn-fg)">
                  {t(locale, "settings.installConnectFailed")}
                </p>
              ) : null}
            </div>
          ) : null}
        </InstallationStep>
        <InstallationStep
          locale={locale}
          step="bots"
          status={steps.bots}
          title={t(locale, "apps.installFlow.stepBots")}
        >
          {streamlined ||
          payload.shared_bot_allowed ||
          deploymentMode === "self-hosted" ||
          planId === "unlimited" ||
          payload.review_estimates === null ? null : (
            <div
              data-slot="install-free-callout"
              role="note"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-(--tone-neutral-border) bg-(--tone-neutral-bg) px-3 py-2.5"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-sm font-medium text-(--text-primary)">
                  {t(locale, "bots.sharedFree.title")}
                </p>
                <p className="text-sm text-(--text-secondary)">
                  {t(locale, "bots.sharedFree.body")}
                </p>
              </div>
              {canManage ? (
                <a
                  href={`${apiBase()}/settings?tab=plan-usage`}
                  onClick={(event) => spaClick(`${apiBase()}/settings?tab=plan-usage`, event)}
                  className="text-sm font-medium text-(--focus-ring) hover:underline"
                >
                  {t(locale, "bots.sharedFree.upgradeAction")}
                </a>
              ) : (
                <span className="text-sm text-muted-foreground">
                  {t(locale, "bots.sharedFree.memberHint")}
                </span>
              )}
            </div>
          )}
          {steps.bots === "upcoming" ? (
            <p className="text-sm text-muted-foreground">{t(locale, "apps.installFlow.botsUpcoming")}</p>
          ) : steps.bots === "proven" ? (
            <div data-slot="install-mounted" className="flex flex-col gap-1.5">
              <p className="text-xs text-(--text-muted)">
                {t(locale, "apps.installFlow.botsInstalled")}
              </p>
              <ul className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-(--text-primary)">
                {payload.selected_bot_ids.map((id) => (
                  <li key={id} data-bot-id={id}>
                    {byId.get(id)?.name ?? id}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {/* The panel's own re-read: a step that looks stuck gets a
                  visible action instead of a reload of the whole page. */}
              <div className="flex justify-end">
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onRetryRead}>
                  {t(locale, "apps.installFlow.refreshRead")}
                </Button>
              </div>
              {streamlined ? (
                <div data-slot="install-bot-choice" className="flex flex-col gap-3">
                  {isSelfHosted ? null : (
                    <p className="text-xs text-muted-foreground">
                      {t(locale, "apps.installFlow.streamlinedHint")}
                    </p>
                  )}
                  <BotCompareCards
                    locale={locale}
                    base={base}
                    selfHosted={isSelfHosted}
                    eligibility={sharedEligibility}
                    estimates={isSelfHosted ? null : (payload.review_estimates ?? null)}
                    spendableCreditMicros={
                      isSelfHosted ? null : (payload.spendable_credit_micros ?? null)
                    }
                    showFreeHint={!isSelfHosted && planId === "free"}
                    selected={activeChoice}
                    onSelect={(next) => {
                      if (next === activeChoice) return;
                      setBotChoice(next);
                      if (!canManage) return;
                      if (next === "shared") {
                        const target = payload.bots.find(
                          (bot) => !bot.owned && bot.readiness.ready && !isLockedShared(bot),
                        );
                        replaceDraft(target !== undefined ? [target.id] : []);
                      } else {
                        replaceDraft(existingByokBot !== null ? [existingByokBot.id] : []);
                      }
                    }}
                    readOnly={!canManage}
                    existingByokBot={existingByokBot === null ? null : { id: existingByokBot.id, name: existingByokBot.name }}
                    existingByokSelected={existingByokBot !== null ? useExistingByok : undefined}
                    existingByokShowNewForm={existingByokBot !== null ? showNewByokForm : undefined}
                    sharedBotName={isSelfHosted ? undefined : firstSharedBot?.name}
                    sharedBotMultiplier={isSelfHosted ? null : (firstSharedBot?.multiplier ?? null)}
                    onUseExistingByok={() => {
                      setBotChoice("byok");
                      if (
                        existingByokBot !== null &&
                        (activeChoice !== "byok" ||
                          !useExistingByok ||
                          !draft.includes(existingByokBot.id))
                      ) {
                        replaceDraft([existingByokBot.id]);
                      }
                      setUseExistingByok(true);
                      setShowNewByokForm(false);
                    }}
                    onToggleExistingByokNew={
                      existingByokBot !== null
                        ? () => {
                            if (!canManage) return;
                            setShowNewByokForm((prev) => {
                              const next = !prev;
                              setUseExistingByok(!next);
                              return next;
                            });
                          }
                        : undefined
                    }
                    onUpgrade={() => onboardingNavigation.assign(`${base}/settings?tab=plan-usage`)}
                    onReverify={() => void startConnect()}
                  />
                  {recoveryFailed && !githubRecovery ? (
                    <p role="status" className="text-sm text-(--tone-warn-fg)">
                      {t(locale, "settings.installConnectFailed")}
                    </p>
                  ) : null}
                  <QuickSetupPanel
                    key={`${base}:${app.github_app_id}`}
                    hidden={
                      activeChoice !== "byok" ||
                      (existingByokBot !== null && !showNewByokForm)
                    }
                    locale={locale}
                    base={base}
                    readOnly={!canManage || busy}
                    onReady={(result) => {
                      setCreatedBot(result);
                      replaceDraft([result.id]);
                      setUseExistingByok(false);
                      setShowNewByokForm(true);
                      onRetryRead();
                    }}
                    onAdvanced={
                      configurableOwnedBot === null
                        ? undefined
                        : () => onConfigure(configurableOwnedBot.id)
                    }
                  />
                </div>
              ) : null}
              {configPanel}
              {streamlined && configPanel === null ? (
                <details
                  data-slot="install-advanced-config"
                  className="border-t border-(--border-subtle) pt-3"
                >
                  <summary className="cursor-pointer text-sm font-medium text-(--text-secondary)">
                    {t(locale, "apps.installFlow.advancedConfig")}
                  </summary>
                  <fieldset
                    disabled={!canManage}
                    className="m-0 mt-3 flex min-w-0 flex-col gap-2 border-0 p-0"
                  >
                    {createEntry}
                  </fieldset>
                </details>
              ) : null}
              {!streamlined && readyBots.length === 0 && configPanel === null ? (
                // Nothing to mount yet: creation and configuration happen
                // HERE, in place. The entry creates a Bot (or resumes one of
                // this workspace's own unready Bots the read already lists)
                // and hands it to the configuration face above — the panel
                // never detours to the Bots page.
                <div
                  data-slot="install-create-bot"
                  className="flex flex-col gap-2 bg-(--surface-inset) px-3 py-3"
                >
                  <p className="text-sm font-medium text-(--text-primary)">
                    {t(locale, "apps.installFlow.createBotTitle")}
                  </p>
                  {canManage ? (
                    <p className="text-xs text-(--text-muted)">
                      {t(locale, "apps.installFlow.createBotBody")}
                    </p>
                  ) : null}
                  {canManage ? createEntry : null}
                  {/* Why each Bot cannot review yet — the reader's next action
                      is decided by the reason, not by the Bot's name. */}
                  <ul data-slot="install-unready-bots" className="flex flex-col gap-1 border-t border-(--border-subtle) pt-2">
                    {payload.bots.map((bot) => (
                      <li key={bot.id} className="text-xs text-(--text-muted)">
                        {bot.name}
                        {bot.readiness.reason === null
                          ? ` · ${t(locale, "apps.installFlow.ready")}`
                          : ` · ${t(locale, READINESS_KEYS[bot.readiness.reason])}`}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {canManage || draft.length > 0 ? (
              <div data-slot="install-draft" className="flex flex-col gap-2 border-t border-(--border-subtle) pt-3">
                <p className="text-sm font-medium text-(--text-primary)">{t(locale, "apps.installFlow.draftTitle")}</p>
                <p className="text-xs text-(--text-muted)">
                  {t(locale, "apps.installFlow.draftHint")}
                </p>
                {draft.length === 0 ? (
                  <p data-slot="install-draft-empty" className="text-sm text-(--text-muted)">
                    {t(locale, "apps.installFlow.draftEmpty")}
                  </p>
                ) : (
                  <ol className="flex flex-col border-t border-(--border-subtle)">
                    {draft.map((id, index) => {
                      const bot = byId.get(id);
                      const reason = bot?.readiness.ready === false ? bot.readiness.reason : null;
                      return (
                        <li
                          key={id}
                          data-slot="install-draft-row"
                          data-bot-id={id}
                          className="flex flex-wrap items-center gap-2 border-b border-(--border-subtle) py-2"
                        >
                          <span className="w-5 font-mono text-xs text-(--text-faint) tabular-nums">
                            {index + 1}
                          </span>
                          <span className="text-sm font-medium text-(--text-primary)">
                            {bot?.name ?? (createdBot?.id === id ? createdBot.name : id)}
                          </span>
                          {reason === null ? (
                            <span className="text-xs text-(--tone-success-fg)">
                              {t(locale, "apps.installFlow.ready")}
                            </span>
                          ) : (
                            <span className="text-xs text-(--tone-warn-fg)">
                              {t(locale, READINESS_KEYS[reason])}
                            </span>
                          )}
                          {/* A draft row that is the reason confirm is closed gets
                              its own repair action: the suggestion above is the
                              reader's next step, and hiding it behind an empty
                              ready set would strand a partial chain. */}
                          {canManage && bot !== undefined && configurableHere(bot) ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onClick={() => onConfigure(id)}
                            >
                              {t(locale, "apps.installFlow.configureNamed", { bot: bot.name })}
                            </Button>
                          ) : null}
                          {canManage ? (
                            <span className="flex items-center gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy || index === 0}
                                aria-label={t(locale, "apps.chain.moveUp", { bot: bot?.name ?? id })}
                                onClick={() => onMove(index, index - 1)}
                              >
                                ↑
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy || index === draft.length - 1}
                                aria-label={t(locale, "apps.chain.moveDown", { bot: bot?.name ?? id })}
                                onClick={() => onMove(index, index + 1)}
                              >
                                ↓
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy}
                                aria-label={t(locale, "apps.chain.removeBot", { bot: bot?.name ?? id })}
                                onClick={() => onRemove(id)}
                              >
                                ✕
                              </Button>
                            </span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ol>
                )}
                {canManage && addable.length > 0 ? (
                  <div data-slot="install-add-bots" className="flex flex-wrap items-center gap-2 pt-1">
                    <span className="text-xs text-(--text-muted)">
                      {t(locale, "apps.installFlow.addTitle")}
                    </span>
                    {addable.map((bot) => (
                      <Button
                        key={bot.id}
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        aria-label={t(locale, "apps.chain.addNamed", { bot: bot.name })}
                        onClick={() => onAdd(bot.id)}
                      >
                        + {bot.name}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>
              ) : null}
            </div>
          )}
        </InstallationStep>
      </ol>
      {notice ? (
        <div className="flex flex-wrap items-center gap-2">
          <PageNotice kind={notice.kind} message={notice.message} />
          {notice.retry ? (
            <Button type="button" variant="outline" size="sm" onClick={onRetryRead}>
              {t(locale, "common.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {steps.bots === "current" ? (
        canManage ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-(--border-subtle) pt-3">
            <Button type="button" disabled={!confirmable} onClick={onConfirm}>
              {busy
                ? t(locale, "apps.installFlow.confirming")
                : t(locale, "apps.installFlow.confirm")}
            </Button>
            {confirmable ? null : (
              <span className="text-xs text-(--text-muted)">
                {t(locale, "apps.installFlow.confirmBlocked")}
              </span>
            )}
          </div>
        ) : (
          <p data-slot="install-member" className="text-sm text-(--text-muted)">
            {t(locale, "apps.installation.managerRequired")}
          </p>
        )
      ) : null}
    </div>
  );
}


/**
 * The readiness reasons this panel cannot repair in place. Every other reason
 * is a configuration fact of an owned Bot — providers, chain, sandbox runtime —
 * which the embedded editor below writes.
 */
const OWNER_ONLY_REASONS = new Set<NonNullable<BotSetupReadiness["reason"]>>([
  "archived",
  "unavailable",
  "shared_unconfigured",
]);

/** An owned Bot this workspace may configure here, offered by the empty ready set. */
function configurableHere(bot: InstallationBotChoice): boolean {
  if (!bot.owned || !bot.can_manage || bot.readiness.ready) return false;
  const reason = bot.readiness.reason;
  return reason !== null && !OWNER_ONLY_REASONS.has(reason);
}

type ConfigPhase =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; payload: BotSettingsPayload };

/**
 * One Bot's configuration, rendered INSIDE the installation panel: the same
 * sections the Bot detail page's config tab renders, in the same order —
 * sandbox runtime, providers, then model chains — against the panel's
 * captured workspace base.
 *
 * Nothing here confirms the installation. Every completed step re-reads this
 * Bot, then asks the panel to re-read the installation setup, so the draft's
 * readiness is always the server's latest answer and the confirm control stays
 * the reader's own action.
 */
function FlowBotConfigurator({
  locale,
  base,
  botId,
  onSettled,
  onLeave,
}: {
  locale: Locale;
  base: string;
  botId: string;
  onSettled: () => Promise<void>;
  onLeave: () => void;
}) {
  const [ownership] = useState(requestOwnership);
  const [phase, setPhase] = useState<ConfigPhase>({ kind: "loading" });
  const [groups, setGroups] = useState<ModelOptionGroup[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const botPath = `${base}/api/review-bots/${encodeURIComponent(botId)}`;
  // The chain builder needs the provider vocabulary the last save just
  // changed, so the model options are re-read with the settings. A stale
  // option list answers no one: only the newest read paints.
  const readModels = useCallback(
    async (request: number): Promise<void> => {
      setModelsLoading(true);
      try {
        const models = parseModels(await fetchJson(`${botPath}/models`));
        if (!ownership.owns(request)) return;
        setGroups(models === null ? [] : models.groups);
      } catch {
        if (!ownership.owns(request)) return;
        setGroups([]);
      } finally {
        if (ownership.owns(request)) setModelsLoading(false);
      }
    },
    [botPath, ownership],
  );
  const read = useCallback(
    async (background: boolean): Promise<boolean> => {
      const request = ownership.begin();
      if (!background) setPhase({ kind: "loading" });
      const answer = await fetchJson(`${botPath}/bot`).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      );
      if (!ownership.owns(request)) return false;
      const payload = answer.ok ? parseBotSettings(answer.value) : null;
      if (payload === null) {
        // A background re-read keeps the last payload on screen: the save's
        // own outcome already told the reader the reload did not confirm it.
        if (!background) setPhase({ kind: "failed" });
        return false;
      }
      setPhase({ kind: "ready", payload });
      if (payload.owned === true && payload.can_manage) await readModels(request);
      return true;
    },
    [botPath, ownership, readModels],
  );
  useEffect(() => {
    void read(false);
    return () => ownership.retire();
  }, [read, ownership]);
  const reload = useCallback(async (): Promise<boolean> => {
    if (!(await read(true))) return false;
    await onSettled();
    return true;
  }, [onSettled, read]);
  const leave = (
    <div className="flex justify-end">
      <Button type="button" variant="ghost" size="sm" onClick={onLeave}>
        {t(locale, "apps.installFlow.configDone")}
      </Button>
    </div>
  );
  if (phase.kind === "loading") {
    return (
      <div
        data-slot="install-configure"
        data-bot-id={botId}
        data-phase="loading"
        className="flex flex-col gap-2 border-l-2 border-l-(--tone-accent-fg) bg-(--surface-inset) px-3 py-3"
      >
        <p className="text-sm text-(--text-muted)">{t(locale, "common.loading")}</p>
        {leave}
      </div>
    );
  }
  if (phase.kind === "failed") {
    return (
      <div
        data-slot="install-configure"
        data-bot-id={botId}
        data-phase="failed"
        className="flex flex-col gap-2 border-l-2 border-l-(--tone-accent-fg) bg-(--surface-inset) px-3 py-3"
      >
        <ErrorState
          locale={locale}
          message={t(locale, "apps.installFlow.configReadFailed")}
          onRetry={() => void read(false)}
        />
        {leave}
      </div>
    );
  }
  const { payload } = phase;
  return (
    <div
      data-slot="install-configure"
      data-bot-id={botId}
      data-phase="ready"
      className="flex flex-col gap-3 border-l-2 border-l-(--tone-accent-fg) bg-(--surface-inset) px-3 py-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-(--border-subtle) pb-2.5">
        <span className="flex flex-col gap-1">
          <span className="text-sm font-medium text-(--text-primary)">
            {t(locale, "apps.installFlow.configTitle", {
              bot: payload.app.name ?? botId,
            })}
          </span>
          <span className="text-xs text-(--text-muted)">
            {t(locale, "apps.installFlow.configHint")}
          </span>
        </span>
        {leave}
      </div>
      <BotSettingsView
        locale={locale}
        base={base}
        payload={payload}
        groups={groups}
        modelsLoading={modelsLoading}
        notice={
          payload.archived
            ? { kind: "warn", message: t(locale, "botDetail.archive.lockedNotice") }
            : null
        }
        onReload={reload}
      />
    </div>
  );
}


// ---------------------------------------------------------------- controller

/**
 * The `?install=` continuation panel: it READS what this App's installation
 * needs next every time it opens or is refreshed, and it confirms only through
 * the C5 chain write. Nothing here installs because the address asked, because
 * a Bot exists, or because the list row looked installed — the panel's every
 * state is the server's.
 */
export function AppInstallationFlow({
  locale,
  base,
  githubAppId,
  returnTick = 0,
  onClose,
  onInstalled,
}: {
  locale: Locale;
  base: string;
  githubAppId: number;
  /** Bumped by the page when the reader returns to it; a new value re-reads the setup. */
  returnTick?: number;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const [read, setRead] = useState<
    | { kind: "loading" }
    | { kind: "ok"; payload: AppInstallationSetupPayload }
    | { kind: "failed" }
  >({ kind: "loading" });
  const [draft, setDraft] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<InstallationFlowNotice | null>(null);
  // The Bot this panel is configuring in place. It survives a failed save or a
  // failed re-read — that is what lets the reader continue the same Bot — and
  // it is dropped only by the reader's own Leave action or a new address.
  const [configBotId, setConfigBotId] = useState<string | null>(null);
  // Monotonic ownership, exactly like the default-App write: an answer
  // addressed elsewhere — or to an earlier visit to the same address — may not
  // paint this panel.
  const [ownership] = useState(requestOwnership);
  // The setup reads own a second, independent token: a background readiness
  // refresh must not retire an in-flight confirm (which would leave
  // its busy flag set), and a stale refresh must not paint over a newer read.
  const [readOwnership] = useState(requestOwnership);
  // The ready ids the last served payload listed. A configuration step's
  // refresh compares against it, so a Bot the server already offered — and the
  // reader declined — is never mistaken for one that just became ready.
  const servedReady = useRef<Set<string>>(new Set());
  // Hidden non-owned ids reported by the latest confirm response, preventing a
  // newly created owned Bot (not yet in `payload.bots`) from being treated as
  // hidden and resurrected if removed before the next confirm.
  const confirmedHiddenIds = useRef<Set<string> | null>(null);
  const addressed = useRef(base);
  addressed.current = base;
  const load = useCallback(async (): Promise<void> => {
    const request = readOwnership.begin();
    setRead({ kind: "loading" });
    const payload = await loadInstallationSetup(base, githubAppId);
    if (!readOwnership.owns(request) || apiBase() !== base) return;
    if (payload === null) {
      setRead({ kind: "failed" });
      return;
    }
    servedReady.current = new Set(readyIdsOf(payload));
    confirmedHiddenIds.current = null;
    setRead({ kind: "ok", payload });
    // The served chain preselects the draft; nothing is written until the
    // reader confirms.
    setDraft(initialInstallationDraft(payload, readBoot().deploymentMode === "self-hosted"));
  }, [base, githubAppId, readOwnership]);
  useEffect(() => {
    void load();
    return () => readOwnership.retire();
  }, [load, readOwnership]);
  /**
   * Paint a re-read without disturbing the arrangement the reader made: only
   * what became ready since the last served payload joins the draft, never
   * dropping a row and never restoring one the reader removed.
   */
  const applyReadiness = useCallback((payload: AppInstallationSetupPayload): void => {
    const ready = readyIdsOf(payload);
    const selfHosted = readBoot().deploymentMode === "self-hosted";
    const ownedIds = selfHosted
      ? new Set([...payload.bots, ...payload.retained_bots].filter((bot) => bot.owned).map((bot) => bot.id))
      : null;
    // Only what BECAME ready joins the draft: an id the server already offered
    // and the reader left out is the reader's decision, not a new arrival.
    // Self-hosted admits owned ids only, matching initialInstallationDraft.
    const arrived = ready.filter(
      (id) => !servedReady.current.has(id) && (ownedIds === null || ownedIds.has(id)),
    );
    servedReady.current = new Set(ready);
    setRead({ kind: "ok", payload });
    setDraft((current) => [...current, ...arrived.filter((id) => !current.includes(id))]);
  }, []);
  /**
   * The background re-read a configuration step asks for: it never blanks the
   * panel. Readiness and the chain are the server's answers, so this is a read,
   * never an auto-confirm: a Bot that is still not ready stays in the draft,
   * blocks the confirm and shows its reason.
   */
  const refreshReadiness = useCallback(
    async (userInitiated = false): Promise<void> => {
      const request = readOwnership.begin();
      const payload = await loadInstallationSetup(base, githubAppId);
      if (!readOwnership.owns(request) || apiBase() !== base) return;
      if (payload === null) {
        if (userInitiated) {
          setNotice({
            kind: "error",
            message: t(locale, "apps.installation.readFailed"),
            retry: true,
          });
        }
        return;
      }
      applyReadiness(payload);
      if (userInitiated) {
        const failedMessage = t(locale, "apps.installation.readFailed");
        setNotice((current) =>
          current?.kind === "error" && current.retry && current.message === failedMessage
            ? null
            : current,
        );
      }
    },
    [applyReadiness, base, githubAppId, locale, readOwnership],
  );
  /**
   * The return to a parked document — a bfcache restore, a tab switch or a
   * window focus. GitHub's install page and the OAuth hand-off leave this page
   * behind, so the panel re-reads the setup instead of painting the action it
   * showed before the reader left. A failed re-read keeps the last panel; the
   * retry control owns that face.
   */
  const reloadOnReturn = useCallback(async (): Promise<void> => {
    // A return while this panel's own write is unanswered says nothing new:
    // the write's answer paints.
    if (busy) return;
    const request = readOwnership.begin();
    const payload = await loadInstallationSetup(base, githubAppId);
    if (!readOwnership.owns(request) || apiBase() !== base) return;
    if (payload === null) return;
    // A return that leaves the panel on the same open Bots step is not a new
    // visit: the draft the reader is assembling and the notice it is answering
    // stay theirs. Only a state transition (GitHub's install landing, an
    // external completion, a reset) hands the draft back to the server.
    if (
      read.kind === "ok" &&
      read.payload.app.installation.state === "pending" &&
      payload.app.installation.state === "pending"
    ) {
      applyReadiness(payload);
      return;
    }
    servedReady.current = new Set(readyIdsOf(payload));
    confirmedHiddenIds.current = null;
    setRead({ kind: "ok", payload });
    setDraft(initialInstallationDraft(payload, readBoot().deploymentMode === "self-hosted"));
    setNotice(null);
  }, [applyReadiness, base, busy, githubAppId, read, readOwnership]);
  const seenReturnTick = useRef(returnTick);
  const returnReload = useRef<() => Promise<void>>(async () => {});
  returnReload.current = reloadOnReturn;
  useEffect(() => {
    // The open read owns the mount; only a page that came back re-reads.
    if (returnTick === seenReturnTick.current) return;
    seenReturnTick.current = returnTick;
    void returnReload.current();
  }, [returnTick]);
  /**
   * One retry for every read-failure control in the panel. A read that last
   * succeeded keeps the draft the reader arranged — `refreshReadiness` is the
   * only re-read that does — while a failed read has no draft to keep and
   * starts the panel over through `load`. A reader's own retry says so when
   * the re-read fails; background re-reads stay silent.
   */
  const retryRead = useCallback((): void => {
    void (read.kind === "ok" ? refreshReadiness(true) : load());
  }, [load, read.kind, refreshReadiness]);
  // A new intent is a new visit: the write in flight, its busy flag, the
  // refusal it was answering and the Bot being configured all belong to the
  // App the panel was opened for. Opening another App's panel in place drops
  // them — the abandoned answer stays stale by token, so it can neither paint
  // this panel nor clear the flag this visit owns.
  useEffect(() => {
    ownership.retire();
    confirmedHiddenIds.current = null;
    setBusy(false);
    setNotice(null);
    setConfigBotId(null);
    // Leaving the page retires this visit as well: an unmounted panel has no
    // answer to give, and the token is what says so.
    return () => ownership.retire();
  }, [base, githubAppId, ownership]);
  const edit = useCallback((next: string[]): void => {
    setDraft(next);
    // A refusal about the previous draft is not this draft's fact.
    setNotice(null);
  }, []);
  const confirm = useCallback(async (): Promise<void> => {
    if (read.kind !== "ok") return;
    const selfHosted = readBoot().deploymentMode === "self-hosted";
    const botIds = selfHosted
      ? mergeHiddenSelectedIds(read.payload, draft, confirmedHiddenIds.current ?? undefined)
      : draft;
    const request = ownership.begin();
    const isCurrent = (): boolean => ownership.owns(request) && apiBase() === addressed.current;
    setBusy(true);
    setNotice(null);
    try {
      const answer = await patchJson(`${base}/api/apps/${githubAppId}/chain`, {
        botIds,
        confirmInstallation: true,
      });
      if (!isCurrent()) return;
      const parsed = answer.status === 200 ? parseAppChainSave(JSON.parse(answer.body)) : null;
      if (parsed === null) {
        setNotice({
          kind: "error",
          message: settingsErrorMessage(locale, answer.body, "common.saveFailed"),
          retry: false,
        });
        return;
      }
      if (parsed.refresh_needed) {
        // Saved, but the installation status could not be re-read: say so and
        // re-read on request instead of resubmitting the selection.
        setNotice({
          kind: "warn",
          message: t(locale, "apps.installation.savedRefreshNeeded"),
          retry: true,
        });
        return;
      }
      confirmedHiddenIds.current = new Set(
        parsed.chain.filter((row) => !row.owned).map((row) => row.bot_id),
      );
      setRead({
        kind: "ok",
        payload: {
          ...read.payload,
          app: { ...read.payload.app, installation: parsed.installation },
          selected_bot_ids: parsed.chain.map((row) => row.bot_id),
        },
      });
      setDraft(
        selfHosted
          ? parsed.chain.filter((row) => row.owned).map((row) => row.bot_id)
          : parsed.chain.map((row) => row.bot_id),
      );
      // Only the server's own `installed` state completes the flow. A saved
      // selection that still reads unfinished keeps the panel open on the
      // steps that remain, so the reader is never told the App is installed
      // before the server says so.
      if (parsed.installation.state === "installed") {
        onInstalled();
        return;
      }
      setNotice({
        kind: "warn",
        message: t(locale, "apps.installFlow.notConfirmed"),
        retry: false,
      });
    } catch {
      if (!isCurrent()) return;
      setNotice({ kind: "error", message: t(locale, "common.saveFailed"), retry: false });
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }, [base, draft, githubAppId, locale, onInstalled, ownership, read]);
  // The creation entry: the reusable create dialog plus one resume action per
  // owned Bot this workspace can still configure. Both hand a Bot id to the
  // same embedded editor — neither navigates away from the installation. A Bot
  // already in the draft is skipped: its own row carries that action, so the
  // reader never sees two controls for one Bot.
  const canManageSetup = read.kind === "ok" && read.payload.can_manage;
  const boot = readBoot();
  const deploymentMode = boot.deploymentMode;
  const workspaceRef = base.startsWith("/dashboard/") ? base.slice("/dashboard/".length) : null;
  const setupPlanId =
    deploymentMode === "self-hosted"
      ? null
      : (effectiveMembership(boot, workspaceRef)?.planId ?? null);
  const resumable =
    read.kind === "ok"
      ? read.payload.bots.filter((bot) => configurableHere(bot) && !draft.includes(bot.id))
      : [];
  const configure = (botId: string): void => {
    setNotice(null);
    setConfigBotId(botId);
  };
  // The creation's own answer is judged by the same token the confirm uses: an
  // id that arrives after the reader left this App belongs to
  // the address that asked, so it may not join this draft or open this editor.
  const createRequest = useRef<number | null>(null);
  const createEntry = (
    <div data-slot="install-create-actions" className="flex flex-wrap items-center gap-2">
      <CreateBotDialog
        locale={locale}
        base={base}
        disabled={!canManageSetup}
        onCreateStart={() => {
          createRequest.current = ownership.begin();
        }}
        onCreated={(botId) => {
          const request = createRequest.current;
          if (request === null || !ownership.owns(request) || apiBase() !== base) return;
          // A Bot created FOR this installation is part of the chain the
          // reader is assembling: it joins the draft at once (unready rows
          // stay visible with their reason and block the confirm), so the
          // panel never looks as if the creation went nowhere.
          setDraft((current) => (current.includes(botId) ? current : [...current, botId]));
          configure(botId);
          void refreshReadiness();
        }}
      />
      {resumable.map((bot) => (
        <Button
          key={bot.id}
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy || !canManageSetup}
          onClick={() => configure(bot.id)}
        >
          {t(locale, "apps.installFlow.configureNamed", { bot: bot.name })}
        </Button>
      ))}
    </div>
  );
  const configPanel =
    configBotId === null ? null : (
      <FlowBotConfigurator
        key={configBotId}
        locale={locale}
        base={base}
        botId={configBotId}
        onSettled={refreshReadiness}
        onLeave={() => setConfigBotId(null)}
      />
    );
  if (read.kind === "loading") {
    return (
      <FlowSection title={t(locale, "apps.installFlow.title")}>
        <p data-slot="installation-flow-loading" className="text-sm text-muted-foreground">
          {t(locale, "common.loading")}
        </p>
      </FlowSection>
    );
  }
  if (read.kind === "failed") {
    return (
      <FlowSection title={t(locale, "apps.installFlow.title")}>
        <div data-slot="installation-flow-error" className="flex flex-wrap items-center gap-2">
          <ErrorState
            locale={locale}
            message={t(locale, "apps.installation.readFailed")}
            onRetry={retryRead}
          />
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t(locale, "common.cancel")}
          </Button>
        </div>
      </FlowSection>
    );
  }
  const installation = read.payload.app.installation;
  return (
    <FlowSection
      title={t(locale, INSTALLATION_TITLE_KEYS[installation.state])}
      subtitle={t(locale, INSTALLATION_SUMMARY_KEYS[installation.state], {
        app: read.payload.app.name,
      })}
    >
      <InstallationFlowView
        locale={locale}
        base={base}
        payload={read.payload}
        draft={draft}
        busy={busy}
        notice={notice}
        createEntry={createEntry}
        configPanel={configPanel}
        deploymentMode={deploymentMode}
        planId={setupPlanId}
        onAdd={(botId) => edit([...draft, botId])}
        onRemove={(botId) => edit(draft.filter((id) => id !== botId))}
        onDraftChange={edit}
        onConfigure={configure}
        onMove={(from, to) => {
          if (to < 0 || to >= draft.length) return;
          const next = [...draft];
          const [moved] = next.splice(from, 1);
          if (moved === undefined) return;
          next.splice(to, 0, moved);
          edit(next);
        }}
        onConfirm={() => void confirm()}
        onRetryRead={retryRead}
        onClose={onClose}
      />
    </FlowSection>
  );
}

// ------------------------------------------------------- App detail CTA

/**
 * The App detail's way back into the continuation panel. It asks the C4 route
 * what this installation still needs — the detail payload says an installation
 * is bound, not that it is confirmed — and stays silent until the answer says
 * the work is unfinished. A read that fails says so with a retry: it never
 * renders "installed" and never hides the control behind a guess.
 */
export function ContinueInstallationCta({
  locale,
  base,
  githubAppId,
}: {
  locale: Locale;
  base: string;
  githubAppId: number;
}) {
  const [state, setState] = useState<{ kind: "idle" } | { kind: "failed" } | { kind: "loaded"; installed: boolean }>({
    kind: "idle",
  });
  const [ownership] = useState(requestOwnership);
  const load = useCallback(async (): Promise<void> => {
    const request = ownership.begin();
    const payload = await loadInstallationSetup(base, githubAppId);
    // An answer computed for a base this page no longer addresses says nothing
    // about the installation it would paint here.
    if (!ownership.owns(request) || apiBase() !== base) return;
    setState(
      payload === null
        ? { kind: "failed" }
        : { kind: "loaded", installed: payload.app.installation.state === "installed" },
    );
  }, [base, githubAppId, ownership]);
  useEffect(() => {
    void load();
    return () => ownership.retire();
  }, [load, ownership]);
  if (state.kind === "idle") return null;
  if (state.kind === "failed") {
    // One quiet line and its recovery — never a guess about the installation.
    return (
      <div data-slot="continue-installation-failed" className="flex flex-wrap items-center gap-2">
        <ErrorState
          locale={locale}
          message={t(locale, "apps.installation.readFailed")}
          onRetry={() => void load()}
        />
      </div>
    );
  }
  if (state.installed) return null;
  const href = installationContinueHref(base, githubAppId);
  return (
    <Button asChild variant="secondary" size="sm">
      <a data-slot="continue-installation" href={href} onClick={(event) => spaClick(href, event)}>
        {t(locale, "apps.installFlow.continue")}
      </a>
    </Button>
  );
}
