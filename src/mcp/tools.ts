import { PR_REVIEW_CATEGORIES, type PrReviewCategory } from "@mstar-harness/engine/review-qc";
import { z } from "zod";
import { clampWindow, createInsightsStore } from "../dashboard/insights-store";
import { buildAgentFixPrompt, GITHUB_COMMENT_MAX_CHARS, type AgentFixPromptPr } from "../pipeline/fix-prompt";
import type { ReviewFinding } from "../review/schema";
import type { D1Like } from "../store/types";
import type { WorkspaceMcpTokenScopes } from "../store/workspace-mcp-tokens";
import {
  FINDING_FEEDBACK_NOTE_MAX_CHARS,
  FINDING_FEEDBACK_SIGNALS,
  listFeedbackPromotionCandidates,
  recordFindingFeedback,
} from "../store/finding-feedback";
import { readTargetReviewRules, readWorkspaceReviewRules } from "../store/review-rules-policy";
import type { Env } from "../worker/env";
import { triggerMcpRerun } from "./rerun";

/** Runtime context every MCP tool receives: the authenticated workspace is fixed. */
export type McpToolContext = {
  db: D1Like;
  workspaceId: string;
  tokenId: string;
  scopes: WorkspaceMcpTokenScopes;
  env: Env;
  waitUntil?: (promise: Promise<unknown>) => void;
};

/** MCP 2025-03-26 tool annotations. */
export type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

/** One MCP tool: JSON Schema for discovery, Zod validation + run for execution. */
export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
  run: (ctx: McpToolContext, args: unknown) => Promise<unknown>;
};

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MERGE_CLASSES = ["must-fix", "should-fix", "may-fix", "nit"] as const;
const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const DEFAULT_REPOSITORY_LIMIT = 50;
const DEFAULT_PULL_REQUEST_LIMIT = 30;
const DEFAULT_FINDINGS_LIMIT = 50;
const FINDINGS_PER_PR_LIMIT = 100;
const REVIEWS_PER_PR_LIMIT = 20;

const listRepositoriesArgs = z.object({
  limit: z.number().int().min(1).max(100).optional(),
});

const listPullRequestsArgs = z.object({
  owner: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const getPrReviewArgs = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
});

