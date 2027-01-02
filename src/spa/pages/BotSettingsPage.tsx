import { useEffect, useRef, useState, type RefObject } from "react";
import { t } from "../../i18n";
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
  Input,
  StatusBadge,
} from "@design-system";
import { SettingsRow, type SettingsRowSaveResult } from "../components/SettingsRow";
import { creditAmount, effectiveMultiplier } from "./credits";
import { LoadingNotice, NoticeRegion, PageNotice, type NoticeKind, type OpNotice } from "./PageNotice";
import { isBotMultiplier, isRpCeiling, isStoredRpCeiling } from "../../contracts/rp-limits";
import { patchJson, postForm } from "../api";
import type { SpaBoot } from "../boot";
import { apiBase } from "../workspace-base";
import {
  appDisplayName,
  configuredKeySlot,
  formatCredits,
  type BotConfigSections,
  type BotSettingsPayload,
  type ModelOptionGroup,
} from "./data";
import {
  ChainsSection,
  RuntimeHarnessEditor,
  SeatsSection,
  pendingConfirmCopy,
  type PendingAction,
} from "./SettingsPage";
import { settingsErrorMessage, settingsOpOutcome, verifyRefusalMessage } from "./settings-helpers";
import { ProvidersSection } from "./settings-providers";
function shareRefusalMessage(locale: SpaBoot["locale"], status: number, body: string): string {
  if (status === 409) return t(locale, "botSettings.shareOutsideOfficial");
  if (status === 403) return t(locale, "botSettings.shareForbidden");
  return settingsErrorMessage(locale, body, "common.saveFailed");
}
function parseCreditsInput(value: string, rate: number): number | null | "invalid" {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const credits = Number(trimmed);
  if (!Number.isFinite(credits) || credits <= 0) return "invalid";
  const rp = Math.round(credits * rate);
  return isRpCeiling(rp) ? rp : "invalid";
}
/**
 * 共享与定价: the share switch plus the price columns (multiplier, monthly
 * ceiling) and the per-workspace override list. Owner face only — the
 * consumer face never renders this section.
 *
 * The multiplier is inert while the bot is unshared, so its control is
 * disabled with the shared-only note; the ceiling and the overrides stay
 * editable as preconfiguration (they take effect once sharing is on).
 */
