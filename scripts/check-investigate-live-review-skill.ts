#!/usr/bin/env bun
/**
 * Offline validator for the investigate-live-review skill.
 *
 * Two kinds of evidence, deliberately labelled apart:
 *   - shipped-procedure checks: the prose, SQL and commands the operator runs;
 *   - the decision model: a separate hand-written procedure driven by the
 *     pressure fixtures. It models the documented rules; it is not the skill.
 *
 * `--self-test` (always on) mutates the input to prove each check can fail.
 * Nothing in this file calls GitHub or Cloudflare.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Environment = "staging" | "production";

type CheckRun = {
  id: number;
  name: string;
  external_id: string;
  status: string;
  started_at: string;
  completed_at?: string | null;
};

type CheckRow = {
  id: string;
  attempt_key: string;
  generation: number;
  external_id: string;
  check_run_id: number | null;
  head_sha: string;
  owner: string;
  repo: string;
  pr_number: number;
};

type LaunchRow = {
  attempt_id: string;
  attempt_key: string;
  attempt_generation: number;
  state: string;
};

type HandoffRow = {
  delivery_key: string;
  attempt_id: string;
  payload_head_sha: string | null;
  state: string;
  created_ms: number;
  owner: string;
  repo: string;
  pr_number: number;
};

export type Facts = {
  environment: string;
  pr_url: string;
  head_ref_oid?: string;
  pr_updated_at?: string;
  now?: string;
  total?: number;
  returned?: number;
  matching?: number;
  check_runs?: CheckRun[];
  check_rows?: CheckRow[];
  launches?: LaunchRow[];
  handoffs?: HandoffRow[];
};

export type Outcome = "reject" | "stop" | "proceed" | "admission-only";

export type Decision = {
  outcome: Outcome;
  gate: string | null;
  reason: string;
  attemptId?: string;
  deliveryKey?: string;
  admissionDeliveryKey?: string;
  unattributable?: number;
  eligible?: number;
  foreign?: number;
  unresolved?: number;
  unparsable?: number;
  pagePartial?: boolean;
  anchor?: "check" | "pr";
  selectedCheckBound: boolean;
};

export type Expectation = {
  outcome: Outcome;
  gate: string | null;
  reason: string;
  attempt_id?: string | null;
  delivery_key?: string | null;
  admission_delivery_key?: string | null;
  unattributable?: number;
  eligible?: number;
  foreign?: number;
  unresolved?: number;
  unparsable?: number;
  page_partial?: boolean;
  anchor?: "check" | "pr";
  selected_check_bound?: boolean;
};

export type Fixture = {
  skill: string;
  environments: Record<Environment, Record<string, string>>;
  surface: {
    allowed_command_prefixes: string[];
    forbidden_arguments: string[];
  };
  cases: { id: string; facts: Facts; expect: Expectation }[];
};

const CHECK_NAME = "mstar-inspector review";
/** Strict: github.com, safe identifiers, one optional supported suffix, no trailing slash. */
const PR_URL_PARTS_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks))?(?:[?#][^\s]*)?$/;
const EXTERNAL_ID_PARTS_RE =
  /^mstar-check:v1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d*)$/;

type PrScope = { owner: string; repo: string; number: number; canonical: string };

function prScope(url: string): PrScope | null {
  const match = PR_URL_PARTS_RE.exec(url);
  if (match === null) return null;
  const owner = match[1];
  const repo = match[2];
  const number = match[3];
  if (owner === undefined || repo === undefined || number === undefined) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  return { owner, repo, number: Number(number), canonical: `https://github.com/${owner}/${repo}/pull/${number}` };
}

type Window = { start: number; end: number };

const DAY_MS = 86_400_000;

function isoMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

type Anchor = "check" | "pr";

/** One source only: the Check (start and completion), else the PR timestamp for both bounds. */
function incidentWindow(
  anchorRuns: CheckRun[],
  prUpdatedAt: string | undefined,
  now: string | undefined,
): { window: Window; anchor: Anchor } | null {
  const nowMs = isoMs(now);
  if (nowMs === null) return null;
  const starts = anchorRuns.map((run) => isoMs(run.started_at)).filter((ms): ms is number => ms !== null);
  const checkStart = starts.length > 0 ? Math.max(...starts) : null;
  if (checkStart !== null) {
    const completions = anchorRuns
      .map((run) => isoMs(run.completed_at))
      .filter((ms): ms is number => ms !== null);
    const checkEnd = completions.length > 0 ? Math.max(...completions) : checkStart;
    return { window: { start: checkStart - DAY_MS, end: Math.max(checkEnd, nowMs) }, anchor: "check" };
  }
  const prAnchor = isoMs(prUpdatedAt);
  if (prAnchor === null) return null;
  return { window: { start: prAnchor - DAY_MS, end: Math.max(prAnchor, nowMs) }, anchor: "pr" };
}

function stop(gate: string, reason: string, extra: Partial<Decision> = {}): Decision {
  return { outcome: "stop", gate, reason, selectedCheckBound: false, ...extra };
}

function rejected(gate: string, reason: string): Decision {
  return { outcome: "reject", gate, reason, selectedCheckBound: false };
}

/** Greatest `started_at`, then greatest numeric id — the documented selection. */
function compareRuns(a: CheckRun, b: CheckRun): number {
  if (a.started_at !== b.started_at) return a.started_at < b.started_at ? 1 : -1;
  return b.id - a.id;
}

function handoffPath(
  facts: Facts,
  scope: PrScope,
  head: string,
  counts: Partial<Decision>,
  window: Window,
): Decision {
  const all = facts.handoffs ?? [];
  const inScope = (row: HandoffRow): boolean =>
    row.owner === scope.owner && row.repo === scope.repo && row.pr_number === scope.number;
  const inWindow = (row: HandoffRow): boolean => row.created_ms >= window.start && row.created_ms < window.end;
  const matched = all.filter((h) => inScope(h) && h.payload_head_sha === head && inWindow(h));
  const unattributable = all.filter((h) => inScope(h) && h.payload_head_sha === null && inWindow(h)).length;
  if (matched.length === 0) {
    return stop("G7", "no-admission-for-head", { ...counts, unattributable });
  }
  if (matched.length > 1) return stop("G7", "ambiguous-handoffs", { ...counts, unattributable });
  const only = matched[0];
  if (only === undefined) throw new Error("unreachable: matched length is 1");
  // One head-matched handoff is an INDEPENDENT admission: no column binds a
  // Check row to a delivery, so this attempt is never the selected Check's.
  return {
    outcome: "admission-only",
    gate: null,
    reason: "admission-only",
    admissionDeliveryKey: only.delivery_key,
    unattributable,
    selectedCheckBound: false,
    ...counts,
  };
}

/**
 * The decision procedure in the documented order: input gates, canonical URL,
 * candidate classification against this D1 and this PR, selection among
 * eligible candidates, identities, unique launch, chain.
 */
export function decide(facts: Facts): Decision {
  if (facts.environment !== "staging" && facts.environment !== "production") {
    return rejected("G1", "unsupported-environment");
  }
  const scope = prScope(facts.pr_url);
  if (scope === null) return rejected("G2", "unparsable-pr-url");

  const head = facts.head_ref_oid ?? "";
  const runs = facts.check_runs ?? [];
  const returned = facts.returned ?? runs.length;
  const pagePartial = facts.total !== undefined && (facts.total > 20 || facts.total > returned);
  const counts: Partial<Decision> = {
    eligible: 0,
    foreign: 0,
    unresolved: 0,
    unparsable: 0,
    pagePartial,
  };
  const candidates: { run: CheckRun; parsedId: string; parsedGeneration: number }[] = [];
  for (const run of runs.slice(0, 20)) {
    if (run.name !== CHECK_NAME) continue;
    const parsed = EXTERNAL_ID_PARTS_RE.exec(run.external_id);
    const parsedId = parsed?.[1];
    const parsedGeneration = parsed?.[2] === undefined ? undefined : Number(parsed[2]);
    if (parsedId === undefined || parsedGeneration === undefined) {
      counts.unparsable = (counts.unparsable ?? 0) + 1;
      continue;
    }
    const row = (facts.check_rows ?? []).find((r) => r.external_id === run.external_id);
    if (row === undefined) {
      counts.unresolved = (counts.unresolved ?? 0) + 1;
      continue;
    }
    if (row.owner !== scope.owner || row.repo !== scope.repo || row.pr_number !== scope.number) {
      counts.foreign = (counts.foreign ?? 0) + 1;
      continue;
    }
    if (row.head_sha !== head) {
      // A same-PR row for another head is a superseded attempt: foreign, never ranked.
      counts.foreign = (counts.foreign ?? 0) + 1;
      continue;
    }
    counts.eligible = (counts.eligible ?? 0) + 1;
    candidates.push({ run, parsedId, parsedGeneration });
  }

  if (counts.eligible === 0) {
    if (pagePartial) return stop("G4", "page-partial", counts);
    // Only Check runs proven to belong to this PR and head may anchor the window.
    const resolved = incidentWindow([], facts.pr_updated_at, facts.now);
    if (resolved === null) return stop("G7", "no-incident-anchor", counts);
    return handoffPath(facts, scope, head, { ...counts, anchor: resolved.anchor }, resolved.window);
  }

  const selected = candidates.map((candidate) => candidate.run).sort(compareRuns)[0];
  const chosen = candidates.find((candidate) => candidate.run === selected);
  if (selected === undefined || chosen === undefined) {
    return stop("G5", "check-row-absent", counts);
  }
  const row = (facts.check_rows ?? []).find((r) => r.external_id === selected.external_id);
  if (row === undefined) return stop("G5", "check-row-absent", counts);
  if (row.id !== chosen.parsedId) return stop("G5", "check-id-mismatch", counts);
  if (row.generation !== chosen.parsedGeneration) {
    return stop("G5", "generation-mismatch", counts);
  }
  if (row.check_run_id !== null && row.check_run_id !== selected.id) {
    return stop("G5", "check-run-id-mismatch", counts);
  }

  const launches = (facts.launches ?? []).filter(
    (l) => l.attempt_key === row.attempt_key && l.attempt_generation === row.generation,
  );
  if (launches.length > 1) return stop("G6", "multiple-launches", counts);
  const launch = launches[0];
  if (launch === undefined) {
    const resolved = incidentWindow([selected], facts.pr_updated_at, facts.now);
    if (resolved === null) return stop("G7", "no-incident-anchor", counts);
    return handoffPath(facts, scope, head, { ...counts, anchor: resolved.anchor }, resolved.window);
  }

  const attempt = launch.attempt_id;
  const bound = (facts.handoffs ?? []).filter((h) => h.attempt_id === attempt);
  if (bound.length > 1) return stop("G7", "ambiguous-attempt-handoffs", counts);
  const handoff = bound[0];
  if (handoff !== undefined && handoff.payload_head_sha !== null && handoff.payload_head_sha !== head) {
    return stop("G7", "handoff-head-mismatch", counts);
  }
  const decision: Decision = {
    outcome: "proceed",
    gate: null,
    reason: "bound",
    attemptId: attempt,
    anchor: "check",
    selectedCheckBound: true,
    ...counts,
  };
  if (handoff !== undefined) decision.deliveryKey = handoff.delivery_key;
  return decision;
}

type Doc = {
  text: string;
  block: (lang: string) => string[];
  commandLines: string[];
  sqlLines: string[];
};

function readDoc(text: string): Doc {
  const blocks = new Map<string, string[]>();
  let open: string | null = null;
  let current: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("```")) {
      if (open === null) {
        open = line.slice(3).trim();
        current = [];
      } else {
        const previous = blocks.get(open) ?? [];
        previous.push(current.join("\n"));
        blocks.set(open, previous);
        open = null;
      }
      continue;
    }
    if (open !== null) current.push(line);
  }
  const bash = blocks.get("bash") ?? [];
  const sql = blocks.get("sql") ?? [];
  const commandLines = bash.flatMap((block) => {
    const commands: string[] = [];
    let pending = "";
    for (const line of block.split(/\r?\n/)) {
      const piece = line.trimEnd();
      if (piece.endsWith("\\")) {
        pending += `${piece.slice(0, -1)} `;
        continue;
      }
      const candidate = `${pending}${piece}`.trim();
      pending = "";
      if (/^(gh|wrangler) /.test(candidate)) commands.push(candidate);
    }
    return commands;
  });
  const sqlLines = sql.flatMap((block) => block.split(/\r?\n/));
  return { text, block: (lang) => blocks.get(lang) ?? [], commandLines, sqlLines };
}

