import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { Button } from "@design-system";
import type { SpaBoot } from "../boot";
import { PageHeader } from "../components/PageHeader";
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
  return (
    <div className="flex flex-col gap-6">
      {search.pr === "" ? (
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
      ) : null}
      {search.pr === "" && repoCount === 0 ? (
        canManage ? (
          <section
            data-slot="zero-repo-onboarding"
            className="flex flex-col gap-4 rounded-lg border border-(--border-default) bg-(--surface-card) p-6"
          >
            <div className="flex flex-col gap-1.5">
              <h2 className="text-base font-semibold text-(--text-primary)">
                {t(locale, "pullRequests.zeroRepoTitle")}
              </h2>
              <p className="text-sm text-(--text-muted)">{t(locale, "pullRequests.zeroRepoBody")}</p>
            </div>
            <ol className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {[
                { step: "01", label: t(locale, "pullRequests.zeroRepoStepApp") },
                { step: "02", label: t(locale, "pullRequests.zeroRepoStepRepos") },
                { step: "03", label: t(locale, "pullRequests.zeroRepoStepReview") },
              ].map((item) => (
                <li
                  key={item.step}
                  className="flex flex-col gap-1 rounded-md border border-(--border-subtle) bg-(--surface-inset) p-3"
                >
                  <span className="font-mono text-xs text-(--text-faint)">{item.step}</span>
                  <span className="text-sm font-medium text-(--text-primary)">{item.label}</span>
                </li>
              ))}
            </ol>
            <div>
              <Button asChild size="sm">
                <a href={reposHref} onClick={(event) => spaClick(reposHref, event)}>
                  {t(locale, "pullRequests.zeroRepoCta")}
                </a>
              </Button>
            </div>
          </section>
        ) : (
          <div
            data-slot="zero-repo-readonly-notice"
            role="status"
            className="flex flex-col gap-1 rounded-lg border border-(--border-default) bg-(--surface-card) p-4"
          >
            <span className="text-sm font-medium text-(--text-primary)">
              {t(locale, "pullRequests.zeroRepoReadonlyTitle")}
            </span>
            <p className="text-xs text-(--text-muted)">
              {t(locale, "pullRequests.zeroRepoReadonlyBody")}
            </p>
          </div>
        )
      ) : null}
      {search.pr === "" && repoCount === 0 ? null : (
        <AppPullRequestsTab
          locale={locale}
          scope={{ kind: "workspace" }}
          search={search}
          onSearch={onSearch}
          deploymentMode={boot.deploymentMode}
          planId={membership?.planId ?? null}
          canManage={canManage}
        />
      )}
    </div>
  );
}
