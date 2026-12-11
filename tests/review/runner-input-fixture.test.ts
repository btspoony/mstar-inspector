import { describe, expect, test } from "bun:test";

import { createFakeReviewInputBucket, resolvedRunnerInput } from "../helpers/review-input-bucket";

const db = {} as never;

describe("resolvedRunnerInput fixture guard", () => {
  test("no written runner input fails loudly instead of yielding an empty object", async () => {
    const harness = { sandbox: {}, reviewInputBucket: createFakeReviewInputBucket() };
    await expect(resolvedRunnerInput(harness, db)).rejects.toThrow(/no runner input was written/);
  });

  test("a legacy whole document is returned only when it was actually written", async () => {
    const harness = {
      sandbox: { writtenInputJson: JSON.stringify({ worktreePath: "/w", capabilityHosts: [] }) },
      reviewInputBucket: createFakeReviewInputBucket(),
    };
    await expect(resolvedRunnerInput(harness, db)).resolves.toEqual({
      worktreePath: "/w",
      capabilityHosts: [],
    });
  });

  test("a descriptor without an attempt marker fails loudly", async () => {
    const harness = {
      sandbox: {
        writtenInputJson: JSON.stringify({ artifact: { kind: "manifest" } }),
        lastAttemptId: undefined,
      },
      reviewInputBucket: createFakeReviewInputBucket(),
    };
    await expect(resolvedRunnerInput(harness, db)).rejects.toThrow(/no attempt marker/);
  });
});
