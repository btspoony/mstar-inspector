import { useEffect, useState, type SubmitEvent, type ReactNode } from "react";
import { ChevronDown, ChevronUp, ExternalLink, Plus } from "lucide-react";
import { t, type DictionaryKey } from "../../i18n";
import styles from "../pages.module.css";
import {
  Button,
  FlowSection,
  Input,
  StatusBadge,
} from "@design-system";
import { SearchableCombobox } from "../components/SearchableCombobox";
import { AppAvatar } from "../components/AppAvatar";
import { AppInstallIdentity, appInstallHref } from "../components/AppInstallIdentity";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { SettingsRow } from "../components/SettingsRow";
import { fetchJson, postForm, postJson, putJson, refreshAppMetadata } from "../api";
import type { SpaBoot } from "../boot";
import { workspaceRefOf } from "../routes";
import { apiBase, currentOrigin } from "../workspace-base";
import { formatRelativeTime } from "../relative-time";
import { useRenameMembership } from "../workspace-memberships";
import {
  appDisplayName,
  DEFAULT_CHAIN_NAME,
  isPaused,
  modelChainTabs,
  REVIEW_LEVELS,
  seatRoleValues,
  seatSelectValue,
  splitModelChain,
  chainRowKey,
  moveChainEntry,
  type BotConfigSections,
  type ModelOptionGroup,
  type ReviewLevel,
  type AppIdentityCardApp,
  type AppInstallApp,
  type BotSettingsAppMeta,
  type SettingsAppMeta,
  type SettingsIdentityAppMeta,
  type SettingsManagePayload,
  type SettingsPayload,
  type TargetReviewSlice,
} from "./data";
import { useSaveSignal } from "../components/save-signal";
import { NoticeRegion, PageNotice, SaveInFlight, type OpNotice } from "./PageNotice";
import { settingsErrorMessage, settingsOpOutcome } from "./settings-helpers";
export type PendingAction =
  | { kind: "pause" | "resume" | "disable" | "enable" | "delete" }
  | { kind: "share" | "unshare" }
  | { kind: "remove-chain"; name: string }
  | { kind: "remove-key"; provider: string; keyId: string; last4: string }
  | { kind: "remove-custom"; providerId: string };
/**
 * The identity-only App settings face: the GitHub identity card and nothing
 * else. Every manager face and every review-policy control lives on the pages
 * that own them (the App page's bot sections, the repository surface's target
 * policy), so this body has no manager branch to fall through to — the App the
 * caller names is not writable from here whatever the payload says.
 */
export function SettingsView({
  locale,
  payload,
}: {
  locale: SpaBoot["locale"];
  payload: SettingsPayload;
}) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col">
        <AppInfoSection
          locale={locale}
          app={payload.app}
          workspaceId={payload.workspace_id}
          canManage={false}
        />
      </div>
    </div>
  );
}
/** The dialog copy for a confirmed action — shared with the bot page's remove actions. */
export function pendingConfirmCopy(
  locale: SpaBoot["locale"],
  name: string,
  pending: PendingAction | null,
): { title: string; body: string; action: string; destructive: boolean } | null {
  if (!pending) return null;
  if (pending.kind === "remove-chain") {
    return {
      title: t(locale, "settings.confirmRemoveChainTitle", { name: pending.name }),
      body: t(locale, "settings.confirmRemoveChainBody", { name: pending.name }),
      action: t(locale, "settings.remove"),
      destructive: true,
    };
  }
  if (pending.kind === "remove-key") {
    return {
      title: t(locale, "settings.confirmRemoveKeyTitle", {
        provider: pending.provider,
        last4: pending.last4 === "" ? t(locale, "settings.keyTooShort") : pending.last4,
      }),
      body: t(locale, "settings.confirmRemoveKeyBody", { provider: pending.provider }),
      action: t(locale, "settings.remove"),
      destructive: true,
    };
  }
  if (pending.kind === "remove-custom") {
    return {
      title: t(locale, "settings.confirmRemoveCustomTitle", { provider: pending.providerId }),
      body: t(locale, "settings.confirmRemoveCustomBody", { provider: pending.providerId }),
      action: t(locale, "settings.remove"),
      destructive: true,
    };
  }
  if (pending.kind === "share") {
    return {
      title: t(locale, "botSettings.confirmShareTitle", { name }),
      body: t(locale, "botSettings.confirmShareBody"),
      action: t(locale, "botSettings.shareAction"),
      destructive: false,
    };
  }
  if (pending.kind === "unshare") {
    return {
      title: t(locale, "botSettings.confirmUnshareTitle", { name }),
      body: t(locale, "botSettings.confirmUnshareBody"),
      action: t(locale, "botSettings.unshareAction"),
      destructive: true,
    };
  }
  const map = {
    pause: {
      title: t(locale, "settings.confirmPauseTitle", { slug: name }),
      body: t(locale, "settings.confirmPauseBody"),
      action: t(locale, "apps.actions.pause"),
      destructive: false,
    },
    resume: {
      title: t(locale, "settings.confirmResumeTitle", { slug: name }),
      body: t(locale, "settings.confirmResumeBody"),
      action: t(locale, "apps.actions.resume"),
      destructive: false,
    },
    disable: {
      title: t(locale, "settings.confirmDisableTitle", { slug: name }),
      body: t(locale, "settings.confirmDisableBody"),
      action: t(locale, "settings.confirmDisableAction"),
      destructive: true,
    },
    enable: {
      title: t(locale, "settings.confirmEnableTitle", { slug: name }),
      body: t(locale, "settings.confirmEnableBody"),
      action: t(locale, "apps.actions.enable"),
      destructive: false,
    },
    delete: {
      title: t(locale, "settings.confirmDeleteTitle", { slug: name }),
      body: t(locale, "settings.confirmDeleteBody"),
      action: t(locale, "settings.confirmDeleteButton"),
      destructive: true,
    },
  } as const;
  return map[pending.kind];
}
/**
 * (AD-623): the manager-face link target — the GitHub App settings
 * page derived from the cached public html_url. The slug is the segment right
 * after an `apps` segment — the pathname's `apps/<slug>` tail, exactly one
 * segment after `apps` (trailing slash tolerated) — never a deeper sub-path:
 * `/apps/acme/settings` derives null, not slug "settings" (qc round 1,
 * qc2-F-001); an already settings-shaped url keeps deriving idempotently.
 * Deliberately never `github_name` (display name ≠ URL slug) and never the
 * local `SettingsAppMeta.id` (local App UID ≠ GitHub App slug).
 * The server
 * validates only the `https://` prefix (github-app-metadata.ts), so an
 * unusable shape — no `apps/<slug>` tail, or a value `new URL` cannot parse —
 * returns null and the caller keeps the public-page link (runtime
 * degradation, never a dead href).
 */
