
import type { ReviewLevel } from "../../packages/shared/src/runtime";
import {
  REPO_BASE_RULES_MAX_CHARS,
  REPO_BASE_RULES_PATHS,
  type RepoBaseRulesPath,
} from "../../packages/shared/src/review-rules";
import {
  RECHECK_FILE_MAX_BYTES,
  RECHECK_HEAD_CATALOG_PATH,
  RECHECK_STATUS_PATH,
} from "../../packages/shared/src/recheck-wire";
import { REPORT_FILE_MAX_BYTES, REPORT_OUTPUT_PATH } from "../../packages/shared/src/report-wire";
import { TOKEN_USAGE_MAX_BYTES, TOKEN_USAGE_PATH } from "../../packages/shared/src/token-usage-wire";
import { shellCommand, type ShellCommand } from "./shell-command";

type GitOpsInput = {
  owner: string;
  repo: string;
  prNumber: number;
  cloneDir: string;
  diffPath: string;
};

export type GitOpsCommands = {
  clone: ShellCommand;
  checkedOutSha: ShellCommand;
  diff: ShellCommand;
  numstat: ShellCommand;
};

/**
 * The in-image layout every review run execs against. They live HERE so the
 * Step 1–8 commands have ONE source: the consumer passes these paths into the
 * builders, and the sandbox double in the consumer suites derives its
 * expected commands from the same builders (a re-typed literal on either side
 * would turn a real contract assertion into a lockstep edit).
 */
export const CLONE_DIR = "/workspace/repo";
export const DIFF_PATH = "/workspace/pr.diff";
export const RUNNER_INPUT_PATH = "/workspace/review-input.json";
export const RUNNER_PATH = "/opt/runner/packages/runner/src/runner.ts";

/**
 * Cap on the PR diff text the Worker materializes (qc3 F-101): 2 MiB. Beyond
 * it the captured text yields no full-diff evidence slices, while a separately
 * retained bounded prefix can still prove right-side hunks for line comments —
 * never truncated, and `diffCommand`'s bounded read enforces the cap. Lives
 * here because the command carries the bound.
 */
export const DIFF_PREFETCH_MAX_BYTES = 2 * 1024 * 1024;

const GITHUB_NAME_RE = /^[A-Za-z0-9._-]+$/;

function assertShellSafe(value: string, pattern: RegExp, label: string): void {
  if (!pattern.test(value)) {
    throw new Error(`unsafe ${label} for shell interpolation: ${JSON.stringify(value)}`);
  }
}

function assertOwnerRepo(owner: string, repo: string): void {
  assertShellSafe(owner, GITHUB_NAME_RE, "owner");
  assertShellSafe(repo, GITHUB_NAME_RE, "repo");
}

function assertPrNumber(prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`unsafe prNumber for shell interpolation: ${JSON.stringify(prNumber)}`);
  }
}

const IN_IMAGE_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;

/**
 * Bounded read of one in-image file: the first `maxBytes` bytes (`head -c`
 * stops the stream at the bound), a `\n` separator written by `printf`, then
 * the overflow probe's byte count — `wc -c` output, which is ITSELF
 * newline-terminated. So a real run ends `<content>\n0\n` (fit) or
 * `<content>\n1\n` (a byte exists BEYOND the bound). A missing/unreadable file
 * fails the `head` chain (non-zero exit, empty stdout). The path is
 * allowlisted and single-quoted HERE so every caller inherits the same guard
 * (diff capture, recheck document/status); `maxBytes` is always an in-repo
 * constant, never payload-derived.
 */
export function boundedFileReadCommand(path: string, maxBytes: number): ShellCommand {
  assertShellSafe(path, IN_IMAGE_PATH_RE, "bounded read path");
  return shellCommand(
    `head -c '${maxBytes}' '${path}' && printf '\\n' && ` +
      `tail -c '+${maxBytes + 1}' '${path}' | head -c '1' | wc -c`,
  );
}

/**
 * The bounded read's THIRD flag line, beside `0` (fit) and `1` (over the byte
 * bound). It is not a byte count: only a command that itself probed for the
 * path may emit it, and only `readReportCommand` does. Consumers must treat it
 * as "the read PROVED the file is not there", never as a failed read.
 */
export const BOUNDED_READ_ABSENT_FLAG = "2";

const SHA_RE = /^[0-9a-f]{7,64}$/;

