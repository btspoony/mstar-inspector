import { describe, expect, mock, test } from "bun:test";
import { Webhooks } from "@octokit/webhooks";
import {
  classifyEvent,
  classifyWebhook,
  DRAFT_PULL_REQUEST_REASON,
  NO_TARGET_REASON,
  parseInlineFeedbackInstruction,
  payloadMentionsALogin,
  PULL_REQUEST_ACTIONS,
  SELF_APP_BOT_PR_REASON,
  SELF_APP_SLUG_UNSYNCED_REASON,
  truncateFeedbackNote,
  verifySignature,
  type DeliveryIdentity,
  type ReviewTriggerContext,
  type WebhookOutcome,
} from "../../src/worker/webhooks";
import {
  FINDING_FEEDBACK_NOTE_MAX_CHARS,
  type FindingFeedbackSignal,
} from "../../src/store/finding-feedback";

const SECRET = ["s3cret", "webhook", "secret"].join("-");
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const COMMENT_ID = 987654321;
const APP_SLUG = "test-app";
const EVERY_PUSH: ReviewTriggerContext = { mode: "every_push", appSlug: APP_SLUG };

const workerdVerify = async (): Promise<boolean> => {
  throw new TypeError("Cannot read properties of null (reading 'map')");
};

function makeWebhooks(secret: string): Webhooks {
  return new Webhooks({ secret });
}

function makeLog() {
  const info = mock((_fields: unknown, _msg?: string) => {});
  const warn = mock((_fields: unknown, _msg?: string) => {});
  return { info, warn };
}

function pullRequestBody(action: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action,
    number: 42,
    installation: { id: 123 },
    pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "test-author" } },
    repository: { name: "test-repo", owner: { login: "test-owner" } },
    ...overrides,
  });
}

function issueCommentBody(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    action: "created",
    installation: { id: 123 },
    comment: { body: `@${APP_SLUG}[bot]`, id: COMMENT_ID },
    issue: {
      number: 42,
      user: { login: "test-author" },
      pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
    },
    repository: { name: "test-repo", owner: { login: "test-owner" } },
    sender: { type: "User", login: "test-author" },
    ...overrides,
  });
}

function classifyMention(body: string, trigger: ReviewTriggerContext = EVERY_PUSH) {
  return classifyEvent("issue_comment", issueCommentBody({ comment: { body } }), undefined, trigger);
}

describe("classifyWebhook — signature verification (fail-closed)", () => {
  test("valid signature on a whitelisted pull_request event yields a job", async () => {
    const body = pullRequestBody("opened");
    const signature = await makeWebhooks(SECRET).sign(body);
    const outcome = await classifyWebhook(SECRET, body, signature, "pull_request");
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect(outcome.payload).toEqual({
        installation_id: 123,
        owner: "test-owner",
        repo: "test-repo",
        pr_number: 42,
        head_sha: HEAD_SHA,
        action: "opened",
        triggered_by: "pull_request",
      });
    }
  });

  test("bad signature is rejected with 401", async () => {
    const body = pullRequestBody("opened");
    const outcome = await classifyWebhook(SECRET, body, "sha256=deadbeef", "pull_request");
    expect(outcome).toEqual({ kind: "reject", status: 401, reason: "signature verification failed" });
  });

  test("missing signature header is rejected with 401", async () => {
    const body = pullRequestBody("opened");
    const outcome = await classifyWebhook(SECRET, body, null, "pull_request");
    expect(outcome).toEqual({ kind: "reject", status: 401, reason: "missing X-Hub-Signature-256 header" });
  });

  test("signature signed with a different secret is rejected with 401", async () => {
    const body = pullRequestBody("opened");
    const signature = await makeWebhooks("other-secret").sign(body);
    const outcome = await classifyWebhook(SECRET, body, signature, "pull_request");
    expect(outcome).toEqual({ kind: "reject", status: 401, reason: "signature verification failed" });
  });

  test('"development" secret is rejected with 500 before any verification', async () => {
    const body = pullRequestBody("opened");
    const signature = await makeWebhooks("development").sign(body);
    const outcome = await classifyWebhook("development", body, signature, "pull_request");
    expect(outcome).toEqual({
      kind: "reject",
      status: 500,
      reason: "webhook secret is missing, empty, or the default 'development'",
    });
  });

  test("empty secret is rejected with 500", async () => {
    const body = pullRequestBody("opened");
    const outcome = await classifyWebhook("", body, "sha256=whatever", "pull_request");
    expect(outcome.kind).toBe("reject");
    if (outcome.kind === "reject") {
      expect(outcome.status).toBe(500);
    }
  });
});

describe("classifyWebhook — target resolution seam", () => {
  test("the resolver is consulted AFTER the signature verifies, with the delivery's identity", async () => {
    const body = pullRequestBody("opened");
    const signature = await makeWebhooks(SECRET).sign(body);
    const seen: DeliveryIdentity[] = [];
    const outcome = await classifyWebhook(
      SECRET,
      body,
      signature,
      "pull_request",
      undefined,
      undefined,
      async (delivery) => {
        seen.push(delivery);
        return EVERY_PUSH;
      },
    );

    expect(seen).toEqual([
      { installationId: 123, repository: { id: null, owner: "test-owner", name: "test-repo" } },
    ]);
    expect(outcome.kind).toBe("job");
  });

  test("a delivery that fails verification never reaches the resolver (no target from an unauthenticated body)", async () => {
    const body = pullRequestBody("opened");
    const resolver = mock(async () => EVERY_PUSH);
    const outcome = await classifyWebhook(
      SECRET,
      body,
      await makeWebhooks("other-secret").sign(body),
      "pull_request",
      undefined,
      undefined,
      resolver,
    );

    expect(outcome).toEqual({ kind: "reject", status: 401, reason: "signature verification failed" });
    expect(resolver).not.toHaveBeenCalled();
  });

  test("the resolver's mode is the one that gates classification", async () => {
    const body = pullRequestBody("synchronize");
    const signature = await makeWebhooks(SECRET).sign(body);
    const open = await classifyWebhook(SECRET, body, signature, "pull_request", undefined, undefined, async () => ({
      mode: "open",
      appSlug: APP_SLUG,
    }));
    const everyPush = await classifyWebhook(SECRET, body, signature, "pull_request", undefined, undefined, async () => EVERY_PUSH);

    expect(open.kind).toBe("ignore");
    expect(everyPush.kind).toBe("job");
  });

  test("no resolved target → the `ignore` carrying NO_TARGET_REASON, not a job and not a reject", async () => {
    const body = pullRequestBody("opened");
    const signature = await makeWebhooks(SECRET).sign(body);
    const outcome = await classifyWebhook(SECRET, body, signature, "pull_request", undefined, undefined, async () => null);

    expect(outcome).toEqual({ kind: "ignore", reason: NO_TARGET_REASON });
  });

  test("an installation delivery never consults the resolver (no review configuration to resolve)", async () => {
    const body = JSON.stringify({ action: "created", installation: { id: 123, account: { login: "acme" } } });
    const signature = await makeWebhooks(SECRET).sign(body);
    const resolver = mock(async () => null);
    const outcome = await classifyWebhook(SECRET, body, signature, "installation", undefined, undefined, resolver);

    expect(resolver).not.toHaveBeenCalled();
    expect(outcome.kind).toBe("installation");
  });
});

