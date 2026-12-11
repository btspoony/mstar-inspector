/**
 * Short-lived private GET URLs for the review-input bucket.
 *
 * The sandbox downloads the manifest and its chunks itself, so the Worker never
 * streams the full artifact a second time. URLs are bearer secrets: they are
 * never logged, stored, or passed through argv/env/stdin.
 */
import { AwsClient } from "aws4fetch";

/** The deployment shape and credentials one signature needs. */
export type ReviewInputUrlEnv = {
  REVIEW_INPUT_ACCOUNT_ID?: string;
  REVIEW_INPUT_BUCKET_NAME?: string;
  R2_PRESIGN_ACCESS_KEY_ID?: string;
  R2_PRESIGN_SECRET_ACCESS_KEY?: string;
};

export class ReviewInputUrlConfigError extends Error {
  constructor(readonly missing: string) {
    super(`review input URL signing is not configured (${missing})`);
    this.name = "ReviewInputUrlConfigError";
  }
}

export class ReviewInputUrlExpiredError extends Error {
  constructor() {
    super("the attempt deadline leaves no window for a review input URL");
    this.name = "ReviewInputUrlExpiredError";
  }
}

/** The signer seam: production resolves credentials once per call from env. */
export type ReviewInputUrlSigner = {
  sign(key: string, expiresSeconds: number): Promise<string>;
};

export type ReviewInputUrlOptions = {
  /** Injectable for tests; production uses the global fetch. */
  client?: Pick<AwsClient, "sign">;
  now?: () => number;
};

/**
 * Build a signer from the deployment environment. Missing configuration fails
 * CLOSED at signing time — a deployment that did not provide these secrets must
 * never fall back to an unauthenticated or public URL.
 */
export function reviewInputUrlSigner(
  env: ReviewInputUrlEnv,
  options: ReviewInputUrlOptions = {},
): ReviewInputUrlSigner {
  return {
    async sign(key: string, expiresSeconds: number): Promise<string> {
      const accountId = env.REVIEW_INPUT_ACCOUNT_ID;
      const bucket = env.REVIEW_INPUT_BUCKET_NAME;
      const accessKeyId = env.R2_PRESIGN_ACCESS_KEY_ID;
      const secretAccessKey = env.R2_PRESIGN_SECRET_ACCESS_KEY;
      if (!accountId) throw new ReviewInputUrlConfigError("REVIEW_INPUT_ACCOUNT_ID");
      if (!bucket) throw new ReviewInputUrlConfigError("REVIEW_INPUT_BUCKET_NAME");
      if (!accessKeyId) throw new ReviewInputUrlConfigError("R2_PRESIGN_ACCESS_KEY_ID");
      if (!secretAccessKey) throw new ReviewInputUrlConfigError("R2_PRESIGN_SECRET_ACCESS_KEY");
      if (!Number.isInteger(expiresSeconds) || expiresSeconds <= 0) throw new ReviewInputUrlExpiredError();
      const client =
        options.client ??
        new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" });
      const url = new URL(
        `https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key.replace(/^\/+/, "")}`,
      );
      url.searchParams.set("X-Amz-Expires", String(expiresSeconds));
      const signed = await client.sign(url.toString(), {
        method: "GET",
        aws: { signQuery: true, service: "s3", region: "auto", singleEncode: true },
      });
      return signed.url.toString();
    },
  };
}

/**
 * The expiry one attempt may grant: the whole remaining deadline, never more.
 * An already-expired window is refused BEFORE signing.
 */
export function reviewInputUrlExpirySeconds(deadlineMs: number, nowMs: number = Date.now()): number {
  const seconds = Math.floor((deadlineMs - nowMs) / 1000);
  if (seconds <= 0) throw new ReviewInputUrlExpiredError();
  return seconds;
}

/** Remove every URL from a message before it can reach a log or a public field. */
export function redactReviewInputUrls(message: string): string {
  return message.replace(/https?:\/\/[^\s"'<>]+/g, "[redacted-url]");
}
