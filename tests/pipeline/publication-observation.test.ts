import { describe, expect, test } from "bun:test";
import { buildPublicationMarker } from "../../src/pipeline/comment";
import {
  observePublication,
  octokitPublicationPageFetcher,
  octokitPublicationTargetReader,
  publicationBodySha256,
  type ObservedIssueComment,
  type PublicationCommentPage,
  type PublicationObservationIdentity,
  type PublicationPageFetcher,
  type PublicationScope,
  type PublicationTargetRead,
  type PublicationTargetReader,
} from "../../src/pipeline/publication-observation";
import { RecoveryBudgetRefused } from "../../src/contracts/recovery-budget";

const PUBLICATION_ID = "b6d7bc7f-2134-4e28-bfea-fcd66e94991a";
const OTHER_PUBLICATION_ID = "0f8b8f5e-6b31-4c6a-9f0a-0d4a1b2c3d4e";
const HEAD = "438f0fa0eb7c63e4de507eb06c59cbb56030a5f9";
const APP_ID = 2894317;
const APP_LOGIN = "mstar-inspector[bot]";
const SCOPE = { owner: "btspoony", repo: "mstar-factory", prNumber: 32 };

function reviewBody(round = 2, publicationId = PUBLICATION_ID): string {
  return [
    `<!-- mstar-inspector:review:v1 round=${round} -->`,
    "",
    `Review ${round} body.`,
    "",
    buildPublicationMarker({ publicationId, headSha: HEAD, kind: "review" }),
  ].join("\n");
}

async function identity(overrides: Partial<PublicationObservationIdentity> = {}): Promise<PublicationObservationIdentity> {
  const body = overrides.body ?? reviewBody();
  return {
    publicationId: PUBLICATION_ID,
    githubAppId: APP_ID,
    appLogin: APP_LOGIN,
    ...SCOPE,
    headSha: HEAD,
    kind: "review",
    round: 2,
    targetCommentId: null,
    body,
    bodySha256: await publicationBodySha256(body),
    ...overrides,
  };
}

function comment(
  id: unknown,
  body: string | null,
  options: { appId?: number | null; login?: string | null; type?: string | null } = {},
): ObservedIssueComment {
  return {
    id,
    body,
    user: {
      login: options.login === undefined ? APP_LOGIN : options.login,
      type: options.type === undefined ? "Bot" : options.type,
    },
    performedViaGithubApp: { id: options.appId === undefined ? APP_ID : options.appId },
  };
}

function page(
  comments: ObservedIssueComment[],
  nextPage: number | null = null,
  lastPage: number | null = null,
): PublicationCommentPage {
  return { comments, nextPage, lastPage };
}

function targetRead(read: PublicationTargetRead): PublicationTargetReader {
  return async () => read;
}

function observe(
  id: PublicationObservationIdentity,
  pages: PublicationCommentPage[],
  options: {
    head?: string | null;
    nowMs?: () => number;
    deadlineMs?: number;
    maxPages?: number;
    target?: PublicationTargetRead;
    targetReader?: PublicationTargetReader;
    fetchPage?: PublicationPageFetcher;
  } = {},
) {
  const fetchPage = options.fetchPage ?? (async ({ page: pageNumber }) => pages[pageNumber - 1]!);
  return observePublication(id, {
    fetchPage,
    readHeadSha: async () => (options.head === undefined ? HEAD : options.head),
    ...(id.targetCommentId === null && options.target === undefined && options.targetReader === undefined
      ? {}
      : { readTargetComment: options.targetReader ?? targetRead(options.target ?? { kind: "not-found" }) }),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
  });
}