describe("classifyWebhook — reject paths log structured warnings (B6b)", () => {
  test("secret misconfig warns with reason=secret_misconfigured and no secret field", async () => {
    const log = makeLog();
    const outcome = await classifyWebhook("development", "{}", "sha256=deadbeef", "pull_request", log);
    expect(outcome.kind).toBe("reject");
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "pull_request", reason: "secret_misconfigured" });
    expect(msg).toContain("500");
    expect(Object.keys(fields as Record<string, unknown>)).not.toContain("secret");
    expect((fields as Record<string, unknown>).detail).toBe(
      "secret missing, empty, or the default 'development'",
    );
  });

  test("missing signature warns with reason=missing_signature", async () => {
    const log = makeLog();
    await classifyWebhook(SECRET, "{}", null, "pull_request", log);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "pull_request", reason: "missing_signature" });
    expect(msg).toContain("401");
  });

  test("bad signature warns with reason=signature_verification_failed", async () => {
    const log = makeLog();
    await classifyWebhook(SECRET, "{}", "sha256=deadbeef", "pull_request", log);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "pull_request", reason: "signature_verification_failed" });
    expect(msg).toContain("401");
  });

  test("a valid request logs no rejection warning", async () => {
    const log = makeLog();
    const body = pullRequestBody("opened");
    const signature = await makeWebhooks(SECRET).sign(body);
    await classifyWebhook(SECRET, body, signature, "pull_request", log);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("warn event labels (log hygiene 硬化项 3)", () => {
  test("absent event header → event falls back to the stage label (= reason)", async () => {
    const log = makeLog();
    await classifyWebhook(SECRET, "{}", null, null, log);
    const [fields] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "missing_signature", reason: "missing_signature" });
  });

  test("secret misconfig with absent event header → event = secret_misconfigured", async () => {
    const log = makeLog();
    await classifyWebhook("development", "{}", "sha256=deadbeef", null, log);
    const [fields] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "secret_misconfigured", reason: "secret_misconfigured" });
  });

  test("issue_comment actor reject carries the real event (issue_comment)", () => {
    const log = makeLog();
    classifyEvent(
      "issue_comment",
      issueCommentBody({ sender: { type: "User", login: "hacker-123" } }),
      log,
      EVERY_PUSH,
    );
    const [fields] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "issue_comment", reason: "actor_not_allowed" });
  });

  test("verifySignature throw warn: real event when threaded, stage label otherwise", async () => {
    const threaded = makeLog();
    await verifySignature(workerdVerify, "{}", "sha256=zz", threaded, "issue_comment");
    const [threadedFields] = threaded.warn.mock.calls[0] ?? [];
    expect(threadedFields).toMatchObject({
      event: "issue_comment",
      reason: "signature verification threw",
    });

    const fallback = makeLog();
    await verifySignature(workerdVerify, "{}", "sha256=zz", fallback);
    const [fallbackFields] = fallback.warn.mock.calls[0] ?? [];
    expect(fallbackFields).toMatchObject({
      event: "signature_verification_error",
      reason: "signature verification threw",
    });
  });
});

describe("classifyEvent — pull_request whitelist", () => {
  for (const action of PULL_REQUEST_ACTIONS) {
    test(`pull_request.${action} yields a job`, () => {
      const outcome = classifyEvent("pull_request", pullRequestBody(action));
      expect(outcome.kind).toBe("job");
      if (outcome.kind === "job") {
        expect(outcome.payload.action).toBe(action);
        expect(outcome.payload.triggered_by).toBe("pull_request");
        expect(outcome.payload.head_sha).toBe(HEAD_SHA);
      }
    });
  }

  test("pull_request.closed yields pr-closed (200, no job)", () => {
    const outcome = classifyEvent("pull_request", pullRequestBody("closed"));
    expect(outcome).toEqual({
      kind: "pr-closed",
      installationId: 123,
      owner: "test-owner",
      repo: "test-repo",
      prNumber: 42,
    });
  });

  test("malformed pull_request.closed with missing required fields is rejected with 400", () => {
    const outcome = classifyEvent("pull_request", pullRequestBody("closed", { installation: null }));
    expect(outcome).toEqual({ kind: "reject", status: 400, reason: "pull_request payload missing required fields" });
  });

  test("pull_request.labeled is ignored", () => {
    const outcome = classifyEvent("pull_request", pullRequestBody("labeled"));
    expect(outcome.kind).toBe("ignore");
  });

  test("pull_request opened by a non-bot login ending in 'bot' still yields a job", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("opened", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot" } },
      }),
    );
    expect(outcome.kind).toBe("job");
  });

  test("bot login suffix matching is case-insensitive", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("synchronize", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "GitHub-Actions[BOT]" } },
      }),
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });
  });

  test("bot-authored PR skip logs an info line naming the reason", () => {
    const log = makeLog();
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("opened", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot[bot]" } },
      }),
      log,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });
    expect(log.info).toHaveBeenCalledWith(
      { event: "pull_request", reason: "bot_author", detail: "author=dependabot[bot] pr=42" },
      "review skipped — PR author is not reviewable",
    );
  });

  test("pull_request without an author login is ignored rather than reviewed", () => {
    for (const user of [undefined, null, { login: "" }]) {
      const log = makeLog();
      const outcome = classifyEvent(
        "pull_request",
        pullRequestBody("opened", {
          pull_request: user === undefined ? { number: 42, head: { sha: HEAD_SHA } } : { number: 42, head: { sha: HEAD_SHA }, user },
        }),
        log,
      );
      expect(outcome).toEqual({ kind: "ignore", reason: "payload carried no PR author login" });
      expect(log.info).toHaveBeenCalledWith(
        { event: "pull_request", reason: "missing_author", detail: "author=null pr=42" },
        expect.any(String),
      );
    }
  });

  test("pull_request with missing required fields is rejected with 400", () => {
    const outcome = classifyEvent("pull_request", pullRequestBody("opened", { installation: null }));
    expect(outcome).toEqual({ kind: "reject", status: 400, reason: "pull_request payload missing required fields" });
  });
});

describe("classifyEvent — review trigger mode matrix (spec §2.1, exhaustive)", () => {
  const MODES = ["open", "every_push", "manual"] as const;
  const MATRIX: Record<(typeof MODES)[number], Record<string, boolean>> = {
    open: { opened: true, synchronize: false, reopened: false, ready_for_review: true },
    every_push: { opened: true, synchronize: true, reopened: true, ready_for_review: true },
    manual: { opened: false, synchronize: false, reopened: false, ready_for_review: false },
  };

  for (const mode of MODES) {
    for (const action of PULL_REQUEST_ACTIONS) {
      test(`${mode} × pull_request.${action} → ${MATRIX[mode][action] ? "job" : "ignore"}`, () => {
        const outcome = classifyEvent("pull_request", pullRequestBody(action), undefined, {
          mode,
          appSlug: APP_SLUG,
        });
        if (MATRIX[mode][action]) {
          expect(outcome.kind).toBe("job");
          if (outcome.kind === "job") {
            expect(outcome.payload.action).toBe(action);
            expect(outcome.payload.triggered_by).toBe("pull_request");
            expect(outcome.payload.head_sha).toBe(HEAD_SHA);
          }
        } else {
          expect(outcome).toEqual({
            kind: "ignore",
            reason: `pull_request action ${action} does not auto-trigger in ${mode} mode`,
          });
        }
      });
    }
  }

  test("pull_request.closed by a [bot] author still yields pr-closed (closed runs before the author guard)", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("closed", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot[bot]" } },
      }),
    );
    expect(outcome).toEqual({
      kind: "pr-closed",
      installationId: 123,
      owner: "test-owner",
      repo: "test-repo",
      prNumber: 42,
    });
  });

  test("malformed payload by a [bot] author still rejects 400 (reject outranks the bot guard)", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("opened", {
        installation: null,
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot[bot]" } },
      }),
    );
    expect(outcome).toEqual({ kind: "reject", status: 400, reason: "pull_request payload missing required fields" });
  });

  for (const mode of MODES) {
    for (const action of PULL_REQUEST_ACTIONS) {
      test(`${mode} × pull_request.${action} by a [bot] author → ignore`, () => {
        const outcome = classifyEvent(
          "pull_request",
          pullRequestBody(action, {
            pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot[bot]" } },
          }),
          undefined,
          { mode, appSlug: APP_SLUG },
        );
        expect(outcome).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });
      });
    }
  }

  for (const mode of MODES) {
    test(`${mode} × pull_request.closed → pr-closed, not a mode reason`, () => {
      const outcome = classifyEvent("pull_request", pullRequestBody("closed"), undefined, {
        mode,
        appSlug: APP_SLUG,
      });
      expect(outcome).toEqual({
        kind: "pr-closed",
        installationId: 123,
        owner: "test-owner",
        repo: "test-repo",
        prNumber: 42,
      });
    });
    test(`${mode} × malformed payload still rejects 400 (reject set is mode-invariant)`, () => {
      const outcome = classifyEvent("pull_request", pullRequestBody("opened", { installation: null }), undefined, {
        mode,
        appSlug: APP_SLUG,
      });
      expect(outcome).toEqual({ kind: "reject", status: 400, reason: "pull_request payload missing required fields" });
    });
  }

  for (const mode of MODES) {
    test(`${mode} × issue_comment.created with a bot mention → job`, () => {
      const outcome = classifyMention(`@${APP_SLUG}[bot]`, { mode, appSlug: APP_SLUG });
      expect(outcome.kind).toBe("job");
    });
    test(`${mode} × issue_comment.created without a mention → ignore`, () => {
      const outcome = classifyMention("looks good to me", { mode, appSlug: APP_SLUG });
      expect(outcome).toEqual({ kind: "ignore", reason: "comment body does not mention the App bot" });
    });
  }
});