export function githubAppSettingsUrl(githubHtmlUrl: string): string | null {
  try {
    const segments = new URL(githubHtmlUrl).pathname.split("/").filter(Boolean);
    const slug =
      segments.length >= 2 && segments[segments.length - 2] === "apps"
        ? segments[segments.length - 1]
        : null;
    return slug ? `https://github.com/settings/apps/${slug}` : null;
  } catch {
    return null;
  }
}
/**
 * The GitHub identity card — avatar, hyperlinked name,
 * description, and the numeric App id, fed by the cached GitHub profile the
 * settings route serves (migration 0019 columns). Rendered outside the
 * can_manage conditional, so managers and members alike see it (AC3).
 * (AD-623): `canManage` switches the GitHub action link's destination —
 * managers reach the App's GitHub settings page (githubAppSettingsUrl over
 * the cached html_url), members keep the public page. The synced name itself
 * is not repeated: the identity lives in the page header, once.
 * Degradation is strictly per-field (global constraint): a null field
 * simply does not render — a never-synced App shows the placeholder mark and
 * its local App id with no link, no error state, no layout collapse
 * (the fail-open UI face of the AD-531 read path).
 */
export function AppInfoSection({
  locale,
  app,
  workspaceId,
  canManage,
  onReload,
  credentialsSlot,
}: {
  locale: SpaBoot["locale"];
  app: SettingsIdentityAppMeta | SettingsAppMeta | AppIdentityCardApp | BotSettingsAppMeta;
  workspaceId: string;
  canManage: boolean;
  onReload?: () => Promise<unknown>;
  credentialsSlot?: ReactNode;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  async function refreshMetadata(): Promise<void> {
    const githubAppId = app.github_app_id;
    if (githubAppId === null) return;
    setRefreshing(true);
    try {
      const answer = await refreshAppMetadata(apiBase(), githubAppId);
      if (!answer.ok) {
        setNotice({
          kind: "error",
          message: settingsErrorMessage(locale, answer.body, "common.saveFailed"),
        });
        return;
      }
      const outcome: OpNotice = { kind: "success", message: t(locale, "settings.appInfoRefreshDone") };
      setNotice(outcome);
      await onReload?.();
    } finally {
      setRefreshing(false);
    }
  }
  const settingsHref =
    canManage && app.github_html_url ? githubAppSettingsUrl(app.github_html_url) : null;
  return (
    <FlowSection title={t(locale, "settings.appInfo")}>
      <div className="flex items-start gap-4">
        <AppAvatar
          src={app.github_avatar_url}
          appId={app.github_app_id}
          className="h-12 w-12 shrink-0 rounded-full border border-(--border-default) object-cover"
        />
        <div className="flex min-w-0 flex-col gap-1">
          {app.github_html_url ? (
            <a
              href={settingsHref ?? app.github_html_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-(--focus-ring) hover:underline mobile:min-h-11"
            >
              {t(locale, settingsHref ? "settings.appInfoManageOnGithub" : "settings.appInfoViewOnGithub")}
              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </a>
          ) : null}
          {app.github_description ? <p className="text-sm">{app.github_description}</p> : null}
          {app.github_app_id === null ? null : (
            <p className="text-sm text-muted-foreground">
              {t(locale, "settings.appInfoAppId", { id: app.github_app_id })}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {t(locale, "settings.appInfoLocalId", { id: app.id })}
          </p>
          {canManage ? (
            <p className="text-xs text-muted-foreground">
              {t(locale, "settings.appInfoDeliveryUrl")}{" "}
              <code className="select-all rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                {`${currentOrigin()}/webhook/${workspaceId}/${app.id}`}
              </code>
            </p>
          ) : null}
          {app.github_metadata_synced_at ? (
            <p className="text-xs text-muted-foreground">
              {t(locale, "settings.appInfoSynced", {
                time: formatRelativeTime(app.github_metadata_synced_at, locale),
              })}
            </p>
          ) : null}
          {credentialsSlot}
        </div>
      </div>
      {canManage && onReload && app.github_app_id !== null ? (
        <div className="flex flex-col gap-2">
          <div>
            <Button type="button" variant="secondary" disabled={refreshing} onClick={() => void refreshMetadata()}>
              {t(locale, "settings.appInfoRefresh")}
            </Button>
          </div>
          <NoticeRegion notice={notice} />
        </div>
      ) : null}
    </FlowSection>
  );
}
/** The User authorization callback URL an App needs before its secret can be used. */
const APP_CALLBACK_PATH = "/dashboard/oauth/app-callback";
/**
 * The App's stored credentials as one table: the private key and webhook
 * secret the App was created with, plus the OAuth client secret the creator
 * may (re)set here. Every value is encrypted at rest and never read back, so a
 * row states saved / not configured only. `client_secret_settable` is the
 * whole permission — the page never re-derives the creator rule.
 */
export function AppCredentialsTable({
  locale,
  githubAppId,
  configured,
  settable,
  onReload,
}: {
  locale: SpaBoot["locale"];
  githubAppId: number | null;
  configured: boolean;
  settable: boolean;
  onReload?: (options?: { background?: boolean }) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  const isConfigured = configured || saved;
  const dirty = draft.trim().length > 0;
  async function onSubmit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || githubAppId === null) return;
    const secret = draft.trim();
    if (secret.length === 0) {
      setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const { status } = await postJson(
        `${apiBase()}/api/apps/${githubAppId}/client-secret`,
        { client_secret: secret },
      );
      if (status < 200 || status >= 300) {
        setNotice({
          kind: "error",
          message: t(locale, status === 403 ? "settings.clientSecretCreatorOnly" : "common.saveFailed"),
        });
        return;
      }
      setDraft("");
      setSaved(true);
      setNotice({ kind: "success", message: t(locale, "settings.clientSecretSaved") });
      await onReload?.({ background: true });
    } catch {
      setNotice({ kind: "error", message: t(locale, "common.saveFailed") });
    } finally {
      setBusy(false);
    }
  }
  const encrypted = `${t(locale, "appDetail.credentialsSaved")} · ${t(locale, "appDetail.credentialsEncrypted")}`;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium">{t(locale, "appDetail.credentialsTitle")}</p>
      <div className="overflow-hidden rounded-lg border border-(--border-default)">
        <table className="w-full text-sm">
          <tbody>
            <tr className="border-b border-(--border-default)">
              <th scope="row" className="w-1/3 px-3 py-2 text-left font-normal">
                {t(locale, "appDetail.credentialsPrivateKey")}
              </th>
              <td className="px-3 py-2 text-muted-foreground">{encrypted}</td>
            </tr>
            <tr className="border-b border-(--border-default)">
              <th scope="row" className="w-1/3 px-3 py-2 text-left font-normal">
                {t(locale, "appDetail.credentialsWebhookSecret")}
              </th>
              <td className="px-3 py-2 text-muted-foreground">{encrypted}</td>
            </tr>
            <tr>
              <th scope="row" className="w-1/3 px-3 py-2 text-left font-normal align-top">
                {t(locale, "settings.clientSecretLabel")}
              </th>
              <td className="px-3 py-2" data-slot="app-client-secret">
                <div className="flex flex-col gap-2">
                  <p className="text-sm">
                    {isConfigured
                      ? t(locale, "appDetail.credentialsSaved")
                      : t(locale, "appDetail.credentialsNotConfigured")}
                  </p>
                  {settable ? (
                    <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => void onSubmit(event)}>
                      <Input
                        aria-label={t(locale, "settings.clientSecretLabel")}
                        type="password"
                        autoComplete="off"
                        className="w-64"
                        value={draft}
                        onChange={(event) => {
                          setDraft(event.target.value);
                          setNotice(null);
                        }}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          setDraft("");
                          setNotice(null);
                        }}
                      >
                        {t(locale, "common.cancel")}
                      </Button>
                      <Button type="submit" disabled={busy || !dirty}>
                        {busy
                          ? t(locale, "common.saving")
                          : isConfigured
                            ? t(locale, "settings.clientSecretRotate")
                            : t(locale, "common.save")}
                      </Button>
                    </form>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t(locale, "settings.clientSecretCreatorOnly")}</p>
                  )}
                  {/* The first-time setup instructions describe work still to do,
                      so they belong to the not-configured state only. */}
                  {settable && !isConfigured ? (
                    <p className="text-xs text-muted-foreground">
                      {t(locale, "settings.clientSecretHint", {
                        callback: `${currentOrigin()}${APP_CALLBACK_PATH}`,
                      })}
                    </p>
                  ) : null}
                  <NoticeRegion notice={notice} />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