const COMPLETE_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** For a caller that must tell an unusable API answer (`--jq`'s `null`, a truncated reply) from a real object id. */
export function isApiSha(value: string): boolean {
  return COMPLETE_SHA_RE.test(value);
}

function assertSha(value: string, label: string): void {
  assertShellSafe(value, SHA_RE, label);
}

/**
 * Shallow clone of the PR head branch. `gh pr diff` reads the LIVE PR head,
 * so the checkout must match the diff: fetch the `pull/<n>/head` ref (GitHub
 * serves it for every open PR) and detach at FETCH_HEAD. The authoritative
 * sha is read back with checkedOutShaCommand AFTER the clone (bugbot A2).
 * Private-repo transport auth is injected by the consumer via scoped git
 * env config (http.https://github.com/.extraheader) — never in the string.
 */
export function cloneCommand(owner: string, repo: string, prNumber: number, cloneDir: string): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertPrNumber(prNumber);
  const repoUrl = `https://github.com/${owner}/${repo}.git`;
  return shellCommand(
    [
      `rm -rf '${cloneDir}'`,
      `git init '${cloneDir}'`,
      `cd '${cloneDir}'`,
      `git remote add origin '${repoUrl}'`,
      `git fetch --depth 1 origin 'pull/${prNumber}/head'`,
      `git checkout FETCH_HEAD`,
    ].join(" && "),
  );
}

/**
 * The ONE git transport-auth env: a scoped `http.extraheader` (git ignores
 * GH_TOKEN, so a private-repo clone/fetch fails without it). The header is the
 * GitHub-app token form `basic base64(x-access-token:<token>)` — NOT `Bearer`,
 * which GitHub's git server rejects even on public repos. The token travels in
 * exec env only: never in a command string, never in the image, never in logs.
 */
export function gitTransportEnv(
  token: string,
  opts?: { caInfo?: string },
): Record<string, string> {
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${token}`)}`,
  };
  if (opts?.caInfo !== undefined && opts.caInfo !== "") {
    env.GIT_SSL_CAINFO = opts.caInfo;
  }
  return env;
}

/**
 * Read the sha of the checked-out HEAD — the authoritative review sha. The
 * consumer keys the idempotency check, the D1 row, the posted commit_id and
 * the KV completion state off it (bugbot A2: diff/files/commit_id always
 * describe the same commit; a force-push mid-flight is captured here).
 */
export function checkedOutShaCommand(cloneDir: string): ShellCommand {
  return shellCommand(`git -C '${cloneDir}' rev-parse HEAD`);
}

/**
 * Capture the PR unified diff: `gh pr diff` STREAMS into `diffPath` (the
 * numstat source) and the Worker reads it back through the same bounded
 * transport as `readRecheckCommand`. The old shape redirected stdout into the
 * file and left the exec's stdout EMPTY, so every round captured no diff and
 * every prior-finding row fell to a fabricated `no-evidence`.
 *
 * The read half is `boundedFileReadCommand` at DIFF_PREFETCH_MAX_BYTES (its
 * output contract lives there): `<diff>\n0\n` (fit) or `<diff-prefix>\n1\n`
 * (a byte exists BEYOND the bound → the text is unavailable, never
 * truncated). gh's own failure fails the chain (non-zero exit, no stdout) —
 * no file, no capture.
 */
export function diffCommand(owner: string, repo: string, prNumber: number, diffPath: string): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertPrNumber(prNumber);
  return shellCommand(
    `gh pr diff '${prNumber}' --repo '${owner}/${repo}' > '${diffPath}' && ` +
      boundedFileReadCommand(diffPath, DIFF_PREFETCH_MAX_BYTES),
  );
}

/**
 * GitHub refuses `gh pr diff` on a PR whose diff exceeds its 20,000-line API
 * ceiling: HTTP 406 on stderr, nothing on stdout. The status TOKEN is the
 * stable half of that signature — GitHub's prose is corroboration, so a
 * reworded 406 still takes the fallback. An auth (401/404) or transport
 * failure is a different cause and must keep failing the round.
 *
 * gh appends the request URL in parentheses, and a repo name may contain the
 * ceiling token itself (`auth_too_large`, `too_larger`), so URLs are cut and
 * each token must stand alone: a substring of a URL is not GitHub's verdict.
 */
