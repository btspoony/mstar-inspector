import { Button, Input, StatusBadge } from "@design-system";
import { useEffect, useState } from "react";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import type { SpaBoot } from "../boot";
import { ApiError, fetchJson, postForm, postJson } from "../api";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { workspaceRefOf } from "../routes";
import { effectiveMembership } from "../workspace-memberships";
import { BotCompareCards, ExistingByokRow } from "../components/onboarding/BotCompareCards";
import { QuickSetupPanel } from "../components/onboarding/QuickSetupPanel";
import { ErrorState } from "../components/state/ErrorState";
import { appInstallHref } from "../components/AppInstallIdentity";
import { PageNotice } from "./PageNotice";
import {
  parseAppInstallationSetup,
  parseSetupAdmitState,
  parseSetupComplete,
  type AppInstallationSetupPayload,
  type QuickSetupCreateResult,
  type ReviewEstimates,
  type SetupAdmitState,
  type SharedBotEligibility,
} from "./data";
import {
  defaultBotChoice,
  initialRepoSelection,
  isSelectedBotReady,
  type BotChoice,
} from "./onboarding-model";

function positiveIntParam(params: URLSearchParams, key: string): number | null {
  const raw = params.get(key);
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function onboardingTargetFromSearch(
  search: string,
): { app: number; installation: number } | null {
  const params = new URLSearchParams(search);
  const app = positiveIntParam(params, "app");
  const installation = positiveIntParam(params, "installation");
  return app !== null && installation !== null ? { app, installation } : null;
}

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; error?: unknown }
  | {
      kind: "ready";
      setup: AppInstallationSetupPayload;
      admit: SetupAdmitState | null;
      canManage: boolean;
    };

export function OnboardingPage({ boot }: { boot: SpaBoot }) {
  const base = apiBase();
  const target = onboardingTargetFromSearch(window.location.search);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });

  useEffect(() => {
    if (target === null) return;
    let cancelled = false;
    setLoad({ kind: "loading" });
    const admitUrl = `${base}/api/setup/admit-state?app=${target.app}&installation=${target.installation}`;
    void (async () => {
      const [admitRes, setupRes] = await Promise.allSettled([
        fetchJson(admitUrl),
        fetchJson(`${base}/api/apps/${target.app}/installation-setup`),
      ]);
      if (cancelled) return;
      if (setupRes.status !== "fulfilled") {
        setLoad({ kind: "error", error: setupRes.reason });
        return;
      }
      const setup = parseAppInstallationSetup(setupRes.value);
      if (setup === null) {
        setLoad({ kind: "error" });
        return;
      }
      const canManage = setup.can_manage;
      if (admitRes.status !== "fulfilled") {
        const reason = admitRes.reason;
        const status = reason instanceof ApiError ? reason.status : 0;
        if (!canManage && (status === 401 || status === 403)) {
          setLoad({ kind: "ready", setup, admit: null, canManage: false });
          return;
        }
        if (canManage && status === 401) {
          setLoad({
            kind: "ready",
            setup,
            admit: {
              status: "expired",
              repositories: [],
              excludedNonAdminCount: 0,
              excludedOtherWorkspaceCount: 0,
              precheckDefault: false,
            },
            canManage,
          });
          return;
        }
        setLoad({ kind: "error", error: reason });
        return;
      }
      const admit = parseSetupAdmitState(admitRes.value);
      if (admit === null) {
        setLoad({ kind: "error" });
        return;
      }
      setLoad({ kind: "ready", setup, admit, canManage });
    })();
    return () => {
      cancelled = true;
    };
  }, [base, target?.app, target?.installation, reloadNonce]);

  const backHref = `${base}/repos`;
  const backLink = (
    <a
      href={backHref}
      onClick={(event) => spaClick(backHref, event)}
      className="text-sm font-medium text-(--tone-accent-fg) underline-offset-4 hover:underline"
    >
      ← {t(boot.locale, "onboarding.page.backToRepos")}
    </a>
  );

  if (target === null) {
    return (
      <div className="flex flex-col gap-4">
        <div
          data-slot="onboarding-invalid-params"
          role="alert"
          className="flex flex-col gap-2 rounded-xl border border-(--tone-danger-border) bg-(--tone-danger-bg) p-4 text-(--tone-danger-fg)"
        >
          <h1 className="text-base font-semibold">{t(boot.locale, "onboarding.page.invalidParamsTitle")}</h1>
          <p className="text-sm">{t(boot.locale, "onboarding.page.invalidParamsBody")}</p>
        </div>
        {backLink}
      </div>
    );
  }

  if (load.kind === "loading") {
    return (
      <div className="flex flex-col gap-4">
        <p role="status" className="text-sm text-muted-foreground">
          {t(boot.locale, "common.loading")}
        </p>
      </div>
    );
  }

  if (load.kind === "error") {
    return (
      <div className="flex flex-col gap-4">
        <ErrorState
          locale={boot.locale}
          error={load.error}
          onRetry={() => setReloadNonce((n) => n + 1)}
        />
        {backLink}
      </div>
    );
  }

  return (
    <OnboardingView
      key={`${target.app}:${target.installation}:${reloadNonce}`}
      boot={boot}
      base={base}
      app={target.app}
      installation={target.installation}
      setup={load.setup}
      initialAdmit={load.admit}
      canManage={load.canManage}
      backLink={backLink}
    />
  );
}