/**
 * The Installed tab's first block: the GitHub installation entry point.
 *
 * Both scopes keep the same plain share link (derived from the cached GitHub
 * slug; an App whose metadata has not synced explains that instead of
 * rendering a dead link). Installing on GitHub is what records the
 * installation — the `installation.created` webhook writes the installation
 * fact the workspace attaches from the setup page. The block also names the
 * target's bound installation — its account, and when GitHub no longer has it,
 * that reviews stopped until it comes back.
 */
export function AppInstallSection({
  locale,
  app,
  installation,
  blocked,
  showIdentity = true,
}: {
  locale: SpaBoot["locale"];
  app: AppInstallApp;
  installation: SettingsManagePayload["installation"];
  blocked: boolean;
  showIdentity?: boolean;
}) {
  const slug = app.github_slug;
  const name = appDisplayName(app);
  const href = appInstallHref(slug);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectFailed, setConnectFailed] = useState(false);
  // The connect entry starts Task 2's `connect` intent: the callback attaches
  // every installation of this App the caller's GitHub account can reach.
  async function connect(): Promise<void> {
    if (connectBusy) return;
    setConnectBusy(true);
    setConnectFailed(false);
    try {
      const { status, body: answer } = await postForm(
        `${apiBase()}/api/apps/${app.github_app_id}/connect-installations`,
        {},
      );
      const authorizeUrl =
        status === 200 ? (JSON.parse(answer) as { authorize_url?: unknown }).authorize_url : undefined;
      if (typeof authorizeUrl !== "string" || !authorizeUrl.startsWith("https://github.com/login/oauth/authorize")) {
        setConnectFailed(true);
        return;
      }
      window.location.assign(authorizeUrl);
    } catch {
      setConnectFailed(true);
    } finally {
      setConnectBusy(false);
    }
  }
  const body = (
    <>
      {blocked || href === null ? null : (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex w-fit items-center gap-1.5 text-sm text-(--focus-ring) hover:underline mobile:min-h-11"
          aria-label={t(locale, "settings.installLinkAria", {
            link: t(locale, "settings.installLink"),
            name,
          })}
        >
          {t(locale, "settings.installLink")}
          <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </a>
      )}
      {blocked ? null : href === null ? (
        <p className="text-sm text-muted-foreground">{t(locale, "settings.installNoSlug")}</p>
      ) : null}
      {blocked ? null : (
        <div className="flex flex-wrap items-center gap-2" data-slot="connect-installations">
          <Button type="button" variant="secondary" disabled={connectBusy} onClick={() => void connect()}>
            {t(locale, "settings.installConnect")}
          </Button>
          <span className="text-xs text-muted-foreground">{t(locale, "settings.installConnectBody")}</span>
          {connectFailed ? (
            <p role="status" className="text-sm text-(--tone-warn-fg)">
              {t(locale, "settings.installConnectUnavailable")}
            </p>
          ) : null}
        </div>
      )}
      {installation === null ? null : (
        <p className="text-sm text-muted-foreground">
          {installation.account_login === null
            ? t(locale, "settings.installBoundNoAccount", { id: String(installation.id) })
            : t(locale, "settings.installBoundAccount", { account: installation.account_login })}
        </p>
      )}
      {installation !== null && installation.removed ? (
        <p className="text-sm text-(--tone-warn-fg)">{t(locale, "settings.installRemoved")}</p>
      ) : null}
    </>
  );
  return (
    <FlowSection title={t(locale, "settings.install")} subtitle={href === null ? undefined : t(locale, "settings.installCopy")}>
      {showIdentity ? (
        <AppInstallIdentity
          locale={locale}
          name={name}
          avatarSrc={app.github_avatar_url}
          appId={app.github_app_id}
          href={null}
        >
          {body}
        </AppInstallIdentity>
      ) : (
        <div className="flex min-w-0 flex-col gap-1">{body}</div>
      )}
    </FlowSection>
  );
}
/**
 * The bot's installation roster — every installation the settings read
 * carries, one row each, under the same heading and count the header band
 * already names. Both figures come from `installations`, the one array the
 * payload hands this page, so a row can never disagree with the band.
 *
 * The read carries this workspace's LIVE attachments only (a removed one stays
 * out of the roster), and `seen_at` is null until GitHub's webhook reports the
 * row — the cell says "never" instead of inventing a sync time.
 */