export function isDiffTooLarge(stderr: string): boolean {
  const message = stderr.replace(/\s*\(https?:\/\/[^)]*\)/g, "");
  return (
    /\bHTTP 406\b/.test(message) ||
    /\btoo_large\b/.test(message) ||
    message.includes("exceeded the maximum number of lines")
  );
}

const BRANCH_REF_RE = /^[A-Za-z0-9._/-]+$/;

function assertBranchRef(baseRef: string): void {
  assertShellSafe(baseRef, BRANCH_REF_RE, "base ref");
  if (baseRef.startsWith("-") || baseRef.includes("..")) {
    throw new Error(`unsafe base ref for shell interpolation: ${JSON.stringify(baseRef)}`);
  }
}

/**
 * The PR's base branch name (`base.ref`) — the first half of the local merge
 * base. Reads through gh's `--jq` surface so the name never needs JSON parsing.
 */
export function pullRequestBaseRefCommand(owner: string, repo: string, prNumber: number): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertPrNumber(prNumber);
  return shellCommand(`gh api 'repos/${owner}/${repo}/pulls/${prNumber}' --jq '.base.ref'`);
}

/**
 * The PR's base commit SHA (`base.sha`) — the only ref repo-base review rules
 * are read from, so a PR head branch or worktree can never author its own
 * governing rules.
 */
export function pullRequestBaseShaCommand(owner: string, repo: string, prNumber: number): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertPrNumber(prNumber);
  return shellCommand(`gh api 'repos/${owner}/${repo}/pulls/${prNumber}' --jq '.base.sha'`);
}

/**
 * Raw byte cap for repo-base review rules: four bytes per allowed character
 * (the UTF-8 worst case for one UTF-16 code unit). The size check and the
 * content fetch's base64 bound both derive from it.
 */
export const REPO_BASE_RULES_MAX_BYTES = REPO_BASE_RULES_MAX_CHARS * 4;
export const REPO_BASE_RULES_BASE64_MAX_CHARS = Math.ceil(REPO_BASE_RULES_MAX_BYTES / 3) * 4;

const REPO_BASE_RULES_PATH_SET: ReadonlySet<string> = new Set(REPO_BASE_RULES_PATHS);

function assertRepoBaseRulesPath(path: string): void {
  if (!REPO_BASE_RULES_PATH_SET.has(path)) {
    throw new Error(`unsafe repo base rules path: ${JSON.stringify(path)}`);
  }
}

/**
 * Byte size of one allowlisted repo-base rules file at the resolved base SHA.
 * The Contents API `type == "file"` guard makes a directory, symlink, or
 * submodule answer empty so it fails open as absent.
 */
export function repoBaseRulesSizeCommand(
  owner: string,
  repo: string,
  path: RepoBaseRulesPath,
  sha: string,
): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertRepoBaseRulesPath(path);
  if (!isApiSha(sha)) {
    throw new Error(`unsafe base sha for shell interpolation: ${JSON.stringify(sha)}`);
  }
  return shellCommand(
    `gh api 'repos/${owner}/${repo}/contents/${path}?ref=${sha}' --jq 'if type == "object" and .type == "file" then .size else "" end'`,
  );
}

/**
 * Base64 content of one allowlisted repo-base rules file at the resolved base
 * SHA. `gh api` runs in a command substitution so a non-zero exit propagates
 * before any output is emitted (POSIX `/bin/sh` has no pipefail); the shell
 * strips the Contents API's base64 line wraps before capping the stream at the
 * base64 bound plus one probe byte, so the cap counts base64 characters only
 * and a file that grew after the size check cannot stream unbounded data into
 * Worker memory. The caller strips whitespace and treats any overflow as
 * oversized, failing open.
 */
export function repoBaseRulesContentCommand(
  owner: string,
  repo: string,
  path: RepoBaseRulesPath,
  sha: string,
): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertRepoBaseRulesPath(path);
  if (!isApiSha(sha)) {
    throw new Error(`unsafe base sha for shell interpolation: ${JSON.stringify(sha)}`);
  }
  return shellCommand(
    `out=$(gh api 'repos/${owner}/${repo}/contents/${path}?ref=${sha}' --jq '.content') || exit $?; printf '%s' "$out" | tr -d '\\n' | head -c '${REPO_BASE_RULES_BASE64_MAX_CHARS + 1}'`,
  );
}

