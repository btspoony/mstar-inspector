import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildPreparedReviewBody,
  buildPublicationMarker,
  buildRerunBadgeLine,
  buildRerunBadgeUrl,
  buildReviewBody,
  findReviewComment,
  parsePublicationMarker,
  parseReviewRound,
  REVIEW_BODY_LIMIT,
  type RerunBadge,
} from "../../src/pipeline/comment";
import { buildAgentFixPromptSection } from "../../src/pipeline/fix-prompt";
import { resolveRerunBadge } from "../../src/pipeline/review-attempt-execution";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { PUBLIC_ORIGIN_KEY } from "../../src/dashboard/runtime-config-store";
import { pullRequestRecord } from "../../src/worker/webhooks";
import type { ReviewFinding, ReviewOutput } from "../../src/review/schema";
import {
  SHA,
  TEST_APP_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  VALID_DIFF,
  VALID_OUTPUT,
  createSeededTestD1,
} from "../helpers/consumer-fixtures";
import { createConsumerHarness, loadConsumer, makePayload } from "../helpers/consumer-harness";
import type { TestD1 } from "../store/helpers";

const { createReviewConsumer, createProcessDeps } = await loadConsumer();

function finding(mergeClass: ReviewFinding["mergeClass"], title: string, body = `\`${title}\` body.`): ReviewFinding {
  return {
    mergeClass,
    category: "bug",
    file_path: "src/auth.ts",
    line_start: 21,
    line_end: 21,
    title,
    body,
  };
}

const OUTPUT: ReviewOutput = {
  schema: "mstar.review/v1",
  verdict: "needs fixes",
  summary_md: "Two issues found in the diff.",
  findings: [finding("should-fix", "Fractional expiry comparison")],
};

const TARGET_ID = `target-${TEST_APP_ID}`;
const PUBLICATION_MARKER = buildPublicationMarker({
  publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  headSha: SHA,
  kind: "review",
});
const BADGE: RerunBadge = {
  publicOrigin: "https://reviews.example.com",
  workspaceRef: "default",
  targetId: TARGET_ID,
  owner: TEST_OWNER,
  repo: TEST_REPO,
  prNumber: TEST_PR_NUMBER,
};
const BADGE_URL =
  `https://reviews.example.com/dashboard/default/repos/${TARGET_ID}` +
  `?tab=pull-requests&pr=${TEST_OWNER}/${TEST_REPO}/${TEST_PR_NUMBER}&rerun=1`;

function setPublicOrigin(db: TestD1, origin: string): void {
  db.raw
    .prepare(
      `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, '2026-12-27T00:00:00.000Z', 'operator')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(PUBLIC_ORIGIN_KEY, origin);
}

function setBadgeSuppression(db: TestD1, suppress: boolean): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_rerun_badge_settings
         (workspace_id, suppress_public_repo_badge, updated_by, updated_at)
       VALUES ('default', ?, 'owner', '2026-12-27T00:00:00.000Z')
       ON CONFLICT(workspace_id) DO UPDATE SET suppress_public_repo_badge = excluded.suppress_public_repo_badge`,
    )
    .run(suppress ? 1 : 0);
}

async function seedPrPrivacy(db: TestD1, repoPrivate: number | null | undefined): Promise<void> {
  await createReviewBotsStore(db).upsertPullRequest({
    appId: TEST_APP_ID,
    targetId: TARGET_ID,
    owner: TEST_OWNER,
    repo: TEST_REPO,
    prNumber: TEST_PR_NUMBER,
    state: "open",
    headSha: SHA,
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...(repoPrivate === undefined ? {} : { repoPrivate }),
  });
}

describe("buildRerunBadgeUrl", () => {
  test("formats the exact dashboard PR-detail rerun URL", () => {
    expect(buildRerunBadgeUrl(BADGE)).toBe(BADGE_URL);
    expect(buildRerunBadgeLine(BADGE)).toBe(`[Rerun review](${BADGE_URL})`);
  });

  test("carries no token, signature or execution state", () => {
    const url = new URL(BADGE_URL);
    expect(url.pathname).toBe(`/dashboard/default/repos/${TARGET_ID}`);
    expect([...url.searchParams.keys()].sort()).toEqual(["pr", "rerun", "tab"]);
    expect(url.searchParams.get("tab")).toBe("pull-requests");
    expect(url.searchParams.get("pr")).toBe(`${TEST_OWNER}/${TEST_REPO}/${TEST_PR_NUMBER}`);
    expect(url.searchParams.get("rerun")).toBe("1");
    expect(BADGE_URL).not.toMatch(/token|signature|sig=|secret|rerun_request|expires|nonce/i);
  });
});