const listOpenFindingsArgs = z.object({
  owner: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  prNumber: z.number().int().positive().optional(),
  mergeClass: z.enum(MERGE_CLASSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const getFixPromptArgs = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  includeNit: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(GITHUB_COMMENT_MAX_CHARS).optional(),
});

const getQualityInsightsArgs = z.object({
  windowDays: z.number().int().min(1).max(90).optional(),
  repo: z.string().regex(REPO_PATTERN).optional(),
});

const getReviewRulesArgs = z
  .object({
    owner: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
  })
  .refine((args) => (args.owner === undefined) === (args.repo === undefined), {
    message: "owner and repo must be provided together",
  });

const recordFindingFeedbackArgs = z.object({
  reviewFindingId: z.string().min(1),
  signal: z.enum(FINDING_FEEDBACK_SIGNALS),
  note: z.string().max(FINDING_FEEDBACK_NOTE_MAX_CHARS).optional(),
});

const listFeedbackCandidatesArgs = z
  .object({
    owner: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .refine((args) => (args.owner === undefined) === (args.repo === undefined), {
    message: "owner and repo must be provided together",
  });

const triggerRerunArgs = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  targetId: z.string().min(1).optional(),
});

type RepositoryRow = {
  id: string;
  name: string;
  owner: string | null;
  repo: string | null;
  reviewEnabled: number;
  reviewLevel: string | null;
  createdAt: string;
};

type PullRequestListRow = {
  owner: string;
  repo: string;
  prNumber: number;
  title: string | null;
  state: string;
  headSha: string | null;
  lastSeenAt: string;
  latestReviewJson: string | null;
};

type PullRequestHeadSummaryRow = {
  owner: string;
  repo: string;
  prNumber: number;
  title: string | null;
  state: string;
  headSha: string | null;
};

type PullRequestReviewRow = {
  id: string;
  verdict: string;
  summaryMd: string | null;
  reviewedAt: string;
  headSha: string;
  round: number;
};

type FindingRow = {
  id: string;
  owner: string;
  repo: string;
  prNumber: number;
  findingId: string;
  mergeClass: string | null;
  title: string | null;
  filePath: string | null;
  lineStart: number | null;
  body: string | null;
  state: string;
  firstSeenRound: number;
  lastSeenRound: number;
  createdMs: number;
};

function mapFinding(row: FindingRow) {
  return {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.prNumber,
    findingId: row.findingId,
    mergeClass: row.mergeClass,
    severity: row.mergeClass,
    title: row.title,
    filePath: row.filePath,
    lineStart: row.lineStart,
    body: row.body,
    state: row.state,
    firstSeenRound: row.firstSeenRound,
    lastSeenRound: row.lastSeenRound,
    createdAt: new Date(row.createdMs).toISOString(),
  };
}

async function listRepositories(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = listRepositoriesArgs.parse(rawArgs ?? {});
  const limit = args.limit ?? DEFAULT_REPOSITORY_LIMIT;
  const { results } = await ctx.db
    .prepare(
      `SELECT id, name, repo_owner AS owner, repo_name AS repo,
              review_enabled AS reviewEnabled, review_level AS reviewLevel,
              created_at AS createdAt
         FROM review_targets
        WHERE workspace_id = ?1 AND deleted_at IS NULL
        ORDER BY created_at DESC, id DESC
        LIMIT ?2`,
    )
    .bind(ctx.workspaceId, limit)
    .all<RepositoryRow>();
  return {
    repositories: results.map((row) => ({
      id: row.id,
      name: row.name,
      owner: row.owner,
      repo: row.repo,
      reviewEnabled: row.reviewEnabled === 1,
      reviewLevel: row.reviewLevel,
      createdAt: row.createdAt,
    })),
  };
}

async function listPullRequests(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = listPullRequestsArgs.parse(rawArgs ?? {});
  const limit = args.limit ?? DEFAULT_PULL_REQUEST_LIMIT;
  const predicates = ["t.workspace_id = ?1", "t.deleted_at IS NULL"];
  const binds: Array<string | number> = [ctx.workspaceId];
  if (args.owner !== undefined) {
    binds.push(args.owner);
    predicates.push(`p.owner = ?${binds.length}`);
  }
  if (args.repo !== undefined) {
    binds.push(args.repo);
    predicates.push(`p.repo = ?${binds.length}`);
  }
  binds.push(limit);
  const limitParam = `?${binds.length}`;
  const { results } = await ctx.db
    .prepare(
      `SELECT p.owner, p.repo, p.pr_number AS prNumber, p.title, p.state,
              p.head_sha AS headSha, p.last_seen_at AS lastSeenAt,
              (SELECT json_object('verdict', r.verdict, 'reviewed_at', r.reviewed_at)
                 FROM reviews r
                WHERE r.target_id = p.target_id
                  AND r.owner = p.owner AND r.repo = p.repo AND r.pr_number = p.pr_number
                ORDER BY r.reviewed_at DESC, r.rowid DESC
                LIMIT 1) AS latestReviewJson
         FROM pull_requests p
         JOIN review_targets t ON t.id = p.target_id
        WHERE ${predicates.join(" AND ")}
        ORDER BY p.last_seen_at DESC, p.pr_number DESC
        LIMIT ${limitParam}`,
    )
    .bind(...binds)
    .all<PullRequestListRow>();
  return {
    pull_requests: results.map((row) => {
      const latest =
        row.latestReviewJson === null
          ? null
          : (JSON.parse(row.latestReviewJson) as { verdict: string; reviewed_at: string });
      return {
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        title: row.title,
        state: row.state,
        headSha: row.headSha,
        lastSeenAt: row.lastSeenAt,
        latestVerdict: latest?.verdict ?? null,
        latestReviewedAt: latest?.reviewed_at ?? null,
      };
    }),
  };
}

async function getPrReview(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = getPrReviewArgs.parse(rawArgs ?? {});
  const head = await ctx.db
    .prepare(
      `SELECT p.owner, p.repo, p.pr_number AS prNumber, p.title, p.state,
              p.head_sha AS headSha
         FROM pull_requests p
         JOIN review_targets t ON t.id = p.target_id
        WHERE t.workspace_id = ?1 AND t.deleted_at IS NULL
          AND p.owner = ?2 AND p.repo = ?3 AND p.pr_number = ?4
        ORDER BY p.last_seen_at DESC
        LIMIT 1`,
    )
    .bind(ctx.workspaceId, args.owner, args.repo, args.prNumber)
    .first<PullRequestHeadSummaryRow>();
  if (head === null) return { found: false };

  const [reviewsResult, findingsResult] = await ctx.db.batch([
    ctx.db
      .prepare(
        `SELECT x.id, x.verdict, x.summary_md AS summaryMd, x.reviewed_at AS reviewedAt,
                x.head_sha AS headSha, x.round
           FROM (SELECT r.id, r.rowid AS rid, r.verdict, r.summary_md, r.reviewed_at, r.head_sha,
                        COALESCE(r.round, ROW_NUMBER() OVER (ORDER BY r.reviewed_at ASC, r.rowid ASC)) AS round
                   FROM reviews r
                   JOIN review_targets t ON t.id = r.target_id
                  WHERE t.workspace_id = ?1 AND t.deleted_at IS NULL
                    AND r.owner = ?2 AND r.repo = ?3 AND r.pr_number = ?4) x
          ORDER BY x.reviewed_at DESC, x.rid DESC
          LIMIT ?5`,
      )
      .bind(ctx.workspaceId, args.owner, args.repo, args.prNumber, REVIEWS_PER_PR_LIMIT),
    ctx.db
      .prepare(
        `SELECT rf.id, rf.owner, rf.repo, rf.pr_number AS prNumber, rf.finding_id AS findingId,
                json_extract(rf.original_json, '$.mergeClass') AS mergeClass,
                json_extract(rf.original_json, '$.title') AS title,
                json_extract(rf.original_json, '$.filePath') AS filePath,
                json_extract(rf.original_json, '$.lineStart') AS lineStart,
                json_extract(rf.original_json, '$.body') AS body,
                rf.state, rf.first_seen_round AS firstSeenRound, rf.last_seen_round AS lastSeenRound,
                rf.created_ms AS createdMs
           FROM review_findings rf
           JOIN review_targets t ON t.id = rf.target_id
          WHERE t.workspace_id = ?1 AND t.deleted_at IS NULL
            AND rf.owner = ?2 AND rf.repo = ?3 AND rf.pr_number = ?4
            AND rf.state = 'open'
          ORDER BY rf.created_ms DESC, rf.rowid DESC
          LIMIT ?5`,
      )
      .bind(ctx.workspaceId, args.owner, args.repo, args.prNumber, FINDINGS_PER_PR_LIMIT),
  ]);

  const reviews = ((reviewsResult?.results ?? []) as PullRequestReviewRow[]).map((row) => ({
    id: row.id,
    verdict: row.verdict,
    summaryMd: row.summaryMd,
    reviewedAt: row.reviewedAt,
    headSha: row.headSha,
    round: row.round,
  }));
  const latestReview = reviews[0] ?? null;
  const findings = ((findingsResult?.results ?? []) as FindingRow[]).map(mapFinding);

  return {
    found: true,
    owner: head.owner,
    repo: head.repo,
    prNumber: head.prNumber,
    title: head.title,
    state: head.state,
    headSha: head.headSha,
    latestReview,
    reviews,
    findings,
    round: latestReview?.round ?? null,
  };
}

async function listOpenFindings(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = listOpenFindingsArgs.parse(rawArgs ?? {});
  const limit = args.limit ?? DEFAULT_FINDINGS_LIMIT;
  const predicates = ["t.workspace_id = ?1", "t.deleted_at IS NULL", "rf.state = 'open'"];
  const binds: Array<string | number> = [ctx.workspaceId];
  if (args.owner !== undefined) {
    binds.push(args.owner);
    predicates.push(`rf.owner = ?${binds.length}`);
  }
  if (args.repo !== undefined) {
    binds.push(args.repo);
    predicates.push(`rf.repo = ?${binds.length}`);
  }
  if (args.prNumber !== undefined) {
    binds.push(args.prNumber);
    predicates.push(`rf.pr_number = ?${binds.length}`);
  }
  if (args.mergeClass !== undefined) {
    binds.push(args.mergeClass);
    predicates.push(`json_extract(rf.original_json, '$.mergeClass') = ?${binds.length}`);
  }
  binds.push(limit);
  const { results } = await ctx.db
    .prepare(
      `SELECT rf.id, rf.owner, rf.repo, rf.pr_number AS prNumber, rf.finding_id AS findingId,
              json_extract(rf.original_json, '$.mergeClass') AS mergeClass,
              json_extract(rf.original_json, '$.title') AS title,
              json_extract(rf.original_json, '$.filePath') AS filePath,
              json_extract(rf.original_json, '$.lineStart') AS lineStart,
              json_extract(rf.original_json, '$.body') AS body,
              rf.state, rf.first_seen_round AS firstSeenRound, rf.last_seen_round AS lastSeenRound,
              rf.created_ms AS createdMs
         FROM review_findings rf
         JOIN review_targets t ON t.id = rf.target_id
        WHERE ${predicates.join(" AND ")}
        ORDER BY rf.created_ms DESC, rf.rowid DESC
        LIMIT ?${binds.length}`,
    )
    .bind(...binds)
    .all<FindingRow>();
  return { findings: results.map(mapFinding) };
}

function isMergeClass(value: unknown): value is ReviewFinding["mergeClass"] {
  return typeof value === "string" && (MERGE_CLASSES as readonly string[]).includes(value);
}

/**
 * `review_findings.original_json` stores camelCase `OriginalFinding`, while
 * `buildAgentFixPrompt` consumes snake_case `ReviewFinding`; map explicitly.
 */
function mapOriginalFinding(originalJson: string): ReviewFinding | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(originalJson);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const source = parsed as Record<string, unknown>;
  if (!isMergeClass(source.mergeClass)) return null;
  if (typeof source.title !== "string" || source.title.trim() === "") return null;
  if (typeof source.body !== "string" || source.body.trim() === "") return null;
  const category =
    typeof source.category === "string" && (PR_REVIEW_CATEGORIES as readonly string[]).includes(source.category)
      ? (source.category as PrReviewCategory)
      : undefined;
  const filePath = typeof source.filePath === "string" ? source.filePath : null;
  const lineStart = typeof source.lineStart === "number" ? source.lineStart : null;
  const lineEnd = typeof source.lineEnd === "number" ? source.lineEnd : null;
  return {
    mergeClass: source.mergeClass,
    ...(category !== undefined ? { category } : {}),
    file_path: filePath,
    line_start: lineStart,
    line_end: lineEnd,
    title: source.title,
    body: source.body,
  };
}

