import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { SpaBoot } from "./boot";

const WorkspaceMembershipsContext = createContext<{
  memberships: SpaBoot["memberships"];
  rename: (ref: string | null, name: string) => void;
} | null>(null);

export function WorkspaceMembershipsProvider({ boot, children }: { boot: SpaBoot; children: ReactNode }) {
  const [memberships, setMemberships] = useState(boot.memberships);
  const value = useMemo(
    () => ({
      memberships,
      rename: (ref: string | null, name: string) =>
        setMemberships((prev) => prev?.map((m) => (ref === m.id || ref === m.slug ? { ...m, name } : m))),
    }),
    [memberships],
  );
  return <WorkspaceMembershipsContext.Provider value={value}>{children}</WorkspaceMembershipsContext.Provider>;
}

/**
 * The live list. Without the provider (a page rendered on its own — tests,
 * static renders) the boot's own snapshot is the same value the provider
 * starts from.
 */
export function useLiveMemberships(boot?: SpaBoot): SpaBoot["memberships"] {
  return useContext(WorkspaceMembershipsContext)?.memberships ?? boot?.memberships;
}

/** Patch one workspace's `name`; a no-op without the provider. */
export function useRenameMembership(): (ref: string | null, name: string) => void {
  return useContext(WorkspaceMembershipsContext)?.rename ?? noopRename;
}

/**
 * The membership a page acts for: the PATH's ref when it resolves, else the
 * boot's addressed workspace. Undefined when neither resolves — the page may
 * not borrow another workspace's plan for its own request, so every
 * plan-derived control fails closed (no lock, no selector). The server stays
 * authoritative for the addressed request's plan.
 */
export function effectiveMembership(
  boot: SpaBoot,
  addressedRef: string | null,
): NonNullable<SpaBoot["memberships"]>[number] | undefined {
  const rows = boot.memberships ?? [];
  const byRef = (ref: string | null | undefined) =>
    ref == null ? undefined : rows.find((m) => m.id === ref || m.slug === ref);
  return byRef(addressedRef) ?? byRef(boot.workspaceRef);
}

function noopRename(): void {}
