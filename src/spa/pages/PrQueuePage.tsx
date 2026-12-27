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
  const listUrl = scopedPullRequestsUrl(apiBase(), { kind: "workspace" });
  const [summary, setSummary] = useState<QueueSummary | null>(null);
  const [search, setSearch] = useState<AppDetailSearch>(() =>
    parseAppDetailSearch(window.location.search),
  );

  useEffect(() => {
    const onPop = () => setSearch(parseAppDetailSearch(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    let active = true;
    const apply = (raw: unknown) => {
      if (!active) return;
      const parsed = parsePullRequestList(raw);
      setSummary(
        parsed === null
          ? null
          : { visible: parsed.rows.length, live: countLiveReviewing(parsed.rows) },
      );
    };
    const cached = cachedApiJson<unknown>(listUrl);
    if (cached.snapshot !== null) apply(cached.snapshot);
    cached.promise.then(apply, () => {
      if (active) setSummary(null);
    });
    const onRefresh = () => {
      cachedApiJson<unknown>(listUrl, { force: true }).promise.then(apply, () => {});
    };
    window.addEventListener(PULL_REQUESTS_UPDATED_EVENT, onRefresh);
    return () => {
      active = false;
      window.removeEventListener(PULL_REQUESTS_UPDATED_EVENT, onRefresh);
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
          description={t(locale, "pullRequests.queueSubtitle", {
            workspace: workspaceName,
            count: summary?.visible ?? 0,
            live: summary?.live ?? 0,
          })}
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
