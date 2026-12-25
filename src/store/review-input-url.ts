/**
 * Short-lived private GET URLs for the review-input bucket.
 *
 * The sandbox downloads the manifest and its chunks itself, so the Worker never
 * streams the full artifact a second time. URLs are bearer secrets: they are
 * never logged, stored, or passed through argv/env/stdin.
 */
import { AwsClient } from "aws4fetch";
import {
  REVIEW_INPUT_CHUNK_PREFIX,
  REVIEW_INPUT_MANIFEST_PREFIX,
} from "./review-input-manifest";

/** The legacy whole-object prefix; matches `OBJECT_PREFIX` in `review-input-store.ts`. */
export const REVIEW_INPUT_OBJECT_PREFIX = "review-input/";

const R2_ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]*$/i;
const R2_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/** Canonical R2 S3-compatible origin hostname for an account ID. */
export function reviewInputOriginHost(accountId: string): string {
  return `${accountId.trim().toLowerCase()}.r2.cloudflarestorage.com`;
}

/** Exact bucket-scoped key prefixes a sandbox may read from review-input R2. */
export function reviewInputAllowedPathPrefixes(bucket: string): readonly string[] {
  return [
    `/${bucket}/${REVIEW_INPUT_OBJECT_PREFIX}`,
    `/${bucket}/${REVIEW_INPUT_MANIFEST_PREFIX}`,
    `/${bucket}/${REVIEW_INPUT_CHUNK_PREFIX}`,
  ];
}

/**
 * Resolve the scoped R2 egress pass-through rule for flag-on sandboxes.
 * Returns `null` when `REVIEW_INPUT_ACCOUNT_ID` is unset, `"invalid"` when the
 * configured account ID or bucket name fails validation (fail closed).
 */
export function resolveReviewInputPassThrough(
  env: { REVIEW_INPUT_ACCOUNT_ID?: string; REVIEW_INPUT_BUCKET_NAME?: string } | undefined,
): {
  host: string;
  allowedMethods: readonly ["GET"];
  allowedPathPrefixes: readonly string[];
} | null | "invalid" {
  const accountId = env?.REVIEW_INPUT_ACCOUNT_ID?.trim() ?? "";
  if (accountId === "") return null;
  const bucket = env?.REVIEW_INPUT_BUCKET_NAME?.trim() ?? "";
  if (!R2_ACCOUNT_ID_RE.test(accountId)) return "invalid";
  if (bucket === "" || !R2_BUCKET_NAME_RE.test(bucket) || bucket.includes("..")) return "invalid";
  return {
    host: reviewInputOriginHost(accountId),
    allowedMethods: ["GET"] as const,
    allowedPathPrefixes: reviewInputAllowedPathPrefixes(bucket),
  };
}

/** The deployment shape and credentials one signature needs. */
type ReviewInputUrlEnv = {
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

type ReviewInputUrlOptions = {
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
        `https://${reviewInputOriginHost(accountId)}/${bucket}/${key.replace(/^\/+/, "")}`,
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
