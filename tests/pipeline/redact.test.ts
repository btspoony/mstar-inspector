
import { describe, expect, test } from "bun:test";
import { CALIBRATION_STATUSES, SCORING_V2_CALIBRATION_STATUS, SCORING_V2_SCORE_VERSION } from "@mstar-harness/engine/review-qc";
import {
  REDACTED,
  carriesSecretForm,
  redactDocument,
  redactExactSecrets,
  redactReviewOutput,
  redactReviewOutputExact,
  redactSecrets,
  secretTransforms,
} from "../../src/pipeline/redact";
import { buildReviewBody } from "../../src/pipeline/comment";
import type { ReviewOutput } from "../../src/review/schema";
import { sk, gh, AWS_CANARY_KEY, pemBanner } from "../helpers/fake-secrets";

describe("redactSecrets", () => {
  test("redacts PEM private-key blocks", () => {
    const pem =
      pemBanner("BEGIN", "RSA PRIVATE KEY") + "\nMIIEowIBAAKCAQEA0knMOmVG1RgE2nDn2\n" + pemBanner("END", "RSA PRIVATE KEY");
    expect(redactSecrets(pem)).toBe(REDACTED);
    expect(redactSecrets(pem)).not.toContain("MIIEow");
  });

  test("redacts Bearer tokens", () => {
    const text = "Authorization: Bearer " + gh("s", "abcdef1234567890");
    const out = redactSecrets(text);
    expect(out).not.toContain("Bearer ghs_");
    expect(out).toContain(REDACTED);
  });

  test("redacts GitHub tokens (ghp_/gho_/ghu_/ghs_/github_pat_)", () => {
    const out = redactSecrets(
      "tokens: " + gh("p", "abcdef1234567890") + " " + gh("o", "abcdef1234567890") + " " + "ghu_" + "abcdef1234567890" + " " + gh("s", "abcdef1234567890") + " github_" + "pat_abcdefghijklmnop",
    );
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain("gho_");
    expect(out).not.toContain("ghu_");
    expect(out).not.toContain("ghs_");
    expect(out).not.toContain("github_pat_");
  });

  test("redacts OpenAI-style sk- keys", () => {
    const out = redactSecrets("key=" + sk("proj-abcdefghijklmnopqrstuvwx"));
    expect(out).not.toContain(sk("proj-"));
  });

  test("redacts AWS access key ids (AKIA…)", () => {
    const out = redactSecrets(AWS_CANARY_KEY + " is an access key id");
    expect(out).not.toContain(AWS_CANARY_KEY);
    expect(out).toContain(REDACTED);
  });

  test("redacts provider-key assignment lines (SEC-01): GEMINI_/GROQ_/XAI_/AZURE_OPENAI_", () => {
    const out = redactSecrets(
      "GEMINI_API_KEY=AIzaSyDummyDummyDummyDummyDummyDummyDummy; GROQ_API_KEY=gsk_dummyDummyDummyDummyDummyDummy; XAI_API_KEY=xai-dummyDummyDummyDummyDummyDummy; AZURE_OPENAI_API_KEY=az-key-123456",
    );
    expect(out).not.toContain("AIzaSyDummy");
    expect(out).not.toContain("gsk_dummy");
    expect(out).not.toContain("xai-dummy");
    expect(out).not.toContain("az-key-123456");
    expect(out).toContain(REDACTED);
  });

  test("redacts forwarded-provider value shapes (SEC-01): AIza…/gsk_…/xai-…", () => {
    const out = redactSecrets(
      "leaked AIzaSyDummyDummyDummyDummyDummyDummyDummyDummy and gsk_dummyDummyDummyDummyDummyDummyDummy and xai-dummyDummyDummyDummyDummyDummyDummy",
    );
    expect(out).not.toContain("AIzaSyDummy");
    expect(out).not.toContain("gsk_dummy");
    expect(out).not.toContain("xai-dummy");
    expect(out).toContain(REDACTED);
  });

  test("redacts long hex strings (40+ chars)", () => {
    const hex = "0123456789abcdef0123456789abcdef01234567";
    expect(redactSecrets(hex)).toBe(REDACTED);
  });
});