export function AppInstallationsSection({
  locale,
  installations,
}: {
  locale: SpaBoot["locale"];
  installations: BotConfigSections["installations"];
}) {
  const columns: DataTableColumn<BotConfigSections["installations"][number]>[] = [
    {
      header: t(locale, "settings.installationsAccount"),
      cell: (row) => row.account_login ?? t(locale, "common.time.unknown"),
    },
    {
      header: t(locale, "settings.installationsId"),
      cell: (row) => <span className="font-mono tabular-nums">{row.installation_id}</span>,
    },
    {
      header: t(locale, "settings.installationsLastSync"),
      cell: (row) => (
        <span className="text-muted-foreground tabular-nums" title={row.seen_at ?? undefined}>
          {formatRelativeTime(row.seen_at, locale)}
        </span>
      ),
    },
    {
      // Owner rows name the live workspaces that attached the installation,
      // legacy bindings included; a consumer row has no such fact.
      header: t(locale, "settings.installationsWorkspaces"),
      cell: (row) => (
        <span className="text-muted-foreground">{row.installed_workspaces ?? "—"}</span>
      ),
    },
  ];
  return (
    <FlowSection
      title={t(locale, "settings.installations")}
      subtitle={t(
        locale,
        installations.length === 1 ? "settings.installationsCountOne" : "settings.installationsCount",
        { count: installations.length },
      )}
    >
      <DataTable
        columns={columns}
        rows={installations}
        rowKey={(row) => String(row.installation_id)}
        empty={<p className="text-sm text-muted-foreground">{t(locale, "settings.noInstallations")}</p>}
      />
    </FlowSection>
  );
}
/**
 * The runtime-harness selection (the harness mounted into the sandbox image),
 * rendered inside the bot page's sandbox section. The payload carries registry
 * ids only — never image-local configuration or secrets.
 */
