import { useRef, useState, type SubmitEvent } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { PageNotice } from "../pages/PageNotice";
import { AdminWriteError, createCreditGrant } from "./api";

/** Credits text (up to 6 decimal places) to integer micro-Credits, or null. */
function creditsToMicros(raw: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(raw.trim());
  if (match === null) return null;
  const micros = Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  return Number.isSafeInteger(micros) && micros > 0 ? micros : null;
}

/** Standalone audited comp grant form; never reads billing history. */
export function WorkspaceCreditGrantDialog({
  locale,
  workspace,
  onClose,
  onGranted,
}: {
  locale: Locale;
  workspace: { id: string; name: string; slug: string };
  onClose: () => void;
  onGranted?: (amountMicros: number) => void;
}) {
  const [amount, setAmount] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [retryKey, setRetryKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const grantIntent = useRef<{ key: string; facts: string } | null>(null);

  async function submitGrant(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const amountMicros = creditsToMicros(amount);
    if (amountMicros === null || reason.trim() === "") {
      setNotice({ kind: "error", message: t(locale, "admin.workspaces.billingGrantInvalid") });
      return;
    }
    setBusy(true);
    setNotice(null);
    const facts = JSON.stringify([amountMicros, expiresOn, reason.trim()]);
    const intentKey =
      grantIntent.current?.facts === facts ? grantIntent.current.key : crypto.randomUUID();
    grantIntent.current = { key: intentKey, facts };
    try {
      await createCreditGrant(workspace.id, {
        amountMicros,
        ...(expiresOn === "" ? {} : { expiresAt: `${expiresOn}T23:59:59.000Z` }),
        reason: reason.trim(),
        intentKey,
      });
      grantIntent.current = null;
      onGranted?.(amountMicros);
      onClose();
    } catch (error) {
      const generic = t(locale, "admin.workspaces.billingGrantFailed");
      const detail =
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic;
      const sentenceBreak = locale === "en" && !/[.!?]$/.test(detail) ? "." : "";
      setRetryKey(intentKey);
      setNotice({
        kind: "error",
        message: `${detail}${sentenceBreak} ${t(locale, "admin.workspaces.billingGrantRetryHint", { key: intentKey })}`,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent className="sm:max-w-lg" showCloseButton={false}>
        <form className="flex flex-col gap-4" onSubmit={(event) => void submitGrant(event)}>
          <DialogHeader>
            <DialogTitle>{t(locale, "admin.workspaces.grantAction")}</DialogTitle>
            <DialogDescription>
              {t(locale, "admin.workspaces.grantDialogDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1 rounded-md border border-(--border-subtle) p-3">
            <span className="text-sm font-medium">{workspace.name}</span>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <code className="font-mono">slug: {workspace.slug}</code>
              <code className="font-mono">id: {workspace.id}</code>
            </div>
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">
              {t(locale, "admin.workspaces.billingGrantAmountLabel")}
            </span>
            <Input
              name="amountCredits"
              value={amount}
              inputMode="decimal"
              autoComplete="off"
              autoFocus
              onChange={(event) => setAmount(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">
              {t(locale, "admin.workspaces.billingGrantExpiryLabel")}
            </span>
            <Input
              name="expiresOn"
              type="date"
              value={expiresOn}
              onChange={(event) => setExpiresOn(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">
              {t(locale, "admin.workspaces.billingGrantReasonLabel")}
            </span>
            <Input
              name="reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
              {t(locale, "admin.workspaces.cancelAction")}
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {retryKey === null
                ? t(locale, "admin.workspaces.billingGrantSubmit")
                : t(locale, "admin.workspaces.billingGrantRetrySubmit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
