
import type { DeploymentMode } from "../worker/env";
import {
  FREE_PLAN_ID,
  FREE_SLOT_REFUSAL,
  FreeWorkspaceSlotError,
  UNLIMITED_PLAN_ID,
  UNLIMITED_PLAN_NAME,
} from "./entitlement";
import { OFFICIAL_WORKSPACE_KEY } from "./runtime-config-store";
import { isBillingAllocationRace, workspaceRetirementBillingStatements } from "../store/billing-events";
import type { DashboardUserRow } from "./users";

/** Membership role inside one workspace (migration 0026 CHECK domain). */
export type WorkspaceRole = "owner" | "admin" | "member";

/** A live `workspaces` row (migration 0026). */
export type WorkspaceRow = {
  id: string;
  slug: string;
  name: string;
  created_at: string;
};

/** One member of a workspace (users row + its workspace role). */
export type WorkspaceMemberRow = {
  id: string;
  github_login: string;
  role: WorkspaceRole;
  created_at: string;
};

type WorkspaceStoreStatement = {
  bind(...values: unknown[]): WorkspaceStoreStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run<T = Record<string, unknown>>(): Promise<{
    results: T[];
    meta: { changes: number; last_row_id: number };
  }>;
};

export type WorkspaceStoreD1 = {
  prepare(query: string): WorkspaceStoreStatement;
};

/**
 * Resolve a workspace by its path ref — the same segment may be the row's id or
 * its slug, and BOTH must resolve to exactly one workspace. Soft-deleted
 * workspaces are invisible (the same 404 as an unknown ref): a retired tenant
 * must never serve traffic.
 *
 * Zero rows is an unknown ref; TWO rows means a slug equals another workspace's
 * id, so the segment names no single tenant — it answers the same 404 and
 * never picks one (the alternative is a cross-tenant read). The T2 slug write
 * guard forbids such data, so this is the defensive backstop, and the
 * concurrent-write race it cannot close degrades to a 404, never a leak.
 */
export async function getWorkspaceByRef(
  db: WorkspaceStoreD1,
  ref: string,
): Promise<WorkspaceRow | null> {
  const rows = await db
    .prepare(
      `SELECT id, slug, name, created_at FROM workspaces WHERE (slug = ?1 OR id = ?1) AND deleted_at IS NULL LIMIT 2`,
    )
    .bind(ref)
    .all<WorkspaceRow>();
  if (rows.results.length === 1) return rows.results[0]!;
  if (rows.results.length > 1) {
    console.warn(JSON.stringify({ event: "workspace_ref_ambiguous", ref }));
  }
  return null;
}

export type WorkspaceRequestAccessRow = DashboardUserRow &
  (
    | { workspace_id: null }
    | {
        workspace_id: string;
        workspace_slug: string;
        workspace_name: string;
        workspace_created_at: string;
        workspace_role: WorkspaceRole | null;
      }
  );

export function workspaceRequestAccessStatement(
  db: WorkspaceStoreD1,
  login: string,
  ref: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT u.*, w.id AS workspace_id, w.slug AS workspace_slug,
              w.name AS workspace_name, w.created_at AS workspace_created_at, wm.role AS workspace_role
         FROM users u
         LEFT JOIN workspaces w ON (w.slug = ?2 OR w.id = ?2) AND w.deleted_at IS NULL
         LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
        WHERE u.github_login = ?1 COLLATE NOCASE
        LIMIT 2`,
    )
    .bind(login, ref);
}

export function parseWorkspaceRequestAccessRows(
  results: ReadonlyArray<WorkspaceRequestAccessRow>,
  ref: string,
): { user: DashboardUserRow; workspace: WorkspaceRow | null; role: WorkspaceRole | null } | null {
  const row = results[0];
  if (row === undefined) return null;
  const { id, github_login, role, created_at, invited_by } = row;
  const user = { id, github_login, role, created_at, invited_by };
  if (results.length > 1) {
    console.warn(JSON.stringify({ event: "workspace_ref_ambiguous", ref }));
    return { user, workspace: null, role: null };
  }
  if (row.workspace_id === null) return { user, workspace: null, role: null };
  return {
    user,
    workspace: {
      id: row.workspace_id,
      slug: row.workspace_slug,
      name: row.workspace_name,
      created_at: row.workspace_created_at,
    },
    role: row.workspace_role,
  };
}

/**
 * Resolve the active user, live ref and workspace role in a single snapshot.
 * A removed user is distinct from a live user addressing an unknown or
 * ambiguous ref: the guard must still invalidate the removed user's cookie.
 */
export async function getWorkspaceRequestAccess(
  db: WorkspaceStoreD1,
  login: string,
  ref: string,
): Promise<{ user: DashboardUserRow; workspace: WorkspaceRow | null; role: WorkspaceRole | null } | null> {
  const { results } = await workspaceRequestAccessStatement(db, login, ref).all<WorkspaceRequestAccessRow>();
  return parseWorkspaceRequestAccessRows(results, ref);
}

/**
 * Every member of one workspace, oldest first (`github_login` breaks
 * same-millisecond `created_at` ties). The member list is visible to every
 * member, so this read carries no role filter; the caller's own role decides
 * what the page offers.
 */
export function listWorkspaceMembersStatement(
  db: WorkspaceStoreD1,
  workspaceId: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT u.id AS id, u.github_login AS github_login, wm.role AS role,
              wm.created_at AS created_at
         FROM workspace_members wm JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ?
        ORDER BY wm.created_at ASC, u.github_login ASC`,
    )
    .bind(workspaceId);
}

