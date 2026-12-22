import { useState } from "react";
import { t } from "../../i18n";
import { PageHeader } from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@design-system";
import type { SpaBoot } from "../boot";
import { SettingsRow } from "../components/SettingsRow";
import { useActivatedTabs } from "../components/use-activated-tabs";
import { usePathname } from "../router";
import { workspaceRefOf } from "../routes";
import { workspaceMembershipForRef } from "../shell";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import { useLiveMemberships } from "../workspace-memberships";
import { WorkspacePlanUsage } from "./WorkspacePlanUsage";
import { WorkspaceNameCard } from "./SettingsPage";
import { WorkspaceDeleteCard } from "./WorkspaceDeleteCard";

type WorkspaceSettingsTab = "quota" | "configuration";

export function WorkspaceSettingsPage({ boot }: { boot: SpaBoot }) {
  const live = { ...boot, memberships: useLiveMemberships(boot) };
  const ref = workspaceRefOf(usePathname());
  const membership = workspaceMembershipForRef(live, ref);
  const isOwner = membership?.role === "owner";
  const canManage = isOwner || membership?.role === "admin";
  const [tab, setTab] = useState<WorkspaceSettingsTab>("quota");
  const isActivated = useActivatedTabs(tab);
  const policyHref = `${apiBase()}/repos/all?tab=settings`;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(boot.locale, "workspace.settingsHeading")} />
      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next === "configuration" ? "configuration" : "quota")}
        className="gap-(--spacing-4)"
      >
        <TabsList
          variant="line"
          className="group-data-[orientation=horizontal]/tabs:h-10 w-full justify-start gap-4 border-b border-border p-0"
        >
          <TabsTrigger value="quota">
            {t(boot.locale, boot.deploymentMode === "self-hosted" ? "workspace.usageHeading" : "workspace.tabPlanUsage")}
          </TabsTrigger>
          <TabsTrigger value="configuration">{t(boot.locale, "workspace.tabConfiguration")}</TabsTrigger>
        </TabsList>
        <TabsContent value="quota" forceMount>
          <WorkspacePlanUsage
            key={ref ?? ""}
            locale={boot.locale}
            deploymentMode={boot.deploymentMode}
            canManage={canManage}
            workspaceName={membership?.name}
          />
        </TabsContent>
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
