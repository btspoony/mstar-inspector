import { useEffect, useState } from "react";
import { t } from "../../i18n";
import type { SpaBoot } from "../boot";
import { PageHeader } from "../components/PageHeader";
import {
  appDetailSearchQuery,
  parseAppDetailSearch,
  parsePullRequestList,
  scopedPullRequestsUrl,
  type AppDetailSearch,
} from "./data";
import { AppPullRequestsTab } from "./AppPullRequestsTab";
import { usePathname } from "../router";
import { workspaceRefOf } from "../routes";
import { cachedApiJson } from "../query-cache";
import { apiBase } from "../workspace-base";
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
  const listUrl = scopedPullRequestsUrl(apiBase(pathname), { kind: "workspace" });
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
      <AppPullRequestsTab
        locale={locale}
        scope={{ kind: "workspace" }}
        search={search}
        onSearch={onSearch}
        deploymentMode={boot.deploymentMode}
        planId={membership?.planId ?? null}
        canManage={canManage}
      />
    </div>
  );
}
