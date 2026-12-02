import { describe, expect, test } from "bun:test";
import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

describe("tracked symlink portability", () => {
  test("tracked symlinks stay inside the repository", () => {
    const proc = Bun.spawnSync(["git", "ls-files", "-s", "-z"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);

    const links = proc.stdout
      .toString()
      .split("\0")
      .flatMap((line) => {
        const match = /^120000 [0-9a-f]+ 0\t(.+)$/.exec(line);
        return match === null ? [] : [match[1]!];
      });

    for (const link of links) {
      const path = resolve(REPO_ROOT, link);
      let info;
      try {
        info = lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!info.isSymbolicLink()) continue;
      const target = readlinkSync(path);
      const resolved = resolve(REPO_ROOT, dirname(link), target);
      const rel = relative(REPO_ROOT, resolved);
      const escapes = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
      expect(escapes, `${link} -> ${target} escapes the repository`).toBe(false);
    }
  });
});
