import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

function assertTrackedSymlinksStayInside(repoRoot: string): void {
  const proc = Bun.spawnSync(["git", "ls-files", "-s", "-z"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);

  const links = proc.stdout
    .toString()
    .split("\0")
    .flatMap((record) => {
      const match = /^120000 ([0-9a-f]+) 0\t(.+)$/.exec(record);
      return match === null ? [] : [{ sha: match[1]!, path: match[2]! }];
    });

  for (const { sha, path: link } of links) {
    const targetProc = Bun.spawnSync(["git", "cat-file", "blob", sha], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(targetProc.exitCode, targetProc.stderr.toString()).toBe(0);
    const target = targetProc.stdout.toString();
    const resolved = resolve(repoRoot, dirname(link), target);
    const rel = relative(repoRoot, resolved);
    const escapes = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    expect(escapes, `${link} -> ${target} escapes the repository`).toBe(false);
  }
}

describe("tracked symlink portability", () => {
  test("tracked symlinks stay inside the repository", () => {
    assertTrackedSymlinksStayInside(REPO_ROOT);
  });

  test("reads indexed symlink targets even when the worktree path is not a symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "tracked-symlink-"));
    try {
      const init = Bun.spawnSync(["git", "init", "--quiet"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(init.exitCode, init.stderr.toString()).toBe(0);

      const linkPath = join(dir, "café", "link");
      mkdirSync(dirname(linkPath), { recursive: true });
      writeFileSync(linkPath, "regular file");

      const hash = Bun.spawnSync(["git", "hash-object", "-w", "--stdin"], {
        cwd: dir,
        stdin: new TextEncoder().encode("../../outside"),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(hash.exitCode, hash.stderr.toString()).toBe(0);
      const sha = hash.stdout.toString().trim();
      const index = Bun.spawnSync(["git", "update-index", "--add", "--cacheinfo", `120000,${sha},café/link`], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(index.exitCode, index.stderr.toString()).toBe(0);

      expect(() => assertTrackedSymlinksStayInside(dir)).toThrow(/escapes the repository/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
