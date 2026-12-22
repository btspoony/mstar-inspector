import { describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../../scripts/billing-wire-fixture";

const TRACKED_FIXTURE = join(import.meta.dir, "../fixtures/billing-wire/request-response.json");
const TRACKED_PIN = join(import.meta.dir, "../fixtures/billing-wire/semantic-vector.json");

type FixturePaths = { fixturePath: string; pinPath: string };

async function withTempCopy<T>(fn: (paths: FixturePaths) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "billing-wire-fixture-"));
  const paths = {
    fixturePath: join(dir, "request-response.json"),
    pinPath: join(dir, "semantic-vector.json"),
  };
  await copyFile(TRACKED_FIXTURE, paths.fixturePath);
  await copyFile(TRACKED_PIN, paths.pinPath);
  try {
    return await fn(paths);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  console.log = () => {};
  try {
    return { result: await fn(), errors };
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
}

function reorderKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reorderKeysDeep);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(source).reverse()) reordered[key] = reorderKeysDeep(source[key]);
    return reordered;
  }
  return value;
}

describe("the billing wire fixture checker", () => {
  test("a clean temp copy passes --check", async () => {
    await withTempCopy(async (paths) => {
      const { result, errors } = await quietly(() => run(["--check"], paths));
      expect(result, errors.join("\n")).toBe(0);
      expect(errors).toEqual([]);
    });
  });

  test("a hand-edited fixture fails --check with fixture drift", async () => {
    await withTempCopy(async (paths) => {
      const edited = JSON.parse(await readFile(paths.fixturePath, "utf8")) as {
        catalogResponse: { body: { applied: number } };
      };
      edited.catalogResponse.body.applied = 1;
      await writeFile(paths.fixturePath, `${JSON.stringify(edited, null, 2)}\n`, "utf8");
      const { result, errors } = await quietly(() => run(["--check"], paths));
      expect(result).toBe(1);
      expect(errors.join("\n")).toContain("fixture drift");
    });
  });

  test("a flipped pin digest fails --check with pin drift", async () => {
    await withTempCopy(async (paths) => {
      const pin = JSON.parse(await readFile(paths.pinPath, "utf8")) as { semanticDigest: string };
      const last = pin.semanticDigest.endsWith("0") ? "1" : "0";
      pin.semanticDigest = `${pin.semanticDigest.slice(0, -1)}${last}`;
      await writeFile(paths.pinPath, `${JSON.stringify(pin, null, 2)}\n`, "utf8");
      const { result, errors } = await quietly(() => run(["--check"], paths));
      expect(result).toBe(1);
      expect(errors.join("\n")).toContain("pin drift");
    });
  });

  test("--check <copy> passes on an equal copy and fails on a drifted copy", async () => {
    await withTempCopy(async (paths) => {
      const equalPath = join(dirname(paths.fixturePath), "equal.json");
      await copyFile(paths.fixturePath, equalPath);
      const equal = await quietly(() => run(["--check", equalPath], paths));
      expect(equal.result, equal.errors.join("\n")).toBe(0);

      const driftedPath = join(dirname(paths.fixturePath), "drifted.json");
      const drifted = JSON.parse(await readFile(paths.fixturePath, "utf8")) as {
        catalogResponse: { body: { applied: number } };
      };
      drifted.catalogResponse.body.applied = 1;
      await writeFile(driftedPath, `${JSON.stringify(drifted, null, 2)}\n`, "utf8");
      const changed = await quietly(() => run(["--check", driftedPath], paths));
      expect(changed.result).toBe(1);
      expect(changed.errors.join("\n")).toContain("wire fixture drift");
    });
  });

  test("--check <copy> ignores reordered response and receipt keys but fails on a changed value", async () => {
    await withTempCopy(async (paths) => {
      const copy = JSON.parse(await readFile(paths.fixturePath, "utf8")) as {
        eventsResponse: { status: number; body: Record<string, unknown> };
        eventReceipts: Array<{ status: number; body: Record<string, unknown> }>;
        handoffResponse: Record<string, unknown>;
        handoffPayloads: Record<string, unknown>;
      };
      const reordered = {
        ...copy,
        eventsResponse: reorderKeysDeep(copy.eventsResponse),
        eventReceipts: copy.eventReceipts.map((receipt) => reorderKeysDeep(receipt)),
        handoffResponse: reorderKeysDeep(copy.handoffResponse),
        handoffPayloads: reorderKeysDeep(copy.handoffPayloads),
      };
      const reorderedPath = join(dirname(paths.fixturePath), "reordered.json");
      await writeFile(reorderedPath, `${JSON.stringify(reordered, null, 2)}\n`, "utf8");
      const equal = await quietly(() => run(["--check", reorderedPath], paths));
      expect(equal.result, equal.errors.join("\n")).toBe(0);

      const changed = structuredClone(copy);
      changed.eventsResponse.body.sequence = 2;
      const changedPath = join(dirname(paths.fixturePath), "changed.json");
      await writeFile(changedPath, `${JSON.stringify(changed, null, 2)}\n`, "utf8");
      const drift = await quietly(() => run(["--check", changedPath], paths));
      expect(drift.result).toBe(1);
      expect(drift.errors.join("\n")).toContain("wire fixture drift");
    });
  });

  test("the handoff examples have distinct kind-scoped command ids", async () => {
    const fixture = JSON.parse(await readFile(TRACKED_FIXTURE, "utf8")) as {
      handoffPayloads: Record<
        "checkout" | "portal" | "cancel" | "topupCheckout",
        { commandId: string; kind: string }
      >;
    };
    const ids = Object.values(fixture.handoffPayloads).map((payload) => payload.commandId);
    expect(new Set(ids).size).toBe(4);
    for (const payload of Object.values(fixture.handoffPayloads)) {
      expect(payload.commandId.startsWith(`ws_1:${payload.kind}:`)).toBe(true);
    }
  });

  test("--write reproduces the tracked fixture and pin bytes", async () => {
    await withTempCopy(async (paths) => {
      await writeFile(paths.fixturePath, "{}\n", "utf8");
      await writeFile(paths.pinPath, "{}\n", "utf8");
      const { result, errors } = await quietly(() => run(["--write"], paths));
      expect(result, errors.join("\n")).toBe(0);
      expect(await readFile(paths.fixturePath, "utf8")).toBe(
        await readFile(TRACKED_FIXTURE, "utf8"),
      );
      expect(await readFile(paths.pinPath, "utf8")).toBe(await readFile(TRACKED_PIN, "utf8"));
    });
  });

  test("no argument and --write with a path are usage errors", async () => {
    await withTempCopy(async (paths) => {
      const noArgs = await quietly(() => run([], paths));
      expect(noArgs.result).toBe(2);
      const writeWithPath = await quietly(() => run(["--write", paths.fixturePath], paths));
      expect(writeWithPath.result).toBe(2);
    });
  });
});