export function RuntimeHarnessEditor({
  locale,
  payload,
  onSettings,
}: {
  locale: SpaBoot["locale"];
  payload: BotConfigSections;
  onSettings: (fields: Record<string, string>) => Promise<OpNotice>;
}) {
  const stored = payload.app.sandbox_image_id;
  const [currentId, setCurrentId] = useState(stored);
  const [selected, setSelected] = useState(stored);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const signal = useSaveSignal();
  const [savedCopy, setSavedCopy] = useState<string | null>(null);
  const dirty = selected !== stored;
  useEffect(() => {
    setCurrentId(payload.app.sandbox_image_id);
    setSelected(payload.app.sandbox_image_id);
  }, [payload.app.sandbox_image_id]);
  function cancel(): void {
    if (busy) return;
    setSelected(stored);
    setNotice(null);
    setSavedCopy(null);
    setEditing(false);
  }
  async function save(): Promise<void> {
    if (busy || !dirty) return;
    setBusy(true);
    signal.start();
    setNotice(null);
    try {
      const outcome = await onSettings({ op: "save-sandbox-image", sandbox_image_id: selected });
      if (outcome.kind === "success") {
        setCurrentId(selected);
        setSavedCopy(outcome.message);
        signal.succeed();
        setEditing(false);
      } else {
        setNotice(outcome);
        if (outcome.kind === "error") signal.fail();
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsRow
      locale={locale}
      id="runtime-harness"
      title={t(locale, "settings.runtimeHarness")}
      description={t(locale, "settings.runtimeHarnessCopy")}
      value={currentId}
      editing={editing}
      onEdit={() => {
        setSelected(stored);
        setNotice(null);
        setSavedCopy(null);
        setEditing(true);
      }}
      onCancel={cancel}
      statusMessage={savedCopy}
      editorActions={false}
      editor={
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <SearchableCombobox
              locale={locale}
              options={payload.sandbox_images.map((image) => ({ value: image.id, label: image.id }))}
              value={selected}
              onChange={(value) => {
                setSelected(value);
                setNotice(null);
              }}
              ariaLabel={t(locale, "settings.runtimeHarness")}
              disabled={busy}
              className="w-56 max-w-full"
            />
            <Button type="button" variant="outline" disabled={busy} onClick={cancel}>
              {t(locale, "common.cancel")}
            </Button>
            <Button
              type="button"
              disabled={busy || !dirty}
              onClick={() => void save()}
              status={signal.status === "idle" ? undefined : signal.status}
            >
              {t(locale, "common.save")}
            </Button>
            <SaveInFlight show={signal.status === "loading"} locale={locale} />
          </div>
          <NoticeRegion notice={notice} />
        </div>
      }
    />
  );
}
/**
 * Review depth (migration 0047): the three wire levels. Copy follows the
 * plan's product vocabulary table: `default` reads "Standard" so the three
 * degrees (Quick / Standard / Deep) sit side by side.
 */
const REVIEW_LEVEL_COPY: Record<ReviewLevel, { name: DictionaryKey; hint: DictionaryKey }> = {
  quick: { name: "settings.reviewDepthQuick", hint: "settings.reviewDepthQuickHint" },
  default: { name: "settings.reviewDepthStandard", hint: "settings.reviewDepthStandardHint" },
  deep: { name: "settings.reviewDepthDeep", hint: "settings.reviewDepthDeepHint" },
};
/** The depth select's three faces, in order. */
export function reviewDepthOptions(
  locale: SpaBoot["locale"],
): Array<{ value: ReviewLevel; label: string }> {
  return REVIEW_LEVELS.map((level) => ({
    value: level,
    label: `${t(locale, REVIEW_LEVEL_COPY[level].name)} — ${t(locale, REVIEW_LEVEL_COPY[level].hint)}`,
  }));
}
function OpsRow({ title, copy, children }: { title: string; copy: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-3 pb-3 first:pt-0 last:pb-0">
      <div className="flex flex-col gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{copy}</span>
      </div>
      {children}
    </div>
  );
}
/**
 * The destructive ops zone (the plan's "danger zone"): pause/resume,
 * disable/enable and the soft delete — each one confirm-gated through the
 * page's dialog, each one keeping its existing POST target and semantics.
 * The confirmed outcome renders in this section's own region.
 */
export function OpsSection({
  locale,
  payload,
  onPending,
  notice,
  botWritable,
  targetOwned,
}: {
  locale: SpaBoot["locale"];
  payload: TargetReviewSlice;
  onPending: (action: PendingAction) => void;
  notice: OpNotice | null;
  botWritable: boolean;
  targetOwned: boolean;
}) {
  const { app } = payload;
  const paused = isPaused(app);
  return (
    <FlowSection
      title={t(locale, "settings.ops")}
      subtitle={app.status === "active" ? undefined : t(locale, "settings.disconnected")}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col divide-y divide-(--border-subtle)">
          {targetOwned && app.status === "active" ? (
            <OpsRow title={t(locale, "settings.opsReviewsTitle")} copy={t(locale, "settings.opsReviewsCopy")}>
              {paused ? (
                <Button type="button" onClick={() => onPending({ kind: "resume" })}>
                  {t(locale, "settings.resumeReviews")}
                </Button>
              ) : (
                <Button type="button" variant="secondary" onClick={() => onPending({ kind: "pause" })}>
                  {t(locale, "settings.pauseReviews")}
                </Button>
              )}
            </OpsRow>
          ) : null}
          {botWritable ? (
            <OpsRow title={t(locale, "settings.opsDeliveryTitle")} copy={t(locale, "settings.opsDeliveryCopy")}>
              {app.status === "active" ? (
                <Button type="button" variant="destructive" onClick={() => onPending({ kind: "disable" })}>
                  {t(locale, "apps.actions.disable")}
                </Button>
              ) : (
                <Button type="button" variant="secondary" onClick={() => onPending({ kind: "enable" })}>
                  {t(locale, "apps.actions.enable")}
                </Button>
              )}
            </OpsRow>
          ) : null}
          {botWritable ? (
            <OpsRow title={t(locale, "settings.opsDeleteTitle")} copy={t(locale, "settings.opsDeleteCopy")}>
              <Button type="button" variant="destructive" onClick={() => onPending({ kind: "delete" })}>
                {t(locale, "apps.actions.delete")}
              </Button>
            </OpsRow>
          ) : null}
        </div>
        <NoticeRegion notice={notice} />
      </div>
    </FlowSection>
  );
}
const NAME_MAX_LENGTH = 80;
function isWorkspaceNameConflict(status: number, body: string): boolean {
  if (status !== 409) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      parsed.error === "workspace_name_conflict"
    );
  } catch {
    return false;
  }
}
/**
 * The rename's ONE save pipeline: PUT the name and, on success, patch the live
 * membership list the top-bar switcher reads (`option.name`), so the label
 * changes without a reload. The URL is the workspace's immutable `id`, so
 * nothing navigates and no history entry changes.
 */
export async function submitWorkspaceName(
  name: string,
  locale: SpaBoot["locale"],
  rename: (ref: string | null, name: string) => void,
): Promise<OpNotice & { conflict?: boolean }> {
  let status: number;
  let body: string;
  try {
    ({ status, body } = await putJson(`${apiBase()}/api/settings/name`, { name }));
  } catch {
    return { kind: "error", message: t(locale, "workspace.nameFailed") };
  }
  if (isWorkspaceNameConflict(status, body)) {
    return { kind: "error", conflict: true, message: t(locale, "workspace.nameConflict") };
  }
  const outcome = settingsOpOutcome(locale, status, body, t(locale, "workspace.nameSaved"));
  if (outcome.kind === "success") rename(workspaceRefOf(window.location.pathname), name);
  return outcome;
}
/**
 * Renames the workspace — owner-only, enforced by the server (the page gates
 * on the role before rendering it). Its value is the workspace's STORED name,
 * resolved through the live membership list, so a value captured at mount
 * cannot go stale. The control has no path to rewrite: the URL is the id.
 */
export function WorkspaceNameCard({ locale, storedName }: { locale: SpaBoot["locale"]; storedName: string }) {
  const renameMembership = useRenameMembership();
  return (
    <SettingsRow
      locale={locale}
      id="workspace-name"
      title={t(locale, "workspace.nameHeading")}
      description={t(locale, "workspace.nameDescription")}
      inputLabel={t(locale, "workspace.nameLabel")}
      value={storedName}
      maxLength={NAME_MAX_LENGTH}
      validate={(next) => {
        if (next.length === 0) return t(locale, "workspace.nameRequired");
        if (next.length > NAME_MAX_LENGTH) {
          return t(locale, "workspace.nameTooLong", { max: NAME_MAX_LENGTH });
        }
        return null;
      }}
      onSave={async (next) => {
        const outcome = await submitWorkspaceName(next, locale, renameMembership);
        return outcome.kind === "success"
          ? { ok: true, message: outcome.message }
          : { ok: false, message: outcome.message, conflict: outcome.conflict === true };
      }}
    />
  );
}
/**
 * POST one pinned ops path and resolve the outcome — the ONE save pipeline for
 * every pinned-ops caller (the trigger-mode save included). Keyed JSON renders
 * localized through the shared resolver, the remove routes' no-change face
 * becomes its warn notice, raw text still displays (fail-visible, never blank),
 * and a transport failure reports the save-failed copy instead of leaving the
 * op silent. `reload` lands the stored value via the awaited background
 * refresh; the delete path skips it (its settings GET is a guaranteed 404).
 */
