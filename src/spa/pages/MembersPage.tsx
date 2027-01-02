import { useCallback, useEffect, useRef, useState, type ReactNode, type SubmitEvent } from "react";
import { MoreHorizontal } from "lucide-react";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  StatusBadge,
} from "@design-system";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { fetchJson, postForm } from "../api";
import type { SpaBoot } from "../boot";
import { EmptyState } from "../components/state/EmptyState";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { formatRelativeTime } from "../relative-time";
import { apiBase } from "../workspace-base";
import { usePathname } from "../router";
import { effectiveMembership } from "../workspace-memberships";
import {
  canInviteMembers,
  inviteLoginNoticeKey,
  parseInvites,
  parseMembers,
  type InviteRow,
  type MemberRow,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "./data";
import { PageNotice, type NoticeKind } from "./PageNotice";

type PendingAction =
  | { kind: "role"; member: MemberRow; nextRole: "admin" | "member" }
  | { kind: "remove"; member: MemberRow }
  | { kind: "revoke"; invite: InviteRow };


/** The page's loaded state; null when the member list itself did not parse. */
type MembersPageData = {
  members: MemberRow[];
  role: WorkspaceRole;
  invites: InviteRow[];
  workspace: WorkspaceSummary;
};

/**
 * The one read path. Both requests hang off `base`, so a plain member costs ONE
 * request and never asks for a list the server would 403.
 *
 * A role already known from the boot memberships lets the pending list be read
 * alongside the member list instead of behind it; the server's own role stays
 * authoritative for what is returned. With no known role the invites read waits
 * for the member list, which is also the only safe order for a member.
 */
export async function loadMembersPage(
  base: string,
  knownRole: WorkspaceRole | null = null,
): Promise<MembersPageData | null> {
  const invitesUrl = `${base}/api/members/invites`;
  const membersRead = fetchJson(`${base}/api/members`);
  // The speculative read carries its own rejection handler from the start, so a
  // failure that lands before the member list never becomes an unhandled
  // rejection; the awaited result still propagates it when the role needs it.
  const settled = (request: Promise<unknown>) =>
    request.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  const parallelInvites = canInviteMembers(knownRole) ? settled(fetchJson(invitesUrl)) : null;
  const payload = parseMembers(await membersRead);
  if (!payload || !canInviteMembers(payload.viewer.role)) {
    if (!payload) return null;
    return { members: payload.members, role: payload.viewer.role, invites: [], workspace: payload.workspace };
  }
  const invitesRead = await (parallelInvites ?? settled(fetchJson(invitesUrl)));
  if (!invitesRead.ok) throw invitesRead.error;
  const invites = parseInvites(invitesRead.value) ?? [];
  return {
    members: payload.members,
    role: payload.viewer.role,
    invites,
    workspace: payload.workspace,
  };
}

/**
 * How an invite POST refusal reads to the actor. `409 invite.pending_exists`
 * is the one refusal that is not an error: the invite is already pending, so
 * the notice warns instead of asking for a retry. A target the list already
 * showed as a member is the same class.
 */
export function inviteFailureNotice(
  status: number,
  body: string,
  existed: boolean,
): { kind: NoticeKind; key: "notice.warn.invitePending" | "notice.warn.alreadyMember" | "notice.error.inviteFailed" } {
  const duplicate = status === 409 && body.includes("invite.pending_exists");
  if (duplicate) return { kind: "warn", key: "notice.warn.invitePending" };
  if (existed) return { kind: "warn", key: "notice.warn.alreadyMember" };
  return { kind: "error", key: "notice.error.inviteFailed" };
}

/**
 * Whether the pending-invitation section renders: manager-only AND non-empty,
 * so a plain member — who never loads the list — shows no empty heading either.
 */
export function showsPendingInvites(role: WorkspaceRole | null, invites: readonly InviteRow[]): boolean {
  return canInviteMembers(role) && invites.length > 0;
}

/** The four member writes the page issues, before the URL is resolved. */
type MemberWrite =
  | { kind: "invite"; login: string; role: "admin" | "member" }
  | { kind: "revoke"; inviteId: string }
  | { kind: "role"; userId: string; nextRole: "admin" | "member" }
  | { kind: "remove"; userId: string };

/**
 * The one write path: every member mutation POSTs under `base`, so no write
 * can reach the retired deployment-level paths (`/dashboard/api/members`,
 * `/dashboard/members/…`) that the workspace-only route family dropped.
 */
export function postMemberWrite(
  base: string,
  write: MemberWrite,
): Promise<{ status: number; body: string }> {
  switch (write.kind) {
    case "invite":
      return postForm(`${base}/api/members/invites`, { login: write.login, role: write.role });
    case "revoke":
      return postForm(`${base}/api/members/invites/${write.inviteId}/revoke`, {});
    case "role":
      return postForm(`${base}/members/role`, { userId: write.userId, role: write.nextRole });
    case "remove":
      return postForm(`${base}/members/remove`, { userId: write.userId });
  }
}

const SEAT_CHIP =
  "inline-flex items-center rounded-(--radius-pill) border border-(--tone-neutral-border) bg-transparent px-2.5 py-0.5 font-mono text-xs tabular-nums text-(--text-secondary) whitespace-nowrap";

/**
 * Compact accepted-member chip beside the page title. The seat ratio renders
 * only when SaaS reports a finite positive member limit; self-hosted and
 * unlimited or invalid limits read as the count alone. Split out of the
 * stateful page so each state is assertable under static render.
 */
export function SeatChip({
  locale,
  memberCount,
  memberLimit,
  deploymentMode,
}: {
  locale: Locale;
  memberCount: number;
  memberLimit: number | null;
  deploymentMode: SpaBoot["deploymentMode"];
}) {
  const label =
    deploymentMode === "saas" &&
    memberLimit !== null &&
    Number.isInteger(memberLimit) &&
    memberLimit > 0
      ? t(locale, "members.memberSeats", { count: memberCount, limit: memberLimit })
      : String(memberCount);
  return (
    <span data-slot="seat-chip" className={SEAT_CHIP}>
      {label}
    </span>
  );
}

/**
 * The member list — one group card of list rows: identity (login, the viewer's
 * own row marked), the role pill, the join time with its absolute stamp as the
 * tooltip, and the row's actions menu. Split out of the stateful page so a real
 * row is assertable under static render (the `AppsView` precedent; the page's
 * own state lives in `useState`, so it renders as the skeleton under SSR).
 */
export function MembersList({
  locale,
  members,
  viewerLogin,
  memberRole,
  canInvite,
  onAction,
  seatChip,
  inviteAction,
}: {
  locale: Locale;
  members: MemberRow[];
  viewerLogin: string | null;
  memberRole: WorkspaceRole | null;
  canInvite: boolean;
  onAction: (action: PendingAction) => void;
  seatChip?: ReactNode;
  inviteAction?: ReactNode;
}) {
  const ownerCount = members.filter((m) => m.role === "owner").length;
  const columns: DataTableColumn<MemberRow>[] = [
    {
      header: t(locale, "members.membersLabel"),
      cell: (member) => {
        const isViewer =
          viewerLogin !== null && member.github_login.toLowerCase() === viewerLogin.toLowerCase();
        return (
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-medium text-(--text-primary)">
              {member.github_login}
            </span>
            {isViewer ? (
              <span className="text-xs text-(--text-muted)">({t(locale, "members.you")})</span>
            ) : null}
          </span>
        );
      },
    },
    {
      header: t(locale, "members.roleLabel"),
      cell: (member) => (
        <StatusBadge tone={member.role === "owner" ? "accent" : "neutral"} strength="quiet">
          {t(locale, `members.role.${member.role}`)}
        </StatusBadge>
      ),
    },
    {
      header: t(locale, "members.tableJoined"),
      align: "right",
      cell: (member) => (
        <span className="font-mono text-xs tabular-nums" title={member.created_at}>
          {formatRelativeTime(member.created_at, locale)}
        </span>
      ),
    },
    {
      header: t(locale, "members.tableActions"),
      align: "right",
      cell: (member) => {
        const isViewer =
          viewerLogin !== null && member.github_login.toLowerCase() === viewerLogin.toLowerCase();
        const soleOwner = member.role === "owner" && ownerCount === 1;
        const roleBlocked = memberRole !== "owner";
        const protectedMember = soleOwner || (memberRole === "admin" && member.role !== "member");
        const nextRole: "admin" | "member" = member.role === "member" ? "admin" : "member";
        if (!canInvite || isViewer) return null;
        return (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="orbit-capsule mobile:min-w-11 mobile:min-h-11"
                aria-label={t(locale, "members.actionsMenuLabel", { login: member.github_login })}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={protectedMember || roleBlocked}
                onSelect={() => onAction({ kind: "role", member, nextRole })}
              >
                {t(locale, member.role === "member" ? "members.makeAdmin" : "members.makeMember")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={protectedMember}
                onSelect={() => onAction({ kind: "remove", member })}
              >
                {t(locale, "members.remove")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        );
      },
    },
  ];

  return (
    <SettingsCard
      title={t(locale, "members.membersLabel")}
      badge={seatChip}
      action={inviteAction}
      flush
    >
      <DataTable
        bare
        scrollable
        columns={columns}
        rows={members}
        rowKey={(member) => member.id}
        empty={<EmptyState title={t(locale, "members.emptyTitle")} />}
      />
    </SettingsCard>
  );
}

export function MembersPage({ boot, embedded = false }: { boot: SpaBoot; embedded?: boolean }) {
  const locale = boot.locale;
  const pathname = usePathname();
  const base = apiBase(pathname);
  const addressedRef = base === "/dashboard" ? null : base.slice("/dashboard/".length);
  const knownRole = effectiveMembership(boot, addressedRef)?.role ?? null;
  const [members, setMembers] = useState<MemberRow[] | null>(null);
  const [memberRole, setMemberRole] = useState<WorkspaceRole | null>(null);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [notice, setNotice] = useState<{ kind: NoticeKind; message: string } | null>(null);
  const [inviteLogin, setInviteLogin] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member">("member");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteError, setInviteError] = useState<{ kind: NoticeKind; message: string } | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const loadSeq = useRef(0);

  const roleLabel = (role: WorkspaceRole): string => t(locale, `members.role.${role}`);

  const load = useCallback(
    async ({ background = false }: { background?: boolean } = {}): Promise<boolean> => {
      const seq = ++loadSeq.current;
      if (!background) setState("loading");
      try {
        const payload = await loadMembersPage(base, knownRole);
        if (seq !== loadSeq.current) return false;
        if (!payload) {
          if (background) setNotice({ kind: "error", message: t(locale, "common.loadFailed") });
          else setState("error");
          return false;
        }
        setMembers(payload.members);
        setMemberRole(payload.role);
        setInvites(payload.invites);
        setWorkspace(payload.workspace);
        setState("ok");
        return true;
      } catch {
        if (seq !== loadSeq.current) return false;
        if (background) setNotice({ kind: "error", message: t(locale, "common.loadFailed") });
        else setState("error");
        return false;
      }
    },
    [base, locale, knownRole],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const canInvite = canInviteMembers(memberRole);

  async function onInvite(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const key = inviteLoginNoticeKey(inviteLogin);
    if (key) {
      setInviteError({ kind: "error", message: t(locale, key, { login: inviteLogin }) });
      return;
    }
    const trimmed = inviteLogin.trim();
    const existed = members?.some((m) => m.github_login.toLowerCase() === trimmed.toLowerCase()) ?? false;
    setBusy(true);
    setInviteError(null);
    try {
      const { status, body } = await postMemberWrite(base, { kind: "invite", login: trimmed, role: inviteRole });
      if (status >= 400) {
        const failure = inviteFailureNotice(status, body, existed);
        setInviteError({ kind: failure.kind, message: t(locale, failure.key, { login: trimmed }) });
        return;
      }
      await load({ background: true });
      setNotice({
        kind: existed ? "warn" : "success",
        message: t(locale, existed ? "notice.warn.alreadyMember" : "notice.success.invited", { login: trimmed }),
      });
      setInviteLogin("");
      setInviteOpen(false);
      setInviteError(null);
    } catch {
      setInviteError({ kind: "error", message: t(locale, "notice.error.inviteFailed", { login: trimmed }) });
    } finally {
      setBusy(false);
    }
  }

  async function onConfirmAction(): Promise<void> {
    if (!pending || busy) return;
    const action = pending;
    setBusy(true);
    try {
      if (action.kind === "revoke") {
        const { invite } = action;
        const { status } = await postMemberWrite(base, { kind: "revoke", inviteId: invite.id });
        setNotice(
          status >= 400
            ? { kind: "error", message: t(locale, "notice.error.revokeFailed", { login: invite.github_login }) }
            : { kind: "success", message: t(locale, "notice.success.revoked", { login: invite.github_login }) },
        );
      } else if (action.kind === "role") {
        const { member, nextRole } = action;
        const { status } = await postMemberWrite(base, {
          kind: "role",
          userId: member.id,
          nextRole,
        });
        setNotice(
          status >= 400
            ? { kind: "error", message: t(locale, "notice.error.roleChangeFailed", { login: member.github_login }) }
            : {
                kind: "success",
                message: t(locale, "notice.success.roleChanged", { login: member.github_login, role: roleLabel(nextRole) }),
              },
        );
      } else {
        const { member } = action;
        const { status } = await postMemberWrite(base, { kind: "remove", userId: member.id });
        setNotice(
          status >= 400
            ? { kind: "error", message: t(locale, "notice.error.removeFailed", { login: member.github_login }) }
            : { kind: "success", message: t(locale, "notice.success.removedMember", { login: member.github_login }) },
        );
      }
      await load({ background: true });
    } catch {
      setNotice({
        kind: "error",
        message: t(
          locale,
          action.kind === "revoke"
            ? "notice.error.revokeFailed"
            : action.kind === "role"
              ? "notice.error.roleChangeFailed"
              : "notice.error.removeFailed",
          { login: action.kind === "revoke" ? action.invite.github_login : action.member.github_login },
        ),
      });
    } finally {
      setBusy(false);
      setPending(null);
    }
  }

  const inviteColumns: DataTableColumn<InviteRow>[] = [
    {
      header: t(locale, "members.tableLogin"),
      cell: (invite) => (
        <span className="font-mono text-xs font-medium text-(--text-primary)">{invite.github_login}</span>
      ),
    },
    {
      header: t(locale, "members.roleLabel"),
      cell: (invite) => (
        <span className="text-xs text-(--text-secondary)">{roleLabel(invite.role)}</span>
      ),
    },
    {
      header: t(locale, "members.tableExpires"),
      align: "right",
      cell: (invite) => (
        <span className="font-mono text-xs text-(--text-muted) tabular-nums" title={invite.expires_at}>
          {formatRelativeTime(invite.expires_at, locale)}
        </span>
      ),
    },
    {
      header: t(locale, "members.tableActions"),
      align: "right",
      cell: (invite) => (
        <Button
          variant="destructive"
          size="sm"
          className="mobile:min-h-11"
          disabled={busy}
          onClick={() => setPending({ kind: "revoke", invite })}
        >
          {t(locale, "members.revoke")}
        </Button>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-(--spacing-4)">
      {embedded ? null : (
        <PageHeader
          title={t(locale, "members.heading")}
          description={t(locale, "members.visibleToMembers")}
        />
      )}
      {notice ? <PageNotice kind={notice.kind} message={notice.message} /> : null}
      {/* The header is the page's first paint: loading swaps only the body. */}
      {state === "loading" ? <PageSkeleton locale={locale} kind="table" /> : null}
      {state === "error" ? <ErrorState locale={locale} onRetry={() => void load()} /> : null}
      {state === "ok" && members && workspace ? (
        <>
          <MembersList
            locale={locale}
            members={members}
            viewerLogin={boot.login}
            memberRole={memberRole}
            canInvite={canInvite}
            onAction={setPending}
            seatChip={
              <SeatChip
                locale={locale}
                memberCount={members.length}
                memberLimit={workspace.memberLimit}
                deploymentMode={boot.deploymentMode}
              />
            }
            inviteAction={
              canInvite ? (
                <Button
                  type="button"
                  size="sm"
                  className="orbit-capsule mobile:min-h-11"
                  data-slot="members-invite-trigger"
                  onClick={() => {
                    setInviteError(null);
                    setInviteOpen(true);
                  }}
                >
                  {t(locale, "members.inviteButton")}
                </Button>
              ) : undefined
            }
          />
          {showsPendingInvites(memberRole, invites) ? (
            <SettingsCard
              title={t(locale, "members.pendingHeading")}
              badge={
                <span className="inline-flex items-center rounded-(--radius-pill) border border-(--border-default) bg-(--surface-inset) px-2 py-0.5 font-mono text-xs tabular-nums text-(--text-secondary)">
                  {invites.length}
                </span>
              }
              flush
            >
              <DataTable
                bare
                scrollable
                columns={inviteColumns}
                rows={invites}
                rowKey={(invite) => invite.id}
              />
            </SettingsCard>
          ) : null}
        </>
      ) : null}
      <Dialog
        open={inviteOpen}
        onOpenChange={(open) => {
          if (!busy) {
            setInviteOpen(open);
            if (!open) setInviteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(locale, "members.inviteButton")}</DialogTitle>
            <DialogDescription>{t(locale, "members.visibleToMembers")}</DialogDescription>
          </DialogHeader>
          <form className="flex flex-col gap-4" onSubmit={(event) => void onInvite(event)}>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-(--text-secondary)" htmlFor="member-invite-login">
                  {t(locale, "members.inviteLabel")}
                </label>
                <Input
                  id="member-invite-login"
                  className="w-64 max-w-full bg-(--surface-recessed)"
                  autoComplete="off"
                  value={inviteLogin}
                  onChange={(event) => setInviteLogin(event.target.value)}
                  placeholder={t(locale, "members.invitePlaceholder")}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-(--text-secondary)" id="member-invite-role-label">
                  {t(locale, "members.roleLabel")}
                </span>
                <Select
                  value={inviteRole}
                  onValueChange={(value) => setInviteRole(value as "admin" | "member")}
                >
                  <SelectTrigger className="w-32" aria-labelledby="member-invite-role-label">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="member">{t(locale, "members.role.member")}</SelectItem>
                    <SelectItem value="admin">{t(locale, "members.role.admin")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {inviteError ? <PageNotice kind={inviteError.kind} message={inviteError.message} /> : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline" className="orbit-capsule mobile:min-h-11" disabled={busy}>
                  {t(locale, "common.cancel")}
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy}>
                {t(locale, "members.inviteButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
      >
        <DialogContent>
          {pending ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {t(
                    locale,
                    pending.kind === "role"
                      ? "members.confirmRoleTitle"
                      : pending.kind === "remove"
                        ? "members.confirmRemoveTitle"
                        : "members.confirmRevokeTitle",
                    {
                      login:
                        pending.kind === "revoke" ? pending.invite.github_login : pending.member.github_login,
                    },
                  )}
                </DialogTitle>
                <DialogDescription>
                  {pending.kind === "role"
                    ? t(locale, "members.confirmRoleBody", {
                        login: pending.member.github_login,
                        role: roleLabel(pending.nextRole),
                      })
                    : pending.kind === "remove"
                      ? t(locale, "members.confirmRemoveBody", { login: pending.member.github_login })
                      : t(locale, "members.confirmRevokeBody", { login: pending.invite.github_login })}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline" className="orbit-capsule mobile:min-h-11" disabled={busy}>
                    {t(locale, "common.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  variant={pending.kind === "role" ? "default" : "destructive"}
                  disabled={busy}
                  onClick={() => void onConfirmAction()}
                >
                  {t(
                    locale,
                    pending.kind === "role"
                      ? "members.confirmRoleButton"
                      : pending.kind === "remove"
                        ? "members.remove"
                        : "members.revoke",
                  )}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