describe("review body rerun badge", () => {
  const baseInput = {
    output: OUTPUT,
    omittedFindings: 0,
    round: 2,
    headSha: SHA,
    publicationMarker: PUBLICATION_MARKER,
    pr: { owner: TEST_OWNER, repo: TEST_REPO, prNumber: TEST_PR_NUMBER },
    fixPrompt: { secretValues: [] },
  };
  const directPr = { owner: TEST_OWNER, repo: TEST_REPO, prNumber: TEST_PR_NUMBER, headSha: SHA };

  test("absent badge input is byte-identical to the baseline output", () => {
    const baseline = buildPreparedReviewBody(baseInput);
    expect(buildPreparedReviewBody({ ...baseInput, rerunBadge: null })).toBe(baseline);
    expect(buildPreparedReviewBody({ ...baseInput, rerunBadge: undefined })).toBe(baseline);
    const baselineReview = buildReviewBody(
      OUTPUT,
      0,
      undefined,
      REVIEW_BODY_LIMIT,
      null,
      { pr: directPr, secretValues: [] },
    );
    expect(
      buildReviewBody(OUTPUT, 0, undefined, REVIEW_BODY_LIMIT, null, { pr: directPr, secretValues: [] }, null),
    ).toBe(baselineReview);
  });

  test("places the action bar while markers, round parsing and comment detection stay intact", () => {
    const body = buildPreparedReviewBody({ ...baseInput, rerunBadge: BADGE });
    expect(body).toContain(BADGE_URL);
    expect(body).toContain(buildRerunBadgeLine(BADGE));
    expect(body).toContain("Open in Dashboard & mark feedback");
    expect(parsePublicationMarker(body)).toEqual({
      publicationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      headSha: SHA,
      kind: "review",
    });
    expect(parseReviewRound(body)).toBe(2);
    expect(findReviewComment([{ id: 1, body, user: { type: "Bot" } }])).toEqual({ id: 1, body });
    const lines = body.split("\n");
    expect(lines[0]).toBe("<!-- mstar-inspector:review:v1 round=2 -->");
    expect(lines[lines.length - 1]).toBe(PUBLICATION_MARKER);
    expect(body).toContain("Round 2 · `0123456`");
  });

  test("keeps the fix prompt section intact and places the action bar after it", () => {
    const section = buildAgentFixPromptSection({
      pr: directPr,
      findings: OUTPUT.findings,
      secretValues: [],
    });
    expect(section).not.toBeNull();
    const direct = buildReviewBody(
      OUTPUT,
      0,
      undefined,
      REVIEW_BODY_LIMIT,
      null,
      { pr: directPr, secretValues: [] },
      BADGE,
    );
    expect(direct).toContain(section!);
    const directPromptAt = direct.indexOf(section!);
    expect(direct.indexOf(BADGE_URL)).toBeGreaterThan(directPromptAt);

    const body = buildPreparedReviewBody({ ...baseInput, rerunBadge: BADGE });
    const promptOpen = "<details><summary>📋 Fix prompt for AI coding agents (1 item)</summary>";
    const promptStart = body.indexOf(promptOpen);
    expect(promptStart).toBeGreaterThan(-1);
    const promptEnd = body.indexOf("</details>", promptStart) + "</details>".length;
    const badgeAt = body.indexOf(BADGE_URL);
    expect(badgeAt).toBeGreaterThan(promptEnd);
    expect(body.split("<details").length - 1).toBe(body.split("</details>").length - 1);
  });

  test("long findings stay under the review body limit with marker and fix prompt preserved", () => {
    const longOutput: ReviewOutput = {
      ...OUTPUT,
      summary_md: "narrative ".repeat(1000),
      findings: Array.from({ length: 6 }, (_, index) =>
        finding("must-fix", `Finding ${index}`, "x".repeat(1200)),
      ),
    };
    const body = buildPreparedReviewBody({ ...baseInput, output: longOutput, rerunBadge: BADGE });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(parsePublicationMarker(body)).not.toBeNull();
    expect(parseReviewRound(body)).toBe(2);
    expect(findReviewComment([{ id: 3, body, user: { type: "Bot" } }])).not.toBeNull();
    expect(body).toContain(BADGE_URL);
    const promptStart = body.indexOf("<details><summary>📋 Fix prompt for AI coding agents");
    expect(promptStart).toBeGreaterThan(-1);
    const promptEnd = body.indexOf("</details>", promptStart) + "</details>".length;
    expect(body.indexOf(BADGE_URL)).toBeGreaterThan(promptEnd);
    expect(body.trimEnd().endsWith(PUBLICATION_MARKER)).toBe(true);
  });

  test("an over-budget summary still keeps the badge and publication marker under the limit", () => {
    const hugeOutput: ReviewOutput = { ...OUTPUT, summary_md: "x".repeat(REVIEW_BODY_LIMIT * 2) };
    const body = buildPreparedReviewBody({ ...baseInput, output: hugeOutput, rerunBadge: BADGE });
    expect(body.length).toBeLessThanOrEqual(REVIEW_BODY_LIMIT);
    expect(parsePublicationMarker(body)).not.toBeNull();
    expect(parseReviewRound(body)).toBe(2);
    expect(body).toContain(BADGE_URL);
    expect(body.trimEnd().endsWith(PUBLICATION_MARKER)).toBe(true);
  });
});