describe("redactExactSecrets", () => {
  test("replaces every occurrence of each distinct non-empty value", () => {
    const out = redactExactSecrets(
      "key=abc123 and again abc123; other=xyz789",
      ["abc123", "xyz789"],
    );
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("xyz789");
    expect(out).toContain(REDACTED);
  });

  test("empty value list → text unchanged; empty values skipped", () => {
    expect(redactExactSecrets("plain text", [])).toBe("plain text");
    expect(redactExactSecrets("plain text", ["", "  "])).toBe("plain text");
  });

  test("a UUID-shaped value that evades every shape pattern is still removed", () => {
    const uuid = "3f2a1b4c-9d8e-4f6a-b7c2-1e0d9a8b7c6d";
    const out = redactExactSecrets(`leaked ${uuid} here`, [uuid]);
    expect(out).not.toContain(uuid);
    expect(out).toContain(REDACTED);
  });
});

describe("redactDocument", () => {
  const SECRET = "sk-live/paid-session-secret-01";
  const forms = secretTransforms(SECRET);

  test("secretTransforms is the bounded set and carries no escape form", () => {
    const one = secretTransforms("p/a b");
    expect(one.raw).toBe("p/a b");
    expect(one.urlEncoded).toBe("p%2Fa%20b");
    expect(one.base64).toBe("cC9hIGI=");
    expect(one.base64url).toBe("cC9hIGI");
    expect(one.hex).toBe("702f612062");
    expect(Object.keys(one).sort()).toEqual(["base64", "base64url", "hex", "raw", "urlEncoded"]);
  });

  test("removes every transform from nested leaves, leaving non-strings untouched", () => {
    const injected = [forms.raw, forms.urlEncoded, forms.base64, forms.base64url, forms.hex];
    const payload = {
      findings: [{ body: injected.join(" ") }],
      rejected: new Set(injected.map((form, index) => `row${index}:${form}`)),
      report: null,
      passed: true,
      score: 0.5,
    };

    const outcome = redactDocument(payload, [SECRET], "text");

    expect(outcome.value.findings[0]?.body).toBe(Array(5).fill("[REDACTED]").join(" "));
    expect([...outcome.value.rejected]).toEqual(injected.map((_, index) => `row${index}:[REDACTED]`));
    expect(outcome.value.passed).toBe(true);
    expect(outcome.value.score).toBe(0.5);
    expect(outcome.value.report).toBeNull();
    expect(outcome.replaced).toBe(10);
  });

  test("a forged identity field in model text is redacted; the host path is not", () => {
    const secret = "abcdefgh";
    const envelope = JSON.stringify({
      target: { head_sha: secret },
      summary_md: `{"head_sha":"${secret}"}`,
      findings: [{ body: `only ${secret}` }],
    });

    const outcome = redactDocument(envelope, [secret], "run");
    const redacted = JSON.parse(outcome.value) as {
      target: { head_sha: string };
      summary_md: string;
      findings: { body: string }[];
    };

    expect(redacted.target.head_sha).toBe(secret);
    expect(redacted.summary_md).toBe('{"head_sha":"[REDACTED]"}');
    expect(redacted.findings[0]?.body).toBe("only [REDACTED]");
  });

  test("the recheck document protects its identity paths and redacts everything else", () => {
    const secret = "abcdefgh";
    const recheck = {
      doc: {
        schema: "mstar.recheck/v1",
        headSha: secret,
        results: [
          {
            rowId: secret,
            disposition: "addressed",
            reason: "verified-fix",
            evidence: { sliceId: secret, startLine: 1, endLine: 2, quote: secret },
          },
        ],
      },
      docFailure: null,
      rejected: new Set([`row:${secret}`]),
      anonymousRejectedRows: 0,
      status: { schema: "mstar.recheck-status/v1", headSha: secret },
    };

    const outcome = redactDocument(recheck, [secret], "recheck");

    expect(outcome.value.doc.headSha).toBe(secret);
    expect(outcome.value.doc.results[0]?.rowId).toBe(secret);
    expect(outcome.value.doc.results[0]?.evidence.sliceId).toBe(secret);
    expect(outcome.value.status.headSha).toBe(secret);
    expect(outcome.value.doc.results[0]?.evidence.quote).toBe("[REDACTED]");
    expect([...outcome.value.rejected]).toEqual(["row:[REDACTED]"]);
  });

  test("a model-printed marker shields nothing and the marker survives", () => {
    const outcome = redactDocument("x[REDACTED]abcdefgh", ["abcdefgh"], "text");

    expect(outcome.value).toBe("x[REDACTED][REDACTED]");
    expect(outcome.replaced).toBe(1);
  });

  test("a credential that is a substring of the marker cannot corrupt it", () => {
    expect(redactDocument("[REDACTED]", ["REDACTED"], "text").value).toBe("[REDACTED]");

    const once = redactDocument("key REDACTED", ["REDACTED"], "text");
    expect(once.value).toBe("key [REDACTED]");
    expect(redactDocument(once.value, ["REDACTED"], "text").value).toBe(once.value);
  });

  test("text shaped like a former placeholder is ordinary text", () => {
    const text = "\u0000id:0\u0000 and \u0000marker\u0000";
    const outcome = redactDocument(text, [SECRET], "text");

    expect(outcome.value).toBe(text);
    expect(outcome.replaced).toBe(0);
  });

  test("a mixed escape echo decodes before matching (`\\u002f`, `\\/`)", () => {
    const unicodeEcho = '{"summary_md":"abc\\u002fdefg"}';
    const slashEcho = '{"summary_md":"abc\\/defg"}';

    expect(redactDocument(unicodeEcho, ["abc/defg"], "run").value).toBe(
      '{"summary_md":"[REDACTED]"}',
    );
    expect(redactDocument(slashEcho, ["abc/defg"], "run").value).toBe(
      '{"summary_md":"[REDACTED]"}',
    );
  });

  test("a whitespace-padded document is decoded, and keeps its bytes when nothing matches", () => {
    const envelope = '\n  {"summary_md":"abc\\u002fdefg"}\n';

    const outcome = redactDocument(envelope, ["abc/defg"], "run");
    expect(outcome.replaced).toBe(1);
    expect(outcome.value).toBe('{"summary_md":"[REDACTED]"}');

    expect(redactDocument(envelope, ["sk-unrelated-credential-0001"], "run").value).toBe(envelope);
  });

  test("is idempotent for the sequences that failed before", () => {
    const secrets = ["x[redact", "abcdefgh"];
    const first = redactDocument({ text: "xabcdefgh" }, secrets, "text");
    expect(first.value).toEqual({ text: "x[REDACTED]" });
    const second = redactDocument(first.value, secrets, "text");
    expect(second.value).toEqual(first.value);
    expect(second.replaced).toBe(0);

    const marked = redactDocument({ text: "x[REDACTED]abcdefgh" }, secrets, "text");
    const again = redactDocument(marked.value, secrets, "text");
    expect(again.value).toEqual(marked.value);
    expect(again.replaced).toBe(0);
  });

  test("a 3-character credential is replaced only when the leaf is exactly it", () => {
    const key = "abc";
    const headSha = "abcabcabcabcabcabcabcabcabcabcabcabcabca";
    const envelope = JSON.stringify({
      target: { head_sha: headSha },
      note: key,
      findings: [{ body: `leak ${key}` }],
    });

    const outcome = redactDocument(envelope, [key], "run");
    const redacted = JSON.parse(outcome.value) as {
      target: { head_sha: string };
      note: string;
      findings: { body: string }[];
    };

    expect(redacted.target.head_sha).toBe(headSha);
    expect(redacted.note).toBe("[REDACTED]");
    expect(redacted.findings[0]?.body).toBe("leak abc");
    expect(outcome.replaced).toBe(1);
  });

  test("a short credential never rewrites a structural value that contains it", () => {
    const key = "mstar";
    const envelope = JSON.stringify({ schema: "mstar.review/v1", summary_md: key });

    const outcome = redactDocument(envelope, [key], "run");
    const redacted = JSON.parse(outcome.value) as { schema: string; summary_md: string };

    expect(redacted.schema).toBe("mstar.review/v1");
    expect(redacted.summary_md).toBe("[REDACTED]");
    expect(outcome.replaced).toBe(1);
  });

  test("an 8-character credential still replaces as a substring", () => {
    const key = "abcdefgh";
    const outcome = redactDocument({ note: `prefix ${key} suffix` }, [key], "text");

    expect(outcome.value.note).toBe("prefix [REDACTED] suffix");
    expect(outcome.replaced).toBe(1);
  });

  test("a short credential's encoded forms are redacted, its raw form stays exact-leaf", () => {
    const key = "p/a b";
    expect(key.length).toBeLessThan(8);
    const forms = secretTransforms(key);
    const envelope = JSON.stringify({
      schema: "mstar.review/v1",
      summary_md: `base64 ${forms.base64}`,
      findings: [{ body: `url ${forms.urlEncoded} and hex ${forms.hex}` }],
      note: `raw ${key}`,
      exact: key,
    });

    const outcome = redactDocument(envelope, [key], "run");
    const redacted = JSON.parse(outcome.value) as {
      schema: string;
      summary_md: string;
      findings: { body: string }[];
      note: string;
      exact: string;
    };

    expect(redacted.schema).toBe("mstar.review/v1");
    expect(redacted.summary_md).toBe("base64 [REDACTED]");
    expect(redacted.findings[0]?.body).toBe("url [REDACTED] and hex [REDACTED]");
    expect(redacted.note).toBe(`raw ${key}`);
    expect(redacted.exact).toBe("[REDACTED]");
  });

  test("an encoding below the substring floor is exact-leaf only", () => {
    const key = "ab";
    const forms = secretTransforms(key);
    expect(forms.hex.length).toBeLessThan(6);
    const envelope = JSON.stringify({
      schema: "mstar.review/v1",
      note: `prefix ${forms.hex} suffix`,
      exact: forms.hex,
    });

    const outcome = redactDocument(envelope, [key], "run");
    const redacted = JSON.parse(outcome.value) as { schema: string; note: string; exact: string };

    expect(redacted.note).toBe(`prefix ${forms.hex} suffix`);
    expect(redacted.exact).toBe("[REDACTED]");
    expect(redacted.schema).toBe("mstar.review/v1");
    expect(outcome.replaced).toBe(1);
  });

  test("carriesSecretForm skips a short raw echo and sees its encodings", () => {
    const key = "p/a b";
    const forms = secretTransforms(key);

    expect(carriesSecretForm(`x ${key} y`, [key])).toBe(false);
    expect(carriesSecretForm(`x ${forms.base64} y`, [key])).toBe(true);
    expect(carriesSecretForm(`x ${forms.urlEncoded} y`, [key])).toBe(true);
    expect(carriesSecretForm("x sk-live/paid-session-secret-01 y", ["sk-live/paid-session-secret-01"])).toBe(true);
    expect(carriesSecretForm("mstar.review/v1", [key])).toBe(false);
    expect(carriesSecretForm("plain", ["", key])).toBe(false);
  });

  test("a payload with no secret present keeps its exact bytes", () => {
    const envelope = JSON.stringify({
      target: { head_sha: "a".repeat(40) },
      score: 0.5,
      ok: true,
    });

    expect(JSON.stringify(JSON.parse(envelope))).toBe(envelope);
    expect(redactDocument(envelope, [], "run").value).toBe(envelope);
    const unrelated = redactDocument(envelope, ["sk-unrelated-credential-0001"], "run");
    expect(unrelated.value).toBe(envelope);
    expect(unrelated.replaced).toBe(0);
  });
});