/**
 * The commit `baseRef...headSha` forks from, resolved by GitHub's compare API.
 * A depth-1 fetch of that sha plus the already-checked-out head is enough for
 * a two-dot `git diff`, so no history has to come down with it.
 */
export function mergeBaseCommand(
  owner: string,
  repo: string,
  baseRef: string,
  headSha: string,
): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertBranchRef(baseRef);
  assertSha(headSha, "head sha");
  return shellCommand(
    `gh api 'repos/${owner}/${repo}/compare/${baseRef}...${headSha}' --jq '.merge_base_commit.sha'`,
  );
}

/**
 * Depth-1 fetch of one commit into the existing clone (the merge base). The
 * head commit is already there — `cloneCommand` fetched `pull/<n>/head` — so
 * this is the only object the local diff still needs.
 */
export function fetchDepthOneCommand(cloneDir: string, sha: string): ShellCommand {
  assertSha(sha, "fetch sha");
  return shellCommand(`git -C '${cloneDir}' fetch --depth 1 origin '${sha}'`);
}

/**
 * Capture the PR diff from the clone when `gh pr diff` refuses it (oversized):
 * the same two-dot merge-base..head diff, written to `diffPath`, read back
 * through the SAME bounded transport as `diffCommand` — one overflow contract,
 * never a second read.
 */
export function localDiffCommand(
  cloneDir: string,
  mergeBaseSha: string,
  headSha: string,
  diffPath: string,
): ShellCommand {
  assertSha(mergeBaseSha, "merge base sha");
  assertSha(headSha, "head sha");
  return shellCommand(
    `git -C '${cloneDir}' diff '${mergeBaseSha}' '${headSha}' > '${diffPath}' && ` +
      boundedFileReadCommand(diffPath, DIFF_PREFETCH_MAX_BYTES),
  );
}

/**
 * Numstat lines (`"<add>\t<del>\t<path>"`) of the PR diff without applying it
 * (`git apply --numstat` reads a unified diff from any cwd). These lines are
 * the runner's seat-partition universe (reconFacts convention).
 */
export function numstatCommand(diffPath: string): ShellCommand {
  return shellCommand(`git apply --numstat '${diffPath}'`);
}

/**
 * GitHub's verdict on a base...head comparison (`ahead` | `behind` |
 * `diverged` | `identical`), plus whether that range is THIS branch's own
 * work. Only `ahead` makes an incremental round honest: the previous head is
 * then an ancestor of this one, so base...head is exactly the work done since
 * the last review. Any other status (or a non-zero exit — a 404 after a
 * force-push) keeps the full-diff path.
 *
 * The verdict alone is not enough: a merge commit in `base...head` is a
 * base-branch update whose whole changeset would ride the increment as this
 * PR's "work since the last review". GitHub caps `.commits` at 250, so
 * `listed < total` cannot prove the absence of one — a truncated list proves
 * nothing either way.
 */
export function compareGateCommand(owner: string, repo: string, baseSha: string, headSha: string): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertSha(baseSha, "base sha");
  assertSha(headSha, "head sha");
  return shellCommand(
    `gh api 'repos/${owner}/${repo}/compare/${baseSha}...${headSha}' --jq '{status: .status, merges: ([.commits[] | select((.parents | length) > 1)] | length), listed: (.commits | length), total: .total_commits}'`,
  );
}

/**
 * The compare gate's answer, or `null` when stdout is not the JSON object the
 * command asks for. `branchWork` is true only when the range is this branch's
 * own work: `ahead`, no merge commit, and a COMPLETE commit list
 * (`listed === total`, both numbers — an absent `total` proves nothing).
 */
export function parseCompareGate(stdout: string): { status: string; branchWork: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { status, merges, listed, total } = parsed as Record<string, unknown>;
  if (typeof status !== "string") return null;
  const branchWork =
    status === "ahead" &&
    typeof merges === "number" &&
    typeof listed === "number" &&
    typeof total === "number" &&
    merges === 0 &&
    listed === total;
  return { status, branchWork };
}

