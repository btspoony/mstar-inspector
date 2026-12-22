import { useState, type ComponentProps, type SubmitEvent } from "react";
import {
  Button,
  CardContent,
  CardHeader,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  StatusBadge,
} from "@design-system";
import { t, type Locale } from "../../i18n";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { PageHeader } from "../components/PageHeader";
import { SectionCard, SectionCardTitle } from "../components/SectionCard";
import { EmptyState } from "../components/state/EmptyState";
import { PageNotice } from "../pages/PageNotice";
import {
  AdminWriteError,
  createOpsKey,
  readOpsKeys,
  revokeOpsKey,
  useLoaded,
  type OpsKeyRow,
} from "./api";
import { ConsolePath, Screen } from "./screen";

function windowStamp(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

type ShownSecret = { label: string; secret: string };

export function applyOptimisticRevoke(row: OpsKeyRow, revokedAt: string): OpsKeyRow {
  return { ...row, revokedAt };
}

export function OpsKeysPage({ locale }: { locale: Locale }) {
  const { state, reload, update } = useLoaded(readOpsKeys);
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [shown, setShown] = useState<ShownSecret | null>(null);
  const [copyError, setCopyError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pendingRevoke, setPendingRevoke] = useState<OpsKeyRow | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating || shown !== null) return;
    setRefusal(null);
    setCreating(true);
    try {
      const created = await createOpsKey(label.trim());
      setLabel("");
      setShown({ label: created.key.label, secret: created.secret });
      setCopyError(false);
      setCopied(false);
      reload();
    } catch (error) {
      reload();
      const generic = t(locale, "admin.opsKeys.createFailed");
      setRefusal(
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
      );
    } finally {
      setCreating(false);
    }
  }

  async function copySecret(secret: string) {
    try {
      await navigator.clipboard.writeText(secret);
      setCopyError(false);
      setCopied(true);
    } catch {
      setCopyError(true);
      setCopied(false);
    }
  }

  async function revoke(row: OpsKeyRow) {
    setPendingRevoke(null);
    setRefusal(null);
    setRevokingId(row.id);
    try {
      const revokedAt = await revokeOpsKey(row.id);
      update((keys) =>
        keys.map((item) => (item.id === row.id ? applyOptimisticRevoke(item, revokedAt) : item)),
      );
      reload();
    } catch (error) {
      reload();
      const generic = t(locale, "admin.opsKeys.revokeFailed");
      setRefusal(
        error instanceof AdminWriteError
          ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
          : generic,
      );
    } finally {
      setRevokingId(null);
    }
  }

  const columns: DataTableColumn<OpsKeyRow>[] = [
    {
      header: t(locale, "admin.opsKeys.labelColumn"),
      cell: (row) => <span className="text-sm font-medium">{row.label}</span>,
      meta: (row) => <code className="text-xs">{row.fingerprint}</code>,
    },
    {
      header: t(locale, "admin.opsKeys.createdByColumn"),
      cell: (row) => <code className="text-sm">{row.createdBy}</code>,
      meta: (row) => <span className="text-xs">{windowStamp(row.createdAt)}</span>,
    },
    {
      header: t(locale, "admin.opsKeys.statusColumn"),
      cell: (row) => (
        <StatusBadge tone={row.revokedAt === null ? "success" : "neutral"}>
          {t(
            locale,
            row.revokedAt === null ? "admin.opsKeys.statusActive" : "admin.opsKeys.statusRevoked",
          )}
        </StatusBadge>
      ),
      meta: (row) =>
        row.revokedAt === null ? null : (
          <span className="text-xs">{windowStamp(row.revokedAt)}</span>
        ),
    },
    {
      header: "",
      align: "right",
      cell: (row) =>
        row.revokedAt === null ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={revokingId === row.id}
            onClick={() => setPendingRevoke(row)}
          >
            {t(locale, "admin.opsKeys.revokeAction")}
          </Button>
        ) : null,
    },
  ];

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.opsKeys")}
        description={t(locale, "admin.opsKeys.description")}
        actions={<ConsolePath page="ops-keys" />}
      />
      <Screen state={state} failed={t(locale, "admin.opsKeys.loadFailed")} onRetry={reload} locale={locale}>
        {(keys) => (
          <div className="flex flex-col gap-6">
            {refusal ? <PageNotice kind="error" message={refusal} /> : null}
            {shown === null ? null : (
              <SectionCard tier="primary" data-slot="ops-key-secret">
                <CardHeader>
                  <SectionCardTitle>{shown.label}</SectionCardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <PageNotice kind="warn" message={t(locale, "admin.opsKeys.secretWarning")} />
                  {copyError ? (
                    <PageNotice kind="error" message={t(locale, "admin.opsKeys.copyFailed")} />
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    <code
                      data-slot="ops-key-secret-value"
                      className="min-w-0 flex-1 rounded-sm border border-(--border-default) bg-(--surface-raised) px-3 py-2 text-sm break-all select-all"
                    >
                      {shown.secret}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void copySecret(shown.secret)}
                    >
                      {t(
                        locale,
                        copied ? "admin.opsKeys.copiedAction" : "admin.opsKeys.copyAction",
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setShown(null);
                        setCopyError(false);
                        setCopied(false);
                      }}
                    >
                      {t(locale, "admin.opsKeys.dismissAction")}
                    </Button>
                  </div>
                </CardContent>
              </SectionCard>
            )}
            <SectionCard tier="secondary">
              <CardHeader>
                <SectionCardTitle>{t(locale, "admin.opsKeys.newKeyTitle")}</SectionCardTitle>
              </CardHeader>
              <CardContent>
                <form className="flex flex-col gap-4 sm:flex-row sm:items-end" onSubmit={(event) => void submit(event)}>
                  <label className="flex flex-1 flex-col gap-1.5 text-sm" htmlFor="ops-key-label">
                    {t(locale, "admin.opsKeys.labelLabel")}
                    <Input
                      id="ops-key-label"
                      value={label}
                      maxLength={64}
                      onChange={(event) => setLabel(event.target.value)}
                      placeholder={t(locale, "admin.opsKeys.labelPlaceholder")}
                      required
                      disabled={shown !== null}
                    />
                  </label>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={creating || shown !== null}
                    status={creating ? "loading" : undefined}
                  >
                    {t(locale, "admin.opsKeys.generateAction")}
                  </Button>
                </form>
              </CardContent>
            </SectionCard>
            <DataTable
              scrollable
              columns={columns}
              rows={keys}
              rowKey={(row) => row.id}
              rowProps={(row) => ({ "data-key-id": row.id }) as ComponentProps<"tr">}
              empty={
                <EmptyState
                  title={t(locale, "admin.opsKeys.emptyTitle")}
                  description={t(locale, "admin.opsKeys.emptyDescription")}
                />
              }
            />
          </div>
        )}
      </Screen>
      <Dialog
        open={pendingRevoke !== null}
        onOpenChange={(open) => (open ? undefined : setPendingRevoke(null))}
      >
        {pendingRevoke ? (
          <DialogContent role="alertdialog" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>
                {t(locale, "admin.opsKeys.revokeConfirmTitle", { label: pendingRevoke.label })}
              </DialogTitle>
              <DialogDescription>
                {t(locale, "admin.opsKeys.revokeConfirmDescription")}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPendingRevoke(null)}
              >
                {t(locale, "admin.opsKeys.cancelAction")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive-outline"
                disabled={revokingId !== null}
                onClick={() => {
                  const row = pendingRevoke;
                  void revoke(row);
                }}
              >
                {t(locale, "admin.opsKeys.confirmRevokeAction")}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </section>
  );
}
