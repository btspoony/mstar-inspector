import { describe, expect, test } from "bun:test";

import {
  REVIEW_INPUT_OBJECT_PREFIX,
  ReviewInputUrlConfigError,
  ReviewInputUrlExpiredError,
  redactReviewInputUrls,
  resolveReviewInputPassThrough,
  reviewInputAllowedPathPrefixes,
  reviewInputOriginHost,
  reviewInputUrlExpirySeconds,
  reviewInputUrlSigner,
} from "./review-input-url";
import {
  REVIEW_INPUT_CHUNK_PREFIX,
  REVIEW_INPUT_MANIFEST_PREFIX,
} from "./review-input-manifest";

const CONFIG = {
  REVIEW_INPUT_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  REVIEW_INPUT_BUCKET_NAME: "private-bucket",
  R2_PRESIGN_ACCESS_KEY_ID: "AKIAEXAMPLE",
  R2_PRESIGN_SECRET_ACCESS_KEY: "secret-value",
};

describe("review input presigning", () => {
  test("a real SigV4 signing carries the bounded expiry and never the secret", async () => {
    const signer = reviewInputUrlSigner(CONFIG);
    const url = await signer.sign("review-input-chunks/abc", 120);
    const parsed = new URL(url);
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("120");
    const credential = parsed.searchParams.get("X-Amz-Credential");
    expect(credential).not.toBeNull();
    expect(credential!.startsWith(`${CONFIG.R2_PRESIGN_ACCESS_KEY_ID}/`)).toBe(true);
    expect(parsed.searchParams.get("X-Amz-Signature")).not.toBeNull();
    expect(url).not.toContain(CONFIG.R2_PRESIGN_SECRET_ACCESS_KEY);
  });

  test("missing configuration and a spent deadline fail closed", async () => {
    const signer = reviewInputUrlSigner({}, { client: { sign: async () => new Request("https://x") } });
    await expect(signer.sign("k", 10)).rejects.toBeInstanceOf(ReviewInputUrlConfigError);
    expect(() => reviewInputUrlExpirySeconds(Date.now() - 1)).toThrow(ReviewInputUrlExpiredError);
    await expect(reviewInputUrlSigner(CONFIG).sign("k", 0)).rejects.toBeInstanceOf(ReviewInputUrlExpiredError);
  });

  test("every URL is stripped before a message can leave", () => {
    expect(redactReviewInputUrls("failed at https://a.example/b?token=x and https://c.example")).toBe(
      "failed at [redacted-url] and [redacted-url]",
    );
  });

  test("reviewInputOriginHost normalizes case and whitespace", () => {
    expect(reviewInputOriginHost("  0123456789ABCDEF0123456789abcdef  ")).toBe(
      "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    );
    expect(reviewInputOriginHost("test-account")).toBe("test-account.r2.cloudflarestorage.com");
  });

  test("reviewInputAllowedPathPrefixes enumerates the three review-input prefixes", () => {
    expect(reviewInputAllowedPathPrefixes("private-bucket")).toEqual([
      `/private-bucket/${REVIEW_INPUT_OBJECT_PREFIX}`,
      `/private-bucket/${REVIEW_INPUT_MANIFEST_PREFIX}`,
      `/private-bucket/${REVIEW_INPUT_CHUNK_PREFIX}`,
    ]);
  });

  test("resolveReviewInputPassThrough returns scoped rules, null when unset, and invalid on malformed input", () => {
    expect(resolveReviewInputPassThrough(undefined)).toBeNull();
    expect(resolveReviewInputPassThrough({})).toBeNull();
    expect(resolveReviewInputPassThrough({ REVIEW_INPUT_ACCOUNT_ID: "   " })).toBeNull();

    expect(resolveReviewInputPassThrough(CONFIG)).toEqual({
      host: `${CONFIG.REVIEW_INPUT_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      allowedMethods: ["GET"],
      allowedPathPrefixes: [
        "/private-bucket/review-input/",
        "/private-bucket/review-input-manifests/",
        "/private-bucket/review-input-chunks/",
      ],
    });
    expect(
      resolveReviewInputPassThrough({
        REVIEW_INPUT_ACCOUNT_ID: "Test-Account",
        REVIEW_INPUT_BUCKET_NAME: "my.bucket_1-prod",
      }),
    ).toEqual({
      host: "test-account.r2.cloudflarestorage.com",
      allowedMethods: ["GET"],
      allowedPathPrefixes: [
        "/my.bucket_1-prod/review-input/",
        "/my.bucket_1-prod/review-input-manifests/",
        "/my.bucket_1-prod/review-input-chunks/",
      ],
    });

    for (const bad of [
      { REVIEW_INPUT_ACCOUNT_ID: "acct.evil", REVIEW_INPUT_BUCKET_NAME: "private-bucket" },
      { REVIEW_INPUT_ACCOUNT_ID: "acct/path", REVIEW_INPUT_BUCKET_NAME: "private-bucket" },
      { REVIEW_INPUT_ACCOUNT_ID: "acct:8443", REVIEW_INPUT_BUCKET_NAME: "private-bucket" },
      { REVIEW_INPUT_ACCOUNT_ID: "user@acct", REVIEW_INPUT_BUCKET_NAME: "private-bucket" },
      { REVIEW_INPUT_ACCOUNT_ID: "has space", REVIEW_INPUT_BUCKET_NAME: "private-bucket" },
      { REVIEW_INPUT_ACCOUNT_ID: "test-account", REVIEW_INPUT_BUCKET_NAME: "" },
      { REVIEW_INPUT_ACCOUNT_ID: "test-account", REVIEW_INPUT_BUCKET_NAME: "   " },
      { REVIEW_INPUT_ACCOUNT_ID: "test-account" },
      { REVIEW_INPUT_ACCOUNT_ID: "test-account", REVIEW_INPUT_BUCKET_NAME: "bad..bucket" },
      { REVIEW_INPUT_ACCOUNT_ID: "test-account", REVIEW_INPUT_BUCKET_NAME: "bad/bucket" },
    ]) {
      expect(resolveReviewInputPassThrough(bad)).toBe("invalid");
    }
  });
});