describe("pullRequestRecord repo privacy", () => {
  const record = (repository: Record<string, unknown>) =>
    pullRequestRecord({
      action: "opened",
      number: TEST_PR_NUMBER,
      pull_request: { number: TEST_PR_NUMBER, state: "open", head: { sha: SHA } },
      repository: { name: TEST_REPO, owner: { login: TEST_OWNER }, ...repository },
    });

  test("maps repository.private to 1, 0 or null", () => {
    expect(record({ private: true })?.repoPrivate).toBe(1);
    expect(record({ private: false })?.repoPrivate).toBe(0);
    expect(record({})?.repoPrivate).toBeNull();
  });
});

describe("resolveRerunBadge", () => {
  let h = createConsumerHarness();
  beforeEach(() => {
    h = createConsumerHarness();
  });

  test("omits the badge when no public origin is configured", async () => {
    const db = await createSeededTestD1();
    const env = await h.makeEnv({ DB: db as never, DEPLOYMENT_MODE: "self-hosted" });
    const deps = createProcessDeps(env, h.testLog, {});
    expect(await resolveRerunBadge(deps, makePayload())).toBeNull();
  });

  test("uses the saas default origin and the stored override; suppression off allows any privacy", async () => {
    const db = await createSeededTestD1();
    await seedPrPrivacy(db, 0);
    const env = await h.makeEnv({ DB: db as never, DEPLOYMENT_MODE: "saas" });
    const deps = createProcessDeps(env, h.testLog, {});
    expect(await resolveRerunBadge(deps, makePayload())).toEqual({
      publicOrigin: "https://inspector.mstar.page",
      workspaceRef: "default",
      targetId: TARGET_ID,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
    });
    setPublicOrigin(db, "https://reviews.example.com");
    expect((await resolveRerunBadge(deps, makePayload()))?.publicOrigin).toBe("https://reviews.example.com");
  });

  test("suppression on fails closed unless repo_private is proven 1", async () => {
    const db = await createSeededTestD1();
    setPublicOrigin(db, "https://reviews.example.com");
    setBadgeSuppression(db, true);
    const env = await h.makeEnv({ DB: db as never, DEPLOYMENT_MODE: "self-hosted" });
    const deps = createProcessDeps(env, h.testLog, {});
    expect(await resolveRerunBadge(deps, makePayload())).toBeNull();
    await seedPrPrivacy(db, null);
    expect(await resolveRerunBadge(deps, makePayload())).toBeNull();
    await seedPrPrivacy(db, 0);
    expect(await resolveRerunBadge(deps, makePayload())).toBeNull();
    await seedPrPrivacy(db, 1);
    expect(await resolveRerunBadge(deps, makePayload())).toEqual({
      publicOrigin: "https://reviews.example.com",
      workspaceRef: "default",
      targetId: TARGET_ID,
      owner: TEST_OWNER,
      repo: TEST_REPO,
      prNumber: TEST_PR_NUMBER,
    });
  });

  test("a later PR upsert omitting repo_private keeps the stored privacy", async () => {
    const db = await createSeededTestD1();
    await seedPrPrivacy(db, 1);
    await seedPrPrivacy(db, undefined);
    const row = db.raw
      .query(
        "SELECT repo_private FROM pull_requests WHERE target_id = ? AND owner = ? AND repo = ? AND pr_number = ?",
      )
      .get(TARGET_ID, TEST_OWNER, TEST_REPO, TEST_PR_NUMBER) as { repo_private: number | null };
    expect(row.repo_private).toBe(1);
  });
});

