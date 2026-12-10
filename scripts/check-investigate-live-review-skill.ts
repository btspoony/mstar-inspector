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
  unattributable?: number;
};

export type Expectation = {
  outcome: Outcome;
  gate: string | null;
  reason: string;
  attempt_id?: string;
  delivery_key?: string;
  unattributable?: number;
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
const PR_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+(?:[/?#].*)?$/;
const EXTERNAL_ID_RE =
  /^mstar-check:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[1-9]\d*$/;

/** Greatest `started_at`, then greatest numeric id — the documented selection. */
function compareRuns(a: CheckRun, b: CheckRun): number {
  if (a.started_at !== b.started_at) return a.started_at < b.started_at ? 1 : -1;
  return b.id - a.id;
}

function handoffPath(facts: Facts, head: string): Decision {
  const all = facts.handoffs ?? [];
  const matched = all.filter((h) => h.payload_head_sha === head);
  const unattributable = all.filter((h) => h.payload_head_sha === null).length;
  if (matched.length === 0) {
    return { outcome: "stop", gate: "G7", reason: "no-admission-for-head", unattributable };
  }
  if (matched.length > 1) {
    return { outcome: "stop", gate: "G7", reason: "ambiguous-handoffs", unattributable };
  }
  const only = matched[0];
  if (only === undefined) throw new Error("unreachable: matched length is 1");
  return {
    outcome: "admission-only",
    gate: null,
    reason: "admission-only",
    deliveryKey: only.delivery_key,
    unattributable,
  };
}

/**
 * The skill's decision procedure, in the order the body states it: input
 * gates, run selection, check row, head, stored run id, unique launch, chain.
 */
export function decide(facts: Facts): Decision {
  if (facts.environment !== "staging" && facts.environment !== "production") {
    return { outcome: "reject", gate: "G1", reason: "unsupported-environment" };
  }
  if (!PR_URL_RE.test(facts.pr_url)) {
    return { outcome: "reject", gate: "G2", reason: "unparsable-pr-url" };
  }
  const head = facts.head_ref_oid ?? "";
  const candidates = (facts.check_runs ?? [])
    .filter((run) => run.name === CHECK_NAME && EXTERNAL_ID_RE.test(run.external_id))
    .sort(compareRuns);
  const selected = candidates[0];
  if (selected === undefined) return handoffPath(facts, head);

  const row = (facts.check_rows ?? []).find((r) => r.external_id === selected.external_id);
  if (row === undefined) return { outcome: "stop", gate: "G5", reason: "check-row-absent" };
  if (row.head_sha !== head) return { outcome: "stop", gate: "G3", reason: "head-mismatch" };
  if (row.check_run_id !== null && row.check_run_id !== selected.id) {
    return { outcome: "stop", gate: "G5", reason: "check-run-id-mismatch" };
  }

  const launches = (facts.launches ?? []).filter(
    (l) => l.attempt_key === row.attempt_key && l.attempt_generation === row.generation,
  );
  if (launches.length > 1) {
    return { outcome: "stop", gate: "G6", reason: "multiple-launches" };
  }
  const launch = launches[0];
  if (launch === undefined) return handoffPath(facts, head);

  const attempt = launch.attempt_id;
  const bound = (facts.handoffs ?? []).filter((h) => h.attempt_id === attempt);
  if (bound.length > 1) {
    return { outcome: "stop", gate: "G7", reason: "ambiguous-attempt-handoffs" };
  }
  const handoff = bound[0];
  if (handoff !== undefined && handoff.payload_head_sha !== null && handoff.payload_head_sha !== head) {
    return { outcome: "stop", gate: "G7", reason: "handoff-head-mismatch" };
  }
  const decision: Decision = {
    outcome: "proceed",
    gate: null,
    reason: "bound",
    attemptId: attempt,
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
  const commandLines = bash
    .flatMap((block) => block.split(/\r?\n/))
    .filter((line) => /^(gh|wrangler) /.test(line));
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
      if (!text.includes("--truncate-output-limit")) failures.push("workflow output is not truncated");
      if (!text.includes("COUNT(*) AS events")) failures.push("the chronology has no count-first statement");
      const pages = doc.block("sql").filter((block) => block.includes("LIMIT 200"));
      if (pages.length !== 1) {
        failures.push("expected exactly one keyset page capped at 200 rows");
      } else {
        const page = pages[0] ?? "";
        if (page.includes("data_json")) failures.push("the metadata page also selects data_json");
        if (page.includes("content")) failures.push("the metadata page also selects content");
      }
      if (!doc.block("sql").some((block) => block.includes("LIMIT 100"))) {
        failures.push("the delivery-only page is not bounded");
      }
      if (!doc.block("sql").some((block) => block.includes("LIMIT 10"))) {
        failures.push("the publication read is not bounded");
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
  if (expected.attempt_id !== undefined && decision.attemptId !== expected.attempt_id) {
    failures.push(`attempt ${decision.attemptId}, expected ${expected.attempt_id}`);
  }
  if (expected.delivery_key !== undefined && decision.deliveryKey !== expected.delivery_key) {
    failures.push(`delivery key ${decision.deliveryKey}, expected ${expected.delivery_key}`);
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
    id: "workflow-output-not-truncated",
    check: "doc.bounded-reads",
    mutate: (text) => text.replace("--truncate-output-limit 200 ", ""),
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

  const aliased = structuredClone(fixture);
  const aliasCase = aliased.cases.find((c) => c.id === "unsupported-environment-alias");
  if (aliasCase === undefined) {
    results.push({ id: "case.unsupported-environment-alias", failures: ["case is missing"] });
  } else {
    aliasCase.facts.environment = "staging";
    results.push({ id: "case.unsupported-environment-alias", failures: caseFailures(aliasCase) });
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

  for (const mutation of mutatedCaseFailures(fixture)) {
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
      `${SELF_TESTS.length + 3} self-tests: all pass.`,
  );
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  main(root).catch((error: unknown) => {
    console.error(`check-investigate-live-review-skill failed: ${String(error)}`);
    process.exit(1);
  });
}