export function BotPricingSection({
  locale,
  payload,
  onReload,
}: {
  locale: SpaBoot["locale"];
  payload: BotSettingsPayload;
  onReload: () => Promise<boolean>;
}) {
  const { app } = payload;
  const botApiPath = `${apiBase()}/api/review-bots/${encodeURIComponent(app.id)}`;
  const shared = app.scope === "shared";
  const rawRate = payload.rp_per_credit;
  const rpPerCredit =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0 ? rawRate : undefined;
  const rate = rpPerCredit ?? 1000;
  const monthlyRp = isStoredRpCeiling(app.monthly_rp) ? app.monthly_rp : null;
  const [multiplier, setMultiplier] = useState(String(app.multiplier ?? 1));
  const [cap, setCap] = useState(monthlyRp === null ? "" : creditAmount(monthlyRp, rpPerCredit));
  const edited = useRef({ cap: false, multiplier: false });
  const drafts = useRef({ cap, multiplier: String(app.multiplier ?? 1) });
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [shareNotice, setShareNotice] = useState<OpNotice | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [editingScope, setEditingScope] = useState(false);
  const [draftScope, setDraftScope] = useState<"owned" | "shared">(shared ? "shared" : "owned");
  useEffect(() => {
    const storedMultiplier = String(app.multiplier ?? 1);
    const storedCap = monthlyRp === null ? "" : creditAmount(monthlyRp, rpPerCredit);
    if (!edited.current.multiplier) {
      setMultiplier(storedMultiplier);
      drafts.current.multiplier = storedMultiplier;
    }
    if (!edited.current.cap) {
      setCap(storedCap);
      drafts.current.cap = storedCap;
    }
  }, [app.multiplier, monthlyRp, rpPerCredit]);
  async function submitScope(scope: "owned" | "shared"): Promise<OpNotice> {
    let status: number;
    let body: string;
    try {
      ({ status, body } = await patchJson(`${botApiPath}/scope`, {
        scope,
        ...(scope === "owned" ? { confirm: true } : {}),
      }));
    } catch {
      return { kind: "error", message: t(locale, "common.saveFailed") };
    }
    if (status < 200 || status >= 300) {
      return { kind: "error", message: shareRefusalMessage(locale, status, body) };
    }
    await onReload();
    return {
      kind: "success",
      message: t(locale, scope === "shared" ? "botSettings.shareSaved" : "botSettings.unshareSaved"),
    };
  }
  async function finishPricingSave(
    field: "multiplier" | "cap",
    submitted: string,
    body: Record<string, number | null>,
  ): Promise<SettingsRowSaveResult> {
    setBusy(true);
    try {
      const { status } = await patchJson(`${botApiPath}/pricing`, body);
      if (status < 200 || status >= 300) {
        return { ok: false, message: t(locale, "common.saveFailed") };
      }
      if (field === "multiplier") {
        if (drafts.current.multiplier === submitted) edited.current.multiplier = false;
      } else if (drafts.current.cap === submitted) {
        edited.current.cap = false;
      }
      const reloaded = await onReload();
      if (!reloaded) setStale(true);
      return {
        ok: true,
        message: reloaded
          ? t(locale, "settings.changesSaved")
          : `${t(locale, "settings.changesSaved")} ${t(locale, "bots.staleAfterSave")}`,
      };
    } catch {
      return { ok: false, message: t(locale, "common.saveFailed") };
    } finally {
      setBusy(false);
    }
  }
  async function saveMultiplier(): Promise<SettingsRowSaveResult> {
    if (stale) return { ok: false, message: t(locale, "bots.staleAfterSave") };
    if (!shared || !edited.current.multiplier) {
      return { ok: false, message: t(locale, "botSettings.nothingToSave") };
    }
    const submitted = multiplier;
    const nextMultiplier = Number(submitted);
    if (!isBotMultiplier(nextMultiplier)) {
      return { ok: false, message: t(locale, "botDetail.share.multiplierInvalid") };
    }
    return finishPricingSave("multiplier", submitted, { multiplier: nextMultiplier });
  }
  async function saveCap(): Promise<SettingsRowSaveResult> {
    if (stale) return { ok: false, message: t(locale, "bots.staleAfterSave") };
    const submitted = edited.current.cap ? cap : null;
    const capValue = submitted === null ? undefined : parseCreditsInput(submitted, rate);
    if (capValue === "invalid") return { ok: false, message: t(locale, "bots.overrideInvalid") };
    if (submitted === null || capValue === undefined) {
      return { ok: false, message: t(locale, "botSettings.nothingToSave") };
    }
    return finishPricingSave("cap", submitted, { monthly_rp: capValue });
  }
  async function onConfirm(): Promise<void> {
    if (!pending || busy) return;
    setBusy(true);
    try {
      if (pending.kind === "share") {
        const notice = await submitScope("shared");
        setShareNotice(notice);
        if (notice.kind === "success") setEditingScope(false);
      } else if (pending.kind === "unshare") {
        const notice = await submitScope("owned");
        setShareNotice(notice);
        if (notice.kind === "success") setEditingScope(false);
      }
    } finally {
      setBusy(false);
      setPending(null);
    }
  }
  const confirmCopy = pendingConfirmCopy(locale, appDisplayName(app), pending);
  return (
    <>
      <FlowSection title={t(locale, "botDetail.share.title")}>
        <div className="flex flex-col">
          {payload.can_manage && payload.official_workspace === true ? (
            <SettingsRow
              locale={locale}
              id="bot-share-scope"
              title={t(locale, "botDetail.share.switch")}
              description={t(locale, "botSettings.shareCopy")}
              value={
                <StatusBadge tone={shared ? "accent" : "neutral"}>
                  {t(locale, shared ? "bots.stateShared" : "bots.stateOwn")}
                </StatusBadge>
              }
              editing={editingScope}
              onEdit={() => {
                setDraftScope(shared ? "shared" : "owned");
                setEditingScope(true);
              }}
              onCancel={() => setEditingScope(false)}
              saveDisabled={busy || draftScope === (shared ? "shared" : "owned")}
              onEditorSave={() => {
                setPending({ kind: draftScope === "shared" ? "share" : "unshare" });
              }}
              editor={
                <Button
                  type="button"
                  role="switch"
                  aria-checked={draftScope === "shared"}
                  aria-label={t(locale, "botDetail.share.switch")}
                  variant={draftScope === "shared" ? "destructive" : "secondary"}
                  className="orbit-toggle"
                  onClick={() => setDraftScope(draftScope === "shared" ? "owned" : "shared")}
                >
                  {t(locale, draftScope === "shared" ? "botSettings.unshareAction" : "botSettings.shareAction")}
                </Button>
              }
            />
          ) : null}
          <SettingsRow
            locale={locale}
            id="bot-pricing-multiplier"
            title={t(locale, "botDetail.share.multiplier")}
            description={t(locale, "botDetail.share.multiplierHint")}
            value={`×${effectiveMultiplier(app.scope, app.multiplier ?? 1)}`}
            onEditorSave={saveMultiplier}
            saveDisabled={stale || !shared || busy}
            onCancel={() => {
              const stored = String(app.multiplier ?? 1);
              setMultiplier(stored);
              drafts.current.multiplier = stored;
              edited.current.multiplier = false;
            }}
            editor={
              <label className="flex w-fit flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t(locale, "botDetail.share.multiplier")}</span>
                <Input
                  aria-label={t(locale, "botDetail.share.multiplier")}
                  inputMode="decimal"
                  min="0.01"
                  max="10"
                  step="0.01"
                  className="w-32"
                  disabled={!shared}
                  value={shared ? multiplier : "1"}
                  onChange={(event) => {
                    setMultiplier(event.target.value);
                    drafts.current.multiplier = event.target.value;
                    edited.current.multiplier = true;
                  }}
                />
              </label>
            }
          />
          <SettingsRow
            locale={locale}
            id="bot-pricing-cap"
            title={t(locale, "botDetail.share.monthlyCap")}
            description={t(locale, "botDetail.share.monthlyCapHint")}
            value={monthlyRp === null ? t(locale, "credits.unbounded") : formatCredits(monthlyRp, rpPerCredit)}
            onEditorSave={saveCap}
            saveDisabled={stale || busy}
            onCancel={() => {
              const stored = monthlyRp === null ? "" : creditAmount(monthlyRp, rpPerCredit);
              setCap(stored);
              drafts.current.cap = stored;
              edited.current.cap = false;
            }}
            editor={
              <label className="flex w-fit flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t(locale, "botDetail.share.monthlyCap")}</span>
                <Input
                  aria-label={t(locale, "botDetail.share.monthlyCap")}
                  inputMode="decimal"
                  className="w-32"
                  value={cap}
                  onChange={(event) => {
                    setCap(event.target.value);
                    drafts.current.cap = event.target.value;
                    edited.current.cap = true;
                  }}
                />
              </label>
            }
          />
        </div>
        <NoticeRegion notice={shareNotice} />
        {shared ? null : (
          <p className="mt-3 text-sm text-muted-foreground">{t(locale, "botDetail.share.inactiveHint")}</p>
        )}
        <div className="mt-4 flex flex-col gap-2">
          <h3 className="text-sm font-medium">{t(locale, "botDetail.overrides.title")}</h3>
          <BotQuotaOverridesEditor
            locale={locale}
            botId={app.id}
            initial={payload.quota_overrides ?? []}
            rpPerCredit={rpPerCredit}
          />
        </div>
      </FlowSection>
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
      >
        <DialogContent>
          {pending && confirmCopy ? (
            <>
              <DialogHeader>
                <DialogTitle>{confirmCopy.title}</DialogTitle>
                <DialogDescription>{confirmCopy.body}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline" className="orbit-capsule mobile:min-h-11" disabled={busy}>
                    {t(locale, "common.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  variant={confirmCopy.destructive ? "destructive" : "default"}
                  disabled={busy}
                  onClick={() => void onConfirm()}
                >
                  {confirmCopy.action}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
/**
 * The bot-owned configuration sections for the owner config tab: provider
 * keys, model chains and seats. The consumer face never
 * renders this view — its sections are ABSENT there, not read-only — so this
 * view holds no non-manager branch. `payload.can_manage` still gates the
 * store's writes; hiding is never the guard.
 *
 * `base` is the workspace being configured, passed in by the caller that
 * mounted this view. An embedded panel passes ITS workspace, so no section
 * below here may re-derive the address from the page it is rendered on.
 */
export function BotSettingsView({
  locale,
  base,
  payload,
  groups,
  modelsLoading = false,
  notice,
  onReload,
  chainsEditorRef,
}: {
  locale: SpaBoot["locale"];
  base: string;
  payload: BotSettingsPayload;
  groups: ModelOptionGroup[];
  modelsLoading?: boolean;
  notice: { kind: NoticeKind; message: string } | null;
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
  chainsEditorRef?: RefObject<HTMLDivElement | null>;
}) {
  const { app } = payload;
  const botApiPath = `${base}/api/review-bots/${encodeURIComponent(app.id)}`;
  const settingsPath = `${base}/review-bots/${encodeURIComponent(app.id)}/settings`;
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [providersNotice, setProvidersNotice] = useState<OpNotice | null>(null);
  const [chainsNotice, setChainsNotice] = useState<OpNotice | null>(null);
  const [providersRemoveOutcome, setProvidersRemoveOutcome] = useState<{
    notice: OpNotice;
    slot: number;
  } | null>(null);
  async function submitSettings(
    fields: Record<string, string> | URLSearchParams,
  ): Promise<OpNotice & { reloaded: boolean }> {
    let status: number;
    let body: string;
    try {
      ({ status, body } = await postForm(settingsPath, fields));
    } catch {
      return { kind: "error", message: t(locale, "common.saveFailed"), reloaded: false };
    }
    const outcome: OpNotice = settingsOpOutcome(locale, status, body);
    const reloaded = await onReload({ background: true });
    if (outcome.kind !== "success" || reloaded) return { ...outcome, reloaded };
    return {
      kind: "warn",
      message: `${outcome.message} ${t(locale, "bots.staleAfterSave")}`,
      reloaded,
    };
  }
  async function createDraftChain(fields: Record<string, string>): Promise<OpNotice> {
    return await submitSettings(fields);
  }
  async function submitVerify(fields: Record<string, string>): Promise<OpNotice> {
    let status: number;
    let body: string;
    try {
      ({ status, body } = await postForm(
        `${botApiPath}/keys/verify`,
        fields,
      ));
    } catch {
      return { kind: "error", message: t(locale, "settings.providers.submitFailed") };
    }
    if (status >= 400) {
      const outcome: OpNotice = { kind: "error", message: verifyRefusalMessage(locale, status, body) };
      await onReload({ background: true });
      return outcome;
    }
    const outcome: OpNotice = { kind: "success", message: t(locale, "settings.keyVerified") };
    await onReload({ background: true });
    return outcome;
  }
  async function onConfirm(): Promise<void> {
    if (!pending || busy) return;
    const action = pending;
    setBusy(true);
    try {
      if (action.kind === "remove-chain") {
        setChainsNotice(await submitSettings({ op: "remove-chain", name: action.name }));
      } else if (action.kind === "remove-custom") {
        const slot = payload.configured_providers.findIndex(
          (row) => row.kind === "custom" && row.provider_id === action.providerId,
        );
        setProvidersRemoveOutcome({
          notice: await submitSettings({ op: "remove-custom-provider", provider_id: action.providerId }),
          slot: slot >= 0 ? slot : payload.configured_providers.length,
        });
      } else if (action.kind === "remove-key") {
        const slot = configuredKeySlot(payload.configured_providers, action.provider, action.keyId);
        let outcome: OpNotice;
        try {
          const res = await postForm(`${settingsPath}/key/delete`, {
            provider: action.provider,
            key_id: action.keyId,
          });
          outcome = settingsOpOutcome(locale, res.status, res.body);
        } catch {
          outcome = { kind: "error", message: t(locale, "common.saveFailed") };
        }
        setProvidersRemoveOutcome({
          notice: outcome,
          slot: slot >= 0 ? slot : payload.configured_providers.length,
        });
        await onReload({ background: true });
      }
    } finally {
      setBusy(false);
      setPending(null);
    }
  }
  const confirmCopy = pendingConfirmCopy(locale, appDisplayName(app), pending);
  return (
    <div className="flex flex-col gap-6">
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      <div className="flex flex-col">
        <ProvidersSection
          locale={locale}
          base={base}
          payload={payload}
          onVerify={submitVerify}
          onSettings={submitSettings}
          onPending={setPending}
          notice={providersNotice}
          removeOutcome={providersRemoveOutcome}
          onOutcome={setProvidersNotice}
          onReload={() => onReload({ background: true })}
        />
        <div ref={chainsEditorRef} tabIndex={-1} data-slot="bot-chains-editor">
          {modelsLoading && groups.length === 0 ? (
            <FlowSection title={t(locale, "settings.modelChains")} subtitle={t(locale, "settings.modelChainsCopy")}>
              <LoadingNotice locale={locale} />
            </FlowSection>
          ) : (
            <ChainsSection
              locale={locale}
              payload={payload}
              groups={groups}
              onSettings={submitSettings}
              onCreateDraft={createDraftChain}
              onRemoveChain={(name) => setPending({ kind: "remove-chain", name })}
              notice={chainsNotice}
              onOutcome={setChainsNotice}
            />
          )}
        </div>
        <SeatsSection locale={locale} payload={payload} onSettings={submitSettings} />
      </div>
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
      >
        <DialogContent>
          {pending && confirmCopy ? (
            <>
              <DialogHeader>
                <DialogTitle>{confirmCopy.title}</DialogTitle>
                <DialogDescription>{confirmCopy.body}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline" className="orbit-capsule mobile:min-h-11" disabled={busy}>
                    {t(locale, "common.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  variant={confirmCopy.destructive ? "destructive" : "default"}
                  disabled={busy}
                  onClick={() => void onConfirm()}
                >
                  {confirmCopy.action}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
/**
 * The bot's sandbox runtime image: a manager edits the registry selection, a
 * read-only face names the stored id. Bot-scoped — every review of this bot
 * runs under it, whatever target it serves.
 */
export function SandboxSection({
  locale,
  payload,
  onSettings,
}: {
  locale: SpaBoot["locale"];
  payload: BotConfigSections & { can_manage: boolean };
  onSettings: (fields: Record<string, string>) => Promise<OpNotice>;
}) {
  return (
    <FlowSection title={t(locale, "settings.runtimeHarness")}>
      {payload.can_manage ? (
        <RuntimeHarnessEditor locale={locale} payload={payload} onSettings={onSettings} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {t(locale, "settings.runtimeHarnessValue", { id: payload.app.sandbox_image_id })}
        </p>
      )}
    </FlowSection>
  );
}
/**
 * The owner's per-workspace ceiling editor (F8). `bot_quota_overrides` is the
 * exception layer over the bot's DEFAULT ceiling, and this is the only surface
 * that writes it.
 *
 * Ceilings are entered and listed in Credits; the store keeps RP, so a save
 * converts at the payload's rate (the ADR fallback when the route omitted
 * it). Every write goes through `PATCH /api/review-bots/:botId/quota-overrides`;
 * an empty ceiling clears the row, returning that workspace to the default.
 * The list is re-read from the response, so the table always shows what the
 * store holds — never an optimistic guess.
 */
export function BotQuotaOverridesEditor({
  locale,
  botId,
  initial,
  rpPerCredit,
}: {
  locale: SpaBoot["locale"];
  botId: string;
  initial: ReadonlyArray<{ workspaceId: string; monthlyRp: number }>;
  rpPerCredit?: number;
}) {
  const rate = rpPerCredit ?? 1000;
  const [rows, setRows] = useState(initial);
  const [workspaceId, setWorkspaceId] = useState("");
  const [ceiling, setCeiling] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const dirty = workspaceId.trim().length > 0;
  function cancel(): void {
    if (busy) return;
    setWorkspaceId("");
    setCeiling("");
    setNotice(null);
  }
  async function write(target: string, monthlyRp: number | null): Promise<void> {
    setBusy(true);
    try {
      const { status, body } = await patchJson(
        `${apiBase()}/api/review-bots/${encodeURIComponent(botId)}/quota-overrides`,
        { workspaceId: target, monthlyRp },
      );
      if (status < 200 || status >= 300) {
        setNotice(t(locale, "bots.overridesFailed"));
        return;
      }
      const parsed = JSON.parse(body) as { overrides?: Array<{ workspaceId: string; monthlyRp: number }> };
      setRows(parsed.overrides ?? []);
      setNotice(null);
      setWorkspaceId("");
      setCeiling("");
    } catch {
      setNotice(t(locale, "bots.overridesFailed"));
    } finally {
      setBusy(false);
    }
  }
  function submit(): void {
    if (busy) return;
    const target = workspaceId.trim();
    if (target.length === 0) return;
    const parsed = parseCreditsInput(ceiling, rate);
    if (parsed === "invalid") {
      setNotice(t(locale, "bots.overrideInvalid"));
      return;
    }
    void write(target, parsed);
  }
  return (
    <div className="flex flex-col gap-3" data-slot="bot-quota-overrides">
      <p className="text-sm text-muted-foreground">{t(locale, "bots.overridesHint")}</p>
      {notice === null ? null : <PageNotice kind="error" message={notice} />}
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t(locale, "bots.overridesEmpty")}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((row) => (
            <li
              key={row.workspaceId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-2.5 py-1.5 text-xs"
            >
              <span className="font-mono">{row.workspaceId}</span>
              <div className="flex items-center gap-2">
                <span className="tabular-nums">{formatCredits(row.monthlyRp, rpPerCredit)}</span>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  aria-label={t(locale, "bots.overrideClear", { workspace: row.workspaceId })}
                  onClick={() => void write(row.workspaceId, null)}
                >
                  {t(locale, "bots.overrideClearLabel")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <Input
          className="w-56 bg-(--surface-recessed)"
          aria-label={t(locale, "bots.overrideWorkspace")}
          placeholder={t(locale, "bots.overrideWorkspace")}
          value={workspaceId}
          onChange={(event) => setWorkspaceId(event.target.value)}
        />
        <Input
          className="w-48 bg-(--surface-recessed) tabular-nums"
          aria-label={`${t(locale, "botDetail.share.monthlyCap")} (${t(locale, "credits.unit")})`}
          placeholder={`${t(locale, "botDetail.share.monthlyCap")} (${t(locale, "credits.unit")})`}
          value={ceiling}
          onChange={(event) => setCeiling(event.target.value)}
        />
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={cancel}>
          {t(locale, "common.cancel")}
        </Button>
        <Button type="button" size="sm" disabled={busy || !dirty} onClick={submit}>
          {t(locale, "common.save")}
        </Button>
      </div>
    </div>
  );
}
