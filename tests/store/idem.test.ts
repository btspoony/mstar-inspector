import { describe, expect, test } from "bun:test";
import {
  idemKey,
  IDEMPOTENCY_SECONDS,
  isEnqueuedClaim,
  kvClaimKey,
  manualRerunIdemKey,
  rerunIdemKey,
  type IdempotencyKey,
} from "../../src/contracts/idem";
import { parseIdemKey } from "../../src/store/artifact-store";

const KEY: IdempotencyKey = {
  installation_id: 12345,
  owner: "acme",
  repo: "inspector",
  pr_number: 42,
  head_sha: "0123456789abcdef0123456789abcdef01234567",
};

describe("contracts/idem", () => {
  test("key format snapshot: idem:{installation_id}:{owner}/{repo}:{pr_number}:{head_sha}", () => {
    expect(idemKey(KEY)).toBe("idem:12345:acme/inspector:42:0123456789abcdef0123456789abcdef01234567");
  });

  test("IDEMPOTENCY_SECONDS is 86400 (24h)", () => {
    expect(IDEMPOTENCY_SECONDS).toBe(86400);
  });

  test("an empty head_sha cannot generate a key", () => {
    expect(() => idemKey({ ...KEY, head_sha: "" })).toThrow(/head_sha must be a non-empty string/);
  });

  test("a null head_sha cannot generate a key", () => {
    expect(() => idemKey({ ...KEY, head_sha: null as unknown as string })).toThrow(
      /head_sha must be a non-empty string/,
    );
  });

  test("isEnqueuedClaim: queued and done skip a redelivery; every other state re-enqueues", () => {
    for (const claim of ["1", "done"] as const) {
      expect(isEnqueuedClaim(claim)).toBe(true);
    }
    for (const claim of ["superseded", "dropped", "failed", "paused", "degraded", null] as const) {
      expect(isEnqueuedClaim(claim)).toBe(false);
    }
  });
});

describe("contracts/idem — rerun claims", () => {
  test("idemKey stays byte-identical — historical KV claims and reviews.id never move", () => {
    expect(idemKey(KEY)).toBe("idem:12345:acme/inspector:42:0123456789abcdef0123456789abcdef01234567");
  });

  test("rerunIdemKey suffixes the same base with :rerun:{check_run_id}", async () => {
    const { rerunIdemKey } = await import("../../src/contracts/idem");
    const rerun = rerunIdemKey(KEY, 4242);
    expect(rerun).toBe(`${idemKey(KEY)}:rerun:4242`);
    expect(rerun).not.toBe(idemKey(KEY));
  });

  test("rerunIdemKey rejects a non-positive check run id", async () => {
    const { rerunIdemKey } = await import("../../src/contracts/idem");
    expect(() => rerunIdemKey(KEY, 0)).toThrow(/check_run_id must be a positive integer/);
    expect(() => rerunIdemKey(KEY, -3)).toThrow(/check_run_id must be a positive integer/);
    expect(() => rerunIdemKey(KEY, 1.5)).toThrow(/check_run_id must be a positive integer/);
  });

  test("kvClaimKey picks the rerun key only when the delivery carries a run id", async () => {
    const { kvClaimKey } = await import("../../src/contracts/idem");
    expect(kvClaimKey({ installation_id: KEY.installation_id, owner: KEY.owner, repo: KEY.repo, pr_number: KEY.pr_number }, KEY.head_sha)).toBe(idemKey(KEY));
    expect(
      kvClaimKey(
        { installation_id: KEY.installation_id, owner: KEY.owner, repo: KEY.repo, pr_number: KEY.pr_number, rerun_check_run_id: 4242 },
        KEY.head_sha,
      ),
    ).toBe(`${idemKey(KEY)}:rerun:4242`);
  });

  test("manualRerunIdemKey suffixes the base with :manual:{rerun_request_id}", () => {
    const manual = manualRerunIdemKey(KEY, "req-abc");
    expect(manual).toBe(`${idemKey(KEY)}:manual:req-abc`);
    expect(manual).not.toBe(idemKey(KEY));
    expect(manualRerunIdemKey(KEY, "req-other")).not.toBe(manual);
  });

  test("manualRerunIdemKey rejects an empty rerun_request_id", () => {
    expect(() => manualRerunIdemKey(KEY, "")).toThrow(/rerunRequestId must be a non-empty string/);
  });

  test("kvClaimKey routes manual reruns through manualRerunIdemKey, taking precedence over rerun_check_run_id", () => {
    const base = { installation_id: KEY.installation_id, owner: KEY.owner, repo: KEY.repo, pr_number: KEY.pr_number };
    expect(kvClaimKey({ ...base, rerun_request_id: "req-1" }, KEY.head_sha)).toBe(
      `${idemKey(KEY)}:manual:req-1`,
    );
    expect(
      kvClaimKey({ ...base, rerun_check_run_id: 4242, rerun_request_id: "req-1" }, KEY.head_sha),
    ).toBe(`${idemKey(KEY)}:manual:req-1`);
    expect(
      kvClaimKey({ ...base, rerun_check_run_id: 4242 }, KEY.head_sha),
    ).toBe(`${idemKey(KEY)}:rerun:4242`);
    expect(kvClaimKey(base, KEY.head_sha)).toBe(idemKey(KEY));
  });

  test("parseIdemKey stays strictly five-part: suffixed manual/rerun keys are rejected", () => {
    expect(parseIdemKey(idemKey(KEY))).toEqual(KEY);
    expect(() => parseIdemKey(manualRerunIdemKey(KEY, "req-1"))).toThrow(
      /key is not an idemKey\(\) string/,
    );
    expect(() => parseIdemKey(rerunIdemKey(KEY, 4242))).toThrow(/key is not an idemKey\(\) string/);
  });
});