describe("review comment rerun badge pipeline", () => {
  let h = createConsumerHarness();
  beforeEach(() => {
    h = createConsumerHarness();
  });

  async function runReview(db: TestD1, deploymentMode?: "saas" | "self-hosted"): Promise<void> {
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    h.sandbox.diffStdout = VALID_DIFF;
    const env = await h.makeEnv({
      DB: db as never,
      ...(deploymentMode === undefined ? {} : { DEPLOYMENT_MODE: deploymentMode }),
    });
    const consumer = createReviewConsumer(env, undefined, h.overrides);
    await consumer(h.makeBatch(makePayload()));
  }

  function postedBody(): string {
    const calls = h.commenterCalls.filter((call) => call.op === "post-prepared");
    expect(calls).toHaveLength(1);
    const args = calls[0]!.args;
    if (typeof args !== "object" || args === null || !("body" in args) || typeof args.body !== "string") {
      throw new Error("post-prepared call has no string body");
    }
    return args.body;
  }

  test("publicOrigin null omits the badge from the posted review comment", async () => {
    const db = await createSeededTestD1();
    await runReview(db, "self-hosted");
    const body = postedBody();
    expect(body).not.toContain("[Rerun review]");
    expect(body).not.toContain("rerun=1");
    expect(parsePublicationMarker(body)).not.toBeNull();
  });

  test("suppression off shows the badge with zero extra GitHub API calls", async () => {
    const db = await createSeededTestD1();
    await seedPrPrivacy(db, 0);
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      return originalFetch(...args);
    }) as typeof fetch;
    try {
      await runReview(db, "saas");
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetchCalls).toBe(0);
    expect(h.commenterCalls.map((call) => call.op)).toEqual([
      "token",
      "plan",
      "post-prepared",
      "line-comments",
      "delete-degraded",
    ]);
    const expectedUrl =
      `https://inspector.mstar.page/dashboard/default/repos/${TARGET_ID}` +
      `?tab=pull-requests&pr=${TEST_OWNER}/${TEST_REPO}/${TEST_PR_NUMBER}&rerun=1`;
    const body = postedBody();
    expect(body).toContain(expectedUrl);
    expect(body).toContain(`[Rerun review](${expectedUrl})`);
  });

  test("suppression on omits the badge from the posted body for a public repo", async () => {
    const db = await createSeededTestD1();
    setPublicOrigin(db, "https://reviews.example.com");
    setBadgeSuppression(db, true);
    await seedPrPrivacy(db, 0);
    await runReview(db, "self-hosted");
    const body = postedBody();
    expect(body).not.toContain("[Rerun review]");
    expect(body).not.toContain("rerun=1");
    expect(parsePublicationMarker(body)).not.toBeNull();
  });

  test("suppression on allows the badge in the posted body for a proven private repo", async () => {
    const db = await createSeededTestD1();
    setPublicOrigin(db, "https://reviews.example.com");
    setBadgeSuppression(db, true);
    await seedPrPrivacy(db, 1);
    await runReview(db, "self-hosted");
    const body = postedBody();
    expect(body).toContain(
      `[Rerun review](https://reviews.example.com/dashboard/default/repos/${TARGET_ID}` +
        `?tab=pull-requests&pr=${TEST_OWNER}/${TEST_REPO}/${TEST_PR_NUMBER}&rerun=1)`,
    );
    expect(parsePublicationMarker(body)).not.toBeNull();
  });
});
