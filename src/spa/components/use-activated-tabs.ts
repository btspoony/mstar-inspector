import { useCallback, useState } from "react";

/**
 * Which tabs have ever been active, for keep-alive tab shells.
 *
 * A tab mounts only once it is first selected — so opening a page never runs a
 * hidden tab's reads — and stays mounted on later switches. The active tab is
 * recorded during render (not in an effect) so the frame that selects a tab
 * already contains its content.
 */
export function useActivatedTabs(activeTab: string): (tab: string) => boolean {
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([activeTab]));
  if (!visited.has(activeTab)) setVisited(new Set([...visited, activeTab]));
  return useCallback((tab: string) => visited.has(tab), [visited]);
}
