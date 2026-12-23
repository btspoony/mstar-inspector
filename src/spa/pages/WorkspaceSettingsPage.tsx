import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n";
import { PageHeader } from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@design-system";
import type { SpaBoot } from "../boot";
import { SettingsRow } from "../components/SettingsRow";
import { useActivatedTabs } from "../components/use-activated-tabs";
import { usePathname } from "../router";
import { matchSpaRoute, workspaceRefOf } from "../routes";
import { workspaceMembershipForRef } from "../shell";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { useLiveMemberships } from "../workspace-memberships";
import { WorkspacePlanUsage } from "./WorkspacePlanUsage";
import { WorkspaceBillingTab } from "./WorkspaceBillingTab";
import { WorkspaceNameCard } from "./SettingsPage";
import { WorkspaceDeleteCard } from "./WorkspaceDeleteCard";

export type WorkspaceSettingsTab = "plan-usage" | "billing" | "configuration";

export function parseWorkspaceSettingsTab(
  search: string,
  allowedTabs: readonly WorkspaceSettingsTab[],
): WorkspaceSettingsTab {
  const value = new URLSearchParams(search).get("tab");
  return allowedTabs.includes(value as WorkspaceSettingsTab)
    ? (value as WorkspaceSettingsTab)
    : "plan-usage";
}

function canonicalizeTabSearch(activeTab: WorkspaceSettingsTab): void {
  const params = new URLSearchParams(window.location.search);
  if (!params.has("tab") || params.get("tab") === activeTab) return;
  params.set("tab", activeTab);
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}?${params.toString()}${window.location.hash}`,
  );
}

export function WorkspaceSettingsPage({ boot }: { boot: SpaBoot }) {
  const live = { ...boot, memberships: useLiveMemberships(boot) };
  const ref = workspaceRefOf(usePathname());
  const membership = workspaceMembershipForRef(live, ref);
  const isOwner = membership?.role === "owner";
  const canManage = isOwner || membership?.role === "admin";
  const allowedTabs: readonly WorkspaceSettingsTab[] =
    boot.deploymentMode !== "self-hosted" && membership !== null && membership.planId !== "unlimited"
      ? ["plan-usage", "billing", "configuration"]
      : ["plan-usage", "configuration"];
  const allowedRef = useRef(allowedTabs);
  allowedRef.current = allowedTabs;
  const [tab, setTab] = useState<WorkspaceSettingsTab>(() =>
    parseWorkspaceSettingsTab(window.location.search, allowedTabs),
  );
  const activeTab = allowedTabs.includes(tab) ? tab : "plan-usage";
  const isActivated = useActivatedTabs(activeTab);
  const policyHref = `${apiBase()}/repos/all?tab=settings`;

  useEffect(() => {
    const onPopState = () => {
      if (matchSpaRoute(window.location.pathname)?.page !== "settings") return;
      const nextTab = parseWorkspaceSettingsTab(window.location.search, allowedRef.current);
      canonicalizeTabSearch(nextTab);
      setTab(nextTab);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Plan or membership changes can make the current tab unavailable after render.
  useEffect(() => {
    if (matchSpaRoute(window.location.pathname)?.page !== "settings") return;
    canonicalizeTabSearch(activeTab);
  });

  function selectTab(next: string): void {
    if (!allowedTabs.includes(next as WorkspaceSettingsTab)) return;
    const nextTab = next as WorkspaceSettingsTab;
    const params = new URLSearchParams(window.location.search);
    params.set("tab", nextTab);
    const query = params.toString();
    const nextSearch = query === "" ? "" : `?${query}`;
    if (nextSearch !== window.location.search) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${nextSearch}${window.location.hash}`,
      );
    }
    setTab(nextTab);
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(boot.locale, "workspace.settingsHeading")} />
      <Tabs value={activeTab} onValueChange={selectTab} className="gap-(--spacing-4)">
        <TabsList
          variant="line"
          className="group-data-[orientation=horizontal]/tabs:h-10 w-full justify-start gap-4 border-b border-border p-0"
        >
          <TabsTrigger value="plan-usage">
            {t(boot.locale, boot.deploymentMode === "self-hosted" ? "workspace.usageHeading" : "workspace.tabPlanUsage")}
          </TabsTrigger>
          {allowedTabs.includes("billing") ? (
            <TabsTrigger value="billing">{t(boot.locale, "workspace.tabBilling")}</TabsTrigger>
          ) : null}
          <TabsTrigger value="configuration">{t(boot.locale, "workspace.tabConfiguration")}</TabsTrigger>
        </TabsList>
        <TabsContent value="plan-usage" forceMount>
          {isActivated("plan-usage") ? (
            <WorkspacePlanUsage
              key={ref ?? ""}
              locale={boot.locale}
              deploymentMode={boot.deploymentMode}
              planId={membership?.planId ?? null}
              canManage={canManage}
              workspaceName={membership?.name}
              workspaceRef={ref}
            />
          ) : null}
        </TabsContent>
        {allowedTabs.includes("billing") ? (
          <TabsContent value="billing" forceMount>
            {isActivated("billing") ? (
              <WorkspaceBillingTab
                key={ref ?? ""}
                locale={boot.locale}
                deploymentMode={boot.deploymentMode}
                planId={membership?.planId ?? null}
              />
            ) : null}
          </TabsContent>
        ) : null}
        <TabsContent value="configuration" forceMount>
          {isActivated("configuration") ? (
            <div key={ref ?? ""} data-slot="workspace-configuration" className="flex flex-col gap-(--spacing-4)">
              {canManage ? (
                <>
                  <section
                    data-slot="workspace-configuration-rows"
                    className="flex flex-col overflow-hidden rounded-md border border-(--border-default) bg-(--surface-card)"
                  >
                    {isOwner ? <WorkspaceNameCard locale={boot.locale} storedName={membership.name} /> : null}
                    <SettingsRow
                      locale={boot.locale}
                      id="workspace-default-policy"
                      title={t(boot.locale, "workspace.defaultPolicyHeading")}
                      description={t(boot.locale, "workspace.defaultPolicyDescription")}
                      value={t(boot.locale, "targets.allRepositories")}
                      action={
                        <a
                          href={policyHref}
                          onClick={(event) => spaClick(policyHref, event)}
                          className="text-sm font-medium text-(--tone-accent-fg) hover:underline"
                        >
                          {t(boot.locale, "workspace.defaultPolicyLink")}
                        </a>
                      }
                    />
                  </section>
                  {isOwner ? (
                    <section
                      data-slot="workspace-danger-zone"
                      aria-label={t(boot.locale, "workspace.deleteHeading")}
                      className="rounded-md border border-(--tone-danger-border) bg-(--surface-card) px-4 py-4 md:px-6"
                    >
                      <WorkspaceDeleteCard
                        locale={boot.locale}
                        role={membership.role}
                        workspaceName={membership.name}
                      />
                    </section>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {t(boot.locale, "workspace.deleteOwnerOnly")}
                    </p>
                  )}
                </>
              ) : (
                <p className="text-sm text-muted-foreground">{t(boot.locale, "workspace.settingsOwnerOnly")}</p>
              )}
            </div>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}