describe("classifyEvent — draft pull request gate (migration 0070)", () => {
  function draftBody(action: string, draft?: unknown, overrides: Record<string, unknown> = {}): string {
    const pr: Record<string, unknown> = { number: 42, head: { sha: HEAD_SHA }, user: { login: "test-author" } };
    if (draft !== undefined) pr.draft = draft;
    return pullRequestBody(action, { pull_request: pr, ...overrides });
  }

  const triggerOf = (mode: ReviewTriggerContext["mode"], switchOn: boolean): ReviewTriggerContext => ({
    mode,
    appSlug: APP_SLUG,
    reviewDrafts: switchOn,
  });

  for (const switchOn of [true, false]) {
    for (const action of ["opened", "synchronize", "reopened"] as const) {
      test(`draft × ${action} × reviewDrafts=${switchOn} → ${switchOn ? "job" : "ignore"}`, () => {
        const outcome = classifyEvent("pull_request", draftBody(action, true), undefined, triggerOf("every_push", switchOn));
        if (switchOn) {
          expect(outcome.kind).toBe("job");
        } else {
          expect(outcome).toEqual({ kind: "ignore", reason: DRAFT_PULL_REQUEST_REASON });
        }
      });
    }
  }

  for (const switchOn of [true, false]) {
    for (const mode of ["open", "every_push", "manual"] as const) {
      const admitted = mode !== "manual";
      test(`draft × ready_for_review × reviewDrafts=${switchOn} × ${mode} → ${admitted ? "job" : "mode ignore"}`, () => {
        const outcome = classifyEvent("pull_request", draftBody("ready_for_review", true), undefined, triggerOf(mode, switchOn));
        if (admitted) {
          expect(outcome.kind).toBe("job");
          if (outcome.kind === "job") expect(outcome.payload.action).toBe("ready_for_review");
        } else {
          expect(outcome).toEqual({
            kind: "ignore",
            reason: "pull_request action ready_for_review does not auto-trigger in manual mode",
          });
        }
      });
    }
  }

  for (const switchOn of [true, false]) {
    for (const draft of [undefined, false]) {
      test(`draft=${String(draft)} with reviewDrafts=${switchOn} still yields a job`, () => {
        const outcome = classifyEvent(
          "pull_request",
          draftBody("synchronize", draft),
          undefined,
          triggerOf("every_push", switchOn),
        );
        expect(outcome.kind).toBe("job");
      });
    }
  }

  test("a non-boolean draft keeps the existing 400 validation result", () => {
    for (const draft of ["true", 1, {}, null]) {
      const outcome = classifyEvent("pull_request", draftBody("opened", draft), undefined, triggerOf("every_push", false));
      expect(outcome).toEqual({ kind: "reject", status: 400, reason: "pull_request payload failed validation" });
    }
  });

  test("a draft by a [bot] author keeps the bot reason (author gate runs first)", () => {
    const outcome = classifyEvent(
      "pull_request",
      draftBody("synchronize", true, {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot[bot]" }, draft: true },
      }),
      undefined,
      triggerOf("every_push", false),
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });
  });

  test("a draft with no author login keeps the missing-author reason", () => {
    const outcome = classifyEvent(
      "pull_request",
      draftBody("opened", true, { pull_request: { number: 42, head: { sha: HEAD_SHA }, draft: true } }),
      undefined,
      triggerOf("every_push", false),
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "payload carried no PR author login" });
  });

  test("a draft with missing identity still rejects 400 (reject outranks the draft gate)", () => {
    const outcome = classifyEvent(
      "pull_request",
      draftBody("synchronize", true, { installation: null }),
      undefined,
      triggerOf("every_push", false),
    );
    expect(outcome).toEqual({ kind: "reject", status: 400, reason: "pull_request payload missing required fields" });
  });

  test("an absent reviewDrafts keeps today's behaviour (a draft is reviewed)", () => {
    const outcome = classifyEvent("pull_request", draftBody("synchronize", true), undefined, {
      mode: "every_push",
      appSlug: APP_SLUG,
    });
    expect(outcome.kind).toBe("job");
  });
});

describe("classifyEvent — every_push default reproduces current classification (diff-to-current pin)", () => {
  test("an omitted trigger context and an explicit every_push context classify identically", () => {
    for (const action of PULL_REQUEST_ACTIONS) {
      const omitted = classifyEvent("pull_request", pullRequestBody(action));
      const explicit = classifyEvent("pull_request", pullRequestBody(action), undefined, {
        mode: "every_push",
        appSlug: "",
      });
      expect(explicit).toEqual(omitted);
      expect(omitted.kind).toBe("job");
    }
  });

  test("every_push payload is the exact pre-policy payload shape for all three actions", () => {
    for (const action of PULL_REQUEST_ACTIONS) {
      const outcome = classifyEvent("pull_request", pullRequestBody(action), undefined, {
        mode: "every_push",
        appSlug: APP_SLUG,
      });
      expect(outcome).toEqual({
        kind: "job",
        installationAccount: "test-owner",
        accountAuthoritative: false,
        payload: {
          installation_id: 123,
          owner: "test-owner",
          repo: "test-repo",
          pr_number: 42,
          head_sha: HEAD_SHA,
          action,
          triggered_by: "pull_request",
        },
      });
    }
  });
});

describe("classifyEvent — head_at (the commit's ordering stamp)", () => {
  test("a synchronize delivery with a valid updated_at carries it normalized", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("synchronize", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "test-author" }, updated_at: "2026-03-01T10:00:00Z" },
      }),
    );
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect(outcome.payload.head_at).toBe("2026-03-01T10:00:00.000Z");
    }
  });

  test("a numeric offset is rewritten to UTC, so the text sorts as time does", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("synchronize", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "test-author" }, updated_at: "2026-03-01T12:00:00+02:00" },
      }),
    );
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect(outcome.payload.head_at).toBe("2026-03-01T10:00:00.000Z");
    }
  });

  test("a junk updated_at omits head_at instead of degrading to a clock", () => {
    const outcome = classifyEvent(
      "pull_request",
      pullRequestBody("synchronize", {
        pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "test-author" }, updated_at: "not-a-timestamp" },
      }),
    );
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect("head_at" in outcome.payload).toBe(false);
    }
  });

  test("an absent updated_at omits head_at", () => {
    const outcome = classifyEvent("pull_request", pullRequestBody("opened"));
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect("head_at" in outcome.payload).toBe(false);
    }
  });

  test("an issue_comment job carries no head_at (no commit involved)", () => {
    const outcome = classifyEvent("issue_comment", issueCommentBody(), undefined, EVERY_PUSH);
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect("head_at" in outcome.payload).toBe(false);
    }
  });
});