async function getFixPrompt(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = getFixPromptArgs.parse(rawArgs ?? {});
  const prRow = await ctx.db
    .prepare(
      `SELECT p.owner, p.repo, p.pr_number AS prNumber, p.head_sha AS headSha
         FROM pull_requests p
         JOIN review_targets t ON t.id = p.target_id
        WHERE t.workspace_id = ?1 AND t.deleted_at IS NULL
          AND p.owner = ?2 AND p.repo = ?3 AND p.pr_number = ?4
        ORDER BY p.last_seen_at DESC
        LIMIT 1`,
    )
    .bind(ctx.workspaceId, args.owner, args.repo, args.prNumber)
    .first<{ owner: string; repo: string; prNumber: number; headSha: string | null }>();
  if (prRow === null) return { prompt: null, pr: null };

  const { results } = await ctx.db
    .prepare(
      `SELECT rf.original_json AS originalJson
         FROM review_findings rf
         JOIN review_targets t ON t.id = rf.target_id
        WHERE t.workspace_id = ?1 AND t.deleted_at IS NULL
          AND rf.owner = ?2 AND rf.repo = ?3 AND rf.pr_number = ?4
          AND rf.state = 'open'
        ORDER BY rf.created_ms DESC, rf.rowid DESC`,
    )
    .bind(ctx.workspaceId, args.owner, args.repo, args.prNumber)
    .all<{ originalJson: string }>();

  const findings: ReviewFinding[] = [];
  for (const row of results) {
    const mapped = mapOriginalFinding(row.originalJson);
    if (mapped !== null) findings.push(mapped);
  }

  const pr: AgentFixPromptPr = {
    owner: prRow.owner,
    repo: prRow.repo,
    prNumber: prRow.prNumber,
    headSha: prRow.headSha ?? "",
  };
  const maxChars = Math.min(args.maxChars ?? GITHUB_COMMENT_MAX_CHARS, GITHUB_COMMENT_MAX_CHARS);
  const prompt = buildAgentFixPrompt({
    pr,
    findings,
    includeNit: args.includeNit,
    maxChars,
  });
  return { prompt, pr };
}

