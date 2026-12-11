import { describe, expect, test } from "bun:test";

import {
  ReviewInputUrlConfigError,
  ReviewInputUrlExpiredError,
  redactReviewInputUrls,
  reviewInputUrlExpirySeconds,
  reviewInputUrlSigner,
} from "./review-input-url";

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
});
