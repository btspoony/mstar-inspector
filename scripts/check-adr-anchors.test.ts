/**
 * why: The ADR anchor checker's decision seam (`scripts/check-adr-anchors.ts`).
 *
 * A `path:line` or `Spec:` heading that no longer resolves is invisible until a
 * reader follows it, and `mstar lint --type adr` checks structure only. Each
 * case is proved from a throwaway fixture tree — never this repository.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "check-adr-anchors.ts");
const ADR = ".agents/adr/implemented/architecture/";
const FEATURE = ".agents/adr/implemented/feature/";
const ARCHIVED = ".agents/adr/archived/architecture/";
const SPEC = "# Sample\n\n## Real heading\n\nbody\n";
const SOURCE = "one\ntwo\nthree\n";

function fixture(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "adr-anchors-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function run(root: string): { code: number; out: string } {
  const proc = Bun.spawnSync(["bun", script, "--root", root], {
    cwd: tmpdir(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode!, out: proc.stdout.toString() + proc.stderr.toString() };
}

function record(lines: string[]): Record<string, string> {
  return { [`${ARCHIVED}2026-01-01-record.md`]: lines.join("\n") + "\n" };
}

const HEADER = ["# ADR: record", "Status: implemented"];

describe("check-adr-anchors", () => {
  test("a broken path:line and a missing Spec: heading each fail, named by adr and markdown line", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      ...record([...HEADER, "Spec: docs/specs/feature/sample.md § Missing heading", "", "The claim lives at `src/thing.ts:99`."]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  docs/specs/feature/sample.md § Missing heading`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  src/thing.ts:99`);
    } finally {
      cleanup();
    }
  });

  test("resolvable anchors pass, and a fenced Spec: template is not an anchor", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "The claim lives at `src/thing.ts:2` and `src/thing.ts:1–3`.",
        "",
        "```markdown",
        "Spec: <path> § <section heading>",
        "`src/absent.ts:4`",
        "```",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toBe("");
    } finally {
      cleanup();
    }
  });

  test("an extensionless file is covered, and a line past its end fails", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "sandbox-image/Dockerfile": "FROM x\nRUN y\n",
      ...record([...HEADER, "Spec: docs/specs/feature/sample.md § Real heading", "", "Pinned at `sandbox-image/Dockerfile:2`, broken at `sandbox-image/Dockerfile:999999`."]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  sandbox-image/Dockerfile:999999`);
      expect(out).not.toContain("sandbox-image/Dockerfile:2 ");
    } finally {
      cleanup();
    }
  });

  test("line 0 fails even when the file exists", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      ...record([...HEADER, "Spec: docs/specs/feature/sample.md § Real heading", "", "See `src/thing.ts:0`."]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  src/thing.ts:0`);
    } finally {
      cleanup();
    }
  });

  test("a Spec: with no heading, or an empty trailing heading, fails", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md",
        "",
        "Spec: docs/specs/feature/sample.md §",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  docs/specs/feature/sample.md`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  docs/specs/feature/sample.md §`);
    } finally {
      cleanup();
    }
  });

  test("a root-level extensionless anchor is read, and a broken one fails", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "Dockerfile": "FROM x\nRUN y\n",
      "Makefile": "all:\n\techo hi\n",
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "Fine at `Makefile:2`, broken at `Dockerfile:999999` and `Makefile:999999`.",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  Dockerfile:999999`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  Makefile:999999`);
      expect(out).not.toContain("Makefile:2 ");
    } finally {
      cleanup();
    }
  });

  test("a host and port or a clock time is prose, never an anchor", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "Served on localhost:8787 at 12:30, and kind: \"shared-bot\" is a value.",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toBe("");
    } finally {
      cleanup();
    }
  });

  test("a file-like name that resolves to nothing is reported, not skipped", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "The rule lives in `GUIDELINES.md:12`, which no checkout carries.",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  GUIDELINES.md:12`);
    } finally {
      cleanup();
    }
  });

  test("a root file, a bare anchor and a nested span anchor are all read", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "AGENTS.md": SOURCE,
      "src/thing.ts": SOURCE,
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "The duty lives at `AGENTS.md:999999`, bare `src/thing.ts:999999` in prose,",
        "and inside a longer span `see src/thing.ts:999999 for the claim`.",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  AGENTS.md:999999`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  src/thing.ts:999999`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:6  src/thing.ts:999999`);
    } finally {
      cleanup();
    }
  });

  test("every line and range endpoint must be positive, not only the maximum", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "A list at `src/thing.ts:0,1` and a range at `src/thing.ts:0–1`.",
        "A positive list and range stay clean: `src/thing.ts:1,2–3`.",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  src/thing.ts:0,1`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  src/thing.ts:0–1`);
      expect(out).not.toContain("src/thing.ts:1,2–3");
    } finally {
      cleanup();
    }
  });

  test("an empty or whitespace-only Spec: value fails", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      ...record([...HEADER, "Spec:", "", "Spec:   "]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  Spec:`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  Spec:`);
    } finally {
      cleanup();
    }
  });

  test("a Spec: heading that exists only inside a fence does not resolve", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": [
        "# Sample",
        "",
        "## Real heading",
        "",
        "```markdown",
        "## Removed section",
        "```",
        "",
      ].join("\n"),
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Removed section",
        "",
        "And a resolvable one beside it: `Spec: docs/specs/feature/sample.md § Real heading`.",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  docs/specs/feature/sample.md § Removed section`);
      expect(out).not.toContain("§ Real heading");
    } finally {
      cleanup();
    }
  });

  test("a Spec: path outside docs/specs is refused even when it exists", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "docs/deploy.md": "# Deploy\n\n## Cron failure sweep\n",
      ...record([
        ...HEADER,
        "Spec: docs/deploy.md § Cron failure sweep",
        "",
        "Spec: docs/specs/feature/sample.md § Real heading",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  docs/deploy.md § Cron failure sweep`);
      expect(out).not.toContain("§ Real heading");
    } finally {
      cleanup();
    }
  });

  test("a path that escapes the checkout is refused, not read", () => {
    // The repository sits one level below the temp root, so `../outside.ts`
    // names a REAL file that only the containment check can reject.
    const outer = mkdtempSync(join(tmpdir(), "adr-anchors-nest-"));
    const root = join(outer, "repo");
    const write = (path: string, content: string): void => {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    writeFileSync(join(outer, "outside.ts"), SOURCE);
    write("docs/specs/feature/sample.md", SPEC);
    write("src/thing.ts", SOURCE);
    for (const [path, content] of Object.entries(
      record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "Out of tree at `../outside.ts:1`, in tree at `src/thing.ts:1`.",
      ]),
    )) {
      write(path, content);
    }
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  ../outside.ts:1`);
      expect(out).not.toContain("src/thing.ts:1  ");
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("a bare ``` fence hides its heading, and a short fence inside a long one is content", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": [
        "# Sample",
        "",
        "## Real heading",
        "",
        "````markdown",
        "```",
        "## Nested inside the long fence",
        "```",
        "````",
        "",
        "```",
        "## Bare fence section",
        "```",
        "",
        "~~~",
        "## Tilde fence section",
        "~~~",
        "",
      ].join("\n"),
      ...record([
        ...HEADER,
        "Spec: docs/specs/feature/sample.md § Nested inside the long fence",
        "",
        "Spec: docs/specs/feature/sample.md § Bare fence section",
        "",
        "Spec: docs/specs/feature/sample.md § Tilde fence section",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  docs/specs/feature/sample.md § Nested inside the long fence`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  docs/specs/feature/sample.md § Bare fence section`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:7  docs/specs/feature/sample.md § Tilde fence section`);
    } finally {
      cleanup();
    }
  });

  test("a Spec: path that normalizes out of docs/specs is refused", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "docs/deploy.md": "# Deploy\n\n## Cron failure sweep\n",
      ...record([
        ...HEADER,
        "Spec: docs/specs/../deploy.md § Cron failure sweep",
        "",
        "Spec: /etc/passwd § Root",
      ]),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:3  docs/specs/../deploy.md § Cron failure sweep`);
      expect(out).toContain(`${ARCHIVED}2026-01-01-record.md:5  /etc/passwd § Root`);
    } finally {
      cleanup();
    }
  });

  test("a missing ADR tree fails closed and names the path", () => {
    const { root, cleanup } = fixture({});
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(".agents/adr  unreadable ADR directory");
    } finally {
      cleanup();
    }
  });

  test("Supersedes / Superseded-by must be reciprocal on bare relative paths", () => {
    const successor = [
      "# ADR: successor",
      "Status: implemented",
      "Spec: docs/specs/feature/sample.md § Real heading",
      "Supersedes: 2026-11-16-predecessor.md",
    ].join("\n");
    const predecessor = [
      "# ADR: predecessor",
      "Status: implemented",
      "Spec: docs/specs/feature/sample.md § Real heading",
      "Superseded-by: 2026-11-16-successor.md",
    ].join("\n");
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      [`${ADR}2026-11-16-successor.md`]: successor,
      [`${ADR}2026-11-16-predecessor.md`]: predecessor,
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toBe("");
    } finally {
      cleanup();
    }

    const asymmetric = fixture({
      "docs/specs/feature/sample.md": SPEC,
      [`${ADR}2026-11-16-successor.md`]: successor,
      [`${ADR}2026-11-16-predecessor.md`]: [
        "# ADR: predecessor",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
      ].join("\n"),
    });
    try {
      const { code, out } = run(asymmetric.root);
      expect(code).toBe(1);
      expect(out).toContain(
        `${ADR}2026-11-16-successor.md:4  Supersedes: ${ADR}2026-11-16-predecessor.md (no reciprocal Superseded-by)`,
      );
    } finally {
      asymmetric.cleanup();
    }

    const reverse = fixture({
      "docs/specs/feature/sample.md": SPEC,
      [`${ADR}2026-11-16-predecessor.md`]: predecessor,
      [`${ADR}2026-11-16-successor.md`]: [
        "# ADR: successor",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
      ].join("\n"),
    });
    try {
      const { code, out } = run(reverse.root);
      expect(code).toBe(1);
      expect(out).toContain(
        `${ADR}2026-11-16-predecessor.md:4  Superseded-by: ${ADR}2026-11-16-successor.md (no reciprocal Supersedes)`,
      );
    } finally {
      reverse.cleanup();
    }
  });

  test("non-relative or missing supersession targets fail", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      [`${ADR}2026-11-16-target.md`]: [
        "# ADR: target",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
      ].join("\n"),
      [`${ADR}2026-11-16-backticked.md`]: [
        "# ADR: backticked",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "Supersedes: `.agents/adr/implemented/architecture/2026-11-16-target.md`",
      ].join("\n"),
      [`${ADR}2026-11-16-repo-root.md`]: [
        "# ADR: repo root",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "Supersedes: .agents/adr/implemented/architecture/2026-11-16-target.md",
      ].join("\n"),
      [`${ADR}2026-11-16-missing-target.md`]: [
        "# ADR: missing target",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "Supersedes: 2026-11-16-nope.md",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ADR}2026-11-16-backticked.md:4  Supersedes:`);
      expect(out).toContain("must be a bare relative ADR path");
      expect(out).toContain(`${ADR}2026-11-16-repo-root.md:4  Supersedes:`);
      expect(out).toContain(`${ADR}2026-11-16-missing-target.md:4  Supersedes: ${ADR}2026-11-16-nope.md (missing ADR)`);
    } finally {
      cleanup();
    }
  });

  test("records filed from 2026-11-16 need Spec:, older records do not, and Date: is forbidden", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      [`${ADR}2026-01-01-old.md`]: ["# ADR: old", "Status: implemented"].join("\n"),
      [`${ADR}2026-11-16-needed.md`]: ["# ADR: needed", "Status: implemented"].join("\n"),
      [`${ADR}2026-11-16-dated.md`]: [
        "# ADR: dated",
        "Status: implemented",
        "Date: 2026-11-16",
        "Spec: docs/specs/feature/sample.md § Real heading",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ADR}2026-11-16-needed.md  missing Spec:`);
      expect(out).toContain(`${ADR}2026-11-16-dated.md:3  Date:`);
      expect(out).not.toContain("2026-01-01-old.md");
    } finally {
      cleanup();
    }
  });

  test("active ADRs may not cite a dropped D1 table; superseded and archived records are exempt", () => {
    const migrations = [
      "CREATE TABLE keep_table (id TEXT PRIMARY KEY);",
      "CREATE TABLE old_table (id TEXT PRIMARY KEY);",
      "CREATE TABLE temp_table (id TEXT PRIMARY KEY);",
      "DROP TABLE old_table;",
      "ALTER TABLE temp_table RENAME TO renamed_live;",
      "",
    ].join("\n");
    const { root, cleanup } = fixture({
      "migrations/0001_init.sql": migrations,
      [`${ADR}2026-01-01-active.md`]: [
        "# ADR: active",
        "Status: implemented",
        "",
        "The live row is `keep_table`; the retired row was `old_table`.",
      ].join("\n"),
      [`${ADR}2026-01-01-predecessor.md`]: [
        "# ADR: predecessor",
        "Status: implemented",
        "Superseded-by: 2026-01-02-successor.md",
        "",
        "It once wrote `old_table`.",
      ].join("\n"),
      [`${ADR}2026-01-02-successor.md`]: [
        "# ADR: successor",
        "Status: implemented",
        "Supersedes: 2026-01-01-predecessor.md",
        "",
        "It writes `renamed_live`.",
      ].join("\n"),
      [`.agents/adr/archived/architecture/2026-01-01-old.md`]: [
        "# ADR: old",
        "Status: implemented",
        "Archived: 2026-01-01 — retired",
        "",
        "It wrote `old_table`.",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(`${ADR}2026-01-01-active.md:4  dropped table old_table`);
      expect(out).not.toContain("dropped table keep_table");
      expect(out).not.toContain("dropped table renamed_live");
      expect(out).not.toContain("2026-01-01-predecessor.md");
      expect(out).not.toContain("archived");
    } finally {
      cleanup();
    }
  });

  test("a known contradictory ADR pair must declare reciprocal Supersedes, and active ADRs cite symbols not .ts lines", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "src/thing.ts": SOURCE,
      [`${ADR}2026-12-01-standalone-task-page-shell.md`]: [
        "# ADR: left",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "The claim lives at `src/thing.ts:1`.",
      ].join("\n"),
      [`${FEATURE}2026-12-10-install-claim-separation.md`]: [
        "# ADR: right",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "",
        "No supersession link.",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(1);
      expect(out).toContain(
        "known supersession pair with implemented/feature/2026-12-10-install-claim-separation.md",
      );
      expect(out).toContain("src/thing.ts:1 (use a symbol name, not a source line)");
    } finally {
      cleanup();
    }
  });

  test("a known pair with reciprocal Supersedes and a migration .sql line anchor passes", () => {
    const { root, cleanup } = fixture({
      "docs/specs/feature/sample.md": SPEC,
      "migrations/0001_init.sql": "CREATE TABLE keep_table (id TEXT PRIMARY KEY);\n",
      [`${ADR}2026-12-01-standalone-task-page-shell.md`]: [
        "# ADR: left",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "Supersedes: ../feature/2026-12-10-install-claim-separation.md",
        "",
        "Migration `migrations/0001_init.sql:1` creates the table.",
      ].join("\n"),
      [`${FEATURE}2026-12-10-install-claim-separation.md`]: [
        "# ADR: right",
        "Status: implemented",
        "Spec: docs/specs/feature/sample.md § Real heading",
        "Superseded-by: ../architecture/2026-12-01-standalone-task-page-shell.md",
        "",
        "Linked.",
      ].join("\n"),
    });
    try {
      const { code, out } = run(root);
      expect(code).toBe(0);
      expect(out).toBe("");
    } finally {
      cleanup();
    }
  });
});