describe("redactReviewOutput", () => {
  const output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "blocked",
    summary_md: "Provider key leaked here: " + AWS_CANARY_KEY,
    tally: {
      verdict: "blocked",
      scorePct: 0,
      tally: { mustFix: 1, shouldFix: 0, nit: 0 },
      chatHeader: "chat: " + gh("p", "abcdef1234567890"),
    },
    findings: [
      {
        mergeClass: "must-fix",
        category: "security",
        file_path: "src/auth.ts",
        line_start: 1,
        line_end: 1,
        title: "Leak",
        body: "secret = " + gh("p", "abcdef1234567890"),
      },
      {
        mergeClass: "should-fix",
        title: "Exfil via TOKEN " + sk("proj-abcdefghijklmnopqrstuvwx"),
        body: "Bearer " + gh("s", "zzz") + " at " + AWS_CANARY_KEY,
        category: (AWS_CANARY_KEY + " leak") as ReviewOutput["findings"][number]["category"],
        file_path: "evil/" + AWS_CANARY_KEY + "/x.ts",
        fingerprint_hint: "x.ts:1 " + gh("p", "abcdef1234567890"),
      },
    ],
  };

  test("redacts every model-controlled field, keeping structure", () => {
    const redacted = redactReviewOutput(output);
    expect(redacted.summary_md).not.toContain(AWS_CANARY_KEY);
    expect(redacted.findings[0]!.body).not.toContain(gh("p", "abcdef1234567890"));
    expect(redacted.findings[1]!.title).not.toContain(sk("proj-"));
    expect(redacted.findings[1]!.body).not.toContain(AWS_CANARY_KEY);
    expect(redacted.findings[1]!.category).not.toContain(AWS_CANARY_KEY);
    expect(redacted.findings[1]!.file_path).not.toContain(AWS_CANARY_KEY);
    expect(redacted.findings[1]!.fingerprint_hint).not.toContain(gh("p", "abcdef1234567890"));
    expect(redacted.tally!.chatHeader).not.toContain(gh("p", "abcdef1234567890"));
    expect(redacted.findings[0]!.mergeClass).toBe("must-fix");
    expect(redacted.findings[0]!.line_start).toBe(1);
    expect(redacted.tally!.tally.mustFix).toBe(1);
    expect(redacted.verdict).toBe("blocked");
  });

  test("redacts the incomplete fact's reason, every unscanned entry and its tally echo", () => {
    const token = gh("p", "abcdef1234567890");
    const fact = { reason: `provider key ${token} expired`, unscanned: ["src/auth.ts", `tools/${token}/x.ts`] };
    const stopped: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "incomplete",
      summary_md: "Run stopped early.",
      tally: {
        verdict: "incomplete",
        scorePct: 0,
        tally: { mustFix: 0, shouldFix: 0, nit: 0 },
        chatHeader: "chat",
        incomplete: fact,
      },
      incomplete: { reason: fact.reason, unscanned: [...fact.unscanned] },
      findings: [],
    };

    const redacted = redactReviewOutput(stopped);
    expect(redacted.incomplete!.reason).toBe(`provider key ${REDACTED} expired`);
    expect(redacted.incomplete!.unscanned).toEqual([`src/auth.ts`, `tools/${REDACTED}/x.ts`]);
    expect(redacted.tally!.incomplete!.reason).toBe(`provider key ${REDACTED} expired`);
    expect(redacted.tally!.incomplete!.unscanned).toEqual([`src/auth.ts`, `tools/${REDACTED}/x.ts`]);
    expect(buildReviewBody(redacted)).not.toContain(token);
  });

  test("keeps an absent fact absent and an empty unscanned list empty", () => {
    const accepted = redactReviewOutput(output);
    expect(Object.hasOwn(accepted, "incomplete")).toBe(false);
    expect(Object.hasOwn(accepted.tally!, "incomplete")).toBe(false);

    const emptyScope = redactReviewOutput({
      schema: "mstar.review/v1",
      verdict: "incomplete",
      summary_md: "Timed out.",
      incomplete: { reason: "provider request timed out", unscanned: [] },
      findings: [],
    });
    expect(emptyScope.incomplete).toEqual({ reason: "provider request timed out", unscanned: [] });
  });
});