describe("observePublication", () => {
  test("adopts one exact App publication", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(77, id.body)])]);

    expect(result.kind).toBe("found");
    if (result.kind !== "found") throw new Error("expected found");
    expect(result.commentId).toBe(77);
    expect(result.evidence.coverage).toBe("complete");
    expect(result.evidence.exactCandidateIds).toEqual([77]);
    expect(result.evidence.exactCandidateProvenance).toBe("app-id");
    expect(result.evidence.finalPageStable).toBe(true);
    expect(result.evidence.scope).toEqual(SCOPE);
  });

  test("adopts an exact update at the staged target", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observe(id, [page([comment(55, id.body)])], {
      target: { kind: "found", comment: comment(55, id.body) },
    });

    expect(result.kind).toBe("found");
    expect(result.evidence.target.state).toBe("exact");
  });

  test("certifies absence only for a complete stable zero-candidate enumeration", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(10, "human discussion", { appId: null, login: "alice", type: "User" })])]);

    expect(result.kind).toBe("absent");
    if (result.kind !== "absent") throw new Error("expected absent");
    expect(result.evidence.coverage).toBe("complete");
    expect(result.evidence.exactCandidateIds).toEqual([]);
    expect(result.evidence.conflicts).toEqual([]);
  });

  test("a multi-page stable enumeration certifies absence", async () => {
    const id = await identity();
    const result = await observe(id, [
      page([comment(10, "first")], 2),
      page([comment(11, "second")]),
    ]);

    expect(result.kind).toBe("absent");
    expect(result.evidence.coverage).toBe("complete");
    expect(result.evidence.pagesRead).toBe(4);
  });

  test("a terminal page matching the declared last page certifies absence", async () => {
    const id = await identity();
    const result = await observe(id, [
      page([comment(10, "first")], 2, 2),
      page([comment(11, "second")]),
    ]);

    expect(result.kind).toBe("absent");
  });

  test("a declared last page that is never reached is incomplete", async () => {
    const id = await identity();
    const result = await observe(id, [
      page([comment(10, "first")], 2, 3),
      page([comment(11, "second")]),
    ]);

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("pagination-drift");
    expect(result.evidence.finalPageStable).toBe(false);
  });

  test("conflicting declared last pages are incomplete", async () => {
    const id = await identity();
    const result = await observe(id, [
      page([comment(10, "first")], 2, 3),
      page([comment(11, "second")], 3, 4),
    ]);

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("pagination-drift");
  });

  test("a stability pass that changes the declared last page is incomplete", async () => {
    const id = await identity();
    let call = 0;
    const result = await observe(id, [], {
      fetchPage: async ({ page: pageNumber }) => {
        call += 1;
        if (pageNumber === 2) return page([comment(11, "second")]);
        return call <= 2 ? page([comment(10, "first")], 2, 2) : page([comment(10, "first")], 2, 3);
      },
    });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("pagination-drift");
    expect(result.evidence.finalPageStable).toBe(false);
  });

  test("absence allows the staged target to still show its previous round", async () => {
    const id = await identity({ targetCommentId: 55 });
    const previous = reviewBody(1, OTHER_PUBLICATION_ID);
    const result = await observe(id, [page([comment(55, previous)])], {
      target: { kind: "found", comment: comment(55, previous) },
    });

    expect(result.kind).toBe("absent");
    expect(result.evidence.target.state).toBe("previous-round");
  });

  test("a foreign App copy is a conflict, never an exact match", async () => {
    const id = await identity();
    const result = await observe(id, [
      page([comment(77, id.body, { appId: 999, login: "other-app[bot]" })]),
    ]);

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("foreign-app");
    expect(result.evidence.exactCandidateIds).toEqual([]);
  });

  test("a foreign performed_via_github_app id is not rescued by our login", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(77, id.body, { appId: 999 })])]);

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("foreign-app");
  });

  test("a human-copied marker and body is a conflict", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(77, id.body, { appId: null, login: "mallory", type: "User" })])]);

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("foreign-app");
  });

  test("duplicate exact candidates are ambiguous", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(77, id.body), comment(78, id.body)])]);

    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") throw new Error("expected ambiguous");
    expect(result.reason).toBe("duplicate-exact");
    expect(result.evidence.exactCandidateIds.sort()).toEqual([77, 78]);
  });

  test("a same-publication-id marker with a changed body is a conflict", async () => {
    const id = await identity();
    const tampered = id.body.replace("Review 2 body.", "Review 2 body tampered.");
    const result = await observe(id, [page([comment(77, tampered)])]);

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("same-publication-id");
  });

  test("a newer round blocks absence", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(80, reviewBody(3, OTHER_PUBLICATION_ID))])]);

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("newer-round");
  });

  test("the exact body at a comment other than the staged target is a conflict", async () => {
    const id = await identity({ targetCommentId: 55 });
    const previous = reviewBody(1, OTHER_PUBLICATION_ID);
    const result = await observe(id, [page([comment(55, previous), comment(77, id.body)])], {
      target: { kind: "found", comment: comment(55, previous) },
    });

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("target-mismatch");
  });

  test("a certified create adopts the new comment id when its certified target is gone (QC2-02)", async () => {
    const id = await identity({ targetCommentId: 55, authorizedCreate: true });
    const result = await observe(id, [page([comment(91, id.body)])], { target: { kind: "not-found" } });

    expect(result.kind).toBe("found");
    if (result.kind !== "found") throw new Error("expected found");
    expect(result.commentId).toBe(91);
    expect(result.evidence.target.state).toBe("missing");
  });

  test("without a certified create the same new id stays a target mismatch", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observe(id, [page([comment(91, id.body)])], { target: { kind: "not-found" } });

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("target-mismatch");
  });

  test("a staged target holding an unexpected body is a conflict", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observe(id, [page([comment(55, "someone replaced the review")])], {
      target: { kind: "found", comment: comment(55, "someone replaced the review") },
    });

    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.reason).toBe("target-changed");
    expect(result.evidence.target.state).toBe("changed");
  });

  test("an unusable candidate id is ambiguous", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment("not-a-comment-id", id.body)])]);

    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") throw new Error("expected ambiguous");
    expect(result.reason).toBe("unusable-candidate-id");
    expect(result.evidence.exactCandidateIds).toEqual([]);
  });

  test("a page error is unavailable", async () => {
    const id = await identity();
    const result = await observePublication(id, {
      fetchPage: async () => {
        throw new Error("502");
      },
      readHeadSha: async () => HEAD,
    });

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("page-error");
  });

  test("a run-budget refusal after the first page is an admission outcome, not a page error", async () => {
    const id = await identity();
    let pages = 0;
    const result = await observePublication(id, {
      fetchPage: async ({ page }) => {
        pages += 1;
        if (page === 2) throw new RecoveryBudgetRefused("run budget exhausted before dispatch");
        return { comments: [], nextPage: 2, lastPage: 2 };
      },
      readHeadSha: async () => HEAD,
    });

    expect(pages).toBe(2);
    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    // The caller refunds the claim on exactly this reason; a plain page-error
    // would be settled as a failed business attempt (§8.1).
    expect(result.reason).toBe("budget-refused");
    expect(result.evidence.pagesRead).toBe(1);
    expect(result.evidence.declaredPages).toBe(2);
  });

  test("a page cap is incomplete, never absent", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(10, "first")], 2)], { maxPages: 1 });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("page-limit");
    expect(result.evidence.coverage).toBe("incomplete");
  });

  test("an incomplete walk still adopts one validated exact hit", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(77, id.body)], 2)], { maxPages: 1 });

    expect(result.kind).toBe("found");
    expect(result.evidence.coverage).toBe("incomplete");
  });

  test("a changing result set is incomplete", async () => {
    const id = await identity();
    let pass = 0;
    const result = await observe(id, [], {
      fetchPage: async () => (pass++ === 0 ? page([comment(10, "first")]) : page([comment(10, "first"), comment(11, "appeared later")])),
    });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("count-drift");
    expect(result.evidence.finalPageStable).toBe(false);
  });

  test("a same-id body change during the stability pass is incomplete", async () => {
    const id = await identity();
    let pass = 0;
    const result = await observe(id, [], {
      fetchPage: async () => (pass++ === 0 ? page([comment(10, "initial")]) : page([comment(10, "changed in place")])),
    });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("count-drift");
    expect(result.evidence.finalPageStable).toBe(false);
  });

  test("an exact hit that drifts to a newer round is not found", async () => {
    const id = await identity();
    let pass = 0;
    const result = await observe(id, [], {
      fetchPage: async () =>
        pass++ === 0
          ? page([comment(10, id.body)])
          : page([comment(10, reviewBody(3, OTHER_PUBLICATION_ID))]),
    });

    expect(result.kind).not.toBe("found");
    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("count-drift");
  });

  test("a PR head change is incomplete", async () => {
    const id = await identity();
    const result = await observe(id, [page([])], { head: "f".repeat(40) });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("head-drift");
  });

  test("budget expiry is incomplete before any request", async () => {
    const id = await identity();
    let calls = 0;
    const result = await observePublication(id, {
      fetchPage: async () => {
        calls += 1;
        return page([]);
      },
      readHeadSha: async () => HEAD,
      nowMs: () => 1_000,
      deadlineMs: 1_000,
    });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("budget-spent");
    expect(calls).toBe(0);
  });

  test("a payload digest mismatch is unavailable", async () => {
    const id = await identity({ bodySha256: "0".repeat(64) });
    const result = await observe(id, [page([])]);

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("payload-digest-mismatch");
  });

  test("a staged body whose marker disagrees with the identity is unavailable", async () => {
    const body = reviewBody(2);
    const id = await identity({ body, round: 3, bodySha256: await publicationBodySha256(body) });
    const result = await observe(id, [page([])]);

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("invalid-identity");
  });

  test("a missing authenticated App identity is unavailable", async () => {
    const id = await identity({ githubAppId: 0 });
    const result = await observe(id, [page([])]);

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("app-identity-unavailable");
  });

  test("a comment whose body cannot be read is unavailable, never absent", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(10, null)])]);

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("unreadable-comment");
  });

  test("a malformed publication marker is unavailable, never absent", async () => {
    const id = await identity();
    const result = await observe(id, [page([comment(10, "<!-- mstar-inspector:publication:v1 id=broken")])]);

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("unreadable-comment");
  });

  test("a damaged tail publication marker is unavailable, never absent", async () => {
    const id = await identity();
    const damaged = reviewBody().replace(
      /<!-- mstar-inspector:publication:v1[^>]*-->/,
      "<!-- mstar-inspector:publication:v1 id=truncated",
    );
    const result = await observe(id, [page([comment(10, damaged)])]);

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("unreadable-comment");
  });

  test("an absent staged target still needs the direct GET before absence", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observePublication(id, {
      fetchPage: async () => page([]),
      readHeadSha: async () => HEAD,
    });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("target-unverified");
    expect(result.evidence.target.state).toBe("unobserved");
  });

  test("a direct GET proving the target deleted permits absence", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observe(id, [page([])], { target: { kind: "not-found" } });

    expect(result.kind).toBe("absent");
    expect(result.evidence.target.state).toBe("missing");
  });

  test("an inaccessible target is unavailable", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observe(id, [page([])], { target: { kind: "unavailable" } });

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("target-inaccessible");
  });

  test("a target GET that disagrees with a complete enumeration is drift", async () => {
    const id = await identity({ targetCommentId: 55 });
    const result = await observe(id, [page([])], {
      target: { kind: "found", comment: comment(55, id.body) },
    });

    expect(result.kind).toBe("incomplete");
    if (result.kind !== "incomplete") throw new Error("expected incomplete");
    expect(result.reason).toBe("target-drift");
  });

  test("every page and target read uses the identity scope", async () => {
    const id = await identity({ targetCommentId: 55 });
    const pageScopes: PublicationScope[] = [];
    const targetScopes: PublicationScope[] = [];
    const result = await observe(id, [], {
      maxPages: 1,
      fetchPage: async ({ scope, page: pageNumber }) => {
        pageScopes.push(scope);
        return page([], pageNumber === 1 ? 2 : null);
      },
      targetReader: async ({ scope, commentId }) => {
        targetScopes.push(scope);
        return { kind: "found", comment: comment(commentId, id.body) };
      },
    });

    expect(result.kind).toBe("found");
    expect(pageScopes.length).toBeGreaterThan(0);
    expect(pageScopes.every((scope) => JSON.stringify(scope) === JSON.stringify(SCOPE))).toBe(true);
    expect(targetScopes).toEqual([SCOPE]);
  });
});

