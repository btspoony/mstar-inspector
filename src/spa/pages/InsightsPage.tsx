import { useEffect, useState } from "react";
import { t } from "../../i18n";
import type { SpaBoot } from "../boot";
import {
  appDetailSearchQuery,
  parseAppDetailSearch,
  type AppDetailSearch,
} from "./data";
import { AppInsightsTab } from "./AppInsightsTab";

export function InsightsPage({ boot }: { boot: SpaBoot }) {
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
    <AppInsightsTab
      locale={locale}
      scope={{ kind: "workspace" }}
      search={search}
      onSearch={onSearch}
      title={t(locale, "nav.insights")}
      subtitle={t(locale, "nav.insightsSubtitle")}
    />
  );
}
