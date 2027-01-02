import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { Button } from "@design-system";
import type { SpaBoot } from "../boot";
import { PageHeader } from "../components/PageHeader";
import { Logo } from "../components/AppSidebar";
import {
  appDetailSearchQuery,
  parseAppDetailSearch,
  parsePullRequestList,
  parseTargets,
  scopedPullRequestsUrl,
  type AppDetailSearch,
} from "./data";
import { AppPullRequestsTab } from "./AppPullRequestsTab";
import { usePathname } from "../router";
import { workspaceRefOf } from "../routes";
import { cachedApiJson } from "../query-cache";
import { apiBase } from "../workspace-base";
import { spaClick } from "../spa-click";
import {
  countLiveReviewing,
  LOCATION_UPDATED_EVENT,
  PULL_REQUESTS_UPDATED_EVENT,
  workspaceMembershipForRef,
} from "../shell";
import { useLiveMemberships } from "../workspace-memberships";

type QueueSummary = { visible: number; live: number };

const GITHUB_ICON_PATH =
  "M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.34-3.37-1.34-.45-1.15-1.11-1.46-1.11-1.46-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.89 1.52 2.34 1.08 2.91.83.09-.65.35-1.08.63-1.33-2.22-.25-4.56-1.11-4.56-4.95 0-1.09.39-1.99 1.03-2.69-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02A9.56 9.56 0 0 1 12 6.8c.85 0 1.71.11 2.5.33 1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.6 1.03 2.69 0 3.85-2.34 4.7-4.57 4.94.36.31.68.92.68 1.85v2.75c0 .27.18.58.69.48A10 10 0 0 0 12 2z";

function parseQueueSummary(raw: unknown): QueueSummary | null {
  const parsed = parsePullRequestList(raw);
  return parsed === null ? null : { visible: parsed.rows.length, live: countLiveReviewing(parsed.rows) };
}

