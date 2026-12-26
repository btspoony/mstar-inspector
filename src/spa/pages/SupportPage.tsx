import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { Button, FlowSection } from "@design-system";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { fetchJson } from "../api";
import type { SpaBoot } from "../boot";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { apiBase } from "../workspace-base";
import { parseSupportView, type SupportGrantRow, type SupportWorkspaceView } from "./data";

/**
 * The platform operator's read-only support face (platform-operator support,
 * 2026-10).
 *
 * One request, one screen: the workspace's four identity fields, each member's
 * GitHub login and role, and the active grants with their reason and expiry.
 * There is deliberately NO control on this page — every App read, credential,
 * model chain, settings write, role change, member removal and invite answers
 * 403 to a granted operator, so offering one would only render a button that
 * cannot work. The tenant sees the same grant through the undismissable
 * notice in the shell (`SupportNotice`).
 */
export function SupportPage({ boot }: { boot: SpaBoot }) {
  const locale = boot.locale;
  const base = apiBase();
  const [view, setView] = useState<SupportWorkspaceView | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setState("loading");
    void (async () => {
      try {
        const parsed = parseSupportView(await fetchJson(`${base}/api/support/workspace`));
        if (!live) return;
        setView(parsed);
        setState(parsed === null ? "error" : "ok");
      } catch {
        if (live) setState("error");
      }
    })();
    return () => {
      live = false;
    };
  }, [base, attempt]);

  if (state === "loading") return <PageSkeleton locale={locale} kind="table" />;

  const columns: DataTableColumn<SupportWorkspaceView["members"][number]>[] = [
    {
      header: t(locale, "support.tableLogin"),
      cell: (member) => (
        <span className="font-mono text-xs font-medium text-(--text-primary)">{member.github_login}</span>
      ),
    },
    {
      header: t(locale, "support.tableRole"),
      cell: (member) => (
        <span className="text-xs text-(--text-secondary)">
          {t(locale, `members.role.${member.role}`)}
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(locale, "support.heading")} description={t(locale, "support.readOnly")} />
      {state === "error" || view === null ? (
        <ErrorState locale={locale} onRetry={() => setAttempt((value) => value + 1)} />
      ) : (
        <>
          <div className="flex flex-col">
            <FlowSection title={view.workspace.name} subtitle={view.workspace.slug}>
              <dl className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <dt className="text-xs text-(--text-muted)">{t(locale, "support.workspaceId")}</dt>
                  <dd className="font-mono text-xs text-(--text-primary)">{view.workspace.id}</dd>
                </div>
                <div className="flex flex-col gap-1">
                  <dt className="text-xs text-(--text-muted)">{t(locale, "support.createdAt")}</dt>
                  <dd className="font-mono text-xs tabular-nums text-(--text-primary)">
                    {view.workspace.created_at}
                  </dd>
                </div>
              </dl>
            </FlowSection>
            {view.grants.length > 0 ? (
              <FlowSection title={t(locale, "support.grantsHeading")}>
                <ul className="flex flex-col divide-y divide-(--border-subtle)">
                  {view.grants.map((grant: SupportGrantRow) => (
                    <li
                      key={`${grant.operator_login}:${grant.expires_at}`}
                      className="py-2 font-mono text-xs leading-relaxed text-(--text-secondary) first:pt-0 last:pb-0"
                    >
                      {t(locale, "support.grantLine", {
                        login: grant.operator_login,
                        reason: grant.reason,
                        expires: grant.expires_at,
                      })}
                    </li>
                  ))}
                </ul>
              </FlowSection>
            ) : null}
          </div>
          <DataTable columns={columns} rows={view.members} rowKey={(member) => member.github_login} />
          <div>
            <Button asChild variant="ghost" size="sm">
              <a href="/dashboard/logout" className="text-(--tone-accent-fg)">
                {t(locale, "nav.logout")}
              </a>
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