type Notice = { kind: "error" | "warn" | "success"; message: string };

/** Indirection point so non-browser harnesses can intercept post-submit landing. */
export const onboardingNavigation = {
  assign(href: string): void {
    window.location.assign(href);
  },
};

function OnboardingView({
  boot,
  base,
  app,
  installation,
  setup,
  initialAdmit,
  canManage,
  backLink,
}: {
  boot: SpaBoot;
  base: string;
  app: number;
  installation: number;
  setup: AppInstallationSetupPayload;
  initialAdmit: SetupAdmitState | null;
  canManage: boolean;
  backLink: React.ReactNode;
}) {
  const locale: Locale = boot.locale;
  const isSelfHosted = boot.deploymentMode === "self-hosted";
  const initialChoice: BotChoice = isSelfHosted
    ? "byok"
    : defaultBotChoice(setup.shared_bot_eligibility);
  const existingByokBot = setup.bots.find((bot) => bot.owned && bot.readiness.ready) ?? null;
  const sharedBotRow = setup.bots.find((bot) => !bot.owned) ?? null;
  const sharedBot =
    setup.bots.find((bot) => !bot.owned && bot.eligible !== false && bot.readiness.ready) ??
    setup.bots.find((bot) => !bot.owned && bot.eligible !== false) ??
    null;

  const [admit, setAdmit] = useState<SetupAdmitState | null>(initialAdmit);
  const [selectedRepoIds, setSelectedRepoIds] = useState<Set<number>>(
    () => new Set(initialAdmit ? initialRepoSelection(initialAdmit) : []),
  );
  const [repoSearch, setRepoSearch] = useState("");
  const [choice, setChoice] = useState<BotChoice>(initialChoice);
  const [useExisting, setUseExisting] = useState(existingByokBot !== null);
  const [showNewByokForm, setShowNewByokForm] = useState(existingByokBot === null);
  const [createdBot, setCreatedBot] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const eligibility: SharedBotEligibility = setup.shared_bot_eligibility ?? {
    allowed: setup.shared_bot_allowed && !isSelfHosted,
    reason: setup.shared_bot_allowed ? "eligible" : "not_in_plan",
    minGithubAgeDays: 0,
    currentAccountAgeDays: null,
    remainingDays: null,
  };

  const membership = effectiveMembership(boot, workspaceRefOf(window.location.pathname));
  const isUnlimited = membership?.planId === "unlimited";
  const isFreePlan = membership?.planId === "free";
  const estimates: ReviewEstimates | null =
    isSelfHosted || isUnlimited ? null : (setup.review_estimates ?? null);

  const botIds: string[] =
    choice === "shared"
      ? sharedBot !== null
        ? [sharedBot.id]
        : []
      : useExisting && existingByokBot !== null
        ? [existingByokBot.id]
        : createdBot !== null
          ? [createdBot.id]
          : [];

  const repoIds =
    admit?.status === "ready"
      ? admit.repositories.filter((r) => selectedRepoIds.has(r.repo_id)).map((r) => r.repo_id)
      : [];
  const botReady = isSelectedBotReady({
    choice,
    sharedEligible: eligibility.allowed,
    hasSharedBot: sharedBot !== null,
    useExisting,
    hasExistingByok: existingByokBot !== null,
    hasCreatedBot: createdBot !== null,
  });
  const submitDisabled = !canManage || busy || repoIds.length === 0 || !botReady;

  async function startAgeReverify(): Promise<void> {
    if (!canManage || oauthBusy) return;
    setOauthBusy(true);
    try {
      const { status, body } = await postForm(
        `${base}/api/apps/${app}/connect-installations`,
        {},
      );
      let href: string | null = null;
      try {
        const parsed = JSON.parse(body) as { authorize_url?: unknown };
        if (
          typeof parsed.authorize_url === "string" &&
          parsed.authorize_url.startsWith("https://github.com/login/oauth/authorize")
        ) {
          href = parsed.authorize_url;
        }
      } catch {
        href = null;
      }
      if (status === 200 && href !== null) {
        window.location.assign(href);
        return;
      }
      setNotice({ kind: "error", message: t(locale, "onboarding.page.reverifyFailed") });
    } catch {
      setNotice({ kind: "error", message: t(locale, "onboarding.page.reverifyFailed") });
    } finally {
      setOauthBusy(false);
    }
  }

  async function submit(): Promise<void> {
    if (submitDisabled) return;
    setBusy(true);
    setNotice(null);
    try {
      const { status, body } = await postJson(`${base}/api/setup/complete`, {
        githubAppId: app,
        installationId: installation,
        botIds,
        repoIds,
      });
      if (status === 200) {
        try {
          if (parseSetupComplete(JSON.parse(body)) !== null) {
            onboardingNavigation.assign(`${base}/repos`);
            return;
          }
        } catch {
          // Malformed completion body falls through to the generic error notice.
        }
      }
      let code = "";
      try {
        const parsed = JSON.parse(body) as { error?: unknown };
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        code = "";
      }
      if (status === 401 || (status === 400 && code === "setup_ticket_expired")) {
        setAdmit((prev) => ({
          status: "expired",
          repositories: prev?.repositories ?? [],
          excludedNonAdminCount: prev?.excludedNonAdminCount ?? 0,
          excludedOtherWorkspaceCount: prev?.excludedOtherWorkspaceCount ?? 0,
          precheckDefault: false,
        }));
        setSelectedRepoIds(new Set());
      } else if (status === 409 && code === "setup_fallback_required") {
        setAdmit((prev) =>
          prev !== null
            ? { ...prev, status: "fallback_required" }
            : {
                status: "fallback_required",
                repositories: [],
                excludedNonAdminCount: 0,
                excludedOtherWorkspaceCount: 0,
                precheckDefault: false,
              },
        );
        setSelectedRepoIds(new Set());
      } else if (status === 400 && code === "shared_bot_not_in_plan") {
        setChoice("byok");
        if (existingByokBot !== null && createdBot === null) {
          setUseExisting(true);
          setShowNewByokForm(false);
        }
        setNotice({ kind: "error", message: t(locale, "onboarding.page.sharedNotInPlan") });
      } else {
        const key: DictionaryKey =
          code === "repo_not_admitted"
            ? "onboarding.page.errorRepoNotAdmitted"
            : code === "invalid_selection"
              ? "onboarding.page.errorInvalidSelection"
              : code === "bot_not_ready"
                ? "onboarding.page.errorBotNotReady"
                : "onboarding.page.errorGeneric";
        setNotice({ kind: "error", message: t(locale, key) });
      }
    } catch {
      setNotice({ kind: "error", message: t(locale, "onboarding.page.errorGeneric") });
    } finally {
      setBusy(false);
    }
  }

  const repos = admit?.repositories ?? [];
  const query = repoSearch.trim().toLowerCase();
  const repoFullName = (r: SetupAdmitState["repositories"][number]) => `${r.owner}/${r.name}`;
  const filteredRepos = query
    ? repos.filter((r) => repoFullName(r).toLowerCase().includes(query))
    : repos;
  const isLargeList = admit !== null && admit.status === "ready" && admit.precheckDefault === false;
  const reverifyHref = appInstallHref(setup.app.slug) ?? `${base}/apps?install=${app}`;

  const selectChoice = (next: BotChoice) => {
    if (!canManage) return;
    setChoice(next);
    if (next === "byok" && existingByokBot !== null && createdBot === null) {
      setUseExisting(true);
      setShowNewByokForm(false);
    }
  };

  const willBindName =
    choice === "shared"
      ? sharedBot?.name
      : choice === "byok" && useExisting && existingByokBot
        ? existingByokBot.name
        : createdBot?.name;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone="accent">{setup.app.name}</StatusBadge>
            <StatusBadge tone="success">{t(locale, "onboarding.page.authorized")}</StatusBadge>
          </div>
          <h1 className="text-lg font-semibold text-foreground">{t(locale, "onboarding.page.title")}</h1>
          <p className="text-sm text-muted-foreground">{t(locale, "onboarding.page.subtitle")}</p>
        </div>
        {backLink}
      </div>

      {!canManage ? (
        <div data-slot="onboarding-readonly">
          <PageNotice kind="warn" message={t(locale, "onboarding.page.readOnlyNotice")} />
        </div>
      ) : null}

      {notice !== null ? <PageNotice kind={notice.kind} message={notice.message} /> : null}

      <section aria-label={t(locale, isSelfHosted ? "onboarding.page.sectionBotOwn" : "onboarding.page.sectionBot")} className="flex flex-col gap-4">
        <h2 className="text-base font-semibold text-foreground">
          {t(locale, isSelfHosted ? "onboarding.page.sectionBotOwn" : "onboarding.page.sectionBot")}
        </h2>

        {isSelfHosted ? (
          <BotCompareCards
            locale={locale}
            base={base}
            selfHosted
            eligibility={eligibility}
            estimates={estimates}
            selected={choice}
            onSelect={selectChoice}
            readOnly={!canManage}
            onUpgrade={() => onboardingNavigation.assign(`${base}/settings?tab=plan-usage`)}
          />
        ) : (
          <BotCompareCards
            locale={locale}
            base={base}
            eligibility={eligibility}
            estimates={estimates}
            selected={choice}
            onSelect={selectChoice}
            readOnly={!canManage}
            onUpgrade={() => onboardingNavigation.assign(`${base}/settings?tab=plan-usage`)}
            sharedBotName={sharedBotRow?.name}
            sharedBotMultiplier={sharedBotRow?.multiplier ?? null}
            showFreeHint={isFreePlan}
            onReverify={() => void startAgeReverify()}
          />
        )}

        {choice === "byok" && existingByokBot !== null ? (
          <ExistingByokRow
            locale={locale}
            bot={existingByokBot}
            readOnly={!canManage}
            selected={useExisting}
            showNewForm={showNewByokForm}
            onUse={() => {
              if (!canManage) return;
              setUseExisting(true);
              setShowNewByokForm(false);
            }}
            onToggleNew={() => {
              if (!canManage) return;
              setShowNewByokForm((prev) => {
                const next = !prev;
                if (next) setUseExisting(false);
                return next;
              });
            }}
          />
        ) : null}
        {choice === "byok" && (existingByokBot === null || showNewByokForm) ? (
          <QuickSetupPanel
            locale={locale}
            base={base}
            readOnly={!canManage}
            onReady={(result: QuickSetupCreateResult) => {
              setCreatedBot({ id: result.id, name: result.name });
              setUseExisting(false);
              setChoice("byok");
              setShowNewByokForm(true);
            }}
          />
        ) : null}
      </section>

      <section
        data-slot="onboarding-repos"
        aria-label={t(locale, "onboarding.page.sectionRepos")}
        className="flex flex-col gap-3 rounded-xl border border-(--border-subtle) bg-card p-4 text-card-foreground"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">{t(locale, "onboarding.page.sectionRepos")}</h2>
          {admit?.status === "ready" ? (
            <span className="text-xs text-muted-foreground">
              {t(locale, "onboarding.page.selectedCount", {
                selected: repoIds.length,
                total: repos.length,
              })}
            </span>
          ) : null}
        </div>

        {admit === null ? (
          <p data-slot="onboarding-repos-readonly" className="text-sm text-muted-foreground">
            {t(locale, "onboarding.page.reposHiddenReadOnly")}
          </p>
        ) : admit.status === "expired" ? (
          <div
            data-slot="onboarding-expired"
            role="alert"
            className="flex flex-col items-start gap-3 rounded-sm border border-(--tone-warn-border) bg-(--tone-warn-bg) p-4 text-(--tone-warn-fg)"
          >
            <strong className="text-sm font-semibold">{t(locale, "onboarding.page.expiredTitle")}</strong>
            <p className="text-sm">{t(locale, "onboarding.page.expiredBody")}</p>
            <Button
              type="button"
              size="sm"
              data-slot="onboarding-reverify-ticket"
              disabled={!canManage}
              onClick={() => {
                if (canManage) window.location.assign(reverifyHref);
              }}
            >
              {t(locale, "onboarding.page.reverifyRepos")}
            </Button>
          </div>
        ) : admit.status === "fallback_required" ? (
          <div
            data-slot="onboarding-fallback"
            role="alert"
            className="flex flex-col items-start gap-3 rounded-sm border border-(--tone-warn-border) bg-(--tone-warn-bg) p-4 text-(--tone-warn-fg)"
          >
            <strong className="text-sm font-semibold">{t(locale, "onboarding.page.fallbackTitle")}</strong>
            <p className="text-sm">{t(locale, "onboarding.page.fallbackBody")}</p>
            <a
              href={`${base}/apps?install=${app}`}
              data-slot="onboarding-fallback-link"
              className="text-sm font-medium underline underline-offset-4"
            >
              {t(locale, "onboarding.page.fallbackAction")}
            </a>
          </div>
        ) : (
          <>
            {isLargeList ? (
              <p className="rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) p-3 text-xs text-(--tone-accent-fg)">
                {t(locale, "onboarding.page.largeReposNotice", { count: repos.length })}
              </p>
            ) : null}

            {isLargeList ? (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="search"
                  value={repoSearch}
                  placeholder={t(locale, "onboarding.page.filterReposPlaceholder")}
                  aria-label={t(locale, "onboarding.page.filterRepos")}
                  data-slot="onboarding-repo-search"
                  disabled={!canManage || busy}
                  onChange={(event) => setRepoSearch(event.target.value)}
                  className="min-w-40 flex-1"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-slot="onboarding-select-filtered"
                  disabled={!canManage || busy}
                  onClick={() => {
                    setSelectedRepoIds((prev) => {
                      const next = new Set(prev);
                      for (const r of filteredRepos) next.add(r.repo_id);
                      return next;
                    });
                  }}
                >
                  {t(locale, "onboarding.page.selectFiltered")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-slot="onboarding-clear-repos"
                  disabled={!canManage || busy}
                  onClick={() => setSelectedRepoIds(new Set())}
                >
                  {t(locale, "onboarding.page.clearRepos")}
                </Button>
              </div>
            ) : null}

            <ul aria-label={t(locale, "onboarding.page.reposGroupLabel")} className="flex flex-col gap-2">
              {filteredRepos.length === 0 ? (
                <li className="py-3 text-sm text-muted-foreground">{t(locale, "onboarding.page.noMatchingRepos")}</li>
              ) : (
                filteredRepos.map((repo) => (
                  <li
                    key={repo.repo_id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-(--border-subtle) bg-(--surface-inset) px-3 py-2 text-sm"
                  >
                    <label className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selectedRepoIds.has(repo.repo_id)}
                        disabled={!canManage || busy}
                        onChange={() => {
                          if (!canManage) return;
                          setSelectedRepoIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(repo.repo_id)) next.delete(repo.repo_id);
                            else next.add(repo.repo_id);
                            return next;
                          });
                        }}
                        aria-label={repoFullName(repo)}
                        data-repo-id={repo.repo_id}
                        className="size-4 shrink-0 accent-(--tone-accent-solid)"
                      />
                      <span className="truncate font-medium">{repoFullName(repo)}</span>
                    </label>
                    {repo.alreadyAdded ? (
                      <StatusBadge tone="neutral">{t(locale, "onboarding.readyLabel")}</StatusBadge>
                    ) : null}
                  </li>
                ))
              )}
            </ul>

            <p className="text-xs text-muted-foreground">
              {t(locale, "onboarding.page.excludedSummary", {
                nonAdmin: admit.excludedNonAdminCount,
                otherWorkspace: admit.excludedOtherWorkspaceCount,
              })}
            </p>
          </>
        )}
      </section>

      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-(--border-subtle) pt-4">
        {!canManage ? (
          <p data-slot="onboarding-readonly-hint" className="text-xs text-muted-foreground">
            {t(locale, "onboarding.page.actionBarReadOnlyHint")}
          </p>
        ) : admit?.status === "expired" || admit?.status === "fallback_required" ? (
          <p data-slot="onboarding-submit-hint" className="text-xs text-muted-foreground">
            {t(locale, "onboarding.page.submitHintTicketExpired")}
          </p>
        ) : !botReady || (admit?.status === "ready" && repoIds.length === 0) ? (
          <p data-slot="onboarding-submit-hint" className="text-xs text-muted-foreground">
            {botReady
              ? t(locale, "onboarding.page.submitHintNoRepo")
              : t(
                  locale,
                  choice === "byok"
                    ? "onboarding.page.submitHintByokNotReady"
                    : "onboarding.page.submitHintSharedUnavailable",
                )}
          </p>
        ) : admit?.status === "ready" && botReady && repoIds.length > 0 && willBindName ? (
          <p data-slot="onboarding-submit-hint" className="text-xs text-muted-foreground">
            {t(locale, "onboarding.page.willBind", { name: willBindName })}
          </p>
        ) : null}
        <Button
          type="button"
          data-slot="onboarding-submit"
          disabled={submitDisabled}
          onClick={() => void submit()}
        >
          {t(locale, busy ? "onboarding.page.submitting" : "onboarding.page.submit", {
            count: repoIds.length,
          })}
        </Button>
      </div>
    </div>
  );
}