type DocCheck = { id: string; run: (doc: Doc, fixture: Fixture) => string[] };

function cells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim().replace(/`/g, "").replace(/^\*\(empty\)\*$/, ""));
}

function tableRow(text: string, label: string): string[] | null {
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const row = cells(line);
    if (row[0] === label) return row;
  }
  return null;
}

/** The select list of one statement: every line before the first `FROM`. */
function selectListOf(statement: string): string {
  const lines = statement.split(/\r?\n/);
  const fromIndex = lines.findIndex((line) => /^\s*FROM\s/i.test(line));
  return (fromIndex === -1 ? lines : lines.slice(0, fromIndex)).join("\n");
}

const DOC_CHECKS: DocCheck[] = [
  {
    id: "doc.environment-map",
    run: ({ text }, fixture) => {
      const failures: string[] = [];
      const envs: Environment[] = ["staging", "production"];
      for (const env of envs) {
        const resource = fixture.environments[env];
        const expected: Record<string, string> = {
          ENVIRONMENT: env,
          "Worker and Workers Logs service": resource["worker"] ?? "",
          Workflow: resource["workflow"] ?? "",
          "D1 database": resource["d1"] ?? "",
          "Queue / DLQ": `${resource["queue"]} / ${resource["dlq"]}`,
          "Container application": resource["container"] ?? "",
          ENV_FLAG: resource["env_flag"] ?? "",
        };
        for (const [label, value] of Object.entries(expected)) {
          const row = tableRow(text, label);
          if (row === null) {
            failures.push(`${label} row is missing`);
            continue;
          }
          const cell = env === "staging" ? row[1] : row[2];
          if (cell !== value) failures.push(`${label} ${env} is "${cell ?? ""}", expected "${value}"`);
        }
      }
      return failures;
    },
  },
  {
    id: "doc.gate-order",
    run: (doc) => {
      const lines = doc.text.split(/\r?\n/);
      const inputGate = lines.findIndex((line) => /^\s*[-*] \*\*G1 /.test(line));
      const firstCommand = lines.findIndex((line) => line.startsWith("```bash"));
      if (inputGate < 0) return ["G1 is not a list item"];
      if (firstCommand < 0) return ["no bash block"];
      return inputGate < firstCommand
        ? []
        : [`G1 (line ${inputGate + 1}) does not precede the first command (line ${firstCommand + 1})`];
    },
  },
  {
    id: "doc.url-contract",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("PR_CANONICAL")) failures.push("the canonical URL is not rebuilt from the parse");
      for (const suffix of ["/files", "/commits", "/checks"]) {
        if (!text.includes(`\`${suffix}\``)) failures.push(`supported suffix ${suffix} is not stated`);
      }
      if (!text.includes("/pull/12/not-a-pr-view")) failures.push("an unsupported suffix is not named as rejected");
      if (!text.includes("letters, digits")) failures.push("the owner/repo character set is not stated");
      return failures;
    },
  },
  {
    id: "doc.commands-read-only",
    run: (doc, fixture) => {
      const failures: string[] = [];
      if (doc.commandLines.length === 0) failures.push("no documented command");
      for (const line of doc.commandLines) {
        const head = line.split(" | ")[0] ?? line;
        if (!fixture.surface.allowed_command_prefixes.some((prefix) => line.startsWith(prefix))) {
          failures.push(`unallowed command: ${line}`);
        }
        for (const token of fixture.surface.forbidden_arguments) {
          if (head.includes(token)) failures.push(`forbidden token "${token}" in: ${head}`);
        }
        if (line.startsWith("gh api ") && !line.includes("--hostname github.com")) {
          failures.push(`gh api is not pinned to github.com: ${line}`);
        }
        if (line.startsWith("gh pr view ") && !line.includes('--repo "github.com/')) {
          failures.push(`gh pr view is not pinned to github.com: ${line}`);
        }
        if (line.startsWith("wrangler ") && !line.includes("$ENV_FLAG")) {
          failures.push(`wrangler command without the environment flag: ${line}`);
        }
        if (line.startsWith("wrangler ") && !line.includes("--config wrangler.local.jsonc")) {
          failures.push(`wrangler command without --config wrangler.local.jsonc: ${line}`);
        }
        if (line.startsWith("wrangler d1 execute ") && !line.includes("--command")) {
          failures.push(`d1 command without --command: ${line}`);
        }
      }
      return failures;
    },
  },
  {
    id: "doc.sql-select-only",
    run: (doc) => {
      const failures: string[] = [];
      const statements = doc.sqlLines
        .join("\n")
        .split(";")
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
      for (const statement of statements) {
        const first = statement.split(/\s+/)[0]?.toUpperCase() ?? "";
        if (first !== "SELECT") failures.push(`non-SELECT statement starts with ${first}`);
      }
      const writes = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|PRAGMA|REPLACE|ATTACH|VACUUM)\b/;
      if (writes.test(doc.sqlLines.join("\n"))) failures.push("a write keyword appears inside an SQL block");
      return failures;
    },
  },
  {
    id: "doc.preview-bounds",
    run: (doc) => {
      const failures: string[] = [];
      const text = doc.text;
      if (!text.includes("substr(data_json, 1, 2000) AS data_preview")) {
        failures.push("data_json is not selected as a bounded preview");
      }
      if (!text.includes("substr(content, 1, 2000) AS content_preview")) {
        failures.push("content is not selected as a bounded preview");
      }
      for (const block of doc.block("sql")) {
        for (const statement of block.split(";")) {
          const selectList = selectListOf(statement);
          if (!/^\s*SELECT\b/i.test(selectList)) continue;
          for (const token of selectList.matchAll(/\b(data_json|content)\b/g)) {
            const index = token.index ?? 0;
            const before = selectList.slice(0, index).trimEnd();
            if (!/(substr|json_extract)\($/.test(before)) {
              failures.push(
                `unbounded ${token[1]} in the select list: ${selectList.replace(/\s+/g, " ").trim().slice(0, 80)}`,
              );
            }
          }
        }
      }
      if (!text.includes("<up-to-20-chosen-ids>")) failures.push("the detail read has no id cap");
      if (!text.includes("<up-to-20-sandbox-output-ids>")) failures.push("the chunk read has no id cap");
      return failures;
    },
  },
  {
    id: "doc.query-caps",
    run: (doc) => {
      const failures: string[] = [];
      const blocks = doc.block("sql");
      const launch = blocks.find((block) => block.includes("FROM review_launches"));
      if (launch === undefined) failures.push("the launch probe is missing");
      else if (!/LIMIT 2;/.test(launch)) failures.push("the launch probe is not capped at two rows");

      const handoffs = blocks.filter((block) => block.includes("FROM review_attempt_handoffs"));
      if (!handoffs.some((block) => /LIMIT 20;/.test(block))) {
        failures.push("no handoff read is capped at twenty rows");
      }

      const publication = blocks.find((block) => block.includes("FROM review_publications"));
      if (publication === undefined) failures.push("the publication read is missing");
      else if (!/LIMIT 10;/.test(publication)) failures.push("the publication read is not capped at ten rows");
      else if (!publication.includes("created_ms >= <window-start-ms>")) {
        failures.push("the publication read has no incident window");
      } else if (!publication.includes("COALESCE(json_extract(payload_json, '$.admittedAttemptId')")) {
        failures.push("the publication read does not use the indexed attempt identity");
      } else if (
        !publication.includes("app_id = '<app-id>'") ||
        !publication.includes("installation_id = <installation-id>")
      ) {
        failures.push("the publication read is not prefixed by both scope columns");
      }

      const boundTerminal = blocks.find(
        (block) => block.includes("attempt_id = '<attempt>'") && block.includes("ORDER BY ts_ms DESC"),
      );
      if (boundTerminal === undefined) failures.push("the bound terminal window is missing");
      else if (!/LIMIT 100;/.test(boundTerminal)) failures.push("the bound terminal window is not capped");

      const forward = blocks.find(
        (block) => block.includes("attempt_id = '<attempt>'") && /LIMIT 512;/.test(block),
      );
      if (forward === undefined) failures.push("the forward page is not the documented attempt budget");

      const delivery = blocks.filter((block) => block.includes("delivery_key = '<delivery-key>'"));
      if (!delivery.some((block) => /LIMIT 100;/.test(block))) failures.push("the delivery page is not capped");
      if (!delivery.some((block) => /LIMIT 50;/.test(block))) failures.push("the delivery terminal window is not capped");

      const github = doc.commandLines.find((line) => line.startsWith("gh api "));
      if (github === undefined) failures.push("the check-runs command is missing");
      else {
        if (!github.includes("per_page=100&page=1")) failures.push("the check-runs page is not explicitly sized");
        if (!github.includes("filter=all")) failures.push("the page does not describe the full matching population");
        if (!github.includes("check_name=mstar-inspector%20review")) {
          failures.push("the check-runs page is not filtered by name server-side");
        }
        if (!github.includes("completed_at")) failures.push("the run completion time is not projected");
        if (!github.includes("returned:")) failures.push("the page does not report its returned count");
        if (!github.includes("[0:20]")) failures.push("the check-runs command has no run cap");
      }

      const failureRead = blocks.find((block) => block.includes("FROM review_failures"));
      if (failureRead === undefined) failures.push("the failure read is missing");
      else if (!/LIMIT 20;/.test(failureRead)) failures.push("the failure read is not capped");
      else if (!failureRead.includes("created_at >= '<window-start-utc>'")) {
        failures.push("the failure read has no typed time window");
      }
      else if (!failureRead.includes("created_at <")) failures.push("the failure read has no window end");

      const deliveryCount = blocks.find((block) => block.includes("FROM webhook_deliveries"));
      if (deliveryCount === undefined) failures.push("the delivery count is missing");
      else {
        if (!/LIMIT 10;/.test(deliveryCount)) failures.push("the delivery count is not capped");
        if (!deliveryCount.includes("created_at <")) failures.push("the delivery count has no window end");
        if (!deliveryCount.includes("repository_full_name = '<owner>/<repo>'")) {
          failures.push("the delivery count is not scoped to this repository");
        }
      }

      if (!doc.text.includes("partial")) failures.push("partial reads are not disclosed");
      return failures;
    },
  },
  {
    id: "doc.workflow-projection",
    run: (doc) => {
      const failures: string[] = [];
      const workflow = doc.commandLines.find((line) => line.startsWith("wrangler workflows instances describe "));
      if (workflow === undefined) return ["the workflow command is missing"];
      const workflowBlock = doc
        .block("bash")
        .find((block) => block.includes("wrangler workflows instances describe"));
      if (workflowBlock === undefined || !workflowBlock.includes("set -o pipefail")) {
        failures.push("producer failure is not propagated from the workflow command");
      }
      const pipeline = doc.commandLines.join("\n");
      if (!pipeline.includes("jq -e ")) failures.push("an empty or rejected response still exits zero");
      if (workflow.includes("--truncate-output-limit")) {
        failures.push("the command carries a flag that does not affect the --json response");
      }
      if (!workflow.includes("| jq ")) return [...failures, "the workflow response is printed unprojected"];
      const program = workflow.slice(workflow.indexOf("| jq "));
      if (program.includes(".error")) failures.push("Workflow error text reaches the transcript");
      if (/\.output|\.\s*"output"|\[\s*"output"\s*\]|\bdetails\b|\bstep_output\b/.test(program)) {
        failures.push("step output is reachable through a literal or an alias");
      }
      if (!program.includes("--arg attempt")) failures.push("the attempt id is not passed to jq");
      if (!program.includes("select(.id == $attempt and")) {
        failures.push("the response is not checked against the attempt id");
      }
      if (!program.includes('IN("complete"')) failures.push("the instance status is not allowlisted");
      if (!program.includes('(.steps | type == "array")')) failures.push("the step history is not required");
      if (!/steps: \[\(\(\.steps \/\/ \[\]\)\[0:40\]\)\[\]/.test(program)) {
        failures.push("the step cap is not bound to .steps");
      }
      if (!/attempts: \[\(\(\.attempts \/\/ \[\]\)\[0:10\]\)\[\]/.test(program)) {
        failures.push("the attempt cap is not bound to .attempts");
      }
      if (!program.includes("step_count")) failures.push("step truncation is not visible");
      if (!program.includes("attempt_count")) failures.push("attempt truncation is not visible");
      return failures;
    },
  },
  {
    id: "doc.admission-boundary",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("independent admission for this head")) {
        failures.push("the handoff path is not scoped to an independent admission");
      }
      if (!text.includes("not ownership of the selected Check")) {
        failures.push("the handoff path does not deny check ownership");
      }
      if (!text.includes("nothing in the schema binds a Check row to a delivery")) {
        failures.push("the missing check-to-delivery binding is not explained");
      }
      if (!text.includes("write the **admission report** and stop")) {
        failures.push("the admission route does not end the investigation");
      }
      if (!text.includes("Phases 3, 4 and 7 do not run")) {
        failures.push("the admission route does not exclude the bound-attempt phases");
      }
      const noCheckRow = text.split(/\r?\n/).find((line) => line.startsWith("| No eligible Check"));
      if (noCheckRow === undefined) failures.push("the no-eligible-check row is missing");
      else {
        if (!noCheckRow.includes("A head-matched handoff was recorded")) {
          failures.push("the positive admission outcome is missing");
        }
        if (!noCheckRow.includes("no such handoff was observed")) {
          failures.push("the absent-handoff outcome is missing");
        }
        if (!text.includes("no matching handoff row was observed in the incident window")) {
          failures.push("the zero-row result is still stated as a missing admission");
        }
      }
      return failures;
    },
  },
  {
    id: "doc.head-scoped-handoff",
    run: (doc) => {
      const failures: string[] = [];
      const blocks = doc.block("sql");
      const headProbe = blocks.find((block) =>
        block.includes("json_extract(payload_json, '$.head_sha') = '<head>'"),
      );
      const nullHead = blocks.find((block) => block.includes("json_extract(payload_json, '$.head_sha') IS NULL"));
      if (headProbe === undefined) failures.push("the head-matched handoff probe is missing");
      else if (
        !headProbe.includes("created_ms >= <window-start-ms>") ||
        !headProbe.includes("created_ms < <window-end-ms>")
      ) {
        failures.push("the head-matched handoff probe has no incident window");
      }
      if (nullHead === undefined) failures.push("the null-head preview is missing");
      else if (
        !nullHead.includes("created_ms >= <window-start-ms>") ||
        !nullHead.includes("created_ms < <window-end-ms>")
      ) {
        failures.push("the null-head preview has no incident window");
      }
      const windowLine = doc.text.split(/\r?\n/).find((line) => line.startsWith("**Incident window.**"));
      if (windowLine === undefined) failures.push("the incident window is not defined");
      else {
        if (!windowLine.includes("fall back to the PR's `updatedAt`")) {
          failures.push("the PR-activity fallback anchor is missing");
        }
        if (!windowLine.includes("**PR-activity window**")) failures.push("the fallback is not labelled");
        if (!windowLine.includes("neither the Check timestamps nor `updatedAt` are usable")) {
          failures.push("the unusable-anchor case is not stated");
        }
      }
      return failures;
    },
  },
  {
    id: "doc.candidate-eligibility",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("among eligible candidates only")) {
        failures.push("selection is not restricted to eligible candidates");
      }
      if (!text.includes("does not hide the requested PR's own Check")) {
        failures.push("a foreign run is not denied the power to hide the target");
      }
      if (!text.includes("**unresolved**")) failures.push("the unresolved class is not stated");
      if (!text.includes("**foreign**")) failures.push("the foreign class is not stated");
      if (!text.includes("`total` exceeds 20")) failures.push("the projection cap is not part of the partial rule");
      if (!text.includes("`total` exceeds `returned`")) {
        failures.push("a truncated page is not part of the partial rule");
      }
      if (!text.includes("newest **observed** eligible run")) {
        failures.push("partial-page selection is not stated as observed-only");
      }
      return failures;
    },
  },
  {
    id: "doc.launch-classes",
    run: ({ text }) => {
      const failures: string[] = [];
      const lines = text.split(/\r?\n/);
      const tableRow = lines.find((line) => line.startsWith("| Launch terminal"));
      const rule = lines.find((line) => line.includes("**A terminal launch is not an execution proof.**"));
      if (rule === undefined) failures.push("the launch decision rule is missing");
      else {
        if (!rule.includes("data.paid = true")) failures.push("the decision rule omits the paid discriminator");
        if (!rule.includes("never refusal")) failures.push("absent execution evidence is not denied as refusal");
      }
      if (tableRow === undefined) {
        failures.push("the launch failure-table row is missing");
        return failures;
      }
      for (const label of ["`paid exit`", "`container loss`", "`unknown`"]) {
        if (!tableRow.includes(label)) failures.push(`the failure row omits ${label}`);
      }
      if (!tableRow.includes("data.paid = true")) failures.push("the paid discriminator is not required");
      if (!tableRow.includes("data.method = 'run_marked'")) failures.push("the paid command identity is not required");
      if (!tableRow.includes("`unavailable` is not loss")) failures.push("an unavailable probe is still read as loss");
      return failures;
    },
  },
  {
    id: "doc.read-budget",
    run: (doc) => {
      const failures: string[] = [];
      const blocks = doc.block("sql");
      const admissionBlocks = blocks.filter(
        (block) =>
          block.includes("'$.head_sha') = '<head>'") ||
          block.includes("'$.head_sha') IS NULL") ||
          block.includes("source = 'consumer'"),
      );
      const admission = admissionBlocks.reduce(
        (total, block) => total + block.split(";").filter((s) => s.trim().length > 0).length,
        0,
      );
      const documented = blocks.reduce(
        (total, block) => total + block.split(";").filter((s) => s.trim().length > 0).length,
        0,
      );
      const bound = documented - admission;
      const noCheck = 1 + admission;
      const selectedNoLaunch = 2 + admission;
      if (bound !== 13) failures.push(`the documented bound route is ${bound} statements, not 13`);
      if (noCheck !== 6) failures.push(`the documented no-check admission is ${noCheck} statements, not 6`);
      if (selectedNoLaunch !== 7) {
        failures.push(`the documented no-launch admission is ${selectedNoLaunch} statements, not 7`);
      }
      const text = doc.text;
      if (!text.includes("13 required D1 statements")) failures.push("the bound-route budget is not stated");
      if (!text.includes("reserves one more")) failures.push("the reserved follow-up is not stated");
      if (!text.includes("selected-Check/no-launch admission documents 7")) {
        failures.push("the no-launch admission budget is not stated");
      }
      if (!text.includes("no-check admission documents 6")) failures.push("the no-check budget is not stated");
      if (!text.includes("No optional D1 reads beyond that reserve")) {
        failures.push("the budget leaves room for optional reads");
      }
      if (!text.includes("one GitHub page")) failures.push("the GitHub page ceiling is not stated");
      if (!text.includes("one Workflow read")) failures.push("the Workflow read ceiling is not stated");
      if (!text.includes("four supplemental Dashboard views")) {
        failures.push("the Dashboard view ceiling is not stated");
      }
      if (!text.includes("200 rows each")) failures.push("the Dashboard row cap is not stated");
      if (!text.includes("capped at 20 messages")) failures.push("the Queue/DLQ cap is not stated");
      return failures;
    },
  },
  {
    id: "doc.admission-events",
    run: (doc) => {
      const failures: string[] = [];
      const blocks = doc.block("sql");
      const policy = [
        "consumer_admission_decided",
        "consumer_guard_retry",
        "consumer_delivery_finished",
        "consumer_handoff_created",
        "consumer_workflow_create",
        "consumer_delivery_dropped",
        "consumer_delivery_thrown",
        "consumer_maintenance_settled",
      ];
      const admissionReads = blocks.filter(
        (block) => block.includes("delivery_key = '<delivery-key>'") && !block.includes("attempt_id = '<attempt>'"),
      );
      if (admissionReads.length < 3) failures.push("the admission chronology is not count plus two pages");
      for (const block of admissionReads) {
        if (!block.includes("source = 'consumer'")) {
          failures.push("an admission read is not scoped to the consumer source");
        }
        if (!block.includes("event IN (")) {
          failures.push("an admission read is not filtered to the admission event names");
          continue;
        }
        for (const name of policy) {
          if (!block.includes(`'${name}'`)) failures.push(`an admission read omits ${name}`);
        }
        if (block.includes("'check_update_finished'") || block.includes("'webhook_enqueued'")) {
          failures.push("an admission read includes an execution- or webhook-scoped event");
        }
        if (!/^SELECT id, ts_ms, attempt_id,/m.test(block) && !block.includes("COUNT(DISTINCT attempt_id)")) {
          failures.push("an admission read does not project the delivery's attempt id");
        }
      }
      const boundReads = blocks.filter(
        (block) => block.includes("attempt_id = '<attempt>'") && block.includes("delivery_key = '<delivery-key>'"),
      );
      if (boundReads.length < 3) failures.push("the bound chronology is not count plus two pages");
      for (const block of boundReads) {
        if (!block.includes("attempt_id IS NULL AND delivery_key = '<delivery-key>'")) {
          failures.push("a bound chronology read omits the delivery's unbound rows");
        }
      }
      return failures;
    },
  },
  {
    id: "doc.redaction-fields",
    run: (doc) => {
      const failures: string[] = [];
      const text = doc.text;
      if (!text.includes("last_error IS NOT NULL AS has_last_error")) {
        failures.push("last_error is not reduced to its existence");
      }
      if (!text.includes("length(last_error) AS last_error_len")) {
        failures.push("last_error is not reduced to its length");
      }
      if (text.includes("substr(error")) failures.push("the failure mechanism text is selected as a preview");
      if (!text.includes("workflow_platform_boundary_failed.data.platform_error_class")) {
        failures.push("the platform class is not read from its own field");
      }
      for (const selection of doc.block("sql")) {
        for (const statement of selection.split(";")) {
          const list = selectListOf(statement);
          if (/\blast_error\b/.test(list) && !list.includes("last_error IS NOT NULL AS has_last_error")) {
            failures.push(`raw last_error selected: ${list.replace(/\s+/g, " ").trim().slice(0, 80)}`);
          }
        }
      }
      return failures;
    },
  },
  {
    id: "doc.workers-window",
    run: ({ text }) => {
      const failures: string[] = [];
      const windowLine = text.split(/\r?\n/).find((line) => line.includes("emission time"));
      if (windowLine === undefined) {
        failures.push("the Workers Logs window is not an emission window");
      } else {
        if (!windowLine.includes("max(MIN(ts_ms) - 30 minutes, now - 7 days)")) {
          failures.push("the window start is not clipped to retention");
        }
        if (!windowLine.includes("min(MAX(ts_ms) + 30 minutes, now)")) {
          failures.push("the window end is not clamped to now");
        }
        if (!windowLine.includes("never wider than the retention window")) {
          failures.push("the window may exceed retention");
        }
        if (!windowLine.includes("unavailable")) failures.push("a lost overlap has no unavailable stop");
        if (!windowLine.includes("200 rows")) failures.push("the Dashboard result is not capped");
      }
      const containerLine = text.split(/\r?\n/).find((line) => line.includes("containers` dataset"));
      if (containerLine === undefined || !containerLine.includes("same clipped interval")) {
        failures.push("the container search is not bounded by the incident interval");
      }
      if (!/sort the Events tab by the mirrored `ts` field/i.test(text)) {
        failures.push("the projection is not sorted by the mirrored timestamp");
      }
      return failures;
    },
  },
  {
    id: "doc.permission-deferral",
    run: ({ text }) => {
      const failures: string[] = [];
      for (const name of [
        "Observability Read",
        "Workers Observability Read",
        "Observability Write",
        "Workers Observability Write",
      ]) {
        if (text.includes(name)) failures.push(`the skill restates the runbook's permission "${name}"`);
      }
      if (!text.includes("owned by the runbook")) failures.push("the optional API prerequisites are not deferred");
      return failures;
    },
  },
  {
    id: "doc.required-reads",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("Required reads are")) failures.push("required reads are not separated");
      if (!text.includes("optional supplemental surfaces")) failures.push("optional surfaces are not separated");
      if (!text.includes("A bound read that hits its cap is a partial result")) {
        failures.push("a capped read is not stopped as partial");
      }
      return failures;
    },
  },
  {
    id: "doc.skill-references",
    run: ({ text }) => {
      const failures: string[] = [];
      const refs = text.match(/§ Cloudflare-native review log access/g) ?? [];
      const pinned = text.match(/§ Cloudflare-native review log access \(read-only runbook\)/g) ?? [];
      if (refs.length < 2 || pinned.length !== refs.length) {
        failures.push("the deploy log-access heading reference is not the runbook heading");
      }
      if (!text.includes("scripts/render-wrangler-config.ts")) {
        failures.push("the rendered-config renderer is not named");
      }
      return failures;
    },
  },
];

