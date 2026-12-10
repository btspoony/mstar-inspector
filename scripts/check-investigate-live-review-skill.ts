#!/usr/bin/env bun
/**
 * Offline validator for the investigate-live-review skill.
 *
 * Runs the skill's decision procedure against the recorded pressure cases and
 * checks the skill text against the same invariants, so a broken environment
 * map, an unsafe command, a non-unique join or an unhead-scoped handoff fails
 * here instead of in an incident. `--self-test` (always on) mutates the input
 * to prove each check can fail. Nothing in this file calls GitHub or
 * Cloudflare.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Environment = "staging" | "production";

type CheckRun = {
  id: number;
  name: string;
  external_id: string;
  status: string;
  started_at: string;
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
};

export type Facts = {
  environment: string;
  pr_url: string;
  head_ref_oid?: string;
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
const PR_URL_PARTS_RE = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/;
const EXTERNAL_ID_PARTS_RE =
  /^mstar-check:v1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d*)$/;

type PrScope = { owner: string; repo: string; number: number };

function prScope(url: string): PrScope | null {
  const match = PR_URL_PARTS_RE.exec(url);
  if (match === null) return null;
  const owner = match[1];
  const repo = match[2];
  const number = match[3];
  if (owner === undefined || repo === undefined || number === undefined) return null;
  return { owner, repo, number: Number(number) };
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

function handoffPath(facts: Facts, head: string): Decision {
  const all = facts.handoffs ?? [];
  const matched = all.filter((h) => h.payload_head_sha === head);
  const unattributable = all.filter((h) => h.payload_head_sha === null).length;
  if (matched.length === 0) return stop("G7", "no-admission-for-head", { unattributable });
  if (matched.length > 1) return stop("G7", "ambiguous-handoffs", { unattributable });
  const only = matched[0];
  if (only === undefined) throw new Error("unreachable: matched length is 1");
  // One head-matched handoff is an INDEPENDENT admission: no column binds a
  // check row to a delivery, so this attempt is never the selected check's.
  return {
    outcome: "admission-only",
    gate: null,
    reason: "admission-only",
    admissionDeliveryKey: only.delivery_key,
    unattributable,
    selectedCheckBound: false,
  };
}

/**
 * The skill's decision procedure, in the order the body states it: input
 * gates, run selection, check row, head, stored run id, unique launch, chain.
 */
