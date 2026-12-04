import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { Button, FlowSection, StatusBadge, type StatusTone } from "@design-system";
import { fetchJson, patchJson } from "../api";
import { requestOwnership } from "../request-ownership";
import { apiBase } from "../workspace-base";
import { ErrorState } from "../components/state/ErrorState";
import { PageNotice, type NoticeKind } from "./PageNotice";
import { postInstallationBind, settingsErrorMessage } from "./SettingsPage";
import { appInstallHref } from "../components/AppInstallIdentity";
import { CreateBotDialog } from "./BotsPage";
import { BotSettingsView } from "./BotSettingsPage";
import {
  installationConfirmable,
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
  type PendingBindRow,
} from "./data";
// ---------------------------------------------------------------- the address

/**
 * The installation intent this address carries: the App's NUMERIC GitHub id
 * under `install`. The query is navigation only — it grants no authority and
 * proves nothing about the installation. A value that is not a positive
 * integer is no intent, so the page offers no panel rather than a malformed
 * read.
 */
export function parseInstallIntent(search: string): number | null {
  const raw = new URLSearchParams(search).get("install");
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * This address with ONLY the installation intent dropped — every other
 * parameter and the hash stay, so closing the panel leaves the reader where
 * they were. `null` means there was no intent to strip.
 */
export function withoutInstallIntent(pathname: string, search: string, hash: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("install")) return null;
  params.delete("install");
  const query = params.toString();
  return `${pathname}${query === "" ? "" : `?${query}`}${hash}`;
}

/**
 * Where the Apps page's continuation panel lives, addressed to the panel's OWN
 * workspace — passed in, never re-derived from whichever page renders the CTA.
 */
export function installationContinueHref(base: string, githubAppId: number): string {
  return `${base}/apps?install=${githubAppId}`;
}

/**
 * The C4 setup read: what this App's installation needs NEXT, the Bots the
 * workspace may mount, and the installations still waiting to be claimed. A
 * body that does not parse is a failed read — never an empty success, because
 * an empty success would read as "nothing to do".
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

/**
 * What a Bot's own readiness fact names, and therefore what the reader can do
 * about it. `unavailable`/`archived` are the owner's to fix; the rest are
 * configuration the owner of an owned Bot completes here.
 */
