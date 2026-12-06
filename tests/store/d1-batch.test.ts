import { describe, expect, test } from "bun:test";
import { runD1Batch } from "../../src/store/d1-batch";

type Statement = { all<T = Record<string, unknown>>(): Promise<{ results: T[] }> };

function rows(id: string): Statement {
  return {
    async all<T>() {
      return { results: [{ id }] as unknown as T[] };
    },
  };
}

describe("runD1Batch", () => {
  test("empty input answers [] without touching the binding", async () => {
    let calls = 0;
    const db = {
      batch: async () => {
        calls += 1;
        return [];
      },
    };
    expect(await runD1Batch(db, [])).toEqual([]);
    expect(calls).toBe(0);
  });

  test("a binding with batch runs ONE roundtrip and maps its rows", async () => {
    const batches: unknown[][] = [];
    const db = {
      batch: async (statements: never[]) => {
        batches.push(statements);
        return [{ results: [{ id: "from-batch" }] }, {}];
      },
    };
    const statements = [rows("first"), rows("second")];
    const out = await runD1Batch(db, statements);
    expect(batches).toEqual([statements]);
    expect(out).toEqual([{ results: [{ id: "from-batch" }] }, { results: [] }]);
  });

  test("without batch, statements execute and answer in DECLARED order", async () => {
    const started: string[] = [];
    const statements = ["first", "second", "third"].map((id) => ({
      async all<T>() {
        started.push(id);
        return { results: [{ id }] as T[] };
      },
    }));
    const out = await runD1Batch({}, statements);
    expect(started).toEqual(["first", "second", "third"]);
    expect(out.map((entry) => entry.results[0])).toEqual([
      { id: "first" },
      { id: "second" },
      { id: "third" },
    ]);
  });

  test("without batch, an earlier failure wins over a later read that rejects first", async () => {
    const earlier = new Error("earlier delivery read failed");
    const later = new Error("later key read failed faster");
    const pendingEarlier = Promise.withResolvers<{ results: unknown[] }>();
    const statements = [
      {
        all<T>() {
          return pendingEarlier.promise as Promise<{ results: T[] }>;
        },
      },
      {
        async all<T>(): Promise<{ results: T[] }> {
          throw later;
        },
      },
    ];
    const pending = runD1Batch({}, statements);
    let outcome: unknown = "pending";
    void pending.then(
      () => {
        outcome = "resolved";
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    // The later read already rejected, and the earlier one is still in flight:
    // declared order must hold the answer back.
    expect(outcome).toBe("pending");
    pendingEarlier.reject(earlier);
    await expect(pending).rejects.toBe(earlier);
    expect(outcome).toBe(earlier);
  });
});