async function getQualityInsights(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = getQualityInsightsArgs.parse(rawArgs ?? {});
  let repoFilter: { owner: string; repo: string } | undefined;
  let rawRepo: string | undefined;
  if (args.repo !== undefined) {
    const slash = args.repo.indexOf("/");
    repoFilter = { owner: args.repo.slice(0, slash), repo: args.repo.slice(slash + 1) };
    rawRepo = args.repo;
  }
  const insights = await createInsightsStore(ctx.db, {
    kind: "workspace",
    workspaceId: ctx.workspaceId,
    windowDays: args.windowDays,
    repo: repoFilter,
    includeRepos: true,
  });
  return {
    window_days: clampWindow(args.windowDays),
    ...(rawRepo !== undefined ? { repo: rawRepo } : {}),
    reviews_total: insights.reviewsTotal,
    findings_by_severity: insights.findingsBySeverity,
    verdict_distribution: insights.verdictDistribution,
    weekly_trend: insights.weeklyTrend,
    daily_trend: insights.dailyTrend,
    findings_distribution: insights.findingsDistribution,
    repos: insights.repos,
    quality_metrics: insights.qualityMetrics,
    calibration: insights.calibration,
  };
}

type UniqueLiveTarget = { id: string; owner: string; repo: string };

async function resolveUniqueLiveTarget(
  db: D1Like,
  workspaceId: string,
  owner: string,
  repo: string,
): Promise<UniqueLiveTarget> {
  const { results } = await db
    .prepare(
      `SELECT id, repo_owner AS owner, repo_name AS repo
         FROM review_targets
        WHERE workspace_id = ?1 AND deleted_at IS NULL
          AND repo_owner = ?2 AND repo_name = ?3`,
    )
    .bind(workspaceId, owner, repo)
    .all<UniqueLiveTarget>();
  if (results.length === 0) throw new Error(`Target not found: ${owner}/${repo}`);
  if (results.length > 1) {
    throw new Error(`Ambiguous target: ${owner}/${repo}; use a unique repository`);
  }
  return results[0]!;
}