describe("classifyEvent — issue_comment bot mention (spec §3)", () => {
  test("issue_comment.created with a bot mention on a PR by the author yields a job with null head_sha", () => {
    const outcome = classifyEvent("issue_comment", issueCommentBody(), undefined, EVERY_PUSH);
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect(outcome.installationAccount).toBe("test-owner");
      expect(outcome.payload).toEqual({
        installation_id: 123,
        owner: "test-owner",
        repo: "test-repo",
        pr_number: 42,
        head_sha: null,
        comment_id: COMMENT_ID,
        action: "created",
        triggered_by: "issue_comment",
      });
    }
  });

  test("a comment payload without an id omits comment_id (fail-safe enqueue)", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ comment: { body: `@${APP_SLUG}[bot]` } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect("comment_id" in outcome.payload).toBe(false);
    }
  });

  test("a body without a mention is ignored", () => {
    const outcome = classifyMention("please review this when you can");
    expect(outcome).toEqual({ kind: "ignore", reason: "comment body does not mention the App bot" });
  });

  test("an omitted trigger context (empty slug) never matches a full mention", () => {
    const outcome = classifyEvent("issue_comment", issueCommentBody({ comment: { body: `@${APP_SLUG}` } }));
    expect(outcome).toEqual({ kind: "ignore", reason: "comment body does not mention the App bot" });
  });

  test("comment on a non-PR issue is ignored", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ issue: { number: 7 } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "comment is not on a pull request thread" });
  });

  test("comment on a PR opened by a [bot] account is ignored even for an authorized actor", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({
        issue: {
          number: 42,
          user: { login: "dependabot[bot]" },
          pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
        },
        sender: { type: "User", login: "test-owner" },
      }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });
  });

  test("comment on a PR with no author login is ignored, matching the pull_request face", () => {
    for (const issue of [
      { number: 42, pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" } },
      { number: 42, user: null, pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" } },
      { number: 42, user: {}, pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" } },
      { number: 42, user: { login: "" }, pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" } },
    ]) {
      const log = makeLog();
      const outcome = classifyEvent(
        "issue_comment",
        issueCommentBody({ issue, sender: { type: "User", login: "test-owner" } }),
        log,
        EVERY_PUSH,
      );
      expect(outcome).toEqual({ kind: "ignore", reason: "payload carried no PR author login" });
      expect(log.info).toHaveBeenCalledWith(
        { event: "issue_comment", reason: "missing_author", detail: "author=null pr=42" },
        expect.any(String),
      );
    }
  });

  test("human-authored comment with a missing required field still rejects 400", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ installation: null }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({
      kind: "reject",
      status: 400,
      reason: "issue_comment payload missing required fields",
    });
  });

  test("malformed bot-authored comment still rejects 400 (reject outranks the author guard)", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({
        installation: null,
        issue: {
          number: 42,
          user: { login: "dependabot[bot]" },
          pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
        },
        sender: { type: "User", login: "test-owner" },
      }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({
      kind: "reject",
      status: 400,
      reason: "issue_comment payload missing required fields",
    });
  });

  test("bot-authored PR outranks the actor allowlist, so no actor_not_allowed warn fires", () => {
    const log = makeLog();
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({
        issue: {
          number: 42,
          user: { login: "dependabot[bot]" },
          pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
        },
        sender: { type: "User", login: "hacker-123" },
      }),
      log,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      { event: "issue_comment", reason: "bot_author", detail: "author=dependabot[bot] pr=42" },
      expect.any(String),
    );
  });

  test("human-accounted bot login without the [bot] suffix still triggers on the comment face", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({
        issue: {
          number: 42,
          user: { login: "renovate" },
          pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
        },
        sender: { type: "User", login: "renovate" },
      }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome.kind).toBe("job");
  });

  test("a plain issue with no mention reports the not-a-PR reason, not the mention miss", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ comment: { body: "looks good to me" }, issue: { number: 7 } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "comment is not on a pull request thread" });
  });

  test("comment sent by a bot is ignored (self-comment loop guard)", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ sender: { type: "Bot", login: "mstar-inspector[bot]" } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "comment sent by a bot (self-comment loop guard)" });
  });

  test("issue_comment.edited is ignored", () => {
    const outcome = classifyEvent("issue_comment", issueCommentBody({ action: "edited" }), undefined, EVERY_PUSH);
    expect(outcome).toEqual({ kind: "ignore", reason: "issue_comment action edited is not whitelisted" });
  });
});

describe("classifyEvent — bot mention grammar (spec §3 standalone token)", () => {
  test("canonical @slug[bot] form matches", () => {
    expect(classifyMention(`@${APP_SLUG}[bot]`).kind).toBe("job");
  });

  test("bare-slug form matches", () => {
    expect(classifyMention(`@${APP_SLUG}`).kind).toBe("job");
  });

  test("matching is ASCII case-insensitive against the slug", () => {
    expect(classifyMention("@TEST-APP").kind).toBe("job");
    expect(classifyMention("@Test-App[bot]").kind).toBe("job");
  });

  test("trailing punctuation does not break the match", () => {
    expect(classifyMention(`@${APP_SLUG},`).kind).toBe("job");
    expect(classifyMention(`@${APP_SLUG}.`).kind).toBe("job");
    expect(classifyMention(`@${APP_SLUG}?`).kind).toBe("job");
  });

  test("match at body start, middle, and end (any position)", () => {
    expect(classifyMention(`@${APP_SLUG} can you take another pass?`).kind).toBe("job");
    expect(classifyMention(`hey @${APP_SLUG} can you take another pass?`).kind).toBe("job");
    expect(classifyMention(`can you take another pass @${APP_SLUG}`).kind).toBe("job");
  });

  test("a mention on its own line inside a multi-line body matches", () => {
    expect(classifyMention(`some context\n@${APP_SLUG}\nmore context`).kind).toBe("job");
  });

  test("trailing hyphen continuation rejects @slug-other (hyphens continue a login)", () => {
    expect(classifyMention(`@${APP_SLUG}-other`)).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
  });

  test("trailing continuation rejects @slugbot", () => {
    expect(classifyMention(`@${APP_SLUG}bot`)).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
  });

  test("trailing digit continuation rejects @slug2", () => {
    expect(classifyMention(`@${APP_SLUG}2`)).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
  });

  test("leading boundary rejects the email-shaped name@slug.host", () => {
    expect(classifyMention(`contact me at name@${APP_SLUG}.host`)).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
  });

  test("a body whose every occurrence is continuation-blocked does not match", () => {
    expect(classifyMention(`@${APP_SLUG}-other and @${APP_SLUG}bot`)).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
  });

  test("a continuation-blocked occurrence still allows a later standalone one", () => {
    expect(classifyMention(`@${APP_SLUG}bot is a different app, but @${APP_SLUG} is ours`).kind).toBe("job");
  });

  test("multi-App isolation: a sibling App's mention never triggers this App", () => {
    expect(classifyMention("@other-app[bot]")).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
    expect(classifyMention(`@${APP_SLUG}[bot]`, { mode: "every_push", appSlug: "other-app" })).toEqual({
      kind: "ignore",
      reason: "comment body does not mention the App bot",
    });
    expect(classifyMention("@other-app[bot]", { mode: "every_push", appSlug: "other-app" }).kind).toBe("job");
  });
});

describe("classifyEvent — bot mention grammar: ASCII-restricted folding (QC F-001/S-1)", () => {
  const K_SLUG: ReviewTriggerContext = { mode: "every_push", appSlug: "k-app" };
  const I_SLUG: ReviewTriggerContext = { mode: "every_push", appSlug: "bot-i" };
  const NOT_A_MENTION = {
    kind: "ignore",
    reason: "comment body does not mention the App bot",
  } as const;

  test("plain-ASCII control: the same k/i slug shapes match as before (behavior unchanged)", () => {
    expect(classifyMention("@k-app", K_SLUG).kind).toBe("job");
    expect(classifyMention("@K-App", K_SLUG).kind).toBe("job");
    expect(classifyMention("@bot-i", I_SLUG).kind).toBe("job");
    expect(classifyMention("@Bot-I", I_SLUG).kind).toBe("job");
  });

  test("U+212A KELVIN SIGN never folds into a k of the slug (no phantom mention)", () => {
    expect(classifyMention("@\u212A-app", K_SLUG)).toEqual(NOT_A_MENTION);
    expect(classifyMention("@k\u212A-app", K_SLUG)).toEqual(NOT_A_MENTION);
  });

  test("U+0130 never folds into the trailing i of an i-ending slug (no boundary-opening match)", () => {
    expect(classifyMention("@bot-\u0130", I_SLUG)).toEqual(NOT_A_MENTION);
    expect(classifyMention("@bot-\u0130x", I_SLUG)).toEqual(NOT_A_MENTION);
  });

  test("a non-ASCII character before `@` is not a login continuation: a literal mention still matches", () => {
    expect(classifyMention("\u0130@bot-i please", I_SLUG).kind).toBe("job");
    expect(classifyMention("\u212A@k-app please", K_SLUG).kind).toBe("job");
  });
});