describe("redactReviewOutputExact", () => {
  test("exact-value second pass removes the session's actual secret values from every model-controlled field", () => {
    const uuid = "3f2a1b4c-9d8e-4f6a-b7c2-1e0d9a8b7c6d";
    const withSecret: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "blocked",
      summary_md: `key ${uuid} leaked`,
      findings: [
        {
          mergeClass: "must-fix",
          title: `token ${uuid}`,
          body: `body ${uuid}`,
          category: uuid as ReviewOutput["findings"][number]["category"],
          file_path: `x/${uuid}.ts`,
          fingerprint_hint: uuid,
        },
      ],
    };
    const redacted = redactReviewOutputExact(withSecret, [uuid]);
    expect(redacted.summary_md).not.toContain(uuid);
    expect(redacted.findings[0]!.title).not.toContain(uuid);
    expect(redacted.findings[0]!.body).not.toContain(uuid);
    expect(redacted.findings[0]!.category).not.toContain(uuid);
    expect(redacted.findings[0]!.file_path).not.toContain(uuid);
    expect(redacted.findings[0]!.fingerprint_hint).not.toContain(uuid);
    expect(redacted.verdict).toBe("blocked");
    expect(redacted.findings[0]!.mergeClass).toBe("must-fix");
  });

  test("empty value list → output unchanged", () => {
    const clean: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "blocked",
      summary_md: "clean summary",
      findings: [{ mergeClass: "nit", title: "Note", body: "Body." }],
    };
    const redacted = redactReviewOutputExact(clean, []);
    expect(redacted.summary_md).toBe(clean.summary_md);
    expect(redacted.findings[0]!.title).toBe(clean.findings[0]!.title);
  });

  test("removes the session's actual secret values from the incomplete fact and its tally echo", () => {
    const uuid = "3f2a1b4c-9d8e-4f6a-b7c2-1e0d9a8b7c6d";
    const fact = { reason: `cache key ${uuid} rejected`, unscanned: [`a/${uuid}.ts`, "src/clean.ts"] };
    const stopped: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "incomplete",
      summary_md: "Run stopped early.",
      tally: {
        verdict: "incomplete",
        scorePct: 0,
        tally: { mustFix: 0, shouldFix: 0, nit: 0 },
        chatHeader: "chat",
        incomplete: fact,
      },
      incomplete: { reason: fact.reason, unscanned: [...fact.unscanned] },
      findings: [],
    };

    const redacted = redactReviewOutputExact(stopped, [uuid]);
    expect(redacted.incomplete!.reason).toBe(`cache key ${REDACTED} rejected`);
    expect(redacted.incomplete!.unscanned).toEqual([`a/${REDACTED}.ts`, "src/clean.ts"]);
    expect(redacted.tally!.incomplete!.reason).toBe(`cache key ${REDACTED} rejected`);
    expect(redacted.tally!.incomplete!.unscanned).toEqual([`a/${REDACTED}.ts`, "src/clean.ts"]);
    expect(buildReviewBody(redacted)).not.toContain(uuid);
  });
});

