import { useEffect, useRef, useState } from "react";
import { t, type Locale } from "../../i18n";
import { PageHeader } from "@/components/PageHeader";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "@design-system";
import { ApiError, fetchJson, putJson } from "../api";
import type { SpaBoot } from "../boot";
import { SettingsRow, type SettingsRowSaveResult } from "../components/SettingsRow";
import { useActivatedTabs } from "../components/use-activated-tabs";
import { usePathname } from "../router";
import { matchSpaRoute, workspaceRefOf } from "../routes";
import { LOCATION_UPDATED_EVENT, workspaceMembershipForRef } from "../shell";
import { apiBase } from "../workspace-base";
import { useLiveMemberships } from "../workspace-memberships";
import { WorkspacePlanUsage } from "./WorkspacePlanUsage";
import { WorkspaceBillingTab } from "./WorkspaceBillingTab";
import { WorkspaceNameCard } from "./SettingsPage";
import { WorkspaceDeleteCard } from "./WorkspaceDeleteCard";
import { WorkspaceMcpTokensRow } from "./WorkspaceMcpTokensRow";
import { WorkspaceRerunBadgeRow } from "./WorkspaceRerunBadgeRow";
import { MembersPage } from "./MembersPage";
import { loadWorkspaceDefaults } from "./TargetsPage";
import {
  WorkspaceDefaultsTab,
  type WorkspaceDefaultsPayload,
} from "./WorkspaceDefaultsTab";
import { isMcpAllowedForPlanSpa } from "./settings-helpers";

export type WorkspaceSettingsTab =
  | "plan-usage"
  | "billing"
  | "review-policy"
  | "mcp"
  | "members"
  | "configuration";

// Mirror pure validation bounds/rules from src/store/workspace-bot-pr-policy.ts
// to avoid importing the store module into tsconfig.spa.json.
const BOT_PR_POLICY_MODES = ["ignore", "allow_list", "all"] as const;
type BotPrPolicyMode = (typeof BOT_PR_POLICY_MODES)[number];
type BotPrPolicy = {
  mode: BotPrPolicyMode;
  allowlist: string[];
};

const BOT_PR_ALLOWLIST_MAX_ENTRIES = 50;
const BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH = 100;
const BOT_LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

function toAsciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

function normalizeBotLogin(login: string): string {
  const lower = toAsciiLower(login.trim());
  return lower.endsWith("[bot]") ? lower.slice(0, -5) : lower;
}

function isValidBotAllowlistEntry(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH) {
    return false;
  }
  return BOT_LOGIN_PATTERN.test(normalizeBotLogin(trimmed));
}

function isBotPrPolicyMode(value: unknown): value is BotPrPolicyMode {
  return typeof value === "string" && (BOT_PR_POLICY_MODES as readonly string[]).includes(value);
}

function parseBotPrPolicyResponse(raw: unknown): BotPrPolicy | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!isBotPrPolicyMode(record.mode)) return null;
  if (!Array.isArray(record.allowlist) || record.allowlist.length > BOT_PR_ALLOWLIST_MAX_ENTRIES) {
    return null;
  }
  const allowlist: string[] = [];
  const seen = new Set<string>();
  for (const entry of record.allowlist) {
    if (typeof entry !== "string" || !isValidBotAllowlistEntry(entry)) return null;
    const normalized = normalizeBotLogin(entry);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      allowlist.push(normalized);
    }
  }
  return { mode: record.mode, allowlist };
}

function parseAllowlistDraft(
  text: string,
  locale: Locale,
): { ok: true; allowlist: string[] } | { ok: false; error: string } {
  const tokens = text
    .split(/[,\r\n]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (tokens.length > BOT_PR_ALLOWLIST_MAX_ENTRIES) {
    return {
      ok: false,
      error: t(locale, "workspace.botPrPolicyAllowlistTooMany", {
        max: BOT_PR_ALLOWLIST_MAX_ENTRIES,
      }),
    };
  }
  const allowlist: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!isValidBotAllowlistEntry(token)) {
      return {
        ok: false,
        error: t(locale, "workspace.botPrPolicyAllowlistInvalid", {
          maxLen: BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH,
        }),
      };
    }
    const normalized = normalizeBotLogin(token);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      allowlist.push(normalized);
    }
  }
  return { ok: true, allowlist };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function readServerError(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).error;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isRedirectApiError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    ((err.status >= 300 && err.status < 400) || (err.cause === "unauthorized" && err.status === 0))
  );
}