export function decide(facts: Facts): Decision {
  if (facts.environment !== "staging" && facts.environment !== "production") {
    return rejected("G1", "unsupported-environment");
  }
  const scope = prScope(facts.pr_url);
  if (scope === null) return rejected("G2", "unparsable-pr-url");

  const head = facts.head_ref_oid ?? "";
  const candidates = (facts.check_runs ?? [])
    .filter((run) => run.name === CHECK_NAME && EXTERNAL_ID_PARTS_RE.test(run.external_id))
    .sort(compareRuns);
  const selected = candidates[0];
  if (selected === undefined) return handoffPath(facts, head);

  const parsed = EXTERNAL_ID_PARTS_RE.exec(selected.external_id);
  const parsedId = parsed?.[1];
  const parsedGeneration = parsed?.[2] === undefined ? undefined : Number(parsed[2]);
  if (parsedId === undefined || parsedGeneration === undefined) {
    return stop("G4", "unparsable-external-id");
  }

  const row = (facts.check_rows ?? []).find((r) => r.external_id === selected.external_id);
  if (row === undefined) return stop("G5", "check-row-absent");
  if (row.id !== parsedId) return stop("G5", "check-id-mismatch");
  if (row.generation !== parsedGeneration) return stop("G5", "generation-mismatch");
  if (row.owner !== scope.owner || row.repo !== scope.repo || row.pr_number !== scope.number) {
    return stop("G5", "scope-mismatch");
  }
  if (row.head_sha !== head) return stop("G3", "head-mismatch");
  if (row.check_run_id !== null && row.check_run_id !== selected.id) {
    return stop("G5", "check-run-id-mismatch");
  }

  const launches = (facts.launches ?? []).filter(
    (l) => l.attempt_key === row.attempt_key && l.attempt_generation === row.generation,
  );
  if (launches.length > 1) return stop("G6", "multiple-launches");
  const launch = launches[0];
  if (launch === undefined) return handoffPath(facts, head);

  const attempt = launch.attempt_id;
  const bound = (facts.handoffs ?? []).filter((h) => h.attempt_id === attempt);
  if (bound.length > 1) return stop("G7", "ambiguous-attempt-handoffs");
  const handoff = bound[0];
  if (handoff !== undefined && handoff.payload_head_sha !== null && handoff.payload_head_sha !== head) {
    return stop("G7", "handoff-head-mismatch");
  }
  const decision: Decision = {
    outcome: "proceed",
    gate: null,
    reason: "bound",
    attemptId: attempt,
    selectedCheckBound: true,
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

const DOC_CHECKS: DocCheck[] = [
  {
    id: "doc.frontmatter",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!/^---\r?\n(?:[\s\S]*?\n)?name: investigate-live-review\r?\n/.test(text)) {
        failures.push("frontmatter name is not investigate-live-review");
      }
      if (!/^description: \S/m.test(text)) failures.push("frontmatter description is missing");
      return failures;
    },
  },
  {
    id: "doc.headings",
    run: ({ text }) => {
      const required = ["Load Order", "Workflow", "Decision Rules", "Evidence", "References"];
      return required
        .filter((heading) => !new RegExp(`^## ${heading}$`, "m").test(text))
        .map((heading) => `missing heading ${heading}`);
    },
  },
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
    id: "doc.gates",
    run: ({ text }) =>
      ["G1", "G2", "G3", "G4", "G5", "G6", "G7"]
        .filter((gate) => !text.includes(`**${gate} —`))
        .map((gate) => `gate ${gate} is not stated`),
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
    id: "doc.commands-read-only",
    run: (doc, fixture) => {
      const failures: string[] = [];
      if (doc.commandLines.length === 0) failures.push("no documented command");
      for (const line of doc.commandLines) {
        if (!fixture.surface.allowed_command_prefixes.some((prefix) => line.startsWith(prefix))) {
          failures.push(`unallowed command: ${line}`);
        }
        for (const token of fixture.surface.forbidden_arguments) {
          if (line.includes(token)) failures.push(`forbidden token "${token}" in: ${line}`);
        }
        if (line.startsWith("wrangler ") && !line.includes("$ENV_FLAG")) {
          failures.push(`wrangler command without the environment flag: ${line}`);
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
    id: "doc.bounded-reads",
    run: (doc) => {
      const failures: string[] = [];
      const text = doc.text;
      if (!text.includes("COUNT(*) AS events")) failures.push("the chronology has no count-first statement");
      if (!text.includes("substr(data_json, 1, 2000) AS data_preview")) {
        failures.push("data_json is not selected as a bounded preview");
      }
      if (!text.includes("substr(content, 1, 2000) AS content_preview")) {
        failures.push("content is not selected as a bounded preview");
      }
      for (const block of doc.block("sql")) {
        for (const statement of block.split(";")) {
          const lines = statement.split(/\r?\n/);
          const fromIndex = lines.findIndex((line) => /^\s*FROM\s/i.test(line));
          const selectList = (fromIndex === -1 ? lines : lines.slice(0, fromIndex)).join("\n");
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
      const pages = doc.block("sql").filter((block) => block.includes("LIMIT 200"));
      if (pages.length !== 1) {
        failures.push("expected exactly one keyset page capped at 200 rows");
      } else {
        const page = pages[0] ?? "";
        if (page.includes("data_json")) failures.push("the metadata page also selects data_json");
        if (page.includes("content")) failures.push("the metadata page also selects content");
      }
      const deliveryPages = doc.block("sql").filter((block) => block.includes("LIMIT 100"));
      if (deliveryPages.length !== 1) {
        failures.push("the delivery-only page is not bounded");
      } else if (!(deliveryPages[0] ?? "").includes("ts_ms > <last_ts_ms>")) {
        failures.push("the delivery-only page has no continuation cursor");
      }
      if (!doc.block("sql").some((block) => block.includes("LIMIT 10"))) {
        failures.push("the publication read is not bounded");
      }
      const workflow = doc.commandLines.find((line) => line.startsWith("wrangler workflows instances describe "));
      if (workflow === undefined) {
        failures.push("the workflow command is missing");
      } else if (!workflow.includes("| jq ")) {
        failures.push("the workflow response is printed unprojected");
      } else {
        if (workflow.includes("--truncate-output-limit")) {
          failures.push("the command carries a flag that does not affect the --json response");
        }
        const program = workflow.slice(workflow.indexOf("| jq "));
        const boundedError = 'error: ((.error // "") | tostring | .[0:200])';
        const bounded = program.split(boundedError).length - 1;
        if (bounded !== 3) {
          failures.push(`the projection bounds ${bounded} of 3 error levels (instance, step, attempt)`);
        }
        if (/(^|[,{])\s*error\s*[,}]/.test(program)) {
          failures.push("the projection emits a whole error object");
        }
        if (!program.includes(".[0:200]")) {
          failures.push("the workflow projection carries no preview bound");
        }
      }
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
      if (!text.includes("not ownership of the selected check")) {
        failures.push("the handoff path does not deny check ownership");
      }
      if (!text.includes("selected check's relationship to it is unproven")) {
        failures.push("the unproven relationship is not stated");
      }
      if (!text.includes("nothing in the schema binds a check row to a delivery")) {
        failures.push("the missing check-to-delivery binding is not explained");
      }
      return failures;
    },
  },
  {
    id: "doc.head-scoped-handoff",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("json_extract(payload_json, '$.head_sha') = '<head>'")) {
        failures.push("the handoff query does not require payload head equality");
      }
      if (!text.includes("json_extract(payload_json, '$.head_sha') IS NULL")) {
        failures.push("null-head deliveries are not counted separately");
      }
      return failures;
    },
  },
  {
    id: "doc.unique-binding",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("exactly one launch row")) failures.push("launch uniqueness is not stated");
      if (!text.includes("Never pick the first")) failures.push("the no-guessing rule is not stated");
      if (!text.includes("greatest `started_at`")) failures.push("run selection is not stated deterministically");
      return failures;
    },
  },
  {
    id: "doc.permissions",
    run: ({ text }) => {
      const failures: string[] = [];
      if (!text.includes("Required reads are")) failures.push("required reads are not separated");
      if (!text.includes("optional supplemental surfaces")) failures.push("optional surfaces are not separated");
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
  if (expected.unattributable !== undefined && decision.unattributable !== expected.unattributable) {
    failures.push(`unattributable ${decision.unattributable}, expected ${expected.unattributable}`);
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
    id: "gate-removal",
    check: "doc.gates",
    mutate: (text) => text.replace("**G6 — exactly one launch row.**", "**GX — exactly one launch row.**"),
  },
  {
    id: "command-before-input-gates",
    check: "doc.gate-order",
    mutate: (text) => text.replace("## Workflow\n", "## Workflow\n\n```bash\ngh pr view x\n```\n"),
  },
  {
    id: "d1-without-command",
    check: "doc.commands-read-only",
    mutate: (text) => text.replace(' --command "$SQL"', ""),
  },
  {
    id: "write-in-sql-block",
    check: "doc.sql-select-only",
    mutate: (text) => text.replace("LIMIT 200;", "LIMIT 200;\nDELETE FROM review_attempt_events;"),
  },
  {
    id: "unbounded-event-page",
    check: "doc.bounded-reads",
    mutate: (text) => text.replace("LIMIT 200", ""),
  },
  {
    id: "bare-data-json-in-select-list",
    check: "doc.bounded-reads",
    mutate: (text) =>
      text.replace(
        "SELECT id, ts_ms, event, outcome, error_code,\n       substr(data_json, 1, 2000) AS data_preview",
        "SELECT id, ts_ms, event, outcome, error_code,\n       data_json\n       substr(data_json, 1, 2000) AS data_preview",
      ),
  },
  {
    id: "bare-content-in-select-list",
    check: "doc.bounded-reads",
    mutate: (text) =>
      text.replace(
        "SELECT id, ts_ms, event, substr(content, 1, 2000) AS content_preview",
        "SELECT id, ts_ms, event,\n       content\n       substr(content, 1, 2000) AS content_preview",
      ),
  },
  {
    id: "workflow-error-unbounded",
    check: "doc.bounded-reads",
    mutate: (text) => text.split('error: ((.error // "") | tostring | .[0:200])').join("error"),
  },
  {
    id: "flag-claimed-as-json-bound",
    check: "doc.bounded-reads",
    mutate: (text) => text.replace("--json $ENV_FLAG \\", "--json --truncate-output-limit 200 $ENV_FLAG \\"),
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
    id: "launch-uniqueness-removed",
    check: "doc.unique-binding",
    mutate: (text) => text.split("exactly one launch row").join("a launch row"),
  },
  {
    id: "permission-split-removed",
    check: "doc.permissions",
    mutate: (text) => text.replace("optional supplemental surfaces", "other surfaces"),
  },
  {
    id: "preview-bound-removed",
    check: "doc.bounded-reads",
    mutate: (text) => text.replace("substr(data_json, 1, 2000)", "data_json"),
  },
  {
    id: "workflow-projection-removed",
    check: "doc.bounded-reads",
    mutate: (text) => text.replace("| jq '{id, status", "| tee"),
  },
  {
    id: "delivery-page-unpaginated",
    check: "doc.bounded-reads",
    mutate: (text) => text.replace("LIMIT 100;", ";"),
  },
  {
    id: "admission-ownership-claimed",
    check: "doc.admission-boundary",
    mutate: (text) => text.replace("not ownership of the selected check", "ownership of the selected check"),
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
    results.push({ id: "case.multiple-launches-flipped", failures: ["case is missing"] });
  } else {
    flipped.expect.outcome = "proceed";
    flipped.expect.gate = null;
    results.push({ id: "case.multiple-launches-flipped", failures: caseFailures(flipped) });
  }

  const dropped = JSON.parse(JSON.stringify(fixture)) as Fixture;
  const target = dropped.cases.find((c) => c.id === "newest-run-selected-among-generations");
  if (target === undefined) {
    results.push({ id: "case.newest-run-selected-among-generations", failures: ["case is missing"] });
  } else {
    target.facts.launches = (target.facts.launches ?? []).filter(
      (launch) => launch.attempt_generation === 1,
    );
    results.push({ id: "case.newest-run-selected-among-generations", failures: caseFailures(target) });
  }

  const aliasCase = clonedCase(fixture, "unsupported-environment-alias");
  if (aliasCase === undefined) {
    results.push({ id: "case.unsupported-environment-alias", failures: ["case is missing"] });
  } else {
    aliasCase.facts.environment = "staging";
    results.push({ id: "case.unsupported-environment-alias", failures: caseFailures(aliasCase) });
  }

  const claimed = clonedCase(fixture, "two-attempt-keys-one-handoff-stays-admission-only");
  if (claimed === undefined) {
    results.push({ id: "case.admission-ownership-claim", failures: ["case is missing"] });
  } else {
    claimed.expect.selected_check_bound = true;
    results.push({ id: "case.admission-ownership-claim", failures: caseFailures(claimed) });
  }
  return results;
}

function fail(report: string[]): never {
  for (const line of report) console.error(line);
  process.exit(1);
}

export async function main(root: string): Promise<void> {
  const fixturePath = join(
    root,
    ".agents/skills/investigate-live-review/fixtures/pressure-cases.json",
  );
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
  const doc = readDoc(readFileSync(join(root, fixture.skill), "utf8"));

  const lines: string[] = [];
  const failures: string[] = [];

  for (const result of runDocChecks(doc, fixture)) {
    if (result.failures.length === 0) lines.push(`PASS  ${result.id}`);
    else {
      lines.push(`FAIL  ${result.id}`);
      for (const failure of result.failures) failures.push(`  ${result.id}: ${failure}`);
    }
  }

  for (const testCase of fixture.cases) {
    const result = caseFailures(testCase);
    const decision = decide(testCase.facts);
    const label = `${decision.outcome}${decision.gate === null ? "" : ` ${decision.gate}`} ${decision.reason}`;
    if (result.length === 0) lines.push(`PASS  case.${testCase.id} → ${label}`);
    else {
      lines.push(`FAIL  case.${testCase.id}`);
      for (const failure of result) failures.push(`  case.${testCase.id}: ${failure}`);
    }
  }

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
      failures.push(`  self-test.${mutation.id}: the decision procedure accepted corrupt facts`);
    } else {
      lines.push(`PASS  self-test.${mutation.id} (decision changed)`);
    }
  }

  for (const line of lines) console.log(line);
  if (failures.length > 0) fail(["", ...failures, "", "investigate-live-review skill validation failed."]);
  console.log(
    `\n${DOC_CHECKS.length} document checks, ${fixture.cases.length} pressure cases, ` +
      `${SELF_TESTS.length + caseMutations.length} self-tests: all pass.`,
  );
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  main(root).catch((error: unknown) => {
    console.error(`check-investigate-live-review-skill failed: ${String(error)}`);
    process.exit(1);
  });
}
