import { PR_VERDICTS, type PrVerdict } from "@mstar-harness/engine/review-qc";
import { isReviewLevel, REVIEW_LEVELS, type ReviewLevel } from "../../packages/shared/src/runtime";
import {
  CHECK_MIN_SCORE_MAX,
  CHECK_MIN_SCORE_MIN,
  DEFAULT_CHECK_MIN_SCORE,
  isCheckMinScoreValue,
} from "../contracts/review-gate";
import { UnknownWorkspaceError, OFFICIAL_WORKSPACE_KEY } from "./runtime-config-store";
import type { DeploymentMode } from "../worker/env";

/**
 * The per-target auto-trigger vocabulary (exact enum spelling is wire-visible:
 * the settings POST body carries it and the SPA replays it). Producer-side
 * enforced like `DELIVERY_OUTCOMES`: an off-vocabulary mode throws BEFORE any
 * row is written; the DDL CHECK is the last-line backstop.
 */
export type ReviewTriggerMode = "open" | "every_push" | "manual";

export const REVIEW_TRIGGER_MODES: readonly ReviewTriggerMode[] = Object.freeze([
  "open",
  "every_push",
  "manual",
]);

/**
 * The stored review level, or `null` when the row carries no usable choice: a
 * NULL column (follow the operator default) or a value outside the shared
 * `REVIEW_LEVELS` vocabulary. An off-vocabulary stored value is UNTRUSTED and
 * treated as absent — the review path falls back to the operator default and
 * never throws for a row it cannot read.
 */
export function parseTargetReviewLevel(value: unknown): ReviewLevel | null {
  return isReviewLevel(value) ? value : null;
}

/**
 * The review gate: a published review concludes the Check `success` only when
 * its verdict is on `passVerdicts` AND its tally score is at least `minScore`.
 * `passVerdicts` is engine `PR_VERDICTS` vocabulary — `setReviewConfig` refuses
 * anything else before writing.
 */
export type CheckGate = {
  minScore: number;
  passVerdicts: readonly PrVerdict[];
};

function storedPassVerdicts(raw: string): readonly PrVerdict[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((entry) => PR_VERDICTS.includes(entry as PrVerdict))) {
      return parsed as PrVerdict[];
    }
  } catch {
  }
  return null;
}

/**
 * One target row as the columns are stored (D1 snake_case). `deleted_at` is the
 * only removal path.
 */