describe("payloadMentionsALogin — the unsynced-App diagnostic (standalone login-run scan, not target-slug-relative)", () => {
  const commentPayload = (body: string): string => issueCommentBody({ comment: { body } });

  test("a standalone login mention is found (the diagnostic's whole purpose)", () => {
    expect(payloadMentionsALogin(commentPayload("@acme[bot] please re-review"))).toBe(true);
    expect(payloadMentionsALogin(commentPayload("hey @acme can you look?"))).toBe(true);
    expect(payloadMentionsALogin(commentPayload("context\n@acme"))).toBe(true);
  });

  test("any standalone login run matches — no target slug exists to compare against", () => {
    expect(payloadMentionsALogin(commentPayload("ping @acme-other maybe"))).toBe(true);
    expect(payloadMentionsALogin(commentPayload("ping @acmebot maybe"))).toBe(true);
    expect(payloadMentionsALogin(commentPayload("no mention at all"))).toBe(false);
    expect(payloadMentionsALogin(commentPayload("mail me at name@acme.host"))).toBe(false);
    expect(payloadMentionsALogin(commentPayload("mail me at a@b"))).toBe(false);
    expect(payloadMentionsALogin(commentPayload("@acme-"))).toBe(true);
    expect(payloadMentionsALogin(commentPayload("@ hi"))).toBe(false);
    expect(payloadMentionsALogin(commentPayload("@"))).toBe(false);
  });

  test("an email-shaped occurrence does not hide a later standalone one", () => {
    expect(payloadMentionsALogin(commentPayload("name@acmebot.host is mail, but @acme is ours"))).toBe(true);
  });

  test("a body that is not an issue_comment payload is false", () => {
    expect(payloadMentionsALogin("{not json")).toBe(false);
    expect(payloadMentionsALogin(JSON.stringify({ action: "created" }))).toBe(false);
  });

  const atDense = (tail: string): string => `${"mail name@host.example ".repeat(10_000)}${tail}`;

  test("200 KB `@`-dense body with no standalone login run is false", () => {
    const body = atDense("");
    expect(body.length).toBeGreaterThan(200_000);
    expect(payloadMentionsALogin(commentPayload(body))).toBe(false);
  });

  test("200 KB `@`-dense body with a standalone mention at the END is true", () => {
    const body = atDense("@acme[bot]");
    expect(body.length).toBeGreaterThan(200_000);
    expect(payloadMentionsALogin(commentPayload(body))).toBe(true);
  });
});

describe("classifyEvent — bot mention actor allowlist (B5)", () => {
  test("the PR author is allowed", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ sender: { type: "User", login: "test-author" } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome.kind).toBe("job");
  });

  test("the repository owner is allowed", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ sender: { type: "User", login: "test-owner" } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome.kind).toBe("job");
  });

  test("a random commenter is ignored with a structured actor_not_allowed warning", () => {
    const log = makeLog();
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ sender: { type: "User", login: "hacker-123" } }),
      log,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "comment actor is not the PR author or repo owner" });
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.warn.mock.calls[0] ?? [];
    expect(fields).toMatchObject({ event: "issue_comment", reason: "actor_not_allowed" });
    expect(msg).toContain("not the PR author or repo owner");
  });

  test("a missing sender login is ignored (fail closed)", () => {
    const outcome = classifyEvent(
      "issue_comment",
      issueCommentBody({ sender: { type: "User" } }),
      undefined,
      EVERY_PUSH,
    );
    expect(outcome).toEqual({ kind: "ignore", reason: "comment actor is not the PR author or repo owner" });
  });
});

describe("classifyEvent — everything else", () => {
  test("non-whitelisted event (ping) is ignored", () => {
    const outcome = classifyEvent("ping", "{}");
    expect(outcome).toEqual({ kind: "ignore", reason: "event ping is not whitelisted" });
  });

  test("missing X-GitHub-Event header is ignored", () => {
    const outcome = classifyEvent(null, "{}");
    expect(outcome).toEqual({ kind: "ignore", reason: "missing X-GitHub-Event header" });
  });

  test("invalid JSON body is rejected with 400", () => {
    const outcome = classifyEvent("pull_request", "{not json");
    expect(outcome).toEqual({ kind: "reject", status: 400, reason: "invalid JSON body" });
  });
});

describe("classifyEvent — installation event (account authority + rejects)", () => {
  test("installation payload invalid JSON → 400 invalid JSON body", () => {
    expect(classifyEvent("installation", "{not json")).toEqual({
      kind: "reject",
      status: 400,
      reason: "invalid JSON body",
    });
  });

  test("installation payload missing action → 400 failed validation", () => {
    expect(classifyEvent("installation", JSON.stringify({ installation: { id: 5 } }))).toEqual({
      kind: "reject",
      status: 400,
      reason: "installation payload failed validation",
    });
  });

  test("installation payload with a non-string account.login → 400 failed validation", () => {
    const body = JSON.stringify({ action: "created", installation: { id: 5, account: { login: 42 } } });
    expect(classifyEvent("installation", body)).toEqual({
      kind: "reject",
      status: 400,
      reason: "installation payload failed validation",
    });
  });

  test("job classifiers take installation.account.login over the repository owner, and fall back to it", () => {
    const withAccount = classifyEvent(
      "pull_request",
      pullRequestBody("opened", { installation: { id: 123, account: { login: "octo-org" } } }),
    );
    expect(withAccount).toMatchObject({
      kind: "job",
      installationAccount: "octo-org",
      accountAuthoritative: false,
    });
    const withoutAccount = classifyEvent("pull_request", pullRequestBody("opened"));
    expect(withoutAccount).toMatchObject({
      kind: "job",
      installationAccount: "test-owner",
      accountAuthoritative: false,
    });
    const comment = classifyEvent(
      "issue_comment",
      issueCommentBody({ installation: { id: 123, account: { login: "octo-org" } } }),
      undefined,
      EVERY_PUSH,
    );
    expect(comment).toMatchObject({
      kind: "job",
      installationAccount: "octo-org",
      accountAuthoritative: false,
    });
  });

  test("an empty-string account.login is rejected at the boundary on both faces", () => {
    expect(
      classifyEvent("installation", JSON.stringify({ action: "created", installation: { id: 5, account: { login: "" } } })),
    ).toEqual({ kind: "reject", status: 400, reason: "installation payload failed validation" });
    expect(
      classifyEvent(
        "pull_request",
        pullRequestBody("opened", { installation: { id: 123, account: { login: "" } } }),
      ),
    ).toEqual({ kind: "reject", status: 400, reason: "pull_request payload failed validation" });
  });

  test("an installation event is authoritative; a bare one carries a null login", () => {
    const full = classifyEvent(
      "installation",
      JSON.stringify({ action: "created", installation: { id: 5, account: { login: "octo-org" } } }),
    );
    expect(full).toEqual({
      kind: "installation",
      installationId: 5,
      accountLogin: "octo-org",
      accountAuthoritative: true,
    });
    expect(
      classifyEvent("installation", JSON.stringify({ action: "created", installation: { id: 5 } })),
    ).toEqual({ kind: "installation", installationId: 5, accountLogin: null, accountAuthoritative: true });
  });
});


function checkRunBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: "rerequested",
    installation: { id: 123 },
    repository: { name: "test-repo", owner: { login: "test-owner" }, id: 555 },
    check_run: {
      id: 4242,
      head_sha: HEAD_SHA,
      app: { id: 9001 },
      pull_requests: [{ number: 42 }],
    },
    ...overrides,
  });
}

const APP_TRIGGER: ReviewTriggerContext = { mode: "every_push", appSlug: APP_SLUG, githubAppId: 9001 };