function parseJsonText(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function WorkspaceBotPrPolicyRow({
  locale,
  workspaceRef,
}: {
  locale: Locale;
  workspaceRef: string | null;
}) {
  const [baseline, setBaseline] = useState<BotPrPolicy | null>(null);
  const [mode, setMode] = useState<BotPrPolicyMode>("ignore");
  const [allowlistText, setAllowlistText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const url = `${apiBase()}/api/settings/bot-pr-policy`;
    setLoading(true);
    setLoadFailed(false);
    setBaseline(null);
    void (async () => {
      try {
        const raw = await fetchJson(url);
        if (!alive) return;
        const parsed = parseBotPrPolicyResponse(raw);
        if (parsed === null) {
          setLoadFailed(true);
          return;
        }
        setBaseline(parsed);
        setMode(parsed.mode);
        setAllowlistText(parsed.allowlist.join("\n"));
      } catch (err) {
        if (!alive || isRedirectApiError(err)) return;
        setLoadFailed(true);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [workspaceRef, reloadTick]);

  const draftAllowlist = mode === "allow_list" ? parseAllowlistDraft(allowlistText, locale) : null;
  const validationError = draftAllowlist !== null && !draftAllowlist.ok ? draftAllowlist.error : null;
  const dirty =
    baseline !== null &&
    (mode !== baseline.mode ||
      (mode === "allow_list" &&
        draftAllowlist !== null &&
        draftAllowlist.ok &&
        !sameStringArray(draftAllowlist.allowlist, baseline.allowlist)));
  const saveDisabled =
    loading || saving || loadFailed || baseline === null || !dirty || validationError !== null;
  const loadError = loadFailed ? t(locale, "workspace.botPrPolicyLoadFailed") : null;
  const modeSelectId = "workspace-bot-pr-policy-mode";
  const allowlistId = "workspace-bot-pr-policy-allowlist";
  const allowlistErrorId = "workspace-bot-pr-policy-error";

  function resetDraft(policy: BotPrPolicy | null): void {
    if (policy === null) return;
    setMode(policy.mode);
    setAllowlistText(policy.allowlist.join("\n"));
  }

  async function savePolicy(): Promise<SettingsRowSaveResult | undefined> {
    if (saveDisabled || baseline === null) {
      return { ok: false, message: validationError ?? t(locale, "workspace.botPrPolicySaveFailed") };
    }
    const payloadAllowlist =
      mode === "allow_list"
        ? draftAllowlist !== null && draftAllowlist.ok
          ? draftAllowlist.allowlist
          : []
        : baseline.allowlist;
    setSaving(true);
    try {
      const { status, body: rawText } = await putJson(`${apiBase()}/api/settings/bot-pr-policy`, {
        mode,
        allowlist: payloadAllowlist,
      });
      if (!aliveRef.current) return undefined;
      const body = parseJsonText(rawText);
      if (status < 200 || status >= 300) {
        return {
          ok: false,
          message: readServerError(body) ?? t(locale, "workspace.botPrPolicySaveFailed"),
        };
      }
      const parsed = parseBotPrPolicyResponse(body);
      if (parsed === null) {
        return { ok: false, message: t(locale, "workspace.botPrPolicySaveFailed") };
      }
      setBaseline(parsed);
      setMode(parsed.mode);
      setAllowlistText(parsed.allowlist.join("\n"));
      return { ok: true, message: t(locale, "workspace.botPrPolicySaved") };
    } catch (err) {
      if (!aliveRef.current || isRedirectApiError(err)) return undefined;
      return { ok: false, message: t(locale, "workspace.botPrPolicySaveFailed") };
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  }

  const title = t(locale, "workspace.botPrPolicyHeading");
  const description = t(locale, "workspace.botPrPolicyDescription");
  const modeLabel = (value: BotPrPolicyMode): string =>
    value === "ignore"
      ? t(locale, "workspace.botPrPolicyModeIgnore")
      : value === "allow_list"
        ? t(locale, "workspace.botPrPolicyModeAllowList")
        : t(locale, "workspace.botPrPolicyModeAll");

  if (loadError !== null) {
    return (
      <SettingsRow
        locale={locale}
        id="workspace-bot-pr-policy"
        title={title}
        description={description}
        value={
          <span role="alert" className="text-xs text-(--tone-danger-fg)">
            {loadError}
          </span>
        }
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            {t(locale, "workspace.botPrPolicyRetry")}
          </Button>
        }
      />
    );
  }

  if (baseline === null) {
    return (
      <SettingsRow
        locale={locale}
        id="workspace-bot-pr-policy"
        title={title}
        description={description}
        value={t(locale, "settingsRow.loading")}
      />
    );
  }

  return (
    <SettingsRow
      locale={locale}
      id="workspace-bot-pr-policy"
      title={title}
      description={description}
      value={
        <div className="flex flex-col gap-0.5">
          <span>{modeLabel(baseline.mode)}</span>
          <span className="text-xs font-normal text-(--text-muted)">
            {baseline.allowlist.length === 0
              ? t(locale, "workspace.botPrPolicyAllowlistNone")
              : t(locale, "workspace.botPrPolicyAllowlistSummary", {
                  count: baseline.allowlist.length,
                  preview: baseline.allowlist.slice(0, 3).join(", "),
                })}
          </span>
        </div>
      }
      disabled={loading || saving}
      editor={({ busy }) => (
        <div className="flex flex-col gap-4">
          <div className="flex max-w-sm flex-col gap-1.5">
            <label htmlFor={modeSelectId} className="text-xs font-medium text-(--text-secondary)">
              {t(locale, "workspace.botPrPolicyModeLabel")}
            </label>
            <select
              id={modeSelectId}
              value={mode}
              disabled={loading || saving || busy}
              onChange={(event) => {
                const next = event.target.value;
                if (isBotPrPolicyMode(next)) setMode(next);
              }}
              className="h-(--control-h-md) w-full rounded-sm border border-(--border-default) bg-(--surface-card) px-3 font-mono text-xs text-(--text-primary) outline-none focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="ignore">{t(locale, "workspace.botPrPolicyModeIgnore")}</option>
              <option value="allow_list">{t(locale, "workspace.botPrPolicyModeAllowList")}</option>
              <option value="all">{t(locale, "workspace.botPrPolicyModeAll")}</option>
            </select>
          </div>
          {mode === "allow_list" ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={allowlistId} className="text-xs font-medium text-(--text-secondary)">
                {t(locale, "workspace.botPrPolicyAllowlistLabel")}
              </label>
              <textarea
                id={allowlistId}
                value={allowlistText}
                disabled={loading || saving || busy}
                placeholder={t(locale, "workspace.botPrPolicyAllowlistPlaceholder")}
                aria-invalid={validationError !== null ? true : undefined}
                aria-describedby={validationError !== null ? allowlistErrorId : undefined}
                onChange={(event) => setAllowlistText(event.target.value)}
                className="min-h-24 w-full max-w-md rounded-sm border border-(--border-default) bg-(--surface-card) px-3 py-2 font-mono text-xs text-(--text-primary) outline-none placeholder:text-(--text-muted) focus-visible:border-(--focus-ring) focus-visible:ring-2 focus-visible:ring-(--focus-ring) disabled:cursor-not-allowed disabled:opacity-50"
              />
              <p className="text-xs text-(--text-muted)">
                {t(locale, "workspace.botPrPolicyAllowlistHint", {
                  max: BOT_PR_ALLOWLIST_MAX_ENTRIES,
                })}
              </p>
            </div>
          ) : null}
        </div>
      )}
      onEditorSave={savePolicy}
      saveDisabled={saveDisabled}
      error={validationError}
      onEdit={() => resetDraft(baseline)}
      onCancel={() => resetDraft(baseline)}
    />
  );
}

function WorkspaceReviewPolicyPanel({
  locale,
  workspaceRef,
  canManage,
}: {
  locale: Locale;
  workspaceRef: string | null;
  canManage: boolean;
}) {
  const base = apiBase();
  const [payload, setPayload] = useState<WorkspaceDefaultsPayload | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const aliveRef = useRef(true);
  const seqRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  async function reloadDefaults(): Promise<boolean> {
    const seq = ++seqRef.current;
    setLoadFailed(false);
    try {
      const next = await loadWorkspaceDefaults(base, { force: true });
      if (!aliveRef.current || seq !== seqRef.current) return false;
      if (next === null) {
        setLoadFailed(true);
        return false;
      }
      setPayload(next);
      return true;
    } catch (err) {
      if (!aliveRef.current || seq !== seqRef.current || isRedirectApiError(err)) return false;
      setLoadFailed(true);
      return false;
    }
  }

  useEffect(() => {
    if (canManage) void reloadDefaults();
  }, [base, reloadTick, canManage]);

  if (!canManage) {
    return <p className="text-sm text-(--text-muted)">{t(locale, "workspace.settingsOwnerOnly")}</p>;
  }

  const retryButton = (
    <Button type="button" variant="outline" size="sm" onClick={() => setReloadTick((tick) => tick + 1)}>
      {t(locale, "common.retry")}
    </Button>
  );

  return (
    <div data-slot="workspace-review-policy" className="flex flex-col gap-(--spacing-4)">
      <p className="text-xs leading-relaxed text-(--text-muted)">
        {t(locale, "workspace.reviewPolicySummary")}
      </p>
      {loadFailed ? (
        <div
          data-slot="workspace-review-policy-error"
          className="flex flex-wrap items-center gap-3"
        >
          <p role="alert" className="text-xs text-(--tone-danger-fg)">
            {t(locale, "workspace.reviewPolicyLoadFailed")}
          </p>
          {retryButton}
        </div>
      ) : null}
      {payload !== null ? (
        <WorkspaceDefaultsTab
          locale={locale}
          payload={payload}
          canManage={canManage}
          onReload={reloadDefaults}
        />
      ) : !loadFailed ? (
        <p role="status" className="text-xs text-(--text-muted)">
          {t(locale, "settingsRow.loading")}
        </p>
      ) : null}
      <section
        data-slot="workspace-behavior-policy"
        aria-label={t(locale, "workspace.reviewPolicyGroupBehavior")}
        className="flex flex-col"
      >
        <div className="border-b border-(--border-subtle) py-3">
          <h2 className="text-sm font-semibold text-(--text-primary)">
            {t(locale, "workspace.reviewPolicyGroupBehavior")}
          </h2>
        </div>
        <WorkspaceBotPrPolicyRow locale={locale} workspaceRef={workspaceRef} />
        <WorkspaceRerunBadgeRow locale={locale} workspaceRef={workspaceRef} />
      </section>
    </div>
  );
}

export function parseWorkspaceSettingsTab(
  search: string,
  allowedTabs: readonly WorkspaceSettingsTab[],
): WorkspaceSettingsTab {
  const value = new URLSearchParams(search).get("tab");
  return allowedTabs.includes(value as WorkspaceSettingsTab)
    ? (value as WorkspaceSettingsTab)
    : "plan-usage";
}

function canonicalizeTabSearch(activeTab: WorkspaceSettingsTab): void {
  const params = new URLSearchParams(window.location.search);
  if (!params.has("tab") || params.get("tab") === activeTab) return;
  params.set("tab", activeTab);
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}?${params.toString()}${window.location.hash}`,
  );
  window.dispatchEvent(new window.Event(LOCATION_UPDATED_EVENT));
}

export function WorkspaceSettingsPage({ boot }: { boot: SpaBoot }) {
  const live = { ...boot, memberships: useLiveMemberships(boot) };
  const ref = workspaceRefOf(usePathname());
  const membership = workspaceMembershipForRef(live, ref);
  const isOwner = membership?.role === "owner";
  const canManage = isOwner || membership?.role === "admin";
  const billingAllowed =
    boot.deploymentMode !== "self-hosted" && membership !== null && membership.planId !== "unlimited";
  const mcpAllowed = isMcpAllowedForPlanSpa(membership?.planId ?? null, boot.deploymentMode);
  const allowedTabs: readonly WorkspaceSettingsTab[] = [
    "plan-usage",
    ...(billingAllowed ? (["billing"] as const) : []),
    "review-policy",
    ...(mcpAllowed ? (["mcp"] as const) : []),
    "members",
    "configuration",
  ];
  const allowedRef = useRef(allowedTabs);
  allowedRef.current = allowedTabs;
  const [tab, setTab] = useState<WorkspaceSettingsTab>(() =>
    parseWorkspaceSettingsTab(window.location.search, allowedTabs),
  );
  const activeTab = allowedTabs.includes(tab) ? tab : "plan-usage";
  const isActivated = useActivatedTabs(activeTab);

  useEffect(() => {
    const onPopState = () => {
      if (matchSpaRoute(window.location.pathname)?.page !== "settings") return;
      const nextTab = parseWorkspaceSettingsTab(window.location.search, allowedRef.current);
      canonicalizeTabSearch(nextTab);
      setTab(nextTab);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Plan or membership changes can make the current tab unavailable after render.
  useEffect(() => {
    if (matchSpaRoute(window.location.pathname)?.page !== "settings") return;
    canonicalizeTabSearch(activeTab);
  });

  function selectTab(next: string): void {
    if (!allowedTabs.includes(next as WorkspaceSettingsTab)) return;
    const nextTab = next as WorkspaceSettingsTab;
    const params = new URLSearchParams(window.location.search);
    params.set("tab", nextTab);
    const query = params.toString();
    const nextSearch = query === "" ? "" : `?${query}`;
    if (nextSearch !== window.location.search) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${nextSearch}${window.location.hash}`,
      );
      window.dispatchEvent(new window.Event(LOCATION_UPDATED_EVENT));
    }
    setTab(nextTab);
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(boot.locale, "workspace.settingsHeading")} />
      <Tabs value={activeTab} onValueChange={selectTab} className="gap-(--spacing-4)">
        <TabsList
          variant="line"
          className="group-data-[orientation=horizontal]/tabs:h-auto sm:group-data-[orientation=horizontal]/tabs:h-10 w-full min-w-0 flex-wrap justify-start gap-2 overflow-x-auto border-b border-(--border-subtle) p-0 sm:flex-nowrap sm:gap-4"
        >
          <TabsTrigger value="plan-usage">
            {t(boot.locale, boot.deploymentMode === "self-hosted" ? "workspace.usageHeading" : "workspace.tabPlanUsage")}
          </TabsTrigger>
          {allowedTabs.includes("billing") ? (
            <TabsTrigger value="billing">{t(boot.locale, "workspace.tabBilling")}</TabsTrigger>
          ) : null}
          <TabsTrigger value="review-policy">{t(boot.locale, "workspace.tabReviewPolicy")}</TabsTrigger>
          {allowedTabs.includes("mcp") ? (
            <TabsTrigger value="mcp">{t(boot.locale, "workspace.tabMcp")}</TabsTrigger>
          ) : null}
          <TabsTrigger value="members">{t(boot.locale, "workspace.tabMembers")}</TabsTrigger>
          <TabsTrigger value="configuration">{t(boot.locale, "workspace.tabConfiguration")}</TabsTrigger>
        </TabsList>
        <TabsContent value="plan-usage" forceMount>
          {isActivated("plan-usage") ? (
            <WorkspacePlanUsage
              key={ref ?? ""}
              locale={boot.locale}
              deploymentMode={boot.deploymentMode}
              planId={membership?.planId ?? null}
              canManage={canManage}
              workspaceName={membership?.name}
              workspaceRef={ref}
            />
          ) : null}
        </TabsContent>
        {allowedTabs.includes("billing") ? (
          <TabsContent value="billing" forceMount>
            {isActivated("billing") ? (
              <WorkspaceBillingTab
                key={ref ?? ""}
                locale={boot.locale}
                deploymentMode={boot.deploymentMode}
                planId={membership?.planId ?? null}
              />
            ) : null}
          </TabsContent>
        ) : null}
        <TabsContent value="review-policy" forceMount>
          {isActivated("review-policy") ? (
            <WorkspaceReviewPolicyPanel
              key={ref ?? ""}
              locale={boot.locale}
              workspaceRef={ref}
              canManage={canManage}
            />
          ) : null}
        </TabsContent>
        {allowedTabs.includes("mcp") ? (
          <TabsContent value="mcp" forceMount>
            {isActivated("mcp") ? (
              canManage ? (
                <WorkspaceMcpTokensRow key={ref ?? ""} locale={boot.locale} workspaceRef={ref} />
              ) : (
                <p className="text-sm text-(--text-muted)">
                  {t(boot.locale, "workspace.settingsOwnerOnly")}
                </p>
              )
            ) : null}
          </TabsContent>
        ) : null}
        <TabsContent value="configuration" forceMount>
          {isActivated("configuration") ? (
            <div
              key={ref ?? ""}
              data-slot="workspace-configuration"
              className="flex flex-col gap-(--spacing-4)"
            >
              {canManage ? (
                <>
                  <section
                    data-slot="workspace-configuration-rows"
                    className="flex flex-col border-b border-(--border-subtle)"
                  >
                    {isOwner ? <WorkspaceNameCard locale={boot.locale} storedName={membership.name} /> : null}
                  </section>
                  {isOwner ? (
                    <section
                      data-slot="workspace-danger-zone"
                      aria-label={t(boot.locale, "workspace.deleteHeading")}
                      className="border-b border-(--border-subtle) pb-4"
                    >
                      <WorkspaceDeleteCard
                        locale={boot.locale}
                        role={membership.role}
                        workspaceName={membership.name}
                      />
                    </section>
                  ) : (
                    <p className="text-sm text-(--text-muted)">
                      {t(boot.locale, "workspace.deleteOwnerOnly")}
                    </p>
                  )}
                </>
              ) : (
                <p className="text-sm text-(--text-muted)">{t(boot.locale, "workspace.settingsOwnerOnly")}</p>
              )}
            </div>
          ) : null}
        </TabsContent>
        <TabsContent value="members" forceMount>
          {isActivated("members") ? <MembersPage key={ref ?? ""} boot={boot} embedded /> : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}