async function getReviewRules(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = getReviewRulesArgs.parse(rawArgs ?? {});
  if (args.owner === undefined || args.repo === undefined) {
    const rules = await readWorkspaceReviewRules(ctx.db, ctx.workspaceId);
    return { scope: "workspace", workspace: rules };
  }
  const target = await resolveUniqueLiveTarget(ctx.db, ctx.workspaceId, args.owner, args.repo);
  const state = await readTargetReviewRules(ctx.db, ctx.workspaceId, target.id);
  if (state === null) throw new Error(`Target not found: ${args.owner}/${args.repo}`);
  return {
    scope: "target",
    target,
    effective: state.effective,
    defaults: state.defaults,
    overrides: state.overrides,
  };
}

async function recordFindingFeedbackTool(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = recordFindingFeedbackArgs.parse(rawArgs ?? {});
  const result = await recordFindingFeedback(ctx.db, {
    id: crypto.randomUUID(),
    workspaceId: ctx.workspaceId,
    reviewFindingId: args.reviewFindingId,
    signal: args.signal,
    note: args.note,
    actor: `mcp:${ctx.tokenId}`,
    now: new Date().toISOString(),
  });
  if (result.kind === "ok") return { recorded: true, feedback: result.feedback };
  if (result.kind === "not_found") throw new Error("Finding not found");
  throw new Error(result.error);
}

async function listFeedbackCandidates(ctx: McpToolContext, rawArgs: unknown): Promise<unknown> {
  const args = listFeedbackCandidatesArgs.parse(rawArgs ?? {});
  let targetId: string | undefined;
  if (args.owner !== undefined && args.repo !== undefined) {
    const target = await resolveUniqueLiveTarget(ctx.db, ctx.workspaceId, args.owner, args.repo);
    targetId = target.id;
  }
  const candidates = await listFeedbackPromotionCandidates(ctx.db, {
    workspaceId: ctx.workspaceId,
    targetId,
    limit: args.limit,
  });
  return { pathIgnore: candidates.pathIgnore, customRule: candidates.customRule };
}

