import type { DictionaryKey } from "./t";

export type NavGroupId = "review" | "configure";
export type NavItem = { labelKey: DictionaryKey; href: string; group: NavGroupId };

export const NAV_ITEMS: NavItem[] = [
  { labelKey: "nav.prs", href: "/dashboard/prs", group: "review" },
  { labelKey: "nav.insights", href: "/dashboard/insights", group: "review" },
  { labelKey: "nav.targets", href: "/dashboard/repos", group: "configure" },
  { labelKey: "nav.bots", href: "/dashboard/bots", group: "configure" },
  { labelKey: "nav.apps", href: "/dashboard/apps", group: "configure" },
  { labelKey: "nav.settings", href: "/dashboard/settings", group: "configure" },
];

export const NAV_GROUPS: ReadonlyArray<{ id: NavGroupId; labelKey: DictionaryKey }> = [
  { id: "review", labelKey: "nav.groupReview" },
  { id: "configure", labelKey: "nav.groupConfigure" },
];