export async function postPinnedOutcome(
  path: string,
  fields: Record<string, string>,
  locale: SpaBoot["locale"],
  reload: () => Promise<unknown>,
  { successMessage, refetch = true }: { successMessage?: string; refetch?: boolean } = {},
): Promise<OpNotice> {
  let status: number;
  let body: string;
  try {
    ({ status, body } = await postForm(path, fields));
  } catch {
    return { kind: "error", message: t(locale, "common.saveFailed") };
  }
  const outcome = settingsOpOutcome(locale, status, body, successMessage);
  if (refetch) await reload();
  return outcome;
}
const CHAIN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function normalizeChainNameInput(raw: string): string {
  return raw.toLowerCase();
}

/**
 * Mirrors the backend `MODEL_CHAIN_NAME_PATTERN` (1–64 chars, leading letter or
 * digit, trailing hyphens allowed) plus the reserved `default` and duplicate
 * checks — no stricter 48-char or trailing-hyphen rules.
 */
export function validateChainName(
  name: string,
  existingNames: readonly string[],
  locale: SpaBoot["locale"],
): { ok: boolean; message: string } {
  if (name.length === 0) return { ok: false, message: t(locale, "settings.chainNameEmpty") };
  if (name === DEFAULT_CHAIN_NAME) {
    return { ok: false, message: t(locale, "settings.chainNameReserved") };
  }
  if (!CHAIN_NAME_PATTERN.test(name)) {
    return { ok: false, message: t(locale, "settings.chainNameInvalid") };
  }
  if (existingNames.includes(name)) {
    return { ok: false, message: t(locale, "settings.chainNameDuplicate", { name }) };
  }
  return { ok: true, message: t(locale, "settings.chainNameAvailable", { name }) };
}

/**
 * The bot's model chains as one unified 3-column row list: Default first
 * (non-removable), then every named chain with edit/remove. Each row expands
 * an inline `--surface-inset` model builder; `+ 新建链` toggles the inline
 * create panel. Bot-scoped — rendered on the bot page, never on the target.
 */
