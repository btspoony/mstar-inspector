import { CHECK_NAME } from "../store/review-checks";
import type { CiStatus } from "../../packages/shared/src/runtime";
import type { D1Like } from "../store/types";
import { CI_STATUS_TIMEOUT_DEFAULT_MS, getCiStatusTimeoutMs } from "../dashboard/runtime-config-store";

export type { CiStatus };

const FAILING_CONCLUSIONS: Record<string, true> = {
  failure: true,
  timed_out: true,
  action_required: true,
  startup_failure: true,
};

export type CheckRunLike = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  app?: { id?: unknown } | null;
};

export const DEFAULT_CI_STATUS_TIMEOUT_MS = CI_STATUS_TIMEOUT_DEFAULT_MS;
/** Tail margin kept after a worst-case CI timeout for base-rules fetch and budget anchoring. */
export const CI_STATUS_BUDGET_RESERVE_MS = DEFAULT_CI_STATUS_TIMEOUT_MS;

/** The stored CI-status timeout, falling back to the default when absent or invalid. */
export async function readCiStatusTimeoutMs(db: D1Like): Promise<number> {
  return (await getCiStatusTimeoutMs(db)).timeoutMs;
}

/** The prepare CI-status fetch window: the configured cap, narrowed to the runner cutoff still ahead minus the tail reserve. */
export function ciStatusTimeoutMs(
  runnerCutoffMs: number,
  now = Date.now(),
  capMs = DEFAULT_CI_STATUS_TIMEOUT_MS,
): number {
  const available = runnerCutoffMs - now - CI_STATUS_BUDGET_RESERVE_MS;
  if (available <= 0) return 0;
  return Math.min(capMs, available);
}

/**
 * Classify the non-self check runs of one commit:
 * failing conclusions > any non-completed run > at least one success > none.
 * `cancelled` is deliberately not a failing conclusion.
 */
export function classifyCheckRuns(runs: readonly CheckRunLike[]): CiStatus {
  let pending = false;
  let success = false;
  for (const run of runs) {
    const status = typeof run.status === "string" ? run.status : "";
    const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
    if (FAILING_CONCLUSIONS[conclusion] === true) return "failing";
    if (status !== "completed") {
      pending = true;
      continue;
    }
    if (conclusion === "success") success = true;
  }
  if (pending) return "pending";
  if (success) return "green";
  return "none";
}

function isCheckRunEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.name !== "string" || typeof entry.status !== "string") return false;
  return entry.conclusion === null || entry.conclusion === undefined || typeof entry.conclusion === "string";
}

/** Exclude only this App's own review Check Run; never third-party apps. */
export function isSelfCheckRun(run: CheckRunLike, githubAppId?: number): boolean {
  if (run.name !== CHECK_NAME) return false;
  if (githubAppId === undefined) return true;
  const appId = run.app?.id;
  return typeof appId !== "number" || appId === githubAppId;
}

/** Combined commit status fallback classification, used only when no check runs exist. */
function classifyCombinedStatus(state: unknown): CiStatus {
  if (state === "failure" || state === "error") return "failing";
  if (state === "pending") return "pending";
  if (state === "success") return "green";
  return "none";
}

export type FetchCiStatusInput = {
  owner: string;
  repo: string;
  headSha: string;
  token: string;
  githubAppId?: number;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
};

/**
 * Read the PR head's non-self CI status from GitHub in the Worker. Fail-open:
 * every network, timeout, auth or shape failure resolves `"none"`.
 */
export async function fetchCiStatus(input: FetchCiStatusInput): Promise<CiStatus> {
  if (input.token === "" || input.headSha === "") return "none";
  const fetchImpl = input.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const headers = {
    Authorization: `Bearer ${input.token}`,
    "User-Agent": "mstar-inspector",
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const base = `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
  const timeoutMs = input.timeoutMs ?? DEFAULT_CI_STATUS_TIMEOUT_MS;
  if (timeoutMs <= 0) return "none";
  try {
    const response = await fetchImpl(
      `${base}/commits/${encodeURIComponent(input.headSha)}/check-runs?filter=latest&per_page=100`,
      { headers, signal: AbortSignal.timeout(timeoutMs) },
    );
    if (response.status !== 200) return "none";
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("check_runs" in body)) return "none";
    const runs = body.check_runs;
    if (!Array.isArray(runs)) return "none";
    if (!runs.every(isCheckRunEntry)) return "none";
    if (runs.length === 0) {
      const statusResponse = await fetchImpl(
        `${base}/commits/${encodeURIComponent(input.headSha)}/status?per_page=100`,
        { headers, signal: AbortSignal.timeout(timeoutMs) },
      );
      if (statusResponse.status !== 200) return "none";
      const statusBody = (await statusResponse.json()) as { state?: unknown };
      return classifyCombinedStatus(statusBody?.state);
    }
    const nonSelf = runs.filter((run) => !isSelfCheckRun(run, input.githubAppId));
    return classifyCheckRuns(nonSelf);
  } catch {
    return "none";
  }
}