describe("octokitPublicationPageFetcher", () => {
  test("maps REST provenance and follows the Link header", async () => {
    const requested: unknown[] = [];
    const octokit = {
      rest: {
        issues: {
          listComments: async (parameters: Record<string, unknown>) => {
            requested.push(parameters);
            if (parameters["page"] === 1) {
              return {
                data: [
                  {
                    id: 77,
                    body: "publication",
                    user: { login: APP_LOGIN, type: "Bot" },
                    performed_via_github_app: { id: APP_ID },
                  },
                ],
                headers: {
                  link: '<https://api.github.com/repos/o/r/issues/32/comments?per_page=100&page=2>; rel="next", ' +
                    '<https://api.github.com/repos/o/r/issues/32/comments?per_page=100&page=2>; rel="last", ' +
                    '<https://api.github.com/repos/o/r/issues/32/comments?per_page=100&page=1>; rel="first"',
                },
              };
            }
            return {
              data: [],
              headers: {
                link: '<https://api.github.com/repos/o/r/issues/32/comments?per_page=100&page=1>; rel="prev", ' +
                  '<https://api.github.com/repos/o/r/issues/32/comments?per_page=100&page=1>; rel="first"',
              },
            };
          },
          getComment: async () => ({ data: {} }),
        },
      },
    };
    const fetchPage = octokitPublicationPageFetcher(octokit);

    const first = await fetchPage({ scope: SCOPE, page: 1, perPage: 100 });
    expect(first.comments).toEqual([
      {
        id: 77,
        body: "publication",
        user: { login: APP_LOGIN, type: "Bot" },
        performedViaGithubApp: { id: APP_ID },
      },
    ]);
    expect(first.nextPage).toBe(2);
    expect(first.lastPage).toBe(2);
    expect(requested[0]).toMatchObject({ owner: SCOPE.owner, repo: SCOPE.repo, issue_number: 32, per_page: 100, page: 1 });

    const last = await fetchPage({ scope: SCOPE, page: 2, perPage: 100 });
    expect(last.nextPage).toBeNull();
    expect(last.lastPage).toBeNull();
  });

  test("an unparsable Link header throws instead of claiming the last page", async () => {
    const octokit = {
      rest: {
        issues: {
          listComments: async () => ({ data: [], headers: { link: "not a link header" } }),
          getComment: async () => ({ data: {} }),
        },
      },
    };
    const fetchPage = octokitPublicationPageFetcher(octokit);

    let failure: unknown;
    try {
      await fetchPage({ scope: SCOPE, page: 1, perPage: 100 });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("unparsable Link header");
  });

  test("rejects Link metadata that is non-contiguous, inconsistent or unexplained", async () => {
    const url = "https://api.github.com/repos/o/r/issues/32/comments";
    const cases: Array<{ link: string; page: number; message: string }> = [
      { link: `<${url}?per_page=100&page=3>; rel="next"`, page: 1, message: "not contiguous" },
      { link: `<${url}?per_page=100&page=2>; rel="next", <${url}?per_page=100&page=1>; rel="last"`, page: 1, message: "next exceeds last" },
      { link: `<${url}?per_page=100&page=2>; rel="mine"`, page: 1, message: "unsupported relation" },
      { link: `<${url}?per_page=50&page=2>; rel="next"`, page: 1, message: "per_page does not match" },
      { link: `<${url}?per_page=100&page=5>; rel="prev"`, page: 2, message: "prev page is not contiguous" },
      { link: `<${url}?per_page=100&page=1>; rel="first"`, page: 2, message: "cannot prove the walk ended" },
    ];
    for (const item of cases) {
      const fetchPage = octokitPublicationPageFetcher({
        rest: {
          issues: {
            listComments: async () => ({ data: [], headers: { link: item.link } }),
            getComment: async () => ({ data: {} }),
          },
        },
      });
      let failure: unknown;
      try {
        await fetchPage({ scope: SCOPE, page: item.page, perPage: 100 });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain(item.message);
    }
  });

  test("an inconsistent Link header never certifies absence", async () => {
    const id = await identity();
    const octokit = {
      rest: {
        issues: {
          listComments: async () => ({
            data: [],
            headers: { link: '<https://api.github.com/repos/o/r/issues/32/comments?per_page=100&page=3>; rel="next"' },
          }),
          getComment: async () => ({ data: {} }),
        },
      },
    };
    const result = await observePublication(id, {
      fetchPage: octokitPublicationPageFetcher(octokit),
      readHeadSha: async () => HEAD,
    });

    expect(result.kind).toBe("unavailable");
    if (result.kind !== "unavailable") throw new Error("expected unavailable");
    expect(result.reason).toBe("page-error");
  });
});

describe("octokitPublicationTargetReader", () => {
  function octokitThrowing(error: unknown) {
    return {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          getComment: async () => {
            throw error;
          },
        },
      },
    };
  }

  test("maps 404 to not-found and 403 to unavailable", async () => {
    const notFound = octokitPublicationTargetReader(octokitThrowing({ status: 404 }));
    expect(await notFound({ scope: SCOPE, commentId: 55 })).toEqual({ kind: "not-found" });

    const inaccessible = octokitPublicationTargetReader(octokitThrowing({ status: 403 }));
    expect(await inaccessible({ scope: SCOPE, commentId: 55 })).toEqual({ kind: "unavailable" });
  });

  test("a mismatched comment id is unavailable", async () => {
    const octokit = {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          getComment: async () => ({ data: { id: 99, body: "other" } }),
        },
      },
    };
    const read = octokitPublicationTargetReader(octokit);

    expect(await read({ scope: SCOPE, commentId: 55 })).toEqual({ kind: "unavailable" });
  });
});