describe("classifyEvent — check_run.rerequested", () => {
  test("a rerequested run this App created yields check_rerun with the payload's advisory identity", () => {
    const outcome = classifyEvent("check_run", checkRunBody(), undefined, APP_TRIGGER);
    expect(outcome).toEqual({
      kind: "check_rerun",
      checkRunId: 4242,
      installationId: 123,
      owner: "test-owner",
      repo: "test-repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      installationAccount: "test-owner",
      accountAuthoritative: false,
    });
  });

  test("an empty pull_requests list (fork PR) leaves prNumber null for the route's lookup", () => {
    const body = checkRunBody({ check_run: { id: 4242, head_sha: HEAD_SHA, app: { id: 9001 }, pull_requests: [] } });
    const outcome = classifyEvent("check_run", body, undefined, APP_TRIGGER);
    expect(outcome.kind).toBe("check_rerun");
    if (outcome.kind === "check_rerun") {
      expect(outcome.prNumber).toBeNull();
    }
  });

  test.each(["created", "completed", "requested_action"])("check_run.%s is ignored", (action) => {
    const outcome = classifyEvent("check_run", checkRunBody({ action }), undefined, APP_TRIGGER);
    expect(outcome).toEqual({ kind: "ignore", reason: `check_run action ${action} is not whitelisted` });
  });

  test("a run created by another App is ignored — never resolved", () => {
    const body = checkRunBody({ check_run: { id: 4242, head_sha: HEAD_SHA, app: { id: 7777 }, pull_requests: [{ number: 42 }] } });
    const outcome = classifyEvent("check_run", body, undefined, APP_TRIGGER);
    expect(outcome).toEqual({ kind: "ignore", reason: "check run was not created by this App" });
  });

  test("a missing check_run.app still classifies — the route's review_checks lookup is the ownership proof", () => {
    const body = checkRunBody({ check_run: { id: 4242, head_sha: HEAD_SHA, pull_requests: [{ number: 42 }] } });
    const outcome = classifyEvent("check_run", body, undefined, APP_TRIGGER);
    expect(outcome.kind).toBe("check_rerun");
  });

  test.each([
    ["installation", { installation: null }],
    ["repository", { repository: null }],
    ["check_run", { check_run: { id: 4242, app: { id: 9001 } } }],
  ])("a rerequested payload missing %s is rejected 400", (_what, overrides) => {
    const outcome = classifyEvent("check_run", checkRunBody(overrides as Record<string, unknown>), undefined, APP_TRIGGER);
    expect(outcome).toEqual({ kind: "reject", status: 400, reason: "check_run payload missing required fields" });
  });

  test("malformed check_run JSON is rejected 400", () => {
    expect(classifyEvent("check_run", "{not json")).toEqual({ kind: "reject", status: 400, reason: "invalid JSON body" });
  });
});

describe("classifyEvent — workspace bot-PR policy matrix & anti-loop invariants", () => {
  const botPrBody = (authorLogin: string, overrides: Record<string, unknown> = {}) =>
    pullRequestBody("opened", {
      pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: authorLogin } },
      ...overrides,
    });

  const botPrCommentBody = (
    authorLogin: string,
    sender: { type: string; login: string } = { type: "User", login: "test-owner" },
  ) =>
    issueCommentBody({
      issue: {
        number: 42,
        user: { login: authorLogin },
        pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
      },
      sender,
    });

  test("mode matrix × pull_request and human issue_comment", () => {
    const cases: Array<{
      label: string;
      policy: ReviewTriggerContext["botPrPolicy"];
      author: string;
      expectAllowed: boolean;
    }> = [
      { label: "ignore rejects dependabot", policy: { mode: "ignore", allowlist: ["dependabot"] }, author: "dependabot[bot]", expectAllowed: false },
      { label: "allow_list admits case-insensitive login without [bot]", policy: { mode: "allow_list", allowlist: ["dependabot"] }, author: "Dependabot[bot]", expectAllowed: true },
      { label: "allow_list admits entry stored with [bot]", policy: { mode: "allow_list", allowlist: ["renovate[bot]"] }, author: "renovate[bot]", expectAllowed: true },
      { label: "allow_list rejects unlisted bot", policy: { mode: "allow_list", allowlist: ["dependabot"] }, author: "renovate[bot]", expectAllowed: false },
      { label: "all admits any other bot", policy: { mode: "all", allowlist: [] }, author: "renovate[bot]", expectAllowed: true },
      { label: "omitted policy defaults to ignore", policy: undefined, author: "dependabot[bot]", expectAllowed: false },
    ];

    for (const c of cases) {
      const trigger: ReviewTriggerContext = {
        mode: "every_push",
        appSlug: APP_SLUG,
        ...(c.policy ? { botPrPolicy: c.policy } : {}),
      };
      const prOutcome = classifyEvent("pull_request", botPrBody(c.author), undefined, trigger);
      const commentOutcome = classifyEvent("issue_comment", botPrCommentBody(c.author), undefined, trigger);
      if (c.expectAllowed) {
        expect(prOutcome.kind, `${c.label} (pull_request)`).toBe("job");
        expect(commentOutcome.kind, `${c.label} (issue_comment)`).toBe("job");
      } else {
        expect(prOutcome, `${c.label} (pull_request)`).toEqual({
          kind: "ignore",
          reason: "PR authored by a bot account",
        });
        expect(commentOutcome, `${c.label} (issue_comment)`).toEqual({
          kind: "ignore",
          reason: "PR authored by a bot account",
        });
      }
    }
  });

  test("hard anti-loop: sender.type === 'Bot' on issue_comment stays ignored under all modes", () => {
    const cases: Array<{
      policy: NonNullable<ReviewTriggerContext["botPrPolicy"]>;
      author: string;
    }> = [
      // Under ignore mode, use a human PR author so the comment reaches sender.type === 'Bot'.
      { policy: { mode: "ignore", allowlist: [] }, author: "test-author" },
      { policy: { mode: "allow_list", allowlist: ["dependabot"] }, author: "dependabot[bot]" },
      { policy: { mode: "all", allowlist: [] }, author: "dependabot[bot]" },
    ];
    for (const { policy: botPrPolicy, author } of cases) {
      const outcome = classifyEvent(
        "issue_comment",
        botPrCommentBody(author, { type: "Bot", login: "dependabot[bot]" }),
        undefined,
        { mode: "every_push", appSlug: APP_SLUG, botPrPolicy },
      );
      expect(outcome, `${botPrPolicy.mode} (${author})`).toEqual({
        kind: "ignore",
        reason: "comment sent by a bot (self-comment loop guard)",
      });
    }
  });

  test("hard anti-loop: Inspector's own app bot login stays ignored on both events under allow_list and all", () => {
    const policies: NonNullable<ReviewTriggerContext["botPrPolicy"]>[] = [
      { mode: "allow_list", allowlist: [APP_SLUG] },
      { mode: "all", allowlist: [] },
    ];
    for (const botPrPolicy of policies) {
      const logPr = makeLog();
      const prOutcome = classifyEvent(
        "pull_request",
        botPrBody(`${APP_SLUG.toUpperCase()}[bot]`),
        logPr,
        { mode: "every_push", appSlug: APP_SLUG, botPrPolicy },
      );
      expect(prOutcome, `${botPrPolicy.mode} pull_request`).toEqual({
        kind: "ignore",
        reason: SELF_APP_BOT_PR_REASON,
      });
      expect(logPr.info).toHaveBeenCalledWith(
        {
          event: "pull_request",
          reason: "self_app_bot_author",
          detail: `author=${APP_SLUG.toUpperCase()}[bot] pr=42`,
        },
        expect.any(String),
      );

      const commentOutcome = classifyEvent(
        "issue_comment",
        botPrCommentBody(`${APP_SLUG}[BOT]`),
        undefined,
        { mode: "every_push", appSlug: APP_SLUG, botPrPolicy },
      );
      expect(commentOutcome, `${botPrPolicy.mode} issue_comment`).toEqual({
        kind: "ignore",
        reason: SELF_APP_BOT_PR_REASON,
      });
    }
  });

  test("hard anti-loop: missing/empty PR author stays ignored under all modes", () => {
    const policies: NonNullable<ReviewTriggerContext["botPrPolicy"]>[] = [
      { mode: "ignore", allowlist: [] },
      { mode: "allow_list", allowlist: ["dependabot"] },
      { mode: "all", allowlist: [] },
    ];
    for (const botPrPolicy of policies) {
      const prOutcome = classifyEvent(
        "pull_request",
        pullRequestBody("opened", {
          pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "" } },
        }),
        undefined,
        { mode: "every_push", appSlug: APP_SLUG, botPrPolicy },
      );
      expect(prOutcome, `${botPrPolicy.mode} pull_request`).toEqual({
        kind: "ignore",
        reason: "payload carried no PR author login",
      });

      const commentOutcome = classifyEvent(
        "issue_comment",
        issueCommentBody({
          issue: {
            number: 42,
            user: null,
            pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/42" },
          },
          sender: { type: "User", login: "test-owner" },
        }),
        undefined,
        { mode: "every_push", appSlug: APP_SLUG, botPrPolicy },
      );
      expect(commentOutcome, `${botPrPolicy.mode} issue_comment`).toEqual({
        kind: "ignore",
        reason: "payload carried no PR author login",
      });
    }
  });

  test("hard anti-loop: unsynced/empty appSlug fails closed under allow_list and all, keeps BOT_PR_REASON under ignore", () => {
    for (const appSlug of ["", "   "]) {
      for (const botPrPolicy of [
        { mode: "allow_list" as const, allowlist: ["dependabot"] },
        { mode: "all" as const, allowlist: [] },
      ]) {
        const logPr = makeLog();
        expect(
          classifyEvent("pull_request", botPrBody("dependabot[bot]"), logPr, {
            mode: "every_push",
            appSlug,
            botPrPolicy,
          }),
          `${botPrPolicy.mode} pull_request appSlug=${JSON.stringify(appSlug)}`,
        ).toEqual({ kind: "ignore", reason: SELF_APP_SLUG_UNSYNCED_REASON });
        expect(logPr.info).toHaveBeenCalledWith(
          {
            event: "pull_request",
            reason: "self_app_slug_unsynced",
            detail: "author=dependabot[bot] pr=42",
          },
          expect.any(String),
        );

        const logComment = makeLog();
        expect(
          classifyEvent("issue_comment", botPrCommentBody("dependabot[bot]"), logComment, {
            mode: "every_push",
            appSlug,
            botPrPolicy,
          }),
          `${botPrPolicy.mode} issue_comment appSlug=${JSON.stringify(appSlug)}`,
        ).toEqual({ kind: "ignore", reason: SELF_APP_SLUG_UNSYNCED_REASON });
        expect(logComment.info).toHaveBeenCalledWith(
          {
            event: "issue_comment",
            reason: "self_app_slug_unsynced",
            detail: "author=dependabot[bot] pr=42",
          },
          expect.any(String),
        );
      }
    }

    expect(
      classifyEvent("pull_request", botPrBody("dependabot[bot]"), undefined, {
        mode: "every_push",
        appSlug: "",
        botPrPolicy: { mode: "ignore", allowlist: [] },
      }),
    ).toEqual({ kind: "ignore", reason: "PR authored by a bot account" });

    expect(
      classifyEvent(
        "pull_request",
        pullRequestBody("opened", {
          pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "   " } },
        }),
        undefined,
        { mode: "every_push", appSlug: APP_SLUG, botPrPolicy: { mode: "all", allowlist: [] } },
      ),
    ).toEqual({ kind: "ignore", reason: "payload carried no PR author login" });
  });

  test("guard precedence: admitted bot PR still obeys draft gate, trigger mode, and comment actor allowlist", () => {
    const trigger: ReviewTriggerContext = {
      mode: "manual",
      appSlug: APP_SLUG,
      reviewDrafts: false,
      botPrPolicy: { mode: "all", allowlist: [] },
    };
    expect(
      classifyEvent(
        "pull_request",
        pullRequestBody("opened", {
          pull_request: { number: 42, head: { sha: HEAD_SHA }, user: { login: "dependabot[bot]" }, draft: true },
        }),
        undefined,
        trigger,
      ),
    ).toEqual({ kind: "ignore", reason: DRAFT_PULL_REQUEST_REASON });

    expect(
      classifyEvent("pull_request", botPrBody("dependabot[bot]"), undefined, trigger),
    ).toEqual({
      kind: "ignore",
      reason: "pull_request action opened does not auto-trigger in manual mode",
    });

    expect(
      classifyEvent(
        "issue_comment",
        botPrCommentBody("dependabot[bot]", { type: "User", login: "stranger" }),
        undefined,
        trigger,
      ),
    ).toEqual({
      kind: "ignore",
      reason: "comment actor is not the PR author or repo owner",
    });
  });
});