/**
 * Capture the INCREMENT diff (`base...head`) with the SAME bounded transport as
 * `diffCommand`: the diff media type lands in `diffPath` for numstat, then the
 * first DIFF_PREFETCH_MAX_BYTES bytes stream back, then the overflow probe.
 * `base...head` is GitHub's three-dot form (compared against the merge base),
 * which is what `compare` reports as `ahead` — the two steps agree by
 * construction.
 *
 * The reply lands in a scratch file and replaces `diffPath` only once the
 * capture was DELIVERED: a refused capture must never truncate the full diff
 * this round already wrote there, because numstat reads that file — an
 * untouched full diff lets a refused increment degrade to a full-diff round
 * instead of reading as "an empty diff, nothing to review".
 */
export function incrementDiffCommand(
  owner: string,
  repo: string,
  baseSha: string,
  headSha: string,
  diffPath: string,
): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertSha(baseSha, "base sha");
  assertSha(headSha, "head sha");
  const scratch = `${diffPath}.increment`;
  return shellCommand(
    `gh api -H 'Accept: application/vnd.github.v3.diff' 'repos/${owner}/${repo}/compare/${baseSha}...${headSha}' > '${scratch}' && ` +
      `mv -f '${scratch}' '${diffPath}' && ` +
      `head -c '${DIFF_PREFETCH_MAX_BYTES}' '${diffPath}' && printf '\\n' && ` +
      `tail -c '+${DIFF_PREFETCH_MAX_BYTES + 1}' '${diffPath}' | head -c '1' | wc -c`,
  );
}

/**
 * Run the in-image review runner on the runtime envelope path:
 * `--level` is the review tier, `--input` the reconFacts JSON file. stdout
 * carries ONLY the validated mstar.review/v1 envelope; exit 0 = success
 * (there is no summary-degrade mode on this path). `recheckOutPath` is the
 * optional `--recheck-out` target and `reportOutPath` the optional
 * `--report-out` target — each passed through verbatim when provided (the
 * consumer reads those files back through the same bounded read).
 */
export function runnerCommand(
  runnerPath: string,
  level: ReviewLevel,
  inputPath: string,
  recheckOutPath?: string,
  reportOutPath?: string,
): ShellCommand {
  let command = `bun run '${runnerPath}' --level '${level}' --input '${inputPath}'`;
  if (recheckOutPath !== undefined) command += ` --recheck-out '${recheckOutPath}'`;
  if (reportOutPath !== undefined) command += ` --report-out '${reportOutPath}'`;
  return shellCommand(command);
}

/**
 * Bounded read of the runner's recheck output file (spec §7.8): the Worker
 * consumes the seat's validated document through THIS audited command — never
 * an arbitrary model-produced path. The transport (byte bound + `\n` +
 * newline-terminated overflow flag) is `boundedFileReadCommand`, shared with
 * the diff capture and the status read. A missing/unreadable file fails the
 * `head` chain (non-zero exit, empty stdout) — the consumer fails closed
 * either way (invalid → no recheck). The consumer passes the same fixed
 * constant the runner flag wrote (RECHECK_OUTPUT_PATH).
 */
export function readRecheckCommand(path: string): ShellCommand {
  return boundedFileReadCommand(path, RECHECK_FILE_MAX_BYTES)
}

/**
 * Bounded read of the seat's recheck STATUS document — the same audited
 * transport (byte bound + overflow flag) as the document read. The production
 * path is the fixed RECHECK_STATUS_PATH (the same constant the runner wrote);
 * the optional parameter exists only so a shell-level oracle can point at a
 * temporary file instead of the real one. A missing file fails the `head`
 * chain exactly like the document read, which the consumer maps to "no status
 * recorded".
 */
export function readRecheckStatusCommand(path: string = RECHECK_STATUS_PATH): ShellCommand {
  return readRecheckCommand(path);
}

/**
 * Bounded read of the runner's current-HEAD evidence slice sidecar
 * (`RECHECK_HEAD_CATALOG_PATH`) — the same audited byte-bounded transport as
 * the recheck document and status reads.
 */
export function readRecheckHeadCatalogCommand(path: string = RECHECK_HEAD_CATALOG_PATH): ShellCommand {
  return readRecheckCommand(path);
}