function runDocChecks(doc: Doc, fixture: Fixture): { id: string; failures: string[] }[] {
  return DOC_CHECKS.map((check) => ({ id: check.id, failures: check.run(doc, fixture) }));
}

function caseFailures(testCase: Fixture["cases"][number]): string[] {
  const decision = decide(testCase.facts);
  const expected = testCase.expect;
  const failures: string[] = [];
  if (decision.outcome !== expected.outcome) {
    failures.push(`outcome ${decision.outcome}, expected ${expected.outcome}`);
  }
  if (decision.gate !== expected.gate) {
    failures.push(`gate ${decision.gate}, expected ${expected.gate}`);
  }
  if (decision.reason !== expected.reason) {
    failures.push(`reason ${decision.reason}, expected ${expected.reason}`);
  }
  if (expected.attempt_id !== undefined && (decision.attemptId ?? null) !== expected.attempt_id) {
    failures.push(`attempt ${decision.attemptId}, expected ${expected.attempt_id}`);
  }
  if (expected.delivery_key !== undefined && (decision.deliveryKey ?? null) !== expected.delivery_key) {
    failures.push(`delivery key ${decision.deliveryKey}, expected ${expected.delivery_key}`);
  }
  if (
    expected.admission_delivery_key !== undefined &&
    (decision.admissionDeliveryKey ?? null) !== expected.admission_delivery_key
  ) {
    failures.push(
      `admission delivery key ${decision.admissionDeliveryKey}, expected ${expected.admission_delivery_key}`,
    );
  }
  if (
    expected.selected_check_bound !== undefined &&
    decision.selectedCheckBound !== expected.selected_check_bound
  ) {
    failures.push(`selected check bound ${decision.selectedCheckBound}, expected ${expected.selected_check_bound}`);
  }
  const counts: [keyof Expectation, keyof Decision][] = [
    ["eligible", "eligible"],
    ["foreign", "foreign"],
    ["unresolved", "unresolved"],
    ["unparsable", "unparsable"],
  ];
  for (const [expectedKey, decisionKey] of counts) {
    const want = expected[expectedKey];
    if (typeof want === "number" && decision[decisionKey] !== want) {
      failures.push(`${decisionKey} ${String(decision[decisionKey])}, expected ${want}`);
    }
  }
  if (expected.unattributable !== undefined && decision.unattributable !== expected.unattributable) {
    failures.push(`unattributable ${decision.unattributable}, expected ${expected.unattributable}`);
  }
  if (expected.page_partial !== undefined && (decision.pagePartial ?? false) !== expected.page_partial) {
    failures.push(`page partial ${decision.pagePartial}, expected ${expected.page_partial}`);
  }
  if (expected.anchor !== undefined && decision.anchor !== expected.anchor) {
    failures.push(`anchor ${decision.anchor}, expected ${expected.anchor}`);
  }
  return failures;
}

