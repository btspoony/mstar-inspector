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
import type { TargetPolicyPayload } from "./TargetSettingsTab";

/**
 * The 仓库管理 tab: the bound App's identity (read-only) and the destructive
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
    <div className="flex flex-col">
      <FlowSection title={t(locale, "targets.connection.boundApp")}>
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
      <FlowSection title={t(locale, "targets.connection.dangerTitle")}>
        <p className="text-sm text-(--text-muted)">{t(locale, "targets.connection.dangerBody")}</p>
        {canManage ? (
          <>
            <div>
              <Button variant="destructive" disabled={busy} onClick={() => setConfirming(true)}>
                {t(locale, "targets.connection.removeAction")}
              </Button>
            </div>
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
      </FlowSection>
    </div>
  );
}