type ReviewCommentOptions = {
  action?: string;
  comment?: Record<string, unknown> | null;
  sender?: Record<string, unknown> | null;
  installation?: unknown;
  repository?: unknown;
  pull_request?: unknown;
};

function reviewCommentPayload(body: string, opts: ReviewCommentOptions = {}): string {
  return JSON.stringify({
    action: opts.action ?? "created",
    installation: opts.installation === undefined ? { id: 123 } : opts.installation,
    repository:
      opts.repository === undefined
        ? { name: "test-repo", owner: { login: "test-owner" } }
        : opts.repository,
    pull_request:
      opts.pull_request === undefined
        ? { number: 42, user: { login: "test-author" } }
        : opts.pull_request,
    comment:
      opts.comment === null
        ? null
        : {
            id: 2222,
            body,
            in_reply_to_id: 1111,
            author_association: "MEMBER",
            ...opts.comment,
          },
    sender: opts.sender === undefined ? { type: "User", login: "test-author" } : opts.sender,
  });
}

function classifyReviewComment(
  body: string,
  opts: ReviewCommentOptions = {},
  trigger: ReviewTriggerContext = EVERY_PUSH,
): WebhookOutcome {
  return classifyEvent(
    "pull_request_review_comment",
    reviewCommentPayload(body, opts),
    undefined,
    trigger,
  );
}

function expectInlineFeedback(outcome: WebhookOutcome) {
  if (outcome.kind !== "inline_feedback") {
    throw new Error(`expected inline_feedback, got ${outcome.kind}`);
  }
  return outcome;
}

const INSTRUCTION_SYNONYMS: Array<[string, FindingFeedbackSignal]> = [
  ["false-positive", "false_positive"],
  ["false_positive", "false_positive"],
  ["fp", "false_positive"],
  ["误报", "false_positive"],
  ["intentional", "intentional"],
  ["wontfix", "intentional"],
  ["expected", "intentional"],
  ["有意为之", "intentional"],
  ["预期如此", "intentional"],
  ["noisy", "noisy_style"],
  ["noise", "noisy_style"],
  ["noisy-style", "noisy_style"],
  ["noisy_style", "noisy_style"],
  ["噪音", "noisy_style"],
  ["helpful", "helpful"],
  ["good", "helpful"],
  ["有帮助", "helpful"],
];

