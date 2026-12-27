import { describe, expect, mock, test } from "bun:test";
import { buildManifest } from "../../src/dashboard/manifest";
import { findReviewThreadByCommentId } from "../../src/store/finding-lifecycle";
import {
  addCommentReaction,
  authorizeInlineFeedback,
  handleInlineFeedback,
  type InlineFeedbackInput,
} from "../../src/worker/inline-feedback";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";

const NOW = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(40);
const APP_ID = "app-inline";
const INSTALLATION_ID = 123;
const OWNER = "acme";
const REPO = "widgets";
const PR_NUMBER = 42;
const COMMENT_ID = 777001;

function seedThreadFixture() {
  const db = createMigratedTestD1();
  seedBot(db, APP_ID, 9601, { workspaceId: "default" });
  const targetId = seedTarget(db, APP_ID, {
    id: "target-inline",
    workspaceId: "default",
    repoOwner: OWNER,
    repoName: REPO,
  });
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES ('pub-inline', ?, ?, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(APP_ID, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, SHA);
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES ('row-inline', ?, ?, ?, ?, ?, 'finding-inline', '{}', 'pub-inline', 'pub-inline',
               ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(APP_ID, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, SHA, SHA, targetId);
  db.raw
    .prepare(
      `INSERT INTO review_threads
         (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
          original_sha, round, intent_json, comment_id, resolution_state, created_ms, updated_ms)
       VALUES ('thread-inline', 'row-inline', 'pub-inline', ?, ?, ?, ?, ?, ?, 1, '{}', ?, 'pending', 1000, 1000)`,
    )
    .run(APP_ID, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, SHA, COMMENT_ID);
  return { db, targetId };
}

function lookupInput(overrides: Partial<Parameters<typeof findReviewThreadByCommentId>[1]> = {}) {
  return {
    appId: APP_ID,
    installationId: INSTALLATION_ID,
    owner: OWNER,
    repo: REPO,
    prNumber: PR_NUMBER,
    commentId: COMMENT_ID,
    ...overrides,
  };
}

function seedThreadAt(
  db: TestD1,
  input: {
    targetId: string;
    commentId: number;
    appId?: string;
    headSha?: string;
    publicationId?: string;
    findingRowId?: string;
    findingId?: string;
    threadId?: string;
  },
): void {
  const appId = input.appId ?? APP_ID;
  const headSha = input.headSha ?? SHA;
  const publicationId = input.publicationId ?? "pub-extra";
  const findingRowId = input.findingRowId ?? "row-extra";
  const findingId = input.findingId ?? "finding-extra";
  const threadId = input.threadId ?? "thread-extra";
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(publicationId, appId, INSTALLATION_ID, OWNER, REPO, PR_NUMBER, headSha);
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(
      findingRowId,
      appId,
      INSTALLATION_ID,
      OWNER,
      REPO,
      PR_NUMBER,
      findingId,
      publicationId,
      publicationId,
      headSha,
      headSha,
      input.targetId,
    );
  db.raw
    .prepare(
      `INSERT INTO review_threads
         (id, finding_row_id, publication_id, app_id, installation_id, owner, repo, pr_number,
          original_sha, round, intent_json, comment_id, resolution_state, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', ?, 'pending', 1000, 1000)`,
    )
    .run(
      threadId,
      findingRowId,
      publicationId,
      appId,
      INSTALLATION_ID,
      OWNER,
      REPO,
      PR_NUMBER,
      headSha,
      input.commentId,
    );
}

function handlerInput(
  db: TestD1,
  targetId: string,
  overrides: Partial<InlineFeedbackInput> = {},
): InlineFeedbackInput {
  return {
    db,
    appId: APP_ID,
    installationId: INSTALLATION_ID,
    owner: OWNER,
    repo: REPO,
    prNumber: PR_NUMBER,
    commentId: COMMENT_ID + 1,
    inReplyToId: COMMENT_ID,
    senderLogin: "alice",
    authorAssociation: "MEMBER",
    prAuthorLogin: "bob",
    repoOwnerLogin: "carol",
    target: { id: targetId, workspaceId: "default" },
    signal: "false_positive",
    note: "note",
    now: () => NOW,
    idFactory: () => "feedback-1",
    addReaction: async () => true,
    ...overrides,
  };
}

function feedbackRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw.query("SELECT * FROM finding_feedback ORDER BY rowid").all() as Array<Record<string, unknown>>;
}

describe("findReviewThreadByCommentId", () => {
  test("exact hit returns the live finding, workspace and target identity", async () => {
    const { db, targetId } = seedThreadFixture();
    const found = await findReviewThreadByCommentId(db, lookupInput());
    expect(found).toEqual({
      findingRowId: "row-inline",
      findingId: "finding-inline",
      workspaceId: "default",
      targetId,
    });
  });

  test("owner and repo match case-insensitively", async () => {
    const { db } = seedThreadFixture();
    const found = await findReviewThreadByCommentId(
      db,
      lookupInput({ owner: "ACME", repo: "Widgets" }),
    );
    expect(found?.findingRowId).toBe("row-inline");
  });

  test("wrong pr_number returns null", async () => {
    const { db } = seedThreadFixture();
    expect(await findReviewThreadByCommentId(db, lookupInput({ prNumber: PR_NUMBER + 1 }))).toBeNull();
  });

  test("wrong app, installation or comment id returns null", async () => {
    const { db } = seedThreadFixture();
    expect(await findReviewThreadByCommentId(db, lookupInput({ appId: "app-other" }))).toBeNull();
    expect(
      await findReviewThreadByCommentId(db, lookupInput({ installationId: INSTALLATION_ID + 1 })),
    ).toBeNull();
    expect(
      await findReviewThreadByCommentId(db, lookupInput({ commentId: COMMENT_ID + 1 })),
    ).toBeNull();
  });

  test("soft-deleted target returns null", async () => {
    const { db, targetId } = seedThreadFixture();
    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = ?").run(NOW, targetId);
    expect(await findReviewThreadByCommentId(db, lookupInput())).toBeNull();
  });

  test("soft-deleted workspace returns null", async () => {
    const { db } = seedThreadFixture();
    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);
    expect(await findReviewThreadByCommentId(db, lookupInput())).toBeNull();
  });
});