export function countPendingInvitesStatement(
  db: WorkspaceStoreD1,
  workspaceId: string,
  nowIso: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM workspace_invites
        WHERE workspace_id = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(workspaceId, nowIso);
}

export async function listWorkspaceMembers(
  db: WorkspaceStoreD1,
  workspaceId: string,
): Promise<WorkspaceMemberRow[]> {
  const rows = await listWorkspaceMembersStatement(db, workspaceId).all<WorkspaceMemberRow>();
  return rows.results;
}

/** One member of this workspace by row id, or null when they are not one. */
export async function getWorkspaceMember(
  db: WorkspaceStoreD1,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMemberRow | null> {
  return db
    .prepare(
      `SELECT u.id AS id, u.github_login AS github_login, wm.role AS role,
              wm.created_at AS created_at
         FROM workspace_members wm JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ? AND wm.user_id = ?`,
    )
    .bind(workspaceId, userId)
    .first<WorkspaceMemberRow>();
}

/**
 * One workspace plus the login's role and users-row identity — ONE read,
 * because the SPA shell boot needs the slug, the support classifier needs the
 * id + role + login's own row, and the manifest gate needs the id and role.
 */
export type WorkspaceAccess = {
  id: string;
  slug: string;
  role: WorkspaceRole | null;
  user: { id: string; github_login: string } | null;
};

type WorkspaceAccessRow = {
  id: string;
  slug: string;
  role: WorkspaceRole | null;
  user_id: string | null;
  user_login: string | null;
};

function workspaceAccessOf(row: WorkspaceAccessRow): WorkspaceAccess {
  return {
    id: row.id,
    slug: row.slug,
    role: row.role,
    user:
      row.user_id === null || row.user_login === null
        ? null
        : { id: row.user_id, github_login: row.user_login },
  };
}

export type { WorkspaceAccessRow };

export function soleWorkspaceAccessStatement(
  db: WorkspaceStoreD1,
  login: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT w.id AS id, w.slug AS slug, wm.role AS role,
              u.id AS user_id, u.github_login AS user_login
         FROM workspaces w
         LEFT JOIN users u ON u.github_login = ? COLLATE NOCASE
         LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
        WHERE w.deleted_at IS NULL
        LIMIT 2`,
    )
    .bind(login);
}

export function parseSoleWorkspaceAccessRows(
  results: ReadonlyArray<WorkspaceAccessRow>,
): WorkspaceAccess | null {
  const row = results.length === 1 ? results[0]! : null;
  return row === null ? null : workspaceAccessOf(row);
}

/**
 * The sole live workspace's id + slug plus the login's role and users row
 * inside it. Null when the deployment does not carry exactly one live
 * workspace; a login with no users row resolves `role: null` and
 * `user: null` (not a member), never an error.
 */
export async function getSoleWorkspaceAccess(
  db: WorkspaceStoreD1,
  login: string,
): Promise<WorkspaceAccess | null> {
  const rows = await soleWorkspaceAccessStatement(db, login).all<WorkspaceAccessRow>();
  return parseSoleWorkspaceAccessRows(rows.results);
}

/**
 * The workspace with this stable `workspaces.id` plus the login's role inside
 * it. `id` never changes and can never be another workspace's slug (the slug
 * write guard forbids it), so this is the SAFE key for a value that must
 * outlive a rename — the manifest flow binds it and re-resolves the current
 * slug only when it needs a URL. A retired or unknown id resolves null.
 */
export async function getWorkspaceAccessById(
  db: WorkspaceStoreD1,
  workspaceId: string,
  login: string,
): Promise<WorkspaceAccess | null> {
  const row = await db
    .prepare(
      `SELECT w.id AS id, w.slug AS slug, wm.role AS role,
              u.id AS user_id, u.github_login AS user_login
         FROM workspaces w
         LEFT JOIN users u ON u.github_login = ?2 COLLATE NOCASE
         LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
        WHERE w.id = ?1 AND w.deleted_at IS NULL`,
    )
    .bind(workspaceId, login)
    .first<WorkspaceAccessRow>();
  return row === null ? null : workspaceAccessOf(row);
}

export function workspaceAccessByRefStatement(
  db: WorkspaceStoreD1,
  ref: string,
  login: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT w.id AS id, w.slug AS slug, wm.role AS role,
              u.id AS user_id, u.github_login AS user_login
         FROM workspaces w
         LEFT JOIN users u ON u.github_login = ?2 COLLATE NOCASE
         LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
        WHERE (w.slug = ?1 OR w.id = ?1) AND w.deleted_at IS NULL
        LIMIT 2`,
    )
    .bind(ref, login);
}