describe("classifyEvent — pull_request_review_comment inline feedback", () => {
  test("a reply mentioning the App with a known instruction yields inline_feedback", () => {
    const outcome = classifyReviewComment(`@${APP_SLUG} 误报 fix typo`);
    expect(outcome).toEqual({
      kind: "inline_feedback",
      installationId: 123,
      owner: "test-owner",
      repo: "test-repo",
      prNumber: 42,
      commentId: 2222,
      inReplyToId: 1111,
      senderLogin: "test-author",
      authorAssociation: "MEMBER",
      prAuthorLogin: "test-author",
      repoOwnerLogin: "test-owner",
      signal: "false_positive",
      note: "fix typo",
      installationAccount: "test-owner",
      accountAuthoritative: false,
    });
  });

  test("absent author_association and pull_request.user yield nulls", () => {
    const outcome = expectInlineFeedback(
      classifyReviewComment(`@${APP_SLUG} helpful`, {
        pull_request: { number: 42, user: null },
        comment: { author_association: null },
      }),
    );
    expect(outcome.authorAssociation).toBeNull();
    expect(outcome.prAuthorLogin).toBeNull();
  });

  test.each(["edited", "deleted"])("action %s is ignored", (action) => {
    expect(classifyReviewComment(`@${APP_SLUG} 误报`, { action })).toEqual({
      kind: "ignore",
      reason: `pull_request_review_comment action ${action} is not whitelisted`,
    });
  });

  test.each([
    ["missing", undefined],
    ["zero", 0],
    ["negative", -7],
    ["non-integer", 1.5],
    ["string", "1111"],
  ])("in_reply_to_id %s is ignored as a non-reply", (_label, value) => {
    const outcome = classifyReviewComment(`@${APP_SLUG} 误报`, {
      comment: { in_reply_to_id: value },
    });
    expect(outcome).toEqual({
      kind: "ignore",
      reason: "review comment is not a reply to another comment",
    });
  });

  test.each([
    ["Bot sender type", { type: "Bot", login: "someone" }],
    ["lowercase [bot] login", { type: "User", login: `${APP_SLUG}[bot]` }],
    ["uppercase [BOT] login", { type: "User", login: `${APP_SLUG}[BOT]` }],
  ])("bot sender (%s) is ignored", (_label, sender) => {
    expect(classifyReviewComment(`@${APP_SLUG} 误报`, { sender })).toEqual({
      kind: "ignore",
      reason: "review comment sent by a bot (self-comment loop guard)",
    });
  });

  test("missing sender login is ignored", () => {
    expect(classifyReviewComment(`@${APP_SLUG} 误报`, { sender: { type: "User" } })).toEqual({
      kind: "ignore",
      reason: "review comment sender login is missing",
    });
  });

  test.each([
    ["longer hyphenated login", `@${APP_SLUG}-other 误报`],
    ["login continuation", `@${APP_SLUG}bot 误报`],
    ["email-shaped mention", `contact name@${APP_SLUG}.host 误报`],
    ["another App", "@other-app 误报"],
    ["no mention", "误报"],
  ])("standalone mention boundary ignores %s", (_label, body) => {
    expect(classifyReviewComment(body)).toEqual({
      kind: "ignore",
      reason: "review comment does not carry a recognized feedback instruction",
    });
  });

  test("mention and instruction matching is ASCII case-insensitive", () => {
    expect(expectInlineFeedback(classifyReviewComment("@TEST-APP FALSE-POSITIVE")).signal).toBe(
      "false_positive",
    );
    expect(expectInlineFeedback(classifyReviewComment(`@${APP_SLUG} WontFix`)).signal).toBe(
      "intentional",
    );
  });

  test.each(INSTRUCTION_SYNONYMS)(
    "instruction synonym %s maps to %s with no note",
    (instruction, signal) => {
      const outcome = expectInlineFeedback(classifyReviewComment(`@${APP_SLUG} ${instruction}`));
      expect(outcome.signal).toBe(signal);
      expect(outcome.note).toBeNull();
    },
  );

  test.each([
    ["unmatched instruction", `@${APP_SLUG} please fix this`],
    ["empty instruction", `@${APP_SLUG}`],
    ["whitespace-only instruction", `@${APP_SLUG}    `],
  ])("%s is ignored", (_label, body) => {
    expect(classifyReviewComment(body)).toEqual({
      kind: "ignore",
      reason: "review comment does not carry a recognized feedback instruction",
    });
  });

  test("trailing note is trimmed", () => {
    const outcome = expectInlineFeedback(
      classifyReviewComment(`@${APP_SLUG} noisy   trailing note  `),
    );
    expect(outcome.note).toBe("trailing note");
  });

  test("note truncation is surrogate-pair safe at the max length", () => {
    const prefix = "a".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS - 1);
    const outcome = expectInlineFeedback(
      classifyReviewComment(`@${APP_SLUG} noisy ${prefix}\u{1F600}`),
    );
    expect(outcome.note).toBe(prefix);
    expect(outcome.note?.length).toBe(FINDING_FEEDBACK_NOTE_MAX_CHARS - 1);
    expect(/[\uD800-\uDFFF]/.test(outcome.note ?? "")).toBe(false);
  });

  test("a note exactly at the max length is preserved including a trailing emoji pair", () => {
    const kept = "a".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS - 2) + "\u{1F600}";
    const outcome = expectInlineFeedback(classifyReviewComment(`@${APP_SLUG} helpful ${kept}`));
    expect(outcome.note).toBe(kept);
  });

  test("Markdown quote lines never record feedback", () => {
    expect(classifyReviewComment(`> @${APP_SLUG} 误报`).kind).toBe("ignore");
    expect(classifyReviewComment(`  > @${APP_SLUG} 误报`).kind).toBe("ignore");
    expect(
      classifyReviewComment(`> @${APP_SLUG} 误报\n> @${APP_SLUG} helpful`).kind,
    ).toBe("ignore");
    const outcome = expectInlineFeedback(
      classifyReviewComment(`> quoted\n@${APP_SLUG} helpful thanks`),
    );
    expect(outcome.signal).toBe("helpful");
    expect(outcome.note).toBe("thanks");
  });

  test("malformed JSON is rejected 400", () => {
    expect(classifyEvent("pull_request_review_comment", "{not json")).toEqual({
      kind: "reject",
      status: 400,
      reason: "invalid JSON body",
    });
  });

  test("schema-invalid payloads are rejected 400", () => {
    expect(
      classifyEvent(
        "pull_request_review_comment",
        JSON.stringify({ installation: { id: 123 } }),
      ),
    ).toEqual({
      kind: "reject",
      status: 400,
      reason: "pull_request_review_comment payload failed validation",
    });
  });

  test.each([
    ["installation", { installation: null }],
    ["repository", { repository: null }],
    ["pull_request", { pull_request: null }],
    ["comment", { comment: null }],
  ])("missing required %s id is rejected 400", (_what, overrides) => {
    const outcome = classifyReviewComment(
      `@${APP_SLUG} 误报`,
      overrides as ReviewCommentOptions,
    );
    expect(outcome).toEqual({
      kind: "reject",
      status: 400,
      reason: "pull_request_review_comment payload missing required fields",
    });
  });
});

describe("classifyWebhook — pull_request_review_comment target resolution seam", () => {
  test("consults the resolver for the real appSlug and repo admission", async () => {
    const body = reviewCommentPayload(`@${APP_SLUG} 误报`);
    const signature = await makeWebhooks(SECRET).sign(body);
    const seen: DeliveryIdentity[] = [];
    const outcome = await classifyWebhook(
      SECRET,
      body,
      signature,
      "pull_request_review_comment",
      undefined,
      undefined,
      async (delivery) => {
        seen.push(delivery);
        return EVERY_PUSH;
      },
    );

    expect(seen).toEqual([
      { installationId: 123, repository: { id: null, owner: "test-owner", name: "test-repo" } },
    ]);
    expect(outcome.kind).toBe("inline_feedback");
  });

  test("resolver null yields the NO_TARGET_REASON ignore", async () => {
    const body = reviewCommentPayload(`@${APP_SLUG} 误报`);
    const signature = await makeWebhooks(SECRET).sign(body);
    const outcome = await classifyWebhook(
      SECRET,
      body,
      signature,
      "pull_request_review_comment",
      undefined,
      undefined,
      async () => null,
    );

    expect(outcome).toEqual({ kind: "ignore", reason: NO_TARGET_REASON });
  });
});

describe("parseInlineFeedbackInstruction", () => {
  test("returns null without an app slug", () => {
    expect(parseInlineFeedbackInstruction(`@${APP_SLUG} 误报`, "")).toBeNull();
  });

  test("parses ASCII case-insensitively and trims the optional note", () => {
    expect(parseInlineFeedbackInstruction("@TEST-APP  FALSE-POSITIVE   extra  ", APP_SLUG)).toEqual({
      signal: "false_positive",
      note: "extra",
    });
    expect(parseInlineFeedbackInstruction(`@${APP_SLUG} 有意为之`, APP_SLUG)).toEqual({
      signal: "intentional",
      note: null,
    });
  });
});

describe("truncateFeedbackNote", () => {
  test("trims, treats empty as null, and truncates without splitting a surrogate pair", () => {
    expect(FINDING_FEEDBACK_NOTE_MAX_CHARS).toBe(500);
    expect(truncateFeedbackNote("  hello  ")).toBe("hello");
    expect(truncateFeedbackNote("   ")).toBeNull();
    expect(truncateFeedbackNote(null)).toBeNull();
    expect(truncateFeedbackNote(undefined)).toBeNull();

    const exact = "b".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS);
    expect(truncateFeedbackNote(exact)).toBe(exact);

    const over = "b".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS + 5);
    expect(truncateFeedbackNote(over)).toBe("b".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS));

    const split = "c".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS - 1) + "\u{1F600}";
    const truncated = truncateFeedbackNote(split);
    expect(truncated).toBe("c".repeat(FINDING_FEEDBACK_NOTE_MAX_CHARS - 1));
    expect(/[\uD800-\uDFFF]/.test(truncated ?? "")).toBe(false);
  });
});