describe("buildManifest — inline review comment event", () => {
  test("declares pull_request_review_comment and keeps the locked five-key permission set", () => {
    const manifest = buildManifest("https://example.test", "alice", "ws-1", "app-1");
    expect(manifest.default_events).toContain("pull_request_review_comment");
    expect(manifest.default_permissions).toEqual({
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
      checks: "write",
    });
  });
});

describe("authorizeInlineFeedback", () => {
  test.each(["OWNER", "MEMBER", "COLLABORATOR", "owner", "collaborator"])(
    "author association %s is accepted",
    (authorAssociation) => {
      expect(
        authorizeInlineFeedback({
          authorAssociation,
          senderLogin: "passer-by",
          prAuthorLogin: "alice",
          repoOwnerLogin: "acme",
        }),
      ).toBe(true);
    },
  );

  test.each(["NONE", "CONTRIBUTOR", "", null])(
    "association %s with a passer-by login is rejected",
    (authorAssociation) => {
      expect(
        authorizeInlineFeedback({
          authorAssociation,
          senderLogin: "passer-by",
          prAuthorLogin: "alice",
          repoOwnerLogin: "acme",
        }),
      ).toBe(false);
    },
  );

  test("sender matching the PR author or repo owner is accepted case-insensitively", () => {
    expect(
      authorizeInlineFeedback({
        authorAssociation: "NONE",
        senderLogin: "ALICE",
        prAuthorLogin: "alice",
        repoOwnerLogin: "acme",
      }),
    ).toBe(true);
    expect(
      authorizeInlineFeedback({
        authorAssociation: null,
        senderLogin: "ACME",
        prAuthorLogin: null,
        repoOwnerLogin: "acme",
      }),
    ).toBe(true);
  });

  test.each([null, "", "   "])(
    "null/empty sender login (%p) is rejected fail-closed",
    (senderLogin) => {
      expect(
        authorizeInlineFeedback({
          authorAssociation: "NONE",
          senderLogin,
          prAuthorLogin: "alice",
          repoOwnerLogin: "acme",
        }),
      ).toBe(false);
    },
  );

  test.each([null, "", "   "])(
    "null/empty sender login (%p) is rejected even with OWNER association",
    (senderLogin) => {
      expect(
        authorizeInlineFeedback({
          authorAssociation: "OWNER",
          senderLogin,
          prAuthorLogin: "alice",
          repoOwnerLogin: "acme",
        }),
      ).toBe(false);
    },
  );
});