export function parseWorkspaceAccessByRefRows(
  results: ReadonlyArray<WorkspaceAccessRow>,
  ref: string,
): WorkspaceAccess | null {
  if (results.length > 1) {
    console.warn(JSON.stringify({ event: "workspace_ref_ambiguous", ref }));
    return null;
  }
  const row = results[0];
  return row === undefined ? null : workspaceAccessOf(row);
}

/**
 * The workspace a path/flow ref names (an id or a slug, the same predicate as
 * {@link getWorkspaceByRef}) plus the login's role inside it — the addressed
 * counterpart of {@link getSoleWorkspaceAccess}, used wherever the request
 * names its own workspace instead of relying on the deployment's sole one. An
 * unknown, retired or ambiguous ref and a login with no membership all resolve
 * `null`/`role: null` rather than an error.
 */
export async function getWorkspaceAccessByRef(
  db: WorkspaceStoreD1,
  ref: string,
  login: string,
): Promise<WorkspaceAccess | null> {
  const rows = await workspaceAccessByRefStatement(db, ref, login).all<WorkspaceAccessRow>();
  return parseWorkspaceAccessByRefRows(rows.results, ref);
}

export function countLiveWorkspacesStatement(db: WorkspaceStoreD1): WorkspaceStoreStatement {
  return db.prepare(`SELECT COUNT(*) AS n FROM workspaces WHERE deleted_at IS NULL`);
}

/**
 * How many live workspaces the DEPLOYMENT carries — the fact that decides
 * whether a request which names no workspace can still be attributed: exactly
 * one resolves through {@link getSoleWorkspaceAccess}, more than one has no
 * answer at all. Soft-deleted workspaces do not count.
 */
export async function countLiveWorkspaces(db: WorkspaceStoreD1): Promise<number> {
  const row = await countLiveWorkspacesStatement(db).first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * How many seats one workspace has taken: its live `workspace_members` rows
 * plus its pending invites that have not lapsed. The invite half carries the
 * invite reads' own lazy-expiry predicate (`status = 'pending' AND expires_at
 * > ?`), so a row whose expiry passed but no write has flipped yet consumes no
 * seat. This is the count the member-cap predicate reads.
 */
export async function countMembersAndPendingInvites(
  db: WorkspaceStoreD1,
  workspaceId: string,
  nowIso: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ?)
       + (SELECT COUNT(*) FROM workspace_invites
           WHERE workspace_id = ? AND status = 'pending' AND expires_at > ?) AS n`,
    )
    .bind(workspaceId, workspaceId, nowIso)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * How many live FREE workspaces this login belongs to — the count the free-slot
 * predicate reads. Same rule as {@link resolveWorkspacePlan}: only an `active`
 * subscription row counts, so a workspace with no row (or only a non-active
 * one) is on `free`, and a membership in any other plan's workspace does not
 * consume the slot. Soft-deleted workspaces do not count: a retired tenant is
 * not a home.
 */
