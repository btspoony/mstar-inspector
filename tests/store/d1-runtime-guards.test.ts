import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  D1_MAX_BOUND_PARAMS,
  D1_MAX_LIKE_PATTERN_BYTES,
  D1_MAX_SQL_BYTES,
  wrapDb,
} from "./helpers";

function freshDb() {
  const raw = new Database(":memory:");
  raw.run("CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT)");
  return wrapDb(raw);
}

describe("D1 test-double runtime parity guards", () => {
  test("exports the documented D1 ceiling constants", () => {
    expect(D1_MAX_BOUND_PARAMS).toBe(100);
    expect(D1_MAX_LIKE_PATTERN_BYTES).toBe(50);
    expect(D1_MAX_SQL_BYTES).toBe(100_000);
  });

  test("wrapDb is idempotent when called multiple times on the same Database", async () => {
    const raw = new Database(":memory:");
    raw.run("CREATE TABLE t (v TEXT)");
    raw.run("INSERT INTO t (v) VALUES ('alpha')");
    const first = wrapDb(raw);
    const second = wrapDb(raw);

    expect(await first.prepare("SELECT v FROM t WHERE v LIKE ?").bind("ALP%").first()).toEqual({
      v: "alpha",
    });
    expect(await second.prepare("SELECT v FROM t WHERE v LIKE ? ESCAPE '\\'").bind("a\\_p%").first()).toBeNull();
  });

  test("enforces 50-byte pattern limit for 2-arg LIKE", async () => {
    const db = freshDb();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("1", "a".repeat(60)).run();

    const ok50 = "a".repeat(50);
    expect(Buffer.byteLength(ok50, "utf8")).toBe(50);
    expect(await db.prepare("SELECT id FROM items WHERE val LIKE ?").bind(ok50).all()).toEqual({
      results: [],
    });

    const bad51 = "a".repeat(51);
    expect(Buffer.byteLength(bad51, "utf8")).toBe(51);
    await expect(
      db.prepare("SELECT id FROM items WHERE val LIKE ?").bind(bad51).all(),
    ).rejects.toThrow("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");

    const bad52 = `${"a".repeat(50)}:%`;
    await expect(
      db.prepare("SELECT id FROM items WHERE val LIKE ?").bind(bad52).all(),
    ).rejects.toThrow("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");

    // Multi-byte UTF-8 counts by bytes, not JS UTF-16 code units.
    const utf8Over50 = "é".repeat(26);
    expect(utf8Over50.length).toBe(26);
    expect(Buffer.byteLength(utf8Over50, "utf8")).toBe(52);
    await expect(
      db.prepare("SELECT id FROM items WHERE val LIKE ?").bind(utf8Over50).all(),
    ).rejects.toThrow("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");
  });

  test("enforces 50-byte limit and SQLite semantics for 3-arg LIKE ... ESCAPE", async () => {
    const db = freshDb();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("1", "a_b%c\\d\ne").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("2", "aXbZc\\d\ne").run();

    // Escaped wildcards match literally; `%` and `_` match newlines.
    const exact = await db
      .prepare("SELECT id FROM items WHERE val LIKE ? ESCAPE '\\'")
      .bind("A\\_B\\%C\\\\D_E")
      .all<{ id: string }>();
    expect(exact.results).toEqual([{ id: "1" }]);

    // ASCII-only case folding: non-ASCII characters stay case-sensitive.
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("3", "É").run();
    expect(await db.prepare("SELECT id FROM items WHERE val LIKE ?").bind("é").all()).toEqual({
      results: [],
    });

    // NULL propagates to NULL (no match).
    expect(
      await db.prepare("SELECT val LIKE ? ESCAPE '\\' AS m FROM items WHERE id = '1'").bind(null).first(),
    ).toEqual({ m: null });

    // >50-byte escaped pattern still throws the D1 pattern-complexity error.
    await expect(
      db.prepare("SELECT id FROM items WHERE val LIKE ? ESCAPE '\\'").bind("x".repeat(51)).all(),
    ).rejects.toThrow("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");

    // Multi-char ESCAPE throws like SQLite.
    await expect(
      db.prepare("SELECT id FROM items WHERE val LIKE ? ESCAPE '\\\\'").bind("a%").all(),
    ).rejects.toThrow("ESCAPE expression must be a single character");
  });

  test("keeps both arity-2 and arity-3 like() active on the same connection", async () => {
    const db = freshDb();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("1", "foo_bar").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("2", "fooXbar").run();

    const twoArg = await db
      .prepare("SELECT id FROM items WHERE val LIKE ? ORDER BY id")
      .bind("FOO_BAR")
      .all<{ id: string }>();
    expect(twoArg.results).toEqual([{ id: "1" }, { id: "2" }]);

    const threeArg = await db
      .prepare("SELECT id FROM items WHERE val LIKE ? ESCAPE '\\' ORDER BY id")
      .bind("FOO\\_BAR")
      .all<{ id: string }>();
    expect(threeArg.results).toEqual([{ id: "1" }]);
  });

  test("enforces 50-byte limit and SQLite semantics for GLOB", async () => {
    const db = freshDb();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("1", "deadbeef").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("2", "deadbeeg").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("3", "12345").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("4", "123z5").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("5", "a]b").run();
    await db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("6", "AB").run();

    // Case-sensitive matching
    expect(
      (await db.prepare("SELECT id FROM items WHERE val GLOB ?").bind("ab").all()).results,
    ).toEqual([]);
    expect(
      (await db.prepare("SELECT id FROM items WHERE val GLOB ?").bind("A?").all<{ id: string }>()).results,
    ).toEqual([{ id: "6" }]);

    // Negated hex & digit character classes used by schema CHECK constraints
    expect(
      (await db.prepare("SELECT id FROM items WHERE val GLOB '*[^0-9a-f]*' ORDER BY id").all<{ id: string }>())
        .results,
    ).toEqual([{ id: "2" }, { id: "4" }, { id: "5" }, { id: "6" }]);
    expect(
      (await db.prepare("SELECT id FROM items WHERE val GLOB '*[^0-9]*' ORDER BY id").all<{ id: string }>())
        .results,
    ).toEqual([{ id: "1" }, { id: "2" }, { id: "4" }, { id: "5" }, { id: "6" }]);

    // Literal leading ']' inside character class
    expect(
      (await db.prepare("SELECT id FROM items WHERE val GLOB 'a[]x]b'").all<{ id: string }>()).results,
    ).toEqual([{ id: "5" }]);

    // 50B passes, 51B throws
    expect(
      await db.prepare("SELECT id FROM items WHERE val GLOB ?").bind("a".repeat(50)).all(),
    ).toEqual({ results: [] });
    await expect(
      db.prepare("SELECT id FROM items WHERE val GLOB ?").bind("a".repeat(51)).all(),
    ).rejects.toThrow("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");
  });

  test("rejects >50-byte literal LIKE/GLOB patterns in prepare() even on an empty table", () => {
    const db = freshDb();
    const ok50 = "a".repeat(50);
    const bad51 = "a".repeat(51);

    expect(() => db.prepare(`SELECT id FROM items WHERE val LIKE '${ok50}'`)).not.toThrow();
    expect(() => db.prepare(`SELECT id FROM items WHERE val LIKE '${bad51}'`)).toThrow(
      "D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR",
    );
    expect(() => db.prepare(`SELECT id FROM items WHERE val GLOB '${bad51}'`)).toThrow(
      "D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR",
    );
    // Commented-out LIKE literals are ignored.
    expect(() =>
      db.prepare(`SELECT id FROM items /* WHERE val LIKE '${bad51}' */`),
    ).not.toThrow();
    // Escaped '' counts as one single-quote character in the pattern.
    const fiftyWithQuotes = `${"''".repeat(25)}`;
    expect(() => db.prepare(`SELECT id FROM items WHERE val LIKE '${fiftyWithQuotes}'`)).not.toThrow();
  });

  test("allows 100 bound parameters and rejects 101", async () => {
    const db = freshDb();
    const placeholders100 = Array.from({ length: 100 }, () => "?").join(", ");
    const values100 = Array.from({ length: 100 }, (_, i) => `k${i}`);
    expect(
      await db.prepare(`SELECT id FROM items WHERE id IN (${placeholders100})`).bind(...values100).all(),
    ).toEqual({ results: [] });

    const placeholders101 = Array.from({ length: 101 }, () => "?").join(", ");
    const values101 = Array.from({ length: 101 }, (_, i) => `k${i}`);
    await expect(
      db.prepare(`SELECT id FROM items WHERE id IN (${placeholders101})`).bind(...values101).all(),
    ).rejects.toThrow("D1_ERROR: too many SQL variables");
  });

  test("enforces the 100 KB SQL statement byte cap", () => {
    const db = freshDb();
    const prefix = "SELECT '";
    const suffix = "' AS x";
    const maxFiller = D1_MAX_SQL_BYTES - prefix.length - suffix.length;
    expect(() => db.prepare(`${prefix}${"a".repeat(maxFiller)}${suffix}`)).not.toThrow();
    expect(() => db.prepare(`${prefix}${"a".repeat(maxFiller + 1)}${suffix}`)).toThrow(
      "D1_ERROR: SQL statement too large",
    );
  });

  test("rejects forbidden leading keywords after comments while keeping batch() working", async () => {
    const db = freshDb();
    for (const sql of [
      "BEGIN",
      "  -- leading comment\nBEGIN TRANSACTION",
      "/* block */ COMMIT",
      "ROLLBACK",
      "SAVEPOINT sp1",
      "RELEASE sp1",
      "PRAGMA table_info(items)",
      "VACUUM",
      "ATTACH ':memory:' AS other",
      "DETACH other",
    ]) {
      expect(() => db.prepare(sql)).toThrow(/D1_ERROR: [A-Z]+ not permitted in D1/);
    }

    // batch() issues BEGIN/COMMIT/ROLLBACK on the raw handle and still works atomically.
    const results = await db.batch([
      db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("a", "1"),
      db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").bind("b", "2"),
    ]);
    expect(results).toHaveLength(2);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 2 });
  });
});
