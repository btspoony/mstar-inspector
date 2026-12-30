import { describe, expect, test } from "bun:test";

import {
  ciStatusTimeoutMs,
  classifyCheckRuns,
  DEFAULT_CI_STATUS_TIMEOUT_MS,
  fetchCiStatus,
  isSelfCheckRun,
  type CheckRunLike,
} from "../../src/pipeline/ci-status";
import { CHECK_NAME } from "../../src/store/review-checks";

const APP_ID = 424242;

function run(overrides: Partial<CheckRunLike> = {}): CheckRunLike {
  return {
    name: "ci / test",
    status: "completed",
    conclusion: "success",
    app: { id: 999 },
    ...overrides,
  };
}

describe("ciStatusTimeoutMs", () => {
  test("caps at the default window minus the tail reserve and returns zero once it is spent", () => {
    expect(ciStatusTimeoutMs(10_000, 0)).toBe(DEFAULT_CI_STATUS_TIMEOUT_MS);
    expect(ciStatusTimeoutMs(10_000, 6_000)).toBe(1_500);
    expect(ciStatusTimeoutMs(10_000, 7_500)).toBe(0);
    expect(ciStatusTimeoutMs(10_000, 10_000)).toBe(0);
    expect(ciStatusTimeoutMs(10_000, 12_000)).toBe(0);
  });
});

describe("classifyCheckRuns", () => {
  test("maps failure conclusions to failing ahead of pending", () => {
    for (const conclusion of ["failure", "timed_out", "action_required", "startup_failure"]) {
      expect(classifyCheckRuns([run(), run({ conclusion })])).toBe("failing");
    }
    expect(classifyCheckRuns([run({ status: "in_progress", conclusion: null }), run({ conclusion: "failure" })])).toBe(
      "failing",
    );
  });

  test("maps any non-completed run to pending", () => {
    expect(classifyCheckRuns([run(), run({ status: "queued", conclusion: null })])).toBe("pending");
    expect(classifyCheckRuns([run({ status: "in_progress", conclusion: null })])).toBe("pending");
  });

  test("success without fail or pending is green; cancelled never fails", () => {
    expect(classifyCheckRuns([run(), run({ conclusion: "cancelled" })])).toBe("green");
    expect(classifyCheckRuns([run({ conclusion: "cancelled" })])).toBe("none");
    expect(classifyCheckRuns([run({ conclusion: "skipped" }), run({ conclusion: "neutral" })])).toBe("none");
    expect(classifyCheckRuns([])).toBe("none");
  });

  test("aggregates every run without deduping by name", () => {
    expect(
      classifyCheckRuns([
        run({ name: "test", conclusion: "success" }),
        run({ name: "test", status: "in_progress", conclusion: null }),
      ]),
    ).toBe("pending");
  });
});

describe("isSelfCheckRun", () => {
  test("excludes only the self check run, matching app id when available", () => {
    expect(isSelfCheckRun(run({ name: CHECK_NAME, app: { id: APP_ID } }), APP_ID)).toBe(true);
    expect(isSelfCheckRun(run({ name: CHECK_NAME, app: { id: 777 } }), APP_ID)).toBe(false);
    expect(isSelfCheckRun(run({ name: CHECK_NAME, app: null }), undefined)).toBe(true);
    expect(isSelfCheckRun(run({ name: "greptile-apps", app: { id: 777 } }), APP_ID)).toBe(false);
  });
});

describe("fetchCiStatus", () => {
  test("aggregates non-self runs and never queries status when check runs exist", async () => {
    const urls: string[] = [];
    const result = await fetchCiStatus({
      owner: "acme",
      repo: "widgets",
      headSha: "a".repeat(40),
      token: "ghs_test",
      githubAppId: APP_ID,
      fetchImpl: async (input) => {
        urls.push(String(input));
        return Response.json({
          check_runs: [
            run({ name: CHECK_NAME, app: { id: APP_ID }, conclusion: "cancelled" }),
            run({ name: "build", conclusion: "cancelled" }),
            run({ name: "unit", conclusion: "success" }),
          ],
        });
      },
    });
    expect(result).toBe("green");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/commits/");
    expect(urls[0]).toContain("/check-runs?filter=latest&per_page=100");
  });

  test("falls back to combined commit status only when check_runs is empty", async () => {
    const urls: string[] = [];
    const result = await fetchCiStatus({
      owner: "acme",
      repo: "widgets",
      headSha: "a".repeat(40),
      token: "ghs_test",
      fetchImpl: async (input) => {
        urls.push(String(input));
        if (String(input).includes("/check-runs")) return Response.json({ check_runs: [] });
        return Response.json({ state: "pending" });
      },
    });
    expect(result).toBe("pending");
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("/status?per_page=100");
  });

  test("malformed check_runs fails open to none without falling back to combined status", async () => {
    const urls: string[] = [];
    const result = await fetchCiStatus({
      owner: "acme",
      repo: "widgets",
      headSha: "a".repeat(40),
      token: "ghs_test",
      fetchImpl: async (input) => {
        urls.push(String(input));
        if (String(input).includes("/check-runs")) return Response.json({ check_runs: "invalid" });
        return Response.json({ state: "success" });
      },
    });
    expect(result).toBe("none");
    expect(urls).toHaveLength(1);
  });

  test("malformed check_run elements fail open to none without falling back", async () => {
    for (const check_runs of [[{}], [{ conclusion: "failure" }], [run(), {}]]) {
      const urls: string[] = [];
      const result = await fetchCiStatus({
        owner: "acme",
        repo: "widgets",
        headSha: "a".repeat(40),
        token: "ghs_test",
        fetchImpl: async (input) => {
          urls.push(String(input));
          if (String(input).includes("/check-runs")) return Response.json({ check_runs });
          return Response.json({ state: "success" });
        },
      });
      expect(result).toBe("none");
      expect(urls).toHaveLength(1);
    }
  });

  test("returns none immediately when timeoutMs is non-positive", async () => {
    let called = false;
    const result = await fetchCiStatus({
      owner: "acme",
      repo: "widgets",
      headSha: "a".repeat(40),
      token: "ghs_test",
      timeoutMs: 0,
      fetchImpl: async () => {
        called = true;
        return Response.json({ check_runs: [run()] });
      },
    });
    expect(result).toBe("none");
    expect(called).toBe(false);
  });

  test("a self-only check run set yields none", async () => {
    const result = await fetchCiStatus({
      owner: "acme",
      repo: "widgets",
      headSha: "a".repeat(40),
      token: "ghs_test",
      githubAppId: APP_ID,
      fetchImpl: async () =>
        Response.json({ check_runs: [run({ name: CHECK_NAME, app: { id: APP_ID }, conclusion: "success" })] }),
    });
    expect(result).toBe("none");
  });

  test("fails open to none on network or non-200 errors", async () => {
    expect(
      await fetchCiStatus({
        owner: "acme",
        repo: "widgets",
        headSha: "a".repeat(40),
        token: "ghs_test",
        fetchImpl: async () => new Response("nope", { status: 500 }),
      }),
    ).toBe("none");
    expect(
      await fetchCiStatus({
        owner: "acme",
        repo: "widgets",
        headSha: "a".repeat(40),
        token: "ghs_test",
        fetchImpl: async () => {
          throw new Error("timeout");
        },
      }),
    ).toBe("none");
  });
});