export async function countFreeMembershipsForLogin(
  db: WorkspaceStoreD1,
  login: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         JOIN workspaces w ON w.id = wm.workspace_id
         LEFT JOIN workspace_subscriptions s
                ON s.workspace_id = w.id AND s.status = 'active'
        WHERE u.github_login = ? COLLATE NOCASE AND w.deleted_at IS NULL
          AND (s.plan_id IS NULL OR s.plan_id = ?)`,
    )
    .bind(login, FREE_PLAN_ID)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** One row of the SPA switcher: both identifiers of the workspace + what to show. */
export type WorkspaceMembershipOption = {
  id: string;
  slug: string;
  name: string;
  role: WorkspaceRole;
};

export type WorkspaceMembershipWithPlanRow = WorkspaceMembershipOption & {
  planId: string | null;
  plan: string | null;
};

export function workspaceMembershipOptionsStatement(
  db: WorkspaceStoreD1,
  login: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT w.id AS id, w.slug AS slug, w.name AS name, wm.role AS role
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         JOIN workspaces w ON w.id = wm.workspace_id
        WHERE u.github_login = ? COLLATE NOCASE AND w.deleted_at IS NULL
        ORDER BY w.name ASC, w.id ASC`,
    )
    .bind(login);
}

export function workspaceMembershipsWithPlanNamesStatement(
  db: WorkspaceStoreD1,
  login: string,
): WorkspaceStoreStatement {
  return db
    .prepare(
      `SELECT w.id AS id, w.slug AS slug, w.name AS name, wm.role AS role,
              COALESCE(p.id, pf.id) AS planId,
              COALESCE(p.name, pf.name) AS plan
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         JOIN workspaces w ON w.id = wm.workspace_id
         LEFT JOIN workspace_subscriptions s ON s.workspace_id = w.id AND s.status = 'active'
         LEFT JOIN plans p ON p.id = s.plan_id
         LEFT JOIN plans pf ON pf.id = ?2
        WHERE u.github_login = ?1 COLLATE NOCASE AND w.deleted_at IS NULL
        ORDER BY w.name ASC, w.id ASC`,
    )
    .bind(login, FREE_PLAN_ID);
}

export function parseWorkspaceMembershipsWithPlans(
  rows: ReadonlyArray<WorkspaceMembershipOption | WorkspaceMembershipWithPlanRow>,
  mode: DeploymentMode,
): Array<WorkspaceMembershipOption & { plan: string; planId: string }> {
  if (mode === "self-hosted") {
    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      role: row.role,
      plan: UNLIMITED_PLAN_NAME,
      planId: UNLIMITED_PLAN_ID,
    }));
  }
  return rows.map((row) => {
    const withPlan = row as WorkspaceMembershipWithPlanRow;
    if (withPlan.planId == null || withPlan.plan == null) {
      throw new Error("plans is missing the seeded 'free' row; apply migration 0031_plans_usage.sql");
    }
    return {
      id: withPlan.id,
      slug: withPlan.slug,
      name: withPlan.name,
      role: withPlan.role,
      plan: withPlan.plan,
      planId: withPlan.planId,
    };
  });
}

/**
 * Every live workspace this login belongs to, as the SPA boot's switcher rows.
 * Both identifiers ride the row: the path segment may be the stable `id` or the
 * readable `slug`, so a consumer cannot decide "which row is current" from one
 * field (and right after a rename the path still holds the OLD slug while the
 * stored `slug` is new). A retired tenant is not a home and never appears as
 * a switch target.
 */
export async function listWorkspaceMembershipOptions(
  db: WorkspaceStoreD1,
  login: string,
): Promise<WorkspaceMembershipOption[]> {
  const rows = await workspaceMembershipOptionsStatement(db, login).all<WorkspaceMembershipOption>();
  return rows.results;
}

type WorkspaceBatchResult = {
  results: unknown[];
  meta: { changes: number; last_row_id: number };
}[];

type WorkspaceStoreWriteD1 = {
  prepare(query: string): WorkspaceStoreStatement;
  batch(statements: WorkspaceStoreStatement[]): Promise<WorkspaceBatchResult>;
};

const FREE_SLOT_GUARD_SQL = `(SELECT COUNT(*)
       FROM workspace_members m
       JOIN users u ON u.id = m.user_id
       JOIN workspaces w ON w.id = m.workspace_id
       LEFT JOIN workspace_subscriptions s
              ON s.workspace_id = w.id AND s.status = 'active'
      WHERE u.github_login = ?5 COLLATE NOCASE
        AND w.deleted_at IS NULL
        AND w.id <> ?1
        AND (s.plan_id IS NULL OR s.plan_id = ?6)) < 1`;