describe("addCommentReaction", () => {
  test("posts +1 to the PR review comment reactions endpoint with required headers", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        init,
      });
      return new Response(JSON.stringify({ content: "+1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const ok = await addCommentReaction({
      token: "ghs_secret",
      owner: "acme org",
      repo: "widgets",
      commentId: COMMENT_ID,
      fetchImpl,
    });

    expect(ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      `https://api.github.com/repos/acme%20org/widgets/pulls/comments/${COMMENT_ID}/reactions`,
    );
    expect(requests[0]!.init?.method).toBe("POST");
    const headers = new Headers(requests[0]!.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer ghs_secret");
    expect(headers.get("user-agent")).toBe("mstar-inspector");
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({ content: "+1" });
  });

  test("returns false on non-2xx HTTP and network errors without throwing", async () => {
    const rejected = await addCommentReaction({
      token: "ghs_secret",
      owner: OWNER,
      repo: REPO,
      commentId: COMMENT_ID,
      fetchImpl: (async () => new Response(null, { status: 500 })) as unknown as typeof fetch,
    });
    expect(rejected).toBe(false);

    const threw = await addCommentReaction({
      token: "ghs_secret",
      owner: OWNER,
      repo: REPO,
      commentId: COMMENT_ID,
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    expect(threw).toBe(false);
  });
});

describe("handleInlineFeedback", () => {
  test("authorized member records via in_reply_to_id and reactions are added", async () => {
    const { db, targetId } = seedThreadFixture();
    const addReaction = mock(async () => true);

    const result = await handleInlineFeedback(handlerInput(db, targetId, { addReaction }));

    expect(result).toEqual({ recorded: true, reason: "recorded", reaction: "added" });
    expect(addReaction).toHaveBeenCalledTimes(1);
    const rows = feedbackRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "feedback-1",
      workspace_id: "default",
      target_id: targetId,
      review_finding_id: "row-inline",
      owner: OWNER,
      repo: REPO,
      pr_number: PR_NUMBER,
      finding_id: "finding-inline",
      signal: "false_positive",
      note: "note",
      created_by: "github:alice",
      updated_by: "github:alice",
      created_at: NOW,
      updated_at: NOW,
    });
  });

  test.each([
    ["ALICE", "alice", "owner"],
    ["ACME", "alice", "acme"],
  ])(
    "sender %s matching author/owner is accepted without privileged association",
    async (senderLogin, prAuthorLogin, repoOwnerLogin) => {
      const { db, targetId } = seedThreadFixture();
      const result = await handleInlineFeedback(
        handlerInput(db, targetId, {
          authorAssociation: "NONE",
          senderLogin,
          prAuthorLogin,
          repoOwnerLogin,
        }),
      );
      expect(result.recorded).toBe(true);
      expect(feedbackRows(db)).toHaveLength(1);
      expect(feedbackRows(db)[0]?.created_by).toBe(`github:${senderLogin}`);
    },
  );

  test("unauthorized passer-by is rejected with zero rows and no reaction", async () => {
    const { db, targetId } = seedThreadFixture();
    const addReaction = mock(async () => true);

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, {
        authorAssociation: "NONE",
        senderLogin: "passer-by",
        addReaction,
      }),
    );

    expect(result).toEqual({ recorded: false, reason: "unauthorized", reaction: "skipped" });
    expect(addReaction).not.toHaveBeenCalled();
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("empty sender login with non-privileged association is rejected with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, { authorAssociation: "NONE", senderLogin: "" }),
    );

    expect(result).toEqual({ recorded: false, reason: "unauthorized", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("empty sender login with OWNER association is rejected with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();
    const addReaction = mock(async () => true);

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, { authorAssociation: "OWNER", senderLogin: "", addReaction }),
    );

    expect(result).toEqual({ recorded: false, reason: "unauthorized", reaction: "skipped" });
    expect(addReaction).not.toHaveBeenCalled();
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("unknown parent comment is ignored with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, { inReplyToId: COMMENT_ID + 99 }),
    );

    expect(result).toEqual({ recorded: false, reason: "thread_not_found", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("foreign-App parent thread is ignored with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();
    seedBot(db, "app-other", 9602, { workspaceId: "default" });
    seedThreadAt(db, {
      appId: "app-other",
      targetId,
      commentId: COMMENT_ID + 7,
      headSha: "c".repeat(40),
      publicationId: "pub-foreign",
      findingRowId: "row-foreign",
      findingId: "finding-foreign",
      threadId: "thread-foreign",
    });

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, { inReplyToId: COMMENT_ID + 7 }),
    );

    expect(result).toEqual({ recorded: false, reason: "thread_not_found", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("target mismatch is rejected with scope_mismatch and zero writes", async () => {
    const { db, targetId } = seedThreadFixture();

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, { target: { id: "target-other", workspaceId: "default" } }),
    );

    expect(result).toEqual({ recorded: false, reason: "scope_mismatch", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("cross-workspace thread is rejected with scope_mismatch and zero writes", async () => {
    const { db, targetId } = seedThreadFixture();
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)")
      .run(NOW);
    const otherTargetId = seedTarget(db, APP_ID, {
      id: "target-other",
      workspaceId: "ws-other",
      repoOwner: OWNER,
      repoName: REPO,
    });
    seedThreadAt(db, {
      targetId: otherTargetId,
      commentId: COMMENT_ID + 5,
      headSha: "b".repeat(40),
      publicationId: "pub-other",
      findingRowId: "row-other",
      findingId: "finding-other",
      threadId: "thread-other",
    });

    const result = await handleInlineFeedback(
      handlerInput(db, otherTargetId, {
        inReplyToId: COMMENT_ID + 5,
        target: { id: otherTargetId, workspaceId: "default" },
      }),
    );

    expect(result).toEqual({ recorded: false, reason: "scope_mismatch", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("soft-deleted target is ignored with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();
    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = ?").run(NOW, targetId);

    const result = await handleInlineFeedback(handlerInput(db, targetId));

    expect(result).toEqual({ recorded: false, reason: "thread_not_found", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("soft-deleted workspace is ignored with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();
    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);

    const result = await handleInlineFeedback(handlerInput(db, targetId));

    expect(result).toEqual({ recorded: false, reason: "thread_not_found", reaction: "skipped" });
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("duplicate reply upserts the same finding, preserving identity and updating signal/note", async () => {
    const { db, targetId } = seedThreadFixture();
    const LATER = "2026-01-02T00:00:00.000Z";

    const first = await handleInlineFeedback(
      handlerInput(db, targetId, {
        idFactory: () => "fb-first",
        now: () => NOW,
        senderLogin: "alice",
        authorAssociation: "MEMBER",
        signal: "false_positive",
        note: "first",
      }),
    );
    const second = await handleInlineFeedback(
      handlerInput(db, targetId, {
        idFactory: () => "fb-second",
        now: () => LATER,
        senderLogin: "bob",
        authorAssociation: "OWNER",
        signal: "helpful",
        note: "second",
      }),
    );

    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(true);
    const rows = feedbackRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "fb-first",
      created_by: "github:alice",
      created_at: NOW,
      updated_by: "github:bob",
      updated_at: LATER,
      signal: "helpful",
      note: "second",
    });
  });

  test.each([
    ["false", mock(async () => false)],
    [
      "throws",
      mock(async () => {
        throw new Error("reaction endpoint down");
      }),
    ],
  ])("reaction failure (%s) never rolls back recorded feedback", async (_label, addReaction) => {
    const { db, targetId } = seedThreadFixture();

    const result = await handleInlineFeedback(handlerInput(db, targetId, { addReaction }));

    expect(result).toEqual({ recorded: true, reason: "recorded", reaction: "failed" });
    expect(addReaction).toHaveBeenCalledTimes(1);
    expect(feedbackRows(db)).toHaveLength(1);
  });

  test("invalid signal maps the store invalid error and skips the reaction", async () => {
    const { db, targetId } = seedThreadFixture();
    const addReaction = mock(async () => true);

    const result = await handleInlineFeedback(
      handlerInput(db, targetId, {
        signal: "bogus" as never,
        addReaction,
      }),
    );

    expect(result.recorded).toBe(false);
    expect(result.reaction).toBe("skipped");
    expect(result.reason).toContain("signal must be one of");
    expect(addReaction).toHaveBeenCalledTimes(0);
    expect(feedbackRows(db)).toHaveLength(0);
  });

  test("not_found from the store after lookup skips the reaction with zero writes", async () => {
    const { db, targetId } = seedThreadFixture();
    const addReaction = mock(async () => true);
    const wrappedDb = {
      prepare(query: string) {
        if (
          query.includes("FROM review_findings rf") &&
          query.includes("JOIN review_targets t") &&
          !query.includes("review_threads")
        ) {
          return {
            bind() {
              return this;
            },
            first: async () => null,
            all: async () => ({ results: [] }),
            run: async () => ({ meta: { changes: 0 } }),
          };
        }
        return db.prepare(query);
      },
      batch: db.batch.bind(db),
    };

    const result = await handleInlineFeedback(
      handlerInput(wrappedDb as never, targetId, { addReaction }),
    );

    expect(result).toEqual({ recorded: false, reason: "not_found", reaction: "skipped" });
    expect(addReaction).toHaveBeenCalledTimes(0);
    expect(feedbackRows(db)).toHaveLength(0);
  });
});
