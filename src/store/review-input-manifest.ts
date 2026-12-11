/**
 * The prepared review input's manifest: a versioned document that names the
 * exact full-snapshot identity and its ordered content-addressed chunks.
 *
 * Pure arithmetic only — no R2 or D1 here — so the admission, the store and the
 * tests agree on ONE chunking rule. The manifest itself never embeds the full
 * bytes.
 */

/** The fixed chunk size; the final chunk may be shorter. */
export const REVIEW_INPUT_CHUNK_BYTES = 1024 * 1024;

export const REVIEW_INPUT_MANIFEST_PREFIX = "review-input-manifests/";
export const REVIEW_INPUT_CHUNK_PREFIX = "review-input-chunks/";

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEAD_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

export type ReviewInputManifestChunk = { key: string; bytes: number; digest: string };

export type ReviewInputManifest = {
  version: 1;
  attemptId: string;
  headSha: string;
  /** The full snapshot's byte length — the admission's size authority. */
  bytes: number;
  /** The full snapshot's SHA-256. */
  digest: string;
  /** Ordered chunks; repeated identical chunks are legal at several ordinals. */
  chunks: ReviewInputManifestChunk[];
};

/** The identity a manifest key is built from: resolved from the validated attempt. */
export type ReviewInputManifestIdentity = {
  appId: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  attemptId: string;
};

export function chunkKeyFor(digest: string): string {
  if (!DIGEST_RE.test(digest)) throw new Error("a review input chunk digest is not canonical");
  return `${REVIEW_INPUT_CHUNK_PREFIX}${digest}`;
}

/** A path component this store may embed: no separator, no escaping guesswork. */
function segment(value: string, field: string): string {
  if (value === "" || !SEGMENT_RE.test(value)) {
    throw new Error(`the review input manifest ${field} is not a safe path component`);
  }
  return value;
}

/** One NEW manifest key; every publication gets its own object. */
export function reviewInputManifestKey(
  identity: ReviewInputManifestIdentity,
  objectId: string = crypto.randomUUID(),
): string {
  if (!UUID_RE.test(objectId)) throw new Error("the review input manifest object id is not canonical");
  if (!Number.isSafeInteger(identity.prNumber) || identity.prNumber <= 0) {
    throw new Error("the review input manifest pr number is not canonical");
  }
  const parts = [
    segment(identity.appId, "app id"),
    segment(identity.owner, "owner"),
    segment(identity.repo, "repo"),
    segment(String(identity.prNumber), "pr number"),
    segment(identity.headSha, "head sha"),
    segment(identity.attemptId, "attempt id"),
    objectId,
  ];
  if (!HEAD_RE.test(identity.headSha)) throw new Error("the review input manifest head sha is not canonical");
  return `${REVIEW_INPUT_MANIFEST_PREFIX}${parts.join("/")}`;
}

/** A stored pointer decoded as a manifest key; `null` for another shape. */
export function parseReviewInputManifestKey(key: string): { key: string; attemptId: string } | null {
  if (!key.startsWith(REVIEW_INPUT_MANIFEST_PREFIX)) return null;
  const parts = key.slice(REVIEW_INPUT_MANIFEST_PREFIX.length).split("/");
  if (parts.length !== 7) return null;
  const [appId, owner, repo, pr, head, attemptId, objectId] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (![appId, owner, repo, pr, head, attemptId].every((part) => SEGMENT_RE.test(part))) return null;
  if (!HEAD_RE.test(head) || !UUID_RE.test(objectId)) return null;
  if (!/^[1-9][0-9]*$/.test(pr)) return null;
  return { key, attemptId };
}

/** Convert a hex digest back to bytes for storage-level verification. */
export function digestBytes(digest: string): Uint8Array {
  if (!DIGEST_RE.test(digest)) throw new Error("a review input digest is not canonical");
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = Number.parseInt(digest.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToDigest(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type PlannedReviewInputManifest = {
  manifest: ReviewInputManifest;
  /** The chunk bodies in ordinal order; a view into the source, never a copy. */
  bodies: Uint8Array[];
  /** The manifest as stored: deterministic JSON, never the full input. */
  json: string;
};

/**
 * Split one full snapshot into chunks and describe it. The full digest and byte
 * length are the admission authority; the manifest only names where the pieces
 * live.
 */
export async function planReviewInputManifest(input: {
  attemptId: string;
  headSha: string;
  bytes: Uint8Array;
}): Promise<PlannedReviewInputManifest> {
  if (!HEAD_RE.test(input.headSha)) throw new Error("the review input head sha is not canonical");
  const chunks: ReviewInputManifestChunk[] = [];
  const bodies: Uint8Array[] = [];
  for (let offset = 0; offset < input.bytes.byteLength; offset += REVIEW_INPUT_CHUNK_BYTES) {
    const body = input.bytes.subarray(offset, Math.min(offset + REVIEW_INPUT_CHUNK_BYTES, input.bytes.byteLength));
    const sha = await crypto.subtle.digest("SHA-256", body as unknown as ArrayBuffer);
    const digest = bytesToDigest(new Uint8Array(sha));
    chunks.push({ key: chunkKeyFor(digest), bytes: body.byteLength, digest });
    bodies.push(body);
  }
  const total = await crypto.subtle.digest("SHA-256", input.bytes as unknown as ArrayBuffer);
  const manifest: ReviewInputManifest = {
    version: 1,
    attemptId: input.attemptId,
    headSha: input.headSha,
    bytes: input.bytes.byteLength,
    digest: bytesToDigest(new Uint8Array(total)),
    chunks,
  };
  return { manifest, bodies, json: JSON.stringify(manifest) };
}

/** Strict parse of an untrusted manifest document. */
export function parseReviewInputManifest(raw: unknown): ReviewInputManifest | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<ReviewInputManifest>;
  if (value.version !== 1) return null;
  if (typeof value.attemptId !== "string" || value.attemptId === "") return null;
  if (typeof value.headSha !== "string" || !HEAD_RE.test(value.headSha)) return null;
  if (!Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0) return null;
  if (typeof value.digest !== "string" || !DIGEST_RE.test(value.digest)) return null;
  if (!Array.isArray(value.chunks) || value.chunks.length === 0) return null;
  let total = 0;
  const chunks: ReviewInputManifestChunk[] = [];
  for (const entry of value.chunks) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const chunk = entry as Partial<ReviewInputManifestChunk>;
    if (typeof chunk.key !== "string" || !chunk.key.startsWith(REVIEW_INPUT_CHUNK_PREFIX)) return null;
    if (typeof chunk.digest !== "string" || !DIGEST_RE.test(chunk.digest)) return null;
    if (chunk.key !== chunkKeyFor(chunk.digest)) return null;
    if (!Number.isSafeInteger(chunk.bytes) || (chunk.bytes as number) <= 0) return null;
    if ((chunk.bytes as number) > REVIEW_INPUT_CHUNK_BYTES) return null;
    total += chunk.bytes as number;
    chunks.push({ key: chunk.key, bytes: chunk.bytes as number, digest: chunk.digest });
  }
  if (total !== value.bytes) return null;
  return {
    version: 1,
    attemptId: value.attemptId,
    headSha: value.headSha,
    bytes: value.bytes as number,
    digest: value.digest,
    chunks,
  };
}
