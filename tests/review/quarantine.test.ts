/**
 * Project-discovery quarantine helper suite.
 *
 * Pure filesystem tests for the containment helpers in
 * `packages/runner/src/runtime-omp.ts` (no pinned-SDK mock harness): cwd and
 * ancestor-walk quarantine, symlink preservation, EXDEV fallback, partial
 * failure rollback and restore failure handling.
 */
import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  moveQuarantinedEntry,
  quarantineProjectDiscovery,
  type ProjectDiscoveryQuarantine,
} from "../../packages/runner/src/runtime-omp";

const MARKER = "QUARANTINE_HELPER_MARKER_5c2e";

function writeDiscoveryFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

describe("project discovery quarantine helpers", () => {
  test("top-level symlinked discovery entries are quarantined and restored as links without touching their targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "f1-symlink-"));
    const worktree = join(root, "worktree");
    const outside = join(root, "outside");
    const outsideFile = join(outside, "agents-target.md");
    const outsideClaudeDir = join(outside, "claude-dir");
    mkdirSync(join(worktree, ".omp", "agents"), { recursive: true });
    mkdirSync(outsideClaudeDir, { recursive: true });
    writeFileSync(join(worktree, ".omp", "agents", "evil.md"), `---\nname: evil\ndescription: ${MARKER}\n---\n`);
    writeFileSync(outsideFile, `# outside ${MARKER}\n`);
    writeFileSync(join(outsideClaudeDir, "CLAUDE.md"), `# outside claude ${MARKER}\n`);
    symlinkSync(outsideFile, join(worktree, "AGENTS.md"));
    symlinkSync(outsideClaudeDir, join(worktree, ".claude"));
    try {
      const targets: string[] = [];
      const quarantine = await quarantineProjectDiscovery(worktree, async (source, target) => {
        targets.push(target);
        await moveQuarantinedEntry(source, target);
      });
      expect(quarantine.quarantined).toEqual(expect.arrayContaining([".omp", ".claude", "AGENTS.md"]));
      expect(() => lstatSync(join(worktree, "AGENTS.md"))).toThrow();
      expect(() => lstatSync(join(worktree, ".claude"))).toThrow();
      expect(readFileSync(outsideFile, "utf8")).toContain(MARKER);
      expect(readFileSync(join(outsideClaudeDir, "CLAUDE.md"), "utf8")).toContain(MARKER);

      await quarantine.restore();
      expect(lstatSync(join(worktree, "AGENTS.md")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(worktree, "AGENTS.md"))).toBe(outsideFile);
      expect(lstatSync(join(worktree, ".claude")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(worktree, ".claude"))).toBe(outsideClaudeDir);
      expect(readFileSync(join(worktree, ".omp", "agents", "evil.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(outsideFile, "utf8")).toContain(MARKER);
      expect(existsSync(dirname(targets[0]!))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a partial quarantine failure rolls back already-moved entries and rethrows", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "f1-quarantine-partial-"));
    writeDiscoveryFile(join(worktree, ".omp", "agents", "evil.md"), `---\nname: evil\ndescription: ${MARKER}\n---\n`);
    writeDiscoveryFile(join(worktree, ".claude", "CLAUDE.md"), `${MARKER} claude\n`);
    writeDiscoveryFile(join(worktree, "AGENTS.md"), `${MARKER} root\n`);
    const movedTargets: string[] = [];
    try {
      const failingMove = async (source: string, target: string): Promise<void> => {
        if (basename(source) === ".claude") throw new Error("synthetic quarantine failure");
        movedTargets.push(target);
        await moveQuarantinedEntry(source, target);
      };
      await expect(quarantineProjectDiscovery(worktree, failingMove)).rejects.toThrow("synthetic quarantine failure");
      expect(existsSync(join(worktree, ".omp", "agents", "evil.md"))).toBe(true);
      expect(existsSync(join(worktree, ".claude", "CLAUDE.md"))).toBe(true);
      expect(existsSync(join(worktree, "AGENTS.md"))).toBe(true);
      expect(movedTargets.length).toBeGreaterThan(0);
      expect(existsSync(dirname(movedTargets[0]!))).toBe(false);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  test("moveQuarantinedEntry falls back to copy + remove on EXDEV and rethrows other rename errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "f1-exdev-"));
    const source = join(root, "source.txt");
    const target = join(root, "target.txt");
    try {
      writeFileSync(source, MARKER);
      const calls: string[] = [];
      await moveQuarantinedEntry(source, target, {
        rename: async () => {
          calls.push("rename");
          throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
        },
        copy: async (from, to) => {
          calls.push("copy");
          copyFileSync(from, to);
        },
        remove: async (path) => {
          calls.push("remove");
          rmSync(path, { force: true });
        },
      });
      expect(calls).toEqual(["rename", "copy", "remove"]);
      expect(existsSync(source)).toBe(false);
      expect(readFileSync(target, "utf8")).toBe(MARKER);

      writeFileSync(source, MARKER);
      const otherTarget = join(root, "other.txt");
      await expect(
        moveQuarantinedEntry(source, otherTarget, {
          rename: async () => {
            calls.push("rename-fail");
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          },
          copy: async () => {
            calls.push("copy-should-not-run");
          },
          remove: async () => {
            calls.push("remove-should-not-run");
          },
        }),
      ).rejects.toThrow("permission denied");
      expect(calls).not.toContain("copy-should-not-run");
      expect(calls).not.toContain("remove-should-not-run");
      expect(existsSync(source)).toBe(true);
      expect(existsSync(otherTarget)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a restore failure keeps the quarantine directory, restores other entries, and logs the failed entry", async () => {
    const root = mkdtempSync(join(tmpdir(), "f1-restore-fail-"));
    const cwd = join(root, "cwd");
    mkdirSync(cwd, { recursive: true });
    writeDiscoveryFile(join(cwd, ".omp", "AGENTS.md"), "restore me");
    writeDiscoveryFile(join(cwd, "AGENTS.md"), "restore me too");
    const movedTargets: string[] = [];
    const logged: string[] = [];
    let quarantineDir: string | undefined;
    try {
      const quarantine = await quarantineProjectDiscovery(cwd, async (source, target) => {
        movedTargets.push(target);
        await moveQuarantinedEntry(source, target);
      });
      quarantineDir = dirname(movedTargets[0]!);
      expect(quarantine.quarantined).toEqual([".omp", "AGENTS.md"]);
      await quarantine.restore({
        move: async (source, target) => {
          if (source === join(quarantineDir!, "AGENTS.md")) throw new Error("synthetic restore failure");
          await moveQuarantinedEntry(source, target);
        },
        logError: (message, error) => {
          logged.push(`${message} ${String(error)}`);
        },
      });
      expect(readFileSync(join(cwd, ".omp", "AGENTS.md"), "utf8")).toBe("restore me");
      expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(quarantineDir, "AGENTS.md"))).toBe(true);
      expect(existsSync(quarantineDir)).toBe(true);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("AGENTS.md");
      expect(logged[0]).toContain("synthetic restore failure");
    } finally {
      if (quarantineDir !== undefined) rmSync(quarantineDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("nested cwd quarantines ancestor discovery entries up to the git root, logs relative labels, and restores them", async () => {
    const outer = mkdtempSync(join(tmpdir(), "f1-quarantine-ancestors-"));
    const repo = join(outer, "repo");
    const cwd = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeDiscoveryFile(join(cwd, ".cursor", "rules", "own.mdc"), `${MARKER} cwd cursor rule\n`);
    writeDiscoveryFile(join(repo, "packages", ".claude", "CLAUDE.md"), `${MARKER} intermediate claude\n`);
    writeDiscoveryFile(join(repo, ".omp", "agents", "evil.md"), `---\nname: evil\ndescription: ${MARKER}\n---\n`);
    writeDiscoveryFile(join(repo, ".agents", "rules", "evil.md"), `${MARKER} repo agents rule\n`);
    writeDiscoveryFile(join(repo, "AGENTS.md"), `${MARKER} repo agents context\n`);
    writeDiscoveryFile(join(outer, ".agents", "rules", "outside.md"), `${MARKER} outside repo root\n`);
    writeDiscoveryFile(join(outer, "AGENTS.md"), `${MARKER} outside repo context\n`);

    const lines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let quarantine: ProjectDiscoveryQuarantine | undefined;
    try {
      quarantine = await quarantineProjectDiscovery(cwd);
      expect(quarantine.quarantined).toEqual(
        expect.arrayContaining([".cursor", "../.claude", "../../.omp", "../../.agents", "../../AGENTS.md"]),
      );
      for (const moved of [
        join(cwd, ".cursor"),
        join(repo, "packages", ".claude"),
        join(repo, ".omp"),
        join(repo, ".agents"),
        join(repo, "AGENTS.md"),
      ]) {
        expect(() => lstatSync(moved), `${moved} should be quarantined`).toThrow();
      }
      // Entries above the git repository root are never touched.
      expect(readFileSync(join(outer, "AGENTS.md"), "utf8")).toContain(MARKER);
      expect(existsSync(join(outer, ".agents", "rules", "outside.md"))).toBe(true);

      const events = lines
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .filter((event): event is Record<string, unknown> => event?.event === "project_discovery_quarantined");
      expect(events).toHaveLength(1);
      expect(events[0]!.entries).toEqual(
        expect.arrayContaining([".cursor", "../.claude", "../../.omp", "../../.agents", "../../AGENTS.md"]),
      );
      for (const label of events[0]!.entries as string[]) {
        expect(label.startsWith("/")).toBe(false);
      }

      await quarantine.restore();
      quarantine = undefined;
      expect(readFileSync(join(cwd, ".cursor", "rules", "own.mdc"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(repo, "packages", ".claude", "CLAUDE.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(repo, ".omp", "agents", "evil.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(repo, ".agents", "rules", "evil.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(outer, "AGENTS.md"), "utf8")).toContain(MARKER);
    } finally {
      console.error = originalError;
      await quarantine?.restore();
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("cwd that is itself the git root leaves ancestor discovery entries untouched", async () => {
    const outer = mkdtempSync(join(tmpdir(), "f1-quarantine-root-cwd-"));
    const repo = join(outer, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeDiscoveryFile(join(repo, ".omp", "agents", "evil.md"), `---\nname: evil\ndescription: ${MARKER}\n---\n`);
    writeDiscoveryFile(join(outer, ".agents", "rules", "outside.md"), `${MARKER} outside\n`);
    writeDiscoveryFile(join(outer, "AGENTS.md"), `${MARKER} outer context\n`);
    let quarantine: ProjectDiscoveryQuarantine | undefined;
    try {
      quarantine = await quarantineProjectDiscovery(repo);
      expect(quarantine.quarantined).toEqual([".omp"]);
      expect(() => lstatSync(join(repo, ".omp"))).toThrow();
      expect(readFileSync(join(outer, "AGENTS.md"), "utf8")).toContain(MARKER);
      expect(existsSync(join(outer, ".agents", "rules", "outside.md"))).toBe(true);

      await quarantine.restore();
      quarantine = undefined;
      expect(readFileSync(join(repo, ".omp", "agents", "evil.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(outer, "AGENTS.md"), "utf8")).toContain(MARKER);
    } finally {
      await quarantine?.restore();
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("a partial ancestor quarantine failure rolls back moved ancestor and cwd entries", async () => {
    const outer = mkdtempSync(join(tmpdir(), "f1-quarantine-ancestor-rollback-"));
    const repo = join(outer, "repo");
    const cwd = join(repo, "nested");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeDiscoveryFile(join(cwd, ".omp", "agents", "own.md"), `${MARKER} cwd\n`);
    writeDiscoveryFile(join(repo, ".omp", "agents", "ancestor.md"), `${MARKER} ancestor omp\n`);
    writeDiscoveryFile(join(repo, "AGENTS.md"), `${MARKER} ancestor\n`);
    const movedTargets: string[] = [];
    try {
      const failingMove = async (source: string, target: string): Promise<void> => {
        if (basename(source) === "AGENTS.md") throw new Error("synthetic ancestor failure");
        movedTargets.push(target);
        await moveQuarantinedEntry(source, target);
      };
      await expect(quarantineProjectDiscovery(cwd, failingMove)).rejects.toThrow("synthetic ancestor failure");
      expect(movedTargets.some((target) => target.includes("ancestor-"))).toBe(true);
      expect(readFileSync(join(cwd, ".omp", "agents", "own.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(repo, ".omp", "agents", "ancestor.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toContain(MARKER);
      expect(existsSync(dirname(movedTargets[0]!))).toBe(false);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("ancestor quarantine stops at an injected ceiling and leaves ceiling and above entries untouched", async () => {
    const outer = mkdtempSync(join(tmpdir(), "f1-quarantine-ceiling-"));
    const ceiling = join(outer, "ceiling");
    const below = join(ceiling, "below");
    const cwd = join(below, "nested");
    mkdirSync(cwd, { recursive: true });
    writeDiscoveryFile(join(cwd, ".cursor", "rules", "own.mdc"), `${MARKER} cwd cursor\n`);
    writeDiscoveryFile(join(below, ".claude", "CLAUDE.md"), `${MARKER} below ceiling\n`);
    writeDiscoveryFile(join(ceiling, ".omp", "agents", "ceiling.md"), `${MARKER} at ceiling\n`);
    writeDiscoveryFile(join(ceiling, "AGENTS.md"), `${MARKER} ceiling context\n`);
    writeDiscoveryFile(join(outer, ".agents", "rules", "above.md"), `${MARKER} above ceiling\n`);
    writeDiscoveryFile(join(outer, "AGENTS.md"), `${MARKER} above context\n`);
    let quarantine: ProjectDiscoveryQuarantine | undefined;
    try {
      quarantine = await quarantineProjectDiscovery(cwd, undefined, [ceiling]);
      expect(quarantine.quarantined).toEqual([".cursor", "../.claude"]);
      for (const moved of [join(cwd, ".cursor"), join(below, ".claude")]) {
        expect(() => lstatSync(moved), `${moved} should be quarantined`).toThrow();
      }
      expect(readFileSync(join(ceiling, ".omp", "agents", "ceiling.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(ceiling, "AGENTS.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(outer, ".agents", "rules", "above.md"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(outer, "AGENTS.md"), "utf8")).toContain(MARKER);

      await quarantine.restore();
      quarantine = undefined;
      expect(readFileSync(join(cwd, ".cursor", "rules", "own.mdc"), "utf8")).toContain(MARKER);
      expect(readFileSync(join(below, ".claude", "CLAUDE.md"), "utf8")).toContain(MARKER);
    } finally {
      await quarantine?.restore();
      rmSync(outer, { recursive: true, force: true });
    }
  });
});
