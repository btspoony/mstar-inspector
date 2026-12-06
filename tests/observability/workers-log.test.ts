import { describe, expect, spyOn, test } from "bun:test";
import { writeWorkerLog } from "../../src/observability/workers-log";

const LEVELS = [
  ["info", "log"],
  ["warn", "warn"],
  ["error", "error"],
] as const;

describe("writeWorkerLog", () => {
  for (const [level, method] of LEVELS) {
    test(`${level} emits one object on console.${method}`, () => {
      const sink = spyOn(console, method).mockImplementation(() => {});
      try {
        writeWorkerLog(level, { event: "sample", attempt_id: "attempt-1" }, "note");
        expect(sink).toHaveBeenCalledTimes(1);
        const record = sink.mock.calls[0]?.[0] as unknown;
        expect(record).toEqual({ event: "sample", attempt_id: "attempt-1", msg: "note" });
      } finally {
        sink.mockRestore();
      }
    });
  }

  test("keeps the fields intact and omits an absent msg", () => {
    const sink = spyOn(console, "log").mockImplementation(() => {});
    try {
      const fields = { event: "sample", attempt_id: "attempt-2" };
      writeWorkerLog("info", fields);
      const record = sink.mock.calls[0]?.[0] as unknown;
      expect(record).toEqual(fields);
      // Structured object, never a pre-serialized JSON string.
      expect(typeof record).toBe("object");
    } finally {
      sink.mockRestore();
    }
  });

  test("a throwing sink never escapes into the caller", () => {
    const sink = spyOn(console, "warn").mockImplementation(() => {
      throw new Error("sink failed");
    });
    try {
      expect(() => writeWorkerLog("warn", { event: "sample" })).not.toThrow();
    } finally {
      sink.mockRestore();
    }
  });
});
