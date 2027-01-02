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
  Input,
} from "@design-system";
import { postForm } from "../api";
import { setFlash } from "../flash";
import { apiBase } from "../workspace-base";
import type { WorkspaceRole } from "./data";
import { NoticeRegion, PageNotice, type NoticeKind, type OpNotice } from "./PageNotice";

/** The delete route's answer: status plus the `error` code its JSON body names. */
type DeleteOutcome = { status: number; error: string | null };

/**
 * What a refused delete must say and do next — the ONE owner of the refusal
 * policy, so the card holds no status of its own.
 *
 * 404: the workspace no longer resolves for this viewer (deleted elsewhere, or
 * the membership is gone) — the page is dead, so it leaves for the dashboard
 * carrying the "unavailable" flash. 403: this viewer is no longer the owner,
 * which is authoritative — the entry retires instead of offering a retry that
 * can only fail. 409 `official_workspace`: the platform's designated workspace
 * holds the shared App, so the refusal is permanent — no retry wording, but the
 * entry stays for a later attempt once the designation moves. Everything else
 * keeps the generic retry copy and the page untouched.
 */
type DeleteRefusal =
  | { next: "leave" }
  | { next: "retire"; kind: NoticeKind; key: "workspace.deleteNotOwner" }
  | {
      next: "stay";
      kind: NoticeKind;
      key: "workspace.deleteOfficial" | "workspace.deleteFailed";
    };

export function deleteRefusal({ status, error }: DeleteOutcome): DeleteRefusal {
  if (status === 404) return { next: "leave" };
  if (status === 403) return { next: "retire", kind: "warn", key: "workspace.deleteNotOwner" };
  if (status === 409 && error === "official_workspace") {
    return { next: "stay", kind: "warn", key: "workspace.deleteOfficial" };
  }
  return { next: "stay", kind: "error", key: "workspace.deleteFailed" };
}

/**
 * The owner's delete write: the one soft-delete route. A success lands on the
 * dashboard root — this workspace's own paths answer 404 afterwards — and
 * flashes the outcome once for the landing shell.
 */
export async function deleteWorkspace(base: string): Promise<DeleteOutcome> {
  const { status, body } = await postForm(`${base}/api/workspace/delete`, {});
  if (status < 400) {
    setFlash("workspaceDeleted");
    window.location.assign("/dashboard");
    return { status, error: null };
  }
  let error: string | null = null;
  try {
    const parsed: unknown = JSON.parse(body);
    const named = (parsed as { error?: unknown } | null)?.error;
    if (typeof named === "string") error = named;
  } catch {
    // A non-JSON refusal body is not a named reason; the status decides the copy.
  }
  return { status, error };
}

/**
 * The owner-only deletion card. The route refuses non-owners independently;
 * this card is the single entry, held here because deletion is workspace
 * lifecycle rather than membership. Soft delete is not reversible in the UI,
 * so the dialog only enables its destructive button once the workspace's name
 * is typed exactly.
 */
export function WorkspaceDeleteCard({
  locale,
  role,
  workspaceName,
}: {
  locale: Locale;
  role: WorkspaceRole | null;
  workspaceName: string;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<OpNotice | null>(null);
  // The refusal that ended this entry's life (`retire`): an authoritative 403
  // means this viewer is no longer the owner, so the destructive control goes
  // away until a fresh mount resolves the role again. Retrying could only fail.
  const [refusal, setRefusal] = useState<Extract<DeleteRefusal, { next: "retire" }> | null>(null);
  if (role !== "owner") return null;
  if (refusal !== null) {
    return (
      <div data-slot="workspace-delete-row" className="px-5 py-3.5 max-sm:px-3.5 max-sm:py-3">
        <PageNotice kind={refusal.kind} message={t(locale, refusal.key)} />
      </div>
    );
  }

  const confirmed = typed.trim() === workspaceName.trim();

  async function onConfirm(): Promise<void> {
    if (busy || !confirmed) return;
    setBusy(true);
    try {
      const outcome = await deleteWorkspace(apiBase());
      if (outcome.status < 400) return;
      setOpen(false);
      const next = deleteRefusal(outcome);
      if (next.next === "leave") {
        setFlash("workspaceUnavailable");
        window.location.assign("/dashboard");
        return;
      }
      if (next.next === "retire") {
        setRefusal(next);
        return;
      }
      setNotice({ kind: next.kind, message: t(locale, next.key) });
    } catch {
      setOpen(false);
      setNotice({ kind: "error", message: t(locale, "workspace.deleteFailed") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-slot="workspace-delete-row"
      className="grid grid-cols-1 items-start gap-3 px-5 py-3.5 max-sm:px-3.5 max-sm:py-3 md:grid-cols-[minmax(165px,230px)_minmax(0,1fr)_auto] md:gap-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="text-sm font-medium text-(--tone-danger-fg)">
          {t(locale, "workspace.deleteHeading")}
        </h3>
        <p className="text-xs leading-relaxed text-(--text-muted)">
          {t(locale, "workspace.deleteDescription")}
        </p>
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <NoticeRegion notice={notice} />
      </div>
      <div className="flex flex-wrap items-center gap-2 md:justify-end">
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="w-fit"
          disabled={busy}
          onClick={() => {
            setTyped("");
            setNotice(null);
            setOpen(true);
          }}
        >
          {t(locale, "workspace.deleteButton")}
        </Button>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !busy) setOpen(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(locale, "workspace.deleteDialogTitle")}</DialogTitle>
            <DialogDescription>{t(locale, "workspace.deleteDialogBody")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium" htmlFor="workspace-delete-confirm">
              {t(locale, "workspace.deleteNameLabel", { name: workspaceName })}
            </label>
            <Input
              id="workspace-delete-confirm"
              className="w-64"
              autoComplete="off"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={t(locale, "workspace.deleteNamePlaceholder")}
            />
            {typed.trim().length > 0 && !confirmed ? (
              <p className="text-sm text-muted-foreground">{t(locale, "workspace.deleteNameMismatch")}</p>
            ) : null}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" className="orbit-capsule mobile:min-h-11" disabled={busy}>
                {t(locale, "common.cancel")}
              </Button>
            </DialogClose>
            <Button variant="destructive" disabled={busy || !confirmed} onClick={() => void onConfirm()}>
              {t(locale, "workspace.deleteButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