export function ChainsSection({
  locale,
  payload,
  groups,
  onSettings,
  onCreateDraft,
  onRemoveChain,
  notice,
  onOutcome,
}: {
  locale: SpaBoot["locale"];
  payload: BotConfigSections;
  groups: ModelOptionGroup[];
  onSettings: (fields: Record<string, string>) => Promise<OpNotice>;
  onCreateDraft: (fields: Record<string, string>) => Promise<OpNotice>;
  onRemoveChain: (name: string) => void;
  notice: OpNotice | null;
  onOutcome: (notice: OpNotice) => void;
}) {
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const tabs = modelChainTabs(payload.model_chains);
  const namedNames = tabs.filter((tab) => !tab.isDefault).map((tab) => tab.id);

  function closeDraft(): void {
    setDraftOpen(false);
    setDraftName("");
  }
  function toggleDraft(): void {
    if (savingId !== null) return;
    if (draftOpen) {
      closeDraft();
    } else {
      setEditingId(null);
      setDraftName("");
      setDraftOpen(true);
    }
  }

  return (
    <section data-slot="flow-section" className={styles.flowActionSection}>
      <div data-slot="flow-section-header" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className={styles.flowActionHeaderText}>
          <h2 className={styles.flowActionTitle}>{t(locale, "settings.modelChains")}</h2>
          <p className={styles.flowActionSubtitle}>{t(locale, "settings.modelChainsCopy")}</p>
        </div>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={draftOpen}
            onClick={toggleDraft}
          >
            <Plus aria-hidden="true" />
            {draftOpen ? t(locale, "settings.closeNewChain") : t(locale, "settings.addChain")}
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-4">
        {draftOpen ? (
          <DraftChainPanel
            locale={locale}
            groups={groups}
            name={draftName}
            existingNames={namedNames}
            onNameChange={setDraftName}
            onCreate={onCreateDraft}
            onOutcome={onOutcome}
            onDiscard={closeDraft}
            onCreated={() => closeDraft()}
          />
        ) : null}
        <div className="flex flex-col gap-1.5">
          {tabs.map((tab) => {
            const stored = tab.isDefault ? payload.model_chain : tab.chain;
            const models = splitModelChain(stored).join(" → ");
            return (
              <div
                key={tab.id}
                data-slot="model-chain-item"
                data-expanded={editingId === tab.id}
                className="orbit-card rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-3 py-2.5"
              >
              <SettingsRow
                locale={locale}
                id={`model-chain-${tab.id}`}
                className="border-b-0 py-0"
                title={tab.isDefault ? t(locale, "settings.defaultChain") : tab.id}
                description={
                  tab.isDefault
                    ? t(locale, "settings.defaultChainRowCopy")
                    : t(locale, "settings.namedChainRowCopy")
                }
                badge={
                  tab.isDefault ? (
                    <StatusBadge tone="accent" strength="quiet">
                      {t(locale, "settings.defaultChainBadge")}
                    </StatusBadge>
                  ) : undefined
                }
                value={
                  models.length > 0 ? (
                    <span className="font-mono break-words">{models}</span>
                  ) : (
                    <span className="text-muted-foreground">{t(locale, "settings.chainEmpty")}</span>
                  )
                }
                action={
                  tab.isDefault ? undefined : (
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      onClick={() => onRemoveChain(tab.id)}
                    >
                      {t(locale, "settings.remove")}
                    </Button>
                  )
                }
                editing={editingId === tab.id}
                onEdit={() => {
                  if (savingId !== null) return;
                  closeDraft();
                  setEditingId(tab.id);
                }}
                onCancel={() => {
                  if (savingId === tab.id) return;
                  setEditingId(null);
                }}
                editorActions={false}
                editor={
                  <ChainEditor
                    locale={locale}
                    groups={groups}
                    stored={stored}
                    onCancel={() => {
                      if (savingId === tab.id) return;
                      setEditingId(null);
                    }}
                    onSave={async (value) => {
                      setSavingId(tab.id);
                      try {
                        const outcome = await onSettings(
                          tab.isDefault
                            ? { op: "save-chain", model_chain: value }
                            : { op: "add-chain", name: tab.id, chain: value },
                        );
                        if (outcome.kind === "success") setEditingId(null);
                        return outcome;
                      } finally {
                        setSavingId(null);
                      }
                    }}
                  />
                }
              />
              </div>
            );
          })}
        </div>
        <NoticeRegion notice={notice} />
      </div>
    </section>
  );
}
export function SeatsSection({
  locale,
  payload,
  onSettings,
}: {
  locale: SpaBoot["locale"];
  payload: BotConfigSections;
  onSettings: (fields: Record<string, string>) => Promise<OpNotice>;
}) {
  const tabs = modelChainTabs(payload.model_chains);
  const namedTabs = tabs.filter((tab) => !tab.isDefault);
  const roleHint = (role: string) =>
    role === "mstar-review-seat" ? t(locale, "settings.roleHintReviewSeat") : t(locale, "settings.roleHintDeep");
  const tabIdSetKey = tabs.map((tab) => tab.id).join();
  const storedSeats = seatRoleValues(payload.model_role_ids, payload.model_roles, tabs);
  const [seats, setSeats] = useState<Record<string, string>>(() => storedSeats);
  useEffect(() => {
    setSeats(seatRoleValues(payload.model_role_ids, payload.model_roles, tabs));
  }, [tabIdSetKey]);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const signal = useSaveSignal();
  const [savedCopy, setSavedCopy] = useState<string | null>(null);
  const dirty = payload.model_role_ids.some(
    (role) => seatSelectValue(tabs, seats[role]) !== seatSelectValue(tabs, storedSeats[role]),
  );
  function cancel(): void {
    if (busy) return;
    setSeats(seatRoleValues(payload.model_role_ids, payload.model_roles, tabs));
    setNotice(null);
    setSavedCopy(null);
  }
  async function submit(): Promise<void> {
    if (busy || !dirty) return;
    setBusy(true);
    signal.start();
    setNotice(null);
    try {
      const fields: Record<string, string> = { op: "save-roles" };
      for (const role of payload.model_role_ids) {
        fields[`role_${role}`] = seatSelectValue(tabs, seats[role]);
      }
      const outcome = await onSettings(fields);
      if (outcome.kind === "success") {
        setSavedCopy(outcome.message);
        signal.succeed();
      } else {
        setNotice(outcome);
        if (outcome.kind === "error") signal.fail();
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <FlowSection title={t(locale, "settings.seats")} subtitle={t(locale, "settings.seatsCopy")}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col divide-y divide-(--border-subtle)">
          {payload.model_role_ids.map((role) => (
            <label
              key={role}
              className="grid grid-cols-1 items-center gap-2 py-3 md:grid-cols-[minmax(165px,230px)_minmax(0,1fr)] md:gap-4"
            >
              <span className="text-sm font-medium text-(--text-primary)">
                {role} — {roleHint(role)}
              </span>
              <SearchableCombobox
                locale={locale}
                options={[
                  { value: DEFAULT_CHAIN_NAME, label: t(locale, "settings.useDefaultChain") },
                  ...namedTabs.map((tab) => ({ value: tab.id, label: tab.id })),
                ]}
                value={seatSelectValue(tabs, seats[role])}
                onChange={(value) => setSeats((current) => ({ ...current, [role]: value }))}
                ariaLabel={role}
                disabled={busy}
                className="w-56 max-w-full"
              />
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={cancel}>
            {t(locale, "common.cancel")}
          </Button>
          <Button
            type="submit"
            disabled={busy || !dirty}
            status={signal.status === "idle" ? undefined : signal.status}
          >
            {t(locale, "common.save")}
          </Button>
          <SaveInFlight show={signal.status === "loading"} locale={locale} />
          {signal.status === "success" && savedCopy !== null ? (
            <span role="status" className="sr-only">
              {savedCopy}
            </span>
          ) : null}
        </div>
        <NoticeRegion notice={notice} />
      </form>
    </FlowSection>
  );
}
/**
 * Inline create panel (`--surface-inset`): the name input lowercases live and
 * keeps the caret position, shows the rule helper and a live validation status,
 * and gates 保存 on a valid name plus >=1 model. 保存 posts `op: "add-chain"`
 * via `onCreate`; a failure keeps the typed name and models and surfaces the
 * error inline through ChainEditor's NoticeRegion. 取消/Esc discards without
 * submitting.
 */
export function DraftChainPanel({
  locale,
  groups,
  name,
  existingNames = [],
  onNameChange,
  onCreate,
  onOutcome,
  onDiscard,
  onCreated,
}: {
  locale: SpaBoot["locale"];
  groups: ModelOptionGroup[];
  name: string;
  existingNames?: readonly string[];
  onNameChange: (name: string) => void;
  onCreate: (fields: Record<string, string>) => Promise<OpNotice>;
  onOutcome: (notice: OpNotice) => void;
  onDiscard: () => void;
  onCreated: (name: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [initialModel] = useState<string | null>(
    () => groups.flatMap((group) => group.selectors)[0] ?? null,
  );
  const validation = validateChainName(name, existingNames, locale);
  const helperId = "chain-create-name-helper";
  const validationId = "chain-create-name-validation";

  function handleDiscard(): void {
    if (!busy) onDiscard();
  }

  return (
    <div
      data-slot="chain-create-panel"
      data-expanded="true"
      className="orbit-card flex flex-col gap-3 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-4"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.preventDefault();
          event.stopPropagation();
          handleDiscard();
        }
      }}
    >
      <p className="text-sm font-medium text-(--text-primary)">{t(locale, "settings.newChainTitle")}</p>
      <div className="flex max-w-md flex-col gap-1.5">
        <label htmlFor="chain-create-name" className="text-sm font-medium">
          {t(locale, "settings.chainName")}
        </label>
        <Input
          id="chain-create-name"
          autoFocus
          value={name}
          onChange={(event) => {
            const input = event.currentTarget;
            const start = input.selectionStart;
            const end = input.selectionEnd;
            const next = normalizeChainNameInput(input.value);
            if (next !== input.value) {
              input.value = next;
              if (start !== null && end !== null) input.setSelectionRange(start, end);
            }
            onNameChange(next);
          }}
          placeholder={t(locale, "settings.chainNamePlaceholder")}
          autoComplete="off"
          maxLength={64}
          disabled={busy}
          aria-invalid={!validation.ok}
          aria-describedby={`${helperId} ${validationId}`}
        />
        <p id={helperId} className="text-xs text-muted-foreground">
          {t(locale, "settings.chainNameRule")}
        </p>
        <p
          id={validationId}
          role={validation.ok ? "status" : "alert"}
          className={validation.ok ? "text-xs text-(--tone-success-fg)" : "text-xs text-(--tone-danger-fg)"}
        >
          {validation.message}
        </p>
      </div>
      <p className="text-xs text-muted-foreground">{t(locale, "settings.chainModelOrderCopy")}</p>
      <ChainEditor
        locale={locale}
        groups={groups}
        stored={initialModel}
        requireDirty={false}
        saveDisabled={!validation.ok}
        onCancel={handleDiscard}
        onSave={(chain) => {
          if (!validation.ok || busy) {
            return Promise.resolve<OpNotice>({ kind: "error", message: validation.message });
          }
          setBusy(true);
          return onCreate({ op: "add-chain", name, chain })
            .then((outcome) => {
              if (outcome.kind === "success") {
                onOutcome(outcome);
                onCreated(name);
              }
              return outcome;
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      />
    </div>
  );
}
export function ChainEditor({
  locale,
  groups,
  stored,
  onSave,
  onCancel,
  saveDisabled = false,
  requireDirty = true,
}: {
  locale: SpaBoot["locale"];
  groups: ModelOptionGroup[];
  stored: string | null;
  onSave: (chain: string) => Promise<OpNotice>;
  onCancel?: () => void;
  saveDisabled?: boolean;
  requireDirty?: boolean;
}) {
  const [chain, setChain] = useState(() => splitModelChain(stored));
  const [pick, setPick] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const signal = useSaveSignal();
  const [savedCopy, setSavedCopy] = useState<string | null>(null);
  const probeProviders = groups.filter((group) => group.source === "probe");
  const dirty = chain.join(", ") !== splitModelChain(stored).join(", ");
  const canSave = !busy && !saveDisabled && chain.length > 0 && (!requireDirty || dirty);
  useEffect(() => {
    setChain(splitModelChain(stored));
  }, [stored]);
  function cancel(): void {
    if (busy) return;
    if (onCancel) {
      onCancel();
      return;
    }
    setChain(splitModelChain(stored));
    setPick(undefined);
    setNotice(null);
    setSavedCopy(null);
  }
  async function save(): Promise<void> {
    if (!canSave) return;
    setBusy(true);
    signal.start();
    setNotice(null);
    try {
      const outcome = await onSave(chain.join(", "));
      if (outcome.kind === "success") {
        setSavedCopy(outcome.message);
        signal.succeed();
      } else {
        setNotice(outcome);
        if (outcome.kind === "error") signal.fail();
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-3">
      {groups.length === 0 ? <p className="text-sm text-muted-foreground">{t(locale, "settings.noVerifiedModels")}</p> : null}
      {probeProviders.map((group) => (
        <p className="text-sm text-muted-foreground" key={group.provider}>
          {group.provider}: {t(locale, "settings.noAutoDiscovery")}
        </p>
      ))}
      {chain.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t(locale, "settings.chainEmpty")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {chain.map((selector, index) => (
            <li
              key={chainRowKey(chain, index)}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-3 py-2"
            >
              <span className="min-w-0 break-all font-mono text-sm">{selector}</span>
              <div className="ms-auto flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t(locale, "settings.moveChainUp")}
                  disabled={busy || index === 0}
                  onClick={() => setChain(moveChainEntry(chain, index, -1))}
                >
                  <ChevronUp aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t(locale, "settings.moveChainDown")}
                  disabled={busy || index === chain.length - 1}
                  onClick={() => setChain(moveChainEntry(chain, index, 1))}
                >
                  <ChevronDown aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={busy || chain.length <= 1}
                  onClick={() => setChain(chain.filter((_, i) => i !== index))}
                >
                  {t(locale, "settings.remove")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="text-sm font-medium">{t(locale, "settings.modelChainField")}</span>
        <SearchableCombobox
          locale={locale}
          options={groups.flatMap((group) =>
            group.selectors.map((selector) => ({ value: selector, label: selector })),
          )}
          value={pick ?? ""}
          onChange={setPick}
          placeholder={t(locale, "settings.pickModel")}
          ariaLabel={t(locale, "settings.modelChainField")}
          disabled={busy}
          className="w-56 max-w-full"
        />
        <Button
          type="button"
          variant="secondary"
          disabled={busy || !pick}
          onClick={() => {
            if (!pick) return;
            setChain([...chain, pick]);
            setPick(undefined);
          }}
        >
          {t(locale, "settings.addToChain")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={cancel}>
          {t(locale, "common.cancel")}
        </Button>
        <Button
          type="button"
          disabled={!canSave}
          onClick={() => void save()}
          status={signal.status === "idle" ? undefined : signal.status}
        >
          {t(locale, "common.save")}
        </Button>
        <SaveInFlight show={signal.status === "loading"} locale={locale} />
        {signal.status === "success" && savedCopy !== null ? (
          <span role="status" className="sr-only">
            {savedCopy}
          </span>
        ) : null}
      </div>
      <NoticeRegion notice={notice} />
    </div>
  );
}