export function PrQueuePage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const pathname = usePathname();
  const memberships = useLiveMemberships(boot);
  const workspaceRef = workspaceRefOf(pathname) ?? boot.workspaceRef ?? null;
  const membership = workspaceMembershipForRef(
    { ...boot, memberships },
    workspaceRef,
  );
  const canManage = membership?.role === "owner" || membership?.role === "admin";
  const base = apiBase(pathname);
  const listUrl = scopedPullRequestsUrl(base, { kind: "workspace" });
  const targetsUrl = `${base}/api/targets`;
  const reposHref = `${base}/repos`;
  const [repoCount, setRepoCount] = useState<number | null>(() => {
    const snapshot = parseTargets(cachedApiJson<unknown>(targetsUrl).snapshot);
    return snapshot === null ? null : snapshot.length;
  });
  const [summary, setSummary] = useState<QueueSummary | null>(() =>
    parseQueueSummary(cachedApiJson<unknown>(listUrl).snapshot),
  );
  const [search, setSearch] = useState<AppDetailSearch>(() =>
    parseAppDetailSearch(window.location.search),
  );

  useEffect(() => {
    const onLocation = () => setSearch(parseAppDetailSearch(window.location.search));
    window.addEventListener("popstate", onLocation);
    window.addEventListener(LOCATION_UPDATED_EVENT, onLocation);
    return () => {
      window.removeEventListener("popstate", onLocation);
      window.removeEventListener(LOCATION_UPDATED_EVENT, onLocation);
    };
  }, []);

  useEffect(() => {
    let active = true;
    let stamp = 0;
    const apply = (raw: unknown) => {
      const next = parseQueueSummary(raw);
      if (next !== null) setSummary(next);
    };
    const cached = cachedApiJson<unknown>(listUrl);
    setSummary(cached.snapshot === null ? null : parseQueueSummary(cached.snapshot));
    const initialStamp = ++stamp;
    cached.promise.then((raw) => {
      if (active && stamp === initialStamp) apply(raw);
    }, () => {});
    const onRefresh = () => {
      const mine = ++stamp;
      cachedApiJson<unknown>(listUrl, { force: true }).promise.then((raw) => {
        if (active && mine === stamp) apply(raw);
      }, () => {});
    };
    const onLocationChange = () => {
      const mine = ++stamp;
      cachedApiJson<unknown>(listUrl).promise.then((raw) => {
        if (active && mine === stamp) apply(raw);
      }, () => {});
    };
    window.addEventListener(PULL_REQUESTS_UPDATED_EVENT, onRefresh);
    window.addEventListener(LOCATION_UPDATED_EVENT, onLocationChange);
    window.addEventListener("popstate", onLocationChange);
    return () => {
      active = false;
      window.removeEventListener(PULL_REQUESTS_UPDATED_EVENT, onRefresh);
      window.removeEventListener(LOCATION_UPDATED_EVENT, onLocationChange);
      window.removeEventListener("popstate", onLocationChange);
    };
  }, [listUrl]);

  useEffect(() => {
    let active = true;
    const cached = cachedApiJson<unknown>(targetsUrl);
    const snapshot = parseTargets(cached.snapshot);
    setRepoCount(snapshot === null ? null : snapshot.length);
    cached.promise.then(
      (raw) => {
        if (!active) return;
        const list = parseTargets(raw);
        setRepoCount(list === null ? null : list.length);
      },
      () => {
        if (active) setRepoCount(null);
      },
    );
    return () => {
      active = false;
    };
  }, [targetsUrl]);

  function onSearch(next: AppDetailSearch): void {
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${appDetailSearchQuery(next)}`,
    );
    window.dispatchEvent(new window.Event(LOCATION_UPDATED_EVENT));
    setSearch(next);
  }

  const workspaceName = membership?.name ?? workspaceRef ?? "";
  if (search.pr === "" && repoCount === 0) {
    const steps = [
      {
        step: "01",
        label: t(locale, "pullRequests.zeroRepoStepApp"),
        hint: t(locale, "pullRequests.zeroRepoStepAppDesc"),
      },
      {
        step: "02",
        label: t(locale, "pullRequests.zeroRepoStepRepos"),
        hint: t(locale, "pullRequests.zeroRepoStepReposDesc"),
      },
      {
        step: "03",
        label: t(locale, "pullRequests.zeroRepoStepReview"),
        hint: t(locale, "pullRequests.zeroRepoStepReviewDesc"),
      },
    ];
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          title={t(locale, "pullRequests.queueTitle")}
          description={t(locale, "pullRequests.queueDescription")}
        />
        <section
          data-slot="zero-repo-onboarding"
          className="mx-auto flex w-full max-w-2xl flex-col items-center rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) px-6 py-8 text-center"
          style={{
            backgroundImage:
              "radial-gradient(480px 160px at 50% 0%, color-mix(in srgb, var(--brand-mark-gold) 10%, transparent), transparent 72%)",
          }}
        >
          <div className="mb-3 [&_svg]:size-11">
            <Logo />
          </div>
          <h2 className="text-xl font-semibold text-(--text-primary)">
            {t(locale, "pullRequests.zeroRepoTitle")}
          </h2>
          <p className="mt-1.5 max-w-md text-xs text-(--text-muted)">{t(locale, "pullRequests.zeroRepoBody")}</p>
          <ol className="my-5 grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-3">
            {steps.map((item) => (
              <li
                key={item.step}
                className="flex flex-col gap-1 rounded-md border border-(--border-subtle) bg-(--surface-recessed) p-3"
              >
                <span data-slot="zero-repo-step-number" className="font-mono text-xs font-semibold text-(--tone-accent-fg)">{item.step}</span>
                <span className="text-sm font-medium text-(--text-primary)">{item.label}</span>
                <span className="text-xs text-(--text-muted)">{item.hint}</span>
              </li>
            ))}
          </ol>
          {canManage ? (
            <div>
              <Button asChild>
                <a href={reposHref} onClick={(event) => spaClick(reposHref, event)}>
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="size-4">
                    <path d={GITHUB_ICON_PATH} />
                  </svg>
                  {t(locale, "pullRequests.zeroRepoCta")}
                </a>
              </Button>
            </div>
          ) : (
            <div
              data-slot="zero-repo-readonly-notice"
              role="status"
              className="flex max-w-md flex-col gap-1 rounded-md border border-(--border-subtle) bg-(--surface-recessed) p-3 text-left"
            >
              <span className="text-sm font-medium text-(--text-primary)">
                {t(locale, "pullRequests.zeroRepoReadonlyTitle")}
              </span>
              <p className="text-xs text-(--text-muted)">
                {t(locale, "pullRequests.zeroRepoReadonlyBody")}
              </p>
            </div>
          )}
        </section>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6 mobile:gap-0 mobile:[&_[data-slot=page-header]]:hidden">
      {search.pr === "" ? (
        <>
          <PageHeader
            title={t(locale, "pullRequests.queueTitle")}
            description={
              summary === null
                ? workspaceName
                : t(locale, "pullRequests.queueSubtitle", {
                    workspace: workspaceName,
                    count: summary.visible,
                    live: summary.live,
                  })
            }
          />
          {/* sr-only does not reset display: mobile:block keeps the mobile heading in the a11y tree. */}
          <h1 className="hidden mobile:block mobile:sr-only">
            {t(locale, "pullRequests.queueTitle")}
          </h1>
        </>
      ) : null}
      <AppPullRequestsTab
        locale={locale}
        scope={{ kind: "workspace" }}
        search={search}
        onSearch={onSearch}
        deploymentMode={boot.deploymentMode}
        planId={membership?.planId ?? null}
        canManage={canManage}
        viewScope={workspaceRef ?? undefined}
      />
    </div>
  );
}