type SelfTest = { id: string; check: string; mutate: (text: string) => string };

const SELF_TESTS: SelfTest[] = [
  {
    id: "environment-map-mutation",
    check: "doc.environment-map",
    mutate: (text) => text.replace("mstar-inspector-prod-db", "mstar-inspector-db"),
  },
  {
    id: "input-gate-after-command",
    check: "doc.gate-order",
    mutate: (text) => text.replace("## Workflow\n", "## Workflow\n\n```bash\ngh pr view x\n```\n"),
  },
  {
    id: "canonical-url-removed",
    check: "doc.url-contract",
    mutate: (text) => text.split("PR_CANONICAL").join("PR_URL"),
  },
  {
    id: "host-pin-removed",
    check: "doc.commands-read-only",
    mutate: (text) => text.split("--hostname github.com ").join(""),
  },
  {
    id: "d1-without-command",
    check: "doc.commands-read-only",
    mutate: (text) => text.replace(' --command "$SQL"', ""),
  },
  {
    id: "write-in-sql-block",
    check: "doc.sql-select-only",
    mutate: (text) => text.replace("LIMIT 512;", "LIMIT 512;\nDELETE FROM review_attempt_events;"),
  },
  {
    id: "bare-data-json-in-select-list",
    check: "doc.preview-bounds",
    mutate: (text) =>
      text.replace(
        "SELECT id, ts_ms, event, outcome, error_code,\n       substr(data_json, 1, 2000) AS data_preview",
        "SELECT id, ts_ms, event, outcome, error_code,\n       data_json\n       substr(data_json, 1, 2000) AS data_preview",
      ),
  },
  {
    id: "bare-content-in-select-list",
    check: "doc.preview-bounds",
    mutate: (text) =>
      text.replace(
        "SELECT id, ts_ms, event, substr(content, 1, 2000) AS content_preview",
        "SELECT id, ts_ms, event,\n       content\n       substr(content, 1, 2000) AS content_preview",
      ),
  },
  {
    id: "publication-cap-removed",
    check: "doc.query-caps",
    mutate: (text) => text.replace("ORDER BY created_ms\nLIMIT 10;", "ORDER BY created_ms;"),
  },
  {
    id: "launch-probe-uncapped",
    check: "doc.query-caps",
    mutate: (text) => text.replace("WHERE attempt_key = '<attempt-key>' AND attempt_generation = <generation>\nLIMIT 2;", "WHERE attempt_key = '<attempt-key>' AND attempt_generation = <generation>;"),
  },
  {
    id: "pipefail-removed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("set -o pipefail\n", ""),
  },
  {
    id: "empty-instance-guard-removed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("jq -e --arg attempt", "jq --arg attempt"),
  },
  {
    id: "workflow-error-text-reintroduced",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("step_count:", "error_class: .error, step_count:"),
  },
  {
    id: "step-cap-changed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("[0:40]", "[0:400]"),
  },
  {
    id: "attempt-cap-changed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("[0:10]", "[0:100]"),
  },
  {
    id: "instance-id-guard-removed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("select(.id == $attempt and ", "select("),
  },
  {
    id: "status-guard-removed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace('IN("complete"', 'IN('),
  },
  {
    id: "steps-guard-removed",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace(' and (.steps | type == "array")', ""),
  },
  {
    id: "step-output-reintroduced",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("step_count:", 'output: ((.output // "") | tostring | .[0:200]), step_count:'),
  },
  {
    id: "details-alias-output",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("step_count:", "details: .output, step_count:"),
  },
  {
    id: "details-in-step-object",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("{name, type, success", "{name, details: .output, type, success"),
  },
  {
    id: "step-output-in-step-object",
    check: "doc.workflow-projection",
    mutate: (text) => text.replace("{name, type, success", "{name, step_output: .output, type, success"),
  },
  {
    id: "handoff-head-filter-removed",
    check: "doc.head-scoped-handoff",
    mutate: (text) =>
      text.replace(
        "json_extract(payload_json, '$.head_sha') = '<head>'",
        "json_extract(payload_json, '$.head_sha') IS NOT NULL",
      ),
  },
  {
    id: "handoff-window-removed",
    check: "doc.head-scoped-handoff",
    mutate: (text) =>
      text.replace(
        "  AND json_extract(payload_json, '$.head_sha') = '<head>'\n  AND created_ms >= <window-start-ms> AND created_ms < <window-end-ms>\n",
        "  AND json_extract(payload_json, '$.head_sha') = '<head>'\n",
      ),
  },
  {
    id: "null-head-window-removed",
    check: "doc.head-scoped-handoff",
    mutate: (text) =>
      text.replace(
        "  AND json_extract(payload_json, '$.head_sha') IS NULL\n  AND created_ms >= <window-start-ms> AND created_ms < <window-end-ms>\n",
        "  AND json_extract(payload_json, '$.head_sha') IS NULL\n",
      ),
  },
  {
    id: "publication-window-removed",
    check: "doc.query-caps",
    mutate: (text) =>
      text.replace(
        "               json_extract(payload_json, '$.attemptId')) = '<attempt>'\n  AND created_ms >= <window-start-ms> AND created_ms < <window-end-ms>\n",
        "               json_extract(payload_json, '$.attemptId')) = '<attempt>'\n",
      ),
  },
  {
    id: "publication-installation-prefix-removed",
    check: "doc.query-caps",
    mutate: (text) => text.replace(" AND installation_id = <installation-id>", ""),
  },
  {
    id: "utc-window-merged",
    check: "doc.query-caps",
    mutate: (text) => text.replace("created_at >= '<window-start-utc>'", "created_at >= <window-start-ms>"),
  },
  {
    id: "zero-row-claims-admission",
    check: "doc.admission-boundary",
    mutate: (text) =>
      text.replace(
        "no matching handoff row was observed in the incident window",
        "no admission is recorded for this head",
      ),
  },
  {
    id: "publication-index-path-removed",
    check: "doc.query-caps",
    mutate: (text) =>
      text.replace(
        "COALESCE(json_extract(payload_json, '$.admittedAttemptId'),\n               json_extract(payload_json, '$.attemptId')) = '<attempt>'",
        "json_extract(payload_json, '$.admittedAttemptId') = '<attempt>'",
      ),
  },
  {
    id: "no-check-row-nonarrival",
    check: "doc.admission-boundary",
    mutate: (text) => text.replace("A head-matched handoff was recorded", "The delivery never arrived"),
  },
  {
    id: "pr-fallback-removed",
    check: "doc.head-scoped-handoff",
    mutate: (text) => text.replace("fall back to the PR's `updatedAt` from Phase 1", "stop"),
  },
  {
    id: "eligibility-removed",
    check: "doc.candidate-eligibility",
    mutate: (text) => text.replace("among eligible candidates only", "among all candidates"),
  },
  {
    id: "admission-exit-removed",
    check: "doc.admission-boundary",
    mutate: (text) =>
      text.replace(
        "and there is no publication to close, so Phases 3, 4 and 7 do not run",
        "and Phases 3, 4 and 7 still run",
      ),
  },
  {
    id: "launch-proof-claimed",
    check: "doc.launch-classes",
    mutate: (text) =>
      text.replace("A terminal launch is not an execution proof", "A terminal launch proves a paid exit"),
  },
  {
    id: "workers-window-min-anchor-removed",
    check: "doc.workers-window",
    mutate: (text) =>
      text.replace(
        "max(MIN(ts_ms) - 30 minutes, now - 7 days)",
        "MIN(ts_ms) - 30 minutes",
      ),
  },
  {
    id: "admission-filter-removed",
    check: "doc.admission-events",
    mutate: (text) =>
      text.replace(
        "  AND event IN ('consumer_admission_decided', 'consumer_guard_retry',\n                'consumer_delivery_finished', 'consumer_handoff_created',\n                'consumer_workflow_create', 'consumer_delivery_dropped',\n                'consumer_delivery_thrown', 'consumer_maintenance_settled');",
        ";",
      ),
  },
  {
    id: "admission-source-removed",
    check: "doc.admission-events",
    mutate: (text) => text.replace("  AND source = 'consumer'\n", ""),
  },
  {
    id: "last-error-raw",
    check: "doc.redaction-fields",
    mutate: (text) =>
      text.replace(
        "last_error IS NOT NULL AS has_last_error, length(last_error) AS last_error_len,",
        "last_error,",
      ),
  },
  {
    id: "delivery-window-removed",
    check: "doc.query-caps",
    mutate: (text) =>
      text.replace(
        "repository_full_name = '<owner>/<repo>'\n  AND created_at >= '<window-start-utc>' AND created_at < '<window-end-utc>'",
        "repository_full_name = '<owner>/<repo>'",
      ),
  },
  {
    id: "webhook-repo-filter-removed",
    check: "doc.query-caps",
    mutate: (text) => text.replace("WHERE repository_full_name = '<owner>/<repo>'\n  AND ", "WHERE "),
  },
  {
    id: "github-page-size-removed",
    check: "doc.query-caps",
    mutate: (text) => text.replace("?per_page=100&page=1", ""),
  },
  {
    id: "check-name-filter-removed",
    check: "doc.query-caps",
    mutate: (text) => text.replace("&check_name=mstar-inspector%20review", ""),
  },
  {
    id: "failure-preview-reintroduced",
    check: "doc.redaction-fields",
    mutate: (text) =>
      text.replace(
        "SELECT id, stage, error_code, created_at",
        "SELECT id, stage, error_code, created_at, substr(error, 1, 200) AS error_preview",
      ),
  },
  {
    id: "launch-paid-flag-removed",
    check: "doc.launch-classes",
    mutate: (text) => text.split("data.paid = true").join("the paid flag"),
  },
  {
    id: "read-budget-optional-room",
    check: "doc.read-budget",
    mutate: (text) => text.replace("No optional D1 reads beyond that reserve", "Optional D1 reads are allowed"),
  },
  {
    id: "permission-name-reintroduced",
    check: "doc.permission-deferral",
    mutate: (text) => text.replace("owned by the runbook", "Observability Write, owned by the runbook"),
  },
  {
    id: "partial-stop-removed",
    check: "doc.required-reads",
    mutate: (text) => text.replace("A bound read that hits its cap is a partial result", "A capped read is complete"),
  },
  {
    id: "wrangler-config-removed",
    check: "doc.commands-read-only",
    mutate: (text) => text.split(" --config wrangler.local.jsonc").join(""),
  },
  {
    id: "runbook-heading-reverted",
    check: "doc.skill-references",
    mutate: (text) =>
      text.split("§ Cloudflare-native review log access (read-only runbook)").join("§ Cloudflare-native review log access"),
  },
  {
    id: "renderer-reference-removed",
    check: "doc.skill-references",
    mutate: (text) => text.split("scripts/render-wrangler-config.ts").join("scripts/render-config.ts"),
  },
];

function clonedCase(fixture: Fixture, id: string): Fixture["cases"][number] | undefined {
  const copy = JSON.parse(JSON.stringify(fixture)) as Fixture;
  return copy.cases.find((candidate) => candidate.id === id);
}

function mutatedCaseFailures(fixture: Fixture): { id: string; failures: string[] }[] {
  const results: { id: string; failures: string[] }[] = [];

  const flipped = clonedCase(fixture, "two-launches-share-the-pair");
  if (flipped === undefined) {
    results.push({ id: "model.multiple-launches-flipped", failures: ["case is missing"] });
  } else {
    flipped.expect.outcome = "proceed";
    flipped.expect.gate = null;
    results.push({ id: "model.multiple-launches-flipped", failures: caseFailures(flipped) });
  }

  const dropped = JSON.parse(JSON.stringify(fixture)) as Fixture;
  const target = dropped.cases.find((c) => c.id === "newest-run-selected-among-generations");
  if (target === undefined) {
    results.push({ id: "model.newest-run-selected-among-generations", failures: ["case is missing"] });
  } else {
    target.facts.launches = (target.facts.launches ?? []).filter((launch) => launch.attempt_generation === 1);
    results.push({ id: "model.newest-run-selected-among-generations", failures: caseFailures(target) });
  }

  const aliasCase = clonedCase(fixture, "unsupported-environment-alias");
  if (aliasCase === undefined) {
    results.push({ id: "model.unsupported-environment-alias", failures: ["case is missing"] });
  } else {
    aliasCase.facts.environment = "staging";
    results.push({ id: "model.unsupported-environment-alias", failures: caseFailures(aliasCase) });
  }

  const claimed = clonedCase(fixture, "two-attempt-keys-one-handoff-stays-admission-only");
  if (claimed === undefined) {
    results.push({ id: "model.admission-ownership-claim", failures: ["case is missing"] });
  } else {
    claimed.expect.selected_check_bound = true;
    results.push({ id: "model.admission-ownership-claim", failures: caseFailures(claimed) });
  }

  const hidden = clonedCase(fixture, "foreign-newer-run-does-not-hide-eligible");
  if (hidden === undefined) {
    results.push({ id: "model.foreign-run-selected", failures: ["case is missing"] });
  } else {
    hidden.expect.attempt_id = "9d2a6c48-3f11-4f7e-8a2b-5c6d7e8f9a01";
    results.push({ id: "model.foreign-run-selected", failures: caseFailures(hidden) });
  }

  const partial = clonedCase(fixture, "eligible-on-partial-page");
  if (partial === undefined) {
    results.push({ id: "model.partial-selection-hidden", failures: ["case is missing"] });
  } else {
    partial.expect.page_partial = false;
    results.push({ id: "model.partial-selection-hidden", failures: caseFailures(partial) });
  }

  const fallback = clonedCase(fixture, "eligible-check-empty-start-pr-fallback");
  if (fallback === undefined) {
    results.push({ id: "model.no-launch-fallback-claimed-as-check", failures: ["case is missing"] });
  } else {
    fallback.expect.anchor = "check";
    results.push({ id: "model.no-launch-fallback-claimed-as-check", failures: caseFailures(fallback) });
  }

  const anchored = clonedCase(fixture, "no-check-one-head-handoff");
  if (anchored === undefined) {
    results.push({ id: "model.pr-anchor-claimed-as-check", failures: ["case is missing"] });
  } else {
    anchored.expect.anchor = "check";
    results.push({ id: "model.pr-anchor-claimed-as-check", failures: caseFailures(anchored) });
  }
  return results;
}

function fail(report: string[]): never {
  for (const line of report) console.error(line);
  process.exit(1);
}

/**
 * The shipped procedure is SKILL.md plus every reference file it names under
 * `references/`, concatenated in a fixed order with SKILL.md first so
 * `doc.gate-order` still sees G1 before the first bash block. Every referenced
 * file must exist and every file on disk must be referenced.
 */
function readSkillDoc(root: string, skillRelPath: string): string {
  const skillDir = dirname(skillRelPath);
  const skillText = readFileSync(join(root, skillRelPath), "utf8");
  const referenced = [
    ...new Set([...skillText.matchAll(/references\/[A-Za-z0-9._-]+\.md/g)].map((match) => match[0])),
  ].sort();
  if (referenced.length === 0) {
    throw new Error(`skill ${skillRelPath} names no references/*.md file`);
  }
  const refDir = join(root, skillDir, "references");
  const onDisk = existsSync(refDir)
    ? readdirSync(refDir)
        .filter((name) => name.endsWith(".md"))
        .map((name) => `references/${name}`)
        .sort()
    : [];
  for (const rel of referenced) {
    if (!onDisk.includes(rel)) throw new Error(`skill ${skillRelPath} references missing ${rel}`);
  }
  for (const rel of onDisk) {
    if (!referenced.includes(rel)) throw new Error(`skill ${skillRelPath} has unreferenced ${rel}`);
  }
  const parts = [
    skillText,
    ...referenced.map((rel) => readFileSync(join(root, skillDir, rel), "utf8")),
  ];
  return parts.map((part) => part.replace(/\s+$/, "")).join("\n\n");
}

export async function main(root: string): Promise<void> {
  const fixturePath = join(root, ".agents/skills/investigate-live-review/fixtures/pressure-cases.json");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
  const doc = readDoc(readSkillDoc(root, fixture.skill));

  const lines: string[] = [];
  const failures: string[] = [];

  lines.push("Shipped-procedure checks (the prose, SQL and commands the operator runs):");
  for (const result of runDocChecks(doc, fixture)) {
    if (result.failures.length === 0) lines.push(`PASS  ${result.id}`);
    else {
      lines.push(`FAIL  ${result.id}`);
      for (const failure of result.failures) failures.push(`  ${result.id}: ${failure}`);
    }
  }

  lines.push("");
  lines.push("Decision-model cases (a model of the rules, not the shipped procedure):");
  for (const testCase of fixture.cases) {
    const result = caseFailures(testCase);
    const decision = decide(testCase.facts);
    const label = `${decision.outcome}${decision.gate === null ? "" : ` ${decision.gate}`} ${decision.reason}`;
    if (result.length === 0) lines.push(`PASS  model.${testCase.id} → ${label}`);
    else {
      lines.push(`FAIL  model.${testCase.id}`);
      for (const failure of result) failures.push(`  model.${testCase.id}: ${failure}`);
    }
  }

  lines.push("");
  lines.push("Negative self-tests (each mutation must fail its named check):");
  for (const test of SELF_TESTS) {
    const mutated = readDoc(test.mutate(doc.text));
    const check = DOC_CHECKS.find((candidate) => candidate.id === test.check);
    const detected = check === undefined ? ["unknown check"] : check.run(mutated, fixture);
    if (detected.length === 0) {
      lines.push(`FAIL  self-test.${test.id}`);
      failures.push(`  self-test.${test.id}: ${test.check} did not notice the mutation`);
    } else {
      lines.push(`PASS  self-test.${test.id} (${test.check} caught it)`);
    }
  }

  const caseMutations = mutatedCaseFailures(fixture);
  for (const mutation of caseMutations) {
    if (mutation.failures.length === 0) {
      lines.push(`FAIL  self-test.${mutation.id}`);
      failures.push(`  self-test.${mutation.id}: the decision model accepted corrupt facts`);
    } else {
      lines.push(`PASS  self-test.${mutation.id} (decision changed)`);
    }
  }

  for (const line of lines) console.log(line);
  if (failures.length > 0) fail(["", ...failures, "", "investigate-live-review skill validation failed."]);
  console.log(
    `\n${DOC_CHECKS.length} shipped-procedure checks, ${fixture.cases.length} decision-model cases, ` +
      `${SELF_TESTS.length + caseMutations.length} negative self-tests: all pass.`,
  );
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  main(root).catch((error: unknown) => {
    console.error(`check-investigate-live-review-skill failed: ${String(error)}`);
    process.exit(1);
  });
}
