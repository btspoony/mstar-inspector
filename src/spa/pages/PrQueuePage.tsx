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

export function PrQueuePage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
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
      />
    </div>
  );
}