/**
 * Bounded read of the runner's `--report-out` document (mstar.report/v1) —
 * the same transport and the same fail-closed rule as the recheck read: the
 * Worker validates the seat's narrative against its own gate
 * (`validateReportDoc`) and renders `none` headings when it cannot.
 *
 * A seat that wrote NO document and a read that broke are different facts, so
 * this command proves the first one itself: a positive `[ -e ]` probe
 * short-circuits a missing path to the absent flag line (`\n2\n`, exit 0),
 * while a file that exists but cannot be read still fails the `head` chain
 * (non-zero exit) as any transport fault does.
 *
 * shortcut: `test -e` cannot tell "no such file" from a parent directory the
 * shell may not search, so an EACCES-only miss reads as absent; a sandboxed
 * report path has no untraversable parent, so upgrade: if one ever appears.
 */
export function readReportCommand(path: string = REPORT_OUTPUT_PATH): ShellCommand {
  assertShellSafe(path, IN_IMAGE_PATH_RE, "bounded read path");
  return shellCommand(
    `if [ -e '${path}' ]; then ${boundedFileReadCommand(path, REPORT_FILE_MAX_BYTES)}; ` +
      `else printf '\\n${BOUNDED_READ_ABSENT_FLAG}\\n'; fi`,
  );
}

/**
 * Bounded read of the runner's token-usage side document — the same transport
 * as `readReportCommand` (existence probe → absent flag, `head -c` byte bound
 * → overflow flag) at the wire's own bound. It lives beside the other audited
 * reads rather than in `review-attempt.ts` so the test double can match it
 * without importing the attempt module.
 */
export function readTokenUsageCommand(): ShellCommand {
  return shellCommand(
    `if [ -e '${TOKEN_USAGE_PATH}' ]; then ${boundedFileReadCommand(TOKEN_USAGE_PATH, TOKEN_USAGE_MAX_BYTES)}; ` +
      `else printf '\\n${BOUNDED_READ_ABSENT_FLAG}\\n'; fi`,
  );
}

/** Attempt-scoped process evidence root; one directory per attempt, never shared. */
export const PROCESS_DIR_ROOT = "/tmp/mstar-process";

/**
 * Hard cap on the persisted `<dir>/result` document — the child's COMPLETE raw
 * stdout, the artefact a recovery reads instead of a diagnostic tail.
 *
 * The review SCHEMA has no raw length limit: `summary_md` and finding bodies
 * are truncated by `capFindings` / `clampFindingSizes` only AFTER parsing, and
 * the Worker's 1 MiB non-stream step ceiling applies to the normalized result
 * that crosses the step boundary — not to the runner's raw envelope. A raw
 * document past this cap is therefore not "an illegal envelope": it is a
 * document the recovery cannot transport, so the launcher publishes
 * `<dir>/result.overflow` instead of a truncated one (a cut envelope could
 * parse as a smaller but "successful" review). 8 MiB is a deliberate invariant
 * ceiling ~8x the step limit, sized so a valid oversized envelope survives
 * long enough for recovery to normalize it.
 */
export const PROCESS_RESULT_MAX_BYTES = 8 * 1024 * 1024;

