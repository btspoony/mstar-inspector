import { useEffect, useState } from "react";
import { t } from "../../i18n";
import type { SpaBoot } from "../boot";
import { PageHeader } from "../components/PageHeader";
import {
  appDetailSearchQuery,
  parseAppDetailSearch,
  type AppDetailSearch,
} from "./data";
import { AppPullRequestsTab } from "./AppPullRequestsTab";
import { usePathname } from "../router";
import { workspaceRefOf } from "../routes";
import { LOCATION_UPDATED_EVENT, workspaceMembershipForRef } from "../shell";
import { useLiveMemberships } from "../workspace-memberships";

export function PrQueuePage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const pathname = usePathname();
  const memberships = useLiveMemberships(boot);
  const membership = workspaceMembershipForRef(
    { ...boot, memberships },
    workspaceRefOf(pathname) ?? boot.workspaceRef ?? null,
  );
  const [search, setSearch] = useState<AppDetailSearch>(() =>
    parseAppDetailSearch(window.location.search),
  );

  useEffect(() => {
    const onPop = () => setSearch(parseAppDetailSearch(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function onSearch(next: AppDetailSearch): void {
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${appDetailSearchQuery(next)}`,
    );
    window.dispatchEvent(new window.Event(LOCATION_UPDATED_EVENT));
    setSearch(next);
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(locale, "pullRequests.queueTitle")} />
      <AppPullRequestsTab
        locale={locale}
        scope={{ kind: "workspace" }}
        search={search}
        onSearch={onSearch}
        deploymentMode={boot.deploymentMode}
        planId={membership?.planId ?? null}
        canManage={membership?.role === "owner" || membership?.role === "admin"}
      />
    </div>
  );
}