export type ReviewTargetRow = {
  id: string;
  workspace_id: string;
  app_id: string;
  name: string;
  repo_id: number | null;
  repo_owner: string | null;
  repo_name: string | null;
  follow_workspace_defaults: number;
  review_config_override_mask: number;
  review_enabled: number;
  review_drafts: number;
  review_trigger_mode: ReviewTriggerMode;
  review_level: string | null;
  check_min_score: number;
  /** Joined from the target's live workspace; present on getForExecution rows. */
  workspace_check_min_score?: number | null;
  workspace_default_review_trigger_mode?: string | null;
  workspace_default_review_level?: string | null;
  workspace_default_check_pass_verdicts?: string | null;
  workspace_default_review_drafts?: number | null;
  workspace_default_review_enabled?: number | null;
  check_pass_verdicts: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

/**
 * A row of the repository list (product spec J1): the target's own columns plus
 * the bot's display name and the newest review stamp. `last_reviewed_at` is
 * `null` for a repository no review has finished on yet.
 *
 * The `workspace_default_*` columns ride the same statement so the list face
 * computes effective settings without a second read (the three-read budget in
 * tests/worker/dashboard-tenancy.test.ts). They are `null` only when the
 * workspace row is missing or retired.
 */
export type LiveTargetListRow = ReviewTargetRow & {
  app_name: string;
  last_reviewed_at: string | null;
  reviews_total: number;
  reviews_7d: number;
  workspace_default_check_min_score: number | null;
  workspace_default_review_trigger_mode: string | null;
  workspace_default_review_level: string | null;
  workspace_default_check_pass_verdicts: string | null;
  workspace_default_review_drafts: number | null;
  workspace_default_review_enabled: number | null;
};

/**
 * The workspace-level answers a following target inherits (`workspaces`
 * columns): the floor is the existing `check_min_score` (0049), the policy
 * defaults are the `default_*` columns of 0067, and the two admission defaults
 * (draft review, business pause) are 0108's.
 */
export type WorkspaceReviewDefaults = {
  triggerMode: ReviewTriggerMode;
  level: ReviewLevel;
  checkMinScore: number;
  checkPassVerdicts: readonly PrVerdict[];
  checkPassVerdictsReadable: boolean;
  reviewDrafts: boolean;
  reviewEnabled: boolean;
};

/** What a target runs with, whichever side of the inheritance switch answers. */
export type EffectiveTargetSettings = {
  triggerMode: ReviewTriggerMode;
  level: ReviewLevel | null;
  checkMinScore: number;
  checkPassVerdicts: readonly PrVerdict[];
  checkPassVerdictsReadable: boolean;
  reviewDrafts: boolean;
  reviewEnabled: boolean;
};

/** The effective settings of a target — the same shape the defaults answer. */
export type EffectiveReviewTargetSettings = EffectiveTargetSettings;

/**
 * The Check gate these settings authorise, or `null` when the verdict array
 * that answered them is unreadable. The execution lanes and the settings face
 * read the gate through this ONE derivation, so neither can invent a gate the
 * stored configuration does not state.
 */
export function checkGateOf(settings: EffectiveTargetSettings): CheckGate | null {
  return settings.checkPassVerdictsReadable
    ? { minScore: settings.checkMinScore, passVerdicts: settings.checkPassVerdicts }
    : null;
}

type TargetsStoreStatement = {
  bind(...values: unknown[]): TargetsStoreStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
};

type TargetsStoreD1 = {
  prepare(query: string): TargetsStoreStatement;
};

type TargetsStoreBatchResult = { results?: unknown[]; meta: { changes: number } };

type TargetsStoreBatchD1 = TargetsStoreD1 & {
  batch(statements: TargetsStoreStatement[]): Promise<TargetsStoreBatchResult[]>;
};

/** Input for `create` — the caller owns the workspace, bot and repository facts. */
export type CreateTargetInput = {
  workspaceId: string;
  botId: string;
  repoId: number;
  repoOwner: string;
  repoName: string;
  createdBy: string;
  /**
   * The installation that admitted this repository during the caller's walk —
   * the write-time legacy branch is bound to IT, so a binding of another
   * installation never admits it. The add-repository route always passes it; a
   * null (tests, legacy callers) simply cannot reach the legacy branch.
   */
  installationId?: number | null;
  /** Deployment mode, so the write's plan gate reads the same tier rule as the route. */
  mode: DeploymentMode;
};

/**
 * `create`'s outcome. A refusal is a VALUE, like every other store refusal
 * here, so the add-repository route maps it onto its `duplicates` list. The
 * plan/platform refusal is separate from `duplicate` so a downgrade during the
 * installation walk cannot be reported as an already-existing row.
 * `repo_unclaimed` is the admission gate's answer: no App ownership and no
 * live legacy binding of the named installation admits the write.
 */
export type CreateTargetOutcome =
  | { outcome: "created"; target: ReviewTargetRow }
  | { outcome: "duplicate" }
  | { outcome: "platform_app_unavailable" }
  | { outcome: "platform_app_required" }
  | { outcome: "platform_app_not_installed" }
  | { outcome: "repo_unclaimed" }
  | { outcome: "legacy_ambiguous" };

/**
 * `setReviewConfig`'s input: the columns to write. An absent key is left
 * untouched, so a route that changes one control writes one column.
 * `level: null` is a real value — "follow the operator default".
 */
export type TargetReviewConfig = {
  triggerMode?: ReviewTriggerMode;
  level?: ReviewLevel | null;
  checkMinScore?: number;
  checkPassVerdicts?: readonly PrVerdict[];
  reviewDrafts?: boolean;
  reviewEnabled?: boolean;
  follow?: 0 | 1;
  restore?: readonly ReviewConfigOverrideKey[];
};

/**
 * One bit per independently inherited setting, in the wire vocabulary the
 * settings payload reports. A set bit answers from the target row, a clear bit
 * from the workspace defaults. `check_min_score` and `check_pass_verdicts` are
 * one gate: every write and every restore moves both bits.
 */
export const REVIEW_CONFIG_OVERRIDE_BITS = {
  trigger_mode: 1,
  review_level: 2,
  check_min_score: 4,
  check_pass_verdicts: 8,
  review_drafts: 16,
  review_enabled: 32,
} as const;

export type ReviewConfigOverrideKey = keyof typeof REVIEW_CONFIG_OVERRIDE_BITS;

export type ReviewConfigOverrides = Record<ReviewConfigOverrideKey, boolean>;

export const REVIEW_CONFIG_OVERRIDE_ALL = 63;

const GATE_OVERRIDE_BITS =
  REVIEW_CONFIG_OVERRIDE_BITS.check_min_score | REVIEW_CONFIG_OVERRIDE_BITS.check_pass_verdicts;

/**
 * The stored mask. A row shaped before 0159 states its inheritance through
 * `follow_workspace_defaults` (0067's global switch), so it reads as the same
 * configuration: fully inheriting is no overrides, explicit is all six.
 */
export function reviewConfigOverrideMask(target: {
  follow_workspace_defaults: number;
  review_config_override_mask?: number;
}): number {
  const mask = target.review_config_override_mask;
  if (typeof mask !== "number") {
    return target.follow_workspace_defaults === 1 ? 0 : REVIEW_CONFIG_OVERRIDE_ALL;
  }
  return mask & REVIEW_CONFIG_OVERRIDE_ALL;
}

/** The per-setting provenance the settings payload reports. */
export function reviewConfigOverrides(target: {
  follow_workspace_defaults: number;
  review_config_override_mask?: number;
}): ReviewConfigOverrides {
  const mask = reviewConfigOverrideMask(target);
  return {
    trigger_mode: (mask & REVIEW_CONFIG_OVERRIDE_BITS.trigger_mode) !== 0,
    review_level: (mask & REVIEW_CONFIG_OVERRIDE_BITS.review_level) !== 0,
    check_min_score: (mask & REVIEW_CONFIG_OVERRIDE_BITS.check_min_score) !== 0,
    check_pass_verdicts: (mask & REVIEW_CONFIG_OVERRIDE_BITS.check_pass_verdicts) !== 0,
    review_drafts: (mask & REVIEW_CONFIG_OVERRIDE_BITS.review_drafts) !== 0,
    review_enabled: (mask & REVIEW_CONFIG_OVERRIDE_BITS.review_enabled) !== 0,
  };
}

/**
 * Whether this patch/restore moves the gate — writes a gate value, restores
 * either gate half, or flips the legacy global switch. Such a request must
 * fail closed while the gate it would rewrite is unreadable.
 */
export function reviewConfigTouchesGate(config: TargetReviewConfig): boolean {
  if (config.follow !== undefined) return true;
  if (config.checkMinScore !== undefined || config.checkPassVerdicts !== undefined) return true;
  return (config.restore ?? []).some(
    (key) => key === "check_min_score" || key === "check_pass_verdicts",
  );
}

const LIVE_TARGET = "id = ? AND workspace_id = ? AND deleted_at IS NULL";

/**
 * THE DELIVERY-admission predicate, in the placeholders the caller binds: a
 * LIVE acting workspace, a KNOWN-REMOVED current installation refusing every
 * branch, then this workspace's attachment of that installation, a live
 * legacy full-claim binding of it, or App ownership.
 *
 * This is the ADMISSION half only: `canUseRepo` also demands a live target for
 * the delivery's repository, and the all-NULL placeholder row is stricter still
 * (see `standingAdmissionSql`), so a caller must not read this text as the whole
 * check.
 *
 * The repository has no branch of its own: this runs only on the target row
 * `selectByRepo` already picked for that repository, and a target is created
 * only through an authorized add. An attachment proves the INSTALLATION is
 * visible, never that a repository may be created under it.
 */
export function repoAdmissionSql(app: string, inst: string, ws: string): string {
  return `${liveWorkspaceAndLiveInstallationSql(app, inst, ws)}
   AND ((${inst} IS NOT NULL AND EXISTS (SELECT 1 FROM workspace_installations wi
            WHERE wi.app_id = ${app} AND wi.installation_id = ${inst} AND wi.workspace_id = ${ws}))
     OR ${standingAdmissionSql(app, inst, ws)})`;
}

/**
 * Standing admission: App ownership, or a live legacy binding of this
 * installation. No attachment branch — attaching an installation proves it is
 * visible, never that a repository was added — so this is the whole answer for
 * the all-NULL placeholder row, whose first delivery may only be claimed by a
 * workspace that already stood behind the installation.
 */
export function standingAdmissionSql(app: string, inst: string, ws: string): string {
  return `((${inst} IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations i
             JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
            WHERE i.app_id = ${app} AND i.installation_id = ${inst}
              AND i.removed_at IS NULL AND i.bound_workspace_id = ${ws}))
     OR EXISTS (SELECT 1 FROM app_workspaces aw
             JOIN workspaces ow ON ow.id = aw.workspace_id AND ow.deleted_at IS NULL
            WHERE aw.app_id = ${app} AND aw.workspace_id = ${ws}))`;
}

/** A LIVE acting workspace whose named installation is not a removal tombstone. */
export function liveWorkspaceAndLiveInstallationSql(app: string, inst: string, ws: string): string {
  return `(EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ${ws} AND w.deleted_at IS NULL)
   AND NOT (${inst} IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations ri
            WHERE ri.app_id = ${app} AND ri.installation_id = ${inst} AND ri.removed_at IS NOT NULL)))`;
}

/**
 * The duplicate rule, in the placeholders the caller binds: the same App holds
 * a LIVE row for this repository, by id or by the pre-migration owner/name
 * identity. One text for the INSERT, the revival UPDATE and the classifier, so
 * "already admitted" has one spelling.
 */
export function duplicateRepoSql(app: string, repo: string, owner: string, name: string): string {
  return `t.app_id = ${app} AND t.deleted_at IS NULL
   AND (t.repo_id = ${repo}
        OR (t.repo_id IS NULL AND t.repo_owner = ${owner} COLLATE NOCASE
            AND t.repo_name = ${name} COLLATE NOCASE))`;
}

const DUPLICATE_REPO = duplicateRepoSql("?3", "?4", "?5", "?6");

/**
 * The plan/platform rule stated INSIDE the write: a workspace may add a
 * repository either on a paid plan (self-hosted is unlimited by definition) or
 * through the platform App while that App is still visible to this workspace.
 * The route's pre-check cannot hold this across the GitHub installation walk,
 * so a downgrade or a lost installation mid-walk must find the gate already
 * false at the write itself.
 */
export function targetPlanOrPlatformGate(workspace: string, app: string, selfHosted: string): string {
  return `(${selfHosted} = 1
     OR EXISTS (SELECT 1 FROM workspace_subscriptions s
                 WHERE s.workspace_id = ${workspace} AND s.status = 'active' AND s.plan_id <> 'free')
     OR EXISTS (SELECT 1 FROM review_runtime_settings rs
                  JOIN workspaces ow ON ow.id = rs.value AND ow.deleted_at IS NULL
                  JOIN github_apps pa ON pa.id = ow.default_app_id
                 WHERE rs.key = '${OFFICIAL_WORKSPACE_KEY}'
                   AND pa.id = ${app} AND pa.deleted_at IS NULL
                   AND pa.scope = 'shared' AND pa.status = 'active'
                   AND (EXISTS (SELECT 1 FROM app_workspaces aw
                                 WHERE aw.app_id = pa.id AND aw.workspace_id = ${workspace})
                     OR EXISTS (SELECT 1 FROM app_installations ai
                                 WHERE ai.github_app_id = pa.id AND ai.workspace_id = ${workspace}))))`;
}

const TARGET_PLAN_OR_PLATFORM_GATE = targetPlanOrPlatformGate("?2", "?3", "?8");

/**
 * The admission rule stated INSIDE the store's own create (`?2` workspace,
 * `?3` App, `?4` repo, `?9` installation — CREATE_TARGET_SQL's numbering):
 * App ownership, or a live legacy binding OF THE REPOSITORY'S OWN
 * INSTALLATION; a retired workspace admits nothing on either branch. A
 * KNOWN-REMOVED current installation refuses both (its repository list is
 * gone; a live or not-yet-seen installation keeps admitting).
 *
 * An installation ATTACHMENT alone never admits a NEW target: it proves the
 * installation is visible, not that its repositories are this workspace's.
 * `allowAttachment` is the repository-admin-proven write (`createAdmittedTarget`
 * with `repositoryProven`): the route proved the repository with GitHub, and
 * the attachment of that same installation is the fact that keeps a forged
 * repository id from landing — still subject to the removal tombstone.
 *
 * The one-live-holder rule is the DUPLICATE gate's: it matches by App and
 * repository (or owner/name), never by workspace, so it already covers a row
 * another workspace holds.
 */
function targetAdmissionGate(
  workspace: string,
  app: string,
  installation: string,
  allowAttachment: boolean,
): string {
  // One parenthesized unit: callers splice it after AND / NOT, and the
  // multi-line body must never leak its internal AND NOT beyond the NOT.
  const branches = [
    `EXISTS (SELECT 1 FROM app_workspaces aw
             JOIN workspaces ow ON ow.id = aw.workspace_id AND ow.deleted_at IS NULL
            WHERE aw.app_id = ${app} AND aw.workspace_id = ${workspace})`,
    `(${installation} IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations i
             JOIN workspaces bw ON bw.id = i.bound_workspace_id AND bw.deleted_at IS NULL
            WHERE i.app_id = ${app} AND i.installation_id = ${installation}
              AND i.bound_workspace_id = ${workspace} AND i.removed_at IS NULL))`,
  ];
  if (allowAttachment) {
    branches.push(`(${installation} IS NOT NULL AND EXISTS (SELECT 1 FROM workspace_installations wi
             WHERE wi.app_id = ${app} AND wi.installation_id = ${installation}
               AND wi.workspace_id = ${workspace}))`);
  }
  return `((EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ${workspace} AND w.deleted_at IS NULL)
 AND (${branches.join("\n OR ")}))
 AND NOT (${installation} IS NOT NULL AND EXISTS (SELECT 1 FROM github_app_installations ri
             WHERE ri.app_id = ${app} AND ri.installation_id = ${installation}
               AND ri.removed_at IS NOT NULL)))`;
}

const TARGET_ADMISSION_GATE = targetAdmissionGate("?2", "?3", "?9", false);
const PROVEN_ADMISSION_GATE = targetAdmissionGate("?2", "?3", "?9", true);

/**
 * The identities a revival may match: the numeric repository id, or a legacy
 * row that predates `repo_id` and matches by owner/name case-insensitively.
 * A re-add of a name-only repository must keep its original row, history and
 * policy; ambiguity (more than one removed candidate) refuses instead of
 * guessing.
 */
function legacyRevivalSql(alias: string, owner: string, name: string): string {
  return `(${alias}.repo_id IS NULL
            AND ${alias}.repo_owner = ${owner} COLLATE NOCASE
            AND ${alias}.repo_name = ${name} COLLATE NOCASE)`;
}

/** The legacy name-only count for this workspace/App/repository identity. */
function legacyRevivalCountSql(
  alias: string,
  workspace: string,
  app: string,
  owner: string,
  name: string,
): string {
  return `(SELECT COUNT(*) FROM review_targets ${alias}
             WHERE ${alias}.workspace_id = ${workspace} AND ${alias}.app_id = ${app}
               AND ${legacyRevivalSql(alias, owner, name)}
               AND ${alias}.deleted_at IS NOT NULL)`;
}

/**
 * The legacy ambiguity the creation gates share: with no numeric candidate,
 * MORE THAN ONE removed name-only row matching case-insensitively means the
 * re-add cannot know which history/policy to keep — refuse instead of guessing.
 * Embedded by the insert and the revival count, so no path can write half of
 * the pair.
 */
export function legacyAmbiguitySql(
  alias: string,
  workspace: string,
  app: string,
  repo: string,
  owner: string,
  name: string,
): string {
  return `(NOT EXISTS (SELECT 1 FROM review_targets n
              WHERE n.workspace_id = ${workspace} AND n.app_id = ${app} AND n.repo_id = ${repo}
                AND n.deleted_at IS NOT NULL)
          AND ${legacyRevivalCountSql(alias, workspace, app, owner, name)} > 1)`;
}

function createTargetInsertSql(guard: string | null, proven: boolean): string {
  return `
  INSERT INTO review_targets
    (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
     follow_workspace_defaults, created_by, created_at, updated_at)
  SELECT ?1, ?2, ?3, ?6, ?4, ?5, ?6, 1, ?7, datetime('now'), strftime('%Y-%m-%d %H:%M:%f','now')
   WHERE NOT EXISTS (SELECT 1 FROM review_targets t WHERE ${DUPLICATE_REPO})
     AND NOT ${legacyAmbiguitySql("t", "?2", "?3", "?4", "?5", "?6")}
     AND ${TARGET_PLAN_OR_PLATFORM_GATE}
     AND ${proven ? PROVEN_ADMISSION_GATE : TARGET_ADMISSION_GATE}${guard === null ? "" : `
     AND ${guard}`}`;
}

/**
 * The revival half of creation: the newest row this workspace removed for the
 * same repository becomes live again, so its reviews, pull requests, findings
 * and failures keep their `target_id` — removal is a detach, not a delete.
 * Names and the write stamp refresh; the policy columns
 * (`follow_workspace_defaults`, the review gates) and `created_at`/`created_by`
 * stay, because they are the record a re-add must not rewrite. The duplicate,
 * plan and admission gates are the INSERT's, restated inside the UPDATE
 * (transition numbering `?1` workspace, `?2` App, `?3` repo, `?4` owner,
 * `?5` name, `?6` installation).
 *
 * Self-hosted is a literal here: the plan gate's other operand is a bound
 * integer in the INSERT, and this statement carries only the values revival
 * needs.
 */
function createTargetReviveSql(selfHosted: boolean, guard: string | null, proven: boolean): string {
  return `
  UPDATE review_targets
     SET repo_id = ?3, name = ?5, repo_owner = ?4, repo_name = ?5,
         deleted_at = NULL, updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
   WHERE id = COALESCE(
           (SELECT rt.id FROM review_targets rt
             WHERE rt.workspace_id = ?1 AND rt.app_id = ?2 AND rt.repo_id = ?3
               AND rt.deleted_at IS NOT NULL
             ORDER BY rt.deleted_at DESC, rt.id DESC
             LIMIT 1),
           (SELECT rt.id FROM review_targets rt
             WHERE rt.workspace_id = ?1 AND rt.app_id = ?2 AND ${legacyRevivalSql("rt", "?4", "?5")}
               AND rt.deleted_at IS NOT NULL
               AND ${legacyRevivalCountSql("rt", "?1", "?2", "?4", "?5")} = 1
             ORDER BY rt.deleted_at DESC, rt.id DESC
             LIMIT 1))
     AND NOT EXISTS (SELECT 1 FROM review_targets t WHERE ${duplicateRepoSql("?2", "?3", "?4", "?5")})
     AND ${targetPlanOrPlatformGate("?1", "?2", selfHosted ? "1" : "0")}
     AND ${proven ? targetAdmissionGate("?1", "?2", "?6", true) : targetAdmissionGate("?1", "?2", "?6", false)}${guard === null ? "" : `
     AND ${guard}`}`;
}

/**
 * An extra `AND (...)` a caller adds to BOTH target writes, with the values its
 * placeholders need. The callback's writes use it for the acting manager and
 * App-claimability proof, so a demotion or an unshared App between the callback's
 * checks and the write refuses the row inside the same batch. `insert` reads the
 * INSERT's numbering (`?2` workspace, `?3` App, `?10` the first extra bind);
 * `revive` reads the revival's (`?1` workspace, `?2` App, `?7` the extra bind).
 * The classifier is unguarded on purpose: a zero-change write reads the probe
 * first, which names the guard that refused.
 */
export type CreateTargetWriteGuard = {
  insert: string;
  revive: string;
  bind: readonly unknown[];
};

/**
 * The write pair every target creation runs, exported so the store's own
 * `create` and the authorized `createAdmittedTarget` share ONE path. Revival
 * runs FIRST and the INSERT second: after a revival the INSERT's duplicate gate
 * sees that live row and writes nothing, so the pair needs no `changes()`
 * coupling.
 */
export function createTargetStatements<S extends TargetsStoreStatement>(
  db: { prepare(query: string): { bind(...values: unknown[]): S } },
  input: CreateTargetInput,
  guard: CreateTargetWriteGuard | null = null,
   /**
   * The caller proved this repository with GitHub's repository-admin answer, so
   * an attachment of the named installation also admits it (owner and legacy
   * binding still admit, and a KNOWN-REMOVED installation still refuses). The
   * proof itself is the route's; the attachment is what keeps a forged
   * repository id out of a workspace that holds no installation of it.
   */
  options: { repositoryProven?: boolean } = {},
): { write: [S, S]; classify: S } {
  const proven = options.repositoryProven === true;
  const repoOwner = input.repoOwner.trim();
  const repoName = input.repoName.trim();
  if (!Number.isInteger(input.repoId) || input.repoId <= 0) {
    throw new Error(
      `targets-store: create needs a positive integer repo id (got ${JSON.stringify(input.repoId)}) — zero rows written`,
    );
  }
  if (repoOwner === "" || repoName === "") {
    throw new Error("targets-store: create needs a repository owner and name — zero rows written");
  }
  const selfHosted = input.mode === "self-hosted";
  const installationId = input.installationId ?? null;
  return {
    write: [
      db
        .prepare(createTargetReviveSql(selfHosted, guard?.revive ?? null, proven))
        .bind(input.workspaceId, input.botId, input.repoId, repoOwner, repoName, installationId, ...(guard?.bind ?? [])),
      db
        .prepare(createTargetInsertSql(guard?.insert ?? null, proven))
        .bind(
          crypto.randomUUID(),
          input.workspaceId,
          input.botId,
          input.repoId,
          repoOwner,
          repoName,
          input.createdBy,
          selfHosted ? 1 : 0,
          installationId,
          ...(guard?.bind ?? []),
        ),
    ],
    classify: db
      .prepare(createTargetClassifySql(proven))
      .bind(
        input.workspaceId,
        selfHosted ? 1 : 0,
        input.botId,
        input.repoId,
        repoOwner,
        repoName,
        installationId,
      ),
  };
}

/**
 * Classifies a zero-change insert in the same batch: an already-existing row is
 * a duplicate; otherwise the failed gate says which rule failed — the request
 * is not the platform App, or it is but the platform App is no longer visible
 * here. Reaching neither means the statement and this classifier disagree — a
 * bug, never a user-facing outcome.
 */
function createTargetClassifySql(proven: boolean): string {
  return `
  SELECT (?2 = 1
          OR EXISTS (SELECT 1 FROM workspace_subscriptions s
                      WHERE s.workspace_id = ?1 AND s.status = 'active' AND s.plan_id <> 'free')) AS plan_open,
         (EXISTS (SELECT 1 FROM review_runtime_settings rs
                    JOIN workspaces ow ON ow.id = rs.value AND ow.deleted_at IS NULL
                    JOIN github_apps pa ON pa.id = ow.default_app_id
                   WHERE rs.key = '${OFFICIAL_WORKSPACE_KEY}'
                     AND pa.deleted_at IS NULL
                     AND pa.scope = 'shared' AND pa.status = 'active')) AS platform_exists,
         (EXISTS (SELECT 1 FROM review_runtime_settings rs
                    JOIN workspaces ow ON ow.id = rs.value AND ow.deleted_at IS NULL
                    JOIN github_apps pa ON pa.id = ow.default_app_id
                   WHERE rs.key = '${OFFICIAL_WORKSPACE_KEY}'
                     AND pa.deleted_at IS NULL
                     AND pa.scope = 'shared' AND pa.status = 'active'
                     AND (EXISTS (SELECT 1 FROM app_workspaces aw
                                   WHERE aw.app_id = pa.id AND aw.workspace_id = ?1)
                       OR EXISTS (SELECT 1 FROM app_installations ai
                                   WHERE ai.github_app_id = pa.id AND ai.workspace_id = ?1)))) AS platform_visible,
         (EXISTS (SELECT 1 FROM review_runtime_settings rs
                    JOIN workspaces ow ON ow.id = rs.value AND ow.deleted_at IS NULL
                    JOIN github_apps pa ON pa.id = ow.default_app_id
                   WHERE rs.key = '${OFFICIAL_WORKSPACE_KEY}'
                     AND pa.id = ?3 AND pa.deleted_at IS NULL
                     AND pa.scope = 'shared' AND pa.status = 'active')) AS is_platform,
         (EXISTS (SELECT 1 FROM review_targets t WHERE ${DUPLICATE_REPO})) AS duplicate,
         NOT ${targetAdmissionGate("?1", "?3", "?7", proven)} AS unclaimed,
         (${legacyAmbiguitySql("t", "?1", "?3", "?4", "?5", "?6")}) AS legacy_ambiguous`;
}

/** The classifier's answer, read as columns. */
export type CreateTargetFacts = {
  plan_open: number;
  platform_exists: number;
  platform_visible: number;
  is_platform: number;
  duplicate: number;
  unclaimed: number;
  legacy_ambiguous: number;
};

/**
 * The one precedence every zero-change creation reads.
 */
export function classifyCreateTargetFacts(facts: CreateTargetFacts | undefined): CreateTargetOutcome {
  if (facts === undefined) {
    throw new Error("targets-store: create changed no row and left no classification");
  }
  if (facts.duplicate === 1) return { outcome: "duplicate" };
  // Two removed rows could both be the intended legacy target: refuse rather
  // than guess which history/policy to keep.
  if (facts.legacy_ambiguous === 1) return { outcome: "legacy_ambiguous" };
  if (facts.plan_open !== 1) {
    // One precedence with the route's pre-check: no platform App, then a
    // platform App this workspace cannot use, then the wrong App.
    if (facts.platform_exists !== 1) return { outcome: "platform_app_unavailable" };
    if (facts.platform_visible !== 1) return { outcome: "platform_app_not_installed" };
    if (facts.is_platform !== 1) return { outcome: "platform_app_required" };
  }
  // The admission gate answers last, the same order the route refuses in: the
  // free/platform pre-check runs before its walk, so a workspace that is
  // both off-plan and unadmitted hears the plan verdict first.
  if (facts.unclaimed === 1) return { outcome: "repo_unclaimed" };
  throw new Error("targets-store: create changed no row although every guard held");
}

/**
 * The workspace's review defaults, read once per decision (`effectiveTargetSettings`
 * callers batch them — a delivery reads one row). A missing or retired
 * workspace reads the column defaults, and an untrusted stored value degrades
 * to the conservative answer instead of throwing on a webhook path.
 */
export function workspaceReviewDefaultsStatement(
  db: TargetsStoreD1,
  workspaceId: string,
): TargetsStoreStatement {
  return db
    .prepare(
      `SELECT check_min_score, default_review_trigger_mode, default_review_level,
              default_check_pass_verdicts, default_review_drafts, default_review_enabled
         FROM workspaces WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(workspaceId);
}

export function workspaceReviewDefaultsAndDefaultAppStatement(
  db: TargetsStoreD1,
  workspaceId: string,
): TargetsStoreStatement {
  return db
    .prepare(
      `SELECT check_min_score, default_review_trigger_mode, default_review_level,
              default_check_pass_verdicts, default_review_drafts, default_review_enabled,
              default_app_id
         FROM workspaces WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(workspaceId);
}

export async function getWorkspaceReviewDefaults(
  db: TargetsStoreD1,
  workspaceId: string,
): Promise<WorkspaceReviewDefaults> {
  const row = await workspaceReviewDefaultsStatement(db, workspaceId).first<WorkspaceDefaultsColumns>();
  return parseWorkspaceDefaults(row);
}

/** The `workspaces` columns that answer the defaults, as stored. */
export type WorkspaceDefaultsColumns = {
  check_min_score: number | null;
  default_review_trigger_mode: string | null;
  default_review_level: string | null;
  default_check_pass_verdicts: string | null;
  default_review_drafts: number | null;
  default_review_enabled: number | null;
};

const DEFAULT_VERDICTS_JSON = '["ship it"]';

/**
 * One parser for the defaults, whichever statement read the columns: the
 * defaults read and the repository-list join. A missing or retired workspace
 * (`null`, or a null trigger column) answers the conservative defaults instead
 * of throwing on a webhook path.
 */
export function parseWorkspaceDefaults(
  row: WorkspaceDefaultsColumns | null,
): WorkspaceReviewDefaults {
  if (row === null || row.default_review_trigger_mode === null) {
    return {
      triggerMode: "every_push",
      level: "default",
      checkMinScore: DEFAULT_CHECK_MIN_SCORE,
      checkPassVerdicts: ["ship it"],
      checkPassVerdictsReadable: true,
      reviewDrafts: true,
      reviewEnabled: true,
    };
  }
  const verdicts = storedPassVerdicts(row.default_check_pass_verdicts ?? DEFAULT_VERDICTS_JSON);
  return {
    triggerMode: (REVIEW_TRIGGER_MODES as readonly string[]).includes(row.default_review_trigger_mode)
      ? (row.default_review_trigger_mode as ReviewTriggerMode)
      : "every_push",
    level: parseTargetReviewLevel(row.default_review_level) ?? "default",
    checkMinScore: isCheckMinScoreValue(row.check_min_score)
      ? row.check_min_score
      : DEFAULT_CHECK_MIN_SCORE,
    checkPassVerdicts: [...(verdicts ?? [])],
    checkPassVerdictsReadable: verdicts !== null,
    reviewDrafts: row.default_review_drafts !== 0,
    reviewEnabled: row.default_review_enabled !== 0,
  };
}

/**
 * The defaults a repository-list row carries (joined in the same statement), or
 * the conservative answer for an empty list / missing workspace row.
 */
export function workspaceDefaultsOfListRow(
  row: LiveTargetListRow | undefined,
): WorkspaceReviewDefaults {
  if (row === undefined || row.workspace_default_review_trigger_mode === null) {
    return parseWorkspaceDefaults(null);
  }
  return parseWorkspaceDefaults({
    check_min_score: row.workspace_default_check_min_score,
    default_review_trigger_mode: row.workspace_default_review_trigger_mode,
    default_review_level: row.workspace_default_review_level,
    default_check_pass_verdicts: row.workspace_default_check_pass_verdicts,
    default_review_drafts: row.workspace_default_review_drafts,
    default_review_enabled: row.workspace_default_review_enabled,
  });
}

/**
 * `setWorkspaceReviewDefaults`'s input: the `workspaces` columns a caller
 * names — the `default_*` review and admission answers plus the gate floor
 * (`check_min_score`, 0049). An absent key is left untouched, like
 * `setReviewConfig`; a legacy `level: null` normalizes to `'default'`.
 */
export type WorkspaceReviewDefaultPatch = {
  triggerMode?: ReviewTriggerMode;
  level?: ReviewLevel | null;
  checkPassVerdicts?: readonly PrVerdict[];
  checkMinScore?: number;
  reviewDrafts?: boolean;
  reviewEnabled?: boolean;
};

const CHECK_MIN_SCORE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'workspace.check_min_score.set', 'workspace', ?3,
         json_object('before', (SELECT CASE
                                        WHEN typeof(check_min_score) = 'integer'
                                         AND check_min_score BETWEEN ${CHECK_MIN_SCORE_MIN} AND ${CHECK_MIN_SCORE_MAX}
                                        THEN check_min_score
                                        ELSE NULL END
                                  FROM workspaces WHERE id = ?3),
                     'after', ?4),
         ?5
   WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?3 AND deleted_at IS NULL)`;

/**
 * THE writer of the workspace's review defaults (`/api/targets/defaults`),
 * including the gate floor stored in `workspaces.check_min_score`.
 *
 * Every value is validated before the first write, so an off-vocabulary value
 * leaves every column untouched. A named floor rides a `batch`: its audit row
 * reads the OLD value, so it must run before the UPDATE, in one transaction.
 * Throws `UnknownWorkspaceError` when named columns matched no live row;
 * `false` means the caller named nothing.
 */
export async function setWorkspaceReviewDefaults(
  db: TargetsStoreBatchD1,
  workspaceId: string,
  patch: WorkspaceReviewDefaultPatch,
  actor: string,
): Promise<boolean> {
  const assignments: string[] = [];
  const values: unknown[] = [];
  if (patch.triggerMode !== undefined) {
    if (!REVIEW_TRIGGER_MODES.includes(patch.triggerMode)) {
      throw new Error(
        `targets-store: default review trigger mode ${JSON.stringify(patch.triggerMode)} is not on the vocabulary (${REVIEW_TRIGGER_MODES.join(" | ")}) — zero rows written`,
      );
    }
    assignments.push("default_review_trigger_mode = ?");
    values.push(patch.triggerMode);
  }
  if (patch.level !== undefined) {
    if (patch.level !== null && !isReviewLevel(patch.level)) {
      throw new Error(
        `targets-store: default review level ${JSON.stringify(patch.level)} is not on the vocabulary (${REVIEW_LEVELS.join(" | ")}) — zero rows written`,
      );
    }
    assignments.push("default_review_level = ?");
    values.push(patch.level ?? "default");
  }
  if (patch.checkPassVerdicts !== undefined) {
    for (const verdict of patch.checkPassVerdicts) {
      if (!PR_VERDICTS.includes(verdict)) {
        throw new Error(
          `targets-store: default check gate verdict ${JSON.stringify(verdict)} is not on PR_VERDICTS (${PR_VERDICTS.join(" | ")}) — zero rows written`,
        );
      }
    }
    assignments.push("default_check_pass_verdicts = ?");
    values.push(JSON.stringify(patch.checkPassVerdicts));
  }
  if (patch.checkMinScore !== undefined) {
    if (!isCheckMinScoreValue(patch.checkMinScore)) {
      throw new Error(
        `targets-store: workspace check gate min score ${JSON.stringify(patch.checkMinScore)} is outside 0..100 — zero rows written`,
      );
    }
    assignments.push("check_min_score = ?");
    values.push(patch.checkMinScore);
  }
  if (patch.reviewDrafts !== undefined) {
    assignments.push("default_review_drafts = ?");
    values.push(patch.reviewDrafts ? 1 : 0);
  }
  if (patch.reviewEnabled !== undefined) {
    assignments.push("default_review_enabled = ?");
    values.push(patch.reviewEnabled ? 1 : 0);
  }
  if (assignments.length === 0) return false;
  const update = db.prepare(
    `UPDATE workspaces SET ${assignments.join(", ")}
      WHERE id = ? AND deleted_at IS NULL`,
  );
  const changes =
    patch.checkMinScore === undefined
      ? (await update.bind(...values, workspaceId).run()).meta.changes
      : (
          await db.batch([
            db
              .prepare(CHECK_MIN_SCORE_AUDIT_SQL)
              .bind(
                crypto.randomUUID(),
                actor,
                workspaceId,
                patch.checkMinScore,
                new Date().toISOString(),
              ),
            update.bind(...values, workspaceId),
          ])
        )[1]?.meta.changes ?? 0;
  if (changes === 0) throw new UnknownWorkspaceError(workspaceId);
  return true;
}

function ownTargetSettings(target: ReviewTargetRow): EffectiveReviewTargetSettings {
  const verdicts = storedPassVerdicts(target.check_pass_verdicts);
  return {
    triggerMode: target.review_trigger_mode,
    level: parseTargetReviewLevel(target.review_level),
    checkMinScore: isCheckMinScoreValue(target.check_min_score)
      ? target.check_min_score
      : DEFAULT_CHECK_MIN_SCORE,
    checkPassVerdicts: [...(verdicts ?? [])],
    checkPassVerdictsReadable: verdicts !== null,
    reviewDrafts: target.review_drafts !== 0,
    reviewEnabled: target.review_enabled !== 0,
  };
}

/**
 * What the target runs with (D16), resolved PER SETTING: a setting whose bit is
 * set answers from the row, every other one from the workspace defaults. The
 * defaults are computed here, every read, never copied into the row while
 * inheriting; a row shaped before 0159 keeps its 0067 global answer through
 * `reviewConfigOverrideMask`.
 */
export function effectiveTargetSettings(
  target: ReviewTargetRow,
  defaults: WorkspaceReviewDefaults,
): EffectiveReviewTargetSettings {
  const mask = reviewConfigOverrideMask(target);
  const own = ownTargetSettings(target);
  return {
    triggerMode: mask & REVIEW_CONFIG_OVERRIDE_BITS.trigger_mode ? own.triggerMode : defaults.triggerMode,
    level: mask & REVIEW_CONFIG_OVERRIDE_BITS.review_level ? own.level : defaults.level,
    checkMinScore:
      mask & REVIEW_CONFIG_OVERRIDE_BITS.check_min_score ? own.checkMinScore : defaults.checkMinScore,
    checkPassVerdicts: [
      ...(mask & REVIEW_CONFIG_OVERRIDE_BITS.check_pass_verdicts
        ? own.checkPassVerdicts
        : defaults.checkPassVerdicts),
    ],
    checkPassVerdictsReadable:
      mask & REVIEW_CONFIG_OVERRIDE_BITS.check_pass_verdicts
        ? own.checkPassVerdictsReadable
        : defaults.checkPassVerdictsReadable,
    reviewDrafts:
      mask & REVIEW_CONFIG_OVERRIDE_BITS.review_drafts ? own.reviewDrafts : defaults.reviewDrafts,
    reviewEnabled:
      mask & REVIEW_CONFIG_OVERRIDE_BITS.review_enabled ? own.reviewEnabled : defaults.reviewEnabled,
  };
}

/**
 * THE effective-settings read every lane uses (webhook trigger, review
 * execution, Check gate, settings face): the workspace defaults are read only
 * while some setting actually inherits, so a target overriding all six pays no
 * second D1 round trip for values its row already answers.
 */
export async function readEffectiveTargetSettings(
  db: TargetsStoreD1,
  target: ReviewTargetRow,
): Promise<EffectiveReviewTargetSettings> {
  return reviewConfigOverrideMask(target) === REVIEW_CONFIG_OVERRIDE_ALL
    ? ownTargetSettings(target)
    : effectiveTargetSettings(target, await getWorkspaceReviewDefaults(db, target.workspace_id));
}

/** Create the `review_targets` store over one D1 handle. */
export function createTargetsStore(db: TargetsStoreBatchD1) {
  return {
    async create(input: CreateTargetInput): Promise<CreateTargetOutcome> {
      const { write, classify } = createTargetStatements(db, input);
      // Revival, the insert and the classifier run in ONE batch, so a plan
      // change during the caller's GitHub walk cannot slip between a check and
      // the write.
      const results = await db.batch([...write, classify]);
      const written = write.reduce(
        (total, _statement, index) => total + (results[index]?.meta.changes ?? 0),
        0,
      );
      if (written > 0) {
        const row = await db
          .prepare(
            `SELECT * FROM review_targets
              WHERE workspace_id = ? AND app_id = ? AND repo_id = ? AND deleted_at IS NULL`,
          )
          .bind(input.workspaceId, input.botId, input.repoId)
          .first<ReviewTargetRow>();
        if (!row) throw new Error("targets-store: create wrote no live target row on read-back");
        return { outcome: "created", target: row };
      }
      const facts = results[write.length]?.results?.[0] as CreateTargetFacts | undefined;
      return classifyCreateTargetFacts(facts);
    },

    async getInWorkspace(workspaceId: string, targetId: string): Promise<ReviewTargetRow | null> {
      return db
        .prepare(`SELECT * FROM review_targets WHERE ${LIVE_TARGET}`)
        .bind(targetId, workspaceId)
        .first<ReviewTargetRow>();
    },

    async getInWorkspaceWithContext(
      workspaceId: string,
      targetId: string,
    ): Promise<{
      target: ReviewTargetRow;
      app: {
        id: string;
        name: string;
        github_name: string | null;
        github_slug: string | null;
        github_app_id: number;
        github_avatar_url: string | null;
      } | null;
      defaults: WorkspaceReviewDefaults;
    } | null> {
      type ContextRow = ReviewTargetRow & {
        app_row_id: string | null;
        app_raw_name: string | null;
        app_github_name: string | null;
        app_github_slug: string | null;
        app_github_app_id: number | null;
        app_github_avatar_url: string | null;
        workspace_default_check_min_score: number | null;
        workspace_default_review_trigger_mode: string | null;
        workspace_default_review_level: string | null;
        workspace_default_check_pass_verdicts: string | null;
        workspace_default_review_drafts: number | null;
        workspace_default_review_enabled: number | null;
      };
      const row = await db
        .prepare(
          `SELECT t.*,
                  b.id AS app_row_id,
                  b.name AS app_raw_name,
                  b.github_name AS app_github_name,
                  b.github_slug AS app_github_slug,
                  b.github_app_id AS app_github_app_id,
                  b.github_avatar_url AS app_github_avatar_url,
                  w.check_min_score AS workspace_default_check_min_score,
                  w.default_review_trigger_mode AS workspace_default_review_trigger_mode,
                  w.default_review_level AS workspace_default_review_level,
                  w.default_check_pass_verdicts AS workspace_default_check_pass_verdicts,
                  w.default_review_drafts AS workspace_default_review_drafts,
                  w.default_review_enabled AS workspace_default_review_enabled
             FROM review_targets t
             LEFT JOIN github_apps b ON b.id = t.app_id AND b.deleted_at IS NULL
                  AND EXISTS (SELECT 1 FROM app_workspaces aw
                                JOIN workspaces aws ON aws.id = aw.workspace_id AND aws.deleted_at IS NULL
                               WHERE aw.app_id = b.id)
             LEFT JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
            WHERE t.id = ? AND t.workspace_id = ? AND t.deleted_at IS NULL`,
        )
        .bind(targetId, workspaceId)
        .first<ContextRow>();
      if (row === null) return null;
      const defaults =
        row.workspace_default_review_trigger_mode === null
          ? parseWorkspaceDefaults(null)
          : parseWorkspaceDefaults({
              check_min_score: row.workspace_default_check_min_score,
              default_review_trigger_mode: row.workspace_default_review_trigger_mode,
              default_review_level: row.workspace_default_review_level,
              default_check_pass_verdicts: row.workspace_default_check_pass_verdicts,
              default_review_drafts: row.workspace_default_review_drafts,
              default_review_enabled: row.workspace_default_review_enabled,
            });
      const app =
        row.app_row_id !== null && row.app_github_app_id !== null
          ? {
              id: row.app_row_id,
              name: row.app_raw_name ?? "",
              github_name: row.app_github_name,
              github_slug: row.app_github_slug,
              github_app_id: row.app_github_app_id,
              github_avatar_url: row.app_github_avatar_url,
            }
          : null;
      const target: ReviewTargetRow = {
        id: row.id,
        workspace_id: row.workspace_id,
        app_id: row.app_id,
        name: row.name,
        repo_id: row.repo_id,
        repo_owner: row.repo_owner,
        repo_name: row.repo_name,
        follow_workspace_defaults: row.follow_workspace_defaults,
        review_config_override_mask: row.review_config_override_mask,
        review_enabled: row.review_enabled,
        review_drafts: row.review_drafts,
        review_trigger_mode: row.review_trigger_mode,
        review_level: row.review_level,
        check_min_score: row.check_min_score,
        check_pass_verdicts: row.check_pass_verdicts,
        created_by: row.created_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        deleted_at: row.deleted_at,
      };
      return { target, app, defaults };
    },

    countLiveStatement(workspaceId: string): TargetsStoreStatement {
      return db
        .prepare(
          `SELECT COUNT(*) AS n FROM review_targets
            WHERE workspace_id = ? AND deleted_at IS NULL`,
        )
        .bind(workspaceId);
    },

    listLiveStatement(workspaceId: string): TargetsStoreStatement {
      return db
        .prepare(
          `SELECT * FROM review_targets
           WHERE workspace_id = ? AND deleted_at IS NULL
           ORDER BY created_at DESC, id`,
        )
        .bind(workspaceId);
    },

    async listLive(workspaceId: string): Promise<ReviewTargetRow[]> {
      const res = await db
        .prepare(
          `SELECT * FROM review_targets
           WHERE workspace_id = ? AND deleted_at IS NULL
           ORDER BY created_at DESC, id`,
        )
        .bind(workspaceId)
        .all<ReviewTargetRow>();
      return res.results;
    },

    listLiveForBotInWorkspaceStatement(workspaceId: string, botId: string): TargetsStoreStatement {
      return db
        .prepare(
          `SELECT * FROM review_targets
           WHERE app_id = ? AND workspace_id = ? AND deleted_at IS NULL
           ORDER BY created_at, id`,
        )
        .bind(botId, workspaceId);
    },

    async listLiveWithApp(workspaceId: string): Promise<LiveTargetListRow[]> {
      const res = await db
        .prepare(
          `SELECT t.*,
                  COALESCE(b.github_name, b.github_slug, CAST(b.github_app_id AS TEXT)) AS app_name,
                  rs.last_reviewed_at AS last_reviewed_at,
                  COALESCE(rs.reviews_total, 0) AS reviews_total,
                  COALESCE(rs.reviews_7d, 0) AS reviews_7d,
                  w.check_min_score AS workspace_default_check_min_score,
                  w.default_review_trigger_mode AS workspace_default_review_trigger_mode,
                  w.default_review_level AS workspace_default_review_level,
                  w.default_check_pass_verdicts AS workspace_default_check_pass_verdicts,
                  w.default_review_drafts AS workspace_default_review_drafts,
                  w.default_review_enabled AS workspace_default_review_enabled
             FROM review_targets t
             LEFT JOIN github_apps b ON b.id = t.app_id AND b.deleted_at IS NULL
             LEFT JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
             LEFT JOIN (
               SELECT r.target_id,
                      MAX(r.reviewed_at) AS last_reviewed_at,
                      COUNT(*) AS reviews_total,
                      SUM(CASE WHEN r.reviewed_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS reviews_7d
                 FROM reviews r
                WHERE r.target_id IN (
                  SELECT rt.id FROM review_targets rt WHERE rt.workspace_id = ?1 AND rt.deleted_at IS NULL
                )
                GROUP BY r.target_id
             ) rs ON rs.target_id = t.id
            WHERE t.workspace_id = ?1 AND t.deleted_at IS NULL
            ORDER BY (last_reviewed_at IS NULL), last_reviewed_at DESC, t.id`,
        )
        .bind(workspaceId)
        .all<LiveTargetListRow>();
      return res.results;
    },

    async listLiveByBot(botId: string): Promise<ReviewTargetRow[]> {
      const res = await db
        .prepare(
          `SELECT * FROM review_targets
           WHERE app_id = ? AND deleted_at IS NULL
           ORDER BY created_at, id`,
        )
        .bind(botId)
        .all<ReviewTargetRow>();
      return res.results;
    },

    /**
     * The live targets ONE workspace holds on this App. The add-repository
     * dialog's "already added" answer is workspace-scoped, so its route reads
     * this instead of every workspace's rows.
     */
    async listLiveByWorkspaceBot(appId: string, workspaceId: string): Promise<ReviewTargetRow[]> {
      const res = await db
        .prepare(
          `SELECT * FROM review_targets
            WHERE app_id = ?1 AND workspace_id = ?2 AND deleted_at IS NULL
            ORDER BY created_at, id`,
        )
        .bind(appId, workspaceId)
        .all<ReviewTargetRow>();
      return res.results;
    },

    /**
     * The READ half of delivery resolution: pick the candidate target for
     * `repo` and say what identity binding it still needs, writing NOTHING.
     * The webhook resolver runs the delivery admission (`canUseRepo`) between
     * this read and `bindRepoIdentity`, so an unauthorized delivery can never
     * write an identity onto a row — not even the all-null placeholder's.
     * Candidates: the live row holding `repo.id` (binding "none" when the
     * names already match, "rename" to refresh them), else the one live row
     * matching owner/name with `repo_id IS NULL` ("claim"; two candidates
     * refuse), else — with an id only — the bot's single all-null row
     * ("claim"). A null-id payload resolves a null-identity candidate only and
     * never claims (R2).
     */
    async selectByRepo(
      botId: string,
      repo: { id: number | null; owner: string; name: string },
    ): Promise<{ target: ReviewTargetRow; binding: "none" | "rename" | "claim" } | null> {
      if (repo.id !== null) {
        const hit = await db
          .prepare(
            `SELECT * FROM review_targets
             WHERE app_id = ? AND repo_id = ? AND deleted_at IS NULL
             ORDER BY created_at, id LIMIT 1`,
          )
          .bind(botId, repo.id)
          .first<ReviewTargetRow>();
        if (hit) {
          return {
            target: hit,
            binding: hit.repo_owner === repo.owner && hit.repo_name === repo.name ? "none" : "rename",
          };
        }
      }
      const unclaimed = await db
        .prepare(
          `SELECT * FROM review_targets
            WHERE app_id = ? AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
              AND repo_id IS NULL AND deleted_at IS NULL
            ORDER BY created_at, id
            LIMIT 2`,
        )
        .bind(botId, repo.owner, repo.name)
        .all<ReviewTargetRow>();
      if (unclaimed.results.length > 1) return null;
      if (unclaimed.results[0]) return { target: unclaimed.results[0], binding: repo.id === null ? "none" : "claim" };
      if (repo.id === null) return null;
      const placeholders = await db
        .prepare(
          `SELECT * FROM review_targets
            WHERE app_id = ?
              AND repo_id IS NULL AND repo_owner IS NULL AND repo_name IS NULL
              AND deleted_at IS NULL
            ORDER BY created_at, id`,
        )
        .bind(botId)
        .all<ReviewTargetRow>();
      if (placeholders.results.length !== 1) return null;
      return { target: placeholders.results[0]!, binding: "claim" };
    },

    /**
     * The WRITE half of delivery resolution, run only after the resolver's
     * delivery admission passed: apply the binding `selectByRepo` named, under
     * the same uniqueness checks the one-shot resolver used AND the full
     * admission predicate re-checked at the write itself — a known-removal
     * (or a detached installation) landing between the check and the write finds
     * the UPDATE already guarded and binds nothing. A lost race (zero
     * changes) answers null so the caller drops the delivery like a miss
     * instead of attributing it. The all-NULL placeholder is stricter than the
     * rest: it takes an identity only under standing admission (owner or live
     * legacy binding), exactly like the read that admitted the delivery.
     */
    async bindRepoIdentity(
      botId: string,
      candidate: { target: ReviewTargetRow; binding: "none" | "rename" | "claim" },
      repo: { id: number | null; owner: string; name: string },
      installationId: number | null,
    ): Promise<ReviewTargetRow | null> {
      const { target, binding } = candidate;
      // The admission predicate's placeholders continue each statement's own
      // numbering: rename binds ?1-3, so it reads ?4-6; the placeholder claim
      // already binds ?1-7 and reads ?8-10 for its standing admission; the
      // name-only claim binds ?1-5 and reads ?6-8. (app, installation,
      // workspace) in that order.
      const admissionBind = [botId, installationId, target.workspace_id];
      if (binding === "none") return target;
      if (binding === "rename") {
        const renamed = await db
          .prepare(
            `UPDATE review_targets SET repo_owner = ?, repo_name = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE id = ? AND deleted_at IS NULL
               AND ${repoAdmissionSql("?4", "?5", "?6")}`,
          )
          .bind(repo.owner, repo.name, target.id, ...admissionBind)
          .run();
        if (renamed.meta.changes === 0) return null;
        return { ...target, repo_owner: repo.owner, repo_name: repo.name };
      }
      const claimed =
        target.repo_owner === null
          ? await db
              .prepare(
                `UPDATE review_targets
                    SET repo_id = ?, repo_owner = ?, repo_name = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
                  WHERE app_id = ?
                    AND id = ? AND repo_id IS NULL AND repo_owner IS NULL AND repo_name IS NULL
                    AND deleted_at IS NULL
                    AND (SELECT COUNT(*) FROM review_targets x
                          WHERE x.app_id = ? AND x.repo_id IS NULL
                            AND x.repo_owner IS NULL AND x.repo_name IS NULL
                            AND x.deleted_at IS NULL) = 1
                    AND NOT EXISTS (SELECT 1 FROM review_targets y
                                     WHERE y.app_id = review_targets.app_id
                                       AND y.repo_id = ? AND y.deleted_at IS NULL)
                    AND ${liveWorkspaceAndLiveInstallationSql("?8", "?9", "?10")}
                    AND ${standingAdmissionSql("?8", "?9", "?10")}`,
              )
              .bind(
                repo.id,
                repo.owner,
                repo.name,
                botId,
                target.id,
                botId,
                repo.id,
                ...admissionBind,
              )
              .run()
          : await db
              .prepare(
                `UPDATE review_targets
                    SET repo_id = ?, repo_owner = ?, repo_name = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
                  WHERE id = ? AND repo_id IS NULL AND deleted_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM review_targets x
                                     WHERE x.app_id = review_targets.app_id
                                       AND x.repo_id = ? AND x.deleted_at IS NULL)
                    AND ${repoAdmissionSql("?6", "?7", "?8")}`,
              )
              .bind(repo.id, repo.owner, repo.name, target.id, repo.id, ...admissionBind)
              .run();
      if (claimed.meta.changes === 0) return null;
      return db
        .prepare(`SELECT * FROM review_targets WHERE id = ? AND deleted_at IS NULL`)
        .bind(target.id)
        .first<ReviewTargetRow>();
    },

    async getForExecution(targetId: string): Promise<ReviewTargetRow | null> {
      return db
        .prepare(
          `SELECT t.*, w.check_min_score AS workspace_check_min_score,
                  w.default_review_trigger_mode AS workspace_default_review_trigger_mode,
                  w.default_review_level AS workspace_default_review_level,
                  w.default_check_pass_verdicts AS workspace_default_check_pass_verdicts,
                  w.default_review_drafts AS workspace_default_review_drafts,
                  w.default_review_enabled AS workspace_default_review_enabled
             FROM review_targets t
             LEFT JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
            WHERE t.id = ? AND t.deleted_at IS NULL`,
        )
        .bind(targetId)
        .first<ReviewTargetRow>();
    },

    async setReviewEnabled(
      workspaceId: string,
      targetId: string,
      enabled: boolean,
    ): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE review_targets
              SET review_enabled = ?,
                  review_config_override_mask = review_config_override_mask | ${REVIEW_CONFIG_OVERRIDE_BITS.review_enabled},
                  updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
            WHERE ${LIVE_TARGET}`,
        )
        .bind(enabled ? 1 : 0, targetId, workspaceId)
        .run();
      return res.meta.changes > 0;
    },

    async setReviewConfig(
      workspaceId: string,
      targetId: string,
      config: TargetReviewConfig,
    ): Promise<boolean> {
      const assignments: string[] = [];
      const values: unknown[] = [];
      let setBits = 0;
      let clearBits = 0;
      if (config.triggerMode !== undefined) {
        if (!REVIEW_TRIGGER_MODES.includes(config.triggerMode)) {
          throw new Error(
            `targets-store: review trigger mode ${JSON.stringify(config.triggerMode)} is not on the vocabulary (${REVIEW_TRIGGER_MODES.join(" | ")}) — zero rows written`,
          );
        }
        assignments.push("review_trigger_mode = ?");
        values.push(config.triggerMode);
        setBits |= REVIEW_CONFIG_OVERRIDE_BITS.trigger_mode;
      }
      if (config.level !== undefined) {
        if (config.level !== null && !isReviewLevel(config.level)) {
          throw new Error(
            `targets-store: review level ${JSON.stringify(config.level)} is not on the vocabulary (${REVIEW_LEVELS.join(" | ")}) — zero rows written`,
          );
        }
        assignments.push("review_level = ?");
        values.push(config.level);
        setBits |= REVIEW_CONFIG_OVERRIDE_BITS.review_level;
      }
      if (config.checkMinScore !== undefined) {
        if (!isCheckMinScoreValue(config.checkMinScore)) {
          throw new Error(
            `targets-store: check gate min score ${JSON.stringify(config.checkMinScore)} is outside 0..100 — zero rows written`,
          );
        }
        assignments.push("check_min_score = ?");
        values.push(config.checkMinScore);
        setBits |= GATE_OVERRIDE_BITS;
      }
      if (config.checkPassVerdicts !== undefined) {
        for (const verdict of config.checkPassVerdicts) {
          if (!PR_VERDICTS.includes(verdict)) {
            throw new Error(
              `targets-store: check gate verdict ${JSON.stringify(verdict)} is not on PR_VERDICTS (${PR_VERDICTS.join(" | ")}) — zero rows written`,
            );
          }
        }
        assignments.push("check_pass_verdicts = ?");
        values.push(JSON.stringify(config.checkPassVerdicts));
        setBits |= GATE_OVERRIDE_BITS;
      }
      if (config.reviewDrafts !== undefined) {
        assignments.push("review_drafts = ?");
        values.push(config.reviewDrafts ? 1 : 0);
        setBits |= REVIEW_CONFIG_OVERRIDE_BITS.review_drafts;
      }
      if (config.reviewEnabled !== undefined) {
        assignments.push("review_enabled = ?");
        values.push(config.reviewEnabled ? 1 : 0);
        setBits |= REVIEW_CONFIG_OVERRIDE_BITS.review_enabled;
      }
      for (const key of config.restore ?? []) {
        if (!Object.hasOwn(REVIEW_CONFIG_OVERRIDE_BITS, key)) {
          throw new Error(
            `targets-store: restore key ${JSON.stringify(key)} is not a review config override (${Object.keys(REVIEW_CONFIG_OVERRIDE_BITS).join(" | ")}) — zero rows written`,
          );
        }
        clearBits |=
          key === "check_min_score" || key === "check_pass_verdicts"
            ? GATE_OVERRIDE_BITS
            : REVIEW_CONFIG_OVERRIDE_BITS[key];
      }
      if (config.follow !== undefined) {
        // The legacy global switch states the mask outright and wins over bits.
        assignments.unshift("review_config_override_mask = ?");
        values.unshift(config.follow === 1 ? 0 : REVIEW_CONFIG_OVERRIDE_ALL);
      } else if (setBits !== 0 || clearBits !== 0) {
        assignments.push("review_config_override_mask = (review_config_override_mask | ?) & ?");
        values.push(setBits, REVIEW_CONFIG_OVERRIDE_ALL & ~clearBits);
      }
      if (assignments.length === 0) return false;
      const res = await db
        .prepare(
          `UPDATE review_targets SET ${assignments.join(", ")}, updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
           WHERE ${LIVE_TARGET}`,
        )
        .bind(...values, targetId, workspaceId)
        .run();
      return res.meta.changes > 0;
    },

    /**
     * Detach, not delete: in ONE batch the live workspace target is
     * soft-deleted, and the live row IS the ownership fact — there is no
     * second claim surface to release. The installation association
     * (`workspace_installations`), the App chain and every historical
     * review/PR/finding/failure row stay: they keep `target_id` for the
     * revival a re-add performs.
     *
     * The guard lives INSIDE the batch: the soft-delete re-checks that the
     * actor still holds a live owner/admin membership, so a demotion between
     * the route's check and this write changes zero rows, and it requires the
     * row's `updated_at` to still equal the caller's lookup stamp, so a detach
     * followed by a revival between lookup and batch also changes zero rows.
     * The probe names a zero-change refusal as `forbidden` (lost authority)
     * vs `not_found` (already gone or superseded).
     */
    async remove(
      workspaceId: string,
      targetId: string,
      actorUserId: string,
      expectedUpdatedAt: string,
    ): Promise<"removed" | "not_found" | "forbidden"> {
      const results = await db.batch([
        db
          .prepare(
            `UPDATE review_targets SET deleted_at = datetime('now'), updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
             WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL AND updated_at = ?
               AND EXISTS (SELECT 1 FROM workspace_members wm
                             JOIN workspaces ws ON ws.id = wm.workspace_id AND ws.deleted_at IS NULL
                            WHERE wm.workspace_id = review_targets.workspace_id
                              AND wm.user_id = ? AND wm.role IN ('owner','admin'))`,
          )
          .bind(targetId, workspaceId, expectedUpdatedAt, actorUserId),
        db
          .prepare(
            `SELECT EXISTS (SELECT 1 FROM workspace_members wm
                              JOIN workspaces ws ON ws.id = wm.workspace_id AND ws.deleted_at IS NULL
                             WHERE wm.workspace_id = ? AND wm.user_id = ? AND wm.role IN ('owner','admin')) AS manager`,
          )
          .bind(workspaceId, actorUserId),
      ]);
      if ((results[0]?.meta.changes ?? 0) > 0) return "removed";
      const verdict = results[1]?.results?.[0] as { manager: number } | undefined;
      return verdict?.manager === 1 ? "not_found" : "forbidden";
    },
  };
}