/**
 * Create one workspace, its creator's `owner` membership and its `free`
 * subscription as ONE `batch` — a workspace without an owner, or an owner
 * without a workspace, must never be observable. `slug` equals `id` by
 * contract (the id is already lowercase, so the two can never disagree on
 * case).
 *
 * The free slot is enforced BY the write: all three inserts carry
 * {@link FREE_SLOT_GUARD_SQL}, so a login that already holds a live free
 * workspace gets zero rows from every statement and the refusal leaves nothing
 * behind (a `batch` that committed cannot be rolled back after the fact, so
 * the guard has to be part of each statement rather than a check after it).
 *
 * The rule binds `saas` only (spec §3/§4): `self-hosted` resolves every
 * workspace to `unlimited`, so creation is always allowed there — the insert
 * then carries no guard at all, while the `free` subscription row is still
 * written unchanged (it records what SaaS would resolve). In `saas` the guard
 * and its binds are untouched.
 *
 * Returns false when the slug is already taken (the UNIQUE index is the final
 * word), so the caller can mint another id instead of 500ing. Throws
 * {@link FreeWorkspaceSlotError} when the guard refused.
 */
export async function createWorkspace(
  db: WorkspaceStoreWriteD1,
  input: {
    id: string;
    name: string;
    userId: string;
    githubLogin: string;
    createdAt: string;
  },
  mode: DeploymentMode,
): Promise<boolean> {
  const binds = [
    input.id,
    input.name,
    input.userId,
    input.createdAt,
    input.githubLogin,
    FREE_PLAN_ID,
  ] as const;
  const guarded = mode === "saas";
  const slotGuard = guarded ? ` WHERE ${FREE_SLOT_GUARD_SQL}` : "";
  const slotBinds: readonly unknown[] = guarded ? binds : binds.slice(0, 4);
  let results: { results: unknown[]; meta: { changes: number; last_row_id: number } }[];
  try {
    results = await db.batch([
      db
        .prepare(
          `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at, default_review_level)
           SELECT ?1, ?1, ?2, ?3, ?4, NULL, 'default'${slotGuard}`,
        )
        .bind(...slotBinds),
      db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           SELECT ?1, ?3, 'owner', ?4${slotGuard}`,
        )
        .bind(...slotBinds),
      db
        .prepare(
          `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
           SELECT ?1, ?6, 'active', ?4, ?4${slotGuard}`,
        )
        .bind(...binds),
    ]);
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) return false;
    throw err;
  }
  if (guarded && results[1]!.meta.changes === 0) {
    throw new FreeWorkspaceSlotError(FREE_SLOT_REFUSAL);
  }
  return results[0]!.meta.changes > 0;
}

const SET_NAME_SQL = `UPDATE workspaces SET name = ?1
   WHERE id = ?2 AND deleted_at IS NULL
  RETURNING id, slug, name, created_at`;

export async function setWorkspaceName(
  db: WorkspaceStoreD1,
  workspaceId: string,
  name: string,
): Promise<WorkspaceRow | null> {
  const { results } = await db.prepare(SET_NAME_SQL).bind(name, workspaceId).run<WorkspaceRow>();
  return results[0] ?? null;
}

/** The retire's outcome: whether THIS call retired it, and why it refused. */
type WorkspaceDeleteOutcome = "deleted" | "not_found" | "official_workspace";

/**
 * The one condition a retire needs: the workspace is live and is NOT the
 * workspace `platform.official_workspace_id` names. It rides every statement
 * of the batch, so a refusal writes nothing at all — not a canceled
 * subscription, not a dropped membership. The operator transfers or clears the
 * designation first.
 */
const retirableConditionSql = (workspaceRef: string) => `EXISTS (
           SELECT 1 FROM workspaces w WHERE w.id = ${workspaceRef} AND w.deleted_at IS NULL)
       AND NOT EXISTS (
           SELECT 1 FROM review_runtime_settings s
            WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = ${workspaceRef})`;

/** Total batch executions when a retirement keeps losing the system allocation (so at most two restarts). */
const RETIREMENT_ALLOCATION_ATTEMPTS = 3;

/**
 * Retire one workspace as ONE `batch`: cancel the active subscription, drop
 * every membership, revoke the pending invites and retire the live review
 * targets (a retired tenant's target must not keep its repository from the next
 * workspace that adds it), then stamp `deleted_at`.
 * The row itself is never hard-deleted — every live read filters
 * `deleted_at IS NULL`, so the tenant stops resolving while its history stays
 * readable. The subscription goes with the tenant: a retired workspace must not
 * leave an `active` plan row for a later billing or support read to pick up.
 *
 * The official workspace is refused: the platform App is ITS stored default,
 * so retiring it would leave every Free workspace without one. The whole
 * decision is carried by each statement (and re-stated by the stamp), so the
 * refusal is race-free and the trailing statement names the reason from inside
 * the same transaction.
 *
 * Returns what this call did: `deleted` only when it retired the row, so a
 * caller can tell "retired now" from "already gone, or never existed". The HTTP
 * route still answers 200 on its idempotent path (a replay never reaches here —
 * the tenant gate 404s it).
 *
 * `deploymentMode` is the deployment boundary: SaaS closes the tenant's
 * commercial state through the canonical inbox, while a self-hosted deployment
 * has no billing face at all and therefore performs no billing read or write.
 */
export async function deleteWorkspace(
  db: WorkspaceStoreWriteD1,
  workspaceId: string,
  deletedAt: string,
  deploymentMode: "saas" | "self-hosted",
): Promise<WorkspaceDeleteOutcome> {
  const retirable = retirableConditionSql("?1");
  // Retirement closes the subscription through the canonical inbox, so no
  // direct subscription writer survives beside event application. The event
  // and its expiry statements carry the same retirable guard, and they are
  // APPENDED after the facts pair below so its result indexes stay stable.
  //
  // That allocation compares the system counter it read before the batch, so a
  // competing writer can take the position first and the batch's sentinel
  // aborts it. The abort commits nothing, and the receipt identity is
  // deterministic (`system:retire:<workspaceId>`), so rebuilding the statements
  // against the fresh counter retries the same retirement. Any other failure is
  // real and propagates at once.
  for (let attempt = 1; ; attempt += 1) {
    const billing =
      deploymentMode === "saas"
        ? await workspaceRetirementBillingStatements(db, workspaceId, deletedAt)
        : [];
    let results: WorkspaceBatchResult;
    try {
      results = await db.batch([
        ...billing,
        db.prepare(`DELETE FROM workspace_members WHERE workspace_id = ?1 AND ${retirable}`).bind(workspaceId),
        db
          .prepare(
            `UPDATE workspace_invites SET status = 'revoked'
              WHERE workspace_id = ?1 AND status = 'pending' AND ${retirable}`,
          )
          .bind(workspaceId),
        db
          .prepare(
            `UPDATE review_targets SET deleted_at = ?2, updated_at = ?2
              WHERE workspace_id = ?1 AND deleted_at IS NULL AND ${retirable}`,
          )
          .bind(workspaceId, deletedAt),
        // The retired targets are the whole ownership surface, so the
        // cross-workspace "taken" filters release those repositories with the
        // same retirement guard as the detach.
        db
          .prepare(`UPDATE workspaces SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL AND ${retirable}`)
          .bind(workspaceId, deletedAt),
        db
          .prepare(
            `SELECT EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND deleted_at IS NULL) AS live,
                    EXISTS (SELECT 1 FROM review_runtime_settings s
                             WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = ?1) AS official`,
          )
          .bind(workspaceId),
        // The stamp above already set `deleted_at`, so `retirable` would match
        // zero rows here; guard on the official-workspace veto alone.
        db
          .prepare(
            `UPDATE workspace_mcp_tokens SET revoked_at = ?2, revoked_by = 'system:workspace-retired'
              WHERE workspace_id = ?1 AND revoked_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM review_runtime_settings s
                                 WHERE s.key = '${OFFICIAL_WORKSPACE_KEY}' AND s.value = ?1)`,
          )
          .bind(workspaceId, deletedAt),
      ]);
    } catch (err) {
      if (!isBillingAllocationRace(err)) throw err;
      if (attempt >= RETIREMENT_ALLOCATION_ATTEMPTS) {
        throw new Error(
          `workspace '${workspaceId}' lost ${attempt} retirement allocation attempts, nothing was retired: ${err.message}`,
        );
      }
      continue;
    }
    if ((results[billing.length + 3]?.meta.changes ?? 0) > 0) return "deleted";
    const facts = results[billing.length + 4]?.results[0] as
      | { live: number; official: number }
      | undefined;
    // Live but not stamped: the official-workspace veto is the only guard the
    // stamp could have hit.
    if (facts !== undefined && facts.live === 1 && facts.official === 1) return "official_workspace";
    return "not_found";
  }
}