const READINESS_KEYS: Record<NonNullable<BotSetupReadiness["reason"]>, DictionaryKey> = {
  archived: "apps.installFlow.readiness.archived",
  unavailable: "apps.installFlow.readiness.unavailable",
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
  step: "github" | "claim" | "bots";
  status: InstallationStep;
  title: string;
  children?: ReactNode;
}) {
  return (
    <li
      data-slot="install-step"
      data-step={step}
      data-status={status}
      className="flex flex-col gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{title}</span>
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
  return payload.bots.filter((bot) => bot.readiness.ready).map((bot) => bot.id);
}

// ------------------------------------------------------------------ the view

export type InstallationFlowNotice = { kind: NoticeKind; message: string; retry: boolean };

/**
 * The panel's markup, with every decision passed in. Split out of the
 * controller so the three steps can be asserted on rendered markup and so a
 * member's read-only face is the same component with `can_manage` false.
 */
export function InstallationFlowView({
  locale,
  payload,
  draft,
  busy,
  notice,
  claimWorkspaceId,
  binding,
  bindFailed,
  createEntry = null,
  configPanel = null,
  onClaim,
  onAdd,
  onRemove,
  onMove,
  onConfigure,
  onConfirm,
  onRetryRead,
  onClose,
}: {
  locale: Locale;
  payload: AppInstallationSetupPayload;
  draft: string[];
  busy: boolean;
  notice: InstallationFlowNotice | null;
  claimWorkspaceId: string | null;
  binding: number | null;
  bindFailed: boolean;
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
  onClaim: (row: PendingBindRow) => void;
  onAdd: (botId: string) => void;
  onRemove: (botId: string) => void;
  onMove: (from: number, to: number) => void;
  /** Open the in-place configuration of a draft row this workspace may still fix. */
  onConfigure: (botId: string) => void;
  onConfirm: () => void;
  onRetryRead: () => void;
  onClose: () => void;
}) {
  const { app, can_manage: canManage } = payload;
  const installation = app.installation;
  const steps = installationStepFacts(installation);
  const installHref = appInstallHref(app.slug);
  const readyBots = payload.bots.filter((bot) => bot.readiness.ready);
  const addable = readyBots.filter((bot) => !draft.includes(bot.id));
  const confirmable = installationConfirmable(payload, draft) && !busy;
  const byId = new Map(payload.bots.map((bot) => [bot.id, bot]));
  return (
    <div
      data-slot="installation-flow"
      data-app-id={app.id}
      data-state={installation.state}
      className="flex flex-col gap-4 rounded-md border border-border p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{app.name}</span>
            {app.is_platform ? (
              <StatusBadge tone="accent">{t(locale, "apps.cardPlatform")}</StatusBadge>
            ) : null}
            {app.owner_workspace_name !== null ? (
              <span className="text-xs text-muted-foreground">
                {t(locale, "apps.cardOwner", { workspace: app.owner_workspace_name })}
              </span>
            ) : null}
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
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
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex w-fit items-center gap-1.5 text-sm text-primary hover:underline"
                aria-label={t(locale, "settings.installLinkAria", {
                  link: t(locale, "settings.installLink"),
                  name: app.name,
                })}
              >
                {t(locale, "settings.installLink")}
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </a>
              <span className="text-xs text-muted-foreground">
                {t(locale, "apps.installReturnHint")}
              </span>
            </span>
          )}
        </InstallationStep>
        <InstallationStep
          locale={locale}
          step="claim"
          status={steps.claim}
          title={t(locale, "apps.installFlow.stepClaim")}
        >
          {steps.claim === "proven" ? (
            <p className="text-sm text-muted-foreground">{t(locale, "apps.installFlow.claimDone")}</p>
          ) : steps.claim === "upcoming" ? (
            <p className="text-sm text-muted-foreground">
              {t(locale, "apps.installFlow.claimUpcoming")}
            </p>
          ) : (
            <div data-slot="install-candidates" className="flex flex-col gap-2">
              <p className="text-sm font-medium">{t(locale, "settings.claimPendingHeading")}</p>
              <ul className="flex flex-col gap-2">
                {payload.pending_installations.map((row) => (
                  <InstallationCandidateLine
                    key={row.installation_id}
                    locale={locale}
                    row={row}
                    canManage={canManage}
                    binding={binding}
                    claimWorkspaceId={claimWorkspaceId}
                    onClaim={onClaim}
                  />
                ))}
              </ul>
              {bindFailed ? (
                <p role="status" className="text-sm text-(--tone-warn-fg)">
                  {t(locale, "settings.installBindFailed")}
                </p>
              ) : null}
            </div>
          )}
        </InstallationStep>
        <InstallationStep
          locale={locale}
          step="bots"
          status={steps.bots}
          title={t(locale, "apps.installFlow.stepBots")}
        >
          {steps.bots === "upcoming" ? (
            <p className="text-sm text-muted-foreground">{t(locale, "apps.installFlow.botsUpcoming")}</p>
          ) : steps.bots === "proven" ? (
            <div data-slot="install-mounted" className="flex flex-col gap-1">
              <p className="text-sm text-muted-foreground">
                {t(locale, "apps.installFlow.botsInstalled")}
              </p>
              <ul className="flex flex-wrap gap-2">
                {payload.selected_bot_ids.map((id) => (
                  <li key={id} data-bot-id={id} className="text-sm">
                    <StatusBadge tone="success">{byId.get(id)?.name ?? id}</StatusBadge>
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
              {configPanel}
              {readyBots.length === 0 && configPanel === null ? (
                // Nothing to mount yet: creation and configuration happen
                // HERE, in place. The entry creates a Bot (or resumes one of
                // this workspace's own unready Bots the read already lists)
                // and hands it to the configuration face above — the panel
                // never detours to the Bots page.
                <div
                  data-slot="install-create-bot"
                  className="flex flex-col gap-2 rounded-md border border-border p-3"
                >
                  <p className="text-sm font-semibold">
                    {t(locale, "apps.installFlow.createBotTitle")}
                  </p>
                  {canManage ? (
                    <p className="text-sm text-muted-foreground">
                      {t(locale, "apps.installFlow.createBotBody")}
                    </p>
                  ) : null}
                  {canManage ? createEntry : null}
                  {/* Why each Bot cannot review yet — the reader's next action
                      is decided by the reason, not by the Bot's name. */}
                  <ul data-slot="install-unready-bots" className="flex flex-col gap-1">
                    {payload.bots.map((bot) => (
                      <li key={bot.id} className="text-xs text-muted-foreground">
                        {bot.name}
                        {bot.readiness.reason === null
                          ? ` · ${t(locale, "apps.installFlow.ready")}`
                          : ` · ${t(locale, READINESS_KEYS[bot.readiness.reason])}`}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div data-slot="install-draft" className="flex flex-col gap-2">
                <p className="text-sm font-medium">{t(locale, "apps.installFlow.draftTitle")}</p>
                <p className="text-xs text-muted-foreground">
                  {t(locale, "apps.installFlow.draftHint")}
                </p>
                {draft.length === 0 ? (
                  <p data-slot="install-draft-empty" className="text-sm text-muted-foreground">
                    {t(locale, "apps.installFlow.draftEmpty")}
                  </p>
                ) : (
                  <ol className="flex flex-col gap-2">
                    {draft.map((id, index) => {
                      const bot = byId.get(id);
                      const reason = bot?.readiness.ready === false ? bot.readiness.reason : null;
                      return (
                        <li
                          key={id}
                          data-slot="install-draft-row"
                          data-bot-id={id}
                          className="flex flex-wrap items-center gap-2"
                        >
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {index + 1}
                          </span>
                          <span className="text-sm font-medium">{bot?.name ?? id}</span>
                          {reason === null ? (
                            <StatusBadge tone="success">
                              {t(locale, "apps.installFlow.ready")}
                            </StatusBadge>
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
                  <div data-slot="install-add-bots" className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      {t(locale, "apps.installFlow.addTitle")}
                    </span>
                    {addable.map((bot) => (
                      <Button
                        key={bot.id}
                        type="button"
                        variant="secondary"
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
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" disabled={!confirmable} onClick={onConfirm}>
              {busy
                ? t(locale, "apps.installFlow.confirming")
                : t(locale, "apps.installFlow.confirm")}
            </Button>
            {confirmable ? null : (
              <span className="text-xs text-muted-foreground">
                {t(locale, "apps.installFlow.confirmBlocked")}
              </span>
            )}
          </div>
        ) : (
          <p data-slot="install-member" className="text-sm text-muted-foreground">
            {t(locale, "apps.installation.managerRequired")}
          </p>
        )
      ) : null}
    </div>
  );
}

/**
 * One installation waiting to be claimed. The row's `claim_mode` is the SAME
 * fact the server branches on: an App holding a client secret is claimed per
 * repository on the scoped setup page, so its action links there; the other
 * mode binds the whole installation through the bind route.
 */
function InstallationCandidateLine({
  locale,
  row,
  canManage,
  binding,
  claimWorkspaceId,
  onClaim,
}: {
  locale: Locale;
  row: PendingBindRow;
  canManage: boolean;
  binding: number | null;
  claimWorkspaceId: string | null;
  onClaim: (row: PendingBindRow) => void;
}) {
  const repoClaim = row.claim_mode === "repo";
  const setupParams = new URLSearchParams({ installation_id: String(row.installation_id) });
  if (claimWorkspaceId !== null) setupParams.set("workspace", claimWorkspaceId);
  const setupHref = `/setup/${encodeURIComponent(row.app_id)}?${setupParams.toString()}`;
  return (
    <li
      data-slot="install-candidate"
      data-claim-mode={row.claim_mode}
      className="flex flex-col gap-1 rounded-md border border-border p-3"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">
          {row.account_login ??
            t(locale, "settings.installPendingUnknownAccount", { id: row.installation_id })}
        </span>
        <StatusBadge tone="warn">{t(locale, "settings.installPending")}</StatusBadge>
      </span>
      {repoClaim ? (
        <>
          <span className="text-xs text-muted-foreground">
            {t(locale, "settings.claimRepoEligibility")}
          </span>
          <span className="text-xs text-muted-foreground">{t(locale, "settings.claimRepoNote")}</span>
        </>
      ) : (
        <>
          <span className="text-xs text-muted-foreground">{t(locale, "settings.claimExclusive")}</span>
          <span className="text-xs text-muted-foreground">{t(locale, "settings.claimConflict")}</span>
        </>
      )}
      <span className="text-xs text-muted-foreground">{t(locale, "settings.claimIrreversible")}</span>
      {row.can_bind && canManage ? (
        repoClaim ? (
          <Button asChild variant="secondary" size="sm">
            <a data-slot="claim-setup" href={setupHref}>
              {t(locale, "settings.claimAction")}
            </a>
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={binding !== null}
            onClick={() => onClaim(row)}
          >
            {t(locale, "settings.claimAction")}
          </Button>
        )
      ) : null}
    </li>
  );
}

// ------------------------------------------------------- the embedded config

/**
 * The readiness reasons this panel cannot repair in place. Every other reason
 * is a configuration fact of an owned Bot — providers, chain, sandbox runtime —
 * which the embedded editor below writes.
 */
const OWNER_ONLY_REASONS = new Set<NonNullable<BotSetupReadiness["reason"]>>([
  "archived",
  "unavailable",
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
        className="flex flex-col gap-2 rounded-md border border-border p-3"
      >
        <p className="text-sm text-muted-foreground">{t(locale, "common.loading")}</p>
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
        className="flex flex-col gap-2 rounded-md border border-border p-3"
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
      className="flex flex-col gap-3 rounded-md border border-border p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <span className="flex flex-col gap-1">
          <span className="text-sm font-semibold">
            {t(locale, "apps.installFlow.configTitle", {
              bot: payload.app.name ?? botId,
            })}
          </span>
          <span className="text-xs text-muted-foreground">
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
 * the C5 chain write. Nothing here claims an installation because the address
 * asked, because a Bot exists, or because the list row looked installed — the
 * panel's every claim is the server's.
 */
export function AppInstallationFlow({
  locale,
  base,
  githubAppId,
  claimWorkspaceId,
  onClose,
  onInstalled,
}: {
  locale: Locale;
  base: string;
  githubAppId: number;
  claimWorkspaceId: string | null;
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
  const [binding, setBinding] = useState<number | null>(null);
  const [bindFailed, setBindFailed] = useState(false);
  // The Bot this panel is configuring in place. It survives a failed save or a
  // failed re-read — that is what lets the reader continue the same Bot — and
  // it is dropped only by the reader's own Leave action or a new address.
  const [configBotId, setConfigBotId] = useState<string | null>(null);
  // Monotonic ownership, exactly like the bind and default-App writes: an
  // answer addressed elsewhere — or to an earlier visit to the same address —
  // may not paint this panel.
  const [ownership] = useState(requestOwnership);
  // The setup reads own a second, independent token: a background readiness
  // refresh must not retire an in-flight claim or confirm (which would leave
  // its busy flag set), and a stale refresh must not paint over a newer read.
  const [readOwnership] = useState(requestOwnership);
  // The ready ids the last served payload listed. A configuration step's
  // refresh compares against it, so a Bot the server already offered — and the
  // reader declined — is never mistaken for one that just became ready.
  const servedReady = useRef<Set<string>>(new Set());
  const addressed = useRef(base);
  addressed.current = base;
  const load = useCallback(async (): Promise<void> => {
    const request = readOwnership.begin();
    setRead({ kind: "loading" });
    setBindFailed(false);
    const payload = await loadInstallationSetup(base, githubAppId);
    if (!readOwnership.owns(request) || apiBase() !== base) return;
    if (payload === null) {
      setRead({ kind: "failed" });
      return;
    }
    servedReady.current = new Set(readyIdsOf(payload));
    setRead({ kind: "ok", payload });
    // The served chain preselects the draft; nothing is written until the
    // reader confirms.
    setDraft(payload.selected_bot_ids);
  }, [base, githubAppId, readOwnership]);
  useEffect(() => {
    void load();
    return () => readOwnership.retire();
  }, [load, readOwnership]);
  /**
   * The background re-read a configuration step asks for: it never blanks the
   * panel, and it keeps the draft the reader arranged — appending only what
   * became ready since the last served payload, never dropping a row and never
   * restoring one the reader removed. Readiness and the chain are the server's
   * answers, so this is a read, never an auto-confirm: a Bot that is still not
   * ready stays in the draft, blocks the confirm and shows its reason.
   */
  const refreshReadiness = useCallback(async (): Promise<void> => {
    const request = readOwnership.begin();
    const payload = await loadInstallationSetup(base, githubAppId);
    if (!readOwnership.owns(request) || apiBase() !== base) return;
    if (payload === null) return;
    const ready = readyIdsOf(payload);
    // Only what BECAME ready joins the draft: an id the server already offered
    // and the reader left out is the reader's decision, not a new arrival.
    const arrived = ready.filter((id) => !servedReady.current.has(id));
    servedReady.current = new Set(ready);
    setRead({ kind: "ok", payload });
    setDraft((current) => [...current, ...arrived.filter((id) => !current.includes(id))]);
  }, [base, githubAppId, readOwnership]);
  /**
   * One retry for every read-failure control in the panel. A read that last
   * succeeded keeps the draft the reader arranged — `refreshReadiness` is the
   * only re-read that does — while a failed read has no draft to keep and
   * starts the panel over through `load`.
   */
  const retryRead = useCallback((): void => {
    void (read.kind === "ok" ? refreshReadiness() : load());
  }, [load, read.kind, refreshReadiness]);
  // A new intent is a new visit: the write in flight, its busy flag, the
  // refusal it was answering and the Bot being configured all belong to the
  // App the panel was opened for. Opening another App's panel in place drops
  // them — the abandoned answer stays stale by token, so it can neither paint
  // this panel nor clear the flag this visit owns.
  useEffect(() => {
    ownership.retire();
    setBusy(false);
    setBinding(null);
    setBindFailed(false);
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
    const request = ownership.begin();
    const isCurrent = (): boolean => ownership.owns(request) && apiBase() === addressed.current;
    setBusy(true);
    setNotice(null);
    try {
      const answer = await patchJson(`${base}/api/apps/${githubAppId}/chain`, {
        botIds: draft,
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
      setRead({
        kind: "ok",
        payload: { ...read.payload, app: { ...read.payload.app, installation: parsed.installation } },
      });
      setDraft(parsed.chain.map((row) => row.bot_id));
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
  const claim = useCallback(
    async (row: PendingBindRow): Promise<void> => {
      const request = ownership.begin();
      const isCurrent = (): boolean => ownership.owns(request) && apiBase() === addressed.current;
      setBinding(row.installation_id);
      setBindFailed(false);
      try {
        const outcome = await postInstallationBind(
          base,
          row.app_github_app_id,
          row.installation_id,
          isCurrent,
        );
        if (!isCurrent()) return;
        if (outcome === "failed") {
          setBindFailed(true);
          return;
        }
        // "setup" and "authorize" already navigated the caller.
        if (outcome === "bound") await load();
      } finally {
        if (isCurrent()) setBinding(null);
      }
    },
    [base, load, ownership],
  );
  // The creation entry: the reusable create dialog plus one resume action per
  // owned Bot this workspace can still configure. Both hand a Bot id to the
  // same embedded editor — neither navigates away from the installation. A Bot
  // already in the draft is skipped: its own row carries that action, so the
  // reader never sees two controls for one Bot.
  const resumable =
    read.kind === "ok"
      ? read.payload.bots.filter((bot) => configurableHere(bot) && !draft.includes(bot.id))
      : [];
  const configure = (botId: string): void => {
    setNotice(null);
    setConfigBotId(botId);
  };
  // The creation's own answer is judged by the same token the claim and the
  // confirm use: an id that arrives after the reader left this App belongs to
  // the address that asked, so it may not join this draft or open this editor.
  const createRequest = useRef<number | null>(null);
  const createEntry = (
    <div data-slot="install-create-actions" className="flex flex-wrap items-center gap-2">
      <CreateBotDialog
        locale={locale}
        base={base}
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
          disabled={busy}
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
  return (
    <FlowSection title={t(locale, "apps.installFlow.title")} subtitle={read.payload.app.name}>
      <InstallationFlowView
        locale={locale}
        payload={read.payload}
        draft={draft}
        busy={busy}
        notice={notice}
        claimWorkspaceId={claimWorkspaceId}
        binding={binding}
        bindFailed={bindFailed}
        createEntry={createEntry}
        configPanel={configPanel}
        onClaim={(row) => void claim(row)}
        onAdd={(botId) => edit([...draft, botId])}
        onRemove={(botId) => edit(draft.filter((id) => id !== botId))}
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
    // One quiet line and its recovery — never a claim about the installation.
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
      <a data-slot="continue-installation" href={href}>
        {t(locale, "apps.installFlow.continue")}
      </a>
    </Button>
  );
}
