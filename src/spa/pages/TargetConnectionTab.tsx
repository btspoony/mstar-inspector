import { useState } from "react";
import { t, type Locale } from "../../i18n";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FlowSection,
} from "@design-system";
import { AppInstallIdentity } from "../components/AppInstallIdentity";
import { postJson } from "../api";
import { apiBase } from "../workspace-base";
import type { OpNotice } from "./PageNotice";
import { TargetTopologySummary, type TargetPolicyPayload } from "./TargetSettingsTab";

/**
 * The 仓库设置 tab: the bound App's identity (read-only) and the destructive
 * detach. Unlike the settings tab the server enforces, this tab gates the
 * danger zone client-side too — a member never sees the action, and the
 * server still re-checks on POST. Detach success is reported by the page:
 * the POST's invalidation drops the target/App caches and `onRemoved`
 * navigates back to the repository list.
 */
export function TargetConnectionTab({
  locale,
  payload,
  canManage,
  onNotice,
  onRemoved,
}: {
  locale: Locale;
  payload: TargetPolicyPayload;
  canManage: boolean;
  onNotice: (notice: OpNotice) => void;
  onRemoved: () => void;
}) {
  const { target } = payload;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const repo =
    target.repo_owner !== null && target.repo_name !== null
      ? `${target.repo_owner}/${target.repo_name}`
      : "";
  async function remove(): Promise<void> {
    setBusy(true);
    try {
      const { status } = await postJson(
        `${apiBase()}/api/targets/${encodeURIComponent(target.target_id)}/remove`,
        {},
      );
      if (status < 200 || status >= 300) {
        onNotice({ kind: "error", message: t(locale, "targets.connection.removeFailed") });
        return;
      }
      onRemoved();
    } catch {
      onNotice({ kind: "error", message: t(locale, "targets.connection.removeFailed") });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }
  return (
    <div className="flex flex-col gap-4">
      <TargetTopologySummary locale={locale} target={target} />
      <FlowSection
        title={t(locale, "targets.connection.boundApp")}
        className="rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card) p-4 first:pt-4 last:pb-4"
      >
        <AppInstallIdentity
          locale={locale}
          name={target.app_name ?? "—"}
          avatarSrc={target.app_avatar_url}
          appId={target.app_id ?? undefined}
          href={null}
        >
          {repo === "" ? null : (
            <span className="font-mono text-xs text-(--text-muted)">{repo}</span>
          )}
        </AppInstallIdentity>
      </FlowSection>
      <section
        data-slot="target-danger-zone"
        className="flex flex-wrap items-center justify-between gap-4 rounded-(--radius-container) border border-(--tone-danger-border) bg-(--surface-card) p-4"
      >
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="text-sm font-semibold text-(--tone-danger-fg)">
            {t(locale, "targets.connection.dangerTitle")}
          </h2>
          <p className="text-xs text-(--text-muted)">{t(locale, "targets.connection.dangerBody")}</p>
        </div>
        {canManage ? (
          <>
            <Button variant="destructive" disabled={busy} onClick={() => setConfirming(true)}>
              {t(locale, "targets.connection.removeAction")}
            </Button>
            <Dialog
              open={confirming}
              onOpenChange={(open) => {
                if (!busy) setConfirming(open);
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{t(locale, "targets.connection.removeTitle", { repo })}</DialogTitle>
                  <DialogDescription>{t(locale, "targets.connection.removeBody")}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <DialogClose asChild>
                    <Button variant="outline" disabled={busy}>
                      {t(locale, "common.cancel")}
                    </Button>
                  </DialogClose>
                  <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
                    {t(locale, "targets.connection.removeConfirm")}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </>
        ) : (
          <p className="text-sm text-(--text-muted)">
            {t(locale, "targets.connection.memberReadOnly")}
          </p>
        )}
      </section>
    </div>
  );
}