/** The workspace tools, in tools/list order. */
export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: "list_repositories",
    description: "List live repositories reviewed in the authenticated workspace.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum repositories to return (default 50).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: listRepositories,
  },
  {
    name: "list_pull_requests",
    description: "List tracked pull requests in the authenticated workspace.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Filter by repository owner." },
        repo: { type: "string", description: "Filter by repository name." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum pull requests to return (default 30).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: listPullRequests,
  },
  {
    name: "get_pr_review",
    description: "Read one pull request's latest review, review history, and open findings.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        prNumber: { type: "integer", minimum: 1, description: "Pull request number." },
      },
      required: ["owner", "repo", "prNumber"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: getPrReview,
  },
  {
    name: "list_open_findings",
    description: "List open review findings in the authenticated workspace.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Filter by repository owner." },
        repo: { type: "string", description: "Filter by repository name." },
        prNumber: { type: "integer", minimum: 1, description: "Filter by pull request number." },
        mergeClass: {
          type: "string",
          enum: [...MERGE_CLASSES],
          description: "Filter by merge class.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum findings to return (default 50).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: listOpenFindings,
  },
  {
    name: "get_fix_prompt",
    description: "Build an agent fix prompt from one pull request's open findings.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        prNumber: { type: "integer", minimum: 1, description: "Pull request number." },
        includeNit: { type: "boolean", description: "Include nit findings (default false)." },
        maxChars: {
          type: "integer",
          minimum: 1,
          maximum: GITHUB_COMMENT_MAX_CHARS,
          description: "Prompt length cap in characters.",
        },
      },
      required: ["owner", "repo", "prNumber"],
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: getFixPrompt,
  },
  {
    name: "get_quality_insights",
    description: "Read workspace review quality metrics and trend insights.",
    inputSchema: {
      type: "object",
      properties: {
        windowDays: {
          type: "integer",
          minimum: 1,
          maximum: 90,
          description: "Lookback window in days (default 30).",
        },
        repo: {
          type: "string",
          pattern: "^[^/\\s]+/[^/\\s]+$",
          description: "Filter by repository as owner/repo.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: getQualityInsights,
  },
  {
    name: "get_review_rules",
    description: "Read the workspace's review rules, or one live repository target's effective rules and overrides.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", minLength: 1, description: "Repository owner (requires repo)." },
        repo: { type: "string", minLength: 1, description: "Repository name (requires owner)." },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: getReviewRules,
  },
  {
    name: "record_finding_feedback",
    description: "Record feedback on a review finding in the authenticated workspace (actor is the MCP token).",
    inputSchema: {
      type: "object",
      properties: {
        reviewFindingId: { type: "string", minLength: 1, description: "Review finding id." },
        signal: { type: "string", enum: [...FINDING_FEEDBACK_SIGNALS], description: "Feedback signal." },
        note: {
          type: "string",
          maxLength: FINDING_FEEDBACK_NOTE_MAX_CHARS,
          description: "Optional feedback note.",
        },
      },
      required: ["reviewFindingId", "signal"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: recordFindingFeedbackTool,
  },
  {
    name: "list_feedback_candidates",
    description:
      "List finding-feedback promotion candidates (path-ignore and custom-rule) for the authenticated workspace.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", minLength: 1, description: "Repository owner (requires repo)." },
        repo: { type: "string", minLength: 1, description: "Repository name (requires owner)." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum candidates per kind.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: listFeedbackCandidates,
  },
  {
    name: "trigger_rerun",
    description:
      "Trigger a manual review rerun for the current head of a pull request in the authenticated workspace. Enforces live guards before enqueueing: the pull request must belong to a live target in this workspace, the target's App must be live with a resolved installation, the App and target must not be paused, the global review flag must be on, the workspace must be entitled to a review bot, and queue/coordinator bindings must be configured. Billing: a fresh model execution is billed normally (same metering as a manual rerun, no billing bypass); no new model charge when a run is already in progress (`already_running`), when a guard refuses before enqueue, or when the request is handed off to recovery.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", minLength: 1, description: "Repository owner." },
        repo: { type: "string", minLength: 1, description: "Repository name." },
        prNumber: { type: "integer", minimum: 1, description: "Pull request number." },
        targetId: {
          type: "string",
          minLength: 1,
          description: "Optional target id to disambiguate a repository tracked by multiple live targets.",
        },
      },
      required: ["owner", "repo", "prNumber"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    run: async (ctx, rawArgs) => triggerMcpRerun(ctx, triggerRerunArgs.parse(rawArgs ?? {})),
  },
];
