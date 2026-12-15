import { describe, expect, test } from "bun:test";
import { createMigratedTestD1 } from "./helpers";

describe("migrations/0169_workspace_multi_push.sql", () => {
  test("adds nullable, undefaulted multi_push_strategy and rapid_push_debounce_ms columns", () => {
    const db = createMigratedTestD1();
    const columns = db.raw.query("PRAGMA table_info(workspaces)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
    }>;
    expect(columns.find((column) => column.name === "multi_push_strategy")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(columns.find((column) => column.name === "rapid_push_debounce_ms")).toMatchObject({
      type: "INTEGER",
      notnull: 0,
      dflt_value: null,
    });
    expect(
      db.raw
        .query(
          "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'default'",
        )
        .get(),
    ).toEqual({ multi_push_strategy: null, rapid_push_debounce_ms: null });
  });

  test("both CHECK constraints accept NULL and their vocabulary and reject other values", () => {
    const db = createMigratedTestD1();
    const statement = db.raw.prepare(
      "UPDATE workspaces SET multi_push_strategy = ?, rapid_push_debounce_ms = ? WHERE id = 'default'",
    );

    for (const [strategy, debounce] of [
      [null, null],
      ["preempt", 0],
      ["coalesce_wait", 60000],
    ] as const) {
      expect(() => statement.run(strategy, debounce)).not.toThrow();
      expect(
        db.raw
          .query(
            "SELECT multi_push_strategy, rapid_push_debounce_ms FROM workspaces WHERE id = 'default'",
          )
          .get(),
      ).toEqual({ multi_push_strategy: strategy, rapid_push_debounce_ms: debounce });
    }

    for (const strategy of ["preemptX", "cancel", ""]) {
      expect(() => statement.run(strategy, 0), strategy).toThrow(/CHECK constraint failed/);
    }
    for (const debounce of [-1, 60001]) {
      expect(() => statement.run("preempt", debounce), String(debounce)).toThrow(
        /CHECK constraint failed/,
      );
    }
  });
});