describe("redactReviewOutput new envelope fields", () => {
  const token = gh("p", "abcdef1234567890");
  const output: ReviewOutput = {
    schema: "mstar.review/v1",
    verdict: "needs fixes",
    summary_md: "s",
    coverage_notes: [`checked auth with ${token}`, "clean note"],
    truncated_scopes: [`src/${AWS_CANARY_KEY}/big.ts`, "clean scope"],
    findings: [
      {
        mergeClass: "should-fix",
        category: "bug",
        file_path: "src/auth.ts",
        title: "t",
        body: "b",
        fix: `const token = "${token}";`,
      },
      { mergeClass: "nit", title: "no fix", body: "b" },
    ],
  };

  test("shape pass redacts fix, coverage_notes and truncated_scopes while preserving shape", () => {
    const redacted = redactReviewOutput(output);
    expect(redacted.findings[0]!.fix).not.toContain(token);
    expect(redacted.findings[0]!.fix).toContain(REDACTED);
    expect(redacted.coverage_notes).toEqual([`checked auth with ${REDACTED}`, "clean note"]);
    expect(redacted.truncated_scopes).toEqual([`src/${REDACTED}/big.ts`, "clean scope"]);
    expect(Object.hasOwn(redacted.findings[1]!, "fix")).toBe(false);
    expect(redacted.coverage_notes).toHaveLength(2);
    expect(redacted.truncated_scopes).toHaveLength(2);
  });

  test("shape pass keeps absent optional fields absent", () => {
    const redacted = redactReviewOutput({
      schema: "mstar.review/v1",
      verdict: "ship it",
      findings: [],
    });
    expect(Object.hasOwn(redacted, "coverage_notes")).toBe(false);
    expect(Object.hasOwn(redacted, "truncated_scopes")).toBe(false);
  });

  test("exact pass redacts fix, coverage_notes and truncated_scopes while preserving shape", () => {
    const uuid = "3f2a1b4c-9d8e-4f6a-b7c2-1e0d9a8b7c6d";
    const withSecret: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "needs fixes",
      summary_md: "s",
      coverage_notes: [`checked ${uuid}`, "clean note"],
      truncated_scopes: [`src/${uuid}/big.ts`, "clean scope"],
      findings: [
        {
          mergeClass: "should-fix",
          category: "bug",
          file_path: "src/auth.ts",
          title: "t",
          body: "b",
          fix: `const token = "${uuid}";`,
        },
        { mergeClass: "nit", title: "no fix", body: "b" },
      ],
    };
    const redacted = redactReviewOutputExact(withSecret, [uuid]);
    expect(redacted.findings[0]!.fix).toBe(`const token = "${REDACTED}";`);
    expect(redacted.coverage_notes).toEqual([`checked ${REDACTED}`, "clean note"]);
    expect(redacted.truncated_scopes).toEqual([`src/${REDACTED}/big.ts`, "clean scope"]);
    expect(Object.hasOwn(redacted.findings[1]!, "fix")).toBe(false);
    expect(redacted.coverage_notes).toHaveLength(2);
    expect(redacted.truncated_scopes).toHaveLength(2);

    const clean = redactReviewOutputExact(
      { schema: "mstar.review/v1", verdict: "ship it", findings: [] },
      [uuid],
    );
    expect(Object.hasOwn(clean, "coverage_notes")).toBe(false);
    expect(Object.hasOwn(clean, "truncated_scopes")).toBe(false);
  });

  test("shape and exact passes preserve Scoring V2 finding and tally fields while redacting secrets", () => {
    const token = gh("p", "abcdef1234567890");
    const uuid = "3f2a1b4c-9d8e-4f6a-b7c2-1e0d9a8b7c6d";
    const output: ReviewOutput = {
      schema: "mstar.review/v1",
      verdict: "needs fixes",
      summary_md: `summary ${token} ${uuid}`,
      findings: [
        {
          mergeClass: "should-fix",
          category: "bug",
          file_path: "src/a.ts",
          title: `t ${token}`,
          body: `b ${uuid}`,
          confidence: "high",
          evidence_tier: "executed",
        },
      ],
      tally: {
        verdict: "needs fixes",
        scorePct: 56,
        tally: { mustFix: 0, shouldFix: 1, mayFix: 0, nit: 0 },
        chatHeader: `needs fixes · 56% ${token}`,
        band: "fail",
        confidence: { pct: 0, tier: "low" },
        dimensions: {
          correctness: { applicable: true, weight: 45, score: 56, factors: ["should-fix-finding"] },
          security_contracts: { applicable: false, weight: 25, score: null, factors: [] },
          spec_alignment: { applicable: false, weight: 15, score: null, factors: [] },
          verification_hygiene: { applicable: true, weight: 15, score: 95, factors: ["ci-missing"] },
        },
        calibration_status: SCORING_V2_CALIBRATION_STATUS,
        score_version: SCORING_V2_SCORE_VERSION,
        caps: ["partial-seat-coverage"],
      },
    };

    const shaped = redactReviewOutput(output);
    const exact = redactReviewOutputExact(output, [uuid, token]);
    for (const redacted of [shaped, exact]) {
      expect(redacted.findings[0]!.confidence).toBe("high");
      expect(redacted.findings[0]!.evidence_tier).toBe("executed");
      expect(redacted.tally?.confidence).toEqual({ pct: 0, tier: "low" });
      expect(redacted.tally?.dimensions).toEqual(output.tally!.dimensions);
      expect(redacted.tally?.calibration_status).toBe(SCORING_V2_CALIBRATION_STATUS);
      expect(CALIBRATION_STATUSES as readonly (string | undefined)[]).toContain(redacted.tally?.calibration_status);
      expect(redacted.tally?.score_version).toBe(SCORING_V2_SCORE_VERSION);
      expect(redacted.tally?.caps).toEqual(["partial-seat-coverage"]);
      expect(JSON.stringify(redacted)).not.toContain(token);
    }
    expect(JSON.stringify(exact)).not.toContain(uuid);
  });
});