/** The attempt's own evidence directory. Attempt ids are caller text: keep them in it. */
export function processEvidenceDir(attemptId: string): string {
  const safe = attemptId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${PROCESS_DIR_ROOT}/${safe === "" ? "attempt" : safe}`;
}

/** A launch nonce the read may interpolate: uuid-shaped, no shell metacharacters. */
const LAUNCH_NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * The fixed stand-in the observer records in place of the launch nonce. It is
 * also how the Workflow recognizes the nonce-bound result read in a diagnostic
 * batch, without reading any command text beyond this marker.
 */
export const RESULT_READ_NONCE_PLACEHOLDER = "<launch-nonce>";

/**
 * Bounded read of the attempt's COMPLETE result document — the artefact a
 * caller reads after a lost reply, in the same transport as `readReportCommand`
 * (existence probe → absent flag, `head -c` byte bound → overflow flag). The
 * launcher publishes `result.overflow` INSTEAD of an over-cap document, so a
 * missing `result` reads as absent: either way the document is uncollectible
 * and must never be mistaken for a shorter, valid one.
 *
 * The read is ALSO bound to this launch: the evidence directory must still
 * carry `launchNonce`, checked inside the SAME shell invocation as the read, so
 * a directory left by an earlier launch (or replaced between the observation
 * and this read) answers the absent flag instead of its old document.
 *
 * It lives beside the other audited reads (and the evidence path contract) so
 * the attempt module can read it without linking the container Durable Object.
 */
export function processResultReadCommand(attemptId: string, launchNonce: string): ShellCommand {
  assertShellSafe(launchNonce, LAUNCH_NONCE_RE, "launch nonce");
  return resultReadScript(processEvidenceDir(attemptId), launchNonce);
}

/**
 * What the observer RECORDS for the result read: the same command with the
 * launch nonce replaced by a fixed placeholder. The nonce fences the read but
 * is correlation input, never durable event content, so the diagnostic
 * representation is what may reach a log (ADR sandbox-observation).
 */
export function processResultReadDiagnosticCommand(attemptId: string): ShellCommand {
  return resultReadScript(processEvidenceDir(attemptId), RESULT_READ_NONCE_PLACEHOLDER);
}

function resultReadScript(dir: string, nonce: string): ShellCommand {
  const path = `${dir}/result`;
  return shellCommand(
    `if [ -s '${dir}/launch-nonce' ] && [ "$(cat '${dir}/launch-nonce')" = '${nonce}' ] && [ -e '${path}' ]; ` +
      `then ${boundedFileReadCommand(path, PROCESS_RESULT_MAX_BYTES)}; ` +
      `else printf '\\n${BOUNDED_READ_ABSENT_FLAG}\\n'; fi`,
  );
}

/** Main-flow commands in execution order (clone → sha → diff → numstat). */
export function buildGitOpsCommands(input: GitOpsInput): GitOpsCommands {
  return {
    clone: cloneCommand(input.owner, input.repo, input.prNumber, input.cloneDir),
    checkedOutSha: checkedOutShaCommand(input.cloneDir),
    diff: diffCommand(input.owner, input.repo, input.prNumber, input.diffPath),
    numstat: numstatCommand(input.diffPath),
  };
}

/**
 * `gh pr view --json body` — the PR description for the report seat. Reads
 * through the gh JSON surface so the body never needs HTML/format parsing.
 */
export function prBodyCommand(owner: string, repo: string, prNumber: number): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertPrNumber(prNumber);
  return shellCommand(`gh pr view '${prNumber}' --repo '${owner}/${repo}' --json body`);
}

/**
 * `gh issue view <n> --json number,title,body` — one linked issue for the
 * report seat. `n` comes from the consumer's CLOSED keyword extraction over
 * the PR body (an integer, never free text), and carries the same numeric
 * guard as every other interpolated number here.
 */
export function issueViewCommand(owner: string, repo: string, issueNumber: number): ShellCommand {
  assertOwnerRepo(owner, repo);
  assertPrNumber(issueNumber);
  return shellCommand(`gh issue view '${issueNumber}' --repo '${owner}/${repo}' --json number,title,body`);
}

/**
 * In-container signal to the paid process group: reads <dir>/pid, proves <dir>/boot is this boot, reads the pgid from /proc/<pid>/stat, and sends `kill -<sig> -<pgid>` only while the pid is alive. Prints `pid=<n> pgid=<n>` then `signalled` or `gone`; exits 6 on a boot mismatch, 4 when no pid is recorded.
 */
export function preemptSignalCommand(attemptId: string, signal: "TERM" | "KILL"): ShellCommand {
  assertShellSafe(signal, /^(?:TERM|KILL)$/, "preempt signal");
  const dir = processEvidenceDir(attemptId);
  return shellCommand(
    [
      `dir='${dir}'`,
      `proc=\${MSTAR_PROC_ROOT:-/proc}`,
      `[ -d "$dir" ] || exit 4`,
      `boot=$(cat "$proc/sys/kernel/random/boot_id") || exit 5`,
      `[ "$(cat "$dir/boot")" = "$boot" ] || exit 6`,
      `pid=$(cat "$dir/pid") || exit 4`,
      `case "$pid" in ''|*[!0-9]*) exit 4 ;; esac`,
      `[ "$pid" -gt 0 ] || exit 4`,
      `pgid=$(sed 's/.*) //' "$proc/$pid/stat" | cut -d' ' -f3)`,
      `case "$pgid" in ''|*[!0-9]*) exit 4 ;; esac`,
      `[ "$pgid" -gt 1 ] || exit 4`,
      `printf 'pid=%s pgid=%s\\n' "$pid" "$pgid"`,
      `if kill -0 "$pid" 2>/dev/null; then kill -${signal} "-$pgid" && printf 'signalled\\n'; else printf 'gone\\n'; fi`,
    ].join("\n"),
  );
}
